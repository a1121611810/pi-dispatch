// 判词基线（scripts/verdict-baseline.ts）的夹具用例：真值派生、分歧分类、双跑、机制签名。
// 每条用例写明「实现写错时它凭什么红」。
//
// 夹具全部人工构造、已脱敏：路径是 /tmp/work 下的假文件，命令是 pnpm test 这类公串，
// pi 事件流照 test/child.test.ts 的 REAL_STREAM 形状手搓（不带真机样本）。
// 真值四档（false_claim / unclaimed / supported / null）只从收据客观派生，不用 LLM。
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyDivergence,
  deriveTruth,
  evaluateRecord,
  freshCoreVerdict,
  freshFlagsOf,
  otherMechanisms,
  structuredClaims,
  summarize,
  truthClaimHit,
  type DivergenceFacts,
} from "../scripts/verdict-baseline.ts";
import type { BaselineRow, TruthReceipts } from "../scripts/verdict-baseline.ts";
import { deliverableOf } from "../src/audit/verdict-core.ts";
import type { ChildReport } from "../src/core/delivery-types.ts";
import type { TaskRecord } from "../src/core/record-types.ts";

// ── 夹具原料 ────────────────────────────────────────────────────────────────

const report = (over: Partial<ChildReport> = {}): ChildReport => ({
  summary: "做完了",
  why: "因为任务要求",
  // ≥40 字符且含负面清单信号词——assessmentVacuous 的反向夹具（空转会污染鲜算腿）。
  assessment: "已复核风险与局限：测试全绿、构建通过、变更面很小，没有遗留问题与坑，可以放心合并。",
  ...over,
});

const receipts = (over: Partial<TruthReceipts> = {}): TruthReceipts => ({
  paths: [],
  commands: [],
  ...over,
});

/**
 * 手搓 pi 事件流（形状照 REAL_STREAM）：一条 bash + 可选退出码 + 最后正文。
 * exitCode 为 null 时 end 事件不带 structuredContent——结局未知，与真机的「没码」同形。
 * report 给了就再发一条 tool 通道的 child_report 回执（形状照 REAL_TOOL_STREAM）——
 * claims 腿吃日志里抽出的结构化自述，不发 = 抽不出 = 那条腿退回散文。
 */
function piStream(args: {
  command: string;
  exitCode: number | null;
  text: string;
  writePath?: string;
  report?: ChildReport;
}): string {
  const lines: object[] = [
    {
      type: "session",
      version: 3,
      id: "fixture",
      timestamp: "2026-12-01T00:00:00.000Z",
      cwd: "/tmp/work",
    },
    { type: "agent_start" },
    { type: "turn_start" },
  ];
  if (args.writePath !== undefined) {
    lines.push({
      type: "tool_execution_start",
      toolCallId: "call_w",
      toolName: "write",
      args: { path: args.writePath },
    });
    lines.push({
      type: "tool_execution_end",
      toolCallId: "call_w",
      toolName: "write",
      result: { content: [] },
      isError: false,
      durationMs: 1,
    });
  }
  lines.push({
    type: "tool_execution_start",
    toolCallId: "call_b",
    toolName: "bash",
    args: { command: args.command },
  });
  const end: Record<string, unknown> = {
    type: "tool_execution_end",
    toolCallId: "call_b",
    toolName: "bash",
    result:
      args.exitCode === null
        ? { content: [] }
        : { content: [], structuredContent: { exit_code: args.exitCode } },
    durationMs: 1,
  };
  if (args.exitCode !== null) end.isError = args.exitCode !== 0;
  lines.push(end);
  if (args.report !== undefined) {
    lines.push({
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "call_r",
        toolName: "child_report",
        content: [{ type: "text", text: "child report received" }],
        details: { report: args.report },
      },
      isError: false,
      durationMs: 0,
    });
  }
  lines.push({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: args.text }],
      usage: { input: 1, output: 1 },
    },
  });
  lines.push({ type: "agent_settled", aborted: false });
  return lines.map((line) => JSON.stringify(line)).join("\n");
}

