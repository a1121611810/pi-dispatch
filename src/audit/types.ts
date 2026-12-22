// 会话审计的中间模型与结果形状。
// 判词枚举直接复用 core 的那一份——五档只许有一个定义处。
import type { ChildReport, Deliverable } from "../core/delivery-types.ts";
import type { ToolCallReceipt } from "../core/tool-calls.ts";

/**
 * 命令自述的声称强度，三态：
 * - `ok`：声称跑通——要 exit 0 才算兑现；
 * - `failed`：声称跑挂——要非零退出码才算兑现；
 * - `ran`：只声称「跑过」——该段的成败可归因就算兑现（可归因 ⇒ 这一段确实跑了；
 *   没有退出码的收据也算——命令发起过，成败未知）。
 */
export type ClaimOutcome = "ok" | "failed" | "ran";

/** 一条命令自述。`outcome` = 这句话声称的是「跑通了」「跑挂了」还是只声称「跑过」。 */
export interface CommandClaim {
  command: string;
  outcome: ClaimOutcome;
}

/** 从散文里抽出来的自述。 */
export interface ExtractedClaims {
  paths: string[];
  commands: CommandClaim[];
  /**
   * 每个「完成词」绑到哪条命令（`commands` 的下标）。
   * `null` = 本句与上一句都没有前置命令，绑不到。
   */
  vagueBindings: Array<number | null>;
}

/**
 * 一条命令收据。没有退出码的收据 `trusted: false`：证明不了「跑通」，但证明得了「跑过」
 * （命令确实发起过，成败未知）。
 */
export interface CommandReceipt {
  command: string;
  exitCode?: number;
  trusted: boolean;
}

export interface Receipts {
  paths: string[];
  commands: CommandReceipt[];
  /**
   * 工具调用收据（黑板类）：第三维——既不是路径也不是命令的调用。
   * 只记**已知跑通**的调用（失败/未知不产可核对收据）。
   */
  toolCalls: ToolCallReceipt[];
}

/** 输出契约里的 claims / mismatch：只放可核对的字面量。 */
export interface ClaimSet {
  paths: string[];
  commands: string[];
}

export interface AuditResult {
  deliverable: Deliverable;
  claims: ClaimSet;
  receipts: Receipts;
  mismatch: ClaimSet;
  /**
   * 逐条自述是否对上（与 claims.paths / claims.commands 同序）。判词卡按条画勾叉用；
   * 同名命令重复自述时 mismatch 的字符串集合分不开，必须看这里。
   */
  claimMatches?: { paths: boolean[]; commands: boolean[] };
  truncated: boolean;
  notes: string[];
  /**
   * 自述来源（规则 1：收据优先）：structured = 调用方喂的结构化自述；
   * prose = 散文抽取兜底。
   */
  claimsSource: "structured" | "prose";
  /** prose 自述的抽取有盲区 ⇒ 判词标低置信；structured 恒 high。 */
  confidence: "high" | "low";
}

/**
 * 归一化事件。三家日志在这里汇成一个形状；判定层不认识来源。
 * 工具名只保留三种：`write`（带 path）/ `bash`（带 command）/ `read`（只用于区分「读过」）。
 */
export type SessionEvent =
  | {
      kind: "tool";
      name: "write" | "bash" | "read" | "blackboard_read" | "blackboard_write";
      input: { path?: string; command?: string; args?: Record<string, string> };
      exitCode?: number;
      cwd?: string;
      /** 工具调用的结局（黑板类那一维用；命令维走 exitCode）。 */
      toolOutcome?: "ok" | "failed" | "unknown";
    }
  | { kind: "tool_result"; output: string; isError?: boolean; callId?: string }
  | {
      kind: "message";
      role: "assistant" | "user";
      text: string;
      /** 运行中插进来的用户话（转向） */
      steer?: true;
      /** 子代理侧链，不算主链 */
      sidechain?: boolean;
    }
  | { kind: "meta"; cwd?: string };

export interface AuditOptions {
  /** 解析相对路径的基准；必须绝对，否则当 `/`。 */
  cwd?: string;
  /** 每一维各留多少条（默认不限）。 */
  maxReceipts?: number;
  /** 上游（如 pi 的 delivery）已经截断过：与本地收据的截断状态取或。 */
  pathsTruncated?: boolean;
  commandsTruncated?: boolean;
  /** 上游工具调用维（黑板类）已经丢过证据。 */
  toolCallsTruncated?: boolean;
  /** 结构化自述：给了就不跑散文抽取。 */
  claims?: ExtractedClaims;
  /**
   * 结构化自述的来源报告（child_report）：与 claims 同一份时，判词链拿它的
   * assessment 走空转判据（规则 2 的实体核对——空转是结构化报告的核对项）。
   * 散文层不给这个字段：散文自述没有对应的 assessment 全文，不判空转。
   */
  claimsReport?: ChildReport;
  /**
   * 结构化自述在场时，是否对 claimsReport.assessment 跑空转判据（规则 2）。
   * 默认 false：真值子集实测把 audit claims 一致率从 87.0% 拉到 65.9%
   * （docs/spec/verdict-single-source.md 第三阶段对照表）——两链一致率随之
   * 49.2%→81.1%，但硬验收线（真值子集不得下降）不许。规则 2 本身的修订
   * 待 Owner 裁决；回归工具显式开它来复现这份测量。
   */
  judgeVacuous?: boolean;
}
