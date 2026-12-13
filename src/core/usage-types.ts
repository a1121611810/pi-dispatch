// 用量类型：轮的明细与累计口径。
//
// 这一层是**叶子**：谁都能 import 它，它不 import 任何 core 模块。
// ChildUsage 原本在 core/types.ts，TurnUsage 原本在 core/child.ts——
// 分居两处时 cache-metrics.ts 为了 TurnUsage 去 import child.ts，
// 于是形成 types.ts → cache-metrics.ts → child.ts → types.ts 的类型环。

/** 用量。子代理自报为空或零时，用主方观察到的顶上去。 */
export interface ChildUsage {
  input?: number;
  output?: number;
  cost?: number;
  turns?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** 一轮 assistant 回合的用量明细：缓存复用分析要它（首轮 = 数组第 0 个）。 */
export interface TurnUsage {
  /** 本轮 prompt 的未命中 token */
  input: number;
  output: number;
  /** 本轮命中缓存的 token */
  cacheRead: number;
  cacheWrite: number;
  /** 本轮 prompt 总 token（input + cacheRead + cacheWrite） */
  promptTokens: number;
}
