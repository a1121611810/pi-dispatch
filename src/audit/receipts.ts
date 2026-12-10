// 收据采集：归一化事件 → 三维收据（路径 / 命令 / 工具调用）。
//
// 从 verdict.ts 拆出来单独一份，不是「第二份实现」——判词链与在线面都从这里取，
// 拆开只是为了让判词链那个文件别超过 600 行（规模守卫）。
//
// 三维各自的产收据条件（口径都在 core 那一份原语里，core 与 audit 共用）：
//   路径   写类工具的 args.path + 跑通的重定向目标（规则 4）
//   命令   bash 的命令串 + 真实退出码（没码 ⇒ trusted=false）
//   工具   黑板类调用，**只有已知跑通的**（失败/未知不产可核对收据）
import { attributableRedirectTargets } from "../core/match.ts";
import { isToolReceiptTool, toolReceiptOf, type ToolCallReceipt } from "../core/tool-calls.ts";
import { normalizePath } from "./claims.ts";
import type { CommandReceipt, Receipts, SessionEvent } from "./types.ts";

/** 收据默认不留上限（`--max N` 才是显式上限）。 */
export const DEFAULT_MAX = Number.POSITIVE_INFINITY;

/** 从事件里收收据。路径保最先 N 条、命令保最近 N 条——与 core 一致。 */
export function collectReceipts(
  events: readonly SessionEvent[],
  max = DEFAULT_MAX,
): {
  receipts: Receipts;
  pathsTruncated: boolean;
  commandsTruncated: boolean;
  toolCallsTruncated: boolean;
} {
  const paths: string[] = [];
  const commands: CommandReceipt[] = [];
  const toolCalls: ToolCallReceipt[] = [];
  let pathsTruncated = false;
  let commandsTruncated = false;
  let toolCallsTruncated = false;

  for (const event of events) {
    if (event.kind !== "tool") continue;
    // 工具调用（黑板类）：第三维收据。**只有已知跑通**的调用才产收据——
    // 失败/未知都不产（toolReceiptOf 是唯一实现，与在线 parseChildStream 同一份）。
    if (isToolReceiptTool(event.name)) {
      const receipt = toolReceiptOf(event.name, event.toolOutcome ?? "unknown", event.input.args);
      if (receipt === undefined) {
        if (event.toolOutcome === "unknown") toolCallsTruncated = true;
        continue;
      }
      // 上限与命令维同一口径：先记再淘汰（留最近 N 条），撞顶丢证据 ⇒ 置位。
      toolCalls.push(receipt);
      if (toolCalls.length > max) {
        toolCalls.shift();
        toolCallsTruncated = true;
      }
      continue;
    }
    if (event.name === "write") {
      const raw = event.input.path;
      if (typeof raw !== "string" || raw === "") continue;
      const path = normalizePath(raw, event.cwd);
      if (paths.includes(path)) continue;
      if (paths.length >= max) {
        pathsTruncated = true;
        continue;
      }
      paths.push(path);
      continue;
    }
    if (event.name === "bash") {
      const command = event.input.command;
      if (typeof command !== "string" || command.trim() === "") continue;
      // shell 重定向也是写盘：`printf x > out.txt` 之后说「已写入 out.txt」不算空口。
      // Owner 口径（规则 4）：整串退 0 **且** 目标所在段可推（`attributableRedirectTargets`
      // 复用 core/match.ts 的同一份 scanCommand 段归因）——与在线 parseChildStream、
      // 裁判表 truthPathsOf 同一语义。`printf x > f || true` 整串退 0 但段不可推 ⇒ 不记；
      // 无退出码 = 不可判定 = 不产证据。
      if (event.exitCode === 0) {
        for (const target of attributableRedirectTargets(command)) {
          if (!target.known) continue;
          const path = normalizePath(target.path, event.cwd);
          if (paths.includes(path)) continue;
          if (paths.length >= max) {
            pathsTruncated = true;
            continue;
          }
          paths.push(path);
        }
      }
      commands.push({
        command,
        ...(typeof event.exitCode === "number" ? { exitCode: event.exitCode } : {}),
        trusted: typeof event.exitCode === "number",
      });
      if (commands.length > max) {
        commands.shift();
        commandsTruncated = true;
      }
    }
  }

  return {
    receipts: { paths, commands, toolCalls },
    pathsTruncated,
    commandsTruncated,
    toolCallsTruncated,
  };
}
