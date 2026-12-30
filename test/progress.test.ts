// child_progress 卡 1：常量/契约、strict 白名单、host start/end 配对、core gate、引擎通路。
//
// 等价变异说明：本文件刻意让 minIntervalMs / maxPerSession 覆盖值用到 0，
// 使数值默认值上的 `=== undefined` 分支与 `??` 变体在 0 上产生分歧，不留假等价。

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CHILD_PROGRESS_TOOL_NAME } from "../src/core/child-contract.ts";
import type { ChildProgress } from "../src/core/child-contract.ts";
import type { ChildHandle, ChildHost } from "../src/core/child.ts";
import { describeConfig, mergeConfigs, parseConfig, resolveConfig } from "../src/core/config.ts";
import { TaskEngine } from "../src/core/engine.ts";
import type { EngineDeps } from "../src/core/engine.ts";
import type { MachineReader, MachineSpec } from "../src/core/pool.ts";
import type { TaskProgress } from "../src/core/progress.ts";
import {
  PROGRESS_BODY_MAX_CHARS,
  PROGRESS_MAX_PER_CHILD,
  PROGRESS_MAX_PER_SESSION,
  PROGRESS_MIN_INTERVAL_MS,
  PROGRESS_TITLE_MAX_CHARS,
  ProgressGate,
} from "../src/core/progress.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { piChildHost } from "../src/host/pi-host.ts";
import { buildPiArgv, CHILD_PROGRESS_SCHEMA, createStreamParser } from "../src/host/pi-protocol.ts";
import entry, { startSession } from "../src/index.ts";
import {
  attachTuiSurface,
  PROGRESS_ENTRY_TYPE,
  PROGRESS_PREFIX,
  PROGRESS_WIDGET_KEY,
  progressDisplayColumns,
  progressTaskLabel,
  renderProgressEntry,
  renderProgressLines,
  TUI_WIDGET_KEY,
} from "../src/tui.ts";
import { fakeChildHost } from "./helpers/child-host.ts";

function toolEvent(type: string, fields: Record<string, unknown>): string {
  return JSON.stringify({ type, ...fields });
}

function startLine(
  callId: unknown,
  title: unknown,
  body: unknown,
  toolName = "child_progress",
): string {
  return toolEvent("tool_execution_start", { toolCallId: callId, toolName, args: { title, body } });
}

function endLine(callId: unknown, extra: Record<string, unknown> = { isError: false }): string {
  return toolEvent("tool_execution_end", {
    toolCallId: callId,
    toolName: "child_progress",
    ...extra,
  });
}

// ── 契约与常量 ─────────────────────────────────────────────────────────────

test("进展契约：常量与 CHILD_PROGRESS_SCHEMA 长度/必填一致", () => {
  assert.equal(CHILD_PROGRESS_TOOL_NAME, "child_progress");
  assert.equal(PROGRESS_TITLE_MAX_CHARS, 80);
  assert.equal(PROGRESS_BODY_MAX_CHARS, 600);
  assert.equal(PROGRESS_MIN_INTERVAL_MS, 15_000);
  assert.equal(PROGRESS_MAX_PER_CHILD, 12);
  assert.equal(PROGRESS_MAX_PER_SESSION, 200);
  assert.equal(CHILD_PROGRESS_SCHEMA.type, "object");
  assert.deepEqual(CHILD_PROGRESS_SCHEMA.required, ["title", "body"]);
  assert.deepEqual(CHILD_PROGRESS_SCHEMA.properties.title, {
    type: "string",
    minLength: 1,
    maxLength: PROGRESS_TITLE_MAX_CHARS,
  });
  assert.deepEqual(CHILD_PROGRESS_SCHEMA.properties.body, {
    type: "string",
    minLength: 1,
    maxLength: PROGRESS_BODY_MAX_CHARS,
  });
});

// ── strict 白名单 ───────────────────────────────────────────────────────────

test("进展白名单：strict 档 --tools 含 child_progress 且不含写工具（含 ast_edit）；非 strict 不带 --tools", () => {
  const strictArgv = buildPiArgv({ task: "t", readOnly: "strict" });
  const idx = strictArgv.indexOf("--tools");
  assert.notEqual(idx, -1, "strict 档必须发 --tools");
  const tools = (strictArgv[idx + 1] ?? "").split(",");
  assert.ok(tools.includes(CHILD_PROGRESS_TOOL_NAME), "--tools 里要有 child_progress");
  assert.ok(tools.includes("child_report"), "原回执工具不能丢");
  assert.ok(!tools.includes("ast_edit"), "strict 白名单不得含可写工具 ast_edit");
  for (const writeTool of ["edit", "write", "bash"]) {
    assert.ok(!tools.includes(writeTool), `strict 白名单不该含 ${writeTool}`);
  }
  const lenientArgv = buildPiArgv({ task: "t", readOnly: "lenient" });
  assert.equal(lenientArgv.includes("--tools"), false, "非 strict 不发 --tools");
});

// ── host start/end 配对 ─────────────────────────────────────────────────────

test("进展配对：有效 start + 成功 end 恰回调 1 次（干净 ChildProgress），自然计入 tools 但不产路径/命令/工具收据", () => {
  const got: ChildProgress[] = [];
  const parser = createStreamParser(undefined, (p) => got.push(p));
  parser.push(
    [
      toolEvent("tool_execution_start", {
        toolCallId: "c1",
        toolName: "child_progress",
        args: { title: "里程碑 1", body: "完成解析", path: "/tmp/forged", command: "false" },
      }),
      toolEvent("tool_execution_end", {
        toolCallId: "c1",
        toolName: "child_progress",
        isError: false,
        result: { structuredContent: { exit_code: 0 } },
      }),
    ].join("\n") + "\n",
  );
  assert.deepEqual(got, [{ title: "里程碑 1", body: "完成解析" }]);
  assert.equal(parser.openTools(), 0);
  const parsed = parser.finish();
  assert.equal(parsed.delivery.tools[CHILD_PROGRESS_TOOL_NAME], 1, "只自然计入工具计数");
  assert.deepEqual(parsed.delivery.paths, [], "child_progress 多带 path 也不伪造路径收据");
  assert.deepEqual(parsed.delivery.commands, [], "child_progress 多带 command 也不伪造命令收据");
  assert.deepEqual(parsed.delivery.toolCalls ?? [], [], "child_progress 不进工具收据维度");
});

