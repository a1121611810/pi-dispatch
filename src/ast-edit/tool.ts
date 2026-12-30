// ast_edit 工具：AST 结构化重写的两阶段执行。
//
// 第一次调用（只给 ops + paths）只回摘要预览（不落盘、默认不回 diff）；proposal 挂在会话状态。
// diff:true 才回行级 diff（只列变化行 ± 上下文，单文件与总量都有字符上限）。
// 第二次调用带 resolve 才写盘：写前重跑同一批 rewrite，逐文件比对 replaced 计数——
// 对不上报 stalePreview 拒绝（预览之后文件变了，预览已经不是用户看的那个）。
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Lang } from "@ast-grep/napi";

import { langOfPath, resolveTargets } from "./paths.ts";
import { rewriteText, type RewriteOp } from "./rewrite.ts";

export const AST_EDIT_TOOL_NAME = "ast_edit";
/** 孩子进程里带这个 env 才有 ast_edit 工具（内容是 JSON：{maxFiles, maxCharsPerFile}）。 */
export const AST_EDIT_ENV = "PI_DISPATCH_AST_EDIT";
export const AST_EDIT_DEFAULT_MAX_FILES = 1000;
export const AST_EDIT_DEFAULT_MAX_CHARS_PER_FILE = 200_000;

/** 工具描述（≤200 字符）：两阶段语义 + diff 开关。 */
export const AST_EDIT_DESCRIPTION =
  "AST 结构化重写（ast-grep）。两阶段：先给 ops+paths 预览不落盘（默认只回摘要，diff:true 回行级 diff）；确认后带 resolve 再调一次才写盘，写前重跑，命中数变了报 stalePreview 拒绝。";

export const AST_EDIT_PARAMETERS = {
  type: "object",
  properties: {
    ops: {
      type: "array",
      description:
        "重写操作：pat 是 ast-grep 模式（$X 元变量），out 是替换文本（$X 代入命中文本，空串删除节点）。",
      items: {
        type: "object",
        properties: {
          pat: { type: "string", description: "ast-grep 模式，如 const $A = $B。" },
          out: { type: "string", description: "替换文本；$X 元变量；空串表示删除。" },
        },
        required: ["pat", "out"],
      },
    },
    paths: {
      type: "array",
      description: "文件、目录或 glob（相对 cwd，cwd 之外被拒，目录/glob 遵循 .gitignore）。",
      items: { type: "string" },
    },
    diff: {
      type: "boolean",
      description:
        "true 才回行级 diff（只列变化行 ± 上下文；有单文件与总量字符上限，截断标 …truncated）。",
    },
    resolve: {
      type: "string",
      description: "第二阶段：先预览，确认后带 resolve 再调一次才写盘（写前重跑核对命中数）。",
    },
  },
  required: [],
} as const;

export interface AstEditRuntime {
  readonly cwd: string;
  readonly maxFiles: number;
  readonly maxCharsPerFile: number;
  /** 可选写入门（每次调用实时判定，如 strict 只读拒写）；缺省允许以保留非 strict 合法写。 */
  readonly canWrite?: () => boolean;
}

export interface PlannedFile {
  /** cwd 相对路径（posix 分隔）。 */
  readonly path: string;
  readonly absPath: string;
  readonly lang: Lang;
  readonly before: string;
  readonly after: string;
  readonly replaced: number;
}

export interface AstEditProposal {
  readonly ops: readonly RewriteOp[];
  readonly files: readonly PlannedFile[];
  readonly replaced: number;
}

export type PlanOutcome =
  | { readonly ok: true; readonly proposal: AstEditProposal }
  | { readonly ok: false; readonly reason: string; readonly message: string };

export type ApplyOutcome =
  | { readonly ok: true; readonly written: readonly string[]; readonly replaced: number }
  | { readonly ok: false; readonly reason: string; readonly message: string };

