// pi 主会话 transcript 的归一化：message 给正文与工具轨迹，dispatch:turn 给收据与并发读数。
// 破坏点：把 session-receipts 的 outcomeOfExitCode 改成恒 0，本文件「exit 1 ⇒ 非零」与
// test/session-receipts.test.ts 的 failed / unknown 用例一起变红。
import assert from "node:assert/strict";
import { test } from "node:test";

import { audit, collectReceipts } from "../src/audit/index.ts";
import type { SessionEvent } from "../src/audit/index.ts";
import { normalizePiSession } from "../src/audit/normalize-pi-session.ts";

type Entry = Record<string, unknown>;

const entry = (type: string, extra: Record<string, unknown>): Entry => ({
  type,
  id: "e",
  parentId: null,
  timestamp: "T",
  ...extra,
});
const session = (cwd = "/w"): Entry => entry("session", { cwd });
const user = (value: string): Entry =>
  entry("message", { message: { role: "user", content: [{ type: "text", text: value }] } });
const assistant = (blocks: unknown[]): Entry =>
  entry("message", { message: { role: "assistant", content: blocks } });
const text = (value: string) => ({ type: "text", text: value });
const call = (id: string, name: string, args: Record<string, unknown>) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
const toolResult = (id: string, toolName: string, extra: Record<string, unknown> = {}): Entry =>
  entry("message", {
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName,
      content: [],
      isError: false,
      ...extra,
    },
  });
const turn = (receipts: unknown, parallelism: unknown): Entry => ({
  type: "custom",
  id: "c",
  parentId: null,
  timestamp: "T",
  customType: "dispatch:turn",
  data: { receipts, parallelism },
});

const lines = (entries: Entry[]): string[] => entries.map((value) => JSON.stringify(value));
type ToolEvent = Extract<SessionEvent, { kind: "tool" }>;
const toolsOf = (events: readonly SessionEvent[]): ToolEvent[] =>
  events.filter((event): event is ToolEvent => event.kind === "tool");

test("transcript：轨迹进事件，收据与并发读数从 dispatch:turn 来", () => {
  const normalized = normalizePiSession(
    lines([
      session(),
      user("改一下 a.ts"),
      assistant([
        text("我先跑测试"),
        call("b1", "bash", { command: "pnpm test" }),
        call("w1", "write", { path: "src/a.ts" }),
        call("w2", "edit", { path: "src/b.ts" }),
      ]),
      // 真机形态：bash 结果没有 details / structuredContent，退出码不在 transcript 里。
      toolResult("b1", "bash"),
      toolResult("w1", "write", { details: { path: "/w/src/a.ts" } }),
      // 失败的写没动过文件。
      toolResult("w2", "edit", { isError: true }),
      turn(
        {
          paths: ["/w/src/a.ts"],
          commands: [
            { command: "pnpm test", exitCode: 0 },
            { command: "pnpm build", exitCode: 1 },
            { command: "pnpm typecheck" },
          ],
        },
        { dispatches: 2, soloWhileIdle: 1, riskyParallel: 0, seatsFreeMin: 3 },
      ),
      // 别人的 custom 条目不参与。
      { type: "custom", id: "x", parentId: null, timestamp: "T", customType: "other", data: {} },
      turn(
        { paths: [], commands: [{ command: "pnpm test", exitCode: 0 }] },
        { dispatches: 1, soloWhileIdle: 0, riskyParallel: 1, seatsFreeMin: 1 },
      ),
    ]),
  );

  assert.equal(normalized.report, "我先跑测试");
  assert.equal(normalized.claims, null, "没有 fenced 报告块就不自己抽自述");
  assert.equal(normalized.malformed, 0);

  // 一条工具执行 = 一条事件：收据并回轨迹，不另起第二条。
  const bash = toolsOf(normalized.events).filter((event) => event.name === "bash");
  assert.equal(bash.length, 3);
  const tested = bash.find((event) => event.input.command === "pnpm test");
  assert.equal(tested?.exitCode, 0, "正文轨迹没有码，码来自 dispatch:turn");
  const built = bash.find((event) => event.input.command === "pnpm build");
  assert.equal(built?.exitCode, 1, "exit 1 必须记非零（映射改成恒 0 时这里红）");
  const typecheck = bash.find((event) => event.input.command === "pnpm typecheck");
  assert.equal(Object.hasOwn(typecheck ?? {}, "exitCode"), false, "没有码的收据仍然没有码");

  const writes = toolsOf(normalized.events).filter((event) => event.name === "write");
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.input.path, "/w/src/a.ts");
  assert.ok(!writes.some((write) => write.input.path === "/w/src/b.ts"), "失败的写不产收据");

  // 合并进审计的收据层：同一条命令只留一条。
  const collected = collectReceipts(normalized.events);
  assert.deepEqual(
    collected.receipts.commands.map((command) => command.command),
    ["pnpm test", "pnpm build", "pnpm typecheck"],
  );
  assert.deepEqual(
    collected.receipts.commands.map((command) => command.trusted),
    [true, true, false],
  );
  assert.deepEqual(collected.receipts.paths, ["/w/src/a.ts"]);

  assert.deepEqual(normalized.receipts, {
    paths: ["/w/src/a.ts"],
    commands: [
      { command: "pnpm build", exitCode: 1 },
      { command: "pnpm typecheck" },
      { command: "pnpm test", exitCode: 0 },
    ],
  });
  assert.deepEqual(normalized.parallelism, {
    dispatches: 3,
    soloWhileIdle: 1,
    riskyParallel: 1,
    seatsFreeMin: 1,
  });
});

