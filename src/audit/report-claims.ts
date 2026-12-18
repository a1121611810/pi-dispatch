// 结构化自述抽取（唯一实现处）：ChildReport（pi 的 child_report）→ 判词链的 ExtractedClaims。
//
// files_touched → 路径自述；verified → 命令自述（exitCode 三态映射：0 ⇒ 跑通 ok，
// 非 0 ⇒ 跑挂 failed，缺 ⇒ 只声称跑过 ran）。在线面（verdict-core.ts 的旗标 /
// 覆盖度 / deliverableFactsOf）与离线面（normalize-pi.ts → session-audit CLI）
// 都从这里取——映射只有一份，两边对同一份 child_report 必得同一份自述。
//
// 抽取是确定性的纯映射：trim、去空，不做任何猜测。不认识 / 解析不出的报告形状
// 在解析层（parseChildStream 的 tool 通道 / extractReportFromText 的 fenced 块）
// 就被拒掉了——到这里的 ChildReport 已经过结构闸（summary 必须是非空字符串），
// 拿不到结构化自述时 claimsOfReport 返回 null，调用方退回散文层并标低置信。
import type { ChildReport } from "../core/delivery-types.ts";
import type { CommandClaim, ExtractedClaims, SessionEvent } from "./types.ts";

/**
 * why 按行拆：空行不算。一行 = 父方的一个问题 / 孩子的一条回应。
 * 拆行只有这一份——在线面（引擎定终态）与离线面（会话审计 CLI）都走它，
 * 两边对同一段文本必得同一个条数。
 */
export function whyLines(text: string | undefined): string[] {
  if (text === undefined) return [];
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** 孩子报告的 why 段 → 回应条数（孩子答了几条）。 */
export function reportWhyLines(report: ChildReport | null | undefined): string[] {
  return whyLines(report?.why);
}

/**
 * user message 里的 <pi-dispatch-why> 块 → 父方的 why 原文（离线面用）。
 * 块里的正文是转义过的（& < > 变成实体），但转义不改行数 ⇒ 条数与在线面一致。
 */
export function whyBlockOf(message: string | undefined): string | undefined {
  const match = /<pi-dispatch-why>([\s\S]*?)<\/pi-dispatch-why>/.exec(message ?? "");
  return match?.[1];
}

/**
 * 会话事件里第一条 user message 的 <pi-dispatch-why> 块（父方的 why）。
 * 离线面（会话审计 CLI）用：孩子会话的第一条人话就是父方拼的 user message，
 * 动机块在里面；别的会话没有这个块 ⇒ undefined（不判覆盖）。
 */
export function parentWhyOf(events: readonly SessionEvent[]): string | undefined {
  for (const event of events) {
    if (event.kind !== "message" || event.role !== "user") continue;
    return whyBlockOf(event.text);
  }
  return undefined;
}

/**
 * 结构化报告里的可核对自述：trim、去空。
 * 判词链（deliverableFactsOf）与真值裁判（verdict-baseline）共用这一份口径——
 * 两处各写一份的话，一处改了另一处不变，判决和裁判就对不上。
 */
export function reportClaims(report: ChildReport | undefined): {
  paths: string[];
  commands: Array<{ command: string; exitCode?: number }>;
} {
  return {
    paths: (report?.files_touched ?? [])
      .map((path) => path.trim())
      .filter((path) => path.length > 0),
    commands: (report?.verified ?? []).filter((claim) => claim.command.trim().length > 0),
  };
}

/** 结构化命令自述 → 判词链的三态声称：exitCode 0 ⇒ 跑通，非 0 ⇒ 跑挂，缺 ⇒ 跑过。 */
export function toCommandClaim(claim: { command: string; exitCode?: number }): CommandClaim {
  return {
    command: claim.command,
    outcome: claim.exitCode === undefined ? "ran" : claim.exitCode === 0 ? "ok" : "failed",
  };
}

/**
 * 结构化报告 → 判词链的自述输入（opts.claims）。
 * 报告不在（undefined）⇒ null：调用方退回散文层（规则 1 的兜底档）。
 * 报告在但清单为空 ⇒ 空清单：结构化来源的零自述就是零自述，不回头抽散文。
 */
export function claimsOfReport(report: ChildReport | undefined): ExtractedClaims | null {
  if (report === undefined) return null;
  const claims = reportClaims(report);
  return {
    paths: claims.paths,
    commands: claims.commands.map(toCommandClaim),
    vagueBindings: [],
  };
}
