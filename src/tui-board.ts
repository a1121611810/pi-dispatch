// L1 看板的纯投影与按显示列宽渲染：不碰盘、不 import pi。
// 行数自守 ≤9（宿主 string[] 超 10 行才硬切，组件工厂不切片，所以这里两道都守）。

import type { TaskRecord } from "./core/record-types.ts";
import type { TaskStatus } from "./core/task-types.ts";

export const WIDGET_MAX_LINES = 9;

/** 主方戳：引擎派发时盖 ownerPid=process.pid + ownerStartMs=processStartMs(pid)。 */
export interface TuiOwner {
  pid: number;
  startMs: number;
}

/**
 * 本会话记录 = 主方戳两个都对（与引擎 restore 判活同口径）。
 * restore 装回的历史记录、同项目别家进程的记录，全部排除——不污染面板计数。
 */
export function isSessionRecord(record: TaskRecord, owner: TuiOwner): boolean {
  return record.ownerPid === owner.pid && record.ownerStartMs === owner.startMs;
}

export type BoardBucket =
  | "decision"
  | "failed"
  | "paused"
  | "reviewing"
  | "running"
  | "queued"
  | "done";

export interface WorkflowSummary {
  done: number;
  total: number;
  workMs?: number;
}

export interface BoardRow {
  taskId: string;
  shortId: string;
  bucket: BoardBucket;
  round: number;
  title: string;
  doneWhenCount: number;
  deliverable?: string;
  steps?: { done: number; total: number };
  workMs?: number;
  waitMs?: number;
  statusHint?: string;
}

export interface BoardModel {
  rows: BoardRow[];
  counts: Record<BoardBucket, number>;
  doneCount: number;
  lastDone?: BoardRow;
  /** false = 全终态，看板整体清屏。 */
  active: boolean;
}

const BUCKET_ORDER: Readonly<Record<BoardBucket, number>> = {
  decision: 0,
  failed: 1,
  paused: 2,
  reviewing: 3,
  running: 4,
  queued: 5,
  done: 6,
};

const BUCKET_LABEL: Readonly<Record<BoardBucket, string>> = {
  decision: "◇ 待你拍板",
  failed: "✕ 失败",
  paused: "Ⅱ 已暂停",
  reviewing: "◌ 复核中",
  running: "● 进行中",
  queued: "· 排队",
  done: "✓ 已完成",
};

const BUCKET_SHORT: Readonly<Record<BoardBucket, string>> = {
  decision: "待拍板",
  failed: "失败",
  paused: "暂停",
  reviewing: "复核",
  running: "进行中",
  queued: "排队",
  done: "完成",
};

export function firstLine(task: string): string {
  return task.split("\n", 1)[0]?.trim() ?? "";
}

