import { usageBudgetGate } from "./gates.ts";
import type { DispatchInput } from "./task-types.ts";

/** Freehand 支持跳过的 8 个可选修饰参数（固定规范顺序）。 */
export const SKIPPED_PARAM_ORDER = [
  "readOnly",
  "projectContext",
  "allowScripts",
  "blackboard",
  "usageBudget",
  "auditOnComplete",
  "thinkingLevel",
  "model",
] as const;

export type SkippedParamName = (typeof SKIPPED_PARAM_ORDER)[number];

export const FREEHAND_THINKING_EFFORT: Readonly<Record<string, string>> = {
  off: "none",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const PI_MODEL_SUFFIX_RE = /:(?:off|minimal|low|medium|high|xhigh|max)$/;

export interface FreehandInput extends DispatchInput {
  auditOnComplete?: boolean;
}

export interface SkipPlan {
  skipped: SkippedParamName[];
  freehandInput: FreehandInput;
  freehandEffort?: string;
}

/** thinkingLevel 精确映射到 Freehand --effort；未映射（如 minimal）返回 undefined。 */
export function freehandEffortOf(thinkingLevel: string | undefined): string | undefined {
  if (thinkingLevel === undefined) return undefined;
  return Object.hasOwn(FREEHAND_THINKING_EFFORT, thinkingLevel)
    ? FREEHAND_THINKING_EFFORT[thinkingLevel]
    : undefined;
}

/** 显式 model 末尾带 pi 档位后缀（:off/:minimal/.../:max）时不能原样喂 Freehand。 */
export function hasPiModelThinkingSuffix(model: string | undefined): boolean {
  return typeof model === "string" && PI_MODEL_SUFFIX_RE.test(model);
}

/**
 * 纯函数参数跳过过滤：固定 8 条规则按规范顺序判定，与输入对象键顺序无关。
 * 不碰通用结构/安全闸字段（task/dependsOn/doneWhen/isolation），那些由引擎先行拒单。
 */
export function collectSkippedParams(rawInput: FreehandInput): SkipPlan {
  const input: FreehandInput = {
    ...rawInput,
    ...(rawInput.doneWhen ? { doneWhen: rawInput.doneWhen.map((c) => ({ ...c })) } : {}),
    ...(rawInput.dependsOn ? { dependsOn: [...rawInput.dependsOn] } : {}),
    ...(rawInput.usageBudget ? { usageBudget: { ...rawInput.usageBudget } } : {}),
  };
  const skipped: SkippedParamName[] = [];

  if (input.readOnly === "strict") {
    skipped.push("readOnly");
    delete input.readOnly;
  }
  if (input.projectContext === "none") {
    skipped.push("projectContext");
    input.projectContext = "auto";
  }
  if (input.allowScripts === true) {
    skipped.push("allowScripts");
    input.allowScripts = false;
  }
  if (input.blackboard === true) {
    skipped.push("blackboard");
    delete input.blackboard;
  }
  // 只跳过本身合法的预算上限对象；畸形预算（如只有 hardFactor 无上限）交给通用
  // usageBudgetGate 在受理闸上拒单——结构/值域畸形不靠跳过放行，也不与闸打架。
  if (
    input.usageBudget !== undefined &&
    input.usageBudget !== null &&
    typeof input.usageBudget === "object" &&
    usageBudgetGate(input) === null
  ) {
    skipped.push("usageBudget");
    delete input.usageBudget;
  }
  if (input.auditOnComplete === true) {
    skipped.push("auditOnComplete");
    delete input.auditOnComplete;
  }
  if (input.thinkingLevel !== undefined && freehandEffortOf(input.thinkingLevel) === undefined) {
    skipped.push("thinkingLevel");
    delete input.thinkingLevel;
  }
  if (hasPiModelThinkingSuffix(input.model)) {
    skipped.push("model");
    delete input.model;
  }

  const effort = freehandEffortOf(input.thinkingLevel);
  return {
    skipped,
    freehandInput: input,
    ...(effort !== undefined ? { freehandEffort: effort } : {}),
  };
}

const FULL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  readOnly: "readOnly(strict 只读被跳过，将以可写模式运行)",
  projectContext: "projectContext(none 被跳过，按默认加载上下文)",
  allowScripts: "allowScripts(true 被跳过)",
  blackboard: "blackboard(共享黑板被跳过)",
  usageBudget: "usageBudget(预算被跳过，本次无 token/USD 预算上限)",
  auditOnComplete: "auditOnComplete(审计卡被跳过)",
  thinkingLevel: "thinkingLevel(minimal 等无对应档值被跳过)",
  model: "model(带 pi 档位后缀被跳过，用 Freehand 默认模型)",
};

