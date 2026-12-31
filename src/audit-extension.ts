// pi 原生审计扩展入口（独立扩展文件，不进 dist/index.js）：
// 注册 session_audit 工具与 /audit 命令，进程内直跑 runAudit，不经子进程。

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  auditCardNotification,
  formatFreehandReviewSummary,
  freehandReviewCardNotification,
  writeAuditCardPage,
  writeFreehandReviewPage,
} from "./audit-card-page.ts";
import type { CardWriteResult } from "./audit-card-page.ts";
import type { AuditResult } from "./audit/index.ts";
import {
  AUDIT_FORMATS,
  AUDIT_TOOL_PARAMETERS,
  renderPlain,
  runAudit,
  summarizeAudit,
  type AuditFormat,
  type RunAuditOptions,
  type RunAuditOutcome,
} from "./bin/audit-runner.ts";
import { buildFreehandReview, type FreehandReviewCard } from "./core/freehand-review.ts";
import { isHexSha1 } from "./core/freehand-snapshot.ts";
import {
  AUDIT_COMPLETION_DETAILS_KIND,
  type AuditCompletionDetails,
  type AuditCompletionTaskRef,
} from "./core/notifications.ts";
import { getAuditSessionToken } from "./core/session-token.ts";
import { isSafeTaskId } from "./core/storage/paths.ts";
import { resolveDefaultFreehandHome, snapshotDiff } from "./host/freehand-snapshot-store.ts";

export const SESSION_AUDIT_TOOL_NAME = "session_audit";
export const AUDIT_WIDGET_KEY = "session-audit";
export const AUDIT_USAGE_LINE =
  "用法：/audit [clear|auto|codex|claude|pi|pi-session|kimi|minimax|omp|opencode] [<file>]（空参数审当前会话，clear 清除面板）";

export interface AuditToolArgs {
  file?: string;
  format?: AuditFormat | "auto";
  cwd?: string;
  session?: string;
  maxReceipts?: number;
  strict?: boolean;
}

/** 工具入参归一：未传 file 且 format 未指定/auto/pi-session 且当前会话文件存在 ⇒ 审当前会话。 */
export function resolveToolInput(args: AuditToolArgs, currentSessionFile?: string): AuditToolArgs {
  const formatOk =
    args.format === undefined || args.format === "auto" || args.format === "pi-session";
  if (args.file === undefined && formatOk && currentSessionFile) {
    return { ...args, file: currentSessionFile, format: "pi-session" };
  }
  return args;
}

/** pi registerTool 兼容返回：判词 partial/unverified 正常返回，绝不 throw；exitCode 2 也不 throw。 */
export function toToolResult(outcome: RunAuditOutcome): {
  content: Array<{ type: "text"; text: string }>;
  details: {
    result?: AuditResult;
    source?: { format: AuditFormat; file: string; auto: boolean; detail: string };
    exitCode: 0 | 1 | 2;
    reason?: string;
    hint?: string;
  };
} {
  const text = JSON.stringify(summarizeAudit(outcome));
  const details =
    outcome.exitCode === 2
      ? {
          exitCode: outcome.exitCode,
          reason: outcome.reason,
          ...(outcome.hint !== undefined ? { hint: outcome.hint } : {}),
        }
      : {
          result: outcome.result,
          source: outcome.source,
          exitCode: outcome.exitCode,
        };
  return { content: [{ type: "text", text }], details };
}

/** 工具结果 details 的入参类型说明（供外部测试引用类型形状）。 */
export type SessionAuditToolDetails = ReturnType<typeof toToolResult>["details"];

/** /audit 参数解析（纯函数）。 */
export function parseAuditCommandArgs(
  raw: string,
  currentSessionFile?: string,
): { clear?: boolean; usage?: string; opts?: RunAuditOptions } {
  const text = raw.trim();
  if (text === "") return { opts: resolveToolInput({}, currentSessionFile) };
  if (text === "clear") return { clear: true };
  const space = text.search(/\s/);
  const head = space === -1 ? text : text.slice(0, space);
  const tail = space === -1 ? "" : text.slice(space).trim();
  if (head.startsWith("-")) return { usage: AUDIT_USAGE_LINE };
  if (head === "auto" || (AUDIT_FORMATS as readonly string[]).includes(head)) {
    const format = head as AuditFormat | "auto";
    if (tail === "") return { opts: { format } };
    return { opts: { format, file: tail } };
  }
  return { opts: { file: text } };
}

