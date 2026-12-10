// 空转判据（规则 2）的**词表与结构正则**——单独一份，判据本体在 src/audit/verdict.ts。
//
// 为什么单独一份：判据本体（判词链里的一步）要留在一处，词表是它的数据——
// 数据可以长、可以扩，判据逻辑不动（扩词只改这一个文件）。
//
// 词表与正则的来源与逐词证据见 docs/spec/verdict-single-source.md 规则 2 专节；
// 补进来的每个词都能在真机自评里找到出处（supported 样本）。
// 纯数据：没有逻辑、没有 IO，改这里不改变任何行为（判定仍看 verdict.ts）。

/**
 * 自评信号词：命中即说明孩子写下了「哪里不达标」。
 * 英文不区分大小写（实测评测里写成 "Limitation worth noting"，旧词表的
 * "limitation" 大小写敏感 ⇒ 扎实自评被误判空转）；中文词本身不参与 lower。
 * 补进来的词都能在真机自评里找到出处（逐词证据见
 * docs/spec/verdict-single-source.md 规则 2 专节）；`only shows` / `需要注意` /
 * `未能` / `无法独立` 等是同义形态预留，本轮语料没有 supported 命中。
 */
export const ASSESSMENT_SIGNALS = [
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
export const SCOPE_LIMIT_RE =
  /(?:only|merely|just)\s+(?:proves?|shows?|confirms?|verified|exercises?|checks?|covers?|applies)\b|\bproves?\s+only\b|\b(?:does|did|could|can)\s+not\b|\bnot\s+(?:verified|exercised|checked|covered|tested|confirmed|timed)\b|\bno\s+(?:independent|evidence|shell-level|shell)\b|\b(?:limitation|caveat|snag|flag|scope|shallow|cross-check(?:ed)?|verified\s+only)\b|(?:只证明|只验证|未验证|未能|无法独立|证据强度|范围|有限|没有独立)/i;
/** 具体命令 / 工具名——真机自评里常以裸词出现（wc -l、od -c、printf …）。 */
export const CONCRETE_TOOL_RE =
  /\b(?:wc|awk|sed|grep|printf|od|xxd|git|pnpm|node|cat|diff|hexdump|md5(?:sum)?|tail|head|echo|cmp|stat|find|ls)\b/i;
/** 具体异常对象 / 症状：有东西可指认，哪怕是英文裸词。 */
export const CONCRETE_SYMPTOM_RE =
  /\b(?:trailing newline|exit code|stdout|stderr|canary-[\w-]+|non-?zero|byte-exact|hexdump|0x[0-9a-f]{2})\b|append|换行|字节|退出码|时间戳|(?<![准执检运]\s*)行(?![动为])|有效条目/i;
/** 数字 + 量词：排除纯序号，只数带单位的量（12 行 / 7 个 / 0x0a / 12s）。 */
export const CONCRETE_NUMBER_RE =
  /\d+\s*(?:行|字节|条|个|次|秒|码|lines?|bytes?|entries|chars?|s\b|ms\b)|\b0x[0-9a-f]{2}\b|非零|\b\d{2,}\b(?!\s*条\s*[、,，])/i;
