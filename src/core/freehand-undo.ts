import { pickTaskByIdOrPrefix } from "./freehand-review.ts";
import type { TaskRecord } from "./record-types.ts";
import { isTerminal } from "./task-types.ts";

export const UNDO_USAGE_LINE =
  "用法：/freehand undo <taskId> [confirm]（预览确认后回滚该单快照内文件改动）";

const SAFE_TASK_ID_RE = /^[A-Za-z0-9_-]{4,}$/;

export type ParsedFreehandUndoArgs =
  | { kind: "not-undo" }
  | { kind: "undo"; taskId: string; confirm: boolean }
  | { kind: "error"; message: string };

export function parseFreehandUndoArgs(raw: string): ParsedFreehandUndoArgs {
  const trimmed = raw.trim();
  const tokens = trimmed === "" ? [] : trimmed.split(/\s+/);
  if (tokens[0] !== "undo") return { kind: "not-undo" };
  if (tokens.length > 3) return { kind: "error", message: UNDO_USAGE_LINE };
  const taskId = tokens[1];
  if (taskId === undefined || !SAFE_TASK_ID_RE.test(taskId)) {
    return { kind: "error", message: UNDO_USAGE_LINE };
  }
  const second = tokens[2];
  if (second === undefined) return { kind: "undo", taskId, confirm: false };
  if (second === "confirm" || second === "--yes") {
    return { kind: "undo", taskId, confirm: true };
  }
  return { kind: "error", message: UNDO_USAGE_LINE };
}

export interface UndoEligibilityFailure {
  ok: false;
  code: string;
  message: string;
}

function recordWorkdir(record: TaskRecord): string {
  if (record.isolation === "worktree" && record.worktree !== undefined) {
    return record.worktree.path;
  }
  return record.workCwd === undefined ? "" : record.workCwd;
}

export function checkFreehandUndoEligibility(params: {
  record?: TaskRecord;
  allRecords: readonly TaskRecord[];
}): { ok: true } | UndoEligibilityFailure {
  const record = params.record;
  if (record === undefined) {
    return { ok: false, code: "not-found", message: "未找到指定任务" };
  }
  if (record.backend !== "freehand") {
    if (record.requestedBackend === "freehand") {
      return {
        ok: false,
        code: "not-freehand",
        message: "该任务因异常已降级 pi 执行，不能用 Freehand 快照回滚，请用 git 处理",
      };
    }
    return {
      ok: false,
      code: "not-freehand",
      message: "该任务由 pi 执行，不能用 Freehand 快照回滚",
    };
  }
  if (!isTerminal(record.status)) {
    return {
      ok: false,
      code: "task-active",
      message: `任务尚未终态（当前 ${record.status}），不能执行快照撤销`,
    };
  }
  if (record.undone !== undefined) {
    return {
      ok: false,
      code: "already-undone",
      message: `该单已在 ${new Date(record.undone.at).toISOString()} 执行过回滚，不可重复撤销`,
    };
  }
  if (record.freehandSnapshot === undefined) {
    return {
      ok: false,
      code: "no-snapshot-anchor",
      message: "该 Freehand 任务没有可用的快照检查点锚，无法执行快照回滚",
    };
  }
  const selfSessionDir = record.freehandSnapshot.sessionDir;
  const selfWorkdir = recordWorkdir(record);
  const busy = params.allRecords.some((r) => {
    if (r.id === record.id || r.backend !== "freehand" || isTerminal(r.status)) return false;
    if (r.freehandSnapshot?.sessionDir === selfSessionDir) return true;
    return selfWorkdir !== "" && recordWorkdir(r) === selfWorkdir;
  });
  if (busy) {
    return {
      ok: false,
      code: "session-busy",
      message: "同会话或同工作目录有其它 Freehand 任务正在执行，请等它结束后再撤销",
    };
  }
  return { ok: true };
}

