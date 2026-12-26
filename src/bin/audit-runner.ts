// 会话审计的无副作用执行核心：CLI、pi 原生工具/命令、MCP、Skill 共用这一份。
// 纪律：本模块绝不调用 console.log / console.error，绝不改 process.exitCode。

import { createReadStream, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  audit,
  extractClaims,
  normalizeClaude,
  normalizeCodex,
  normalizeKimi,
  normalizeMinimax,
  normalizeOmp,
  normalizeOpencode,
  normalizePi,
  parentWhyOf,
  whyCoverageOf,
} from "../audit/index.ts";
import type { AuditResult, CommandClaim, ExtractedClaims, SessionEvent } from "../audit/index.ts";
import { normalizePiSession } from "../audit/normalize-pi-session.ts";
import { extractReportFromText } from "../core/child-contract.ts";
import { childFailureOf, failureNote } from "../core/child-failure.ts";
import type { ChildReport } from "../core/delivery-types.ts";
import { discoverLatestSession, sessionSearchRoot } from "./discover-session.ts";
import { readOpencodeSource } from "./opencode-source.ts";

export const AUDIT_FORMATS = [
  "codex",
  "claude",
  "pi",
  "pi-session",
  "kimi",
  "minimax",
  "omp",
  "opencode",
] as const;

export type AuditFormat = (typeof AUDIT_FORMATS)[number];

export interface RunAuditOptions {
  file?: string;
  /**
   * 调用方已从安全描述符读到的行流（仅 format=pi 显式文件使用）。
   * 复用同一 auditOne 审计路径，不再按路径重开文件。
   */
  preloadedLines?: readonly string[];
  format?: AuditFormat | "auto";
  cwd?: string;
  session?: string;
  maxReceipts?: number;
  strict?: boolean;
}

export interface AuditSourceInfo {
  format: AuditFormat;
  file: string;
  auto: boolean;
  detail: string;
}

export type RunAuditOutcome =
  | {
      ok: true;
      result: AuditResult;
      exitCode: 0 | 1;
      source: AuditSourceInfo;
      /** 判词卡逐条核对用的命令自述（不放进 AuditResult，保住 --json 字段契约）。 */
      commandClaims?: CommandClaim[];
    }
  | {
      ok: false;
      exitCode: 2;
      reason: string;
      hint?: string;
      candidates?: Array<{ format: AuditFormat; file: string }>;
    };

export interface AuditSummary {
  deliverable: AuditResult["deliverable"] | null;
  exitCode: 0 | 1 | 2;
  confidence?: AuditResult["confidence"];
  source?: { format: AuditFormat; file: string };
  counts?: {
    claimsPaths: number;
    claimsCommands: number;
    receiptPaths: number;
    receiptCommands: number;
    receiptToolCalls: number;
  };
  mismatch: { paths: string[]; commands: string[] };
  omitted: { paths: number; commands: number };
  truncated: boolean;
  notes: string[];
  error?: string;
}

/** 会话/MCP 共用的工具参数 JSON Schema（纯对象，不引 zod / typebox 运行时）。 */
export const AUDIT_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    file: { type: "string", description: "会话日志或目录路径；省略时按 format 自动发现" },
    format: {
      type: "string",
      enum: [...AUDIT_FORMATS, "auto"],
      description: "日志格式；省略或 auto 表示自动识别",
    },
    cwd: { type: "string", description: "项目工作目录，用于定位分桶与归一化路径" },
    session: { type: "string", description: "opencode 会话 id 或 latest" },
    maxReceipts: { type: "number", description: "收据条数上限（正整数）" },
    strict: { type: "boolean", description: "严格模式：unclaimed 也算不通过" },
  },
} as const;

export type AuditSummaryLimits = { maxItems?: number; maxChars?: number };

/** 归一化器的签名：只要 events + report，截断旗由下面的 upstream 嗅探兜。 */
type Normalizer = (lines: string[]) => { events: SessionEvent[]; report: string | null };

const NORMALIZERS: Record<AuditFormat, Normalizer> = {
  codex: normalizeCodex,
  claude: normalizeClaude,
  pi: normalizePi,
  "pi-session": normalizePiSession,
  kimi: normalizeKimi,
  minimax: normalizeMinimax,
  omp: normalizeOmp,
  opencode: normalizeOpencode,
};