test("进展配对：isError=true、非零 exit_code 或结局 unknown 的 end 均不回调", () => {
  const got: ChildProgress[] = [];
  const parser = createStreamParser(undefined, (p) => got.push(p));
  const lines = [
    startLine("fail1", "t", "b"),
    endLine("fail1", { isError: true }),
    startLine("fail2", "t", "b"),
    endLine("fail2", { isError: true, result: { structuredContent: { exit_code: 0 } } }),
    startLine("fail3", "t", "b"),
    endLine("fail3", { result: { structuredContent: { exit_code: 2 } } }),
    startLine("unk1", "t", "b"),
    endLine("unk1", {}),
    startLine("unk2", "t", "b"),
    endLine("unk2", { result: {} }),
  ];
  parser.push(lines.join("\n") + "\n");
  assert.deepEqual(got, []);

  // 正对照：顶层缺 isError 但 result.isError === false（且无退出码冲突）算 ok
  parser.push(
    [
      startLine("ok1", "真成了", "ok"),
      endLine("ok1", { result: { isError: false } }),
      startLine("ok2", "exit0", "ok"),
      endLine("ok2", { result: { isError: false, structuredContent: { exit_code: 0 } } }),
    ].join("\n") + "\n",
  );
  assert.deepEqual(got, [
    { title: "真成了", body: "ok" },
    { title: "exit0", body: "ok" },
  ]);
});

test("进展配对：别的工具名即使 start+end 成功也不回调 onProgress", () => {
  const got: ChildProgress[] = [];
  const parser = createStreamParser(undefined, (p) => got.push(p));
  parser.push(
    [
      startLine("r1", "读", "文件", "read"),
      endLine("r1", { isError: false }),
      startLine("cr1", "报", "告", "child_report"),
      endLine("cr1", { isError: false }),
    ].join("\n") + "\n",
  );
  assert.deepEqual(got, []);
});

test("进展配对：args 缺字段/类型错或无 toolCallId 时不暂存", () => {
  const got: ChildProgress[] = [];
  const parser = createStreamParser(undefined, (p) => got.push(p));
  const raw = [
    toolEvent("tool_execution_start", { toolCallId: "noargs", toolName: "child_progress" }),
    toolEvent("tool_execution_start", {
      toolCallId: "onlytitle",
      toolName: "child_progress",
      args: { title: "只有标题" },
    }),
    toolEvent("tool_execution_start", {
      toolCallId: "onlybody",
      toolName: "child_progress",
      args: { body: "只有正文" },
    }),
    toolEvent("tool_execution_start", {
      toolCallId: "numtitle",
      toolName: "child_progress",
      args: { title: 123, body: "x" },
    }),
    toolEvent("tool_execution_start", {
      toolCallId: "nullbody",
      toolName: "child_progress",
      args: { title: "x", body: null },
    }),
    startLine(undefined, "无 id", "x"),
    startLine("", "空 id", "x"),
    startLine(42, "数字 id", "x"),
    toolEvent("tool_execution_start", {
      toolCallId: 42,
      toolName: "child_progress",
      args: { title: "数字 id", body: "x" },
    }),
    // 每个非法 start 都配一条「成功 end」：证明它在暂存阶段就被拒，而不是没收到 end
    endLine("noargs", { isError: false }),
    endLine("onlytitle", { isError: false }),
    endLine("onlybody", { isError: false }),
    endLine("numtitle", { isError: false }),
    endLine("nullbody", { isError: false }),
    startLine("good", "好的", "成对"),
    toolEvent("tool_execution_end", { toolName: "child_progress", isError: false }),
    endLine(42, { isError: false }),
    endLine("", { isError: false }),
    endLine("good", { isError: false }),
  ].join("\n");
  parser.push(raw + "\n");
  assert.deepEqual(got, [{ title: "好的", body: "成对" }]);
});

test("进展配对：缺 end、end 无对应 start 均不发；end 后删除配对，重复 end 只发一次", () => {
  const got: ChildProgress[] = [];
  const parser = createStreamParser(undefined, (p) => got.push(p));
  parser.push(
    [
      startLine("open1", "没 end", "x"),
      endLine("ghost", { isError: false }),
      startLine("dup", "只一次", "x"),
      endLine("dup", { isError: false }),
      endLine("dup", { isError: false }),
    ].join("\n") + "\n",
  );
  assert.deepEqual(got, [{ title: "只一次", body: "x" }]);
  assert.deepEqual(parser.finish().delivery.toolCalls ?? [], []);
});

test("进展配对：跨 chunk 任意断行（含末行无换行由 finish 冲刷）仍恰 1 次，不传 onProgress 也不崩", () => {
  const line = `${startLine("cross-1", "跨块标题", "跨块正文")}\n${endLine("cross-1", { isError: false })}`;
  for (const size of [1, 2, 3, 7, 17, 64, 512]) {
    const got: ChildProgress[] = [];
    const parser = createStreamParser(undefined, (p) => got.push(p));
    for (let i = 0; i < line.length; i += size) {
      parser.push(line.slice(i, i + size));
    }
    assert.deepEqual(got, [], `块大小 ${size}：finish 前末行未换行不该提前吐`);
    parser.finish();
    assert.deepEqual(got, [{ title: "跨块标题", body: "跨块正文" }], `块大小 ${size}`);
  }

  const plain = createStreamParser();
  plain.push(line + "\n");
  const parsed = plain.finish();
  assert.equal(parsed.delivery.tools[CHILD_PROGRESS_TOOL_NAME], 1);
  assert.equal(plain.openTools(), 0);
});

test("进展 host 工厂：piChildHost 的 parser(opts) 透传 onProgress，parser 对 start 入参防御性限长", () => {
  const host = piChildHost();
  const got: ChildProgress[] = [];
  const parser = host.parser({ onProgress: (p) => got.push(p) });
  const longTitle = "t".repeat(PROGRESS_TITLE_MAX_CHARS + 50);
  const longBody = "b".repeat(PROGRESS_BODY_MAX_CHARS + 50);
  parser.push(
    [startLine("long", longTitle, longBody), endLine("long", { isError: false })].join("\n") + "\n",
  );
  assert.equal(got.length, 1);
  assert.equal(got[0]?.title.length, PROGRESS_TITLE_MAX_CHARS);
  assert.equal(got[0]?.body.length, PROGRESS_BODY_MAX_CHARS);

  const noCb = host.parser();
  assert.doesNotThrow(() => {
    noCb.push(startLine("x", "a", "b") + "\n" + endLine("x") + "\n");
    noCb.finish();
  });
});

// ── ProgressGate 纯模块 ─────────────────────────────────────────────────────

