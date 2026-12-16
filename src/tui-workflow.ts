// workflow.jsonl 的 mtime+size 缓存：registry 高频事件下不重复读盘重放。
import { readFileSync, statSync } from "node:fs";

import type { TaskRecord } from "./core/record-types.ts";
import type { WorkflowEvent, WorkflowNode } from "./core/workflow-types.ts";
import { parseWorkflowLine, projectWorkflow, workMsOf } from "./core/workflow.ts";
import type { WorkflowSummary } from "./tui-board.ts";

interface CacheEntry {
  mtimeMs: number;
  size: number;
  nodes: WorkflowNode[];
}

export class WorkflowCache {
  readonly #cache = new Map<string, CacheEntry>();
  readonly #read: (path: string) => string;

  constructor(read: (path: string) => string = (path) => readFileSync(path, "utf8")) {
    this.#read = read;
  }

  summary(record: TaskRecord, now = Date.now()): WorkflowSummary | undefined {
    const path = record.workflowPath;
    if (!path) return undefined;
    let stat: { mtimeMs: number; size: number };
    try {
      stat = statSync(path);
    } catch {
      return undefined;
    }
    let entry = this.#cache.get(path);
    if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
      let nodes: WorkflowNode[] = [];
      try {
        const events: WorkflowEvent[] = [];
        for (const line of this.#read(path).split("\n")) {
          const event = parseWorkflowLine(line);
          if (event) events.push(event);
        }
        nodes = projectWorkflow(events);
      } catch {
        nodes = [];
      }
      entry = { mtimeMs: stat.mtimeMs, size: stat.size, nodes };
      this.#cache.set(path, entry);
    }
    if (entry.nodes.length === 0) return undefined;
    const parents = new Set(entry.nodes.map((n) => n.parent).filter((p) => p !== undefined));
    const leaves = entry.nodes.filter(
      (n) => !parents.has(n.id) && n.status !== "superseded" && n.status !== "retired",
    );
    if (leaves.length === 0) return undefined;
    return {
      done: leaves.filter((n) => n.status === "done").length,
      total: leaves.length,
      workMs: leaves.reduce((sum, n) => sum + workMsOf(n, now), 0),
    };
  }

  clear(): void {
    this.#cache.clear();
  }
}
