// pi 原生审计扩展入口（独立扩展文件，不进 dist/index.js）：
// 注册 session_audit 工具与 /audit 命令，进程内直跑 runAudit，不经子进程。

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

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

/** Orca 宿主 V1 审计结果纯数据摘要的严格上限（与宿主 audit-output-summary.ts 对齐）。 */
const AUDIT_SUMMARY_KIND = "pi-dispatch.audit";
const AUDIT_SUMMARY_CARD_TOKEN = "audit-summary@1";
const AUDIT_SUMMARY_MAX_ITEM_CHARS = 200;
const AUDIT_SUMMARY_MAX_NOTES = 20;
const AUDIT_SUMMARY_MAX_NOTE_CHARS = 300;
const AUDIT_SUMMARY_MAX_SOURCE_FILE_CHARS = 1024;
const AUDIT_SUMMARY_MAX_BYTES = 8 * 1024;
/* eslint-disable no-control-regex */
const AUDIT_SUMMARY_UNSAFE_CHARS =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;
/* eslint-enable no-control-regex */

function isSafeAuditText(value: string, maxChars: number): boolean {
  return value.length <= maxChars && !AUDIT_SUMMARY_UNSAFE_CHARS.test(value);
}

/**
 * 真实 runAudit 成功结果 → 宿主 V1 纯数据摘要（同一 outcome，不从文字回解析）。
 * 宿主帧头 8 KiB、外层 32 KiB，摘要守住 8 KiB 即远低于外层上限。
 * 列表超过 20 条时由 summarizeAudit 记入 omitted 与 truncated；
 * 单条路径/命令超 200 字、备注超 20 条或 300 字、来源文件超 1024 字、含不安全控制字符、
 * 或序列化超过 8 KiB 时返回 undefined，调用方只发一次原文字，不静默丢关键语义。
 */
export function auditSummaryDetails(outcome: RunAuditOutcome): Record<string, unknown> | undefined {
  if (!outcome.ok) return undefined;
  const { result, source } = outcome;
  if (
    result.notes.length > AUDIT_SUMMARY_MAX_NOTES ||
    !isSafeAuditText(source.file, AUDIT_SUMMARY_MAX_SOURCE_FILE_CHARS) ||
    !result.mismatch.paths.every((p) => isSafeAuditText(p, AUDIT_SUMMARY_MAX_ITEM_CHARS)) ||
    !result.mismatch.commands.every((c) => isSafeAuditText(c, AUDIT_SUMMARY_MAX_ITEM_CHARS)) ||
    !result.notes.every((n) => isSafeAuditText(n, AUDIT_SUMMARY_MAX_NOTE_CHARS))
  ) {
    return undefined;
  }
  const summary = summarizeAudit(outcome);
  const details = {
    kind: AUDIT_SUMMARY_KIND,
    schemaVersion: 1,
    summary: { ...summary, source: { ...summary.source, auto: source.auto } },
  };
  return Buffer.byteLength(JSON.stringify(summary), "utf8") <= AUDIT_SUMMARY_MAX_BYTES
    ? details
    : undefined;
}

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

export function registerAuditExtension(pi: ExtensionAPI): void {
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
      const emit = (lines: string[], details?: Record<string, unknown>): boolean => {
        if (!useCard) return false;
        pi.sendMessage(
          {
            customType: "audit-output",
            content: auditCardText(lines),
            display: true,
            ...(details === undefined ? {} : { details }),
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
        if (!emit([plan.usage])) ctx.ui.setWidget(AUDIT_WIDGET_KEY, [plan.usage]);
        return;
      }
      const opts = plan.opts ?? {};
      const outcome = await runAudit({ ...opts, cwd: opts.cwd ?? ctx.cwd });
      const lines = auditOutcomeLines(outcome);
      const details =
        process.env.ORCA_CHAT_EXTENSION_CARDS === AUDIT_SUMMARY_CARD_TOKEN
          ? auditSummaryDetails(outcome)
          : undefined;
      if (!emit(lines, details)) ctx.ui.setWidget(AUDIT_WIDGET_KEY, lines);
    },
  });
}

export default function auditExtensionEntry(pi: ExtensionAPI): void {
  registerAuditExtension(pi);
}
