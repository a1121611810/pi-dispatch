#!/usr/bin/env node
// 判词基线：同一份证据过判词链，把「两个面（dispatch_list / session-audit）对同一份
// 证据判得不一样」钉在真实语料上。第二阶段起判词是**单一实现**
// （src/audit/verdict.ts + core 适配器 src/audit/verdict-core.ts），本工具的三条腿
// 全部经由它：一致率量的是「两个面的收据窗口/自述来源差异」，不再是两套判词逻辑。
//
// 三种模式：
//   默认                快照：对语料全量双跑，写 rows.jsonl + summary.json（合并后快照）
//   --compare A B       对照：两次快照的 rows.jsonl，输出「一致率 + 真值子集一致率」
//                       合并前后对照表（硬验收线：真值子集一致率不得下降）
//   真值子集            默认快照末尾自动打印（supported/unclaimed/false_claim 有裁判，
//                       null 不计入）
//
// 真值裁判口径：路径收据钉死在合并前（只认写类工具 args.path，不认重定向目标——
// truthPathsOf）；命令维第四阶段起与判词链**同口径**（段级归因，src/core/match.ts 的
// known/failed）。判词口径可以进化，裁判表不许各写一份——同一次改动里两处一起改。
//
// 真值（truth）只从收据客观派生，不用 LLM、不拍脑袋：
//   false_claim  自述某命令成功（exitCode:0），而收据**证明其中一段真的挂了**；
//   unclaimed    报告提到某路径，收据里从未出现；
//   supported    每条自述都能在收据里对上（成功自述要 0 码且段 known、失败自述要非零码
//                且段 failed、无码自述任一条命中即可）；
//   null         客观推不出来（没日志/没自述/段级归因推不出），留给人工抽检。
//
// 收据的权威来源：记录里的 delivery 是引擎**落账时的快照**（旧记录只有 failedCommands，
// 没有逐条退出码）；output.log 是原始事件流，引擎的 delivery 本来就是从它抽的
// （parseChildStream）。基线的收据一律**重新解析 output.log**——逐条退出码只在流里有，
// 记录快照是二手的。output.log 缺失的记录，audit 链与真值都推不出来，如实记 null。
//
// core 侧两条腿：dispatch_list 面读的是**落账旗标**（deliverableOf 自己不验 claims，
// satisfaction 是 finalize 时算的旗标）——老记录的旗标是旧代码算的，会过时；所以另跑一条
// 鲜算腿：用 core 自己 export 的判定函数（verifyUnverified / deliveryUnverified /
// deliveryCoverage / verifyCoverage / assessmentVacuous）对着重解析的流重算旗标再
// deliverableOf。合并判词要对的是鲜算腿；落账腿报的是线上面的真实差距。
//
// 两条 audit 腿的分工（一个比链、一个比口径）：
//   auditClaims  喂从日志里抽出的结构化自述（normalizePi 的 claims/claimsReport——
//                tool 通道优先，退 prompt-json；与 session-audit CLI 同一条路径），
//                claimsReport 在场时空转判据生效；抽不出则这条腿如实退回散文。
//                与 core 同一份声称时，分歧只可能来自判词链本身与收据适配器差异；
//   auditProse   不喂自述，让 audit 从最后正文自己抽——这是 session-audit 对 pi 日志的
//                实 shipping 行为（第三阶段之前）；core↔auditProse 的差距里多出一根轴：
//                声称来源（结构化 child_report vs 散文抽取），5 类之外的第六根。
//
// 真值（truth）只从收据客观派生，不用 LLM、不拍脑袋：
//   false_claim  自述某命令成功（exitCode:0），而收据**证明其中一段真的挂了**（段级归因）；
//   unclaimed    报告提到某路径，收据里从未出现；
//   supported    每条自述都能在收据里对上（成功自述要 0 码且段 known、失败自述要非零码
//                且段 failed、无码自述任一条命中即可）；
//   null         客观推不出来（没日志/没自述/段级归因推不出），留给人工抽检。
//
// 用法：node scripts/verdict-baseline.ts [--root ~/.pi/dispatch] [--out out/verdict-baseline]
// 产出：<out>/rows.jsonl（每条记录一行）+ <out>/summary.json + 摘要打印到 stdout。
// 真实语料留在本机不入库；仓库里只有本工具、夹具与聚合数字。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { claimHit, extractClaims, normalizePi } from "../src/audit/index.ts";
import { audit } from "../src/audit/index.ts";
import type { ExtractedClaims } from "../src/audit/index.ts";
import { claimsOfReport, reportClaims } from "../src/audit/report-claims.ts";
import {
  deliverableOf,
  deliveryCoverage,
  deliveryUnverified,
  verifyCoverage,
  verifyUnverified,
} from "../src/audit/verdict-core.ts";
import { assessmentVacuous } from "../src/audit/verdict.ts";
import {
  pathMatches,
  scanCommand,
  segmentsMatch,
  VERIFIED_COMMAND_MAX_CHARS,
} from "../src/core/child.ts";
import type { CommandSegment } from "../src/core/child.ts";
import type {
  ChildDelivery,
  ChildReport,
  ClaimCoverage,
  CommandOutcome,
  Deliverable,
} from "../src/core/delivery-types.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { readRecordsDir } from "../src/core/storage.ts";
import { parseChildStream } from "../src/host/pi-protocol.ts";
import { isDirectInvocation } from "./test.ts";

// ── 真值派生 ────────────────────────────────────────────────────────────────

/** 真值只有四档；null = 客观推不出来，留人工抽检。 */
export type Truth = "false_claim" | "unclaimed" | "supported" | null;

export interface TruthReceipts {
  paths: string[];
  /** 逐条命令的真实退出码（末次胜）；没有码 = 结局未知。 */
  commands: Array<{ command: string; exitCode?: number }>;
}

export interface TruthInput {
  report: ChildReport | undefined;
  receipts: TruthReceipts;
  /** output.log 缺失/读不了：没有可派生的证据。 */
  hasLog: boolean;
}

const squash = (text: string): string => text.replaceAll(/\s+/g, " ").trim();

/**
 * 自述的强度三态（与 src/audit/report-claims.ts 的 toCommandClaim 同一映射）。
 */
type TruthStrength = "ok" | "failed" | "ran";

const truthStrength = (exitCode: number | undefined): TruthStrength =>
  exitCode === undefined ? "ran" : exitCode === 0 ? "ok" : "failed";

/** 自述命令被报告上限截断时带 … 尾巴——段匹配里它当通配（与判词链同一处理）。 */
const claimTruncated = (command: string): boolean =>
  command.length >= VERIFIED_COMMAND_MAX_CHARS && command.endsWith("…");

