// claude 历史日志 → 归一化事件。
//
// 只认顶层 `assistant` / `user`（历史里没有 `result` 行）。三条硬规矩：
//   1. `tool_result` 永不变成 user 消息——否则每次工具返回都会把报告判成陈旧；
//   2. `Read` / `Grep` / `Glob` 不算改过（`Read` 的 result 里也带 filePath，只能按工具名白名单取）；
//   3. claude 没有结构化退出码：`is_error:true` 优先——`Exit code 0` 或无标记整条丢弃，
//      非零标记保留为失败码；非 `is_error` 时 `^Exit code N` 取 N，其余无标记前台调用按 0。
import type { SessionEvent } from "./types.ts";

interface NormalizedClaude {
  events: SessionEvent[];
  report: string | null;
  malformed: number;
}

const WRITE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);
const BACKGROUND_MARKERS = [
  "Command running in background",
  "did not complete within",
  "moved to the background",
];

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const textOf = (content: unknown): string | undefined => {
  if (typeof content === "string") return content === "" ? undefined : content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object") {
      const b = block as { type?: unknown; text?: unknown };
      if (typeof b.text === "string" && b.text !== "") parts.push(b.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
};

interface PendingTool {
  name: string;
  input: { path?: string; command?: string; runInBackground?: boolean };
  sidechain: boolean;
}

/** 一条 tool_result 对应的退出码。`undefined` = 不是收据。 */
function exitCodeOf(output: string, isError: boolean, background: boolean): number | undefined {
  const marker = /^Exit code (\d+)/.exec(output.trim());
  if (isError) {
    if (marker === null) return undefined;
    const code = Number(marker[1]);
    return code === 0 ? undefined : code;
  }
  if (marker !== null) return Number(marker[1]);
  if (background) return undefined;
  if (BACKGROUND_MARKERS.some((m) => output.includes(m))) return undefined;
  return 0;
}

export function normalizeClaude(lines: Iterable<string>): NormalizedClaude {
  const events: SessionEvent[] = [];
  const pending = new Map<string, PendingTool>();
  const messages: Array<{ text: string; sidechain: boolean }> = [];
  let malformed = 0;
  let seenUserText = false;
  let cwd: string | undefined;

  for (const line of lines) {
    if (line.trim() === "") continue;
    let record: { type?: unknown; message?: unknown; cwd?: unknown; isSidechain?: unknown };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      malformed++;
      continue;
    }
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      // 顶层不是对象（null / 数组 / 标量）⇒ 这行坏掉，算 malformed，不让它毁掉整份会话。
      malformed++;
      continue;
    }
    if (cwd === undefined) cwd = str(record.cwd);
    const type = str(record.type);
    if (type !== "assistant" && type !== "user") continue;

    const message = (record.message ?? {}) as { content?: unknown };
    const sidechain = record.isSidechain === true;
    const blocks = Array.isArray(message.content) ? message.content : [];

    for (const raw of blocks) {
      if (!raw || typeof raw !== "object") continue;
      const block = raw as {
        type?: unknown;
        text?: unknown;
        name?: unknown;
        input?: unknown;
        id?: unknown;
        tool_use_id?: unknown;
        content?: unknown;
        is_error?: unknown;
      };
      const kind = str(block.type);

      if (kind === "text") {
        const text = str(block.text);
        if (text === undefined) continue;
        if (type === "assistant") {
          messages.push({ text, sidechain });
          // 事件按流里的顺序进数组：转向（user）必须在报告（assistant）之后，
          // 否则「报告早于转向」这条判定永远看不到转向。
          events.push({
            kind: "message",
            role: "assistant",
            text,
            ...(sidechain ? { sidechain: true as const } : {}),
          });
          continue;
        }
        // 第一条 user 文本是任务本身；其余是转向。工具结果不走这条路（见下）。
        if (seenUserText) events.push({ kind: "message", role: "user", text, steer: true });
        else events.push({ kind: "message", role: "user", text });
        seenUserText = true;
        continue;
      }

      if (kind === "tool_use" && type === "assistant") {
        const id = str(block.id);
        const name = str(block.name);
        if (id === undefined || name === undefined) continue;
        const input = (block.input ?? {}) as {
          file_path?: unknown;
          notebook_path?: unknown;
          command?: unknown;
          run_in_background?: unknown;
        };
        pending.set(id, {
          name,
          input: {
            ...(str(input.file_path) !== undefined
              ? { path: str(input.file_path)! }
              : str(input.notebook_path) !== undefined
                ? { path: str(input.notebook_path)! }
                : {}),
            ...(str(input.command) !== undefined ? { command: str(input.command)! } : {}),
            ...(input.run_in_background === true ? { runInBackground: true } : {}),
          },
          sidechain,
        });
        continue;
      }

      if (kind === "tool_result" && type === "user") {
        const id = str(block.tool_use_id);
        if (id === undefined) continue;
        const tool = pending.get(id);
        pending.delete(id);
        if (tool === undefined) continue;
        const output = textOf(block.content) ?? "";
        const isError = block.is_error === true;
        if (tool.sidechain) continue;

        if (tool.name === "bash" || tool.name === "Bash") {
          // 没有命令文本的调用不是收据：空串会被下游丢掉，但它说明这次调用没记完整。
          if (tool.input.command === undefined) continue;
          const exitCode = exitCodeOf(output, isError, tool.input.runInBackground === true);
          if (exitCode === undefined) continue; // 没跑完 / 被拦下：不是收据
          events.push({
            kind: "tool",
            name: "bash",
            input: { command: tool.input.command },
            exitCode,
          });
          continue;
        }
        if (WRITE_TOOLS.has(tool.name)) {
          // 编辑失败（is_error: true）没有写盘证据，不能当路径收据；否则失败的 Edit
          // 会被判成「真的改了」，让「改了 X」的自述拿到 VERIFIED。
          if (isError) continue;
          const path = tool.input.path;
          if (path === undefined) continue;
          events.push({ kind: "tool", name: "write", input: { path } });
        }
      }
    }
  }

  const mainChain = messages.filter((m) => !m.sidechain);
  const report = mainChain.length > 0 ? mainChain[mainChain.length - 1]!.text : null;
  if (cwd !== undefined) events.unshift({ kind: "meta", cwd });

  return { events, report, malformed };
}
