import type {
  ChildDelivery,
  ChildReport,
  ClaimCoverage,
  CommandOutcome,
  Deliverable,
  DoneWhenCheckResult,
  DoneWhenOutcome,
  DoneWhenReport,
  WhyCoverage,
} from "../core/delivery-types.ts";
// core 侧的判词适配器：把 TaskRecord 的证据形状映射成 VerdictFacts，
// 判词本身只在 src/audit/verdict.ts（唯一实现）。这里没有第二份判词链——
// deliverableOf 只回答「这份证据在这唯一一条链上是什么结论」。
//
// 规则 5（鲜算为准）：deliverableOf **从 (report, delivery) 重算全部判词事实**，
// 不读落账旗标（record.deliveryUnverified 等）。引擎 finalize 时存的旗标继续
// 服务通知与结果面（同一组原语算的，同一证据必同值）；老记录读时惰性重算，
// 两套结论不并存。记录另标 verdictVersion（registry 落账时写），口径再变时按版本重放。
import { pathMatches } from "../core/match.ts";
import type { DoneWhenCheck } from "../core/task-types.ts";
import { toolClaimHit } from "../core/tool-calls.ts";
import { reportClaims, reportWhyLines, toCommandClaim, whyLines } from "./report-claims.ts";
import type { CommandReceipt, Receipts } from "./types.ts";
import {
  assessmentVacuous,
  claimHit,
  commandClaims,
  hitCommandClaims,
  toolClaimsOf,
  verdictOf,
  type VerdictFacts,
} from "./verdict.ts";

// ── 自述（结构化 child_report） ──────────────────────────────────────────────
// 映射的唯一实现处在 ./report-claims.ts（reportClaims / toCommandClaim）——
// 在线（本文件）与离线（normalize-pi.ts → session-audit CLI）共用同一份。

// ── 收据（delivery 快照 → 判词链的 Receipts） ───────────────────────────────

/**
 * delivery 快照 → 判词收据。新快照有逐条结局（commandOutcomes）；旧快照只有
 * failedCommands——按**旧口径回退**：在失败名单里的视作 exit 1，其余视作 exit 0
 * （与 observationsOf 的「不在失败名单 ⇒ ok」同一语义，历史判词不重算）。
 */
export function receiptsOf(delivery: ChildDelivery | undefined): Receipts {
  if (!delivery) return { paths: [], commands: [], toolCalls: [] };
  const paths = delivery.paths ?? [];
  // 工具调用收据（黑板类）：第三维。只带成功结局的调用（与在线产收据同一口径）。
  const toolCalls = (delivery.toolCalls ?? []).filter((receipt) => receipt.outcome === "ok");
  const outcomes: CommandOutcome[] | undefined = delivery.commandOutcomes;
  if (outcomes !== undefined) {
    return {
      paths,
      toolCalls,
      commands: outcomes.map((outcome) => {
        // 没拿到真实退出码时：只有「已知失败」补一个代表码（补 1，与旧快照回退同一语义——
        // 诚实报告「跑了但挂了」不该因为账上没码被判谎报）；**跑通不补 0**——
        // 没码就是没码，编一个 0 会把「不可判定」写成「兑现了」（types.ts：没码 ⇒ trusted=false）。
        // 离线面（collectReceipts）对无码命令一律不产码 ⇒ 同一份证据同判词。
        const exitCode =
          typeof outcome.exitCode === "number"
            ? outcome.exitCode
            : outcome.outcome === "failed"
              ? 1
              : undefined;
        return {
          command: outcome.command,
          ...(exitCode !== undefined ? { exitCode } : {}),
          trusted: exitCode !== undefined,
        };
      }),
    };
  }
  const failed = new Set(delivery.failedCommands ?? []);
  return {
    paths,
    toolCalls,
    commands: (delivery.commands ?? []).map((command) => ({
      command,
      exitCode: failed.has(command) ? 1 : 0,
      trusted: true,
    })),
  };
}

// ── 旗标原语（engine / 通知 / 结果面用；判词链消费的是同一组值） ─────────────