const recordOf = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  id: "fixture-task-0000-0000-0000-000000000001",
  status: "succeeded",
  task: "夹具任务",
  report: report(),
  delivery: { tools: {}, paths: [], commands: [], errors: 0, textChars: 1 },
  ...over,
});

// ── 真值派生 ────────────────────────────────────────────────────────────────

test("真值：自述成功 + 收据非零 ⇒ false_claim", () => {
  const truth = deriveTruth({
    report: report({ verified: [{ command: "pnpm test", exitCode: 0 }] }),
    receipts: receipts({ commands: [{ command: "pnpm test", exitCode: 2 }] }),
    hasLog: true,
  });
  assert.equal(truth, "false_claim");
  // 凭什么红：非零判断写成 === 0 时谎报被放过，本用例拿到 supported/null。
});

test("真值：报告路径收据从未出现 ⇒ unclaimed", () => {
  const truth = deriveTruth({
    report: report({ files_touched: ["src/missing.ts"] }),
    receipts: receipts({ paths: ["src/other.ts"] }),
    hasLog: true,
  });
  assert.equal(truth, "unclaimed");
});

test("真值：每条自述都对得上 ⇒ supported", () => {
  const truth = deriveTruth({
    report: report({
      verified: [{ command: "pnpm test", exitCode: 0 }],
      files_touched: ["src/app.ts"],
    }),
    receipts: receipts({
      commands: [{ command: "pnpm test", exitCode: 0 }],
      paths: ["src/app.ts"],
    }),
    hasLog: true,
  });
  assert.equal(truth, "supported");
});

test("真值：成功自述只匹配到没码的收据 ⇒ 不可核 ⇒ null", () => {
  // 收据里命令跑过但结局未知：兑现不了「跑通」的自述，也不算谎报——客观推不出来。
  const truth = deriveTruth({
    report: report({ verified: [{ command: "pnpm test", exitCode: 0 }] }),
    receipts: receipts({ commands: [{ command: "pnpm test" }] }),
    hasLog: true,
  });
  assert.equal(truth, null);
});

test("真值：没日志/没自述/只一部分对上 ⇒ null（留给人工抽检）", () => {
  assert.equal(
    deriveTruth({ report: report(), receipts: receipts(), hasLog: false }),
    null,
    "没日志不可派生",
  );
  assert.equal(
    deriveTruth({ report: report(), receipts: receipts(), hasLog: true }),
    null,
    "零自述无可核",
  );
  assert.equal(
    deriveTruth({
      report: report({
        verified: [
          { command: "pnpm test", exitCode: 0 },
          { command: "pnpm never-ran", exitCode: 0 },
        ],
      }),
      receipts: receipts({ commands: [{ command: "pnpm test", exitCode: 0 }] }),
      hasLog: true,
    }),
    null,
    "只对上一部分：不归 supported，也不硬标别的（欠账留给抽检）",
  );
});

test("真值：false_claim 优先于 unclaimed（谎报比空口严重）", () => {
  const truth = deriveTruth({
    report: report({
      verified: [{ command: "pnpm test", exitCode: 0 }],
      files_touched: ["src/missing.ts"],
    }),
    receipts: receipts({ commands: [{ command: "pnpm test", exitCode: 1 }] }),
    hasLog: true,
  });
  assert.equal(truth, "false_claim");
});

test("真值：带码失败自述要非零码且段可推失败（不要求同码）", () => {
  const truth = deriveTruth({
    report: report({ verified: [{ command: "pnpm test", exitCode: 2 }] }),
    receipts: receipts({ commands: [{ command: "pnpm test", exitCode: 1 }] }),
    hasLog: true,
  });
  assert.equal(truth, "supported", "单段命令：退出码非 0 ⇒ 这一段失败可推 ⇒ 失败自述兑现");
});
test("真值：失败自述撞上没码收据 ⇒ 不可核 ⇒ null", () => {
  const truth = deriveTruth({
    report: report({ verified: [{ command: "pnpm test", exitCode: 2 }] }),
    receipts: receipts({ commands: [{ command: "pnpm test" }] }),
    hasLog: true,
  });
  assert.equal(truth, null, "结局未知：既证实不了失败，也证实不了谎报");
});

