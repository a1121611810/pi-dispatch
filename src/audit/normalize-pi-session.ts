// pi 主会话 transcript（`~/.pi/agent/sessions/<桶>/<时间戳>_<id>.jsonl`）→
// 归一化事件 + 收据 + 并发计数。
//
// 与 normalize-pi.ts 不是一条腿：那份读 `pi --mode json` 的**子代理**事件流（core 的
// delivery 已经归一过）；这份读主会话的**落盘条目**——`message` 是正文与工具轨迹，
// `custom` 里 `customType === "dispatch:turn"` 是运行时钩子每回合落的一笔收据与并发读数
// （custom 条目不进 LLM 上下文，零 token 税）。
//
// 退出码只从 dispatch:turn 来：transcript 不落 structuredContent（实测 15,008 条 bash
// 结果里 14,665 条连 details 都没有），从正文抠退出码是明确不做的。所以历史会话
// （没有 dispatch:turn）零退出码 ⇒ 判词不可能凭空 verified。
//
// **收据的唯一来源是 dispatch:turn**（absorbTurn 吸进来的那些）。transcript 的
// `message` 工具轨迹**不产收据**——正文里的写盘动作与「测试通过」的输出不是可核对
// 收据，那正是这份工具要消除的自证循环（docs/spec/session-audit-requirement.md:62：
// 历史会话只能 unclaimed / unverified，never verified）。轨迹本身按 toolCallId 配
// args 留在 `trajectory` 里，只作记录；审计的收据层只认事件（collectReceipts），
// 事件里的收据型 tool 事件全部来自 dispatch:turn。
import * as nodePath from "node:path";

import { extractReportFromText } from "../core/child-contract.ts";
import type { ChildReport } from "../core/delivery-types.ts";
import {
  createReceiptSink,
  UNLIMITED_LIMITS,
  type ReceiptSink,
} from "../core/evidence/receipts.ts";
import { claimsOfReport, whyBlockOf } from "./report-claims.ts";
import { outcomeOfExitCode, writtenPathOf, type SessionReceipts } from "./session-receipts.ts";
import type { ExtractedClaims, SessionEvent } from "./types.ts";

/** 一回合的并发读数（`dispatch:turn` 的 parallelism）。 */
export interface PiSessionParallelism {
  dispatches: number;
  soloWhileIdle: number;
  riskyParallel: number;
  seatsFreeMin: number;
}

export interface NormalizedPiSession {
  events: SessionEvent[];
  /**
   * 工具轨迹：transcript 里的工具执行记录（bash / write）。
   * **不产收据**——收据的唯一来源是 dispatch:turn；这里只留记录。
   */
  trajectory: SessionEvent[];
  report: string | null;
  /**
   * 正文里有结构化自述块（fenced json）时按同一份 report-claims 映射；
   * 没有 ⇒ null（CLI 退回散文抽取，规则 1 的兜底档）。
   */
  claims: ExtractedClaims | null;
  /** claims 的来源报告（判词链拿它的 assessment 走空转判据；claims 为 null 时它是 null） */
  claimsReport: ChildReport | null;
  /**
   * 第一条 user message 里的 <pi-dispatch-why> 块（父方的 why）。
   * 离线面据此算 why 覆盖判定——抽取走 report-claims.ts 的同一份拆行逻辑。
   * 没有这个块（不是孩子会话 / 父方没给 why）⇒ undefined（不判覆盖）。
   */
  parentWhy?: string;
  /** 一条 dispatch:turn 都没有的历史会话 ⇒ null（「没记」不等于「没派」）。 */
  parallelism: PiSessionParallelism | null;
  malformed: number;
  /**
   * 上游（dispatch:turn 载荷）丢过证据 ⇒ 透出：丢了不能被当成没做过。
   * CLI 的 upstreamFlags 直接读这三个字段。
   */
  pathsTruncated: boolean;
  commandsTruncated: boolean;
  toolCallsTruncated: boolean;
}

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const nonNegativeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

/** 正文文本块：content 是数组，也可能是裸字符串。thinking / toolCall 不在里面。 */
function textBlocks(content: unknown): string[] {
  if (typeof content === "string") return content === "" ? [] : [content];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (block !== "") out.push(block);
      continue;
    }
    if (block === null || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown };
    if (str(b.type) === "text" && typeof b.text === "string") out.push(b.text);
  }
  return out;
}

interface TurnCounts {
  dispatches: number;
  soloWhileIdle: number;
  riskyParallel: number;
  seatsFreeMin: number | undefined;
}

/** 上游丢过证据的标记：丢了不能被当成没做过。 */
interface TurnTruncation {
  pathsTruncated: boolean;
  commandsTruncated: boolean;
  toolCallsTruncated: boolean;
}

