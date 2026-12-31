// 等价变异说明：纯字符串裁剪的上界分支由 160/150 边界用例与 7 项全量文案共同钉住。
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  FREEHAND_THINKING_EFFORT,
  SKIPPED_PARAM_ORDER,
  collectSkippedParams,
  formatBackendToolLine,
  formatFallbackYellowText,
  formatSkippedToolNote,
  formatSkippedYellowText,
  freehandEffortOf,
  hasPiModelThinkingSuffix,
} from "../src/core/freehand-skip.ts";
import type { DispatchInput } from "../src/core/task-types.ts";

const ALL_SEVEN_PLUS_AUDIT: DispatchInput & { auditOnComplete?: boolean } = {
  task: "干活",
  readOnly: "strict",
  projectContext: "none",
  allowScripts: true,
  blackboard: true,
  usageBudget: { maxUsd: 3, maxTokens: 1000 },
  auditOnComplete: true,
  thinkingLevel: "minimal",
  model: "provider/model:high",
};

test("collectSkippedParams：8 条规则全触发时按固定规范顺序输出且彻底净化输入", () => {
  const plan = collectSkippedParams(ALL_SEVEN_PLUS_AUDIT);
  assert.equal(SKIPPED_PARAM_ORDER.length, 7);
  assert.deepEqual(SKIPPED_PARAM_ORDER, [
    "readOnly",
    "projectContext",
    "allowScripts",
    "blackboard",
    "usageBudget",
    "thinkingLevel",
    "model",
  ]);
  assert.deepEqual(plan.skipped, [...SKIPPED_PARAM_ORDER]);
  assert.equal(plan.skipped.includes("auditOnComplete" as never), false);
  assert.deepEqual(plan.freehandInput, {
    task: "干活",
    projectContext: "auto",
    allowScripts: false,
    auditOnComplete: true,
  });
  assert.equal(plan.freehandInput.auditOnComplete, true);
  assert.equal(plan.freehandEffort, undefined);
  for (const key of ["readOnly", "blackboard", "usageBudget", "model", "thinkingLevel"]) {
    assert.equal(key in plan.freehandInput, false, `${key} 键必须不存在`);
  }
});

test("collectSkippedParams：与输入对象键顺序无关、不触发项保持原样且不跳", () => {
  const reversed = Object.fromEntries(
    Object.entries(ALL_SEVEN_PLUS_AUDIT).reverse(),
  ) as typeof ALL_SEVEN_PLUS_AUDIT;
  assert.deepEqual(collectSkippedParams(reversed).skipped, [...SKIPPED_PARAM_ORDER]);

  const clean: DispatchInput = {
    task: "正常活",
    readOnly: "lenient",
    projectContext: "auto",
    allowScripts: false,
    blackboard: false,
    playbook: true,
    thinkingLevel: "high",
    model: "provider/model",
  };
  const plan = collectSkippedParams(clean);
  assert.deepEqual(plan.skipped, []);
  assert.deepEqual(plan.freehandInput, clean);
  assert.equal(plan.freehandEffort, "high");
  assert.equal(collectSkippedParams({ task: "x", usageBudget: {} }).skipped.length, 0);
  assert.equal(
    collectSkippedParams({ task: "x", usageBudget: { hardFactor: 1.5 } }).skipped.length,
    0,
    "无上限的畸形预算不进入跳过规则，交由 usageBudgetGate 拒单",
  );
});

test("collectSkippedParams：预算带 hardFactor 或 maxTokens 也整个跳过且不克隆残留", () => {
  for (const usageBudget of [{ maxTokens: 500 }, { maxUsd: 1 }, { hardFactor: 2, maxUsd: 5 }]) {
    const input: DispatchInput = { task: "预算活", usageBudget };
    const plan = collectSkippedParams(input);
    assert.deepEqual(plan.skipped, ["usageBudget"]);
    assert.equal("usageBudget" in plan.freehandInput, false);
    assert.equal("usageBudget" in input && input.usageBudget === usageBudget, true);
  }
});

test("collectSkippedParams：doneWhen / dependsOn 深克隆快照，预算未触发时不改入参", () => {
  const raw: DispatchInput = {
    task: "快照",
    doneWhen: [{ criterion: "c", verify: "true" }],
    dependsOn: ["a", "b"],
    usageBudget: { maxTokens: 10 },
  };
  const plan = collectSkippedParams(raw);
  assert.notEqual(plan.freehandInput.doneWhen, raw.doneWhen);
  assert.notEqual(plan.freehandInput.doneWhen?.[0], raw.doneWhen?.[0]);
  assert.notEqual(plan.freehandInput.dependsOn, raw.dependsOn);
  assert.deepEqual(raw.usageBudget, { maxTokens: 10 });
});

