#!/usr/bin/env node
// T0 #14 / #31 定向变异门禁（按冻结候选 99371ee 的真实文件布局编写）。
//
// 候选真实布局：
//   - #14 破坏点分类纯函数仍在 scripts/breakpoints.ts 尾部（候选没有旧 T0 拆出的 breakpoint-outcome.ts）。
//   - #31 纪律规则在 scripts/discipline.ts（纯规则函数，不含 oxfmtNormalizer / readFileOrEmpty 外部 IO 适配）。
//
// 选位点方式：先整文件 `mutator --scan --no-coverage`，按 mutator/crapper 自己给出的 `[defn/<fn>]` 归属
// 筛出目标函数集合的全部位点，取其实际行号集合传 `--lines`（不硬编码行号或旧位点账）；
// 再跑 `mutator --scan --no-coverage --lines ...` 核对切片扫描与整文件筛选的位点多重集完全一致。
//
// 为什么位点账与 Total Sites 列分开：
//   mutator 在 `--lines` 下 Total 行 Sites 列仍是整文件（函数 owned sites 合计），而 Killed/Survived 只计本次选中位点。
//   本门禁以实际明细与执行包装器回执核对 countedSites = killed + survived（+timeout），强制等于切片 scan 位点数，
//   同时记录 totalRowSitesColumn（整文件列）供审计，绝不混称两者相等。
//
// 超时与失败语义：
//   mutator 的 worker 把「测试超时/挂死被 SIGKILL」与普通非零退出一样记成 KILLED（见 mutator workers.py）。
//   因此测试命令必须经本脚本的 `--test-wrapper` 跑：
//     1) 每次调用先写 start、结束写 end（带 status/fail/pass/selfTimedOut/testTimeout）到外部 JSONL；
//     2) 用 node --test-timeout 捕获单测超时（输出 failureType: testTimeoutFailure），并设更短的包装器超时兜底；
//     3) mutator 整组 SIGKILL 掉包装器时只剩 start 没有 end ⇒ unterminated > 0 ⇒ 门禁判红；
//     4) mutator 内部基线 + 每个选中位点各跑一次 ⇒ start/end 计数必须恰好等于 expectedSites + 1。

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { findMutatorExecutable } from "./check-mutations.ts";
import { scrubbedEnv } from "./test-env.ts";
import { isDirectInvocation, passedCount } from "./test.ts";

const SELF_PATH = fileURLToPath(import.meta.url);
const MIN_REASON_CHARS = 30;

export interface T0EquivalentSite {
  file: string;
  line: number;
  mutation: string;
  /** 该源码行上唯一的子串，且包含 from token；用于定位精确字节位点与防行漂移。 */
  needle: string;
  reason: string;
  /** 同一行上描述串相同但语义不同的兄弟 token：证明它会被杀（防把邻位点的杀死算到自己头上）。 */
  siblingNeedle?: string;
}

export interface T0MutationGroup {
  id: string;
  file: string;
  targetFunctions: readonly string[];
  /** 文件内明确不属于本组 #14/#31 纯逻辑范围的外部 IO / 进程适配函数（只记录，不排除其他目标外函数 silently）。 */
  excludedIoFunctions: readonly string[];
  testFiles: string[];
  minPass: number;
  minSites: number;
  equivalent: readonly T0EquivalentSite[];
}

const DISCIPLINE_EQUIVALENT: readonly T0EquivalentSite[] = [
  {
    file: "scripts/discipline.ts",
    line: 118,
    mutation: "0 -> 1",
    needle: "open < 0",
    reason:
      "open = m.index + m[0].lastIndexOf('[')：正则 \\bconst\\s+NAME\\b[^=]*=\\s*\\[ 必以字面量 [ 结尾，m.index≥0 且 lastIndexOf('[')≥5（前缀 const + 空白 ≥5），故 open≥5 恒成立，open<1 与 open<0 同为 false。",
  },
  {
    file: "scripts/discipline.ts",
    line: 118,
    mutation: "< -> <=",
    needle: "open < 0",
    reason:
      "同上：open≥5 严格大于 0，因此 open<0 与 open<=0 对全定义域恒为 false；右侧 return null 分支在任何可匹配输入上都不可达。",
  },
  {
    file: "scripts/discipline.ts",
    line: 121,
    mutation: "< -> <=",
    needle: "i < text.length",
    reason:
      "arrayLiteralSpan 循环在 i=text.length 多跑一轮时 ch=undefined：state==='code' 下所有字符比较均 false；字符串态下 ch==='\\\\' 与闭合引号比较也全 false 后 continue，随后 i++ 使 i=text.length+1 退出，不写任何字符、不提前 return，结果不变。",
  },
  {
    file: "scripts/discipline.ts",
    line: 139,
    mutation: "1 -> 0",
    needle: "i + 1",
    reason:
      "end 由 i+1 变 i 仅少包含闭合 ']' 一个字符；arrayLiteralSpan 仅两个调用方：countBreakpointEntries 在切片上匹配 /\\bfeature\\s*:/（']' 不含该键名），parseUncoverable 交 topLevelObjects 只识别 {} 与引号（忽略 '[' 与 ']'），故切片少末尾 ']' 不可观测。",
  },
  {
    file: "scripts/discipline.ts",
    line: 148,
    mutation: "1 -> 0",
    needle: "start = -1",
    reason:
      "topLevelObjects 初始 start 在首次被读取前必已被覆盖：只有 '}' 使 depth 由 1 降为 0 的分支读取 start，而要把 depth 推到 1 必先在 depth===0 处遇到 '{' 执行 start=i（i 为数组切片内索引 ≥1）。初始 -1/0 从未参与判定。",
  },
  {
    file: "scripts/discipline.ts",
    line: 148,
    mutation: "delete -",
    needle: "start = -1",
    reason:
      "delete - 把初始 -1 变 1，但由同一 depth 配对不变量：每次 depth 从 1 降到 0 之前，最近一次把 depth 从 0 推到 1 的 '{' 必已写入 start=i（i≥1），初始值 -1 与 1 均不可观测。",
  },
  {
    file: "scripts/discipline.ts",
    line: 151,
    mutation: "0 -> 1",
    needle: "i = 0",
    reason:
      "topLevelObjects 唯一调用方传入 clean.slice(span.start, span.end)，首字符 arrayBody[0] 恒为 arrayLiteralSpan 找到的 '['；topLevelObjects 在 code 态只处理单/双/反引号、'{'、'}'，完全忽略 '['，故从 i=1 起步与 i=0 处理 '[' 等价。",
  },
  {
    file: "scripts/discipline.ts",
    line: 151,
    mutation: "< -> <=",
    needle: "i < arrayBody.length",
    reason:
      "多跑 i=arrayBody.length 一轮时 ch=undefined：code 态不匹配任何分支；非 code 态中 '\\' 与三种闭合引号比较也全 false 后 continue；i 再增 1 正常终止，out、depth、state 均不变。",
  },
  {
    file: "scripts/discipline.ts",
    line: 171,
    mutation: "0 -> 1",
    needle: "start >= 0",
    reason:
      "执行到 `if (depth === 0 && ...)`（'}' 使 depth-- 后为 0）时，必有先前 depth===0 的 '{' 设置 start=i；调用方 arrayBody[0] 为 '['，故 '{' 索引 i≥1 ⇒ start≥1。因此 start>=0 与 start>=1 在此处恒同真。",
  },
  {
    file: "scripts/discipline.ts",
    line: 171,
    mutation: ">= -> >",
    needle: "start >= 0",
    reason:
      "同上：depth 由 1 降 0 时 start 必为刚配对 '{' 的索引且 i≥1（arrayBody[0] 是 '['），start 值域 ≥1，永不为 0，故 start>=0 与 start>0 在该分支值域上逐点相等。",
  },
  {
    file: "scripts/discipline.ts",
    line: 172,
    mutation: "1 -> 0",
    needle: "i + 1",
    reason:
      "slice(start, i+1) 变 slice(start, i) 只去掉末尾闭合 '}' 本身，不影响最后一个字符串收尾引号或 files 的 ']'；调用方仅用双引号字符串正则（feature/reason/guard/files 内元素）取值，均不依赖尾随 '}'。",
  },
  {
    file: "scripts/discipline.ts",
    line: 173,
    mutation: "1 -> 0",
    needle: "start = -1",
    reason:
      "闭合对象后把 start 重置为 0 或 -1 都一样：下一次 depth 降到 0 之前必须先有 depth===0 处的 '{' 重新写 start=i，且只有 depth 1→0 分支才读 start，重置值从不被后续判定消费。",
  },
  {
    file: "scripts/discipline.ts",
    line: 173,
    mutation: "delete -",
    needle: "start = -1",
    reason:
      "delete - 把重置值 -1 变 1，仍同理：start 只在下一次遇到 depth===0 的 '{' 后被 1→0 分支读取，而那时已覆盖为新的 '{' 索引，故重置为 0、1 或 -1 全不可观测。",
  },
  {
    file: "scripts/discipline.ts",
    line: 231,
    mutation: "?? -> ||",
    needle: "?? []",
    reason:
      "countBreakpointEntries 的 body.match(/\\bfeature\\s*:/g) 返回类型值域恒为 RegExpMatchArray | null：非 null 数组对象恒真值，null 在 ?? 与 || 下均取 []，随后 .length 结果完全相同。",
  },
  {
    file: "scripts/discipline.ts",
    line: 246,
    mutation: "1 -> 0",
    needle: "fm[1]",
    reason:
      "正则 /\\bfiles\\s*:\\s*\\[([\\s\\S]*?)\\]/ 的 fm[0] 比 fm[1] 多字面量前缀 'files: ['（空白可变）与末尾 ']'；这段前缀只含字母、冒号、空白与方括号，不含双引号，后续 matchAll 只抽取 \"...\" 串，结果完全一致。",
  },
  {
    file: "scripts/discipline.ts",
    line: 286,
    mutation: "?? -> ||",
    needle: "?? null",
    reason:
      "titlesCache 写入值只有 Set<string>（非空对象恒真）或 null；Map.get 额外可能返回 undefined。undefined 在 ?? null 与 || null 下都得 null，null 同样得 null，Set 在两者下都原样返回，全值域等价。",
  },
  {
    file: "scripts/discipline.ts",
    line: 316,
    mutation: "?? -> ||",
    needle: "?? []",
    reason:
      "countTestCases 的 match(/\\b(?:test|it)\\s*\\(/g) 值域为 RegExpMatchArray | null：数组恒真、null 在 ?? [] 与 || [] 下都得空数组，.length 均为 0，非空匹配长度亦不变。",
  },
  {
    file: "scripts/discipline.ts",
    line: 341,
    mutation: "?? -> ||",
    needle: "?? oxfmtNormalizer",
    reason:
      "opts.normalizer 声明类型为 Normalizer | undefined：函数引用在 JS 中恒为真值且非 nullish，undefined 同时触发 ?? 与 || 的默认分支，故两种运算符对全部合法输入等价。",
  },
  {
    file: "scripts/discipline.ts",
    line: 375,
    mutation: "> -> >=",
    needle: "> 0",
    reason:
      "exempt 所在行处于 `if (semantic)` 内且 semantic = changedSrcFiles.length > 0，故 changedSrcFiles 非空。covered 为空时：左支 >0 为 false 直接得 false；改成 >=0 后右支 every(f => [].includes(f.path)) 对非空数组逐项 false 也得 false；covered 非空时 >0 与 >=0 均真。合取结果恒等。",
  },
];