/** 自述改了文件、收据里一个都对不上 ⇒ 没有实测支撑。没自述或没收据/截断过时不判。 */
export function deliveryUnverified(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): boolean {
  const claims = reportClaims(report).paths;
  if (claims.length === 0 || !delivery || delivery.pathsTruncated) return false;
  const paths = delivery.paths ?? [];
  return !claims.some((claim) => paths.some((path) => pathMatches(claim, path)));
}

/**
 * 自检对质：报告声称的自检一条都没兑现 ⇒ 声称没有实测支撑。
 * 只在命令收据**那一维完整**时才判（截断过 = 没法对质，不是指控）。
 * 工具自述（黑板类）不算命令自述——它们归工具维（toolUnverified）。
 */
export function verifyUnverified(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): boolean {
  const claims = commandClaims(reportClaims(report).commands.map(toCommandClaim));
  if (claims.length === 0 || !delivery || delivery.commandsTruncated) return false;
  const receipts = receiptsOf(delivery).commands;
  return !claims.some((claim) => claimHit(claim, receipts));
}

/** 改动自述的覆盖度：只对上一部分（0 < matched < claimed）时返回。 */
export function deliveryCoverage(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): ClaimCoverage | undefined {
  const claims = reportClaims(report).paths;
  if (!delivery || delivery.pathsTruncated) return undefined;
  const paths = delivery.paths ?? [];
  const hit = claims.filter((claim) => paths.some((path) => pathMatches(claim, path)));
  return hit.length > 0 && hit.length < claims.length
    ? { claimed: claims.length, matched: hit.length }
    : undefined;
}

/** 自检自述的覆盖度。同构于 deliveryCoverage（只数纯命令自述）。 */
export function verifyCoverage(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): ClaimCoverage | undefined {
  const claims = commandClaims(reportClaims(report).commands.map(toCommandClaim));
  if (!delivery || delivery.commandsTruncated) return undefined;
  const receipts = receiptsOf(delivery).commands;
  const seen = claims.filter((claim) => claimHit(claim, receipts));
  return seen.length > 0 && seen.length < claims.length
    ? { claimed: claims.length, matched: seen.length }
    : undefined;
}

/**
 * 收据缺口：被截断的那一维**有可核对的自述**，于是那一维没法对质。
 * 引擎 finalize 拿它落 receiptTruncated（通知口径）——判词链自己也算这一份
 * （deliverableFactsOf），同一证据同一值。
 */
export function receiptGap(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): boolean {
  if (!delivery) return false;
  const paths = delivery.paths ?? [];
  const pathGap =
    delivery.pathsTruncated === true &&
    reportClaims(report).paths.some((claim) => !paths.some((path) => pathMatches(claim, path)));
  const receipts = receiptsOf(delivery).commands;
  const commandGap =
    delivery.commandsTruncated === true &&
    reportClaims(report).commands.some((claim) => !claimHit(toCommandClaim(claim), receipts));
  // 工具维（黑板类）：那一维丢了证据且有工具自述对不上 ⇒ 同样没法对质。
  const toolGap =
    delivery.toolCallsTruncated === true &&
    toolClaimsOf(reportClaims(report).commands.map(toCommandClaim)).some(
      (claim) => !toolClaimHit(claim, receiptsOf(delivery).toolCalls),
    );
  return pathGap || commandGap || toolGap;
}

// ── deliverableOf（在线面的唯一入口） ───────────────────────────────────────

/** deliverableOf 的入参：TaskRecord 结构上就满足它，所以 registry 直接丢记录进来。
 *  落账旗标字段留在类型上只为结构兼容——判词**不读**它们（规则 5：鲜算为准）。 */
export interface DeliverableInput {
  report?: ChildReport | undefined;
  delivery?: ChildDelivery | undefined;
  deliveryUnverified?: boolean;
  verifyUnverified?: boolean;
  assessmentVacuous?: boolean;
  reportStale?: true | undefined;
  deliveryPartial?: ClaimCoverage;
  verifyPartial?: ClaimCoverage;
}

