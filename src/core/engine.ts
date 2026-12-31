import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename } from "node:path";

import {
  deliveryCoverage,
  deliveryUnverified,
  doneWhenReport,
  duplicateCriteria,
  verifyCoverage,
  receiptGap,
  verifyUnverified,
  whyCommandsWithoutVerify,
  whyCoverageOf,
} from "../audit/verdict-core.ts";
import { assessmentVacuous } from "../audit/verdict.ts";
import {
  acceptanceCheckOf,
  acceptanceFeedback,
  acceptanceReportOf,
  DEFAULT_ACCEPTANCE_MAX_ROUNDS,
  DEFAULT_VERIFY_TIMEOUT_MS,
  defaultVerifyRunner,
  verifyChecksOf,
  type AcceptanceCheck,
  type AcceptanceReport,
  type VerifyRunner,
} from "./acceptance.ts";
import { ChildActivityTracker, DEFAULT_STALL_MS, STALL_CHECK_INTERVAL_MS } from "./activity.ts";
import { BlackboardStore, type BlackboardOwner, type BlackboardRead } from "./blackboard.ts";
import type { BudgetReceipt } from "./budget-types.ts";
import {
  BUDGET_STEER_TEXT,
  DEFAULT_HARD_GRACE_MS,
  evaluateBudget,
  totalTokens,
  usdOf,
} from "./budget.ts";
import { observeCache } from "./cache-metrics.ts";
import { extractReportFromText } from "./child-contract.ts";
import { childDidWork, childFailureOf } from "./child-failure.ts";
import {
  defaultChildHost,
  STDOUT_KEEP_CHARS,
  type ChildHandle,
  type ChildHost,
  type ChildLaunchRequest,
  type ChildSpec,
} from "./child.ts";
import { parseDoneWhen } from "./done-when.ts";
import {
  collectSkippedParams,
  formatFallbackYellowText,
  formatSkippedYellowText,
  type SkipPlan,
} from "./freehand-skip.ts";
import {
  defaultGates,
  messageBytesGate,
  messageBytesGateFor,
  parseDepth,
  taskTextGate,
  taskTextGateFor,
  type Gate,
  rejection,
} from "./gates.ts";
import { effectiveModel } from "./model.ts";
import {
  DEFAULT_POOL_OPTIONS,
  canOpenAnother,
  maxConcurrentStarts,
  perSeatBytes,
  poolBytes,
  seatCount,
  systemMachineReader,
  type MachineReader,
  type MachineSpec,
  type PoolOptions,
} from "./pool.ts";
import { captureProcessTreeTargets, terminateExternalTree } from "./process-tree.ts";
import { ProgressGate, type ProgressGateOptions, type TaskProgress } from "./progress.ts";
import type { DispatchOutcome, DispatchResult, TaskRecord } from "./record-types.ts";
import { redactTraceText, MAX_TRACE_BYTES } from "./redact.ts";
import type { TaskRegistry } from "./registry.ts";
import { isReportStale, parseSteerLines, planSteer, reconcileSteerReceipts } from "./steer.ts";
import { Storage } from "./storage.ts";
import { isSafeTaskId } from "./storage/paths.ts";
import { isPidAlive, processStartMs } from "./storage/probe.ts";
import type { DispatchInput, DoneWhenCheck, HostMode, SteerOutcome } from "./task-types.ts";
import { isTerminal } from "./task-types.ts";
import type { ThinkingReceipt } from "./thinking-types.ts";
import { findThinkingModel, resolveThinkingLevel, type ThinkingModelInfo } from "./thinking.ts";
import type { ChildUsage } from "./usage-types.ts";
import type { PlaybookReceipt, WorktreeInfo } from "./worktree-types.ts";
import {
  branchNameFor,
  createWorktree,
  execFileGit,
  observeWorktree,
  removeWorktree,
  resolveHead,
  sweepWorktrees,
  type GitRunner,
} from "./worktree.ts";

// 任务引擎：闸 → 建记录 → 要座位 → 改状态 → 起 → 盯 → 收四样 → 定终态 → 还座位 → 通知。
//
// 座位模型：seatCap 是启动时算出的固定上限（此后不变）；
// 每次派发前另算「此刻池子」——座位够但池子紧也不能开。
// 还座位（子代理结束）时把座位给最早在等的那个 —— 叫醒 ≠ 启动，提拔后必须真的起。
// 实现上「带提拔的还座位」由 #startQueued 承担：它按记录顺序找最早在等的排队者并起它，
// 不另设计数器（记录本身就是队列）。

export const FREEHAND_UNTRUSTED_STDERR_MARK =
  "This folder is not trusted, so its AGENTS.md and project skills are left out.";

export interface EngineBackendDecision {
  taskId: string;
  backend: "pi" | "freehand";
  requestedBackend?: "pi" | "freehand";
  skippedParams: string[];
  fallbackReason?: string;
  yellowText: string;
}

export interface DispatchOptions {
  /** 仅内部盲测锁臂：锁定后端，不做 Freehand 异常降级。 */
  forceBackend?: "pi" | "freehand";
}

export interface EngineDeps {
  registry: TaskRegistry;
  /**
   * 追加的安检。默认九道闸始终在最前面，自定义闸只能追加在后面——
   * 注入不是替换：替换会让默认闸（只读档、超时、深度…）凭空消失。
   */
  extraGates?: Gate[];
  /**
   * 宿主适配器：拼命令行、起进程、读 stdout。
   * core 不认识 pi 的旗标与事件流——那三件都是宿主形态（默认那一份给的是空命令行，
   * 派发会被显式拒绝）。生产由 src/index.ts 注入 pi 的那一份。
   */
  host?: ChildHost;
  /** Freehand 宿主适配器；未注入时 resolveHost 回落 this.#host（测试假 host 兼容）。 */
  freehandHost?: ChildHost;
  /** 人的 Freehand 开关有效值读取器（受理时读一次快照）。 */
  freehandEnabled?: () => boolean;
  /** Freehand 本体 P1–P4 预检（只查本体异常，绝不按参数判降级）。 */
  freehandPreflight?: (
    explicitModel?: string,
  ) => Promise<{ ok: boolean; reason?: string; executablePath?: string }>;
  /** Freehand SIGINT 后的宽限毫秒（默认 5000，测试可注入短宽限）。 */
  freehandStopGraceMs?: number;
  /** 在发 SIGINT 前抓取的后代固定目标名单读取器（测试可注入）。 */
  captureTreeTargets?: (pid: number) => Promise<readonly number[]>;
  /** Freehand 原始 stdout 内存尾巴上限（默认 STDOUT_KEEP_CHARS，测试可注入小阈值）。 */
  stdoutKeepChars?: number;
  /** Freehand 独立并发槽上限（默认 2；与内存座位共存）。 */
  freehandMaxConcurrent?: number;
  /** Freehand 子进程 envAllow 白名单。 */
  freehandEnvAllow?: readonly string[];
  /** Freehand 终态钉快照锚（host 注入；抛错当无锚，绝不影响任务终态）。 */
  freehandSnapshotInspector?: (params: {
    sessionDir: string;
    startedAt: number;
    finishedAt: number;
  }) => Promise<TaskRecord["freehandSnapshot"] | undefined>;
  /** 会话 cwd（非隔离 Freehand 的 workCwd 与 verify cwd）。 */
  sessionCwd?: string;
  /** 受理快照完成后回调（TUI 黄字/计数用），回调异常不影响派发。 */
  onBackendDecision?: (decision: EngineBackendDecision) => void;
  /** 外部进程树清理（第二参为 stop/宽限前固定的目标名单）。 */
  terminateTree?: (pid: number, fixedTargets?: readonly number[]) => Promise<void>;
  /** 读取进程命令行（恢复孤儿核验用，测试可注入）。 */
  processCommandLine?: (pid: number) => string | undefined;
  /** 读机器（测试注入假读数） */
  machineReader?: MachineReader;
  /** 判活探测（测试注入假实现；生产缺省 ps / kill） */
  ownerProbes?: OwnerProbes;
  /** 留痕。给了才有重启恢复。 */
  storage?: Storage;
  /** 终态热存上限（条）。默认 500。 */
  terminalKeep?: number;
  /** 归档保留天数。默认 30。 */
  archiveTtlDays?: number;
  /** 卡住阈值（毫秒）。默认 5 分钟；0 = 关掉。 */
  stallMs?: number;
  /** 深度上限。默认 3。 */
  maxDepth?: number;
  /** 理由开关。谓词不是值。 */
  whyEnabled?: () => boolean;
  /** allowScripts 的会话默认值 */
  allowScriptsDefault?: () => boolean;
  /** 宿主模式：长驻异步 / 一次性等终态。 */
  hostMode?: HostMode;
  /** 会话当前模型（拼命令时的回落） */
  sessionModel?: () => string | undefined;
  /**
   * 孩子身上装了本扩展吗（装了才能转向：转向走的是扩展写的 inbox）。
   * 装不装、怎么装是宿主的事——core 只知道装没装。
   */
  childHasExtension?: boolean;
  /** 时钟（测试注入假时钟） */
  now?: () => number;
  /** 池子算法参数：只接数值参数，不让 config 摊进来。 */
  poolOptions?: PoolOptions;
  /** 跑 git（测试注入假 runner；缺省真跑 git） */
  git?: GitRunner;
  /** git 仓库根（适配层问 git 拿的；缺省 = 隔离不可用） */
  repoRoot?: string;
  /** 是不是可用的 git 仓（喂安检 9；缺省 = 否 ⇒ 不许开隔离） */
  isGitRepo?: () => boolean;
  /**
   * 模型目录快照（思考档位校验用）。缺省 = 空目录 = 不校验、原样透传。
   * 它是**数据**不是机器读：适配层从 ctx.modelRegistry 摊成纯数据传进来。
   */
  thinkingCatalog?: () => readonly ThinkingModelInfo[];
  /**
   * ast_edit 工具的孩子侧开关与上限（config 的 astEdit 段解析后）。
   * 缺省不开：孩子环境里没有 PI_DISPATCH_AST_EDIT，也不注册这个工具。
   */
  astEdit?: { enabled: boolean; maxFiles: number; maxCharsPerFile: number };
  /** 孩子侧写后语法校验门开关（config writeGate.enabled；缺省关，由适配层按代码默认传）。 */
  writeGate?: boolean;
  /** 父方验收返工的最大轮数（config acceptance.maxRounds，默认 1；0 = 只验收不返工）。 */
  acceptanceMaxRounds?: number;
  /** 父方验收的 verify 执行器（测试注入假 runner；缺省 /bin/sh 真跑）。 */
  verifyRunner?: VerifyRunner;
  /** 进展节流参数覆盖（只调阈值；时钟与引擎共用 this.#now）。 */
  progressGate?: Omit<ProgressGateOptions, "now">;
}

const DEFAULT_STOP_GRACE_MS = 5_000;
const DEFAULT_TERMINAL_KEEP = 500;
const DEFAULT_ARCHIVE_TTL_DAYS = 30;
const WAKE_INTERVAL_MS = 5_000;

/** 引擎缺省值：只有这一处定义（config 诊断要报「代码默认」这一档，取的就是它）。 */
export const DEFAULT_ENGINE_VALUES = {
  maxDepth: 3,
  terminalKeep: DEFAULT_TERMINAL_KEEP,
  archiveTtlDays: DEFAULT_ARCHIVE_TTL_DAYS,
  stallMs: DEFAULT_STALL_MS,
} as const;

/** 缺省配置：一个地方定全部默认值。构造器只做「表 + 显式给的覆盖」。 */
const DEFAULT_ENGINE = {
  host: defaultChildHost,
  machineReader: systemMachineReader,
  terminalKeep: DEFAULT_ENGINE_VALUES.terminalKeep,
  archiveTtlDays: DEFAULT_ENGINE_VALUES.archiveTtlDays,
  stallMs: DEFAULT_ENGINE_VALUES.stallMs,
  maxDepth: DEFAULT_ENGINE_VALUES.maxDepth,
  hostMode: "long-lived" as HostMode,
  whyEnabled: () => true,
  allowScriptsDefault: () => false,
  now: Date.now,
} as const;

/**
 * 去掉值为 undefined 的键。
 * 直接 `{...defaults, ...deps}` 会让显式的 `undefined` 覆盖默认值；
 * 这里先滤掉，默认值才真的生效。
 */