const BREAKPOINT_EQUIVALENT: readonly T0EquivalentSite[] = [
  {
    file: "scripts/breakpoints.ts",
    line: 10831,
    mutation: "> -> >=",
    needle: 'index > start && line.trimEnd() === "  ..."',
    reason:
      "targetBlockLines 的 start 行已匹配 redLineRegex（^not ok \\d+ - ...$），不可能同时满足 line.trimEnd()==='  ...'，故 findIndex 谓词在 index===start 处恒 false，index>start 与 index>=start 找出的首个命中下标完全相同。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10832,
    mutation: "> -> >=",
    needle: "end > start",
    reason:
      "end 来自带 index>start 条件的 findIndex，值域只有 -1 或严格大于 start 的整数（永不等于 start）。end=-1 时 > 与 >= 对 start≥0 均 false；end>start 时两者均 true，slice 端点不变。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10836,
    mutation: "delete ?.",
    needle: "exec(line)?.[0]",
    reason:
      'indentOf 参数 line 为字符串，正则 /^ */ 匹配任意字符串开头的零个或多个空格（空串也匹配出 ""），exec(line) 永不为 null，可选链 ?. 从不短路，删除 ?. 对任意字符串输入输出一致。',
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10836,
    mutation: "?? -> ||",
    needle: "length ?? 0",
    reason:
      "左侧 /^ */.exec(line)?.[0].length 在 exec 永不 null 的前提下恒为非负整数 number（非 nullish）：length=0 时 0??0=0 且 0||0=0，length>0 时两者都返回 length，故 ?? 与 || 在该值域等价。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10836,
    mutation: "0 -> 1",
    needle: "length ?? 0",
    siblingNeedle: "[0]",
    reason:
      "本行有两个 0：本 needle 精确指向 `?? 0` 右操作数。左侧 exec(line)[0].length 恒为 number 非 nullish，?? 右侧从不求值，0 改 1 不可观测；兄弟 `[0]` 改为 `[1]` 会取 undefined.length 抛 TypeError（siblingNeedle 实测杀死）。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10851,
    mutation: "0 -> 1",
    needle: "let i = 0",
    reason:
      "failureBlock 的 lines 来自 targetBlockLines，lines[0] 必为匹配 ^not ok \\d+ - 的标题行，不可能匹配锚定的 ^( *)error: 或 ^( *)message:；循环从 0 改 1 只是少检查这一行必被 continue 的行，out 不变。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10851,
    mutation: "< -> <=",
    needle: "i < lines.length",
    reason:
      "多跑 i=lines.length 一轮时 line=undefined：正则 .exec(undefined) 按字符串 'undefined' 匹配，锚定 ^( *)error:/message: 均不匹配，`if (!m) continue` 跳过，out 不变后循环正常结束。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10854,
    mutation: "?? -> ||",
    needle: "?? /^( *)message:",
    reason:
      "左侧 RegExp.exec 返回值域恒为 RegExpExecArray | null：匹配数组对象恒为真值，null 同时满足空值合并与 falsy 触发右支 message 正则，两者在该值域上逐点相等。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10857,
    mutation: "?? -> ||",
    needle: 'm[2] ?? ""',
    reason:
      "m[2] 来自可选捕获组，类型值域 string | undefined，其中 falsy 只有空串 '' 与 undefined；两者经 ?? '' 与 || '' 都得 ''，非空字符串在两者下均原样传入 isBlockHeader，结果等价。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10874,
    mutation: "0 -> 1",
    needle: "let i = 0",
    reason:
      "isAssertionFailure 的 lines[0] 是 ^not ok 标题行：不匹配 ^( *)stack: 会走 fields.push(line)，但它不可能匹配后续 ^\\s*code: 或 ^\\s*name: 整行锚定正则；其它行仍各自由 \\n 分隔（^ 带 m 标志按行锚定），少放标题行进 fields 不改变判定。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10874,
    mutation: "< -> <=",
    needle: "i < lines.length",
    reason:
      "多跑 i=lines.length 一轮时 line=undefined：stack 正则不匹配 'undefined'，fields.push(undefined) 后 Array.prototype.join('\\n') 将 undefined 序列化为空串，只在末尾多一个换行；code:/name: 正则以 m 模式行首/行尾锚定且末尾本有 \\s*，匹配结果不变。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 10965,
    mutation: "?? -> ||",
    needle: 'keywordAllowed && block.includes(bp.redKeyword ?? "")',
    reason:
      "bp.redKeyword 类型 string | undefined，falsy 值域仅 '' 与 undefined，经 ?? '' 与 || '' 均归一为 ''；非空字符串两者均原样保留给 block.includes，且 keywordAllowedFor 先行限制语义，故等价。",
  },
  {
    file: "scripts/breakpoints.ts",
    line: 11000,
    mutation: "?? -> ||",
    needle: "titlesCache.get(bp.test) ?? null",
    reason:
      "titlesCache 只缓存 Set<string>（对象恒真）或 null；Map.get 可返回 undefined，undefined/null 经 ?? null 与 || null 均得 null，Set 均原样保留，全值域结果一致。",
  },
];