/**
 * 段级归因：收据里的**这一段**能不能算兑现了这条自述。
 *
 * - ok：要收据退出码 0，且这一段 known（整串退出码能代表它——只有 `&&` 串起来的段
 *   才有这个资格；`cmd | tail` 的退出码是 tail 的，cmd 的成败被掩掉了）；
 * - failed：要收据退出码非 0，且这一段 failed（`a && b` 退 1 时两边都不可推，
 *   不能把「b 失败了」算成兑现；`a ; b` 退 1 时 b 可推）。
 * - ran：只声称跑过——存在即跑过，不查成败归因。
 */
function truthAttributable(
  strength: TruthStrength,
  exitCode: number | undefined,
  segment: CommandSegment,
): boolean {
  if (strength === "ok") return exitCode === 0 && segment.known;
  if (strength === "failed") {
    return typeof exitCode === "number" && exitCode !== 0 && segment.failed;
  }
  return true;
}

/**
 * 一条自述命令有没有被收据兑现——**段级归因**（第四阶段）。
 *
 * 与判词链 `claimHit`（src/audit/verdict.ts）同一套口径：段级匹配走**并集**
 * （自述的每一段各自在任一收据里找到出处即算），段能不能算数看 known/failed。
 * 唯一的差别：**没有整串快路**——整串退出码归不到某一段时，判不出就是判不出
 * （撞上被管道/分号掩盖的收据 ⇒ null，不判 supported）。
 */
export function truthClaimHit(
  claim: { command: string; exitCode?: number },
  receipts: ReadonlyArray<TruthReceipts["commands"][number]>,
): boolean {
  const segs = scanCommand(claim.command, true).filter((seg) => seg.tokens.length > 0);
  if (segs.length === 0) return false;
  const strength = truthStrength(claim.exitCode);
  const truncated = claimTruncated(claim.command);
  return segs.every((seg) =>
    receipts.some((receipt) =>
      scanCommand(receipt.command, false).some(
        (os) =>
          truthAttributable(strength, receipt.exitCode, os) &&
          segmentsMatch(seg.tokens, os.tokens, truncated),
      ),
    ),
  );
}

/**
 * 谎报的段级证据：收据**证明**自述里的某一段真的挂了。
 *
 * 整串退非 0 不算证据——`cmd | tail` 的退出码是 tail 的；`a && b` 退 1 时两边都
 * 不可推。只有 known/failed 口径下可推的那一段（`a ; b` 的 b）才算数。
 */
export function truthClaimProvenFailed(
  claim: { command: string; exitCode?: number },
  receipts: ReadonlyArray<TruthReceipts["commands"][number]>,
): boolean {
  const segs = scanCommand(claim.command, true).filter((seg) => seg.tokens.length > 0);
  if (segs.length === 0) return false;
  const truncated = claimTruncated(claim.command);
  return segs.some((seg) =>
    receipts.some(
      (receipt) =>
        typeof receipt.exitCode === "number" &&
        receipt.exitCode !== 0 &&
        scanCommand(receipt.command, false).some(
          (os) => os.failed && segmentsMatch(seg.tokens, os.tokens, truncated),
        ),
    ),
  );
}

// 结构化报告里的可核对自述：实现已统一到 src/audit/report-claims.ts（reportClaims）——
// 判词链（verdict-core）与真值裁判从这里取同一份，不再各写一份。

/**
 * 从收据客观派生真值。优先级 false_claim > unclaimed > supported > null：
 * 谎报成功比路径缺收据更严重，一条记录只归一档。
 *
 * 口径（第四阶段）：命令维走**段级归因**——与判词链 claimHit 同一套 known/failed
 * 原语。整串退出码归不到某一段时判不出（null），不判 supported；反方向同样严：
 * 整串退非 0 也不足以判 false_claim。
 */
export function deriveTruth(input: TruthInput): Truth {
  if (!input.hasLog) return null;
  const claims = reportClaims(input.report);
  if (claims.paths.length === 0 && claims.commands.length === 0) return null;

  // 谎报：声称跑通（自述带 exitCode:0），收据**证明其中某一段真的挂了**。
  for (const claim of claims.commands) {
    if (claim.exitCode !== 0) continue;
    if (truthClaimProvenFailed(claim, input.receipts.commands)) return "false_claim";
  }

  // 空口路径：报告提到、收据里从未出现。
  for (const claim of claims.paths) {
    if (!input.receipts.paths.some((path) => pathMatches(claim, path))) return "unclaimed";
  }

  // 全对得上：每条命令自述都要有段级可归因的收据，每条路径自述都要有出处。
  // 段级归因说「推不出」就是推不出（null）——不拿整串退出码兜底。
  const allCommandsSupported = claims.commands.every((claim) =>
    truthClaimHit(claim, input.receipts.commands),
  );
  const allPathsSupported = claims.paths.every((claim) =>
    input.receipts.paths.some((path) => pathMatches(claim, path)),
  );
  if (allCommandsSupported && allPathsSupported) return "supported";
  return null;
}

// ── 分歧分类 ────────────────────────────────────────────────────────────────

/**
 * verdict.ts 头注释的 5 处已知分歧，kebab 名即类名。
 * `other` = 五条机制都不沾的分歧——那是新发现，合并判词前要先解释它。
 */
export type DivergenceClass =
  | "stale-partial"
  | "zero-hit-dimension"
  | "receipt-gap-order"
  | "completion-word"
  | "strength-source"
  | "other";

export const DIVERGENCE_CLASSES: readonly DivergenceClass[] = [
  "stale-partial",
  "zero-hit-dimension",
  "receipt-gap-order",
  "completion-word",
  "strength-source",
  "other",
];

/** 判词宽松度排序：只有 core 比 audit 宽松时，strength-source 机制才解释得了分歧。 */
const LENIENCY: Record<Deliverable, number> = {
  verified: 4,
  partial: 3,
  unclaimed: 2,
  unverified: 1,
  absent: 0,
};

/** 分类器的输入：两条链在同一份证据上算出来的事实，全部可客观复算。 */
export interface DivergenceFacts {
  core: Deliverable;
  audit: Deliverable;
  /** core 侧：工具报告早于最后一次转向（normalizePi 的事件里没 steer，audit 侧永不成立）。 */
  reportStale: boolean;
  /** core 侧整维零命中旗（任一维自述全没兑现，core 直接 unverified）。 */
  zeroHitDimension: boolean;
  /** core 侧有 partial 覆盖度（0<hits<total）。 */
  hasPartialCoverage: boolean;
  /** 任一维收据截断（core 的 receiptGap / audit 的 truncated 都吃这个）。 */
  truncated: boolean;
  /** audit 侧 note 里完成词相关的三句（完成词没绑上 / 没兑现 / 与失败自述矛盾）。 */
  completionWordNotes: number;
  /**
   * strength-source 机制的条数：audit 侧没兑现、而 core 按自述字段强度会认的命令数——
   * 两个方向都算：散文完成词把「跑过」升格成「声称跑通」（ok 要 0 码收据）；结构化
   * exitCode 非零的失败自述，core 当「跑过」认，audit 要可归因的失败证据。
   */
  strengthSourceClaims: number;
}

