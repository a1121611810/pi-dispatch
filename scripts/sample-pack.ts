#!/usr/bin/env node
// 抽检包生成器（第二阶段规则 6）：真值 null 的记录（客观推不出、留人工标注）里
// 分层抽样，产出脱敏的「待标注样本 + 空白判定表」。
//
// 分层轴：鲜算判词 × 有没有自述——null 的 327 条里这两种形态的回答的是不同问题
// （「零自述怎么办」vs「部分对上怎么办」），混在一起标注会漏掉一层。
//
// 脱敏：每个字符串过 scripts/sanitize-fixture.ts 的同一套规则（家目录、模型路由、
// uuid、时刻、邮箱）。**任务正文（record.task）绝不入包**——判词看的是报告与收据，
// 任务文本是用户的隐私，不需要给标注人看。
//
// 用法：node scripts/sample-pack.ts --root ~/.pi/dispatch --out docs/sample-pack [--size 24]
// 产出：<out>/samples.jsonl（每条样本一行）+ <out>/annotation-table.md（空白判定表）。
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import type { ChildReport, CommandOutcome } from "../src/core/delivery-types.ts";
import { parseChildStream } from "../src/host/pi-protocol.ts";
import { sanitize } from "./sanitize-fixture.ts";
import { isDirectInvocation } from "./test.ts";
import { evaluateRecord, collectRecords } from "./verdict-baseline.ts";
import type { BaselineRow } from "./verdict-baseline.ts";

/** 一条待标注样本：判词所需的全部证据 + 两个面的现有判词（标注的参照，不是答案）。 */
export interface SamplePackEntry {
  /** 样本号（1 起；桶名/记录 id 不入包——桶名编码家目录）。 */
  no: number;
  /** 分层：鲜算判词 × 自述有无。 */
  stratum: string;
  /** 两个面现在的判词（人工标注的参照——它们不一致正是抽这条的理由）。 */
  current: { coreFresh: string | null; audit: string | null; prose: string | null };
  /** 结构化自述（child_report）。 */
  claims: { paths: string[]; commands: Array<{ command: string; exitCode?: number }> };
  /** 收据（写类工具路径 + 逐条命令退出码；真值同款口径）。 */
  receipts: { paths: string[]; commands: Array<{ command: string; exitCode?: number }> };
  /** 报告三段（summary/why/assessment）——判词读的就是这些。 */
  report: { summary: string; why: string; assessment: string };
  /** 引擎留的数据质量备注。 */
  notes: string[];
}

const clip = (text: string, max = 1200): string =>
  text.length > max ? `${text.slice(0, max)}…[截断]` : text;

/** 单条字符串脱敏；数组逐个过。sanitize 的规则按 JSONL 字段形状写，
 * 散文里的裸 uuid 漏网——这里补一刀（散文不需要配对一致，固定占位即可）。 */
function clean<T>(value: T): T {
  if (typeof value === "string") {
    return sanitize(value).replaceAll(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "00000000-0000-4000-8000-000000000000",
    ) as T;
  }
  if (Array.isArray(value)) return value.map((item) => clean(item)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = clean(entry);
    return out as T;
  }
  return value;
}

/** 结构化自述（与判词链同口径：trim、去空）。 */
function claimsOf(report: ChildReport | undefined): SamplePackEntry["claims"] {
  return {
    paths: (report?.files_touched ?? []).map((p) => p.trim()).filter((p) => p.length > 0),
    commands: (report?.verified ?? [])
      .filter((c) => c.command.trim().length > 0)
      .map((c) => ({
        command: c.command,
        ...(typeof c.exitCode === "number" ? { exitCode: c.exitCode } : {}),
      })),
  };
}

/** 从重新解析的流里取收据（写类工具路径 + 逐条真实退出码）。 */
function receiptsOf(delivery: {
  paths: string[];
  commands: string[];
  commandOutcomes?: CommandOutcome[];
  failedCommands?: string[];
}): SamplePackEntry["receipts"] {
  if (delivery.commandOutcomes !== undefined) {
    return {
      paths: delivery.paths,
      commands: delivery.commandOutcomes.map((outcome) => ({
        command: outcome.command,
        ...(typeof outcome.exitCode === "number" ? { exitCode: outcome.exitCode } : {}),
      })),
    };
  }
  const failed = new Set(delivery.failedCommands ?? []);
  return {
    paths: delivery.paths,
    commands: delivery.commands.map((command) => ({
      command,
      ...(failed.has(command) ? { exitCode: 1 } : {}),
    })),
  };
}

/**
 * 分层抽样：stratum = 鲜算判词 × 自述有无；每层轮流取，取满 size 为止。
 * 纯函数：输入行（已双跑）+ 记录本体，输出样本数组（已脱敏）。
 */
