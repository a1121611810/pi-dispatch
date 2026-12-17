import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ChildHandle, ChildHost, ChildLaunchRequest } from "../src/core/child.ts";
import {
  DEFAULT_COORDINATOR_CONFIG,
  parseCoordinatorConfig,
  resolveTaskRouting,
} from "../src/core/coordinator-policy.ts";
import { TaskEngine } from "../src/core/engine.ts";
import { NotificationCenter, type TaskNotification } from "../src/core/notifications.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";
import type { DoneWhenItem } from "../src/core/task-types.ts";
import { lowestThinkingLevel } from "../src/core/thinking.ts";
import {
  projectWorkflow,
  pauseActiveLeaves,
  serializeWorkflowEvent,
  parseWorkflowLine,
  workMsOf,
} from "../src/core/workflow.ts";
import { buildPiArgv, createStreamParser, parseChildStream } from "../src/host/pi-protocol.ts";
import { deliver } from "../src/index.ts";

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

test("配置解析：桶级 routing 按 category 解析 model/thinkingLevel/usageBudget，坏值报错不落", () => {
  const parsed = parseCoordinatorConfig({
    routing: {
      code: {
        model: "deepseek-flash",
        thinkingLevel: " high ",
        usageBudget: { maxUsd: 2, hardFactor: 2 },
      },
      review: { thinkingLevel: "low" },
      bad: { model: "", thinkingLevel: 3, usageBudget: { maxUsd: -1 } },
      empty: {},
    },
    model: " bucket-model ",
    usageBudget: { maxTokens: 1000, hardGraceMs: 60000 },
  });
  assert.deepEqual(parsed.config.routing, {
    code: {
      model: "deepseek-flash",
      thinkingLevel: "high",
      usageBudget: { maxUsd: 2, hardFactor: 2 },
    },
    review: { thinkingLevel: "low" },
  });
  assert.equal(parsed.config.model, "bucket-model");
  assert.deepEqual(parsed.config.usageBudget, { maxTokens: 1000, hardGraceMs: 60000 });
  assert.ok(parsed.errors.some((e) => e.includes("routing.bad.model")));
  assert.ok(parsed.errors.some((e) => e.includes("routing.bad.thinkingLevel")));
  assert.ok(parsed.errors.some((e) => e.includes("routing.bad.usageBudget")));
  const badShape = parseCoordinatorConfig({ routing: [] });
  assert.equal(badShape.config.routing, undefined);
  assert.ok(badShape.errors.some((e) => e.includes("routing 必须是")));
  const reserved = parseCoordinatorConfig({ routing: { __proto__: { model: "x" } } });
  assert.equal(reserved.config.routing, undefined);
});

test("routing：默认不写任何路由配置，未配置时解析形状逐字节不变", () => {
  const parsed = parseCoordinatorConfig("{}");
  assert.deepEqual(parsed.config, DEFAULT_COORDINATOR_CONFIG);
  assert.deepEqual(parsed.errors, []);
  assert.equal("routing" in parsed.config, false);
  assert.equal("model" in parsed.config, false);
  assert.equal("usageBudget" in parsed.config, false);
});

