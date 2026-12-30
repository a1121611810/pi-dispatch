export const MAX_TRACE_BYTES = 16 * 1024 * 1024;

/**
 * trace 落盘脱敏：精确替换环境 secret 值（长值优先，短于 6 字符不替换防误伤普通文本），
 * 再掩码 Authorization Bearer、api_key/token 参数与 URL 内嵌口令。
 */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  const secrets = Object.values(env)
    .filter((v): v is string => typeof v === "string" && v.length >= 6)
    .sort((a, b) => b.length - a.length);
  for (const secret of new Set(secrets)) {
    if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
  }
  out = out
    .replaceAll(/\b(Authorization\s*[:=]\s*Bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
    .replaceAll(
      /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|password)\s*["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi,
      "$1[REDACTED]",
    )
    .replaceAll(/:\/\/([^:/\s@]+):([^@\s]+)@/g, "://$1:[REDACTED]@");
  return out;
}

/** 脱敏并按 UTF-8 字节上限保留完整行；超限只置 truncated，不影响在线 delivery。 */
export function redactTraceText(
  raw: string,
  maxBytes = MAX_TRACE_BYTES,
  env: NodeJS.ProcessEnv = process.env,
): { text: string; truncated: boolean } {
  const redacted = redactSecrets(raw, env);
  if (Buffer.byteLength(redacted, "utf8") <= maxBytes) return { text: redacted, truncated: false };
  const lines = redacted.split("\n");
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    const next = Buffer.byteLength(line + "\n", "utf8");
    if (bytes + next > maxBytes) break;
    kept.push(line);
    bytes += next;
  }
  return { text: kept.length > 0 ? `${kept.join("\n")}\n` : "", truncated: true };
}
