// 判词单一源（第二阶段合并）的行为契约。
// 核心断言只有一句话：同一份证据，core（deliverableOf）与 audit（audit()）给出同一个答案。
// 六条合并规则各自的边界在这里钉住；合并裁决的实测依据见
// docs/spec/verdict-single-source.md（基线对照表）。
import assert from "node:assert/strict";
import { test } from "node:test";

import { truthPathsOf } from "../scripts/verdict-baseline.ts";
import { audit, verdictOf, type CommandReceipt, type SessionEvent } from "../src/audit/index.ts";
import type { ExtractedClaims } from "../src/audit/index.ts";
import { collectReceipts } from "../src/audit/index.ts";
import { deliverableFactsOf, receiptsOf } from "../src/audit/verdict-core.ts";
import { deliverableNotesOf, deliverableOf } from "../src/audit/verdict-core.ts";
import { NO_AUDITABLE_SURFACE_NOTE } from "../src/audit/verdict.ts";
import type { ChildDelivery, ChildReport, Deliverable } from "../src/core/delivery-types.ts";
import { parseChildStream } from "../src/host/pi-protocol.ts";

// ── 夹具原料 ────────────────────────────────────────────────────────────────

/** 扎实的 assessment：≥40 字、有信号词、无实体——不触发空转判据。 */
const SOLID_ASSESSMENT =
  "已复核风险与局限：测试全绿、构建通过、变更面很小，没有遗留问题与坑，可以放心合并。";

const report = (over: Partial<ChildReport> = {}): ChildReport => ({
  summary: "做完了",
  why: "因为任务要求",
  assessment: SOLID_ASSESSMENT,
  ...over,
});

/** core 侧的 delivery 快照。 */
const delivery = (over: Partial<ChildDelivery> = {}): ChildDelivery => ({
  tools: {},
  paths: [],
  commands: [],
  errors: 0,
  textChars: 100,
  ...over,
});

/** 与 delivery 证据等价的 audit 侧事件集。 */
function eventsOf(d: ChildDelivery): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (const path of d.paths ?? []) {
    events.push({ kind: "tool", name: "write", input: { path } });
  }
  const outcomes = new Map((d.commandOutcomes ?? []).map((o) => [o.command, o]));
  for (const command of d.commands ?? []) {
    const exitCode = outcomes.get(command)?.exitCode;
    events.push({
      kind: "tool",
      name: "bash",
      input: { command },
      ...(typeof exitCode === "number" ? { exitCode } : {}),
    });
  }
  return events;
}

/** 结构化报告 → audit 侧的三态自述（基线工具同款映射）。 */
function claimsOf(r: ChildReport | undefined): ExtractedClaims {
  return {
    paths: (r?.files_touched ?? []).map((p) => p.trim()).filter((p) => p.length > 0),
    commands: (r?.verified ?? [])
      .filter((c) => c.command.trim().length > 0)
      .map((c) => ({
        command: c.command,
        outcome: c.exitCode === undefined ? "ran" : c.exitCode === 0 ? "ok" : ("failed" as const),
      })),
    vagueBindings: [],
  };
}

/** 同一证据过两个入口：答案必须一致（真值子集 0 翻转的结构保证）。
 *  正文喂 summary——claims 是结构化的，正文只参与 hasBody/absent 判定。 */
function assertBothAgree(r: ChildReport | undefined, d: ChildDelivery): Deliverable {
  const core = deliverableOf({ report: r, delivery: d });
  const offline = audit(eventsOf(d), r?.summary ?? null, { claims: claimsOf(r) });
  assert.equal(offline.claimsSource, "structured");
  assert.equal(offline.confidence, "high");
  assert.equal(
    core,
    offline.deliverable,
    `同一证据两个面必须同答案：core=${core} audit=${offline.deliverable}`,
  );
  return core;
}

// ── 同证据同答案：五档 + 关键边界 ──────────────────────────────────────────