/**
 * 吸收一条 dispatch:turn：收据进同一个 sink（去重 / 窗口 / 末次胜沿用），并发读数累加。
 * 认不出的 payload 跳过——写者是自己人，不在这里造第二种失败。
 */
function absorbTurn(
  data: unknown,
  sink: ReceiptSink,
  counts: TurnCounts,
  cwd: string | undefined,
  truncation: TurnTruncation,
): void {
  const payload = recordOf(data);

  const receipts = recordOf(payload.receipts);
  // 上游窗口丢过证据 ⇒ 标记透出（不是「没做过」）。
  if (receipts.pathsTruncated === true) truncation.pathsTruncated = true;
  if (receipts.commandsTruncated === true) truncation.commandsTruncated = true;
  if (receipts.toolCallsTruncated === true) truncation.toolCallsTruncated = true;
  const paths = Array.isArray(receipts.paths) ? receipts.paths : [];
  for (const raw of paths) {
    const path = str(raw);
    // 与正文轨迹同一口径解析成绝对：同一文件不许因为「相对/绝对」两形而占两条收据。
    if (path !== undefined) sink.addPath(absolutePath(cwd, path));
  }
  const commands = Array.isArray(receipts.commands) ? receipts.commands : [];
  for (const raw of commands) {
    const entry = recordOf(raw);
    const command = str(entry.command);
    if (command === undefined) continue;
    // 三态映射只有一份（session-receipts.ts）：这边只把 payload 的码还原成数字或「没有」。
    const exitCode =
      typeof entry.exitCode === "number" && Number.isFinite(entry.exitCode)
        ? entry.exitCode
        : undefined;
    sink.noteCommand(command);
    sink.noteOutcome(command, outcomeOfExitCode(exitCode));
  }

  const parallel = recordOf(payload.parallelism);
  counts.dispatches += nonNegativeInt(parallel.dispatches) ?? 0;
  counts.soloWhileIdle += nonNegativeInt(parallel.soloWhileIdle) ?? 0;
  counts.riskyParallel += nonNegativeInt(parallel.riskyParallel) ?? 0;
  const seatsFree = nonNegativeInt(parallel.seatsFreeMin);
  if (seatsFree !== undefined)
    counts.seatsFreeMin =
      counts.seatsFreeMin === undefined ? seatsFree : Math.min(counts.seatsFreeMin, seatsFree);
}

/** 相对路径用会话 cwd 解析成绝对（`normalizePath` 只在含 `..` 时才用 cwd）。 */
function absolutePath(cwd: string | undefined, path: string): string {
  if (cwd !== undefined && !nodePath.isAbsolute(path)) return nodePath.join(cwd, path);
  return path;
}

interface PendingCall {
  name: string;
  args: Record<string, unknown>;
}

/**
 * 收据 → 收据型 tool 事件：审计的收据层只认事件（collectReceipts）。
 * 一条工具执行 = 一条事件（与其它适配器同形状）。
 *
 * 来源只有 dispatch:turn（absorbTurn 吸进来的）——transcript 的工具轨迹不在这里，
 * 它不产收据。
 */
function receiptEvents(receipts: SessionReceipts, cwd: string | undefined): SessionEvent[] {
  const events: SessionEvent[] = [];
  const where = cwd === undefined ? {} : { cwd };
  for (const outcome of receipts.commands) {
    events.push({
      kind: "tool",
      name: "bash",
      input: { command: outcome.command },
      ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
      ...where,
    });
  }
  for (const path of receipts.paths) {
    events.push({ kind: "tool", name: "write", input: { path }, ...where });
  }
  return events;
}