export const T0_MUTATION_GROUPS: readonly T0MutationGroup[] = [
  {
    id: "discipline",
    file: "scripts/discipline.ts",
    targetFunctions: [
      "stripCodeComments",
      "arrayLiteralSpan",
      "topLevelObjects",
      "unescapeQuoted",
      "stringField",
      "testTitlesOf",
      "countBreakpointEntries",
      "parseUncoverable",
      "isValidUncoverable",
      "uncoveredFilesFromText",
      "uncoveredGuardProblems",
      "countTestCases",
      "sameLines",
      "checkDiscipline",
      "oxfmtNormalizer",
    ],
    excludedIoFunctions: ["readFileOrEmpty"],
    testFiles: ["test/discipline.test.ts"],
    // 候选原有 30 pass + 此前 9 条 #31 补测 + 本轮 2 条 normalizer 补测 = 41 pass。
    minPass: 41,
    minSites: 100,
    equivalent: DISCIPLINE_EQUIVALENT,
  },
  {
    id: "breakpoint-outcome",
    file: "scripts/breakpoints.ts",
    targetFunctions: [
      "tapEscaped",
      "isGreen",
      "isRed",
      "redLineRegex",
      "escapeRe",
      "targetBlockLines",
      "indentOf",
      "isBlockHeader",
      "failureBlock",
      "isAssertionFailure",
      "keywordAllowedFor",
      "classifyBreakpointOutcome",
      "breakpointSpecProblems",
    ],
    excludedIoFunctions: ["countOf", "runOne", "check", "main"],
    testFiles: ["test/test-runner.test.ts"],
    minPass: 27,
    minSites: 40,
    equivalent: BREAKPOINT_EQUIVALENT,
  },
];

export interface ScanSite {
  file: string;
  line: number;
  mutation: string;
  defn: string;
}

export function parseFunctionScan(output: string): ScanSite[] {
  const sites: ScanSite[] = [];
  const re = /^(?: {2}|\* )(\S+):(\d+)\s+(.+?)\s{2}\[defn\/([^\]]+)\]\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    sites.push({
      file: m[1]!,
      line: Number(m[2]),
      mutation: m[3]!.trim(),
      defn: m[4]!,
    });
  }
  const header = /^Scan: (\d+) mutation sites in (\S+)\s*$/gm.exec(output);
  if (header && Number(header[1]) !== sites.length) {
    throw new Error(`scan 头部位点 ${header[1]} 与实际位点行 ${sites.length} 不一致`);
  }
  return sites;
}

export function selectTargetSites(all: readonly ScanSite[], group: T0MutationGroup): ScanSite[] {
  const fns = new Set(group.targetFunctions);
  return all.filter((s) => s.file === group.file && fns.has(s.defn));
}

function siteKey(s: { file: string; line: number; mutation: string; defn?: string }): string {
  return `${s.file}\u0000${s.line}\u0000${s.mutation}${s.defn !== undefined ? `\u0000${s.defn}` : ""}`;
}

export function sameSiteMultiset(a: readonly ScanSite[], b: readonly ScanSite[]): boolean {
  const count = (xs: readonly ScanSite[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(siteKey(x), (m.get(siteKey(x)) ?? 0) + 1);
    return m;
  };
  const ma = count(a);
  const mb = count(b);
  if (ma.size !== mb.size) return false;
  for (const [k, v] of ma) if (mb.get(k) !== v) return false;
  return true;
}

export interface T0RunParsed {
  totalRowKilled: number;
  totalRowSurvived: number;
  totalRowUncovered: number;
  totalRowSites: number;
  killedLines: number;
  survivors: Array<{ file: string; line: number; mutation: string }>;
  timeoutLines: number;
  uncoveredLines: number;
}

export function parseT0RunOutput(output: string): T0RunParsed {
  const totals = [...output.matchAll(/^Total\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/gm)];
  if (totals.length !== 1) {
    throw new Error(`mutator Total 行应恰好 1 条，实得 ${totals.length}`);
  }
  const t = totals[0]!;
  const parsed: T0RunParsed = {
    totalRowKilled: Number(t[1]),
    totalRowSurvived: Number(t[2]),
    totalRowUncovered: Number(t[3]),
    totalRowSites: Number(t[4]),
    killedLines: 0,
    survivors: [],
    timeoutLines: 0,
    uncoveredLines: 0,
  };
  const re = /^(KILLED|SURVIVED|TIMEOUT|UNCOVERED)\s+(\S+):(\d+)\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    const kind = m[1];
    if (kind === "KILLED") parsed.killedLines++;
    else if (kind === "SURVIVED")
      parsed.survivors.push({
        file: m[2]!,
        line: Number(m[3]),
        mutation: m[4]!.trim(),
      });
    else if (kind === "TIMEOUT") parsed.timeoutLines++;
    else parsed.uncoveredLines++;
  }
  return parsed;
}

export interface WrapperAudit {
  starts: number;
  ends: number;
  unterminated: number;
  selfTimeouts: number;
  testTimeouts: number;
  baselineOk: boolean;
  firstPass: number;
  firstFail: number;
}

export function auditWrapperLog(
  text: string,
  opts: { expectFirstBaseline?: boolean; minPass?: number } = {},
): WrapperAudit {
  const starts = new Map<string, { startedAt: number }>();
  const ends = new Map<string, Record<string, unknown>>();
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const r = JSON.parse(line) as Record<string, unknown>;
      if (r.type === "start" && typeof r.id === "string")
        starts.set(r.id, { startedAt: Number(r.startedAt) });
      else if (r.type === "end" && typeof r.id === "string") ends.set(r.id, r);
      else malformed++;
    } catch {
      malformed++;
    }
  }
  let unterminated = malformed;
  for (const id of starts.keys()) if (!ends.has(id)) unterminated++;
  for (const id of ends.keys()) if (!starts.has(id)) unterminated++;
  let selfTimeouts = 0;
  let testTimeouts = 0;
  for (const e of ends.values()) {
    if (e.selfTimedOut === true) selfTimeouts++;
    if (e.testTimeout === true) testTimeouts++;
  }
  const firstId = [...starts.entries()].sort((a, b) => a[1].startedAt - b[1].startedAt)[0]?.[0];
  const first = firstId !== undefined ? ends.get(firstId) : undefined;
  const firstPass = first && typeof first.pass === "number" ? first.pass : 0;
  const firstFail = first && typeof first.fail === "number" ? first.fail : 0;
  const baselineOk =
    !opts.expectFirstBaseline ||
    (first !== undefined &&
      first.status === 0 &&
      firstFail === 0 &&
      first.selfTimedOut === false &&
      first.testTimeout === false &&
      firstPass >= (opts.minPass ?? 1));
  return {
    starts: starts.size,
    ends: ends.size,
    unterminated,
    selfTimeouts,
    testTimeouts,
    baselineOk,
    firstPass,
    firstFail,
  };
}