/** CJK / 全角 / 常见 emoji 计 2 列，组合符与控制字符计 0，其余计 1。 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || (cp >= 0x300 && cp <= 0x36f)) continue;
    width += isWide(cp) ? 2 : 1;
  }
  return width;
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** 按显示列宽尾部省略：超宽时砍到 maxCols-1 列再加 …，保证结果不折行。 */
export function truncateToWidth(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (displayWidth(text) <= maxCols) return text;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const cw = displayWidth(ch);
    if (used + cw > maxCols - 1) break;
    out += ch;
    used += cw;
  }
  return out + "…";
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}m${String(sec).padStart(2, "0")}s` : `${sec}s`;
}

function costHint(record: TaskRecord): string | undefined {
  const hints: string[] = [];
  if (record.budgetExhausted) hints.push("预算到点");
  if (record.thinking?.adjusted && record.thinking.requested && record.thinking.effective)
    hints.push(`档位 ${record.thinking.requested}→${record.thinking.effective}`);
  return hints.length > 0 ? hints.join("｜") : undefined;
}

function bucketOf(record: TaskRecord, reviewingIds: ReadonlySet<string>): BoardBucket {
  switch (record.status as TaskStatus) {
    case "awaiting_review":
      return record.coordinator?.enabled === true && reviewingIds.has(record.id)
        ? "reviewing"
        : "decision";
    case "failed":
    case "lost":
      return "failed";
    case "paused":
      return "paused";
    case "running":
    case "stopping":
      return "running";
    default:
      return "queued";
  }
}

export function projectBoard(
  records: readonly TaskRecord[],
  owner: TuiOwner,
  reviewingIds: ReadonlySet<string> = new Set(),
  workflowSummary?: (r: TaskRecord) => WorkflowSummary | undefined,
  now = Date.now(),
): BoardModel {
  const mine = records.filter((r) => isSessionRecord(r, owner));
  const doneRecords = mine
    .filter((r) => r.status === "succeeded" || r.status === "canceled")
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0) || a.id.localeCompare(b.id));
  const last = doneRecords[0];
  const lastDone: BoardRow | undefined = last
    ? {
        taskId: last.id,
        shortId: last.id.slice(0, 8),
        bucket: "done",
        round: last.round ?? 1,
        title: firstLine(last.task),
        doneWhenCount: last.doneWhen?.length ?? 0,
        ...(last.startedAt !== undefined && last.finishedAt !== undefined
          ? { workMs: Math.max(0, last.finishedAt - last.startedAt) }
          : {}),
      }
    : undefined;
  const counts: Record<BoardBucket, number> = {
    decision: 0,
    failed: 0,
    paused: 0,
    reviewing: 0,
    running: 0,
    queued: 0,
    done: doneRecords.length,
  };
  const activeRecords = mine.filter(
    (r) =>
      r.status === "running" ||
      r.status === "stopping" ||
      r.status === "queued" ||
      r.status === "awaiting_review" ||
      r.status === "paused" ||
      r.status === "failed" ||
      r.status === "lost",
  );
  const hasUnfinished = activeRecords.some((r) => r.status !== "failed" && r.status !== "lost");
  if (!hasUnfinished) {
    return {
      rows: [],
      counts,
      doneCount: doneRecords.length,
      ...(lastDone ? { lastDone } : {}),
      active: false,
    };
  }

  const byAge = (a: TaskRecord, b: TaskRecord): number =>
    (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id);
  const sorted = [...activeRecords].sort(
    (a, b) =>
      BUCKET_ORDER[bucketOf(a, reviewingIds)] - BUCKET_ORDER[bucketOf(b, reviewingIds)] ||
      byAge(a, b),
  );
  const rows = sorted.map((r): BoardRow => {
    const bucket = bucketOf(r, reviewingIds);
    counts[bucket] += 1;
    const round = r.round ?? 1;
    // 协调者关闭时不读 workflowPath；R2+ 按 v3 诚实降级为续跑中，不拿 R1 旧树冒充进度。
    const wf =
      bucket === "running" && round === 1 && r.coordinator?.enabled === true
        ? workflowSummary?.(r)
        : undefined;
    const cost = costHint(r);
    const statusHint =
      cost ??
      ((bucket === "failed" || bucket === "paused") && r.stopReason ? r.stopReason : undefined);
    return {
      taskId: r.id,
      shortId: r.id.slice(0, 8),
      bucket,
      round,
      title: firstLine(r.task),
      doneWhenCount: r.doneWhen?.length ?? 0,
      ...(r.deliverable ? { deliverable: r.deliverable } : {}),
      ...(wf ? { steps: { done: wf.done, total: wf.total } } : {}),
      ...(wf?.workMs !== undefined
        ? { workMs: wf.workMs }
        : bucket === "running" && r.startedAt !== undefined
          ? { workMs: Math.max(0, now - r.startedAt) }
          : {}),
      ...(bucket === "decision"
        ? { waitMs: Math.max(0, now - (r.finishedAt ?? r.startedAt ?? now)) }
        : {}),
      ...(statusHint ? { statusHint } : {}),
    };
  });
  return {
    rows,
    counts,
    doneCount: doneRecords.length,
    ...(lastDone ? { lastDone } : {}),
    active: true,
  };
}

function stepText(row: BoardRow, graphical: boolean): string {
  if (!row.steps) return "";
  const { done, total } = row.steps;
  if (!graphical) return `步骤 ${done}/${total}`;
  const filled = Math.max(0, Math.min(total, done));
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, total - filled))} ${done}/${total}`;
}

