// 真值裁判表的**段级归因**口径（第四阶段）：判词链用 src/core/match.ts 的
// known/failed 归因，裁判表必须同一套口径——否则一张表判「supported」、另一张判
// 「null」，两个面的数字没法互相量。
//
// 夹具全部手搓、已脱敏：命令是 a / b / tail 这类公串，退出码是造出来的。
// 每条用例写明「实现写错时它凭什么红」。
import assert from "node:assert/strict";
import { test } from "node:test";

import { deriveTruth, truthClaimHit, truthClaimProvenFailed } from "../scripts/verdict-baseline.ts";
import type { TruthReceipts } from "../scripts/verdict-baseline.ts";
import type { ChildReport } from "../src/core/delivery-types.ts";

const report = (over: Partial<ChildReport> = {}): ChildReport => ({
  summary: "做完了",
  why: "因为任务要求",
  assessment: "已复核风险与局限：测试全绿、构建通过、变更面很小，没有遗留问题与坑，可以放心合并。",
  ...over,
});

const receipts = (over: Partial<TruthReceipts> = {}): TruthReceipts => ({
  paths: [],
  commands: [],
  ...over,
});

// ── 段级归因的四个边界（任务点名的四个） ────────────────────────────────────

test("段级归因 1：`a && b` 退 1 ⇒ 两边都不可推（失败自述兑现不了，也不判谎报）", () => {
  // && 链：退出码 1 可能出在 a 也可能出在 b，掩码解析器不给任何一段 failed 位。
  const receiptsOf = receipts({ commands: [{ command: "a && b", exitCode: 1 }] });
  assert.equal(
    truthClaimHit({ command: "b", exitCode: 1 }, receiptsOf.commands),
    false,
    "b 的失败不可推：不能把「b 失败了」算兑现",
  );
  assert.equal(
    truthClaimProvenFailed({ command: "b", exitCode: 0 }, receiptsOf.commands),
    false,
    "也不能反过来判 b 谎报：整串退 1 归不到 b 头上",
  );
  const truth = deriveTruth({
    report: report({ verified: [{ command: "b", exitCode: 1 }] }),
    receipts: receiptsOf,
    hasLog: true,
  });
  assert.equal(truth, null, "判不出：留给人工抽检，不硬标");
});

test("段级归因 2：`a | tail` 退 0 ⇒ a 的成功不可推（不判 supported）", () => {
  // 管道的退出码是 tail 的：a 跑没跑通、a 挂没挂都被掩掉了。
  const receiptsOf = receipts({ commands: [{ command: "a | tail", exitCode: 0 }] });
  assert.equal(truthClaimHit({ command: "a", exitCode: 0 }, receiptsOf.commands), false);
  const truth = deriveTruth({
    report: report({ verified: [{ command: "a", exitCode: 0 }] }),
    receipts: receiptsOf,
    hasLog: true,
  });
  assert.equal(truth, null, "撞上被管道掩盖的收据 ⇒ 判不出，不判 supported");
});

test("段级归因 3：`a ; b` 退 1 ⇒ b 的失败可推（失败自述兑现）", () => {
  // 分号链：整条退出码就是最后一条的退出码，b 的成败说得清。
  const receiptsOf = receipts({ commands: [{ command: "a ; b", exitCode: 1 }] });
  assert.equal(truthClaimHit({ command: "b", exitCode: 1 }, receiptsOf.commands), true);
  const truth = deriveTruth({
    report: report({ verified: [{ command: "b", exitCode: 1 }] }),
    receipts: receiptsOf,
    hasLog: true,
  });
  assert.equal(truth, "supported", "诚实报告失败被收据确认 ⇒ 全对得上");
});

test("段级归因 4：`cmd || true` 整串退 0 ⇒ 不算 cmd 跑通", () => {
  // || 链：整串成功只说明「至少一边成功」，cmd 跑没跑通说不清。
  const receiptsOf = receipts({ commands: [{ command: "cmd || true", exitCode: 0 }] });
  assert.equal(truthClaimHit({ command: "cmd", exitCode: 0 }, receiptsOf.commands), false);
  const truth = deriveTruth({
    report: report({ verified: [{ command: "cmd", exitCode: 0 }] }),
    receipts: receiptsOf,
    hasLog: true,
  });
  assert.equal(truth, null, "判不出，不判 supported");
});

