// #13 verify-modes 进展验收防假绿 + #15 本地 gate 对齐 CI build:check 的回归测试。
// 全程零付费：纯函数直接喂文本回放；CLI 用本地 fake pty（标准库 pty.openpty 起假 TUI 进程）
// 与假 python3 / 假 pi 驱动真实 scripts/verify-modes.ts 子进程，核对退出码与输出契约。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { scrubbedEnv } from "../scripts/test-env.ts";
import { evaluateProgressScreen, type ProgressScreenInput } from "../scripts/verify-modes.ts";
import viteConfig from "../vite.config.ts";
import { setupFakeProgressBin } from "./helpers/fake-progress-pty.ts";
import { tempRoot } from "./helpers/temp-root.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const TITLE = "T13Title7F3A";
const BODY = "B13Body9C2E";

const ECHO_SCREEN = [
  `> dispatch_task(child_progress title="${TITLE}" body="${BODY}")`,
  `父模型参数与回复里都有 ${TITLE} 和 ${BODY}`,
  "派单｜在飞 1 · 排队 0 · 跑完 0 · 失败 0 · 取消 0 · 丢失 0",
].join("\n");

const CARD_SCREEN = [
  `> dispatch_task(child_progress title="${TITLE}" body="${BODY}")`,
  `[子代理 #1a2b3c4d] ${TITLE}`,
  BODY,
  "派单｜在飞 1 · 排队 0 · 跑完 0 · 失败 0 · 取消 0 · 丢失 0",
].join("\n");

function baseInput(overrides: Partial<ProgressScreenInput> = {}): ProgressScreenInput {
  return {
    pyteAvailable: true,
    screenText: CARD_SCREEN,
    resumeScreenText: CARD_SCREEN,
    titleToken: TITLE,
    bodyToken: BODY,
    progressType: "custom",
    progressCustomCount: 1,
    customMessageProgress: 0,
    childFinalStatus: "succeeded",
    ...overrides,
  };
}

function runVerifyCli(
  root: string,
  opts: { pyte?: string; scenario?: string; childStatus?: string; allowSkip?: boolean } = {},
): { code: number | null; stdout: string; stderr: string; log: string } {
  const binDir = setupFakeProgressBin(root);
  const logFile = join(root, "verify-fake.log");
  writeFileSync(logFile, "", "utf8");
  const r = spawnSync(
    process.execPath,
    ["scripts/verify-modes.ts", "--tui-progress-only", ...(opts.allowSkip ? ["--allow-skip"] : [])],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...scrubbedEnv(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        FAKE_PYTE: opts.pyte ?? "1",
        FAKE_PTY_SCENARIO: opts.scenario ?? "card-ok",
        ...(opts.childStatus !== undefined ? { FAKE_CHILD_STATUS: opts.childStatus } : {}),
        FAKE_VERIFY_LOG: logFile,
      },
    },
  );
  return {
    code: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    log: readFileSync(logFile, "utf8"),
  };
}

test("verify-modes #13 判绿：屏幕只有 prompt 回显 token 与在飞面板不判通过", () => {
  const v = evaluateProgressScreen(baseInput({ screenText: ECHO_SCREEN }));
  assert.equal(v.ok, false, "只有 prompt 回显 token（无卡片结构行）不得判绿");
  assert.ok(v.reasons.length > 0, "判失败必须给出业务原因");
});

test("verify-modes #13 判绿：回显与真卡并存时真卡正对照通过且 reasons 为空", () => {
  const v = evaluateProgressScreen(baseInput({ screenText: CARD_SCREEN }));
  assert.equal(v.ok, true, "存在卡片专属结构且终态成功必须判通过");
  assert.deepEqual(v.reasons, []);
});

test("verify-modes #13 判绿：只有标题行而 body 混在命令行里不算卡片结构", () => {
  const mixed = [
    `[子代理 #1a2b3c4d] ${TITLE}`,
    `bash -c 'echo ${BODY}' # 参数行不是独立卡片正文`,
  ].join("\n");
  const v = evaluateProgressScreen(baseInput({ screenText: mixed }));
  assert.equal(v.ok, false, "body 仅在命令/参数行出现时不构成卡片结构");
});

test("verify-modes #13 判绿：pyte 缺失且未显式 allowSkip 判失败不记 skip", () => {
  const v = evaluateProgressScreen(baseInput({ pyteAvailable: false, allowSkip: undefined }));
  assert.equal(v.ok, false, "缺 pyte 未显式授权跳过不得判 ok:true");
  assert.notEqual(v.skipped, true, "缺 pyte 未授权不得标成已跳过");
  assert.ok(v.reasons.join("\n").includes("pyte"), "失败原因应指明缺 pyte");
});

