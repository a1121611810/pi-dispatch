import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
// 推前门禁：判定是纯函数（解析 stdin、决定跑不跑、命令怎么拼），git 与 spawn 是薄壳。
// 夹具不真跑全量破坏点（那要几分钟到十几分钟）：跑不跑由纯函数判定，
// 「命令无过滤参数」钉在 buildBreakpointsCommand 上，两条判定行都进了破坏点账本。
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { TARGET_CANDIDATES } from "../scripts/discipline-gate.ts";
import {
  buildBreakpointsCommand,
  collectChangedFiles,
  decidePush,
  isBreakpointInput,
  needsBreakpoints,
  parseRefUpdates,
  ZERO_SHA,
  type Git,
  type RefUpdate,
} from "../scripts/prepush-breakpoints.ts";

const GATE = fileURLToPath(new URL("../scripts/prepush-breakpoints.ts", import.meta.url));
const HOOK = fileURLToPath(new URL("../.vite-hooks/pre-push", import.meta.url));

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const MERGED = "d".repeat(40);

function update(overrides: Partial<RefUpdate> = {}): RefUpdate {
  return {
    localRef: "refs/heads/feat",
    localSha: SHA_A,
    remoteRef: "refs/heads/feat",
    remoteSha: SHA_B,
    ...overrides,
  };
}

test("推前门禁：stdin 的 ref 更新按行解析，畸形行进 malformed", () => {
  const { updates, malformed } = parseRefUpdates(
    `refs/heads/feat ${SHA_A} refs/heads/feat ${SHA_B}\nrefs/heads/x ${SHA_A} refs/heads/x\n\n`,
  );
  assert.deepEqual(updates, [update()]);
  assert.deepEqual(malformed, [`refs/heads/x ${SHA_A} refs/heads/x`]);
});

test("推前门禁：碰 scripts/ 改动必须跑全量（纯文档跳过）", () => {
  assert.equal(decidePush(["docs/spec/core-spec.html", "AGENTS.md"]).kind, "skip");
  assert.equal(decidePush([]).kind, "skip");
  const decision = decidePush(["docs/x.md", "scripts/breakpoints.ts"]);
  assert.equal(decision.kind, "run");
  assert.match(decision.reason, /scripts\/breakpoints\.ts/);
});

test("推前门禁：src/ test/ scripts/ package.json pnpm-lock.yaml 都是破坏点输入", () => {
  for (const path of [
    "src/core/engine.ts",
    "test/engine.test.ts",
    "scripts/prepush-breakpoints.ts",
    "package.json",
    "pnpm-lock.yaml",
  ]) {
    assert.equal(isBreakpointInput(path), true, path);
    assert.equal(needsBreakpoints([path]), true, path);
  }
  for (const path of [
    "docs/spec/core-spec.html",
    "AGENTS.md",
    "GLOSSARY.md",
    ".vite-hooks/pre-push",
    "src2/not-src.ts",
    "assets/social-preview.png",
  ]) {
    assert.equal(isBreakpointInput(path), false, path);
  }
});

test("推前门禁：拿不准一律跑（畸形行、base 算不出、git 读不动）", () => {
  const decision = decidePush(["AGENTS.md"], ["stdin 畸形行：refs/heads/x"]);
  assert.equal(decision.kind, "run");
  assert.match(decision.reason, /拿不准/);
});

test("推前门禁：全量命令不带过滤参数", () => {
  assert.deepEqual(buildBreakpointsCommand(), { cmd: "pnpm", args: ["check:breakpoints"] });
});

test("推前门禁：删分支不查、新分支走 merge-base、多 ref 去重", () => {
  const asked: string[][] = [];
  const git: Git = (args) => {
    asked.push(args);
    if (args[0] === "merge-base") return `${MERGED}\n`;
    if (args[0] === "diff") {
      return "scripts/prepush-breakpoints.ts\ndocs/x.md\nscripts/prepush-breakpoints.ts\n";
    }
    throw new Error(`没想到的 git 调用：${args.join(" ")}`);
  };
  const { files, uncertain } = collectChangedFiles(
    [
      update({ localRef: "refs/heads/gone", localSha: ZERO_SHA }),
      update({ remoteSha: ZERO_SHA }),
      update(),
    ],
    git,
  );
  assert.deepEqual(uncertain, []);
  assert.deepEqual(files, ["scripts/prepush-breakpoints.ts", "docs/x.md"]);
  assert.deepEqual(asked, [
    ["merge-base", TARGET_CANDIDATES[0] ?? "", SHA_A],
    ["diff", "--name-only", MERGED, SHA_A],
    ["diff", "--name-only", SHA_B, SHA_A],
  ]);
});