export function mutationParts(mutation: string): { from: string; to: string } {
  if (mutation.startsWith("delete ")) return { from: mutation.slice("delete ".length), to: "" };
  const idx = mutation.indexOf(" -> ");
  if (idx < 0) throw new Error(`无法解析变异描述：${mutation}`);
  return { from: mutation.slice(0, idx), to: mutation.slice(idx + 4) };
}

export interface T0MutationEvalInput {
  exitCode: number | null;
  parsed: T0RunParsed;
  expectedSites: number;
  equivalent: readonly T0EquivalentSite[];
  readSourceLine: (file: string, line: number) => string | undefined;
  wrapper: WrapperAudit;
}

export interface T0MutationEvalResult {
  ok: boolean;
  problems: string[];
  unregistered: Array<{ file: string; line: number; mutation: string }>;
  unusedEquivalent: T0EquivalentSite[];
  countedSites: number;
}

/** 逐位点精确等价集 + 账平 + scan/执行计数相等 + 超时/未覆盖 0 + 包装器执行回执核对。 */
export function evaluateT0MutationRun(input: T0MutationEvalInput): T0MutationEvalResult {
  const { parsed, wrapper, equivalent, expectedSites, exitCode } = input;
  const problems: string[] = [];
  const survived = parsed.survivors.length;
  const countedSites = parsed.killedLines + survived + parsed.timeoutLines;

  if (exitCode !== 0 && exitCode !== 3)
    problems.push(`mutator 退出码 ${exitCode} 非法（仅 0 或 3）`);
  else if ((exitCode === 3) !== survived > 0) {
    problems.push(
      `mutator 退出码 ${exitCode} 与幸存数 ${survived} 语义矛盾（有幸存须 3、全杀须 0）`,
    );
  }
  if (expectedSites <= 0 || countedSites <= 0) {
    problems.push(`选中位点总数必须 > 0：expected=${expectedSites} counted=${countedSites}`);
  }
  if (countedSites !== expectedSites) {
    problems.push(
      `执行位点账不平：killed(${parsed.killedLines}) + survived(${survived}) + timeoutLines(${parsed.timeoutLines}) = ${countedSites}，切片 scan=${expectedSites}`,
    );
  }
  if (parsed.totalRowKilled !== parsed.killedLines || parsed.totalRowSurvived !== survived) {
    problems.push(
      `Total 行计数与明细不符：Total(K=${parsed.totalRowKilled},S=${parsed.totalRowSurvived}) vs 明细(K=${parsed.killedLines},S=${survived})（疑历史结转或漏跑）`,
    );
  }
  const timeoutTotal =
    parsed.timeoutLines + wrapper.selfTimeouts + wrapper.testTimeouts + wrapper.unterminated;
  if (timeoutTotal !== 0) {
    problems.push(
      `timeout 必须为 0：mutatorTimeout=${parsed.timeoutLines} wrapperSelf=${wrapper.selfTimeouts} testTimeout=${wrapper.testTimeouts} unterminated=${wrapper.unterminated}`,
    );
  }
  if (parsed.uncoveredLines !== 0 || parsed.totalRowUncovered !== 0) {
    problems.push(
      `uncovered 必须为 0：明细=${parsed.uncoveredLines} Total列=${parsed.totalRowUncovered}`,
    );
  }
  const expectedRuns = expectedSites + 1; // mutator 内部基线 1 次 + 每个选中位点各 1 次
  if (
    wrapper.starts !== expectedRuns ||
    wrapper.ends !== expectedRuns ||
    wrapper.unterminated !== 0
  ) {
    problems.push(
      `测试进程执行计数不符：start=${wrapper.starts} end=${wrapper.ends} 预期各 ${expectedRuns}（基线1 + 位点${expectedSites}），未闭合=${wrapper.unterminated}`,
    );
  }
  if (!wrapper.baselineOk) {
    problems.push(
      `mutator 内部基线未达标：pass=${wrapper.firstPass} fail=${wrapper.firstFail}（包装器首跑须 exit 0 且 pass≥下界）`,
    );
  }

  const keyOf = (s: { file: string; line: number; mutation: string }) =>
    `${s.file}\u0000${s.line}\u0000${s.mutation}`;
  const eqKeys = new Map<string, T0EquivalentSite>();
  equivalent.forEach((eq, i) => {
    const k = keyOf(eq);
    if (eq.reason.trim().length < MIN_REASON_CHARS) {
      problems.push(`等价第 ${i + 1} 条理由过短（<${MIN_REASON_CHARS} 字）：${k}`);
    }
    if (eqKeys.has(k)) problems.push(`等价键重复登记：${eq.file}:${eq.line} ${eq.mutation}`);
    eqKeys.set(k, eq);
    const srcLine = input.readSourceLine(eq.file, eq.line);
    if (srcLine === undefined || srcLine.trim() === "") {
      problems.push(`等价源码行不存在：${eq.file}:${eq.line}`);
    } else {
      const parts = mutationParts(eq.mutation);
      if (
        eq.needle.trim() === "" ||
        srcLine.split(eq.needle).length - 1 !== 1 ||
        !eq.needle.includes(parts.from)
      ) {
        problems.push(
          `等价 needle 在源码行不唯一或不包含 from：${eq.file}:${eq.line} ${eq.needle}`,
        );
      }
    }
  });

  const survivorKeys = new Set<string>();
  const unregistered: T0MutationEvalResult["unregistered"] = [];
  for (const s of parsed.survivors) {
    const k = keyOf(s);
    survivorKeys.add(k);
    if (!eqKeys.has(k)) unregistered.push(s);
  }
  const unusedEquivalent = equivalent.filter((eq) => !survivorKeys.has(keyOf(eq)));
  if (unregistered.length > 0) problems.push(`未登记幸存 ${unregistered.length} 条`);
  if (unusedEquivalent.length > 0)
    problems.push(
      `陈旧/未命中等价条目 ${unusedEquivalent.length} 条（本轮已被杀掉或不在选中范围）`,
    );

  return { ok: problems.length === 0, problems, unregistered, unusedEquivalent, countedSites };
}

/** 解析 LCOV 中目标文件的 DA 行命中与 FNDA 函数调用次数（合并同名 SF 段，取累加）。 */
export function parseLcovForFile(
  text: string,
  targetFile: string,
): { da: Map<number, number>; fnda: Map<string, number> } {
  const norm = (p: string) => p.replaceAll("\\", "/").replace(/^\.\//, "");
  const da = new Map<number, number>();
  const fnda = new Map<string, number>();
  let current: string | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("SF:")) current = norm(line.slice(3).trim());
    else if (line === "end_of_record") current = undefined;
    else if (
      current &&
      (current === norm(targetFile) || current.endsWith(`/${norm(targetFile)}`))
    ) {
      if (line.startsWith("DA:")) {
        const [n, h] = line.slice(3).split(",");
        da.set(Number(n), (da.get(Number(n)) ?? 0) + Number(h));
      } else if (line.startsWith("FNDA:")) {
        const rest = line.slice(5);
        const comma = rest.indexOf(",");
        if (comma > 0) {
          const hits = Number(rest.slice(0, comma));
          const name = rest.slice(comma + 1).trim();
          fnda.set(name, (fnda.get(name) ?? 0) + hits);
        }
      }
    }
  }
  return { da, fnda };
}

function summaryCount(output: string, word: string): number {
  const m = new RegExp(`(?:#|ℹ)\\s*${word} (\\d+)`).exec(output);
  return m ? Number(m[1]) : 0;
}

