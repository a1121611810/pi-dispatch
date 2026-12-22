// 写后语法校验门（孩子侧）：
//   edit / write：成功后用 ast-grep 重新 parse 目标文件，有 ERROR 节点就把文件回滚到改前内容，
//     并把 tool_result 改写成错误，让孩子重读重试。
//   bash：tool_call 前递归快照 cwd 里的代码文件；tool_result 成功后重扫对比，
//     新增/内容变化的代码文件逐个 parse，出 ERROR 就恢复到快照内容（新增的删掉），改写 tool_result 提示用 edit。
//
// ast_edit 有自己的 parse-error 验红，不管。不支持的语言扩展名（.md/.json 等）跳过；
// 改前文件不存在时回滚 = 删掉新文件；bash 删掉的文件不回滚（删除不是语法错误）。
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

import { parse, type Lang } from "@ast-grep/napi";

import { langOfPath } from "../ast-edit/paths.ts";

export const WRITE_GATE_ENV = "PI_DISPATCH_WRITE_GATE";
/** 写后校验门默认开（config writeGate.enabled 可关）。 */
export const DEFAULT_WRITE_GATE_ENABLED = true;

/** bash 快照的扫描上限（单文件字节 / 文件个数）。 */
export const BASH_SNAPSHOT_MAX_FILE_BYTES = 512 * 1024;
export const BASH_SNAPSHOT_MAX_FILES = 2000;
const SKIP_DIRS = new Set(["node_modules", "dist"]);

export interface SnapshotLimits {
  readonly maxFileBytes?: number;
  readonly maxFiles?: number;
}

export interface BashSnapshot {
  /** cwd 相对 posix 路径 → 文件内容。 */
  readonly files: Map<string, string>;
  /** 撞到文件数上限：后面的代码文件被跳过（并置此位）。 */
  readonly truncated: boolean;
  readonly limits: { readonly maxFileBytes: number; readonly maxFiles: number };
}

export interface PendingWrite {
  readonly kind: "write";
  /** 调用方给的原始 path（报错文案用它）。 */
  readonly path: string;
  readonly absPath: string;
  /** 改前内容；null = 改前文件不存在（回滚 = 删除）。 */
  readonly before: string | null;
}

export interface PendingBash {
  readonly kind: "bash";
  readonly root: string;
  readonly snapshot: BashSnapshot;
}

export type PendingGate = PendingWrite | PendingBash;
export type WriteGateState = Map<string, PendingGate>;

/** tool_call / tool_result 事件里本门关心的字段（pi 的事件形状由适配层传进来）。 */
export interface WriteGateCallLike {
  readonly toolCallId?: unknown;
  readonly toolName?: unknown;
  readonly input?: unknown;
}

export interface WriteGateResultLike {
  readonly toolCallId?: unknown;
  readonly toolName?: unknown;
  readonly isError?: unknown;
}

export interface WriteGateReplacement {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly isError: true;
}

export interface WriteGateFs {
  readonly readFile?: (absPath: string) => string;
  readonly writeFile?: (absPath: string, text: string) => void;
  readonly removeFile?: (absPath: string) => void;
}

/** 语法坏了没有：重新 parse，有 ERROR 节点就是坏（不看措辞）。 */
export function hasSyntaxError(text: string, lang: Lang): boolean {
  return (
    parse(lang, text)
      .root()
      .findAll({ rule: { kind: "ERROR" } }).length > 0
  );
}

function isWriteTool(toolName: unknown): boolean {
  return toolName === "edit" || toolName === "write";
}