/** 把审计结果画成 /audit 面板的纯文本行（成功时与 CLI 纯文本逐行一致）。 */
export function auditOutcomeLines(outcome: RunAuditOutcome): string[] {
  if (outcome.ok) return renderPlain(outcome.result).split("\n");
  return [outcome.reason, ...(outcome.hint !== undefined ? outcome.hint.split("\n") : [])];
}

/** 把审计行包进 text 代码围栏，避免聊天 Markdown 吞掉换行。 */
export function auditCardText(lines: readonly string[]): string {
  return `\`\`\`text\n${lines.join("\n")}\n\`\`\``;
}

/** Orca SKILL.md：单回复最多 8 张 ::orca-visual。 */
export const ORCA_VISUAL_MAX_PER_REPLY = 8;
/** 与 storage.MAX_OUTPUT_BYTES 同量级：只读有界的一段，超限直接回退原文字。 */
const AUDIT_TASK_LOG_MAX_BYTES = 16 * 1024 * 1024;
/** 单条完成通知里最多展开审计的任务数；其余只合并成一行短原因，避免正文膨胀。 */
const AUDIT_COMPLETION_MAX_TASKS = 32;

export interface TaskAuditDeps {
  runAudit?: typeof runAudit;
  writeCard?: typeof writeAuditCardPage;
  runFreehandReview?: (input: {
    taskId: string;
    status: string;
    snapshot?: { sessionDir: string; commit: string; end: string };
    workdir: string;
  }) => Promise<FreehandReviewCard>;
  writeFreehandCard?: (
    card: FreehandReviewCard,
    opts?: { undone?: boolean; env?: NodeJS.ProcessEnv },
  ) => CardWriteResult;
}

function parseAuditCompletionDetails(value: unknown): AuditCompletionDetails | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Partial<AuditCompletionDetails>;
  if (
    raw.kind !== AUDIT_COMPLETION_DETAILS_KIND ||
    raw.schemaVersion !== 1 ||
    typeof raw.tasksDir !== "string" ||
    !isAbsolute(raw.tasksDir) ||
    !Array.isArray(raw.tasks)
  ) {
    return undefined;
  }
  const tasks: AuditCompletionTaskRef[] = [];
  for (const item of raw.tasks) {
    if (!item || typeof item !== "object") continue;
    const t = item as Partial<AuditCompletionTaskRef>;
    if (typeof t.taskId !== "string" || typeof t.status !== "string") continue;
    const snap = t.freehandSnapshot;
    const validSnap =
      snap !== null &&
      typeof snap === "object" &&
      !Array.isArray(snap) &&
      typeof snap.sessionDir === "string" &&
      snap.sessionDir.length > 0 &&
      isHexSha1(snap.commit) &&
      isHexSha1(snap.end)
        ? { sessionDir: snap.sessionDir, commit: snap.commit, end: snap.end }
        : undefined;
    tasks.push({
      taskId: t.taskId,
      status: t.status,
      ...(typeof t.outputPath === "string" ? { outputPath: t.outputPath } : {}),
      ...(t.outputTruncated === true ? { outputTruncated: true } : {}),
      ...(t.backend === "pi" || t.backend === "freehand" ? { backend: t.backend } : {}),
      ...(validSnap !== undefined ? { freehandSnapshot: validSnap } : {}),
      ...(typeof t.workCwd === "string" ? { workCwd: t.workCwd } : {}),
      ...(t.undone === true ? { undone: true } : {}),
    });
  }
  return {
    kind: AUDIT_COMPLETION_DETAILS_KIND,
    schemaVersion: 1,
    tasksDir: raw.tasksDir,
    ...(typeof raw.sessionToken === "string" && raw.sessionToken !== ""
      ? { sessionToken: raw.sessionToken }
      : {}),
    tasks,
  };
}