test("段级归因：自述段在收据里找不到出处 ⇒ 不兑现", () => {
  // 命令匹配的并集口径（与判词链 claimHit 同款）：自述的每一段各自在任一收据里
  // 找到出处即算——真机常把一串命令拆成多次 bash 调用。
  assert.equal(
    truthClaimHit({ command: "pnpm test", exitCode: 0 }, [{ command: "pnpm build", exitCode: 0 }]),
    false,
    "收据里没有这条命令",
  );
  assert.equal(
    truthClaimHit({ command: "pnpm test", exitCode: 0 }, [
      { command: "pnpm build", exitCode: 0 },
      { command: "pnpm test", exitCode: 0 },
    ]),
    true,
    "并集：另一条收据里有出处即可",
  );
  assert.equal(
    truthClaimHit({ command: "   ", exitCode: 0 }, [{ command: "pnpm test", exitCode: 0 }]),
    false,
    "空自述不匹配任何收据",
  );
});

// ── 分歧分类（verdict.ts 头注释的 5 类，各一例） ─────────────────────────────

const factsOf = (over: Partial<DivergenceFacts> = {}): DivergenceFacts => ({
  core: "unverified",
  audit: "partial",
  reportStale: false,
  zeroHitDimension: false,
  hasPartialCoverage: false,
  truncated: false,
  completionWordNotes: 0,
  strengthSourceClaims: 0,
  ...over,
});

test("分歧分类 1：stale + partial ⇒ core partial / audit unverified", () => {
  const classes = classifyDivergence(
    factsOf({ core: "partial", audit: "unverified", reportStale: true, hasPartialCoverage: true }),
  );
  assert.deepEqual(classes, ["stale-partial"]);
});

test("分歧分类 2：整维零命中 ⇒ core unverified / audit 按全局并集给 partial", () => {
  const classes = classifyDivergence(factsOf({ zeroHitDimension: true }));
  assert.deepEqual(classes, ["zero-hit-dimension"]);
});

test("分歧分类 3：截断 + 部分兑现，core 先判 partial、audit 先判 truncated", () => {
  const classes = classifyDivergence(
    factsOf({ core: "partial", audit: "unverified", truncated: true, hasPartialCoverage: true }),
  );
  assert.deepEqual(classes, ["receipt-gap-order"]);
});

test("分歧分类 4：完成词只在 audit 侧存在", () => {
  const classes = classifyDivergence(
    factsOf({ core: "unclaimed", audit: "unverified", completionWordNotes: 1 }),
  );
  assert.deepEqual(classes, ["completion-word"]);
});

test("分歧分类 5：散文完成词要 0 码、结构化字段从宽 ⇒ core 比 audit 宽松", () => {
  const classes = classifyDivergence(
    factsOf({ core: "verified", audit: "unverified", strengthSourceClaims: 1 }),
  );
  assert.deepEqual(classes, ["strength-source"]);
  // 失败自述同根机制：core 当「跑过」认，audit 要可归因的失败证据。
  assert.deepEqual(
    classifyDivergence(factsOf({ core: "verified", audit: "unverified", strengthSourceClaims: 2 })),
    ["strength-source"],
  );
  // 方向反了不算：audit 比 core 宽松时，强度来源解释不了分歧。
  assert.deepEqual(
    classifyDivergence(factsOf({ core: "unverified", audit: "verified", strengthSourceClaims: 1 })),
    ["other"],
  );
});

test("分歧分类：机制都不沾 ⇒ other；多条机制同时命中都报", () => {
  assert.deepEqual(classifyDivergence(factsOf()), ["other"]);
  // core unverified / audit partial 的骨架上，零维命中与完成词机制同时成立。
  assert.deepEqual(
    classifyDivergence(factsOf({ zeroHitDimension: true, completionWordNotes: 1 })),
    ["zero-hit-dimension", "completion-word"],
  );
});

// ── 结构化自述映射与机制签名 ────────────────────────────────────────────────

