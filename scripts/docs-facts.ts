#!/usr/bin/env node
// 文档事实检查：断「文档里说的东西在代码里真实存在」。
//
// 为什么要有它：纪律检查的「段落检查」（用正则扫 AGENTS.md / GLOSSARY.md 的措辞）
// 被删掉之后，约束不许只写进文档这件事就没有执法点了——但它想压的真问题还在：
// 文档会漂移。文档里的路径会改名、命令会删掉、机制会删掉而词条留着、计数会过期。
//
// 这条检查只判事实，不判措辞：
//   F1 路径存在性 —— 文档里点名的仓库内路径必须在仓库里真实存在
//   F2 命令存在性 —— 文档里的 pnpm 脚本必须在 package.json 的 scripts 里
//   F3 标识符存活 —— GLOSSARY 里点名的代码符号必须在代码里真实存在
//   F4 计数不漂移 —— 文档里写的破坏点条数必须等于破坏点表的真实条目数
//   F5 术语机制存活 —— GLOSSARY 的机制词条，名字必须还在它声明的实现文件里
//   F6 规则计数一致 —— 文档说纪律检查有「N 条规则」时，N 必须等于实现里的规则数
//   F7 参数名一致 —— README 里 dispatch_task 的可选参数名集合必须与
//                    src/index.ts 的 DISPATCH_TASK_SCHEMA 的可选属性名集合完全一致
//
// 口径与 scripts/privacy.ts / scripts/changelog.ts 同源：纯函数、不做 I/O、断言只落在
// 输入输出上，自带夹具用例（test/docs-facts.test.ts），也进破坏点表。
// 门禁入口在本文件末尾（直接跑本文件即扫当前仓库）。

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { isDirectInvocation } from "./test.ts";

/** 一份问题：哪个文件、哪一行、缺什么、怎么修。 */
export type Problem = {
  kind: "path" | "command" | "identifier" | "count" | "term" | "rule-count" | "param";
  file: string;
  line: number;
  subject: string;
  message: string;
  fix: string;
};

/** 一份被扫的文档。 */
export type Doc = { path: string; text: string };

/**
 * 仓库事实。检查是纯函数：事实从外面喂进来，夹具才能造出「仓库长这样」。
 *
 * fileTexts 是「可能被读到的入库文本文件」：路径 → 全文。门禁入口按 git ls-files 填，
 * 夹具按需填。
 */
export type RepoFacts = {
  /** 入库文件相对路径清单。 */
  trackedFiles: readonly string[];
  /** 入库文件里**磁盘上确实存在**的那些（文件被改名/删掉但索引未更新时，旧的会掉出这个集合）。 */
  existingFiles: readonly string[];
  /** package.json 的 scripts 键。 */
  packageScripts: readonly string[];
  /** 入库文本文件全文（路径 → 内容）。 */
  fileTexts: Readonly<Record<string, string>>;
  /**
   * 实现语料（src/ + scripts/，已去注释）——F3 比对它。
   *
   * 不含 test/：机制从 src/ 删掉但测试里还提着一笔，那个机制已经不活了；
   * 拿测试当证据会让机制「删不掉」。
   */
  codeCorpus: string;
  /** 仓库顶层目录名——路径的第一段不在里面就不是本仓路径。 */
  topLevelDirs: readonly string[];
  /** 仓库里出现过的文件扩展名（小写，不含点）。 */
  knownExtensions: readonly string[];
  /** 破坏点表 CASES 段的真实条目数——F4 比对它。 */
  breakpointCount: number;
  /** 纪律检查实现的规则 id 集合——F6 比对它。 */
  disciplineRules: readonly string[];
  /** dispatch_task 的参数表（从 schema 源码里读出来的）——F7 比对它。 */
  dispatchTaskSchema: DispatchTaskSchema;
};

/**
 * dispatch_task 的参数表事实。
 *
 * 从 src/index.ts 的 `DISPATCH_TASK_SCHEMA` 源码里读出来（不是 import——那个常量没导出，
 * 而且这条检查是「文档对不对」的检查，不该给运行时加一条依赖）。
 */