const MAX_FILE_DIFF_CHARS = 2000;
const MAX_TOTAL_DIFF_CHARS = 16_000;
const TRUNCATED_MARK = "…truncated";
const CONTEXT_LINES = 1;
const MAX_SAMPLES_PER_FILE = 2;
const MAX_SAMPLE_LINE_CHARS = 160;
/** 默认摘要里所有文件 samples 的总字符预算（按文件数均分，保证 40 文件响应 ≤ ~6k）。 */
const TOTAL_SAMPLE_CHARS = 3000;

interface DiffLine {
  readonly kind: "same" | "del" | "add";
  readonly text: string;
}

/** Myers 行级 diff：返回 del/add/same 操作序列；不会丢行、不会多行（测试用 LCS 最小编辑数对账）。 */
export function diffLines(a: readonly string[], b: readonly string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text) => ({ kind: "add" as const, text }));
  if (m === 0) return a.map((text) => ({ kind: "del" as const, text }));
  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  outer: for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (a[x] !== undefined && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        break outer;
      }
    }
  }
  const out: DiffLine[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d -= 1) {
    const prev = trace[d]!;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prev[offset + k - 1]! < prev[offset + k + 1]!)) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push({ kind: "same", text: a[x - 1]! });
      x -= 1;
      y -= 1;
    }
    if (x === prevX) {
      out.push({ kind: "add", text: b[y - 1]! });
      y -= 1;
    } else {
      out.push({ kind: "del", text: a[x - 1]! });
      x -= 1;
    }
  }
  // d 降到 0 时落在初始对角线上（x === y）：剩下的都是公共前缀
  for (let i = x - 1; i >= 0; i -= 1) {
    out.push({ kind: "same", text: a[i]! });
  }
  return out.reverse();
}

/** 行级预览 diff：只列变化行（± CONTEXT_LINES 行上下文），不贴整份文件；没变化返回空串。 */
export function previewDiff(before: string, after: string): string {
  if (before === after) return "";
  const ops = diffLines(before.split("\n"), after.split("\n"));
  const keep = new Set<number>();
  ops.forEach((op, index) => {
    if (op.kind === "same") return;
    const from = Math.max(0, index - CONTEXT_LINES);
    const to = Math.min(ops.length, index + CONTEXT_LINES + 1);
    for (let j = from; j < to; j += 1) keep.add(j);
  });
  const out: string[] = [];
  let inHunk = false;
  ops.forEach((op, index) => {
    if (!keep.has(index)) {
      inHunk = false;
      return;
    }
    if (!inHunk) {
      out.push("@@");
      inHunk = true;
    }
    const prefix = op.kind === "same" ? " " : op.kind === "del" ? "-" : "+";
    out.push(`${prefix}${op.text}`);
  });
  return out.join("\n");
}

export function clipDiff(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const keep = Math.max(0, limit - TRUNCATED_MARK.length);
  return { text: `${text.slice(0, keep)}${TRUNCATED_MARK}`, truncated: true };
}

export interface PreviewFileSample {
  readonly before: string;
  readonly after: string;
}

/** 单行示例截到 ≤160 字符：超长把尾部换成 …（总长仍不超过上限）。 */
export function clipSampleLine(line: string): string {
  if (line.length <= MAX_SAMPLE_LINE_CHARS) return line;
  return `${line.slice(0, MAX_SAMPLE_LINE_CHARS - 1)}…`;
}

/** 取 1–2 条单行改动示例：按 diff 变化块把删行/增行成对（缺的一侧填空串）。 */
export function samplePairs(before: string, after: string): PreviewFileSample[] {
  const ops = diffLines(before.split("\n"), after.split("\n"));
  const samples: PreviewFileSample[] = [];
  let dels: string[] = [];
  let adds: string[] = [];
  const flush = (): void => {
    const count = Math.min(
      Math.max(dels.length, adds.length),
      MAX_SAMPLES_PER_FILE - samples.length,
    );
    for (let i = 0; i < count; i += 1) {
      const oldLine = clipSampleLine(i < dels.length ? dels[i]! : "");
      const newLine = clipSampleLine(i < adds.length ? adds[i]! : "");
      // 删行留下的空行配对（""/""）不是有意义的改动示例
      if (oldLine === "" && newLine === "") continue;
      samples.push({ before: oldLine, after: newLine });
    }
    dels = [];
    adds = [];
  };
  for (const op of ops) {
    if (op.kind === "del") {
      dels.push(op.text);
      continue;
    }
    if (op.kind === "add") {
      adds.push(op.text);
      continue;
    }
    flush();
  }
  flush();
  return samples;
}

