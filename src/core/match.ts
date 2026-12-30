// 命令/路径匹配原语：判词链唯一的匹配口径。
// 之前在 core/child.ts（在线链）与 audit/verdict.ts（离线链）各存一份——
// 两份各自演化出整串快路、段级归因、重定向解析的差异（基线实测：一致率仅 44.9%，
// 大头就在匹配与收据口径）。判词合并的第一刀：匹配只许有这一个实现处，
// core 与 audit 都从这里取。
//
// 自述侧命令被报告上限截断时带 … 尾巴（见 normalizeReport 的 VERIFIED_COMMAND_MAX_CHARS）：
// 截断自述按前缀认观测，但要防 `verified:[{command:"…"}]` 命中任意观测的洗白。

import { posix } from "node:path";

/** 自述命令的报告上限：超过这个长度会被截断并打 … 尾巴。 */
export const VERIFIED_COMMAND_MAX_CHARS = 200;

/**
 * 交付核对：自述的路径和收据里的路径是不是同一个文件。
 * 给了绝对 cwd 时两边都按 cwd resolve 后精确相等（离线审计恒走此分支）；
 * 未给 cwd 的两参旧调用保留分隔符对齐后缀口径，供在线兼容调用方使用。
 */
export function pathMatches(claim: string, path: string, cwd?: string): boolean {
  if (typeof cwd === "string" && posix.isAbsolute(cwd)) {
    const clean = (value: string): string => value.trim().replaceAll("\\", "/");
    return posix.resolve(cwd, clean(claim)) === posix.resolve(cwd, clean(path));
  }
  return claim === path || path.endsWith(`/${claim}`) || claim.endsWith(`/${path}`);
}

/**
 * 一条切出来的命令段。
 * `known` ＝ 整条命令成功时，这一段的成功能否被推出来：
 * 只有和末尾用 `&&` 串起来的那些段才算（`a && b` 成功 ⇒ a、b 都成功）；
 * 一旦中间隔了 `;` `|` `||` `&` 或换行，前面那些段的成败就被掩掉了。
 */
export interface CommandSegment {
  tokens: string[];
  /** 成败可信（退出码能代表这一段）。 */
  known: boolean;
  /**
   * 这一段的失败可推：整条退出码非零时，能断定「就是这一段失败了」。
   * `known` 回答「它跑通了吗」，`failed` 回答「是它挂的吗」——两个问题不一样：
   * `a && b` 退 1 时两边都不 known 也不可推（不知谁挂），`a ; b` 退 1 时 b 可推。
   */
  failed: boolean;
  /** 这一段在原命令串里的原文（含引号与重定向符；用于把重定向目标归到段）。 */
  raw?: string;
}

/**
 * 扫一遍命令串，切成段并标出每段「整条成功时能否推出它成功」。引号和反斜杠按 shell 的意思处理：
 * 引号内的分隔符不切、`\"` 不是闭合引号（否则 `echo "x\" && pnpm test"` 会被切出
 * 一段干净的 pnpm test）。`&` 紧邻 `>` 是重定向（2>&1 / &>log），不算控制符。
 *
 * 信任按 shell 的优先级建树后**自顶向下**传播——`|` 最高，`&&`/`||` 同级左结合，
 * `;`/`&`/未加引号换行最低：
 *   And(l,r)           ⇒ 两边都可推（`a && b` 成功 ⇒ a、b 都成功）
 *   Or(l,r)            ⇒ 两边都不可推（`a || b` 成功只说明「至少一边」，另一条可能根本没跑）
 *   Seq(l,r)/Pipe(l,r) ⇒ 只有右边可推；左边的成败被整条退出码掩掉
 * 父节点不可推时，整棵子树一律不可推。观测侧不按换行切——heredoc 正文留在 cat 段里，
 * 段首对不上声称命令。
 */
