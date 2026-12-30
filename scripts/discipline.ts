// 纪律检查的规则实现：这层只回答「这次改动有没有把行为写成检查」。
//
// 规则只有一份。入口（scripts/discipline-gate.ts）与 agent 钩子都调它，不各写一套。
//
//   D1 收尾清单（error）：src 有行为变更 ⇒ 必须同时长出破坏点条目与测试用例。
//
// 文档措辞不参与判定：AGENTS.md / GLOSSARY.md 是给使用者的参考，不是铁律。
// 同一约束该沉到代码与检查里，而不是靠文档兜底。

// 「行为变更」按 oxfmt 规范化后判：规范化后相同就是纯格式化（折行、import 排序），
// 不算新行为——这条是本仓破坏点锚点不被格式化打断的前提。

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type Severity = "error" | "warning";

export type FileChange = {
  path: string;
  status: "added" | "modified" | "deleted";
  before: string;
  after: string;
};

export type ChangeSet = { base: string; files: FileChange[] };

export type Violation = {
  rule: "D1";
  severity: Severity;
  message: string;
  paths: string[];
};

/** 写不出单行破坏点的功能点：结构化豁免（理由与守护都在数据里，不是散文）。 */
export type Uncovered = { feature: string; reason: string; guard: string; files: string[] };

/** 只有这些后缀走 oxfmt 规范化。 */
const SOURCE_RE = /\.(ts|tsx|js|mjs|cjs)$/;

/** 规范化器：把一份源码规范化。ok=false 表示工具跑不动（调用方要退回逐行比）。 */
export type Normalizer = (path: string, text: string) => { text: string; ok: boolean };

const OXFMT_BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "node_modules",
  ".bin",
  process.platform === "win32" ? "oxfmt.cmd" : "oxfmt",
);

/**
 * 状态机剥注释（不是正则）：单/双引号与模板字符串里的 `//`、`/*` 不动，
 * 注释换成空格（保留换行），防止 `// test(` 或块注释里的 `feature:` 被当成代码。
 * 局限：不做完整 TS 词法分析，正则字面量里未转义的 `/*` 极罕见，够用且可测。
 */
export function stripCodeComments(text: string): string {
  let out = "";
  let state: "code" | "single" | "double" | "template" | "line" | "block" = "code";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out += ch;
      } else out += " ";
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        out += "  ";
        i++;
        state = "code";
      } else out += ch === "\n" ? "\n" : " ";
      continue;
    }
    if (state !== "code") {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += text[i + 1];
        i++;
      } else if (
        (state === "single" && ch === "'") ||
        (state === "double" && ch === '"') ||
        (state === "template" && ch === "`")
      ) {
        state = "code";
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i++;
      state = "line";
    } else if (ch === "/" && next === "*") {
      out += "  ";
      i++;
      state = "block";
    } else {
      out += ch;
      if (ch === "'") state = "single";
      else if (ch === '"') state = "double";
      else if (ch === "`") state = "template";
    }
  }
  return out;
}

/** 在剥掉注释的文本里找 `const <name> = [...]` 的数组字面量区间（含方括号）。 */
function arrayLiteralSpan(text: string, name: string): { start: number; end: number } | null {
  // 跳过 `: Uncovered[]` 这类类型注解里的方括号，直接找 `= [` 的数组字面量
  const decl = new RegExp(`\\bconst\\s+${name}\\b[^=]*=\\s*\\[`);
  const m = decl.exec(text);
  if (!m) return null;
  const open = m.index + m[0].lastIndexOf("[");
  if (open < 0) return null;
  let depth = 0;
  let state: "code" | "single" | "double" | "template" = "code";
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (state !== "code") {
      if (ch === "\\") i++;
      else if (
        (state === "single" && ch === "'") ||
        (state === "double" && ch === '"') ||
        (state === "template" && ch === "`")
      )
        state = "code";
      continue;
    }
    if (ch === "'") state = "single";
    else if (ch === '"') state = "double";
    else if (ch === "`") state = "template";
    else if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return { start: open, end: i + 1 };
    }
  }
  return null;
}

