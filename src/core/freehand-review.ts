import { isSafeRelativePath, type DiffFile } from "./freehand-snapshot.ts";
import type { TaskRecord } from "./record-types.ts";
import { isTerminal } from "./task-types.ts";

export type SnapshotState = "changes" | "no-changes" | "unavailable";

export interface FreehandReviewCard {
  kind: "freehand-snapshot-diff";
  schemaVersion: 1;
  reviewKind: "freehand-snapshot-diff";
  taskId: string;
  status: string;
  snapshotState: SnapshotState;
  files: Array<{
    path: string;
    status: string;
    added: number;
    deleted: number;
    binary: boolean;
  }>;
  totalFiles: number;
  totalAdded: number;
  totalDeleted: number;
  cut: boolean;
  unavailableReason?: string;
  skippedParams?: string[];
  patchPath?: string;
  notes: string[];
}

export type ReviewDiffOutcome =
  | {
      ok: true;
      files: DiffFile[];
      cut: boolean;
      totalFiles?: number;
      totalAdded?: number;
      totalDeleted?: number;
    }
  | { ok: false; code: string; reason?: string }
  | { anchorMissing: true };

const BASE_REVIEW_NOTE =
  "基于 Freehand 快照的文件变更对账（快照覆盖范围外的 .gitignore/大文件改动不在内，非模型自述判词）";