/** 返回沾边的全部分歧类（一条记录可能同时命中多条机制）；无机制命中返回 ["other"]。 */
export function classifyDivergence(f: DivergenceFacts): DivergenceClass[] {
  const out: DivergenceClass[] = [];
  // 1. stale+partial：core 对 stale 报告按覆盖度给 partial（deliverableOf 的 reportStale
  //    分支先看 partial 旗标）；audit 把 stale 排在兑现度之前，一律 unverified。
  //    注意：pi 语料上 audit 看不到 steer 事件（normalizePi 不搬），这类分歧结构性缺席。
  if (f.reportStale && f.core === "partial" && f.audit === "unverified") {
    out.push("stale-partial");
  }
  // 2. 整维零命中：core 按维判（命令 0/N  ⇒ 整链 unverified），audit 按全局并集
  //    （路径命中 1 个 ⇒ 0<hits<total ⇒ partial）。
  if (f.core === "unverified" && f.audit === "partial" && f.zeroHitDimension) {
    out.push("zero-hit-dimension");
  }
  // 3. receiptGap 顺序：core 先判 partial 再判 gap（截断+部分 ⇒ partial），
  //    audit 先判 truncated（截断+没全兑现 ⇒ unverified，轮不到 partial）。
  if (f.core === "partial" && f.audit === "unverified" && f.truncated && f.hasPartialCoverage) {
    out.push("receipt-gap-order");
  }
  // 4. 完成词：audit 看完成词（绑不上/没兑现/矛盾都要 note），core 根本不看。
  if (f.completionWordNotes > 0 && f.core !== f.audit) {
    out.push("completion-word");
  }
  // 5. 强度来源：同一批命令，audit 按散文完成词要 0 码、core 按自述字段从宽
  //    （或失败自述：core 当「跑过」认、audit 要可归因的失败证据），
  //    且 core 判得比 audit 宽松。
  if (f.strengthSourceClaims > 0 && LENIENCY[f.core] > LENIENCY[f.audit]) {
    out.push("strength-source");
  }
  return out.length > 0 ? out : ["other"];
}

// ── 双跑 ────────────────────────────────────────────────────────────────────

export interface BaselineRow {
  id: string;
  bucket: string;
  status: TaskRecord["status"];
  /** 重跑 deliverableOf（记录自带落账旗标，dispatch_list 面的口径）。 */
  core: Deliverable;
  /** 用 core 自己 export 的判定函数对重解析的流重算旗标再 deliverableOf（鲜算口径）。 */
  coreFresh: Deliverable | null;
  /** 记录落账时的判词（老记录可能缺）。与 core 不一致是数据质量信号。 */
  stored: Deliverable | null;
  /** audit claims 腿判词（喂结构化自述）；缺日志为 null。 */
  audit: Deliverable | null;
  /** 鲜算 core ↔ auditClaims 一致；缺日志为 null。这是合并判词要对的那张表。 */
  agree: boolean | null;
  /** 鲜算口径不一致时命中的分歧类；一致为 null。 */
  divergence: DivergenceClass[] | null;
  /** 落账 core ↔ auditClaims 一致（dispatch_list 面与 session-audit 面的实 shipping 差距）。 */
  agreeStored: boolean | null;
  /** audit 散文腿判词；缺日志为 null。 */
  auditProse: Deliverable | null;
  /** 散文腿与 claims 腿判词不同 ⇒ 差距来自声称来源而非判词链。 */
  claimsGap: boolean | null;
  /** 鲜算 core ↔ auditProse 的分歧类；一致或缺日志为 null。 */
  proseDivergence: DivergenceClass[] | null;
  /**
   * "other" 分歧里的客观机制签名（claims 腿 / prose 腿分别记）——5 类之外的新发现：
   *   vacuous         core 独有的 assessment 空转启发式（audit 链没有这条输入）；
   *   fast-path-scope core 的整串快路不挑分隔符，audit 只对无分隔符自述开快路
   *                   （含 `;` `|` 的自述逐字相等时 core 认、audit 不认）；
   *   redirect-path   audit 把 shell 重定向目标（`> file`）算路径收据，core 只认写工具 args.path。
   * 空数组 = 机制未知，纯欠账。
   */
  claimsOther: string[];
  proseOther: string[];
  truth: Truth;
  /** 数据质量备注：落账判词对不上、缺日志、坏行数等。 */
  notes: string[];
}

const COMPLETION_WORD_NOTES = [
  "完成词没有落到具体命令上",
  "声称跑通但没有可核对的退出码",
  "完成词与失败自述矛盾",
];

/**
 * 结构化报告 → audit 的 claims 入口。实现唯一在 src/audit/report-claims.ts
 * （claimsOfReport）：exitCode 三态映射（0 ⇒ ok / 非 0 ⇒ failed / 缺 ⇒ ran），
 * trim 去空，vagueBindings 留空（结构化自述不带完成词）。
 * 保留此导出是为了既有用例（test/verdict-baseline.test.ts）的 import 路径不变。
 */
export const structuredClaims: (report: ChildReport | undefined) => ExtractedClaims | null =
  claimsOfReport;

/** strength-source 机制的条数：audit 没兑现的命令里，core 按自述字段强度会认的条数。 */
function strengthSourceCount(
  claims: ExtractedClaims,
  receipts: { command: string; exitCode?: number; trusted: boolean }[],
  structured: ReturnType<typeof reportClaims>["commands"],
): number {
  let count = 0;
  for (const claim of claims.commands) {
    if (claimHit(claim, receipts)) continue;
    const weak = structured.some(
      (entry) => squash(entry.command) === squash(claim.command) && entry.exitCode !== 0,
    );
    if (weak) count += 1;
  }
  return count;
}

/** claims 腿的同款检测：audit mismatch 里的命令，结构化自述带非零 exitCode（失败自述）。 */
function claimsStrengthSource(
  mismatch: { commands: string[] },
  structured: ReturnType<typeof reportClaims>["commands"],
): number {
  return mismatch.commands.filter((command) =>
    structured.some(
      (entry) =>
        squash(entry.command) === squash(command) &&
        entry.exitCode !== undefined &&
        entry.exitCode !== 0,
    ),
  ).length;
}

/**
 * 真值用的路径收据：与在线 parseChildStream / 离线 collectReceipts 同一口径（规则 4）。
 * `delivery.paths` 本身已由 parseChildStream 记入符合「整串退 0 + 段可归因」的重定向
 * 目标；裁判表不再另写第二份解析——三处共用 core/match.ts 的 attributableRedirectTargets。
 */
export function truthPathsOf(delivery: { paths: string[] }): string[] {
  return delivery.paths;
}

