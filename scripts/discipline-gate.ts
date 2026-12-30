#!/usr/bin/env node
// 纪律检查的门禁入口：比工作区（或暂存区）与 base 的差，跑 scripts/discipline.ts 的规则。
//
// 与 scripts/privacy-gate.ts 同一形状：纯逻辑在 discipline.ts，这里只做 git 收集与退出码。
//
// base 怎么定（决定「这次改动」的范围）：
//   --base <ref>   显式基线；解析不出来 ⇒ 判红（不退化成 HEAD，那会假绿）
//   --staged       预提交路径：基线恒为 HEAD（比的是暂存区，不是 merge-base）
//   默认           取「本次改动的起点」= 与基线 ref 的 merge-base：
//                   CI 里基线 ref 来自事件载荷（GITHUB_EVENT_PATH）：
//                     pull_request ⇒ pull_request.base.sha
//                     push 到分支   ⇒ before（push 前的那个 tip）
//                     push 到 tag   ⇒ 不用 before（tag 是新 ref），走候选分支
//                   本地没有事件载荷 ⇒ 候选顺序 origin/main → main
//                   事件在、却给不出基线 ⇒ 判红（退回候选分支就是假绿）
//
// 为什么要事件载荷：push 之后 origin/main == HEAD。只看分支名算 merge-base 会算到
// HEAD ⇒「0 个文件有差异」⇒ 静默假绿。只有事件知道 push 前那个 tip 是什么。
//
// 退出码：
//   0 = 没有 error（warning 只打印）
//   1 = 有 error
//   2 = 用法错或基线解析失败 ⇒ 判红（宁可红，别假绿）

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkDiscipline,
  parseUncoverable,
  readFileOrEmpty,
  uncoveredGuardProblems,
  type FileChange,
  type ChangeSet,
  type Violation,
} from "./discipline.ts";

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
 * 认不出的候选就跳过；全都认不出 ⇒ 判红，不悄悄换个目标。
 */
export const TARGET_CANDIDATES: readonly string[] = ["origin/main", "main"];

/** 两个 ref 的共同祖先。算不出就 null（没有共同祖先，或 HEAD 不存在）。 */
export function mergeBase(ref: string, cwd = process.cwd()): string | null {
  try {
    const merged = git(["merge-base", ref, "HEAD"], cwd).trim();
    return merged === "" ? null : merged;
  } catch {
    return null;
  }
}

/** 目标分支的共同祖先 = 本次改动的起点。算不出就 null（⇒ exit 2 判红）。 */
export function resolveMergeBase(
  target = "",
  cwd = process.cwd(),
): { base: string | null; tried: string[] } {
  const tried: string[] = [];
  for (const candidate of target === "" ? TARGET_CANDIDATES : [target]) {
    tried.push(candidate);
    if (resolveBase(candidate, cwd) === null) continue;
    const merged = mergeBase(candidate, cwd);
    if (merged !== null) return { base: merged, tried };
  }
  return { base: null, tried };
}

/** 事件基线的判定结果。 */
export type EventBase =
  | { ref: string } // 事件给出了基线 ref（PR 的 base.sha / 分支 push 的 before）
  | { none: true } // 这个事件没有基线概念（tag push、其它事件、本地没载荷）
  | { broken: string }; // 该有基线却没有 ⇒ 判红，不许悄悄退回候选分支

/**
 * 事件载荷里的基线 ref：PR 取 base.sha，push 到分支取 before（push 前的那个 tip）。
 *
 * push 到 tag 不取 before：tag 是新 ref，before 要么是全 0，要么是旧 tag 的落点——
 * 都不是「本次改动的起点」。tag 走候选分支的共同祖先。
 * 分支 push 的 before 缺失/全 0 ⇒ broken：push 之后 origin/main == HEAD，退回候选分支
 * 会算成「0 个文件有差异」⇒ 静默假绿。
 */