const FLAG_HINT =
  "示例：session-audit ./session.jsonl --format claude\n全部选项：session-audit --help";

const PI_SESSION_HINT =
  "pi-session 的命令/路径收据来自 dispatch:turn；未开扩展记录的会话不会判 verified";

/** auto 文件试跑顺序（非 .db 时 opencode 排最后，.db 时排最前）。 */
const AUTO_FILE_ORDER: readonly AuditFormat[] = [
  "pi-session",
  "claude",
  "codex",
  "kimi",
  "minimax",
  "omp",
  "pi",
  "opencode",
];

/**
 * kimi 的日志在 `<session>/agents/main/wire.jsonl`；minimax 在 `<session>/messages.jsonl`；
 * omp 目录形态取同名兄弟 `<dir>.jsonl`。
 */
function resolveInput(file: string, format: AuditFormat): string {
  if (format !== "kimi" && format !== "minimax" && format !== "omp") return file;
  try {
    if (!statSync(file).isDirectory()) return file;
  } catch {
    return file;
  }
  if (format === "kimi") return join(file, "agents", "main", "wire.jsonl");
  if (format === "minimax") return join(file, "messages.jsonl");
  return `${file.replace(/\/+$/, "")}.jsonl`;
}

async function readLines(path: string): Promise<string[]> {
  const lines: string[] = [];
  const stream = createReadStream(path, { encoding: "utf8" });
  let buffered = "";
  for await (const chunk of stream) {
    buffered += chunk;
    const parts = buffered.split("\n");
    buffered = parts.pop() ?? "";
    for (const line of parts) lines.push(line);
  }
  if (buffered !== "") lines.push(buffered);
  return lines;
}

/** CLI 非卡片纯文本渲染（逐行格式与历史 CLI 完全一致）。 */
export function renderPlain(result: AuditResult): string {
  const describe = result.receipts.commands
    .slice(0, 5)
    .map(
      (c) =>
        `${c.command}${typeof c.exitCode === "number" ? ` (exit ${c.exitCode})` : " (no exit)"}`,
    );
  const toolCalls = result.receipts.toolCalls.map((call) => `${call.name} (${call.outcome})`);
  const lines = [
    `判词 ${result.deliverable}`,
    `自述 ${result.claims.paths.length} 路径 / ${result.claims.commands.length} 命令`,
    `收据 ${result.receipts.paths.length} 路径 / ${result.receipts.commands.length} 命令 / ${result.receipts.toolCalls.length} 工具`,
  ];
  if (result.mismatch.paths.length > 0)
    lines.push(`对不上(路径) ${result.mismatch.paths.join(", ")}`);
  if (result.mismatch.commands.length > 0)
    lines.push(`对不上(命令) ${result.mismatch.commands.join(", ")}`);
  if (describe.length > 0) lines.push(`收据样例 ${describe.join(" | ")}`);
  if (toolCalls.length > 0) lines.push(`收据样例(工具) ${toolCalls.join(" | ")}`);
  if (result.truncated) lines.push("收据被截断");
  for (const note of result.notes) lines.push(`备注 ${note}`);
  return lines.join("\n");
}

function sourceNote(format: AuditFormat, source: string | undefined, detail: string): string {
  if (format === "opencode") return `来源 ${source ?? ""}（session: ${detail}）`;
  return `来源 ${source ?? ""}（mtime ${detail}）`;
}

/** 退出码契约：0 verified（或只读 unclaimed）；1 有对不上 / unclaimed 动过手 / --strict；2 由 runAudit 错误分支返回。 */
export function exitCodeOf(result: AuditResult, strict: boolean): number {
  if (result.deliverable === "verified") return 0;
  if (result.deliverable === "unclaimed") {
    const touched =
      result.receipts.paths.length > 0 || result.receipts.toolCalls.length > 0 || result.truncated;
    if (strict || touched) return 1;
    return 0;
  }
  return 1;
}