test("thinkingLevel：6 档精确映射与非法/ minimal 跳过", () => {
  assert.deepEqual(FREEHAND_THINKING_EFFORT, {
    off: "none",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  });
  for (const [level, effort] of Object.entries(FREEHAND_THINKING_EFFORT)) {
    assert.equal(freehandEffortOf(level), effort);
    const plan = collectSkippedParams({ task: "t", thinkingLevel: level });
    assert.deepEqual(plan.skipped, []);
    assert.equal(plan.freehandEffort, effort);
    assert.equal(plan.freehandInput.thinkingLevel, level);
  }
  for (const bad of ["minimal", "none", "HIGH", ""]) {
    assert.equal(freehandEffortOf(bad), undefined);
    const plan = collectSkippedParams({ task: "t", thinkingLevel: bad });
    assert.deepEqual(plan.skipped, ["thinkingLevel"]);
    assert.equal("thinkingLevel" in plan.freehandInput, false);
  }
  assert.equal(freehandEffortOf(undefined), undefined);
});

test("model：pi 档位后缀锚定末尾才跳过整个 model，普通 model 保留且不回落会话模型", () => {
  for (const suffix of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    const model = `p/m:${suffix}`;
    assert.equal(hasPiModelThinkingSuffix(model), true);
    const plan = collectSkippedParams({ task: "t", model });
    assert.deepEqual(plan.skipped, ["model"]);
    assert.equal(plan.freehandInput.model, undefined);
  }
  for (const ok of ["p/m", "p/m:highish", "p/m:HIGH", "p/m:high:foo"]) {
    const plan = collectSkippedParams({ task: "t", model: ok });
    assert.deepEqual(plan.skipped, [], ok);
    assert.equal(plan.freehandInput.model, ok);
  }
  assert.equal(hasPiModelThinkingSuffix(undefined), false);
});

test("formatSkippedYellowText：空串、单句无换行、≤160 字符，8 项全触发保留风险关键词", () => {
  assert.equal(formatSkippedYellowText([]), "");
  const all = formatSkippedYellowText([...SKIPPED_PARAM_ORDER].reverse());
  assert.equal(all.includes("\n"), false);
  assert.ok(all.length <= 160, `${all.length}: ${all}`);
  assert.ok(Buffer.byteLength(all, "utf8") > 0);
  assert.ok(all.includes("可写模式"), all);
  assert.ok(all.includes("无 token/USD 预算上限"), all);
  assert.ok(all.startsWith("Freehand 参数提示："));
  assert.ok(all.endsWith("任务仍派给 Freehand"));

  for (const subset of [
    ["readOnly"],
    ["usageBudget"],
    ["readOnly", "usageBudget"],
    [
      "readOnly",
      ...SKIPPED_PARAM_ORDER.filter((n) => n !== "readOnly" && n !== "usageBudget"),
      "usageBudget",
    ],
  ]) {
    const text = formatSkippedYellowText(subset);
    assert.ok(text.length <= 160);
    if (subset.includes("readOnly")) assert.ok(text.includes("可写模式"));
    if (subset.includes("usageBudget")) assert.ok(text.includes("无 token/USD 预算上限"));
  }
  const dedup = formatSkippedYellowText(["model", "readOnly", "model"]);
  assert.equal(dedup.split("readOnly").length - 1, 1);
  assert.ok(dedup.indexOf("readOnly") < dedup.indexOf("model"));
});

test("formatSkippedToolNote 与 formatBackendToolLine 同源且简短，pi 默认返回 undefined", () => {
  assert.equal(formatSkippedToolNote([]), "");
  const note = formatSkippedToolNote(["usageBudget", "readOnly"]);
  assert.ok(note.length <= 150);
  assert.ok(note.includes("可写模式") && note.includes("无 token/USD 预算上限"));
  assert.ok(formatBackendToolLine({ backend: "pi" }) === undefined);
  assert.equal(formatBackendToolLine({ backend: "freehand" }), "后端：freehand（beta）");
  const skipLine = formatBackendToolLine({ backend: "freehand", skippedParams: ["readOnly"] });
  assert.ok(skipLine?.includes("readOnly") && skipLine.includes("不保证只读"));
  const fb = formatBackendToolLine({ backend: "pi", fallbackReason: "P2\n坏了" });
  assert.ok(fb?.includes("后端：pi") && !fb.includes("\n") && fb.includes("原参数"));
});

