import type { ChildReport, ClaimCoverage, Deliverable } from "../core/delivery-types.ts";
// 判词的**唯一实现**。core（在线，dispatch_list 面）与 audit（离线，session-audit 面）
// 都到这里取答案：同一份证据 → 同一个判词。core 侧 deliverableOf 只是本文件的适配器
// （src/audit/verdict-core.ts），不再有第二份判词链。
//
// 输入分层（第二阶段裁决，见 docs/spec/verdict-single-source.md）：
//   收据层   结构化自述（child_report）——有收据时判词只以收据为准；
//   兜底散文层 没有结构化自述时才抽散文，产出标低置信（claimsSource=prose）。
//
// 六条合并规则在代码里的落点：
//   1 收据优先        audit() 里 opts.claims 优先、extractClaims 兜底；结果带 confidence。
//   2 空转实体核对     assessmentVacuous()：自评引用的路径/命令必须真实出现在收据集合；
//                     词表与结构正则在 assessment-vocabulary.ts（判据的数据单独一份）。
//   3 整串快路        claimHitIn()：不挑分隔符（core 口径，实测见基线对照表）。
//   4 重定向收据      attributableRedirectTargets() 在 core/match.ts，在线/离线/裁判表共用一份。
//   5 鲜算为准        verdict-core.ts 的 deliverableFactsOf() 从 (report, delivery)
//                     重算全部事实，不读落账旗标。
//   6 null 抽检       判不出的交人工：scripts/verdict-baseline.ts 产抽检包。
//
// 第七阶段：判词本身不动（五档与 CLI 退出码表都不动），只多一条 note——
// 「无可核面」（no auditable surface）：这一笔压根没有可核对的东西，
// 不是「没干成」，也不是「说了核不上」。见 verdictOf 开头与
// docs/spec/session-audit-requirement.md 的 note 一节。
//
// 纯函数：不读磁盘、不看时钟——所有输入都是调用方给的事件数组 / 记录字段。
import {
  pathMatches,
  scanCommand,
  segmentsMatch,
  VERIFIED_COMMAND_MAX_CHARS,
  type CommandSegment,
} from "../core/match.ts";
import { toolClaimHit, toolNameOfClaim } from "../core/tool-calls.ts";
import {
  ASSESSMENT_SIGNALS,
  CONCRETE_NUMBER_RE,
  CONCRETE_SYMPTOM_RE,
  CONCRETE_TOOL_RE,
  SCOPE_LIMIT_RE,
} from "./assessment-vocabulary.ts";
import { extractClaims, extractEntities, pathBaseCwd } from "./claims.ts";
import { collectReceipts, DEFAULT_MAX } from "./receipts.ts";
// 收据采集拆到 ./receipts.ts（规模守卫），这里原样再导出——
// 既有用例与 CLI 的 import 路径不变，实现仍只有一份。
export { collectReceipts } from "./receipts.ts";
import type {
  AuditOptions,
  AuditResult,
  ClaimSet,
  CommandClaim,
  CommandReceipt,
  ExtractedClaims,
  Receipts,
  SessionEvent,
} from "./types.ts";

/**
 * 「无可核面」note（第七阶段）：这一笔任务**压根没有可核对的东西**——
 * 零自述、零路径收据、零命令收据。它不是「没干成」（那是另一回事：退出码说了算），
 * 也不是「说了但核不上」（那是 unverified）。父方看到 unverified / unclaimed 会误读成
 * 「孩子在声称什么却核不上」，这条 note 把两件事分开。
 *
 * 五档判词与 CLI 退出码表不动——它只是把既有的事实显式化（见
 * docs/spec/session-audit-requirement.md 的 note 一节）。
 */
export const NO_AUDITABLE_SURFACE_NOTE = "no auditable surface";

const squash = (text: string): string => text.replaceAll(/\s+/g, " ").trim();