export function normalizePiSession(lines: Iterable<string>): NormalizedPiSession {
  const events: SessionEvent[] = [];
  const trajectory: SessionEvent[] = [];
  const pending = new Map<string, PendingCall[]>();
  const sink = createReceiptSink(UNLIMITED_LIMITS);
  const counts: TurnCounts = {
    dispatches: 0,
    soloWhileIdle: 0,
    riskyParallel: 0,
    seatsFreeMin: undefined,
  };
  const truncation: TurnTruncation = {
    pathsTruncated: false,
    commandsTruncated: false,
    toolCallsTruncated: false,
  };
  let malformed = 0;
  let sawTurn = false;
  let cwd: string | undefined;
  let seenUser = false;
  let report: string | null = null;
  let parentWhy: string | undefined;

  for (const line of lines) {
    if (line.trim() === "") continue;
    let record: Record<string, unknown>;
    try {
      // BOM 剥离：文件开头的 U+FEFF 会让第一行 JSON.parse 直接失败（那行往往是 session 头，cwd 就丢了）。
      const payload = line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
      const parsed: unknown = JSON.parse(payload);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        malformed++;
        continue;
      }
      record = parsed as Record<string, unknown>;
    } catch {
      malformed++;
      continue;
    }

    const type = str(record.type);
    if (type === "session") {
      // 只取 cwd；会话头未必是第一行（真机里 title 之类会排在前面）。
      if (cwd === undefined) cwd = str(record.cwd);
      continue;
    }
    if (type === "custom") {
      if (str(record.customType) !== "dispatch:turn") continue;
      sawTurn = true;
      absorbTurn(record.data, sink, counts, cwd, truncation);
      continue;
    }
    if (type !== "message") continue;

    const message = recordOf(record.message);
    const role = str(message.role);

    if (role === "user") {
      const text = textBlocks(message.content).join("\n").trim();
      if (text === "") continue;
      // 第一条人话是任务本身，其后都是转向（判词层用 steer 判「报告早于转向」）。
      if (seenUser) events.push({ kind: "message", role: "user", text, steer: true });
      else {
        events.push({ kind: "message", role: "user", text });
        // 第一条人话里带 <pi-dispatch-why> ⇒ 这是孩子会话：父方的 why 就在里面。
        parentWhy = whyBlockOf(text);
      }
      seenUser = true;
      continue;
    }

    if (role === "assistant") {
      const content = message.content;
      const texts: string[] = [];
      for (const text of textBlocks(content)) {
        const trimmed = text.trim();
        if (trimmed === "") continue;
        texts.push(trimmed);
        events.push({ kind: "message", role: "assistant", text: trimmed });
      }
      // 工具调用块不进正文：按 id 排队，等 toolResult 配对（同 id 多次调用不覆盖）。
      if (Array.isArray(content)) {
        for (const block of content) {
          const b = recordOf(block);
          if (str(b.type) !== "toolCall") continue;
          const id = str(b.id);
          const name = str(b.name);
          if (id === undefined || name === undefined) continue;
          const call: PendingCall = { name, args: recordOf(b.arguments) };
          const queue = pending.get(id);
          if (queue === undefined) pending.set(id, [call]);
          else queue.push(call);
        }
      }
      // 报告 = 最后一条含非空 text 块的 assistant 消息（多块按序拼接）。
      if (texts.length > 0) report = texts.join("\n");
      continue;
    }

    if (role !== "toolResult") continue;

    const id = str(message.toolCallId);
    const call = id === undefined ? undefined : pending.get(id)?.shift();
    const toolName = str(message.toolName) ?? call?.name;
    if (toolName === undefined) continue;
    const details = recordOf(message.details);
    const args = call?.args ?? {};

    // 轨迹：只作记录，**不产收据**（收据唯一来源 = dispatch:turn）。
    if (toolName === "bash") {
      const command = str(args.command) ?? str(details.command);
      if (command === undefined) continue;
      // 退出码不在这里：transcript 不落 structuredContent。无码 = 未知，不合成 0。
      trajectory.push({
        kind: "tool",
        name: "bash",
        input: { command },
        cwd: str(details.cwd) ?? cwd,
      });
      continue;
    }

    if (toolName !== "write" && toolName !== "edit") continue;
    // 失败的写没动过文件：不记路径（与离线 omp 适配器同一口径）。
    if (message.isError !== false) continue;
    const path = writtenPathOf(details, args);
    if (path === undefined) continue;
    trajectory.push({
      kind: "tool",
      name: "write",
      input: { path: absolutePath(cwd, path) },
      cwd,
    });
  }

  if (cwd !== undefined) events.unshift({ kind: "meta", cwd });
  const receipts: SessionReceipts = {
    paths: [...sink.paths],
    commands: [...sink.outcomes],
    pathsTruncated: sink.pathsTruncated,
    commandsTruncated: sink.commandsTruncated,
    toolCallsTruncated: sink.toolCallsTruncated,
  };
  // 收据并进事件：审计的收据层只认事件（collectReceipts）。
  events.push(...receiptEvents(receipts, cwd));

  // 结构化自述：与子代理同一份提取与映射（fenced json → claimsOfReport）。
  // 抽不出 = null ⇒ 判词层退回散文抽取，不在这里猜。
  const structuredReport = report === null ? null : extractReportFromText(report).report;

  return {
    events,
    trajectory,
    report,
    ...(parentWhy !== undefined ? { parentWhy } : {}),
    claims: structuredReport === null ? null : claimsOfReport(structuredReport),
    claimsReport: structuredReport,
    parallelism: sawTurn
      ? {
          dispatches: counts.dispatches,
          soloWhileIdle: counts.soloWhileIdle,
          riskyParallel: counts.riskyParallel,
          // 写者保证有；缺了按 0（并发读数最保守的一档，不给「空座很多」的假象）。
          seatsFreeMin: counts.seatsFreeMin ?? 0,
        }
      : null,
    malformed,
    pathsTruncated: truncation.pathsTruncated || sink.pathsTruncated,
    commandsTruncated: truncation.commandsTruncated || sink.commandsTruncated,
    toolCallsTruncated: truncation.toolCallsTruncated || sink.toolCallsTruncated,
  };
}