test("单一源：五档判词两个面一致", () => {
  assert.equal(assertBothAgree(undefined, delivery({ textChars: 0 })), "absent");
  assert.equal(
    deliverableOf({ report: undefined, delivery: delivery({ textChars: 5 }) }),
    "unverified",
    "有正文没报告：audit 侧没有等价输入（离线只有正文），core 单断言",
  );
  assert.equal(assertBothAgree(report(), delivery()), "unclaimed");
  assert.equal(
    assertBothAgree(report({ files_touched: ["a.ts"] }), delivery()),
    "unverified",
    "路径自述零命中",
  );
  assert.equal(
    assertBothAgree(report({ files_touched: ["a.ts", "b.ts"] }), delivery({ paths: ["a.ts"] })),
    "partial",
  );
  assert.equal(
    assertBothAgree(report({ files_touched: ["a.ts"] }), delivery({ paths: ["a.ts"] })),
    "verified",
  );
});

test("单一源：命令自述 + 退出码的兑现两个面一致", () => {
  assert.equal(
    assertBothAgree(
      report({ verified: [{ command: "pnpm test", exitCode: 0 }] }),
      delivery({
        commands: ["pnpm test"],
        commandOutcomes: [{ command: "pnpm test", exitCode: 0, outcome: "ok" }],
      }),
    ),
    "verified",
  );
  // 声称跑通、收据非零 ⇒ 命令维整维零命中 ⇒ unverified（合并裁决：按维从严，不给并集 partial）。
  assert.equal(
    assertBothAgree(
      report({
        files_touched: ["a.ts"],
        verified: [{ command: "pnpm test", exitCode: 0 }],
      }),
      delivery({
        paths: ["a.ts"],
        commands: ["pnpm test"],
        commandOutcomes: [{ command: "pnpm test", exitCode: 1, outcome: "failed" }],
      }),
    ),
    "unverified",
  );
  // 诚实负评：声称跑挂 + 非零收据 ⇒ verified（兑现的是失败）。
  assert.equal(
    assertBothAgree(
      report({ verified: [{ command: "pnpm test", exitCode: 1 }] }),
      delivery({
        commands: ["pnpm test"],
        commandOutcomes: [{ command: "pnpm test", exitCode: 1, outcome: "failed" }],
      }),
    ),
    "verified",
  );
});

test("单一源：stale 与截断两个面一致", () => {
  assert.equal(
    deliverableOf({ report: report(), delivery: delivery(), reportStale: true }),
    "unverified",
  );
  assert.equal(
    assertBothAgree(report({ files_touched: ["a.ts"] }), delivery({ pathsTruncated: true })),
    "unverified",
    "路径截断 + 自述 ⇒ 不盖章",
  );
  // 截断的那一维没有自述 ⇒ 不受影响。
  assert.equal(assertBothAgree(report(), delivery({ commandsTruncated: true })), "unclaimed");
});

test("单一源：assessment 空转按维一致", () => {
  // 空 assessment（<40 字）重算即空转：两个面都不得给 verified。
  assert.equal(
    deliverableOf({ report: report({ assessment: "" }), delivery: delivery() }),
    "unverified",
  );
  // 实体核对（规则 2）：自评引用的路径真实出现在收据里 ⇒ 不空转。
  assert.equal(
    deliverableOf({
      report: report({
        assessment:
          "`a.ts` 的回收路径在并发取消下会留下半写文件，`pnpm test` 覆盖了主流程但没有覆盖这个窗口，这是真实风险。",
      }),
      delivery: delivery({ paths: ["a.ts"] }),
    }),
    "unclaimed",
  );
});

// ── 规则 1：收据优先 + 低置信标注 ──────────────────────────────────────────

test("规则 1：结构化自述优先，散文兜底标低置信", () => {
  const events: SessionEvent[] = [
    { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 0 },
  ];
  const structured = audit(events, "正文与自述无关", {
    claims: { paths: [], commands: [{ command: "pnpm test", outcome: "ok" }], vagueBindings: [] },
  });
  assert.equal(structured.deliverable, "verified");
  assert.equal(structured.confidence, "high");
  assert.equal(structured.claimsSource, "structured");
  assert.ok(!structured.notes.some((line) => line.includes("低置信")));

  const prose = audit(events, "`pnpm test` 跑通了。");
  assert.equal(prose.confidence, "low");
  assert.equal(prose.claimsSource, "prose");
  assert.ok(prose.notes.some((line) => line.includes("低置信")));
});

