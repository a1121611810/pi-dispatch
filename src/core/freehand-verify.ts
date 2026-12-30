import { hasPiModelThinkingSuffix } from "./freehand-skip.ts";
import type { TaskRecord } from "./record-types.ts";
import { TUI_FREEHAND_STATUS_KEY, renderFreehandFooterStatus } from "./tui-backend-lines.ts";

/** FG-1：参数不合适但 Freehand 健康时，actualBackend 必须仍是 freehand。 */
export function verifyRoutingClaim(claim: {
  switchOn: boolean;
  preflightOk: boolean;
  skippedParams?: readonly string[];
  actualBackend: "pi" | "freehand";
  expectedBackend?: "pi" | "freehand";
  fallbackReason?: string;
  piLaunches?: number;
  freehandLaunches?: number;
}): boolean {
  const skipped = claim.skippedParams ?? [];
  if (claim.expectedBackend !== undefined && claim.actualBackend !== claim.expectedBackend)
    return false;
  if (skipped.length > 0 && claim.fallbackReason !== undefined) return false;
  if (claim.switchOn && claim.preflightOk && claim.actualBackend !== "freehand") return false;
  if (claim.switchOn && !claim.preflightOk && claim.actualBackend !== "pi") return false;
  if (claim.piLaunches !== undefined && claim.freehandLaunches !== undefined) {
    if (
      claim.actualBackend === "freehand" &&
      (claim.freehandLaunches !== 1 || claim.piLaunches !== 0)
    ) {
      return false;
    }
    if (claim.actualBackend === "pi" && claim.freehandLaunches !== 0) return false;
  }
  return true;
}

/** FG-2：被跳过参数不能在 argv / prompt / 生效 input / 磁盘黑板 / 预算回执残留。 */
export function verifySkipEffectiveness(input: {
  skippedParams: readonly string[];
  argv: readonly string[];
  prompt: string;
  effectiveInput: Record<string, unknown>;
  boardDirExists?: boolean;
  hasBudgetReceipt?: boolean;
}): boolean {
  const skipped = new Set(input.skippedParams);
  if (skipped.has("readOnly") && input.effectiveInput.readOnly !== undefined) return false;
  if (skipped.has("projectContext") && input.effectiveInput.projectContext === "none") return false;
  if (skipped.has("allowScripts") && input.effectiveInput.allowScripts === true) return false;
  if (
    skipped.has("blackboard") &&
    (input.effectiveInput.blackboard === true || input.boardDirExists === true)
  ) {
    return false;
  }
  if (
    skipped.has("usageBudget") &&
    (input.effectiveInput.usageBudget !== undefined || input.hasBudgetReceipt === true)
  ) {
    return false;
  }
  if (skipped.has("auditOnComplete") && input.effectiveInput.auditOnComplete === true) return false;
  if (
    skipped.has("model") &&
    (input.argv.includes("--model") || input.effectiveInput.model !== undefined)
  ) {
    return false;
  }
  if (skipped.has("thinkingLevel") && input.argv.includes("--effort")) return false;
  if (input.argv.includes("--blackboard") || input.prompt.includes("<pi-dispatch-blackboard>")) {
    if (skipped.has("blackboard")) return false;
  }
  return true;
}

/** FG-3 / FG-4：必须有 warning 级别 notify、含全部指定风险词、单行；widget 行必须经过 paintWarning 标记。 */
export function verifyYellowWarningShown(input: {
  notifications: ReadonlyArray<{ message: string; level: string }>;
  widgetLines?: readonly string[];
  paintMarker: string;
  requiredRiskWords?: readonly string[];
}): boolean {
  const risks = input.requiredRiskWords ?? [];
  const warningOk = input.notifications.some(
    (n) =>
      n.level === "warning" &&
      !n.message.includes("\n") &&
      risks.every((word) => n.message.includes(word)),
  );
  if (!warningOk) return false;
  if (!input.paintMarker) return false;
  return (input.widgetLines ?? []).some((line) => line.includes(input.paintMarker));
}

