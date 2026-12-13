// pi 的事件流 → 归一化事件。
//
// 不另写解析器：pi 的流格式（`parseChildStream`）本来就带「工具轨迹 + 正文」，
// 派发引擎的判词也是从这一份数据算的。这里只做搬运：
//   路径收据 ← delivery.paths；命令收据 ← delivery.commands（退出码照抄 core 观测到的真实码）；
//   报告 ← 最后一条 assistant 的文本；
//   结构化自述 ← 从日志里抽 child_report（tool 通道优先，退 prompt-json fenced 块——
//     与在线引擎 finalize 的同一份抽取），映射走 audit 侧唯一的 report-claims.ts。
import { extractReportFromText } from "../core/child-contract.ts";
import type { ChildReport } from "../core/delivery-types.ts";
import { UNLIMITED_LIMITS } from "../core/evidence/receipts.ts";
import { parseChildStream } from "../host/pi-protocol.ts";
import { claimsOfReport } from "./report-claims.ts";
import type { ExtractedClaims, SessionEvent } from "./types.ts";

export interface NormalizedPi {
  events: SessionEvent[];
  report: string | null;
  /**
   * 从日志里抽出的结构化自述（child_report → claimsOfReport），
   * 与在线面同一份 schema、同一份映射。抽不出（两种通道都没有）= null——
   * CLI 据此退回散文层（confidence=low）。报告在但清单为空 ⇒ 空清单：
   * 结构化来源的零自述就是零自述（规则 1：不回头抽散文）。
   */
  claims: ExtractedClaims | null;
  /** claims 的来源报告（判词链拿它的 assessment 走空转判据）；claims 为 null 时它是 null。 */
  claimsReport: ChildReport | null;
  malformed: number;
  /** 上游（core 的 delivery 窗口）已经截断过：判词层要当证据不全处理。 */
  pathsTruncated: boolean;
  commandsTruncated: boolean;
  /** 上游工具调用维（黑板类）已经丢过证据。 */
  toolCallsTruncated: boolean;
  /**
   * 这一轮以错误收尾时宿主给的失败原因（provider 错误码与消息）。
   * 空 = 没出错。在线面同一份解析结果 ⇒ 两边对同一份流给同一个答案。
   */
  runError?: string;
}

export function normalizePi(lines: Iterable<string>): NormalizedPi {
  const raw = [...lines].join("\n");
  // 离线归一化传**无限**窗口：在线那三个上限是实时快照的内存约束，
  // 不该烙进离线的证据（这一条之前让离线的 --max 只能收紧、不能放宽）。
  const parsed = parseChildStream(raw, UNLIMITED_LIMITS);
  const events: SessionEvent[] = [];

  for (const path of parsed.delivery.paths) {
    events.push({ kind: "tool", name: "write", input: { path } });
  }
  // 退出码照抄 core 观测到的**真实码**：没码就不给码。
  // 给码 = 判词层认它可信（verdict.ts：trusted = typeof exitCode === "number"），
  // 没码 ⇒ trusted=false ⇒ 不产写盘证据、判词不顶格 verified。
  // 旧口径在这里编造 0/1，把「结局未知」变成了「跑通了」。
  const outcomes = new Map(
    (parsed.delivery.commandOutcomes ?? []).map((outcome) => [outcome.command, outcome]),
  );
  for (const command of parsed.delivery.commands) {
    const exitCode = outcomes.get(command)?.exitCode;
    events.push({
      kind: "tool",
      name: "bash",
      input: { command },
      ...(typeof exitCode === "number" ? { exitCode } : {}),
    });
  }
  // 工具调用（黑板类）：第三维收据。pi 的流已经判过结局（在线只记跑通的），
  // 这里照抄成事件——离线 collectReceipts 用同一份 toolReceiptOf 判定，
  // 两边口径同序同语义。
  for (const call of parsed.delivery.toolCalls ?? []) {
    events.push({
      kind: "tool",
      name: call.name as "blackboard_read" | "blackboard_write",
      input: call.args !== undefined ? { args: call.args } : {},
      toolOutcome: call.outcome,
    });
  }

  const text = parsed.text.trim();
  if (text !== "") events.push({ kind: "message", role: "assistant", text });

  // 结构化自述：与在线引擎同一份通道优先序（tool 通道 → prompt-json fenced 块）。
  // 解析层过不了结构闸（summary 非空字符串等）就是抽不出——null，退回散文层；
  // 不做任何猜测或补全。
  const structuredReport = parsed.toolReport ?? extractReportFromText(parsed.text).report;

  return {
    events,
    report: text === "" ? null : text,
    claims: structuredReport !== null ? claimsOfReport(structuredReport) : null,
    claimsReport: structuredReport,
    // 解析器数了坏行（core 只在 >0 时出这个键）——别再吞掉：
    // 吞掉的话 CLI 那条「N 行读不了」的 note 永不出现，父方以为读全了。
    malformed: parsed.delivery.malformed ?? 0,
    pathsTruncated:
      parsed.delivery.pathsTruncated === true ||
      (parsed.delivery as { lostPath?: boolean }).lostPath === true,
    commandsTruncated: parsed.delivery.commandsTruncated === true,
    toolCallsTruncated: parsed.delivery.toolCallsTruncated === true,
    ...(parsed.runError !== undefined ? { runError: parsed.runError } : {}),
  };
}
