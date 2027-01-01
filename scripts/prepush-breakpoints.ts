#!/usr/bin/env node
// 推前门禁：git push 之前跑全量破坏点（pnpm check:breakpoints，不带过滤参数）。
//
// 为什么存在：「验证跑了，但跑的是子集」等于没验证——推 scripts/ 改动只跑过滤后的
// 几条，全量才会撞上的既有用例就漏了（2026-12-08 main CI 红就是这个：嵌套验红撞
// 并发锁，过滤跑根本碰不到那条用例）。所以「推前跑全量」不能只靠人记：
// .vite-hooks/pre-push 调本脚本，AGENTS.md 只指向这里。
//
// 形状与 scripts/check-lock.ts / scripts/docs-facts.ts 同源：判定是纯函数（解析
// stdin、决定跑不跑、命令怎么拼），I/O 是薄壳（git diff、spawn pnpm）；夹具用例在
// test/prepush-breakpoints.test.ts，判定行与命令行都进了破坏点账本。
//
// 触发范围：本次推送的提交碰到「破坏点跑器的输入」才跑——src/（变异目标与锚点）、
// test/（指名用例）、scripts/（跑器、账本、锁、环境卫生）、package.json 与
// pnpm-lock.yaml（脚本接线与依赖）。纯文档改动不影响破坏点结果，跳过。
// 拿不准（stdin 畸形、base 算不出、git 读不动）一律跑：跳过只许发生在
// 「证明了改动全在输入之外」时，宁可慢，不可漏。
//
// 边界（与 pre-commit 同一条）：git push --no-verify 能绕过本钩子 ⇒ CI 才是执法点。
// 绕过只是把等待挪到 CI，不是省下验证。

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { TARGET_CANDIDATES } from "./discipline-gate.ts";
import { scrubbedEnv } from "./test-env.ts";
import { isDirectInvocation } from "./test.ts";

/** git 用全 0 表示「没有这个 ref」：推新分支时 remote 侧是它，删分支时 local 侧是它。 */
export const ZERO_SHA = "0000000000000000000000000000000000000000";

/** git pre-push 经 stdin 递来的一行：本地要推什么、远端现在是什么。 */
export type RefUpdate = {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
};

