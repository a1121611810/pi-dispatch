// 孩子 stdout 解析结果的形状。
//
// 只有形状住在 core：core 拿得到「孩子说了什么、动了什么、花了多少」，但不知道怎么从
// 字节流里把它取出来——那是宿主形态（pi 的事件流），住在 src/host/pi-protocol.ts。

import type { ChildProgress } from "./child-contract.ts";
import type { ChildDelivery, ChildReport } from "./delivery-types.ts";
import type { SteerEvidence } from "./steer.ts";
import type { ChildUsage, TurnUsage } from "./usage-types.ts";
/** 从 pi 的事件流里抽出来的东西。 */
export interface ParsedChildStream {
  /** 最后一条 assistant 消息的文本部分（「最后一段胜出」） */
  text: string;
  /** 工具通道读到的报告 */
  toolReport: ChildReport | null;
  /** 宿主侧 message_end 上报的 usage */
  observedUsage: ChildUsage | null;
  /** 所有轮次的用量合计（每轮 usage 是单次请求量，账要按累计算） */
  observedUsageTotal: ChildUsage | null;
  /** 逐轮用量明细（缓存复用分析要它；累计 == observedUsageTotal） */
  observedTurns: TurnUsage[];
  /** 流里实测到的孩子模型/provider */
  observedModel: string | null;
  observedProvider: string | null;
  /** 孩子的真实工具轨迹——父核对结论用，不靠模型自述 */
  delivery: ChildDelivery;
  /** pi 在 system 消息里给孩子声明的工具名（父方事实，不是模型自述） */
  declaredTools: string[];
  /**
   * 这一轮以错误收尾时宿主给的失败原因（provider 错误码与消息）。
   * 空 = 没出错。pi 的 provider 报错时进程仍以 0 退出——只看退出码会把
   * 「孩子没跑起来」记成「成功但什么都没交」。
   */
  runError?: string;
  /** 运行中转向的投递证据（queue_update → user 回显 → assistant） */
  steerEvidence: SteerEvidence;
  /** 宿主外部会话引用（Freehand session id，不含目录路径）；pi 流不产此键。 */
  externalRef?: { externalId: string; sessionDir?: string };
  /** 项目 AGENTS/skills 是否实际加载（Freehand stderr 目录未信任告警 ⇒ false）。 */
  projectInstructionsApplied?: boolean;
  /** 非判词诊断说明（拦截命令等），不混入判词 notes。 */
  diagnosticNotes?: string[];
}

/** 造解析器时的可选参数：onProgress（进展回调）与 workCwd（Freehand 相对路径归因基准目录）。 */
export interface ChildParserOptions {
  onProgress?: (progress: ChildProgress) => void;
  workCwd?: string;
}

/**
 * 事件流的增量解析器：喂一截解析一截（半行自己留着），finish() 冲刷末尾的半行。
 *
 * 为什么要有它：父方只保留孩子 stdout 的尾巴（16MB 上限），退出后若拿这份尾巴重解析，
 * 早先的用量、工具通道报告与路径收据全丢了 ⇒ 账上的花费偏小、明明交了报告却被判没交。
 * 改成边喂边解析，解析吃的是**完整流**；喂完整流与一次性解析同一段流结果相等（由等价用例钉住）。
 */
export interface StreamParser {
  /** 喂一段 stdout；跨 chunk 的半行自己留着。 */
  push(chunk: string): void;
  /** 冲刷末尾的半行并交出结果（流结束时调一次）。 */
  finish(): ParsedChildStream;
  /** 运行中快照：判预算要它。 */
  snapshot(): { usage: ChildUsage | null; turns: number };
  /** 逐轮明细——缓存命中分析要它。turns.length 恒等于 snapshot().turns。 */
  turns: TurnUsage[];
  /** 在飞的工具调用数——停滞护栏要它（工具事件的形状是宿主形态，core 不认识）。 */
  openTools(): number;
  /** 运行中已观测到的外部引用（可选实现；engine 据此尽早落 externalRef）。 */
  runtimeInfo?(): { externalId?: string };
}
