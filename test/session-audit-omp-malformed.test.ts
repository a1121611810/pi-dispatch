import assert from "node:assert/strict";
// omp 适配器的**畸形输入**用例。
//
// 为什么要单独一个文件：这些用例都是「输入形状不对」的防御，
// 与 `session-audit-normalize.test.ts` 里的正常路径用例不是一类东西，混在一起会淹没重点。
//
// 全部样本都是**合成**的（不含真机路径、不含真机 UUID）：
// 本机 76 份真会话里，下列畸形形态一个都没出现过——它们是「omp 改日志格式才会中招」的防线，
// 不是当前缺陷。真机可达的只有一条（`__parseError`，见 §4）。
//
// 覆盖的洞（2026-11-30 异常测试方案，两席交叉裁决后逐条复现）：
//   假绿：退出码是字符串 / null / Infinity；与 trace.status 冲突；isError:true 配 exitCode:0
//   假红：async:false / prunedAt:null / prunedAt:0 / trace:null 被当成「不产收据」
//   其它：顶层数组不计 malformed；BOM 丢第一行；file:// 被拼成相对路径；assistant 裸字符串丢报告
import { test } from "node:test";

import { normalizeOmp } from "../src/audit/index.ts";
import type { SessionEvent } from "../src/audit/types.ts";

const L = (o: unknown): string => JSON.stringify(o);
const sess = L({ type: "session", version: 3, cwd: "/home/dev/proj" });
const bashCall = (id: string, cmd: string): string =>
  L({
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id, name: "bash", arguments: { command: cmd } }],
    },
  });
const bashRes = (id: string, details: unknown, extra: Record<string, unknown> = {}): string =>
  L({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName: "bash",
      details,
      isError: false,
      ...extra,
    },
  });
const writeCall = (id: string, path: string): string =>
  L({
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id, name: "write", arguments: { path } }],
    },
  });
const writeRes = (id: string, details: unknown, extra: Record<string, unknown> = {}): string =>
  L({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName: "write",
      details,
      isError: false,
      ...extra,
    },
  });

type ToolEvent = Extract<SessionEvent, { kind: "tool" }>;
const bashOf = (events: readonly SessionEvent[]): ToolEvent[] =>
  events.filter((e): e is ToolEvent => e.kind === "tool" && e.name === "bash");
const writeOf = (events: readonly SessionEvent[]): ToolEvent[] =>
  events.filter((e): e is ToolEvent => e.kind === "tool" && e.name === "write");

// ── 假绿：退出码形态不对却被当成成功 ───────────────────────────────────────

test("omp 畸形：exitCode 是字符串 ⇒ 不产收据（不是洗成 exit 0）", () => {
  const r = normalizeOmp([sess, bashCall("t1", "pnpm test"), bashRes("t1", { exitCode: "1" })]);
  assert.equal(bashOf(r.events).length, 0, '字符串 "1" 是失败证据，不能兜底成 0');
});

test("omp 畸形：exitCode 是 null ⇒ 不产收据", () => {
  const r = normalizeOmp([sess, bashCall("t1", "pnpm test"), bashRes("t1", { exitCode: null })]);
  assert.equal(bashOf(r.events).length, 0);
});

test("omp 畸形：exitCode 是 Infinity ⇒ 不产收据（--json 会写成 null，说谎）", () => {
  // 必须用**原始 JSON 文本**：`JSON.stringify({exitCode: 1e400})` 会把它写成 `null`，
  // 于是测的是「exitCode 是 null」那条，不是 Infinity 这条。
  // `JSON.parse("1e400")` 确实得 Infinity（JSON 允许这个字面量，进 JS 就溢出成 Infinity）。
  const raw =
    '{"type":"message","message":{"role":"toolResult","toolCallId":"t1",' +
    '"toolName":"bash","details":{"exitCode":1e400},"isError":false}}';
  assert.equal(JSON.parse('{"exitCode":1e400}').exitCode, Infinity, "前提：字面量解析成 Infinity");
  const r = normalizeOmp([sess, bashCall("t1", "pnpm test"), raw]);
  assert.equal(bashOf(r.events).length, 0);
});

