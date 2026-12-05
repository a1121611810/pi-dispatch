#!/usr/bin/env node
// 纪律检查的门禁入口：比工作区（或暂存区）与 base 的差，跑 scripts/discipline.ts 的规则。
//
// 与 scripts/privacy-gate.ts 同一形状：纯逻辑在 discipline.ts，这里只做 git 收集与退出码。
//
// 退出码：
//   0 = 没有 error（warning 只打印）
//   1 = 有 error
//   2 = 用法错或 base 解析失败 ⇒ 判红（宁可红，别假绿）

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkDiscipline, type FileChange, type ChangeSet } from "./discipline.ts";

function git(args: string[], cwd = process.cwd()): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

/** base 能不能用；不能就退到与 HEAD 的 merge-base；再不能就 null（⇒ exit 2）。 */
export function resolveBase(base: string, cwd = process.cwd()): string | null {
  for (const candidate of [base, "HEAD"]) {
    try {
      git(["rev-parse", "--verify", `${candidate}^{commit}`], cwd);
      return candidate;
    } catch {
      // 试下一个
    }
  }
  if (base !== "HEAD") {
    try {
      const merged = git(["merge-base", base, "HEAD"], cwd).trim();
      if (merged !== "") return merged;
    } catch {
      // 没有共同祖先
    }
  }
  return null;
}

/** 一份文件在 base 与当前之间的内容。 */
function contentsOf(
  path: string,
  base: string,
  staged: boolean,
  cwd: string,
): { before: string; after: string } {
  let before = "";
  try {
    before = git(["show", `${base}:${path}`], cwd);
  } catch {
    before = "";
  }
  let after = "";
  if (staged) {
    try {
      after = git(["show", `:${path}`], cwd);
    } catch {
      after = "";
    }
  } else {
    try {
      after = readFileSync(join(cwd, path), "utf8");
    } catch {
      after = "";
    }
  }
  return { before, after };
}

/** 收集变更：暂存区模式比索引，工作区模式比工作树（含未跟踪）。 */
export function collectChanges(base: string, staged: boolean, cwd = process.cwd()): ChangeSet {
  const args = staged
    ? ["diff", "--cached", "--name-status", base]
    : ["diff", "--name-status", base];
  const files: FileChange[] = [];
  for (const line of git(args, cwd).split("\n").filter(Boolean)) {
    const [status, ...rest] = line.split("\t");
    const path = rest[rest.length - 1];
    if (!path) continue;
    const { before, after } = contentsOf(path, base, staged, cwd);
    files.push({
      path,
      status: status?.startsWith("A") ? "added" : status?.startsWith("D") ? "deleted" : "modified",
      before,
      after,
    });
  }
  if (!staged) {
    for (const path of git(["ls-files", "--others", "--exclude-standard"], cwd)
      .split("\n")
      .filter(Boolean)) {
      let after = "";
      try {
        after = execFileSync("cat", [path], { cwd, encoding: "utf8" });
      } catch {
        after = "";
      }
      files.push({ path, status: "added", before: "", after });
    }
  }
  return { base, files };
}

function main(): void {
  const argv = process.argv.slice(2);
  const staged = argv.includes("--staged");
  const strict = argv.includes("--strict");
  const json = argv.includes("--json");
  const baseIndex = argv.indexOf("--base");
  const base = baseIndex >= 0 ? (argv[baseIndex + 1] ?? "") : "HEAD";
  if (base === "") {
    console.error("用法：pnpm check:discipline [--base <ref>] [--staged] [--strict]");
    process.exit(2);
  }
  const resolved = resolveBase(base);
  if (resolved === null) {
    console.error(`纪律检查：base 解析失败（${base}）⇒ 判红，不当成通过`);
    process.exit(2);
  }
  const changeSet = collectChanges(resolved, staged);
  const violations = checkDiscipline(changeSet);
  if (json) {
    console.log(JSON.stringify({ base: resolved, files: changeSet.files.length, violations }));
    const errors = violations.filter((v) => v.severity === "error");
    if (errors.length > 0) process.exit(1);
    if (strict && violations.length > 0) process.exit(1);
    return;
  }
  console.log(`纪律检查：base=${resolved}，${changeSet.files.length} 个文件有差异`);
  for (const v of violations) {
    console.log(`${v.severity === "error" ? "❌" : "⚠️"} [${v.rule}] ${v.message}`);
  }
  const errors = violations.filter((v) => v.severity === "error");
  if (errors.length > 0) {
    console.error(`\n${errors.length} 条纪律检查没过（error）`);
    process.exit(1);
  }
  if (strict && violations.length > 0) {
    console.error(`\n${violations.length} 条纪律检查没过（--strict 把 warning 也判红）`);
    process.exit(1);
  }
  console.log("纪律检查：无 error");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
