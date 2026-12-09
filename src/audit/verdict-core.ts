// core 侧的判词适配器：把 TaskRecord 的证据形状映射成 VerdictFacts，
// 判词本身只在 src/audit/verdict.ts（唯一实现）。这里没有第二份判词链——
// deliverableOf 只回答「这份证据在这唯一一条链上是什么结论」。
//
// 规则 5（鲜算为准）：deliverableOf **从 (report, delivery) 重算全部判词事实**，
// 不读落账旗标（record.deliveryUnverified 等）。引擎 finalize 时存的旗标继续
// 服务通知与结果面（同一组原语算的，同一证据必同值）；老记录读时惰性重算，
// 两套结论不并存。记录另标 verdictVersion（registry 落账时写），口径再变时按版本重放。
import { pathMatches } from "../core/match.ts";
import type {
  ChildDelivery,
  ChildReport,
  ClaimCoverage,
  CommandOutcome,
  Deliverable,
} from "../core/types.ts";
import type { CommandClaim, Receipts } from "./types.ts";
import { assessmentVacuous, claimHit, verdictOf, type VerdictFacts } from "./verdict.ts";

// ── 自述（结构化 child_report） ──────────────────────────────────────────────

/**
 * 自检自述里的命令（去空白）。对质与覆盖度共用同一口径——
 * 分成两处复制的话，一处改了另一处不变，硬旗和覆盖度就会对同一份自述给出不同答案。
 */
function commandClaims(
  report: ChildReport | undefined,
): Array<{ command: string; exitCode?: number }> {
  return (report?.verified ?? []).filter((claim) => claim.command.trim().length > 0);
}

/**
 * 改动自述里的路径（去空白）。与 commandClaims 同构——判词、硬旗、覆盖度、
 * 截断判定都得数「可核对的条数」，口径必须只有一处。
 */
function pathClaims(report: ChildReport | undefined): string[] {
  return (report?.files_touched ?? []).map((path) => path.trim()).filter((path) => path.length > 0);
}

/** 结构化命令自述 → 判词链的三态声称：exitCode 0 ⇒ 跑通，非 0 ⇒ 跑挂，缺 ⇒ 跑过。 */
const toCommandClaim = (claim: { command: string; exitCode?: number }): CommandClaim => ({
  command: claim.command,
  outcome: claim.exitCode === undefined ? "ran" : claim.exitCode === 0 ? "ok" : "failed",
});

// ── 收据（delivery 快照 → 判词链的 Receipts） ───────────────────────────────

/**
 * delivery 快照 → 判词收据。新快照有逐条结局（commandOutcomes）；旧快照只有
 * failedCommands——按**旧口径回退**：在失败名单里的视作 exit 1，其余视作 exit 0
 * （与 observationsOf 的「不在失败名单 ⇒ ok」同一语义，历史判词不重算）。
 */
