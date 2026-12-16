// Workflow 树的纯投影。不碰盘、不碰 pi——只把 jsonl 事件重放成一棵树。
// 三条硬规矩：追加不覆盖；退出把 active 叶子降 paused；单条事件封顶 64 KiB。

import type { WorkflowEvent, WorkflowNode, WorkflowNodeStatus } from "./workflow-types.ts";

export const MAX_EVENT_BYTES = 64 * 1024;

/** 一条事件 → 一行 jsonl；超上限就截 note / title 并标 clipped（不按条数删历史）。 */
export function serializeWorkflowEvent(event: WorkflowEvent, maxBytes = MAX_EVENT_BYTES): string {
  const line = JSON.stringify(event);
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  if (event.kind === "plan") {
    return JSON.stringify({
      ...event,
      clipped: true,
      root: event.root.map((node) => ({ ...node, title: node.title.slice(0, 256), history: [] })),
      note: event.note.slice(0, 256),
    });
  }
  if (event.kind === "revise") {
    return JSON.stringify({
      ...event,
      clipped: true,
      patches: event.patches.map((p) => ({ ...p, note: p.note.slice(0, 128) })),
      note: event.note.slice(0, 256),
    });
  }
  return JSON.stringify({ ...event, clipped: true, note: event.note.slice(0, 256) });
}

/** 重放坏行跳过并计数（与 parseChildStream 的畸形行姿态一致）。 */
export function parseWorkflowLine(line: string): WorkflowEvent | undefined {
  if (!line.trim()) return undefined;
  try {
    const value = JSON.parse(line) as WorkflowEvent;
    if (value?.v !== 1 || typeof value.seq !== "number" || typeof value.kind !== "string")
      return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function cloneNode(node: WorkflowNode): WorkflowNode {
  return { ...node, history: [...node.history] };
}

/**
 * 把事件流投影成树。按 seq 幂等（重放同一条不重复打补丁）；plan 建树，
 * revise 打补丁（旧步骤被改成 superseded 时留痕、标 retireReason），
 * lifecycle 把 active 叶子降 paused（进程退出、座位释放）。
 */
export function projectWorkflow(events: readonly WorkflowEvent[]): WorkflowNode[] {
  let nodes: WorkflowNode[] = [];
  // 幂等键是 (round, seq)：每轮子进程的 seq 各自从 1 起，只用 seq 会把 R2 当 R1 重放丢掉。
  const seen = new Set<string>();
  for (const event of [...events].sort(
    (a, b) => (a.round ?? 1) - (b.round ?? 1) || a.seq - b.seq,
  )) {
    const key = `${event.round ?? 1}:${event.seq}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (event.kind === "plan") {
      nodes = event.root.map(cloneNode);
      continue;
    }
    if (event.kind === "revise") {
      for (const patch of event.patches) {
        nodes = nodes.map((node) => {
          if (node.id !== patch.id) return node;
          const from = node.status;
          const retireReason =
            patch.status === "superseded"
              ? "superseded"
              : patch.status === "retired"
                ? "canceled"
                : undefined;
          return {
            ...node,
            status: patch.status,
            ...(patch.progress ? { progress: patch.progress } : {}),
            ...(retireReason ? { retireReason: retireReason as WorkflowNode["retireReason"] } : {}),
            history: [
              ...node.history,
              {
                round: event.round,
                at: event.at,
                from,
                to: patch.status,
                ...(patch.progress ? { progress: patch.progress } : {}),
                note: patch.note,
              },
            ],
          };
        });
      }
      continue;
    }
    // lifecycle：exited / paused / canceled 都把 active 降 paused；resumed 不动。
    if (event.status === "resumed") continue;
    nodes = nodes.map((node) => {
      if (node.status !== "active" || hasActiveChild(node, nodes)) return node;
      return {
        ...node,
        status: "paused" as WorkflowNodeStatus,
        history: [
          ...node.history,
          { round: event.round, at: event.at, from: "active", to: "paused", note: event.note },
        ],
      };
    });
  }
  return nodes;
}

function hasActiveChild(node: WorkflowNode, all: readonly WorkflowNode[]): boolean {
  return all.some((candidate) => candidate.parent === node.id && candidate.status === "active");
}

/** 读一棵树时再降一次 active 叶子（宿主重启、没有 lifecycle 事件也要能用）。 */
export function pauseActiveLeaves(
  nodes: readonly WorkflowNode[],
  at: number,
  note: string,
): WorkflowNode[] {
  return nodes.map((node) =>
    node.status === "active" && !hasActiveChild(node, nodes)
      ? {
          ...node,
          status: "paused",
          history: [...node.history, { round: 0, at, from: "active", to: "paused", note }],
        }
      : cloneNode(node),
  );
}

/** 双轨耗时：workMs 只累计叶子处于 active 的区间，剔除 awaiting_review / paused 等待期。 */
export function workMsOf(node: WorkflowNode, now = Date.now()): number {
  let ms = 0;
  let activeFrom: number | undefined;
  for (const rev of node.history) {
    if (rev.from === "active" && activeFrom !== undefined) ms += rev.at - activeFrom;
    if (rev.to === "active") activeFrom = rev.at;
    else if (rev.from === "active") activeFrom = undefined;
  }
  if (node.status === "active" && activeFrom !== undefined) ms += now - activeFrom;
  return Math.max(0, ms);
}
