// 收据三态：正常结束 0 / 非 0 / 没有 structuredContent（timeout、abort）= unknown。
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
    bash("timeout-cmd", undefined, true),
    bash("abort-cmd", {}, true),
    // 形态不对的码（字符串）也是「没给码」，不能兜底成成功。
    bash("string-code", { structuredContent: { exit_code: "1" } }, true),
    // isError 是布尔，不是退出码：false 也不许合成 0。
    bash("no-code-ok-flag", { content: [] }, false),
  ]);

  assert.deepEqual(
    receipts.commands.map((command) => command.outcome),
    ["unknown", "unknown", "unknown", "unknown"],
  );
  for (const command of receipts.commands) {
    assert.equal(Object.hasOwn(command, "exitCode"), false);
  }
  // payload 只有数字码：未知在这里同样不能变成 0。
  const payload = turnReceiptsOf(receipts);
  assert.deepEqual(payload.commands, [
    { command: "timeout-cmd" },
    { command: "abort-cmd" },
    { command: "string-code" },
    { command: "no-code-ok-flag" },
  ]);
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
