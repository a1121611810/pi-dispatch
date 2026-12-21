// 写后语法校验门（孩子侧）：edit / write 成功后用 ast-grep 重新 parse 目标文件，
// 有 ERROR 节点就把文件回滚到改前内容，并把 tool_result 改写成错误，让孩子重读重试。
//
// 只认 edit / write；ast_edit 有自己的 parse-error 验红，bash 不管。
// 不支持的语言扩展名（.md/.json 等）跳过；改前文件不存在时回滚 = 删掉新文件。
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

import { parse, type Lang } from "@ast-grep/napi";

import { langOfPath } from "../ast-edit/paths.ts";

export const WRITE_GATE_ENV = "PI_DISPATCH_WRITE_GATE";
/** 写后校验门默认开（config writeGate.enabled 可关）。 */
export const DEFAULT_WRITE_GATE_ENABLED = true;

export interface PendingWrite {
  /** 调用方给的原始 path（报错文案用它）。 */
  readonly path: string;
  readonly absPath: string;
  /** 改前内容；null = 改前文件不存在（回滚 = 删除）。 */
  readonly before: string | null;
}

export type WriteGateState = Map<string, PendingWrite>;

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
  state.set(event.toolCallId, { path: rawPath, absPath, before });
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