/** 测试命令包装器 CLI：写 start/end 回执、透传 node --test-timeout 并保留子进程真实退出码。 */
export function runTestWrapperCli(argv: string[]): number {
  let logPath = "";
  let timeoutMs = 45_000;
  let testTimeoutMs = 30_000;
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--log" && argv[i + 1]) logPath = argv[++i]!;
    else if (a === "--timeout-ms" && argv[i + 1]) timeoutMs = Number(argv[++i]);
    else if (a === "--test-timeout-ms" && argv[i + 1]) testTimeoutMs = Number(argv[++i]);
    else if (a === "--") {
      i++;
      break;
    } else {
      console.error(`test-wrapper 不认识的参数：${a}`);
      return 2;
    }
  }
  const testFiles = argv.slice(i);
  if (!logPath || testFiles.length === 0 || !(timeoutMs > 0) || !(testTimeoutMs > 0)) {
    console.error("test-wrapper 需要 --log、正数超时与至少一个测试文件");
    return 2;
  }
  mkdirSync(dirname(logPath), { recursive: true });
  const id = randomUUID();
  const startedAt = Date.now();
  appendFileSync(
    logPath,
    JSON.stringify({ type: "start", id, startedAt, cwd: process.cwd(), testFiles }) + "\n",
  );
  const child = spawnSync(
    process.execPath,
    ["scripts/test.ts", `--test-timeout=${testTimeoutMs}`, ...testFiles],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 128 * 1024 * 1024,
      env: scrubbedEnv({ ...process.env }),
    },
  );
  const durationMs = Date.now() - startedAt;
  const stdout = child.stdout || "";
  const stderr = child.stderr || "";
  const combined = `${stdout}\n${stderr}`;
  const errCode = (child.error as (Error & { code?: string }) | undefined)?.code;
  const selfTimedOut =
    errCode === "ETIMEDOUT" || (child.signal === "SIGKILL" && durationMs >= timeoutMs * 0.9);
  const testTimeout =
    /testTimeoutFailure|test timed out after/i.test(combined) ||
    summaryCount(combined, "cancelled") > 0;
  appendFileSync(
    logPath,
    JSON.stringify({
      type: "end",
      id,
      status: child.status,
      signal: child.signal,
      durationMs,
      selfTimedOut,
      testTimeout,
      pass: passedCount(combined) ?? 0,
      fail: summaryCount(combined, "fail"),
      cancelled: summaryCount(combined, "cancelled"),
    }) + "\n",
  );
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  return child.status ?? 1;
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function testCommandFor(group: T0MutationGroup, wrapperLog: string): string {
  const files = group.testFiles.map(shellQuote).join(" ");
  return `${shellQuote(process.execPath)} ${shellQuote(SELF_PATH)} --test-wrapper --log ${shellQuote(wrapperLog)} --timeout-ms 45000 --test-timeout-ms 30000 -- ${files}`;
}

export interface T0GateDeps {
  spawn?: typeof spawnSync;
  cwd?: string;
  pathEnv?: string;
  homeDir?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  groups?: readonly T0MutationGroup[];
}

export interface GroupRunSummary {
  id: string;
  file: string;
  targetFunctions: readonly string[];
  excludedIoFunctions: readonly string[];
  testFiles: string[];
  selectedSiteLines: number[];
  selectedSiteCount: number;
  wholeFileScanSites: number;
  wholeFileSitesColumn: number;
  baselinePass: number;
  coveragePass: number;
  coveredSelectedSites: number;
  uncoveredSelectedSites: Array<{ line: number; mutation: string }>;
  functionHits: Record<string, number>;
  countedSites: number;
  killed: number;
  survived: number;
  registeredEquivalentSurvivors: number;
  unregisteredSurvivors: number;
  unusedEquivalent: number;
  timeout: number;
  uncovered: number;
  wrapper: WrapperAudit;
  mutatorExitCode: number | null;
  ok: boolean;
  problems: string[];
  unregisteredDetail: Array<{ file: string; line: number; mutation: string }>;
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 保证 mutator 不读到上一轮 .metrics 结转，跑完恢复原状态且不留下目录。 */
function withCleanMetrics<T>(root: string, fn: () => T): T {
  const metrics = join(root, ".metrics");
  let backupDir: string | undefined;
  if (existsSync(metrics)) {
    backupDir = tempDir("t0-metrics-backup-");
    renameSync(metrics, join(backupDir, ".metrics"));
  }
  try {
    return fn();
  } finally {
    rmSync(metrics, { recursive: true, force: true });
    if (backupDir) {
      renameSync(join(backupDir, ".metrics"), metrics);
      rmSync(backupDir, { recursive: true, force: true });
    }
  }
}

/** 真机自检：区分正常断言失败、测试超时与“被 mutator 当 KILLED 的测试超时”。 */
export function runT0SelfCheck(deps: T0GateDeps = {}): {
  ok: boolean;
  problems: string[];
  dir: string;
} {
  const runSpawn = deps.spawn ?? spawnSync;
  const outDir = mkdtempSync(join(tmpdir(), "t0-gate-selfcheck-"));
  const problems: string[] = [];
  const writeFixture = (name: string, body: string) => {
    const p = join(outDir, name);
    writeFileSync(p, body);
    return p;
  };
  const passFile = writeFixture(
    "pass.test.mjs",
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => assert.equal(1, 1));\n',
  );
  const failFile = writeFixture(
    "fail.test.mjs",
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("bad", () => assert.equal(1, 2));\n',
  );
  const hangFile = writeFixture(
    "hang.test.mjs",
    'import { test } from "node:test";\ntest("hang", async () => { await new Promise(() => {}); });\n',
  );

  const runOne = (file: string, testTimeoutMs: number, tag: string) => {
    const log = join(outDir, `${tag}.jsonl`);
    const r = runSpawn(
      process.execPath,
      [
        SELF_PATH,
        "--test-wrapper",
        "--log",
        log,
        "--timeout-ms",
        "8000",
        "--test-timeout-ms",
        String(testTimeoutMs),
        "--",
        file,
      ],
      {
        cwd: deps.cwd || process.cwd(),
        encoding: "utf8",
        timeout: 20_000,
        env: scrubbedEnv({ ...process.env, TMPDIR: getDarwinTmp() }),
      },
    );
    const audit = auditWrapperLog(readFileSync(log, "utf8"), {
      expectFirstBaseline: false,
    });
    return { status: r.status, audit };
  };

  try {
    const pass = runOne(passFile, 5000, "pass");
    if (pass.status !== 0 || pass.audit.firstPass !== 1 || pass.audit.firstFail !== 0)
      problems.push(`自检正对照失败：${JSON.stringify(pass)}`);

    const fail = runOne(failFile, 5000, "fail");
    if (
      fail.status === 0 ||
      fail.audit.firstFail < 1 ||
      fail.audit.selfTimeouts !== 0 ||
      fail.audit.testTimeouts !== 0
    )
      problems.push(
        `自检断言失败语义不对（应非0且普通 fail、非 timeout）：${JSON.stringify(fail)}`,
      );

    const hang = runOne(hangFile, 200, "hang");
    if (hang.status === 0 || hang.audit.testTimeouts + hang.audit.selfTimeouts < 1)
      problems.push(`自检超时未被识别为 timeout：${JSON.stringify(hang)}`);

    // 关键假绿回归：把上面 hang 包装器回执喂给纯判定（假设 mutator 把它显示成 KILLED/exit 0），必须判红。
    const fakeOkParsed: T0RunParsed = {
      totalRowKilled: 2,
      totalRowSurvived: 0,
      totalRowUncovered: 0,
      totalRowSites: 2,
      killedLines: 2,
      survivors: [],
      timeoutLines: 0,
      uncoveredLines: 0,
    };
    const disguised = evaluateT0MutationRun({
      exitCode: 0,
      parsed: fakeOkParsed,
      expectedSites: 2,
      equivalent: [],
      readSourceLine: () => "x",
      wrapper: {
        ...hang.audit,
        starts: 3,
        ends: 3,
        unterminated: 0,
        baselineOk: true,
      },
    });
    if (disguised.ok || !disguised.problems.some((p) => p.includes("timeout"))) {
      problems.push("自检失败：mutator 把测试超时记成 KILLED 时门禁未识别 timeout");
    }
  } finally {
    if (problems.length === 0) rmSync(outDir, { recursive: true, force: true });
  }
  return { ok: problems.length === 0, problems, dir: outDir };
}