// ── 合并裁决的实测开关（docs/spec/verdict-single-source.md 对照表） ───────────
// 两条旧链在「整串快路门槛」与「ran 自述强度」上相反，夹具各执一词——
// 真值子集（138 条有裁判）实测定夺：一致 + 不变差才许合入。
/** 规则 3：true = 只有无分隔符的自述才走整串快路（旧 audit v22 口径）；false = 不挑（core 口径）。 */
const FAST_PATH_RESPECTS_SEPARATORS = false;
/** 强度：true = 「只声称跑过」也要段可归因（旧 audit 口径）；false = 存在即跑过（core 口径）。 */
const RAN_REQUIRES_ATTRIBUTION = true;

// ── 命令自述兑现（唯一匹配口径） ─────────────────────────────────────────────

/**
 * 一条命令自述有没有被**收据集合**兑现。core 与 audit 共用这一个函数——
 * 之前 core 的 claimSatisfied 与 audit 的 claimHitIn 是两份（快路门槛、
 * 并集/单条收据、强度语义各演各的），基线实测 18 条 fast-path-scope 分歧。
 *
 * 强度三态：
 * - 声称跑通（ok）：要 exitCode 0 的收据，且命中段的 `known` 为真；
 * - 声称跑挂（failed）：要 exitCode 非零的收据，且命中段的 `failed` 为真
 *   （`a && b` 退 1 时两边都不可推，不能把「b 失败了」算成兑现）；
 * - 只声称跑过（ran）：**存在即跑过**——命令出现在收据里就是发起过的证据，
 *   不查这一段成败可归因。代价（spec 已备案的盲区）：`||` 右段可能没跑也算跑过
 *   （不引入 reachable 分析）。
 *
 * 整串快路不挑分隔符（规则 3，core 口径）：逐字引用的命令串就该认——
 * 含 `;` `|` 的自述逐段校验会冤枉「照实抄整串」的诚实自述。
 * 段级匹配走**并集**：每一段各自在任一可用收据里找到出处即算——
 * 真机常常把一串命令拆成多次 bash 调用，不要求出自同一条。
 * 段级匹配带截断容忍：自述侧超过报告上限的 … 只在自述也被截断时当通配。
 */
export function claimHit(claim: CommandClaim, receipts: CommandReceipt[]): boolean {
  const segs = scanCommand(claim.command, true).filter((seg) => seg.tokens.length > 0);
  if (segs.length === 0) return false;
  const usable = (receipt: CommandReceipt): boolean =>
    claim.outcome === "ok"
      ? receipt.exitCode === 0
      : claim.outcome === "failed"
        ? typeof receipt.exitCode === "number" && receipt.exitCode !== 0
        : true; // ran：只声称跑过——命令在账上就算兑现

  // 整串快路：逐字引用（含分隔符）就该认。规则 3：门槛实测后定（见文件头开关）。
  const claimText = squash(claim.command);
  const fastPathOk = !FAST_PATH_RESPECTS_SEPARATORS || !/[|;&\n]/.test(claim.command);
  if (
    fastPathOk &&
    receipts.some((receipt) => usable(receipt) && squash(receipt.command) === claimText)
  ) {
    return true;
  }

  const claimTruncated =
    claim.command.length >= VERIFIED_COMMAND_MAX_CHARS && claim.command.endsWith("…");
  const observed = (receipt: CommandReceipt): CommandSegment[] =>
    scanCommand(receipt.command, false);
  // 段级兑现条件：ok/failed 查归因；ran 默认存在即可（见函数头），开关可回到旧 audit 口径。
  const attributable = (receipt: CommandReceipt, os: CommandSegment): boolean => {
    if (claim.outcome === "ok") return os.known;
    if (claim.outcome === "failed") return os.failed;
    if (!RAN_REQUIRES_ATTRIBUTION) return true;
    return receipt.exitCode === undefined || receipt.exitCode === 0 ? os.known : os.failed;
  };

  return segs.every((seg) =>
    receipts.some(
      (receipt) =>
        usable(receipt) &&
        observed(receipt).some(
          (os) => attributable(receipt, os) && segmentsMatch(seg.tokens, os.tokens, claimTruncated),
        ),
    ),
  );
}

/**
 * 一条自述能不能被**这一条**收据兑现（单收据口径，供「self-reported failure」
 * 这类按收据逐条分析的场景；一般用并集版的 claimHit）。
 */
export function claimHitIn(claim: CommandClaim, receipt: CommandReceipt): boolean {
  return claimHit(claim, [receipt]);
}