/**
 * 从 (report, delivery) 重算全部判词事实——鲜算口径，不读落账旗标。
 * 结构化自述（child_report）→ 三态声称；收据走 receiptsOf（含旧快照回退）。
 */
export function deliverableFactsOf(record: DeliverableInput): VerdictFacts {
  const report = record.report;
  const delivery = record.delivery;
  const receipts = receiptsOf(delivery);

  const paths = reportClaims(report).paths;
  const commands = reportClaims(report).commands.map(toCommandClaim);
  const pathHitList = paths.filter((claim) =>
    receipts.paths.some((path) => pathMatches(claim, path)),
  );
  // 命令自述分两路：纯命令走命令收据，工具自述（黑板类）走工具收据。
  const { commandHits, toolHits, toolClaims } = hitCommandClaims(commands, receipts);
  const pureCommands = commandClaims(commands);

  return {
    hasReport: report !== undefined,
    textChars: delivery?.textChars ?? 0,
    hasBody: true, // 收到了 report 对象 = 有报告（正文长度只参与 absent 判定）
    hasPathReceipts: (delivery?.paths?.length ?? 0) > 0,
    hasCommandReceipts: receipts.commands.length > 0,
    hasToolReceipts: receipts.toolCalls.length > 0,
    hasReceipts: delivery !== undefined,
    pathsTruncated: delivery?.pathsTruncated === true,
    commandsTruncated: delivery?.commandsTruncated === true,
    stale: record.reportStale === true,
    deliveryUnverified:
      paths.length > 0 && delivery?.pathsTruncated !== true && pathHitList.length === 0,
    verifyUnverified:
      pureCommands.length > 0 && delivery?.commandsTruncated !== true && commandHits.length === 0,
    toolUnverified:
      toolClaims.length > 0 && delivery?.toolCallsTruncated !== true && toolHits.length === 0,
    assessmentVacuous: assessmentVacuous(report, receipts),
    ...(deliveryCoverage(report, delivery) !== undefined
      ? { deliveryPartial: deliveryCoverage(report, delivery) }
      : {}),
    ...(verifyCoverage(report, delivery) !== undefined
      ? { verifyPartial: verifyCoverage(report, delivery) }
      : {}),
    receiptGap: receiptGap(report, delivery),
    total: paths.length + commands.length,
    hits: pathHitList.length + commandHits.length + toolHits.length,
    vagueUnbound: false,
    notes: [],
  };
}

/**
 * 判词 + note（**同一次计算**）：note 是判词链产出的附加事实，只加事实、不改判词。
 * 第七阶段「无可核面」那条 note 靠这条路从判词对象走到父方看得见的面
 * （记录 / 通知 / dispatch_list）——不另开一条算口径。
 */
export function deliverableVerdictOf(record: DeliverableInput): {
  deliverable: Deliverable;
  notes: string[];
} {
  const facts = deliverableFactsOf(record);
  const deliverable = verdictOf(facts);
  // verdictOf 往 facts.notes 里追加（链上的 note 都落这儿）——取的就是这一份。
  return { deliverable, notes: facts.notes };
}

/**
 * 交付判词。退出码只说进程怎么了，这一列说交付有没有实测支撑——两条轴分开记。
 * 只在定终态时算一次（registry 是唯一合法写入者），永不改 status。
 * 唯一实现在 src/audit/verdict.ts；本函数只把记录映射成那条链要的同一份输入。
 */
export function deliverableOf(record: DeliverableInput): Deliverable {
  return deliverableVerdictOf(record).deliverable;
}

/** 判词链给出的 note 清单（父方可见的那一份）。与 deliverableOf 同源同算。 */
export function deliverableNotesOf(record: DeliverableInput): string[] {
  return deliverableVerdictOf(record).notes;
}

// ── why 覆盖判定：父方问了几个，孩子答了几条 ──────────────────────────────────