export function scanCommand(command: string, splitNewlines: boolean): CommandSegment[] {
  type Sep = "and" | "or" | "seq" | "pipe";
  type Node = { leaf: number } | { op: Sep; l: Node; r: Node };
  const stages: string[][] = [];
  const raws: string[] = [];
  const seps: Sep[] = [];
  let quote: string | null = null;
  const hasHeredoc = command.includes("<<");
  let current = "";
  let stageStart = 0;

  const takeTokens = (): string[] => {
    const tokens = current.trim().replaceAll(/\s+/g, " ").split(" ").filter(Boolean);
    // 环境变量前缀（FOO=1 cmd）不是命令本体：声称 `pnpm test` 不该被 `FOO=1` 挡住。
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) tokens.shift();
    current = "";
    return tokens;
  };
  const closeStage = (end: number): void => {
    const tokens = takeTokens();
    if (tokens.length > 0) {
      stages.push(tokens);
      raws.push(command.slice(stageStart, end));
    }
    stageStart = end;
  };
  // 分隔符只在「上一段已经闭合」时记账：`a && ` 的尾巴不产生空段。
  const pushSep = (sep: Sep, at: number): void => {
    closeStage(at);
    if (stages.length > 0 && seps.length === stages.length - 1) seps.push(sep);
    stageStart = at + 1;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && i + 1 < command.length) {
        current += command[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[++i]!;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1];
    if (ch === "\n" || ch === "\r") {
      // 未加引号的换行就是命令分隔符：整条退出码只反映最后一行，
      // 所以它前面的命令成败一律不可信（和 `;` 同罪）。
      // 例外：heredoc 的正文里有换行，那不是命令——把正文留在 cat 那一段里
      // （段首是 cat，声称的命令自然对不上），整条按「掩码」处理。
      if (splitNewlines || !hasHeredoc) pushSep("seq", i);
      else current += " ";
      continue;
    }
    if (ch === "&" && next === "&") {
      pushSep("and", i);
      stageStart = i + 2;
      i++;
      continue;
    }
    if (ch === "&") {
      const prev = command[i - 1];
      if (prev === ">" || next === ">") {
        current += ch;
        continue;
      }
      pushSep("seq", i);
      continue;
    }
    if (ch === "|" && next === "|") {
      pushSep("or", i);
      stageStart = i + 2;
      i++;
      continue;
    }
    if (ch === "|") {
      pushSep("pipe", i);
      continue;
    }
    if (ch === ";") {
      pushSep("seq", i);
      continue;
    }
    current += ch;
  }
  closeStage(command.length);
  // 尾部悬挂的分隔符（`a;` / `a &&`）不参与建树：段已经闭合，后面没有段了。
  // 不丢的话会造出一个幽灵叶子，把 `a;` 里的 a 判成「成败被掩」。
  while (seps.length > 0 && seps.length >= stages.length) seps.pop();

  if (stages.length === 0) return [];

  // 优先级爬升建树（`|` 最高；`&&`/`||` 同级；`;`/`&`/换行最低），全部左结合。
  const PREC: Record<Sep, number> = { pipe: 3, and: 2, or: 2, seq: 1 };
  let cursor = 0;
  const parseExpr = (minPrec: number): Node => {
    let left: Node = { leaf: cursor };
    while (cursor < seps.length) {
      const op = seps[cursor]!;
      if (PREC[op] < minPrec) break;
      cursor++;
      left = { op, l: left, r: parseExpr(PREC[op] + 1) };
    }
    return left;
  };
  const tree = parseExpr(1);

  const known = stages.map(() => false);
  const failed = stages.map(() => false);
  const markAll = (node: Node, value: boolean): void => {
    if ("leaf" in node) known[node.leaf] = value;
    else {
      markAll(node.l, value);
      markAll(node.r, value);
    }
  };
  const failAll = (node: Node, value: boolean): void => {
    if ("leaf" in node) failed[node.leaf] = value;
    else {
      failAll(node.l, value);
      failAll(node.r, value);
    }
  };
  // 失败可推位：只有「退出码必然来自这一段」才为真。
  const markFail = (node: Node, trusted: boolean): void => {
    if (!trusted) {
      failAll(node, false);
      return;
    }
    if ("leaf" in node) {
      failed[node.leaf] = true;
      return;
    }
    if (node.op === "and") {
      // 失败可能出在任一侧，不能指向某一条。
      failAll(node.l, false);
      failAll(node.r, false);
      return;
    }
    if (node.op === "or") {
      // 无论哪侧失败，被点到的那条确实跑过并失败。
      failAll(node.l, true);
      failAll(node.r, true);
      return;
    }
    if (node.op === "pipe") {
      // 有没有 `set -o pipefail` 看不出来：退出码可能来自左侧。
      failAll(node.l, false);
      failAll(node.r, false);
      return;
    }
    // seq：退出码来自最后一条，右边可推。
    failAll(node.l, false);
    markFail(node.r, true);
  };
  const mark = (node: Node, trusted: boolean): void => {
    if (!trusted) {
      markAll(node, false);
      return;
    }
    if ("leaf" in node) {
      known[node.leaf] = true;
      return;
    }
    if (node.op === "and") {
      mark(node.l, true);
      mark(node.r, true);
      return;
    }
    if (node.op === "or") {
      markAll(node.l, false);
      markAll(node.r, false);
      return;
    }
    // seq / pipe：左边成败被整条退出码掩掉，右边继承。
    mark(node.l, false);
    mark(node.r, true);
  };
  mark(tree, true);
  markFail(tree, true);
  // `pipefail` 会让管道的退出码归属整体不可知——整条降级。
  if (/pipefail/.test(command)) failAll(tree, false);

  return stages.map((tokens, index) => ({
    tokens,
    known: known[index] === true,
    failed: failed[index] === true,
    raw: raws[index],
  }));
}

/**
 * 这条命令的成败有没有被掩码（`;` `|` `||` 后台 `&` 未加引号的换行）。
 * 直接复用扫描器的结论——两处各写一遍扫描器是上一轮漂移的根因。
 */
export function hasMaskingSeparator(command: string): boolean {
  return scanCommand(command, false).some((seg) => !seg.known);
}