test("推前门禁：git 读不动记 uncertain，不静默放行", () => {
  const git: Git = (args) => {
    throw new Error(`读不动：${args.join(" ")}`);
  };
  const result = collectChangedFiles([update({ remoteSha: ZERO_SHA }), update()], git);
  assert.deepEqual(result.files, []);
  assert.equal(result.uncertain.length, 2);
  assert.equal(decidePush(["AGENTS.md"], result.uncertain).kind, "run");
});

test("推前钩子：.vite-hooks/pre-push 存在、可执行、接线到门禁脚本", () => {
  assert.ok(statSync(GATE).isFile(), "门禁脚本不存在");
  const stat = statSync(HOOK);
  assert.ok(stat.isFile(), "钩子文件不存在");
  assert.ok((stat.mode & 0o111) !== 0, "钩子必须可执行（git 只调可执行的钩子）");
  const text = readFileSync(HOOK, "utf8");
  assert.ok(text.includes("scripts/prepush-breakpoints.ts"), "钩子要接线到门禁脚本");
});

test("本地推前子集规划与回落：单子集带基线，拿不准/多基线回落全量", async () => {
  const mod = await import("../scripts/prepush-breakpoints.ts");
  const { planLocalPushScope, buildBreakpointsCommand: buildCmd, collectPushBases } = mod;
  const sub = planLocalPushScope({ files: ["src/a.ts"], uncertain: [], bases: [SHA_B] });
  assert.equal(sub.mode, "subset");
  assert.equal(sub.base, SHA_B);
  assert.deepEqual(buildCmd(sub.mode, sub.base), {
    cmd: "pnpm",
    args: ["check:breakpoints", "--changed", "--base", SHA_B],
  });
  assert.equal(
    planLocalPushScope({ files: [], uncertain: ["坏输入"], bases: [SHA_B] }).mode,
    "full",
  );
  assert.equal(planLocalPushScope({ files: [], uncertain: [], bases: [] }).mode, "full");
  assert.equal(
    planLocalPushScope({ files: [], uncertain: [], bases: [SHA_A, SHA_B] }).mode,
    "full",
  );
  const bases = collectPushBases([update()], () => "");
  assert.deepEqual(bases, [SHA_B]);
});

test("--changed 的 --base 参数解析与测试基建/0 命中全量回落判定", async () => {
  const bp = await import("../scripts/breakpoints.ts");
  const { parseBreakpointFilterArgs: parse, changedScopeFallbackReason: fallback } = bp;
  assert.deepEqual(parse(["--changed", "--base", SHA_A]), {
    filters: [],
    changed: true,
    base: SHA_A,
  });
  assert.ok("error" in parse(["--changed", "--base", "-x"]));
  assert.ok("error" in parse(["--base", "a", "--base", "b"]));
  assert.ok(fallback([], 0) !== undefined);
  assert.ok(fallback(["scripts/breakpoints.ts"], 10) !== undefined);
  assert.equal(fallback(["src/core/budget.ts"], 5), undefined);
});

test("静态顺序回归：DEFAULT_BREAKPOINT_INFRA_FILES 必须在顶层 main() 调用前初始化（防子进程 --changed TDZ）", () => {
  const src = readFileSync(new URL("../scripts/breakpoints.ts", import.meta.url), "utf8");
  assert.ok(src.indexOf("export const DEFAULT_BREAKPOINT_INFRA_FILES") >= 0);
  assert.ok(
    src.indexOf("export const DEFAULT_BREAKPOINT_INFRA_FILES") <
      src.indexOf("if (isDirectInvocation(process.argv[1]"),
  );
});
