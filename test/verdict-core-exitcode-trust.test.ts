// #8：在线（delivery 快照）与离线（事件流）同一份证据必须同判词。
//
// 审阅项：在线路径曾给「outcome === "ok" 且**没有退出码**」的收据补 exitCode:0，
// 于是「声称 exitCode:0」能被一条没码的观测兑现；离线口径（normalize-pi.ts 只抄真实码）
// 不补 ⇒ 同一份证据在线 verified、离线 unverified。
//
// 口径（src/audit/types.ts）：没有退出码的收据 trusted:false —— 证明不了「跑通」，
// 只证明得了「跑过」。
import assert from "node:assert/strict";
import { test } from "node:test";

import { audit, claimsOfReport } from "../src/audit/index.ts";
import type { SessionEvent } from "../src/audit/types.ts";
import { deliverableOf, receiptsOf } from "../src/audit/verdict-core.ts";
import type { ChildDelivery, ChildReport } from "../src/core/delivery-types.ts";

/** ≥40 字、有信号词、无实体 ⇒ 不触发空转判据（判词差异只可能来自收据）。 */
const SOLID_ASSESSMENT =
  "已复核风险与局限：测试全绿、构建通过、变更面很小，没有遗留问题与坑，可以放心合并。";

const report = (over: Partial<ChildReport> = {}): ChildReport => ({
  summary: "做完了",
  why: "因为任务要求",
  assessment: SOLID_ASSESSMENT,
  ...over,
});

/** delivery → 离线事件（与 normalize-pi.ts 同口径：只抄真实退出码，没有就不给）。 */
function eventsOf(d: ChildDelivery): SessionEvent[] {
  const outcomes = new Map((d.commandOutcomes ?? []).map((o) => [o.command, o]));
  const events: SessionEvent[] = [];
  for (const command of d.commands ?? []) {
    const exitCode = outcomes.get(command)?.exitCode;
    events.push({
      kind: "tool",
      name: "bash",
      input: { command },
      ...(typeof exitCode === "number" ? { exitCode } : {}),
    } as SessionEvent);
  }
  return events;
}

/** 「跑通但没码」的观测：outcome=ok，**没有** exitCode。 */
const OK_WITHOUT_CODE: ChildDelivery = {
  tools: {},
  paths: [],
  commands: ["pnpm test"],
  errors: 0,
  textChars: 10,
  commandOutcomes: [{ command: "pnpm test", outcome: "ok" }],
};

test("#8：没有退出码的收据不补 0（在线不替「跑通但没码」编造 exitCode:0）", () => {
  const receipts = receiptsOf(OK_WITHOUT_CODE);
  assert.equal(receipts.commands.length, 1);
  assert.equal(receipts.commands[0]!.exitCode, undefined, "没码就不给码");
  assert.equal(receipts.commands[0]!.trusted, false, "没码的收据不可信（types.ts 口径）");
});

test("#8：同一份证据在线/离线同判词（ok 但没有退出码）", () => {
  const r = report({ verified: [{ command: "pnpm test", exitCode: 0 }] });
  const online = deliverableOf({ report: r, delivery: OK_WITHOUT_CODE });
  const offline = audit(eventsOf(OK_WITHOUT_CODE), r.summary, {
    claims: claimsOfReport(r) ?? undefined,
  });
  assert.equal(
    online,
    offline.deliverable,
    `同证据两个面必须同答案：core=${online} audit=${offline.deliverable}`,
  );
  assert.equal(online, "unverified", "没有退出码 ⇒ 证明不了「跑通」");
});