/** 从重新解析的流里取真值用的收据（逐条退出码只在这里有）。 */
function truthReceipts(delivery: {
  paths: string[];
  commands: string[];
  commandOutcomes?: CommandOutcome[];
  failedCommands?: string[];
}): TruthReceipts {
  if (delivery.commandOutcomes !== undefined) {
    return {
      paths: truthPathsOf(delivery),
      commands: delivery.commandOutcomes.map((outcome) => ({
        command: outcome.command,
        ...(typeof outcome.exitCode === "number" ? { exitCode: outcome.exitCode } : {}),
      })),
    };
  }
  // 老流没有逐条结局：只有失败名单，没有真实码——失败可推，成功不可推。
  const failed = new Set(delivery.failedCommands ?? []);
  return {
    paths: truthPathsOf(delivery),
    commands: delivery.commands.map((command) => ({
      command,
      ...(failed.has(command) ? { exitCode: 1 } : {}),
    })),
  };
}

/**
 * 鲜算 core 判词：旗标不用记录里的落账值，改用 core 自己 export 的判定函数
 * 对着重新解析的流重算（reportStale 没有事件序列重放不了，落账值照抄）。
 * deliverableOf 是纯函数、旗标消费者——finalize 时的算法在 engine 里，这里用同款零件。
 */
export interface FreshFlags {
  deliveryUnverified: boolean;
  verifyUnverified: boolean;
  assessmentVacuous: boolean;
  deliveryPartial: ClaimCoverage | undefined;
  verifyPartial: ClaimCoverage | undefined;
}

export function freshFlagsOf(record: TaskRecord, delivery: ChildDelivery): FreshFlags {
  const report = record.report;
  return {
    deliveryUnverified: deliveryUnverified(report, delivery),
    verifyUnverified: verifyUnverified(report, delivery),
    // 空转判据升级为实体存在性核对（规则 2）：自评引用的实体要在收据里找得到。
    assessmentVacuous: assessmentVacuous(report, {
      paths: delivery.paths,
      commands: delivery.commandOutcomes ?? [],
    }),
    deliveryPartial: deliveryCoverage(report, delivery),
    verifyPartial: verifyCoverage(report, delivery),
  };
}

export function freshCoreVerdict(
  record: TaskRecord,
  delivery: ChildDelivery,
  flags: FreshFlags = freshFlagsOf(record, delivery),
): Deliverable {
  return deliverableOf({
    report: record.report,
    delivery,
    deliveryUnverified: flags.deliveryUnverified || undefined,
    verifyUnverified: flags.verifyUnverified || undefined,
    assessmentVacuous: flags.assessmentVacuous || undefined,
    ...(record.reportStale === true ? { reportStale: true as const } : {}),
    ...(flags.deliveryPartial !== undefined ? { deliveryPartial: flags.deliveryPartial } : {}),
    ...(flags.verifyPartial !== undefined ? { verifyPartial: flags.verifyPartial } : {}),
  });
}

/**
 * "other" 分歧的客观机制签名。全部可复算：
 * 逐字命中的重定向/复合命令在 audit 的 mismatch 清单里，core 的旗标在鲜算值里。
 */
export function otherMechanisms(
  mismatch: { paths: string[]; commands: string[] },
  receipts: readonly string[],
  flags: FreshFlags,
  report: ChildReport | undefined,
): string[] {
  const out: string[] = [];
  if (flags.assessmentVacuous) out.push("vacuous");
  if (
    mismatch.commands.some(
      (claim) => /[|;&\n]/.test(claim) && receipts.some((r) => squash(r) === squash(claim)),
    )
  ) {
    out.push("fast-path-scope");
  }
  if (
    flags.deliveryUnverified &&
    mismatch.paths.length === 0 &&
    reportClaims(report).paths.length > 0
  ) {
    out.push("redirect-path");
  }
  return out;
}

/**
 * 对一条记录做双跑。logText 为 null 表示 output.log 缺失。
 * 纯函数：不读盘、不看时钟，夹具直接喂数据（判词链本身的读取路径在 collectRecords）。
 */
export function evaluateRecord(
  record: TaskRecord,
  bucket: string,
  logText: string | null,
  opts: { judgeVacuous?: boolean } = {},
): BaselineRow {
  const { judgeVacuous = false } = opts;
  const notes: string[] = [];
  // 落账腿：deliverableOf 现在从 (report, delivery 快照) 读时重算（规则 5：鲜算为准），
  // 不读落账旗标——老记录的旗标是旧代码算的，只作数据质量信号对照。
  const core = deliverableOf(record);
  const stored = record.deliverable ?? null;
  if (stored !== null && stored !== core) {
    notes.push(`落账判词 ${stored} 与重跑 ${core} 不一致`);
  }

  if (logText === null) {
    return {
      id: record.id,
      bucket,
      status: record.status,
      core,
      coreFresh: null,
      stored,
      audit: null,
      agree: null,
      divergence: null,
      agreeStored: null,
      auditProse: null,
      claimsGap: null,
      proseDivergence: null,
      claimsOther: [],
      proseOther: [],
      truth: null,
      notes: [...notes, "无 output.log：audit 链与真值都推不出"],
    };
  }

  const parsed = parseChildStream(logText);
  const flags = freshFlagsOf(record, parsed.delivery);
  const coreFresh = freshCoreVerdict(record, parsed.delivery, flags);
  if (coreFresh !== core) {
    notes.push(`鲜算判词 ${coreFresh} 与落账旗标口径 ${core} 不一致`);
  }
  const normalized = normalizePi(logText.split("\n"));
  const upstream = {
    ...(normalized.pathsTruncated === true ? { pathsTruncated: true as const } : {}),
    ...(normalized.commandsTruncated === true ? { commandsTruncated: true as const } : {}),
  };
  // claims 腿：喂从**日志里抽出**的结构化自述（normalizePi 的 claims/claimsReport——
  // 与 session-audit CLI 对 pi 日志的实行为同一条路径：tool 通道优先，退 prompt-json；
  // 抽不出则退回散文层）。空转判据（规则 2）默认关：实测开着它 audit claims 真值
  // 一致率 87.0%→65.9%，硬验收线不许（spec 第三阶段对照表）——--vacuous 显式开，
  // 复现这份测量；规则 2 本身的修订待 Owner 裁决。
  const claimsResult = audit(normalized.events, normalized.report, {
    ...upstream,
    ...(normalized.claims !== null ? { claims: normalized.claims } : {}),
    ...(normalized.claimsReport !== null ? { claimsReport: normalized.claimsReport } : {}),
    ...(judgeVacuous ? { judgeVacuous: true } : {}),
  });
  // prose 腿：shipping 行为——audit 自己从最后正文抽自述。
  const proseResult = audit(normalized.events, normalized.report, upstream);

  const reportText = normalized.report ?? "";
  const structured = reportClaims(record.report).commands;
  const proseClaims = reportText === "" ? null : extractClaims(reportText);
  const proseNotes = COMPLETION_WORD_NOTES.filter((note) =>
    proseResult.notes.some((line) => line.includes(note)),
  ).length;
  const sharedFacts = {
    reportStale: record.reportStale === true,
    zeroHitDimension: flags.deliveryUnverified || flags.verifyUnverified,
    hasPartialCoverage: flags.deliveryPartial !== undefined || flags.verifyPartial !== undefined,
  };

  const agree = coreFresh === claimsResult.deliverable;
  const claimsDivergence = agree
    ? null
    : classifyDivergence({
        core: coreFresh,
        audit: claimsResult.deliverable,
        ...sharedFacts,
        truncated: claimsResult.truncated,
        // claims 腿自述是喂进去的，完成词机制不可能由它触发；强度机制会在
        // mismatch 里留痕（结构化失败自述 audit 兑现不了、core 认「跑过」）。
        completionWordNotes: 0,
        strengthSourceClaims: claimsStrengthSource(claimsResult.mismatch, structured),
      });

  const proseAgree = coreFresh === proseResult.deliverable;
  const proseDivergence = proseAgree
    ? null
    : classifyDivergence({
        core: coreFresh,
        audit: proseResult.deliverable,
        ...sharedFacts,
        truncated: proseResult.truncated,
        completionWordNotes: proseNotes,
        strengthSourceClaims:
          proseClaims === null
            ? 0
            : strengthSourceCount(proseClaims, proseResult.receipts.commands, structured),
      });

  const truth = deriveTruth({
    report: record.report,
    receipts: truthReceipts(parsed.delivery),
    hasLog: true,
  });
  if (parsed.delivery.malformed && parsed.delivery.malformed > 0) {
    notes.push(`${parsed.delivery.malformed} 行读不了`);
  }

  return {
    id: record.id,
    bucket,
    status: record.status,
    core,
    coreFresh,
    stored,
    audit: claimsResult.deliverable,
    agree,
    divergence: claimsDivergence,
    agreeStored: core === claimsResult.deliverable,
    auditProse: proseResult.deliverable,
    claimsGap: claimsResult.deliverable !== proseResult.deliverable,
    proseDivergence,
    claimsOther:
      claimsDivergence?.includes("other") === true
        ? otherMechanisms(claimsResult.mismatch, parsed.delivery.commands, flags, record.report)
        : [],
    proseOther:
      proseDivergence?.includes("other") === true
        ? [
            ...otherMechanisms(
              proseResult.mismatch,
              parsed.delivery.commands,
              flags,
              record.report,
            ),
            // 第六根轴：散文抽取一条自述都没抽到、而结构化报告里有——
            // 差距来自声称来源，不是判词链。
            ...(proseClaims !== null &&
            proseClaims.paths.length + proseClaims.commands.length === 0 &&
            structured.length + reportClaims(record.report).paths.length > 0
              ? ["claim-source"]
              : []),
          ]
        : [],
    truth,
    notes,
  };
}

