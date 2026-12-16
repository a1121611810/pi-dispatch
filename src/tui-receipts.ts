// 9 个父方工具的单行语义回执：结构化 Component（纯 render(width) 接口，零 pi-tui 运行时依赖）。
// 模型侧 content 逐字节不变；展开态（ctrl+o）只读 result.details / 解析后的 JSON。

import { renderDoneWhenLine } from "./core/done-when.ts";
import { truncateToWidth } from "./tui-board.ts";

export const PARENT_TOOL_NAMES = [
  "dispatch_task",
  "dispatch_list",
  "dispatch_playbook",
  "dispatch_blackboard",
  "dispatch_read",
  "dispatch_steer",
  "dispatch_review",
  "dispatch_resume",
  "dispatch_stop",
] as const;

export type ParentToolName = (typeof PARENT_TOOL_NAMES)[number];

/** 与 pi-tui Component 结构兼容的最小组件：不 import 未提升的 pi-tui 包。 */
export interface ReceiptComponent {
  render(width: number): string[];
  invalidate(): void;
}

export function linesComponent(lines: readonly string[]): ReceiptComponent {
  return {
    invalidate(): void {},
    render(width: number): string[] {
      return width > 0 ? lines.map((line) => truncateToWidth(line, width)) : [...lines];
    },
  };
}

interface ToolResultLike {
  content?: Array<{ type: string; text?: string }>;
  details?: unknown;
  isError?: boolean;
}

interface RenderContextLike {
  state?: { receiptDone?: boolean };
  args?: Record<string, unknown>;
}

