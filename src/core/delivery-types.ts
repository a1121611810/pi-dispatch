// 交付轨迹与判词的类型。
//
// 依赖方向：只用 usage-types（ChildUsage）与 tool-calls（工具调用收据）。

import type { ToolCallReceipt } from "./tool-calls.ts";
import type { ChildUsage } from "./usage-types.ts";

/**
 * 孩子的真实交付轨迹（引擎从事件流抽，不依赖模型自述）——父核对结论的唯一非自述证据。
 * 用 type 而非 interface：类型别名才有隐式索引签名（要进 JSON 结构化载荷）。
 */
/**
 * 一条命令的结局：末次胜（掩码命令的例外见 core-spec）。
 *   ok      = 已知跑通（有退出码 0，或工具明确说没出错）
 *   failed  = 已知跑挂（退出码非 0，或 isError）
 *   unknown = 结局未知（既没拿到退出码，也没拿到 isError）——不是成功，也不是失败
 */
export type CommandOutcome = {
  /** 原样命令串（与 commands 同一本账） */
  command: string;
  /** 真实退出码（pi 的 structuredContent.exit_code）；没有就缺省 */
  exitCode?: number;
  /** 三态结局 */
  outcome: "ok" | "failed" | "unknown";
};

export type ChildDelivery = {
  /** 实际调用的工具与次数（按工具名） */
  tools: Record<string, number>;
  /** 实际改过的路径（写类工具的 args.path + 跑通 bash 的重定向目标，去重、按出现顺序；读过的不算） */
  paths: string[];
  /** 实际跑过的 bash 命令（原样记串不解析；去重、有上限）——对质「自检跑了没」的观测侧 */
  commands: string[];
  /**
   * 其中**跑挂了**的那些（同受 commands 的上限）。
   * 「跑了但没通过」是出勤，不是兑现：诚实报告失败的自检不该被判成谎报，
   * 而声称 exitCode:0 的自述也不能拿一条失败观测顶过去。
   */
  failedCommands?: string[];
  /**
   * 每条跑过的命令的结局（末次胜）：真实退出码 + 三态结局。
   * 「unknown」= 那次执行的结果不可知：不能兑现 exitCode:0 的自述，也不产写盘证据。
   * 旧记录（只有 failedCommands、没有这个字段）按旧口径回退，见 core-spec。
   */
  commandOutcomes?: CommandOutcome[];
  /**
   * 工具调用收据（黑板类）：既不是路径也不是命令的那一维。
   * 只记**已知跑通**的调用（失败/未知不产可核对收据）。
   */
  toolCalls?: ToolCallReceipt[];
  /** 工具执行失败次数 */
  errors: number;
  /** 孩子最终正文长度（字符）——0 = 空交 */
  textChars: number;
  /** 畸形事件行数（不是合法事件的行）：好行照留，坏行计数 */
  malformed?: number;
  /**
   * 这一维的收据不完整：撞到上限丢了条目，或流被切（有 start 没 end，结局未知）。
   * 都是「丢了证据」——判「对不上」时要放行，但那一维有自述时判词也不盖章。
   */
  pathsTruncated?: true;
  /** 同上，命令维度 */
  commandsTruncated?: true;
  /** 同上，工具调用维度（黑板类） */
  toolCallsTruncated?: true;
};

/**
 * 报告的到达通道。none = 什么都没交，要说出来，不要装成交了。
 * prompt-json-bare = 孩子交了裸 JSON（没加围栏）——报告是真的，只是没按契约的形状交。
 */
export type ReportChannel = "tool" | "prompt-json" | "prompt-json-bare" | "none";

/**
 * 交付判词。退出码只说进程怎么了；这一列说交付有没有实测支撑，两件事分开记。
 * 定终态时由 registry 算一次，永不改 status——status 是进程事实，不是质量结论。
 */
export type Deliverable =
  /** 有自述，且每条自述都在收据里对上了 */
  | "verified"
  /** 有报告、没有可核对的自述（只读分析任务的诚实形态） */
  | "unclaimed"
  /** 有自述，只有一部分对上 */
  | "partial"
  /** 有自述但零命中、assessment 空转、工具报告早于最后一次转向、或收据被截断没法对质 */
  | "unverified"
  /** 没交报告、正文空的、也没改过文件（空跑）。收据被截断时不判这一档——证据丢了不等于没做 */
  | "absent";

/** 自述覆盖度：声称几条、对上了几条。只在 0 < matched < claimed 时记。 */
export type ClaimCoverage = { claimed: number; matched: number };

/**
 * 一条验收标准的核验结论（只看真实收据，不看模型自述）。
 * hit = 命令跑了且退出码 0；failed = 跑了但退出码非 0；missing = 收据里没有这条命令；
 * unknown = 收据不全（截断）或结局不可知，没法核；manual = 没给验证命令，只能人工看。
 */
export type DoneWhenOutcome = "hit" | "failed" | "missing" | "unknown" | "manual";

/** 逐条结论。 */
export interface DoneWhenCheckResult {
  criterion: string;
  verify?: string;
  outcome: DoneWhenOutcome;
}

/**
 * 验收核验报告：随终态通知回报给父方。
 * 只报事实（命中与否），不判 pass/fail——怎么办由父方决定。
 */
export interface DoneWhenReport {
  /** 可核的条数（带验证命令的） */
  total: number;
  /** 命中的条数（命令跑了且退出码 0） */
  hit: number;
  /** 逐条结论（含没有验证命令、只能人工看的那几条） */
  checks: DoneWhenCheckResult[];
}

/**
 * why 覆盖判定的事实：父方按行提了几个问题、孩子按行答了几条、没答的是第几条。
 * 约定顺序对应——第 i 条回应回答第 i 个问题。同一份 (why, report) 必得同一份结论
 * （判定在 src/audit/verdict-core.ts，在线面与离线面共用）。
 */
export interface WhyCoverage {
  /** 父方 why 按行拆出来的问题条数 */
  questions: number;
  /** 孩子报告 why 段按行拆出来的回应条数 */
  answers: number;
  /** 未答的问题序号（1 起；空 = 答全） */
  missing: number[];
}

/** 孩子交回的结构化报告。三段式：summary=是什么，why=为什么，assessment=怎么样；后两段是判断，findings 是证据，files_touched/usage 是回执。 */
export interface ChildReport {
  summary: string;
  why: string;
  assessment: string;
  findings?: Array<{ what: string; evidence?: string }>;
  files_touched?: string[];
  /** 交付前跑过的自检（声称——对质走收据 commands；没跑就不给此字段） */
  verified?: Array<{ command: string; exitCode?: number }>;
  usage?: ChildUsage;
}