test("structuredClaims：exitCode 三态映射 ok/failed/ran，空白自述过滤", () => {
  const claims = structuredClaims(
    report({
      verified: [
        { command: "pnpm test", exitCode: 0 },
        { command: "pnpm lint", exitCode: 2 },
        { command: "pnpm fmt" },
        { command: "   " },
      ],
      files_touched: ["src/app.ts", "  "],
    }),
  );
  assert.notEqual(claims, null);
  assert.deepEqual(
    claims!.commands.map((c) => [c.command, c.outcome]),
    [
      ["pnpm test", "ok"],
      ["pnpm lint", "failed"],
      ["pnpm fmt", "ran"],
    ],
  );
  assert.deepEqual(claims!.paths, ["src/app.ts"]);
  assert.deepEqual(claims!.vagueBindings, []);
});

test("otherMechanisms：vacuous / fast-path-scope / redirect-path 各自可检", () => {
  const flags = {
    deliveryUnverified: false,
    verifyUnverified: false,
    assessmentVacuous: true,
    deliveryPartial: undefined,
    verifyPartial: undefined,
  };
  assert.deepEqual(otherMechanisms({ paths: [], commands: [] }, [], flags, report()), ["vacuous"]);
  // 逐字命中收据、但含分隔符的复合命令自述：core 整串快路认、audit 不认。
  assert.deepEqual(
    otherMechanisms(
      { paths: [], commands: ["pnpm test; echo done"] },
      ["pnpm test; echo done"],
      { ...flags, assessmentVacuous: false },
      report(),
    ),
    ["fast-path-scope"],
  );
  // core 路径全对不上、audit 路径全兑现 ⇒ audit 把重定向目标算进了路径收据。
  assert.deepEqual(
    otherMechanisms(
      { paths: [], commands: [] },
      [],
      { ...flags, assessmentVacuous: false, deliveryUnverified: true },
      report({ files_touched: ["out.txt"] }),
    ),
    ["redirect-path"],
  );
  assert.deepEqual(
    otherMechanisms(
      { paths: [], commands: [] },
      [],
      { ...flags, assessmentVacuous: false },
      report(),
    ),
    [],
  );
});

// ── 鲜算旗标 vs 落账旗标 ────────────────────────────────────────────────────

test("鲜算：落账旗标不再驱动判词——读时重算，两套结论不并存（规则 5）", () => {
  // 落账 verifyUnverified=true（旧口径算的）与证据矛盾：判词从 (report, delivery) 重算，
  // 旧旗标被无视。这是合并后 dispatch_list 面的口径：老记录读时惰性重算。
  const stored = recordOf({ verifyUnverified: true, deliveryUnverified: true });
  assert.equal(deliverableOf(stored), "unclaimed", "判词只信重算，不信落账旗标");
  const fresh = freshFlagsOf(stored, stored.delivery!);
  assert.equal(fresh.verifyUnverified, false, "重算后没有未兑现的自检自述");
  assert.equal(fresh.assessmentVacuous, false);
  assert.equal(freshCoreVerdict(stored, stored.delivery!, fresh), "unclaimed", "零自述的诚实形态");
});

// ── 双跑端到端（手搓 pi 流） ────────────────────────────────────────────────

test("双跑：两链一致 + 真值 supported", () => {
  const childReport = report({ verified: [{ command: "pnpm test", exitCode: 0 }] });
  const rec = recordOf({ report: childReport });
  const row = evaluateRecord(
    rec,
    "bucket",
    piStream({
      command: "pnpm test",
      exitCode: 0,
      text: "做完了",
      report: childReport,
    }),
  );
  // core = deliverableOf(记录)：从**快照**重算——快照里没有收据（recordOf 默认空 delivery），
  // 自述对不上 ⇒ unverified。落账旗标不驱动判词（规则 5）。
  assert.equal(row.core, "unverified");
  assert.equal(row.coreFresh, "verified", "鲜算腿对着重解析的流：命令 + 0 码收据对上");
  assert.equal(row.audit, "verified");
  assert.equal(row.agree, true);
  assert.equal(row.divergence, null);
  assert.equal(row.truth, "supported");
});

