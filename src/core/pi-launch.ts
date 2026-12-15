// 单层边界的轻量拦截：识别 bash 命令里直接起 pi 的形式。
// 这是防无意识套娃的字符串匹配，不是 OS 沙箱——孩子写脚本绕过不在本函数职责内（如实标注）。
// 复用 match.ts 的 scanCommand 切段，避免 echo pi / 变量赋值里的误判。

import { scanCommand } from "./match.ts";

/** 一条命令段是不是在启动 pi CLI。 */
function segmentLaunchesPi(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
  const head = tokens[i];
  if (!head) return false;
  if (head === "pi") return true;
  if ((head === "npx" || head === "bunx") && tokens[i + 1] === "pi") return true;
  if ((head === "pnpm" || head === "yarn") && tokens[i + 1] === "exec" && tokens[i + 2] === "pi")
    return true;
  if (head === "node" || head === "bun") {
    return tokens.slice(i + 1).some((t) => /(^|\/)pi(\.js|\.mjs)?$/.test(t) || t === "pi");
  }
  return false;
}

/** 整条 bash 命令里有没有一段在起 pi。 */
export function isPiCliLaunch(command: string): boolean {
  return scanCommand(command, false).some((seg) => segmentLaunchesPi(seg.tokens));
}
