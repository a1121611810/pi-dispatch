import type { AcceptanceReport } from "./acceptance.ts";
import type { ClaimCoverage, Deliverable, DoneWhenReport, WhyCoverage } from "./delivery-types.ts";
import type { TaskRegistry } from "./registry.ts";
import { tallySteers, type SteerTally } from "./steer.ts";
import type { ThinkingReceipt } from "./thinking-types.ts";

// 通知：后台任务完成的消息按批发给父方。
// 事件源 = registry 的终态变迁。100 KB 一批切开，别刷屏。

export interface TaskNotification {
  taskId: string;
  status: string;
  at: number;
  /** 交付判词：退出码之外的第二条轴 */
  deliverable?: Deliverable;
  /**
   * 判词链的附加事实（note）——与 deliverable 同一次算出。
   * 父方靠它分清「没干成」与「没东西可核」（`no auditable surface`）。
   */
  notes?: string[];
  /** 改动自述只对上一部分 */
  deliveryPartial?: ClaimCoverage;
  /** 自检自述只对上一部分 */
  verifyPartial?: ClaimCoverage;
  /** 自述对不上收据（没有实测支撑） */
  deliveryUnverified?: boolean;
  /** 自检自述一条都没兑现（收据完整时，声称的命令没一条对得上） */
  verifyUnverified?: boolean;
  /**
   * 收据不完整（上限／流被切／结局不可知）：那一维没法对质了，判词因此不给盖章。
   * 与硬旗分开报——硬旗说「没有实测支撑」，截断说「收据不够，没法核」，
   * 两回事，父方该做的复核动作也不同。
   */
  receiptTruncated?: boolean;
  /** 工具通道报告早于最后一次转向送达（以最终正文为准） */
  reportStale?: true;
  /** 转向收据计数（只在任务真的被转向过时出现） */
  steers?: SteerTally;
  /** 预算到点（降级交付） */
  budgetExhausted?: true;
  /** 思考档位回执（只在解析过档位时出现） */
  thinking?: ThinkingReceipt;
  /** 验收标准的核验报告（只在给了验收标准时出现） */
  doneWhenChecks?: DoneWhenReport;
  /** 父方验收实跑报告（只在有带 verify 的 doneWhen 时出现） */
  acceptance?: AcceptanceReport;
  /** why 覆盖判定的事实（只在给了 why 时出现）：父方问了几个、孩子答了几条 */
  whyCoverage?: WhyCoverage;
  /** 受理时记下的「判据重复」（既在 why 又在 doneWhen） */
  dupCriteria?: string[];
  /** 受理时记下的「why 里的命令没登记 verify」：那些命令原文 */
  whyUnverifiedCommands?: string[];
  /**
   * 被队列上限挤掉的更早通知条数（丢通知 = 父方永远不知道某个任务终态，不能静默丢）。
   */
  droppedNotifications?: number;
  /** 非默认后端信息（Freehand 或降级 pi 时出现；普通 pi 省略键）。 */
  backend?: "pi" | "freehand";
  requestedBackend?: "pi" | "freehand";
  skippedParams?: string[];
  fallbackReason?: string;
  projectInstructionsApplied?: boolean;
  diagnosticNotes?: string[];
}

/** 诊断说明入列表前的体积闸：最多前 3 条、每条单行 ≤120 字。 */
export function compactDiagnosticNotes(
  notes: readonly string[],
  maxItems = 3,
  maxChars = 120,
): string[] {
  const out: string[] = [];
  for (const note of notes.slice(0, maxItems)) {
    const oneLine = note.replaceAll(/\s+/g, " ").trim();
    if (oneLine === "") continue;
    out.push(
      oneLine.length > maxChars ? `${oneLine.slice(0, Math.max(1, maxChars - 1))}…` : oneLine,
    );
  }
  return out;
}

/** dispatch_task 的 auditOnComplete 附加到既有完成通知上的私有载荷标识（只进 details，不进正文/LLM 直接字段）。 */
export const AUDIT_COMPLETION_DETAILS_KIND = "pi-dispatch.audit-completion";

export interface AuditCompletionTaskRef {
  taskId: string;
  status: string;
  outputPath?: string;
  outputTruncated?: boolean;
  backend?: "pi" | "freehand";
  freehandSnapshot?: { sessionDir: string; commit: string; end: string };
  workCwd?: string;
  undone?: boolean;
}

export interface AuditCompletionDetails {
  kind: typeof AUDIT_COMPLETION_DETAILS_KIND;
  schemaVersion: 1;
  /** 构造该通知的原会话私有 token（只留内存，换新会话后不匹配即忽略审计）。 */
  sessionToken?: string;
  tasksDir: string;
  tasks: AuditCompletionTaskRef[];
}