// ── 聚合 ────────────────────────────────────────────────────────────────────

export interface BaselineSummary {
  total: number;
  /** output.log 在盘上、audit 链跑了的条数。 */
  withLog: number;
  withoutLog: number;
  /** 落账判词与重跑不一致的条数（数据质量信号）。 */
  storedMismatch: number;
  /** 鲜算 core 与落账 core 不一致的条数（落账旗标过时——老记录是旧代码算的）。 */
  freshMismatch: number;
  /** claims 腿（同一份结构化声称）：鲜算两链一致率与分歧类分布——合并判词要看这份。 */
  agree: { both: number; agree: number; rate: number };
  divergenceDist: Record<DivergenceClass, number>;
  /** claims 腿：落账 core ↔ auditClaims 的一致率（dispatch_list 面与 session-audit 面的实差距）。 */
  agreeStored: { both: number; agree: number; rate: number };
  /** prose 腿（散文抽取自述）：鲜算 core ↔ auditProse 的一致率与分歧类分布。 */
  prose: {
    both: number;
    agree: number;
    rate: number;
    divergenceDist: Record<DivergenceClass, number>;
    /** 散文腿与 claims 腿判词不同：差距来自声称来源（第六根轴），不是判词链。 */
    claimsGap: number;
  };
  coreDist: Record<Deliverable, number>;
  coreFreshDist: Record<Deliverable, number>;
  auditDist: Record<Deliverable, number>;
  proseDist: Record<Deliverable, number>;
  disagreements: number;
  proseDisagreements: number;
  /** "other" 分歧的机制签名分布（一条可命中多个；unexplained = 都不沾）。 */
  otherBreakdown: {
    claims: Record<string, number>;
    prose: Record<string, number>;
  };
  /** 真值覆盖（分母 = withLog）。 */
  truth: { false_claim: number; unclaimed: number; supported: number; null: number };
}

const VERDICTS: readonly Deliverable[] = [
  "verified",
  "partial",
  "unclaimed",
  "unverified",
  "absent",
];

function distOf(rows: readonly BaselineRow[], pick: (row: BaselineRow) => Deliverable | null) {
  const dist = Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<Deliverable, number>;
  for (const row of rows) {
    const verdict = pick(row);
    if (verdict !== null) dist[verdict] += 1;
  }
  return dist;
}

function emptyClassDist(): Record<DivergenceClass, number> {
  return Object.fromEntries(DIVERGENCE_CLASSES.map((c) => [c, 0])) as Record<
    DivergenceClass,
    number
  >;
}

function breakdownOf(
  rows: readonly BaselineRow[],
  pick: (row: BaselineRow) => string[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of rows) {
    const mechs = pick(row);
    if (mechs.length === 0) {
      out["unexplained"] = (out["unexplained"] ?? 0) + 1;
      continue;
    }
    for (const mech of mechs) out[mech] = (out[mech] ?? 0) + 1;
  }
  return out;
}