/**
 * 一次安全打开并读完同一份有界数据：O_NOFOLLOW 打开、fstat 确认普通文件且有界、
 * lstat/dev+ino 确认仍是预期路径同一文件、realpath 确认仍在同一任务目录内。
 * 返回的行流直接交给审计层，不再按路径二次打开（消除校验与读取之间的替换间隙）。
 */
function verifyTaskLogFile(
  tasksDir: string,
  taskId: string,
  outputPath: unknown,
): { ok: true; file: string; lines: string[] } | { ok: false } {
  if (!isAbsolute(tasksDir) || !isSafeTaskId(taskId)) return { ok: false };
  if (typeof outputPath !== "string" || !isAbsolute(outputPath)) return { ok: false };
  const taskDir = join(tasksDir, taskId);
  const expected = join(taskDir, "output.log");
  if (resolve(outputPath) !== resolve(expected)) return { ok: false };
  let fd: number | undefined;
  try {
    const rootStat = lstatSync(tasksDir);
    if (!rootStat.isDirectory()) return { ok: false };
    const rootReal = realpathSync(tasksDir);
    const dirStat = lstatSync(taskDir);
    if (!dirStat.isDirectory()) return { ok: false };
    const dirReal = realpathSync(taskDir);
    if (dirname(dirReal) !== rootReal) return { ok: false };
    // 先无链接打开，后续只读这个描述符，不再按路径读。
    fd = openSync(expected, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size <= 0 || fdStat.size > AUDIT_TASK_LOG_MAX_BYTES) {
      return { ok: false };
    }
    const pathStat = lstatSync(expected);
    if (!pathStat.isFile() || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
      return { ok: false };
    }
    const fileReal = realpathSync(expected);
    if (dirname(fileReal) !== dirReal || basename(fileReal) !== "output.log") return { ok: false };
    const buf = Buffer.alloc(fdStat.size);
    let total = 0;
    while (total < fdStat.size) {
      const chunk = readSync(fd, buf, total, fdStat.size - total, total);
      if (chunk <= 0) break;
      total += chunk;
    }
    if (total !== fdStat.size) return { ok: false };
    const lines = buf.toString("utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
    return { ok: true, file: expected, lines };
  } catch {
    return { ok: false };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭失败
      }
    }
  }
}

export function createFreehandReviewRunner(deps: {
  runDiff: (input: {
    sessionDir: string;
    workdir: string;
    freehandHome: string;
    commit: string;
    to: string;
  }) => Promise<
    | { ok: true; files: FreehandReviewCard["files"]; cut: boolean }
    | { ok: false; code: string; reason?: string }
  >;
  freehandHome?: () => string;
}): NonNullable<TaskAuditDeps["runFreehandReview"]> {
  return async (input) => {
    if (input.snapshot === undefined) {
      return buildFreehandReview({
        taskId: input.taskId,
        status: input.status,
        diffOutcome: { anchorMissing: true },
      });
    }
    const freehandHome =
      deps.freehandHome !== undefined ? deps.freehandHome() : resolveDefaultFreehandHome();
    let diffOutcome: Parameters<typeof buildFreehandReview>[0]["diffOutcome"];
    try {
      const raw = await deps.runDiff({
        sessionDir: input.snapshot.sessionDir,
        workdir: input.workdir,
        freehandHome,
        commit: input.snapshot.commit,
        to: input.snapshot.end,
      });
      diffOutcome = raw.ok
        ? { ok: true, files: raw.files, cut: raw.cut }
        : {
            ok: false,
            code: raw.code,
            ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
          };
    } catch (err) {
      diffOutcome = {
        ok: false,
        code: "run-diff-threw",
        reason: err instanceof Error ? err.message : "run-diff-threw",
      };
    }
    return buildFreehandReview({
      taskId: input.taskId,
      status: input.status,
      diffOutcome,
    });
  };
}