/** 括号配对（在字符串外配对 `{`/`}`），返回每个顶层对象字面量的源码切片。 */
function topLevelObjects(arrayBody: string): string[] {
  const out: string[] = [];
  let start = -1;
  let depth = 0;
  let state: "code" | "single" | "double" | "template" = "code";
  for (let i = 0; i < arrayBody.length; i++) {
    const ch = arrayBody[i]!;
    if (state !== "code") {
      if (ch === "\\") i++;
      else if (
        (state === "single" && ch === "'") ||
        (state === "double" && ch === '"') ||
        (state === "template" && ch === "`")
      )
        state = "code";
      continue;
    }
    if (ch === "'") state = "single";
    else if (ch === '"') state = "double";
    else if (ch === "`") state = "template";
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        out.push(arrayBody.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

function unescapeQuoted(raw: string): string {
  return raw.replaceAll(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[^])/gs, (_all, esc: string) => {
    if (esc === "n") return "\n";
    if (esc === "r") return "\r";
    if (esc === "t") return "\t";
    if (esc.startsWith("u")) return String.fromCodePoint(Number.parseInt(esc.slice(1), 16));
    if (esc.startsWith("x")) return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
    return esc;
  });
}

function stringField(objectText: string, key: string): string {
  const m = new RegExp(`\\b${key}\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(objectText);
  return m ? unescapeQuoted(m[1]!) : "";
}

/** 从源码里提取 `test("...")` / `it("...")`（含 `t.test`）的字符串标题集合（剥注释后）。 */
export function testTitlesOf(text: string): Set<string> {
  const clean = stripCodeComments(text);
  const titles = new Set<string>();
  const re =
    /\b(?:test|it)\s*\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    const raw = m[1] ?? m[2] ?? m[3];
    if (raw !== undefined) titles.add(unescapeQuoted(raw));
  }
  return titles;
}

/** 用仓里钉的那个 oxfmt 规范化（不用 vite-plus 内置那份，免得两个事实源）。 */
export const oxfmtNormalizer: Normalizer = (path, text) => {
  if (!existsSync(OXFMT_BIN)) return { text, ok: false };
  try {
    const out = execFileSync(OXFMT_BIN, [`--stdin-filepath=${path}`], {
      input: text,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    // 注释是说明不是行为：剥掉注释，并抹掉注释行留下的纯空白行。
    return { text: stripCodeComments(out).replaceAll(/^[ \t]*\n/gm, ""), ok: true };
  } catch {
    return { text, ok: false };
  }
};

/** 破坏点表 CASES 里的条目数（剥注释后只数 CASES 数组里的 `feature:` 键）。 */
export function countBreakpointEntries(text: string): number {
  const clean = stripCodeComments(text);
  const span = arrayLiteralSpan(clean, "CASES");
  const body = span ? clean.slice(span.start, span.end) : clean;
  return (body.match(/\bfeature\s*:/g) ?? []).length;
}

/**
 * 解析 `UNCOVERABLE = [...]` 数组里的豁免条目（整段数组一起扫，多行 `files` 数组也认）。
 * 只认 UNCOVERABLE 数组块——CASES 元素里的 `files` 字段、注释里的 `files:` 都不算豁免。
 */
export function parseUncoverable(text: string): Uncovered[] {
  const clean = stripCodeComments(text);
  const span = arrayLiteralSpan(clean, "UNCOVERABLE");
  if (!span) return [];
  const entries: Uncovered[] = [];
  for (const obj of topLevelObjects(clean.slice(span.start, span.end))) {
    const fm = /\bfiles\s*:\s*\[([\s\S]*?)\]/.exec(obj);
    const files = fm
      ? [...fm[1]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => unescapeQuoted(m[1]!))
      : [];
    entries.push({
      feature: stringField(obj, "feature"),
      reason: stringField(obj, "reason"),
      guard: stringField(obj, "guard"),
      files,
    });
  }
  return entries;
}

/** 一条豁免条目只有在理由、守护、文件清单都非空时才有效。 */
export function isValidUncoverable(entry: Uncovered): boolean {
  return entry.reason.trim() !== "" && entry.guard.trim() !== "" && entry.files.length > 0;
}

/** `after` 全文中有效 UNCOVERABLE 条目覆盖的 src 文件清单（供 D1 豁免判定）。 */
export function uncoveredFilesFromText(afterText: string): string[] {
  return parseUncoverable(afterText)
    .filter(isValidUncoverable)
    .flatMap((entry) => entry.files);
}

/**
 * 校验 UNCOVERABLE 的 guard 指向真实存在的测试标题：
 * guard 写法为 `test/<文件> 的「<测试完整标题>」`（可多对，用「与」连接）。
 * reason / guard / files 非空也是硬要求。返回问题清单（空数组 = 全过）。
 */
export function uncoveredGuardProblems(
  entries: readonly Uncovered[],
  readTestFile: (path: string) => string | undefined,
): string[] {
  const problems: string[] = [];
  const titlesCache = new Map<string, Set<string> | null>();
  const titlesFor = (file: string): Set<string> | null => {
    if (!titlesCache.has(file)) {
      const src = readTestFile(file);
      titlesCache.set(file, src === undefined ? null : testTitlesOf(src));
    }
    return titlesCache.get(file) ?? null;
  };
  for (const entry of entries) {
    const label = entry.feature || "<无 feature>";
    if (entry.reason.trim() === "") problems.push(`UNCOVERABLE「${label}」缺 reason`);
    if (entry.files.length === 0) problems.push(`UNCOVERABLE「${label}」的 files 为空`);
    const pairs = [...entry.guard.matchAll(/(test\/[\w./-]+\.test\.ts)[^「\n]*「([^」]+)」/g)];
    if (entry.guard.trim() === "" || pairs.length === 0) {
      problems.push(
        `UNCOVERABLE「${label}」的 guard 必须写明 test/...test.ts 的「测试标题」：${entry.guard}`,
      );
      continue;
    }
    for (const pair of pairs) {
      const file = pair[1]!;
      const title = pair[2]!;
      const titles = titlesFor(file);
      if (titles === null) {
        problems.push(`UNCOVERABLE「${label}」guard 指向的测试文件不存在：${file}`);
      } else if (!titles.has(title)) {
        problems.push(`UNCOVERABLE「${label}」guard 指向的测试标题不存在：${file}「${title}」`);
      }
    }
  }
  return problems;
}

/** 测试用例数（先剥注释，`// test(` 不算新增用例）。 */
export function countTestCases(text: string): number {
  const countText = stripCodeComments(text);
  return (countText.match(/\b(?:test|it)\s*\(/g) ?? []).length;
}

/** 逐行 trim 后比较（oxfmt 跑不动时的回落口径）。 */
function sameLines(a: string, b: string): boolean {
  const norm = (t: string) =>
    t
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "")
      .join("\n");
  return norm(a) === norm(b);
}

/**
 * 这次改动有没有把行为写成检查。
 *
 * uncovered：结构化豁免清单（取 after 全文 UNCOVERABLE 数组里的有效条目）。
 * 命中豁免「破坏点没长」那条，但「测试没长」仍然要——豁免的是写不出单行破坏点，
 * 不是可以不给测试。
 */
export function checkDiscipline(
  cs: ChangeSet,
  opts: { normalizer?: Normalizer } = {},
): Violation[] {
  const normalize = opts.normalizer ?? oxfmtNormalizer;
  const violations: Violation[] = [];

  // ── D1：src 行为变了 ⇒ 破坏点 + 测试都要长出来 ──
  const srcFiles = cs.files.filter(
    (f) => f.path.startsWith("src/") && SOURCE_RE.test(f.path) && f.status !== "deleted",
  );
  const changedSrcFiles: FileChange[] = [];
  for (const f of srcFiles) {
    const before = normalize(f.path, f.before);
    const after = normalize(f.path, f.after);
    if (!before.ok || !after.ok) {
      violations.push({
        rule: "D1",
        severity: "warning",
        message: `oxfmt 规范化失败，退回逐行比较：${f.path}（判定可能不准）`,
        paths: [f.path],
      });
      if (!sameLines(f.before, f.after)) changedSrcFiles.push(f);
      continue;
    }
    if (before.text !== after.text) changedSrcFiles.push(f);
  }
  const semantic = changedSrcFiles.length > 0;
  if (semantic) {
    const bpChange = cs.files.find((f) => f.path === "scripts/breakpoints.ts");
    // 剥注释后整文件 before vs after 净增量：只改既有 feature / 测试标题不算新增。
    const newBreakpoints = bpChange
      ? countBreakpointEntries(bpChange.after) - countBreakpointEntries(bpChange.before)
      : 0;
    const newTests = cs.files
      .filter((f) => f.path.startsWith("test/") && f.path.endsWith(".test.ts"))
      .reduce((sum, f) => sum + (countTestCases(f.after) - countTestCases(f.before)), 0);
    const covered = bpChange ? uncoveredFilesFromText(bpChange.after) : [];
    const exempt = covered.length > 0 && changedSrcFiles.every((f) => covered.includes(f.path));
    if (newBreakpoints < 1 && !exempt) {
      violations.push({
        rule: "D1",
        severity: "error",
        message:
          "行为改了，破坏点表没长：src 有行为变更，但 scripts/breakpoints.ts 没有新增破坏点条目。一条功能点 = 一条测试 + 一条破坏点（词见 GLOSSARY）。",
        paths: ["scripts/breakpoints.ts"],
      });
    }
    if (newTests < 1) {
      violations.push({
        rule: "D1",
        severity: "error",
        message: "行为改了，测试没长：src 有行为变更，但 test/ 下没有新增测试用例。",
        paths: ["test/"],
      });
    }
  }

  return violations;
}

/** 门禁入口要读的文件内容（工作区或暂存区）。 */
export function readFileOrEmpty(path: string, cwd = process.cwd()): string {
  try {
    return readFileSync(join(cwd, path), "utf8");
  } catch {
    return "";
  }
}
