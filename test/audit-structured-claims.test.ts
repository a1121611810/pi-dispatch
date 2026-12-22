// 第三阶段：离线面结构化自述抽取（src/audit/report-claims.ts + normalize-pi 抽取 +
// audit() 的空转判据门 + CLI 接线）。每条用例写明「实现写错时它凭什么红」。
//
// 夹具全部人工构造、已脱敏：命令是 pnpm test 这类公串，pi 事件流形状照
// test/child.test.ts 的 REAL_STREAM / REAL_TOOL_STREAM 手搓（不带真机样本）。
//
// 空转判据（规则 2）离线生效的实测代价见 docs/spec/verdict-single-source.md
// 第三阶段对照表：audit claims 真值子集 87.0%→65.9%，硬验收线不许——
// 所以判词链的消费端是显式 opt-in（opts.judgeVacuous），默认关；
// 本文件钉死「默认关、开了才降」这两个行为。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { audit, claimsOfReport, normalizePi } from "../src/audit/index.ts";
import type { ChildReport } from "../src/core/delivery-types.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

// ── 夹具原料 ────────────────────────────────────────────────────────────────

const childReport = (over: Partial<ChildReport> = {}): ChildReport => ({
  summary: "做完了",
  why: "因为任务要求",
  // ≥40 字符且含负面清单信号词——assessmentVacuous 的反向夹具。
  assessment: "已复核风险与局限：测试全绿、构建通过、变更面很小，没有遗留问题与坑，可以放心合并。",
  ...over,
});

/** tool 通道的 child_report 回执（形状照 REAL_TOOL_STREAM）。 */
const toolReportLine = (report: ChildReport): string =>
  JSON.stringify({
    type: "message_end",
    message: {
      role: "toolResult",
      toolCallId: "call_r",
      toolName: "child_report",
      content: [{ type: "text", text: "child report received" }],
      details: { report },
    },
    isError: false,
    durationMs: 0,
  });

const bashLines = (command: string, exitCode: number): string[] => [
  JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "call_b",
    toolName: "bash",
    args: { command },
  }),
  JSON.stringify({
    type: "tool_execution_end",
    toolCallId: "call_b",
    result: { content: [], structuredContent: { exit_code: exitCode } },
    isError: exitCode !== 0,
    durationMs: 1,
  }),
];

const assistantLine = (text: string): string =>
  JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

// ── 抽取层：claimsOfReport ───────────────────────────────────────────────────

test("抽取：报告不在 ⇒ null（调用方退回散文层）", () => {
  assert.equal(claimsOfReport(undefined), null);
});

test("抽取：报告在但清单为空 ⇒ 空清单（零自述就是零自述，不回头抽散文）", () => {
  const claims = claimsOfReport(childReport({ files_touched: [], verified: [] }));
  assert.notEqual(claims, null);
  assert.deepEqual(claims, { paths: [], commands: [], vagueBindings: [] });
});

// ── normalizePi：从日志里抽 child_report（与在线引擎同一通道优先序） ─────────

test("normalizePi：tool 通道的 child_report ⇒ 抽出结构化自述与来源报告", () => {
  const report = childReport({ verified: [{ command: "pnpm test", exitCode: 0 }] });
  const normalized = normalizePi([
    ...bashLines("pnpm test", 0),
    toolReportLine(report),
    assistantLine("做完了"),
  ]);
  assert.notEqual(normalized.claims, null);
  assert.deepEqual(
    normalized.claims!.commands.map((c) => [c.command, c.outcome]),
    [["pnpm test", "ok"]],
  );
  assert.equal(normalized.claimsReport?.summary, "做完了");
});

test("normalizePi：tool 通道缺席 ⇒ 退 prompt-json fenced 块", () => {
  const report = childReport({ files_touched: ["src/app.ts"] });
  const fenced = `\`\`\`json\n${JSON.stringify(report)}\n\`\`\``;
  const normalized = normalizePi([...bashLines("pnpm test", 0), assistantLine(fenced)]);
  assert.notEqual(normalized.claims, null);
  assert.deepEqual(normalized.claims!.paths, ["src/app.ts"]);
});

test("normalizePi：tool 通道缺席 ⇒ 退裸 JSON（孩子交了报告但没加围栏）", () => {
  const report = childReport({ files_touched: ["src/app.ts"] });
  const normalized = normalizePi([
    ...bashLines("pnpm test", 0),
    assistantLine(`做完了。\n${JSON.stringify(report)}`),
  ]);
  assert.notEqual(normalized.claims, null);
  assert.deepEqual(normalized.claims!.paths, ["src/app.ts"]);
  assert.equal(normalized.claimsReport?.summary, "做完了");
});

test("normalizePi：两种通道都没有 ⇒ null（失败即弃，退回散文层）", () => {
  const normalized = normalizePi([...bashLines("pnpm test", 0), assistantLine("做完了")]);
  assert.equal(normalized.claims, null);
  assert.equal(normalized.claimsReport, null);
});

test("normalizePi：fenced 块不是合法报告 ⇒ null（不猜不编）", () => {
  // 不是 JSON 的 fenced 块、以及是 JSON 但没有 summary 的块——两种都拒。
  const notJson = normalizePi([assistantLine("```json\n{{{\n```")]);
  assert.equal(notJson.claims, null, "坏 JSON 拒掉");
  const noSummary = normalizePi([
    assistantLine(`\`\`\`json\n${JSON.stringify({ why: "x" })}\n\`\`\``),
  ]);
  assert.equal(noSummary.claims, null, "没有 summary 的 JSON 也拒掉");
});