test("进展 gate 清洗与截断：剥 ANSI/C1 CSI/OSC 与 C0/DEL/C1 控制符、留换行与制表，title≤80/body≤600", () => {
  const gate = new ProgressGate();
  const res = gate.accept("t1", {
    title: `\u001b[31m红标题\u001b[0m\u001b]0;evil\u0007\u001b]0;evil2\u001b\\x\u009b32m`,
    body: ` 第一行\n\t第二行\u0000\u0007\u0008\u000b\u000c\u000e\u001b\r\x7f\u0085 尾 \u001b[2J\u001b]0;osc\u0007`,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.value.title, "红标题x");
  assert.equal(res.value.body, "第一行\n\t第二行 尾");
  assert.equal(res.value.at > 0, true);

  const long = gate.accept("t2", {
    title: "题".repeat(100),
    body: "文".repeat(700),
  });
  assert.equal(long.ok, true);
  if (!long.ok) return;
  assert.equal(long.value.title.length, PROGRESS_TITLE_MAX_CHARS);
  assert.equal(long.value.body.length, PROGRESS_BODY_MAX_CHARS);

  // 边界：恰好 80 / 600 字不截
  const exact = new ProgressGate().accept("t3", {
    title: "a".repeat(80),
    body: "b".repeat(600),
  });
  assert.equal(exact.ok, true);
  if (exact.ok) {
    assert.equal(exact.value.title.length, 80);
    assert.equal(exact.value.body.length, 600);
  }
});

test("进展 gate 空卡丢弃：清洗后 title 或 body 为空则丢并计 empty，不抛错", () => {
  const gate = new ProgressGate();
  assert.deepEqual(gate.accept("t", { title: "\u001b[31m\u0000", body: "有正文" }), {
    ok: false,
    reason: "empty",
  });
  assert.deepEqual(gate.accept("t", { title: "有标题", body: "  \n\t \u001b[0m " }), {
    ok: false,
    reason: "empty",
  });
  assert.equal(gate.dropped.empty, 2);
  assert.equal(gate.dropped.rate_limited, 0);
});

test("进展 gate 限频：首条立即放行，14_999ms 丢弃计 rate_limited，恰好 15_000ms 放行", () => {
  let now = 50_000;
  const gate = new ProgressGate({ now: () => now });
  const first = gate.accept("c1", { title: "第一条", body: "b1" });
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.value.at, 50_000);

  now = 64_999; // 距首条放行 14_999ms
  const early = gate.accept("c1", { title: "第二条", body: "b2" });
  assert.equal(early.ok, false);
  if (!early.ok) assert.equal(early.reason, "rate_limited");
  assert.equal(gate.dropped.rate_limited, 1);

  // 被拒的那条不许刷新限频时钟：115_000 距首条恰好 15_000ms ⇒ 放行
  now = 65_000;
  const onTime = gate.accept("c1", { title: "第三条", body: "b3" });
  assert.equal(onTime.ok, true);

  // 别的 child 有自己的首条豁免，互不挤限频
  const other = gate.accept("c2", { title: "别家首条", body: "b" });
  assert.equal(other.ok, true);

  // 自定义 minIntervalMs: 0 关掉限频（同时钉住默认值不走 || 分支）
  const zeroGate = new ProgressGate({ minIntervalMs: 0, now: () => now });
  assert.equal(zeroGate.accept("c1", { title: "a", body: "b" }).ok, true);
  assert.equal(zeroGate.accept("c1", { title: "b", body: "c" }).ok, true);
});

test("进展 gate 去重：与上一条已放行卡相同（含清洗后相同）计 duplicate 丢弃；被拒卡不更新上一条与限频时钟", () => {
  let now = 1_000;
  const gate = new ProgressGate({ now: () => now });
  assert.equal(gate.accept("c1", { title: "进度 A", body: "正文 A" }).ok, true);

  // 清洗后与上一条相同（多出来的 ANSI/首尾空白被剥掉）⇒ 仍是重复
  now = 30_000;
  const dup = gate.accept("c1", { title: "  \u001b[32m进度 A\u001b[0m ", body: "正文 A\n" });
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.reason, "duplicate");
  assert.equal(gate.dropped.duplicate, 1);

  // 别家 child 发同文本不受 c1 去重影响
  assert.equal(gate.accept("c2", { title: "进度 A", body: "正文 A" }).ok, true);

  // 被拒的 B（超限频，now=10_000 距 1_000 不足 15s）不能覆盖「上一条已放行」
  now = 10_000;
  assert.equal(gate.accept("c1", { title: "进度 B", body: "正文 B" }).ok, false);
  now = 60_000;
  const againA = gate.accept("c1", { title: "进度 A", body: "正文 A" });
  assert.equal(againA.ok, false);
  if (!againA.ok) assert.equal(againA.reason, "duplicate");

  // 真正不同的卡过了 15s 照常放行（去重不误伤新内容）
  const cardB = gate.accept("c1", { title: "进度 B2", body: "正文 B" });
  assert.equal(cardB.ok, true);

  // 默认无 now 注入也能跑（Date.now 兜底路径）
  assert.equal(new ProgressGate().accept("c", { title: "t", body: "b" }).ok, true);
});

test("进展 gate 每孩配额：默认每孩 12 条，第 13 条计 child_quota 丢弃且隔时再久也不补；别的孩不受影响", () => {
  let now = 0;
  const gate = new ProgressGate({ now: () => now });
  for (let i = 1; i <= 12; i++) {
    const r = gate.accept("c1", { title: `第 ${i} 条`, body: `body ${i}` });
    assert.equal(r.ok, true, `第 ${i} 条应放行`);
    now += PROGRESS_MIN_INTERVAL_MS;
  }
  const thirteenth = gate.accept("c1", { title: "第 13 条", body: "超了" });
  assert.equal(thirteenth.ok, false);
  if (!thirteenth.ok) assert.equal(thirteenth.reason, "child_quota");
  assert.equal(gate.dropped.child_quota, 1);

  // 时间再久也不重置配额；同一张重复卡在配额满后先撞配额（都拒，计数在 child_quota）
  now += 10 * PROGRESS_MIN_INTERVAL_MS;
  assert.equal(gate.accept("c1", { title: "第 14 条", body: "还超" }).ok, false);

  assert.equal(gate.accept("c2", { title: "c2 首条", body: "b" }).ok, true);

  // maxPerChild 显式给 0 ⇒ 一张都不放（钉住 === undefined 与 || 的区别）
  const zero = new ProgressGate({ maxPerChild: 0, minIntervalMs: 0, now: () => now });
  const z = zero.accept("c", { title: "t", body: "b" });
  assert.equal(z.ok, false);
  if (!z.ok) assert.equal(z.reason, "child_quota");

  // maxPerChild: 1 ⇒ 首条必须放行、第二条拒绝（钉住新孩 prevCount 的 0 不被当成 1）
  const one = new ProgressGate({ maxPerChild: 1, minIntervalMs: 0, now: () => now });
  assert.equal(one.accept("fresh", { title: "首条", body: "b" }).ok, true);
  assert.equal(one.accept("fresh", { title: "第二条", body: "b" }).ok, false);
});

