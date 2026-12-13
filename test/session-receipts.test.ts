// 收据三态：正常结束 0 / 非 0 / 没有 structuredContent（timeout、abort）= unknown。
// 报错的执行（isError=true）= failed，且**不补 0 码**。
// 规则本体的去重与窗口来自 core/evidence/receipts.ts 的 ReceiptSink，这里只测映射；
// 「重跑去重、末次胜」那条用例就是在证明它没有另写一套。
// 破坏点：把 outcomeOfExitCode 的映射改成恒 0，「exit 1 记 failed」这几条会红。
import assert from "node:assert/strict";
import { test } from "node:test";

import { sessionReceiptsOf, turnReceiptsOf } from "../src/audit/session-receipts.ts";
import type { ToolEndFact } from "../src/audit/session-receipts.ts";

const bash = (command: string, result: unknown, isError = false): ToolEndFact => ({
  toolName: "bash",
  args: { command },
  result,
  isError,
});

test("三条合成事件 ⇒ 1 条路径 + 2 条命令，同序", () => {
  const receipts = sessionReceiptsOf(
    [
      bash("pnpm test", { structuredContent: { exit_code: 0 } }),
      { toolName: "write", args: { path: "src/a.ts" }, result: { details: {} }, isError: false },
      bash("pnpm lint", { structuredContent: { exit_code: 1 } }, true),
    ],
    { cwd: "/w" },
  );

  assert.deepEqual(receipts.paths, ["/w/src/a.ts"]);
  assert.deepEqual(
    receipts.commands.map((command) => command.command),
    ["pnpm test", "pnpm lint"],
  );
  // exit 1 必须记 failed（改成恒 0 时这条红）。
  assert.deepEqual(
    receipts.commands.map((command) => command.outcome),
    ["ok", "failed"],
  );
  assert.equal(receipts.commands[1]?.exitCode, 1);
});

test("没有 structuredContent ⇒ unknown，不写 0", () => {
  const receipts = sessionReceiptsOf([
    // 没给码（timeout / abort / 形态不对）⇒ 结局未知，不合成 0。
    bash("no-code", undefined, false),
    bash("string-code", { structuredContent: { exit_code: "1" } }, false),
    // isError 是布尔，不是退出码：false 也不许合成 0。
    bash("no-code-ok-flag", { content: [] }, false),
  ]);

  assert.deepEqual(
    receipts.commands.map((command) => command.outcome),
    ["unknown", "unknown", "unknown"],
  );
  for (const command of receipts.commands) {
    assert.equal(Object.hasOwn(command, "exitCode"), false);
  }
  // payload 只有数字码：未知在这里同样不能变成 0。
  const payload = turnReceiptsOf(receipts);
  assert.deepEqual(payload.commands, [
    { command: "no-code" },
    { command: "string-code" },
    { command: "no-code-ok-flag" },
  ]);
});

test("isError=true ⇒ failed，且不补 0 码", () => {
  const receipts = sessionReceiptsOf([
    // 报错的执行：失败的实证，但拿不到退出码。
    bash("timeout-cmd", undefined, true),
    bash("abort-cmd", {}, true),
    // isError 与 exit_code=0 打架 ⇒ 失败，且**不带 0 码**（带 0 码就能兑现「声称跑通」）。
    bash("boom", { structuredContent: { exit_code: 0 } }, true),
    // 退出码非 0 时照旧带上（码是 structuredContent 给的，不是 isError 猜的）。
    bash("boom-1", { structuredContent: { exit_code: 1 } }, true),
  ]);

  assert.deepEqual(
    receipts.commands.map((command) => command.outcome),
    ["failed", "failed", "failed", "failed"],
  );
  assert.equal(Object.hasOwn(receipts.commands[0] ?? {}, "exitCode"), false);
  assert.equal(Object.hasOwn(receipts.commands[2] ?? {}, "exitCode"), false, "报错不许带 0 码");
  assert.equal(receipts.commands[3]?.exitCode, 1);
});

test("重跑去重、末次胜：规则来自 ReceiptSink，本模块不另写", () => {
  const receipts = sessionReceiptsOf([
    bash("pnpm test", { structuredContent: { exit_code: 2 } }, true),
    bash("pnpm lint", { structuredContent: { exit_code: 0 } }),
    bash("pnpm test", { structuredContent: { exit_code: 0 } }),
  ]);

  assert.deepEqual(
    receipts.commands.map((command) => command.command),
    ["pnpm lint", "pnpm test"],
  );
  assert.deepEqual(
    receipts.commands.map((command) => command.outcome),
    ["ok", "ok"],
  );
  assert.equal(receipts.commands[1]?.exitCode, 0);
});

test("失败的写没动过文件 ⇒ 不产路径收据", () => {
  const receipts = sessionReceiptsOf([
    {
      toolName: "edit",
      args: { path: "/w/a.ts" },
      result: { details: { path: "/w/a.ts" } },
      isError: true,
    },
  ]);
  assert.deepEqual(receipts.paths, []);
});

test("截断只作展示：|| true 被截掉也不洗掉失败", () => {
  // 命令长过单条上限（500）：掩码分隔符落在截断之外。
  const long = `echo ${"a".repeat(600)} || true`;
  const receipts = sessionReceiptsOf([
    bash(long, { structuredContent: { exit_code: 1 } }),
    // 掩码过的「成功」不该洗掉之前的失败（身份与判据都按原始串算）。
    bash(long, { structuredContent: { exit_code: 0 } }),
  ]);

  assert.equal(receipts.commands.length, 1);
  assert.deepEqual(
    receipts.commands.map((command) => command.outcome),
    ["failed"],
  );
  assert.equal(receipts.commands[0]?.exitCode, 1);
});

test("前 500 字相同的两条不同命令不撞键", () => {
  const first = `echo ${"a".repeat(600)}-A`;
  const second = `echo ${"a".repeat(600)}-B`;
  const receipts = sessionReceiptsOf([
    bash(first, { structuredContent: { exit_code: 0 } }),
    bash(second, { structuredContent: { exit_code: 1 } }),
  ]);

  assert.equal(receipts.commands.length, 2, "截断只作展示：身份按原始串");
  assert.deepEqual(
    receipts.commands.map((command) => command.outcome),
    ["ok", "failed"],
  );
});

test("窗口丢过证据 ⇒ 截断位透出到 payload", () => {
  const receipts = sessionReceiptsOf(
    [
      bash("cmd-a", { structuredContent: { exit_code: 0 } }),
      bash("cmd-b", { structuredContent: { exit_code: 0 } }),
    ],
    { limits: { maxPaths: 1, maxCommands: 1, maxToolCalls: 1, maxCommandChars: 500 } },
  );

  assert.equal(receipts.commandsTruncated, true, "窗口丢过证据");
  assert.equal(receipts.pathsTruncated, false);

  const payload = turnReceiptsOf(receipts);
  assert.equal(payload.commandsTruncated, true, "丢了证据要跟着载荷走");
  assert.equal(payload.pathsTruncated, undefined, "没丢过就不带这个标记");
});