/** tool_call：按 toolCallId 记下 edit/write 目标文件的改前内容。 */
export function rememberWriteCall(
  state: WriteGateState,
  event: WriteGateCallLike,
  cwd: string,
): void {
  if (typeof event.toolCallId !== "string" || event.toolCallId === "") return;
  if (!isWriteTool(event.toolName)) return;
  const input = event.input;
  if (input === null || typeof input !== "object" || Array.isArray(input)) return;
  const rawPath = (input as { path?: unknown }).path;
  if (typeof rawPath !== "string" || rawPath === "") return;
  const absPath = resolvePath(cwd, rawPath);
  let before: string | null;
  try {
    before = readFileSync(absPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") before = null;
    else return; // 读不了改前内容（权限等）：跳过这次校验，别把「不知道」当 null 去删文件
  }
  state.set(event.toolCallId, { kind: "write", path: rawPath, absPath, before });
}

function resolveSnapshotLimits(limits: SnapshotLimits): {
  maxFileBytes: number;
  maxFiles: number;
} {
  return {
    maxFileBytes:
      limits.maxFileBytes === undefined ? BASH_SNAPSHOT_MAX_FILE_BYTES : limits.maxFileBytes,
    maxFiles: limits.maxFiles === undefined ? BASH_SNAPSHOT_MAX_FILES : limits.maxFiles,
  };
}

/**
 * 递归快照 cwd 里的代码文件（扩展名走 langOfPath）：
 * 跳过隐藏目录与 node_modules / dist，跳过符号链接、非代码文件、超过单文件上限的文件；
 * 文件数撞上限时置 truncated 并停止扫描。
 */
export function snapshotCodeFiles(cwd: string, limits: SnapshotLimits = {}): BashSnapshot {
  const resolved = resolveSnapshotLimits(limits);
  const files = new Map<string, string>();
  let truncated = false;
  const walk = (dirAbs: string, relBase: string): void => {
    if (truncated) return;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    for (const name of [...byName.keys()].sort()) {
      const entry = byName.get(name);
      if (entry === undefined) continue;
      if (truncated) return;
      if (entry.isSymbolicLink()) continue;
      const rel = relBase === "" ? name : `${relBase}/${name}`;
      if (entry.isDirectory()) {
        if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
        walk(resolvePath(dirAbs, name), rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (langOfPath(rel) === undefined) continue;
      if (files.size >= resolved.maxFiles) {
        truncated = true;
        return;
      }
      const absPath = resolvePath(dirAbs, name);
      try {
        if (statSync(absPath).size > resolved.maxFileBytes) continue;
        files.set(rel, readFileSync(absPath, "utf8"));
      } catch {
        continue;
      }
    }
  };
  walk(cwd, "");
  return { files, truncated, limits: resolved };
}

/** tool_call：bash 调用前快照 cwd 里的代码文件，按 toolCallId 挂起。 */
export function rememberBashCall(
  state: WriteGateState,
  event: WriteGateCallLike,
  cwd: string,
  limits: SnapshotLimits = {},
): void {
  if (typeof event.toolCallId !== "string" || event.toolCallId === "") return;
  if (event.toolName !== "bash") return;
  state.set(event.toolCallId, {
    kind: "bash",
    root: cwd,
    snapshot: snapshotCodeFiles(cwd, limits),
  });
}

function bashRollbackMessage(rel: string, error?: unknown): string {
  return error === undefined
    ? `bash 调用把 ${rel} 写成语法错误，已回滚该文件到调用前内容；请用 edit 工具做这处修改`
    : `bash 调用把 ${rel} 写成语法错误，但回滚失败（${(error as Error).message}）；请用 edit 工具修复`;
}

/**
 * bash 的 tool_result：重扫对比快照；新增/变化的代码文件 parse 出错就回滚（新增删除）。
 * 未变化的不 parse；删除不动；没有回滚返回 undefined（结果原样保留）。
 */
export function checkBashResult(
  root: string,
  before: BashSnapshot,
  fs: WriteGateFs = {},
): WriteGateReplacement | undefined {
  const after = snapshotCodeFiles(root, before.limits);
  const messages: string[] = [];
  for (const [rel, content] of after.files) {
    const old = before.files.get(rel);
    if (old === content) continue;
    const lang = langOfPath(rel);
    if (lang === undefined) continue;
    if (!hasSyntaxError(content, lang)) continue;
    const absPath = resolvePath(root, rel);
    try {
      if (old === undefined) {
        const remove =
          fs.removeFile === undefined ? (target: string) => rmSync(target) : fs.removeFile;
        remove(absPath);
      } else {
        const write =
          fs.writeFile === undefined
            ? (target: string, value: string) => writeFileSync(target, value, "utf8")
            : fs.writeFile;
        write(absPath, old);
      }
      messages.push(bashRollbackMessage(rel));
    } catch (error) {
      messages.push(bashRollbackMessage(rel, error));
    }
  }
  if (messages.length === 0) return undefined;
  return { content: [{ type: "text", text: messages.join("\n") }], isError: true };
}

/**
 * tool_result：成功的 edit/write 之后检查写出的文件。
 * 坏语法 ⇒ 回滚该文件，返回替换用的 tool_result 覆盖（isError=true）。
 * 其他情况返回 undefined（保持原结果）。返回里不含 structuredContent —— pi 按它自己的
 * 契约「只换 content 不带 structuredContent 就丢 structuredContent」，不留旧残留。
 */
export function checkWriteResult(
  state: WriteGateState,
  event: WriteGateResultLike,
  fs: WriteGateFs = {},
): WriteGateReplacement | undefined {
  if (typeof event.toolCallId !== "string") return undefined;
  const pending = state.get(event.toolCallId);
  if (pending === undefined) return undefined;
  state.delete(event.toolCallId);
  if (pending.kind === "bash") {
    if (event.toolName !== "bash") return undefined;
    if (event.isError === true) return undefined;
    return checkBashResult(pending.root, pending.snapshot, fs);
  }
  if (!isWriteTool(event.toolName)) return undefined;
  if (event.isError === true) return undefined;
  const lang = langOfPath(pending.absPath);
  if (lang === undefined) return undefined;
  const read =
    fs.readFile === undefined ? (absPath: string) => readFileSync(absPath, "utf8") : fs.readFile;
  let text: string;
  try {
    text = read(pending.absPath);
  } catch {
    return undefined; // 文件已不在 / 读不回：没得校验，不误报
  }
  if (!hasSyntaxError(text, lang)) return undefined;
  const base = `写后语法校验失败：${pending.path} 解析出错，已回滚这次写入；请重读该文件后重试`;
  try {
    if (pending.before === null) {
      const remove =
        fs.removeFile === undefined
          ? (absPath: string) => rmSync(absPath, { force: true })
          : fs.removeFile;
      remove(pending.absPath);
    } else {
      const write =
        fs.writeFile === undefined
          ? (absPath: string, value: string) => writeFileSync(absPath, value, "utf8")
          : fs.writeFile;
      write(pending.absPath, pending.before);
    }
  } catch (error) {
    return {
      content: [{ type: "text", text: `${base}（但回滚失败：${(error as Error).message}）` }],
      isError: true,
    };
  }
  return { content: [{ type: "text", text: base }], isError: true };
}