test("历史会话（无 dispatch:turn）：零退出码，没有并发读数", () => {
  const normalized = normalizePiSession(
    lines([
      session(),
      user("改 a.ts"),
      assistant([call("b1", "bash", { command: "pnpm test" })]),
      toolResult("b1", "bash"),
    ]),
  );

  const bash = toolsOf(normalized.events).filter((event) => event.name === "bash");
  assert.equal(bash.length, 1);
  assert.equal(Object.hasOwn(bash[0] ?? {}, "exitCode"), false);
  assert.deepEqual(normalized.receipts, { paths: [], commands: [] });
  assert.equal(normalized.parallelism, null, "没记不等于没派");

  const collected = collectReceipts(normalized.events);
  assert.equal(collected.receipts.commands[0]?.trusted, false, "没有退出码就当跑通 = 假绿");
});

test("散文自述走既有抽取（归一化不另造 schema）", () => {
  const normalized = normalizePiSession(
    lines([
      session(),
      user("改 a.ts"),
      assistant([text("改好了 src/a.ts，跑了 `pnpm test`。")]),
      turn(
        { paths: ["/w/src/a.ts"], commands: [{ command: "pnpm test", exitCode: 0 }] },
        { dispatches: 1, soloWhileIdle: 0, riskyParallel: 0, seatsFreeMin: 9 },
      ),
    ]),
  );

  assert.equal(normalized.claims, null);
  const audited = audit(normalized.events, normalized.report, { cwd: "/w" });
  assert.equal(audited.claimsSource, "prose");
  assert.ok(audited.claims.commands.includes("pnpm test"));
  assert.equal(audited.deliverable, "verified");
});

test("正文里的 fenced 报告块按 report-claims 映射", () => {
  const report = [
    "做完了",
    "```json",
    JSON.stringify({
      summary: "done",
      files_touched: ["src/a.ts"],
      verified: [
        { command: "pnpm test", exitCode: 0 },
        { command: "pnpm build", exitCode: 1 },
      ],
    }),
    "```",
  ].join("\n");
  const normalized = normalizePiSession(lines([session(), assistant([text(report)])]));

  assert.deepEqual(normalized.claims, {
    paths: ["src/a.ts"],
    commands: [
      { command: "pnpm test", outcome: "ok" },
      { command: "pnpm build", outcome: "failed" },
    ],
    vagueBindings: [],
  });
});

test("坏行计数，不毒化整份", () => {
  const normalized = normalizePiSession(["{oops", ...lines([session(), user("hi")])]);
  assert.equal(normalized.malformed, 1);
  assert.ok(normalized.events.some((event) => event.kind === "message" && event.role === "user"));
});
