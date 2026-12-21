// playbook 的蒸馏入口：读记录 → 统计 → 选条目 → 原子写。
//
// 封顶、筛选、格式校验全部发生在这里（playbook.md 落盘前裁好）；
// core 注入时只读文本、不解析。CLI（src/bin/playbook.ts）与会话内工具
// （src/index.ts 的 dispatch_playbook）共用这一个入口。
//
// 条目分两类：统计条目（refresh 生成，重刷覆盖）与手动条目（人写的，refresh 保留）。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ResolvedConfig } from "../core/config.ts";
import { readRecordsDir } from "../core/storage.ts";
import { encodeBucket } from "../core/storage/paths.ts";
import {
  parsePlaybook,
  renderPlaybook,
  selectEntries,
  type PlaybookCap,
  type PlaybookEntry,
} from "./format.ts";
import { distillStats, type DistillStats, type StatsGroup } from "./stats.ts";

/** 扩展与 CLI 共用的存储根（与 src/index.ts 的装配同一处：~/.pi/dispatch）。 */
export function defaultRootDir(env: NodeJS.ProcessEnv = process.env): string {
  return (env.HOME ?? "~") + "/.pi/dispatch";
}

export interface PlaybookPaths {
  bucketDir: string;
  recordsDir: string;
  playbookPath: string;
}

/** 桶目录定位：纯函数（encodeBucket），不碰 Storage class。 */
export function playbookPaths(rootDir: string, projectRoot: string): PlaybookPaths {
  const bucketDir = join(rootDir, encodeBucket(projectRoot));
  return {
    bucketDir,
    recordsDir: join(bucketDir, "records"),
    playbookPath: join(bucketDir, "playbook.md"),
  };
}

/** 现有 playbook.md 解析失败时抛这个：错误带行号，文件不动（不覆盖人写的内容）。 */
export class PlaybookFormatError extends Error {
  readonly errors: Array<{ line: number; message: string }>;
  constructor(errors: Array<{ line: number; message: string }>) {
    super(
      `playbook.md 格式错误：\n${errors.map((e) => `  第 ${e.line} 行：${e.message}`).join("\n")}`,
    );
    this.name = "PlaybookFormatError";
    this.errors = errors;
  }
}

/** 依据列表在条目里的展示上限：完整 taskId 列表在 DistillStats 里，条目只挂前几条。 */
const MAX_EVIDENCE_IDS = 5;

function statsText(group: StatsGroup): string {
  const base = `模型 ${group.model} · 类别 ${group.category} · 判词 ${group.deliverable} · 共 ${group.count} 单`;
  return group.lastVerifiedAt !== undefined
    ? `${base}（最近 verified ${new Date(group.lastVerifiedAt).toISOString().slice(0, 10)}）`
    : base;
}

/** 统计组 → 统计条目。文本只陈述统计事实（组、数、最近 verified），不做归因。 */
export function statsToEntries(stats: DistillStats): PlaybookEntry[] {
  return stats.groups.map((group) => ({
    kind: "stats" as const,
    text: statsText(group),
    taskIds: group.taskIds.slice(0, MAX_EVIDENCE_IDS),
    ...(group.lastVerifiedAt !== undefined ? { verifiedAt: group.lastVerifiedAt } : {}),
  }));
}

/** 读现有文件里的手动条目。文件不在 = 没有；解析失败 = 抛 PlaybookFormatError（不写盘）。 */
function readManualEntries(playbookPath: string): PlaybookEntry[] {
  if (!existsSync(playbookPath)) return [];
  const parsed = parsePlaybook(readFileSync(playbookPath, "utf8"));
  if (!parsed.ok) throw new PlaybookFormatError(parsed.errors);
  return parsed.entries.filter((entry) => entry.kind === "manual");
}

/** 原子写：先写 .tmp 再 rename（照 persistRecord 的模式）——写一半崩了不留半个文件。 */
function writeAtomic(playbookPath: string, markdown: string): void {
  mkdirSync(dirname(playbookPath), { recursive: true });
  writeFileSync(`${playbookPath}.tmp`, markdown, "utf8");
  renameSync(`${playbookPath}.tmp`, playbookPath);
}

/**
 * cap 的单一入口：config 覆盖代码默认（DEFAULT_CAP），没配就留空让 selectEntries 落回默认。
 * 会话内的 dispatch_playbook 工具与 CLI 都走它——两处口径不许各写一套。
 */
export function resolvePlaybookCap(config: ResolvedConfig): Partial<PlaybookCap> {
  return {
    ...(config.playbookMaxEntries !== undefined ? { maxEntries: config.playbookMaxEntries } : {}),
    ...(config.playbookMaxChars !== undefined ? { maxChars: config.playbookMaxChars } : {}),
  };
}

export interface RefreshResult {
  path: string;
  totalRecords: number;
  groups: number;
  manualKept: number;
  selected: number;
  dropped: number;
}

/**
 * 重刷 playbook.md：读 records → distill → 保留手动条目 + 重新生成统计条目 →
 * selectEntries 裁到上限 → 原子写。同样的记录刷两次，文件逐字节相同。
 */
export function refreshPlaybook(
  recordsDir: string,
  playbookPath: string,
  cap: Partial<PlaybookCap> = {},
): RefreshResult {
  const { records } = readRecordsDir(recordsDir);
  const stats = distillStats(records);
  const manual = readManualEntries(playbookPath);
  const { selected, dropped } = selectEntries([...manual, ...statsToEntries(stats)], cap);
  writeAtomic(playbookPath, renderPlaybook(selected, stats));
  return {
    path: playbookPath,
    totalRecords: stats.totalRecords,
    groups: stats.groups.length,
    manualKept: manual.length,
    selected: selected.length,
    dropped: dropped.length,
  };
}

export interface PruneResult {
  path: string;
  kept: number;
  dropped: number;
}

/**
 * 重裁现有 playbook.md：不重新蒸馏（统计条目保持原样），只把文件按上限重选一遍。
 * 人手动加条目加爆了，用它收回到 20 条 / 2000 字符以内。
 */
export function prunePlaybook(
  recordsDir: string,
  playbookPath: string,
  cap: Partial<PlaybookCap> = {},
): PruneResult {
  if (!existsSync(playbookPath)) throw new Error(`playbook.md 不存在：${playbookPath}`);
  const parsed = parsePlaybook(readFileSync(playbookPath, "utf8"));
  if (!parsed.ok) throw new PlaybookFormatError(parsed.errors);
  const { records } = readRecordsDir(recordsDir);
  const stats = distillStats(records);
  const { selected, dropped } = selectEntries(parsed.entries, cap);
  writeAtomic(playbookPath, renderPlaybook(selected, stats));
  return { path: playbookPath, kept: selected.length, dropped: dropped.length };
}