/** 零事件判 2 的判据（忽略 meta、尊重上游截断位与 runError）。 */
export function isZeroEventFailure(
  events: SessionEvent[],
  upstream: {
    pathsTruncated?: boolean;
    commandsTruncated?: boolean;
    toolCallsTruncated?: boolean;
  },
  runError: string | undefined,
): boolean {
  return (
    events.filter((event) => event.kind !== "meta").length === 0 &&
    upstream.pathsTruncated !== true &&
    upstream.commandsTruncated !== true &&
    upstream.toolCallsTruncated !== true &&
    runError === undefined
  );
}

function zeroEventHint(format: AuditFormat): string | undefined {
  if (format === "kimi")
    return "  kimi 只读 agents/main 的 loop 事件；wire 1.0 与只有 append_message 的会话不支持";
  if (format === "minimax")
    return "  minimax 只认 user/assistant/toolResult；只有 custom / compactionSummary 的会话不支持";
  if (format === "omp")
    return (
      '  omp 只读 type:"message"（session 只用来取 cwd）；' +
      "只有 custom / model_usage / model_change / thinking_level_change / title 的会话不支持"
    );
  if (format === "opencode")
    return (
      "  opencode 只读 user/assistant 正文与 tool part；" +
      "空会话、或只有 system / synthetic / idle 的会话不支持"
    );
  return undefined;
}

function piNoFileOutcome(): RunAuditOutcome {
  return {
    ok: false,
    exitCode: 2,
    reason:
      "session-audit: --format pi 审子代理事件流需要显式传 <file>；审 pi 会话请改用 --format pi-session",
    hint: FLAG_HINT,
  };
}

function noCandidateOutcome(
  format: AuditFormat,
  search: { home: string; cwd: string },
): RunAuditOutcome {
  return {
    ok: false,
    exitCode: 2,
    reason: `session-audit: 在 ${sessionSearchRoot(format, search.home, search.cwd)} 未找到 ${format} 会话；可显式传 <file> 指定日志`,
    hint: FLAG_HINT,
  };
}

export interface AutoFormatShape {
  format: AuditFormat;
  nonMetaEvents: number;
  failed: boolean;
  shape: string;
}

/**
 * 在候选格式的试跑结果里挑唯一可解析格式。
 * 只有非 meta 事件 > 0 且非零事件失败（failed=false）才算可解析；
 * 多个可解析候选的形状指纹不一致 ⇒ 实质歧义，交回 candidates 让用户显式指定。
 */
export function pickAutoFormat(items: AutoFormatShape[]): {
  format: AuditFormat | undefined;
  candidates: AuditFormat[];
} {
  const ok = items.filter((item) => !item.failed && item.nonMetaEvents > 0);
  if (ok.length === 0) return { format: undefined, candidates: [] };
  const shapes = new Set(ok.map((item) => item.shape));
  if (shapes.size > 1) return { format: undefined, candidates: ok.map((item) => item.format) };
  return { format: ok[0]?.format, candidates: [] };
}

function shapeOf(events: SessionEvent[]): string {
  return events
    .filter((event) => event.kind !== "meta")
    .map((event) => (event.kind === "tool" ? `tool:${event.name}` : event.kind))
    .join(",");
}

interface PreparedLog {
  inputPath: string;
  lines: string[];
  autoSource?: string;
  autoDetail: string;
}