export function formatUndoPreview(params: {
  record: TaskRecord;
  preview: {
    commit: string;
    files: string[];
    ops: Array<{ kind: "write" | "delete"; path: string }>;
  };
}): string {
  const { record, preview } = params;
  const writeCount = preview.ops.filter((op) => op.kind === "write").length;
  const deleteCount = preview.ops.filter((op) => op.kind === "delete").length;
  const lines: string[] = [
    `【快照回滚预览】任务 ${record.id.slice(0, 8)}（检查点 ${preview.commit.slice(0, 8)}）`,
    `将恢复 ${writeCount} 个文件，将移除 ${deleteCount} 个新增文件`,
  ];
  for (const op of preview.ops.slice(0, 20)) {
    lines.push(`  ${op.kind === "write" ? "恢复" : "删除"} ${op.path}`);
  }
  if (preview.ops.length > 20) {
    lines.push(`…另有 ${preview.ops.length - 20} 个`);
  }
  lines.push(
    "① 仅恢复工作区文件到该回合前状态，不回滚项目 Git 分支中已有的 commit",
    "② `.gitignore` 忽略项、`node_modules`、超大或快照超时未入库的文件不在恢复范围内",
    "③ 历史 `deliverable`/`acceptance` 保留为交付时刻判词，Undo 后会另记 `undone` 回执",
  );
  if (record.isolation === "worktree") {
    lines.push(
      "本单在隔离 worktree 中：若你已将 worktree 分支合并进主仓，主仓的提交不会被此操作撤回",
    );
  }
  return lines.join("\n");
}

export function previewUndoCodeMessage(
  code: string,
  extra?: {
    conflicts?: Array<{ path: string; reason: string }>;
    detail?: string;
    backupDir?: string;
  },
): string {
  if (code === "conflict") {
    let paths: string[] = [];
    if (extra !== undefined && extra.conflicts !== undefined) {
      paths = extra.conflicts.slice(0, 10).map((c) => c.path);
    }
    const suffix = paths.length > 0 ? `（冲突文件：${paths.join("、")}）` : "";
    return `为避免覆盖任务后的修改，整单未回滚、0 文件改动${suffix}`;
  }
  if (code === "checkpoint-mismatch") {
    return "检查点已被后续回合顶掉或已被撤销，未回滚任何文件";
  }
  if (code === "already-undone") {
    return "该单已撤销过，不可重复撤销";
  }
  if (code === "overlap") {
    return "同目录有其它会话并发回合重叠，为避免误撤其它回合未执行回滚";
  }
  if (code === "no-checkpoint" || code === "invalid-index") {
    return "快照索引缺失或损坏，未执行回滚";
  }
  if (code === "disabled-path") {
    return "工作目录处于 HOME/根目录/Freehand 配置目录，快照回滚禁用";
  }
  if (code === "locked") {
    return "另一撤销进程持有锁，请稍后重试";
  }
  if (code === "CRITICAL_PARTIAL_UNDO") {
    const backupLine = extra?.backupDir !== undefined ? `\n备份目录：${extra.backupDir}` : "";
    return `撤销中途失败且自动补偿未完成，请人工检查工作目录并查看备份${backupLine}`;
  }
  return `回滚未执行（原因码：${code}），未写入 undone 回执`;
}

export interface FreehandUndoHostRequest {
  sessionDir: string;
  workdir: string;
  expectedCommit: string;
  expectedEnd: string;
  expectedEntryCount: number;
  alreadyUndone: boolean;
  sessionHasActiveTask: boolean;
}

export type FreehandUndoPreviewResult =
  | {
      ok: true;
      commit: string;
      files: string[];
      ops: Array<{ kind: "write" | "delete"; path: string }>;
    }
  | {
      ok: false;
      code: string;
      conflicts?: Array<{ path: string; reason: string }>;
      detail?: string;
    };

export type FreehandUndoApplyResult =
  | {
      ok: true;
      files: Array<{ path: string; action: string }>;
      removedCheckpoint: { commit: string; end: string };
    }
  | {
      ok: false;
      code: string;
      conflicts?: Array<{ path: string; reason: string }>;
      detail?: string;
      backupDir?: string;
    };