/** 解析 stdin。畸形行不丢不猜：进 malformed，由判定层按「拿不准 ⇒ 跑」处理。 */
export function parseRefUpdates(stdin: string): { updates: RefUpdate[]; malformed: string[] } {
  const updates: RefUpdate[] = [];
  const malformed: string[] = [];
  for (const line of stdin.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const fields = trimmed.split(/\s+/);
    if (fields.length !== 4) {
      malformed.push(trimmed);
      continue;
    }
    const [localRef, localSha, remoteRef, remoteSha] = fields as [string, string, string, string];
    updates.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return { updates, malformed };
}

/**
 * 破坏点跑器的输入：这些路径变了，破坏点结果就可能变。
 * src/ 是变异目标与锚点，test/ 是指名用例，scripts/ 是跑器/账本/锁/环境卫生，
 * package.json 与 pnpm-lock.yaml 是脚本接线与依赖。其它（docs/、*.md、.vite-hooks/）
 * 不参与破坏点结果。
 */
export const BREAKPOINT_INPUTS: readonly string[] = [
  "src/",
  "test/",
  "scripts/",
  "package.json",
  "pnpm-lock.yaml",
];

export function isBreakpointInput(path: string): boolean {
  return BREAKPOINT_INPUTS.some((input) =>
    input.endsWith("/") ? path.startsWith(input) : path === input,
  );
}

/** 这批改动要不要跑全量破坏点。 */
export function needsBreakpoints(files: readonly string[]): boolean {
  return files.some(isBreakpointInput);
}

export type Decision = { kind: "run" | "skip"; reason: string };

/**
 * 跑不跑的最终判定。uncertain 非空（stdin 畸形、base 算不出、git 读不动）⇒ 一律跑：
 * 跳过只许发生在「证明了改动全在输入之外」时。
 */
export function decidePush(files: readonly string[], uncertain: readonly string[] = []): Decision {
  if (uncertain.length > 0) {
    return { kind: "run", reason: `拿不准（${uncertain.join("；")}）⇒ 宁可跑，不可漏` };
  }
  if (needsBreakpoints(files)) {
    const hits = files.filter(isBreakpointInput);
    const shown = hits.slice(0, 3).join("、");
    return {
      kind: "run",
      reason: `碰到破坏点输入（${shown}${hits.length > 3 ? ` 等 ${hits.length} 个文件` : ""}）`,
    };
  }
  return {
    kind: "skip",
    reason:
      files.length === 0
        ? "没有文件差异"
        : `${files.length} 个改动文件全在破坏点输入之外（纯文档等）`,
  };
}

/** 本地推前：默认改动子集（--changed 配合 base），全量模式不带过滤参数（供回落与 CI）。 */
export function buildBreakpointsCommand(
  mode: "full" | "subset" = "full",
  baseRef?: string,
): { cmd: string; args: string[] } {
  if (mode === "full") {
    return { cmd: "pnpm", args: ["check:breakpoints"] };
  }
  if (baseRef === undefined) {
    return { cmd: "pnpm", args: ["check:breakpoints", "--changed"] };
  }
  return { cmd: "pnpm", args: ["check:breakpoints", "--changed", "--base", baseRef] };
}

export function collectPushBases(updates: readonly RefUpdate[], git: Git): string[] {
  const bases: string[] = [];
  for (const u of updates) {
    if (u.localSha === ZERO_SHA) continue;
    if (u.remoteSha !== ZERO_SHA) {
      bases.push(u.remoteSha);
      continue;
    }
    for (const candidate of TARGET_CANDIDATES) {
      try {
        const merged = git(["merge-base", candidate, u.localSha]).trim();
        if (merged !== "") {
          bases.push(merged);
          break;
        }
      } catch {
        // 试下一个候选分支
      }
    }
  }
  return [...new Set(bases)];
}

export function planLocalPushScope(input: {
  files: readonly string[];
  uncertain: readonly string[];
  bases: readonly string[];
}): { mode: "full" | "subset"; base?: string; reason: string } {
  if (input.uncertain.length > 0) {
    return { mode: "full", reason: "输入基线拿不准，本地预推按全量兜底（宁可慢不可漏）" };
  }
  if (input.bases.length !== 1) {
    return { mode: "full", reason: "多 ref 或缺推送基线，本地预推回落全量" };
  }
  return {
    mode: "subset",
    base: input.bases[0]!,
    reason: "本地按推送改动范围跑 --changed（全量由远端 CI 强制兜底；基建/空命中由跑器回落全量）",
  };
}

/** git 调用（可注入：夹具喂假 git，断言「问了什么、怎么汇总」）。 */
export type Git = (args: string[]) => string;

/**
 * 汇总本次推送改了哪些文件。删分支（local 全 0）没有可推内容，跳过；
 * 新分支（remote 全 0）没有远端 base，退回候选分支的 merge-base（与纪律检查同一份候选）。
 * 任何一步读不动都记进 uncertain ⇒ 判定层跑全量，不静默放行。
 */
export function collectChangedFiles(
  updates: readonly RefUpdate[],
  git: Git,
): { files: string[]; uncertain: string[] } {
  const files = new Set<string>();
  const uncertain: string[] = [];
  for (const update of updates) {
    if (update.localSha === ZERO_SHA) continue; // 删分支：没有要推的内容
    let base = update.remoteSha;
    if (base === ZERO_SHA) {
      base = "";
      for (const candidate of TARGET_CANDIDATES) {
        try {
          const merged = git(["merge-base", candidate, update.localSha]).trim();
          if (merged !== "") {
            base = merged;
            break;
          }
        } catch {
          // 候选分支在本地不存在：试下一个
        }
      }
      if (base === "") {
        uncertain.push(
          `新分支 ${update.localRef} 算不出与 ${TARGET_CANDIDATES.join("/")} 的 merge-base`,
        );
        continue;
      }
    }
    try {
      for (const file of git(["diff", "--name-only", base, update.localSha]).split("\n")) {
        const trimmed = file.trim();
        if (trimmed !== "") files.add(trimmed);
      }
    } catch {
      uncertain.push(`git diff 读不动（${update.remoteRef} → ${update.localRef}）`);
    }
  }
  return { files: [...files], uncertain };
}

/** macOS 的坑（AGENTS.md「本机的坑」）：宿主把 TMPDIR 指到别处时 worktree 腿假红。 */
export function darwinUserTempDir(): string | undefined {
  try {
    const out = execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined; // 非 macOS：没有这颗钉，沿用继承的 TMPDIR
  }
}

function formatElapsed(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function main(): void {
  if (process.stdin.isTTY) {
    console.error("推前门禁由 .vite-hooks/pre-push 调用：stdin 应是 git 的 ref 更新。");
    process.exit(2);
  }
  const { updates, malformed } = parseRefUpdates(readFileSync(0, "utf8"));
  const gitRun: Git = (args) =>
    execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const { files, uncertain } = collectChangedFiles(updates, gitRun);
  const allUncertain = [...malformed.map((line) => "stdin 畸形行：" + line), ...uncertain];
  const decision = decidePush(files, allUncertain);
  console.log("推前门禁：" + decision.reason);
  if (decision.kind === "skip") return;

  const bases = collectPushBases(updates, gitRun);
  const scope = planLocalPushScope({ files, uncertain: allUncertain, bases });
  const { cmd, args } = buildBreakpointsCommand(scope.mode, scope.base);
  console.log("正在跑" + (scope.mode === "full" ? "全量" : "子集") + "破坏点：" + scope.reason);

  const tmp = darwinUserTempDir();
  const startedAt = Date.now();
  const result = spawnSync(cmd, args, {
    stdio: "inherit",
    env: { ...scrubbedEnv(), ...(tmp === undefined ? {} : { TMPDIR: tmp }) },
  });
  const elapsed = formatElapsed(Date.now() - startedAt);
  if (result.error) {
    console.error(
      "推前门禁：破坏点跑不成（" + result.error.message + "）⇒ 挡下推送（fail closed）",
    );
    process.exit(2);
  }
  if (result.status !== 0) {
    const what = result.status === 2 ? "没跑成" : "没过";
    console.error(
      "推前门禁：破坏点" +
        what +
        "（退出码 " +
        (result.status ?? 1) +
        "，耗时 " +
        elapsed +
        "）⇒ 挡下推送",
    );
    process.exit(result.status ?? 2);
  }
  console.log("推前门禁：破坏点通过（模式 " + scope.mode + "），耗时 " + elapsed);
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) main();