test("verify-modes #13 判绿：pyte 缺失仅显式 allowSkip 记 skip 且不冒充通过", () => {
  const v = evaluateProgressScreen(baseInput({ pyteAvailable: false, allowSkip: true }));
  assert.equal(v.skipped, true, "显式 allowSkip 且缺 pyte 必须记录 skipped");
  assert.equal(v.ok, false, "skip 条目不能写成 ok:true 冒充通过");
  assert.match(v.reasons.join("\n"), /SKIP/, "显式跳过原因必须带醒目 SKIP 标注");
});

test("verify-modes #13 判绿：childFinalStatus 非 succeeded 一律判失败", () => {
  for (const status of ["failed", "canceled", "lost", "stopping", "queued", "running", ""]) {
    const v = evaluateProgressScreen(baseInput({ childFinalStatus: status }));
    assert.equal(v.ok, false, `childFinalStatus=${status || "<empty>"} 非 succeeded 不得通过`);
  }
});

test("verify-modes #13 判绿：重开屏幕只有回显 token 无卡片结构判失败", () => {
  const v = evaluateProgressScreen(baseInput({ resumeScreenText: ECHO_SCREEN }));
  assert.equal(v.ok, false, "resume 屏幕只有回显 token、无卡片结构不得判通过");
});

test("verify-modes #13 退出码：fake pty 屏幕仅 prompt 回显 token 时 --tui-progress-only 退出 3", (t) => {
  const tRoot = tempRoot(t, "verify-modes-echo-");
  const r = runVerifyCli(tRoot, { pyte: "1", scenario: "echo-only" });
  assert.equal(
    r.code,
    3,
    `仅 prompt 回显（卡片未渲染）必须非 0/退出 3；实际退出 ${r.code}\nstdout=${r.stdout}`,
  );
  assert.ok(!r.stdout.includes("✅ [tui-progress] 子进展卡"), "仅回显 token 时实时卡片项不得标 ✅");
});

test("verify-modes #13 退出码：fake pty 真卡片正对照退出 0 且四项全 ✅", (t) => {
  const tRoot = tempRoot(t, "verify-modes-card-");
  const r = runVerifyCli(tRoot, { pyte: "1", scenario: "card-ok" });
  assert.equal(r.code, 0, `真卡正对照必须退出 0\nstdout=${r.stdout}\nstderr=${r.stderr}`);
  assert.equal(
    (r.stdout.match(/✅ \[tui-progress\]/g) ?? []).length,
    4,
    `真卡正对照 4 项应全 ✅\nstdout=${r.stdout}`,
  );
});

test("verify-modes #13 退出码：子状态 failed 即使屏幕有真卡也退出非 0", (t) => {
  const tRoot = tempRoot(t, "verify-modes-failed-");
  const r = runVerifyCli(tRoot, { pyte: "1", scenario: "child-failed" });
  assert.equal(r.code, 3, `childFinalStatus=failed 必须退出 3，实际 ${r.code}\nstdout=${r.stdout}`);
});

test("verify-modes #13 退出码：缺 pyte 未授权默认退出非 0 且不调驱动", (t) => {
  const tRoot = tempRoot(t, "verify-modes-nopyte-");
  const r = runVerifyCli(tRoot, { pyte: "0", allowSkip: false });
  assert.equal(r.code, 3, `缺 pyte 未显式授权必须退出 3，实际 ${r.code}\nstdout=${r.stdout}`);
  assert.ok(!r.log.includes("driver-ran"), "缺 pyte 时不得运行 TUI 驱动");
});

test("verify-modes #13 退出码：缺 pyte 显式 --allow-skip 退出 0 且记 SKIP 不计通过", (t) => {
  const tRoot = tempRoot(t, "verify-modes-allowskip-");
  const r = runVerifyCli(tRoot, { pyte: "0", allowSkip: true });
  assert.equal(
    r.code,
    0,
    `显式 --allow-skip 缺 pyte 允许退出 0，实际 ${r.code}\nstdout=${r.stdout}`,
  );
  assert.ok(!r.log.includes("driver-ran"), "缺 pyte 跳过时不应运行 TUI 驱动");
  assert.match(r.stdout, /SKIP/, `授权跳过的输出必须醒目标注 SKIP\nstdout=${r.stdout}`);
  assert.equal(
    (r.stdout.match(/⏭️/g) ?? []).length,
    4,
    `4 项均须标 ⏭️ 跳过而非 ✅\nstdout=${r.stdout}`,
  );
});

test("#15 本地 gate 包含 pnpm build:check 与 CI dist 一致性检查对齐", () => {
  const tasks = (viteConfig as { run?: { tasks?: Record<string, { command?: unknown }> } }).run
    ?.tasks;
  const gateCommand = tasks?.["gate"]?.command;
  assert.ok(Array.isArray(gateCommand), "vite.config.ts 必须定义 gate.command 数组");
  assert.ok(
    gateCommand.includes("pnpm build:check"),
    `本地 gate 缺 pnpm build:check：陈旧 dist 可在本地 gate 全绿后推红 CI；实际=${JSON.stringify(gateCommand)}`,
  );
});