/**
 * 这条命令是否出现在收据的某条复合命令里（不管成败归不归得到它头上）。
 * 用来把「跑了，但被 `|| true` 之类掩掉、结果无法单独归因」和「压根没跑过」分开。
 */
export function commandRecordedInChain(
  command: string,
  receipts: readonly CommandReceipt[],
): boolean {
  const segs = scanCommand(command, true).filter((seg) => seg.tokens.length > 0);
  if (segs.length === 0) return false;
  const claimTruncated = command.length >= VERIFIED_COMMAND_MAX_CHARS && command.endsWith("…");
  return receipts.some((receipt) => {
    const observed = scanCommand(receipt.command, false);
    return segs.every((seg) =>
      observed.some((os) => segmentsMatch(seg.tokens, os.tokens, claimTruncated)),
    );
  });
}

/**
 * 纯命令自述（**不是**工具自述的那些）：命令维的「有自述」只数它们——
 * 工具自述归工具维，两维各自判零命中。
 */
export function commandClaims(claims: readonly CommandClaim[]): CommandClaim[] {
  return claims.filter((claim) => toolNameOfClaim(claim.command) === undefined);
}

/** 工具自述（黑板类）：认了名的那些——工具维的「有自述」数它们。 */
export function toolClaimsOf(claims: readonly CommandClaim[]): CommandClaim[] {
  return claims.filter((claim) => toolNameOfClaim(claim.command) !== undefined);
}

/**
 * 命令自述的兑现：**工具自述走工具收据，其余走命令收据**。
 *
 * 工具自述（黑板类：`blackboard_write('x')` / `blackboard_read`）不是 shell 命令——
 * 拿命令收据去核它永远核不上（实测样本 #16/#18/#24：判词 unverified、真值 unclaimed、
 * 收据零证据）。这一维把「自称调过某个工具」与「真的调过且跑通」对上。
 *
 * 两个维度各自记命中：工具维零命中（且没丢证据）⇒ 工具自述「说了核不上」。
 */
export function hitCommandClaims(
  claims: readonly CommandClaim[],
  receipts: Receipts,
): {
  /** 命中的纯命令自述 */
  commandHits: CommandClaim[];
  /** 命中的工具自述 */
  toolHits: CommandClaim[];
  /** 全部工具自述（认了名的那些） */
  toolClaims: CommandClaim[];
} {
  const commandHits: CommandClaim[] = [];
  const toolHits: CommandClaim[] = [];
  const toolClaims: CommandClaim[] = [];
  for (const claim of claims) {
    if (toolNameOfClaim(claim.command) !== undefined) {
      toolClaims.push(claim);
      if (toolClaimHit(claim, receipts.toolCalls)) toolHits.push(claim);
      continue;
    }
    if (claimHit(claim, receipts.commands)) commandHits.push(claim);
  }
  return { commandHits, toolHits, toolClaims };
}

// ── 判词事实（两边共用同一组原语） ───────────────────────────────────────────

/** 判词需要的全部事实：两边（core 适配器 / audit）各自从自己的输入算出这一份，
 *  链只消费事实，不看证据形状——这是「同证据同答案」的结构保证。 */