/** 预览响应：默认 {path, replaced, samples} 摘要（samples 每文件有预算）；wantDiff 才挂行级 diff。 */
function previewFiles(
  files: readonly PlannedFile[],
  wantDiff: boolean,
): { files: Array<Record<string, unknown>>; diffTruncated: boolean; samplesTruncated: boolean } {
  let samplesTruncated = false;
  if (wantDiff) {
    let budget = MAX_TOTAL_DIFF_CHARS;
    let diffTruncated = false;
    const withDiff = files.map((file) => {
      const clipped = clipDiff(
        previewDiff(file.before, file.after),
        Math.min(MAX_FILE_DIFF_CHARS, budget),
      );
      budget -= clipped.text.length;
      if (clipped.truncated) diffTruncated = true;
      return { path: file.path, replaced: file.replaced, diff: clipped.text };
    });
    return { files: withDiff, diffTruncated, samplesTruncated };
  }
  const perFileBudget = Math.floor(TOTAL_SAMPLE_CHARS / files.length);
  const summary = files.map((file) => {
    const candidates = samplePairs(file.before, file.after);
    const selected: PreviewFileSample[] = [];
    for (const sample of candidates) {
      const next = [...selected, sample];
      if (JSON.stringify(next).length <= perFileBudget) selected.push(sample);
      else break;
    }
    if (selected.length < candidates.length) samplesTruncated = true;
    return { path: file.path, replaced: file.replaced, samples: selected };
  });
  return { files: summary, diffTruncated: false, samplesTruncated };
}

/** 只读阶段：解析目标、读文件、跑 rewrite、生成预览；不落盘。 */
export function planAstEdit(
  runtime: AstEditRuntime,
  ops: readonly RewriteOp[],
  paths: readonly string[],
): PlanOutcome {
  const targets = resolveTargets(runtime.cwd, paths, runtime.maxFiles);
  if (!targets.ok) return { ok: false, reason: targets.reason, message: targets.message };
  const files: PlannedFile[] = [];
  let replaced = 0;
  for (const rel of targets.files) {
    const absPath = resolve(runtime.cwd, rel);
    const lang = langOfPath(rel);
    if (lang === undefined) continue;
    let before = "";
    try {
      const size = statSync(absPath).size;
      if (size > runtime.maxCharsPerFile) {
        return {
          ok: false,
          reason: "too-large",
          message: `${rel} 大小 ${size} 字节，超过 maxCharsPerFile=${runtime.maxCharsPerFile}`,
        };
      }
      before = readFileSync(absPath, "utf8");
    } catch (error) {
      return {
        ok: false,
        reason: "read-error",
        message: `读不了 ${rel}：${(error as Error).message}`,
      };
    }
    const result = rewriteText(lang, before, ops);
    if (!result.ok) {
      // 目录/glob 批次里没命中的文件自然跳过；非法 pattern、重叠、坏语法是硬错误。
      if (result.reason === "no-match") continue;
      return {
        ok: false,
        reason: result.reason,
        message: `${result.detail}：${rel}`,
      };
    }
    files.push({
      path: rel,
      absPath,
      lang,
      before,
      after: result.text,
      replaced: result.replaced,
    });
    replaced += result.replaced;
  }
  if (files.length === 0) {
    return { ok: false, reason: "no-match", message: "没有任何目标文件命中这些 op" };
  }
  return { ok: true, proposal: { ops, files, replaced } };
}

