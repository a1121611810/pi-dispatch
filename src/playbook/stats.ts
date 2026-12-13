// playbook 的统计层：把派发记录蒸成可复核的统计事实。
//
// 只产出统计事实（按 model × category × deliverable 聚合 + taskId 依据），
// 不产出归因判断——「为什么这组 verified 多」是人的事，这里只摆数。
//
// 本文件是纯函数：零 I/O、零 pi 依赖（只 import type）。
import type { TaskRecord } from "../core/record-types.ts";

/** 一组统计：同一（模型 × 类别 × 判词）下的全部记录。 */
export interface StatsGroup {
  /** 生效模型；记录里没有 = UNKNOWN_MODEL */
  model: string;
  /** 调用方标注的类别；没标注 = NO_CATEGORY */
  category: string;
  /** 交付判词；没有 = NO_DELIVERABLE */
  deliverable: string;
  /** 组内记录数 */
  count: number;
  /** 组内全部 taskId（依据，可复核） */
  taskIds: string[];
  /** 组内 verified 记录的最近 finishedAt（没有 verified 记录就没有这个键） */
  lastVerifiedAt?: number;
}

export interface DistillStats {
  totalRecords: number;
  groups: StatsGroup[];
}

export const UNKNOWN_MODEL = "(未记录模型)";
export const NO_CATEGORY = "(未标注类别)";
export const NO_DELIVERABLE = "(无判词)";

function groupKey(group: Pick<StatsGroup, "model" | "category" | "deliverable">): string {
  // 分隔符防拼接碰撞：("ab","c") 与 ("a","bc") 不许同桶
  return [group.model, group.category, group.deliverable].join("\u0000");
}

/**
 * 聚合：按 model × category × deliverable 分桶计数，每组挂全部 taskId 作依据。
 * 组序确定（count 降序，同数按 key 字典序）——同样的记录蒸两次，结果逐字节相同。
 */
export function distillStats(records: readonly TaskRecord[]): DistillStats {
  const groups = new Map<string, StatsGroup>();
  for (const record of records) {
    const key = groupKey({
      model: record.model ?? UNKNOWN_MODEL,
      category: record.category ?? NO_CATEGORY,
      deliverable: record.deliverable ?? NO_DELIVERABLE,
    });
    let group = groups.get(key);
    if (!group) {
      group = {
        model: record.model ?? UNKNOWN_MODEL,
        category: record.category ?? NO_CATEGORY,
        deliverable: record.deliverable ?? NO_DELIVERABLE,
        count: 0,
        taskIds: [],
      };
      groups.set(key, group);
    }
    group.count += 1;
    group.taskIds.push(record.id);
    if (
      record.deliverable === "verified" &&
      record.finishedAt !== undefined &&
      (group.lastVerifiedAt === undefined || record.finishedAt > group.lastVerifiedAt)
    ) {
      group.lastVerifiedAt = record.finishedAt;
    }
  }
  const sorted = [...groups.values()].sort(
    (a, b) => b.count - a.count || groupKey(a).localeCompare(groupKey(b)),
  );
  return { totalRecords: records.length, groups: sorted };
}