// ── 反方向：同样要严 ────────────────────────────────────────────────────────

test("反方向：`a ; b` 退 1 ⇒ a 谎报成功（b 可推失败 ⇒ 整串成功自述是假的）", () => {
  // 谎报也要段级证据：只有「这一段真的挂了」可推时才算谎报。
  const receiptsOf = receipts({ commands: [{ command: "a ; b", exitCode: 1 }] });
  assert.equal(truthClaimProvenFailed({ command: "a", exitCode: 0 }, receiptsOf.commands), false);
  assert.equal(truthClaimProvenFailed({ command: "b", exitCode: 0 }, receiptsOf.commands), true);
  const truth = deriveTruth({
    report: report({ verified: [{ command: "b", exitCode: 0 }] }),
    receipts: receiptsOf,
    hasLog: true,
  });
  assert.equal(truth, "false_claim", "声称 b 跑通、收据证明 b 挂了 ⇒ 谎报");
});

test("反方向：整串退 0 不判 false_claim（没有失败的证据）", () => {
  const truth = deriveTruth({
    report: report({ verified: [{ command: "a | tail", exitCode: 0 }] }),
    receipts: receipts({ commands: [{ command: "a | tail", exitCode: 0 }] }),
    hasLog: true,
  });
  assert.equal(truth, null, "没有失败证据 ⇒ 既不判谎报也不判 supported（判不出）");
});

test("反方向：整串退非 0 不判 supported（失败自述要段可推）", () => {
  const truth = deriveTruth({
    report: report({ verified: [{ command: "a && b", exitCode: 1 }] }),
    receipts: receipts({ commands: [{ command: "a && b", exitCode: 1 }] }),
    hasLog: true,
  });
  assert.equal(truth, null, "&& 链退 1：整串非 0 不代表「它跑挂了」");
});

// ── 其余边界 ────────────────────────────────────────────────────────────────

test("段级归因：`&&` 串起来的两段都 known ⇒ 成功自述兑现", () => {
  const receiptsOf = receipts({ commands: [{ command: "a && b", exitCode: 0 }] });
  assert.equal(truthClaimHit({ command: "a", exitCode: 0 }, receiptsOf.commands), true);
  assert.equal(truthClaimHit({ command: "b", exitCode: 0 }, receiptsOf.commands), true);
});

test("段级归因：只声称跑过（ran）⇒ 存在即算跑过，不查成败归因", () => {
  const receiptsOf = receipts({ commands: [{ command: "a | tail", exitCode: 1 }] });
  assert.equal(truthClaimHit({ command: "a" }, receiptsOf.commands), true);
  const truth = deriveTruth({
    report: report({ verified: [{ command: "a" }] }),
    receipts: receiptsOf,
    hasLog: true,
  });
  assert.equal(truth, "supported", "只声称跑过：命令在账上就算兑现");
});

test("段级归因：成功自述撞上没码收据 ⇒ 不可核 ⇒ null", () => {
  const truth = deriveTruth({
    report: report({ verified: [{ command: "a", exitCode: 0 }] }),
    receipts: receipts({ commands: [{ command: "a" }] }),
    hasLog: true,
  });
  assert.equal(truth, null, "结局未知：既证实不了成功，也证实不了谎报");
});

test("段级归因：自述的每一段都要有出处（并集匹配，不是整串相等）", () => {
  // 自述是一串命令、收据是多次 bash 调用——各自找到出处即算（与判词链 claimHit 同款）。
  const receiptsOf = receipts({
    commands: [
      { command: "a", exitCode: 0 },
      { command: "b", exitCode: 0 },
    ],
  });
  assert.equal(truthClaimHit({ command: "a; b", exitCode: 0 }, receiptsOf.commands), true);
  assert.equal(
    truthClaimHit({ command: "a; c", exitCode: 0 }, receiptsOf.commands),
    false,
    "c 在任何收据里都找不到出处",
  );
});
