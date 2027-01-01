/** 盲测 B 报告汇总扩展（纯函数、零重依赖）：补 infra 失败总数、配对完整数与 Wilson 95% 置信区间。 */

export function wilson95Interval(succeeded: number, total: number, z = 1.96): [number, number] {
  if (total <= 0) return [0, 1];
  const p = succeeded / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return [
    Number(Math.max(0, center - half).toFixed(4)),
    Number(Math.min(1, center + half).toFixed(4)),
  ];
}

export function summarizeBlindAbExtra(input: {
  pairsTotal: number;
  completePairs: number;
  infraFailedTotal: number;
  piAssigned: number;
  piSucceeded: number;
  freehandAssigned: number;
  freehandSucceeded: number;
}): {
  pairsTotal: number;
  completePairs: number;
  infraFailedTotal: number;
  wilson95: { pi: [number, number]; freehand: [number, number] };
  note: string;
} {
  return {
    pairsTotal: input.pairsTotal,
    completePairs: input.completePairs,
    infraFailedTotal: input.infraFailedTotal,
    wilson95: {
      pi: wilson95Interval(input.piSucceeded, input.piAssigned),
      freehand: wilson95Interval(input.freehandSucceeded, input.freehandAssigned),
    },
    note: "手动真机实验观测，样本量较小；报告含 95% Wilson 区间与基础设施失败对数，不作为阻断发布硬闸。",
  };
}