export const NOTIFICATION_BATCH_MAX_BYTES = 100 * 1024;

/** 待投递队列的上限：超了丢最旧的（丢的条数随下一批带出去）。 */
export const NOTIFICATION_PENDING_MAX = 1000;

/**
 * 按 JSON 字节数分批：一批的总字节不超过 maxBytes，单条超限也自成一批（不丢）。
 * 抽成纯函数是因为边界（正好等于上限、bytes 初值）只能用手工构造的条目测准。
 */
export function batchBySize<T>(items: readonly T[], maxBytes: number): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item), "utf8");
    if (current.length > 0 && bytes + size > maxBytes) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** 待投递队列。drain 取走即清。 */
export class NotificationCenter {
  readonly #pending: TaskNotification[] = [];
  /** 被上限挤掉的条数：随下一批带出去（父方得知道有终态没收到）。 */
  #dropped = 0;

  /** 挂到 registry：终态变迁进待投递队列，并回调 onNotify 触发投递。 */
  attach(registry: TaskRegistry, onNotify?: () => void): void {
    registry.subscribe((next, prev) => {
      if (prev?.status === next.status) return;
      if (!isTerminalStatus(next.status)) return;
      this.#pending.push({
        taskId: next.id,
        status: next.status,
        at: next.finishedAt ?? Date.now(),
        ...(next.deliverable ? { deliverable: next.deliverable } : {}),
        ...(next.notes && next.notes.length > 0 ? { notes: [...next.notes] } : {}),
        ...(next.deliveryPartial ? { deliveryPartial: next.deliveryPartial } : {}),
        ...(next.verifyPartial ? { verifyPartial: next.verifyPartial } : {}),
        ...(next.deliveryUnverified ? { deliveryUnverified: true } : {}),
        ...(next.verifyUnverified ? { verifyUnverified: true } : {}),
        ...(next.receiptTruncated ? { receiptTruncated: true } : {}),
        ...(next.reportStale ? { reportStale: true as const } : {}),
        ...(next.steers && next.steers.length > 0 ? { steers: tallySteers(next.steers) } : {}),
        ...(next.budgetExhausted ? { budgetExhausted: true as const } : {}),
        ...(next.thinking ? { thinking: next.thinking } : {}),
        ...(next.doneWhenChecks ? { doneWhenChecks: next.doneWhenChecks } : {}),
        ...(next.acceptance ? { acceptance: next.acceptance } : {}),
        ...(next.backend !== undefined ? { backend: next.backend } : {}),
        ...(next.requestedBackend !== undefined ? { requestedBackend: next.requestedBackend } : {}),
        ...(next.skippedParams && next.skippedParams.length > 0
          ? { skippedParams: [...next.skippedParams] }
          : {}),
        ...(next.fallbackReason !== undefined ? { fallbackReason: next.fallbackReason } : {}),
        ...(next.projectInstructionsApplied === false
          ? { projectInstructionsApplied: false as const }
          : {}),
        ...(next.diagnosticNotes && next.diagnosticNotes.length > 0
          ? { diagnosticNotes: compactDiagnosticNotes(next.diagnosticNotes) }
          : {}),
        ...(next.whyCoverage ? { whyCoverage: next.whyCoverage } : {}),
        ...(next.whyDupCriteria && next.whyDupCriteria.length > 0
          ? { dupCriteria: next.whyDupCriteria }
          : {}),
        ...(next.whyUnverifiedCommands && next.whyUnverifiedCommands.length > 0
          ? { whyUnverifiedCommands: next.whyUnverifiedCommands }
          : {}),
      });
      // 队列满了就丢最旧的：无限长会把父方的上下文撑爆。
      while (this.#pending.length > NOTIFICATION_PENDING_MAX) {
        this.#pending.shift();
        this.#dropped += 1;
      }
      onNotify?.();
    });
  }

  pendingCount(): number {
    return this.#pending.length;
  }

  /** 取走全部待投递，按 100 KB 分批。空 = 无事发生。 */
  drain(): TaskNotification[][] {
    const batches = batchBySize(this.#pending.splice(0), NOTIFICATION_BATCH_MAX_BYTES);
    // 丢过的条数随这一批带出去：父方据此知道「有终态没收到」。
    const first = batches[0]?.[0];
    if (first !== undefined && this.#dropped > 0) {
      first.droppedNotifications = this.#dropped;
      this.#dropped = 0;
    }
    return batches;
  }
}

function isTerminalStatus(status: string): boolean {
  return (
    status === "succeeded" || status === "failed" || status === "canceled" || status === "lost"
  );
}