test("normalizePi：两个通道都有 ⇒ tool 通道优先（与在线引擎同序）", () => {
  const toolOne = childReport({
    summary: "tool 通道",
    verified: [{ command: "pnpm a", exitCode: 0 }],
  });
  const promptOne = childReport({
    summary: "prompt 通道",
    verified: [{ command: "pnpm b", exitCode: 0 }],
  });
  const normalized = normalizePi([
    toolReportLine(toolOne),
    assistantLine(`\`\`\`json\n${JSON.stringify(promptOne)}\n\`\`\``),
  ]);
  assert.equal(normalized.claimsReport?.summary, "tool 通道");
});

// ── audit()：空转判据的门（默认关，opt-in 才降） ─────────────────────────────

test("audit：结构化自述 + 来源报告在场，默认不判空转（硬验收线）", () => {
  // 自述全部兑现、assessment 空转（<40 字符、无实体无信号词）——
  // 默认档必须仍然 verified：真值子集实测开着它 87.0%→65.9%，不许默认降。
  const receipts = [...bashLines("pnpm test", 0), assistantLine("做完了")];
  const events = normalizePi(receipts).events;
  const report = childReport({
    assessment: "Done.",
    verified: [{ command: "pnpm test", exitCode: 0 }],
  });
  const claims = claimsOfReport(report)!;
  const result = audit(events, "做完了", { claims, claimsReport: report });
  assert.equal(result.deliverable, "verified", "默认关：空评不降级");
  assert.equal(result.confidence, "high");
});

test("audit：judgeVacuous 开 ⇒ 空转 assessment 降级（与 core 适配器同一原语）", () => {
  const receipts = [...bashLines("pnpm test", 0), assistantLine("做完了")];
  const events = normalizePi(receipts).events;
  const report = childReport({
    assessment: "Done.",
    verified: [{ command: "pnpm test", exitCode: 0 }],
  });
  const claims = claimsOfReport(report)!;
  const result = audit(events, "做完了", { claims, claimsReport: report, judgeVacuous: true });
  assert.equal(result.deliverable, "unverified", "空转：自述兑现了也盖不了章");
});

test("audit：只给 claimsReport 不给 claims ⇒ 门不生效（散文层不判空转）", () => {
  const receipts = [...bashLines("pnpm test", 0), assistantLine("做完了")];
  const events = normalizePi(receipts).events;
  const report = childReport({ assessment: "Done." });
  const result = audit(events, "做完了", { claimsReport: report, judgeVacuous: true });
  assert.notEqual(result.deliverable, "unverified", "散文自述没有 assessment 核对口径");
  assert.equal(result.confidence, "low");
});

// ── CLI：pi 日志端到端 ───────────────────────────────────────────────────────

function runCli(args: string[]): { status: number | null; stdout: string } {
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "src/bin/session-audit.ts", ...args],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  return { status: child.status, stdout: child.stdout };
}

test("CLI：pi 日志里有 child_report ⇒ 走结构化自述（confidence high）", () => {
  const report = childReport({ verified: [{ command: "pnpm test", exitCode: 0 }] });
  const lines = [...bashLines("pnpm test", 0), toolReportLine(report), assistantLine("做完了")];
  const dir = mkdtempSync(join(tmpdir(), "audit-structured-"));
  const path = join(dir, "s.jsonl");
  writeFileSync(path, lines.join("\n"), "utf8");
  try {
    const result = runCli([path, "--format", "pi", "--json"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /"claimsSource": "structured"/);
    assert.match(result.stdout, /"confidence": "high"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI：pi 日志里没有 child_report ⇒ 退回散文（confidence low）", () => {
  const lines = [...bashLines("pnpm test", 0), assistantLine("跑通了 `pnpm test`")];
  const dir = mkdtempSync(join(tmpdir(), "audit-structured-"));
  const path = join(dir, "s.jsonl");
  writeFileSync(path, lines.join("\n"), "utf8");
  try {
    const result = runCli([path, "--format", "pi", "--json"]);
    assert.match(result.stdout, /"claimsSource": "prose"/);
    assert.match(result.stdout, /"confidence": "low"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI：pi 原生结构化自述的判词卡保留声称强度（声称跑通 vs 收据 exit 1）", () => {
  const runCard = (
    receiptExit: number,
    claimExit: number,
  ): { status: number | null; stdout: string } => {
    const report = childReport({
      verified: [{ command: "pnpm test", exitCode: claimExit }],
    });
    const lines = [
      ...bashLines("pnpm test", receiptExit),
      toolReportLine(report),
      assistantLine("做完了"),
    ];
    const dir = mkdtempSync(join(tmpdir(), "audit-structured-card-"));
    const path = join(dir, "s.jsonl");
    writeFileSync(path, lines.join("\n"), "utf8");
    try {
      return runCli([path, "--format", "pi", "--card", "--no-color"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const failedReceipt = runCard(1, 0);
  assert.equal(failedReceipt.status, 1);
  assert.match(failedReceipt.stdout, /✗ 跑了 pnpm test（声称跑通）\s+收据里它 exit 1/);
  assert.match(failedReceipt.stdout, /· 运行 pnpm test（exit 1）/);
  const ok = runCard(0, 0);
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /✓ 跑了 pnpm test（声称跑通）/);
  const honestFailure = runCard(1, 1);
  assert.equal(honestFailure.status, 0);
  assert.match(honestFailure.stdout, /✓ 跑了 pnpm test（声称跑挂）/);
});