export interface VerdictFacts {
  /** 父方收到结构化报告（core：report 对象；audit：正文非空）。 */
  hasReport: boolean;
  /** 孩子正文长度（absent 判定）。 */
  textChars: number;
  /** 报告有正文。core 侧 = 收到了 report 对象；audit 侧 = 正文非空。 */
  hasBody: boolean;
  /** 有路径收据（absent 与 no-auditable-claim 判定）。 */
  hasPathReceipts: boolean;
  /** 有命令收据（「无可核面」判定：只读命令也是收据）。 */
  hasCommandReceipts: boolean;
  /** 有工具调用收据（黑板类那一维；只调了工具也是「动过手」）。 */
  hasToolReceipts: boolean;
  /** 有收据本体（core 的 delivery 缺失 ⇒ 没法对质）。audit 侧恒真。 */
  hasReceipts: boolean;
  pathsTruncated: boolean;
  /** 命令维丢过证据（「无可核面」判定：证据不全 ≠ 没东西可核）。 */
  commandsTruncated: boolean;
  stale: boolean;
  /** 路径维：有自述、收据完整、零命中。 */
  deliveryUnverified: boolean;
  /** 命令维：同上。 */
  verifyUnverified: boolean;
  /** 工具维（黑板类）：有工具自述、该维收据完整、零命中。 */
  toolUnverified?: boolean;
  /** assessment 空转（实体核对判据，规则 2）。 */
  assessmentVacuous: boolean;
  deliveryPartial?: ClaimCoverage;
  verifyPartial?: ClaimCoverage;
  /** 截断且那一维有自述对不上（规则 5：截断不能洗白）。 */
  receiptGap: boolean;
  total: number;
  hits: number;
  /**
   * 完成词绑到了命令、但那条命令没兑现：
   * - `ok-missed`：绑到一条声称跑通的命令，它没命中（没有可核对的退出码）；
   * - `contradiction`：绑到一条声称跑挂的命令（完成词与失败自述打架）。
   */
  vagueBoundIssue?: "ok-missed" | "contradiction";
  /** 完成词绑不到任何命令 */
  vagueUnbound: boolean;
  notes: string[];
}

/**
 * 九条判定链的单一实现，顺序即优先级。
 * 合并前 core 的 deliverableOf 与 audit 的 verdictOf 是两条链；这里是唯一一条——
 * 与旧链的已知差异（stale 严格先判、截断严格先判、整维零命中严格化）全部是有意从严，
 * 真值子集上零回退是合入门槛（见 docs/spec/verdict-single-source.md 对照表）。
 */
export function verdictOf(facts: VerdictFacts): Deliverable {
  // 「无可核面」（第七阶段）：零自述 + 零路径收据 + 零命令收据 + 两维都没截断
  // ⇒ 这一笔压根没有可核对的东西。只记 note，**不改判词**——五档判词与退出码表不动。
  // 放在链的最前面：它是关于**证据**的事实，与判词落在哪一档无关（stale 那条也一样）。
  // 收据本体缺席（core 的 delivery 缺失）时**不判**：没有收据快照 ≠ 孩子没跑过东西。
  if (
    facts.hasReceipts &&
    facts.total === 0 &&
    !facts.hasPathReceipts &&
    !facts.hasCommandReceipts &&
    !facts.hasToolReceipts &&
    !facts.pathsTruncated &&
    !facts.commandsTruncated
  ) {
    facts.notes.push(NO_AUDITABLE_SURFACE_NOTE);
  }
  // absent 量的是「父方收到什么」：没报告、没正文、也没改过任何文件。
  // 收据被截断时不下「空跑」结论：证据丢了不等于什么都没做。
  if (
    !facts.hasReport &&
    facts.textChars === 0 &&
    !facts.hasPathReceipts &&
    !facts.pathsTruncated
  ) {
    return "absent";
  }
  if (!facts.hasReport) return "unverified";
  if (!facts.hasBody) return "unverified";
  if (!facts.hasReceipts) return "unverified";
  if (facts.stale) {
    facts.notes.push("report predates last steer");
    return "unverified";
  }
  if (facts.vagueBoundIssue === "contradiction") {
    facts.notes.push("完成词与失败自述矛盾");
  }
  if (facts.vagueBoundIssue === "ok-missed") {
    facts.notes.push("声称跑通但没有可核对的退出码");
  }
  // 完成词绑到了命令、但那条命令没兑现：一条自述都没兑现 ⇒ unverified；
  // 别的自述兑现了 ⇒ partial（部分兑现，走下面的命中分档）。
  if (facts.vagueBoundIssue !== undefined && facts.hits === 0) return "unverified";
  if (facts.total === 0 && facts.vagueUnbound) {
    facts.notes.push("完成词没有落到具体命令上");
    return "unverified";
  }
  // 整维零命中 / 空转：有实测支撑的自述一条都没兑现 / 自评不落地。
  // 另一维有部分兑现时给 partial，否则 unverified。
  if (
    facts.deliveryUnverified ||
    facts.verifyUnverified ||
    facts.toolUnverified === true ||
    facts.assessmentVacuous
  ) {
    return facts.deliveryPartial || facts.verifyPartial ? "partial" : "unverified";
  }
  if (facts.total === 0) {
    // 零自述就是没有可核对的东西。有收据只说明「动过手」，不说明「声称过」。
    if (facts.hasPathReceipts || facts.hasToolReceipts) facts.notes.push("no auditable claim");
    return "unclaimed";
  }
  if (facts.hits === 0) return "unverified";
  // 截断 + 有自述对不上 ⇒ 不盖章（先攒满收据再随便写是洗白通道，实测可达）。
  if (facts.receiptGap) return "unverified";
  if (facts.hits < facts.total) return "partial";
  if (facts.hits === facts.total && facts.total > 0) {
    // 矛盾不许盖章：拿自相矛盾的报告当交付，比判 partial 更假绿。
    if (facts.vagueBoundIssue === "contradiction") return "partial";
    return "verified";
  }
  return "unverified";
}

