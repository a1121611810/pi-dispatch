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

/** 协调者时间线节点：按 dependsOn 串起的任务及其绝对层级（根为 0）。 */
export interface TimelineNode {
  taskId: string;
  shortId: string;
  title: string;
  status: TaskStatus;
  bucket: BoardBucket;
  round: number;
  /** 已解析到本会话内的父任务 id（去重，保持声明序）。 */
  parents: string[];
  /** dependsOn 里指不到本会话任务的 id（断链/未知）。 */
  missingDeps: string[];
  /** 处于环上（含自依赖）：深度已安全截断，不递归。 */
  cycle: boolean;
  depth: number;
  steps?: { done: number; total: number };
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
  /** 有 dependsOn 依赖边时给出按父→子排序的协调者时间线；无依赖时缺省。 */
  timeline?: TimelineNode[];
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

function timelineBucketOf(record: TaskRecord, reviewingIds: ReadonlySet<string>): BoardBucket {
  if (record.status === "succeeded" || record.status === "canceled") return "done";
  return bucketOf(record, reviewingIds);
}

/**
 * 按 TaskRecord.dependsOn 把本会话任务串成协调者时间线/树。
 * 父先于子；多父取最大深度；未知依赖进 missingDeps；环路标 cycle 并断边，不递归死循环。
 */
export function buildCoordinatorTimeline(
  records: readonly TaskRecord[],
  owner: TuiOwner,
  reviewingIds: ReadonlySet<string> = new Set(),
  workflowSummary?: (r: TaskRecord) => WorkflowSummary | undefined,
): TimelineNode[] {
  const mine = records.filter((r) => isSessionRecord(r, owner));
  const byId = new Map(mine.map((r) => [r.id, r]));
  const drafts = new Map<
    string,
    { record: TaskRecord; parents: string[]; missingDeps: string[]; cycle: boolean; depth: number }
  >();
  for (const r of mine) {
    const deps = Array.isArray(r.dependsOn) ? r.dependsOn : [];
    const parents: string[] = [];
    const missingDeps: string[] = [];
    for (const dep of deps) {
      if (typeof dep !== "string") continue;
      if (byId.has(dep)) {
        if (!parents.includes(dep)) parents.push(dep);
      } else if (!missingDeps.includes(dep)) {
        missingDeps.push(dep);
      }
    }
    drafts.set(r.id, { record: r, parents, missingDeps, cycle: false, depth: 0 });
  }
  const ordered: string[] = [];
  const state = new Map<string, 1 | 2>();
  const visit = (id: string, stack: string[]): number => {
    const existing = state.get(id);
    const draft = drafts.get(id)!;
    if (existing === 2) return draft.depth;
    if (existing === 1) {
      const from = stack.indexOf(id);
      for (const s of from >= 0 ? stack.slice(from) : [id]) drafts.get(s)!.cycle = true;
      draft.cycle = true;
      return draft.depth;
    }
    state.set(id, 1);
    stack.push(id);
    let depth = 0;
    for (const parent of draft.parents) {
      if (parent === id) {
        draft.cycle = true;
        continue;
      }
      if (state.get(parent) === 1) {
        const from = stack.indexOf(parent);
        for (const s of from >= 0 ? stack.slice(from) : [parent]) drafts.get(s)!.cycle = true;
        draft.cycle = true;
        continue;
      }
      const parentDepth = visit(parent, stack) + 1;
      if (parentDepth > depth) depth = parentDepth;
    }
    draft.depth = depth;
    stack.pop();
    state.set(id, 2);
    ordered.push(id);
    return depth;
  };
  const roots = [...mine].sort(
    (a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id),
  );
  for (const r of roots) {
    if (!state.has(r.id)) visit(r.id, []);
  }
  return ordered.map((id): TimelineNode => {
    const draft = drafts.get(id)!;
    const r = draft.record;
    const round = r.round ?? 1;
    const bucket = timelineBucketOf(r, reviewingIds);
    const wf = r.coordinator?.enabled === true && round === 1 ? workflowSummary?.(r) : undefined;
    return {
      taskId: r.id,
      shortId: r.id.slice(0, 8),
      title: firstLine(r.task),
      status: r.status,
      bucket,
      round,
      parents: draft.parents,
      missingDeps: draft.missingDeps,
      cycle: draft.cycle,
      depth: draft.depth,
      ...(wf ? { steps: { done: wf.done, total: wf.total } } : {}),
      ...(wf?.workMs !== undefined ? { workMs: wf.workMs } : {}),
    };
  });
}

export function projectBoard(
  records: readonly TaskRecord[],
  owner: TuiOwner,
  reviewingIds: ReadonlySet<string> = new Set(),
  workflowSummary?: (r: TaskRecord) => WorkflowSummary | undefined,
  now = Date.now(),
): BoardModel {
  const mine = records.filter((r) => isSessionRecord(r, owner));
  const summaryCache = new Map<string, WorkflowSummary | undefined>();
  const cachedSummary = workflowSummary
    ? (r: TaskRecord): WorkflowSummary | undefined => {
        if (!summaryCache.has(r.id)) summaryCache.set(r.id, workflowSummary(r));
        return summaryCache.get(r.id);
      }
    : undefined;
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
        ? cachedSummary?.(r)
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
  const hasDeps = mine.some((r) => Array.isArray(r.dependsOn) && r.dependsOn.length > 0);
  const timeline = hasDeps
    ? buildCoordinatorTimeline(mine, owner, reviewingIds, cachedSummary)
    : undefined;
  return {
    rows,
    counts,
    doneCount: doneRecords.length,
    ...(lastDone ? { lastDone } : {}),
    active: true,
    ...(timeline ? { timeline } : {}),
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

function timelineLine(node: TimelineNode, width: number): string {
  const indent = node.depth > 0 ? `${"  ".repeat(Math.min(node.depth, 3))}↳ ` : "";
  const label = BUCKET_LABEL[node.bucket];
  const parents =
    node.parents.length > 0 ? ` ← ${node.parents.map((p) => `#${p.slice(0, 8)}`).join(",")}` : "";
  const missing =
    node.missingDeps.length > 0
      ? ` · 依赖未知 ${node.missingDeps.map((d) => `#${d.slice(0, 8)}`).join(",")}`
      : "";
  const cycle = node.cycle ? " ↻循环" : "";
  const steps = node.steps ? ` · 步骤 ${node.steps.done}/${node.steps.total}` : "";
  return truncateToWidth(
    `${indent}${label} #${node.shortId}${steps} · ${node.title}${parents}${missing}${cycle}`,
    width,
  );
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

  const doneLine =
    model.doneCount > 0
      ? truncateToWidth(
          `✓ 已完成 ${model.doneCount} 项${model.lastDone ? `（最近 #${model.lastDone.shortId}${model.lastDone.workMs !== undefined ? ` · 总耗时 ${formatDuration(model.lastDone.workMs)}` : ""}）` : ""} ▸`,
          safeWidth,
        )
      : undefined;

  // 有 dependsOn 依赖边时按父→子层级渲染协调者时间线。
  if (model.timeline) {
    const parentIds = new Set(model.timeline.flatMap((n) => n.parents));
    const visible = model.timeline.filter(
      (n) => n.bucket !== "done" || n.parents.length > 0 || parentIds.has(n.taskId),
    );
    const timelineTotal = 1 + visible.length + (doneLine ? 1 : 0);
    if (timelineTotal <= WIDGET_MAX_LINES) {
      return [
        header,
        ...visible.map((n) => timelineLine(n, safeWidth)),
        ...(doneLine ? [doneLine] : []),
      ];
    }
    const timelineBudget = WIDGET_MAX_LINES - 2;
    const hiddenTimeline = visible.length - timelineBudget;
    const lastTimeline = doneLine
      ? truncateToWidth(`${doneLine} · 另 ${hiddenTimeline} 项 ▸`, safeWidth)
      : truncateToWidth(`… 还有 ${hiddenTimeline} 项（/dispatch 查看）`, safeWidth);
    return [
      header,
      ...visible.slice(0, timelineBudget).map((n) => timelineLine(n, safeWidth)),
      lastTimeline,
    ];
  }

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
