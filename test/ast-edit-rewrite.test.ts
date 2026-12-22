// ast_edit 的纯函数重写核心：元变量替换、删除、重叠拒、no-match、pattern-invalid、
// parse-error 验红闸、identity 也计数。
import assert from "node:assert/strict";
import { test } from "node:test";

import { Lang, parse } from "@ast-grep/napi";

import { fillMetavars, patternIsValid, rewriteText } from "../src/ast-edit/rewrite.ts";

test("rewrite：元变量用命中节点文本代入（JS API 不自动替换）", () => {
  const result = rewriteText(Lang.TypeScript, "function foo(a) {\n  return a + 1;\n}\n", [
    { pat: "function $F($P) { return $X; }", out: "const $F = ($P) => $X;" },
  ]);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.text, "const foo = (a) => a + 1;\n");
    assert.equal(result.replaced, 1);
  }
});

test("rewrite：同一 pattern 多处命中都改，replaced 按命中数计", () => {
  const input = "const a = 1;\nconst b = 2;\n";
  const result = rewriteText(Lang.TypeScript, input, [
    { pat: "const $A = $B;", out: "let $A = $B;" },
  ]);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.text, "let a = 1;\nlet b = 2;\n");
    assert.equal(result.replaced, 2);
  }
});

test("rewrite：out 为空串表示删除节点", () => {
  const result = rewriteText(Lang.TypeScript, "keep();\nconsole.log(1);\nkeep();\n", [
    { pat: "console.log($A);", out: "" },
  ]);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.text, "keep();\n\nkeep();\n");
    assert.equal(result.replaced, 1);
  }
});

test("rewrite：重叠编辑区间直接拒（ambiguous）", () => {
  const result = rewriteText(Lang.TypeScript, "const x = a + b + c;\n", [
    { pat: "$A + $B", out: "add($A, $B)" },
  ]);
  assert.deepEqual(result.ok ? "ok" : result.reason, "ambiguous");
  if (!result.ok) assert.match(result.detail, /相交/);
});

test("rewrite：相邻（区间相切）的命中不算重叠，照常提交", () => {
  const result = rewriteText(Lang.TypeScript, "console.log(1);console.log(2);", [
    { pat: "console.log($A);", out: "log($A);" },
  ]);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.text, "log(1);log(2);");
    assert.equal(result.replaced, 2);
  }
  // 两个 op 命中的顺序跟源码顺序相反时，相邻区间仍不算重叠
  const reversed = rewriteText(Lang.TypeScript, "foo(1);bar(2);", [
    { pat: "bar($A);", out: "b($A);" },
    { pat: "foo($A);", out: "a($A);" },
  ]);
  assert.equal(reversed.ok, true);
  if (reversed.ok) {
    assert.equal(reversed.text, "a(1);b(2);");
    assert.equal(reversed.replaced, 2);
  }
});

test("rewrite：pattern 没有命中 ⇒ no-match", () => {
  const result = rewriteText(Lang.TypeScript, "function f() {}\n", [
    { pat: "const $A = $B", out: "let $A = $B" },
  ]);
  assert.deepEqual(result.ok ? "ok" : result.reason, "no-match");
});

test("rewrite：pattern 编译失败 ⇒ pattern-invalid（不是静默零命中）", () => {
  const result = rewriteText(Lang.TypeScript, "const x = 1;\n", [{ pat: "function (", out: "x" }]);
  assert.deepEqual(result.ok ? "ok" : result.reason, "pattern-invalid");
  assert.equal(patternIsValid(Lang.TypeScript, "function ("), false);
  assert.equal(patternIsValid(Lang.TypeScript, "const $A = $B"), true);
  assert.equal(patternIsValid(Lang.TypeScript, "   "), false);
  // 未知语言让 parse 抛错 ⇒ 当编译不出来，不许当合法
  assert.equal(patternIsValid("NotALang" as Lang, "const x = 1"), false);
});

test("rewrite：输出重新 parse 出 ERROR ⇒ parse-error 拒绝", () => {
  const result = rewriteText(Lang.TypeScript, "const x = 1;\n", [
    { pat: "const $A = $B", out: "const $A = ;" },
  ]);
  assert.deepEqual(result.ok ? "ok" : result.reason, "parse-error");
});

test("rewrite：identity 改写也计入 replaced（不静默跳过）", () => {
  const result = rewriteText(Lang.TypeScript, "const x = 1;\n", [
    { pat: "const $A = $B;", out: "const $A = $B;" },
  ]);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.text, "const x = 1;\n");
    assert.equal(result.replaced, 1);
  }
});

test("rewrite：fillMetavars 截不到的元变量当空串；没给 ops ⇒ no-match", () => {
  const node = parse(Lang.TypeScript, "const x = 1;").root().findAll("const $A = $B;")[0];
  assert.ok(node);
  assert.equal(fillMetavars(node, "$A=$B/$MISSING"), "x=1/");
  const none = rewriteText(Lang.TypeScript, "const x = 1;\n", []);
  assert.deepEqual(none.ok ? "ok" : none.reason, "no-match");
});
