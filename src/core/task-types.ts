// 任务与派发参数的类型。
//
// 依赖方向：只用 budget-types 这一个叶子，不依赖任何实现模块。

import type { UsageBudget } from "./budget-types.ts";
import type { CoordinatorSnapshot } from "./coordinator-types.ts";

/** 任务状态。四个终态哪儿也去不了。 */
export type TaskStatus =
  | "queued"
  | "running"
  | "stopping"
  | "awaiting_review"
  | "paused"
  | "succeeded"
  | "failed"
  | "canceled"
  | "lost";

export const TERMINAL_STATUSES = [
  "succeeded",
  "failed",
  "canceled",
  "lost",
] as const satisfies readonly TaskStatus[];

/** 全部任务状态（恢复记录的结构闸用）：七个值，少一个都不许进账。 */
export const TASK_STATUSES = [
  "queued",
  "running",
  "stopping",
  "awaiting_review",
  "paused",
  "succeeded",
  "failed",
  "canceled",
  "lost",
] as const satisfies readonly TaskStatus[];

export function isTerminal(status: TaskStatus): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

/**
 * 宿主模式：长驻（rpc / tui）可以异步派发 + 终态通知；一次性（print/json）必须同步等终态。
 * tui 的人看面在适配层 src/tui.ts（常驻 widget + footer 状态），core 不知道。
 */
export type HostMode = "long-lived" | "one-shot";

/** 只读档位。strict 挡「改」不挡「读」——它不是沙箱。 */
export type ReadOnlyTier = "strict" | "lenient";

/** 项目上下文加载方式。 */
export type ProjectContext = "auto" | "none";

/** 结构化 doneWhen 的可执行校验：命令精确匹配工具收据，真实退出码等于 expectExit（默认 0）。 */
export interface DoneWhenVerify {
  command: string;
  expectExit?: number;
}

/** 结构化 doneWhen 条目：id 用于回指，text 是判据，verify 可选。 */
export interface DoneWhenEntry {
  id: string;
  text: string;
  verify?: DoneWhenVerify;
}

/** doneWhen 兼容形状：旧字符串写法继续可用，结构化条目可带 verify。 */
export type DoneWhenItem = string | DoneWhenEntry;

/** 隔离档位。v1 只有一种：独立 git 工作区。 */
export type Isolation = "worktree";

/** 父方递给核心的派发参数。 */
export interface DispatchInput {
  /** 任务描述。必填，空就退回。子代理只看得到这一段。 */
  task: string;
  /** 为什么派它。会进子代理的提示词。 */
  why?: string;
  readOnly?: ReadOnlyTier;
  /** 覆盖子代理跑的模型。 */
  model?: string;
  /** 覆盖子代理的思考档位。 */
  thinkingLevel?: string;
  /** 最多跑多久（毫秒）。超了收掉。不给 = 不设限。 */
  timeoutMs?: number;
  projectContext?: ProjectContext;
  /** 子代理能不能写脚本批量调工具。不给 = 用会话默认值。 */
  allowScripts?: boolean;
  /** 要不要把子代理放进独立工作区。不给 = 与父方共享目录。 */
  isolation?: Isolation;
  /** 要不要开共享黑板。不给 = 不开。 */
  blackboard?: boolean;
  /** 用量预算。不给 = 不设限（受理时钉死，排队期间改不动）。 */
  usageBudget?: UsageBudget;
  /** 调用方标注的类别标签：进记录，playbook 统计按它分桶。引擎不做启发式归类。 */
  category?: string;
  /** 给 false = 这一单不注入 playbook。不给 = 默认注入（文件存在且非空时）。 */
  playbook?: boolean;
  /**
   * 等这些任务成功后再起（依赖边交给引擎排队）。
   * 未知 id 受理时拒单；依赖失败 / 取消 / lost ⇒ 本任务转 canceled 并写明 stopReason。
   */
  dependsOn?: string[];
  /** 协调者给的验收标准清单（执行者自拆步骤，父方只给目标与 done_when）。 */
  doneWhen?: DoneWhenItem[];
  /** 受理时钉死的协调者配置快照；没有 = 走 0.7.8 直接终态。 */
  coordinator?: CoordinatorSnapshot;
}

/** 安检不过时的理由。 */
export interface TaskRejection {
  status: "rejected";
  errorMessage: string;
}

/** 一条转向的收据状态。sent = 只写了盘；queued = 孩子队列见过；delivered = user 回显；seen = 回显后有过 assistant 回合；undelivered = 退出时无证据。 */
export type SteerState = "sent" | "queued" | "delivered" | "seen" | "undelivered";

/** 运行中转向的收据。运行中只写 sent；退出时按事件流证据补终态。 */
export interface SteerRecord {
  seq: number;
  /** 父方原文（不含首行标记） */
  text: string;
  at: number;
  state: SteerState;
  queuedAt?: number;
  deliveredAt?: number;
  seenAt?: number;
}

/** 派发的结果。长驻模式返回 handle，一次性模式返回完整结果。 */
export interface DispatchHandle {
  status: "queued" | "running";
  taskId: string;
  whySuppressed?: boolean;
}

/** 转向受理结果。 */
export type SteerOutcome =
  | { ok: true; taskId: string; seq: number; state: "sent"; path: string }
  | { ok: false; taskId: string; error: string };
