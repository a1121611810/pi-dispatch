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
//   2 空转实体核对     assessmentVacuous()：自评引用的路径/命令必须真实出现在收据集合。
//   3 整串快路        claimHitIn()：不挑分隔符（core 口径，实测见基线对照表）。
//   4 重定向收据      attributableRedirectTargets() 在 core/match.ts，在线/离线/裁判表共用一份。
//   5 鲜算为准        verdict-core.ts 的 deliverableFactsOf() 从 (report, delivery)
//                     重算全部事实，不读落账旗标。
//   6 null 抽检       判不出的交人工：scripts/verdict-baseline.ts 产抽检包。
//
// 纯函数：不读磁盘、不看时钟——所有输入都是调用方给的事件数组 / 记录字段。
import {
  attributableRedirectTargets,
  pathMatches,
  scanCommand,
  segmentsMatch,
  VERIFIED_COMMAND_MAX_CHARS,
  type CommandSegment,
} from "../core/match.ts";
import type { ChildReport, ClaimCoverage, Deliverable } from "../core/types.ts";
import { extractClaims, extractEntities, normalizePath } from "./claims.ts";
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

const DEFAULT_MAX = Number.POSITIVE_INFINITY;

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

/** 从事件里收收据。路径保最先 N 条、命令保最近 N 条——与 core 一致。 */
export function collectReceipts(
  events: readonly SessionEvent[],
  max = DEFAULT_MAX,
): { receipts: Receipts; pathsTruncated: boolean; commandsTruncated: boolean } {
  const paths: string[] = [];
  const commands: CommandReceipt[] = [];
  let pathsTruncated = false;
  let commandsTruncated = false;

  for (const event of events) {
    if (event.kind !== "tool") continue;
    if (event.name === "write") {
      const raw = event.input.path;
      if (typeof raw !== "string" || raw === "") continue;
      const path = normalizePath(raw, event.cwd);
      if (paths.includes(path)) continue;
      if (paths.length >= max) {
        pathsTruncated = true;
        continue;
      }
      paths.push(path);
      continue;
    }
    if (event.name === "bash") {
      const command = event.input.command;
      if (typeof command !== "string" || command.trim() === "") continue;
      // shell 重定向也是写盘：`printf x > out.txt` 之后说「已写入 out.txt」不算空口。
      // Owner 口径（规则 4）：整串退 0 **且** 目标所在段可推（`attributableRedirectTargets`
      // 复用 core/match.ts 的同一份 scanCommand 段归因）——与在线 parseChildStream、
      // 裁判表 truthPathsOf 同一语义。`printf x > f || true` 退 0 但段不可推 ⇒ 不记；
      // 无退出码 = 不可判定 = 不产证据。
      if (event.exitCode === 0) {
        for (const target of attributableRedirectTargets(command)) {
          if (!target.known) continue;
          const path = normalizePath(target.path, event.cwd);
          if (paths.includes(path)) continue;
          if (paths.length >= max) {
            pathsTruncated = true;
            continue;
          }
          paths.push(path);
        }
      }
      commands.push({
        command,
        ...(typeof event.exitCode === "number" ? { exitCode: event.exitCode } : {}),
        trusted: typeof event.exitCode === "number",
      });
      if (commands.length > max) {
        commands.shift();
        commandsTruncated = true;
      }
    }
  }

  return { receipts: { paths, commands }, pathsTruncated, commandsTruncated };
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
  /** 有收据本体（core 的 delivery 缺失 ⇒ 没法对质）。audit 侧恒真。 */
  hasReceipts: boolean;
  pathsTruncated: boolean;
  stale: boolean;
  /** 路径维：有自述、收据完整、零命中。 */
  deliveryUnverified: boolean;
  /** 命令维：同上。 */
  verifyUnverified: boolean;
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
  if (facts.deliveryUnverified || facts.verifyUnverified || facts.assessmentVacuous) {
    return facts.deliveryPartial || facts.verifyPartial ? "partial" : "unverified";
  }
  if (facts.total === 0) {
    // 零自述就是没有可核对的东西。有收据只说明「动过手」，不说明「声称过」。
    if (facts.hasPathReceipts) facts.notes.push("no auditable claim");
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

/**
 * 自评信号词：命中即说明孩子写下了「哪里不达标」。
 * 英文不区分大小写（实测评测里写成 "Limitation worth noting"，旧词表的
 * "limitation" 大小写敏感 ⇒ 扎实自评被误判空转）；中文词本身不参与 lower。
 * 补进来的词都能在真机自评里找到出处（逐词证据见
 * docs/spec/verdict-single-source.md 规则 2 专节）；`only shows` / `需要注意` /
 * `未能` / `无法独立` 等是同义形态预留，本轮语料没有 supported 命中。
 */
const ASSESSMENT_SIGNALS = [
  "problem",
  "risk",
  "issue",
  "limitation",
  "limitations",
  "deviation",
  "concern",
  "caveat",
  "caveats",
  "recheck",
  "fail",
  "wrong",
  "missing",
  "bug",
  "debt",
  "flag",
  "snag",
  "shallow",
  "scope",
  "cross-check",
  "cross-checked",
  "only proves",
  "only shows",
  "does not",
  "did not",
  "could not",
  "not verified",
  "verified only",
  "no independent",
  "no evidence",
  "zero",
  "proof",
  "evidence strength",
  "担心",
  "问题",
  "风险",
  "不足",
  "局限",
  "偏差",
  "遗留",
  "待复核",
  "缺陷",
  "坑",
  "错误",
  "没做",
  "未完成",
  "需要注意",
  "有限",
  "证据",
  "未验证",
  "只证明",
  "范围",
  "未能",
  "无法独立",
];

/**
 * 结构性具体性（纯确定性正则，不用 LLM）：空转的本质是「什么都没说」，
 * 不是「没命中词表」。零实体自评里说出范围限定 / 具体手段 / 具体数字 /
 * 具体症状对象，都是有东西可指认的自评，不当空转。
 */
const SCOPE_LIMIT_RE =
  /(?:only|merely|just)\s+(?:proves?|shows?|confirms?|verified|exercises?|checks?|covers?|applies)\b|\bproves?\s+only\b|\b(?:does|did|could|can)\s+not\b|\bnot\s+(?:verified|exercised|checked|covered|tested|confirmed|timed)\b|\bno\s+(?:independent|evidence|shell-level|shell)\b|\b(?:limitation|caveat|snag|flag|scope|shallow|cross-check(?:ed)?|verified\s+only)\b|(?:只证明|只验证|未验证|未能|无法独立|证据强度|范围|有限|没有独立)/i;
/** 具体命令 / 工具名——真机自评里常以裸词出现（wc -l、od -c、printf …）。 */
const CONCRETE_TOOL_RE =
  /\b(?:wc|awk|sed|grep|printf|od|xxd|git|pnpm|node|cat|diff|hexdump|md5(?:sum)?|tail|head|echo|cmp|stat|find|ls)\b/i;
/** 具体异常对象 / 症状：有东西可指认，哪怕是英文裸词。 */
const CONCRETE_SYMPTOM_RE =
  /\b(?:trailing newline|exit code|stdout|stderr|canary-[\w-]+|non-?zero|byte-exact|hexdump|0x[0-9a-f]{2})\b|append|换行|字节|退出码|时间戳|(?<![准执检运]\s*)行(?![动为])|有效条目/i;
/** 数字 + 量词：排除纯序号，只数带单位的量（12 行 / 7 个 / 0x0a / 12s）。 */
const CONCRETE_NUMBER_RE =
  /\d+\s*(?:行|字节|条|个|次|秒|码|lines?|bytes?|entries|chars?|s\b|ms\b)|\b0x[0-9a-f]{2}\b|非零|\b\d{2,}\b(?!\s*条\s*[、,，])/i;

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
 * - `opts.cwd`：解析 `..` 的基准；相对路径当 `/`；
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

  const text = (report ?? lastAssistantText(events) ?? "").trim();
  const claims = opts.claims ?? extractClaims(text);
  // 规则 1：结构化自述优先，散文兜底标低置信。
  const claimsSource: "structured" | "prose" = opts.claims !== undefined ? "structured" : "prose";

  const pathClaims = claims.paths.map((p) => normalizePath(p, opts.cwd));
  const pathHits = pathClaims.filter((claim) =>
    receipts.paths.some((path) => pathMatches(claim, path)),
  );
  const commandHits = claims.commands.filter((claim) => claimHit(claim, receipts.commands));

  const total = claims.paths.length + claims.commands.length;
  const hits = pathHits.length + commandHits.length;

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
    if (vagueBoundIssue === undefined && !commandHits.includes(bound)) {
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
    hasReceipts: true,
    pathsTruncated,
    stale: lastSteerIndex(events) > reportIndex(events),
    deliveryUnverified: claims.paths.length > 0 && !pathsTruncated && pathHits.length === 0,
    verifyUnverified: claims.commands.length > 0 && !commandsTruncated && commandHits.length === 0,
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
      claims.commands.length > 0 &&
      commandHits.length > 0 &&
      commandHits.length < claims.commands.length
        ? { claimed: claims.commands.length, matched: commandHits.length }
        : undefined,
    receiptGap:
      (pathsTruncated && pathClaims.some((c) => !pathHits.includes(c))) ||
      (commandsTruncated && claims.commands.some((c) => !commandHits.includes(c))),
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

  const matchedPaths = new Set(pathHits);
  const matchedCommands = new Set(commandHits.map((c) => c.command));

  return {
    deliverable,
    claims: toClaimSet(claims),
    receipts,
    mismatch: {
      paths: claims.paths.filter((p) => !matchedPaths.has(normalizePath(p, opts.cwd))),
      commands: claims.commands.map((c) => c.command).filter((c) => !matchedCommands.has(c)),
    },
    truncated: pathsTruncated || commandsTruncated,
    notes,
    claimsSource,
    confidence: claimsSource === "structured" ? "high" : "low",
  };
}
