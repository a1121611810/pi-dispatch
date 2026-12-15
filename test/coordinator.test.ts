import assert from "node:assert/strict";
import { test } from "node:test";

import { parseCoordinatorConfig } from "../src/core/coordinator-policy.ts";
import { lowestThinkingLevel } from "../src/core/thinking.ts";
import {
  projectWorkflow,
  pauseActiveLeaves,
  serializeWorkflowEvent,
  parseWorkflowLine,
  workMsOf,
} from "../src/core/workflow.ts";
import { buildPiArgv, parseChildStream } from "../src/host/pi-protocol.ts";

test("C1：deepseek-flash 最低思考档落 low，不被 off 截胡", () => {
  const model = {
    provider: "deepseek",
    id: "deepseek-flash",
    reasoning: true,
    thinkingLevelMap: {
      high: "high",
      low: "low",
      max: "max",
      medium: null,
      minimal: null,
      off: "none",
      xhigh: null,
    },
  };
  assert.equal(lowestThinkingLevel(model), "low");
});

test("C1：非思考模型落 off；全关的思考模型也落 off", () => {
  assert.equal(lowestThinkingLevel({ provider: "p", id: "r", reasoning: false }), "off");
  assert.equal(
    lowestThinkingLevel({
      provider: "p",
      id: "r",
      reasoning: true,
      thinkingLevelMap: {
        low: null,
        minimal: null,
        medium: null,
        high: null,
        xhigh: null,
        max: null,
        off: "none",
      },
    }),
    "off",
  );
  assert.equal(lowestThinkingLevel(undefined), undefined);
});

test("配置解析：坏 JSON / 越界值回落默认且带错误", () => {
  const good = parseCoordinatorConfig('{"enabled":false,"maxConcurrent":5,"strictAudit":true}');
  assert.equal(good.config.enabled, false);
  assert.equal(good.config.maxConcurrent, 5);
  assert.equal(good.config.strictAudit, true);
  assert.deepEqual(good.errors, []);
  const bad = parseCoordinatorConfig('{"maxConcurrent":999,"timelineWindow":3}');
  assert.equal(bad.config.maxConcurrent, 16);
  assert.equal(bad.config.timelineWindow, 100);
  assert.ok(bad.errors.length >= 2);
  const broken = parseCoordinatorConfig("not json");
  assert.equal(broken.config.enabled, true);
  assert.equal(broken.errors.length, 1);
});

const planEvent = (seq: number) => ({
  v: 1 as const,
  seq,
  at: 1000,
  taskId: "t",
  round: 1,
  kind: "plan" as const,
  root: [
    { id: "a", title: "步骤A", status: "active" as const, history: [] },
    { id: "b", title: "步骤B", status: "pending" as const, history: [] },
  ],
  note: "首轮计划",
});

test("workflow：重放恢复树，active 叶子退出后降 paused", () => {
  const nodes = projectWorkflow([
    planEvent(1),
    {
      v: 1,
      seq: 2,
      at: 2000,
      taskId: "t",
      round: 1,
      kind: "lifecycle",
      status: "exited",
      note: "进程退出",
    },
  ]);
  assert.equal(nodes[0]!.status, "paused");
  assert.equal(nodes[0]!.history.at(-1)?.note, "进程退出");
  assert.equal(nodes[1]!.status, "pending");
});

test("workflow：幂等——同一 seq 重放不重复打补丁", () => {
  const nodes = projectWorkflow([
    planEvent(1),
    {
      v: 1,
      seq: 2,
      at: 2000,
      taskId: "t",
      round: 2,
      kind: "revise",
      patches: [{ id: "a", status: "done", note: "完成" }],
      note: "打回重做",
    },
    {
      v: 1,
      seq: 2,
      at: 3000,
      taskId: "t",
      round: 2,
      kind: "revise",
      patches: [{ id: "a", status: "pending", note: "重复" }],
      note: "重复 seq",
    },
  ]);
  assert.equal(nodes[0]!.status, "done");
  assert.equal(nodes[0]!.history.length, 1);
});