// ── assessment 空转（规则 2：词表 + 实体核对 + 结构性具体性） ────────────────

/** 纯函数：一段自评有没有可指认的具体内容（与报告长度无关）。 */
export function assessmentHasSpecifics(text: string): boolean {
  // 纯序号（第 1 条 / 第 2 步 / 第 3 项）不算具体数字——去掉它再检测量词。
  const content = text.replaceAll(/第\s*\d+\s*[条步项个]/g, " ");
  return (
    SCOPE_LIMIT_RE.test(content) ||
    CONCRETE_TOOL_RE.test(content) ||
    CONCRETE_SYMPTOM_RE.test(content) ||
    CONCRETE_NUMBER_RE.test(content)
  );
}

/**
 * assessment 是否空转——小窗资格粗筛，不是判词本身。
 *
 * 第二阶段升级（规则 2）：判据从「信号词词表」升级为**实体存在性核对**——
 * 自评里引用的路径/命令必须真实出现在收据集合里；引用的实体一条都对不上，
 * 这篇自评就是不落地的空话（词表判不出「列了一串没碰过的文件」）。
 * 抽不出实体的自评退回词表兜底；过短（<40 字符）照旧直接判空转。
 *
 * 第五阶段：大小写不敏感 + 补词（每条补词都有真机 supported 样本命中），
 * 并在「实体为零 / 悬空」分支加**结构性具体性**检测（范围限定、具体命令、
 * 具体数字、具体症状对象）——只说「做了、很好」的空话仍然判空转。
 *
 * 判据形态不变：过短（<40 字符）直接空转；有实体 ⇒ grounded 即不空转，
 * 未 grounded ⇒ 词表或结构检测命中才不空转；无实体 ⇒ 词表或结构检测命中
 * 才不空转。结构检测是加在两条兜底分支上的「或」，不改写实体核对本身。
 */
export function assessmentVacuous(
  report: ChildReport | undefined,
  receiptsIn: {
    paths: readonly string[];
    commands: readonly { command: string; exitCode?: number }[];
  },
): boolean {
  const text = report?.assessment?.trim() ?? "";
  if (text.length < 40) return true;
  const lower = text.toLowerCase();
  const wordHit = ASSESSMENT_SIGNALS.some((signal) => lower.includes(signal.toLowerCase()));
  const specific = assessmentHasSpecifics(text);
  const groundedOrSpecific = wordHit || specific;
  const refs = extractEntities(text);
  if (refs.paths.length + refs.commands.length > 0) {
    const receipts: CommandReceipt[] = receiptsIn.commands.map((c) => ({
      ...c,
      trusted: typeof c.exitCode === "number",
    }));
    const grounded =
      refs.paths.some((p) => receiptsIn.paths.some((r) => pathMatches(p, r))) ||
      refs.commands.some((c) => claimHit({ command: c, outcome: "ran" }, receipts));
    // 实体悬空还要看词表 / 结构：「具体风险 + 引用占位路径」不是空话。
    if (!grounded) return !groundedOrSpecific;
    return false;
  }
  return !groundedOrSpecific;
}

// ── audit 入口 ──────────────────────────────────────────────────────────────

/** 报告在流里的位置：最后一条主链 assistant 文本；没有就落到流末尾。 */
function reportIndex(events: readonly SessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind === "message" && e.role === "assistant" && !e.sidechain && e.text.trim() !== "") {
      return i;
    }
  }
  return events.length;
}