// ── 规则 3：整串快路不挑分隔符（core 口径，实测定夺） ─────────────────────

test("规则 3：含分隔符的自述逐字命中走快路；逐段各找出处（并集）", async () => {
  const { claimHit } = await import("../src/audit/index.ts");
  // 整串快路：照实抄整串（含 `||`）就该认。
  assert.equal(
    claimHit({ command: "pnpm test || true", outcome: "ok" }, [
      { command: "pnpm test || true", exitCode: 0, trusted: true },
    ]),
    true,
  );
  // 并集：复合自述的每一段可以来自不同的 bash 调用。
  assert.equal(
    claimHit({ command: "ls && pnpm test && pnpm lint", outcome: "ran" }, [
      { command: "ls", exitCode: 0, trusted: true },
      { command: "pnpm test", exitCode: 0, trusted: true },
      { command: "pnpm lint", exitCode: 0, trusted: true },
    ] as CommandReceipt[]),
    true,
  );
});

// ── 规则 5：鲜算为准 —— deliverableOf 不读落账旗标 ───────────────────────

test("规则 5：deliverableFactsOf 从证据重算，落账旗标不进事实", () => {
  const d = delivery({ paths: ["a.ts"] });
  const facts = deliverableFactsOf({
    report: report({ files_touched: ["a.ts"] }),
    delivery: d,
    deliveryUnverified: true,
    assessmentVacuous: true,
    verifyUnverified: true,
  });
  assert.equal(facts.deliveryUnverified, false, "证据对得上：重算不亮旗");
  assert.equal(facts.assessmentVacuous, false, "扎实 assessment：重算不空转");
  assert.equal(facts.total, 1);
  assert.equal(facts.hits, 1);
});

// ── 旧快照回退：失败证据不丢（receiptsOf 的 legacy 语义） ──────────────────

test("旧快照（只有 failedCommands）按旧口径回退", () => {
  const legacy = receiptsOf({
    tools: {},
    paths: [],
    commands: ["pnpm test", "pnpm lint"],
    failedCommands: ["pnpm test"],
    errors: 1,
    textChars: 10,
  });
  assert.equal(legacy.commands[0]!.exitCode, 1, "失败名单 ⇒ 视作 exit 1");
  assert.equal(legacy.commands[1]!.exitCode, 0, "不在名单 ⇒ 视作 exit 0（旧口径「ok」）");
});

// ── 判词链的显式规则（对应文档里的裁决） ────────────────────────────────────

test("裁决：stale 严格先判（不再给 stale+partial 组合）", () => {
  const facts = deliverableFactsOf({
    report: report({ files_touched: ["a.ts", "b.ts"] }),
    delivery: delivery({ paths: ["a.ts"] }),
    reportStale: true,
  });
  assert.equal(verdictOf(facts), "unverified", "stale 一律 unverified，覆盖度救不回来");
});

test("裁决：截断严格先判（receiptGap 排在 partial 之前）", () => {
  const facts = deliverableFactsOf({
    report: report({ files_touched: ["a.ts", "b.ts"] }),
    delivery: delivery({ paths: ["a.ts", "x.ts"], pathsTruncated: true }),
  });
  assert.equal(verdictOf(facts), "unverified", "截断 + 有自述对不上 ⇒ 不盖章");
});

// ── 规则 4：重定向写盘证据三处同口径 ──────────────────────────────────────

