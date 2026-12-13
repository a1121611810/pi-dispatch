// 收据规则只有一份：在线（core/child.ts）与离线（audit/receipts.ts）走同一个 sink。
//
// 这一期之前，两边各写一份「路径保最先 N / 命令保最近 N / 命令去重移到队尾 /
// 撞顶置 truncated」——没有共享实现、没有测试钉住，两份已经分叉（离线侧不去重、
// 结局取首次；在线侧去重、结局取末次）。这里钉三件事：
//   1 同源：同一份证据、同一套上限 ⇒ 在线与离线给出完全相同的收据与截断标志
//   2 pi 离线：--max N 真的是上限（在线的窗口不再烙进离线归一化）
//   3 单一实现：两边都不自带淘汰逻辑
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { collectReceipts, normalizePi } from "../src/audit/index.ts";
import type { SessionEvent } from "../src/audit/types.ts";
import { audit } from "../src/audit/verdict.ts";
import {
  createReceiptSink,
  ONLINE_LIMITS,
  UNLIMITED_LIMITS,
  type ReceiptLimits,
} from "../src/core/evidence/receipts.ts";
import { parseChildStream } from "../src/host/pi-protocol.ts";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/** 一条证据：要么改过一个路径，要么跑过一条命令（可带退出码）。 */
interface Item {
  path?: string;
  command?: string;
  exitCode?: number;
}

/** 同一份证据的三种喂法：pi 事件流 / 归一化事件 / 直接喂 sink。 */
function piStream(items: Item[]): string {
  const lines: string[] = [];
  let index = 0;
  for (const item of items) {
    index += 1;
    const id = `k${index}`;
    if (item.path !== undefined) {
      lines.push(
        JSON.stringify({
          type: "tool_execution_start",
          toolCallId: id,
          toolName: "edit",
          args: { path: item.path },
        }),
      );
      lines.push(
        JSON.stringify({
          type: "tool_execution_end",
          toolCallId: id,
          toolName: "edit",
          isError: false,
        }),
      );
    }
    if (item.command !== undefined) {
      lines.push(
        JSON.stringify({
          type: "tool_execution_start",
          toolCallId: id,
          toolName: "bash",
          args: { command: item.command },
        }),
      );
      lines.push(
        JSON.stringify({
          type: "tool_execution_end",
          toolCallId: id,
          toolName: "bash",
          result: { structuredContent: { exit_code: item.exitCode ?? 0 } },
          isError: false,
        }),
      );
    }
  }
  return lines.join("\n");
}

function sessionEvents(items: Item[]): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (const item of items) {
    if (item.path !== undefined) {
      events.push({ kind: "tool", name: "write", input: { path: item.path } });
    }
    if (item.command !== undefined) {
      events.push({
        kind: "tool",
        name: "bash",
        input: { command: item.command },
        ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
      });
    }
  }
  return events;
}

/**
 * 一份**刚好卡在窗口边界**的证据：20 条命令 + 2 条路径 + 一条重跑。
 *
 * 为什么挑这个形状：重跑的那条**落在窗口内**（cmd-0 重跑）——
 * 去重后窗口里仍是 20 条、不算截断；而「不去重」的一方会把第 21 次执行当成
 * 撞顶 ⇒ 截断位不同。这正是改造前在线与离线分叉的地方（实测：改造前这条用例红）。
 */
function sameEvidence(): Item[] {
  const items: Item[] = [];
  for (let i = 0; i < 20; i++) items.push({ command: `cmd-${i}`, exitCode: 0 });
  items.push({ path: "/repo/a.ts" });
  items.push({ path: "/repo/b.ts" });
  items.push({ command: "cmd-0", exitCode: 0 });
  return items;
}

/** 一份长证据：25 条命令 + 若干路径 + 一条重跑（去重后移到队尾）。 */
function longEvidence(): Item[] {
  const items: Item[] = [];
  for (let i = 0; i < 25; i++) items.push({ command: `cmd-${i}`, exitCode: 0 });
  items.push({ path: "/repo/a.ts" });
  items.push({ path: "/repo/b.ts" });
  items.push({ command: "cmd-3", exitCode: 0 });
  return items;
}

function limitsOf(max: number): ReceiptLimits {
  return { maxPaths: max, maxCommands: max, maxToolCalls: max, maxCommandChars: 500 };
}