/** 读取输入（或 opencode db）成行流；失败返回 exitCode 2 outcome。 */
async function loadLog(
  inputPath: string,
  format: AuditFormat,
  auto: boolean,
  session: string | undefined,
  preloadedLines?: readonly string[],
): Promise<{ ok: true; log: PreparedLog } | { ok: false; outcome: RunAuditOutcome }> {
  if (format === "opencode") {
    try {
      const source = await readOpencodeSource(inputPath, { session });
      const detail = session ?? "latest";
      const log: PreparedLog = {
        inputPath,
        lines: source.lines,
        ...(auto ? { autoSource: inputPath } : {}),
        autoDetail: detail,
      };
      return { ok: true, log };
    } catch (error) {
      return {
        ok: false,
        outcome: {
          ok: false,
          exitCode: 2,
          reason: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
  const target = resolveInput(inputPath, format);
  let detail = "";
  try {
    detail = statSync(target).mtime.toISOString();
  } catch {
    detail = "";
  }
  try {
    const lines =
      format === "pi" && preloadedLines !== undefined
        ? [...preloadedLines]
        : await readLines(target);
    const log: PreparedLog = {
      inputPath: target,
      lines,
      ...(auto ? { autoSource: target } : {}),
      autoDetail: detail,
    };
    return { ok: true, log };
  } catch {
    return {
      ok: false,
      outcome: {
        ok: false,
        exitCode: 2,
        reason:
          target === inputPath
            ? `读不了 ${inputPath}`
            : `读不了 ${target}（来自目录 ${inputPath}）`,
      },
    };
  }
}

interface AuditAttempt {
  outcome: RunAuditOutcome;
  nonMetaEvents: number;
  shape: string;
}

async function auditOne(
  inputPath: string,
  format: AuditFormat,
  opts: RunAuditOptions,
  withSource: boolean,
  includeFormatNote: boolean,
): Promise<AuditAttempt> {
  const loaded = await loadLog(inputPath, format, withSource, opts.session, opts.preloadedLines);
  if (!loaded.ok) return { outcome: loaded.outcome, nonMetaEvents: 0, shape: "" };
  const { log } = loaded;
  const fmt = format;
  const normalized = NORMALIZERS[fmt](log.lines);
  const events: SessionEvent[] = normalized.events;
  const upstreamFlags = normalized as {
    pathsTruncated?: boolean;
    commandsTruncated?: boolean;
    toolCallsTruncated?: boolean;
  };
  const upstream: {
    pathsTruncated?: boolean;
    commandsTruncated?: boolean;
    toolCallsTruncated?: boolean;
  } = {};
  if (upstreamFlags.pathsTruncated === true) upstream.pathsTruncated = true;
  if (upstreamFlags.commandsTruncated === true) upstream.commandsTruncated = true;
  if (upstreamFlags.toolCallsTruncated === true) upstream.toolCallsTruncated = true;
  const runError = (normalized as { runError?: string }).runError;
  const nonMetaEvents = events.filter((event) => event.kind !== "meta").length;
  const shape = shapeOf(events);
  if (isZeroEventFailure(events, upstream, runError)) {
    const hint = zeroEventHint(fmt);
    return {
      outcome: {
        ok: false,
        exitCode: 2,
        reason: `这份文件一条事件都没认出来（${fmt}）：${inputPath}`,
        ...(hint !== undefined ? { hint } : {}),
      },
      nonMetaEvents,
      shape,
    };
  }

  const options: {
    cwd?: string;
    maxReceipts?: number;
    pathsTruncated?: boolean;
    commandsTruncated?: boolean;
    toolCallsTruncated?: boolean;
    claims?: ExtractedClaims;
    claimsReport?: ChildReport;
  } = { ...upstream };
  const structured = normalized as {
    claims?: ExtractedClaims | null;
    claimsReport?: ChildReport | null;
  };
  if (structured.claims != null) options.claims = structured.claims;
  if (structured.claimsReport != null) options.claimsReport = structured.claimsReport;
  if (opts.cwd !== undefined) options.cwd = opts.cwd;
  if (opts.maxReceipts !== undefined) options.maxReceipts = opts.maxReceipts;
  const result = audit(events, normalized.report, options);

  if (runError !== undefined && runError !== "") {
    const failure = childFailureOf({
      runError,
      didWork: nonMetaEvents > 0 || (normalized.report ?? "") !== "",
    });
    if (failure) result.notes.push(failureNote(failure));
  }

  const parentWhy = parentWhyOf(normalized.events);
  const childReport =
    structured.claimsReport ?? extractReportFromText(normalized.report ?? "").report;
  if (parentWhy !== undefined && childReport != null) {
    const coverage = whyCoverageOf(parentWhy, childReport);
    if (coverage) {
      const missing =
        coverage.missing.length > 0 ? `（未答第 ${coverage.missing.join("、")} 条）` : "";
      result.notes.push(
        `why 覆盖：${coverage.questions} 问，答了 ${coverage.answers} 问${missing}`,
      );
    }
  }

  const malformed = (normalized as { malformed?: number }).malformed ?? 0;
  if (malformed > 0) result.notes.push(`${malformed} 行读不了（坏 JSON 或不是记录）`);
  const nested = (normalized as { nestedToolCalls?: number }).nestedToolCalls ?? 0;
  if (nested > 0) result.notes.push(`execute 内嵌 ${nested} 次工具调用（无退出码，不计收据）`);
  const uncheckedPtc = (normalized as { uncheckedPtc?: number }).uncheckedPtc ?? 0;
  if (uncheckedPtc > 0)
    result.notes.push(`${uncheckedPtc} 条 PTC 命令无可核对的退出码，未参与核对`);
  const autoSource = withSource ? log.autoSource : undefined;
  const autoDetail = log.autoDetail;
  if (autoSource !== undefined) result.notes.push(sourceNote(fmt, autoSource, autoDetail));
  if (autoSource !== undefined && fmt === "pi-session") result.notes.push(PI_SESSION_HINT);
  if (includeFormatNote) result.notes.push(`自动识别格式：${fmt}`);

  const commandClaims =
    result.claimsSource === "structured"
      ? (structured.claims?.commands ?? [])
      : normalized.report !== null
        ? extractClaims(normalized.report).commands
        : undefined;
  const exitCode = exitCodeOf(result, opts.strict === true) === 0 ? 0 : 1;
  return {
    outcome: {
      ok: true,
      result,
      exitCode,
      source: {
        format: fmt,
        file: log.inputPath,
        auto: withSource,
        detail: log.autoDetail,
      },
      ...(commandClaims !== undefined ? { commandClaims } : {}),
    },
    nonMetaEvents,
    shape,
  };
}

function candidateFileOrder(file: string): AuditFormat[] {
  if (file.endsWith(".db")) return ["opencode", ...AUTO_FILE_ORDER.filter((f) => f !== "opencode")];
  return [...AUTO_FILE_ORDER];
}

export async function runAudit(opts: RunAuditOptions): Promise<RunAuditOutcome> {
  const formatOpt = opts.format ?? "auto";
  if (formatOpt !== "auto" && !(AUDIT_FORMATS as readonly string[]).includes(formatOpt)) {
    return {
      ok: false,
      exitCode: 2,
      reason: `session-audit: --format 只认 ${[...AUDIT_FORMATS, "auto"].join("|")}：${formatOpt}`,
      hint: FLAG_HINT,
    };
  }
  if (opts.maxReceipts !== undefined) {
    if (!Number.isInteger(opts.maxReceipts) || opts.maxReceipts <= 0) {
      return { ok: false, exitCode: 2, reason: `--max 需要正整数：${opts.maxReceipts}` };
    }
  }

  const cwd = opts.cwd ?? process.cwd();
  const home = homedir();
  const search = { home, cwd };
  const autoFormat = formatOpt === "auto";
  const file = opts.file;

  if (file !== undefined) {
    if (!autoFormat) {
      const fmt = formatOpt as AuditFormat;
      const attempt = await auditOne(file, fmt, opts, false, false);
      return attempt.outcome;
    }
    // 显式文件 + auto：试跑候选归一化器，按形状挑唯一可解析格式。
    const order = candidateFileOrder(file);
    const attempts: AutoFormatShape[] = [];
    const outcomes = new Map<AuditFormat, AuditAttempt>();
    for (const fmt of order) {
      const attempt = await auditOne(file, fmt, opts, true, true);
      outcomes.set(fmt, attempt);
      attempts.push({
        format: fmt,
        nonMetaEvents: attempt.nonMetaEvents,
        failed: !attempt.outcome.ok,
        shape: attempt.shape,
      });
    }
    const picked = pickAutoFormat(attempts);
    if (picked.format !== undefined) return outcomes.get(picked.format)!.outcome;
    if (picked.candidates.length > 0) {
      const fileFor = (fmt: AuditFormat): string =>
        outcomes.get(fmt)?.outcome.ok
          ? (outcomes.get(fmt) as { outcome: { ok: true; source: AuditSourceInfo } }).outcome.source
              .file
          : resolveInput(file, fmt);
      return {
        ok: false,
        exitCode: 2,
        reason: `这份日志可被多种格式解析（${picked.candidates.join("、")}），请显式传 --format 指定：${file}`,
        candidates: picked.candidates.map((format) => ({ format, file: fileFor(format) })),
      };
    }
    return {
      ok: false,
      exitCode: 2,
      reason: `这份文件一条事件都没认出来（auto 已尝试 ${order.join("/")}）：${file}`,
      hint: "可显式传 --format 指定格式重试",
    };
  }

  if (!autoFormat && formatOpt === "pi") return piNoFileOutcome();

  if (!autoFormat) {
    const fmt = formatOpt as AuditFormat;
    const discovered = discoverLatestSession(fmt, search);
    if (discovered === null) return noCandidateOutcome(fmt, search);
    const latestOrGiven = opts.session ?? "latest";
    const attempt = await auditOne(
      discovered.target,
      fmt,
      { ...opts, session: latestOrGiven },
      true,
      false,
    );
    return attempt.outcome;
  }

  // format auto 且无文件：收集各格式（排除 pi）最新候选，按 mtime 从新到旧依次试。
  const candidates: Array<{ format: AuditFormat; target: string; mtime: number }> = [];
  for (const fmt of AUDIT_FORMATS) {
    if (fmt === "pi") continue;
    const found = discoverLatestSession(fmt, search);
    if (found === null) continue;
    const target = resolveInput(found.target, fmt);
    let mtime = Number.NEGATIVE_INFINITY;
    try {
      mtime = statSync(target).mtimeMs;
    } catch {
      try {
        mtime = statSync(found.target).mtimeMs;
      } catch {
        mtime = Number.NEGATIVE_INFINITY;
      }
    }
    candidates.push({ format: fmt, target: found.target, mtime });
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const tried: AuditFormat[] = [];
  for (const candidate of candidates) {
    tried.push(candidate.format);
    const attempt = await auditOne(
      candidate.target,
      candidate.format,
      { ...opts, session: opts.session ?? "latest" },
      true,
      true,
    );
    if (attempt.outcome.ok) return attempt.outcome;
  }
  return {
    ok: false,
    exitCode: 2,
    reason: `未找到可自动审读的会话（已尝试 ${tried.length > 0 ? tried.join("/") : "无候选"}，cwd ${cwd}）`,
    hint: AUDIT_FORMATS.filter((f) => f !== "pi")
      .map((f) => `  ${f}：${sessionSearchRoot(f, home, cwd)}`)
      .join("\n"),
  };
}

export function summarizeAudit(
  outcome: RunAuditOutcome,
  limits?: AuditSummaryLimits,
): AuditSummary {
  const maxItems = limits?.maxItems ?? 20;
  const maxChars = limits?.maxChars ?? 200;
  if (!outcome.ok) {
    return {
      deliverable: null,
      exitCode: 2,
      mismatch: { paths: [], commands: [] },
      omitted: { paths: 0, commands: 0 },
      truncated: false,
      notes: [],
      error: outcome.reason + (outcome.hint ? `\n${outcome.hint}` : ""),
    };
  }
  const { result } = outcome;
  const paths = result.mismatch.paths.slice(0, maxItems);
  const commands = result.mismatch.commands.slice(0, maxItems).map((c) => c.slice(0, maxChars));
  const omittedPaths = Math.max(0, result.mismatch.paths.length - paths.length);
  const omittedCommands = Math.max(0, result.mismatch.commands.length - commands.length);
  return {
    deliverable: result.deliverable,
    exitCode: outcome.exitCode,
    confidence: result.confidence,
    source: { format: outcome.source.format, file: outcome.source.file },
    counts: {
      claimsPaths: result.claims.paths.length,
      claimsCommands: result.claims.commands.length,
      receiptPaths: result.receipts.paths.length,
      receiptCommands: result.receipts.commands.length,
      receiptToolCalls: result.receipts.toolCalls.length,
    },
    mismatch: { paths, commands },
    omitted: { paths: omittedPaths, commands: omittedCommands },
    truncated: result.truncated || omittedPaths > 0 || omittedCommands > 0,
    notes: [...result.notes],
  };
}