/** 极简风险短说明：压缩非风险说明时，风险项仍保留完整风险词。 */
const COMPACT_DESCRIPTIONS: Readonly<Record<string, string>> = {
  readOnly: "readOnly(可写模式)",
  projectContext: "projectContext",
  allowScripts: "allowScripts",
  blackboard: "blackboard",
  usageBudget: "usageBudget(无 token/USD 预算上限)",
  auditOnComplete: "auditOnComplete",
  thinkingLevel: "thinkingLevel",
  model: "model",
};

function canonicalSkipped(skipped: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of SKIPPED_PARAM_ORDER) {
    if (skipped.includes(name) && !out.includes(name)) out.push(name);
  }
  for (const name of skipped) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

const RISK_ITEM_SET: ReadonlySet<string> = new Set(["readOnly", "usageBudget"]);

function fitSkippedLine(items: string[], render: (name: string) => string, prefix: string): string {
  const suffix = "；任务仍派给 Freehand";
  const compactName = (name: string): string => COMPACT_DESCRIPTIONS[name] || name;
  const nonRisk = items.filter((n) => !RISK_ITEM_SET.has(n));
  const dropCounts = nonRisk.map((_, i) => nonRisk.length - i).reverse();
  const foldBodies = dropCounts.map((drop) => {
    const dropped = new Set(nonRisk.slice(nonRisk.length - drop));
    const kept = items.filter((n) => !dropped.has(n));
    return `${kept.map(compactName).join("、")} 等${items.length - kept.length}项`;
  });
  const candidates = [
    items.map(render).join("、"),
    items.map(compactName).join("、"),
    ...foldBodies,
  ];
  const found = candidates.find((body) => `${prefix}${body}${suffix}`.length <= 160);
  const fallbackBody = items
    .filter((n) => RISK_ITEM_SET.has(n))
    .map(compactName)
    .join("、");
  const chosen = found === undefined ? fallbackBody : found;
  return `${prefix}${chosen}${suffix}`;
}

/** 一句、单行、≤160 字符的黄字文案；始终保留「可写模式」与「无 token/USD 预算上限」。 */
export function formatSkippedYellowText(
  skipped: readonly string[],
  options?: { batchCount?: number },
): string {
  const canonical = canonicalSkipped(skipped);
  if (canonical.length === 0) return "";
  const batchCount = options?.batchCount;
  const prefix =
    Number(batchCount) > 1
      ? `Freehand 参数提示：本批共 ${batchCount} 单均跳过 `
      : "Freehand 参数提示：已跳过 ";
  const line = fitSkippedLine(canonical, (n) => FULL_DESCRIPTIONS[n] || n, prefix);
  return line.replaceAll(/[\r\n]+/g, " ").slice(0, 160);
}

/** 给父模型工具返回的同源紧凑短句（≤150 字符，单行）。 */
export function formatSkippedToolNote(skipped: readonly string[]): string {
  const canonical = canonicalSkipped(skipped);
  if (canonical.length === 0) return "";
  const risks: string[] = [];
  if (canonical.includes("readOnly")) risks.push("不保证只读（可写模式）");
  if (canonical.includes("usageBudget")) risks.push("无 token/USD 预算上限");
  const names = canonical.join("、");
  let text = `已跳过参数：${names}（Freehand 不支持${risks.length > 0 ? `；${risks.join("；")}` : ""}）`;
  if (text.length > 150) {
    const riskText = risks.length > 0 ? risks.join("；") : canonical.join("、");
    text = `已跳过 ${canonical.length} 项参数（${riskText}）`;
  }
  return text.slice(0, 150);
}

/** 一句 ≤160 字符的降级黄字文案。 */
export function formatFallbackYellowText(reason: string): string {
  const clean = String(reason || "预检异常")
    .replaceAll(/[\r\n]+/g, " ")
    .trim();
  const budget = 160 - "Freehand 本体异常（），已自动降级 pi 并保留原参数".length - 1;
  const shortReason = clean.length > budget ? `${clean.slice(0, budget)}…` : clean;
  return `Freehand 本体异常（${shortReason}），已自动降级 pi 并保留原参数`.slice(0, 160);
}

export interface BackendDecisionInfo {
  backend: "pi" | "freehand";
  requestedBackend?: "pi" | "freehand";
  skippedParams?: readonly string[];
  fallbackReason?: string;
}

/** 工具返回末尾的后端说明行；默认 pi（无 requestedBackend 与 backend=freehand）返回 undefined。 */
export function formatBackendToolLine(info: BackendDecisionInfo): string | undefined {
  if (info.backend === "freehand") {
    const skipped = info.skippedParams || [];
    const note = formatSkippedToolNote(skipped);
    return note ? `后端：freehand（beta）；${note}` : "后端：freehand（beta）";
  }
  if (info.requestedBackend === "freehand" || info.fallbackReason !== undefined) {
    const clean = String(info.fallbackReason ?? "预检异常")
      .replaceAll(/[\r\n]+/g, " ")
      .slice(0, 60);
    return `后端：pi（Freehand 本体异常自动降级：${clean}），原参数已保留执行`;
  }
  return undefined;
}