export type DispatchTaskSchema = {
  /** schema 声明的全部属性名（按声明顺序）。 */
  properties: readonly string[];
  /** required 里的属性名。 */
  required: readonly string[];
  /** 可选属性名——README 必须与它完全一致。 */
  optionalNames: readonly string[];
  /** schema 里出现过的枚举取值——它们是取值，不是参数名。 */
  enumValues: readonly string[];
};

/** 反引号里的内容。行内代码是文档指认「某个具体东西」的地方。 */
const INLINE_CODE_RE = /`([^`\n]+)`/g;

/** pnpm 自带的命令——它们不是 package.json 的 script，不该被 F2 判红。 */
const PNPM_BUILTINS = new Set([
  "add",
  "approve",
  "audit",
  "config",
  "create",
  "deploy",
  "dlx",
  "exec",
  "fetch",
  "i",
  "import",
  "init",
  "install",
  "link",
  "list",
  "ls",
  "outdated",
  "pack",
  "prune",
  "publish",
  "rebuild",
  "remove",
  "rm",
  "run",
  "store",
  "uninstall",
  "unlink",
  "unpublish",
  "update",
  "up",
  "why",
]);

/** F2 认的两种写法：`pnpm foo` 与 `pnpm run foo`。 */
const PNPM_COMMAND_RE = /\bpnpm\s+(?:run\s+)?([A-Za-z][\w:.-]*)/g;

/** F4 认的计数说法：`N 条破坏点`。只认阿拉伯数字——「一条功能点 = 一条破坏点」不是总数。 */
const COUNT_CLAIM_RE = /(\d+)\s*条破坏点/g;

/** F6 认的规则计数说法：`N 条规则`（中文数字或阿拉伯数字都认）。 */
const RULE_COUNT_CLAIM_RE = /([一二两三四五六七八九十\d]+)\s*条规则/g;

/** GLOSSARY 的词条形状：`**词**：正文`。 */
const GLOSSARY_TERM_RE = /^\*\*([^*]+)\*\*：/;

/**
 * 机制词条：名字以「检查 / 规则 / 清单 / 闸 / 账本」结尾的词条。
 * 只有这类词条才判「机制还在不在」——散文词条（倒金字塔、假绿）没有对应的代码实体。
 */
const MECHANISM_SUFFIXES = ["检查", "规则", "清单", "闸", "账本"];

/** 中文数字（够用即可：条数不会超过十条）。 */
const CHINESE_NUMBERS: Record<string, number> = {
  零: 0,
  一: 1,
  两: 2,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

/** 行号：token 在文本里的行号（1 起）。 */
function lineOf(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

/** token 里有没有空白——有就不是「一个具体东西」，跳过。 */
function hasWhitespace(token: string): boolean {
  return /\s/.test(token);
}

/**
 * 这个 token 是不是仓库内的相对路径。
 *
 * 口径：含 `/`、扩展名在仓库见过的扩展名表里、且第一段是仓库顶层目录。
 * 泛指（`src/`、`scripts/`）没有扩展名 ⇒ 不算；带通配（`*`）或省略号（`…`）⇒ 不算；
 * 绝对路径与家目录路径（`/tmp/x`、`~/x`）⇒ 不是本仓路径，不算；
 * 第一段不是仓库顶层目录 ⇒ 外部包名或示例目录（`@scope/pkg`、`examples/...`）⇒ 不算。
 */
export function pathCandidate(token: string, facts: RepoFacts): string | null {
  if (hasWhitespace(token)) return null;
  if (/[*…<>|]/.test(token)) return null;
  if (token.startsWith("/") || token.startsWith("~") || token.startsWith("$")) return null;
  const bare = token.replace(/:\d+$/, "");
  if (!bare.includes("/")) return null;
  if (bare.endsWith("/")) return null;
  const name = bare.slice(bare.lastIndexOf("/") + 1);
  if (!name.includes(".")) return null;
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (!facts.knownExtensions.includes(extension)) return null;
  const first = bare.split("/")[0] ?? "";
  if (!facts.topLevelDirs.includes(first)) return null;
  return bare;
}

/**
 * 文档里点名的代码标识符。
 *
 * 只取三种形状，避免把散文切碎：
 *   纯标识符 —— `isError`
 *   点号链   —— `result.structuredContent.exit_code` ⇒ 逐段
 *   键值头   —— `exitCode: 0` / `reportChannel=none` ⇒ 取键
 * 其余（带空格、带通配、带参数占位）一律不取。
 */
export function identifierCandidates(token: string): string[] {
  const pure = /^[A-Za-z_][A-Za-z0-9_]*$/;
  if (pure.test(token)) return [token];
  const dotted = /^([A-Za-z_][A-Za-z0-9_]*)(\.[A-Za-z_][A-Za-z0-9_]*)+$/;
  if (dotted.test(token)) return token.split(".");
  // 键值形状允许值里有空格：`exitCode: 0` / `reportChannel=none`。
  const keyed = /^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*\S/.exec(token);
  if (keyed) return [keyed[1]!];
  return [];
}

/**
 * 这个标识符该怎么判。
 *
 * 复合形（含下划线，或首字母后有大写）＝ 仓库自己定义的符号 ⇒ 必须在代码里出现。
 * 纯小写单词 ⇒ 多半是状态值/字段名 ⇒ 代码里出现过这个词（去注释后）即可。
 * 全大写单词 ⇒ 环境变量或外部约定（TMPDIR 之类）⇒ 不判；
 * 但全大写且带下划线 ⇒ 仓库自己的常量（OUTPUT_TRUNCATED_MARK）⇒ 要判。
 */
export function identifierKind(identifier: string): "compound" | "word" | "skip" {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) return "skip";
  if (identifier.includes("_")) return "compound";
  if (/^[A-Z0-9]+$/.test(identifier)) return "skip";
  const rest = identifier.slice(1);
  if (/[A-Z]/.test(rest)) return "compound";
  if (/^[a-z]+$/.test(identifier)) return "word";
  return "skip";
}

/** 词在代码里出现过（标识符位置或字符串字面量都算）。 */
export function occursInCode(identifier: string, corpus: string): boolean {
  const escaped = identifier.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = new RegExp(`\\b${escaped}\\b`);
  if (word.test(corpus)) return true;
  return corpus.includes(`"${identifier}"`) || corpus.includes(`'${identifier}'`);
}

/** F1：文档里点名的路径必须在仓库里真实存在。 */
export function checkPaths(doc: Doc, facts: RepoFacts): Problem[] {
  const problems: Problem[] = [];
  // 判「真实存在」而不是「在 git 索引里」：文件被改名还没提交时，索引里还是旧路径，
  // 只看索引 ⇒ 改名当场不被发现，等提交后才发现。
  const existing = new Set(facts.existingFiles);
  for (const match of doc.text.matchAll(INLINE_CODE_RE)) {
    const token = match[1] ?? "";
    const candidate = pathCandidate(token, facts);
    if (candidate === null) continue;
    if (existing.has(candidate)) continue;
    problems.push({
      kind: "path",
      file: doc.path,
      line: lineOf(doc.text, match.index ?? 0),
      subject: candidate,
      message: `文档点名的路径在仓库里不存在：${candidate}`,
      fix: "改成本仓真实存在的路径，或把这个文件加进仓库。",
    });
  }
  return problems;
}

/** F2：文档里的 pnpm 脚本必须在 package.json 的 scripts 里。 */
export function checkCommands(doc: Doc, facts: RepoFacts): Problem[] {
  const problems: Problem[] = [];
  const scripts = new Set(facts.packageScripts);
  for (const match of doc.text.matchAll(PNPM_COMMAND_RE)) {
    const name = match[1] ?? "";
    if (PNPM_BUILTINS.has(name)) continue;
    if (scripts.has(name)) continue;
    problems.push({
      kind: "command",
      file: doc.path,
      line: lineOf(doc.text, match.index ?? 0),
      subject: `pnpm ${name}`,
      message: `文档里的命令不存在：pnpm ${name}（package.json 的 scripts 里没有这一项）`,
      fix: "改成 package.json 里真实存在的脚本名，或把脚本加进 package.json。",
    });
  }
  return problems;
}

/**
 * 术语表——本仓唯一的「词 ↔ 机制」登记表。
 *
 * F3（标识符存活）、F5（机制词条存活）、F6（规则计数）只跑这个文件：
 * 词条里出现的符号就是「这个词指向那个机制」的断言，判它是否还成立。
 * 别处（AGENTS.md 的散文、README）提到的东西多半是外部工具（codegraph_*、pkill）
 * 或散文里的词，拿它们判「代码里有没有」需要一份硬编码外部工具白名单——
 * 那份白名单本身就是下一个会漂移的东西。
 */
export const TERM_REGISTRY = "GLOSSARY.md";

/** F3：GLOSSARY 里点名的标识符必须在代码里真实存在。 */
export function checkIdentifiers(doc: Doc, facts: RepoFacts): Problem[] {
  const problems: Problem[] = [];
  if (doc.path !== TERM_REGISTRY) return problems;
  // 语料在这里现去注释：注释里提过的名字不算「机制还活着」。
  const corpus = stripComments(facts.codeCorpus);
  for (const match of doc.text.matchAll(INLINE_CODE_RE)) {
    const token = match[1] ?? "";
    if (pathCandidate(token, facts) !== null) continue;
    for (const identifier of identifierCandidates(token)) {
      const kind = identifierKind(identifier);
      if (kind === "skip") continue;
      if (occursInCode(identifier, corpus)) continue;
      problems.push({
        kind: "identifier",
        file: doc.path,
        line: lineOf(doc.text, match.index ?? 0),
        subject: identifier,
        message: `文档点名的标识符在代码里不存在：${identifier}`,
        fix: "改成代码里真实存在的标识符，或把这个标识符加回代码。",
      });
    }
  }
  return problems;
}

/** F4：文档里写的破坏点条数必须等于破坏点表的真实条目数。 */
export function checkCounts(doc: Doc, facts: RepoFacts): Problem[] {
  const problems: Problem[] = [];
  for (const match of doc.text.matchAll(COUNT_CLAIM_RE)) {
    const claimed = Number(match[1]);
    if (claimed === facts.breakpointCount) continue;
    problems.push({
      kind: "count",
      file: doc.path,
      line: lineOf(doc.text, match.index ?? 0),
      subject: match[0],
      message: `文档写的破坏点条数是 ${claimed}，破坏点表里实际有 ${facts.breakpointCount} 条`,
      fix: `把数字改成 ${facts.breakpointCount}，或删掉这个数字（注释不该复述会漂移的事实）。`,
    });
  }
  return problems;
}

/** GLOSSARY 的词条：名字、正文、起始行。 */
export type GlossaryTerm = { name: string; body: string; line: number };

/** 解析 GLOSSARY 的词条（`**词**：正文`，正文到下一个词条或章节标题为止）。 */
export function glossaryTerms(text: string): GlossaryTerm[] {
  const terms: GlossaryTerm[] = [];
  const lines = text.split("\n");
  let current: GlossaryTerm | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const match = GLOSSARY_TERM_RE.exec(line);
    if (match) {
      if (current) terms.push(current);
      current = { name: match[1] ?? "", body: line, line: index + 1 };
      continue;
    }
    if (!current) continue;
    // 章节标题结束当前词条；`**别的词**：` 开头的是下一个词条，由上面的分支接。
    if (line.startsWith("#")) {
      terms.push(current);
      current = null;
      continue;
    }
    current.body += `\n${line}`;
  }
  if (current) terms.push(current);
  return terms;
}

/** 词条正文里点名的实现文件（入库的 .ts / .mjs / .js 文件）。 */
export function implementationFilesOf(term: GlossaryTerm, facts: RepoFacts): string[] {
  const out: string[] = [];
  for (const match of term.body.matchAll(INLINE_CODE_RE)) {
    const token = match[1] ?? "";
    const candidate = pathCandidate(token, facts);
    if (candidate === null) continue;
    if (!/\.(ts|mjs|js)$/.test(candidate)) continue;
    if (!facts.fileTexts[candidate]) continue;
    out.push(candidate);
  }
  return [...new Set(out)];
}

/** 这个词条是不是「机制词条」：名字像机制，且正文点名了实现文件。 */
export function mechanismTerms(terms: readonly GlossaryTerm[], facts: RepoFacts): GlossaryTerm[] {
  return terms.filter(
    (term) =>
      MECHANISM_SUFFIXES.some((suffix) => term.name.endsWith(suffix)) &&
      implementationFilesOf(term, facts).length > 0,
  );
}

/**
 * F5：机制词条的名字必须还在它声明的实现文件里。
 *
 * 「段落检查」那条 D2 规则被删掉时，词条还在 ⇒ 它的名字在实现文件里消失了 ⇒ 这里判红。
 * 散文词条（倒金字塔、假绿）没有实现文件，不进这条检查——判事实，不判措辞。
 */
export function checkTerms(doc: Doc, facts: RepoFacts): Problem[] {
  const problems: Problem[] = [];
  if (doc.path !== TERM_REGISTRY) return problems;
  for (const term of mechanismTerms(glossaryTerms(doc.text), facts)) {
    const files = implementationFilesOf(term, facts);
    const alive = files.some((file) => (facts.fileTexts[file] ?? "").includes(term.name));
    if (alive) continue;
    problems.push({
      kind: "term",
      file: doc.path,
      line: term.line,
      subject: term.name,
      message: `词条「${term.name}」声明的实现里已经没有这个名字了（查了 ${files.join("、")}）`,
      fix: "机制还在就把它接回实现；机制没了就删掉这个词条。",
    });
  }
  return problems;
}

/** 把「N 条规则」里的 N 读成数字；读不出（中文数字超过十）返回 null。 */
export function parseRuleCount(text: string): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  if (text === "十") return 10;
  return CHINESE_NUMBERS[text] ?? null;
}

/**
 * F6：文档说纪律检查有「N 条规则」时，N 必须等于实现里的规则数。
 *
 * 规则数从 scripts/discipline.ts 的 `rule: "X"` 取——那是实现里真正存在的规则。
 *
 * 「一条」有两种用法，只判其中一种：
 *   「。一条规则：收尾清单（…）。」   —— 总数（当前仓就是这样写的）
 *   「纪律检查的一条规则：往 … 写」 —— 冠词用法，指其中一条，不是总数
 * 第二种后面跟的是某一条规则的正文，不是总数。判它 ⇒ 拿一条规则去比总数 ⇒ 假红。
 * 区分靠「一」前面那个字：冠词用法前面是「的」。
 */
export function checkRuleCounts(doc: Doc, facts: RepoFacts): Problem[] {
  const problems: Problem[] = [];
  if (doc.path !== TERM_REGISTRY) return problems;
  const actual = facts.disciplineRules.length;
  for (const match of doc.text.matchAll(RULE_COUNT_CLAIM_RE)) {
    const claimed = parseRuleCount(match[1] ?? "");
    if (claimed === null) continue;
    const before = doc.text.slice(0, match.index ?? 0).trimEnd();
    const appositive = claimed === 1 && before.endsWith("的");
    if (appositive) continue;
    if (claimed === actual) continue;
    problems.push({
      kind: "rule-count",
      file: doc.path,
      line: lineOf(doc.text, match.index ?? 0),
      subject: match[0],
      message: `文档说纪律检查有 ${claimed} 条规则，实现里只有 ${actual} 条（${facts.disciplineRules.join("、")}）`,
      fix: `把条数改成 ${actual}，或把多出来的那条规则接回实现。`,
    });
  }
  return problems;
}

// ── F7：dispatch_task 的可选参数名 ─────────────────────────────────────────

/** F7 判的两份文档。 */
export const PARAM_DOCS = ["README.md", "README.zh-CN.md"];

/** 参数名 token 的形状：首字母小写、后面只接字母数字。 */
const PARAM_TOKEN_RE = /^[a-z][A-Za-z0-9]*$/;

/** 参数清单那一段至少要有几个参数名才算「清单」（防止把普通段落当清单）。 */
const PARAM_LIST_MIN_SCORE = 3;

/** 读一个 JS 字符串字面量（引号已消费），返回内容与下一个位置。 */
function readStringLiteral(text: string, start: number): { value: string; next: number } {
  const quote = text[start];
  let index = start + 1;
  let value = "";
  while (index < text.length) {
    const char = text[index]!;
    if (char === "\\") {
      value += text[index + 1] ?? "";
      index += 2;
      continue;
    }
    if (char === quote) {
      index += 1;
      break;
    }
    value += char;
    index += 1;
  }
  return { value, next: index };
}

/**
 * 从 `DISPATCH_TASK_SCHEMA` 的源码里读出参数表。
 *
 * 口径：只看花括号的深度，不看缩进——格式化器改了排版也不影响结果。
 *   深度 0 = schema 自己的键（type / properties / required）
 *   深度 1 = properties 里的属性名（这就是参数名）
 *   深度 2 及以下 = 属性值里的东西（enum 取值在深度 2，嵌套的 required 在深度 3）
 */
export function parseDispatchTaskSchema(source: string): DispatchTaskSchema {
  const empty: DispatchTaskSchema = {
    properties: [],
    required: [],
    optionalNames: [],
    enumValues: [],
  };
  const anchor = source.indexOf("DISPATCH_TASK_SCHEMA");
  if (anchor < 0) return empty;
  const open = source.indexOf("{", anchor);
  if (open < 0) return empty;
  const body = source.slice(open + 1);
  let depth = 0;
  let index = 0;
  let pendingKey: string | undefined;
  let pendingDepth = -1;
  const properties: string[] = [];
  const required: string[] = [];
  const enumValues: string[] = [];
  while (index < body.length) {
    const char = body[index]!;
    if (char === '"' || char === "'" || char === "`") {
      const literal = readStringLiteral(body, index);
      index = literal.next;
      if (pendingKey === "enum") enumValues.push(literal.value);
      else if (pendingKey === "required" && pendingDepth === 0) required.push(literal.value);
      continue;
    }
    if (char === "{") {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === "}") {
      depth -= 1;
      // 深度掉到 -1 = schema 自己的收尾花括号 ⇒ 扫到这里为止。
      if (depth < 0) break;
      index += 1;
      continue;
    }
    const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(body.slice(index));
    if (!identifier) {
      index += 1;
      continue;
    }
    const name = identifier[0];
    let cursor = index + name.length;
    while (cursor < body.length && /\s/.test(body[cursor]!)) cursor += 1;
    if (body[cursor] === ":") {
      pendingKey = name;
      pendingDepth = depth;
      if (depth === 1) properties.push(name);
      index = cursor + 1;
      continue;
    }
    index += name.length;
  }
  const optionalNames = properties.filter((name) => !required.includes(name));
  return { properties, required, optionalNames, enumValues };
}