/** FG-5：开关 ON 时底部最左 status 含完整 freehand（beta），窄宽拼接状态后仍在最左段。 */
export function verifyBetaBadgeVisible(input: {
  enabled: boolean;
  stickyFallback?: boolean;
  statusEntries: Readonly<Record<string, string | undefined>>;
  narrowWidth?: number;
}): boolean {
  const expected = renderFreehandFooterStatus({
    enabled: input.enabled,
    stickyFallback: input.stickyFallback,
  });
  if (input.statusEntries[TUI_FREEHAND_STATUS_KEY] !== expected) return false;
  if (!input.enabled) return true;
  const pairs = Object.entries(input.statusEntries)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
    .sort(([a], [b]) => a.localeCompare(b));
  if (!pairs[0] || pairs[0][0] !== TUI_FREEHAND_STATUS_KEY) return false;
  const line = pairs.map(([, text]) => text).join(" ");
  if (!line.includes("freehand（beta）")) return false;
  const width = input.narrowWidth ?? 24;
  const prefix = [...line].slice(0, width).join("");
  return prefix.includes("freehand（beta）");
}

/** FG-6 / FG-7：record 后端标签与实际 host launch 物证一致，且 skipped 与 fallback 互斥。 */
export function verifyRecordBackendConsistency(input: {
  record: Pick<TaskRecord, "backend" | "requestedBackend" | "skippedParams" | "fallbackReason">;
  piLaunches: number;
  freehandLaunches: number;
  freehandSessions?: number;
}): boolean {
  const r = input.record;
  if (r.skippedParams && r.skippedParams.length > 0 && r.fallbackReason !== undefined) return false;
  if (r.backend === "freehand") {
    return input.freehandLaunches === 1 && input.piLaunches === 0;
  }
  if (r.requestedBackend === "freehand" || r.fallbackReason !== undefined) {
    return input.freehandLaunches === 0 && (input.freehandSessions ?? 0) === 0;
  }
  return input.freehandLaunches === 0;
}

/** FG-12：区分 `--version/--help` probe exec 与 `-p/--print` 推理 exec。 */
export function classifyFreehandExec(argv: readonly string[]): "probe" | "inference" | "other" {
  const args = argv.slice(1);
  const hasVersion = args.includes("--version");
  const hasHelp = args.includes("--help") || args.includes("-h");
  if (hasVersion || hasHelp) return "probe";
  if (args.includes("-p") || args.includes("--print")) return "inference";
  return "other";
}

export function isInferenceExecOfFreehand(binaryName: string, argv: readonly string[]): boolean {
  return argv[0]?.includes(binaryName) === true && classifyFreehandExec(argv) === "inference";
}

/** 预检 P3 对「有效 --model」的判断复用同一条 pi 后缀规则。 */
export function effectiveExplicitModelForPreflight(model: string | undefined): string | undefined {
  if (!model || model.trim() === "" || hasPiModelThinkingSuffix(model)) return undefined;
  return model;
}

/** 纯判据形式的 TUI 腿结果：缺 pyte / 被跳过 / 0 帧验证一律 ok=false 且退出码非 0。 */
export function evaluateTuiLegResult(input: {
  pyteAvailable: boolean;
  pythonAvailable?: boolean;
  skipped: boolean;
  framesChecked: number;
}): { ok: boolean; exitCode: number; reason?: string } {
  if (!input.pyteAvailable || input.pythonAvailable === false) {
    return { ok: false, exitCode: 1, reason: "TUI 腿未验证：缺 python3 或 pyte" };
  }
  if (input.skipped || input.framesChecked <= 0) {
    return { ok: false, exitCode: 1, reason: "TUI 腿未验证：未执行屏幕帧断言" };
  }
  return { ok: true, exitCode: 0 };
}