export function eventBaseOf(payload: unknown): EventBase {
  if (typeof payload !== "object" || payload === null) return { broken: "事件载荷不是对象" };
  const p = payload as Record<string, unknown>;
  const pr = p.pull_request as Record<string, unknown> | undefined;
  if (pr !== undefined) {
    const prBase = pr.base as Record<string, unknown> | undefined;
    const prSha = typeof prBase?.sha === "string" ? prBase.sha : "";
    if (prSha !== "") return { ref: prSha };
    return { broken: "PR 载荷里没有 pull_request.base.sha" };
  }
  const ref = typeof p.ref === "string" ? p.ref : "";
  if (ref === "") return { none: true };
  if (!ref.startsWith("refs/heads/")) return { none: true };
  const before = typeof p.before === "string" ? p.before : "";
  if (before === "" || /^0+$/.test(before)) {
    return { broken: `分支 ${ref} 的 before 是 ${before === "" ? "空" : "全 0"}` };
  }
  return { ref: before };
}

/** 从 GITHUB_EVENT_PATH 读事件基线。没有载荷文件 ⇒ none（本地跑）；读不出 ⇒ broken。 */
export function readEventBase(path = process.env.GITHUB_EVENT_PATH): EventBase {
  if (!path) return { none: true };
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { broken: `事件载荷读不出来（${path}）` };
  }
  return eventBaseOf(payload);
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
  const base = baseIndex >= 0 ? (argv[baseIndex + 1] ?? "") : null;
  if (baseIndex >= 0 && base === "") {
    console.error("用法：pnpm check:discipline [--base <ref>] [--staged] [--strict]");
    process.exit(2);
  }
  // 四条路径：显式 base ＞ 暂存区（基线=HEAD）＞ 事件基线 ＞ 候选分支的 merge-base。
  // 每条解析不出来都判红——退化成 HEAD 会让「0 个文件有差异」变成静默假绿。
  let resolved: string | null;
  let source = "";
  if (base !== null) {
    resolved = resolveBase(base);
    if (resolved === null) {
      console.error(`纪律检查：base 解析失败（${base}）⇒ 判红，不当成通过`);
      process.exit(2);
    }
    source = `显式基线 ${base}`;
  } else if (staged) {
    resolved = "HEAD";
    source = "暂存区（基线=HEAD）";
  } else {
    const event = readEventBase();
    if ("broken" in event) {
      console.error(`纪律检查：${event.broken} ⇒ 判红，不当成通过`);
      process.exit(2);
    }
    if ("ref" in event) {
      const eventRef = event.ref;
      if (resolveBase(eventRef) === null) {
        console.error(`纪律检查：事件给的基线（${eventRef}）在本地解析不出来 ⇒ 判红，不当成通过`);
        process.exit(2);
      }
      const merged = mergeBase(eventRef);
      if (merged === null) {
        console.error(
          `纪律检查：算不出事件基线（${eventRef}）与 HEAD 的共同祖先 ⇒ 判红，不当成通过`,
        );
        process.exit(2);
      }
      resolved = merged;
      source = `事件基线 ${eventRef}`;
    } else {
      const found = resolveMergeBase();
      resolved = found.base;
      source = `与目标分支（${found.tried.join(" → ")}）的共同祖先`;
      if (resolved === null) {
        console.error(
          `纪律检查：算不出与目标分支（${found.tried.join(", ")}）的共同祖先 ⇒ 判红，不当成通过`,
        );
        process.exit(2);
      }
    }
  }
  const changeSet = collectChanges(resolved, staged);
  const violations = [...checkDiscipline(changeSet), ...guardViolations()];
  if (json) {
    console.log(
      JSON.stringify({ base: resolved, source, files: changeSet.files.length, violations }),
    );
    const errors = violations.filter((v) => v.severity === "error");
    if (errors.length > 0) process.exit(1);
    if (strict && violations.length > 0) process.exit(1);
    return;
  }
  console.log(`纪律检查：base=${resolved}（${source}），${changeSet.files.length} 个文件有差异`);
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

/** UNCOVERABLE 的 guard 必须指向真实存在的测试标题（防散文 guard 漂移）。 */
export function guardViolations(cwd = process.cwd()): Violation[] {
  const bpText = readFileOrEmpty("scripts/breakpoints.ts", cwd);
  if (!bpText.includes("UNCOVERABLE")) return [];
  const problems = uncoveredGuardProblems(parseUncoverable(bpText), (rel) => {
    const full = join(cwd, rel);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  });
  return problems.map((message) => ({
    rule: "D1" as const,
    severity: "error" as const,
    message,
    paths: ["scripts/breakpoints.ts"],
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
