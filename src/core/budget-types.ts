// 预算的类型（软门 / 硬门 / 回执）。叶子模块。

/**
 * 用量预算。软上限：用量在请求完成后才观测得到，越线的那一轮已经付过钱了。
 * 两个上限都给时任一越线即到点（OR 语义）。
 */
export interface UsageBudget {
  /** 累计成本上限（美元）。用孩子上报的 usage.cost.total 判。 */
  maxUsd?: number;
  /** 累计「处理过的 token」上限：input + output + cacheRead + cacheWrite。 */
  maxTokens?: number;
  /** 硬门相对软门的倍数（默认 2）。 */
  hardFactor?: number;
  /** 软门之后多久还没交付就硬收（毫秒，默认 120000）。 */
  hardGraceMs?: number;
}

/** 预算回执：上限、已花、到点时刻。 */
export interface BudgetReceipt {
  maxUsd?: number;
  maxTokens?: number;
  /** 已观测到的累计成本（美元） */
  spentUsd: number;
  /** 已观测到的累计 token（含 cacheRead / cacheWrite） */
  spentTokens: number;
  /** 到点了（软门或硬门都算） */
  exhausted?: true;
  /** 软门触发时刻（毫秒） */
  softAt?: number;
  /** 软门没送达（没留痕目录 / 没装孩子扩展）——靠硬门兜底 */
  softSteerFailed?: true;
}