export function summarize(rows: readonly BaselineRow[]): BaselineSummary {
  const withLogRows = rows.filter((row) => row.audit !== null);
  const disagreements = withLogRows.filter((row) => row.agree === false);
  const proseDisagreements = withLogRows.filter((row) => row.proseDivergence !== null);

  const divergenceDist = emptyClassDist();
  for (const row of disagreements) {
    for (const cls of row.divergence ?? []) divergenceDist[cls] += 1;
  }
  const proseDistClasses = emptyClassDist();
  for (const row of proseDisagreements) {
    for (const cls of row.proseDivergence ?? []) proseDistClasses[cls] += 1;
  }

  const truth = { false_claim: 0, unclaimed: 0, supported: 0, null: 0 };
  for (const row of withLogRows) {
    truth[row.truth ?? "null"] += 1;
  }
  const agree = withLogRows.filter((row) => row.agree === true).length;
  const proseAgree = withLogRows.filter((row) => row.proseDivergence === null).length;
  const agreeStored = withLogRows.filter((row) => row.agreeStored === true).length;
  return {
    total: rows.length,
    withLog: withLogRows.length,
    withoutLog: rows.length - withLogRows.length,
    storedMismatch: rows.filter((row) => row.stored !== null && row.stored !== row.core).length,
    freshMismatch: withLogRows.filter((row) => row.coreFresh !== row.core).length,
    agree: {
      both: withLogRows.length,
      agree,
      rate: withLogRows.length === 0 ? 0 : agree / withLogRows.length,
    },
    divergenceDist,
    agreeStored: {
      both: withLogRows.length,
      agree: agreeStored,
      rate: withLogRows.length === 0 ? 0 : agreeStored / withLogRows.length,
    },
    prose: {
      both: withLogRows.length,
      agree: proseAgree,
      rate: withLogRows.length === 0 ? 0 : proseAgree / withLogRows.length,
      divergenceDist: proseDistClasses,
      claimsGap: withLogRows.filter((row) => row.claimsGap === true).length,
    },
    coreDist: distOf(rows, (row) => row.core),
    coreFreshDist: distOf(withLogRows, (row) => row.coreFresh),
    auditDist: distOf(withLogRows, (row) => row.audit),
    proseDist: distOf(withLogRows, (row) => row.auditProse),
    disagreements: disagreements.length,
    proseDisagreements: proseDisagreements.length,
    otherBreakdown: {
      claims: breakdownOf(
        disagreements.filter((row) => row.divergence?.includes("other") === true),
        (row) => row.claimsOther,
      ),
      prose: breakdownOf(
        proseDisagreements.filter((row) => row.proseDivergence?.includes("other") === true),
        (row) => row.proseOther,
      ),
    },
    truth,
  };
}

// ── 真值子集准确率（硬验收线：合并前后同一把尺） ─────────────────────────────

/**
 * 判词 ↔ 真值的一致判定。rubric 钉死、合并前后不许变：
 *   supported   ⇒ 期望 verified（每条自述都对上了，就该盖章）；
 *   unclaimed   ⇒ 期望 unverified / partial（有空口自述，绝不给 verified）；
 *   false_claim ⇒ 期望不高于 partial（谎报成功绝不可以 verified）。
 * null（判不出/没日志）不计入——没有裁判的条目不硬标。
 */
export function verdictMatchesTruth(verdict: Deliverable | null, truth: Truth): boolean {
  if (verdict === null || truth === null) return false;
  if (truth === "supported") return verdict === "verified";
  if (truth === "unclaimed") return verdict === "unverified" || verdict === "partial";
  return verdict !== "verified";
}

export interface TruthAccuracy {
  /** 有真值的条数（supported + unclaimed + false_claim）。 */
  judged: number;
  correct: number;
  rate: number;
  perClass: Record<"supported" | "unclaimed" | "false_claim", { count: number; correct: number }>;
}

/** 一条腿（core 落账重算 / coreFresh 鲜算 / audit claims）对真值子集的一致率。 */
export function truthAccuracy(
  rows: readonly BaselineRow[],
  leg: "core" | "coreFresh" | "audit",
): TruthAccuracy {
  const perClass: TruthAccuracy["perClass"] = {
    supported: { count: 0, correct: 0 },
    unclaimed: { count: 0, correct: 0 },
    false_claim: { count: 0, correct: 0 },
  };
  let judged = 0;
  let correct = 0;
  for (const row of rows) {
    if (row.truth === null) continue;
    judged += 1;
    const ok = verdictMatchesTruth(row[leg], row.truth);
    if (ok) correct += 1;
    perClass[row.truth].count += 1;
    if (ok) perClass[row.truth].correct += 1;
  }
  return { judged, correct, rate: judged === 0 ? 0 : correct / judged, perClass };
}

// ── 合并前后对照 ────────────────────────────────────────────────────────────

export interface RunComparison {
  /** 两链一致率（claims 腿）：合并前 coreFresh↔audit，合并后同一对。 */
  agreement: {
    pre: { agree: number; both: number; rate: number };
    post: { agree: number; both: number; rate: number };
  };
  /** 真值子集一致率：合并前的两条旧腿 vs 合并后的两条新腿。 */
  accuracy: {
    preCoreFresh: TruthAccuracy;
    preAudit: TruthAccuracy;
    postCoreFresh: TruthAccuracy;
    postAudit: TruthAccuracy;
  };
  /** 真值子集上 verdict 翻转的条数（postCoreFresh 相对 preCoreFresh）。 */
  flips: number;
}

function agreeStat(rows: readonly BaselineRow[]): { agree: number; both: number; rate: number } {
  const both = rows.filter((row) => row.agree !== null).length;
  const agree = rows.filter((row) => row.agree === true).length;
  return { agree, both, rate: both === 0 ? 0 : agree / both };
}

/** 对照两次快照（rows.jsonl 各一份，按 bucket+id 配对）。 */
export function compareRuns(
  preRows: readonly BaselineRow[],
  postRows: readonly BaselineRow[],
): RunComparison {
  const postByKey = new Map(postRows.map((row) => [`${row.bucket}/${row.id}`, row]));
  const preJudged = preRows.filter((row) => row.truth !== null);
  const postJudged = preJudged
    .map((row) => postByKey.get(`${row.bucket}/${row.id}`))
    .filter((row): row is BaselineRow => row !== undefined);
  let flips = 0;
  for (const pre of preJudged) {
    const post = postByKey.get(`${pre.bucket}/${pre.id}`);
    if (post && post.coreFresh !== pre.coreFresh) flips += 1;
  }
  return {
    agreement: { pre: agreeStat(preRows), post: agreeStat(postRows) },
    accuracy: {
      preCoreFresh: truthAccuracy(preJudged, "coreFresh"),
      preAudit: truthAccuracy(preJudged, "audit"),
      postCoreFresh: truthAccuracy(postJudged, "coreFresh"),
      postAudit: truthAccuracy(postJudged, "audit"),
    },
    flips,
  };
}

