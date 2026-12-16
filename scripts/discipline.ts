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

import { stripComments } from "./docs-facts.ts";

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
    return { text: stripComments(out).replaceAll(/^[ \t]*\n/gm, ""), ok: true };
  } catch {
    return { text, ok: false };
  }
};

/** after 里多出来的行（before 出现过的行不重复算）。 */
export function addedLines(before: string, after: string): string[] {
  const left = new Map<string, number>();
  for (const line of before.split("\n")) left.set(line, (left.get(line) ?? 0) + 1);
  const out: string[] = [];
  for (const line of after.split("\n")) {
    const n = left.get(line) ?? 0;
    if (n > 0) left.set(line, n - 1);
    else out.push(line);
  }
  return out;
}

/** 破坏点表里的条目数（一条功能点一条）。只数 CASES 段：豁免清单不算破坏点。 */
export function countBreakpointEntries(text: string): number {
  const start = text.indexOf("const CASES");
  const body = start >= 0 ? text.slice(start) : text;
  return (body.match(/^\s*feature:/gm) ?? []).length;
}

/**
 * 新增的豁免条目覆盖了哪些文件（结构化清单里的 files: [...]）。
 *
 * 整段文本一起扫：**多行**写法（`files: [` 换行再列文件）也要认。
 * 之前按行扫，多行数组被拆散后每行单独匹配、正则永远配不上闭合的 `]`，
 * 于是那条豁免其实一直没生效——而格式化器还会把长数组折行，
 * 所以「按行扫」等于「豁免只在文件碰巧排在一行时才生效」。
 */
export function uncoveredFilesFromDiff(added: string[]): string[] {
  const out: string[] = [];
  const text = added.join("\n");
  for (const match of text.matchAll(/files:\s*\[([^\]]*)\]/g)) {
    const group = match[1] ?? "";
    for (const quoted of group.matchAll(/"([^"]+)"/g)) {
      if (quoted[1]) out.push(quoted[1]);
    }
  }
  return out;
}

/** 测试用例数。 */
export function countTestCases(text: string): number {
  return (text.match(/\b(?:test|it)\s*\(/g) ?? []).length;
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
 * uncovered：结构化豁免清单（默认取破坏点表顶部那份）。命中即豁免「破坏点没长」那条，
 * 但「测试没长」仍然要——豁免的是写不出单行破坏点，不是可以不给测试。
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
  let semantic = false;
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
      if (!sameLines(f.before, f.after)) semantic = true;
      continue;
    }
    if (before.text !== after.text) semantic = true;
  }
  if (semantic) {
    const newBreakpoints = cs.files.reduce(
      (sum, f) =>
        sum +
        (f.path === "scripts/breakpoints.ts"
          ? countBreakpointEntries(f.after) - countBreakpointEntries(f.before)
          : 0),
      0,
    );
    const newTests = cs.files
      .filter((f) => f.path.startsWith("test/") && f.path.endsWith(".test.ts"))
      .reduce((sum, f) => sum + (countTestCases(f.after) - countTestCases(f.before)), 0);
    const bpChange = cs.files.find((f) => f.path === "scripts/breakpoints.ts");
    const covered = bpChange
      ? uncoveredFilesFromDiff(addedLines(bpChange.before, bpChange.after))
      : [];
    const exempt = covered.length > 0 && srcFiles.every((f) => covered.includes(f.path));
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