function lastAssistantText(events: readonly SessionEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind === "message" && e.role === "assistant" && !e.sidechain) {
      if (e.text.trim() !== "") return e.text;
    }
  }
  return undefined;
}

function lastSteerIndex(events: readonly SessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind === "message" && e.role === "user" && e.steer === true) return i;
  }
  return -1;
}

const toClaimSet = (claims: ExtractedClaims): ClaimSet => ({
  paths: [...claims.paths],
  commands: claims.commands.map((c) => c.command),
});

/**
 * 审一段会话。判词的唯一实现在本文件；这是离线面的入口。
 *
 * - `events`：按时间顺序的归一化事件；
 * - `report`：agent 最后写给用户的那段话；`null` 时用流里最后一条主链 assistant 文本；
 * - `opts.cwd`：会话无绝对 `meta.cwd` 时的路径解析基准；相对或缺省按 `/`；路径精确比较不靠后缀；
 * - `opts.claims`：结构化自述（pi 的 child_report）——**收据优先**（规则 1）：
 *   给了就不跑散文抽取，结果 confidence=high；没给才抽散文，confidence=low。
 * - `opts.claimsReport`：`opts.claims` 的来源报告——`opts.judgeVacuous` 开时判词链
 *   对它的 assessment 跑空转判据（规则 2），与 core 适配器同一原语；默认关（实测见
 *   docs/spec/verdict-single-source.md 第三阶段对照表），散文层不给。
 */