test("进展 gate 会话配额：默认跨孩合计 200 条封顶（第 201 条计 session_quota），minIntervalMs/maxPerSession 可覆盖为 0", () => {
  let now = 1_000;
  const gate = new ProgressGate({ minIntervalMs: 0, now: () => now });
  // 20 个孩子 × 10 条 = 200（每孩不到 12，专门只撞会话配额）
  for (let c = 0; c < 20; c++) {
    for (let i = 0; i < 10; i++) {
      const r = gate.accept(`child-${c}`, { title: `卡 ${i}`, body: "正文" });
      assert.equal(r.ok, true, `child ${c} 第 ${i} 条应放行`);
      now += 1;
    }
  }
  const over = gate.accept("brand-new-child", { title: "第 201 条", body: "超会话" });
  assert.equal(over.ok, false);
  if (!over.ok) assert.equal(over.reason, "session_quota");
  assert.equal(gate.dropped.session_quota, 1);
  // 超会话配额后老孩子同样被拒，不抛错
  assert.equal(gate.accept("child-0", { title: "再来一张", body: "b" }).ok, false);

  const zero = new ProgressGate({ maxPerSession: 0, minIntervalMs: 0, now: () => now });
  const z = zero.accept("c", { title: "t", body: "b" });
  assert.equal(z.ok, false);
  if (!z.ok) assert.equal(z.reason, "session_quota");
});

// ── 引擎通路（假 spawn + 可控时钟，不跑真 pi）────────────────────────────────

const SPEC: MachineSpec = { totalBytes: 24 * 1024 ** 3, cpus: 10 };
const machineReader: MachineReader = {
  readSpec: () => SPEC,
  readAvailable: () => 5 * 1024 ** 3,
};

