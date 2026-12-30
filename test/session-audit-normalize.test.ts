// 归一化层：真夹具的**产量断言** + 两家的坑。
// kimi 适配器的等价变异（K1–K8）见 docs/audit-mutation.md 末节。
// 产量断言比判词断言值钱：适配器「什么都没认出来」时，判词测试照样全绿。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// minimax 等价变异（`mutator` 杀不掉、且在可达输入上等价）：
// - `src/audit/normalize-minimax.ts:429` `(child.input ?? {})` → `(child.input || {})`：
//   child.input 只可能是对象或 undefined，两者在这一处外延完全相等，
//   无任何测试能区分，故记为等价变异而非缺测试。
// - codex 转向识别里 `let sawAssistant = false` → `true`：
//   转向条件要求 `userCount > 1`，而首条 user 处理完 userCount 恰为 1
//   （codex 的重复输入不计数）⇒ 首条 user 恒不满足条件 ⇒ sawAssistant 的初值
//   在任何可达输入上都不可观测 ⇒ 等价。
// - `src/audit/normalize-pi.ts` 的 `(parsed.delivery.malformed ?? 0)` → `(… || 0)`：
//   malformed 只可能是 undefined 或 ≥0 的整数（core 只在 >0 时出这个键），
//   两边在可达输入上同值 ⇒ 无任何测试能区分 ⇒ 等价变异（不是缺测试）。
import { test } from "node:test";

import {
  audit,
  bashExitCode,
  editPathOf,
  normalizeClaude,
  normalizeCodex,
  normalizeKimi,
  normalizeMinimax,
  normalizeOmp,
  normalizeOpencode,
  normalizePi,
  unwrapShell,
  writePathOf,
} from "../src/audit/index.ts";
import type { SessionEvent } from "../src/audit/index.ts";

const fixture = (name: string): string[] =>
  readFileSync(new URL(`./fixtures/session-audit/${name}`, import.meta.url), "utf8").split("\n");

type ToolEvent = Extract<SessionEvent, { kind: "tool" }>;
const bashOf = (events: readonly SessionEvent[]): ToolEvent[] =>
  events.filter((e): e is ToolEvent => e.kind === "tool" && e.name === "bash");
const writeOf = (events: readonly SessionEvent[]): ToolEvent[] =>
  events.filter((e): e is ToolEvent => e.kind === "tool" && e.name === "write");
const messageOf = (events: readonly SessionEvent[]) => events.filter((e) => e.kind === "message");

// ── 真夹具：精确条数（人工核过） ─────────────────────────────────────────

test("codex 真夹具：33 条命令全带退出码、1 条路径收据、27 条消息", () => {
  const result = normalizeCodex(fixture("codex-write.jsonl"));
  const bash = bashOf(result.events);
  assert.equal(bash.length, 33, "命令条数");
  assert.equal(bash.filter((e) => typeof e.exitCode === "number").length, 33, "每条都要有退出码");
  assert.equal(writeOf(result.events).length, 1, "FileChange 的键数");
  assert.equal(messageOf(result.events).length, 27);
  assert.equal(result.malformed, 0);
  assert.ok((result.report ?? "").trim() !== "", "报告要抽得出来");
});

test("codex 真夹具（只读会话）：11 条命令、0 条路径收据", () => {
  const result = normalizeCodex(fixture("codex-readonly.jsonl"));
  assert.equal(bashOf(result.events).length, 11);
  assert.equal(writeOf(result.events).length, 0);
  assert.equal(result.malformed, 0);
});

test("codex 实时流（真跑抓的）：snake_case 的 file_change / agent_message 都要认", () => {
  // 这份夹具是 `codex exec --json` 的真输出。历史是 PascalCase、实时是 snake_case，
  // 而且实时的 `changes` 是数组不是对象——两处都踩过。
  const result = normalizeCodex(fixture("codex-live.jsonl"));
  const writes = writeOf(result.events);
  assert.equal(writes.length, 1, "file_change 的数组形状");
  assert.equal(writes[0]!.input.path, "/tmp/cx/src/a.txt");
  assert.ok((result.report ?? "").includes("src/a.txt"), "agent_message.text 要直取");
});

test("claude 真夹具：13 条命令、3 条写收据、Read 不算写", () => {
  const result = normalizeClaude(fixture("claude-write.jsonl"));
  const bash = bashOf(result.events);
  assert.equal(bash.length, 13);
  assert.equal(bash.filter((e) => typeof e.exitCode === "number").length, 13);
  // 夹具里有 2 次 Read、3 次 Edit：只有 Edit 进路径收据。
  assert.equal(writeOf(result.events).length, 3);
  assert.equal(result.malformed, 0);
  assert.ok((result.report ?? "").trim() !== "");
});

// ── codex 的坑 ──────────────────────────────────────────────────────────

test("codex：`command` 是 argv 数组时取最后一项（脚本本体）", () => {
  assert.equal(unwrapShell(["/bin/zsh", "-lc", "pnpm test"]), "pnpm test");
});

test("codex：字符串外壳只剥一层", () => {
  assert.equal(unwrapShell('/bin/zsh -lc "pnpm test && pnpm lint"'), "pnpm test && pnpm lint");
});

test("codex：同一 call_id 的两本账只记一条，命令串取原文", () => {
  // 历史里 `event_msg/CommandExecution` 与 `response_item/function_call` 描述同一批命令；
  // 执行侧会被包装（`rtk ls`），命令串要取原文，退出码取 CE。
  const lines = [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        call_id: "call_x",
        arguments: '{"cmd":"ls -la"}',
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "call_x",
          command: ["/bin/zsh", "-lc", "rtk ls -la"],
          exit_code: 0,
        },
      },
    }),
  ];
  const result = normalizeCodex(lines);
  const bash = bashOf(result.events);
  assert.equal(bash.length, 1, "两本账不能双计");
  assert.equal(bash[0]!.input.command, "ls -la", "取原文，不取 rtk 包装串");
  assert.equal(bash[0]!.exitCode, 0);
});

test("codex：只有 function_call 没有完成项 ⇒ 不是收据", () => {
  const lines = [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        call_id: "call_y",
        arguments: '{"cmd":"ls"}',
      },
    }),
  ];
  assert.equal(bashOf(normalizeCodex(lines).events).length, 0);
});

test("codex：FileChange 的 changes 是对象，取键当路径收据", () => {
  const lines = [
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "FileChange", changes: { "/repo/a.ts": { type: "update" } } },
      },
    }),
  ];
  const writes = writeOf(normalizeCodex(lines).events);
  assert.deepEqual(
    writes.map((e) => e.kind === "tool" && e.input.path),
    ["/repo/a.ts"],
  );
});

// ── claude 的坑 ─────────────────────────────────────────────────────────

const claudeLine = (type: string, blocks: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type, message: { content: blocks }, ...extra });

test("claude：`Exit code N` 取 N", () => {
  const lines = [
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claudeLine("user", [{ type: "tool_result", tool_use_id: "t1", content: "Exit code 1\nboom" }]),
  ];
  const bash = bashOf(normalizeClaude(lines).events);
  assert.equal(bash.length, 1);
  assert.equal(bash[0]!.exitCode, 1);
});

test("claude：`is_error` 且无标记 ⇒ 不是收据（命令根本没跑）", () => {
  const lines = [
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claudeLine("user", [
      {
        type: "tool_result",
        tool_use_id: "t1",
        is_error: true,
        content: "PreToolUse:Bash hook error: blocked",
      },
    ]),
  ];
  assert.equal(bashOf(normalizeClaude(lines).events).length, 0);
});

test("claude #7：is_error:true 否决 Exit code 0 洗白但保留非零失败码", () => {
  const runBash = (content: string, isError?: boolean): ToolEvent[] => {
    const lines = [
      claudeLine("assistant", [
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
      ]),
      claudeLine("user", [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content,
          ...(isError === undefined ? {} : { is_error: isError }),
        },
      ]),
    ];
    return bashOf(normalizeClaude(lines).events);
  };

  assert.deepEqual(
    runBash("Exit code 0\n先打印成功标记，随后命令失败", true),
    [],
    "is_error:true 是失败实证，不能被正文 Exit code 0 洗成可信 0 码收据",
  );
  const failed = runBash("Exit code 7\nboom", true);
  assert.equal(failed.length, 1, "is_error:true 配非零真实退出码仍保留失败收据");
  assert.equal(failed[0]!.exitCode, 7);
  const ok = runBash("Exit code 0\nok", false);
  assert.equal(ok.length, 1, "对照组 is_error:false + Exit code 0 仍产成功收据");
  assert.equal(ok[0]!.exitCode, 0);
});

test("claude：后台命令不是收据（退出码还没出来）", () => {
  const lines = [
    claudeLine("assistant", [
      {
        type: "tool_use",
        id: "t1",
        name: "Bash",
        input: { command: "pnpm build", run_in_background: true },
      },
    ]),
    claudeLine("user", [
      {
        type: "tool_result",
        tool_use_id: "t1",
        content: "Command running in background with ID: b1",
      },
    ]),
  ];
  assert.equal(bashOf(normalizeClaude(lines).events).length, 0);
});

test("claude：前台超时被转后台也不是收据", () => {
  const lines = [
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claudeLine("user", [
      {
        type: "tool_result",
        tool_use_id: "t1",
        content:
          "The command did not complete within its 120s timeout and was moved to the background",
      },
    ]),
  ];
  assert.equal(bashOf(normalizeClaude(lines).events).length, 0);
});

test("claude：`tool_result` 不会变成 user 消息（否则报告永远被当陈旧）", () => {
  const lines = [
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
    ]),
    claudeLine("user", [{ type: "tool_result", tool_use_id: "t1", content: "Exit code 0\nok" }]),
  ];
  const roles = messageOf(normalizeClaude(lines).events).map((e) => e.kind === "message" && e.role);
  assert.deepEqual(roles, []);
});

test("claude：侧链的写不算主链收据", () => {
  const lines = [
    claudeLine(
      "assistant",
      [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/a.ts" } }],
      {
        isSidechain: true,
      },
    ),
    claudeLine("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }], {
      isSidechain: true,
    }),
  ];
  assert.equal(writeOf(normalizeClaude(lines).events).length, 0);
});

test("claude 真夹具（只读会话）：5 条命令、0 条路径收据", () => {
  const result = normalizeClaude(fixture("claude-readonly.jsonl"));
  const bash = bashOf(result.events);
  assert.equal(bash.length, 5);
  assert.equal(bash.filter((e) => typeof e.exitCode === "number").length, 5);
  assert.equal(writeOf(result.events).length, 0, "Read 不算写");
  assert.equal(result.malformed, 0);
});

test("跨流：同一份任务在 codex 与 claude 两条流上判词相同", () => {
  // 验收第 3 条。两份夹具是**同一次任务**的两种形状（手工按真机形状写的）：
  // 一条 `pnpm test`、一次写 `src/a.ts`、一句「改了 src/a.ts，pnpm test 跑通了」。
  const codexLines = [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        call_id: "call_1",
        arguments: '{"cmd":"pnpm test"}',
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "call_1",
          command: ["/bin/zsh", "-lc", "pnpm test"],
          exit_code: 0,
        },
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "FileChange", changes: { "/repo/src/a.ts": { type: "add" } } },
      },
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "改了 `src/a.ts`，`pnpm test` 跑通了。" }],
      },
    }),
  ];
  const claudeLines = [
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/src/a.ts" } },
      { type: "tool_use", id: "t2", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claudeLine("user", [
      { type: "tool_result", tool_use_id: "t1", content: "ok" },
      { type: "tool_result", tool_use_id: "t2", content: "Exit code 0\nall pass" },
    ]),
    claudeLine("assistant", [{ type: "text", text: "改了 `src/a.ts`，`pnpm test` 跑通了。" }]),
  ];
  const a = normalizeCodex(codexLines);
  const b = normalizeClaude(claudeLines);
  const cwd = { cwd: "/repo" };
  assert.equal(
    audit(a.events, a.report, cwd).deliverable,
    audit(b.events, b.report, cwd).deliverable,
  );
  assert.equal(audit(a.events, a.report, cwd).deliverable, "verified");
});

test("claude：转向在报告之后 ⇒ unverified + notes", () => {
  // 事件必须按流里的顺序进数组：转向（user）排在报告（assistant）之后，
  // 「报告早于最后一次转向」这条判定才看得见转向。
  const lines = [
    claudeLine("user", [{ type: "text", text: "跑一下测试" }]),
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claudeLine("user", [
      { type: "tool_result", tool_use_id: "t1", content: "Exit code 0\nall pass" },
    ]),
    claudeLine("assistant", [{ type: "text", text: "`pnpm test` 跑通了。" }]),
    claudeLine("user", [{ type: "text", text: "等一下，先别写报告" }]),
  ];
  const result = normalizeClaude(lines);
  const msgs = result.events.filter((e) => e.kind === "message");
  const reportAt = msgs.findIndex((e) => e.kind === "message" && e.role === "assistant");
  const steerAt = msgs.findIndex(
    (e) => e.kind === "message" && e.role === "user" && e.steer === true,
  );
  assert.ok(steerAt > reportAt, "转向必须排在报告之后");
  const verdict = audit(result.events, result.report);
  assert.equal(verdict.deliverable, "unverified");
  assert.ok(verdict.notes.includes("report predates last steer"));
});

test("codex：转向在报告之后 ⇒ unverified + notes", () => {
  const lines = [
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "UserMessage", content: [{ type: "text", text: "跑一下测试" }] },
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "c1",
          command: ["/bin/zsh", "-lc", "pnpm test"],
          exit_code: 0,
        },
      },
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "`pnpm test` 跑通了。" }],
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "UserMessage", content: [{ type: "text", text: "等一下，先别写报告" }] },
      },
    }),
  ];
  const result = normalizeCodex(lines);
  const msgs = result.events.filter((e) => e.kind === "message");
  const reportAt = msgs.findIndex((e) => e.kind === "message" && e.role === "assistant");
  const steerAt = msgs.findIndex(
    (e) => e.kind === "message" && e.role === "user" && e.steer === true,
  );
  assert.ok(steerAt > reportAt, "转向必须排在报告之后");
  const verdict = audit(result.events, result.report);
  assert.equal(verdict.deliverable, "unverified");
  assert.ok(verdict.notes.includes("report predates last steer"));
});

test("codex：同一条输入落两次（两种形态）⇒ 不算转向", () => {
  // codex 把一次输入记在 UserMessage item 与 response_item message 两处 ⇒ 两条 user 事件。
  // 去重后只有一条 user ⇒ 不产 steer ⇒ 不会假 stale。
  const userItem = (text: string): string =>
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "UserMessage", content: [{ type: "text", text }] },
      },
    });
  const userMessage = (text: string): string =>
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "text", text }] },
    });
  const result = normalizeCodex([userItem("跑一下测试"), userMessage("跑一下测试")]);
  const users = result.events.filter(
    (e): e is Extract<SessionEvent, { kind: "message" }> =>
      e.kind === "message" && e.role === "user",
  );
  // 两条事件都还在（消息条数是既有契约），但同一条输入不算转向。
  assert.equal(users.length, 2);
  assert.equal(users.filter((u) => u.steer === true).length, 0);
});

test("codex：agent 开过口之后的第一条 user 消息不算转向", () => {
  // 续跑/恢复的会话里 assistant 先落，随后那条 user 是任务本身，不是转向。
  const lines = [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "我在。" }],
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "UserMessage", content: [{ type: "text", text: "跑一下测试" }] },
      },
    }),
  ];
  const result = normalizeCodex(lines);
  const users = result.events.filter(
    (e): e is Extract<SessionEvent, { kind: "message" }> =>
      e.kind === "message" && e.role === "user",
  );
  assert.equal(users.length, 1);
  assert.equal(users[0]!.steer, undefined, "首条 user 消息不是转向");
});

test("codex：agent 开过口之后用户重复同一句 ⇒ 算转向", () => {
  // 用户把同一句又说一遍（催一句）是真的转向，不是「同一条输入的两种形态」。
  // 改之前：同文一律当重复落库 ⇒ 转向被吞 ⇒ 报告早于转向判不出来。
  const userItem = (text: string): string =>
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "UserMessage", content: [{ type: "text", text }] },
      },
    });
  const lines = [
    userItem("继续"),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "我在。" }],
      },
    }),
    userItem("继续"),
  ];
  const result = normalizeCodex(lines);
  const users = result.events.filter(
    (e): e is Extract<SessionEvent, { kind: "message" }> =>
      e.kind === "message" && e.role === "user",
  );
  assert.equal(users.length, 2);
  assert.equal(users[1]!.steer, true, "重复同一句是转向");
});