export function registerAuditExtension(pi: ExtensionAPI, taskDeps?: TaskAuditDeps): void {
  const runAuditTask = taskDeps?.runAudit ?? runAudit;
  const writeCard = taskDeps?.writeCard ?? writeAuditCardPage;
  const runFreehandReviewTask =
    taskDeps?.runFreehandReview ??
    createFreehandReviewRunner({ runDiff: snapshotDiff, freehandHome: resolveDefaultFreehandHome });
  const writeFreehandCardTask =
    taskDeps?.writeFreehandCard ??
    ((card: FreehandReviewCard, opts?: { undone?: boolean; env?: NodeJS.ProcessEnv }) =>
      writeFreehandReviewPage(card, { ...opts, env: opts?.env ?? process.env }));
  let generation = 0;
  let claimedTaskIds = new Set<string>();

  // 会话切换/关闭使在途异步审计失效：返回 undefined ⇒ 原完成通知不被替换。
  pi.on("session_start", () => {
    generation += 1;
    claimedTaskIds = new Set();
  });
  pi.on("session_shutdown", () => {
    generation += 1;
    claimedTaskIds.clear();
  });

  // 窄事件绑定：只处理既有 dispatch-notifications 的 message_end，原地增强其正文。
  // 不另发 custom message、不改 triggerTurn/deliverAs ⇒ 只复用既有那一次完成回合。
  pi.on("message_end", async (event, ctx) => {
    const message = event.message;
    if (message.role !== "custom" || message.customType !== "dispatch-notifications") return;
    const details = parseAuditCompletionDetails(message.details);
    // 原会话私有 token 校验：旧会话构造、新 session_start 后才交付的通知原样忽略，不认领、不读文件。
    const currentToken = getAuditSessionToken();
    if (
      details === undefined ||
      details.sessionToken === undefined ||
      currentToken === undefined ||
      details.sessionToken !== currentToken
    ) {
      return;
    }
    const gen = generation;
    const baseContent = typeof message.content === "string" ? message.content : "";
    const reasonCounts = new Map<string, number>();
    const notices: string[] = [];
    const addReason = (reason: string): void => {
      reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
    };
    if (details.tasks.length > AUDIT_COMPLETION_MAX_TASKS) {
      addReason(
        `超出单批处理上限（另 ${details.tasks.length - AUDIT_COMPLETION_MAX_TASKS} 个未处理）`,
      );
    }
    let cards = 0;
    for (const item of details.tasks.slice(0, AUDIT_COMPLETION_MAX_TASKS)) {
      if (claimedTaskIds.has(item.taskId)) continue;
      // 同步先认领再 await：并发 drain / 重复终态不会重复审计或重复写卡。
      claimedTaskIds.add(item.taskId);
      if (item.status !== "succeeded" && item.status !== "failed") {
        addReason("任务取消或失联，未审日志");
        continue;
      }
      if (item.backend === "freehand") {
        const workdir = item.workCwd ?? (ctx?.cwd !== undefined ? ctx.cwd : "");
        let card: FreehandReviewCard;
        try {
          card = await runFreehandReviewTask({
            taskId: item.taskId,
            status: item.status,
            ...(item.freehandSnapshot !== undefined ? { snapshot: item.freehandSnapshot } : {}),
            workdir,
          });
        } catch {
          if (gen !== generation) return;
          addReason("快照审查执行失败");
          continue;
        }
        if (gen !== generation) return;
        if (ctx?.mode !== "tui" && process.env.ORCA_STRUCTURED_SESSION === "1") {
          if (cards >= ORCA_VISUAL_MAX_PER_REPLY) {
            addReason("超出单回复卡片上限");
            continue;
          }
          const written = writeFreehandCardTask(card, {
            undone: item.undone === true,
            env: process.env,
          });
          if (gen !== generation) return;
          if (!written.ok) {
            addReason("视觉目录不可写或预生成失败");
            continue;
          }
          cards += 1;
          notices.push(freehandReviewCardNotification(card, written.file));
        } else {
          notices.push(formatFreehandReviewSummary(card, { undone: item.undone === true }));
        }
        continue;
      }
      if (ctx?.mode === "tui" || process.env.ORCA_STRUCTURED_SESSION !== "1") {
        addReason("非 Orca 原生会话");
        continue;
      }
      if (item.outputTruncated) {
        addReason("子任务日志已截断");
        continue;
      }
      const checked = verifyTaskLogFile(details.tasksDir, item.taskId, item.outputPath);
      if (!checked.ok) {
        addReason("日志缺失、位置不符或非普通文件");
        continue;
      }
      if (cards >= ORCA_VISUAL_MAX_PER_REPLY) {
        addReason("超出单回复卡片上限");
        continue;
      }
      let outcome: RunAuditOutcome;
      try {
        outcome = await runAuditTask({
          file: checked.file,
          format: "pi",
          preloadedLines: checked.lines,
          ...(ctx?.cwd !== undefined ? { cwd: ctx.cwd } : {}),
        });
      } catch {
        if (gen !== generation) return;
        addReason("审计执行失败");
        continue;
      }
      if (gen !== generation) return;
      if (!outcome.ok) {
        addReason("日志无可审计的 pi 事件");
        continue;
      }
      if (outcome.result.truncated) {
        addReason("审计证据截断");
        continue;
      }
      const written = writeCard(outcome, { env: process.env });
      if (gen !== generation) return;
      if (!written.ok) {
        addReason("视觉目录不可写或预生成失败");
        continue;
      }
      cards += 1;
      notices.push(auditCardNotification(outcome, written.file));
    }
    if (gen !== generation) return;
    const parts: string[] = [];
    for (const notice of notices) parts.push(`\n${notice}`);
    for (const [reason, count] of reasonCounts) {
      parts.push(`\n｜审计卡未出：${reason}${count > 1 ? `（共 ${count} 个任务）` : ""}`);
    }
    if (parts.length === 0) return;
    return { message: { ...message, content: `${baseContent}${parts.join("")}` } };
  });

  pi.registerTool({
    name: SESSION_AUDIT_TOOL_NAME,
    label: "审计会话",
    description:
      "pi 内审计会话日志（进程内直跑），核对自述有没有被工具收据支撑。存在本工具时优先用它，不要改用同名 MCP 工具（audit_session）或重复调用。",
    parameters: AUDIT_TOOL_PARAMETERS as never,
    execute: async (_id, args, _signal, _onUpdate, ctx) => {
      const currentSessionFile = ctx?.sessionManager?.getSessionFile?.();
      const input = resolveToolInput(args as AuditToolArgs, currentSessionFile);
      const outcome = await runAudit({ ...input, cwd: input.cwd ?? ctx?.cwd });
      return toToolResult(outcome);
    },
  });

  pi.registerCommand("audit", {
    description: "审计会话日志自述与工具收据是否一致（空参数审当前会话，clear 清除）",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const useCard = ctx.mode !== "tui" && process.env.ORCA_STRUCTURED_SESSION === "1";
      const emitText = (lines: string[]): boolean => {
        if (!useCard) return false;
        pi.sendMessage(
          {
            customType: "audit-output",
            content: auditCardText(lines),
            display: true,
          },
          { triggerTurn: false },
        );
        return true;
      };
      const plan = parseAuditCommandArgs(args, ctx.sessionManager.getSessionFile());
      if (plan.clear === true) {
        if (!useCard) ctx.ui.setWidget(AUDIT_WIDGET_KEY, undefined);
        return;
      }
      if (plan.usage !== undefined) {
        if (!emitText([plan.usage])) ctx.ui.setWidget(AUDIT_WIDGET_KEY, [plan.usage]);
        return;
      }
      const opts = plan.opts ?? {};
      const outcome = await runAudit({ ...opts, cwd: opts.cwd ?? ctx.cwd });
      const lines = auditOutcomeLines(outcome);
      if (useCard && outcome.ok) {
        const written = writeAuditCardPage(outcome, { env: process.env });
        if (written.ok) {
          // 同一 outcome 生成卡片与通知；只唤起当前 pi 实例一次，不重试、不补发。
          pi.sendMessage(
            {
              customType: "audit-card-notice",
              content: auditCardNotification(outcome, written.file),
              display: false,
            },
            { triggerTurn: true, deliverAs: "followUp" },
          );
          return;
        }
      }
      if (!emitText(lines)) ctx.ui.setWidget(AUDIT_WIDGET_KEY, lines);
    },
  });
}

export default function auditExtensionEntry(pi: ExtensionAPI): void {
  registerAuditExtension(pi);
}