const ABSOLUTE_PATH_RE =
  /(^|[\s(（:：，,])\/[^\s/，。；:：,;:'"()（）[\]<>]+(?:\/[^\s/，。；:：,;:'"()（）[\]<>]+)*\/?/g;
// oxlint-disable-next-line no-control-regex -- 清洗不可见控制字符本身
const C0_CONTROL_RE = /[\u0000-\u001F\u007F]+/g;
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069]/g;

/** 把原因压成单行、抹掉控制/双向符与绝对路径、限长 ≤200 码点。 */
export function sanitizeReviewReason(text: string): string {
  const withoutC0 = text.replaceAll(C0_CONTROL_RE, " ");
  const withoutBidi = withoutC0.replaceAll(BIDI_CONTROL_RE, "");
  const withPlaceholder = withoutBidi.replaceAll(ABSOLUTE_PATH_RE, "$1<路径>");
  const singleLine = withPlaceholder.replaceAll(/\s+/g, " ").trim();
  const limited = Array.from(singleLine).slice(0, 200).join("").trim();
  return limited.length > 0 ? limited : "快照回查失败";
}

export function buildFreehandReview(input: {
  taskId: string;
  status: string;
  skippedParams?: string[];
  diffOutcome: ReviewDiffOutcome;
}): FreehandReviewCard {
  const outcome = input.diffOutcome;
  const base = {
    kind: "freehand-snapshot-diff" as const,
    schemaVersion: 1 as const,
    reviewKind: "freehand-snapshot-diff" as const,
    taskId: input.taskId,
    status: input.status,
    ...(input.skippedParams !== undefined && input.skippedParams.length > 0
      ? { skippedParams: [...input.skippedParams] }
      : {}),
    notes: [BASE_REVIEW_NOTE],
  };

  if ("anchorMissing" in outcome) {
    return {
      ...base,
      snapshotState: "unavailable",
      files: [],
      totalFiles: 0,
      totalAdded: 0,
      totalDeleted: 0,
      cut: false,
      unavailableReason: sanitizeReviewReason("任务没有可用的快照检查点锚"),
    };
  }
  if (!outcome.ok) {
    const rawReason = outcome.reason !== undefined ? outcome.reason : outcome.code;
    return {
      ...base,
      snapshotState: "unavailable",
      files: [],
      totalFiles: 0,
      totalAdded: 0,
      totalDeleted: 0,
      cut: false,
      unavailableReason: sanitizeReviewReason(rawReason),
    };
  }

  const files = outcome.files.map((f) => ({
    path: f.path,
    status: f.status,
    added: f.added,
    deleted: f.deleted,
    binary: f.binary,
  }));
  let totalAdded = 0;
  let totalDeleted = 0;
  for (const f of files) {
    totalAdded += f.added;
    totalDeleted += f.deleted;
  }
  return {
    ...base,
    snapshotState: files.length > 0 ? "changes" : "no-changes",
    files,
    totalFiles: files.length,
    totalAdded,
    totalDeleted,
    cut: outcome.cut,
  };
}

export function formatFreehandReviewText(
  card: FreehandReviewCard,
  opts?: { maxFiles?: number },
): string {
  const maxFiles = opts?.maxFiles ?? 20;
  const shortId = card.taskId.slice(0, 8);
  const lines: string[] = [];
  if (card.snapshotState === "changes") {
    lines.push(
      `【快照审查】任务 ${shortId}（${card.status}）快照内改动 ${card.totalFiles} 个文件（+${card.totalAdded} / -${card.totalDeleted}）`,
    );
  } else if (card.snapshotState === "no-changes") {
    lines.push(
      `【快照审查】任务 ${shortId}（${card.status}）快照覆盖范围内 0 文件改动（只读或未改快照内文件）`,
    );
  } else {
    lines.push(
      `【快照审查】任务 ${shortId}（${card.status}）快照回查不可用：${card.unavailableReason ?? "未知原因"}`,
    );
  }

  if (card.snapshotState === "changes") {
    for (const file of card.files.slice(0, maxFiles)) {
      const stat = file.binary ? "(binary)" : `(+${file.added}/-${file.deleted})`;
      lines.push(`  ${file.status} ${file.path} ${stat}`);
    }
    if (card.files.length > maxFiles) {
      lines.push(`…另有 ${card.files.length - maxFiles} 个文件未列出`);
    }
  }

  if (card.skippedParams !== undefined && card.skippedParams.length > 0) {
    lines.push(`（本单已跳过保护参数：${card.skippedParams.join("、")}——相关保护未生效）`);
  }
  if (card.cut) {
    lines.push("（diff 文本已按上限截断，请用完整 diff 文件核对全部改动）");
  }
  if (card.patchPath !== undefined && card.patchPath !== "") {
    lines.push(`完整 diff 文件：${card.patchPath}`);
  }
  for (const note of card.notes) {
    lines.push(`备注：${note}`);
  }
  lines.push(`可用 /freehand diff ${shortId} 查看完整 diff；/freehand undo ${shortId} 预览回滚`);
  return lines.join("\n");
}

export type ParsedFreehandReviewArgs =
  | { kind: "switch" }
  | { kind: "diff"; taskId: string; path?: string; now?: boolean }
  | { kind: "review"; taskId?: string }
  | { kind: "error"; message: string };

const USAGE_DIFF = "用法：/freehand diff <taskId> [相对路径] [--now]";
const USAGE_REVIEW = "用法：/freehand review [taskId]";
const SAFE_TASK_ID_RE = /^[A-Za-z0-9_-]{4,}$/;

export function parseFreehandReviewArgs(raw: string): ParsedFreehandReviewArgs {
  const trimmed = raw.trim();
  const tokens = trimmed === "" ? [] : trimmed.split(/\s+/);
  const first = tokens[0];
  if (first !== "diff" && first !== "review" && first !== "undo") {
    return { kind: "switch" };
  }
  if (first === "diff") {
    const taskId = tokens[1];
    if (taskId === undefined || !SAFE_TASK_ID_RE.test(taskId)) {
      return { kind: "error", message: USAGE_DIFF };
    }
    let filePath: string | undefined;
    let now = false;
    for (const token of tokens.slice(2)) {
      if (token === "--now") {
        if (now) return { kind: "error", message: USAGE_DIFF };
        now = true;
        continue;
      }
      if (token.startsWith("-")) return { kind: "error", message: USAGE_DIFF };
      if (filePath !== undefined || !isSafeRelativePath(token)) {
        return { kind: "error", message: USAGE_DIFF };
      }
      filePath = token;
    }
    return {
      kind: "diff",
      taskId,
      ...(filePath !== undefined ? { path: filePath } : {}),
      ...(now ? { now: true } : {}),
    };
  }
  if (first === "review") {
    if (tokens.length > 2) return { kind: "error", message: USAGE_REVIEW };
    const taskId = tokens[1];
    if (taskId !== undefined) {
      if (!SAFE_TASK_ID_RE.test(taskId)) return { kind: "error", message: USAGE_REVIEW };
      return { kind: "review", taskId };
    }
    return { kind: "review" };
  }
  if (first === "undo") {
    return {
      kind: "error",
      message: "用法：/freehand undo <taskId> [confirm]（预览确认后回滚该单快照内文件改动）",
    };
  }
  return { kind: "switch" };
}

export function pickTaskByIdOrPrefix(
  records: readonly TaskRecord[],
  taskIdOrPrefix: string,
):
  | { ok: true; record: TaskRecord }
  | { ok: false; code: "not-found" | "ambiguous"; message: string } {
  const exact = records.find((r) => r.id === taskIdOrPrefix);
  if (exact !== undefined) return { ok: true, record: exact };
  const candidates =
    taskIdOrPrefix.length >= 4 ? records.filter((r) => r.id.startsWith(taskIdOrPrefix)) : [];
  if (candidates.length === 0) {
    return {
      ok: false,
      code: "not-found",
      message: `未找到匹配「${taskIdOrPrefix}」的任务`,
    };
  }
  if (candidates.length > 1) {
    return {
      ok: false,
      code: "ambiguous",
      message: `taskId 前缀「${taskIdOrPrefix}」匹配多个任务（${candidates
        .map((c) => c.id.slice(0, 8))
        .join("、")}），请给更完整 id`,
    };
  }
  const only = candidates[0]!;
  return { ok: true, record: only };
}

export interface FreehandReviewRunnerDeps {
  runDiff: (input: {
    sessionDir: string;
    workdir: string;
    commit: string;
    to: string;
    freehandHome?: string;
    path?: string;
    maxChars?: number;
    now?: boolean;
  }) => Promise<
    | { ok: true; files: DiffFile[]; cut: boolean; patch: string }
    | { ok: false; code: string; reason?: string }
  >;
  writePatch: (input: {
    taskId: string;
    patch: string;
  }) => Promise<{ ok: true; path: string } | { ok: false }>;
}

export interface FreehandReviewCandidate {
  taskId: string;
  label: string;
  record: TaskRecord;
}

export interface FreehandReviewExecResult {
  text: string;
  persisted: boolean;
  card?: FreehandReviewCard;
}

function finishSortKey(r: TaskRecord): number {
  return r.finishedAt === undefined ? 0 : r.finishedAt;
}

export async function executeFreehandReviewCommand(input: {
  parsed:
    | { kind: "diff"; taskId: string; path?: string; now?: boolean }
    | { kind: "review"; taskId?: string };
  records: TaskRecord[];
  nowMs: number;
  deps: FreehandReviewRunnerDeps;
  selectTask?: (candidates: FreehandReviewCandidate[]) => Promise<string | undefined>;
  freehandHome?: string;
  workdirFallback?: string;
}): Promise<FreehandReviewExecResult> {
  let targetId: string;
  const requestedId = input.parsed.taskId;
  if (requestedId !== undefined) {
    targetId = requestedId;
  } else {
    const recent = input.records
      .filter((r) => r.backend === "freehand" && isTerminal(r.status))
      .sort((a, b) => finishSortKey(b) - finishSortKey(a))
      .slice(0, 20);
    if (input.selectTask === undefined) {
      return {
        text: "非交互环境请显式给 taskId：/freehand review <taskId>",
        persisted: false,
      };
    }
    const options: FreehandReviewCandidate[] = recent.map((r) => ({
      taskId: r.id,
      label: `${r.id.slice(0, 8)} · ${r.status} · ${r.task.slice(0, 30)}`,
      record: r,
    }));
    const chosen = await input.selectTask(options);
    if (chosen === undefined) return { text: "已取消选择", persisted: false };
    targetId = chosen;
  }

  const found = pickTaskByIdOrPrefix(input.records, targetId);
  if (!found.ok) return { text: found.message, persisted: false };
  const record = found.record;

  if (record.backend !== "freehand") {
    if (record.requestedBackend === "freehand") {
      return {
        text: "该任务因 Freehand 异常已降级 pi 执行（无 Freehand 快照），请用 git diff 查看",
        persisted: false,
      };
    }
    return { text: "该任务由 pi 执行，不是 Freehand 任务", persisted: false };
  }
  if (record.freehandSnapshot === undefined) {
    return {
      text: "该 Freehand 任务没有可用的快照检查点锚（可能是只读零检查点、快照超时或升级前任务）",
      persisted: false,
    };
  }

  const anchor = record.freehandSnapshot;
  const pathFilter = input.parsed.kind === "diff" ? input.parsed.path : undefined;
  const nowDiff = input.parsed.kind === "diff" && input.parsed.now === true;
  let outcome: ReviewDiffOutcome;
  let patchText = "";
  try {
    const raw = await input.deps.runDiff({
      sessionDir: anchor.sessionDir,
      workdir: record.workCwd ?? input.workdirFallback ?? "",
      commit: anchor.commit,
      to: anchor.end,
      ...(input.freehandHome !== undefined ? { freehandHome: input.freehandHome } : {}),
      ...(pathFilter !== undefined ? { path: pathFilter } : {}),
      ...(nowDiff ? { now: true } : {}),
    });
    if (raw.ok) {
      outcome = { ok: true, files: raw.files, cut: raw.cut };
      patchText = raw.patch;
    } else {
      outcome = {
        ok: false,
        code: raw.code,
        ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
      };
    }
  } catch (err) {
    outcome = {
      ok: false,
      code: "run-diff-threw",
      reason: err instanceof Error ? err.message : "run-diff-threw",
    };
  }

  const card = buildFreehandReview({
    taskId: record.id,
    status: record.status,
    ...(record.skippedParams !== undefined ? { skippedParams: record.skippedParams } : {}),
    diffOutcome: outcome,
  });

  if (patchText !== "") {
    try {
      const written = await input.deps.writePatch({ taskId: record.id, patch: patchText });
      if (written.ok) card.patchPath = written.path;
      else card.notes.push("完整 diff 落盘不可用");
    } catch {
      card.notes.push("完整 diff 落盘不可用");
    }
  }

  const formatted = formatFreehandReviewText(card, { maxFiles: 20 });
  return {
    text: nowDiff
      ? `【实时对比：回合结束快照 end → 当前工作目录（含回合结束后的改动，非回合纯净 diff）】\n${formatted}`
      : formatted,
    persisted: true,
    card,
  };
}