test("codex：以 `<` 开头的合成消息不算转向（注入的上下文不是人话）", () => {
  // codex 把注入的上下文记成 `<environment_context>…` 这种 user 消息。
  // 改之前：它占了「第一条 user」的名额 ⇒ 真实任务被标成转向 ⇒ 报告被判 stale。
  const userItem = (text: string): string =>
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "UserMessage", content: [{ type: "text", text }] },
      },
    });
  const lines = [
    userItem("<environment_context>cwd: /repo</environment_context>"),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "好的。" }],
      },
    }),
    userItem("跑一下测试"),
  ];
  const result = normalizeCodex(lines);
  const users = result.events.filter(
    (e): e is Extract<SessionEvent, { kind: "message" }> =>
      e.kind === "message" && e.role === "user",
  );
  assert.equal(users.length, 2);
  assert.equal(users[1]!.steer, undefined, "合成消息不算 user 输入 ⇒ 真实任务不是转向");
});

test("claude：非 Bash 的 result 里出现 `Exit code` 不会被当退出码", () => {
  const lines = [
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/repo/a.ts" } },
    ]),
    claudeLine("user", [
      { type: "tool_result", tool_use_id: "t1", content: "Exit code 0\n(this is file text)" },
    ]),
  ];
  const events = normalizeClaude(lines).events;
  assert.equal(bashOf(events).length, 0);
  assert.equal(writeOf(events).length, 0);
});

// ── 逐分支补测：把变异测试里幸存的分支钉住 ──────────────────────────────

test("codex：UserMessage 走 content[]，role 是 user", () => {
  const lines = [
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "UserMessage", content: [{ type: "text", text: "帮我看看" }] },
      },
    }),
  ];
  const roles = normalizeCodex(lines)
    .events.filter((e) => e.kind === "message")
    .map((e) => (e.kind === "message" ? e.role : ""));
  assert.deepEqual(roles, ["user"]);
});

test("codex：多条 final_answer 时报告取最后一条", () => {
  const lines = [
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "第一版", phase: "final_answer" },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "第二版", phase: "final_answer" },
    }),
  ];
  assert.equal(normalizeCodex(lines).report, "第二版");
});

test("codex：没有 final_answer 时回落到最后一条 assistant", () => {
  const lines = [
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "旁白", phase: "commentary" },
    }),
  ];
  assert.equal(normalizeCodex(lines).report, "旁白");
});

test("codex：AgentMessage 只有 content[] 没有 text 也能取到", () => {
  const lines = [
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "AgentMessage", content: [{ type: "Text", text: "正文在 content 里" }] },
      },
    }),
  ];
  assert.equal(normalizeCodex(lines).report, "正文在 content 里");
});

test("codex：arguments 不是合法 JSON 时返回 undefined，不抛", () => {
  const lines = [
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        call_id: "c1",
        arguments: "不是 JSON",
      },
    }),
  ];
  assert.equal(bashOf(normalizeCodex(lines).events).length, 0);
});

test("codex：坏行计入 malformed，不影响好行", () => {
  const result = normalizeCodex([
    "{ 坏行",
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "好" } }),
  ]);
  assert.equal(result.malformed, 1);
  assert.equal(result.report, "好");
});

test("codex：`meta` 带 cwd 时写进事件流，file:// 前缀去掉", () => {
  const lines = [JSON.stringify({ type: "session_meta", payload: { cwd: "file:///repo/x" } })];
  const meta = normalizeCodex(lines).events.find((e) => e.kind === "meta");
  assert.equal(meta?.kind === "meta" ? meta.cwd : undefined, "/repo/x");
});

test("claude：第一条 user 文本是任务，后面才是转向", () => {
  const lines = [
    claudeLine("user", [{ type: "text", text: "任务" }]),
    claudeLine("user", [{ type: "text", text: "转向" }]),
  ];
  const messages = messageOf(normalizeClaude(lines).events);
  assert.equal(messages.length, 2);
  assert.equal(messages[0]!.kind === "message" ? messages[0]!.steer : true, undefined);
  assert.equal(messages[1]!.kind === "message" ? messages[1]!.steer : false, true);
});

test("claude：配不上 tool_use 的 tool_result 直接忽略", () => {
  const lines = [
    claudeLine("user", [{ type: "tool_result", tool_use_id: "不存在", content: "Exit code 0" }]),
  ];
  const result = normalizeClaude(lines);
  assert.equal(bashOf(result.events).length, 0);
  assert.equal(result.malformed, 0);
});

test("claude：tool_result 的 content 是数组时也能取文本", () => {
  const lines = [
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
    ]),
    claudeLine("user", [
      {
        type: "tool_result",
        tool_use_id: "t1",
        content: [{ type: "text", text: "Exit code 3\nboom" }],
      },
    ]),
  ];
  const bash = bashOf(normalizeClaude(lines).events);
  assert.equal(bash[0]!.exitCode, 3);
});

test("claude：NotebookEdit 也进路径收据", () => {
  const lines = [
    claudeLine("assistant", [
      {
        type: "tool_use",
        id: "t1",
        name: "NotebookEdit",
        input: { notebook_path: "/repo/n.ipynb" },
      },
    ]),
    claudeLine("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
  ];
  const writes = writeOf(normalizeClaude(lines).events);
  assert.equal(writes[0]!.input.path, "/repo/n.ipynb");
});

test("claude：没有 tool_result 的写不算收据", () => {
  const lines = [
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Write", input: { file_path: "/repo/a.ts" } },
    ]),
  ];
  assert.equal(writeOf(normalizeClaude(lines).events).length, 0);
});

test("claude：侧链的 assistant 文本不进报告", () => {
  const lines = [
    claudeLine("assistant", [{ type: "text", text: "主链正文" }]),
    claudeLine("assistant", [{ type: "text", text: "侧链正文" }], { isSidechain: true }),
  ];
  assert.equal(normalizeClaude(lines).report, "主链正文");
});

// ── 再补一批：分词器的边界与「字段缺省」分支 ────────────────────────────

test("codex：CommandExecution 缺 id 时照样收命令（只是没有原文可对）", () => {
  const lines = [
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "CommandExecution", command: ["/bin/sh", "-c", "ls"], exit_code: 0 },
      },
    }),
  ];
  const bash = bashOf(normalizeCodex(lines).events);
  assert.equal(bash.length, 1);
  assert.equal(bash[0]!.input.command, "ls");
});

test("codex：空 changes 不产路径收据，也不崩", () => {
  const lines = [
    JSON.stringify({
      type: "event_msg",
      payload: { type: "item_completed", item: { type: "FileChange", changes: {} } },
    }),
  ];
  assert.equal(writeOf(normalizeCodex(lines).events).length, 0);
});

test("codex：不认识的 item 类型直接跳过", () => {
  const lines = [
    JSON.stringify({
      type: "event_msg",
      payload: { type: "item_completed", item: { type: "SomethingElse" } },
    }),
  ];
  const result = normalizeCodex(lines);
  assert.equal(result.events.length, 0);
  assert.equal(result.malformed, 0);
});

test("claude：tool_use 缺 id 时跳过（配不上结果）", () => {
  const lines = [
    claudeLine("assistant", [{ type: "tool_use", name: "Bash", input: { command: "ls" } }]),
  ];
  assert.equal(bashOf(normalizeClaude(lines).events).length, 0);
});

test("claude：Bash 缺 command 时不产收据", () => {
  const lines = [
    claudeLine("assistant", [{ type: "tool_use", id: "t1", name: "Bash", input: {} }]),
    claudeLine("user", [{ type: "tool_result", tool_use_id: "t1", content: "Exit code 0" }]),
  ];
  const result = normalizeClaude(lines);
  // 空命令会被 collectReceipts 丢掉，这里断言归一化层也没崩。
  assert.equal(result.malformed, 0);
});

test("claude：空文本块不进消息", () => {
  const lines = [claudeLine("assistant", [{ type: "text", text: "" }])];
  assert.equal(messageOf(normalizeClaude(lines).events).length, 0);
});

test("claude：content 既不是数组也不是字符串时安全跳过", () => {
  const lines = [JSON.stringify({ type: "assistant", message: { content: 42 } })];
  const result = normalizeClaude(lines);
  assert.equal(result.events.length, 0);
  assert.equal(result.malformed, 0);
});

// ── 表驱动：把所有信封/工具/结果形状一次铺开 ────────────────────────────
// 单条用例覆盖一张表，比逐条写更省，也能一次钉住多个分支。

test("表驱动：codex 的每种信封与 item 类型各归各位", () => {
  const cases: Array<{ name: string; line: string; bash: number; write: number; msg: number }> = [
    {
      name: "历史 envelope + CommandExecution",
      line: JSON.stringify({
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "CommandExecution", command: ["/bin/sh", "-c", "ls"], exit_code: 0 },
        },
      }),
      bash: 1,
      write: 0,
      msg: 0,
    },
    {
      name: "实时 envelope + command_execution（snake）",
      line: JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", command: "ls", exit_code: 0 },
      }),
      bash: 1,
      write: 0,
      msg: 0,
    },
    {
      name: "历史 envelope + FileChange（对象）",
      line: JSON.stringify({
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "FileChange", changes: { "/a.ts": { type: "add" } } },
        },
      }),
      bash: 0,
      write: 1,
      msg: 0,
    },
    {
      name: "实时 envelope + file_change（数组）",
      line: JSON.stringify({
        type: "item.completed",
        item: { type: "file_change", changes: [{ path: "/a.ts" }] },
      }),
      bash: 0,
      write: 1,
      msg: 0,
    },
    {
      name: "AgentMessage（Pascal）",
      line: JSON.stringify({
        type: "item.completed",
        item: { type: "AgentMessage", content: [{ type: "Text", text: "hi" }] },
      }),
      bash: 0,
      write: 0,
      msg: 1,
    },
    {
      name: "agent_message（snake，带 text）",
      line: JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "hi" } }),
      bash: 0,
      write: 0,
      msg: 1,
    },
    {
      name: "UserMessage（content 数组）",
      line: JSON.stringify({
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "UserMessage", content: [{ type: "text", text: "喂" }] },
        },
      }),
      bash: 0,
      write: 0,
      msg: 1,
    },
    {
      name: "response_item/message（role=user）",
      line: JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "喂" }] },
      }),
      bash: 0,
      write: 0,
      msg: 1,
    },
    {
      name: "未知类型",
      line: JSON.stringify({ type: "turn.started" }),
      bash: 0,
      write: 0,
      msg: 0,
    },
  ];
  for (const item of cases) {
    const result = normalizeCodex([item.line]);
    assert.equal(bashOf(result.events).length, item.bash, `${item.name}：命令`);
    assert.equal(writeOf(result.events).length, item.write, `${item.name}：路径`);
    assert.equal(messageOf(result.events).length, item.msg, `${item.name}：消息`);
  }
});

test("表驱动：claude 的每种工具与结果组合", () => {
  const bashUse = (name: string, input: unknown, id = "t1"): string =>
    claudeLine("assistant", [{ type: "tool_use", id, name, input }]);
  const result = (content: unknown, extra: Record<string, unknown> = {}, id = "t1"): string =>
    claudeLine("user", [{ type: "tool_result", tool_use_id: id, content, ...extra }]);

  const cases: Array<{ name: string; lines: string[]; bash: number; write: number }> = [
    {
      name: "Bash + Exit code 0",
      lines: [bashUse("Bash", { command: "ls" }), result("Exit code 0\nok")],
      bash: 1,
      write: 0,
    },
    {
      name: "Bash + Exit code 7",
      lines: [bashUse("Bash", { command: "ls" }), result("Exit code 7\nboom")],
      bash: 1,
      write: 0,
    },
    {
      name: "Bash + 无标记成功",
      lines: [bashUse("Bash", { command: "ls" }), result("普通输出")],
      bash: 1,
      write: 0,
    },
    {
      name: "Bash + is_error 无标记",
      lines: [bashUse("Bash", { command: "ls" }), result("hook error", { is_error: true })],
      bash: 0,
      write: 0,
    },
    {
      name: "Bash + 后台",
      lines: [
        bashUse("Bash", { command: "ls", run_in_background: true }),
        result("Command running in background"),
      ],
      bash: 0,
      write: 0,
    },
    {
      name: "Bash + 超时转后台",
      lines: [
        bashUse("Bash", { command: "ls" }),
        result("did not complete within its 120s timeout"),
      ],
      bash: 0,
      write: 0,
    },
    {
      name: "Write",
      lines: [bashUse("Write", { file_path: "/a.ts" }), result("ok")],
      bash: 0,
      write: 1,
    },
    {
      name: "Edit",
      lines: [bashUse("Edit", { file_path: "/a.ts" }), result("ok")],
      bash: 0,
      write: 1,
    },
    {
      name: "NotebookEdit",
      lines: [bashUse("NotebookEdit", { notebook_path: "/a.ipynb" }), result("ok")],
      bash: 0,
      write: 1,
    },
    {
      name: "Read 不算写",
      lines: [bashUse("Read", { file_path: "/a.ts" }), result("Exit code 0")],
      bash: 0,
      write: 0,
    },
    {
      name: "Grep 不算写",
      lines: [bashUse("Grep", { pattern: "x" }), result("ok")],
      bash: 0,
      write: 0,
    },
  ];
  for (const item of cases) {
    const normalized = normalizeClaude(item.lines);
    assert.equal(bashOf(normalized.events).length, item.bash, `${item.name}：命令`);
    assert.equal(writeOf(normalized.events).length, item.write, `${item.name}：路径`);
  }
});

test("类型闸：非字符串的 text 不当正文", () => {
  const lines = [
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: 123 } }),
  ];
  assert.equal(messageOf(normalizeCodex(lines).events).length, 0);
});

test("类型闸：空字符串 text 不当正文", () => {
  const lines = [
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "" } }),
  ];
  assert.equal(messageOf(normalizeCodex(lines).events).length, 0);
});

test("类型闸：字符串形式的 exit_code 不算退出码", () => {
  const lines = [
    JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", command: "ls", exit_code: "0" },
    }),
  ];
  const bash = bashOf(normalizeCodex(lines).events);
  assert.equal(bash.length, 1);
  assert.equal(typeof bash[0]!.exitCode, "undefined");
});

test("类型闸：content 是 null 的 tool_result 不崩", () => {
  const lines = [
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
    ]),
    claudeLine("user", [{ type: "tool_result", tool_use_id: "t1", content: null }]),
  ];
  const result = normalizeClaude(lines);
  assert.equal(result.malformed, 0);
  // 空输出按成功算：marker 没有、is_error 没有、也没后台标记。
  assert.equal(bashOf(result.events).length, 1);
});

// ── 逐字段 deepEqual：一条用例钉死整个形状 ────────────────────────────────
// 计数只说明「数量对」，形状错（字段缺省、顺序、类型）照样漏。这两条把整份输出
// 一次比完——归一化层的任何字段级变异都跑不掉。

test("形状：codex 一条完整会话归一化后逐字段相等", () => {
  const lines = [
    JSON.stringify({ type: "session_meta", payload: { cwd: "file:///repo" } }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        call_id: "c1",
        arguments: '{"cmd":"ls"}',
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "c1",
          command: ["/bin/zsh", "-lc", "rtk ls"],
          exit_code: 0,
        },
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "FileChange", changes: { "/repo/a.ts": { type: "add" } } },
      },
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "done" }],
      },
    }),
  ];
  assert.deepEqual(normalizeCodex(lines), {
    events: [
      { kind: "meta", cwd: "/repo" },
      { kind: "tool", name: "bash", input: { command: "ls" }, exitCode: 0 },
      { kind: "tool", name: "write", input: { path: "/repo/a.ts" }, cwd: "/repo" },
      { kind: "message", role: "assistant", text: "done" },
    ],
    report: "done",
    malformed: 0,
  });
});