function definedOnly<T extends object>(source: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

// ── 确定性逻辑（模块级函数）─────────────────────────────────────────────────
// 抽到模块级的理由：变异器只看得到模块级 defn；类私有 # 方法在变异账本里零站点。
// 这里只做「解析 / 判定 / 组装」，编排与副作用留在类方法里（类方法只做薄封装）。

/** 依赖闸的三态：起 / 等（依赖未终态） / 取消（依赖已终态但没成功）。 */
export type DependencyGate =
  | { kind: "start" }
  | { kind: "wait" }
  | { kind: "cancel"; reason: string };

/**
 * 一条排队任务现在能不能起（F1c）。
 * 依赖未终态 ⇒ wait：跳过它，后面的独立任务照常起（队首阻塞不许挡住别人）；
 * 依赖已终态但没 succeeded ⇒ cancel：本任务没有成功的可能（失败优先于等待，与扫描顺序无关）；
 * 依赖 id 在账上找不到（恢复 / 被挤出）⇒ 放行，不无限等。
 */
export function dependencyGate(
  dependsOn: readonly string[] | undefined,
  get: (id: string) => TaskRecord | undefined,
): DependencyGate {
  if (!dependsOn || dependsOn.length === 0) return { kind: "start" };
  let pending = false;
  let failed: string | undefined;
  for (const id of dependsOn) {
    const dep = get(id);
    if (!dep || dep.status === "succeeded") continue;
    if (!isTerminal(dep.status)) {
      pending = true;
      continue;
    }
    failed ??= `依赖 ${id} ${dep.status}`;
  }
  if (failed !== undefined) return { kind: "cancel", reason: failed };
  return pending ? { kind: "wait" } : { kind: "start" };
}

/** 依赖里哪些 id 在账上找不到（受理时拒单与恢复时记 note 共用一份口径）。 */
export function unknownDependsOn(
  dependsOn: readonly string[] | undefined,
  has: (id: string) => boolean,
): string[] {
  return (dependsOn ?? []).filter((id) => !has(id));
}

/** 受理时钉 base：读仓库当前的 HEAD。读不到就返回失败（引擎据此退回，不留痕）。 */
export async function pinBaseCommit(
  git: GitRunner,
  repoRoot: string | undefined,
): Promise<{ ok: true; headCommit: string } | { ok: false; error: string }> {
  if (!repoRoot) return { ok: false, error: "不知道 git 仓库根（repoRoot 未注入）" };
  try {
    const headCommit = await resolveHead(git, repoRoot);
    return { ok: true, headCommit };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 开板：确保有留痕目录、写 owner.json。
 * 开不出来 ⇒ 退回（不留记录不占座位）——闸在铸 id 前。
 */
export function openBoardState(
  storage: Storage | undefined,
  owner: { pid: number; startMs: number },
  boardId: string,
): { ok: true; board: { boardId: string; path: string } } | { ok: false; error: string } {
  if (!storage) return { ok: false, error: "blackboard 需要留痕目录（storage 未配置）" };
  const path = storage.blackboardDir(boardId);
  try {
    new BlackboardStore({ root: storage.blackboardsDir, boardId }).ensureOwner(owner);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `blackboard 开板失败：${why}` };
  }
  return { ok: true, board: { boardId, path } };
}

/**
 * 启动名额内建 worktree。
 * 失败 ⇒ 返回错误（绝不降级共享 cwd、绝不 spawn）。
 * 非隔离任务 ⇒ 直接放行（没有 worktree 要建）。
 */
export async function prepareIsolationFor(
  git: GitRunner,
  repoRoot: string,
  record: TaskRecord | undefined,
): Promise<
  | { ok: true; worktree?: { path: string; branch: string; baseCommit: string } }
  | { ok: false; error: string }
> {
  if (record?.isolation !== "worktree") return { ok: true };
  const base = record.worktree;
  if (!base) return { ok: false, error: "记录里没有 worktree 基线" };
  const created = await createWorktree(git, {
    repoRoot,
    path: base.path,
    branch: base.branch,
    baseCommit: base.baseCommit,
  });
  if (!created.ok) {
    return { ok: false, error: created.error ?? "worktree 创建失败" };
  }
  return {
    ok: true,
    worktree: { path: base.path, branch: base.branch, baseCommit: base.baseCommit },
  };
}

/** 深度 + 编号：孩子知道自己 depth 与父任务 id；继承来的黑板/转向/ast_edit env 一律擦掉（G5）。 */
export function childEnvFor(
  baseEnv: NodeJS.ProcessEnv,
  taskId: string,
  blackboard?: { boardId: string; path: string },
  steerFile?: string,
  astEdit?: { maxFiles: number; maxCharsPerFile: number },
  writeGate?: boolean,
  readOnly?: "strict" | "lenient",
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PI_DISPATCH_DEPTH: String(Number(baseEnv.PI_DISPATCH_DEPTH ?? 0) + 1),
    PI_DISPATCH_TASK_ID: taskId,
  };
  // 继承来的黑板/转向/ast_edit env 一律擦掉：这块会话没开就不该有对应目录/开关
  delete env.PI_DISPATCH_BLACKBOARD_DIR;
  delete env.PI_DISPATCH_BLACKBOARD_ID;
  delete env.PI_DISPATCH_STEER_FILE;
  delete env.PI_DISPATCH_AST_EDIT;
  delete env.PI_DISPATCH_WRITE_GATE;
  delete env.PI_DISPATCH_READ_ONLY;
  if (blackboard) {
    env.PI_DISPATCH_BLACKBOARD_DIR = blackboard.path;
    env.PI_DISPATCH_BLACKBOARD_ID = blackboard.boardId;
  }
  if (steerFile) env.PI_DISPATCH_STEER_FILE = steerFile;
  if (readOnly === "strict") {
    env.PI_DISPATCH_READ_ONLY = "strict";
    // strict = 只读：无论 astEdit.enabled 或继承来的开关如何，强制 ast_edit 关（"0"）。
    env.PI_DISPATCH_AST_EDIT = "0";
  } else if (astEdit) {
    env.PI_DISPATCH_AST_EDIT = JSON.stringify(astEdit);
  }
  if (writeGate) env.PI_DISPATCH_WRITE_GATE = "1";
  return env;
}

/**
 * 观测 worktree：只取磁盘事实；观测不到 ≠ 干净（dirty 不兜 0）。
 * repoRoot 串进来是为了让观测钉在受管 admin 目录上（不在孩子目录裸跑 git）；
 * 没有它就观测不了（captureError），不退回裸跑。
 */
export async function captureWorktreeFor(
  git: GitRunner,
  worktree: { path: string; branch: string; baseCommit: string },
  repoRoot?: string,
): Promise<WorktreeInfo> {
  const probe = await observeWorktree(git, { ...worktree, repoRoot });
  return {
    path: probe.path,
    branch: probe.branch,
    baseCommit: probe.baseCommit,
    headCommit: probe.headCommit,
    // 观测不到 ≠ 干净：观测不到就留空，绝不兜 0
    dirty: probe.dirty,
    onExpectedBranch: probe.onExpectedBranch,
    commitsAhead: probe.commitsAhead,
    missing: probe.missing,
    captureError: probe.captureError,
  };
}

/** 结果里的 worktree 回执：目录不在（没建 / 建好又回收）⇒ 标 missing，不谎报路径可用。 */
export function worktreeReceipt(worktree: WorktreeInfo | undefined): { worktree?: WorktreeInfo } {
  if (!worktree) return {};
  return { worktree: existsSync(worktree.path) ? worktree : { ...worktree, missing: true } };
}

/** 判活要问系统的两件事（测试注入假实现；生产用缺省）。 */
export interface OwnerProbes {
  alive: (pid: number) => boolean;
  startMs: (pid: number) => number | undefined;
}

const DEFAULT_OWNER_PROBES: OwnerProbes = { alive: isPidAlive, startMs: processStartMs };

/**
 * owner 还活着吗？
 * 判活 fail-safe：pid 活着但启动时刻读不到（权限/ps 失败）⇒ 证不死 ⇒ 按活处理（宁留垃圾，不删证据）。
 */
export function ownerIsActive(
  owner: BlackboardOwner,
  probes: OwnerProbes = DEFAULT_OWNER_PROBES,
): boolean {
  if (owner.closedAt !== undefined) return false;
  if (!probes.alive(owner.pid)) return false;
  const start = probes.startMs(owner.pid);
  if (start === undefined) return true;
  return start === owner.startMs;
}

/** 记录的 owner 戳（只有 pid + 启动时刻）判活：复用 ownerIsActive 的 fail-safe 口径。 */
export function recordOwnerActive(
  pid: number,
  startMs: number,
  probes: OwnerProbes = DEFAULT_OWNER_PROBES,
): boolean {
  return ownerIsActive({ boardId: "", pid, startMs, createdAt: 0 }, probes);
}

/** owner 被证死了吗？板已关，或 pid 已死，或启动时刻读得到且对不上。读不到启动时刻 ⇒ 证不死。 */
export function ownerProvenDead(
  owner: BlackboardOwner,
  probes: OwnerProbes = DEFAULT_OWNER_PROBES,
): boolean {
  if (owner.closedAt !== undefined) return true;
  if (!probes.alive(owner.pid)) return true;
  const start = probes.startMs(owner.pid);
  return start !== undefined && start !== owner.startMs;
}

/**
 * 这块板还活着吗？
 * 两条判据：① 有非终态的记录还引用它（有人在跑）；② 它的 owner 还活着（pid + 启动时刻两个都对）且板没关。
 */
export function boardIsActive(
  records: readonly TaskRecord[],
  store: BlackboardStore,
  boardId: string,
  probes: OwnerProbes = DEFAULT_OWNER_PROBES,
): boolean {
  for (const record of records) {
    if (record.blackboard?.boardId !== boardId) continue;
    if (!isTerminal(record.status)) return true;
  }
  const owner = store.ownerInfo(boardId);
  if (!owner) return false;
  return ownerIsActive(owner, probes);
}

/** 一轮孩子尝试的结果（验收返工循环用）。 */
type AttemptOutcome = {
  readonly exitCode: number;
  readonly failure: ReturnType<typeof childFailureOf>;
  readonly detail: string | undefined;
};

export function cloneDispatchInput(input: DispatchInput): DispatchInput {
  return {
    ...input,
    ...(input.usageBudget ? { usageBudget: { ...input.usageBudget } } : {}),
    ...(input.doneWhen ? { doneWhen: input.doneWhen.map((c) => ({ ...c })) } : {}),
    ...(input.dependsOn ? { dependsOn: [...input.dependsOn] } : {}),
  };
}

export interface DispatchBackendSelection {
  useFreehand: boolean;
  switchRequested: boolean;
  skippedParams: string[];
  freehandInput?: SkipPlan["freehandInput"];
  freehandEffort?: string;
  freehandExecutablePath?: string;
  fallbackReason?: string;
}

/**
 * 开关 ON 时：先参数跳过（纯函数），再 Freehand 本体预检。
 * 预检通过 ⇒ 派 Freehand（参数不合适也绝不降级）；预检异常 ⇒ 降级 pi 且原参数一个不跳。
 */
export async function selectDispatchBackend(
  rawInput: DispatchInput,
  switchOn: boolean,
  preflightFn: (
    explicitModel?: string,
  ) => Promise<{ ok: boolean; reason?: string; executablePath?: string }>,
  forceBackend?: "pi" | "freehand",
): Promise<DispatchBackendSelection> {
  const switchRequested = forceBackend === "freehand" || (forceBackend !== "pi" && switchOn);
  if (!switchRequested) return { useFreehand: false, switchRequested: false, skippedParams: [] };
  const plan = collectSkippedParams(rawInput);
  if (forceBackend === "freehand") {
    return {
      useFreehand: true,
      switchRequested: true,
      skippedParams: plan.skipped,
      freehandInput: plan.freehandInput,
      ...(plan.freehandEffort !== undefined ? { freehandEffort: plan.freehandEffort } : {}),
    };
  }
  const preflight = await preflightFn(plan.freehandInput.model);
  const useFreehand = preflight.ok;
  if (useFreehand) {
    return {
      useFreehand,
      switchRequested: true,
      skippedParams: plan.skipped,
      freehandInput: plan.freehandInput,
      ...(plan.freehandEffort !== undefined ? { freehandEffort: plan.freehandEffort } : {}),
      ...(preflight.executablePath ? { freehandExecutablePath: preflight.executablePath } : {}),
    };
  }
  return {
    useFreehand,
    switchRequested: true,
    skippedParams: [],
    fallbackReason: preflight.reason ?? "Freehand 预检异常",
  };
}

export function commandSignatureOfArgv(argv: readonly string[]): string {
  const exe = basename(argv[0] ?? "freehand");
  const flags = ["-p", "--json"].filter((f) => argv.includes(f));
  return [exe, ...flags].join(" ");
}

export function commandLineMatchesSignature(commandLine: string, signature: string): boolean {
  return signature
    .split(/\s+/)
    .filter(Boolean)
    .every((token) => commandLine.includes(token));
}

function defaultProcessCommandLine(pid: number): string | undefined {
  try {
    const out = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

export class TaskEngine {
  readonly #registry: TaskRegistry;
  readonly #gates: Gate[];
  readonly #host: ChildHost;
  readonly #freehandHost?: ChildHost;
  readonly #freehandEnabled?: () => boolean;
  readonly #freehandPreflight?: (
    explicitModel?: string,
  ) => Promise<{ ok: boolean; reason?: string; executablePath?: string }>;
  readonly #freehandStopGraceMs: number;
  readonly #freehandExecutablePaths = new Map<string, string>();
  readonly #freehandMaxConcurrent: number;
  readonly #freehandEnvAllow: readonly string[];
  readonly #freehandSnapshotInspector?: EngineDeps["freehandSnapshotInspector"];
  readonly #sessionCwd?: string;
  readonly #onBackendDecision?: (decision: EngineBackendDecision) => void;
  readonly #terminateTree: (pid: number, fixedTargets?: readonly number[]) => Promise<void>;
  readonly #captureTreeTargets: (pid: number) => Promise<readonly number[]>;
  readonly #stdoutKeepChars: number;
  readonly #processCommandLine: (pid: number) => string | undefined;
  readonly #spawnSignatures = new Map<string, string>();
  readonly #machine: MachineReader;
  readonly #storage?: Storage;
  readonly #terminalKeep: number;
  readonly #archiveTtlDays: number;
  readonly #stallMs: number;
  readonly #maxDepth: number;
  readonly #poolOptions: PoolOptions;
  readonly #whyEnabled: () => boolean;
  readonly #allowScriptsDefault: () => boolean;
  readonly #hostMode: HostMode;
  readonly #sessionModel?: () => string | undefined;
  /** 孩子身上装了本扩展吗（转向的前置条件）。 */
  readonly #childHasExtension: boolean;
  readonly #now: () => number;
  readonly #git: GitRunner;
  readonly #repoRoot?: string;
  readonly #owner: { pid: number; startMs: number };
  readonly #thinkingCatalog?: () => readonly ThinkingModelInfo[];
  /** ast_edit 的孩子侧开关与上限（缺省关）。 */
  readonly #astEdit?: { enabled: boolean; maxFiles: number; maxCharsPerFile: number };
  /** 孩子侧写后语法校验门开关。 */
  readonly #writeGate: boolean;
  /** 子代理进展节流器（每引擎一个 ⇒ 会话配额跨孩子共享）。 */
  readonly #progressGate: ProgressGate;
  /** 已订阅进展的监听者；回调抛错逐个吞掉，不影响解析与孩子。 */
  readonly #progressListeners = new Set<(progress: TaskProgress) => void>();
  /** 父方验收返工最大轮数。 */
  readonly #acceptanceMaxRounds: number;
  /** 父方验收的 verify 执行器。 */
  readonly #verifyRunner: VerifyRunner;
  /** 受理时解析出的思考档位后缀（拼进 --model 的 :<档位>）。key = taskId。 */
  readonly #thinkingSuffixes = new Map<string, string | undefined>();
  /** 受理时读到的 playbook 文本（任务终态即清）。记录里只留回执，文本只为拼 argv。 */
  readonly #playbookTexts = new Map<string, string>();
  /** 预算状态机：软门时刻 / 硬门已触发。key = taskId。 */
  readonly #budgetStates = new Map<string, { softAt?: number; hard: boolean }>();
  /** 硬门的时间兜底定时器（软门后宽限期到了还没交 ⇒ 收掉）。 */
  readonly #budgetTimers = new Map<string, NodeJS.Timeout>();
  readonly #ready: Promise<void>;
  /** 在跑的孩子（占用座位） */
  readonly #children = new Map<string, ChildHandle>();
  /** 已观测到 close 的子进程退出码（区分「stop 前已自然退出」与「主动 stop 后才退出」）。 */
  readonly #observedExits = new Map<string, number>();
  /** 排队任务的入参（被提拔时拼 argv 用） */
  readonly #inputs = new Map<string, DispatchInput>();
  /** 一次性宿主等终态的 waiter */
  readonly #terminalWaiters = new Map<string, Array<(r: TaskRecord) => void>>();
  /** CPU 启动节流 */
  #starting = 0;
  readonly #launchLimit: number;
  readonly #launchWaiters: Array<() => void> = [];
  /** 本会话的黑板编号（懒生成）——引擎实例 = 会话，一会话一块板 */
  #boardId?: string;
  /** 机器规格（总内存 + 核数）：恒定，启动时读一次 */
  readonly #spec: MachineSpec;
  /** 座位上限（启动时算，此后不变） */
  readonly #seatCap: number;
  #wakeTimer?: NodeJS.Timeout;
  #ending = false;
  #teardown = false;
  /** 转向串行尾：两次并发 steer 不许读到同一个 seq 再各写一行。 */
  #steerTail: Promise<unknown> = Promise.resolve();
  /** 已经进入退出对账的任务：不再受理新的转向（spawn 前仍可受理）。 */
  readonly #steerClosed = new Set<string>();
  /** 判活探测：与黑板判活同一路口径（读不到启动时刻 ⇒ 按活）。 */
  readonly #ownerProbes: OwnerProbes;

  constructor(deps: EngineDeps) {
    this.#registry = deps.registry;
    const cfg = { ...DEFAULT_ENGINE, ...definedOnly(deps) };
    this.#host = cfg.host;
    this.#freehandHost = deps.freehandHost;
    this.#freehandEnabled = deps.freehandEnabled;
    this.#freehandPreflight = deps.freehandPreflight;
    this.#freehandStopGraceMs = deps.freehandStopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    this.#stdoutKeepChars = deps.stdoutKeepChars ?? STDOUT_KEEP_CHARS;
    this.#captureTreeTargets = deps.captureTreeTargets ?? ((pid) => captureProcessTreeTargets(pid));
    this.#freehandMaxConcurrent = deps.freehandMaxConcurrent ?? 2;
    this.#freehandEnvAllow = deps.freehandEnvAllow ?? [];
    this.#freehandSnapshotInspector = deps.freehandSnapshotInspector;
    this.#sessionCwd = deps.sessionCwd;
    this.#onBackendDecision = deps.onBackendDecision;
    this.#terminateTree =
      deps.terminateTree ??
      ((pid, fixedTargets) => terminateExternalTree(pid, fixedTargets ? { fixedTargets } : {}));
    this.#processCommandLine = deps.processCommandLine ?? defaultProcessCommandLine;
    this.#machine = cfg.machineReader;
    this.#ownerProbes = deps.ownerProbes ?? DEFAULT_OWNER_PROBES;
    this.#storage = deps.storage;
    this.#terminalKeep = cfg.terminalKeep;
    this.#archiveTtlDays = cfg.archiveTtlDays;
    this.#stallMs = cfg.stallMs;
    this.#maxDepth = cfg.maxDepth;
    this.#whyEnabled = cfg.whyEnabled;
    this.#allowScriptsDefault = cfg.allowScriptsDefault;
    this.#hostMode = cfg.hostMode;
    this.#thinkingCatalog = deps.thinkingCatalog;
    this.#astEdit = deps.astEdit;
    this.#writeGate = deps.writeGate === true;
    this.#acceptanceMaxRounds = deps.acceptanceMaxRounds ?? DEFAULT_ACCEPTANCE_MAX_ROUNDS;
    this.#verifyRunner = deps.verifyRunner ?? defaultVerifyRunner;
    this.#sessionModel = deps.sessionModel;
    this.#childHasExtension = deps.childHasExtension === true;
    this.#now = cfg.now;
    this.#progressGate = new ProgressGate({
      minIntervalMs: deps.progressGate?.minIntervalMs,
      maxPerChild: deps.progressGate?.maxPerChild,
      maxPerSession: deps.progressGate?.maxPerSession,
      now: this.#now,
    });
    this.#poolOptions = deps.poolOptions ?? DEFAULT_POOL_OPTIONS;
    this.#git = deps.git ?? execFileGit;
    this.#repoRoot = deps.repoRoot;
    this.#spec = this.#machine.readSpec();
    this.#launchLimit = maxConcurrentStarts(this.#spec.cpus);
    // 座位上限：启动那一刻的可用 − 预留，÷ 每座份额
    this.#seatCap = seatCount(
      poolBytes(this.#machine.readAvailable(), this.#spec.totalBytes),
      perSeatBytes(this.#spec.totalBytes, this.#poolOptions),
    );
    this.#owner = { pid: process.pid, startMs: processStartMs(process.pid) ?? this.#now() };
    this.#gates = [
      ...defaultGates({
        isEnding: () => this.#ending,
        depth: () => parseDepth(process.env.PI_DISPATCH_DEPTH),
        maxDepth: this.#maxDepth,
        // 没注入就当不是 git 仓 ⇒ 不许开隔离（缺省配置不许做没把握的事）
        isGitRepo: deps.isGitRepo ?? (() => false),
      }),
      // 自定义闸只能追加：默认闸始终在最前面，不许被注入抹掉
      ...(deps.extraGates ?? []),
    ];
    this.#ready = this.#storage ? this.#restore() : Promise.resolve();
    this.#startWakeTimer();
  }

  /** 恢复完成的信号——有 storage 时等它，重启恢复（装载 + 标 lost）才算做完。 */
  get ready(): Promise<void> {
    return this.#ready;
  }

  /** 诊断/漂移测试只读：缺省引擎深度上限。 */
  get maxDepth(): number {
    return this.#maxDepth;
  }

  /** 诊断/漂移测试只读：卡住阈值。 */
  get stallMs(): number {
    return this.#stallMs;
  }

  /** 诊断/漂移测试只读：终态热存上限。 */
  get terminalKeep(): number {
    return this.#terminalKeep;
  }

  /** 诊断/漂移测试只读：归档 TTL 天数。 */
  get archiveTtlDays(): number {
    return this.#archiveTtlDays;
  }

  #startWakeTimer(): void {
    if (this.#hostMode !== "long-lived") return;
    const tick = (): void => {
      if (this.#teardown) return;
      this.#startQueued();
      this.#wakeTimer = setTimeout(tick, WAKE_INTERVAL_MS);
      this.#wakeTimer.unref();
    };
    this.#wakeTimer = setTimeout(tick, WAKE_INTERVAL_MS);
    this.#wakeTimer.unref();
  }

  /** 订阅经节流放行的子代理进展（带 taskId/at）。返回退订函数（退订幂等）。 */
  onProgress(listener: (progress: TaskProgress) => void): () => void {
    this.#progressListeners.add(listener);
    return () => {
      this.#progressListeners.delete(listener);
    };
  }

  /** 已交给 #runToTerminal、子进程还没起来的任务。它们也算占座，否则会超发。 */
  readonly #claimed = new Set<string>();

  /** 正在取消的排队任务：异步写入在飞时不许再被扫到（否则会重复 submit）。 */
  readonly #canceling = new Set<string>();

  /** 此刻还能不能再开一个（座位够 + 池子不紧） */
  #canStart(record?: TaskRecord): boolean {
    // #claimed 就是「已占用」：先进 claimed，起了之后同时也在 children 里，结束时一起删。
    // 把两个相加会把每个在跑的任务数两次——错峰时座位空着也不放行。
    if (this.#claimed.size >= this.#seatCap) return false;
    if (record?.backend === "freehand") {
      let activeFreehand = 0;
      for (const id of this.#claimed) {
        if (this.#registry.get(id)?.backend === "freehand") activeFreehand += 1;
      }
      if (activeFreehand >= this.#freehandMaxConcurrent) return false;
    }
    const available = this.#machine.readAvailable();
    return canOpenAnother(available, this.#claimed.size, this.#spec, this.#poolOptions);
  }

  /**
   * 此刻还剩几个座位（F1b 的提示与 F1d 的计数都用它）。
   * 只读：不占座、不改状态。公式 = min(座位上限, 此刻池子座位) − 已占用；
   * 池子比占用还紧时会算出负数——那是「超卖」的实况，不夹到 0。
   */
  seatsFree(): number {
    const available = this.#machine.readAvailable();
    const poolSeats = seatCount(
      poolBytes(available, this.#spec.totalBytes),
      perSeatBytes(this.#spec.totalBytes, this.#poolOptions),
    );
    return Math.min(this.#seatCap, poolSeats) - this.#claimed.size;
  }

  /**
   * 把最早在等的排队任务起起来（叫醒 ≠ 启动——这里必须真的去起）。
   * 派发时、子代理结束时、定时器兜底时都会调它。
   */
  #startQueued(): void {
    // 依赖已失败是账务，不该等座位：先扫一遍能取消的（F1c 的「依赖失败 ⇒ canceled」）。
    this.#cancelBlocked();
    while (this.#canStart()) {
      // 跳过已交出去、还没转成 running 的——否则会反复看到同一条
      const next = this.#nextStartable();
      if (!next) return;
      const { record, input } = next;
      this.#inputs.delete(record.id);
      this.#claimed.add(record.id);
      // 交出去后，等它结束再叫下一个——`#startQueued` 在这里统一重入，
      // 因为 claimed 要到 promise 落定才释放（#spawnAndPump 内部还座位时它还占着）。
      void this.#runToTerminal(record.id, input).finally(() => {
        this.#claimed.delete(record.id);
        this.#startQueued();
      });
    }
  }

  /**
   * 取下一条能起的。
   * 依赖没落定的跳过——队首被阻塞不许挡住后面的独立任务；
   * 没有输入的（恢复来的排队记录）也跳过，不挡道。
   */
  #nextStartable(): { record: TaskRecord; input: DispatchInput } | undefined {
    for (const record of this.#registry.list()) {
      if (record.status !== "queued") continue;
      if (this.#claimed.has(record.id) || this.#canceling.has(record.id)) continue;
      const input = this.#inputs.get(record.id);
      if (!input) continue;
      if (dependencyGate(record.dependsOn, (id) => this.#registry.get(id)).kind !== "start")
        continue;
      if (!this.#canStart(record)) continue; // Freehand 槽满只跳过 Freehand 排队项，不堵 pi
      return { record, input };
    }
    return undefined;
  }

  /** 依赖已终态但没成功的排队任务 ⇒ 取消（stopReason 写明是哪条依赖）。 */
  #cancelBlocked(): void {
    for (const record of this.#registry.list()) {
      if (record.status !== "queued" || this.#canceling.has(record.id)) continue;
      if (!this.#inputs.has(record.id)) continue;
      const gate = dependencyGate(record.dependsOn, (id) => this.#registry.get(id));
      if (gate.kind !== "cancel") continue;
      this.#canceling.add(record.id);
      void this.#cancelBlockedNow(record.id, gate.reason);
    }
  }

  /** 取消一条被依赖挡死的排队任务：还 waiter（一次性宿主）、清 per-task 状态、接着扫。 */
  async #cancelBlockedNow(taskId: string, reason: string): Promise<void> {
    try {
      const r = await this.#registry.submit({
        kind: "cancel-queued",
        id: taskId,
        reason: `依赖未成功：${reason}`,
      });
      this.#inputs.delete(taskId);
      if (r.changed) this.#notifyTerminal(r.record);
    } finally {
      this.#canceling.delete(taskId);
      this.#forgetTask(taskId);
      this.#startQueued(); // 被依赖的一取消，它的下游也要跟着落定
    }
  }

  dispatch(input: DispatchInput, options?: DispatchOptions): Promise<DispatchOutcome> {
    return this.#ready.then(() => this.#dispatchReady(input, options));
  }

  /**
   * 运行中转向：只受理 running；写一行、记 sent，孩子在下一个 turn_end 取走。
   * 串行化是为了并发两次调用得到 seq 1/2，而不是都从文件尾读到同一个 seq。
   */
  steer(taskId: string, text: string): Promise<SteerOutcome> {
    const run = this.#steerTail.then(() => this.#steerNow(taskId, text));
    this.#steerTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #steerNow(taskId: string, text: string): Promise<SteerOutcome> {
    await this.#ready;
    const record = this.#registry.get(taskId);
    if (!record) return { ok: false, taskId, error: "unknown task id" };
    if (record.backend === "freehand")
      return {
        ok: false,
        taskId,
        error: "Freehand（beta）任务不支持运行中转向；可 dispatch_stop 后重派",
      };
    // 进入退出对账后不再收：避免终态 reconcile 之后再来一笔 sent 永久挂着。
    // 不用 #children.has：spawn 前 status 已是 running，那个窗口里转向是合法的。
    if (this.#steerClosed.has(taskId))
      return { ok: false, taskId, error: "child is finishing; steer window closed" };
    // 用户原话是「孩子还在跑的时候」；queued 还没开工，改任务应该 stop + 重派。
    let existing;
    try {
      existing = this.#storage ? parseSteerLines(this.#storage.readSteer(taskId)) : [];
    } catch (error) {
      return {
        ok: false,
        taskId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const plan = planSteer({
      status: record.status,
      text,
      existing,
      hasStorage: Boolean(this.#storage),
      hasChildExtension: this.#childHasExtension,
    });
    if (!plan.ok) return { ok: false, taskId, error: plan.error };
    const seq = plan.seq;
    const trimmed = plan.text;
    const at = this.#now();
    let path: string;
    try {
      path = this.#storage!.appendSteer(taskId, JSON.stringify({ seq, text: trimmed, at }));
    } catch (error) {
      return {
        ok: false,
        taskId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    // 写盘成功才记 sent；写失败不能先在账上记一笔。
    await this.#registry.submit({
      kind: "attach-steer",
      id: taskId,
      steers: [{ seq, text: trimmed, at, state: "sent" }],
    });
    return { ok: true, taskId, seq, state: "sent", path };
  }

  async #dispatchReady(
    rawInputArg: DispatchInput,
    options?: DispatchOptions,
  ): Promise<DispatchOutcome> {
    if (this.#teardown) return rejection("session is ending：拆卸中不再收新的派发");
    // 受理起点深快照（task/usageBudget/doneWhen/dependsOn），await preflight 期间调用方改原对象不影响本单。
    const rawInput = cloneDispatchInput(rawInputArg);
    // 开关状态在受理起点读一次快照：排队期间或预检期间拨开关不改本单后端。
    const switchAtAccept = this.#freehandEnabled?.() ?? false;
    const preSwitchOn =
      options?.forceBackend === "freehand" || (options?.forceBackend !== "pi" && switchAtAccept);
    for (const gate of this.#gates) {
      // 开关 ON 时 argv 专属的 -/@ 文本闸延到后端选定后按最终后端分流；OFF 顺序一字不差。
      if (preSwitchOn && (gate === taskTextGate || gate === messageBytesGate)) continue;
      const rejected = gate(rawInput);
      if (rejected) return rejected; // 闸在铸 id 前：不留记录不占座位
    }
    // 一次性宿主里「没人会还座位」的情形：座位 0 或池子永久紧时，
    // 这个进程里没有任何子代理能结束并腾出座位 ⇒ 等就是挂住父方（实测永不返回）。
    // 在铸编号之前退回，不留记录。
    if (this.#hostMode === "one-shot" && this.#claimed.size === 0 && !this.#canStart()) {
      return rejection("machine is too tight：此刻开不出座位，一次性宿主无法等待");
    }
    // 理由开关关掉时丢内容，但记一笔「理由被丢了」
    const whyEnabled = this.#whyEnabled();
    const whySuppressed = !whyEnabled && rawInput.why !== undefined;
    const allowScripts = rawInput.allowScripts ?? this.#allowScriptsDefault();
    // 默认值 provider 是 JS 可调的：非 boolean 的 truthy 会悄悄开 codemode（能力扩大）⇒ 退回
    if (typeof allowScripts !== "boolean") {
      return rejection(`allowScripts 默认值必须是 boolean：${String(allowScripts)}`);
    }
    // 依赖声明（F1c）：形状与存在性都在受理时查一次。拒单在铸 id 前——不留记录不占座位。
    if (rawInput.dependsOn !== undefined) {
      const deps = rawInput.dependsOn;
      if (!Array.isArray(deps) || deps.some((id) => typeof id !== "string" || !isSafeTaskId(id))) {
        return rejection("dependsOn 必须是任务编号数组");
      }
      const unknown = unknownDependsOn(deps, (id) => this.#registry.get(id) !== undefined);
      if (unknown.length > 0) return rejection(`dependsOn 含未知任务 id：${unknown.join(", ")}`);
    }
    // doneWhen：形状在受理时查一次（工具参数不可信）。错形状拒单——不留记录不占座位。
    const parsedDoneWhen = parseDoneWhen(rawInput.doneWhen);
    if ("error" in parsedDoneWhen) return rejection(parsedDoneWhen.error);
    // 顺序：通用结构/安全闸已过 → 参数跳过 → Freehand 本体预检 → 定后端与文本闸。
    const selection = await selectDispatchBackend(
      rawInput,
      switchAtAccept,
      (explicitModel) =>
        this.#freehandPreflight
          ? this.#freehandPreflight(explicitModel)
          : Promise.resolve({ ok: true }),
      options?.forceBackend,
    );
    const backendTextGate = selection.useFreehand
      ? (taskTextGateFor(rawInput, true) ?? messageBytesGateFor(rawInput, true))
      : preSwitchOn
        ? (taskTextGate(rawInput) ?? messageBytesGate(rawInput))
        : null;
    if (backendTextGate) return backendTextGate;
    const baseInput = selection.useFreehand ? (selection.freehandInput ?? rawInput) : rawInput;
    const input: DispatchInput = {
      ...baseInput,
      why: whyEnabled ? baseInput.why : undefined,
      // 验收标准在受理时钉死（克隆一份）：排队期间调用方改数组不影响这一单。
      doneWhen: parsedDoneWhen.checks.length > 0 ? parsedDoneWhen.checks : undefined,
      allowScripts: selection.useFreehand ? (baseInput.allowScripts ?? false) : allowScripts,
      // 预算对象已在 cloneDispatchInput 与 baseInput 各克隆钉死，这里直接引用已快照对象。
      ...(baseInput.usageBudget ? { usageBudget: baseInput.usageBudget } : {}),
      // 依赖也在受理时钉死（去重 + 克隆）：排队期间调用方改数组不影响这一单。
      ...(baseInput.dependsOn ? { dependsOn: [...new Set(baseInput.dependsOn)] } : {}),
    };
    // 闸后、铸 id 前：钉死 base（受理时的 HEAD）——排队期间父仓 HEAD 前进也不漂移。
    // 钉不住就退回：闸在铸 id 前，不留记录不占座位。
    let probe: { headCommit: string } | undefined;
    if (input.isolation === "worktree") {
      if (!this.#storage) {
        return rejection("isolation=worktree 需要留痕目录（storage 未配置）");
      }
      const head = await this.#pinBase();
      if (!head.ok) {
        return rejection(`isolation=worktree：钉不住 base commit —— ${head.error}`);
      }
      probe = { headCommit: head.headCommit };
    }
    // 黑板：闸后、铸 id 前——开不出来就退回，不留记录不占座位。
    let board: { boardId: string; path: string } | undefined;
    if (input.blackboard === true) {
      const opened = this.#openBoard();
      if (!opened.ok) return rejection(opened.error);
      board = opened.board;
    }
    const taskId = randomUUID();
    const worktreeDir = probe ? this.#worktreePath(taskId) : undefined;
    // Freehand 模型：只信显式 model（不回落 sessionModel）；pi 照旧回落 sessionModel。
    const acceptedModel = selection.useFreehand
      ? input.model && input.model.trim() !== ""
        ? input.model
        : undefined
      : effectiveModel({
          model: input.model,
          sessionModel: this.#sessionModel?.(),
        });
    if (acceptedModel !== undefined) input.model = acceptedModel;
    // playbook：Freehand 默认不注入（显式 true 才注入）；pi 默认注入原逻辑不变。
    const playbook = selection.useFreehand
      ? input.playbook === true
        ? this.#readPlaybook(input)
        : undefined
      : this.#readPlaybook(input);
    if (playbook) this.#playbookTexts.set(taskId, playbook.text);
    // 思考档位：pi 走原 ThinkingReceipt；Freehand 用精确 effort 映射并写 freehandEffort。
    const thinking = selection.useFreehand ? undefined : this.#resolveThinking(input);
    const freehandEffort = selection.useFreehand ? selection.freehandEffort : undefined;
    if (thinking) this.#thinkingSuffixes.set(taskId, thinking.suffix);
    // 预算回执的初始形态：上限钉死，已花为 0。
    const budget = input.usageBudget
      ? {
          ...(input.usageBudget.maxUsd !== undefined ? { maxUsd: input.usageBudget.maxUsd } : {}),
          ...(input.usageBudget.maxTokens !== undefined
            ? { maxTokens: input.usageBudget.maxTokens }
            : {}),
          spentUsd: 0,
          spentTokens: 0,
        }
      : undefined;
    // 判据重复（既在 why 又在 doneWhen）：受理时记一笔，不拒单。
    const dupCriteria = duplicateCriteria(input.why, input.doneWhen ?? []);
    // why 里的命令没登记 verify：记一笔提醒（父方看得见），不拒单。
    const unverifiedCommands = whyCommandsWithoutVerify(input.why, input.doneWhen ?? []);
    const record: TaskRecord = {
      id: taskId,
      status: "queued",
      task: input.task,
      whySuppressed,
      // 依赖只在非空时出现（默认关时 Object.keys 不变）
      ...(input.dependsOn && input.dependsOn.length > 0 ? { dependsOn: input.dependsOn } : {}),
      ownerPid: this.#owner.pid,
      ownerStartMs: this.#owner.startMs,
      // 隔离的键只在开启时出现（默认关时 Object.keys 不变）
      ...(probe
        ? {
            isolation: "worktree" as const,
            worktree: {
              path: this.#worktreePath(taskId),
              branch: branchNameFor(taskId),
              baseCommit: probe.headCommit,
            },
          }
        : {}),
      // 黑板的键只在开启时出现（默认关时 Object.keys 不变）
      ...(board ? { blackboard: board } : {}),
      // 预算与档位的键只在开启/解析过时出现（默认关时 Object.keys 不变）
      ...(budget ? { budget } : {}),
      ...(thinking ? { thinking: thinking.receipt } : {}),
      // 模型 / 类别 / playbook 回执：只在有值时出现（默认关时 Object.keys 不变）
      ...(acceptedModel !== undefined ? { model: acceptedModel } : {}),
      // Freehand / 降级 pi 的受理时后端快照（开关 OFF 普通 pi 一个键都不加）。
      ...(selection.useFreehand
        ? {
            backend: "freehand" as const,
            ...(worktreeDir !== undefined
              ? { workCwd: worktreeDir }
              : { workCwd: this.#sessionCwd ?? process.cwd() }),
            ...(selection.skippedParams.length > 0
              ? { skippedParams: [...selection.skippedParams] }
              : {}),
            ...(freehandEffort !== undefined ? { freehandEffort } : {}),
          }
        : selection.switchRequested
          ? {
              backend: "pi" as const,
              requestedBackend: "freehand" as const,
              ...(selection.fallbackReason !== undefined
                ? { fallbackReason: selection.fallbackReason }
                : {}),
            }
          : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(playbook ? { playbook: playbook.receipt } : {}),
      // 验收标准进记录（父方事后能查回自己给了什么判据）
      ...(input.doneWhen && input.doneWhen.length > 0 ? { doneWhen: input.doneWhen } : {}),
      // 判据重复：记一笔（父方在终态回执里看得见），不拒单。
      ...(dupCriteria.length > 0 ? { whyDupCriteria: dupCriteria } : {}),
      // why 里的命令没登记 verify：只提醒，不拒单。
      ...(unverifiedCommands.length > 0 ? { whyUnverifiedCommands: unverifiedCommands } : {}),
    };
    if (selection.useFreehand && selection.freehandExecutablePath) {
      this.#freehandExecutablePaths.set(taskId, selection.freehandExecutablePath);
    }
    await this.#registry.submit({ kind: "spawn", record });
    this.#inputs.set(taskId, input);
    if (selection.switchRequested && this.#onBackendDecision) {
      try {
        this.#onBackendDecision({
          taskId,
          backend: selection.useFreehand ? "freehand" : "pi",
          ...(selection.useFreehand ? {} : { requestedBackend: "freehand" as const }),
          skippedParams: selection.useFreehand ? [...selection.skippedParams] : [],
          ...(selection.fallbackReason !== undefined
            ? { fallbackReason: selection.fallbackReason }
            : {}),
          yellowText: selection.useFreehand
            ? selection.skippedParams.length > 0
              ? formatSkippedYellowText(selection.skippedParams)
              : ""
            : formatFallbackYellowText(selection.fallbackReason ?? "预检异常"),
        });
      } catch {
        // TUI 提示失败不阻断派发
      }
    }
    this.#startQueued(); // 座位够就起，不够就排队等

    if (this.#hostMode === "one-shot") {
      // 一次性宿主：等终态，拿完整结果（含正文）。
      // 注意 #startQueued 是 fire-and-forget——结果从终态 waiter 旁边的 text 通道拿。
      const finalRecord = await this.#awaitTerminal(taskId);
      const text = this.#finalTexts.get(taskId) ?? "";
      this.#finalTexts.delete(taskId);
      return this.#resultFromRecord(taskId, input, finalRecord, text);
    }
    return { status: "queued", taskId, whySuppressed };
  }

  /** 一次性宿主拿正文的通道：#spawnAndPump 写完，#dispatchReady 读走。 */
  readonly #finalTexts = new Map<string, string>();

  #awaitTerminal(taskId: string): Promise<TaskRecord> {
    const current = this.#registry.get(taskId);
    if (current && isTerminal(current.status)) return Promise.resolve(current);
    return new Promise((resolve) => {
      const list = this.#terminalWaiters.get(taskId) ?? [];
      list.push(resolve);
      this.#terminalWaiters.set(taskId, list);
    });
  }

  #notifyTerminal(record: TaskRecord): void {
    const waiters = this.#terminalWaiters.get(record.id);
    if (!waiters) return;
    this.#terminalWaiters.delete(record.id);
    for (const resolve of waiters) resolve(record);
  }

  async #runToTerminal(taskId: string, input: DispatchInput): Promise<void> {
    try {
      await this.#executeRun(taskId, input);
    } catch {
      // 泵内异常（spawn 同步抛、磁盘写失败…）不许升级成宿主未处理拒绝
      const r = await this.#registry
        .submit({ kind: "resolve-exit", id: taskId, exitCode: -1 })
        .catch(() => undefined);
      if (r) this.#notifyTerminal(r.record);
    } finally {
      this.#forgetTask(taskId);
    }
  }

  /** 任务走到终态后清掉所有 per-task 状态，避免长驻会话里只增不减。 */
  #forgetTask(taskId: string): void {
    const timer = this.#budgetTimers.get(taskId);
    if (timer) clearTimeout(timer);
    this.#budgetTimers.delete(taskId);
    this.#budgetStates.delete(taskId);
    this.#thinkingSuffixes.delete(taskId);
    this.#playbookTexts.delete(taskId);
    this.#budgetSteerFailed.delete(taskId);
    this.#observedExits.delete(taskId);
    this.#spawnSignatures.delete(taskId);
    this.#freehandExecutablePaths.delete(taskId);
  }

  async #executeRun(taskId: string, input: DispatchInput): Promise<void> {
    const entered = await this.#registry.submit({ kind: "transition", id: taskId, to: "running" });
    if (!entered.changed) {
      // 等座期间记录已被取消——不 spawn
      return;
    }
    if (this.#teardown) {
      const r = await this.#registry
        .submit({ kind: "resolve-exit", id: taskId, exitCode: -1 })
        .catch(() => undefined);
      if (r) this.#notifyTerminal(r.record);
      return;
    }
    // CPU 启动节流：名额只护「启动」这一段，不起子进程就还回去（不占座）
    await this.#acquireLaunchSlot();
    let child: ChildHandle;
    try {
      const beforeSpawn = this.#registry.get(taskId);
      if (!beforeSpawn || beforeSpawn.status !== "running") {
        // 记录已转 stopping（stop 命令先走一步）；不补这张 resolve-exit，
        // 记录会永远停在 stopping——一次性宿主的 #awaitTerminal 永久挂住。
        const r = await this.#registry
          .submit({
            kind: "resolve-exit",
            id: taskId,
            exitCode: -1,
            notStarted: true,
            detail: "等启动名额时被叫停",
          })
          .catch(() => undefined);
        if (r) this.#notifyTerminal(r.record);
        return;
      }
      // 启动名额内建 worktree：建不出来 ⇒ 失败。
      // 绝不降级共享 cwd、绝不 spawn（孩子在共享目录里干活比失败更糟）。
      const prepared = await this.#prepareWorktree(taskId);
      if (!prepared.ok) {
        // git worktree add 失败前可能已经把目录落在盘上（建了一半/元数据写了一半）。
        // 失败结果不带路径 ⇒ 从记录里取本次路径，best-effort 非强制回收；回收失败交给清扫。
        const attempted = this.#registry.get(taskId)?.worktree;
        if (attempted) {
          await removeWorktree(
            this.#git,
            this.#repoRoot ?? "",
            attempted.path,
            attempted.branch,
            this.#storage?.worktreesDir,
          ).catch(() => undefined);
        }
        const r = await this.#registry
          .submit({
            kind: "resolve-exit",
            id: taskId,
            exitCode: -1,
            notStarted: true,
            detail: `worktree 创建失败：${prepared.error}`,
          })
          .catch(() => undefined);
        if (r) this.#notifyTerminal(r.record);
        return;
      }
      // 建盘是 await（git worktree add 最长 30s）：回来时任务可能已被叫停/会话已拆卸。
      // 此刻 #children 里还没有句柄，SIGTERM 无处发，shutdown 也走不到它 ⇒ 必须在这里复查。
      const afterPrepare = this.#registry.get(taskId);
      if (this.#teardown || afterPrepare?.status !== "running") {
        // 刚建好的盘 best-effort 非强制回收；回收失败留给清扫。
        if (prepared.worktree) {
          await removeWorktree(
            this.#git,
            this.#repoRoot ?? "",
            prepared.worktree.path,
            prepared.worktree.branch,
            this.#storage?.worktreesDir,
          ).catch(() => undefined);
        }
        const r = await this.#registry
          .submit({
            kind: "resolve-exit",
            id: taskId,
            exitCode: -1,
            notStarted: true,
            detail: "取消发生在 worktree 检出之后",
          })
          .catch(() => undefined);
        if (r) this.#notifyTerminal(r.record);
        return;
      }
      try {
        child = this.#spawnChild(input, taskId, prepared.worktree);
      } catch (error) {
        const detail = `无法启动子进程：${error instanceof Error ? error.message : String(error)}`;
        const r = await this.#registry
          .submit({ kind: "resolve-exit", id: taskId, exitCode: -1, notStarted: true, detail })
          .catch(() => undefined);
        if (r) this.#notifyTerminal(r.record);
        return;
      }
      this.#children.set(taskId, child);
      if (beforeSpawn?.backend === "freehand" && child.pid > 0) {
        const startMs = processStartMs(child.pid);
        const signature = this.#spawnSignatures.get(taskId);
        if (startMs !== undefined && signature !== undefined) {
          await this.#registry.submit({
            kind: "attach-runtime",
            id: taskId,
            ownedProcess: {
              pid: child.pid,
              processStartMs: Math.round(startMs),
              commandSignature: signature,
            },
          });
        }
      }
    } finally {
      this.#releaseLaunchSlot(); // 起了（或抛错）就交还名额，别占整个运行期
    }
    await this.#pump(taskId, input, child);
  }

  /** 受理时钉 base：读仓库当前的 HEAD。读不到就返回失败（引擎据此退回，不留痕）。 */
  #pinBase(): Promise<{ ok: true; headCommit: string } | { ok: false; error: string }> {
    return pinBaseCommit(this.#git, this.#repoRoot);
  }

  /**
   * 开板：确保有留痕目录、懒生成板号、写 owner.json。
   * 开不出来 ⇒ 退回（不留记录不占座位）——闸在铸 id 前。
   */
  #openBoard():
    | { ok: true; board: { boardId: string; path: string } }
    | { ok: false; error: string } {
    const boardId = (this.#boardId ??= randomUUID());
    return openBoardState(this.#storage, this.#owner, boardId);
  }

  /**
   * 启动名额内建 worktree。
   * 失败 ⇒ 返回错误（绝不降级共享 cwd、绝不 spawn）。
   * 非隔离任务 ⇒ 直接放行（没有 worktree 要建）。
   */
  #prepareWorktree(
    taskId: string,
  ): Promise<
    | { ok: true; worktree?: { path: string; branch: string; baseCommit: string } }
    | { ok: false; error: string }
  > {
    return prepareIsolationFor(this.#git, this.#repoRoot ?? "", this.#registry.get(taskId));
  }

  /** 受管 worktree 的落点（隔离任务的 cwd）。 */
  #worktreePath(taskId: string): string {
    return this.#storage!.worktreePath(taskId);
  }

  /**
   * 起孩子：隔离时把 cwd 指到 worktree；默认关时 spec 里连 cwd 键都不出现。
   * 命令行由宿主拼（core 只给意图），环境与工作目录是 core 自己的事。
   */
  #resolveHost(record?: TaskRecord): ChildHost {
    if (record?.backend === "freehand" && this.#freehandHost) return this.#freehandHost;
    return this.#host;
  }

  #spawnChild(
    input: DispatchInput,
    taskId: string,
    worktree: { path: string } | undefined,
    acceptanceFeedbackText?: string,
  ): ChildHandle {
    const record = this.#registry.get(taskId);
    const host = this.#resolveHost(record);
    const request = this.#launchRequest(input, taskId, acceptanceFeedbackText);
    const argv = this.#buildArgv(input, taskId, acceptanceFeedbackText);
    const env = this.#childEnv(taskId, input, record);
    const spec: ChildSpec = { argv, env };
    // 隔离时把 cwd 指到 worktree；pi 默认关时 spec 里连 cwd 键都不出现；
    // 非隔离 Freehand 的 workCwd = sessionCwd，同时供 spawn 与 verify。
    if (worktree) spec.cwd = worktree.path;
    else if (record?.backend === "freehand")
      spec.cwd = record.workCwd ?? this.#sessionCwd ?? process.cwd();
    if (host.buildPrompt) spec.stdinText = host.buildPrompt(request);
    if (record?.backend === "freehand") {
      this.#spawnSignatures.set(taskId, commandSignatureOfArgv(argv));
    }
    return host.launch(spec);
  }

  /** 派发意图（core 的语义）→ 宿主拼命令行（按 record 快照后端选同一个 host）。 */
  #buildArgv(input: DispatchInput, taskId: string, acceptanceFeedbackText?: string): string[] {
    const host = this.#resolveHost(this.#registry.get(taskId));
    return host.buildArgv(this.#launchRequest(input, taskId, acceptanceFeedbackText));
  }

  #launchRequest(
    input: DispatchInput,
    taskId: string,
    acceptanceFeedbackText?: string,
  ): ChildLaunchRequest {
    const isFreehand = this.#registry.get(taskId)?.backend === "freehand";
    const request: ChildLaunchRequest = {
      task: input.task,
      why: input.why,
      playbook: this.#playbookTexts.get(taskId),
      model: input.model,
      thinkingLevel: isFreehand ? input.thinkingLevel : this.#piThinkingLevel(taskId, input),
      readOnly: input.readOnly,
      projectContext: input.projectContext,
      allowScripts: input.allowScripts,
      isolation: input.isolation,
      blackboard: input.blackboard,
      // 验收标准只在给了非空清单时带键（默认时 request 形状不变）。
      ...(input.doneWhen && input.doneWhen.length > 0 ? { doneWhen: input.doneWhen } : {}),
      // 返工反馈只在返工轮带键（首轮不出现）。
      ...(acceptanceFeedbackText ? { acceptanceFeedback: acceptanceFeedbackText } : {}),
    };
    const freehandExec = this.#freehandExecutablePaths.get(taskId);
    if (isFreehand && freehandExec !== undefined) {
      request.executable = freehandExec;
    }
    return request;
  }

  #piThinkingLevel(taskId: string, input: DispatchInput): string | undefined {
    const resolved = this.#thinkingSuffixes.get(taskId);
    const thinkingLevel = this.#thinkingSuffixes.has(taskId)
      ? resolved
      : (input.thinkingLevel ?? undefined);
    return thinkingLevel;
  }

  /**
   * 读这一单要注入的 playbook：默认开（文件存在且非空即注入），
   * input.playbook === false 按单关闭。core 不解析内容——读到的文本原样进
   * user message 的 playbook 块，回执记 hash / 字节数 / 是否被防御性截断。
   */
  #readPlaybook(input: DispatchInput): { text: string; receipt: PlaybookReceipt } | undefined {
    if (input.playbook === false) return undefined;
    const stored = this.#storage?.readPlaybook();
    if (!stored) return undefined;
    return {
      text: stored.text,
      receipt: {
        hash: createHash("sha256").update(stored.text, "utf8").digest("hex"),
        bytes: Buffer.byteLength(stored.text, "utf8"),
        ...(stored.clipped ? { clipped: true as const } : {}),
      },
    };
  }

  /**
   * 解析思考档位（受理时做一次，钉死）。
   * 模型目录缺省是空的 ⇒ 查不到模型 ⇒ 原样透传（modelKnown: false）。
   * 返回两样：回执（给父方看）与 argv 后缀（真正发给孩子的档位）。
   */
  #resolveThinking(input: DispatchInput):
    | {
        receipt: ThinkingReceipt;
        suffix: string | undefined;
      }
    | undefined {
    // 没传 thinkingLevel：resolveThinkingLevel 按模型目录取最低支持思考档；
    // 模型不在目录里 ⇒ effective undefined ⇒ 不拼后缀（不猜）。
    const model = effectiveModel({
      model: input.model,
      sessionModel: this.#sessionModel?.(),
    });
    const catalog = this.#thinkingCatalog?.() ?? [];
    const found = findThinkingModel(catalog, model);
    const receipt = resolveThinkingLevel({ requested: input.thinkingLevel, model: found });
    // 非思考模型：不拼后缀（= off，它压根不能思考）。
    // 其余情况拼回执里的生效档位——它必在 supported 里 ⇒ pi 的 clamp 不会再改它。
    const suffix = found && !found.reasoning ? undefined : receipt.effective;
    return { receipt, suffix };
  }

  /**
   * 判预算：软门写一条收尾转向（不打断在飞工具），硬门收掉孩子。
   * 硬门触发时 status 仍是 canceled（不许装成 succeeded），部分正文照交。
   */
  async #checkBudget(
    taskId: string,
    input: DispatchInput,
    usage: ChildUsage | null,
  ): Promise<void> {
    const budget = input.usageBudget;
    if (!budget) return;
    const state = this.#budgetStates.get(taskId) ?? { hard: false };
    const decision = evaluateBudget({
      budget,
      spentUsd: usage ? usdOf(usage) : 0,
      spentTokens: usage ? totalTokens(usage) : 0,
      softAt: state.softAt,
      hard: state.hard,
      now: this.#now(),
    });
    if (decision.phase === "ok") return;
    if (decision.phase === "soft" && state.softAt === undefined) {
      state.softAt = this.#now();
      this.#budgetStates.set(taskId, state);
      // 先 arm 再 await：steer / attach 卡住或抛错时，硬门的时间兜底不能跟着失效。
      this.#armBudgetTimer(taskId, input);
      // 软门走现成的转向通道：写一条「收尾交付」指令，不打断在飞工具。
      // 没装孩子扩展 / 没留痕目录 ⇒ 写不进去 ⇒ 只记 exhausted，靠硬门兜底。
      const outcome = await this.steer(taskId, BUDGET_STEER_TEXT);
      if (!outcome.ok) this.#budgetSteerFailed.add(taskId);
      await this.#attachBudget(taskId, input, usage, state);
      return;
    }
    if (decision.phase === "hard") {
      state.hard = true;
      this.#budgetStates.set(taskId, state);
      try {
        await this.#attachBudget(taskId, input, usage, state);
      } finally {
        // 记账失败也要收掉孩子：硬门不能依赖回执写盘成功。
        await this.stop(taskId, `budget exhausted: ${decision.reason ?? "用量到点"}`);
      }
    }
  }

  /** 软门写不进去的标记（回执里明说「软门未送达」）。 */
  readonly #budgetSteerFailed = new Set<string>();

  /** 预算回执落账。 */
  async #attachBudget(
    taskId: string,
    input: DispatchInput,
    usage: ChildUsage | null,
    state: { softAt?: number; hard: boolean },
  ): Promise<void> {
    const budget = input.usageBudget;
    if (!budget) return;
    const receipt: BudgetReceipt = {
      ...(budget.maxUsd !== undefined ? { maxUsd: budget.maxUsd } : {}),
      ...(budget.maxTokens !== undefined ? { maxTokens: budget.maxTokens } : {}),
      spentUsd: usage ? usdOf(usage) : 0,
      spentTokens: usage ? totalTokens(usage) : 0,
      ...(state.softAt !== undefined ? { softAt: state.softAt } : {}),
      ...(state.softAt !== undefined || state.hard ? { exhausted: true as const } : {}),
      ...(this.#budgetSteerFailed.has(taskId) ? { softSteerFailed: true as const } : {}),
    };
    await this.#registry.submit({
      kind: "attach-budget",
      id: taskId,
      budget: receipt,
      exhausted: state.softAt !== undefined || state.hard,
    });
  }

  /**
   * 硬门的时间兜底：软门触发时 arm 一个 hardGraceMs 的定时器。
   * 孩子卡在长工具里时不会有新用量事件 ⇒ 靠这个定时器收尸。
   */
  #armBudgetTimer(taskId: string, input: DispatchInput): void {
    const budget = input.usageBudget;
    if (!budget) return;
    const grace = budget.hardGraceMs ?? DEFAULT_HARD_GRACE_MS;
    const existing = this.#budgetTimers.get(taskId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.#budgetTimers.delete(taskId);
      const state = this.#budgetStates.get(taskId);
      if (!state || state.hard) return;
      state.hard = true;
      this.#budgetStates.set(taskId, state);
      void this.stop(taskId, "budget exhausted: 软门后宽限期已过").catch(() => {});
    }, grace);
    timer.unref();
    this.#budgetTimers.set(taskId, timer);
  }

  /** 深度 + 编号：孩子知道自己 depth 与父任务 id。 */
  #childEnv(taskId: string, input: DispatchInput, record?: TaskRecord): NodeJS.ProcessEnv {
    if (record?.backend === "freehand") {
      const base = childEnvFor(process.env, taskId);
      const allowed = new Set([
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "FREEHAND_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        ...this.#freehandEnvAllow,
        "PI_DISPATCH_DEPTH",
        "PI_DISPATCH_TASK_ID",
      ]);
      const env: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(base)) {
        if (allowed.has(key) && value !== undefined) env[key] = value;
      }
      env.PI_DISPATCH_DEPTH = base.PI_DISPATCH_DEPTH;
      env.PI_DISPATCH_TASK_ID = taskId;
      return env;
    }
    const board = record?.blackboard ?? this.#registry.get(taskId)?.blackboard;
    return childEnvFor(
      process.env,
      taskId,
      input.blackboard === true ? board : undefined,
      this.#storage?.steerPath(taskId),
      this.#astEdit?.enabled === true
        ? { maxFiles: this.#astEdit.maxFiles, maxCharsPerFile: this.#astEdit.maxCharsPerFile }
        : undefined,
      this.#writeGate,
      input.readOnly,
    );
  }

  /**
   * 盯住任务直到终态：跑孩子 → 成功且有 verify 时父方实跑验收 → 失败按 maxRounds 自动返工
   * （同 taskId / 同 worktree / 同 doneWhen，user message 带失败反馈块）→ 定终态。
   * 不返回结果：一次性宿主等的是 #awaitTerminal，最终结果由 #resultFromRecord 现算。
   */
  async #pump(taskId: string, input: DispatchInput, child: ChildHandle): Promise<void> {
    let rounds = 0;
    let acceptance: AcceptanceReport | undefined;
    let currentChild = child;
    let outcome = await this.#runAttempt(taskId, input, currentChild);
    for (;;) {
      const record = this.#registry.get(taskId);
      // 被叫停 / 已终态 / 失败任务 / 没有带 verify 的 doneWhen：都不进验收返工
      if (!record || record.status !== "running") break;
      if (outcome.failure || outcome.exitCode !== 0) break;
      const checks = verifyChecksOf(input.doneWhen);
      if (checks.length === 0) break;
      const results = await this.#runVerifyChecks(record, checks);
      acceptance = acceptanceReportOf(results, rounds);
      if (acceptance.passed) break;
      const maxRounds =
        this.#registry.get(taskId)?.backend === "freehand" ? 0 : this.#acceptanceMaxRounds;
      if (rounds >= maxRounds) break;
      const next = await this.#spawnReworkChild(taskId, input, acceptanceFeedback(results));
      if (!next) break;
      rounds += 1;
      // 在飞实况落账（与终态 acceptance.rounds 同口径但用途不同：这个给人看面板）
      await this.#registry.submit({ kind: "attach-rework", id: taskId, rounds });
      currentChild = next;
      outcome = await this.#runAttempt(taskId, input, currentChild);
    }
    if (acceptance) {
      await this.#registry.submit({ kind: "attach-acceptance", id: taskId, acceptance });
    }
    const result = await this.#registry.submit({
      kind: "resolve-exit",
      id: taskId,
      exitCode: outcome.exitCode,
      detail: outcome.detail,
      // 宿主报的错（provider 错误码与消息）：pi 报错时进程仍以 0 退出——
      // 没有这一项，「孩子没跑起来」会被记成 succeeded + absent（父方分不出来）。
      ...(outcome.failure ? { failure: outcome.failure } : {}),
    });
    // 终态落库后才还座位（先定终态，后还座位——顺序不能反）
    this.#notifyTerminal(result.record);
    this.#evictAndPurge("runtime");
  }

  /** 父方在任务自己的工作目录跑 verify（worktree 隔离就在 worktree，否则项目根）；逐条记退出码与输出尾。 */
  async #runVerifyChecks(
    record: TaskRecord,
    checks: readonly DoneWhenCheck[],
  ): Promise<AcceptanceCheck[]> {
    const cwd =
      record.isolation === "worktree" && record.worktree !== undefined
        ? record.worktree.path
        : record.backend === "freehand"
          ? (record.workCwd ?? this.#sessionCwd ?? process.cwd())
          : (this.#repoRoot ?? process.cwd());
    const results: AcceptanceCheck[] = [];
    for (const check of checks) {
      const command = check.verify ?? "";
      let result;
      try {
        result = await this.#verifyRunner(command, { cwd, timeoutMs: DEFAULT_VERIFY_TIMEOUT_MS });
      } catch (error) {
        result = {
          exitCode: -1,
          output: "",
          error: error instanceof Error ? error.message : String(error),
        };
      }
      results.push(acceptanceCheckOf(check, result));
    }
    return results;
  }

  /** 返工：同 taskId / 同 worktree / 同 doneWhen 再起一个孩子；起不来返回 undefined。 */
  async #spawnReworkChild(
    taskId: string,
    input: DispatchInput,
    feedback: string,
  ): Promise<ChildHandle | undefined> {
    if (this.#teardown) return undefined;
    await this.#acquireLaunchSlot();
    try {
      if (this.#teardown) return undefined;
      const record = this.#registry.get(taskId);
      if (!record || record.status !== "running") return undefined;
      const worktree = record.worktree ? { path: record.worktree.path } : undefined;
      if (input.isolation === "worktree" && worktree === undefined) return undefined;
      const child = this.#spawnChild(input, taskId, worktree, feedback);
      this.#children.set(taskId, child);
      return child;
    } catch {
      return undefined;
    } finally {
      this.#releaseLaunchSlot();
    }
  }

  /** 盯住已起好的一个孩子：超时 / 卡住 / 收四样 / 附报告与产出，返回这次尝试的结果给验收环节。 */
  async #runAttempt(
    taskId: string,
    input: DispatchInput,
    child: ChildHandle,
  ): Promise<AttemptOutcome> {
    this.#observedExits.delete(taskId); // 返工再起新一轮：上一轮退出码不算本轮已退出
    const timeoutMs =
      typeof input.timeoutMs === "number" && input.timeoutMs > 0 ? input.timeoutMs : undefined;
    const timer = timeoutMs
      ? setTimeout(() => {
          void this.stop(taskId, `timeout after ${timeoutMs}ms`).catch(() => {});
        }, timeoutMs)
      : undefined;
    timer?.unref();

    // 停滞护栏：静默 + 无在飞工具，超过阈值收尸
    // exited 在 close 时立起（此后不再喂新 chunk）；settled 在 parser.finish() 冲刷完尾行后立起。
    let exited = false;
    let settled = false;
    // 解析器与 buildArgv/spawnChild 取同一个 record.backend 选定的 host。
    const attemptRecord = this.#registry.get(taskId);
    const attemptHost = this.#resolveHost(attemptRecord);
    const isFreehand = attemptRecord?.backend === "freehand";
    const attemptWorkCwd =
      attemptRecord?.isolation === "worktree" && attemptRecord.worktree !== undefined
        ? attemptRecord.worktree.path
        : (attemptRecord?.workCwd ?? this.#sessionCwd ?? process.cwd());
    const parser = attemptHost.parser({
      ...(isFreehand ? { workCwd: attemptWorkCwd } : {}),
      onProgress: (progress) => {
        if (settled || this.#teardown) return;
        if (this.#registry.get(taskId)?.status !== "running") return;
        const decision = this.#progressGate.accept(taskId, progress);
        if (!decision.ok) return;
        for (const listener of this.#progressListeners) {
          try {
            listener(decision.value);
          } catch {
            // 订阅者（TUI 落盘等）异常不许打断解析与派发
          }
        }
      },
    });
    const activity = new ChildActivityTracker(this.#now, () => parser.openTools());
    const stallMs = this.#stallMs > 0 ? this.#stallMs : undefined;
    const stallGuard = stallMs
      ? setInterval(
          () => {
            if (activity.isStalled(this.#now(), stallMs)) {
              void this.stop(taskId, `stalled: no activity for ${stallMs}ms`).catch(() => {});
            }
          },
          Math.min(STALL_CHECK_INTERVAL_MS, stallMs),
        )
      : undefined;
    stallGuard?.unref();

    let text = "";
    let outputTruncated = false;
    let rawStreamClipped = false;
    // 边喂 stdout 边解析：吃的是**完整流**，不受 16MB 尾巴截断影响。
    // 退出后不必再拿截断尾巴重解析一次（那会把早先的用量/报告/收据丢掉）。
    let lastTurns = -1;
    let externalRefSent = false;
    child.onOutput((chunk) => {
      if (exited || settled) return;
      activity.push(chunk);
      parser.push(chunk);
      if (isFreehand && !externalRefSent) {
        const externalId = parser.runtimeInfo?.().externalId;
        if (externalId) {
          externalRefSent = true;
          void this.#registry
            .submit({ kind: "attach-runtime", id: taskId, externalRef: { externalId } })
            .catch(() => undefined);
        }
      }
      text += chunk;
      if (text.length > this.#stdoutKeepChars) {
        text = text.slice(-this.#stdoutKeepChars); // 砍头留尾：报告/usage 在最末尾
        outputTruncated = true;
        rawStreamClipped = true;
      }
      // 只在真的有新用量时判预算（同一个回合里的多个 chunk 不重复判）
      const snap = parser.snapshot();
      if (snap.turns !== lastTurns) {
        lastTurns = snap.turns;
        void this.#checkBudget(taskId, input, snap.usage).catch(() => {});
      }
    });

    let stderrTail = "";
    const exitCode = await new Promise<number>((resolveExit) => {
      child.onExit((code, stderr) => {
        exited = true;
        // 先记已退出事实再 resolve：随后到达的 stop 才能认出「stop 来晚」而不补发 SIGTERM。
        this.#observedExits.set(taskId, code);
        stderrTail = stderr;
        resolveExit(code);
      });
    });
    if (timer) clearTimeout(timer);
    // 硬门的时间兜底：孩子退出就撤掉定时器（没到点就不收尸）
    const budgetTimer = this.#budgetTimers.get(taskId);
    if (budgetTimer) clearTimeout(budgetTimer);
    this.#budgetTimers.delete(taskId);
    // 冲刷末尾的半行，让运行中用量与退出后的记账同数；
    // 这一次拿到的是完整流的解析结果（报告/用量/收据都在里面）。
    const parsed = parser.finish();
    settled = true;
    const finalUsage = parsed.observedUsageTotal;
    if (stallGuard) clearInterval(stallGuard);
    this.#steerClosed.add(taskId);
    this.#children.delete(taskId);
    // 先把已受理的转向落账，再做唯一一次终态对账：否则刚过线的 steer 会被静默丢掉。
    await this.#steerTail;

    const outputText = isFreehand ? parsed.text : text;
    const outputPath = this.#storage ? this.#storage.persistOutput(taskId, outputText) : "";
    const finalText = isFreehand ? parsed.text : parsed.text || text;
    // 缓存复用观测：Freehand 只有终态汇总用量（observedTurns 空）⇒ 省略 cache，不贴假 verdict。
    const cacheObservation = observeCache(parsed.observedTurns, {
      tools: parsed.declaredTools,
      isolated: input.isolation === "worktree",
      ...(this.#repoRoot ? { repoRoot: this.#repoRoot } : {}),
    });
    if (isFreehand) {
      let tracePath: string | undefined;
      let traceTruncated = false;
      if (this.#storage) {
        const trace = redactTraceText(text, MAX_TRACE_BYTES);
        tracePath = this.#storage.persistTrace(taskId, trace.text);
        traceTruncated = trace.truncated || rawStreamClipped;
      }
      const untrusted = stderrTail.includes(FREEHAND_UNTRUSTED_STDERR_MARK);
      const snapSessionDir = parsed.externalRef?.sessionDir;
      let freehandSnapshot: TaskRecord["freehandSnapshot"] | undefined;
      if (snapSessionDir !== undefined && this.#freehandSnapshotInspector !== undefined) {
        try {
          freehandSnapshot = await this.#freehandSnapshotInspector({
            sessionDir: snapSessionDir,
            startedAt: attemptRecord?.startedAt ?? 0,
            finishedAt: Date.now(),
          });
        } catch {
          freehandSnapshot = undefined;
        }
      }
      await this.#registry.submit({
        kind: "attach-runtime",
        id: taskId,
        ...(parsed.externalRef ? { externalRef: parsed.externalRef } : {}),
        ...(freehandSnapshot !== undefined ? { freehandSnapshot } : {}),
        ...(parsed.observedModel ? { model: parsed.observedModel } : {}),
        ...(untrusted ? { projectInstructionsApplied: false } : {}),
        ...(parsed.diagnosticNotes && parsed.diagnosticNotes.length > 0
          ? { diagnosticNotes: parsed.diagnosticNotes }
          : {}),
        ...(tracePath !== undefined ? { tracePath, traceTruncated } : {}),
      });
    }
    // 转向证据：与收据同源（同一份解析结果），不再单独解一遍 stdout。
    const steerEvidence = parsed.steerEvidence;
    // 预算回执的终值：已花的钱与 token 以观测为准（孩子自报的不算数）
    if (input.usageBudget) {
      const state = this.#budgetStates.get(taskId) ?? { hard: false };
      await this.#attachBudget(taskId, input, finalUsage, state);
    }

    // 转向：运行中只记了 sent；退出时按真机事件证据补终态。
    // 先于 resolve-exit 写，终态记录和一次性宿主的结果都能看到。
    const currentSteers = this.#registry.get(taskId)?.steers;
    if (currentSteers && currentSteers.length > 0) {
      const steers = reconcileSteerReceipts(currentSteers, steerEvidence, this.#now());
      const reportStale = isReportStale(steerEvidence);
      await this.#registry.submit({ kind: "attach-steer", id: taskId, steers, reportStale });
    }

    // 报告四通道：tool 优先；退 prompt；都没有 = none（明说没交）
    let report = parsed.toolReport ?? undefined;
    let channel: TaskRecord["reportChannel"];
    if (report) {
      channel = "tool";
    } else {
      const extracted = extractReportFromText(finalText);
      report = extracted.report ?? undefined;
      channel = extracted.channel;
    }
    // 自报 usage 为空/零时，用主方观察到的顶上去
    const selfUsage = report?.usage;
    const selfUsageEmpty = !selfUsage || (!selfUsage.input && !selfUsage.output && !selfUsage.cost);
    if (report && selfUsageEmpty && parsed.observedUsageTotal) {
      report = { ...report, usage: parsed.observedUsageTotal };
    }
    const unverified = deliveryUnverified(report, parsed.delivery);
    const verifyFailed = verifyUnverified(report, parsed.delivery);
    // 收据被截断**且那一维有自述** ⇒ 判词因此不给盖章。与硬旗分开：
    // 硬旗是「说了但没证据」，截断是「证据太多收不下，没法核」。
    // 口径必须与 deliverableOf 同一份（receiptGap），否则通知会说错降级原因
    // （实测：没交报告 + 收据截断 ⇒ 通知说「收据超出上限」，真因是没交报告）。
    const receiptTruncated = receiptGap(report, parsed.delivery);
    // 部分命中：一条对上不能洗白整张表，但也不到「零命中」那种硬指控
    const deliveryPartial = deliveryCoverage(report, parsed.delivery);
    const verifyPartial = verifyCoverage(report, parsed.delivery);
    // 验收标准的核验：**只看真实收据**（孩子交回来的命令结局），不看模型自述。
    // 只报事实（命中与否），不判 pass/fail——怎么办由父方决定。
    const doneWhenChecks =
      input.doneWhen && input.doneWhen.length > 0
        ? doneWhenReport(input.doneWhen, parsed.delivery)
        : undefined;
    // why 覆盖判定：父方按行问了几个、孩子按行答了几条（可复算；判定只有一份）。
    const whyCoverage = whyCoverageOf(input.why, report);
    // 宿主报的错：这一轮没跑成。干过活 = runtime（跑挂了），没干 = startup（没能开工）。
    const failure = childFailureOf({
      runError: parsed.runError,
      didWork: childDidWork({
        textChars: parsed.delivery.textChars,
        hasReport: report !== undefined,
        delivery: parsed.delivery,
      }),
    });
    // 观测 worktree：孩子跑完了，留下什么看磁盘。
    // 观测失败只记 captureError，不回改终态（终态是既成事实）。
    const base = this.#registry.get(taskId)?.worktree;
    if (base) {
      const receipt = await captureWorktreeFor(this.#git, base, this.#repoRoot);
      await this.#registry.submit({ kind: "attach-worktree", id: taskId, worktree: receipt });
    }
    await this.#registry.submit({
      kind: "attach-report",
      id: taskId,
      report,
      channel,
      delivery: parsed.delivery,
      usage: parsed.observedUsageTotal ?? undefined,
      ...(!isFreehand || parsed.observedTurns.length > 0 ? { cache: cacheObservation } : {}),
      unverified,
      verifyUnverified: verifyFailed,
      receiptTruncated,
      // 空转判据是实体存在性核对（规则 2）：自评引用的实体要在收据里找得到——
      // 收据给逐条结局（commandOutcomes），不是裸命令串。
      vacuous: assessmentVacuous(report, {
        paths: parsed.delivery.paths,
        commands: parsed.delivery.commandOutcomes ?? [],
      }),
      deliveryPartial,
      verifyPartial,
      doneWhenChecks,
      whyCoverage,
    });
    await this.#registry.submit({
      kind: "attach-output",
      id: taskId,
      outputPath,
      truncated: outputTruncated,
    });
    // 先把正文放好再定终态——storage 订阅会在 resolve-exit 提交时同步唤醒 waiter，
    // 若那时还没放，一次性宿主会读到空正文（实测 race）。
    // 只有一次性宿主会读它；长驻模式不存，否则每个任务的正文会永久留在内存。
    if (this.#hostMode === "one-shot") this.#finalTexts.set(taskId, finalText);
    return { exitCode, failure, detail: exitDetail(exitCode, stderrTail) };
  }

  #resultFromRecord(
    taskId: string,
    input: DispatchInput,
    record: TaskRecord,
    text: string,
  ): DispatchResult {
    const startedAt = record.startedAt ?? 0;
    const finishedAt = record.finishedAt ?? 0;
    return {
      status:
        record.status === "succeeded"
          ? "succeeded"
          : record.status === "canceled"
            ? "canceled"
            : record.status === "lost"
              ? "lost"
              : "failed",
      taskId,
      text,
      // 记录里存的是子进程真实退出码；未启动/取消时没有，落 -1
      exitCode: record.exitCode ?? (record.status === "succeeded" ? 0 : -1),
      started: startedAt > 0,
      durationMs: startedAt && finishedAt ? finishedAt - startedAt : 0,
      usage: record.usage ?? record.report?.usage,
      // 缓存观测跟用量并列（键只在引擎观测到时出现）
      ...(record.cache ? { cache: record.cache } : {}),
      errorMessage:
        record.status === "succeeded" ? undefined : (record.stopReason ?? record.status),
      readOnlyTier: input.readOnly ?? "lenient",
      outputPath: record.outputPath ?? "",
      whySuppressed: record.whySuppressed,
      report: record.report,
      reportChannel: record.reportChannel ?? "none",
      delivery: record.delivery,
      deliveryUnverified: record.deliveryUnverified,
      verifyUnverified: record.verifyUnverified,
      // 判词因「收据没法对质」而降级时带出这一位——通知里只给布尔提示，
      // 父方要看原因得靠 dispatch_list，这条得跟着走到公共结果上。
      receiptTruncated: record.receiptTruncated,
      assessmentVacuous: record.assessmentVacuous,
      deliverable: record.deliverable,
      // 判词链的附加事实（note）——父方靠它分清「没干成」与「没东西可核」。
      ...(record.notes && record.notes.length > 0 ? { notes: record.notes } : {}),
      deliveryPartial: record.deliveryPartial,
      verifyPartial: record.verifyPartial,
      // 验收标准的核验报告（一次性宿主拿得到这一份；长驻宿主走终态通知）。
      ...(record.doneWhenChecks ? { doneWhenChecks: record.doneWhenChecks } : {}),
      // 父方验收的实跑报告（只在有带 verify 的 doneWhen 时带出）。
      ...(record.acceptance ? { acceptance: record.acceptance } : {}),
      // why 覆盖判定的事实：父方问了几个、孩子答了几条。
      ...(record.whyCoverage ? { whyCoverage: record.whyCoverage } : {}),
      ...(record.whyDupCriteria ? { whyDupCriteria: record.whyDupCriteria } : {}),
      ...(record.whyUnverifiedCommands
        ? { whyUnverifiedCommands: record.whyUnverifiedCommands }
        : {}),
      outputTruncated: record.outputTruncated ?? false,
      // 隔离的键只在开启时出现（默认关时 Object.keys 不变）
      ...(record.isolation ? { isolation: record.isolation } : {}),
      ...worktreeReceipt(record.worktree),
      ...(record.blackboard ? { blackboard: record.blackboard } : {}),
      ...(record.steers ? { steers: record.steers } : {}),
      ...(record.reportStale ? { reportStale: true as const } : {}),
      // 预算与档位的键只在开启/解析过时出现（默认关时 Object.keys 不变）。
      // 没跑起来（spawn 失败 / 排队被取消）就没有用量 ⇒ 不带预算回执。
      ...(record.budget && startedAt > 0 ? { budget: record.budget } : {}),
      ...(record.budgetExhausted && startedAt > 0 ? { budgetExhausted: true as const } : {}),
      ...(record.thinking ? { thinking: record.thinking } : {}),
    };
  }

  #acquireLaunchSlot(): Promise<void> {
    if (this.#starting >= this.#launchLimit) {
      return new Promise<void>((resolve) => {
        this.#launchWaiters.push(resolve);
      }).then(() => this.#acquireLaunchSlot());
    }
    this.#starting++;
    return Promise.resolve();
  }

  #releaseLaunchSlot(): void {
    this.#starting--;
    const next = this.#launchWaiters.shift();
    if (next) next();
  }

  /** 停一个任务：排队的抽掉；在跑的 SIGTERM → SIGKILL。 */
  async stop(taskId: string, reason: string): Promise<void> {
    // 不认识的编号：静静返回。给模型一个「没这条」的回答，不抛异常。
    if (!this.#registry.get(taskId)) return;
    const canceled = await this.#registry.submit({ kind: "cancel-queued", id: taskId, reason });
    if (canceled.changed) {
      this.#inputs.delete(taskId);
      this.#notifyTerminal(canceled.record);
      return;
    }
    if (canceled.record.status !== "running") return;
    // 取消意图：只有子进程尚未退出时才主动收掉（SIGTERM 后优雅 exit 0 也记取消）。
    // 若 close 已先到达、resolve-exit 还在对账路上（stop 来晚），记 cancelIntent=false 且不补发信号。
    const alreadyExited = this.#observedExits.has(taskId);
    // 第二次 stop（用户叫停与超时/停滞定时器撞车）会撞 stopping → stopping（非法转移）。
    // 那时另一条路已经在发 SIGTERM ⇒ 这里的拒绝是良性的，吞掉，不许把宿主带崩。
    await this.#registry
      .submit({ kind: "stop", id: taskId, reason, cancelIntent: !alreadyExited })
      .catch(() => undefined);
    if (alreadyExited) return;
    const child = this.#children.get(taskId);
    if (!child) return;
    if (this.#registry.get(taskId)?.backend === "freehand") {
      const ownedPid = child.pid;
      this.#scheduleFreehandTreeCleanup(taskId, ownedPid);
      child.kill("SIGINT");
      return;
    }
    child.kill("SIGTERM");
    setTimeout(() => {
      if (this.#children.has(taskId)) child.kill("SIGKILL");
    }, DEFAULT_STOP_GRACE_MS).unref();
  }

  /** 只读访问 registry（适配层查列表用） */
  get registry(): TaskRegistry {
    return this.#registry;
  }

  /** 恢复时被结构闸挡下的记录条数（坏 JSON / 形状不对 / 文件名与 id 对不上）。 */
  get skippedRecords(): number {
    return this.#storage?.skippedRecords ?? 0;
  }

  isEnding(): boolean {
    return this.#ending;
  }

  async readOutput(taskId: string): Promise<string | undefined> {
    const hot = this.#storage?.readOutput(taskId);
    // 空串是有效产出（不是「没产出」）——所以只能拿 undefined 判，不能用 ||。
    if (hot !== undefined) return hot;
    return await this.#storage?.readArchivedOutput(taskId);
  }

  readArchivedRecord(taskId: string) {
    return this.#storage?.readArchivedRecord(taskId);
  }

  // 落盘（写穿）+ 重启恢复（装载 → owner 已死者标 lost）
  async #restore(): Promise<void> {
    const storage = this.#storage!;
    // 记录的 owner 活着 ⇒ 别家的：不装、不标 lost。两处口径必须一致，故只写一次。
    const isForeign = (record: TaskRecord): boolean =>
      record.ownerPid !== undefined &&
      record.ownerStartMs !== undefined &&
      recordOwnerActive(record.ownerPid, record.ownerStartMs, this.#ownerProbes);
    // 别的会话还活着 ⇒ 不装进来（看不见也停不了，装进来会假停）。
    // 缺身份戳的老记录当无主回收：不能用 ?? 0 喂 ownerIsActive（那是「认错人」不是「无主」）。
    const restored = storage.restoreRecords().filter((record) => !isForeign(record));
    // 恢复来的 dependsOn 可能指向已经不在账上的任务：放行并记 note（不无限等）。
    // 结构闸只保证「数组 + 每项是安全编号」，管不了 id 还在不在。
    const known = new Set(restored.map((record) => record.id));
    for (const record of restored) {
      const unknown = unknownDependsOn(record.dependsOn, (id) => known.has(id));
      const notes =
        unknown.length > 0
          ? [...(record.notes ?? []), `恢复时 dependsOn 未知 id 已放行：${unknown.join(", ")}`]
          : undefined;
      await this.#registry
        .submit({ kind: "restore", record: notes ? { ...record, notes } : record })
        .catch(() => undefined);
    }
    this.#registry.subscribe((record, prev) => {
      storage.persistRecord(record);
      // 只在终态变迁时唤醒一次性宿主的 waiter
      if (prev?.status !== record.status && isTerminal(record.status)) {
        this.#notifyTerminal(record);
      }
    });
    for (const record of this.#registry.list()) {
      if (isTerminal(record.status)) continue;
      if (isForeign(record)) continue;
      if (record.backend === "freehand" && record.ownedProcess) {
        const owned = record.ownedProcess;
        const alive = this.#ownerProbes.alive(owned.pid);
        const startMs = alive ? this.#ownerProbes.startMs(owned.pid) : undefined;
        const commandLine = alive ? this.#processCommandLine(owned.pid) : undefined;
        if (
          alive &&
          startMs !== undefined &&
          Math.abs(startMs - owned.processStartMs) <= 1000 &&
          commandLine !== undefined &&
          commandLineMatchesSignature(commandLine, owned.commandSignature)
        ) {
          await this.#terminateTree(owned.pid).catch(() => undefined);
        }
      }
      // owner 已死、无主或缺身份戳：上次会话没来得及收，标 lost（reconcile-lost 落盘）
      await this.#registry
        .submit({ kind: "reconcile-lost", id: record.id, reason: "lost_on_session_restart" })
        .catch(() => undefined);
    }
    // 启动即剪历史债务（boot 模式 = 直接删除）+ 归档 TTL 清理
    this.#evictAndPurge("boot");
    storage.purgeExpiredArchive(this.#archiveTtlDays);
    // 清扫受管 worktree：有账本（热记录或归档）⇒ 保护；无账本且过期 ⇒ 非强制地清
    await this.#sweepWorktrees();
    // 清扫黑板：活跃板整板跳过；非活跃板的笔记按 TTL 清
    this.#sweepBlackboards();
  }

  /**
   * 清扫黑板。
   * 规则：活跃板（有人在用）⇒ 整板跳过；非活跃板 ⇒ 笔记按 mtime 过 TTL 就清，
   * 清空了的板把目录删掉。
   */
  #sweepBlackboards(): void {
    const storage = this.#storage;
    if (!storage) return;
    const store = new BlackboardStore({
      root: storage.blackboardsDir,
      boardId: this.#boardId ?? "",
    });
    try {
      store.purgeExpired({
        ttlMs: this.#archiveTtlDays * 86_400_000,
        isActive: (boardId) => this.#boardActive(store, boardId),
        // 判死才清：读不到启动时刻 / pid 还活着但证不死 ⇒ 不动（purge 自己还会再查 owner 可读）
        isOwnerDead: (owner) => ownerProvenDead(owner),
      });
    } catch {
      // 清扫失败不拖垮启动——下轮再收
    }
  }

  /**
   * 这块板还活着吗？
   * 两条判据：① 有非终态的记录还引用它（有人在跑）；② 它的 owner 还活着（pid + 启动时刻两个都对）且板没关。
   */
  #boardActive(store: BlackboardStore, boardId: string): boolean {
    return boardIsActive(this.#registry.list(), store, boardId);
  }

  /**
   * 清扫受管 worktree。
   * 规则：有账本 ⇒ 保护（不看 mtime）；无账本且 mtime 过了 TTL ⇒ 非强制地清
   * （worktree remove → branch -d；脏的、未合并的 git 自己会拒 ⇒ 留下）。
   */
  async #sweepWorktrees(): Promise<void> {
    const storage = this.#storage;
    if (!storage || !this.#repoRoot) return;
    await sweepWorktrees({
      git: this.#git,
      repoRoot: this.#repoRoot,
      worktreesDir: storage.worktreesDir,
      ttlMs: this.#archiveTtlDays * 86_400_000,
      hasLedger: (id) => this.#registry.get(id) !== undefined || storage.hasArchivedRecord(id),
    }).catch(() => undefined);
  }

  #evictAndPurge(mode: "runtime" | "boot"): void {
    // 挤掉时把记录本体带出来——回查会拿到 undefined（已从内存删掉）
    const evicted = this.#registry.evictTerminal(this.#terminalKeep);
    if (!this.#storage || evicted.length === 0) return;
    if (mode === "boot") {
      for (const record of evicted) this.#storage.removeTrace(record.id);
      return;
    }
    for (const record of evicted) {
      // 异步归档：setImmediate 让事件循环转一圈，主线不等
      setImmediate(() => this.#storage!.archiveOne(record));
    }
  }

  /**
   * 在发 SIGINT 前抓固定后代名单，宽限到期无条件做一次整树兜底（不依赖根还活着或仍在 #children）。
   * onAfterTree 用于 shutdown 把仍停在 stopping 的记录收尾成取消终态。
   */
  #scheduleFreehandTreeCleanup(
    taskId: string,
    ownedPid: number,
    onAfterTree?: () => Promise<void>,
  ): void {
    const fixedPromise = this.#captureTreeTargets(ownedPid).catch(() => [ownedPid] as const);
    const timer = setTimeout(() => {
      void fixedPromise
        .then(async (fixedTargets) => {
          await this.#terminateTree(ownedPid, fixedTargets).catch(() => undefined);
          await onAfterTree?.();
        })
        .catch(() => undefined);
    }, this.#freehandStopGraceMs);
    timer.unref();
  }

  /** 会话结束：拒新、取消排队、SIGTERM 在跑的孩子。 */
  async shutdown(): Promise<void> {
    this.#ending = true;
    this.#teardown = true;
    if (this.#wakeTimer) clearTimeout(this.#wakeTimer);
    for (const record of this.#registry.list()) {
      if (record.status !== "queued") continue;
      const canceled = await this.#registry.submit({
        kind: "cancel-queued",
        id: record.id,
        reason: "session shutdown",
      });
      this.#inputs.delete(record.id);
      // 用提交后的记录：`record` 是取消前的快照（还是 queued），等待者会读错状态
      this.#notifyTerminal(canceled.record);
    }
    for (const [taskId, child] of this.#children) {
      const beforeStop = this.#registry.get(taskId);
      if (beforeStop?.status !== "running") continue;
      const isFreehand = beforeStop.backend === "freehand";
      await this.#registry
        .submit({ kind: "stop", id: taskId, reason: "session ended" })
        .catch(() => undefined);
      if (isFreehand) {
        this.#scheduleFreehandTreeCleanup(taskId, child.pid, async () => {
          const current = this.#registry.get(taskId);
          if (!current || isTerminal(current.status)) return;
          if (current.status === "running") {
            await this.#registry
              .submit({ kind: "stop", id: taskId, reason: "session ended" })
              .catch(() => undefined);
          }
          const r = await this.#registry
            .submit({
              kind: "resolve-exit",
              id: taskId,
              exitCode: -1,
              detail: "shutdown 宽限到期强制收尾",
            })
            .catch(() => undefined);
          if (r) this.#notifyTerminal(r.record);
        });
      }
      child.kill(isFreehand ? "SIGINT" : "SIGTERM");
    }
    // 收尾：给当前板补 closedAt（原子写）——不删任何笔记，证据留着
    this.#closeBoard();
  }

  /** 关板：给 owner.json 补 closedAt。没开过板 ⇒ 没得关。 */
  #closeBoard(): void {
    const storage = this.#storage;
    const boardId = this.#boardId;
    if (!storage || !boardId) return;
    try {
      new BlackboardStore({ root: storage.blackboardsDir, boardId }).close(this.#now());
    } catch {
      // 关板失败不阻塞收尾
    }
  }

  /**
   * 父方读黑板（只读）。
   * 缺省读当前板；给了别的编号 ⇒ 本会话没有那块板（v1 不存在跨会话板）。
   */
  blackboardView(
    options: { boardId?: string; after?: string; limit?: number } = {},
  ): BlackboardRead | { error: string } {
    const current = this.#boardId;
    if (options.boardId !== undefined && options.boardId !== current) {
      return { error: "本会话没有该黑板" };
    }
    if (!current) return { error: "本会话还没有黑板" };
    const storage = this.#storage;
    if (!storage) return { error: "本会话还没有黑板" };
    try {
      return new BlackboardStore({ root: storage.blackboardsDir, boardId: current }).read({
        after: options.after,
        limit: options.limit,
      });
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
}

/** 非零退出的死因摘要：errorMessage 第一行给模型和调用方读——退出码 + stderr 末行（provider 401、段错误都写在 stderr 里）。 */
function exitDetail(exitCode: number, stderrTail: string): string | undefined {
  if (exitCode === 0) return undefined;
  const lastLine = (stderrTail.trim().split("\n").pop() ?? "").trim();
  const clipped = lastLine.length > 200 ? `…${lastLine.slice(-200)}` : lastLine;
  if (exitCode === -1) return clipped || "exit code -1（信号不明或起不来）";
  return clipped ? `exit code ${exitCode} — ${clipped}` : `exit code ${exitCode}`;
}
