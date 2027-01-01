// 统一机读等价主表（纯数据、零运行时依赖，避免循环 import）：T0 两组 32 条 + M-ENTRY-1 共 33 条，全部去 line。
// 每条带 anchor（全文件唯一行首上下文块）定位当前行号，proof 声明可执行证明类型。

export interface T0EquivalentSite {
  id?: string;
  file: string;
  mutation: string;
  /** 从目标行行首开始的最短上下文文本块（全文件唯一、行首对齐）：运行时解析当前行号，不存行号、不怕上方插行。 */
  anchor: string;
  /** 锚点行内唯一的子串，且包含 from token；用于在该行做精确字节替换。 */
  needle: string;
  reason: string;
  /** 可执行证明类型标记：每条登记必须提供（默认单测做字节级逆还原重算，真测试进程字节证明按需/抽样跑）。 */
  proof?: { kind: "byte-exact" };
  /** 同一行上描述串相同但语义不同的兄弟 token：证明它会被杀（防把邻位点的杀死算到自己头上）。 */
  siblingNeedle?: string;
}

export const T0_DISCIPLINE_EQUIVALENT: readonly T0EquivalentSite[] = [
  {
    file: "scripts/discipline.ts",
    anchor: "  if (open < 0) return null;",
    mutation: "0 -> 1",
    needle: "open < 0",
    proof: { kind: "byte-exact" },
    reason:
      "open = m.index + m[0].lastIndexOf('[')：正则 \\bconst\\s+NAME\\b[^=]*=\\s*\\[ 必以字面量 [ 结尾，m.index≥0 且 lastIndexOf('[')≥5（前缀 const + 空白 ≥5），故 open≥5 恒成立，open<1 与 open<0 同为 false。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "  if (open < 0) return null;",
    mutation: "< -> <=",
    needle: "open < 0",
    proof: { kind: "byte-exact" },
    reason:
      "同上：open≥5 严格大于 0，因此 open<0 与 open<=0 对全定义域恒为 false；右侧 return null 分支在任何可匹配输入上都不可达。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "  for (let i = open; i < text.length; i++) {",
    mutation: "< -> <=",
    needle: "i < text.length",
    proof: { kind: "byte-exact" },
    reason:
      "arrayLiteralSpan 循环在 i=text.length 多跑一轮时 ch=undefined：state==='code' 下所有字符比较均 false；字符串态下 ch==='\\\\' 与闭合引号比较也全 false 后 continue，随后 i++ 使 i=text.length+1 退出，不写任何字符、不提前 return，结果不变。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "      if (depth === 0) return { start: open, end: i + 1 };",
    mutation: "1 -> 0",
    needle: "i + 1",
    proof: { kind: "byte-exact" },
    reason:
      "end 由 i+1 变 i 仅少包含闭合 ']' 一个字符；arrayLiteralSpan 仅两个调用方：countBreakpointEntries 在切片上匹配 /\\bfeature\\s*:/（']' 不含该键名），parseUncoverable 交 topLevelObjects 只识别 {} 与引号（忽略 '[' 与 ']'），故切片少末尾 ']' 不可观测。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "  let start = -1;",
    mutation: "1 -> 0",
    needle: "start = -1",
    proof: { kind: "byte-exact" },
    reason:
      "topLevelObjects 初始 start 在首次被读取前必已被覆盖：只有 '}' 使 depth 由 1 降为 0 的分支读取 start，而要把 depth 推到 1 必先在 depth===0 处遇到 '{' 执行 start=i（i 为数组切片内索引 ≥1）。初始 -1/0 从未参与判定。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "  let start = -1;",
    mutation: "delete -",
    needle: "start = -1",
    proof: { kind: "byte-exact" },
    reason:
      "delete - 把初始 -1 变 1，但由同一 depth 配对不变量：每次 depth 从 1 降到 0 之前，最近一次把 depth 从 0 推到 1 的 '{' 必已写入 start=i（i≥1），初始值 -1 与 1 均不可观测。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "  for (let i = 0; i < arrayBody.length; i++) {",
    mutation: "0 -> 1",
    needle: "i = 0",
    proof: { kind: "byte-exact" },
    reason:
      "topLevelObjects 唯一调用方传入 clean.slice(span.start, span.end)，首字符 arrayBody[0] 恒为 arrayLiteralSpan 找到的 '['；topLevelObjects 在 code 态只处理单/双/反引号、'{'、'}'，完全忽略 '['，故从 i=1 起步与 i=0 处理 '[' 等价。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "  for (let i = 0; i < arrayBody.length; i++) {",
    mutation: "< -> <=",
    needle: "i < arrayBody.length",
    proof: { kind: "byte-exact" },
    reason:
      "多跑 i=arrayBody.length 一轮时 ch=undefined：code 态不匹配任何分支；非 code 态中 '\\' 与三种闭合引号比较也全 false 后 continue；i 再增 1 正常终止，out、depth、state 均不变。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "      if (depth === 0 && start >= 0) {",
    mutation: "0 -> 1",
    needle: "start >= 0",
    proof: { kind: "byte-exact" },
    reason:
      "执行到 `if (depth === 0 && ...)`（'}' 使 depth-- 后为 0）时，必有先前 depth===0 的 '{' 设置 start=i；调用方 arrayBody[0] 为 '['，故 '{' 索引 i≥1 ⇒ start≥1。因此 start>=0 与 start>=1 在此处恒同真。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "      if (depth === 0 && start >= 0) {",
    mutation: ">= -> >",
    needle: "start >= 0",
    proof: { kind: "byte-exact" },
    reason:
      "同上：depth 由 1 降 0 时 start 必为刚配对 '{' 的索引且 i≥1（arrayBody[0] 是 '['），start 值域 ≥1，永不为 0，故 start>=0 与 start>0 在该分支值域上逐点相等。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "        out.push(arrayBody.slice(start, i + 1));",
    mutation: "1 -> 0",
    needle: "i + 1",
    proof: { kind: "byte-exact" },
    reason:
      "slice(start, i+1) 变 slice(start, i) 只去掉末尾闭合 '}' 本身，不影响最后一个字符串收尾引号或 files 的 ']'；调用方仅用双引号字符串正则（feature/reason/guard/files 内元素）取值，均不依赖尾随 '}'。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "        start = -1;",
    mutation: "1 -> 0",
    needle: "start = -1",
    proof: { kind: "byte-exact" },
    reason:
      "闭合对象后把 start 重置为 0 或 -1 都一样：下一次 depth 降到 0 之前必须先有 depth===0 处的 '{' 重新写 start=i，且只有 depth 1→0 分支才读 start，重置值从不被后续判定消费。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "        start = -1;",
    mutation: "delete -",
    needle: "start = -1",
    proof: { kind: "byte-exact" },
    reason:
      "delete - 把重置值 -1 变 1，仍同理：start 只在下一次遇到 depth===0 的 '{' 后被 1→0 分支读取，而那时已覆盖为新的 '{' 索引，故重置为 0、1 或 -1 全不可观测。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "  return (body.match(/\\bfeature\\s*:/g) ?? []).length;",
    mutation: "?? -> ||",
    needle: "?? []",
    proof: { kind: "byte-exact" },
    reason:
      "countBreakpointEntries 的 body.match(/\\bfeature\\s*:/g) 返回类型值域恒为 RegExpMatchArray | null：非 null 数组对象恒真值，null 在 ?? 与 || 下均取 []，随后 .length 结果完全相同。",
  },
  {
    file: "scripts/discipline.ts",
    anchor:
      '      ? [...fm[1]!.matchAll(/"((?:[^"\\\\]|\\\\.)*)"/g)].map((m) => unescapeQuoted(m[1]!))',
    mutation: "1 -> 0",
    needle: "fm[1]",
    proof: { kind: "byte-exact" },
    reason:
      "正则 /\\bfiles\\s*:\\s*\\[([\\s\\S]*?)\\]/ 的 fm[0] 比 fm[1] 多字面量前缀 'files: ['（空白可变）与末尾 ']'；这段前缀只含字母、冒号、空白与方括号，不含双引号，后续 matchAll 只抽取 \"...\" 串，结果完全一致。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "    return titlesCache.get(file) ?? null;",
    mutation: "?? -> ||",
    needle: "?? null",
    proof: { kind: "byte-exact" },
    reason:
      "titlesCache 写入值只有 Set<string>（非空对象恒真）或 null；Map.get 额外可能返回 undefined。undefined 在 ?? null 与 || null 下都得 null，null 同样得 null，Set 在两者下都原样返回，全值域等价。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "  return (countText.match(/\\b(?:test|it)\\s*\\(/g) ?? []).length;",
    mutation: "?? -> ||",
    needle: "?? []",
    proof: { kind: "byte-exact" },
    reason:
      "countTestCases 的 match(/\\b(?:test|it)\\s*\\(/g) 值域为 RegExpMatchArray | null：数组恒真、null 在 ?? [] 与 || [] 下都得空数组，.length 均为 0，非空匹配长度亦不变。",
  },
  {
    file: "scripts/discipline.ts",
    anchor: "  const normalize = opts.normalizer ?? oxfmtNormalizer;",
    mutation: "?? -> ||",
    needle: "?? oxfmtNormalizer",
    proof: { kind: "byte-exact" },
    reason:
      "opts.normalizer 声明类型为 Normalizer | undefined：函数引用在 JS 中恒为真值且非 nullish，undefined 同时触发 ?? 与 || 的默认分支，故两种运算符对全部合法输入等价。",
  },
  {
    file: "scripts/discipline.ts",
    anchor:
      "    const exempt = covered.length > 0 && changedSrcFiles.every((f) => covered.includes(f.path));",
    mutation: "> -> >=",
    needle: "> 0",
    proof: { kind: "byte-exact" },
    reason:
      "exempt 所在行处于 `if (semantic)` 内且 semantic = changedSrcFiles.length > 0，故 changedSrcFiles 非空。covered 为空时：左支 >0 为 false 直接得 false；改成 >=0 后右支 every(f => [].includes(f.path)) 对非空数组逐项 false 也得 false；covered 非空时 >0 与 >=0 均真。合取结果恒等。",
  },
];

export const T0_BREAKPOINT_EQUIVALENT: readonly T0EquivalentSite[] = [
  {
    file: "scripts/breakpoints.ts",
    anchor:
      '  const end = lines.findIndex((line, index) => index > start && line.trimEnd() === "  ...");',
    mutation: "> -> >=",
    needle: 'index > start && line.trimEnd() === "  ..."',
    proof: { kind: "byte-exact" },
    reason:
      "targetBlockLines 的 start 行已匹配 redLineRegex（^not ok \\d+ - ...$），不可能同时满足 line.trimEnd()==='  ...'，故 findIndex 谓词在 index===start 处恒 false，index>start 与 index>=start 找出的首个命中下标完全相同。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor: "  return lines.slice(start, end > start ? end : lines.length);",
    mutation: "> -> >=",
    needle: "end > start",
    proof: { kind: "byte-exact" },
    reason:
      "end 来自带 index>start 条件的 findIndex，值域只有 -1 或严格大于 start 的整数（永不等于 start）。end=-1 时 > 与 >= 对 start≥0 均 false；end>start 时两者均 true，slice 端点不变。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor: "  return /^ */.exec(line)?.[0].length ?? 0;",
    mutation: "delete ?.",
    needle: "exec(line)?.[0]",
    proof: { kind: "byte-exact" },
    reason:
      'indentOf 参数 line 为字符串，正则 /^ */ 匹配任意字符串开头的零个或多个空格（空串也匹配出 ""），exec(line) 永不为 null，可选链 ?. 从不短路，删除 ?. 对任意字符串输入输出一致。',
  },
  {
    file: "scripts/breakpoints.ts",
    anchor: "  return /^ */.exec(line)?.[0].length ?? 0;",
    mutation: "?? -> ||",
    needle: "length ?? 0",
    proof: { kind: "byte-exact" },
    reason:
      "左侧 /^ */.exec(line)?.[0].length 在 exec 永不 null 的前提下恒为非负整数 number（非 nullish）：length=0 时 0??0=0 且 0||0=0，length>0 时两者都返回 length，故 ?? 与 || 在该值域等价。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor: "  return /^ */.exec(line)?.[0].length ?? 0;",
    mutation: "0 -> 1",
    needle: "length ?? 0",
    siblingNeedle: "[0]",
    proof: { kind: "byte-exact" },
    reason:
      "本行有两个 0：本 needle 精确指向 `?? 0` 右操作数。左侧 exec(line)[0].length 恒为 number 非 nullish，?? 右侧从不求值，0 改 1 不可观测；兄弟 `[0]` 改为 `[1]` 会取 undefined.length 抛 TypeError（siblingNeedle 实测杀死）。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor:
      "  for (let i = 0; i < lines.length; i++) {\n    const line = lines[i]!;\n    const m =",
    mutation: "0 -> 1",
    needle: "let i = 0",
    proof: { kind: "byte-exact" },
    reason:
      "failureBlock 的 lines 来自 targetBlockLines，lines[0] 必为匹配 ^not ok \\d+ - 的标题行，不可能匹配锚定的 ^( *)error: 或 ^( *)message:；循环从 0 改 1 只是少检查这一行必被 continue 的行，out 不变。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor:
      "  for (let i = 0; i < lines.length; i++) {\n    const line = lines[i]!;\n    const m =",
    mutation: "< -> <=",
    needle: "i < lines.length",
    proof: { kind: "byte-exact" },
    reason:
      "多跑 i=lines.length 一轮时 line=undefined：正则 .exec(undefined) 按字符串 'undefined' 匹配，锚定 ^( *)error:/message: 均不匹配，`if (!m) continue` 跳过，out 不变后循环正常结束。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor:
      "      /^( *)error:(?:[ \\t]+(.*))?$/.exec(line) ?? /^( *)message:(?:[ \\t]+(.*))?$/.exec(line);",
    mutation: "?? -> ||",
    needle: "?? /^( *)message:",
    proof: { kind: "byte-exact" },
    reason:
      "左侧 RegExp.exec 返回值域恒为 RegExpExecArray | null：匹配数组对象恒为真值，null 同时满足空值合并与 falsy 触发右支 message 正则，两者在该值域上逐点相等。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor: '    if (isBlockHeader(m[2] ?? "")) {',
    mutation: "?? -> ||",
    needle: 'm[2] ?? ""',
    proof: { kind: "byte-exact" },
    reason:
      "m[2] 来自可选捕获组，类型值域 string | undefined，其中 falsy 只有空串 '' 与 undefined；两者经 ?? '' 与 || '' 都得 ''，非空字符串在两者下均原样传入 isBlockHeader，结果等价。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor:
      "  for (let i = 0; i < lines.length; i++) {\n    const line = lines[i]!;\n    const sm = /^( *)stack:/.exec(line);",
    mutation: "0 -> 1",
    needle: "let i = 0",
    proof: { kind: "byte-exact" },
    reason:
      "isAssertionFailure 的 lines[0] 是 ^not ok 标题行：不匹配 ^( *)stack: 会走 fields.push(line)，但它不可能匹配后续 ^\\s*code: 或 ^\\s*name: 整行锚定正则；其它行仍各自由 \\n 分隔（^ 带 m 标志按行锚定），少放标题行进 fields 不改变判定。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor:
      "  for (let i = 0; i < lines.length; i++) {\n    const line = lines[i]!;\n    const sm = /^( *)stack:/.exec(line);",
    mutation: "< -> <=",
    needle: "i < lines.length",
    proof: { kind: "byte-exact" },
    reason:
      "多跑 i=lines.length 一轮时 line=undefined：stack 正则不匹配 'undefined'，fields.push(undefined) 后 Array.prototype.join('\\n') 将 undefined 序列化为空串，只在末尾多一个换行；code:/name: 正则以 m 模式行首/行尾锚定且末尾本有 \\s*，匹配结果不变。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor: '    const keywordHit = keywordAllowed && block.includes(bp.redKeyword ?? "");',
    mutation: "?? -> ||",
    needle: 'keywordAllowed && block.includes(bp.redKeyword ?? "")',
    proof: { kind: "byte-exact" },
    reason:
      "bp.redKeyword 类型 string | undefined，falsy 值域仅 '' 与 undefined，经 ?? '' 与 || '' 均归一为 ''；非空字符串两者均原样保留给 block.includes，且 keywordAllowedFor 先行限制语义，故等价。",
  },
  {
    file: "scripts/breakpoints.ts",
    anchor: "    const titles = titlesCache.get(bp.test) ?? null;",
    mutation: "?? -> ||",
    needle: "titlesCache.get(bp.test) ?? null",
    proof: { kind: "byte-exact" },
    reason:
      "titlesCache 只缓存 Set<string>（对象恒真）或 null；Map.get 可返回 undefined，undefined/null 经 ?? null 与 || null 均得 null，Set 均原样保留，全值域结果一致。",
  },
];

export const DISCOVER_SESSION_EQUIVALENT: readonly T0EquivalentSite[] = [
  {
    id: "M-ENTRY-1",
    file: "src/bin/discover-session.ts",
    mutation: "?? -> ||",
    anchor: '  const base = segments[segments.length - 1] ?? "";',
    proof: { kind: "byte-exact" },
    needle: '?? ""',
    reason:
      'segments 来自 relativePath.split("/")，split 按字符串分隔符至少返回一个元素，左值恒为 string 非 null/undefined，?? 永不取右支；|| 在左值为空串时取右支恰好也是空串，两分支结果恒等（docs/audit-mutation.md M-ENTRY-1）。',
  },
];

export const ALL_EQUIVALENT_SITES: readonly T0EquivalentSite[] = [
  ...T0_DISCIPLINE_EQUIVALENT,
  ...T0_BREAKPOINT_EQUIVALENT,
  ...DISCOVER_SESSION_EQUIVALENT,
];

/** 兼容旧 A/B 组审计消费者的 { id, file, match } 视图，从上方唯一数据源派生。 */
export const EQUIVALENT_MUTANTS: Array<{ id: string; file: string; match: string }> =
  DISCOVER_SESSION_EQUIVALENT.map((e) => ({ id: e.id ?? "", file: e.file, match: e.mutation }));
