// 更新说明的内容检查（C1–C5）。
//
// 照 scripts/privacy.ts 的范式：纯函数、不做 I/O、自带夹具用例、进破坏点表。
// C1–C3 查 EN/ZH 两边，C4/C5 两份文件全文都查。
// 机器只守五件可判定的事；语气、归类、事实是不是用户能对照的，留给人判。

export type VersionSections = Map<string, string>;

/** 把 changelog 切成版本 → 正文（去掉标题行后 trim）。非版本 `## ` 由 C4 单独判。 */
export function splitSections(text: string): VersionSections {
  const sections: VersionSections = new Map();
  let version: string | undefined;
  let body: string[] = [];
  const flush = (): void => {
    if (version !== undefined) sections.set(version, body.join("\n").trim());
  };
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) {
      flush();
      const m = /(\d+)\.(\d+)\.(\d+)/.exec(line);
      version = m ? `${m[1]}.${m[2]}.${m[3]}` : undefined;
      body = [];
    } else if (version !== undefined) {
      body.push(line);
    }
  }
  flush();
  return sections;
}

/** 版本标题行：C4 用它区分合法版本段和会截断面板正文的杂标题。 */
const VERSION_HEADING = /^## \[?\d+\.\d+\.\d+\]?/;

/** C1① EN 每个版本 ZH 都要有同版本段，且正文非空。 */
export function checkVersionCoverage(
  en: VersionSections,
  zh: VersionSections,
): { version: string; problem: string }[] {
  const problems: { version: string; problem: string }[] = [];
  for (const [version, body] of en) {
    if (!zh.has(version)) problems.push({ version, problem: "missing-in-zh" });
    else if (zh.get(version) === "") problems.push({ version, problem: "empty-in-zh" });
    if (body === "") problems.push({ version, problem: "empty-in-en" });
  }
  return problems;
}

/** C1② package.json.version 必须作为 EN 的版本标题出现（正文提及不算）。 */
export function checkPackageVersion(enText: string, pkgVersion: string): boolean {
  return enText.split("\n").some((line) => {
    if (!line.startsWith("## ")) return false;
    const m = VERSION_HEADING.exec(line);
    return m !== null && line.includes(pkgVersion);
  });
}

/** 行内代码 token 集合。代码不翻译，逐字比对；不比普通数字。 */
function inlineTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const re = /`([^`]+)`/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) tokens.add(match[1]!);
  return tokens;
}

/** C2 同版本 EN/ZH 行内代码集合双向相等。 */
export function checkTokenParity(
  en: VersionSections,
  zh: VersionSections,
  versions: string[],
): { version: string; problem: string }[] {
  const problems: { version: string; problem: string }[] = [];
  for (const version of versions) {
    const a = inlineTokens(en.get(version) ?? "");
    const b = inlineTokens(zh.get(version) ?? "");
    for (const token of a)
      if (!b.has(token)) problems.push({ version, problem: `missing-in-zh:${token}` });
    for (const token of b)
      if (!a.has(token)) problems.push({ version, problem: `extra-in-zh:${token}` });
  }
  return problems;
}

const DIR_RE = /(?<![A-Za-z0-9_.-])(?:src|test|scripts|workflows|node_modules|\.github)\//g;
// 行号只认源码/文档扩展名：example.com:8080 是 host:port，不是 `changelog.ts:116` 那种引用。
const LINE_RE = /[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|md|html|json|ya?ml):\d+/g;
/** 只摘链接目标 `(...)`，链接文字照扫——路径躲在文字里也是给用户看的。 */
const LINK_TARGET_RE = /\]\([^)]*\)/g;
/** 尖括号给出的 URL 边界明确：里面整段都剥掉，不跨行——下一行的真路径不能跟着一起吞。 */
const AUTOLINK_RE = /<https?:\/\/[^>\n]*>/g;
/** 裸 URL、引用定义 `[ref]: https://...` 里的路径不属于本仓。
 *  URL 到空白或 `,` `;` 为止：中文标点、ASCII 逗号/分号后紧跟的真路径都要能被抓到；
 *  用 \S+ 或把 `,` `;` 收进字符集会把后面的路径一起吞掉。 */
const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#@!$&()*=%[\]]+/g;

/**
 * C3 内部路径不进正文。豁免链接目标与 URL，其余文字照扫：
 * 链接文字里的路径要抓，URL 里的端口/目录不算，行号只认源码文档扩展名。
 */
export function findInternalPaths(text: string): string[] {
  const withoutLinks = text
    .replaceAll(AUTOLINK_RE, "")
    .replaceAll(LINK_TARGET_RE, "]")
    .replaceAll(URL_RE, "");
  const hits = new Set<string>();
  for (const [re, kind] of [
    [DIR_RE, "dir"],
    [LINE_RE, "line"],
  ] as const) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(withoutLinks)) !== null) hits.add(`${kind}:${match[0]}`);
  }
  return [...hits].sort();
}

/**
 * C3 真文件扫描：两份文件同一把尺。版本取 EN/ZH 的并集，各自扫全部段——
 * 只扫 EN 的版本会让中文文件里独有的老段从没被检查过（假绿）。
 */
export function findInternalPathHits(
  en: VersionSections,
  zh: VersionSections,
): { version: string; side: "en" | "zh"; hits: string[] }[] {
  const problems: { version: string; side: "en" | "zh"; hits: string[] }[] = [];
  const versions = new Set([...en.keys(), ...zh.keys()]);
  for (const version of versions) {
    for (const side of ["en", "zh"] as const) {
      const body = (side === "en" ? en : zh).get(version);
      if (body === undefined) continue;
      const hits = findInternalPaths(body);
      if (hits.length > 0) problems.push({ version, side, hits });
    }
  }
  return problems;
}

/** C4 `## ` 开头只能是版本标题；`### ` 及更深放行。 */
export function findBadHeadings(text: string): string[] {
  return text.split("\n").filter((line) => line.startsWith("## ") && !VERSION_HEADING.test(line));
}

/** C5 维护者账目禁词。整词只收没有正当用户向用法的四个；大小写不敏感。 */
const MAINTAINER_TERMS = ["回归用例", "破坏点", "变异测试", "钉住"];

/**
 * C5 账目形状：数字紧挨名词，或所有权动词带出测试名词。
 * 有捕获组的返回捕获文本，让「16 条用例」「regression tests」这样的账目整段报出来。
 */
const MAINTAINER_PATTERNS = [
  /(\d+\s*[条个组]\s*(?:回归)?(?:测试|用例)(?![一-龥]))/g,
  /\b(\d+\s+(?:regression|mutation)\s+tests?)\b/gi,
  /\b(\d+\s+test\s+suites?)\b/gi,
  /\b(\d+\s+assertions?)\b/gi,
  /(?<!自己)(?:补|配|写)(?:了|过|上|入)?\s*[^。\n]{0,2}?(回归(?:测试|用例)|测试|用例)/g,
  /\b(?:added|wrote|ships?\s+with|comes?\s+with)\b[^.\n]{0,16}\b((?:regression|mutation)\s+tests?)\b/gi,
];

/** C5 全文扫两份 changelog：整词在前，形状命中在后；去重。 */
export function findMaintainerTerms(text: string): string[] {
  const lower = text.toLowerCase();
  const hits = new Set<string>(MAINTAINER_TERMS.filter((term) => lower.includes(term)));
  for (const re of MAINTAINER_PATTERNS) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(lower)) !== null) hits.add(match[1] ?? match[0]);
  }
  return [...hits];
}