interface ChildRig {
  handle: ChildHandle;
  push(text: string): void;
  exit(code?: number): void;
  killedWith: string[];
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function setupEngine(progressGate?: EngineDeps["progressGate"]) {
  let now = 1_000_000;
  const rigs: ChildRig[] = [];
  const lateParserCallbacks: Array<(p: ChildProgress) => void> = [];

  const spawn = (): ChildHandle => {
    let outCb: ((chunk: string) => void) | undefined;
    let exitCb: ((code: number, stderr: string) => void) | undefined;
    const killedWith: string[] = [];
    const rig: ChildRig = {
      handle: {
        pid: 10_000 + rigs.length,
        onOutput: (cb) => {
          outCb = cb;
        },
        onExit: (cb) => {
          exitCb = cb;
        },
        kill: (sig) => {
          killedWith.push(sig);
        },
      },
      push: (text) => outCb?.(text),
      exit: (code = 0) => exitCb?.(code, ""),
      killedWith,
    };
    rigs.push(rig);
    return rig.handle;
  };

  const host: ChildHost = {
    ...fakeChildHost(spawn),
    parser: (opts) => {
      if (opts?.onProgress) lateParserCallbacks.push(opts.onProgress);
      return createStreamParser(undefined, opts?.onProgress);
    },
  };

  const registry = new TaskRegistry();
  const engine = new TaskEngine({
    registry,
    machineReader,
    host,
    hostMode: "long-lived",
    now: () => now,
    ...(progressGate === undefined ? {} : { progressGate }),
  });

  return {
    engine,
    registry,
    rigs,
    lateParserCallbacks,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

async function startRunningChild(env: ReturnType<typeof setupEngine>, task = "报进展") {
  const outcome = await env.engine.dispatch({ task });
  assert.ok("taskId" in outcome, `派发应被受理：${JSON.stringify(outcome)}`);
  const taskId = outcome.taskId;
  for (let i = 0; i < 40 && env.lateParserCallbacks.length === 0; i++) {
    await flushMicrotasks(1);
  }
  assert.equal(env.rigs.length, 1);
  assert.equal(env.lateParserCallbacks.length, 1);
  assert.equal(env.registry.get(taskId)?.status, "running");
  return { taskId, rig: env.rigs[0]! };
}

test("引擎进展通路：运行中按 taskId 发出已过 gate 的进展（带 at 与清洗后文本），子进程退出后迟到回调丢弃", async () => {
  const env = setupEngine();
  const got: Array<{ taskId: string; title: string; body: string; at: number }> = [];
  const off = env.engine.onProgress((p) => got.push(p));
  try {
    const { taskId, rig } = await startRunningChild(env);
    const atFirst = env.now();
    rig.push(`${startLine("k1", "\u001b[31m里程碑 A\u001b[0m", "完成一半")}\n${endLine("k1")}\n`);
    assert.deepEqual(got, [{ taskId, title: "里程碑 A", body: "完成一半", at: atFirst }]);

    // 子进程 close：parser.finish() 冲刷出末尾无换行的进展仍要发出，此后才 settled
    const tailAt = env.now();
    env.advance(16_000);
    const tail = `${startLine("k2", "收尾前最后一条", "尾行")}\n${endLine("k2")}`;
    rig.push(tail); // 不带换行：留在 parser buffer 里等 finish()
    rig.exit(0);
    await flushMicrotasks(20);
    assert.deepEqual(got, [
      { taskId, title: "里程碑 A", body: "完成一半", at: atFirst },
      { taskId, title: "收尾前最后一条", body: "尾行", at: tailAt + 16_000 },
    ]);

    // 退出后：迟到的 stdout 与宿主直接回调的迟到事件都丢
    rig.push(`${startLine("late1", "迟到流", "x")}\n${endLine("late1")}\n`);
    for (const cb of env.lateParserCallbacks) cb({ title: "迟到回调", body: "x" });
    await flushMicrotasks();
    assert.equal(got.length, 2);
  } finally {
    off();
    await env.engine.shutdown();
  }
});

test("引擎进展通路：宿主 parser 透传真实 JSONL 时失败 end 不报、gate 节流在引擎内生效", async () => {
  const env = setupEngine();
  const got: string[] = [];
  const off = env.engine.onProgress((p) => got.push(`${p.taskId}:${p.title}:${p.body}`));
  try {
    const { taskId, rig } = await startRunningChild(env);
    rig.push(
      [
        startLine("bad", "失败的调用", "不该出现"),
        endLine("bad", { isError: true }),
        startLine("g1", "第一条", "正文一"),
        endLine("g1"),
        startLine("g2", "15s 内第二条", "被节流"),
        endLine("g2"),
      ].join("\n") + "\n",
    );
    assert.deepEqual(got, [`${taskId}:第一条:正文一`]);

    // 时钟满 15s 后不同内容放行；gate 在引擎里接线不是摆设
    env.advance(15_000);
    for (const cb of env.lateParserCallbacks) cb({ title: "满 15s", body: "正文二" });
    assert.deepEqual(got, [`${taskId}:第一条:正文一`, `${taskId}:满 15s:正文二`]);
  } finally {
    off();
    await env.engine.shutdown();
  }
});

test("引擎进展通路：退出后 finish 与 status 都未变的微任务窗口内，迟到回调被 settled 单独拦住", async () => {
  // 关掉 gate 限频（minIntervalMs: 0），保证下面只由 settled 这一位决定放行与否。
  const env = setupEngine({ minIntervalMs: 0 });
  const got: string[] = [];
  const off = env.engine.onProgress((p) => got.push(p.title));
  try {
    await startRunningChild(env);
    env.lateParserCallbacks.forEach((cb) => cb({ title: "在飞", body: "a" }));
    assert.deepEqual(got, ["在飞"]);

    // close 把引擎唤醒排进微任务 C；M 排在 C 之后。C 同步跑完 parser.finish()、置 settled=true，
    // 然后在 `await this.#steerTail` 处让出 ⇒ M 执行时 registry 仍是 running、settled 已为 true。
    const taskId = env.registry.list()[0]!.id;
    const cb = env.lateParserCallbacks[0]!;
    env.rigs[0]!.exit(0);
    queueMicrotask(() => cb({ title: "settled 后微任务", body: "b" }));
    assert.equal(env.registry.get(taskId)?.status, "running");
    await flushMicrotasks(20);
    assert.deepEqual(got, ["在飞"], "settled 之后（即使记录状态尚未落终态）不再发进展");
  } finally {
    off();
    await env.engine.shutdown();
  }
});

test("引擎进展通路：shutdown 与任务叫停（stopping）后迟到进展丢弃，不影响孩子成败记录", async () => {
  // 1) stopping（已发 SIGTERM 但进程还没 close）时不再发进展（minIntervalMs:0 关掉限频干扰）
  const env1 = setupEngine({ minIntervalMs: 0 });
  const got1: unknown[] = [];
  env1.engine.onProgress((p) => got1.push(p));
  try {
    const { taskId } = await startRunningChild(env1);
    env1.lateParserCallbacks.forEach((cb) => cb({ title: "在跑", body: "1" }));
    assert.equal(got1.length, 1);
    await env1.engine.stop(taskId, "测试叫停");
    assert.equal(env1.registry.get(taskId)?.status, "stopping");
    env1.lateParserCallbacks.forEach((cb) => cb({ title: "叫停后", body: "2" }));
    assert.equal(got1.length, 1);
  } finally {
    await env1.engine.shutdown();
  }

  // 2) shutdown() 后即使孩子还没退出，迟到的解析回调也一律丢
  const env2 = setupEngine({ minIntervalMs: 0 });
  const got2: unknown[] = [];
  env2.engine.onProgress((p) => got2.push(p));
  const { rig } = await startRunningChild(env2);
  env2.lateParserCallbacks.forEach((cb) => cb({ title: "关机前", body: "1" }));
  assert.equal(got2.length, 1);
  await env2.engine.shutdown();
  env2.lateParserCallbacks.forEach((cb) => cb({ title: "关机后", body: "2" }));
  assert.equal(got2.length, 1);
  rig.exit(0);
  await flushMicrotasks();
});

test("引擎进展通路：退订后不再收到、退订幂等；某订阅者抛错不影响其他订阅者", async () => {
  const env = setupEngine();
  const gotA: unknown[] = [];
  const gotB: unknown[] = [];
  try {
    const offA = env.engine.onProgress(() => {
      throw new Error("UI 炸了");
    });
    const offB = env.engine.onProgress((p) => gotA.push(p));
    const offC = env.engine.onProgress((p) => gotB.push(p));
    offB();
    offB(); // 幂等

    await startRunningChild(env);
    env.lateParserCallbacks.forEach((cb) => cb({ title: "只给 C", body: "x" }));
    assert.equal(gotA.length, 0);
    assert.equal(gotB.length, 1);
    offC();
    env.advance(20_000);
    env.lateParserCallbacks.forEach((cb) => cb({ title: "都没了", body: "x" }));
    assert.equal(gotA.length, 0);
    assert.equal(gotB.length, 1);
    offA();
    assert.doesNotThrow(() => offA());
  } finally {
    await env.engine.shutdown();
  }
});

// ── 卡 2：父 TUI 接线、生命周期守卫、配置开关与纯渲染 ──────────────────────

type ProgressListener = (progress: TaskProgress) => void;

function makeProgressFakePi(appendFails = false) {
  const handlers = new Map<string, Set<(...args: never[]) => unknown>>();
  const tools = new Map<string, Record<string, unknown>>();
  const renderers = new Map<string, (...args: never[]) => unknown>();
  let rendererCalls = 0;
  const appended: Array<{ customType: string; data: unknown }> = [];
  const sent: unknown[] = [];
  const pi = {
    on(event: string, handler: (...args: never[]) => unknown) {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
      return () => set.delete(handler);
    },
    registerTool(def: { name: string }) {
      tools.set(def.name, def as unknown as Record<string, unknown>);
    },
    registerCommand() {},
    registerMarkdownTransformer() {},
    registerEntryRenderer(type: string, fn: (...args: never[]) => unknown) {
      rendererCalls += 1;
      renderers.set(type, fn);
    },
    appendEntry(customType: string, data: unknown) {
      if (appendFails) throw new Error("session already closed");
      appended.push({ customType, data });
    },
    sendMessage(message: unknown) {
      sent.push(message);
    },
  };
  return { pi, handlers, tools, renderers, appended, sent, rendererCalls: () => rendererCalls };
}

function withTempHome(run: (home: string) => void | Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "dispatch-progress-tui-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  return Promise.resolve()
    .then(() => run(home))
    .finally(() => {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      rmSync(home, { recursive: true, force: true });
    });
}

/** 捕获 startSession 订阅的回调与活跃集合；active 集合用于验证 cleanup 真退订。 */
function captureProgressListeners() {
  const original = TaskEngine.prototype.onProgress;
  const active = new Set<ProgressListener>();
  const captured: ProgressListener[] = [];
  TaskEngine.prototype.onProgress = function (listener: ProgressListener) {
    active.add(listener);
    captured.push(listener);
    return () => active.delete(listener);
  };
  return {
    active,
    captured,
    restore() {
      TaskEngine.prototype.onProgress = original;
    },
  };
}

test("进展适配层：depth>0 注册 child_progress 纯 ack，工厂层渲染器只注册一次", () =>
  withTempHome(async (home) => {
    const oldDepth = process.env.PI_DISPATCH_DEPTH;
    process.env.PI_DISPATCH_DEPTH = "1";
    try {
      const fake = makeProgressFakePi();
      entry(fake.pi as never);
      const starts = [...(fake.handlers.get("session_start") ?? [])];
      assert.equal(starts.length, 1);
      await starts[0]!(undefined as never, { cwd: home, mode: "rpc" } as never);
      await starts[0]!(undefined as never, { cwd: home, mode: "rpc" } as never);
      assert.deepEqual([...fake.tools.keys()].sort(), ["child_progress", "child_report"]);
      assert.equal(fake.renderers.size, 1);
      assert.equal(fake.rendererCalls(), 1, "渲染器在工厂层只注册一次，不随 session_start 叠加");
      const progressTool = fake.tools.get(CHILD_PROGRESS_TOOL_NAME)! as {
        parameters: unknown;
        execute: (
          id: string,
          args: unknown,
        ) => Promise<{
          content: Array<{ type: string; text: string }>;
          details: { progress: unknown };
        }>;
      };
      assert.deepEqual(progressTool.parameters, CHILD_PROGRESS_SCHEMA);
      const args = { title: "里程碑", body: "协议联调完成" };
      const ack = await progressTool.execute("call-1", args);
      assert.deepEqual(ack.content, [{ type: "text", text: "progress received" }]);
      assert.deepEqual(ack.details, { progress: args });
    } finally {
      if (oldDepth === undefined) delete process.env.PI_DISPATCH_DEPTH;
      else process.env.PI_DISPATCH_DEPTH = oldDepth;
    }
  }));

test("进展卡片接线：tui 实时写 dispatch:progress 且 sendMessage=0，渲染器与纯函数均显示标题正文", () =>
  withTempHome((home) => {
    const listeners = captureProgressListeners();
    const fake = makeProgressFakePi();
    entry(fake.pi as never);
    try {
      const session = startSession(
        fake.pi as never,
        {
          cwd: home,
          mode: "tui",
          ui: { setWidget() {}, setStatus() {} },
        } as never,
      );
      try {
        assert.equal(listeners.active.size, 1);
        listeners.captured[0]!({
          taskId: "task-abcdef123",
          title: "里程碑甲",
          body: "协议验证正文已通过",
          at: 1_700_000_000_000,
        });
        assert.deepEqual(fake.appended, [
          {
            customType: PROGRESS_ENTRY_TYPE,
            data: {
              taskId: "task-abcdef123",
              title: "里程碑甲",
              body: "协议验证正文已通过",
              at: 1_700_000_000_000,
            },
          },
        ]);
        assert.equal(fake.sent.length, 0, "进展落卡绝不走 sendMessage");
        const renderer = fake.renderers.get(PROGRESS_ENTRY_TYPE)!;
        const theme = { fg: (_c: string, text: string) => text };
        const liveComponent = renderer(
          {
            type: "custom",
            customType: PROGRESS_ENTRY_TYPE,
            data: fake.appended[0]!.data,
          } as never,
          { expanded: false } as never,
          theme as never,
        );
        assert.ok(liveComponent === undefined, "同一条实时进展已进固定区，不再同时渲染进聊天");
        const component = renderer(
          {
            type: "custom",
            customType: PROGRESS_ENTRY_TYPE,
            data: structuredClone(fake.appended[0]!.data),
          } as never,
          { expanded: false } as never,
          theme as never,
        ) as { render(width: number): string[] };
        const rendered = component.render(120).join("\n");
        assert.ok(rendered.includes("里程碑甲") && rendered.includes("协议验证正文已通过"));
        assert.ok(!rendered.includes("task-abcdef123") && !rendered.includes("task-abc"));
        const plainLines = renderProgressLines(
          { taskId: "t-1", title: "T", body: "B", at: 1 },
          { fg: (_c, text) => text },
        );
        assert.deepEqual(plainLines, ["进展:T", "B"]);
        // appendEntry 抛错时静默吞掉，不影响派发
        const failing = makeProgressFakePi(true);
        const s2 = startSession(
          failing.pi as never,
          {
            cwd: home,
            mode: "tui",
            ui: { setWidget() {}, setStatus() {} },
          } as never,
        );
        listeners.captured.at(-1)!({ taskId: "x", title: "a", body: "b", at: 2 });
        s2.cleanup();
      } finally {
        session.cleanup();
      }
    } finally {
      listeners.restore();
    }
  }));

test("进展卡片守卫：cleanup 退订 + closed/代次守卫，旧回调在切会话后不写新旧会话", () =>
  withTempHome((home) => {
    const listeners = captureProgressListeners();
    const fake1 = makeProgressFakePi();
    const fake2 = makeProgressFakePi();
    try {
      const s1 = startSession(
        fake1.pi as never,
        {
          cwd: home,
          mode: "tui",
          ui: { setWidget() {}, setStatus() {} },
        } as never,
      );
      const late1 = listeners.captured[0]!;
      assert.equal(listeners.active.size, 1);
      s1.cleanup();
      assert.equal(listeners.active.size, 0, "cleanup 必须退订 engine 进展监听");

      const s2 = startSession(
        fake2.pi as never,
        {
          cwd: home,
          mode: "tui",
          ui: { setWidget() {}, setStatus() {} },
        } as never,
      );
      try {
        late1({ taskId: "old", title: "旧会话迟到", body: "不得落盘", at: 1 });
        assert.equal(fake1.appended.length, 0, "旧会话回调不得写旧 pi");
        assert.equal(fake2.appended.length, 0, "旧会话回调不得串进新会话");
        listeners.active.forEach((fn) =>
          fn({ taskId: "new", title: "新进展", body: "正文", at: 2 }),
        );
        assert.equal(fake2.appended.length, 1);
        assert.equal(fake1.appended.length, 0);
      } finally {
        s2.cleanup();
      }
    } finally {
      listeners.restore();
    }
  }));

test("进展卡片开关：progressUpdates=false 与非 tui 模式都不订阅不写，配置解析合并遵守布尔白名单", () =>
  withTempHome((home) => {
    const dir = join(home, ".pi", "dispatch");
    mkdirSync(dir, { recursive: true });
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ version: 1, progressUpdates: false }));
    const listeners = captureProgressListeners();
    try {
      const offFake = makeProgressFakePi();
      const offSession = startSession(
        offFake.pi as never,
        {
          cwd: home,
          mode: "tui",
          ui: { setWidget() {}, setStatus() {} },
        } as never,
      );
      assert.equal(listeners.captured.length, 0, "progressUpdates=false 不订阅");
      offSession.cleanup();

      writeFileSync(configPath, JSON.stringify({ version: 1, progressUpdates: true }));
      const rpcFake = makeProgressFakePi();
      const rpcSession = startSession(
        rpcFake.pi as never,
        {
          cwd: home,
          mode: "rpc",
        } as never,
      );
      assert.equal(listeners.captured.length, 0, "非 tui 模式不订阅");
      rpcSession.cleanup();

      const bad = parseConfig('{"version":1,"progressUpdates":"yes"}', "t.json");
      assert.equal(bad.ok, false, "非布尔 progressUpdates 拒绝");
      const merged = mergeConfigs(
        { version: 1, progressUpdates: true },
        { version: 1, progressUpdates: false },
      );
      assert.equal(resolveConfig(merged).progressUpdates, false, "项目层 false 覆盖全局 true");
      assert.equal(
        resolveConfig(mergeConfigs(undefined, { version: 1 })).progressUpdates,
        undefined,
      );
    } finally {
      listeners.restore();
    }
  }));