/** 一段文字——按空行切段，表格行各自成段，围栏代码块不算段。 */
export type Paragraph = { text: string; line: number };

/** 切段。行号是段首行（1 起）。 */
export function paragraphs(text: string): Paragraph[] {
  const out: Paragraph[] = [];
  let current: string[] = [];
  let startLine = 1;
  let inFence = false;
  const flush = (): void => {
    if (current.length === 0) return;
    out.push({ text: current.join("\n"), line: startLine });
    current = [];
  };
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;
    if (/^\s*```/.test(line)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.trim() === "") {
      flush();
      continue;
    }
    if (/^\s*\|/.test(line)) {
      flush();
      out.push({ text: line, line: lineNumber });
      continue;
    }
    if (current.length === 0) startLine = lineNumber;
    current.push(line);
  }
  flush();
  return out;
}

/** 一段里的行内代码 token。 */
function inlineCodeTokens(text: string): string[] {
  return [...text.matchAll(INLINE_CODE_RE)].map((match) => match[1] ?? "");
}

/**
 * F7：README 里 dispatch_task 的可选参数名集合必须与 schema 的可选属性名集合完全一致。
 *
 * 怎么找到「那份清单」：段落里提到 `dispatch_task`、且行内代码 token 里落在可选参数名上的
 * 数量够多（至少三个，且不少于可选参数数的一半）。这样只认真正的清单段，不会把
 * 「讲某一个参数」的那几段也算进来。
 *
 * 判什么：清单段里的参数名 token（去掉枚举取值——`strict`/`lenient` 是取值不是参数名）
 * 必须与 schema 的可选属性名集合**完全相等**：多一个（写了不存在的参数）、少一个
 * （漏了新参数）、拼错一个（少一个又多一个），都判红。
 */
export function checkDispatchTaskParams(doc: Doc, schema: DispatchTaskSchema): Problem[] {
  const problems: Problem[] = [];
  if (!PARAM_DOCS.includes(doc.path)) return problems;
  if (schema.optionalNames.length === 0) {
    problems.push({
      kind: "param",
      file: doc.path,
      line: 1,
      subject: "DISPATCH_TASK_SCHEMA",
      message:
        "读不出 dispatch_task 的参数表：src/index.ts 里的 DISPATCH_TASK_SCHEMA 没解析到属性名",
      fix: "改 src/index.ts 的 schema 写法，或改 scripts/docs-facts.ts 的 parseDispatchTaskSchema。",
    });
    return problems;
  }
  const optional = new Set(schema.optionalNames);
  const enums = new Set(schema.enumValues);
  const threshold = Math.max(PARAM_LIST_MIN_SCORE, Math.ceil(optional.size / 2));
  const sections = paragraphs(doc.text).map((paragraph) => {
    const tokens = inlineCodeTokens(paragraph.text);
    const candidates = new Set<string>();
    for (const token of tokens) {
      if (!PARAM_TOKEN_RE.test(token)) continue;
      if (enums.has(token)) continue;
      candidates.add(token);
    }
    const score = [...candidates].filter((name) => optional.has(name)).length;
    return {
      paragraph,
      candidates,
      mentionsTool: tokens.includes("dispatch_task"),
      score,
    };
  });
  const lists = sections.filter((section) => section.mentionsTool && section.score >= threshold);
  if (lists.length === 0) {
    problems.push({
      kind: "param",
      file: doc.path,
      line: 1,
      subject: "dispatch_task",
      message:
        "找不到 dispatch_task 的可选参数清单：文档里没有一段同时点名 dispatch_task 与多个可选参数",
      fix: `在文档里列出 dispatch_task 的全部可选参数（${schema.optionalNames.join("、")}）。`,
    });
    return problems;
  }
  const named = new Set<string>();
  for (const list of lists) for (const name of list.candidates) named.add(name);
  const missing = schema.optionalNames.filter((name) => !named.has(name));
  const extra = [...named].filter((name) => !optional.has(name));
  const anchor = lists[0]!.paragraph.line;
  for (const name of missing) {
    problems.push({
      kind: "param",
      file: doc.path,
      line: anchor,
      subject: name,
      message: `文档没写 dispatch_task 的可选参数：${name}（schema 里有，文档的参数清单里没有）`,
      fix: `把 ${name} 写进 dispatch_task 的可选参数清单，或把它从 schema 里去掉。`,
    });
  }
  for (const name of extra) {
    const line = lists.find((list) => list.candidates.has(name))?.paragraph.line ?? anchor;
    problems.push({
      kind: "param",
      file: doc.path,
      line,
      subject: name,
      message: `文档写了 dispatch_task 没有的可选参数：${name}（schema 里没有这个属性名）`,
      fix: `把 ${name} 改成 schema 里真实存在的参数名，或把它从文档里删掉。`,
    });
  }
  return problems;
}

/** 一份文档跑全部七类检查。 */
export function checkDoc(doc: Doc, facts: RepoFacts): Problem[] {
  return [
    ...checkPaths(doc, facts),
    ...checkCommands(doc, facts),
    ...checkIdentifiers(doc, facts),
    ...checkCounts(doc, facts),
    ...checkTerms(doc, facts),
    ...checkRuleCounts(doc, facts),
    ...checkDispatchTaskParams(doc, facts.dispatchTaskSchema),
  ];
}

/** 一批文档跑全部七类检查。 */
export function checkDocs(docs: readonly Doc[], facts: RepoFacts): Problem[] {
  return docs.flatMap((doc) => checkDoc(doc, facts));
}

/** 要扫的活文档（README 与贡献指南）。 */
export const SCANNED_DOCS = [
  "AGENTS.md",
  "GLOSSARY.md",
  "CONTRIBUTING.md",
  "README.md",
  "README.zh-CN.md",
];

/** 要扫的脚本文件——它们的注释也是文档（脚本自己写的口径漂了也算漂）。 */
export const SCANNED_SCRIPTS = ["scripts/breakpoints.ts", "scripts/discipline.ts"];

/** 本文件自己不扫：它的注释里就有「N 条规则」「N 条破坏点」这些形状（自指）。 */
export const SELF_EXCLUDED = "scripts/docs-facts.ts";

/** 扫哪些文件（含 .github/workflows/ 下的配置与脚本自身的注释）。 */
export function scannedFiles(facts: RepoFacts): string[] {
  const workflows = facts.trackedFiles.filter((file) => file.startsWith(".github/workflows/"));
  const scripts = SCANNED_SCRIPTS.filter((file) => file !== SELF_EXCLUDED);
  return [...SCANNED_DOCS, ...workflows, ...scripts];
}

// ── 门禁入口 ──────────────────────────────────────────────────────────────────

/** 去掉注释：F3 比对的语料不能靠注释里的字样撑住一个标识符。 */
export function stripComments(text: string): string {
  const withoutBlocks = text.replaceAll(/\/\*[\s\S]*?\*\//g, " ");
  return withoutBlocks
    .split("\n")
    .map((line) => line.replaceAll(/(^|[^:])\/\/.*$/gm, "$1"))
    .join("\n");
}

/** 破坏点表的条目数（一条功能点一条）。只数 CASES 段：豁免清单不算破坏点。 */
export function countBreakpointEntries(text: string): number {
  const start = text.indexOf("const CASES");
  const body = start >= 0 ? text.slice(start) : text;
  return (body.match(/^\s*feature:/gm) ?? []).length;
}

/** 纪律检查实现的规则 id（`rule: "X"`）。 */
export function disciplineRuleIds(text: string): string[] {
  return [...new Set([...text.matchAll(/rule:\s*"([^"]+)"/g)].map((match) => match[1] ?? ""))];
}

/** 仓库事实：从磁盘与 git 收集。 */
export function collectFacts(cwd = process.cwd()): RepoFacts {
  const trackedFiles = execFileSync("git", ["ls-files"], { cwd, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const existingFiles = trackedFiles.filter((file) => existsSync(`${cwd}/${file}`));
  const fileTexts: Record<string, string> = {};
  const codeParts: string[] = [];
  for (const file of trackedFiles) {
    if (!/\.(ts|mjs|js|json|yaml|yml|md|html)$/.test(file)) continue;
    let text: string;
    try {
      text = readFileSync(`${cwd}/${file}`, "utf8");
    } catch {
      continue;
    }
    fileTexts[file] = text;
    // 语料只收代码与配置，不收文档：被扫的文档自己进语料 ⇒ 它的词自己给自己作证。
    if (file.startsWith("src/") || file.startsWith("scripts/")) {
      codeParts.push(text);
    } else if (!file.includes("/") && /\.(ts|mjs|js|json|yaml|yml)$/.test(file)) {
      codeParts.push(text);
    }
  }
  const pkg = JSON.parse(fileTexts["package.json"] ?? "{}") as { scripts?: Record<string, string> };
  const extensions = new Set<string>();
  const topLevelDirs = new Set<string>();
  for (const file of trackedFiles) {
    const name = file.slice(file.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    if (dot > 0) extensions.add(name.slice(dot + 1).toLowerCase());
    const slash = file.indexOf("/");
    if (slash > 0) topLevelDirs.add(file.slice(0, slash));
  }
  const breakpoints = fileTexts["scripts/breakpoints.ts"] ?? "";
  const discipline = fileTexts["scripts/discipline.ts"] ?? "";
  return {
    trackedFiles,
    existingFiles,
    packageScripts: Object.keys(pkg.scripts ?? {}),
    fileTexts,
    codeCorpus: codeParts.join("\n"),
    topLevelDirs: [...topLevelDirs],
    knownExtensions: [...extensions],
    breakpointCount: countBreakpointEntries(breakpoints),
    disciplineRules: disciplineRuleIds(discipline),
    dispatchTaskSchema: parseDispatchTaskSchema(fileTexts["src/index.ts"] ?? ""),
  };
}

function main(): void {
  const facts = collectFacts();
  const docs: Doc[] = [];
  for (const file of scannedFiles(facts)) {
    const text = facts.fileTexts[file];
    if (text === undefined) continue;
    docs.push({ path: file, text });
  }
  const problems = checkDocs(docs, facts);
  if (problems.length === 0) {
    console.log(`文档事实检查：${docs.length} 份文档，零漂移`);
    return;
  }
  console.error(`文档事实检查：${problems.length} 处漂移\n`);
  for (const problem of problems) {
    console.error(`  ${problem.file}:${problem.line} [${problem.kind}] ${problem.message}`);
  }
  console.error("\n修法：文档只写代码里真实存在的东西；数字别复述会漂移的事实。");
  process.exit(1);
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) main();