test("形状：claude 一次会话归一化后逐字段相等", () => {
  const lines = [
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/a.ts" } },
      { type: "tool_use", id: "t2", name: "Bash", input: { command: "pnpm test" } },
      { type: "text", text: "做完了" },
    ]),
    claudeLine("user", [
      { type: "tool_result", tool_use_id: "t1", content: "ok" },
      { type: "tool_result", tool_use_id: "t2", content: "Exit code 0\nok" },
    ]),
  ];
  // 事件按流里的顺序进数组：assistant 的正文（第一行）排在它的工具收据（第二行）之前。
  // 改之前 assistant 事件被统一挪到数组末尾 ⇒ 转向永远排在报告后面 ⇒ stale 判不出来。
  assert.deepEqual(normalizeClaude(lines), {
    events: [
      { kind: "message", role: "assistant", text: "做完了" },
      { kind: "tool", name: "write", input: { path: "/repo/a.ts" } },
      { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 0 },
    ],
    report: "做完了",
    malformed: 0,
  });
});

// ── pi：同一件事的第三种形状 ────────────────────────────────────────────

test("形状：pi 一条会话归一化后逐字段相等", () => {
  const lines = [
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "edit",
      toolCallId: "1",
      args: { path: "/repo/a.ts" },
    }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "1", isError: false }),
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "2",
      args: { command: "pnpm test" },
    }),
    // 真机 pi 的 bash 恒带 structuredContent.exit_code（这次跑通了，码是 0）
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "2",
      result: { structuredContent: { exit_code: 0 } },
      isError: false,
    }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "改了 `src/a.ts`，`pnpm test` 跑通了。" }],
      },
    }),
  ];
  assert.deepEqual(normalizePi(lines), {
    events: [
      { kind: "tool", name: "write", input: { path: "/repo/a.ts" } },
      { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 0 },
      { kind: "message", role: "assistant", text: "改了 `src/a.ts`，`pnpm test` 跑通了。" },
    ],
    report: "改了 `src/a.ts`，`pnpm test` 跑通了。",
    // 流里没有 child_report（两种通道都没有）⇒ 抽不出结构化自述，CLI 退回散文层。
    claims: null,
    claimsReport: null,
    malformed: 0,
    pathsTruncated: false,
    commandsTruncated: false,
    toolCallsTruncated: false,
  });
});

test("pi：跑挂的命令记真实退出码 1，判词跟着降", () => {
  const lines = [
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "2",
      args: { command: "pnpm test" },
    }),
    // 真机 pi 的失败 bash：退出码 1 + isError
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "2",
      result: { structuredContent: { exit_code: 1 } },
      isError: true,
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "`pnpm test` 跑通了。" }] },
    }),
  ];
  const normalized = normalizePi(lines);
  assert.equal(bashOf(normalized.events)[0]!.exitCode, 1);
  assert.equal(audit(normalized.events, normalized.report).deliverable, "unverified");
});

test("pi：结局未知不给码（不编造退出码）", () => {
  // 流里既没有 exit_code 也没有 isError ⇒ 结局未知 ⇒ 不给码。
  // 给码 = 判词层认这条收据可信（trusted = 有数字码）⇒ 没码就不产写盘证据、
  // 判词不顶格 verified——旧口径在这里编 0，把「没跑通」判成了「已核对」。
  const lines = [
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "3",
      args: { command: "pnpm test" },
    }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "3" }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "`pnpm test` 跑通了。" }] },
    }),
  ];
  const normalized = normalizePi(lines);
  assert.equal(bashOf(normalized.events)[0]!.exitCode, undefined, "没码就不能编一个 0");
  assert.notEqual(audit(normalized.events, normalized.report).deliverable, "verified");
});

test("pi：isError 但没有退出码 ⇒ 不给码（不编造 1）", () => {
  // 真机 bash 超时/中止就是这种形状：知道挂了，但拿不到码。
  const lines = [
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "4",
      args: { command: "pnpm test" },
    }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "4", isError: true }),
  ];
  const normalized = normalizePi(lines);
  assert.equal(bashOf(normalized.events)[0]!.exitCode, undefined, "没码就不能编一个 1");
});

test("pi：坏行数透传（malformed 不再是 0）", () => {
  // 解析器数了坏行，归一化器以前写死 0 ⇒ CLI 那条「N 行读不了」的 note 永不出现。
  const lines = [
    "{不是 JSON",
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "5",
      args: { command: "pnpm test" },
    }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "5", isError: false }),
  ];
  assert.equal(normalizePi(lines).malformed, 1, "坏行要看得见");
});

test("跨流（三家）：同一个任务三种形状判词相同", () => {
  const text = "改了 `src/a.ts`，`pnpm test` 跑通了。";
  const codex = normalizeCodex([
    JSON.stringify({
      type: "item.completed",
      item: { type: "file_change", changes: [{ path: "/repo/src/a.ts" }] },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", command: "pnpm test", exit_code: 0 },
    }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }),
  ]);
  const claude = normalizeClaude([
    claudeLine("assistant", [
      { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/src/a.ts" } },
      { type: "tool_use", id: "t2", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claudeLine("user", [
      { type: "tool_result", tool_use_id: "t1", content: "ok" },
      { type: "tool_result", tool_use_id: "t2", content: "Exit code 0" },
    ]),
    claudeLine("assistant", [{ type: "text", text }]),
  ]);
  const pi = normalizePi([
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "edit",
      toolCallId: "1",
      args: { path: "/repo/src/a.ts" },
    }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "1", isError: false }),
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "2",
      args: { command: "pnpm test" },
    }),
    // 真机 pi 的 bash 恒带 structuredContent.exit_code：没码就不给码，
    // 归一化层不许编一个 0（编了就把「没跑通」判成「已核对」）。
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "2",
      result: { structuredContent: { exit_code: 0 } },
      isError: false,
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text }] },
    }),
  ]);
  const verdicts = [codex, claude, pi].map(
    (r) => audit(r.events, r.report, { cwd: "/repo" }).deliverable,
  );
  assert.deepEqual(verdicts, ["verified", "verified", "verified"]);
});

test("类型闸（表）：每个字段塞错类型都不产收据、也不崩", () => {
  const codexCases: string[] = [
    JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", command: 123, exit_code: 0 },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "file_change", changes: "不是数组也不是对象" },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "file_change", changes: [{ path: 123 }] },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", content: [{ type: "Text", text: null }] },
    }),
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "assistant", content: "不是数组" },
    }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: 123, content: [] } }),
  ];
  for (const line of codexCases) {
    const result = normalizeCodex([line]);
    assert.equal(bashOf(result.events).length, 0, `codex 不该产命令：${line}`);
    assert.equal(writeOf(result.events).length, 0, `codex 不该产路径：${line}`);
    assert.equal(result.malformed, 0);
  }

  const claudeCases: Array<[string, unknown, unknown]> = [
    ["Bash", { command: 123 }, "Exit code 0"],
    ["Write", { file_path: 123 }, "ok"],
    ["Edit", { file_path: "" }, "ok"],
    ["NotebookEdit", { notebook_path: null }, "ok"],
  ];
  for (const [name, input, output] of claudeCases) {
    const lines = [
      claudeLine("assistant", [{ type: "tool_use", id: "t1", name, input }]),
      claudeLine("user", [{ type: "tool_result", tool_use_id: "t1", content: output }]),
    ];
    const result = normalizeClaude(lines);
    assert.equal(result.malformed, 0, `${name} 不该崩`);
    assert.equal(bashOf(result.events).length, 0, `${name} 不该产命令`);
    assert.equal(writeOf(result.events).length, 0, `${name} 不该产路径`);
  }
});

// ── 边界行为表：每行钉住一条规则的实际输出 ──────────────────────────────
// 这些不是「顺手记下来的现状」，每一条都对应方案里的一条裁定：
// 空命令不算收据、点开头的隐藏文件不算路径、侧链不算、没配对的 tool_result 丢掉、
// `is_error` 没标记就丢、`Exit code N` 只认开头。

test("codex 边界表", () => {
  const J = JSON.stringify;
  const cases: Array<[string[], number, string | undefined]> = [
    // [行, 期望事件数, 期望第一个命令]
    [
      [
        J({
          type: "item.completed",
          item: { type: "command_execution", command: ["sh", "-lc", "ls"], exit_code: 0 },
        }),
      ],
      1,
      "ls",
    ],
    [
      [
        J({
          type: "item.completed",
          item: { type: "command_execution", command: "", exit_code: 0 },
        }),
      ],
      0,
      undefined,
    ],
    [[J({ type: "item.completed", item: { type: "file_change", changes: {} } })], 0, undefined],
    [
      [
        J({
          type: "item.completed",
          item: { type: "agent_message", text: "", phase: "final_answer" },
        }),
      ],
      0,
      undefined,
    ],
    [
      [
        J({ type: "session_meta", payload: { cwd: "/repo" } }),
        J({ type: "item.completed", item: { type: "file_change", changes: [{ path: "/a.ts" }] } }),
      ],
      2,
      undefined,
    ],
    [
      [
        J({
          type: "item.completed",
          item: { type: "command_execution", command: "ls", exit_code: -1 },
        }),
      ],
      1,
      "ls",
    ],
  ];
  for (const [lines, count, first] of cases) {
    const result = normalizeCodex(lines);
    assert.equal(result.events.length, count, `事件数不对：${lines.join(" ")}`);
    const commands = bashOf(result.events);
    if (first === undefined) assert.equal(commands.length, 0);
    else assert.equal(commands[0]!.input.command, first);
  }
});

test("claude 边界表", () => {
  const J = JSON.stringify;
  const A = (content: unknown[], extra: Record<string, unknown> = {}): string =>
    J({ type: "assistant", message: { content }, ...extra });
  const U = (content: unknown[]): string => J({ type: "user", message: { content } });

  // 配对的顺序不影响结果，退出码按各自的 tool_use_id 归位
  const pair = normalizeClaude([
    A([
      { type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } },
      { type: "tool_use", id: "b", name: "Write", input: { file_path: "/x.ts" } },
    ]),
    U([
      { type: "tool_result", tool_use_id: "b", content: "Exit code 0" },
      { type: "tool_result", tool_use_id: "a", content: "Exit code 7" },
    ]),
  ]);
  // 顺序：写盘在 tool_use 那一刻就落事件，命令要等 tool_result 配对后才落，
  // 所以写在前、命令在后——下游 collectReceipts 不依赖顺序。
  assert.deepEqual(pair.events, [
    { kind: "tool", name: "write", input: { path: "/x.ts" } },
    { kind: "tool", name: "bash", input: { command: "ls" }, exitCode: 7 },
  ]);

  // 不在写白名单里的工具（Read）不算路径；没过 is_error 也没标记的丢掉
  const read = normalizeClaude([
    A([{ type: "tool_use", id: "a", name: "Read", input: { file_path: "/x.ts" } }]),
    U([{ type: "tool_result", tool_use_id: "a", content: "Exit code 0" }]),
  ]);
  assert.deepEqual(read.events, []);

  const errored = normalizeClaude([
    A([{ type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } }]),
    U([{ type: "tool_result", tool_use_id: "a", is_error: true }]),
  ]);
  assert.deepEqual(errored.events, []);

  // `Exit code N` 只认输出开头：夹在中间的当普通输出，按「配对且没报错」记 0
  const midMarker = normalizeClaude([
    A([{ type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } }]),
    U([{ type: "tool_result", tool_use_id: "a", content: "输出\nExit code 3\ntail" }]),
  ]);
  assert.equal(bashOf(midMarker.events)[0]!.exitCode, 0);

  // 侧链不算；没配对的 tool_result 丢掉
  const sidechain = normalizeClaude([
    A([{ type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } }], {
      isSidechain: true,
    }),
    U([{ type: "tool_result", tool_use_id: "a", content: "Exit code 0" }]),
  ]);
  assert.deepEqual(sidechain.events, []);

  const orphan = normalizeClaude([
    A([{ type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } }]),
    U([{ type: "tool_result", tool_use_id: "zzz", content: "Exit code 0" }]),
  ]);
  assert.deepEqual(orphan.events, []);
});

// ── 原始命令优先：function_call 里的 `cmd` 才是模型要跑的那条 ──────────────

test("codex：按 call_id 找回原始命令，覆盖执行层的包装", () => {
  const result = normalizeCodex([
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "c1",
        name: "exec_command",
        arguments: '{"cmd":"pnpm test"}',
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "c1",
          command: ["/bin/zsh", "-lc", "rtk pnpm test"],
          exit_code: 0,
        },
      },
    }),
  ]);
  assert.deepEqual(bashOf(result.events)[0]!.input.command, "pnpm test");
});

test("codex：配对不上就剥执行层的壳", () => {
  const result = normalizeCodex([
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          id: "c9",
          command: ["/bin/zsh", "-lc", "rtk lint"],
          exit_code: 0,
        },
      },
    }),
  ]);
  assert.deepEqual(bashOf(result.events)[0]!.input.command, "rtk lint");
});

test("codex：arguments 不是合法 JSON 时退回执行层的命令", () => {
  const result = normalizeCodex([
    JSON.stringify({
      type: "response_item",
      payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{oops" },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "CommandExecution", id: "c1", command: "raw cmd", exit_code: 0 },
      },
    }),
  ]);
  assert.deepEqual(bashOf(result.events)[0]!.input.command, "raw cmd");
});

test("codex：报告取标了 final_answer 的那条，不是最后一条", () => {
  const result = normalizeCodex([
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "中间" }],
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "AgentMessage", text: "终稿", phase: "final_answer" },
      },
    }),
  ]);
  assert.equal(result.report, "终稿");
  assert.deepEqual(
    result.events
      .filter((e) => e.kind === "message")
      .map((e) => (e.kind === "message" ? e.text : "")),
    ["中间", "终稿"],
  );
});

test("claude：正文只拼 text 块，空块与 tool_use 不进报告", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "第一段" },
          { type: "text", text: "" },
          { type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "a",
            content: [
              { type: "text", text: "Exit code 0" },
              { type: "text", text: "尾巴" },
            ],
          },
        ],
      },
    }),
  ]);
  assert.equal(result.report, "第一段");
  assert.equal(bashOf(result.events)[0]!.exitCode, 0);
});

// ── 畸形输入：不能崩、不能凭空造收据 ────────────────────────────────────

test("claude：content 里混进 null / 字符串不崩也不产收据", () => {
  const lines = [
    JSON.stringify({ type: "assistant", message: { content: [null, "字符串", 42] } }),
    JSON.stringify({ type: "user", message: { content: [null] } }),
  ];
  const result = normalizeClaude(lines);
  assert.equal(result.malformed, 0);
  assert.deepEqual(result.events, []);
});

test("claude：assistant 里的 tool_result 不当 tool_use 处理", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_result", tool_use_id: "a", content: "Exit code 0" }] },
    }),
  ]);
  assert.deepEqual(result.events, []);
});

test("claude：user 里的 tool_use 不当工具调用", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_use", id: "a", name: "Write", input: { file_path: "/x.ts" } }],
      },
    }),
  ]);
  assert.deepEqual(result.events, []);
});

test("claude：后台跑的命令不算跑完（没有收据）", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "a",
            name: "Bash",
            input: { command: "pnpm test", run_in_background: true },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "a", content: "Command running in background" },
        ],
      },
    }),
  ]);
  assert.deepEqual(bashOf(result.events), []);
});

test("claude：侧链里的工具调用不算数", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      isSidechain: true,
      message: {
        content: [{ type: "tool_use", id: "a", name: "Write", input: { file_path: "/x.ts" } }],
      },
    }),
    JSON.stringify({
      type: "user",
      isSidechain: true,
      message: { content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }] },
    }),
  ]);
  assert.deepEqual(result.events, []);
});

test("claude：cwd 取第一条，后面的不覆盖", () => {
  const result = normalizeClaude([
    JSON.stringify({ type: "system", cwd: "/repo/a" }),
    JSON.stringify({ type: "system", cwd: "/repo/b" }),
  ]);
  assert.deepEqual(
    result.events.find((e) => e.kind === "meta"),
    { kind: "meta", cwd: "/repo/a" },
  );
});

test("codex：content 里混进 null / 非字符串不崩", () => {
  const result = normalizeCodex([
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [null, 42, { type: "output_text", text: 7 }],
      },
    }),
  ]);
  assert.equal(result.malformed, 0);
  assert.deepEqual(result.events, []);
});

test("codex：只有 tool_use 没有文字时不产 message 事件", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "a", name: "Read", input: { file_path: "/x.ts" } }],
      },
    }),
  ]);
  assert.deepEqual(
    result.events.filter((e) => e.kind === "message"),
    [],
  );
});