function getDarwinTmp(): string {
  return process.env.TMPDIR || tmpdir();
}

/** 用真实 Node --test LCOV 覆盖率核对：选中的每个位点所在源码行均被执行、每个目标函数均被调用。 */
function runCoverageCheck(
  group: T0MutationGroup,
  selected: readonly ScanSite[],
  logDir: string,
  runSpawn: typeof spawnSync,
  cwd: string,
): {
  pass: number;
  coveredSelected: number;
  uncovered: Array<{ line: number; mutation: string }>;
  functionHits: Record<string, number>;
  error?: string;
} {
  const lcovPath = join(logDir, `group-${group.id}.lcov`);
  const tapPath = join(logDir, `group-${group.id}.tap`);
  rmSync(lcovPath, { force: true });
  rmSync(tapPath, { force: true });
  const r = runSpawn(
    process.execPath,
    [
      "--test",
      "--experimental-test-coverage",
      "--test-reporter=lcov",
      `--test-reporter-destination=${lcovPath}`,
      "--test-reporter=tap",
      `--test-reporter-destination=${tapPath}`,
      ...group.testFiles,
    ],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: scrubbedEnv({ ...process.env, TMPDIR: getDarwinTmp() }),
    },
  );
  if (r.status !== 0 || !existsSync(lcovPath) || !existsSync(tapPath)) {
    return {
      pass: 0,
      coveredSelected: 0,
      uncovered: selected.map((s) => ({ line: s.line, mutation: s.mutation })),
      functionHits: {},
      error: `coverage 测试命令退出码 ${r.status}`,
    };
  }
  const tapText = readFileSync(tapPath, "utf8");
  const pass = passedCount(tapText) ?? 0;
  const { da, fnda } = parseLcovForFile(readFileSync(lcovPath, "utf8"), group.file);
  const uncovered = selected
    .filter((s) => (da.get(s.line) ?? 0) <= 0)
    .map((s) => ({ line: s.line, mutation: s.mutation }));
  const functionHits: Record<string, number> = {};
  for (const fn of group.targetFunctions) functionHits[fn] = fnda.get(fn) ?? 0;
  return {
    pass,
    coveredSelected: selected.length - uncovered.length,
    uncovered,
    functionHits,
  };
}