test("routing 解析序：per-task 显式 > routing[category] > 桶级默认 > 会话默认/模型最低档", () => {
  const flash = {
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
  const config = {
    ...DEFAULT_COORDINATOR_CONFIG,
    model: "bucket-model",
    executorThinking: "medium",
    usageBudget: { maxUsd: 5 },
    routing: {
      code: { model: "route-model", thinkingLevel: "high", usageBudget: { maxTokens: 100 } },
      review: { thinkingLevel: "low" },
    },
  };
  assert.deepEqual(
    resolveTaskRouting({
      perTask: { model: "task-model", thinkingLevel: "max", usageBudget: { maxUsd: 1 } },
      config,
      category: "code",
    }),
    { model: "task-model", thinkingLevel: "max", usageBudget: { maxUsd: 1 } },
    "per-task 显式压过 routing 与桶级",
  );
  assert.deepEqual(
    resolveTaskRouting({ config, category: "code" }),
    { model: "route-model", thinkingLevel: "high", usageBudget: { maxTokens: 100 } },
    "routing[category] 覆盖桶级默认",
  );
  assert.deepEqual(
    resolveTaskRouting({ config, category: "review" }),
    { model: "bucket-model", thinkingLevel: "low", usageBudget: { maxUsd: 5 } },
    "routing 条目缺字段 ⇒ 逐字段回落桶级默认",
  );
  assert.deepEqual(
    resolveTaskRouting({ config, category: "docs" }),
    { model: "bucket-model", thinkingLevel: "medium", usageBudget: { maxUsd: 5 } },
    "未命中 category ⇒ 桶级默认",
  );
  assert.deepEqual(
    resolveTaskRouting({
      perTask: { thinkingLevel: "high" },
      config: DEFAULT_COORDINATOR_CONFIG,
      category: "code",
      sessionModel: "deepseek/deepseek-flash",
      catalog: [flash],
    }),
    { model: "deepseek/deepseek-flash", thinkingLevel: "high" },
    "未配置 routing 时 per-task 档位不被最低档覆盖",
  );
  assert.deepEqual(
    resolveTaskRouting({
      config: DEFAULT_COORDINATOR_CONFIG,
      category: "code",
      sessionModel: "deepseek/deepseek-flash",
      catalog: [flash],
    }),
    { model: "deepseek/deepseek-flash", thinkingLevel: "low" },
    "全未配置 ⇒ 会话默认模型 + 模型最低思考档（C1 不破）",
  );
  assert.deepEqual(
    resolveTaskRouting({ config, category: "toString" }),
    { model: "bucket-model", thinkingLevel: "medium", usageBudget: { maxUsd: 5 } },
    "原型键不当 routing 命中",
  );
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

const GiB = 1024 * 1024 * 1024;
const machine = {
  readSpec: () => ({ totalBytes: 24 * GiB, cpus: 10 }),
  readAvailable: () => 6 * GiB,
};

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 假宿主：记下每次 launch 请求，吐 session 头 + assistant 正文后退出 0。 */
function makeRecordingHost(requests: ChildLaunchRequest[]): ChildHost {
  let sessionDir = "";
  return {
    buildArgv(request) {
      requests.push(request);
      sessionDir = request.sessionDir ?? "";
      return ["pi", "--", request.task];
    },
    launch(): ChildHandle {
      const listeners: Array<(s: string) => void> = [];
      const exits: Array<(c: number, e: string) => void> = [];
      let done = false;
      setTimeout(() => {
        const stdout = [
          JSON.stringify({ type: "session", version: 3, id: "sess-dw", cwd: "/work" }),
          JSON.stringify({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: "done" }] },
          }),
        ].join("\n");
        for (const l of listeners) l(stdout);
        if (sessionDir) {
          mkdirSync(sessionDir, { recursive: true });
          writeFileSync(join(sessionDir, "sess-dw.jsonl"), stdout + "\n", "utf8");
        }
        done = true;
        for (const l of exits) l(0, "");
      }, 5);
      return {
        pid: 1,
        onOutput: (cb) => listeners.push(cb),
        onExit: (cb) => {
          exits.push(cb);
          if (done) cb(0, "");
        },
        kill: () => {},
      };
    },
    parser: () => createStreamParser(),
  };
}

test("协调者引擎：doneWhen 从受理透传到 launch 请求与待审通知，redo 后 round+1 仍保留", async () => {
  const home = mkdtempSync(join(tmpdir(), "coord-dw-home-"));
  const project = mkdtempSync(join(tmpdir(), "coord-dw-proj-"));
  const storage = new Storage(home, project);
  const requests: ChildLaunchRequest[] = [];
  const registry = new TaskRegistry();
  const notifications = new NotificationCenter();
  notifications.attach(registry);
  const engine = new TaskEngine({
    registry,
    machineReader: machine,
    host: makeRecordingHost(requests),
    storage,
    hostMode: "long-lived",
    coordinatorConfig: () => ({ ...DEFAULT_COORDINATOR_CONFIG }),
  });
  const doneWhen = ["pnpm test 通过", "改动已提交"];
  try {
    const outcome = await engine.dispatch({ task: "干活", doneWhen });
    assert.ok("taskId" in outcome);
    const taskId = outcome.taskId;
    await waitFor(() => registry.get(taskId)?.status === "awaiting_review");
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0]!.doneWhen, doneWhen, "首轮 launch 请求带 doneWhen");
    assert.deepEqual(registry.get(taskId)?.doneWhen, doneWhen, "受理记录钉死 doneWhen");
    const round1 = notifications
      .drain()
      .flat()
      .find((n) => n.taskId === taskId && n.kind === "review");
    assert.equal(round1?.round, 1);
    assert.deepEqual(round1?.doneWhen, doneWhen, "首轮待审通知回传 doneWhen");

    const review = await engine.review(taskId, "redo", "补边界用例");
    assert.equal(review.ok, true);
    await waitFor(
      () => requests.length === 2 && registry.get(taskId)?.status === "awaiting_review",
    );
    assert.equal(registry.get(taskId)?.round, 2);
    assert.deepEqual(requests[1]!.doneWhen, doneWhen, "redo 续跑轮 launch 请求仍带 doneWhen");
    assert.ok(requests[1]!.resumeSessionFile, "redo 用原 session 续跑");
    assert.deepEqual(registry.get(taskId)?.doneWhen, doneWhen, "round+1 记录仍保留 doneWhen");
    const round2 = notifications
      .drain()
      .flat()
      .find((n) => n.taskId === taskId && n.kind === "review");
    assert.equal(round2?.round, 2);
    assert.deepEqual(round2?.doneWhen, doneWhen, "第二轮待审通知仍回传 doneWhen");
  } finally {
    await engine.shutdown();
  }
});

