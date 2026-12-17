// 协调者配置的纯解析 + 执行者思考档解析。不碰 pi、不碰盘。
// 坏 JSON / 越界值不抛异常，回落默认并写明错误——派发不能被一份手改坏的配置挡住。

import type { UsageBudget } from "./budget-types.ts";
import type { CoordinatorConfig, CoordinatorSnapshot, RoutingPolicy } from "./coordinator-types.ts";
import { findThinkingModel, lowestThinkingLevel, type ThinkingModelInfo } from "./thinking.ts";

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

const MAX_TIMER_MS = 2_147_483_647;

function parseUsageBudgetValue(
  raw: unknown,
  label: string,
): { budget?: UsageBudget; errors: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { errors: [`${label} 必须是对象`] };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];
  const budget: UsageBudget = {};
  if (obj.maxUsd !== undefined) {
    if (typeof obj.maxUsd === "number" && Number.isFinite(obj.maxUsd) && obj.maxUsd > 0) {
      budget.maxUsd = obj.maxUsd;
    } else errors.push(`${label}.maxUsd 必须是正的有限数`);
  }
  if (obj.maxTokens !== undefined) {
    if (typeof obj.maxTokens === "number" && Number.isFinite(obj.maxTokens) && obj.maxTokens > 0) {
      budget.maxTokens = obj.maxTokens;
    } else errors.push(`${label}.maxTokens 必须是正的有限数`);
  }
  if (obj.hardFactor !== undefined) {
    if (
      typeof obj.hardFactor === "number" &&
      Number.isFinite(obj.hardFactor) &&
      obj.hardFactor >= 1
    ) {
      budget.hardFactor = obj.hardFactor;
    } else errors.push(`${label}.hardFactor 必须是 ≥ 1 的有限数`);
  }
  if (obj.hardGraceMs !== undefined) {
    if (
      typeof obj.hardGraceMs === "number" &&
      Number.isFinite(obj.hardGraceMs) &&
      obj.hardGraceMs > 0 &&
      obj.hardGraceMs <= MAX_TIMER_MS
    ) {
      budget.hardGraceMs = obj.hardGraceMs;
    } else errors.push(`${label}.hardGraceMs 必须是正的有限数且不超过定时器上限`);
  }
  if (budget.maxUsd === undefined && budget.maxTokens === undefined) {
    errors.push(`${label} 至少要给一个上限（maxUsd / maxTokens）`);
  }
  return errors.length > 0 ? { errors } : { budget, errors };
}

function parseRoutingPolicy(
  raw: unknown,
  label: string,
): { policy?: RoutingPolicy; errors: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { errors: [`${label} 必须是对象`] };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];
  const policy: RoutingPolicy = {};
  if (obj.model !== undefined) {
    if (typeof obj.model === "string" && obj.model.trim() !== "") policy.model = obj.model.trim();
    else errors.push(`${label}.model 必须是非空字符串`);
  }
  if (obj.thinkingLevel !== undefined) {
    if (typeof obj.thinkingLevel === "string" && obj.thinkingLevel.trim() !== "") {
      policy.thinkingLevel = obj.thinkingLevel.trim();
    } else errors.push(`${label}.thinkingLevel 必须是非空字符串`);
  }
  if (obj.usageBudget !== undefined) {
    const parsedBudget = parseUsageBudgetValue(obj.usageBudget, `${label}.usageBudget`);
    errors.push(...parsedBudget.errors);
    if (parsedBudget.budget) policy.usageBudget = parsedBudget.budget;
  }
  return { policy, errors };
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
  if (obj.model !== undefined) {
    if (typeof obj.model === "string" && obj.model.trim() !== "") config.model = obj.model.trim();
    else errors.push("model 必须是非空字符串");
  }
  if (obj.usageBudget !== undefined) {
    const parsedBudget = parseUsageBudgetValue(obj.usageBudget, "usageBudget");
    errors.push(...parsedBudget.errors);
    if (parsedBudget.budget) config.usageBudget = parsedBudget.budget;
  }
  if (obj.routing !== undefined) {
    if (obj.routing && typeof obj.routing === "object" && !Array.isArray(obj.routing)) {
      const routing: Record<string, RoutingPolicy> = {};
      for (const [rawCategory, rawPolicy] of Object.entries(
        obj.routing as Record<string, unknown>,
      )) {
        const category = rawCategory.trim();
        if (category === "") {
          errors.push("routing 的 category 键必须是非空字符串");
          continue;
        }
        if (category === "__proto__" || category === "constructor" || category === "prototype") {
          errors.push(`routing 不接受保留键 ${category}`);
          continue;
        }
        const parsedPolicy = parseRoutingPolicy(rawPolicy, `routing.${category}`);
        errors.push(...parsedPolicy.errors);
        if (parsedPolicy.policy && Object.keys(parsedPolicy.policy).length > 0) {
          routing[category] = parsedPolicy.policy;
        }
      }
      if (Object.keys(routing).length > 0) config.routing = routing;
    } else {
      errors.push("routing 必须是 category → { model?, thinkingLevel?, usageBudget? } 对象");
    }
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
/**
 * 桶级路由解析（纯函数）：每个字段独立按
 *   per-task 显式 → routing[category] → 桶级默认 → 会话默认/模型最低档 取值。
 * 未配置 routing/model/usageBudget 时只透传 per-task 与既有默认，不改变旧行为。
 */
export function resolveTaskRouting(args: {
  perTask?: RoutingPolicy;
  config: CoordinatorConfig;
  category?: string;
  sessionModel?: string;
  catalog?: readonly ThinkingModelInfo[];
}): RoutingPolicy {
  const perTask = args.perTask ?? {};
  const category = args.category?.trim();
  const entry =
    category && args.config.routing && Object.hasOwn(args.config.routing, category)
      ? args.config.routing[category]
      : undefined;
  const pickText = (...values: Array<string | undefined>): string | undefined => {
    for (const value of values) {
      if (value !== undefined && value.trim() !== "") return value;
    }
    return undefined;
  };
  const model = pickText(perTask.model, entry?.model, args.config.model, args.sessionModel);
  const explicitThinking = pickText(
    perTask.thinkingLevel,
    entry?.thinkingLevel,
    args.config.executorThinking,
  );
  const thinkingLevel =
    explicitThinking?.trim() ?? lowestThinkingLevel(findThinkingModel(args.catalog ?? [], model));
  const usageBudget = perTask.usageBudget ?? entry?.usageBudget ?? args.config.usageBudget;
  return {
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(usageBudget !== undefined ? { usageBudget } : {}),
  };
}