function parsePayload(result: ToolResultLike): Record<string, unknown> {
  const details =
    result.details !== null && typeof result.details === "object" && !Array.isArray(result.details)
      ? (result.details as Record<string, unknown>)
      : {};
  const text = result.content?.find((c) => c.type === "text")?.text;
  if (!text) return details;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? { ...details, ...(value as Record<string, unknown>) }
      : details;
  } catch {
    return details;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function shortId(value: unknown): string {
  const id = str(value) ?? "";
  return id ? `#${id.slice(0, 8)}` : "";
}

function errorOf(payload: Record<string, unknown>, result: ToolResultLike): string | undefined {
  const err = str(payload.error);
  if (err) return err;
  if (payload.ok === false) return "操作被拒绝";
  if (result.isError) return "工具执行失败";
  return undefined;
}

function receiptLine(
  name: ParentToolName,
  args: Record<string, unknown>,
  payload: Record<string, unknown>,
  result: ToolResultLike,
): string {
  const err = errorOf(payload, result);
  const id = shortId(payload.taskId ?? args.taskId);
  if (err) return `✕ ${labelOf(name)} ${id} · ${err}`;
  switch (name) {
    case "dispatch_task": {
      if (payload.status === "queued") {
        const dw = Array.isArray(args.doneWhen) ? ` · 验收 ${args.doneWhen.length} 条` : "";
        const wt = args.isolation === "worktree" ? " · worktree" : "";
        return `✓ 派任务 ${id} · 排队${wt}${dw}`;
      }
      if (typeof payload.status === "string") {
        const dur = num(payload.durationMs);
        return `✓ 派任务 ${id} · ${payload.status}${dur !== undefined ? ` · ${Math.round(dur / 1000)}s` : ""}`;
      }
      return `✓ 派任务 ${id} · 已受理`;
    }
    case "dispatch_list": {
      const records = Array.isArray(payload.records) ? payload.records : [];
      const count = (s: string): number =>
        records.filter(
          (r) => r !== null && typeof r === "object" && (r as { status?: unknown }).status === s,
        ).length;
      return `✓ 查任务 · 共 ${num(payload.total) ?? records.length} 条 · 待审 ${count("awaiting_review")} · 进行中 ${count("running") + count("stopping")} · 排队 ${count("queued")}`;
    }
    case "dispatch_playbook": {
      const action = str(args.action) ?? "read";
      if (payload.exists === false) return "✓ 经验手册 · 尚未生成（先跑 refresh）";
      if (action === "refresh")
        return `✓ 经验手册 · 刷新 ${num(payload.selected) ?? 0} 条（保留手动 ${num(payload.manualKept) ?? 0} 条）`;
      if (action === "prune") return `✓ 经验手册 · 重裁保留 ${num(payload.kept) ?? 0} 条`;
      return `✓ 经验手册 · ${num(payload.entries) ?? 0} 条`;
    }
    case "dispatch_blackboard": {
      const notes = Array.isArray(payload.notes) ? payload.notes.length : 0;
      return `✓ 读黑板 · ${notes} 条留言（trust=unverified）`;
    }
    case "dispatch_read": {
      const total = num(payload.totalLines);
      const from = num(payload.from);
      const to = num(payload.to);
      const span =
        from !== undefined && to !== undefined
          ? `第 ${from}–${to} 行（共 ${total ?? "?"} 行）`
          : `共 ${total ?? "?"} 行`;
      return `✓ 读产出 ${id} · ${span} · 带行锚`;
    }
    case "dispatch_steer":
      return `✓ 转向 ${id} · seq ${num(payload.seq) ?? "?"} 已写入信箱（送达看结束通知）`;
    case "dispatch_review": {
      const verdict = str(payload.deliverable) ?? "";
      if (args.decision === "redo")
        return `↺ 审任务 ${id} · 已打回${verdict ? ` · 判词 ${verdict}` : ""} · 原 session 续跑`;
      return `✓ 审任务 ${id} · 已通过${verdict ? ` · 判词 ${verdict}` : ""}`;
    }
    case "dispatch_resume":
      return `✓ 恢复任务 ${id} · 原 session 续跑（已重新排队）`;
    case "dispatch_stop":
      return payload.status === "paused"
        ? `Ⅱ 停任务 ${id} · 已暂停（保留 session）`
        : `✓ 停任务 ${id} · 已取消`;
  }
}

function labelOf(name: ParentToolName): string {
  switch (name) {
    case "dispatch_task":
      return "派任务";
    case "dispatch_list":
      return "查任务";
    case "dispatch_playbook":
      return "经验手册";
    case "dispatch_blackboard":
      return "读黑板";
    case "dispatch_read":
      return "读产出";
    case "dispatch_steer":
      return "转向";
    case "dispatch_review":
      return "审任务";
    case "dispatch_resume":
      return "恢复任务";
    case "dispatch_stop":
      return "停任务";
  }
}

function pendingLine(name: ParentToolName, args: Record<string, unknown>): string {
  const id = shortId(args.taskId);
  const task = str(args.taskDescription);
  const desc = task ? ` · ${task.split("\n", 1)[0]!.trim()}` : id ? ` ${id}` : "";
  return `⏳ ${labelOf(name)}${desc}`;
}

function expandedLines(
  name: ParentToolName,
  args: Record<string, unknown>,
  payload: Record<string, unknown>,
  result: ToolResultLike,
): string[] {
  const lines = [receiptLine(name, args, payload, result)];
  if (Array.isArray(args.doneWhen) && args.doneWhen.length > 0) {
    lines.push(
      "验收标准：",
      ...args.doneWhen.slice(0, 10).map((d, i) => `  ${i + 1}. ${renderDoneWhenLine(d)}`),
    );
  }
  if (Array.isArray(payload.doneWhen) && payload.doneWhen.length > 0) {
    lines.push(
      "验收标准：",
      ...payload.doneWhen.slice(0, 10).map((d, i) => `  ${i + 1}. ${renderDoneWhenLine(d)}`),
    );
  }
  if (Array.isArray(payload.reviewHistory) && payload.reviewHistory.length > 0) {
    lines.push(
      "审核历史：",
      ...payload.reviewHistory.slice(-5).map((h) => {
        const item = h as { round?: unknown; decision?: unknown; feedback?: unknown };
        return `  R${String(item.round ?? "?")} ${String(item.decision ?? "")}${item.feedback ? `：${String(item.feedback)}` : ""}`;
      }),
    );
  }
  const wt = payload.worktree as { path?: unknown; branch?: unknown } | undefined;
  if (wt && (wt.path || wt.branch)) {
    lines.push(`worktree：${String(wt.branch ?? "")} ${String(wt.path ?? "")}`);
  }
  if (Array.isArray(payload.steers) && payload.steers.length > 0) {
    lines.push(
      "转向收据：",
      ...payload.steers.slice(-5).map((s) => {
        const item = s as { seq?: unknown; state?: unknown };
        return `  seq ${String(item.seq ?? "?")} · ${String(item.state ?? "")}`;
      }),
    );
  }
  if (typeof payload.text === "string" && payload.text) lines.push(payload.text.slice(0, 2000));
  if (typeof payload.markdown === "string" && payload.markdown)
    lines.push(payload.markdown.slice(0, 2000));
  if (result.details !== undefined)
    lines.push(`details：${JSON.stringify(result.details).slice(0, 1000)}`);
  return lines;
}

/** 9 个父方工具共用的渲染器映射；子进程工具不经过这里。 */
export function dispatchToolRenderers(): Record<
  ParentToolName,
  {
    renderCall: (
      args: Record<string, unknown>,
      _theme: unknown,
      ctx: RenderContextLike,
    ) => ReceiptComponent;
    renderResult: (
      result: ToolResultLike,
      options: { expanded: boolean; isPartial: boolean },
      _theme: unknown,
      ctx: RenderContextLike,
    ) => ReceiptComponent;
  }
> {
  const table = {} as Record<
    ParentToolName,
    ReturnType<typeof dispatchToolRenderers>[ParentToolName]
  >;
  for (const name of PARENT_TOOL_NAMES) {
    table[name] = {
      renderCall: (args, _theme, ctx) =>
        ctx.state?.receiptDone ? linesComponent([]) : linesComponent([pendingLine(name, args)]),
      renderResult: (result, options, _theme, ctx) => {
        if (ctx.state) ctx.state.receiptDone = true;
        const payload = parsePayload(result);
        const args = ctx.args ?? {};
        const verdict = str(payload.deliverable);
        const nextRound = num(payload.round);
        const enriched =
          name === "dispatch_review" && (verdict || nextRound) ? { ...args, ...payload } : args;
        return linesComponent(
          options.expanded
            ? expandedLines(name, enriched, payload, result)
            : [receiptLine(name, enriched, payload, result)],
        );
      },
    };
  }
  return table;
}