test("规则 4：在线 / 离线 / 裁判表三处对重定向写盘证据给同一答案", () => {
  // 三处口径必须一致（Owner 裁决）：重定向算写盘证据，但须**整串退 0 且该段可归因**。
  //   在线 parseChildStream —— 派发链记路径收据；
  //   离线 collectReceipts   —— 审计链记路径收据；
  //   裁判表 truthPathsOf   —— 基线真值用的路径收据。
  // 三者共用 core/match.ts 的 attributableRedirectTargets，不是三份解析。
  const cases: Array<[string, number | undefined, string[]]> = [
    ["printf x > f.txt && wc -c f.txt", 0, ["f.txt"]],
    ["cat x | tee out.ts", 0, ["out.ts"]],
    ["printf x > f.txt || true", 0, []],
    ["printf x > f.txt ; echo done", 0, []],
    ["printf x > f.txt && false", 1, []],
    ["cat x | tee out.ts || true", 0, []],
    ["printf x > f.txt", undefined, []],
  ];
  for (const [command, exitCode, expected] of cases) {
    // 在线：pi 事件流 → delivery.paths
    const stream = [
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "rd1",
        toolName: "bash",
        args: { command },
      }),
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "rd1",
        toolName: "bash",
        result: exitCode === undefined ? {} : { structuredContent: { exit_code: exitCode } },
        isError: false,
      }),
    ].join("\n");
    const online = parseChildStream(stream).delivery.paths ?? [];
    assert.deepEqual(online, expected, `在线口径不符：${command}`);

    // 离线：同一条 bash 事件（退出码照抄）→ collectReceipts 的路径收据
    const offline = collectReceipts([
      {
        kind: "tool",
        name: "bash",
        input: { command },
        ...(exitCode === undefined ? {} : { exitCode }),
      },
    ]).receipts.paths;
    assert.deepEqual(offline, expected, `离线口径不符：${command}`);

    // 裁判表：真值收据的路径 = 在线解析出的 delivery.paths
    assert.deepEqual(truthPathsOf({ paths: online }), expected, `裁判表口径不符：${command}`);
  }
});

// ── 第七阶段：「无可核面」note（no auditable surface） ──────────────────────
//
// 这一笔任务压根没有可核对的东西——零自述、零路径收据、零命令收据。
// 它不是「没干成」（退出码那一轴说了算），也不是「说了但核不上」（unverified）。
// 父方看到 unverified / unclaimed 会误读成后者，所以判词链多记一条 note：
// **只加 note，不改判词**（五档判词与 CLI 退出码表都不动）。

test("无可核面：零自述 + 零收据 ⇒ 两个面都多一条 note（判词不动）", () => {
  const d = delivery({ textChars: 10 });
  const r = report();
  // 判词一档没动：仍然是 unclaimed（有报告、零自述）。
  assert.equal(deliverableOf({ report: r, delivery: d }), "unclaimed");
  assert.deepEqual(deliverableNotesOf({ report: r, delivery: d }), [NO_AUDITABLE_SURFACE_NOTE]);
  // 离线面同一份证据：同一条 note。
  const offline = audit(eventsOf(d), r.summary, { claims: claimsOf(r) });
  assert.equal(offline.deliverable, "unclaimed");
  assert.ok(offline.notes.includes(NO_AUDITABLE_SURFACE_NOTE), "离线面也要有这条 note");
});

test("无可核面：跑了只读命令 ⇒ 不触发（有命令收据就不是「没东西可核」）", () => {
  // 边界（Owner 抽检样本 #1/#5/#7/#10）：无报告但有 9~15 条只读收据
  // ⇒ 那是「干活没交报告」，不是「没东西可核」。
  const d = delivery({
    commands: ["ls"],
    commandOutcomes: [{ command: "ls", exitCode: 0, outcome: "ok" }],
  });
  assert.deepEqual(deliverableNotesOf({ report: undefined, delivery: d }), []);
  assert.deepEqual(deliverableNotesOf({ report: report(), delivery: d }), []);
});

test("无可核面：有自述 ⇒ 不触发（那是「说了核不上」，unverified 的活）", () => {
  const d = delivery();
  const notes = deliverableNotesOf({ report: report({ files_touched: ["a.ts"] }), delivery: d });
  assert.deepEqual(notes, [], "有自述零命中：判词 unverified，不加「无可核面」");
});

test("无可核面：收据被截断 ⇒ 不触发（证据不全 ≠ 没东西可核）", () => {
  const notes = deliverableNotesOf({
    report: report(),
    delivery: delivery({ pathsTruncated: true, commandsTruncated: true }),
  });
  assert.deepEqual(notes, []);
});

test("无可核面：收据本体缺席 ⇒ 不判（没有快照 ≠ 孩子没跑过东西）", () => {
  // core 侧 delivery 缺失 = 账上没有收据，不是「孩子什么都没跑」。
  assert.deepEqual(deliverableNotesOf({ report: undefined, delivery: undefined }), []);
});
