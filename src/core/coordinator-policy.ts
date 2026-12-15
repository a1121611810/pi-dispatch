// 协调者配置的纯解析 + 执行者思考档解析。不碰 pi、不碰盘。
// 坏 JSON / 越界值不抛异常，回落默认并写明错误——派发不能被一份手改坏的配置挡住。

import type { CoordinatorConfig, CoordinatorSnapshot } from "./coordinator-types.ts";
import { lowestThinkingLevel, type ThinkingModelInfo } from "./thinking.ts";

export const DEFAULT_COORDINATOR_CONFIG: CoordinatorConfig = {
  enabled: true,
  strictAudit: false,
  steerMode: "immediate",
  maxConcurrent: 3,
  timelineWindow: 150,
  maxEventBytes: 64 * 1024,
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function parseCoordinatorConfig(raw: string | unknown): {
  config: CoordinatorConfig;
  errors: string[];
} {
  let parsed: unknown = raw;
  const errors: string[] = [];
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { config: { ...DEFAULT_COORDINATOR_CONFIG }, errors: ["配置不是合法 JSON"] };
    }
  }
  const obj =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
    errors.push("配置顶层不是对象");
  }
  const config: CoordinatorConfig = { ...DEFAULT_COORDINATOR_CONFIG };
  if (obj.enabled !== undefined) {
    if (typeof obj.enabled === "boolean") config.enabled = obj.enabled;
    else errors.push("enabled 必须是 boolean");
  }
  if (obj.executorThinking !== undefined) {
    if (typeof obj.executorThinking === "string" && obj.executorThinking.trim() !== "") {
      config.executorThinking = obj.executorThinking.trim();
    } else errors.push("executorThinking 必须是非空字符串");
  }
  if (obj.strictAudit !== undefined) {
    if (typeof obj.strictAudit === "boolean") config.strictAudit = obj.strictAudit;
    else errors.push("strictAudit 必须是 boolean");
  }
  if (obj.steerMode !== undefined) {
    if (obj.steerMode === "immediate" || obj.steerMode === "queue") {
      config.steerMode = obj.steerMode;
    } else errors.push("steerMode 必须是 immediate 或 queue");
  }
  if (obj.maxConcurrent !== undefined) {
    const n = clampInt(obj.maxConcurrent, 1, 16, DEFAULT_COORDINATOR_CONFIG.maxConcurrent);
    if (n !== obj.maxConcurrent) errors.push("maxConcurrent 越界，夹在 1..16");
    config.maxConcurrent = n;
  }
  if (obj.timelineWindow !== undefined) {
    const n = clampInt(obj.timelineWindow, 100, 200, DEFAULT_COORDINATOR_CONFIG.timelineWindow);
    if (n !== obj.timelineWindow) errors.push("timelineWindow 越界，夹在 100..200");
    config.timelineWindow = n;
  }
  if (obj.maxEventBytes !== undefined) {
    const n = clampInt(obj.maxEventBytes, 1024, 4 * 1024 * 1024, config.maxEventBytes);
    if (n !== obj.maxEventBytes) errors.push("maxEventBytes 越界");
    config.maxEventBytes = n;
  }
  return { config, errors };
}

/** 配置 → 受理快照（只留跨轮要用、且不被运行中改动的那几项）。 */
export function snapshotOf(config: CoordinatorConfig): CoordinatorSnapshot {
  return {
    enabled: config.enabled,
    ...(config.executorThinking ? { executorThinking: config.executorThinking } : {}),
    strictAudit: config.strictAudit,
    steerMode: config.steerMode,
    maxConcurrent: config.maxConcurrent,
  };
}

/**
 * 执行者默认思考档：单张派发显式给的优先；否则用桶配置的 executorThinking；
 * 都没有 ⇒ 取模型支持的最低可用档（不是 off——坑 5：deepseek-flash 的 off 也列在支持里）。
 * 模型目录查不到 ⇒ undefined（不拼后缀，沿用会话默认）。
 */
export function resolveExecutorThinking(args: {
  perTask?: string;
  config: CoordinatorConfig;
  model: ThinkingModelInfo | undefined;
}): string | undefined {
  const explicit = args.perTask?.trim() || args.config.executorThinking?.trim();
  if (explicit) return explicit;
  return args.model ? lowestThinkingLevel(args.model) : undefined;
}
