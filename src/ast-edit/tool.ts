// ast_edit 工具：AST 结构化重写的两阶段执行。
//
// 第一次调用（只给 ops + paths）只回预览 diff、不落盘；proposal 挂在会话状态。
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

export const AST_EDIT_PARAMETERS = {
  type: "object",
  properties: {
    ops: {
      type: "array",
      description:
        "重写操作：pat = ast-grep 模式（$X 元变量），out = 替换文本（$X 代入命中节点文本；空串 = 删除节点）。重叠编辑/结果解析失败会被拒绝。",
      items: {
        type: "object",
        properties: {
          pat: { type: "string", description: "ast-grep 模式，如 const $A = $B" },
          out: { type: "string", description: "替换文本；$X 元变量；空串表示删除" },
        },
        required: ["pat", "out"],
      },
    },
    paths: {
      type: "array",
      description: "文件、目录或 glob（相对 cwd；cwd 之外的路径被拒；目录/glob 遵循 .gitignore）。",
      items: { type: "string" },
    },
    resolve: {
      type: "string",
      description:
        "第二阶段：写盘。第一次只给 ops+paths 时回预览 diff 不落盘；确认后带 resolve 再调一次才写盘。写入前重跑改写比对命中数，对不上报 stalePreview 拒绝。",
    },
  },
  required: [],
} as const;

export interface AstEditRuntime {
  readonly cwd: string;
  readonly maxFiles: number;
  readonly maxCharsPerFile: number;
}

export interface PlannedFile {
  /** cwd 相对路径（posix 分隔）。 */
  readonly path: string;
  readonly absPath: string;
  readonly lang: Lang;
  readonly before: string;
  readonly after: string;
  readonly replaced: number;
  readonly diff: string;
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

const MAX_DIFF_LINES = 200;
const MAX_DIFF_HEAD = 100;

/** 预览 diff：整段改动按 -/+ 列出；过长只留头尾（预览不是全文）。 */
export function previewDiff(path: string, before: string, after: string): string {
  if (before === after) return "";
  const removed = before.split("\n").map((line) => `-${line}`);
  const added = after.split("\n").map((line) => `+${line}`);
  const body = [...removed, ...added];
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  if (body.length > MAX_DIFF_LINES) {
    const head = body.slice(0, MAX_DIFF_HEAD);
    const tail = body.slice(-(MAX_DIFF_LINES - MAX_DIFF_HEAD));
    lines.push(...head, `…（省略 ${body.length - MAX_DIFF_LINES} 行）`, ...tail);
  } else {
    lines.push(...body);
  }
  return lines.join("\n");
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
      diff: previewDiff(rel, before, result.text),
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
          written: applied.written,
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
      return {
        ok: true,
        phase: "preview",
        replaced: planned.proposal.replaced,
        files: planned.proposal.files.map((file) => ({
          path: file.path,
          replaced: file.replaced,
          diff: file.diff,
        })),
        hint: '预览未落盘：确认后带 { "resolve": "<理由>" } 再调一次 ast_edit 写盘',
      };
    },
  };
}