test("workflow：旧步骤标 superseded 留痕", () => {
  const nodes = projectWorkflow([
    planEvent(1),
    {
      v: 1,
      seq: 2,
      at: 2000,
      taskId: "t",
      round: 2,
      kind: "revise",
      patches: [{ id: "a", status: "superseded", note: "打回" }],
      note: "redo",
    },
  ]);
  assert.equal(nodes[0]!.status, "superseded");
  assert.equal(nodes[0]!.retireReason, "superseded");
});

test("workflow：单条事件超 64 KiB 截断 note/title 并标 clipped", () => {
  const huge = "x".repeat(100 * 1024);
  const line = serializeWorkflowEvent({ ...planEvent(1), note: huge });
  assert.ok(Buffer.byteLength(line, "utf8") <= 64 * 1024);
  const parsed = parseWorkflowLine(line);
  assert.ok(parsed);
  assert.ok(parsed.note.length < huge.length);
});

test("workflow：坏行跳过不抛", () => {
  assert.equal(parseWorkflowLine("not json"), undefined);
  assert.equal(parseWorkflowLine('{"v":2}'), undefined);
});

test("workflow：workMs 只计 active 区间", () => {
  const node = {
    id: "a",
    title: "A",
    status: "paused" as const,
    history: [
      { round: 1, at: 1000, from: null, to: "active" as const, note: "start" },
      { round: 1, at: 1500, from: "active" as const, to: "paused" as const, note: "exit" },
      { round: 2, at: 9000, from: "paused" as const, to: "active" as const, note: "resume" },
      { round: 2, at: 9500, from: "active" as const, to: "paused" as const, note: "exit" },
    ],
  };
  assert.equal(workMsOf(node), 1000);
});

test("workflow：无 lifecycle 时手动降 active 叶子", () => {
  const nodes = pauseActiveLeaves(
    projectWorkflow([planEvent(1)]),
    5000,
    "process exited, seat released",
  );
  assert.equal(nodes[0]!.status, "paused");
  assert.equal(nodes[0]!.history.at(-1)?.note, "process exited, seat released");
});

test("argv：默认关仍是 -p --no-session --mode json（G14 基线）", () => {
  assert.deepEqual(buildPiArgv({ task: "t" }).slice(0, 5), [
    "pi",
    "-p",
    "--no-session",
    "--mode",
    "json",
  ]);
});

test("argv：协调者首轮换 --session-dir，不带 --no-session", () => {
  const argv = buildPiArgv({ task: "t", sessionDir: "/b/sessions/t" });
  assert.deepEqual(argv.slice(0, 6), [
    "pi",
    "-p",
    "--mode",
    "json",
    "--session-dir",
    "/b/sessions/t",
  ]);
  assert.ok(!argv.includes("--no-session"));
});

test("argv：续跑轮用 --session <file>，不带 --session-dir", () => {
  const argv = buildPiArgv({ task: "t", resumeSessionFile: "/b/sessions/t/x.jsonl" });
  assert.deepEqual(argv.slice(0, 6), [
    "pi",
    "--session",
    "/b/sessions/t/x.jsonl",
    "-p",
    "--mode",
    "json",
  ]);
  assert.ok(!argv.includes("--no-session"));
  assert.ok(!argv.includes("--session-dir"));
});

test("argv：workflowEnabled 追加契约块，默认关逐字节不变", () => {
  const base = buildPiArgv({ task: "t" });
  const withWf = buildPiArgv({ task: "t", workflowEnabled: true });
  const idx = base.indexOf("--append-system-prompt");
  assert.ok(!base[idx + 1]!.includes("pi-dispatch-workflow"));
  assert.ok(withWf[idx + 1]!.includes("pi-dispatch-workflow"));
});

test("session 头事件：解析出 id 与 cwd（首轮续跑的依据）", () => {
  const stream = [
    '{"type":"session","version":3,"id":"sess-1","timestamp":"x","cwd":"/work"}',
    '{"type":"agent_start"}',
  ].join("\n");
  const parsed = parseChildStream(stream);
  assert.equal(parsed.sessionId, "sess-1");
  assert.equal(parsed.sessionCwd, "/work");
});

test("session 头事件：缺字段不污染解析", () => {
  const parsed = parseChildStream('{"type":"session","id":""}');
  assert.equal(parsed.sessionId, undefined);
  assert.equal(parsed.sessionCwd, undefined);
});
