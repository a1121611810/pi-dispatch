import type { ClaimCoverage, Deliverable } from "./delivery-types.ts";
import { cloneDoneWhen, verifyChecks, type DoneWhenVerifyCheck } from "./done-when.ts";
import type { TaskRegistry } from "./registry.ts";
import { tallySteers, type SteerTally } from "./steer.ts";
import type { DoneWhenItem } from "./task-types.ts";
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
  /**
   * 被队列上限挤掉的更早通知条数（丢通知 = 父方永远不知道某个任务终态，不能静默丢）。
   */
  droppedNotifications?: number;
  /** 待审通知（协调者）：轮次、判词证据、验收标准。 */
  kind?: "review";
  round?: number;
  doneWhen?: DoneWhenItem[];
  /** 结构化 doneWhen 带 verify 时的逐条对质情况（只在有 verify 条目时出现） */
  doneWhenVerify?: DoneWhenVerifyCheck[];
  deliverableOfReview?: string;
  deliveryUnverifiedOfReview?: boolean;
  verifyUnverifiedOfReview?: boolean;
  deliveryPartialOfReview?: ClaimCoverage;
  verifyPartialOfReview?: ClaimCoverage;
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
      const isReview = next.status === "awaiting_review";
      if (!isTerminalStatus(next.status) && !isReview) return;
      const verifyStatus = verifyChecks(next.doneWhen, next.delivery?.commandOutcomes);
      this.#pending.push({
        taskId: next.id,
        status: next.status,
        at: next.finishedAt ?? Date.now(),
        ...(isReview
          ? {
              kind: "review" as const,
              round: next.round,
              doneWhen: next.doneWhen ? cloneDoneWhen(next.doneWhen) : undefined,
              ...(verifyStatus.length > 0 ? { doneWhenVerify: verifyStatus } : {}),
            }
          : {}),
        ...(!isReview && verifyStatus.length > 0 ? { doneWhenVerify: verifyStatus } : {}),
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