type ScriptedStep = {
  outcomes: Array<{ id: string; command: string; exitCode?: number; isError?: boolean }>;
  report?: Record<string, unknown>;
};

/** 假宿主：按队列吐 bash 工具收据与 assistant 报告，用于验证 doneWhen verify 对质。 */
function makeScriptedHost(requests: ChildLaunchRequest[], steps: ScriptedStep[]): ChildHost {
  let sessionDir = "";
  let launchCount = 0;
  return {
    buildArgv(request) {
      requests.push(request);
      sessionDir = request.sessionDir ?? "";
      return ["pi", "--", request.task];
    },
    launch(): ChildHandle {
      const step = steps[launchCount] ?? { outcomes: [] };
      launchCount += 1;
      const sessionId = `sess-verify-${launchCount}`;
      const listeners: Array<(s: string) => void> = [];
      const exits: Array<(c: number, e: string) => void> = [];
      let done = false;
      setTimeout(() => {
        const events: string[] = [
          JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: "/work" }),
        ];
        for (const outcome of step.outcomes) {
          events.push(
            JSON.stringify({
              type: "tool_execution_start",
              toolCallId: outcome.id,
              toolName: "bash",
              args: { command: outcome.command },
            }),
          );
          events.push(
            JSON.stringify({
              type: "tool_execution_end",
              toolCallId: outcome.id,
              toolName: "bash",
              ...(outcome.exitCode !== undefined
                ? { result: { structuredContent: { exit_code: outcome.exitCode } } }
                : {}),
              isError: outcome.isError ?? false,
            }),
          );
        }
        const text = step.report
          ? ["完成", "```json", JSON.stringify(step.report), "```"].join("\n")
          : "done";
        events.push(
          JSON.stringify({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text }] },
          }),
        );
        const stdout = events.join("\n");
        for (const listener of listeners) listener(stdout);
        if (sessionDir) {
          mkdirSync(sessionDir, { recursive: true });
          writeFileSync(join(sessionDir, `${sessionId}.jsonl`), stdout + "\n", "utf8");
        }
        done = true;
        for (const listener of exits) listener(0, "");
      }, 5);
      return {
        pid: 1,
        onOutput: (cb) => listeners.push(cb),
        onExit: (cb) => {
          exits.push(cb);
          if (done) cb(0, "");
        },
        kill: () => {},
      };
    },
    parser: () => createStreamParser(),
  };
}

const verifiedReport = {
  summary: "完成 pnpm test",
  why: "验收要求",
  assessment: "风险：只在 pnpm test 上验证过，并发与回滚场景未覆盖，需要人工复核失败路径。",
  verified: [{ command: "pnpm test", exitCode: 0 }],
};

