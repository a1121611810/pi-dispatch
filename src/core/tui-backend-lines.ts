import { formatFallbackYellowText, formatSkippedYellowText } from "./freehand-skip.ts";
import type { TaskRecord } from "./record-types.ts";

/** 00- 前缀让 localeCompare 排最左，底部右截断也先保住 beta 标识。 */
export const TUI_FREEHAND_STATUS_KEY = "00-pi-dispatch-freehand-beta";

export interface FreehandFooterState {
  enabled: boolean;
  stickyFallback?: boolean;
}

/** 纯文本 footer 状态（不包 ANSI）；关闭时 undefined。 */
export function renderFreehandFooterStatus(state: FreehandFooterState): string | undefined {
  if (!state.enabled) return undefined;
  return state.stickyFallback ? "freehand（beta） · 异常降级 pi" : "freehand（beta）";
}

/** 任务行的小标签：Freehand = fh，降级 pi = fh→pi；普通 pi 不加标签。 */
export function backendTaskTag(record: TaskRecord): string | undefined {
  if (record.backend === "freehand") return "fh";
  if (record.requestedBackend === "freehand" || record.fallbackReason !== undefined) return "fh→pi";
  return undefined;
}

export function isActiveTaskRecord(record: TaskRecord): boolean {
  return record.status === "running" || record.status === "stopping" || record.status === "queued";
}

export function recordHasSkipped(
  record: TaskRecord,
): record is TaskRecord & { skippedParams: string[] } {
  return record.skippedParams !== undefined && record.skippedParams.length > 0;
}

export function recordIsFallback(record: TaskRecord): boolean {
  return (
    record.backend !== "freehand" &&
    (record.requestedBackend === "freehand" || record.fallbackReason !== undefined)
  );
}

/**
 * 在飞 widget 的黄字横幅（只一行）：有参数跳过或降级 pi 的活跃任务时出现。
 * paintWarning 缺省时不染色（纯文本）；生产注入 theme.fg("warning", ...)。
 */
export function renderFreehandBannerLine(
  records: readonly TaskRecord[],
  paintWarning?: (text: string) => string,
): string | undefined {
  const active = records.filter(isActiveTaskRecord);
  const skipped = active.filter(recordHasSkipped);
  if (skipped.length > 0) {
    const union = [...new Set(skipped.flatMap((r) => r.skippedParams))];
    const text = formatSkippedYellowText(union);
    return paintWarning ? paintWarning(text) : text;
  }
  const fallback = active.find(recordIsFallback);
  if (fallback) {
    const text = formatFallbackYellowText(fallback.fallbackReason || "预检异常");
    return paintWarning ? paintWarning(text) : text;
  }
  return undefined;
}

/**
 * 把汇总行、任务行与可选黄字横幅组装到 ≤ maxLines 行；横幅紧跟汇总行不被挤掉。
 * 任务行超预算时保留省略提示行。
 */
export function composeBudgetedWidgetLines(
  summary: string,
  taskLines: readonly string[],
  bannerLine: string | undefined,
  maxLines = 10,
): string[] {
  const head = bannerLine !== undefined ? [summary, bannerLine] : [summary];
  const budget = Math.max(0, maxLines - head.length);
  if (taskLines.length <= budget) return [...head, ...taskLines];
  if (budget <= 0) return head.slice(0, maxLines);
  const shown = taskLines.slice(0, budget - 1);
  return [...head, ...shown, `… 还有 ${taskLines.length - shown.length} 个（dispatch_list 看全）`];
}