function runOneGroup(
  group: T0MutationGroup,
  ctx: {
    cwd: string;
    logDir: string;
    mutatorBin: string;
    runSpawn: typeof spawnSync;
    out: (s: string) => void;
    err: (s: string) => void;
  },
): GroupRunSummary {
  const { cwd, logDir, mutatorBin, runSpawn, out, err } = ctx;
  const baseSummary: GroupRunSummary = {
    id: group.id,
    file: group.file,
    targetFunctions: group.targetFunctions,
    excludedIoFunctions: group.excludedIoFunctions,
    testFiles: group.testFiles,
    selectedSiteLines: [],
    selectedSiteCount: 0,
    wholeFileScanSites: 0,
    wholeFileSitesColumn: 0,
    baselinePass: 0,
    coveragePass: 0,
    coveredSelectedSites: 0,
    uncoveredSelectedSites: [],
    functionHits: {},
    countedSites: 0,
    killed: 0,
    survived: 0,
    registeredEquivalentSurvivors: 0,
    unregisteredSurvivors: 0,
    unusedEquivalent: 0,
    timeout: 0,
    uncovered: 0,
    wrapper: {
      starts: 0,
      ends: 0,
      unterminated: 0,
      selfTimeouts: 0,
      testTimeouts: 0,
      baselineOk: false,
      firstPass: 0,
      firstFail: 0,
    },
    mutatorExitCode: null,
    ok: false,
    problems: [],
    unregisteredDetail: [],
  };
  const failFast = (msg: string): GroupRunSummary => {
    err(`[${group.id}] ${msg}`);
    return { ...baseSummary, problems: [msg] };
  };

  const sourceText = readFileSync(join(cwd, group.file), "utf8");
  const srcLines = sourceText.split("\n");
  for (const fn of group.targetFunctions) {
    if (!new RegExp(`(?:\\bfunction\\s+${fn}\\s*\\(|\\bconst\\s+${fn}\\b)`).test(sourceText)) {
      return failFast(`目标函数在候选文件中不存在：${group.file}#${fn}`);
    }
  }
  for (const f of group.testFiles) {
    if (!existsSync(join(cwd, f))) return failFast(`测试文件不存在：${f}`);
  }

  out(`\n=== T0 组 ${group.id}（${group.file}，目标函数 ${group.targetFunctions.length} 个） ===`);

  // 闸 1：独立基线 + 真 LCOV 覆盖（覆盖与基线 pass 必须一致且全部选中位点行覆盖）
  const baseWrapLog = join(logDir, `group-${group.id}-gate-baseline.jsonl`);
  rmSync(baseWrapLog, { force: true });
  const baseRun = runSpawn(
    process.execPath,
    [
      SELF_PATH,
      "--test-wrapper",
      "--log",
      baseWrapLog,
      "--timeout-ms",
      "45000",
      "--test-timeout-ms",
      "30000",
      "--",
      ...group.testFiles,
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: scrubbedEnv({ ...process.env, TMPDIR: getDarwinTmp() }),
    },
  );
  writeFileSync(
    join(logDir, `group-${group.id}-gate-baseline.log`),
    `${baseRun.stdout}\n${baseRun.stderr}`,
  );
  const baseAudit = auditWrapperLog(readFileSync(baseWrapLog, "utf8"), {
    expectFirstBaseline: true,
    minPass: group.minPass,
  });
  if (baseRun.status !== 0 || !baseAudit.baselineOk) {
    return failFast(
      `基线包装器失败：status=${baseRun.status} pass=${baseAudit.firstPass} fail=${baseAudit.firstFail}`,
    );
  }
  const baselinePass = baseAudit.firstPass;

  // 闸 2：整文件真实 scan → 按目标函数筛选 → --lines scan 多重集核对
  const fullScan = runSpawn(mutatorBin, ["--scan", "--no-coverage", "--root", cwd, group.file], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: scrubbedEnv({ ...process.env }),
  });
  writeFileSync(join(logDir, `group-${group.id}-full-scan.log`), fullScan.stdout || "");
  if (fullScan.status !== 0) return failFast(`整文件 --scan 退出码 ${fullScan.status}`);
  let allSites: ScanSite[];
  try {
    allSites = parseFunctionScan(fullScan.stdout || "");
  } catch (e) {
    return failFast(`scan 解析失败：${(e as Error).message}`);
  }
  const selected = selectTargetSites(allSites, group);
  baseSummary.wholeFileScanSites = allSites.filter((s) => s.file === group.file).length;
  baseSummary.selectedSiteLines = [...new Set(selected.map((s) => s.line))].sort((a, b) => a - b);
  baseSummary.selectedSiteCount = selected.length;
  if (selected.length < group.minSites || selected.length === 0) {
    return failFast(`选中位点数 ${selected.length} 低于下界 ${group.minSites}`);
  }
  // 每个文件行只属于一个函数；用 --lines 传精确函数行集合，再用 scan 多重集等式证明无越界选中。
  const linesArg = baseSummary.selectedSiteLines.join(",");
  const sliceScan = runSpawn(
    mutatorBin,
    ["--scan", "--no-coverage", "--root", cwd, "--lines", linesArg, group.file],
    { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: scrubbedEnv({ ...process.env }) },
  );
  writeFileSync(join(logDir, `group-${group.id}-slice-scan.log`), sliceScan.stdout || "");
  if (sliceScan.status !== 0) return failFast(`切片 --scan 退出码 ${sliceScan.status}`);
  const sliceSites = parseFunctionScan(sliceScan.stdout || "");
  if (!sameSiteMultiset(selected, sliceSites)) {
    return failFast(
      `--lines 切片 scan 多重集(${sliceSites.length})与目标函数筛选(${selected.length})不一致`,
    );
  }

  const covFull = runCoverageCheck(group, selected, logDir, runSpawn, cwd);
  baseSummary.coveragePass = covFull.pass;
  baseSummary.coveredSelectedSites = covFull.coveredSelected;
  baseSummary.uncoveredSelectedSites = covFull.uncovered;
  baseSummary.functionHits = covFull.functionHits;
  baseSummary.baselinePass = baselinePass;
  if (covFull.error || covFull.pass !== baselinePass) {
    return failFast(
      `覆盖基线不一致或失败：${covFull.error || `covPass=${covFull.pass} baseline=${baselinePass}`}`,
    );
  }
  if (covFull.uncovered.length > 0) {
    return failFast(
      `选中位点真实未覆盖 ${covFull.uncovered.length} 个：${JSON.stringify(covFull.uncovered.slice(0, 10))}`,
    );
  }
  const zeroHitFns = group.targetFunctions.filter((fn) => (covFull.functionHits[fn] ?? 0) <= 0);
  if (zeroHitFns.length > 0) {
    return failFast(`目标函数未被所选测试执行（FNDA=0）：${zeroHitFns.join(", ")}`);
  }
  out(
    `闸 1/2 通过：基线 pass=${baselinePass}，LCOV 选中位点覆盖 ${covFull.coveredSelected}/${selected.length}，目标函数 FNDA 全 >0；切片 scan=${selected.length}（整文件 scan ${baseSummary.wholeFileScanSites}）`,
  );

  // 闸 3：干净 .metrics 下整切片实跑（经超时感知包装器）
  const mutLog = join(logDir, `group-${group.id}-run.log`);
  let runRes: ReturnType<typeof spawnSync> | undefined;
  withCleanMetrics(cwd, () => {
    runRes = runSpawn(
      mutatorBin,
      [
        "--no-coverage",
        "--mutate-all",
        "--timeout-factor",
        "50",
        "--max-workers",
        "6",
        "--root",
        cwd,
        "--lines",
        linesArg,
        group.file,
        "--test-command",
        testCommandFor(group, join(logDir, `group-${group.id}-wrapper.jsonl`)),
      ],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 45 * 60 * 1000,
        killSignal: "SIGKILL",
        env: scrubbedEnv({ ...process.env, TMPDIR: getDarwinTmp() }),
      },
    );
  });
  const r = runRes!;
  writeFileSync(mutLog, `${r.stdout || ""}\n--- STDERR ---\n${r.stderr || ""}`);
  let parsed: T0RunParsed;
  try {
    parsed = parseT0RunOutput(`${r.stdout || ""}\n${r.stderr || ""}`);
  } catch (e) {
    return {
      ...baseSummary,
      mutatorExitCode: r.status,
      problems: [`run 输出解析失败：${(e as Error).message}`],
    };
  }
  const wrapperLogPath = join(logDir, `group-${group.id}-wrapper.jsonl`);
  const wrapper = auditWrapperLog(readFileSync(wrapperLogPath, "utf8"), {
    expectFirstBaseline: true,
    minPass: group.minPass,
  });
  const verdict = evaluateT0MutationRun({
    exitCode: r.status,
    parsed,
    expectedSites: selected.length,
    equivalent: group.equivalent,
    readSourceLine: (f, ln) => srcLines[ln - 1],
    wrapper,
  });
  const timeout =
    parsed.timeoutLines + wrapper.selfTimeouts + wrapper.testTimeouts + wrapper.unterminated;
  baseSummary.wholeFileSitesColumn = parsed.totalRowSites;
  baseSummary.countedSites = verdict.countedSites;
  baseSummary.killed = parsed.killedLines;
  baseSummary.survived = parsed.survivors.length;
  baseSummary.registeredEquivalentSurvivors = parsed.survivors.length - verdict.unregistered.length;
  baseSummary.unregisteredSurvivors = verdict.unregistered.length;
  baseSummary.unusedEquivalent = verdict.unusedEquivalent.length;
  baseSummary.timeout = timeout;
  baseSummary.uncovered = parsed.uncoveredLines + parsed.totalRowUncovered;
  baseSummary.wrapper = wrapper;
  baseSummary.mutatorExitCode = r.status;
  baseSummary.problems = verdict.problems;
  baseSummary.unregisteredDetail = verdict.unregistered;
  baseSummary.ok = verdict.ok;

  const ledger = `sites(counted)=${verdict.countedSites} = killed(${parsed.killedLines}) + survived(${parsed.survivors.length}) [scan=${selected.length}, TotalSitesColumn=${parsed.totalRowSites}] / 未登记幸存=${verdict.unregistered.length} / 白名单命中=${parsed.survivors.length - verdict.unregistered.length} / timeout=${timeout} / uncovered=${baseSummary.uncovered}`;
  out(
    `${verdict.ok ? "✅" : "❌"} [${group.id}] ${ledger}；mutator 原始 exit=${r.status}，门禁组判定=${verdict.ok ? 0 : 1}`,
  );
  for (const p of verdict.problems) err(`  判红：${p}`);
  return baseSummary;
}

export interface EquivalentProofRecord {
  file: string;
  line: number;
  mutation: string;
  needle: string;
  exitCode: number | null;
  pass: number;
  fail: number;
  durationMs: number;
  sibling?: { needle: string; exitCode: number | null; pass: number; fail: number };
  ok: boolean;
}

