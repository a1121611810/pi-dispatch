// 协调者模式的纯类型。零运行期导出——不进任何白名单，也不长成类型口袋。
// 桶级配置住 <bucket>/coordinator.json；受理时把当时快照钉进记录，之后改配置不追溯。

import type { UsageBudget } from "./budget-types.ts";

/** 桶级路由条目：按任务 category 覆盖执行者默认。 */
export interface RoutingPolicy {
  model?: string;
  thinkingLevel?: string;
  usageBudget?: UsageBudget;
}

/** 桶级配置（解析后的确定性形状）。 */
export interface CoordinatorConfig {
  /** 默认开。false 时新派发走 0.7.8 直接终态；在飞任务按受理快照走完。 */
  enabled: boolean;
  /** 显式执行者思考档；缺省 = 模型最低支持档。 */
  executorThinking?: string;
  /** 桶级默认模型；缺省 = 会话默认。 */
  model?: string;
  /** 桶级默认用量预算；缺省 = 不设限。 */
  usageBudget?: UsageBudget;
  /** 按 category 的路由覆盖；缺省 = 不路由（不写任何默认项）。 */
  routing?: Record<string, RoutingPolicy>;
  /** 默认关：软证据只作输入。开后非 verified 的 pass 被拒。 */
  strictAudit: boolean;
  /** immediate = 运行中写信箱；queue = 留到本轮结束并入下一轮 prompt。 */
  steerMode: "immediate" | "queue";
  /** 协调者模式下 running/stopping 的逻辑并发上限，夹在 1..16。 */
  maxConcurrent: number;
  /** TUI 时间线渲染窗口，夹在 100..200。 */
  timelineWindow: number;
  /** workflow.jsonl 单条事件序列化上限（字节）。 */
  maxEventBytes: number;
}

/** 受理时钉死的协调者快照（进 DispatchInput / TaskRecord）。 */
export interface CoordinatorSnapshot {
  enabled: boolean;
  executorThinking?: string;
  strictAudit: boolean;
  steerMode: "immediate" | "queue";
  maxConcurrent: number;
}

/** 审核裁量。 */
export type ReviewDecision = "pass" | "redo";

/** 一条审核留痕。 */
export interface ReviewRecord {
  round: number;
  decision: ReviewDecision;
  at: number;
  feedback?: string;
  deliverable?: string;
}
