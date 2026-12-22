// ast_edit 的 env 通道：父方开了 config astEdit 段才把开关与上限注给孩子的环境；
// 没开就把继承来的开关擦掉（与黑板 env 同一套 G5 口径）。
import assert from "node:assert/strict";
import { test } from "node:test";

import { AST_EDIT_ENV } from "../src/ast-edit/tool.ts";
import { childEnvFor } from "../src/core/engine.ts";

test("引擎：childEnvFor——开了 astEdit 注入 JSON（上限随孩子），没开擦掉继承来的", () => {
  const inherited = { [AST_EDIT_ENV]: '{"maxFiles":1,"maxCharsPerFile":1}' };
  const cleared = childEnvFor(inherited, "t-no-ast");
  assert.equal(AST_EDIT_ENV in cleared, false, "没开就擦掉继承来的开关");

  const enabled = childEnvFor(inherited, "t-ast", undefined, undefined, {
    maxFiles: 200,
    maxCharsPerFile: 4096,
  });
  assert.equal(
    enabled[AST_EDIT_ENV],
    JSON.stringify({ maxFiles: 200, maxCharsPerFile: 4096 }),
    "开关与上限一起走 env 通道",
  );
  assert.equal(enabled.PI_DISPATCH_DEPTH, "1");
  assert.equal(enabled.PI_DISPATCH_TASK_ID, "t-ast");
});