/** 在独立临时副本中对每条等价项做字节精确替换并真跑测试，证明不是 0 跑/漏跑/兄弟位点混淆。 */
export function runByteExactEquivalenceProofs(
  groups: readonly T0MutationGroup[],
  deps: { cwd?: string; runSpawn?: typeof spawnSync } = {},
): { ok: boolean; records: EquivalentProofRecord[]; error?: string } {
  const cwd = deps.cwd || process.cwd();
  const runSpawn = deps.runSpawn || spawnSync;
  const records: EquivalentProofRecord[] = [];
  for (const group of groups) {
    const tmp = mkdtempSync(join(tmpdir(), "t0-byte-proof-"));
    try {
      for (const entry of ["package.json", "tsconfig.json"]) {
        if (existsSync(join(cwd, entry))) cpSync(join(cwd, entry), join(tmp, entry));
      }
      for (const dir of ["scripts", "test", "src", "prompts"]) {
        if (existsSync(join(cwd, dir))) cpSync(join(cwd, dir), join(tmp, dir), { recursive: true });
      }
      if (existsSync(join(cwd, "node_modules"))) {
        symlinkSync(join(cwd, "node_modules"), join(tmp, "node_modules"), "dir");
      }
      const targetPath = join(tmp, group.file);
      const original = readFileSync(targetPath, "utf8");
      const runTests = () => {
        const start = Date.now();
        const r = runSpawn(process.execPath, ["scripts/test.ts", ...group.testFiles], {
          cwd: tmp,
          encoding: "utf8",
          timeout: 90_000,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024 * 1024,
          env: scrubbedEnv({ ...process.env, TMPDIR: getDarwinTmp() }),
        });
        const combined = `${r.stdout || ""}\n${r.stderr || ""}`;
        return {
          status: r.status,
          pass: passedCount(combined) ?? 0,
          fail: summaryCount(combined, "fail"),
          durationMs: Date.now() - start,
        };
      };

      // 该临时副本先验基线（未改动源码）pass 数
      writeFileSync(targetPath, original);
      const base = runTests();
      if (base.status !== 0 || base.pass < group.minPass) {
        return {
          ok: false,
          records,
          error: `${group.id} 字节证明临时副本基线失败：${JSON.stringify(base)}`,
        };
      }

      const applyNeedle = (lineNo: number, needle: string, mut: string) => {
        const lines = original.split("\n");
        const line = lines[lineNo - 1]!;
        if (line.split(needle).length - 1 !== 1)
          throw new Error(`needle 不唯一：${lineNo} ${needle}`);
        const { from, to } = mutationParts(mut);
        const posInNeedle = needle.indexOf(from);
        if (posInNeedle < 0) throw new Error(`needle 不含 from：${needle} ${from}`);
        const start = line.indexOf(needle) + posInNeedle;
        lines[lineNo - 1] = line.slice(0, start) + to + line.slice(start + from.length);
        writeFileSync(targetPath, lines.join("\n"));
      };

      for (const eq of group.equivalent) {
        applyNeedle(eq.line, eq.needle, eq.mutation);
        const main = runTests();
        writeFileSync(targetPath, original);
        let sibling: EquivalentProofRecord["sibling"];
        let siblingOk = true;
        if (eq.siblingNeedle) {
          applyNeedle(eq.line, eq.siblingNeedle, eq.mutation);
          const sib = runTests();
          writeFileSync(targetPath, original);
          sibling = {
            needle: eq.siblingNeedle,
            exitCode: sib.status,
            pass: sib.pass,
            fail: sib.fail,
          };
          siblingOk = sib.status !== 0 && sib.fail > 0 && sib.pass < base.pass;
        }
        const ok = main.status === 0 && main.pass === base.pass && main.fail === 0 && siblingOk;
        records.push({
          file: eq.file,
          line: eq.line,
          mutation: eq.mutation,
          needle: eq.needle,
          exitCode: main.status,
          pass: main.pass,
          fail: main.fail,
          durationMs: main.durationMs,
          ...(sibling ? { sibling } : {}),
          ok,
        });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return { ok: records.every((r) => r.ok) && records.length > 0, records };
}

export function runT0MutationGate(argv: string[], deps: T0GateDeps = {}): number {
  const out = deps.out || ((s: string) => console.log(s));
  const err = deps.err || ((s: string) => console.error(s));
  const runSpawn = deps.spawn || spawnSync;
  const allGroups = deps.groups || T0_MUTATION_GROUPS;
  const cwd = deps.cwd || process.cwd();

  let onlyGroup: string | undefined;
  let logDir: string | undefined;
  let mode: "gate" | "self-check-only" | "prove-equivalents" = "gate";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === "--group" && next && allGroups.some((g) => g.id === next)) {
      onlyGroup = next;
      i++;
    } else if (a === "--log-dir" && next) {
      logDir = resolve(next);
      i++;
    } else if (a === "--self-check-only") {
      mode = "self-check-only";
    } else if (a === "--prove-equivalents") {
      mode = "prove-equivalents";
    } else {
      err(`t0-mutation-gate: 不认识的参数：${argv.slice(i).join(" ")}`);
      return 2;
    }
  }

  const groups = allGroups.filter((g) => onlyGroup === undefined || g.id === onlyGroup);
  const finalLogDir = logDir || mkdtempSync(join(tmpdir(), "t0-mutation-gate-"));
  mkdirSync(finalLogDir, { recursive: true });
  out(`日志目录：${finalLogDir}`);

  if (mode === "self-check-only") {
    const sc = runT0SelfCheck({ cwd, spawn: runSpawn });
    const summary = { ok: sc.ok, problems: sc.problems, dir: sc.dir };
    writeFileSync(join(finalLogDir, "self-check.json"), JSON.stringify(summary, null, 2) + "\n");
    out(`门禁自检：${sc.ok ? "通过" : "失败"} ${JSON.stringify(summary)}`);
    for (const p of sc.problems) err(p);
    return sc.ok ? 0 : 1;
  }

  const pathEnv = deps.pathEnv !== undefined ? deps.pathEnv : process.env.PATH || "";
  const homeDir = deps.homeDir !== undefined ? deps.homeDir : homedir();
  const checkExec = (p: string): boolean => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const mutatorBin = findMutatorExecutable(pathEnv, homeDir, checkExec);
  if (!mutatorBin) {
    err("t0-mutation-gate: 找不到 mutator 可执行文件");
    return 1;
  }

  if (mode === "prove-equivalents") {
    const proof = runByteExactEquivalenceProofs(groups, { cwd, runSpawn });
    writeFileSync(
      join(finalLogDir, "equivalence-proof.json"),
      JSON.stringify({ ok: proof.ok, error: proof.error, records: proof.records }, null, 2) + "\n",
    );
    out(
      `字节精确定位等价证明：${proof.records.filter((r) => r.ok).length}/${proof.records.length} 通过（ok=${proof.ok}）`,
    );
    for (const badRecord of proof.records.filter((item) => !item.ok)) {
      err(
        `等价实证失败：${badRecord.file}:${badRecord.line} ${badRecord.mutation} ${JSON.stringify(badRecord)}`,
      );
    }
    if (proof.error) err(proof.error);
    return proof.ok ? 0 : 1;
  }

  // 门禁模式默认先跑真机自检（超时 vs 普通断言失败 + 超时伪装 KILLED 判红）。
  const selfCheck = runT0SelfCheck({ cwd, spawn: runSpawn });
  writeFileSync(join(finalLogDir, "self-check.json"), JSON.stringify(selfCheck, null, 2) + "\n");
  if (!selfCheck.ok) {
    for (const p of selfCheck.problems) err(`自检判红：${p}`);
    return 1;
  }
  out(
    "闸 0 通过：真机失败语义自检（pass / assertion fail / test timeout / 超时伪装 KILLED）全符合",
  );

  const summaries: GroupRunSummary[] = [];
  for (const g of groups) {
    summaries.push(runOneGroup(g, { cwd, logDir: finalLogDir, mutatorBin, runSpawn, out, err }));
  }
  const ok =
    summaries.every((s) => s.ok) && summaries.length === groups.length && groups.length > 0;
  const summaryFile = join(finalLogDir, "t0-mutation-summary.json");
  writeFileSync(
    summaryFile,
    JSON.stringify(
      {
        ok,
        cwd,
        groups: summaries,
        totals: {
          selectedSites: summaries.reduce((n, s) => n + s.selectedSiteCount, 0),
          countedSites: summaries.reduce((n, s) => n + s.countedSites, 0),
          killed: summaries.reduce((n, s) => n + s.killed, 0),
          survived: summaries.reduce((n, s) => n + s.survived, 0),
          unregisteredSurvivors: summaries.reduce((n, s) => n + s.unregisteredSurvivors, 0),
          timeout: summaries.reduce((n, s) => n + s.timeout, 0),
          uncovered: summaries.reduce((n, s) => n + s.uncovered, 0),
        },
      },
      null,
      2,
    ) + "\n",
  );
  out(`T0 总判定：${ok ? "PASS" : "FAIL"}（汇总 ${summaryFile}）`);
  return ok ? 0 : 1;
}

if (isDirectInvocation(process.argv[1], SELF_PATH)) {
  if (process.argv[2] === "--test-wrapper") {
    process.exitCode = runTestWrapperCli(process.argv.slice(3));
  } else {
    process.exitCode = runT0MutationGate(process.argv.slice(2));
  }
}
