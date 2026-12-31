// 记录与结果：把各领域的形状组装成落账的那一份。
//
// 它是**最上层**：import 其它领域，不被其它领域 import（装反了就成环）。

import type { AcceptanceReport } from "./acceptance.ts";
import type { BudgetReceipt } from "./budget-types.ts";
import type { CacheObservation } from "./cache-metrics.ts";
import type {
  ChildDelivery,
  ChildReport,
  ClaimCoverage,
  Deliverable,
  DoneWhenReport,
  ReportChannel,
  WhyCoverage,
} from "./delivery-types.ts";
import type {
  DoneWhenCheck,
  DispatchHandle,
  Isolation,
  ReadOnlyTier,
  SteerRecord,
  TaskRejection,
  TaskStatus,
} from "./task-types.ts";
import type { ThinkingReceipt } from "./thinking-types.ts";
import type { ChildUsage } from "./usage-types.ts";
import type { BlackboardInfo, PlaybookReceipt, WorktreeInfo } from "./worktree-types.ts";

/** 记录本体。字段随状态变迁再长。 */
export interface TaskRecord {
  id: string;
  status: TaskStatus;
  task: string;
  /** 依赖声明（受理时钉死）。恢复时它指向的任务可能已不在账上——放行并记 note。 */
  dependsOn?: string[];
  ownerPid?: number;
  /** 主方进程的启动时刻——进程号会被系统重复使用，要两个都对才算活着。 */
  ownerStartMs?: number;
  startedAt?: number;
  finishedAt?: number;
  /** 子进程的真实退出码（起不来是 -1；未启动则没有） */
  exitCode?: number;
  stopReason?: string;
  /** 取消意图：true=主动叫停（含超时/预算硬门），stopping 下 exit 0 仍记 canceled；false=子进程先 exit 0、stop 来晚。 */
  cancelIntent?: boolean;
  /** 理由被开关丢弃的事实——记事件不记内容。 */
  whySuppressed?: boolean;
  report?: ChildReport;
  reportChannel?: ReportChannel;
  /** 孩子的真实用量（引擎从事件流逐轮累加，不依赖孩子交报告） */
  usage?: ChildUsage;
  /** 缓存复用观测（引擎算，不依赖孩子交报告） */
  cache?: CacheObservation;
  /** 孩子的真实交付轨迹（引擎抽的，不是模型自述） */
  delivery?: ChildDelivery;
  /** 自述的文件和收据一个都对不上——没有实测支撑 */
  deliveryUnverified?: boolean;
  /** 自检自述一条都没兑现：声称跑过的命令，收据里没有一条对得上（收据完整时才算） */
  verifyUnverified?: boolean;
  /** 收据不完整（上限／流被切／结局不可知）：那一维没法对质，判词因此不给盖章 */
  receiptTruncated?: boolean;
  /** assessment 空转（缺/过短/全正面）——小窗资格粗筛结果，信任只走记账规则 */
  assessmentVacuous?: boolean;
  /** 交付判词：退出码之外的第二条轴，定终态时算一次 */
  deliverable?: Deliverable;
  /**
   * 判词链的附加事实（note）——与 deliverable 同一次算出（deliverableVerdictOf）。
   * 只加事实、不改判词。父方靠它分清「没干成」与「没东西可核」
   * （第七阶段：`no auditable surface`）。
   */
  notes?: string[];
  /**
   * 判词口径版本（VERDICT_VERSION，registry 落账时写）。缺省 = 1（合并前旧口径）——
   * 读面据此识别老结论；单一源下 deliverableOf 读时重算，老记录的两套结论不并存。
   */
  verdictVersion?: number;
  /** 改动自述只对上一部分（0 < matched < claimed） */
  deliveryPartial?: ClaimCoverage;
  /** 自检自述只对上一部分 */
  verifyPartial?: ClaimCoverage;
  /** 产出落盘位置 */
  outputPath?: string;
  /** 孩子 stdout 超尾部上限被截断 */
  outputTruncated?: boolean;
  /** 隔离档位（只在开了时写——默认关时记录里不出现这个键） */
  isolation?: Isolation;
  /** worktree 回执（只在开了隔离时写） */
  worktree?: WorktreeInfo;
  /** 黑板信息（只在开了黑板时写） */
  blackboard?: BlackboardInfo;
  /** 转向收据（只在写过转向时出现） */
  steers?: SteerRecord[];
  /** 工具通道报告早于最后一次送达的转向——小窗资格失效 */
  reportStale?: true;
  /** 预算回执（只在给了预算时出现——默认关时记录里不出现这个键） */
  budget?: BudgetReceipt;
  /** 预算到点（软门或硬门都算）——降级交付的旗标 */
  budgetExhausted?: true;
  /** 思考档位回执（只在解析过档位时出现） */
  thinking?: ThinkingReceipt;
  /** 生效模型：受理时钉死（含回落到会话模型后的值）。只在解析得出模型时出现。 */
  model?: string;
  /** 调用方标注的类别标签（只在给了时出现） */
  category?: string;
  /** playbook 注入回执（只在实际注入了 playbook 时出现） */
  playbook?: PlaybookReceipt;
  /** 验收标准（受理时钉死；只在给了时出现） */
  doneWhen?: DoneWhenCheck[];
  /** 验收标准的核验报告（终态时按真实收据算；只在给了验收标准时出现） */
  doneWhenChecks?: DoneWhenReport;
  /** 父方验收的实跑报告（孩子成功后父方自己跑 verify 命令；只在有带 verify 的 doneWhen 时出现） */
  acceptance?: AcceptanceReport;
  /**
   * 在飞期间的返工实况：引擎每起一次返工轮 +1，面板用（TUI 行内提示）。
   * 口径与终态的 acceptance.rounds 不同：acceptance.rounds 是「用掉的返工轮数」的结论；
   * reworkRounds 是正在跑的实况计数，终态后不再变（不构成 acceptance 的输入）。
   */
  reworkRounds?: number;
  /**
   * why 覆盖判定的事实（终态时算）：父方按行问了几个、孩子按行答了几条、
   * 没答的是第几条。没给 why 时不出现——没有可对质的面，不造 0/0 的假结论。
   */
  whyCoverage?: WhyCoverage;
  /** 受理时记下的「判据重复」：既在 why 又在 doneWhen 的那些判据（不拒单，只记一笔） */
  whyDupCriteria?: string[];
  /** 受理时记下的「why 里的命令没登记 verify」：那些命令原文（不拒单，只提醒） */
  whyUnverifiedCommands?: string[];
  /** 实际执行后端（默认 pi 省略键，保持旧 pi 初始键集合不变）。 */
  backend?: "pi" | "freehand";
  /** 用户请求的后端（Freehand 本体异常降级 pi 时为 "freehand"）。 */
  requestedBackend?: "pi" | "freehand";
  /** 预检异常降级原因（与 skippedParams 互斥）。 */
  fallbackReason?: string;
  /** 受理时快照的 Freehand 参数跳过清单（仅 Freehand 接单时写入）。 */
  skippedParams?: string[];
  /** 非隔离 Freehand 的工作目录（受理时钉死，同时供 spawn 与非隔离 verify 用）。 */
  workCwd?: string;
  /** spawn 出 pid 立即落盘的拥有进程凭证。 */
  ownedProcess?: OwnedProcessInfo;
  /** 外部会话引用（Freehand session id，不含目录路径）。 */
  externalRef?: { externalId: string; sessionDir?: string };
  /** Freehand 回合对应的影子仓检查点锚（终态钉入，供快照 diff/review 回查）。 */
  freehandSnapshot?: { sessionDir: string; commit: string; end: string; entryCount: number };
  /** 人类执行 Freehand 快照回滚的回执（不修改历史 deliverable 判词）。 */
  undone?: { at: number; source: "human"; files: Array<{ path: string; status: string }> };
  /** Freehand 实际生效的 --effort（映射成功时写入）。 */
  freehandEffort?: string;
  /** 项目 AGENTS/skills 是否加载（Freehand 目录未信任告警时为 false）。 */
  projectInstructionsApplied?: boolean;
  /** 非判词诊断说明（bash 拦截等），绝不混入判词 notes。 */
  diagnosticNotes?: string[];
  /** 脱敏原始 trace 路径（Freehand 的 trace.jsonl）。 */
  tracePath?: string;
  /** trace 落盘超过 16MiB 被截断（不污染 delivery 截断位）。 */
  traceTruncated?: boolean;
}