/** 第二阶段：重跑同一批 rewrite 比对 replaced 计数；全对上才写盘（任一不一致整批不写）。 */
export function applyAstEdit(proposal: AstEditProposal): ApplyOutcome {
  const writes: Array<{ file: PlannedFile; text: string }> = [];
  let replaced = 0;
  for (const file of proposal.files) {
    let current = "";
    try {
      current = readFileSync(file.absPath, "utf8");
    } catch {
      return { ok: false, reason: "stalePreview", message: `文件读不到：${file.path}` };
    }
    const fresh = rewriteText(file.lang, current, proposal.ops);
    if (!fresh.ok) {
      return {
        ok: false,
        reason: "stalePreview",
        message: `重跑失败（${fresh.reason}）：${file.path}`,
      };
    }
    if (fresh.replaced !== file.replaced) {
      return {
        ok: false,
        reason: "stalePreview",
        message: `预览过期：${file.path} 重跑命中 ${fresh.replaced} 处，预览时是 ${file.replaced} 处`,
      };
    }
    writes.push({ file, text: fresh.text });
    replaced += fresh.replaced;
  }
  for (const write of writes) {
    writeFileSync(write.file.absPath, write.text, "utf8");
  }
  return { ok: true, written: proposal.files.map((file) => file.path), replaced };
}

function parseOps(raw: unknown): RewriteOp[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const ops: RewriteOp[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return undefined;
    const record = item as Record<string, unknown>;
    if (
      typeof record.pat !== "string" ||
      record.pat.trim() === "" ||
      typeof record.out !== "string"
    ) {
      return undefined;
    }
    ops.push({ pat: record.pat, out: record.out });
  }
  return ops;
}

function parsePaths(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const paths: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim() === "") return undefined;
    paths.push(item);
  }
  return paths;
}

export interface AstEditSession {
  execute(args: unknown): Record<string, unknown>;
}

/** 会话级状态机：预览挂起 → resolve 写盘；同一会话只挂一个待确认 proposal。 */
export function createAstEditSession(runtime: AstEditRuntime): AstEditSession {
  let pending: AstEditProposal | undefined;
  return {
    execute(rawArgs: unknown): Record<string, unknown> {
      if (runtime.canWrite?.() === false) {
        return {
          ok: false,
          reason: "read-only-strict",
          message: "strict 只读档位禁止 ast_edit（预览与写盘均拒绝）",
        };
      }
      const args =
        rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      const resolveReason = args.resolve;
      if (typeof resolveReason === "string" && resolveReason.trim() !== "") {
        if (pending === undefined) {
          return {
            ok: false,
            reason: "no-proposal",
            message: "没有待确认的预览：先不带 resolve 调一次 ast_edit",
          };
        }
        const applied = applyAstEdit(pending);
        if (!applied.ok) return { ...applied };
        pending = undefined;
        return {
          ok: true,
          phase: "applied",
          resolve: resolveReason,
          writtenCount: applied.written.length,
          replaced: applied.replaced,
        };
      }
      const ops = parseOps(args.ops);
      if (ops === undefined) {
        return {
          ok: false,
          reason: "bad-args",
          message: "ops 必须是非空数组，每项 { pat: string, out: string }",
        };
      }
      const paths = parsePaths(args.paths);
      if (paths === undefined) {
        return { ok: false, reason: "bad-args", message: "paths 必须是非空字符串数组" };
      }
      const planned = planAstEdit(runtime, ops, paths);
      if (!planned.ok) return { ok: false, reason: planned.reason, message: planned.message };
      pending = planned.proposal;
      const preview = previewFiles(planned.proposal.files, args.diff === true);
      return {
        ok: true,
        phase: "preview",
        replaced: planned.proposal.replaced,
        files: preview.files,
        ...(preview.diffTruncated ? { diffTruncated: true } : {}),
        ...(preview.samplesTruncated ? { samplesTruncated: true } : {}),
        hint: "预览未落盘：确认后带 resolve 再调一次 ast_edit 写盘（diff:true 才回行级 diff）",
      };
    },
  };
}