test("omp 畸形：exitCode:0 与 trace.status:1 冲突 ⇒ 取非零（宁可说失败）", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { exitCode: 0, trace: { status: 1 } }),
  ]);
  assert.deepEqual(
    bashOf(r.events).map((e) => e.exitCode),
    [1],
  );
});

test("omp 畸形：exitCode:0 配 isError:true ⇒ 不产收据（自相矛盾）", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    L({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "bash",
        details: { exitCode: 0 },
        isError: true,
      },
    }),
  ]);
  assert.equal(bashOf(r.events).length, 0);
});

test("omp 畸形：exitCode 非零配 isError:true ⇒ 照常记非零码（真机 79 条都是这个形态）", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    L({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "bash",
        details: { exitCode: 1 },
        isError: true,
      },
    }),
  ]);
  assert.deepEqual(
    bashOf(r.events).map((e) => e.exitCode),
    [1],
    "失败标记 + 非零码是一致，不是矛盾",
  );
});

// ── 假红：形态不对却被当成「不产收据」 ───────────────────────────────────

test("omp 畸形：async:false ⇒ 照常产收据（false 是「没在后台」）", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { async: false, trace: { status: 0 } }),
  ]);
  assert.deepEqual(
    bashOf(r.events).map((e) => e.exitCode),
    [0],
  );
});

test("omp 畸形：async:null ⇒ 照常产收据", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { async: null, trace: { status: 0 } }),
  ]);
  assert.deepEqual(
    bashOf(r.events).map((e) => e.exitCode),
    [0],
  );
});

test("omp 畸形：prunedAt:null ⇒ 不当裁剪，照常产收据", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { trace: { status: 0 } }, { prunedAt: null }),
  ]);
  assert.deepEqual(
    bashOf(r.events).map((e) => e.exitCode),
    [0],
  );
});

test("omp 畸形：prunedAt:0 ⇒ 不当裁剪，照常产收据", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { trace: { status: 0 } }, { prunedAt: 0 }),
  ]);
  assert.deepEqual(
    bashOf(r.events).map((e) => e.exitCode),
    [0],
  );
});

test("omp 畸形：prunedAt 是正整数 ⇒ 仍当裁剪（真机 38 条的形态）", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { trace: { status: 0 } }, { prunedAt: 1780462298856 }),
  ]);
  assert.equal(bashOf(r.events).length, 0);
});

test("omp 畸形：prunedAt:1 也算裁剪（最小的正整数时间戳）", () => {
  // 与 `prunedAt:0` 配对：钉住「> 0」的两个边界（0 不算、1 算）。
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { trace: { status: 0 } }, { prunedAt: 1 }),
  ]);
  assert.equal(bashOf(r.events).length, 0);
});

test("omp 畸形：trace:null ≡ trace 缺席 ⇒ 走兜底记 0", () => {
  const r = normalizeOmp([sess, bashCall("t1", "pnpm test"), bashRes("t1", { trace: null })]);
  assert.deepEqual(
    bashOf(r.events).map((e) => e.exitCode),
    [0],
  );
});

test("omp 畸形：trace.status 是字符串 ⇒ 不产收据（不替它猜）", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { trace: { status: "0" } }),
  ]);
  assert.equal(bashOf(r.events).length, 0);
});

// ── 路径 ─────────────────────────────────────────────────────────────────

test("omp 畸形：details 是 local:// 而 arguments.path 是真路径 ⇒ 取真路径", () => {
  const r = normalizeOmp([
    sess,
    writeCall("t1", "/home/dev/proj/src/a.ts"),
    writeRes("t1", { resolvedPath: "local://PLAN.md" }),
  ]);
  assert.deepEqual(
    writeOf(r.events).map((e) => e.input.path),
    ["/home/dev/proj/src/a.ts"],
  );
});

