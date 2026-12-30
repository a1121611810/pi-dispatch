import type { ResolvedConfig } from "./config.ts";
import type { PreflightResult } from "./freehand-preflight.ts";

export interface FreehandSwitchState {
  configDefault: boolean;
  sessionOverride: boolean | undefined;
}

export function createFreehandSwitchState(configDefault: boolean): FreehandSwitchState {
  return { configDefault, sessionOverride: undefined };
}

export function effectiveSwitchOn(state: FreehandSwitchState): boolean {
  return state.sessionOverride ?? state.configDefault;
}

export function freehandSwitchSource(
  state: FreehandSwitchState,
): "会话覆盖" | "配置默认" | "代码默认" {
  if (state.sessionOverride !== undefined) return "会话覆盖";
  return state.configDefault ? "配置默认" : "代码默认";
}

/** Freehand 执行定义只信全局配置；enabled 已由 mergeConfigs 合并项目桶。 */
export interface FreehandRuntimeOptions {
  enabled: boolean;
  executable: string;
  maxConcurrent: number;
  trustCostUsd: boolean;
  requireTrustedProject: boolean;
  envAllow: string[];
}

export function resolveFreehandRuntimeOptions(config: ResolvedConfig): FreehandRuntimeOptions {
  const executable = config.freehandExecutable?.trim() || "freehand";
  const maxConcurrent = config.freehandMaxConcurrent || 0;
  return {
    enabled: config.freehandEnabled === true,
    executable,
    maxConcurrent:
      Number.isInteger(maxConcurrent) && maxConcurrent > 0 && maxConcurrent <= 32
        ? maxConcurrent
        : 2,
    trustCostUsd: config.freehandTrustCostUsd === true,
    requireTrustedProject: config.freehandRequireTrustedProject === true,
    envAllow: config.freehandEnvAllow ? [...config.freehandEnvAllow] : [],
  };
}

export interface FreehandSessionCounters {
  freehandAccepted: number;
  fallbackCount: number;
  skipCount: number;
  lastSkippedParams?: string[];
  lastPreflight?: { ok: boolean; reason?: string };
}

export function createFreehandSessionCounters(): FreehandSessionCounters {
  return { freehandAccepted: 0, fallbackCount: 0, skipCount: 0 };
}

export interface FreehandSwitchCommandDeps {
  preflight: () => Promise<PreflightResult>;
  refreshFooter: (state: FreehandSwitchState, stickyFallback?: boolean) => void;
  clearStickyFallback?: () => void;
  notify: (message: string, level: "info" | "warning" | "error") => void;
  executable?: string;
  counters?: FreehandSessionCounters;
  /** status 时也重新读一次最近预检结果（不阻塞 status：只报已缓存/已知结果）。 */
  lastPreflight?: () => PreflightResult | undefined;
}

/**
 * /freehand [on|off|status] 命令逻辑（可注入依赖离线测试）。
 * on 先写覆盖并立即刷新 footer，再异步预检；预检异常不擅自关开关。
 */
export async function runFreehandSwitchCommand(
  args: string,
  state: FreehandSwitchState,
  deps: FreehandSwitchCommandDeps,
): Promise<FreehandSwitchState> {
  const sub = args.trim().split(/\s+/)[0] || "status";
  if (sub === "on") {
    state.sessionOverride = true;
    deps.clearStickyFallback?.();
    deps.refreshFooter(state, false);
    let result: PreflightResult;
    try {
      result = await deps.preflight();
    } catch (error) {
      result = { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    if (deps.counters) deps.counters.lastPreflight = result;
    if (result.ok) {
      deps.notify("Freehand（beta）派发已开启（本会话），当前预检正常", "info");
    } else {
      deps.notify(
        `已开启 freehand（beta），但 Freehand 当前异常：${result.reason ?? "预检未通过"}，派发将自动降级 pi`,
        "warning",
      );
    }
    return state;
  }
  if (sub === "off") {
    state.sessionOverride = false;
    deps.clearStickyFallback?.();
    deps.refreshFooter(state, false);
    deps.notify("已关闭 Freehand 派发（本会话），后续派给 pi", "info");
    return state;
  }
  const on = effectiveSwitchOn(state);
  const source = freehandSwitchSource(state);
  const preflight = deps.counters?.lastPreflight || deps.lastPreflight?.();
  const preflightText = preflight
    ? preflight.ok
      ? "正常"
      : `异常（${preflight.reason ?? "未通过"}）`
    : "未运行";
  const c = deps.counters || createFreehandSessionCounters();
  deps.clearStickyFallback?.();
  deps.refreshFooter(state, false);
  deps.notify(
    `Freehand（beta）当前：${on ? "开启" : "关闭"}（来源：${source}）；executable=${deps.executable ?? "freehand"}；预检：${preflightText}；本会话 Freehand 接单 ${c.freehandAccepted} / 降级 pi ${c.fallbackCount} / 参数跳过 ${c.skipCount} 次${c.lastSkippedParams && c.lastSkippedParams.length > 0 ? `；最近 skippedParams=${c.lastSkippedParams.join(",")}` : ""}`,
    "info",
  );
  return state;
}

/** 在飞次数是否该计入会话计数（纯小函数，供适配层与测试共用）。 */
export function countDecisionIntoCounters(
  counters: FreehandSessionCounters,
  decision: {
    backend: "pi" | "freehand";
    skippedParams?: readonly string[];
    fallbackReason?: string;
  },
): void {
  if (decision.backend === "freehand") {
    counters.freehandAccepted += 1;
    if (decision.skippedParams && decision.skippedParams.length > 0) {
      counters.skipCount += 1;
      counters.lastSkippedParams = [...decision.skippedParams];
    }
  } else if (decision.fallbackReason !== undefined) {
    counters.fallbackCount += 1;
  }
}