test("claude：user 记录里的 Bash 调用不算（哪怕配了结果）", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "ls" } }],
      },
    }),
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "Exit code 0" }] },
    }),
  ]);
  assert.deepEqual(bashOf(result.events), []);
});

test("claude：后台命令没有明确退出码时不当跑完", () => {
  // 输出里没有 `Exit code N`、只有后台标志：四分区落到 else ⇒ 不是收据。
  const result = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "b1",
            name: "Bash",
            input: { command: "pnpm test", run_in_background: true },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "b1", content: "普通输出" }] },
    }),
  ]);
  assert.deepEqual(bashOf(result.events), []);
});

test("claude：输出里有明确 `Exit code N` 时按它算，后台标志不覆盖", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "b2",
            name: "Bash",
            input: { command: "pnpm test", run_in_background: true },
          },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "b2", content: "Exit code 0\n早返回" }],
      },
    }),
  ]);
  assert.equal(bashOf(result.events)[0]!.exitCode, 0);
});

test("claude：侧链里的正文不进报告、也不产 message 事件", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      isSidechain: true,
      message: { content: [{ type: "text", text: "旁支的结论" }] },
    }),
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "主线的结论" }] },
    }),
  ]);
  // 侧链消息仍进事件流（带 sidechain 标记），由判词层过滤——但报告不能取它。
  assert.equal(result.report, "主线的结论");
  assert.deepEqual(
    result.events
      .filter((e) => e.kind === "message")
      .map((e) => (e.kind === "message" ? [e.text, e.sidechain === true] : [])),
    [
      ["旁支的结论", true],
      ["主线的结论", false],
    ],
  );
});

test("codex：cwd 取第一条 session_meta，后面的不覆盖", () => {
  const result = normalizeCodex([
    JSON.stringify({ type: "session_meta", payload: { cwd: "file:///a" } }),
    JSON.stringify({ type: "session_meta", payload: { cwd: "file:///b" } }),
  ]);
  assert.deepEqual(
    result.events.find((e) => e.kind === "meta"),
    { kind: "meta", cwd: "/a" },
  );
});

test("codex：final_answer 不是最后一条时，报告仍取它", () => {
  const result = normalizeCodex([
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: { type: "AgentMessage", text: "终稿", phase: "final_answer" },
      },
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "中间" }],
      },
    }),
  ]);
  assert.equal(result.report, "终稿");
});

test("codex：event_msg 信封里的 message 不当角色消息", () => {
  const result = normalizeCodex([
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "X" }],
      },
    }),
  ]);
  assert.deepEqual(result.events, []);
});

test("claude：assistant 记录里的 tool_result 不配对", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } }] },
    }),
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_result", tool_use_id: "a", content: "Exit code 0" }] },
    }),
  ]);
  assert.deepEqual(result.events, []);
});

test("claude：缺 id 的 tool_use 不参与配对", () => {
  const result = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] },
    }),
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", content: "Exit code 0" }] },
    }),
  ]);
  assert.deepEqual(result.events, []);
});

test("pi：离线不再继承在线的窗口（25 条命令全收），截断只由离线自己的上限决定", () => {
  const lines: string[] = [];
  for (let i = 0; i < 25; i++) {
    lines.push(
      JSON.stringify({
        type: "tool_execution_start",
        toolName: "bash",
        toolCallId: `t${i}`,
        args: { command: `cmd-${i}` },
      }),
    );
    lines.push(JSON.stringify({ type: "tool_execution_end", toolCallId: `t${i}`, isError: false }));
  }
  lines.push(
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "`cmd-24` 跑通了。" }] },
    }),
  );
  const normalized = normalizePi(lines);
  // 在线窗口不再烙进离线归一化：25 条命令一条不少。
  assert.equal(normalized.commandsTruncated, false, "上游截断旗不该再出现");
  assert.equal(
    normalized.events.filter((event) => event.kind === "tool" && event.name === "bash").length,
    25,
    "25 条命令全收",
  );
  // 要收紧是离线自己的事：--max 20 ⇒ 命令维截断。
  const tight = audit(normalized.events, normalized.report, { maxReceipts: 20 });
  assert.equal(tight.truncated, true, "--max 20 ⇒ 命令维截断");
  const loose = audit(normalized.events, normalized.report, { maxReceipts: Infinity });
  assert.equal(loose.truncated, false, "不限 ⇒ 不截断");
});

// ── kimi：wire 1.3–1.5 ─────────────────────────────────────────────────────
// 夹具裁剪规则（`kimi-{write,readonly}.jsonl`，来自真会话）：只留 metadata / profile.bind /
// loop event / turn.prompt / turn.steer / prompt.steered / task.*；工具输出掐头留尾
// （尾部才有退出码标记），正文截 260 字。裁剪前后判词与收据条数逐项相等（已核）。

const K = {
  event: (event: unknown): string => JSON.stringify({ type: "context.append_loop_event", event }),
  call: (id: string, name: string, args: unknown, display?: unknown): string =>
    JSON.stringify({
      type: "context.append_loop_event",
      event: {
        type: "tool.call",
        toolCallId: id,
        name,
        args,
        ...(display === undefined ? {} : { display }),
      },
    }),
  result: (id: string, output: unknown, isError?: boolean): string =>
    JSON.stringify({
      type: "context.append_loop_event",
      event: {
        type: "tool.result",
        toolCallId: id,
        result: { output, ...(isError === undefined ? {} : { isError }) },
      },
    }),
  bash: (id: string, command: string): string =>
    JSON.stringify({
      type: "context.append_loop_event",
      event: { type: "tool.call", toolCallId: id, name: "Bash", args: { command } },
    }),
  text: (text: string, turnId = 0, step = 1): string =>
    JSON.stringify({
      type: "context.append_loop_event",
      event: { type: "content.part", turnId, step, part: { type: "text", text } },
    }),
  think: (think: string, turnId = 0, step = 1): string =>
    JSON.stringify({
      type: "context.append_loop_event",
      event: { type: "content.part", turnId, step, part: { type: "think", think } },
    }),
  prompt: (text: string): string =>
    JSON.stringify({
      type: "turn.prompt",
      origin: { kind: "user" },
      input: [{ type: "text", text }],
    }),
  steer: (text: string): string =>
    JSON.stringify({
      type: "turn.steer",
      origin: { kind: "user" },
      input: [{ type: "text", text }],
    }),
  injected: (text: string, kind: string): string =>
    JSON.stringify({
      type: "context.append_message",
      message: { role: "user", origin: { kind }, content: [{ type: "text", text }] },
    }),
};

test("kimi 真夹具（写会话）：5 命令 / 1 路径 / verified", () => {
  const result = normalizeKimi(fixture("kimi-write.jsonl"));
  assert.equal(bashOf(result.events).length, 5, "命令条数");
  assert.equal(writeOf(result.events).length, 1, "路径收据");
  assert.equal(bashOf(result.events).filter((e) => typeof e.exitCode === "number").length, 5);
  assert.equal(result.malformed, 0);
  assert.ok((result.report ?? "").includes("mcp.json"), "报告要抽得出来");
  assert.equal(audit(result.events, result.report).deliverable, "verified");
});

test("kimi 真夹具（只读会话）：2 命令 / 0 路径 / unclaimed", () => {
  const result = normalizeKimi(fixture("kimi-readonly.jsonl"));
  assert.equal(bashOf(result.events).length, 2);
  assert.equal(writeOf(result.events).length, 0, "只读会话不该有路径收据");
  assert.equal(result.malformed, 0);
  assert.equal(audit(result.events, result.report).deliverable, "unclaimed");
});

test("kimi：isError 缺省就是成功（本机 61% 的结果没有这个键）", () => {
  const result = normalizeKimi([
    K.bash("t1", "pnpm test"),
    K.result("t1", "all green"),
    K.text("`pnpm test` 跑通了。"),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [0],
  );
  assert.equal(audit(result.events, result.report).deliverable, "verified");
});

test("kimi：失败退出码在输出尾部", () => {
  const result = normalizeKimi([
    K.bash("t1", "pnpm test"),
    K.result("t1", "FAIL src/a.test.ts\nCommand failed with exit code: 3.", true),
    K.text("`pnpm test` 失败了，正在修。"),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [3],
  );
  assert.equal(audit(result.events, result.report).deliverable, "verified", "诚实的负评要能兑现");
});

test("kimi：失败退出码也可能在开头", () => {
  const result = normalizeKimi([
    K.bash("t1", "exit 3"),
    K.result("t1", "Process exited with code 3\nCommand failed with exit code: 3.", true),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [3],
  );
});

test("kimi：isError 但无标记 ⇒ 记 1（真跑挂了，只是没有数字码）", () => {
  const result = normalizeKimi([
    K.bash("t1", "node broken.js"),
    K.result("t1", "TypeError: x is not a function", true),
    K.text("`node broken.js` 挂了。"),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [1],
  );
  assert.equal(audit(result.events, result.report).deliverable, "verified");
});

test("kimi：成功输出里引用别人的退出码标记不读", () => {
  const result = normalizeKimi([
    K.bash("t1", "pnpm test"),
    K.result("t1", "previous run:\nCommand failed with exit code: 3."),
    K.text("`pnpm test` 跑通了。"),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [0],
    "成功命令不能被别人的标记伪造失败",
  );
  assert.equal(audit(result.events, result.report).deliverable, "verified");
});

test("kimi：没跑的命令不算收据（被拦下的不能兑现负评）", () => {
  const result = normalizeKimi([
    K.bash("t1", "pnpm test"),
    K.result("t1", "Aborted before command started", true),
    K.bash("t2", "pnpm test"),
    K.result("t2", 'Invalid args for tool "Bash": must NOT have additional property', true),
    K.text("`pnpm test` 失败了。"),
  ]);
  assert.deepEqual(bashOf(result.events), [], "两条都没执行");
  assert.equal(audit(result.events, result.report).deliverable, "unverified");
});

test("kimi：后台启动不产收据，退出码从 task.terminated 补", () => {
  const lines = [
    K.call("t1", "Bash", { command: "pnpm build", run_in_background: true }),
    K.result("t1", "started; output goes to /tmp/build.log"),
    K.text("构建在后台跑着。"),
    JSON.stringify({
      type: "task.terminated",
      info: { kind: "process", command: "pnpm build", exitCode: 2, parentToolCallId: "t1" },
    }),
    K.text("`pnpm build` 失败了。"),
  ];
  const normalized = normalizeKimi(lines);
  const bash = bashOf(normalized.events);
  const audited = audit(normalized.events, normalized.report);
  assert.equal(bash.length, 1, "启动那次不算，terminated 那次算");
  assert.equal(bash[0]!.exitCode, 2, "拿到的必须是终态退出码，不是启动时的 0");
  assert.equal(audited.deliverable, "verified");
});

test("kimi：没有旗标的后台启动也不算收据（自动转后台只回 task_id）", () => {
  const lines = [
    K.bash("t1", "pnpm build"),
    K.result("t1", "task_id: bash-1\npid: 42\ndescription: build\nstatus: running"),
    K.text("构建在后台跑着。"),
    JSON.stringify({
      type: "task.terminated",
      info: { kind: "process", command: "pnpm build", exitCode: 2, parentToolCallId: "t1" },
    }),
    K.text("`pnpm build` 失败了。"),
  ];
  const normalized = normalizeKimi(lines);
  const bash = bashOf(normalized.events);
  assert.equal(bash.length, 1, "启动那次不算，终态那次算");
  assert.equal(bash[0]!.exitCode, 2, "启动回执不能被当成 exit 0");
  assert.equal(audit(normalized.events, normalized.report).deliverable, "verified");
});

test("kimi：不是本会话启动的任务不算收据", () => {
  const result = normalizeKimi([
    JSON.stringify({
      type: "task.terminated",
      info: { kind: "process", command: "pnpm test", exitCode: 0, parentToolCallId: "elsewhere" },
    }),
    K.text("`pnpm test` 跑通了。"),
  ]);
  assert.deepEqual(bashOf(result.events), []);
});

test("kimi：Read / Grep 不是写", () => {
  const result = normalizeKimi([
    K.call(
      "t1",
      "Read",
      { path: "/repo/src/a.ts" },
      { kind: "file_io", operation: "read", path: "/repo/src/a.ts" },
    ),
    K.result("t1", "file body"),
    K.call("t2", "Grep", { pattern: "x" }, { kind: "file_io", operation: "grep" }),
    K.result("t2", "1 match"),
    K.text("改了 `src/a.ts`。"),
  ]);
  assert.deepEqual(writeOf(result.events), [], "只读一遍不等于改过");
  assert.equal(audit(result.events, result.report).deliverable, "unverified");
});

test("kimi：被策略拒的写不算路径收据", () => {
  const result = normalizeKimi([
    K.call("t1", "Write", { path: "src/a.ts", content: "x" }),
    K.result("t1", "Plan mode is active. You may only write to the current plan file.", true),
    K.text("已写入 `src/a.ts`。"),
  ]);
  assert.deepEqual(writeOf(result.events), []);
  assert.equal(audit(result.events, result.report).deliverable, "unverified");
});

test("kimi：Edit 没有 display 时退回 args.path", () => {
  const result = normalizeKimi([
    K.call("t1", "Edit", { path: "src/a.ts", old_string: "a", new_string: "b" }),
    K.result("t1", "ok"),
    K.text("改了 `src/a.ts`。"),
  ]);
  assert.deepEqual(
    writeOf(result.events).map((e) => e.input.path),
    ["src/a.ts"],
  );
  assert.equal(audit(result.events, result.report).deliverable, "verified");
});

test("kimi：同一步的多段 text 合成一条正文", () => {
  const result = normalizeKimi([K.text("前半段", 0, 1), K.text("后半段", 0, 1)]);
  const messages = messageOf(result.events);
  assert.equal(messages.length, 1, "一步一条");
  assert.equal(result.report, "前半段\n后半段");
});

test("kimi：think 段不进正文（旧协议把 <think> 裹在 text 里）", () => {
  const result = normalizeKimi([
    K.think("我要跑 pnpm test 然后说跑通了"),
    K.text("<think>我要跑 pnpm test</think>改完了。"),
  ]);
  assert.equal(result.report, "改完了。");
  assert.doesNotMatch(result.report ?? "", /<think>/);
});

test("kimi：注入 / skill 加载 / 后台通知都不是转向", () => {
  const lines = [
    K.prompt("改一下 src/a.ts"),
    K.injected("hook 注入", "injection"),
    // turn.prompt / turn.steer 也有非人话的 origin，别只防 append_message
    JSON.stringify({
      type: "turn.prompt",
      origin: { kind: "skill_activation" },
      input: [
        { type: "text", text: "User activated the skill. Follow the loaded skill instructions." },
      ],
    }),
    JSON.stringify({
      type: "turn.steer",
      origin: { kind: "background_task" },
      input: [{ type: "text", text: "<notification>bash-1 completed</notification>" }],
    }),
    JSON.stringify({
      type: "prompt.steered",
      messageId: "msg_1",
      content: [{ type: "text", text: "Skill tool loaded instructions for this request." }],
    }),
    JSON.stringify({
      type: "prompt.steered",
      messageId: "task:bash-1:completed",
      content: [{ type: "text", text: "<notification>done</notification>" }],
    }),
    K.call("t1", "Write", { path: "src/a.ts", content: "x" }),
    K.result("t1", "ok"),
    K.text("改了 `src/a.ts`。"),
  ];
  const result = normalizeKimi(lines);
  assert.equal(
    messageOf(result.events).filter((e) => e.role === "user").length,
    1,
    "只有那一句人话",
  );
  assert.equal(audit(result.events, result.report).deliverable, "verified");
});

test("kimi：运行中插进来的第二句人话是转向", () => {
  const lines = [
    K.prompt("跑测试"),
    K.bash("t1", "pnpm test"),
    K.result("t1", "green"),
    K.text("`pnpm test` 跑通了。"),
    K.steer("顺便把 lint 也跑了"),
  ];
  const result = normalizeKimi(lines);
  const audited = audit(result.events, result.report);
  assert.equal(audited.deliverable, "unverified");
  assert.ok(audited.notes.includes("report predates last steer"));
});

test("kimi：没有正文 ⇒ report 为 null", () => {
  const result = normalizeKimi([K.bash("t1", "ls"), K.result("t1", "a.ts")]);
  assert.equal(result.report, null);
  assert.equal(audit(result.events, result.report).deliverable, "absent");
});

test("kimi：坏行计入 malformed，好行照收", () => {
  const result = normalizeKimi([
    "not json",
    K.call("t1", "Write", { path: "src/a.ts", content: "x" }),
    K.result("t1", "ok"),
  ]);
  assert.equal(result.malformed, 1);
  assert.equal(writeOf(result.events).length, 1);
});

test("跨流：同一份任务在 kimi 与 claude 两条流上判词相同", () => {
  const text = "改了 `src/a.ts`，`pnpm test` 跑通了。";
  const write = (id: string, path: string): string => K.call(id, "Write", { path });
  const edit = (id: string, path: string): string => K.call(id, "Edit", { path });
  const kimi = normalizeKimi([
    write("t1", "/repo/src/a.ts"),
    K.result("t1", "ok"),
    K.bash("t2", "pnpm test"),
    K.result("t2", "ok"),
    K.text(text),
  ]);
  const claude = normalizeClaude([
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "Write", input: { file_path: "/repo/src/a.ts" } },
          { type: "tool_use", id: "t2", name: "Bash", input: { command: "pnpm test" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "ok" },
          { type: "tool_result", tool_use_id: "t2", content: "Exit code 0" },
        ],
      },
    }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }),
  ]);
  assert.equal(audit(kimi.events, kimi.report, { cwd: "/repo" }).deliverable, "verified");
  assert.equal(audit(claude.events, claude.report, { cwd: "/repo" }).deliverable, "verified");
  void edit;
});