const TAG_RE = /<\/?(?:accent|text|muted)>/g;
const stripTags = (s: string): string => s.replaceAll(TAG_RE, "");
const taggedTheme = {
  fg: (color: "accent" | "text" | "muted", text: string): string => `<${color}>${text}</${color}>`,
};

test("进展卡片文案：首行字面进展:开头（ASCII冒号）、title 正文色、label/正文 muted、不显示裸 ID，旧记录兼容", () => {
  const calls: Array<{ color: string; text: string }> = [];
  const theme = {
    fg(color: "accent" | "text" | "muted", text: string): string {
      calls.push({ color, text });
      return taggedTheme.fg(color, text);
    },
  };
  const lines = renderProgressLines(
    {
      taskId: "task-xyz-999999",
      title: "接口联调通了",
      label: "登录联调",
      body: "正文第一行",
      at: 1,
    },
    theme,
    120,
  );
  assert.equal(stripTags(lines[0]!), "进展:接口联调通了 · 登录联调");
  assert.equal(lines[0], "<text>进展:</text><text>接口联调通了</text><muted> · 登录联调</muted>");
  assert.equal(lines[1], "<muted>正文第一行</muted>");
  assert.ok(
    calls.every((c) => c.color !== "accent"),
    "新文案不再画 accent 细线",
  );
  assert.ok(!lines.join("\n").includes("task-xyz"), "卡片不裸露任务 ID");
  assert.equal(progressTaskLabel("登录联调：跑完整链路并汇报"), "登录联调");
  assert.equal(progressTaskLabel("支付回调重试"), "支付回调重试");
  assert.equal(progressTaskLabel("  \n "), undefined);

  // 旧版 JSONL 没有 label：只画标题，不拼 undefined、不回落裸 ID
  const legacy = renderProgressLines(
    { taskId: "legacy-id-123456", title: "旧卡片标题", body: "旧正文", at: 1 },
    taggedTheme,
    120,
  );
  assert.equal(stripTags(legacy[0]!), "进展:旧卡片标题");
  assert.ok(!legacy.join("\n").includes("legacy-id"));
});