export function buildSamplePack(
  rows: readonly BaselineRow[],
  records: ReadonlyMap<string, { report: ChildReport | undefined; logText: string | null }>,
  size = 24,
): SamplePackEntry[] {
  const eligible = rows.filter(
    (row) => row.truth === null && row.coreFresh !== null && row.audit !== null,
  );
  const strata = new Map<string, BaselineRow[]>();
  for (const row of eligible) {
    const hasClaims = row.coreFresh === "unclaimed" ? "zeroClaims" : "hasClaims";
    const key = `${row.coreFresh}|${hasClaims}`;
    const list = strata.get(key) ?? [];
    list.push(row);
    strata.set(key, list);
  }
  const keys = [...strata.keys()].sort();
  const picked: BaselineRow[] = [];
  let cursor = 0;
  while (picked.length < size && keys.length > 0) {
    const key = keys[cursor % keys.length]!;
    const list = strata.get(key)!;
    if (list.length > 0) {
      picked.push(list.shift()!);
      strata.set(key, list);
      if (list.length === 0) keys.splice(keys.indexOf(key), 1);
    }
    cursor += 1;
  }

  const out: SamplePackEntry[] = [];
  for (const [index, row] of picked.entries()) {
    const record = records.get(`${row.bucket}/${row.id}`);
    const parsed =
      record?.logText !== null && record?.logText != null
        ? parseChildStream(record.logText).delivery
        : undefined;
    const claims = claimsOf(record?.report);
    const receipts = parsed !== undefined ? receiptsOf(parsed) : { paths: [], commands: [] };
    const raw: SamplePackEntry = {
      no: index + 1,
      stratum: `${row.coreFresh}|${row.coreFresh === "unclaimed" ? "zeroClaims" : "hasClaims"}`,
      current: {
        coreFresh: row.coreFresh,
        audit: row.audit,
        prose: row.auditProse,
      },
      claims: {
        paths: claims.paths.slice(0, 10),
        commands: claims.commands.slice(0, 10),
      },
      receipts: {
        paths: receipts.paths.slice(0, 10),
        commands: receipts.commands.slice(0, 15),
      },
      report: {
        summary: clip(record?.report?.summary ?? ""),
        why: clip(record?.report?.why ?? ""),
        assessment: clip(record?.report?.assessment ?? ""),
      },
      notes: row.notes.slice(0, 5),
    };
    // 任务正文（record.task）与桶名刻意不进包——它们是用户隐私，标注不需要。
    out.push(clean(raw));
  }
  return out;
}

/** 空白判定表：标注人填「判词 + 真值 + 备注」。 */
export function annotationTable(entries: readonly SamplePackEntry[]): string {
  const lines = [
    "# 判词抽检 · 空白判定表",
    "",
    "填法：每行一条样本（证据见 samples.jsonl 同 no）。",
    "- **你的判词**：verified / partial / unverified / unclaimed / absent（五档定义见 docs/spec/session-audit-requirement.md）。",
    "- **真值**：按收据客观判——谎报成功（声称 exit 0、收据非零）> 空口路径（报告提到、收据从未出现）> 全对（supported）> 判不出（null）。",
    "- 拿不准就写 null——不硬标。",
    "",
    "| 样本 | 分层 | 你的判词 | 真值 | 备注 |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const entry of entries) {
    lines.push(`| ${entry.no} | ${entry.stratum} |  |  |  |`);
  }
  lines.push("");
  return lines.join("\n");
}

function main(argv: string[]): number {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      root: { type: "string", default: join(homedir(), ".pi", "dispatch") },
      out: { type: "string", default: join("docs", "sample-pack") },
      size: { type: "string", default: "24" },
    },
  });
  const root = parsed.values.root;
  const outDir = parsed.values.out;
  const size = Number(parsed.values.size);
  if (!existsSync(root)) {
    console.error(`派发根目录不存在：${root}`);
    return 2;
  }
  if (!Number.isInteger(size) || size <= 0) {
    console.error(`--size 需要正整数：${parsed.values.size}`);
    return 2;
  }

  const collected = collectRecords(root);
  const rows = collected.map((item) => evaluateRecord(item.record, item.bucket, item.logText));
  const records = new Map(
    collected.map((item) => [
      `${item.bucket}/${item.record.id}`,
      {
        report: item.record.report,
        logText: item.logText,
      },
    ]),
  );
  const entries = buildSamplePack(rows, records, size);
  if (entries.length === 0) {
    console.error("没有可抽样的记录（需要 truth=null 且有日志的行）");
    return 1;
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, "samples.jsonl"),
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  );
  writeFileSync(join(outDir, "annotation-table.md"), annotationTable(entries));
  const byStratum = new Map<string, number>();
  for (const entry of entries) {
    byStratum.set(entry.stratum, (byStratum.get(entry.stratum) ?? 0) + 1);
  }
  console.log(`抽检包 ${entries.length} 条 → ${outDir}`);
  console.log(`分层 ${JSON.stringify(Object.fromEntries(byStratum))}`);
  console.log("注意：samples.jsonl 已脱敏，但仍是真实会话的摘要——提交前过 pnpm check:privacy");
  return 0;
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}
