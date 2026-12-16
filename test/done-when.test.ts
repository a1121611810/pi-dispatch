// doneWhen 运行期纯模块的单元测试。
//
// 等价变异（mutator 杀不掉，且不该杀）：
//   src/core/done-when.ts verifyChecks 的 `doneWhen ?? []` → `||`：doneWhen 为数组或
//   undefined，空数组也是真值，两种写法在可达输入上恒同值。
//   同文件的 `item.verify.expectExit ?? 0` → `||`：合法 expectExit 是 0..255 的整数，
//   0 ?? 0 与 0 || 0 都是 0，非零值两向都保留。
//   同文件的 `(outcomes ?? []).some` → `(outcomes || []).some`：同第一类，数组或 undefined。
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildUserMessage } from "../src/core/child-contract.ts";
import {
  cloneDoneWhen,
  renderDoneWhenLine,
  unmetVerifyChecks,
  validateDoneWhen,
  verifyChecks,
} from "../src/core/done-when.ts";
import { defaultGates, doneWhenGate } from "../src/core/gates.ts";
import type { DispatchInput, DoneWhenEntry, DoneWhenItem } from "../src/core/task-types.ts";

const gateInput = (doneWhen: unknown): DispatchInput =>
  ({ task: "干活", doneWhen }) as DispatchInput;

test("doneWhenGate：非法形状拒单，旧字符串与结构化合法形状放行", () => {
  const valid: unknown[] = [
    undefined,
    [],
    ["pnpm test 通过", "改动已提交"],
    [{ id: "s1", text: "单测通过" }],
    [{ id: "a", text: "b", verify: { command: "c" } }],
    [{ id: "s1", text: "单测通过", verify: { command: "pnpm test" } }],
    [{ id: "s1", text: "允许退出码 2", verify: { command: "pnpm lint", expectExit: 2 } }],
    [{ id: "s1", text: "允许退出码 255", verify: { command: "pnpm test", expectExit: 255 } }],
    ["旧字符串", { id: "s1", text: "结构化", verify: { command: "pnpm test", expectExit: 0 } }],
  ];
  for (const value of valid) {
    assert.equal(validateDoneWhen(value), null, `应放行：${JSON.stringify(value)}`);
    assert.equal(doneWhenGate(gateInput(value)), null);
  }

  const invalid: unknown[] = [
    "pnpm test 通过",
    null,
    42,
    [42],
    [null],
    [{}],
    [{ id: "", text: "通过" }],
    [{ id: "s1", text: "   " }],
    [{ id: "s1", text: "通过", verify: null }],
    [{ id: "s1", text: "通过", verify: "pnpm test" }],
    [{ id: "s1", text: "通过", verify: {} }],
    [{ id: "s1", text: "通过", verify: { command: "" } }],
    [{ id: "s1", text: "通过", verify: { command: "pnpm test", expectExit: "0" } }],
    [{ id: "s1", text: "通过", verify: { command: "pnpm test", expectExit: 1.5 } }],
    [{ id: "s1", text: "通过", verify: { command: "pnpm test", expectExit: -1 } }],
    [{ id: "s1", text: "通过", verify: { command: "pnpm test", expectExit: 256 } }],
  ];
  for (const value of invalid) {
    const message = validateDoneWhen(value);
    assert.ok(message !== null, `应拒绝：${JSON.stringify(value)}`);
    const rejected = doneWhenGate(gateInput(value));
    assert.ok(rejected !== null, `闸应拒绝：${JSON.stringify(value)}`);
    assert.equal(rejected.status, "rejected");
  }
  const gates = defaultGates({ isEnding: () => false, depth: () => 0, maxDepth: 3 });
  assert.ok(gates.includes(doneWhenGate), "doneWhenGate 在默认安检链里");
});

test("doneWhen 渲染：旧字符串逐字节不变，结构化条目带 id/text/verify/期望退出码", () => {
  assert.equal(renderDoneWhenLine("旧写法"), "旧写法");
  assert.equal(renderDoneWhenLine({ id: "s1", text: "单测通过" }), "[s1] 单测通过");
  assert.equal(renderDoneWhenLine(null), "null", "非对象畸形条目退回字符串展示");
  assert.equal(renderDoneWhenLine(42), "42");
  assert.equal(
    renderDoneWhenLine({ id: 1, text: "x" }),
    "[object Object]",
    "id/text 非字符串的畸形条目不按结构化渲染",
  );
  assert.equal(renderDoneWhenLine({ id: "s1", text: 2 }), "[object Object]");

  const withVerify = renderDoneWhenLine({
    id: "s1",
    text: "单测通过",
    verify: { command: "pnpm test" },
  });
  for (const piece of ["s1", "单测通过", "pnpm test", "期望退出码 0"]) {
    assert.ok(withVerify.includes(piece), `渲染应含 ${piece}`);
  }
  const custom = renderDoneWhenLine({
    id: "s2",
    text: "lint 允许告警",
    verify: { command: "pnpm lint", expectExit: 2 },
  });
  assert.ok(custom.includes("pnpm lint"));
  assert.ok(custom.includes("期望退出码 2"));

  assert.equal(
    buildUserMessage({ task: "t", doneWhen: ["a", "b"] }),
    "t\n\n<pi-dispatch-done-when>\n- a\n- b\n</pi-dispatch-done-when>",
    "旧字符串格式的 user message 与基线逐字节相同",
  );
  const message = buildUserMessage({
    task: "任务",
    doneWhen: [
      "旧<a>",
      {
        id: "s1",
        text: "测试<通过>",
        verify: { command: "pnpm test", expectExit: 0 },
      },
      { id: "s2", text: "lint", verify: { command: "pnpm lint", expectExit: 2 } },
    ],
  });
  assert.ok(
    message.includes(
      [
        "<pi-dispatch-done-when>",
        "- 旧&lt;a&gt;",
        "- [s1] 测试&lt;通过&gt;（验证命令：pnpm test，期望退出码 0）",
        "- [s2] lint（验证命令：pnpm lint，期望退出码 2）",
        "</pi-dispatch-done-when>",
      ].join("\n"),
    ),
    "结构化条目写进 doneWhen 块并做 XML 转义",
  );
});