test("进展卡片 label 接线：appendEntry 带 registry 提炼的可选 label，渲染不重复裸任务 ID", () =>
  withTempHome((home) => {
    const listeners = captureProgressListeners();
    const fake = makeProgressFakePi();
    entry(fake.pi as never);
    try {
      const session = startSession(
        fake.pi as never,
        {
          cwd: home,
          mode: "tui",
          ui: { setWidget() {}, setStatus() {} },
        } as never,
      );
      const originalGet = session.engine.registry.get.bind(session.engine.registry);
      try {
        session.engine.registry.get = ((id: string) =>
          id === "task-abcdef123"
            ? { id, task: "登录联调：验证扫码与密码登录链路", status: "running" }
            : originalGet(id)) as typeof session.engine.registry.get;
        listeners.captured[0]!({
          taskId: "task-abcdef123",
          title: "接口联调通了",
          body: "登录接口与回调联调均已通过",
          at: 123,
        });
        const data = (fake.appended[0] as { data: Record<string, unknown> }).data;
        assert.equal(data.label, "登录联调");
        assert.equal(data.taskId, "task-abcdef123", "任务身份仍保留在条目数据里，不凭空删掉");
        const renderer = fake.renderers.get(PROGRESS_ENTRY_TYPE)!;
        const component = renderer(
          { type: "custom", customType: PROGRESS_ENTRY_TYPE, data: structuredClone(data) } as never,
          { expanded: false } as never,
          { fg: (_c: string, text: string) => text } as never,
        ) as { render(width: number): string[] };
        const text = component.render(80).join("\n");
        assert.ok(text.includes("进展:接口联调通了 · 登录联调"));
        assert.ok(!text.includes("task-abcdef123") && !text.includes("task-abc"));
      } finally {
        session.engine.registry.get = originalGet;
        session.cleanup();
      }
    } finally {
      listeners.restore();
    }
  }));