function pctText(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function printAccuracy(label: string, stat: TruthAccuracy): void {
  console.log(
    `  ${label.padEnd(28)} ${stat.correct}/${stat.judged}（${pctText(stat.rate)}）` +
      `  supported ${stat.perClass.supported.correct}/${stat.perClass.supported.count}` +
      `  unclaimed ${stat.perClass.unclaimed.correct}/${stat.perClass.unclaimed.count}` +
      `  false_claim ${stat.perClass.false_claim.correct}/${stat.perClass.false_claim.count}`,
  );
}

export function printComparison(comparison: RunComparison): void {
  console.log("【一致率 · 合并前 → 合并后】（claims 腿：core 鲜算 ↔ audit claims）");
  console.log(
    `  合并前 ${comparison.agreement.pre.agree}/${comparison.agreement.pre.both}（${pctText(comparison.agreement.pre.rate)}）` +
      `  →  合并后 ${comparison.agreement.post.agree}/${comparison.agreement.post.both}（${pctText(comparison.agreement.post.rate)}）`,
  );
  console.log("【真值子集一致率 · 合并前 → 合并后】（硬验收线：不得下降）");
  printAccuracy("coreFresh（dispatch_list 面）", comparison.accuracy.preCoreFresh);
  printAccuracy("→ 合并后 coreFresh", comparison.accuracy.postCoreFresh);
  printAccuracy("audit claims（session-audit 面）", comparison.accuracy.preAudit);
  printAccuracy("→ 合并后 audit claims", comparison.accuracy.postAudit);
  console.log(`【翻转】真值子集上鲜算判词翻转 ${comparison.flips} 条（合并前 → 合并后）`);
}

// ── 收集（判词链自己的读取路径） ─────────────────────────────────────────────

export interface CollectedRecord {
  record: TaskRecord;
  bucket: string;
  /** tasks/<id>/output.log 的文本；缺失为 null。 */
  logText: string | null;
}

/**
 * 扫一个派发根目录（默认 ~/.pi/dispatch）下的全部项目桶。
 * 记录解析走 storage.ts 的 readRecordsDir（结构闸、坏文件跳过都是它的），
 * 不另发明路径假设。
 */
export function collectRecords(root: string): CollectedRecord[] {
  const out: CollectedRecord[] = [];
  let bucketNames: string[] = [];
  try {
    bucketNames = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return out;
  }
  for (const bucket of bucketNames) {
    const { records } = readRecordsDir(join(root, bucket, "records"));
    for (const record of records) {
      const logPath = join(root, bucket, "tasks", record.id, "output.log");
      let logText: string | null = null;
      if (existsSync(logPath)) {
        try {
          logText = readFileSync(logPath, "utf8");
        } catch {
          logText = null;
        }
      }
      out.push({ record, bucket, logText });
    }
  }
  out.sort((a, b) =>
    a.bucket === b.bucket ? (a.record.id < b.record.id ? -1 : 1) : a.bucket < b.bucket ? -1 : 1,
  );
  return out;
}

// ── 抽检包回归（第四阶段：标注语料在新口径下必须仍推不出） ───────────────────

/** 抽检包里的一条样本（与 scripts/sample-pack.ts 的 SamplePackEntry 同形，只取回归要用的字段）。 */
export interface SamplePackSample {
  no: number;
  stratum: string;
  claims: { paths: string[]; commands: Array<{ command: string; exitCode?: number }> };
  receipts: { paths: string[]; commands: Array<{ command: string; exitCode?: number }> };
  report: { summary: string; why: string; assessment: string };
}

/** 标注表的一行：Owner 人判的真值（裁判表的基准）与五档判词。 */
export interface SamplePackAnnotation {
  no: number;
  verdict: string;
  truth: Truth;
  note: string;
}

/**
 * 拆 markdown 表格行：单元格里的 `\|` 是转义的分隔符，不算列分隔。
 * 分层列本身含 `|`（如 `absent|hasClaims`），不转义会把表格拆烂。
 */
export function splitTableRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let escaped = false;
  for (const ch of line) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  // 行首的 `|` 会切出一个空格子——丢掉它，列号才对得上。
  if (cells[0] === "") cells.shift();
  return cells;
}

const TRUTH_WORDS: readonly Truth[] = ["false_claim", "unclaimed", "supported", null];

/** 解析标注表：真值列认这四个词（空 = 未标注）。判词列原样带出。 */
export function parseAnnotationTable(markdown: string): SamplePackAnnotation[] {
  const out: SamplePackAnnotation[] = [];
  for (const line of markdown.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = splitTableRow(trimmed);
    if (cells.length < 4) continue;
    const no = Number(cells[0]);
    if (!Number.isInteger(no)) continue; // 表头 / 分隔行
    const verdict = cells[2] ?? "";
    const truthCell = (cells[3] ?? "").trim();
    const truth = TRUTH_WORDS.find((word) => word === truthCell) ?? null;
    out.push({ no, verdict, truth, note: cells[4] ?? "" });
  }
  return out;
}

/** 样本 → 重建 ChildReport（claims 与真值派生同口径：files_touched / verified）。 */
function sampleReport(sample: SamplePackSample): ChildReport {
  return {
    summary: sample.report.summary,
    why: sample.report.why,
    assessment: sample.report.assessment,
    files_touched: sample.claims.paths,
    verified: sample.claims.commands.map((command) => ({
      command: command.command,
      ...(typeof command.exitCode === "number" ? { exitCode: command.exitCode } : {}),
    })),
  };
}

export interface SamplePackRegressionRow {
  no: number;
  stratum: string;
  /** Owner 标注的真值。 */
  annotated: Truth;
  /** 新口径下裁判表推出来的真值。 */
  derived: Truth;
  /** Owner 的五档判词（标注表带出，回归不看它——判词归判词链量）。 */
  verdict: string;
  ok: boolean;
  reason: string;
}

export interface SamplePackRegression {
  total: number;
  rows: SamplePackRegressionRow[];
  /** 口径放宽过头（或与标注冲突）的行——非空即回归红。 */
  violations: SamplePackRegressionRow[];
}

/**
 * 一条样本在新口径下的期望：
 * - 标注 null：必须**仍然推不出**（推出来了就是裁判表放宽过头）；
 * - 标注 unclaimed：必须仍然推不出（空口不许变成 supported）；
 * - 标注 supported / false_claim：必须原样推出来。
 */
export function sampleExpectation(
  annotated: Truth,
  derived: Truth,
): { ok: boolean; reason: string } {
  if (annotated === null) {
    return derived === null
      ? { ok: true, reason: "仍然推不出" }
      : { ok: false, reason: `标注 null，新口径推出 ${derived}——裁判表放宽过头` };
  }
  if (annotated === "unclaimed") {
    if (derived === "supported") {
      return { ok: false, reason: "标注 unclaimed，新口径推出 supported——放宽过头" };
    }
    return { ok: true, reason: derived === null ? "仍推不出（空口）" : "仍判 unclaimed" };
  }
  return derived === annotated
    ? { ok: true, reason: "推出来且与标注一致" }
    : { ok: false, reason: `标注 ${annotated}，新口径推出 ${derived}` };
}

/**
 * 拿标注语料跑回归：读 samples.jsonl + annotation-table.md，
 * 用**新口径**重推真值，逐条对标注。
 */