export interface FreehandUndoCommandDeps {
  preview: (p: FreehandUndoHostRequest) => Promise<FreehandUndoPreviewResult>;
  undo: (p: FreehandUndoHostRequest) => Promise<FreehandUndoApplyResult>;
  confirmSelect?: (title: string, options: string[]) => Promise<string | undefined>;
  inFlight: Set<string>;
  submitUndone: (taskId: string, undone: NonNullable<TaskRecord["undone"]>) => Promise<boolean>;
  nowMs?: () => number;
  getRecord?: (id: string) => TaskRecord | undefined;
}

export async function executeFreehandUndoCommand(input: {
  parsed: { kind: "undo"; taskId: string; confirm: boolean };
  allRecords: readonly TaskRecord[];
  deps: FreehandUndoCommandDeps;
}): Promise<{ text: string; executed: boolean; persisted?: boolean }> {
  const { deps, parsed } = input;
  const found = pickTaskByIdOrPrefix(input.allRecords, parsed.taskId);
  if (!found.ok) return { text: found.message, executed: false };
  let record = found.record;

  const initialEligibility = checkFreehandUndoEligibility({
    record,
    allRecords: input.allRecords,
  });
  if (!initialEligibility.ok) return { text: initialEligibility.message, executed: false };

  if (deps.inFlight.has(record.id)) {
    return { text: "该任务正在执行回滚，忽略重复请求", executed: false };
  }

  deps.inFlight.add(record.id);
  try {
    const anchor = record.freehandSnapshot!;

    const baseParams: FreehandUndoHostRequest = {
      sessionDir: anchor.sessionDir,
      workdir: recordWorkdir(record),
      expectedCommit: anchor.commit,
      expectedEnd: anchor.end,
      expectedEntryCount: anchor.entryCount,
      alreadyUndone: false,
      sessionHasActiveTask: false,
    };

    const preview = await deps.preview(baseParams);
    if (!preview.ok) {
      return {
        text: previewUndoCodeMessage(preview.code, preview),
        executed: false,
      };
    }
    const previewText = formatUndoPreview({ record, preview });

    if (!parsed.confirm) {
      if (deps.confirmSelect !== undefined) {
        const chosen = await deps.confirmSelect(`撤销这些文件改动？任务 ${record.id.slice(0, 8)}`, [
          "确认恢复这些文件",
          "取消",
        ]);
        if (chosen !== "确认恢复这些文件") {
          return { text: previewText + "\n\n已取消：未修改任何文件。", executed: false };
        }
      } else {
        return {
          text:
            previewText +
            `\n\n未执行：请先核对以上清单，确认后执行：/freehand undo ${record.id.slice(0, 8)} confirm`,
          executed: false,
        };
      }
    }

    const freshRecord = deps.getRecord !== undefined ? deps.getRecord(record.id) : record;
    const recheck = checkFreehandUndoEligibility({
      record: freshRecord,
      allRecords: input.allRecords,
    });
    if (!recheck.ok) return { text: recheck.message, executed: false };
    record = freshRecord!;

    const undoRes = await deps.undo(baseParams);
    if (!undoRes.ok) {
      return {
        text: previewUndoCodeMessage(undoRes.code, undoRes),
        executed: false,
      };
    }

    const nowMs = deps.nowMs !== undefined ? deps.nowMs() : Date.now();
    const undone: NonNullable<TaskRecord["undone"]> = {
      at: nowMs,
      source: "human",
      files: undoRes.files.map((f) => ({
        path: f.path,
        status: f.action === "delete" ? "removed" : "restored",
      })),
    };
    const saved = await deps.submitUndone(record.id, undone);
    if (!saved) {
      return {
        text: "文件已回滚，但 undone 账本回执落盘失败！请人工核对磁盘文件与任务记录。",
        executed: true,
        persisted: false,
      };
    }

    const detailLines = undone.files.map(
      (f) => `  ${f.status === "removed" ? "移除" : "恢复"} ${f.path}`,
    );
    const lines = [
      `回滚完成：恢复/移除了 ${undone.files.length} 个文件，已记 undone 回执（历史判词保留）。`,
      ...detailLines,
    ];
    if (record.isolation === "worktree") {
      lines.push("注意：主仓中已合并的 commit 不会被本次文件恢复撤回。");
    }
    return { text: lines.join("\n"), executed: true, persisted: true };
  } finally {
    deps.inFlight.delete(record.id);
  }
}
