// 子代理只读档位（readOnly: "strict"）的孩子侧运行时契约与拒写纯函数。
// 不碰文件系统、不读全局 process.env（env 由调用方注入），供 engine 注 env、适配层挂守卫共用。

export const READ_ONLY_ENV = "PI_DISPATCH_READ_ONLY";
export const STRICT_READ_ONLY_VALUE = "strict";
export const STRICT_WRITE_BLOCK_REASON = "read-only-strict";

/** strict 下在 tool_call 边界拒写的工具（黑板写是显式契约例外，不在此列）。 */
const STRICT_BLOCKED_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "ast_edit",
  "bash",
]);

/** 环境是否声明了 strict 只读档位。 */
export function isStrictReadOnlyEnv(env: { readonly [key: string]: string | undefined }): boolean {
  return env[READ_ONLY_ENV] === STRICT_READ_ONLY_VALUE;
}

/**
 * tool_call 边界的 strict 拒写判定：非 strict 或非写工具返回 undefined（放行，不误伤）；
 * strict 下的写/shell 工具（含 codemode 经 ctx.executeTool 发出的子调用）返回 block。
 */
export function strictToolCallBlock(
  toolName: unknown,
  env: { readonly [key: string]: string | undefined },
): { block: true; reason: string } | undefined {
  if (!isStrictReadOnlyEnv(env)) return undefined;
  if (typeof toolName !== "string" || !STRICT_BLOCKED_WRITE_TOOLS.has(toolName)) return undefined;
  return {
    block: true,
    reason:
      "readOnly: strict 只读档位禁止写工具调用（ast_edit/edit/write/bash，含 codemode 间接调用）",
  };
}