test("verify：只认工具收据 command 精确匹配且真实退出码等于 expectExit（默认 0）", () => {
  const doneWhen = [
    "旧字符串不算 verify",
    { id: "tests", text: "单测", verify: { command: "pnpm test" } },
    { id: "lint", text: "lint 允许 2", verify: { command: "pnpm lint", expectExit: 2 } },
    { id: "plain", text: "无 verify" },
  ] satisfies DoneWhenItem[];

  assert.deepEqual(
    verifyChecks(["legacy"], [{ command: "legacy", exitCode: 0, outcome: "ok" }]),
    [],
    "旧字符串格式不产生 verify 对质",
  );
  assert.deepEqual(verifyChecks(undefined, []), []);
  assert.deepEqual(verifyChecks([{ id: "plain", text: "无 verify" }], []), []);
  assert.deepEqual(
    unmetVerifyChecks([{ id: "plain", text: "无 verify" }], []),
    [],
    "无 verify 时 strictAudit 行为不变",
  );

  let checks = verifyChecks(doneWhen, undefined);
  assert.equal(checks.length, 2);
  assert.equal(checks[0]!.expectExit, 0, "expectExit 缺省为 0");
  assert.equal(checks[1]!.expectExit, 2, "自定义 expectExit 保留");
  assert.deepEqual(
    checks.map((check) => check.matched),
    [false, false],
    "收据缺失不算命中",
  );
  assert.equal(unmetVerifyChecks(doneWhen, undefined).length, 2);

  checks = verifyChecks(doneWhen, [{ command: "pnpm test", outcome: "unknown" }]);
  assert.equal(checks[0]!.matched, false, "没有真实退出码不算命中");

  checks = verifyChecks(doneWhen, [
    { command: "pnpm test", exitCode: 1, outcome: "failed" },
    { command: "pnpm lint", exitCode: 0, outcome: "ok" },
  ]);
  assert.deepEqual(
    checks.map((check) => check.matched),
    [false, false],
    "退出码不符不算命中（默认 0 对 1，自定义 2 对 0）",
  );

  checks = verifyChecks(doneWhen, [
    { command: "pnpm test --watch", exitCode: 0, outcome: "ok" },
    { command: "pnpm lint ", exitCode: 2, outcome: "failed" },
  ]);
  assert.deepEqual(
    checks.map((check) => check.matched),
    [false, false],
    "command 必须精确相等",
  );

  checks = verifyChecks(doneWhen, [
    { command: "pnpm test", exitCode: 0, outcome: "ok" },
    { command: "pnpm lint", exitCode: 2, outcome: "failed" },
  ]);
  assert.deepEqual(checks, [
    { id: "tests", text: "单测", command: "pnpm test", expectExit: 0, matched: true },
    { id: "lint", text: "lint 允许 2", command: "pnpm lint", expectExit: 2, matched: true },
  ]);
  assert.deepEqual(
    unmetVerifyChecks(doneWhen, [
      { command: "pnpm test", exitCode: 0, outcome: "ok" },
      { command: "pnpm lint", exitCode: 2, outcome: "failed" },
    ]),
    [],
  );

  const partial = verifyChecks(doneWhen, [{ command: "pnpm test", exitCode: 0, outcome: "ok" }]);
  assert.deepEqual(
    partial.map((check) => check.matched),
    [true, false],
    "多条 verify 只命中一条时未命中仍保留",
  );

  const repeated = verifyChecks(doneWhen, [
    { command: "pnpm test", exitCode: 0, outcome: "ok" },
    { command: "pnpm lint", exitCode: 0, outcome: "ok" },
    { command: "pnpm lint", exitCode: 2, outcome: "failed" },
  ]);
  assert.deepEqual(
    repeated.map((check) => check.matched),
    [true, true],
    "同一命令多次收据中有一条相符即算命中",
  );
});

test("cloneDoneWhen：受理时深拷贝，调用方后续改对象不影响已受理条目", () => {
  const original: DoneWhenItem[] = [
    "旧字符串",
    { id: "a", text: "测试", verify: { command: "pnpm test" } },
    { id: "b", text: "lint", verify: { command: "pnpm lint", expectExit: 2 } },
  ];
  const copy = cloneDoneWhen(original);
  assert.deepEqual(copy, original);
  const entry = original[2] as DoneWhenEntry;
  entry.verify!.expectExit = 9;
  entry.text = "改过";
  assert.equal((copy[2] as DoneWhenEntry).verify?.expectExit, 2);
  assert.equal((copy[2] as DoneWhenEntry).text, "lint");
  const noExit = cloneDoneWhen([
    { id: "c", text: "缺省", verify: { command: "pnpm test" } },
  ]) as DoneWhenEntry[];
  assert.ok(noExit[0]!.verify && !("expectExit" in noExit[0]!.verify), "缺省 expectExit 不补键");
});