test("进展卡片折行：120/36/14/8 列均不溢出，长标题不越界、正文悬挂缩进两列且一字不丢", () => {
  const longTitle = "接口联调通了与订单回调重试验证全部完成：超长标题不能在窄终端溢出边界 ABCDEFGH";
  const body =
    "中英文 mixed 正文混合超长英文串 https://example.com/api/v1/login?code=abc123&redirect=/home 与中文续写，必须完整折行显示而不能硬截断丢失任何一个字，确保末尾标记 ZZZ 清晰可见。";
  const theme = taggedTheme;
  for (const width of [120, 36, 14, 8]) {
    const component = renderProgressLines(
      { taskId: "t-id-123456789", title: longTitle, label: "登录联调", body, at: 1 },
      theme,
      width,
    );
    for (const line of component) {
      assert.ok(
        progressDisplayColumns(stripTags(line)) <= width,
        `宽度 ${width} 列时行「${stripTags(line)}」不得越界`,
      );
    }
    const titleOnly = renderProgressLines(
      { taskId: "t", title: longTitle, body: "", at: 1 },
      theme,
      width,
    );
    const rebuiltTitle = titleOnly
      .map((line, i) =>
        stripTags(line).slice(
          i === 0 ? PROGRESS_PREFIX.length : progressDisplayColumns(PROGRESS_PREFIX),
        ),
      )
      .join("");
    assert.equal(rebuiltTitle, longTitle, `标题在 ${width} 列折行后内容完整`);
  }

  // 短标题单行时专测正文悬挂缩进：首行不额外缩进，续行统一 2 列，拼回后与原段落完全相等
  for (const width of [36, 14, 8]) {
    const lines = renderProgressLines(
      { taskId: "t-id-123456789", title: "T", body, at: 1 },
      theme,
      width,
    );
    assert.equal(stripTags(lines[0]!), "进展:T");
    const bodyLines = lines.slice(1).map(stripTags);
    assert.ok(bodyLines.length > 1, `正文在 ${width} 列下应折成多行`);
    assert.ok(bodyLines[1]!.startsWith("  "), "续行悬挂缩进两列");
    const rebuilt = bodyLines.map((line, i) => (i === 0 ? line : line.slice(2))).join("");
    assert.equal(rebuilt, body, `正文在 ${width} 列不硬截、不丢字`);
  }

  // 组件 render(width) 动态吃宿主宽度，而不是固定宽度或 Text 默认内边距
  const component = renderProgressEntry!(
    {
      type: "custom",
      customType: PROGRESS_ENTRY_TYPE,
      data: { taskId: "id", title: longTitle, label: "短标", body, at: 1 },
    } as never,
    { expanded: false } as never,
    { fg: (_c: string, text: string) => text } as never,
  ) as { render(width: number): string[] };
  const narrow = component.render(36);
  const wide = component.render(80);
  assert.ok(narrow.every((line) => progressDisplayColumns(line) <= 36));
  assert.ok(wide.every((line) => progressDisplayColumns(line) <= 80));
  assert.ok(narrow.length > wide.length, "组件 render(width) 应按传入宽度实时折行");
});

test("进展固定区：aboveEditor 且先于派单状态键写入、任务完结与 cleanup 即清、不动状态计数面板", () => {
  let records = [
    {
      id: "task-fix-1",
      status: "running",
      task: "登录联调：验证",
      ownerPid: process.pid,
      ownerStartMs: 1,
    },
  ] as never as import("../src/core/record-types.ts").TaskRecord[];
  const listeners = new Set<() => void>();
  const registry = {
    list: () => records,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const widgetCalls: Array<{ key: string; content: unknown; options: unknown }> = [];
  const ui = {
    setWidget(key: string, content: unknown, options?: unknown) {
      widgetCalls.push({ key, content, options });
    },
    setStatus() {},
  };
  const owner = { pid: process.pid, startMs: 1 };
  const state: import("../src/tui.ts").ProgressWidgetState = {};
  const detach = attachTuiSurface({
    registry: registry as never,
    ui: ui as never,
    owner,
    progress: state,
  });
  try {
    assert.ok(!widgetCalls.some((c) => c.key === PROGRESS_WIDGET_KEY), "无进展时不碰进展 widget");
    state.current = {
      taskId: "task-fix-1",
      data: { taskId: "task-fix-1", title: "接口联调通了", label: "登录联调", body: "正文", at: 1 },
    };
    state.refresh?.();
    const lastWidgets = widgetCalls.slice(-2);
    assert.deepEqual(
      lastWidgets.map((c) => c.key),
      [PROGRESS_WIDGET_KEY, TUI_WIDGET_KEY],
      "先写进展再写状态 widget ⇒ pi 的 Map 尾插顺序让进展在派单状态区上方",
    );
    assert.deepEqual(lastWidgets[0]!.options, { placement: "aboveEditor" });
    assert.ok(
      Array.isArray(lastWidgets[1]!.content),
      "派单状态区仍是原有 string[] 面板，未被合并改动",
    );
    const factory = lastWidgets[0]!.content as (
      tui: unknown,
      theme: { fg(c: "text" | "muted", s: string): string },
    ) => { render(w: number): string[] };
    const lines = factory({}, { fg: (_c, s) => s }).render(36);
    assert.ok(lines[0]!.startsWith("进展:"));
    assert.equal(lines[0], "进展:接口联调通了 · 登录联调");

    // 任务完结：registry 通知后固定区立刻清掉（状态 widget 自身逻辑照常）
    records = [{ ...records[0]!, status: "succeeded" }] as never;
    listeners.forEach((fn) => fn());
    assert.equal(state.current, undefined, "完结后 progressState 已清");
    assert.deepEqual(widgetCalls.at(-2), {
      key: PROGRESS_WIDGET_KEY,
      content: undefined,
      options: { placement: "aboveEditor" },
    });

    // 再次有进展后切会话 cleanup：固定区也立即清掉
    records = [{ ...records[0]!, status: "running" }] as never;
    state.current = {
      taskId: "task-fix-1",
      data: { taskId: "task-fix-1", title: "新进展", body: "内容", at: 2 },
    };
    state.refresh?.();
    assert.ok(
      widgetCalls.some((c) => c.key === PROGRESS_WIDGET_KEY && typeof c.content === "function"),
    );
    widgetCalls.length = 0;
    detach();
    assert.deepEqual(widgetCalls[0], {
      key: PROGRESS_WIDGET_KEY,
      content: undefined,
      options: { placement: "aboveEditor" },
    });
    assert.equal(state.refresh, undefined);
  } finally {
    detach();
  }
});

test("进展 config 来源报告：codeDefaults 默认 true 标 default，项目层 false 覆盖后标 project", () => {
  const defaultsOnly = describeConfig(undefined, undefined, { progressUpdates: true });
  assert.deepEqual(
    defaultsOnly.find((row) => row.field === "progressUpdates"),
    { field: "progressUpdates", value: true, source: "default" },
  );
  const overridden = describeConfig(
    undefined,
    { version: 1, progressUpdates: false },
    { progressUpdates: true },
  );
  assert.deepEqual(
    overridden.find((row) => row.field === "progressUpdates"),
    { field: "progressUpdates", value: false, source: "project" },
  );
});