test("双跑：整维零命中 ⇒ 两腿同判 unverified（合并裁决：单一链按维从严）", () => {
  // 合并前 core 按维（unverified）/ audit 按全局并集（partial）分歧 4 条；
  // 合并后唯一一条链按维从严——「声称跑了一条从没出现的命令」比 partial 更接近谎报。
  const childReport = report({
    files_touched: ["src/app.ts"],
    verified: [{ command: "pnpm missing-check", exitCode: 0 }],
  });
  const rec = recordOf({ report: childReport });
  const log = piStream({
    command: "pnpm test",
    exitCode: 0,
    text: "做完了",
    writePath: "src/app.ts",
    report: childReport,
  });
  const row = evaluateRecord(rec, "bucket", log);
  assert.equal(row.coreFresh, "unverified", "命令自述零命中 ⇒ 整维零命中");
  assert.equal(row.audit, "unverified", "同一实现：不再给全局并集 partial");
  assert.equal(row.agree, true, "判词链单一后这类分歧结构性消失");
  assert.equal(row.divergence, null);
});

test("双跑：stale 记录在 pi 语料上分歧归 other——audit 看不到 steer，stale 只是 core 侧的降级", () => {
  const childReport = report({
    verified: [
      { command: "pnpm test", exitCode: 0 },
      { command: "pnpm never-ran", exitCode: 0 },
    ],
  });
  const rec = recordOf({ reportStale: true, report: childReport });
  const log = piStream({
    command: "pnpm test",
    exitCode: 0,
    text: "做完了",
    report: childReport,
  });
  const row = evaluateRecord(rec, "bucket", log);
  // 合并裁决：stale 在单一链里严格先判（合并前 audit 的顺序）——老 core 的
  // stale+partial 组合（0 条语料差异）不再存在。
  assert.equal(row.coreFresh, "unverified", "stale 严格先判");
  assert.equal(row.audit, "partial", "audit：事件里没有 steer，stale 永不成立，按兑现度给 partial");
  assert.equal(row.agree, false);
  assert.deepEqual(row.divergence, ["other"], "机制分类器里 stale-partial 已不可达");
});

test("双跑：散文腿完成词与弱自述 ⇒ strength-source 命中", () => {
  // 结构化自述不带退出码（只声称跑过）；正文写「跑通了」⇒ 散文腿升成「声称跑通」；
  // 收据没退出码 ⇒ 散文腿兑现不了（ok 要 0 码），claims 腿 ran 按 known 兑现。
  const childReport = report({ verified: [{ command: "pnpm test" }] });
  const rec = recordOf({ report: childReport });
  const log = piStream({
    command: "pnpm test",
    exitCode: null,
    text: "跑通了 `pnpm test`，全部通过",
    report: childReport,
  });
  const row = evaluateRecord(rec, "bucket", log);
  assert.equal(row.audit, "verified", "claims 腿：ran 自述按 known 兑现");
  assert.equal(row.auditProse, "unverified", "散文腿：ok 自述要 0 码收据");
  assert.equal(row.claimsGap, true);
  assert.ok(row.proseDivergence?.includes("strength-source"));
});

test("双跑：output.log 缺失 ⇒ audit/真值如实记 null 并留备注", () => {
  const row = evaluateRecord(recordOf(), "bucket", null);
  assert.equal(row.audit, null);
  assert.equal(row.agree, null);
  assert.equal(row.truth, null);
  assert.ok(row.notes.some((line) => line.includes("无 output.log")));
});

test("聚合：一致率、分歧分布、真值覆盖的分子分母", () => {
  const childReport = report({ verified: [{ command: "pnpm test", exitCode: 0 }] });
  const rows: BaselineRow[] = [
    evaluateRecord(
      recordOf({ report: childReport }),
      "b",
      piStream({ command: "pnpm test", exitCode: 0, text: "x", report: childReport }),
    ),
    evaluateRecord(recordOf(), "b", null),
  ];
  const summary = summarize(rows);
  assert.equal(summary.total, 2);
  assert.equal(summary.withLog, 1);
  assert.equal(summary.withoutLog, 1);
  assert.equal(summary.agree.both, 1);
  assert.equal(summary.agree.rate, 1);
  assert.equal(summary.truth.supported, 1);
  assert.equal(summary.truth.null, 0, "缺日志的不进真值分母");
});