test("同源：同一份证据、同一套上限 ⇒ 在线与离线给出完全相同的收据", () => {
  const items = sameEvidence();
  const limits = limitsOf(20);

  // 在线：pi 事件流 → parseChildStream
  const online = parseChildStream(piStream(items), limits).delivery;
  // 离线：归一化事件 → collectReceipts
  const offline = collectReceipts(sessionEvents(items), 20);
  // 规则本身：直接喂 sink
  const sink = createReceiptSink(limits);
  for (const item of items) {
    if (item.path !== undefined) sink.addPath(item.path);
    if (item.command !== undefined) {
      sink.noteCommand(item.command);
      sink.noteOutcome(item.command, {
        outcome: item.exitCode === 0 ? "ok" : "failed",
        ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
      });
    }
  }

  const onlineCommands = (online.commandOutcomes ?? []).map((outcome) => outcome.command);
  const offlineCommands = offline.receipts.commands.map((receipt) => receipt.command);
  assert.deepEqual(onlineCommands, offlineCommands, "在线与离线的命令收据必须是同一份");
  assert.deepEqual(
    onlineCommands,
    sink.outcomes.map((outcome) => outcome.command),
    "与 sink 同源",
  );
  // 规则本身也要钉住（不只是「两边一样」）：重跑的那条移到队尾，窗口里仍是 20 条。
  assert.deepEqual(
    onlineCommands,
    [...Array.from({ length: 19 }, (_, index) => `cmd-${index + 1}`), "cmd-0"],
    "重跑移到队尾：窗口里是 cmd-1..cmd-19 + cmd-0",
  );
  assert.equal(sink.commandsTruncated, false, "20 条窗口 + 一次重跑 ⇒ 不算截断");
  assert.deepEqual(online.paths, offline.receipts.paths, "路径收据必须是同一份");
  assert.deepEqual(online.paths, [...sink.paths], "与 sink 同源");
  assert.deepEqual(online.paths, ["/repo/a.ts", "/repo/b.ts"], "路径按出现顺序、保最先 N 条");
  assert.equal(offline.commandsTruncated, sink.commandsTruncated, "截断标志必须一致（命令维）");
  assert.equal(
    online.commandsTruncated === true,
    sink.commandsTruncated,
    "在线与 sink 的截断标志一致",
  );
  assert.equal(offline.pathsTruncated, sink.pathsTruncated, "截断标志必须一致（路径维）");
});

test("同源：上限够大时两边都全收，撞顶时两边都截断", () => {
  const items = longEvidence();
  const loose = parseChildStream(piStream(items), UNLIMITED_LIMITS).delivery;
  const looseOffline = collectReceipts(sessionEvents(items), Number.POSITIVE_INFINITY);
  assert.equal(loose.commandsTruncated, undefined, "不限 ⇒ 不截断");
  assert.equal(looseOffline.commandsTruncated, false, "不限 ⇒ 不截断");
  assert.equal(
    loose.commands.length,
    looseOffline.receipts.commands.length,
    "不限时两边收据条数相同",
  );

  const tight = parseChildStream(piStream(items), limitsOf(20)).delivery;
  const tightOffline = collectReceipts(sessionEvents(items), 20);
  assert.equal(tight.commandsTruncated, true, "20 条窗口 ⇒ 截断");
  assert.equal(tightOffline.commandsTruncated, true, "20 条窗口 ⇒ 截断");
  assert.equal(tight.commands.length, tightOffline.receipts.commands.length, "窗口内条数相同");
});

test("pi 离线：--max N 真的是上限（在线的窗口不再烙进离线）", () => {
  // 70 条命令：**超过在线窗口**（65）——这样「离线继承了在线窗口」这件事一定会露馅。
  const lines: string[] = [];
  for (let i = 0; i < 70; i++) {
    lines.push(
      JSON.stringify({
        type: "tool_execution_start",
        toolName: "bash",
        toolCallId: `t${i}`,
        args: { command: `cmd-${i}` },
      }),
    );
    lines.push(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: `t${i}`,
        isError: false,
        result: { structuredContent: { exit_code: 0 } },
      }),
    );
  }
  const normalized = normalizePi(lines);
  assert.equal(normalized.commandsTruncated, false, "上游截断旗不该再出现");

  const loose = audit(normalized.events, normalized.report, {
    maxReceipts: Number.POSITIVE_INFINITY,
  });
  assert.equal(loose.receipts.commands.length, 70, "不限 ⇒ 70 条全收");
  assert.equal(loose.truncated, false, "不限 ⇒ 不截断");

  const tight = audit(normalized.events, normalized.report, { maxReceipts: 20 });
  assert.equal(tight.receipts.commands.length, 20, "--max 20 ⇒ 收 20 条");
  assert.equal(tight.truncated, true, "--max 20 ⇒ 截断");
});

test("单一实现：在线与离线都不自带淘汰逻辑", () => {
  const auditReceipts = readFileSync(join(repoRoot, "src/audit/receipts.ts"), "utf8");
  const online = readFileSync(join(repoRoot, "src/host/pi-protocol.ts"), "utf8");
  for (const [name, source] of [
    ["src/audit/receipts.ts", auditReceipts],
    ["src/host/pi-protocol.ts", online],
  ] as const) {
    assert.match(source, /createReceiptSink/, `${name} 该走共享 sink`);
    assert.doesNotMatch(source, /\.shift\(/, `${name} 不许自己淘汰收据（规则只有一份）`);
    assert.doesNotMatch(source, /\.splice\(/, `${name} 不许自己淘汰收据（规则只有一份）`);
  }
  assert.doesNotMatch(
    online,
    /MAX_PATHS|MAX_COMMANDS|MAX_TOOL_CALLS/,
    "在线侧不再自带上限常量（住在 core/evidence/receipts.ts）",
  );
});

test("在线窗口的三个上限各按自己的分位数定（paths 20 / commands 65 / toolCalls 20）", () => {
  assert.equal(ONLINE_LIMITS.maxPaths, 20, "路径维实测从未超限（max=20）");
  assert.equal(ONLINE_LIMITS.maxCommands, 65, "命令维取实测最大（max=65）");
  assert.equal(ONLINE_LIMITS.maxToolCalls, 20, "工具维实测最大 2，20 早已够用");
  assert.equal(ONLINE_LIMITS.maxCommandChars, 500, "单条命令截尾");
});