export function receiptsOf(delivery: ChildDelivery | undefined): Receipts {
  if (!delivery) return { paths: [], commands: [] };
  const paths = delivery.paths ?? [];
  const outcomes: CommandOutcome[] | undefined = delivery.commandOutcomes;
  if (outcomes !== undefined) {
    return {
      paths,
      commands: outcomes.map((outcome) => ({
        command: outcome.command,
        // 已知结局没拿到码（isError 无 exit_code）时按旧口径补一个代表码：
        // 失败补 1、跑通补 0——与旧快照回退同一语义，诚实报告「跑了但挂了」的自述
        // 不至于因为「账上没码」被判成谎报；结局未知不补（不可判定）。
        ...(typeof outcome.exitCode === "number"
          ? { exitCode: outcome.exitCode }
          : outcome.outcome === "failed"
            ? { exitCode: 1 }
            : outcome.outcome === "ok"
              ? { exitCode: 0 }
              : {}),
        trusted: outcome.outcome !== "unknown",
      })),
    };
  }
  const failed = new Set(delivery.failedCommands ?? []);
  return {
    paths,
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
  const claims = pathClaims(report);
  if (claims.length === 0 || !delivery || delivery.pathsTruncated) return false;
  const paths = delivery.paths ?? [];
  return !claims.some((claim) => paths.some((path) => pathMatches(claim, path)));
}

/**
 * 自检对质：报告声称的自检一条都没兑现 ⇒ 声称没有实测支撑。
 * 只在命令收据**那一维完整**时才判（截断过 = 没法对质，不是指控）。
 */
export function verifyUnverified(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): boolean {
  const claims = commandClaims(report);
  if (claims.length === 0 || !delivery || delivery.commandsTruncated) return false;
  const receipts = receiptsOf(delivery).commands;
  return !claims.some((claim) => claimHit(toCommandClaim(claim), receipts));
}

/** 改动自述的覆盖度：只对上一部分（0 < matched < claimed）时返回。 */
export function deliveryCoverage(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): ClaimCoverage | undefined {
  const claims = pathClaims(report);
  if (!delivery || delivery.pathsTruncated) return undefined;
  const paths = delivery.paths ?? [];
  const hit = claims.filter((claim) => paths.some((path) => pathMatches(claim, path)));
  return hit.length > 0 && hit.length < claims.length
    ? { claimed: claims.length, matched: hit.length }
    : undefined;
}

/** 自检自述的覆盖度。同构于 deliveryCoverage。 */
export function verifyCoverage(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): ClaimCoverage | undefined {
  const claims = commandClaims(report);
  if (!delivery || delivery.commandsTruncated) return undefined;
  const receipts = receiptsOf(delivery).commands;
  const seen = claims.filter((claim) => claimHit(toCommandClaim(claim), receipts));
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
    pathClaims(report).some((claim) => !paths.some((path) => pathMatches(claim, path)));
  const receipts = receiptsOf(delivery).commands;
  const commandGap =
    delivery.commandsTruncated === true &&
    commandClaims(report).some((claim) => !claimHit(toCommandClaim(claim), receipts));
  return pathGap || commandGap;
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

  const paths = pathClaims(report);
  const commands = commandClaims(report).map(toCommandClaim);
  const pathHitList = paths.filter((claim) =>
    receipts.paths.some((path) => pathMatches(claim, path)),
  );
  const commandHitList = commands.filter((claim) => claimHit(claim, receipts.commands));

  return {
    hasReport: report !== undefined,
    textChars: delivery?.textChars ?? 0,
    hasBody: true, // 收到了 report 对象 = 有报告（正文长度只参与 absent 判定）
    hasPathReceipts: (delivery?.paths?.length ?? 0) > 0,
    hasReceipts: delivery !== undefined,
    pathsTruncated: delivery?.pathsTruncated === true,
    stale: record.reportStale === true,
    deliveryUnverified:
      paths.length > 0 && delivery?.pathsTruncated !== true && pathHitList.length === 0,
    verifyUnverified:
      commands.length > 0 && delivery?.commandsTruncated !== true && commandHitList.length === 0,
    assessmentVacuous: assessmentVacuous(report, receipts),
    ...(deliveryCoverage(report, delivery) !== undefined
      ? { deliveryPartial: deliveryCoverage(report, delivery) }
      : {}),
    ...(verifyCoverage(report, delivery) !== undefined
      ? { verifyPartial: verifyCoverage(report, delivery) }
      : {}),
    receiptGap: receiptGap(report, delivery),
    total: paths.length + commands.length,
    hits: pathHitList.length + commandHitList.length,
    vagueUnbound: false,
    notes: [],
  };
}

/**
 * 交付判词。退出码只说进程怎么了，这一列说交付有没有实测支撑——两条轴分开记。
 * 只在定终态时算一次（registry 是唯一合法写入者），永不改 status。
 * 唯一实现在 src/audit/verdict.ts；本函数只把记录映射成那条链要的同一份输入。
 */
export function deliverableOf(record: DeliverableInput): Deliverable {
  return verdictOf(deliverableFactsOf(record));
}
