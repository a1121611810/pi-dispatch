#!/usr/bin/env node
// 纪律检查的门禁入口：比工作区（或暂存区）与 base 的差，跑 scripts/discipline.ts 的规则。
//
// 与 scripts/privacy-gate.ts 同一形状：纯逻辑在 discipline.ts，这里只做 git 收集与退出码。
//
// base 怎么定（决定「这次改动」的范围）：
//   --base <ref>   显式基线；解析不出来 ⇒ 判红（不退化成 HEAD，那会假绿）
//   --target <ref> 不给 --base 时：取「与目标分支的 merge-base」= 本次改动的起点。
//                  PR 与 push 走同一套逻辑。默认 origin/main。
//   --staged       预提交路径：基线恒为 HEAD（比的是暂存区，不是 merge-base）
//
// 退出码：
//   0 = 没有 error（warning 只打印）
//   1 = 有 error
//   2 = 用法错或 base/target 解析失败 ⇒ 判红（宁可红，别假绿）

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkDiscipline, type FileChange, type ChangeSet } from "./discipline.ts";

function git(args: string[], cwd = process.cwd()): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

/** 显式基线能不能用。不能就 null（⇒ exit 2 判红）。 */
export function resolveBase(base: string, cwd = process.cwd()): string | null {
  try {
    git(["rev-parse", "--verify", `${base}^{commit}`], cwd);
    return base;
  } catch {
    return null;
  }
}

/**
 * 目标分支的候选 ref：checkout 只建被触发 ref 的 remote-tracking，origin/main 未必在。
 * 显式给了 --target 就只认它——认不出就判红，不悄悄换个目标。
 */
export const TARGET_CANDIDATES: readonly string[] = [
  "origin/main",
  "main",
  "refs/remotes/origin/main",
];

/** 目标分支的共同祖先 = 本次改动的起点。算不出就 null（⇒ exit 2 判红）。 */
export function resolveMergeBase(
  target: string,
  cwd = process.cwd(),
): { base: string | null; tried: string[] } {
  const tried: string[] = [];
  for (const candidate of target === "" ? TARGET_CANDIDATES : [target]) {
    tried.push(candidate);
    if (resolveBase(candidate, cwd) === null) continue;
    try {
      const merged = git(["merge-base", candidate, "HEAD"], cwd).trim();
      if (merged !== "") return { base: merged, tried };
    } catch {
      // 没有共同祖先，试下一个候选
    }
  }
  return { base: null, tried };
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
  const targetIndex = argv.indexOf("--target");
  const base = baseIndex >= 0 ? (argv[baseIndex + 1] ?? "") : null;
  const target = targetIndex >= 0 ? (argv[targetIndex + 1] ?? "") : "";
  if (baseIndex >= 0 && base === "") {
    console.error(
      "用法：pnpm check:discipline [--base <ref>] [--target <ref>] [--staged] [--strict]",
    );
    process.exit(2);
  }
  if (targetIndex >= 0 && target === "") {
    console.error(
      "用法：pnpm check:discipline [--base <ref>] [--target <ref>] [--staged] [--strict]",
    );
    process.exit(2);
  }
  // 三条路径：显式 base ＞ 暂存区（基线=HEAD）＞ 与目标分支的 merge-base。
  // 每条解析不出来都判红——退化成 HEAD 会让「0 个文件有差异」变成静默假绿。
  let resolved: string | null;
  if (base !== null) {
    resolved = resolveBase(base);
    if (resolved === null) {
      console.error(`纪律检查：base 解析失败（${base}）⇒ 判红，不当成通过`);
      process.exit(2);
    }
  } else if (staged) {
    resolved = "HEAD";
  } else {
    const found = resolveMergeBase(target || "origin/main");
    resolved = found.base;
    if (resolved === null) {
      console.error(
        `纪律检查：算不出与目标分支（${target || "origin/main"}）的共同祖先（试过 ${found.tried.join(", ")}）⇒ 判红，不当成通过`,
      );
      process.exit(2);
    }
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