/**
 * 两个 token 是否同一个。观测侧可能被截断（带 …），那时按前缀认；
 * **自述侧只有自己也被截断**（超过报告上限、由 normalizeReport 打的 …）才当通配——
 * 否则 `verified:[{command:"…"}]` 能命中任意一条观测，一条 ls 就换到「已核对」。
 */
function tokensEquivalent(claimTok: string, obsTok: string, claimTruncated: boolean): boolean {
  if (claimTok === obsTok) return true;
  if (obsTok.endsWith("…")) return claimTok.startsWith(obsTok.slice(0, -1));
  if (claimTruncated && claimTok.endsWith("…")) return obsTok.startsWith(claimTok.slice(0, -1));
  return false;
}

/**
 * 自述的一段 vs 观测的一段。
 * 自述 token 要按序出现，中间只许夹旗标**及其值**（值被吃掉，不能反手当自述 token，
 * 否则 `npm --prefix test install` 能满足声称的 `npm test`）。
 * 观测比自述多出来的尾巴（--coverage 之类）放行。
 */
export function segmentsMatch(
  claim: string[],
  observed: string[],
  claimTruncated: boolean,
): boolean {
  if (claim.length === 0) return false;
  let j = 0;
  let afterFlag = false;
  for (let i = 0; i < observed.length && j < claim.length; i++) {
    const token = observed[i]!;
    if (afterFlag) {
      afterFlag = false;
      continue;
    }
    if (tokensEquivalent(claim[j]!, token, claimTruncated)) {
      j++;
      continue;
    }
    if (token.startsWith("-")) {
      afterFlag = true;
      continue;
    }
    return false;
  }
  return j === claim.length;
}

/** 只认「像文件」的重定向目标：带目录，或带字母扩展名（`out.txt`）。 */
function looksLikeWrittenFile(target: string): boolean {
  if (target.includes("/")) return true;
  return /^[^\s/]+\.[A-Za-z][\w-]{0,9}$/.test(target);
}

/**
 * 这条 shell 命令把内容写进了哪些文件（`>` / `>>` / `tee`）——**不区分可归因性**。
 * 判词链的两侧（在线 parseChildStream / 离线 collectReceipts）与裁判表都用
 * `attributableRedirectTargets`（带段级归因）；这个薄封装只给「命令里有哪些重定向
 * 目标」这类纯查询用，**不能直接当写盘证据**。
 */
export function redirectTargets(command: string): string[] {
  return attributableRedirectTargets(command).map((target) => target.path);
}

/**
 * 重定向目标 + 它所在的那一段能不能算数（整串退 0 时这段的成功可推）。
 *
 * Owner 的口径（第六阶段）：重定向算写盘证据，但须**整串退 0 且该段可归因**。
 * 这里只回答后一半——目标落在哪一段、那一段在整串成功时是否可推；调用方各自
 * 先确认整串成功（在线 outcome === "ok" 且无掩码、离线 exitCode === 0），
 * 再用 `known` 过滤。`printf x > f || true` 整串退 0 但两边都不可推，`cmd ; echo`
 * 里的 `cmd` 被分号掩掉——都不产写盘收据，堵住「整串成功洗白未跑/失败段」的通道。
 *
 * 解析只用一份：目标从原命令逐个抓（带绝对偏移），段边界来自 `scanCommand`
 * 的同一套扫描（引号/反斜杠/heredoc/重定向符 `2>&1` 都不误切）。一个目标按其
 * 起点落在哪一段就归哪一段；没有段的（只有重定向符号、没实体命令）不产收据。
 */
export function attributableRedirectTargets(
  command: string,
): Array<{ path: string; known: boolean }> {
  const out: Array<{ path: string; known: boolean }> = [];
  // 逐段归目标：段的原文来自 scanCommand 的同一次扫描（含引号/heredoc/2>&1 处理），
  // 段级归因的 known 也出自它——不是第二份解析，只是把同一份结果按段用。
  for (const seg of scanCommand(command, false)) {
    if (seg.raw === undefined) continue;
    for (const path of redirectTargetsInRaw(seg.raw)) {
      if (out.some((entry) => entry.path === path)) continue;
      out.push({ path, known: seg.known });
    }
  }
  return out;
}

/** 在一截（已切好的）命令原文里抓重定向目标；复用 redirectTargets 的同一套过滤。 */
function redirectTargetsInRaw(raw: string): string[] {
  // 引号里的 `>` 不是重定向：先把引号内容抹成空串再扫。
  const bare = raw.replaceAll(/'[^']*'/g, "''").replaceAll(/"[^"]*"/g, '""');
  const out: string[] = [];
  const push = (target: string): void => {
    if (target.startsWith("&") || target.startsWith("/dev/") || target === "") return;
    if (!looksLikeWrittenFile(target)) return;
    if (!out.includes(target)) out.push(target);
  };
  for (const m of bare.matchAll(/(?:^|[\s;&|(])\d?>>?\s*([^\s;&|)<]+)/g)) push(m[1]!);
  for (const m of bare.matchAll(/(?:^|[\s;&|(])tee\s+(?:-a\s+)?([^\s;&|)]+)/g)) push(m[1]!);
  return out;
}