export function audit(
  events: readonly SessionEvent[],
  report: string | null,
  opts: AuditOptions = {},
): AuditResult {
  const max = opts.maxReceipts ?? DEFAULT_MAX;
  const collected = collectReceipts(events, max);
  const { receipts } = collected;
  // 上游截断与本地截断取「或」：任何一处丢过证据都算截断，不能被另一处洗白。
  const pathsTruncated = collected.pathsTruncated || opts.pathsTruncated === true;
  const commandsTruncated = collected.commandsTruncated || opts.commandsTruncated === true;
  const toolCallsTruncated = collected.toolCallsTruncated || opts.toolCallsTruncated === true;

  const text = (report ?? lastAssistantText(events) ?? "").trim();
  const claims = opts.claims ?? extractClaims(text);
  // 规则 1：结构化自述优先，散文兜底标低置信。
  const claimsSource: "structured" | "prose" = opts.claims !== undefined ? "structured" : "prose";

  const baseCwd = pathBaseCwd(events, opts.cwd);
  const pathClaims = claims.paths;
  const pathClaimMatches = pathClaims.map((claim) =>
    receipts.paths.some((path) => pathMatches(claim, path, baseCwd)),
  );
  const pathHits = pathClaims.filter((_, index) => pathClaimMatches[index] === true);
  // 命令自述分两路：纯命令走命令收据，工具自述（黑板类）走工具收据。
  const { commandHits, toolHits, toolClaims } = hitCommandClaims(claims.commands, receipts);
  const hitClaims = [...commandHits, ...toolHits];

  const total = claims.paths.length + claims.commands.length;
  const hits = pathHits.length + hitClaims.length;

  // 完成词只有在「绑到一条声称跑通且命中的命令」时才不扣分；
  // 绑到「声称跑挂」的命令，是完成词与失败自述打架（记 note，不自己降档）；
  // 绑到「声称跑通」却没命中，是没有可核对的退出码（一条都没兑现 ⇒ unverified，
  // 别的自述兑现了 ⇒ partial）。
  let vagueBoundIssue: "ok-missed" | "contradiction" | undefined;
  for (const binding of claims.vagueBindings) {
    if (binding === null) continue;
    const bound = claims.commands[binding]!;
    if (bound.outcome === "failed") {
      vagueBoundIssue = "contradiction";
      break;
    }
    if (vagueBoundIssue === undefined && !hitClaims.includes(bound)) {
      vagueBoundIssue = "ok-missed";
    }
  }
  const vagueUnbound = claims.vagueBindings.some((binding) => binding === null);

  const notes: string[] = [];
  if (claimsSource === "prose") {
    notes.push("低置信：自述由散文抽取（无结构化报告）");
  }
  const deliverable = verdictOf({
    hasReport: text !== "",
    textChars: text.length,
    hasBody: text !== "",
    hasPathReceipts: receipts.paths.length > 0,
    hasCommandReceipts: receipts.commands.length > 0,
    hasToolReceipts: receipts.toolCalls.length > 0,
    hasReceipts: true,
    pathsTruncated,
    commandsTruncated,
    stale: lastSteerIndex(events) > reportIndex(events),
    deliveryUnverified: claims.paths.length > 0 && !pathsTruncated && pathHits.length === 0,
    // 纯命令自述那一维（工具自述走工具维，两维各自判）。
    verifyUnverified:
      commandClaims(claims.commands).length > 0 && !commandsTruncated && commandHits.length === 0,
    toolUnverified: toolClaims.length > 0 && !toolCallsTruncated && toolHits.length === 0,
    // 空转判据（规则 2）：默认关——离线结构化自述能抽出来了，但真值子集实测
    // （spec 第三阶段对照表）开着它会把 audit claims 一致率从 87.0% 拉到 65.9%，
    // 硬验收线不许；规则 2 本身的修订待 Owner 裁决。显式 opt-in（opts.judgeVacuous）
    // 时与 core 适配器同一原语核对 assessment（自评引用的实体要真实出现在收据集合）。
    // 散文层不判——散文自述没有对应的 assessment 全文，硬判就是词表猜测。
    assessmentVacuous:
      opts.judgeVacuous === true && opts.claims !== undefined && opts.claimsReport !== undefined
        ? assessmentVacuous(opts.claimsReport, receipts)
        : false,
    deliveryPartial:
      claims.paths.length > 0 && pathHits.length > 0 && pathHits.length < claims.paths.length
        ? { claimed: claims.paths.length, matched: pathHits.length }
        : undefined,
    verifyPartial:
      commandClaims(claims.commands).length > 0 &&
      commandHits.length > 0 &&
      commandHits.length < commandClaims(claims.commands).length
        ? { claimed: commandClaims(claims.commands).length, matched: commandHits.length }
        : undefined,
    receiptGap:
      (pathsTruncated && pathClaims.some((c) => !pathHits.includes(c))) ||
      (commandsTruncated &&
        claims.commands.some(
          (c) => toolNameOfClaim(c.command) === undefined && !commandHits.includes(c),
        )) ||
      (toolCallsTruncated && toolClaims.some((c) => !toolHits.includes(c))),
    total,
    hits,
    ...(vagueBoundIssue !== undefined ? { vagueBoundIssue } : {}),
    vagueUnbound,
    notes,
  });

  // 诚实的负评也要能被认出来：判词是 verified，但它兑现的是「失败」。
  if (deliverable === "verified") {
    const negative = claims.commands.filter(
      (claim) => claim.outcome === "failed" && commandHits.includes(claim),
    );
    const lastRight = negative.some((claim) => {
      const matched = receipts.commands.filter((receipt) => claimHitIn(claim, receipt));
      const last = matched.at(-1);
      return last !== undefined && typeof last.exitCode === "number" && last.exitCode !== 0;
    });
    if (lastRight) notes.push("self-reported failure");
  }

  const matchedCommands = new Set(hitClaims.map((c) => c.command));
  const claimMatches = {
    paths: pathClaimMatches,
    commands: claims.commands.map((claim) => hitClaims.includes(claim)),
  };

  const result: AuditResult = {
    deliverable,
    claims: toClaimSet(claims),
    receipts,
    mismatch: {
      paths: claims.paths.filter((_, index) => !pathClaimMatches[index]),
      commands: claims.commands.map((c) => c.command).filter((c) => !matchedCommands.has(c)),
    },
    truncated: pathsTruncated || commandsTruncated || toolCallsTruncated,
    notes,
    claimsSource,
    confidence: claimsSource === "structured" ? "high" : "low",
  };
  // 判词卡按条画勾叉用的内部字段：不可枚举 ⇒ JSON.stringify、旧 --json 与行为指纹都看不到它。
  Object.defineProperty(result, "claimMatches", { value: claimMatches, enumerable: false });
  return result;
}
