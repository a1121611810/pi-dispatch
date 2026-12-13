// 会话内收据：pi 扩展的 tool_execution_end → 一条收据。
//
// 规则不在这里：去重、窗口、末次胜全在 core/evidence/receipts.ts 的 ReceiptSink
// （在线派发与离线审计共用同一份）。本文件只做「事件 → sink 输入」的映射。
//
// 三态（2026-12 实测 dist/core/tools/bash.js:322）：只有正常结束才给
// structuredContent.exit_code；timeout / abort 走 throw，没有 result。所以
// 没有数字码 = unknown，不得写 0。isError 是布尔、不是退出码，也不许拿它兜底
// ——但 isError=true 是**失败的实证**：判 failed，且**不补 0 码**
// （与 host/pi-protocol.ts 的 toolOutcomeOf 同形状：报错的执行不能带着 0 码进账）。
//
// end 事件本身不带 args（agent-session.js:1032 只发 toolCallId / toolName / result /
// isError），命令与路径由调用方按 toolCallId 从 tool_execution_start 配对后一起喂进来。
import * as nodePath from "node:path";

import type { CommandOutcome } from "../core/delivery-types.ts";
import { createReceiptSink, ONLINE_LIMITS, type ReceiptLimits } from "../core/evidence/receipts.ts";

/** 一次工具结束的事实：end 事件的字段 + 配对到的 start.args。 */
export interface ToolEndFact {
  toolName: string;
  /** tool_execution_start.args（end 事件不带参数）。 */
  args?: Record<string, unknown>;
  /** tool_execution_end.result：bash 的 structuredContent 在这里。 */
  result?: unknown;
  isError: boolean;
}

export interface SessionReceipts {
  paths: string[];
  /** 与 sink 同序：命令去重、保最近 N 条；结局末次胜。三态见 outcome。 */
  commands: CommandOutcome[];
  /** 窗口丢过证据：丢了不能被当成没做过。 */
  pathsTruncated: boolean;
  commandsTruncated: boolean;
  toolCallsTruncated: boolean;
}

/** `dispatch:turn` 落盘的 payload（冻结形状）：三态留在 outcome 里，payload 只带数字码。 */
export interface TurnReceipts {
  paths: string[];
  commands: Array<{ command: string; exitCode?: number }>;
  /**
   * 上游窗口丢过证据 ⇒ 标记跟着载荷走：下游读到它就知道
   * 「这份收据不全」，不能把丢掉的证据当成没做过。
   */
  pathsTruncated?: boolean;
  commandsTruncated?: boolean;
  toolCallsTruncated?: boolean;
}

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** 退出码三态的唯一映射：数字 0 ⇒ ok，数字非 0 ⇒ failed，缺码 ⇒ unknown（不写 0）。 */
export function outcomeOfExitCode(
  exitCode: number | undefined,
): Pick<CommandOutcome, "outcome" | "exitCode"> {
  if (exitCode === undefined) return { outcome: "unknown" };
  return { outcome: exitCode === 0 ? "ok" : "failed", exitCode };
}

/**
 * bash 的结局：isError=true ⇒ failed（**不补 0 码**）；否则只认
 * structuredContent.exit_code 的数字，缺 / 形态不对 ⇒ unknown。
 *
 * 与 host/pi-protocol.ts 的 toolOutcomeOf 同形状：报错的执行不能带着 0 码进账
 * ——否则「声称 exitCode:0」能被一次报错的执行兑现。
 */
function commandOutcomeOf(
  result: unknown,
  isError: boolean,
): Pick<CommandOutcome, "outcome" | "exitCode"> {
  const raw = recordOf(recordOf(result).structuredContent).exit_code;
  const exitCode = typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
  if (isError) {
    return {
      ...(exitCode !== undefined && exitCode !== 0 ? { exitCode } : {}),
      outcome: "failed",
    };
  }
  return outcomeOfExitCode(exitCode);
}

/**
 * 写工具的路径（唯一回退顺序）：`details.resolvedPath` / `details.path` 优先，`args.path` 兜底
 * ——与离线 omp 适配器同一口径（相对路径要靠 cwd 解析成绝对，否则与自述里的绝对路径对不上）。
 */
export function writtenPathOf(
  details: Record<string, unknown>,
  args: Record<string, unknown>,
): string | undefined {
  return str(details.resolvedPath) ?? str(details.path) ?? str(args.path);
}

function absolutePath(cwd: string | undefined, path: string): string {
  if (cwd !== undefined && !nodePath.isAbsolute(path)) return nodePath.join(cwd, path);
  return path;
}

export interface SessionReceiptOptions {
  /** 窗口：在线一回合用 ONLINE_LIMITS（默认）；离线合并整份会话传 UNLIMITED_LIMITS。 */
  limits?: ReceiptLimits;
  /** 相对路径的解析基准（会话 cwd）。 */
  cwd?: string;
}

/**
 * 把一串工具结束事实变成收据。
 * bash ⇒ 命令 + 三态结局；write / edit ⇒ 路径（失败的写没动过文件，不产收据）。
 */
export function sessionReceiptsOf(
  facts: Iterable<ToolEndFact>,
  options: SessionReceiptOptions = {},
): SessionReceipts {
  const sink = createReceiptSink(options.limits ?? ONLINE_LIMITS);
  for (const fact of facts) {
    if (fact.toolName === "bash") {
      const details = recordOf(recordOf(fact.result).details);
      const command = str(recordOf(fact.args).command) ?? str(details.command);
      if (command === undefined) continue;
      sink.noteCommand(command);
      sink.noteOutcome(command, commandOutcomeOf(fact.result, fact.isError === true));
      continue;
    }
    if (fact.toolName !== "write" && fact.toolName !== "edit") continue;
    if (fact.isError !== false) continue;
    const path = writtenPathOf(recordOf(recordOf(fact.result).details), recordOf(fact.args));
    if (path === undefined) continue;
    sink.addPath(absolutePath(options.cwd, path));
  }
  return {
    paths: [...sink.paths],
    commands: [...sink.outcomes],
    pathsTruncated: sink.pathsTruncated,
    commandsTruncated: sink.commandsTruncated,
    toolCallsTruncated: sink.toolCallsTruncated,
  };
}

/** 收据 → `dispatch:turn` 的 payload。unknown 的结局不带 exitCode（不是 0）。 */
export function turnReceiptsOf(receipts: SessionReceipts): TurnReceipts {
  return {
    paths: [...receipts.paths],
    commands: receipts.commands.map((command) => ({
      command: command.command,
      ...(command.exitCode === undefined ? {} : { exitCode: command.exitCode }),
    })),
    // 截断位只在真丢过证据时出现：载荷形状不变，丢证据的事实看得见。
    ...(receipts.pathsTruncated ? { pathsTruncated: true } : {}),
    ...(receipts.commandsTruncated ? { commandsTruncated: true } : {}),
    ...(receipts.toolCallsTruncated ? { toolCallsTruncated: true } : {}),
  };
}