/** 跑完之后的完整结果。 */
export interface DispatchResult {
  status: "succeeded" | "failed" | "canceled" | "lost";
  taskId: string;
  text: string;
  exitCode: number;
  /** 孩子到底有没有被起起来（取消/拒绝时是 false） */
  started: boolean;
  /** finishedAt - startedAt（ms） */
  durationMs: number;
  usage?: ChildUsage;
  /** 缓存复用观测（引擎算，不依赖孩子交报告） */
  cache?: CacheObservation;
  errorMessage?: string;
  readOnlyTier: ReadOnlyTier;
  outputPath: string;
  whySuppressed?: boolean;
  report?: ChildReport;
  reportChannel: ReportChannel;
  delivery?: ChildDelivery;
  /** 自述的文件和收据一个都对不上——没有实测支撑 */
  deliveryUnverified?: boolean;
  /** 自检自述一条都没兑现：声称跑过的命令，收据里没有一条对得上（收据完整时才算） */
  verifyUnverified?: boolean;
  /** 收据不完整（上限／流被切／结局不可知）：那一维没法对质，判词因此不给盖章 */
  receiptTruncated?: boolean;
  /** assessment 空转（缺/过短/全正面）——小窗资格粗筛结果，信任只走记账规则 */
  assessmentVacuous?: boolean;
  /** 交付判词：退出码之外的第二条轴 */
  deliverable?: Deliverable;
  /** 判词链的附加事实（note；与 deliverable 同一次算出） */
  notes?: string[];
  /** 改动自述只对上一部分 */
  deliveryPartial?: ClaimCoverage;
  /** 自检自述只对上一部分 */
  verifyPartial?: ClaimCoverage;
  outputTruncated: boolean;
  /** 隔离档位（只在开了时带出） */
  isolation?: Isolation;
  /** worktree 回执（只在开了隔离时带出） */
  worktree?: WorktreeInfo;
  /** 黑板信息（只在开了黑板时带出） */
  blackboard?: BlackboardInfo;
  /** 转向收据（只在写过转向时带出） */
  steers?: SteerRecord[];
  /** 工具通道报告早于最后一次送达的转向 */
  reportStale?: true;
  /** 预算回执（只在给了预算时带出） */
  budget?: BudgetReceipt;
  /** 预算到点（降级交付） */
  budgetExhausted?: true;
  /** 思考档位回执（只在解析过档位时带出） */
  thinking?: ThinkingReceipt;
  /** 验收标准的核验报告（只在给了验收标准时带出） */
  doneWhenChecks?: DoneWhenReport;
  /** 父方验收的实跑报告（只在有带 verify 的 doneWhen 时带出） */
  acceptance?: AcceptanceReport;
  /** why 覆盖判定的事实（一次性宿主拿得到这一份；长驻宿主走终态通知） */
  whyCoverage?: WhyCoverage;
  /** 受理时记下的「判据重复」（既在 why 又在 doneWhen） */
  whyDupCriteria?: string[];
  /** 受理时记下的「why 里的命令没登记 verify」：那些命令原文 */
  whyUnverifiedCommands?: string[];
}

export type DispatchOutcome = DispatchHandle | TaskRejection | DispatchResult;

export interface OwnedProcessInfo {
  pid: number;
  processStartMs: number;
  commandSignature: string;
}
