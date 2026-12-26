// 会话内存私有 token：只在同一 pi 进程的两个扩展产物（dist/index.js 与 dist/audit-extension.js）
// 之间共享，用 Symbol.for 避免各自打包后产生两份模块状态。不落盘、不进环境变量、不传给子进程。
const SESSION_TOKEN_KEY = Symbol.for("pi-dispatch.audit-session-token");

type GlobalWithToken = Record<symbol, unknown>;

/** 当前活动会话的私有 token；undefined = 尚无活动会话或会话已清理。 */
export function getAuditSessionToken(): string | undefined {
  const value = (globalThis as GlobalWithToken)[SESSION_TOKEN_KEY];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** 设置（或清除）当前会话 token。 */
export function setAuditSessionToken(token: string | undefined): void {
  const global = globalThis as GlobalWithToken;
  if (token === undefined || token === "") delete global[SESSION_TOKEN_KEY];
  else global[SESSION_TOKEN_KEY] = token;
}

/** 仅当仍是自己设置的 token 时清除，避免旧会话 cleanup 抹掉新会话 token。 */
export function clearAuditSessionToken(token: string): void {
  if (getAuditSessionToken() === token) setAuditSessionToken(undefined);
}