test("协调者闭环：结构化 doneWhen 透传到契约与待审通知，strictAudit 按收据拒/放 pass", async () => {
  const home = mkdtempSync(join(tmpdir(), "coord-verify-home-"));
  const project = mkdtempSync(join(tmpdir(), "coord-verify-proj-"));
  const storage = new Storage(home, project);
  const requests: ChildLaunchRequest[] = [];
  const registry = new TaskRegistry();
  const notifications = new NotificationCenter();
  notifications.attach(registry);
  const engine = new TaskEngine({
    registry,
    machineReader: machine,
    host: makeScriptedHost(requests, [
      { outcomes: [{ id: "c1", command: "pnpm test", exitCode: 0 }], report: verifiedReport },
      {
        outcomes: [
          { id: "c1", command: "pnpm test", exitCode: 0 },
          { id: "c2", command: "pnpm lint", exitCode: 2 },
        ],
        report: verifiedReport,
      },
    ]),
    storage,
    hostMode: "long-lived",
    coordinatorConfig: () => ({ ...DEFAULT_COORDINATOR_CONFIG, strictAudit: true }),
  });
  const partialDoneWhen: DoneWhenItem[] = [
    { id: "tests", text: "单测通过", verify: { command: "pnpm test" } },
    { id: "lint", text: "lint 期望退出码 2", verify: { command: "pnpm lint", expectExit: 2 } },
    { id: "notes", text: "说明写清楚" },
  ];
  const fullDoneWhen: DoneWhenItem[] = [
    { id: "tests", text: "单测通过", verify: { command: "pnpm test" } },
    { id: "lint", text: "lint 期望退出码 2", verify: { command: "pnpm lint", expectExit: 2 } },
  ];
  const captured: string[] = [];
  const piStub = {
    sendMessage: (message: { content?: unknown }) => {
      captured.push(String(message.content ?? ""));
      return Promise.resolve();
    },
  } as never;
  try {
    // 1) 第一轮只跑了 pnpm test：deliverable 本身是 verified，但 doneWhen verify 未全命中 ⇒ 拒 pass
    const first = await engine.dispatch({ task: "干活", doneWhen: partialDoneWhen });
    assert.ok("taskId" in first);
    const firstId = first.taskId;
    await waitFor(() => registry.get(firstId)?.status === "awaiting_review");
    assert.equal(registry.get(firstId)?.deliverable, "verified", "判词本身已 verified");
    assert.deepEqual(
      requests[0]!.doneWhen,
      partialDoneWhen,
      "结构化 doneWhen 透传到子代理 launch 请求（契约）",
    );
    assert.deepEqual(
      registry.get(firstId)?.doneWhen,
      partialDoneWhen,
      "受理记录钉死结构化 doneWhen",
    );
    const seenFirst: TaskNotification[] = [];
    deliver(piStub, notifications, (batch) => seenFirst.push(...batch));
    const firstReview = seenFirst.find((n) => n.taskId === firstId && n.kind === "review");
    assert.ok(firstReview, "待审通知已发出");
    assert.equal(firstReview.round, 1);
    assert.deepEqual(firstReview.doneWhen, partialDoneWhen);
    assert.deepEqual(
      firstReview.doneWhenVerify?.map((c) => ({
        id: c.id,
        command: c.command,
        expectExit: c.expectExit,
        matched: c.matched,
      })),
      [
        { id: "tests", command: "pnpm test", expectExit: 0, matched: true },
        { id: "lint", command: "pnpm lint", expectExit: 2, matched: false },
      ],
      "待审通知带 verify 对质情况（无 verify 的 notes 不在其中）",
    );
    assert.ok(
      captured.some((text) => text.includes("验收 verify 命中 1/2（未命中：lint）")),
      "通知文本带 verify 情况",
    );
    const rejected = await engine.review(firstId, "pass");
    assert.equal(rejected.ok, false, "verify 未全部命中时 strictAudit 拒绝 pass");
    assert.equal(rejected.status, "awaiting_review");
    assert.match(rejected.error ?? "", /strictAudit/);
    assert.match(rejected.error ?? "", /lint/);
    assert.match(rejected.error ?? "", /pnpm lint/);

    // 2) 第二轮两条 verify 都被真实收据命中 ⇒ strictAudit 放行 pass
    const second = await engine.dispatch({ task: "干活", doneWhen: fullDoneWhen });
    assert.ok("taskId" in second);
    const secondId = second.taskId;
    await waitFor(() => registry.get(secondId)?.status === "awaiting_review");
    assert.equal(registry.get(secondId)?.deliverable, "verified");
    assert.deepEqual(
      requests[1]!.doneWhen,
      fullDoneWhen,
      "结构化 doneWhen 透传到子代理 launch 请求（契约）",
    );
    const seenSecond: TaskNotification[] = [];
    deliver(piStub, notifications, (batch) => seenSecond.push(...batch));
    const secondReview = seenSecond.find((n) => n.taskId === secondId && n.kind === "review");
    assert.ok(secondReview, "第二轮待审通知已发出");
    assert.deepEqual(
      secondReview.doneWhenVerify?.map((c) => c.matched),
      [true, true],
      "全命中时待审通知标 matched",
    );
    assert.ok(
      captured.some((text) => text.includes("验收 verify 命中 2/2")),
      "全命中时通知文本带命中数",
    );
    const passed = await engine.review(secondId, "pass");
    assert.equal(passed.ok, true, "verify 全命中时 strictAudit 放行 pass");
    assert.equal(registry.get(secondId)?.status, "succeeded");
  } finally {
    await engine.shutdown();
  }
});