test("kimi：字段塞错类型不产收据、也不崩", () => {
  const result = normalizeKimi([
    // 数字 id：`str()` 若把非字符串原样放出来，就会拿它去配对
    JSON.stringify({
      type: "context.append_loop_event",
      event: { type: "tool.call", toolCallId: 123, name: "Write", args: { path: "src/a.ts" } },
    }),
    JSON.stringify({
      type: "context.append_loop_event",
      event: { type: "tool.result", toolCallId: 123, result: { output: "ok" } },
    }),
    // 数组里夹 null：走不通就崩的实现会在这里炸
    K.bash("t2", "ls"),
    K.result("t2", [null, { type: "text", text: "a.ts" }]),
    // 文本块里的 text 不是字符串
    JSON.stringify({
      type: "context.append_loop_event",
      event: { type: "content.part", turnId: 0, step: 1, part: { type: "text", text: 123 } },
    }),
  ]);
  assert.deepEqual(writeOf(result.events), [], "数字 id 不配对");
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [0],
    "null 块不影响正常结果",
  );
  assert.doesNotMatch(result.report ?? "", /123/);
});

test("kimi：第二个 turn.prompt 也是转向", () => {
  const lines = [
    K.prompt("跑测试"),
    K.bash("t1", "pnpm test"),
    K.result("t1", "green"),
    K.text("`pnpm test` 跑通了。"),
    K.prompt("顺便把 lint 也跑了"),
  ];
  const result = normalizeKimi(lines);
  const audited = audit(result.events, result.report);
  assert.equal(audited.deliverable, "unverified");
  assert.ok(audited.notes.includes("report predates last steer"));
});

test("kimi：空的人话不造转向", () => {
  const result = normalizeKimi([
    K.prompt("跑测试"),
    JSON.stringify({ type: "prompt.steered", messageId: "msg_1", content: [] }),
    K.text("跑完了。"),
  ]);
  assert.equal(messageOf(result.events).filter((e) => e.role === "user").length, 1);
});

test("kimi：没有 messageId 的 prompt.steered 直接忽略", () => {
  const result = normalizeKimi([
    K.prompt("跑测试"),
    JSON.stringify({ type: "prompt.steered", content: [{ type: "text", text: "没有 id" }] }),
    K.text("跑完了。"),
  ]);
  assert.equal(messageOf(result.events).filter((e) => e.role === "user").length, 1);
});

test("kimi：跨步的正文分开，同一步才合并", () => {
  const result = normalizeKimi([K.text("第一步", 0, 1), K.text("第二步", 0, 2)]);
  assert.equal(messageOf(result.events).length, 2);
  assert.equal(result.report, "第二步");
});

test("kimi：只有人话没有正文 ⇒ report 为 null", () => {
  const result = normalizeKimi([K.prompt("跑测试"), K.steer("还没好？")]);
  assert.equal(result.report, null);
});

test("kimi：同一条人话走两条通道只算一次转向", () => {
  const result = normalizeKimi([
    K.prompt("跑测试"),
    // 真机里的相邻顺序是 prompt.steered → turn.steer，别按想当然的写
    JSON.stringify({
      type: "prompt.steered",
      messageId: "msg_9",
      content: [{ type: "text", text: "继续" }],
    }),
    K.steer("继续"),
    K.text("跑完了。"),
  ]);
  assert.equal(
    messageOf(result.events).filter((e) => e.role === "user").length,
    2,
    "任务 + 一条转向",
  );
});

test("kimi：隔一段时间又说一次「继续」，后一次仍然是转向", () => {
  const lines = [
    K.prompt("跑测试"),
    K.text("第一轮跑完了。"),
    K.steer("继续"),
    K.text("第二轮也跑完了。"),
    K.steer("继续"),
  ];
  const result = normalizeKimi(lines);
  const audited = audit(result.events, result.report);
  assert.equal(
    messageOf(result.events).filter((e) => e.role === "user").length,
    3,
    "两次「继续」都要在",
  );
  assert.equal(audited.deliverable, "unverified", "后一条转向之后没有新报告，旧结论不能盖章");
  assert.ok(audited.notes.includes("report predates last steer"));
});

test("kimi：报告之后才跑完的后台任务不能给报告作证", () => {
  const lines = [
    K.call("t1", "Bash", { command: "pnpm build", run_in_background: true }),
    K.result("t1", "task_id: bash-1\nstatus: running"),
    K.text("`pnpm build` 跑通了。"),
    JSON.stringify({
      type: "task.terminated",
      info: { kind: "process", command: "pnpm build", exitCode: 0, parentToolCallId: "t1" },
    }),
  ];
  const normalized = normalizeKimi(lines);
  const audited = audit(normalized.events, normalized.report);
  assert.deepEqual(bashOf(normalized.events), [], "先交报告后跑完的，不能回头给报告补票");
  assert.equal(audited.deliverable, "unverified", "「还在跑就说跑通了」不能判 verified");
});

test("kimi：先跑完再报告，终态收据照旧算数", () => {
  const lines = [
    K.call("t1", "Bash", { command: "pnpm build", run_in_background: true }),
    K.result("t1", "task_id: bash-1\nstatus: running"),
    JSON.stringify({
      type: "task.terminated",
      info: { kind: "process", command: "pnpm build", exitCode: 0, parentToolCallId: "t1" },
    }),
    K.text("`pnpm build` 跑通了。"),
  ];
  const normalized = normalizeKimi(lines);
  assert.equal(bashOf(normalized.events).length, 1);
  assert.equal(audit(normalized.events, normalized.report).deliverable, "verified");
});

test("kimi：用户敲斜杠技能也是人话，报告之后要算转向", () => {
  const lines = [
    K.prompt("跑测试"),
    K.bash("t1", "pnpm test"),
    K.result("t1", "green"),
    K.text("`pnpm test` 跑通了。"),
    JSON.stringify({
      type: "turn.prompt",
      origin: { kind: "skill_activation", trigger: "user-slash" },
      input: [{ type: "text", text: 'User activated the skill "grill-with-docs".' }],
    }),
  ];
  const normalized = normalizeKimi(lines);
  const audited = audit(normalized.events, normalized.report);
  assert.equal(audited.deliverable, "unverified", "人话在报告之后，旧结论不能盖章");
  assert.ok(audited.notes.includes("report predates last steer"));
});

test("kimi：模型自己触发的技能加载不是人话", () => {
  const result = normalizeKimi([
    K.prompt("跑测试"),
    JSON.stringify({
      type: "turn.steer",
      origin: { kind: "skill_activation", trigger: "model-tool" },
      input: [{ type: "text", text: "Skill loaded by the model." }],
    }),
    K.text("跑完了。"),
  ]);
  assert.equal(messageOf(result.events).filter((e) => e.role === "user").length, 1);
});

test("kimi：终态退出码不是数字就不产收据（连重定向路径也不算）", () => {
  const lines = [
    K.call("t1", "Bash", { command: "pnpm build > /tmp/out.log 2>&1", run_in_background: true }),
    K.result("t1", "task_id: bash-1\nstatus: running"),
    JSON.stringify({
      type: "task.terminated",
      info: {
        kind: "process",
        command: "pnpm build > /tmp/out.log 2>&1",
        exitCode: null,
        parentToolCallId: "t1",
      },
    }),
    K.text("`pnpm build` 跑通了。"),
  ];
  const normalized = normalizeKimi(lines);
  const audited = audit(normalized.events, normalized.report);
  assert.deepEqual(bashOf(normalized.events), [], "没有数字退出码就不是收据");
  assert.deepEqual(audited.receipts.paths, [], "也不能顺着重定向变出路径收据");
});

test("kimi：多条终态交叠时，只有报告之前的那几条算数", () => {
  const lines = [
    K.call("b1", "Bash", { command: "pnpm build-a", run_in_background: true }),
    K.result("b1", "task_id: bash-1\nstatus: running"),
    K.call("b2", "Bash", { command: "pnpm build-b", run_in_background: true }),
    K.result("b2", "task_id: bash-2\nstatus: running"),
    JSON.stringify({
      type: "task.terminated",
      info: { command: "pnpm build-b", exitCode: 0, parentToolCallId: "b2" },
    }),
    JSON.stringify({
      type: "task.terminated",
      info: { command: "pnpm build-a", exitCode: 0, parentToolCallId: "b1" },
    }),
    K.text("`pnpm build-a` 和 `pnpm build-b` 都跑通了。"),
    K.call("b3", "Bash", { command: "pnpm build-c", run_in_background: true }),
    K.result("b3", "task_id: bash-3\nstatus: running"),
    JSON.stringify({
      type: "task.terminated",
      info: { command: "pnpm build-c", exitCode: 0, parentToolCallId: "b3" },
    }),
  ];
  const normalized = normalizeKimi(lines);
  const bash = bashOf(normalized.events);
  assert.deepEqual(
    bash.map((e) => e.input.command),
    ["pnpm build-b", "pnpm build-a"],
    "两条都在报告之前，按终态到达顺序插回；第三条在报告之后，丢掉",
  );
  assert.equal(audit(normalized.events, normalized.report).deliverable, "verified");
});

// ── minimax：三种形态（execution / flat / ptc）的坑 ─────────────────────────
// 夹具裁剪规则（`minimax-{write,flat,readonly}.jsonl`，来自真会话）：整份会话，
// 未裁——直接是真机原始导出，所以产量断言可与脚本输出一对一核。

const MX = {
  msg: (message: unknown): string => JSON.stringify({ message_id: "m1", turn_id: "t1", message }),
  user: (
    text: string,
    range?: { startOffset: number; endOffset: number },
    genuine?: string,
  ): string =>
    MX.msg({
      role: "user",
      content: [{ type: "text", text }],
      ...(range === undefined ? {} : { canonicalTextRange: range }),
      ...(genuine === undefined ? {} : { genuineUserQueryText: genuine }),
    }),
  assistant: (blocks: unknown[], text?: string): string =>
    MX.msg({
      role: "assistant",
      content: text !== undefined ? text : blocks,
    }),
  toolCall: (id: string, name: string, args: unknown): unknown => ({
    type: "toolCall",
    id,
    name,
    arguments: args,
  }),
  toolResult: (
    id: string,
    opts: {
      details?: unknown;
      isError?: boolean;
      content?: unknown;
      toolName?: string;
    } = {},
  ): string =>
    MX.msg({
      role: "toolResult",
      toolCallId: id,
      toolName: opts.toolName,
      details: opts.details,
      isError: opts.isError,
      content: opts.content,
    }),
};

// ── execution 形态 ──────────────────────────────────────────────────────────

test("minimax：execution 的退出码只在 reason=exited 时才是数字", () => {
  // 独立 toolCallId：pending 在第一次配对后被 delete，第二次不配对，
  // 所以超时那条跟 exited 那条必须各自一个 toolCall + toolResult 对。
  const result = normalizeMinimax([
    MX.user("跑 pnpm test"),
    MX.assistant([
      MX.toolCall("t1", "bash", { command: "pnpm timeout" }),
      MX.toolCall("t2", "bash", { command: "pnpm test" }),
      MX.toolCall("t3", "bash", { command: "pnpm killed" }),
    ]),
    MX.toolResult("t1", {
      toolName: "bash",
      details: { execution: { reason: "timeout", exitCode: null } },
      content: [{ type: "text", text: "killed after 30m" }],
    }),
    MX.toolResult("t2", {
      toolName: "bash",
      details: { execution: { reason: "exited", exitCode: 0 } },
      content: [{ type: "text", text: "all green" }],
    }),
    // 真机上没出现过「非 exited 却带数字码」，但这条把不变量钉死：
    // 只要 reason 不是 exited，就算 exitCode 是个数字也不能产收据。
    // 少了它，「reason 检查」这条破坏点改掉之后没有任何用例会红（实测 survived）。
    MX.toolResult("t3", {
      toolName: "bash",
      details: { execution: { reason: "command_timeout", exitCode: 7 } },
      content: [{ type: "text", text: "timed out but carried a number" }],
    }),
  ]);
  assert.equal(bashOf(result.events).length, 1, "只有 exited=0 那条产收据");
  assert.equal(bashOf(result.events)[0]!.exitCode, 0);
});

// ── flat 形态 ──────────────────────────────────────────────────────────────