test("formatFallbackYellowText：单行 ≤160 字符且保留原参数说明，长原因压缩", () => {
  const text = formatFallbackYellowText(`${"x".repeat(300)}\n第二行`);
  assert.ok(text.length <= 160, String(text.length));
  assert.equal(text.includes("\n"), false);
  assert.ok(text.startsWith("Freehand 本体异常（"));
  assert.ok(text.endsWith("），已自动降级 pi 并保留原参数"));
  assert.ok(formatFallbackYellowText("").includes("预检异常"));
});

test("黄字精确文案：单批/多批前缀、compact 边界 160、full 边界 160 全部逐字符相等", () => {
  assert.equal(
    formatSkippedYellowText(["model", "readOnly"]),
    "Freehand 参数提示：已跳过 readOnly(strict 只读被跳过，将以可写模式运行)、model(带 pi 档位后缀被跳过，用 Freehand 默认模型)；任务仍派给 Freehand",
  );
  assert.equal(
    formatSkippedYellowText(["readOnly", "model"], { batchCount: 2 }),
    "Freehand 参数提示：本批共 2 单均跳过 readOnly(strict 只读被跳过，将以可写模式运行)、model(带 pi 档位后缀被跳过，用 Freehand 默认模型)；任务仍派给 Freehand",
  );
  assert.equal(
    formatSkippedYellowText(["model"], { batchCount: 1 }),
    "Freehand 参数提示：已跳过 model(带 pi 档位后缀被跳过，用 Freehand 默认模型)；任务仍派给 Freehand",
  );
  assert.equal(
    formatSkippedYellowText(["model"], { batchCount: 0 }),
    "Freehand 参数提示：已跳过 model(带 pi 档位后缀被跳过，用 Freehand 默认模型)；任务仍派给 Freehand",
  );

  // full 恰好 160 字符时走 full（<= 边界）
  const fillerFull = "u".repeat(95);
  const expectedFull = `Freehand 参数提示：已跳过 readOnly(strict 只读被跳过，将以可写模式运行)、${fillerFull}；任务仍派给 Freehand`;
  assert.equal(expectedFull.length, 160);
  assert.equal(formatSkippedYellowText(["readOnly", fillerFull]), expectedFull);

  // compact 恰好 160 字符时走 compact（compactLine <= 边界），且 compact 用 readOnly 紧凑风险词
  const fillerCompact = "u".repeat(112);
  const expectedCompact = `Freehand 参数提示：已跳过 readOnly(可写模式)、${fillerCompact}；任务仍派给 Freehand`;
  assert.equal(expectedCompact.length, 160);
  assert.equal(formatSkippedYellowText(["readOnly", fillerCompact]), expectedCompact);

  // 7 项全触发走 compact，精确等于紧凑模板
  assert.equal(
    formatSkippedYellowText(SKIPPED_PARAM_ORDER),
    "Freehand 参数提示：已跳过 readOnly(可写模式)、projectContext、allowScripts、blackboard、usageBudget(无 token/USD 预算上限)、thinkingLevel、model；任务仍派给 Freehand",
  );
});

test("黄字折叠循环精确输出：从后往前丢非风险项、保留风险项、等N项计数与风险兜底逐字符相等", () => {
  assert.equal(
    formatSkippedYellowText(["readOnly", "model", "u".repeat(40), "v".repeat(45), "usageBudget"]),
    `Freehand 参数提示：已跳过 readOnly(可写模式)、usageBudget(无 token/USD 预算上限)、model、${"u".repeat(40)} 等1项；任务仍派给 Freehand`,
  );
  assert.equal(
    formatSkippedYellowText([
      "readOnly",
      "model",
      "u".repeat(40),
      "v".repeat(55),
      "w".repeat(60),
      "usageBudget",
    ]),
    `Freehand 参数提示：已跳过 readOnly(可写模式)、usageBudget(无 token/USD 预算上限)、model、${"u".repeat(40)} 等2项；任务仍派给 Freehand`,
  );
  // 非风险项全折仍装不下（多 unknown 超长名）→ 走到纯风险项候选
  const longs = ["a".repeat(200), "b".repeat(200), "c".repeat(200), "d".repeat(200)];
  const onlyRisks = formatSkippedYellowText(["readOnly", ...longs, "usageBudget"]);
  assert.equal(
    onlyRisks,
    "Freehand 参数提示：已跳过 readOnly(可写模式)、usageBudget(无 token/USD 预算上限) 等4项；任务仍派给 Freehand",
  );
  // 无风险项时全折叠也不剩风险项
  const noRiskOnly = formatSkippedYellowText(longs);
  assert.ok(noRiskOnly.startsWith("Freehand 参数提示："));
  assert.ok(noRiskOnly.length <= 160);
});