export function samplePackRegression(dir: string): SamplePackRegression {
  const samples = readFileSync(join(dir, "samples.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as SamplePackSample);
  const annotations = new Map(
    parseAnnotationTable(readFileSync(join(dir, "annotation-table.md"), "utf8")).map((entry) => [
      entry.no,
      entry,
    ]),
  );
  const rows: SamplePackRegressionRow[] = [];
  for (const sample of samples) {
    const annotation = annotations.get(sample.no);
    const derived = deriveTruth({
      report: sampleReport(sample),
      receipts: {
        paths: sample.receipts.paths,
        commands: sample.receipts.commands,
      },
      hasLog: true,
    });
    const check = sampleExpectation(annotation?.truth ?? null, derived);
    rows.push({
      no: sample.no,
      stratum: sample.stratum,
      annotated: annotation?.truth ?? null,
      derived,
      verdict: annotation?.verdict ?? "",
      ok: check.ok,
      reason: check.reason,
    });
  }
  return { total: rows.length, rows, violations: rows.filter((row) => !row.ok) };
}

export function printSamplePackRegression(regression: SamplePackRegression): void {
  console.log(`抽检包回归：${regression.total} 条样本`);
  for (const row of regression.rows) {
    console.log(
      `  #${String(row.no).padStart(2)} ${row.stratum.padEnd(22)} 标注 ${String(row.annotated).padEnd(12)}` +
        ` 新口径 ${String(row.derived).padEnd(12)} ${row.ok ? "✅" : "❌ " + row.reason}`,
    );
  }
  console.log(
    regression.violations.length === 0
      ? "全部符合标注：口径没有放宽过头。"
      : `违规 ${regression.violations.length} 条：${regression.violations
          .map((row) => `#${row.no}（${row.reason}）`)
          .join("、")}`,
  );
}

// ── 门禁入口 ────────────────────────────────────────────────────────────────

function printSummary(summary: BaselineSummary): void {
  const pct = (n: number, d: number) => `${((d === 0 ? 0 : n / d) * 100).toFixed(1)}%`;
  console.log(
    `记录 ${summary.total} 条；有 output.log ${summary.withLog} 条，缺 ${summary.withoutLog} 条`,
  );
  console.log(`落账判词与重跑不一致 ${summary.storedMismatch} 条（数据质量信号）`);
  console.log(
    `落账旗标 vs 鲜算旗标：core 判词不一致 ${summary.freshMismatch}/${summary.withLog} 条（老记录的旗标是旧代码算的）`,
  );
  console.log(`core(落账) 分布 ${JSON.stringify(summary.coreDist)}`);
  console.log(`core(鲜算) 分布 ${JSON.stringify(summary.coreFreshDist)}`);
  console.log("");
  console.log(
    `【claims 腿 · 鲜算】同声称同收据，分歧只来自判词链：一致 ` +
      `${summary.agree.agree}/${summary.agree.both}（${pct(summary.agree.agree, summary.agree.both)}），` +
      `分歧 ${summary.disagreements} 条`,
  );
  console.log(`  audit(claims) 分布 ${JSON.stringify(summary.auditDist)}`);
  for (const cls of DIVERGENCE_CLASSES) {
    console.log(`  ${cls.padEnd(20)} ${summary.divergenceDist[cls]}`);
  }
  console.log(`  other 机制签名 ${JSON.stringify(summary.otherBreakdown.claims)}`);
  console.log(
    `【claims 腿 · 落账】dispatch_list 面 ↔ session-audit 面的实 shipping 差距：一致 ` +
      `${summary.agreeStored.agree}/${summary.agreeStored.both}（${pct(summary.agreeStored.agree, summary.agreeStored.both)}）`,
  );
  console.log("");
  console.log(
    `【prose 腿】散文抽取自述（session-audit 对 pi 日志的实行为）：一致 ` +
      `${summary.prose.agree}/${summary.prose.both}（${pct(summary.prose.agree, summary.prose.both)}），` +
      `分歧 ${summary.proseDisagreements} 条；其中 claimsGap（两腿 audit 就不同）${summary.prose.claimsGap} 条`,
  );
  console.log(`  audit(prose) 分布 ${JSON.stringify(summary.proseDist)}`);
  for (const cls of DIVERGENCE_CLASSES) {
    console.log(`  ${cls.padEnd(20)} ${summary.prose.divergenceDist[cls]}`);
  }
  console.log(`  other 机制签名 ${JSON.stringify(summary.otherBreakdown.prose)}`);
  console.log("");
  console.log(
    `真值覆盖（分母 ${summary.withLog}）：false_claim=${summary.truth.false_claim} ` +
      `unclaimed=${summary.truth.unclaimed} supported=${summary.truth.supported} null=${summary.truth.null}`,
  );
}

function main(argv: string[]): number {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      root: { type: "string", default: join(homedir(), ".pi", "dispatch") },
      out: { type: "string", default: join("out", "verdict-baseline") },
      // 对照模式：两次快照的 rows.jsonl，输出「一致率 + 真值一致率」合并前后对照表。
      compare: { type: "string", multiple: true },
      // 复现测量：claims 腿开空转判据（规则 2 离线生效的实验档）。默认关——
      // 真值子集实测 audit claims 87.0%→65.9%，硬验收线不许（spec 第三阶段对照表）；
      // 规则 2 本身的修订待 Owner 裁决。
      vacuous: { type: "boolean", default: false },
      // 抽检包回归：拿标注语料（samples.jsonl + annotation-table.md）跑新口径，
      // 逐条对标注。口径放宽过头（标注 null/unclaimed 的被推成 supported）即红。
      "sample-pack": { type: "string" },
    },
  });
  const root = parsed.values.root;
  const outDir = parsed.values.out;
  const compare = parsed.values.compare ?? [];
  const judgeVacuous = parsed.values.vacuous === true;
  const samplePackDir = parsed.values["sample-pack"];

  if (samplePackDir !== undefined) {
    if (!existsSync(join(samplePackDir, "samples.jsonl"))) {
      console.error(`抽检包目录里没有 samples.jsonl：${samplePackDir}`);
      return 2;
    }
    const regression = samplePackRegression(samplePackDir);
    printSamplePackRegression(regression);
    return regression.violations.length === 0 ? 0 : 1;
  }

  if (compare.length > 0) {
    if (compare.length !== 2) {
      console.error("--compare 需要两个参数：合并前 rows.jsonl、合并后 rows.jsonl");
      return 2;
    }
    const load = (file: string): BaselineRow[] =>
      readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as BaselineRow);
    const comparison = compareRuns(load(compare[0]!), load(compare[1]!));
    printComparison(comparison);
    return 0;
  }

  if (!existsSync(root)) {
    console.error(`派发根目录不存在：${root}`);
    return 2;
  }

  const collected = collectRecords(root);
  const rows = collected.map((item) =>
    evaluateRecord(item.record, item.bucket, item.logText, { judgeVacuous }),
  );
  const summary = summarize(rows);

  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, "rows.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  printSummary(summary);
  // 硬验收线数字：有真值的子集上，两条腿的判词一致率。
  const judged = rows.filter((row) => row.truth !== null);
  console.log("");
  console.log(`【真值子集】${judged.length} 条有客观真值（null 不计入）`);
  printAccuracy("coreFresh（dispatch_list 鲜算面）", truthAccuracy(rows, "coreFresh"));
  printAccuracy("audit claims（session-audit 面）", truthAccuracy(rows, "audit"));
  console.log(
    `\n明细 ${join(outDir, "rows.jsonl")}；聚合 ${join(outDir, "summary.json")}；` +
      `对照两次快照：--compare <合并前 rows.jsonl> <合并后 rows.jsonl>`,
  );
  return 0;
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)));
}