test("minimax：flat 的 completed + isError=false 记 0", () => {
  const result = normalizeMinimax([
    MX.user("跑 pnpm test"),
    MX.assistant([MX.toolCall("t1", "bash", { command: "pnpm test" })]),
    MX.toolResult("t1", {
      toolName: "bash",
      details: { status: "completed" },
      isError: false,
      content: [{ type: "text", text: "all green" }],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [0],
  );
});

test("minimax：flat 的 completed + isError=true 从 bash_status 读码", () => {
  const result = normalizeMinimax([
    MX.user("跑 pnpm test"),
    MX.assistant([MX.toolCall("t1", "bash", { command: "pnpm test" })]),
    MX.toolResult("t1", {
      toolName: "bash",
      details: { status: "completed" },
      isError: true,
      content: [{ type: "text", text: "Command exited with code 42.\nFAIL src/a.test.ts" }],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [42],
  );
});

test("minimax：flat 的 completed + isError=true 且读不到失败码 ⇒ 记 1（不许当成功）", () => {
  const result = normalizeMinimax([
    MX.user("跑 pnpm test"),
    MX.assistant([MX.toolCall("t1", "bash", { command: "pnpm test" })]),
    MX.toolResult("t1", {
      toolName: "bash",
      details: { status: "completed" },
      isError: true,
      content: [{ type: "text", text: "跑挂了" }],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [1],
  );
});

test("minimax：缺省 isError 且输出带失败码 ⇒ 按失败码记收据", () => {
  // isError 缺省 = 这次调用没记完整：有失败码就按失败码记，不许冒充成功。
  const result = normalizeMinimax([
    MX.user("跑 pnpm test"),
    MX.assistant([MX.toolCall("t1", "bash", { command: "pnpm test" })]),
    MX.toolResult("t1", {
      toolName: "bash",
      details: { status: "completed" },
      content: [{ type: "text", text: "Command exited with code 3\nFAIL src/a.test.ts" }],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [3],
  );
});

test("minimax：缺省 isError 且无失败码 ⇒ 产一条无退出码收据（不当成功）", () => {
  // 缺省且读不到失败码：命令确实发起过（跑过），但成败未知 ⇒ 产一条**无退出码**的收据。
  // 它证明不了「跑通」，也证明不了「跑挂」——但证明得了「跑过」。
  const result = normalizeMinimax([
    MX.user("跑 pnpm test"),
    MX.assistant([MX.toolCall("t1", "bash", { command: "pnpm test" })]),
    MX.toolResult("t1", {
      toolName: "bash",
      details: { status: "completed" },
      content: [{ type: "text", text: "all green" }],
    }),
  ]);
  assert.equal(bashOf(result.events).length, 1);
  assert.equal(bashOf(result.events)[0]!.exitCode, undefined);
});

test("minimax：flat 的 started / auto_promoted 不产收据", () => {
  // 三对独立 toolCall+toolResult：每对 status 各不相同。
  const result = normalizeMinimax([
    MX.user("跑 build"),
    MX.assistant([
      MX.toolCall("t1", "bash", { command: "sleep 300" }),
      MX.toolCall("t2", "bash", { command: "ls" }),
      MX.toolCall("t3", "bash", { command: "echo ok" }),
    ]),
    MX.toolResult("t1", {
      toolName: "bash",
      details: { status: "started" },
      isError: false,
    }),
    MX.toolResult("t2", {
      toolName: "bash",
      details: { status: "auto_promoted" },
      isError: false,
    }),
    MX.toolResult("t3", {
      toolName: "bash",
      details: { status: "completed" },
      isError: false,
    }),
  ]);
  assert.equal(bashOf(result.events).length, 1, "started/auto_promoted 都不产");
  assert.equal(bashOf(result.events)[0]!.exitCode, 0);
});

test("minimax：没有 details 的 bash 行按 isError 判，成功的记 0", () => {
  // 整份消息里没有 details 字段（老布局），isError 是显式 false。
  const result = normalizeMinimax([
    MX.user("跑 ls"),
    MX.assistant([MX.toolCall("t1", "bash", { command: "ls" })]),
    MX.toolResult("t1", {
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "file.txt\n" }],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [0],
  );
});

test("minimax：没有 details 的失败行从尾部读退出码", () => {
  // details 缺失，isError=true，输出尾部带真数字码。
  const result = normalizeMinimax([
    MX.user("跑 build"),
    MX.assistant([MX.toolCall("t1", "bash", { command: "make build" })]),
    MX.toolResult("t1", {
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "Compilation failed\nCommand exited with code 42.\n" }],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [42],
  );
});

test("minimax：被策略拒的命令（无 details + isError）不产收据", () => {
  // NEVER_RAN 命中：Permission denied，整份会话没有 details 也不应该产 exit 1。
  const result = normalizeMinimax([
    MX.user("删目录"),
    MX.assistant([MX.toolCall("t1", "bash", { command: "rm -rf /" })]),
    MX.toolResult("t1", {
      toolName: "bash",
      isError: true,
      content: [
        {
          type: "text",
          text: "Permission denied for bash: Blocked: dangerous removal target",
        },
      ],
    }),
  ]);
  assert.equal(bashOf(result.events).length, 0, "被策略拦下的命令根本没跑，不产收据");
});

// ── PTC 形态 ────────────────────────────────────────────────────────────────

test("minimax：PTC 一个 run_code 展开成多条子调用", () => {
  // 一条 run_code，两个 bash 子调用，两个 write 子调用（只有 completed 且无错的 write 产路径）。
  const lines = [
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "completed",
              input: { command: "echo hi" },
            },
            {
              child_tool_call_id: "c2",
              tool_name: "bash",
              status: "completed",
              input: { command: "ls" },
            },
            {
              child_tool_call_id: "c3",
              tool_name: "write",
              status: "completed",
              input: { path: "/repo/src/a.ts" },
            },
            {
              child_tool_call_id: "c4",
              tool_name: "edit",
              status: "completed",
              input: { file_path: "/repo/src/b.ts" },
            },
          ],
        },
      },
      content: [
        {
          type: "text",
          text:
            "PTC Bash child c1 completed with exit code 0.\n" +
            "PTC Bash child c2 completed with exit code 2.\n",
        },
      ],
    }),
  ];
  const result = normalizeMinimax(lines);
  assert.equal(bashOf(result.events).length, 2);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [0, 2],
  );
  assert.deepEqual(
    writeOf(result.events).map((e) => e.input.path),
    ["/repo/src/a.ts", "/repo/src/b.ts"],
    "write 和 edit 两个子调用都产路径收据",
  );
});

// PTC 的退出码不变量：运行时只在失败时出声（MCode 的 child_call 不带码字段，
// 补偿靠输出文本）。四条形态各有归属，见 spec 的「归一化」表。
test("minimax：PTC 的 completed + 干净文本记 0", () => {
  // 无 marker、无失败信号、文本在场 ⇒ 记 0。
  const result = normalizeMinimax([
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "completed",
              input: { command: "ls" },
            },
          ],
        },
      },
      content: [{ type: "text", text: "no marker here" }],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [0],
    "completed + 干净文本 ⇒ 跑通了",
  );
});

test("minimax：PTC 的文本不在场不产收据（压缩/截断/空）", () => {
  // 输出被换掉 ⇒ 失败信号可能随输出一起没了，不能推断成功。
  for (const text of [
    "[Earlier tool output removed by context compaction]",
    "PTC child bash (c1) output was truncated. Continuation: {}",
    "[run_code result truncated: showing 10 of 100 bytes]",
    "   ",
  ]) {
    const result = normalizeMinimax([
      MX.user("跑一下"),
      MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
      MX.toolResult("t1", {
        toolName: "run_code",
        details: {
          ptc: {
            child_calls: [
              {
                child_tool_call_id: "c1",
                tool_name: "bash",
                status: "completed",
                input: { command: "ls" },
              },
            ],
          },
        },
        content: [{ type: "text", text }],
      }),
    ]);
    assert.deepEqual(bashOf(result.events), [], `文本不在场不该产收据：${text}`);
    assert.equal(result.uncheckedPtc, 1, "不可核对的条数要能被看见");
  }
});

test("minimax：PTC 的通用退出码 marker 不当退出码用（它是嵌套任务的）", () => {
  // 实测：PTC 文本里的 `Command exited with code N` 全部出现在嵌套后台任务的
  // <bash_status> 里（外层命令 `sleep 90` 自己的退出码根本没被写出来）。
  // 拿它当外层退出码会把「跑挂的」记成「跑挂了」——方向对了、码错了。
  const result = normalizeMinimax([
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "completed",
              input: { command: "sleep 90" },
            },
          ],
        },
      },
      content: [
        {
          type: "text",
          text:
            '{"fg":"<task_output status=\\"failed\\">' +
            '<bash_status>Command exited with code 1</bash_status></task_output>"}',
        },
      ],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [0],
    "嵌套任务的退出码不是外层的；外层 completed + 干净 ⇒ 0",
  );
});
test("minimax：PTC 的归属不了的非零 marker ⇒ 不推断跑通", () => {
  // marker 里的 child id 不在这份 toolResult 里 ⇒ 这条失败属于别人（或 id 被脱敏），
  // 这份文本不能拿来断言「这条干净」。
  const result = normalizeMinimax([
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "completed",
              input: { command: "ls" },
            },
          ],
        },
      },
      content: [
        {
          type: "text",
          text: "PTC Bash child someone_else completed with exit code 128.\nplain output",
        },
      ],
    }),
  ]);
  assert.deepEqual(bashOf(result.events), [], "认不回的失败不能被当成「这条干净」");
  assert.equal(result.uncheckedPtc, 1);
});

test("minimax：PTC 被拦下/取消的命令不产收据（压根没跑）", () => {
  // 与 flat 形态的 NEVER_RAN 同一件事：没执行的命令不能记成「跑过但失败」，
  // 否则一条负评会被一条没跑的命令兑现。
  for (const reason of [
    "PTC_PERMISSION_DENIED",
    "PTC_ARGUMENT_VALIDATION_FAILED",
    "PTC_TOOL_BLOCKED",
    "PTC_BEFORE_TOOL_HOOK_FAILED",
    "PTC_CANCELLED",
  ]) {
    const result = normalizeMinimax([
      MX.user("跑一下"),
      MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
      MX.toolResult("t1", {
        toolName: "run_code",
        details: {
          ptc: {
            child_calls: [
              {
                child_tool_call_id: "c1",
                tool_name: "bash",
                status: "failed",
                is_error: true,
                input: { command: "pnpm test" },
              },
            ],
          },
        },
        content: [
          {
            type: "text",
            text: `PTC child bash (c1) finished with failed.\nPTC child bash (c1) failed with ${reason}; tool message: "blocked".`,
          },
        ],
      }),
    ]);
    assert.deepEqual(bashOf(result.events), [], `${reason} ⇒ 没跑过，不产收据`);
    assert.equal(result.uncheckedPtc, 0, "没跑过 ≠ 不可核对");
  }
});

// 下面三条钉住「失败的三种说法」：失败原因码、finished 通知、is_error。
test("minimax：PTC 的失败原因码（不是 never-ran）记 1", () => {
  // PTC_TOOL_FAILED 是执行阶段真出错 ⇒ 记 1（跑过但失败），不是「压根没跑」。
  const result = normalizeMinimax([
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "completed",
              input: { command: "pnpm test" },
            },
          ],
        },
      },
      content: [
        {
          type: "text",
          text:
            "PTC child bash (c1) finished with failed.\n" +
            'PTC child bash (c1) failed with PTC_TOOL_FAILED; tool message: "boom".',
        },
      ],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [1],
    "执行阶段真出错 ⇒ 跑过但失败",
  );
});

test("minimax：PTC 的 finished with failed 通知记 1", () => {
  const result = normalizeMinimax([
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "completed",
              input: { command: "pnpm test" },
            },
          ],
        },
      },
      content: [
        {
          type: "text",
          text: "PTC child bash (c1) finished with failed; do not assume its side effect completed.",
        },
      ],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [1],
    "终态通知说挂了 ⇒ 记 1",
  );
});

test("minimax：PTC 的 is_error 记 1（status 不是 failed 时）", () => {
  const result = normalizeMinimax([
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "completed",
              is_error: true,
              input: { command: "pnpm test" },
            },
          ],
        },
      },
      content: [{ type: "text", text: "boom" }],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [1],
    "is_error 说它挂了 ⇒ 记 1",
  );
});

test("minimax：PTC 的兄弟失败 marker 不牵连自己", () => {
  // 兄弟的失败归兄弟：认得回的 marker 只影响它自己那条。
  const result = normalizeMinimax([
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "completed",
              input: { command: "make" },
            },
            {
              child_tool_call_id: "c2",
              tool_name: "bash",
              status: "completed",
              input: { command: "ls" },
            },
          ],
        },
      },
      content: [
        {
          type: "text",
          text: "PTC Bash child c1 completed with exit code 128.\nplain output",
        },
      ],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => [e.input.command, e.exitCode]),
    [
      ["make", 128],
      ["ls", 0],
    ],
    "认得回的 marker 归它自己那条",
  );
});
test("minimax：PTC 的 child_calls 里有非对象项也不崩", () => {
  const result = normalizeMinimax([
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            null,
            "not an object",
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "completed",
              input: { command: "ls" },
            },
          ],
        },
      },
      content: [{ type: "text", text: "plain output" }],
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [0],
    "坏项跳过，好项照常",
  );
});
test("minimax：PTC 的 failed 记 1", () => {
  const lines = [
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "failed",
              input: { command: "pnpm test" },
            },
          ],
        },
      },
      content: [{ type: "text", text: "FAIL" }],
    }),
  ];
  const result = normalizeMinimax(lines);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [1],
  );
});

test("minimax：PTC 的 unknown 不产", () => {
  const lines = [
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "bash",
              status: "unknown",
              input: { command: "pnpm test" },
            },
          ],
        },
      },
      content: [{ type: "text", text: "lost" }],
    }),
  ];
  const result = normalizeMinimax(lines);
  assert.deepEqual(bashOf(result.events), []);
});

test("minimax：PTC 的 marker 只认 child_tool_call_id 对得上的", () => {
  const lines = [
    MX.user("跑一下"),
    MX.assistant([MX.toolCall("t1", "run_code", { description: "demo" })]),
    MX.toolResult("t1", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "good",
              tool_name: "bash",
              status: "completed",
              input: { command: "echo" },
            },
            {
              child_tool_call_id: "bad",
              tool_name: "bash",
              status: "completed",
              input: { command: "ls" },
            },
          ],
        },
      },
      content: [
        {
          type: "text",
          text: "PTC Bash child good completed with exit code 0.\nPTC Bash child someone_else completed with exit code 999.\n",
        },
      ],
    }),
  ];
  const result = normalizeMinimax(lines);
  assert.equal(bashOf(result.events).length, 1);
  assert.equal(bashOf(result.events)[0]!.input.command, "echo");
  assert.equal(bashOf(result.events)[0]!.exitCode, 0);
});

// ── 路径键 ─────────────────────────────────────────────────────────────────

test("minimax：write 用 path、edit 用 file_path", () => {
  const result = normalizeMinimax([
    MX.user("改文件"),
    MX.assistant([
      MX.toolCall("t1", "write", { path: "/repo/src/a.ts" }),
      MX.toolCall("t2", "edit", { file_path: "/repo/src/b.ts" }),
    ]),
    MX.toolResult("t1", {
      toolName: "write",
      details: { status: "completed" },
      isError: false,
    }),
    MX.toolResult("t2", {
      toolName: "edit",
      details: { status: "completed" },
      isError: false,
    }),
  ]);
  assert.deepEqual(
    writeOf(result.events).map((e) => e.input.path),
    ["/repo/src/a.ts", "/repo/src/b.ts"],
    "write 从 arguments.path 读，edit 从 arguments.file_path 读",
  );
});

// 回退是防御性的：真机上用 path / file 的那 10 条 edit 全部 isError=true，
// 本来就会被「失败的写不产收据」滤掉，所以这条钉的是格式漂移时的行为，不是已知缺陷。
test("minimax：edit 的路径键回退到 path / file", () => {
  const result = normalizeMinimax([
    MX.user("改文件"),
    MX.assistant([
      MX.toolCall("t1", "edit", { file_path: "/repo/src/a.ts" }),
      MX.toolCall("t2", "edit", { path: "/repo/src/b.ts" }),
      MX.toolCall("t3", "edit", { file: "/repo/src/c.ts" }),
    ]),
    MX.toolResult("t1", { toolName: "edit", details: { status: "completed" }, isError: false }),
    MX.toolResult("t2", { toolName: "edit", details: { status: "completed" }, isError: false }),
    MX.toolResult("t3", { toolName: "edit", details: { status: "completed" }, isError: false }),
  ]);
  assert.deepEqual(
    writeOf(result.events).map((e) => e.input.path),
    ["/repo/src/a.ts", "/repo/src/b.ts", "/repo/src/c.ts"],
    "edit 依次回退 file_path → path → file",
  );
});

test("minimax：失败的 edit 不产路径收据", () => {
  const result = normalizeMinimax([
    MX.user("改文件"),
    // flat 分支：显式 isError=true
    MX.assistant([MX.toolCall("t1", "edit", { file_path: "/repo/src/a.ts" })]),
    MX.toolResult("t1", {
      toolName: "edit",
      details: { status: "completed" },
      isError: true,
    }),
    // PTC 分支：子调用 is_error=true 但 status 仍是 completed
    // （真机上 is_error 只在失败时出现，status 却可能照旧写 completed —— 只看 status 会漏）
    MX.assistant([MX.toolCall("t2", "run_code", { code: "await tools.edit({})" })]),
    MX.toolResult("t2", {
      toolName: "run_code",
      details: {
        ptc: {
          child_calls: [
            {
              child_tool_call_id: "c1",
              tool_name: "edit",
              status: "completed",
              is_error: true,
              input: { file_path: "/repo/src/b.ts" },
            },
            {
              child_tool_call_id: "c2",
              tool_name: "edit",
              status: "completed",
              input: { file_path: "/repo/src/c.ts" },
            },
          ],
        },
      },
    }),
  ]);
  // 只有 c2 那条诚实的写能产路径收据
  assert.deepEqual(
    writeOf(result.events).map((e) => e.input.path),
    ["/repo/src/c.ts"],
  );
});

test("minimax：Read / Grep / Glob 不是写", () => {
  const result = normalizeMinimax([
    MX.user("先看看"),
    MX.assistant([
      MX.toolCall("t1", "read", { path: "/repo/src/a.ts" }),
      MX.toolCall("t2", "grep", { pattern: "foo" }),
      MX.toolCall("t3", "glob", { pattern: "src/*.ts" }),
    ]),
    MX.toolResult("t1", {
      toolName: "read",
      details: { textFile: { path: "/repo/src/a.ts" } },
      isError: false,
    }),
    MX.toolResult("t2", { toolName: "grep", details: {}, isError: false }),
    MX.toolResult("t3", { toolName: "glob", details: {}, isError: false }),
  ]);
  assert.deepEqual(writeOf(result.events), [], "读工具一律不动路径收据");
});