test("formatSkippedToolNote 逐字符精确：无风险/单风险/双风险、150 边界与超长回退、slice(0,150)", () => {
  assert.equal(
    formatSkippedToolNote(["readOnly"]),
    "已跳过参数：readOnly（Freehand 不支持；不保证只读（可写模式））",
  );
  assert.equal(formatSkippedToolNote(["model"]), "已跳过参数：model（Freehand 不支持）");
  assert.equal(
    formatSkippedToolNote(["usageBudget", "readOnly", "readOnly"]),
    "已跳过参数：readOnly、usageBudget（Freehand 不支持；不保证只读（可写模式）；无 token/USD 预算上限）",
  );
  // 未触发回退的原文长度恰好 150
  const name150 = "y".repeat(109);
  const exact150 = `已跳过参数：readOnly、${name150}（Freehand 不支持；不保证只读（可写模式））`;
  assert.equal(exact150.length, 150);
  assert.equal(formatSkippedToolNote([name150, "readOnly"]), exact150);

  const longUnknown = "x".repeat(160);
  assert.equal(
    formatSkippedToolNote([longUnknown, "readOnly"]),
    "已跳过 2 项参数（不保证只读（可写模式））",
  );
  assert.equal(
    formatSkippedToolNote([longUnknown]),
    `已跳过 1 项参数（${longUnknown}`.slice(0, 150),
  );
  // 不带风险词的超长回退触发 >150 且 slice 截断
  const twoLongs = formatSkippedToolNote(["a".repeat(80), "b".repeat(80)]);
  assert.equal(twoLongs, `已跳过 2 项参数（${"a".repeat(80)}、${"b".repeat(80)}`.slice(0, 150));
});

test("formatFallbackYellowText 逐字符边界：空串/纯空白/换行折叠/128 与 129 长度临界", () => {
  assert.equal(
    formatFallbackYellowText("  第一行\r\n第二行  "),
    "Freehand 本体异常（第一行 第二行），已自动降级 pi 并保留原参数",
  );
  assert.equal(
    formatFallbackYellowText("   "),
    "Freehand 本体异常（），已自动降级 pi 并保留原参数",
  );
  assert.equal(
    formatFallbackYellowText("x".repeat(128)),
    `Freehand 本体异常（${"x".repeat(128)}），已自动降级 pi 并保留原参数`,
  );
  assert.equal(
    formatFallbackYellowText("x".repeat(129)),
    `Freehand 本体异常（${"x".repeat(128)}…），已自动降级 pi 并保留原参数`,
  );
  assert.equal(formatFallbackYellowText("x".repeat(129)).length, 160);
});

test("formatBackendToolLine 逐字符精确：fallbackReason 空串/undefined/换行/超 60 字符裁剪", () => {
  assert.equal(
    formatBackendToolLine({ backend: "pi", requestedBackend: "freehand" }),
    "后端：pi（Freehand 本体异常自动降级：预检异常），原参数已保留执行",
  );
  assert.equal(
    formatBackendToolLine({ backend: "pi", fallbackReason: "" }),
    "后端：pi（Freehand 本体异常自动降级：），原参数已保留执行",
  );
  assert.equal(
    formatBackendToolLine({ backend: "pi", fallbackReason: "a\nb" }),
    "后端：pi（Freehand 本体异常自动降级：a b），原参数已保留执行",
  );
  const longReason = "r".repeat(70);
  assert.equal(
    formatBackendToolLine({ backend: "pi", fallbackReason: longReason }),
    `后端：pi（Freehand 本体异常自动降级：${"r".repeat(60)}），原参数已保留执行`,
  );
  assert.equal(
    formatBackendToolLine({ backend: "freehand", skippedParams: ["readOnly"] }),
    "后端：freehand（beta）；已跳过参数：readOnly（Freehand 不支持；不保证只读（可写模式））",
  );
});