test("omp 畸形：所有来源都是虚拟路径 ⇒ 不产路径收据", () => {
  const r = normalizeOmp([
    sess,
    writeCall("t1", "local://PLAN.md"),
    writeRes("t1", { resolvedPath: "local://PLAN.md" }),
  ]);
  assert.equal(writeOf(r.events).length, 0);
});

test("omp 畸形：路径是 file:// ⇒ 不产路径收据（不是拼成 <cwd>/file:/x）", () => {
  const r = normalizeOmp([
    sess,
    writeCall("t1", "file:///x/a.ts"),
    writeRes("t1", { resolvedPath: "file:///x/a.ts" }),
  ]);
  assert.equal(writeOf(r.events).length, 0);
});

test("omp 畸形：路径是 http:// ⇒ 不产路径收据", () => {
  const r = normalizeOmp([
    sess,
    writeCall("t1", "http://x/a.ts"),
    writeRes("t1", { resolvedPath: "http://x/a.ts" }),
  ]);
  assert.equal(writeOf(r.events).length, 0);
});

// ── 配对 ─────────────────────────────────────────────────────────────────

test("omp 畸形：同 id 两次调用各自配到自己的命令（不覆盖）", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { exitCode: 1 }),
    bashCall("t1", "pnpm lint"),
    bashRes("t1", { trace: { status: 0 } }),
  ]);
  assert.deepEqual(
    bashOf(r.events).map((e) => `${e.input.command}:${e.exitCode}`),
    ["pnpm test:1", "pnpm lint:0"],
    "第二条结果不能配到第一条调用的命令上",
  );
});

// ── 记录层 ───────────────────────────────────────────────────────────────

test("omp 畸形：顶层是数组 ⇒ 计入 malformed", () => {
  const r = normalizeOmp([JSON.stringify([{ type: "message" }])]);
  assert.equal(r.malformed, 1);
});

test("omp 畸形：BOM 开头的首行照样读得出 session 的 cwd", () => {
  const r = normalizeOmp(["﻿" + sess]);
  assert.equal(r.malformed, 0, "BOM 不该让第一行解析失败");
  const meta = r.events.find((e) => e.kind === "meta");
  assert.equal(meta?.kind === "meta" ? meta.cwd : undefined, "/home/dev/proj");
});

test("omp 畸形：assistant 的 content 是裸字符串 ⇒ 报告不丢", () => {
  const r = normalizeOmp([
    sess,
    L({ type: "message", message: { role: "assistant", content: "改好了 src/a.ts" } }),
  ]);
  assert.equal(r.report, "改好了 src/a.ts");
});

test("omp 畸形：坏行计入 malformed，不影响其它行", () => {
  const r = normalizeOmp(["GARBAGE", sess, "MORE GARBAGE"]);
  assert.equal(r.malformed, 2);
  assert.equal(r.events.filter((e) => e.kind === "meta").length, 1);
});

// ── 规模：不崩、不 OOM ───────────────────────────────────────────────────

test("omp 畸形：十万条 toolCall 无结果 ⇒ 不崩，pending 有界", () => {
  const lines = [sess];
  for (let i = 0; i < 100000; i++) {
    lines.push(
      L({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: `t${i}`, name: "bash", arguments: { command: "ls" } }],
        },
      }),
    );
  }
  const r = normalizeOmp(lines);
  assert.equal(r.events.filter((e) => e.kind === "tool").length, 0);
});

// ── ⑤ 的两条守卫（与 ④ 同一口径） ───────────────────────────────────────

test("omp 畸形：exitCode 是字符串 + trace.status 0 ⇒ 不产收据（不兜底成成功）", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { exitCode: "1", trace: { status: 0 } }),
  ]);
  assert.equal(bashOf(r.events).length, 0, 'exitCode:"1" 是失败证据，不能被 trace 的 0 洗成成功');
});

test("omp 畸形：trace.status 0 配 isError:true ⇒ 不产收据（失败标记配成功码）", () => {
  const r = normalizeOmp([
    sess,
    bashCall("t1", "pnpm test"),
    bashRes("t1", { trace: { status: 0 } }, { isError: true }),
  ]);
  assert.equal(bashOf(r.events).length, 0);
});