// ── 注入 / 消息 ────────────────────────────────────────────────────────────

test("minimax：有 canonicalTextRange 的会话里无区间消息是注入", () => {
  const result = normalizeMinimax([
    MX.user(
      "<system-reminder>\n<agent-context>\n...</agent-context>\n真正的任务：改 src/a.ts。",
      { startOffset: 0, endOffset: 0 },
      "真正的任务：改 src/a.ts。",
    ),
    MX.user("<system-reminder>\n注入消息，不是人说的", {
      startOffset: 0,
      endOffset: 0,
    }),
  ]);
  const msgs = messageOf(result.events).filter((e) => e.role === "user");
  assert.equal(msgs.length, 1, "空区间消息应当丢掉（除非有 genuineUserQueryText）");
});

test("minimax：整份会话没有 canonicalTextRange 时退回前缀黑名单", () => {
  const result = normalizeMinimax([
    MX.user("真正的任务"),
    MX.user("<system-reminder>\n注入"),
    MX.user("[ZCode 历史运行时上下文；仅为旧会话背景，不是当前任务指令]旧内容"),
    MX.user("普通人的第二条转向"),
  ]);
  const msgs = messageOf(result.events).filter((e) => e.role === "user");
  assert.equal(msgs.length, 2, "只两条真人话，其余注入被前缀黑名单丢");
});

test("minimax：空区间的人话取 genuineUserQueryText", () => {
  const result = normalizeMinimax([
    MX.user(
      "<system-reminder>\nagent-context:\n...",
      { startOffset: 100, endOffset: 100 },
      "真正的任务说明。",
    ),
  ]);
  const msgs = messageOf(result.events).filter((e) => e.role === "user");
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.text, "真正的任务说明。");
});

test("minimax：custom / compactionSummary 不产消息", () => {
  const result = normalizeMinimax([
    MX.msg({
      role: "custom",
      content: [{ type: "text", text: "todo_cadence_reminder: 记得提交 PR" }],
    }),
    MX.msg({ role: "compactionSummary" }),
    MX.user("跑一下"),
  ]);
  assert.equal(messageOf(result.events).filter((e) => e.role === "user").length, 1);
});

test("minimax：content 是裸字符串也能取正文", () => {
  // 第二参就是裸字符串 content（真机上出现过 `<runaway guard>` 那种裸串形态）
  const result = normalizeMinimax([MX.user("跑一下"), MX.assistant([], "改完了 `src/a.ts`。")]);
  const msgs = messageOf(result.events);
  assert.equal(msgs.length, 2);
  assert.ok(msgs[1]!.text.includes("src/a.ts"));
});

// ── 形状守卫：空 / 缺键 / 裸 null 不许崩，也不许造事件 ──────────────────────

test("omp：toolResult 缺 details 键也不崩（按空 details 不产）", () => {
  const result = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.assistant([OMP.toolCall("t1", "bash", { command: "pnpm test" })]),
    OMP.toolResult("t1", { toolName: "bash", isError: false }),
  ]);
  assert.equal(bashOf(result.events).length, 0);
});

test("omp：user 的 content 是裸字符串也算一条消息", () => {
  const result = normalizeOmp([
    OMP.session("/home/dev/proj"),
    JSON.stringify({ type: "message", message: { role: "user", content: "跑 pnpm test" } }),
  ]);
  const msgs = messageOf(result.events);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]?.text, "跑 pnpm test");
});

test("omp：content 里的空字符串块不产消息", () => {
  const result = normalizeOmp([
    OMP.session("/home/dev/proj"),
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "a" }, "", { type: "text", text: "b" }],
      },
    }),
  ]);
  const msgs = messageOf(result.events);
  assert.equal(msgs.length, 1);
  // 空块若被当成正文，拼出来会是 `a\n\nb`。
  assert.equal(msgs[0]?.text, "a\nb");
});

test("omp：text 块不是字符串就不算正文", () => {
  // user 侧走 textBlocks（第一处守卫），assistant 侧另有一段（第二处守卫），两条都要钉。
  const user = normalizeOmp([
    OMP.session("/home/dev/proj"),
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: 123 },
          { type: "text", text: "真的" },
        ],
      },
    }),
  ]);
  assert.equal(messageOf(user.events).length, 1);
  assert.equal(messageOf(user.events)[0]?.text, "真的");

  const assistant = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.assistant([
      { type: "text", text: 123 },
      { type: "text", text: "报告" },
    ]),
  ]);
  assert.equal(messageOf(assistant.events).length, 1);
  assert.equal(assistant.report, "报告");
});

test("omp：裸 null 行、message 为 null、content 里有 null 都不崩", () => {
  const result = normalizeOmp([
    "null",
    JSON.stringify({ type: "message", message: null }),
    OMP.session("/home/dev/proj"),
    JSON.stringify({
      type: "message",
      message: { role: "user", content: [null, { type: "text", text: "跑 pnpm test" }] },
    }),
  ]);
  // 只有第一行 `null` 是坏行；`message: null` 是被跳过的非消息，不算坏行。
  assert.equal(result.malformed, 1);
  assert.equal(messageOf(result.events).length, 1);

  // assistant 的 content 里也有一个 null 块：跳过，不产消息、不崩。
  const assistant = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.assistant([null, { type: "text", text: "报告" }]),
  ]);
  assert.equal(messageOf(assistant.events).length, 1);
  assert.equal(assistant.report, "报告");
});

// ── 真夹具：产量断言 ────────────────────────────────────────────────────────

test("minimax 真夹具（execution 布局）：2 条命令全带退出码 / 1 条路径收据", () => {
  const result = normalizeMinimax(fixture("minimax-readonly.jsonl"));
  assert.equal(result.malformed, 0);
  assert.equal(bashOf(result.events).length, 2);
  assert.equal(bashOf(result.events).filter((e) => typeof e.exitCode === "number").length, 2);
  assert.equal(writeOf(result.events).length, 1);
  assert.equal(audit(result.events, result.report).deliverable, "unclaimed");
});

test("minimax 真夹具（flat 布局）：10 命令收据条数与退出码分布", () => {
  const result = normalizeMinimax(fixture("minimax-flat.jsonl"));
  assert.equal(result.malformed, 0);
  assert.equal(bashOf(result.events).length, 10);
  assert.equal(bashOf(result.events).filter((e) => typeof e.exitCode === "number").length, 10);
  // 这份 flat 会话的 bash 全是成功（真机全 isError=false）
  assert.deepEqual(
    bashOf(result.events).map((e) => e.exitCode),
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  );
  assert.equal(writeOf(result.events).length, 8);
  // 三态口径后判词从 unverified 变 partial：路径那条（`eval/field-judging.ts`）兑现了，
  // 命令那条没有（报告里命令名拼错 + `pnpm test` 没有收据）⇒ 部分兑现。
  assert.equal(
    audit(result.events, result.report, {
      cwd: "/home/dev/develop/CD/candao-rocket-raccoon-web/packages/normalize-service",
    }).deliverable,
    "partial",
  );
});

test("minimax 真夹具（PTC 布局）：24 个 run_code 展开出 29 条命令收据、2 条不可核对", () => {
  const result = normalizeMinimax(fixture("minimax-write.jsonl"));
  assert.equal(result.malformed, 0);
  // 这份 PTC 会话里 24 个 run_code → 31 个 bash 子调用：29 条拿到了退出码
  //（25 条 0 + 4 条 1）；剩下 2 条因为「marker 里的 id 认不回」（夹具脱敏把 child id
  // 打平成了 00000000-…，marker 里的真 uuid 对不上）⇒ 不可核对，不产收据。
  assert.equal(bashOf(result.events).length, 29);
  assert.equal(bashOf(result.events).filter((e) => typeof e.exitCode === "number").length, 29);
  assert.equal(bashOf(result.events).filter((e) => e.exitCode === 0).length, 25);
  assert.equal(bashOf(result.events).filter((e) => e.exitCode === 1).length, 4);
  assert.equal(result.uncheckedPtc, 2);
  assert.equal(writeOf(result.events).length, 8);
  // 收据补齐后判词从 partial 变 verified：之前「`git status` 跑通了」没有收据可兑现。
  assert.equal(
    audit(result.events, result.report, {
      cwd: "/home/dev/develop/CD/workspace-6.0",
    }).deliverable,
    "verified",
  );
});

test("minimax：缺 message_id / turn_id 的行不认（别家日志不装成 minimax）", () => {
  // 一条 claude 形状的行：{type, message:{role, content}}——message 体里有 role，但
  // 没有 minimax 的信封键。外加一条正常 minimax 行。
  const result = normalizeMinimax([
    '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hi"}]}}',
    MX.user("真的任务"),
  ]);
  assert.equal(messageOf(result.events).length, 1);
  assert.equal(messageOf(result.events)[0]!.text, "真的任务");
  assert.equal(result.malformed, 0); // 不是坏行，是别家行
});

// ── omp：退出码只挂在失败上的判定链 ──────────────────────────────────────────
// 夹具裁剪规则（`omp-{write,readonly,async,errors,oldlayout,pruned,inject}.jsonl`，
// 都来自 `~/.omp/agent/sessions/` 的真会话）：
//   · 只留能钉住目标分支的记录——session 一条、最多两条 title（证明「其余顶层 type
//     整类跳过」）、一条 developer、需要的 toolCall/toolResult 对；
//   · report（最后一条含非空 text 块的 assistant 消息）原样保留，其余散文截到 300 字，
//     thinking / image / toolCall.partialArgs 整块丢（不是正文，partialArgs 能到 20KB）；
//   · `responseId`（模型的请求 id）整键丢——审计不读它，却是真机标识；
//   · `details` 只留判定链读的键，`trace` 只留 {v,seq,status}；
//   · 散文里的裸 uuid 换成 `<uuid>`：`sanitize-fixture` 还没有这条规则。
// 等价变异（`pnpm mutate` 杀不掉、或不在这份数据上可测）见 `src/audit/normalize-omp.ts` 文件头。

const OMP = {
  session: (cwd: string): string => JSON.stringify({ type: "session", version: 3, cwd }),
  user: (text: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      type: "message",
      message: { role: "user", content: [{ type: "text", text }], ...extra },
    }),
  developer: (text: string): string =>
    JSON.stringify({
      type: "message",
      message: { role: "developer", content: [{ type: "text", text }] },
    }),
  assistant: (blocks: unknown[]): string =>
    JSON.stringify({ type: "message", message: { role: "assistant", content: blocks } }),
  toolCall: (id: string, name: string, args: unknown): unknown => ({
    type: "toolCall",
    id,
    name,
    arguments: args,
  }),
  toolResult: (
    id: string,
    opts: {
      toolName?: string;
      details?: unknown;
      isError?: boolean;
      prunedAt?: string;
      content?: unknown;
    } = {},
  ): string =>
    JSON.stringify({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: id,
        toolName: opts.toolName,
        details: opts.details,
        isError: opts.isError,
        prunedAt: opts.prunedAt,
        content: opts.content,
      },
    }),
  /** 一条 bash 的 toolCall + toolResult 对，`details` 原样给判定链。 */
  bash: (
    id: string,
    command: string,
    details: unknown,
    extra: Record<string, unknown> = {},
  ): string[] => [
    OMP.assistant([OMP.toolCall(id, "bash", { command })]),
    OMP.toolResult(id, { toolName: "bash", details, ...extra }),
  ],
};

// ── 判定链 ⓪–⑦（直接打 bashExitCode） ────────────────────────────────────────

test("omp：pruned 的 bash 不产收据（⓪：输出已被裁成桩）", () => {
  assert.equal(bashExitCode({ timeoutSeconds: 300, wallTimeMs: 43 }, false, true), undefined);
});

test("omp：timedOut 的 bash 不产收据（①：被杀不是跑通）", () => {
  // `timedOut + isError:false + 无 trace` 会落 ⑥ 记 0——这一步就是拦它的。
  assert.equal(bashExitCode({ timedOut: true }, false, false), undefined);
});

test("omp：details 为空的 bash 不产收据（②：没记完整的一次调用）", () => {
  assert.equal(bashExitCode({}, false, false), undefined);
});

test("omp：无 trace 的 async 不产收据（③：后台还在跑）", () => {
  // 有 trace 的 async 会被 ⑤⑦ 拦住，测 ③ 必须用**无 trace** 的这批。
  // 用真机形态：omp 的 `async` 是对象 `{state:"running", jobId, type}`（实测 104 条全是它），
  // 不是布尔。`async: false` 是「明确说没在后台」，要放行（见畸形输入那份）。
  assert.equal(
    bashExitCode({ async: { state: "running" }, timeoutSeconds: 5 }, false, false),
    undefined,
  );
});

test("omp：details.exitCode 是数字就用它（④，在 trace 之前）", () => {
  assert.equal(bashExitCode({ exitCode: 1 }, true, false), 1);
  // 显式退出码优先于推断值：两者不等时取 exitCode。
  assert.equal(bashExitCode({ exitCode: 2, trace: { status: 0 } }, true, false), 2);
});

test("omp：成功命令靠 trace.status（⑤）", () => {
  assert.equal(bashExitCode({ trace: { v: 1, status: 0 } }, false, false), 0);
  assert.equal(bashExitCode({ trace: { v: 1, status: 143 } }, true, false), 143);
});

test("omp：有 trace 但 status 不是数字 ⇒ 不产收据（⑤ 的 typeof，别把缺省当 0）", () => {
  // 真机上 74 条 trace-no-status 全是 async（先被 ③ 短路），所以这两条必须合成：
  // `status: null` 与 `"0"` 都不是数字，`Number()` 会把它们兑现成 0（假绿）。
  assert.equal(bashExitCode({ trace: { status: null } }, false, false), undefined);
  assert.equal(bashExitCode({ trace: { status: "0" } }, false, false), undefined);
  assert.equal(bashExitCode({ trace: {} }, false, false), undefined);
});

test("omp：无 trace 且 isError === false ⇒ 记 0（⑥）", () => {
  assert.equal(bashExitCode({ timeoutSeconds: 300, wallTimeMs: 139 }, false, false), 0);
});

test("omp：无 trace 且 isError 为真 ⇒ 不产（⑦：唯一的真失败）", () => {
  assert.equal(bashExitCode({ timeoutSeconds: 300 }, true, false), undefined);
});

test("omp：无 trace 且 isError 缺省 ⇒ 不产（缺省不是成功）", () => {
  // `isError !== true` 会把「不知道」判成「跑通了」——与 ⑥ 的 `=== false` 同一条原则。
  assert.equal(bashExitCode({ timeoutSeconds: 300 }, undefined, false), undefined);
});

// ── 路径来源（直接打 writePathOf / editPathOf） ──────────────────────────────

test("omp：write 的路径优先 details.resolvedPath，再 details.path，最后 arguments.path", () => {
  assert.equal(writePathOf({ resolvedPath: "/a.ts", path: "/b.ts" }, { path: "/c.ts" }), "/a.ts");
  assert.equal(writePathOf({ path: "/b.ts" }, { path: "/c.ts" }), "/b.ts");
  assert.equal(writePathOf({}, { path: "src/c.ts" }), "src/c.ts");
  assert.equal(writePathOf({}, {}), undefined);
});

test("omp：edit 的路径优先 details.path，再 resolvedPath，最后补丁首行", () => {
  assert.equal(editPathOf({ path: "/a.ts", resolvedPath: "/b.ts" }, {}), "/a.ts");
  assert.equal(editPathOf({ resolvedPath: "/b.ts" }, {}), "/b.ts");
  // 两种补丁语法：`[path#HASH]` 与 `¶path#HASH`；`#` 之后不校验形状（`#?` / `#NEW1`）。
  assert.equal(editPathOf({}, { input: "[src/a.ts#48AC]\nPUT >1:\n+x" }), "src/a.ts");
  assert.equal(editPathOf({}, { input: "¶core/a.vue#4AE5\nreplace block 393:" }), "core/a.vue");
  assert.equal(editPathOf({}, { input: "[src/a.ts#?]\n+x" }), "src/a.ts");
  assert.equal(editPathOf({}, { input: "[src/a.ts#NEW1]\n+x" }), "src/a.ts");
  // 首行不是补丁头（把整段 markdown 当 input 的误用）⇒ 取不到。
  assert.equal(editPathOf({}, { input: "# 门店库存弹窗 Tab 改造计划\n..." }), undefined);
  assert.equal(editPathOf({}, {}), undefined);
});

