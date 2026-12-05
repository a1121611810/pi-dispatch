// 纪律检查的规则实现：这层只回答「这次改动有没有把行为写成检查」。
//
// 规则只有一份。入口（scripts/discipline-gate.ts）与 agent 钩子都调它，不各写一套。
//
//   D1 收尾清单（error）：src 有行为变更 ⇒ 必须同时长出破坏点条目与测试用例。
//   D2 段落检查（error）：指令层文件新增规范措辞，而这次改动没落地地基 ⇒ 判红。
//
// 「行为变更」按 oxfmt 规范化后判：规范化后相同就是纯格式化（折行、import 排序），
// 不算新行为——这条是本仓 487 条破坏点锚点不被格式化打断的前提。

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
  rule: "D1" | "D2";
  severity: Severity;
  message: string;
  paths: string[];
};

/** 写不出单行破坏点的功能点：结构化豁免（理由与守护都在数据里，不是散文）。 */
export type Uncovered = { feature: string; reason: string; guard: string; files: string[] };

/** 只有这些后缀走 oxfmt 规范化。 */
const SOURCE_RE = /\.(ts|tsx|js|mjs|cjs)$/;

/** 指令层文件：只有这些的规范性措辞算 D2（规格与历史记录允许写规范）。 */
export const NORMATIVE_FILES = ["AGENTS.md", "GLOSSARY.md"];

/** 地基：倒金字塔里提示词层下面的那几层（代码库 / 静态分析 / 验证）。 */
export const GROUND_FLOOR_CONFIGS = [
  ".oxlintrc.json",
  ".oxfmtrc.json",
  "package.json",
  "tsconfig.json",
];

/** 这个路径是不是地基（提示词层以外、沉得下去的那几层）。 */
export function isGroundFloor(path: string): boolean {
  if (path.startsWith("src/")) return true;
  if (path.startsWith("scripts/") || path.startsWith("test/")) return true;
  return GROUND_FLOOR_CONFIGS.includes(path);
}

/** 规范性措辞：写成段落而不是检查，就会命中这里。 */
const NORMATIVE_RE = /必须|不许|不准|禁止|应当|应该|不要|切勿|一律/;

/**
 * 这行有没有点名它针对的东西（命令 / 路径 / 配置项）：反引号里的内容，或全大写标识符。
 * 点名了 = 它压在一个具体事实上（环境事实，或某条真检查），不算悬空段落。
 */
export function isAnchored(line: string): boolean {
  if (/`[^`]+`/.test(line)) return true;
  return /\b[A-Z][A-Z0-9_]{2,}\b/.test(line);
}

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
    return { text: out, ok: true };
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

/** 新增的豁免条目覆盖了哪些文件（结构化清单里的 files: [...] 一行）。 */
export function uncoveredFilesFromDiff(added: string[]): string[] {
  const out: string[] = [];
  for (const line of added) {
    const match = line.match(/files:\s*\[([^\]]*)\]/);
    if (!match) continue;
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

/** 新增行里的规范性措辞（跳过代码块内行与表格分隔行）。 */
export function findNormativeLines(path: string, lines: string[]): string[] {
  if (!NORMATIVE_FILES.includes(path)) return [];
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (/^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes("-")) continue;
    if (NORMATIVE_RE.test(trimmed)) out.push(trimmed);
  }
  return out;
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

  // ── D2：规范写成了段落，而不是检查（倒金字塔：提示词层不许单独兜底） ──
  const addedCheck = cs.files.some((f) => isGroundFloor(f.path) && f.after !== f.before);
  if (!addedCheck) {
    for (const f of cs.files) {
      for (const line of findNormativeLines(f.path, addedLines(f.before, f.after))) {
        if (isAnchored(line)) continue;
        violations.push({
          rule: "D2",
          severity: "error",
          message: `提示词层单独兜底：${f.path} ——「${line}」。这段规范既没点名它针对的东西（命令 / 路径 / 配置项），这次改动也没落地地基（src/ 代码、scripts/ 检查、test/ 用例、lint/fmt 配置）。倒金字塔：同一约束只兜底一层，先沉到代码库/静态分析/验证层。`,
          paths: [f.path],
        });
      }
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