function rowLine(row: BoardRow, tier: 0 | 1 | 2, width: number): string {
  const label = BUCKET_LABEL[row.bucket];
  const idPart = `#${row.shortId}`;
  if (tier === 2) return truncateToWidth(`${label} ${idPart} · ${row.title}`, width);
  const showRound = row.round > 1;
  const head = `${label} ${idPart}${showRound ? ` R${row.round}` : ""}`;
  const tail = tier === 0 ? ` → /dispatch #${row.shortId}` : "";
  let meta = "";
  if (row.bucket === "decision") {
    const parts = [
      row.deliverable,
      row.doneWhenCount > 0 ? `${row.doneWhenCount} 条验收` : "",
      row.waitMs !== undefined ? `已等 ${formatDuration(row.waitMs)}` : "",
    ].filter(Boolean);
    if (parts.length > 0) meta = ` · ${parts.join(" · ")}`;
  } else if (row.bucket === "reviewing") {
    meta = row.doneWhenCount > 0 ? ` · 核对 ${row.doneWhenCount} 条验收` : "";
  } else if (row.bucket === "running") {
    const parts = [
      stepText(row, tier === 0),
      row.workMs !== undefined && tier === 0 ? `净工作 ${formatDuration(row.workMs)}` : "",
    ].filter(Boolean);
    if (parts.length > 0) meta = ` · ${parts.join(" · ")}`;
  } else if (row.bucket === "failed" || row.bucket === "paused") {
    if (row.statusHint) meta = ` · ${row.statusHint}`;
  }
  const cost =
    row.bucket !== "failed" && row.bucket !== "paused" && row.statusHint
      ? `｜${row.statusHint}`
      : "";
  return truncateToWidth(`${head}${meta} · ${row.title}${cost}${tail}`, width);
}

/**
 * 把看板模型渲染成 ≤9 行字符串：常态 3–6 行；已完成折叠行固定占最后一行不被挤掉；
 * <48 列退化为单行汇总。返回空数组表示清屏。
 */
export function renderBoardLines(model: BoardModel, width: number): string[] {
  if (!model.active) return [];
  const safeWidth = Math.max(1, Math.floor(width));
  if (safeWidth < 48) {
    const parts = (["decision", "failed", "paused", "reviewing", "running", "queued"] as const)
      .filter((b) => model.counts[b] > 0)
      .map((b) => `${model.counts[b]} ${BUCKET_SHORT[b]}`);
    return [truncateToWidth(`${parts.join(" · ")} · /dispatch`, safeWidth)];
  }
  const tier: 0 | 1 | 2 = safeWidth >= 84 ? 0 : safeWidth >= 64 ? 1 : 2;
  const headParts = (["decision", "failed", "paused", "reviewing", "running", "queued"] as const)
    .filter((b) => model.counts[b] > 0)
    .map((b) => `${model.counts[b]} 项${BUCKET_LABEL[b].replace(/^\S+\s*/, "")}`);
  const header = truncateToWidth(`派单 · ${headParts.join(" · ")}`, safeWidth);

  // 排队 >1 合并为一行汇总（单个排队仍给短码直达）。
  const queued = model.rows.filter((r) => r.bucket === "queued");
  const visibleRows =
    queued.length > 1
      ? [
          ...model.rows.filter((r) => r.bucket !== "queued"),
          {
            taskId: queued[0]!.taskId,
            shortId: queued[0]!.shortId,
            bucket: "queued" as const,
            round: 1,
            title: `${queued.length} 项等座位/依赖`,
            doneWhenCount: 0,
          },
        ]
      : model.rows;
  const doneLine =
    model.doneCount > 0
      ? truncateToWidth(
          `✓ 已完成 ${model.doneCount} 项${model.lastDone ? `（最近 #${model.lastDone.shortId}${model.lastDone.workMs !== undefined ? ` · 总耗时 ${formatDuration(model.lastDone.workMs)}` : ""}）` : ""} ▸`,
          safeWidth,
        )
      : undefined;
  const total = 1 + visibleRows.length + (doneLine ? 1 : 0);
  if (total <= WIDGET_MAX_LINES) {
    return [
      header,
      ...visibleRows.map((r) => rowLine(r, tier, safeWidth)),
      ...(doneLine ? [doneLine] : []),
    ];
  }
  // 表头 + 末行恒占两行 ⇒ 正文最多 7 行（没有已完成行时也一样，守住 ≤9 行）。
  const bodyBudget = WIDGET_MAX_LINES - 2;
  const hidden = visibleRows.length - bodyBudget;
  const lastLine = doneLine
    ? truncateToWidth(`${doneLine} · 另 ${hidden} 项 ▸`, safeWidth)
    : truncateToWidth(`… 还有 ${hidden} 项（/dispatch 查看）`, safeWidth);
  return [
    header,
    ...visibleRows.slice(0, bodyBudget).map((r) => rowLine(r, tier, safeWidth)),
    lastLine,
  ];
}