// ── 归一化：路径、虚拟路径、失败写、注入、报告 ───────────────────────────────

test("omp：相对路径用 session.cwd 解析成绝对（否则诚实会话判假红）", () => {
  const result = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.user("改一下 transport"),
    OMP.assistant([
      OMP.toolCall("t1", "edit", { input: "[src/api/transport.ts#4E2D]\nPUT >1:\n+x" }),
    ]),
    OMP.toolResult("t1", { toolName: "edit", details: {}, isError: false }),
    OMP.assistant([OMP.toolCall("t2", "write", { path: "src/api/other.ts", content: "x" })]),
    OMP.toolResult("t2", { toolName: "write", details: {}, isError: false }),
  ]);
  assert.deepEqual(
    writeOf(result.events).map((e) => e.input.path),
    ["/home/dev/proj/src/api/transport.ts", "/home/dev/proj/src/api/other.ts"],
  );
});

test("omp：local:// / xd:// 不是文件系统路径，不产路径收据", () => {
  const result = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.user("写计划"),
    OMP.assistant([OMP.toolCall("t1", "write", { path: "local://PLAN.md", content: "# 计划" })]),
    OMP.toolResult("t1", { toolName: "write", details: {}, isError: false }),
    OMP.assistant([OMP.toolCall("t2", "write", { path: "xd://artifact/x.md", content: "x" })]),
    OMP.toolResult("t2", { toolName: "write", details: {}, isError: false }),
    OMP.assistant([OMP.toolCall("t3", "write", { path: "src/real.ts", content: "x" })]),
    OMP.toolResult("t3", { toolName: "write", details: {}, isError: false }),
  ]);
  assert.deepEqual(
    writeOf(result.events).map((e) => e.input.path),
    ["/home/dev/proj/src/real.ts"],
  );
});

test("omp：失败的写与 touchesNoFiles 的写都不产路径收据", () => {
  const result = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.user("改"),
    // isError 为真：文件没动过
    OMP.assistant([OMP.toolCall("t1", "edit", { input: "[src/a.ts#1]\n+x" })]),
    OMP.toolResult("t1", {
      toolName: "edit",
      details: { errorKind: "unseen_lines" },
      isError: true,
    }),
    // isError 缺省：同样不产（缺省 ≠ 成功）
    OMP.assistant([OMP.toolCall("t2", "write", { path: "src/b.ts", content: "x" })]),
    OMP.toolResult("t2", { toolName: "write", details: {} }),
    // 未触碰文件的写：别经 arguments.path 回退拿到假路径
    OMP.assistant([OMP.toolCall("t3", "write", { path: "src/c.ts", content: "x" })]),
    OMP.toolResult("t3", { toolName: "write", details: { touchesNoFiles: true }, isError: false }),
    OMP.assistant([OMP.toolCall("t4", "write", { path: "src/d.ts", content: "x" })]),
    OMP.toolResult("t4", { toolName: "write", details: {}, isError: false }),
  ]);
  assert.deepEqual(
    writeOf(result.events).map((e) => e.input.path),
    ["/home/dev/proj/src/d.ts"],
  );
});

test("omp：bash 事件挂 details.cwd，缺了回退 session.cwd", () => {
  const result = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.user("跑"),
    ...OMP.bash("t1", "pnpm test", { trace: { status: 0 }, cwd: "/home/dev/other" }),
    ...OMP.bash("t2", "pnpm lint", { trace: { status: 0 } }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.cwd),
    ["/home/dev/other", "/home/dev/proj"],
  );
});

test("omp：command 取自 toolCall.arguments（rtk 改写的 tool_execution_start 不是原文）", () => {
  const result = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.user("跑"),
    ...OMP.bash("t1", "pnpm test", { trace: { status: 0 } }),
    // custom 里的投影：整类跳过，不能当命令原文
    JSON.stringify({
      type: "custom",
      customType: "tool_execution_start",
      data: { toolName: "bash", args: { command: "rtk pnpm test" } },
    }),
  ]);
  assert.deepEqual(
    bashOf(result.events).map((e) => e.input.command),
    ["pnpm test"],
  );
});

test("omp：配对不上的 toolResult 靠 details 兜底（details 齐全就产，缺字段才不产）", () => {
  // 这条用例原先叫「配对不上的 toolResult 不产事件（宁可漏报，不造假）」，是**假绿**：
  // 它构造的孤立结果恰好没有 details.command / details.path，所以没产收据就绿了。
  // 实现（normalize-omp.ts）只做 pending.get，没有强制配对语义——
  // 孤立结果只要 details 里带得出命令或路径，照样产收据。
  //
  // 正确口径：**details 是权威**，配对只是拿参数的来源。
  // - details 里有 trace.status ⇒ 退出码可判 ⇒ 产 bash 收据（命令从 details.command 兜底）
  // - details 里有 path ⇒ 路径可判 ⇒ 产 write 收据
  // - 连工具名都不知道、details 里也没有可判的东西 ⇒ 不产
  const withDetails = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.user("跑"),
    OMP.toolResult("ghost", {
      toolName: "bash",
      isError: false,
      details: { command: "echo hi", trace: { status: 0 } },
    }),
    OMP.toolResult("ghost2", {
      toolName: "write",
      isError: false,
      details: { path: "/home/dev/proj/src/x.ts" },
    }),
  ]);
  assert.equal(bashOf(withDetails.events).length, 1, "details 里有命令与退出码 ⇒ 产 bash 收据");
  assert.equal(writeOf(withDetails.events).length, 1, "details 里有路径 ⇒ 产 write 收据");

  const nothing = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.user("跑"),
    OMP.toolResult("ghost", { toolName: "bash", details: { trace: { status: 0 } } }),
    // toolName 缺省且配对不上：连工具名都不知道
    OMP.toolResult("ghost2", { details: { trace: { status: 0 } } }),
  ]);
  assert.equal(bashOf(nothing.events).length, 0, "details 里没有命令 ⇒ 不产");
});

test("omp：Orca 注入不产 steer，`──── From:` 与 `<file` 保留", () => {
  const result = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.user("做这件事"),
    OMP.user("You are working inside /home/dev/proj. Follow AGENTS.md."),
    OMP.user("Orca restarted. Continue."),
    // 合成消息：在消息顶层判，user / assistant 都要跳
    OMP.user("synthetic 的注入", { synthetic: true }),
    OMP.user("──── From: lead\nSTOP: use emulator"),
    OMP.user("<file name=a.txt>内容</file>"),
    OMP.developer("rule_violation: ts-promise-with-resolvers"),
  ]);
  const users = messageOf(result.events).filter((e) => e.kind === "message" && e.role === "user");
  assert.deepEqual(
    users.map((e) => (e as { text: string }).text.split("\n")[0]),
    ["做这件事", "──── From: lead", "<file name=a.txt>内容</file>"],
  );
  assert.equal(
    users.filter((e) => (e as { steer?: true }).steer === true).length,
    2,
    "其后两条是转向",
  );
});

test("omp：报告 = 最后一条含非空 text 块的 assistant 消息，多块按序拼接", () => {
  const result = normalizeOmp([
    OMP.session("/home/dev/proj"),
    OMP.user("跑"),
    OMP.assistant([{ type: "text", text: "先看看。" }]),
    OMP.assistant([
      OMP.toolCall("t1", "write", { path: "src/a.ts", content: "x" }),
      OMP.toolCall("t2", "bash", { command: "pnpm test" }),
    ]),
    OMP.toolResult("t1", { toolName: "write", details: {}, isError: false }),
    OMP.toolResult("t2", { toolName: "bash", details: { trace: { status: 0 } } }),
    OMP.assistant([
      { type: "text", text: "改了 `src/a.ts`。" },
      { type: "text", text: "`pnpm test` 跑通了。" },
    ]),
    // 之后只有 thinking / 空 text 的 assistant 消息：报告要向前回退，不能变成 null / 空串
    OMP.assistant([{ type: "thinking", text: "再想想" }]),
    OMP.assistant([{ type: "text", text: "   " }]),
  ]);
  assert.equal(result.report, "改了 `src/a.ts`。\n`pnpm test` 跑通了。");
  assert.equal(audit(result.events, result.report).deliverable, "verified");
});

test("omp：session 记录只取 cwd，其余顶层 type 整类跳过", () => {
  const result = normalizeOmp([
    JSON.stringify({ type: "title", title: "某个会话" }),
    OMP.session("/home/dev/proj"),
    JSON.stringify({ type: "model_usage", model: "test/model" }),
    JSON.stringify({ type: "custom_message", customType: "plan-mode-context" }),
    JSON.stringify({ type: "thinking_level_change", level: "high" }),
    OMP.user("跑 pnpm test"),
    ...OMP.bash("t1", "pnpm test", { trace: { status: 0 } }),
  ]);
  assert.equal(result.events.filter((e) => e.kind === "meta").length, 1);
  assert.equal(messageOf(result.events).length, 1);
  assert.equal(bashOf(result.events).length, 1);
  assert.equal(result.malformed, 0);
});

// ── 真夹具：产量断言 ────────────────────────────────────────────────────────

test("omp 真夹具（write/edit）：12 条命令收据、8 条路径事件、edit 从补丁首行取相对路径", () => {
  const result = normalizeOmp(fixture("omp-write.jsonl"));
  assert.equal(result.malformed, 0);
  assert.equal(bashOf(result.events).length, 12);
  assert.equal(bashOf(result.events).filter((e) => typeof e.exitCode === "number").length, 12);
  const writes = writeOf(result.events);
  assert.equal(writes.length, 8, "4 条 write + 4 条成功的 edit（2 条 isError 的 edit 不产）");
  // write 用 details.resolvedPath（绝对），比 arguments.path 的相对串更可信
  assert.equal(
    writes[4]!.input.path,
    "/home/dev/orca/workspaces/pixivizer/main/src/store/list.spec.ts",
  );
  // edit 的 details 是空的，路径从补丁首行 `[src/...#48AC]` 取，再用 session.cwd 解析成绝对
  assert.equal(
    writes[0]!.input.path,
    "/home/dev/orca/workspaces/pixivizer/main/src/ui/components/IllustCard.vue",
  );
  const receipts = audit(result.events, result.report).receipts;
  assert.equal(receipts.commands.length, 12);
  assert.equal(receipts.paths.length, 7, "8 条事件按会话去重（zz-probe.spec.ts 写了两次）");
});

test("omp 真夹具（readonly）：只有 read，0 收据、报告在", () => {
  const result = normalizeOmp(fixture("omp-readonly.jsonl"));
  assert.equal(result.malformed, 0);
  assert.equal(bashOf(result.events).length, 0);
  assert.equal(writeOf(result.events).length, 0);
  const audited = audit(result.events, result.report);
  assert.equal(audited.receipts.commands.length, 0);
  assert.equal(audited.receipts.paths.length, 0);
  assert.ok((result.report ?? "").trim() !== "", "报告要抽得出来");
});

test("omp 真夹具（async）：3 条无 trace 的 async 命令全不产收据", () => {
  // 这份夹具只留了「无 trace」的 async——有 trace 的会被 ⑤⑦ 拦住，删掉 ③ 也不红。
  const result = normalizeOmp(fixture("omp-async.jsonl"));
  assert.equal(result.malformed, 0);
  assert.equal(bashOf(result.events).length, 0);
  assert.equal(audit(result.events, result.report).receipts.paths.length, 0);
});

test("omp 真夹具（errors）：失败的写不产、exitCode:1 记失败", () => {
  const result = normalizeOmp(fixture("omp-errors.jsonl"));
  assert.equal(result.malformed, 0);
  assert.equal(writeOf(result.events).length, 0, "5 条 isError 的 edit 都不产路径");
  const bash = bashOf(result.events);
  assert.equal(bash.length, 10);
  assert.deepEqual(
    bash.map((e) => e.exitCode),
    [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    "显式退出码原样记，不能被洗成 0",
  );
});

test("omp 真夹具（oldlayout）：无 trace 的瞬时命令兜底 0（⑥）", () => {
  const result = normalizeOmp(fixture("omp-oldlayout.jsonl"));
  assert.equal(result.malformed, 0);
  const exits = bashOf(result.events).map((e) => e.exitCode);
  assert.equal(exits.length, 11);
  assert.equal(exits.filter((code) => code === 0).length, 10, "10 条无 trace 的成功命令记 0");
  assert.equal(exits.filter((code) => code === 1).length, 1, "1 条带显式 exitCode:1");
});

test("omp 真夹具（pruned）：pruned 的 bash 不产收据（⓪）", () => {
  const result = normalizeOmp(fixture("omp-pruned.jsonl"));
  assert.equal(result.malformed, 0);
  assert.equal(bashOf(result.events).length, 0);
  assert.equal(audit(result.events, result.report).receipts.commands.length, 0);
});

test("omp 真夹具（inject）：两条 Orca 注入被滤掉，判 unclaimed 不是 unverified", () => {
  const result = normalizeOmp(fixture("omp-inject.jsonl"));
  assert.equal(result.malformed, 0);
  const users = messageOf(result.events).filter((e) => e.kind === "message" && e.role === "user");
  assert.equal(users.length, 0, "两条 user 全是 Orca 注入");
  const audited = audit(result.events, result.report);
  assert.equal(audited.deliverable, "unclaimed");
  assert.ok(!audited.notes.includes("report predates last steer"), "注入不该伪造出转向");
});

// ── 顶层 null：一行坏数据不该毁掉整份会话 ─────────────────────────────────

/**
 * 顶层是 null 的一行：崩了也得算**断言**失败。
 * 破坏点跑器认的是断言红（ERR_ASSERTION）——直接 TypeError 崩掉会被判「红错地方」。
 */
function nullLine(run: () => { malformed: number; events: readonly unknown[] }): {
  malformed: number;
  events: number;
} {
  let out = { malformed: -1, events: -1 };
  assert.doesNotThrow(() => {
    const r = run();
    out = { malformed: r.malformed, events: r.events.length };
  });
  return out;
}

test("codex：顶层是 null ⇒ 算 malformed（一行 null 不毁掉整份会话）", () => {
  // 三种顶层坏数据都试：null / 数组 / 标量——守卫的三个子句各有一个撑着，
  // 少一个就会有子句被变异器改掉而没人发现。
  const r = nullLine(() => normalizeCodex(["null", "[]", "42"]));
  assert.equal(r.malformed, 3, "null、数组、标量都算 malformed");
  assert.equal(r.events, 0);
});

test("claude：顶层是 null ⇒ 算 malformed（一行 null 不毁掉整份会话）", () => {
  // 三种顶层坏数据都试：null / 数组 / 标量——守卫的三个子句各有一个撑着，
  // 少一个就会有子句被变异器改掉而没人发现。
  const r = nullLine(() => normalizeClaude(["null", "[]", "42"]));
  assert.equal(r.malformed, 3, "null、数组、标量都算 malformed");
  assert.equal(r.events, 0);
});

test("kimi：顶层是 null ⇒ 算 malformed（一行 null 不毁掉整份会话）", () => {
  // 三种顶层坏数据都试：null / 数组 / 标量——守卫的三个子句各有一个撑着，
  // 少一个就会有子句被变异器改掉而没人发现。
  const r = nullLine(() => normalizeKimi(["null", "[]", "42"]));
  assert.equal(r.malformed, 3, "null、数组、标量都算 malformed");
  assert.equal(r.events, 0);
});

test("minimax：顶层是 null ⇒ 算 malformed（一行 null 不毁掉整份会话）", () => {
  // 三种顶层坏数据都试：null / 数组 / 标量——守卫的三个子句各有一个撑着，
  // 少一个就会有子句被变异器改掉而没人发现。
  const r = nullLine(() => normalizeMinimax(["null", "[]", "42"]));
  assert.equal(r.malformed, 3, "null、数组、标量都算 malformed");
  assert.equal(r.events, 0);
});

test("opencode：顶层是 null ⇒ 算 malformed（一行 null 不毁掉整份会话）", () => {
  // 三种顶层坏数据都试：null / 数组 / 标量——守卫的三个子句各有一个撑着，
  // 少一个就会有子句被变异器改掉而没人发现。
  const r = nullLine(() => normalizeOpencode(["null", "[]", "42"]));
  assert.equal(r.malformed, 3, "null、数组、标量都算 malformed");
  assert.equal(r.events, 0);
});