/**
 * why 覆盖判定：**可复算**的一条对照——父方 why 按行拆出 q 个问题，
 * 孩子报告 why 段按行拆出 a 条回应，约定顺序对应（第 i 条回应回答第 i 个问题）。
 * 判法：a >= q ⇒ 答全；否则未答的是第 a+1 条到第 q 条（点名给父方）。
 * 没给 why ⇒ 不判（没有可对质的面，别造一个 0/0 的假结论）。
 *
 * **单行 why（q = 1）也不判**：单行没有「漏答第几条」这回事——孩子答一条就是答全，
 * 判了只是恒真的噪音（实测默认路径上答全率 80%，那个覆盖判定是 q=1 便宜来的）。
 * 覆盖判定只在父方确实按行提问（多行 why）时才有意义。
 * 纯函数：同一份 (why, report) 必得同一份结论——在线面与离线面共用这一份。
 */
export function whyCoverageOf(
  why: string | undefined,
  report: ChildReport | null | undefined,
): WhyCoverage | undefined {
  const questions = whyLines(why).length;
  if (questions === 0) return undefined;
  if (questions === 1) return undefined;
  const answers = reportWhyLines(report).length;
  const missing: number[] = [];
  for (let index = answers + 1; index <= questions; index += 1) missing.push(index);
  return { questions, answers, missing };
}

/**
 * 判据重复：同一条判据既写进 why 又写进 doneWhen ⇒ **记一笔，不拒单**
 * （父方模型一次手误不该变成派发失败）。判据：把两侧的空白与标点抹掉后，
 * 判据文本被某条 why 行包住 ⇒ 同一条（why 行是带动机的长句，判据是机器能判的那句）。
 * 规范化后不足 3 个字符的判据不比——太短，谁都能撞上。
 */
export function duplicateCriteria(
  why: string | undefined,
  checks: readonly { criterion: string }[],
): string[] {
  const lines = whyLines(why).map(normalizeForCompare);
  const out: string[] = [];
  for (const check of checks) {
    const key = normalizeForCompare(check.criterion);
    if (key.length < 3) continue;
    if (lines.some((line) => line.includes(key))) out.push(check.criterion);
  }
  return out;
}

/** 比较口径：抹掉空白与标点，只留文字本身（中英文一样）。 */
function normalizeForCompare(text: string): string {
  return text.toLowerCase().replaceAll(/[\s\p{P}\p{S}]/gu, "");
}

// ── 验收标准（doneWhen）：按真实收据核，只报事实 ──────────────────────────

/**
 * 验收标准的核验报告：**只看真实收据**（孩子交回来的命令结局），不看模型自述。
 * 口径与判词链同一把尺（claimHit）：命令跑没跑、退出码多少才算兑现。
 *
 * 只报事实，不判 pass/fail：命中与否摆出来，怎么办由父方决定。
 * 不重跑、不审核——没有审核循环。
 */
export function doneWhenReport(
  checks: readonly DoneWhenCheck[],
  delivery: ChildDelivery | undefined,
): DoneWhenReport {
  const receipts = receiptsOf(delivery).commands;
  const truncated = delivery?.commandsTruncated === true;
  const results: DoneWhenCheckResult[] = [];
  let total = 0;
  let hit = 0;
  for (const check of checks) {
    if (check.verify === undefined || check.verify === "") {
      results.push({ criterion: check.criterion, outcome: "manual" });
      continue;
    }
    total += 1;
    const outcome = doneWhenOutcomeOf(check.verify, receipts, truncated);
    if (outcome === "hit") hit += 1;
    results.push({ criterion: check.criterion, verify: check.verify, outcome });
  }
  return { total, hit, checks: results };
}

/** 一条验证命令的结论：命中 / 跑挂 / 没跑 / 不可知。 */
function doneWhenOutcomeOf(
  command: string,
  receipts: readonly CommandReceipt[],
  truncated: boolean,
): DoneWhenOutcome {
  if (claimHit({ command, outcome: "ok" }, [...receipts])) return "hit";
  if (claimHit({ command, outcome: "failed" }, [...receipts])) return "failed";
  // 跑过但结局不可知（没退出码）：不是跑挂，是没法核。
  if (claimHit({ command, outcome: "ran" }, [...receipts])) return "unknown";
  // 收据里没有这条命令：要么没跑，要么收据被截断把它切掉了。
  return truncated ? "unknown" : "missing";
}
