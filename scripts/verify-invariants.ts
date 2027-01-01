// 验证层（倒金字塔第③层）：对真实 src 实现跑底线不变量 + 有限状态机穷举对拍。
// 产物：状态迁移图（Mermaid stateDiagram-v2）+ JSON 报告 + 人审摘要；确定性可重跑（无时间戳）。
// feature map 直接复用 scripts/breakpoints.ts 的 CASES（已有标题存在性守门），不另建第二张表。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateBudget, totalTokens } from "../src/core/budget.ts";
import type { EvaluateBudgetInput } from "../src/core/budget.ts";
import { createFreehandPreflighter } from "../src/core/freehand-preflight.ts";
import {
  canOpenAnother,
  maxConcurrentStarts,
  perSeatBytes,
  poolBytes,
  seatCount,
} from "../src/core/pool.ts";
import type { PoolOptions } from "../src/core/pool.ts";
import {
  planDescendantKill,
  survivingTreeTargets,
  terminateExternalTree,
} from "../src/core/process-tree.ts";
import type { ProcessRow } from "../src/core/process-tree.ts";
import { CASES, breakpointSpecProblems } from "./breakpoints.ts";
import { isDirectInvocation } from "./test.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const POOL_OPTIONS: PoolOptions = {
  reserveRatio: 0.1,
  perSeatMinBytes: 512 * 1024 * 1024,
  perSeatMaxRatio: 0.02,
};

export interface SuiteResult {
  name: string;
  cases: number;
  failureCount: number;
  samples: string[];
  ok: boolean;
}

interface FailureBag {
  failureCount: number;
  samples: string[];
}

function makeBag(): FailureBag {
  return { failureCount: 0, samples: [] };
}

function fail(bag: FailureBag, message: string): void {
  bag.failureCount++;
  if (bag.samples.length < 10) bag.samples.push(message);
}

function toSuite(name: string, cases: number, bag: FailureBag): SuiteResult {
  return {
    name,
    cases,
    failureCount: bag.failureCount,
    samples: bag.samples,
    ok: bag.failureCount === 0,
  };
}

/** 固定种子 PRNG（mulberry32）：可复现随机属性测试，失败样例永远能重放。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rand: () => number, min: number, max: number): number {
  return min + Math.floor(rand() * (max - min + 1));
}

export interface PoolFns {
  canOpenAnother: typeof canOpenAnother;
  seatCount: typeof seatCount;
  maxConcurrentStarts: typeof maxConcurrentStarts;
  perSeatBytes: typeof perSeatBytes;
  poolBytes: typeof poolBytes;
}

const defaultPoolFns: PoolFns = {
  canOpenAnother,
  seatCount,
  maxConcurrentStarts,
  perSeatBytes,
  poolBytes,
};

/** 座位池内存准入底线：不超卖、达上限不可开、可用内存单调、核数节流夹在 1..4。 */
export function checkPoolInvariants(
  fns: PoolFns = defaultPoolFns,
  sampleCount = 3000,
): SuiteResult {
  const rand = mulberry32(20270101);
  const bag = makeBag();
  for (let i = 0; i < sampleCount; i++) {
    const totalBytes = randInt(rand, 1, 64) * 1024 ** 3;
    const availableBytes = randInt(rand, -2, 64) * 1024 ** 3;
    const running = randInt(rand, 0, 300);
    const spec = { totalBytes, cpus: 8 };
    const pool = fns.poolBytes(availableBytes, totalBytes, POOL_OPTIONS);
    const perSeat = fns.perSeatBytes(totalBytes, POOL_OPTIONS);
    const cap = fns.seatCount(pool, perSeat);

    if (!Number.isInteger(cap) || cap < 0)
      fail(bag, `座位数非法：pool=${pool} perSeat=${perSeat} cap=${cap}`);
    if (perSeat < 1 && fns.seatCount(123456, perSeat) !== 0) {
      fail(bag, `份额小于 1 字节应得 0 座位，perSeat=${perSeat}`);
    }

    const open = fns.canOpenAnother(availableBytes, running, spec, POOL_OPTIONS);
    if (open && cap < running + 1) {
      fail(bag, `超卖座位：running=${running} cap=${cap} 仍允许开新座`);
    }
    if (fns.canOpenAnother(availableBytes, cap, spec, POOL_OPTIONS)) {
      fail(bag, `达到座位上限 cap=${cap} 后仍允许再开（不超卖底线被破坏）`);
    }

    const moreAvailable = availableBytes + randInt(rand, 0, 5) * 1024 ** 3;
    if (open && !fns.canOpenAnother(moreAvailable, running, spec, POOL_OPTIONS)) {
      fail(bag, `可用内存单调性破坏：${availableBytes}→${moreAvailable} 反而不可开`);
    }

    const cpuLimit = fns.maxConcurrentStarts(randInt(rand, -8, 128));
    if (!Number.isInteger(cpuLimit) || cpuLimit < 1 || cpuLimit > 4) {
      fail(bag, `maxConcurrentStarts 越出 [1,4] 整数范围：${cpuLimit}`);
    }
  }
  return toSuite("pool-admission-invariants", sampleCount, bag);
}

export interface BudgetFns {
  evaluateBudget: typeof evaluateBudget;
  totalTokens: typeof totalTokens;
}

const defaultBudgetFns: BudgetFns = { evaluateBudget, totalTokens };

function budgetRank(phase: "ok" | "soft" | "hard"): number {
  return phase === "ok" ? 0 : phase === "soft" ? 1 : 2;
}

/** 预算门禁底线：阶段单调不松（用量/时间只让判定更严）、硬门吸收、无预算不误杀、token 含缓存。 */
export function checkBudgetInvariants(
  fns: BudgetFns = defaultBudgetFns,
  sampleCount = 3000,
): SuiteResult {
  const rand = mulberry32(20270102);
  const bag = makeBag();
  for (let i = 0; i < sampleCount; i++) {
    const hasUsd = rand() < 0.7;
    const hasTokens = rand() < 0.7;
    const budget =
      !hasUsd && !hasTokens
        ? undefined
        : {
            ...(hasUsd ? { maxUsd: [0.5, 2, 5][randInt(rand, 0, 2)]! } : {}),
            ...(hasTokens ? { maxTokens: [1000, 10000, 50000][randInt(rand, 0, 2)]! } : {}),
            hardFactor: [1, 1.5, 2, 3][randInt(rand, 0, 3)]!,
            hardGraceMs: [0, 1000, 120000][randInt(rand, 0, 2)]!,
          };
    const base: EvaluateBudgetInput = {
      ...(budget !== undefined ? { budget } : {}),
      spentUsd: randInt(rand, 0, 200) / 10,
      spentTokens: randInt(rand, 0, 200000),
      now: randInt(rand, 0, 1000000),
      hard: rand() < 0.15,
      ...(rand() < 0.6 ? { softAt: randInt(rand, -10000, 1000000) } : {}),
    };
    const r1 = fns.evaluateBudget(base);
    if (r1.phase !== "ok" && r1.phase !== "soft" && r1.phase !== "hard") {
      fail(bag, `非法预算阶段：${String(r1.phase)}`);
    }
    if (r1.phase !== "ok" && (typeof r1.reason !== "string" || r1.reason.length === 0)) {
      fail(bag, `非 ok 预算阶段缺 reason：${r1.phase}`);
    }
    if (budget && base.hard && r1.phase !== "hard") {
      fail(bag, "hard=true 硬门吸收态被破坏：未返回 hard");
    }
    if (!budget && r1.phase !== "ok") {
      fail(bag, "无预算时误判到点");
    }

    const augmented: EvaluateBudgetInput = {
      ...base,
      spentUsd: base.spentUsd + randInt(rand, 0, 50) / 10,
      spentTokens: base.spentTokens + randInt(rand, 0, 50000),
      now: base.now + randInt(rand, 0, 200000),
    };
    const r2 = fns.evaluateBudget(augmented);
    if (budgetRank(r2.phase) < budgetRank(r1.phase)) {
      fail(
        bag,
        `预算阶段随用量/时间增加反而变松：${r1.phase}→${r2.phase}（spentUsd ${base.spentUsd}→${augmented.spentUsd}, spentTokens ${base.spentTokens}→${augmented.spentTokens}, now ${base.now}→${augmented.now}）`,
      );
    }

    const usage = {
      input: randInt(rand, 0, 10000),
      output: randInt(rand, 0, 10000),
      cacheRead: randInt(rand, 0, 50000),
      cacheWrite: randInt(rand, 0, 5000),
    };
    const sum = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    if (fns.totalTokens(usage) !== sum) {
      fail(
        bag,
        `totalTokens 口径丢失（未含 cacheRead/cacheWrite？）：${fns.totalTokens(usage)} != ${sum}`,
      );
    }
  }
  return toSuite("budget-phase-invariants", sampleCount, bag);
}

export interface TreeFns {
  planDescendantKill: typeof planDescendantKill;
  survivingTreeTargets: typeof survivingTreeTargets;
  terminateExternalTree: typeof terminateExternalTree;
}

const defaultTreeFns: TreeFns = {
  planDescendantKill,
  survivingTreeTargets,
  terminateExternalTree,
};

function hasDuplicateNumbers(values: readonly number[]): boolean {
  return new Set(values).size !== values.length;
}

/** 进程树底线：不误杀自身/自身组、plan 先叶后根且终止无重复、survivor 严格出自固定存活名单、信号时序正确。 */
export async function checkProcessTreeInvariants(
  fns: TreeFns = defaultTreeFns,
  sampleCount = 2000,
): Promise<SuiteResult> {
  const rand = mulberry32(20270103);
  const bag = makeBag();
  const pgids = [1, 5, 17, 999];

  for (let i = 0; i < sampleCount; i++) {
    const cleanPids = rand() < 0.5;
    const rowCount = randInt(rand, 0, 50);
    const rows: ProcessRow[] = [];
    const seen = new Set<number>();
    for (let k = 0; k < rowCount; k++) {
      const pid = randInt(rand, 1, 80);
      if (cleanPids && seen.has(pid)) continue;
      seen.add(pid);
      rows.push({
        pid,
        ppid: randInt(rand, 0, 80),
        pgid: pgids[randInt(rand, 0, pgids.length - 1)]!,
      });
    }
    const selfPid = randInt(rand, 1, 80);
    const selfPgid = [0, 5, 17][randInt(rand, 0, 2)]!;
    const rootPid = [0, 1, 2, 20, 50, 80][randInt(rand, 0, 5)]!;

    const plan = fns.planDescendantKill(rows, rootPid, selfPid, selfPgid);
    if (
      hasDuplicateNumbers(plan) ||
      plan.some((p) => !Number.isInteger(p) || p <= 0 || p === selfPid)
    ) {
      fail(bag, `planDescendantKill 含重复/非正/自身 pid：root=${rootPid} plan=${plan.join(",")}`);
    }
    if (rootPid <= 0 && plan.length !== 0) {
      fail(bag, `rootPid=${rootPid} 非正应返回空计划，实得 ${plan.join(",")}`);
    }
    if (rootPid > 0 && rootPid !== selfPid && plan[plan.length - 1] !== rootPid) {
      fail(bag, `根应在叶子之后最后处理：root=${rootPid} plan=${plan.join(",")}`);
    }
    if (cleanPids && selfPgid > 0) {
      for (const pid of plan) {
        if (pid === rootPid) continue;
        const row = rows.find((r) => r.pid === pid);
        if (row && row.pgid === selfPgid) {
          fail(bag, `计划误伤自身进程组成员 pid=${pid} pgid=${selfPgid}`);
        }
      }
    }

    const fixed = Array.from({ length: randInt(rand, 0, 20) }, () =>
      rand() < 0.3 ? 0 : randInt(rand, 1, 80),
    );
    const fixedSet = new Set(fixed);
    const survivors = fns.survivingTreeTargets(rows, fixed, selfPid, selfPgid, rootPid);
    if (
      hasDuplicateNumbers(survivors) ||
      survivors.some(
        (p) => p <= 0 || p === selfPid || !fixedSet.has(p) || !rows.some((r) => r.pid === p),
      )
    ) {
      fail(bag, `survivingTreeTargets 越出固定存活名单：survivors=${survivors.join(",")}`);
    }
    if (cleanPids && selfPgid > 0) {
      for (const pid of survivors) {
        if (pid === rootPid) continue;
        const row = rows.find((r) => r.pid === pid);
        if (row && row.pgid === selfPgid) {
          fail(bag, `survivors 误伤非根自身组 pid=${pid} pgid=${selfPgid}`);
        }
      }
    }

    if (i % 10 === 0) {
      const postRows = rows.filter((_, idx) => (idx + i) % 3 !== 0);
      const render = (list: readonly ProcessRow[]) =>
        list.map((r) => `${r.pid} ${r.ppid} ${r.pgid}`).join("\n");
      const events: Array<{ kind: string; pid?: number; ms?: number }> = [];
      await fns.terminateExternalTree(rootPid, {
        fixedTargets: fixed,
        selfPid,
        selfPgid,
        termGraceMs: 25,
        readTable: () => Promise.resolve(render(postRows)),
        sleep: (ms) => {
          events.push({ kind: "sleep", ms });
          return Promise.resolve();
        },
        kill: (pid, signal) => {
          events.push({ kind: signal, pid });
        },
      });
      const sleepEvents = events.filter((e) => e.kind === "sleep");
      if (sleepEvents.length !== 1 || sleepEvents[0]!.ms !== 25) {
        fail(bag, `termGraceMs 未准确传给 sleep：${JSON.stringify(sleepEvents)}`);
      }
      const sleepIdx = events.findIndex((e) => e.kind === "sleep");
      events.forEach((ev, idx) => {
        if ((ev.kind === "SIGTERM" || ev.kind === "SIGKILL") && sleepIdx !== -1) {
          if (ev.kind === "SIGTERM" && idx > sleepIdx) {
            fail(bag, "SIGTERM 发生在宽限 sleep 之后（信号时序错）");
          }
          if (ev.kind === "SIGKILL" && idx < sleepIdx) {
            fail(bag, "SIGKILL 发生在宽限 sleep 之前（跳过宽限直接强杀）");
          }
          if (ev.kind === "SIGKILL" && (ev.pid === undefined || ev.pid === selfPid)) {
            fail(bag, `SIGKILL 误杀自身 pid=${String(ev.pid)}`);
          }
        }
      });
      const gotKills = events.filter((e) => e.kind === "SIGKILL").map((e) => e.pid!);
      const wantKills = fns.survivingTreeTargets(postRows, fixed, selfPid, selfPgid, rootPid);
      if (JSON.stringify(gotKills) !== JSON.stringify(wantKills)) {
        fail(bag, `宽限后 SIGKILL 名单与 survivingTreeTargets 不一致：${gotKills} != ${wantKills}`);
      }
    }
  }
  return toSuite("process-tree-safety-invariants", sampleCount, bag);
}

type PreflightFactory = typeof createFreehandPreflighter;

export const PREFLIGHT_MODEL_STATES = [
  "empty",
  "ok@q0",
  "ok@q1",
  "ok@q2",
  "ok@q3",
  "fail@q0",
  "fail@q1",
  "fail@q2",
  "fail@q3",
] as const;

export type PreflightModelState = (typeof PREFLIGHT_MODEL_STATES)[number];
export type PreflightAction = "probeOk" | "probeFail" | "tick10" | "clear";
const PREFLIGHT_ACTIONS: readonly PreflightAction[] = ["probeOk", "probeFail", "tick10", "clear"];

const OK_TTL_MS = 30;
const FAIL_TTL_MS = 20;
const QUANTUM_MS = 10;

interface ModelStep {
  next: PreflightModelState;
  calls: number;
  ok?: boolean;
}

/** 精确有限状态抽象：q 为 10ms 时钟格数，q=3 表示 >=30ms 对两种 TTL 都已过期（行为等价类合并，无近似误差）。 */
export function stepPreflightModel(state: PreflightModelState, action: PreflightAction): ModelStep {
  if (action === "clear") return { next: "empty", calls: 0 };
  const [kindRaw, qRaw] = state.split("@");
  const cacheKind = kindRaw === "ok" || kindRaw === "fail" ? kindRaw : "empty";
  const q = qRaw === undefined ? 0 : Number(qRaw.slice(1));
  if (action === "tick10") {
    if (state === "empty") return { next: "empty", calls: 0 };
    const nq = Math.min(q + 1, 3);
    return { next: `${cacheKind}@q${nq}` as PreflightModelState, calls: 0 };
  }
  const fresh =
    cacheKind !== "empty" && q * QUANTUM_MS < (cacheKind === "ok" ? OK_TTL_MS : FAIL_TTL_MS);
  if (fresh) {
    return { next: state, calls: 0, ok: cacheKind === "ok" };
  }
  if (action === "probeOk") return { next: "ok@q0", calls: 2, ok: true };
  return { next: "fail@q0", calls: 1, ok: false };
}

async function runOneModelTrace(
  factory: PreflightFactory,
  trace: readonly PreflightAction[],
  edgeCounts: Map<string, number>,
  statesSeen: Set<PreflightModelState>,
): Promise<{ failureCount: number; firstFailure?: string }> {
  let clockMs = 1000;
  let callsThisAction = 0;
  let mode: "ok" | "fail" = "ok";
  const pre = factory(
    { executable: "fh", envAllow: [] },
    {
      resolveExecutable: () => "/fake/fh",
      isExecutableFile: () => true,
      execFile: (_file, args) => {
        callsThisAction++;
        if (mode === "fail") return Promise.resolve({ stdout: "no-semver-in-this-output" });
        return Promise.resolve({
          stdout: args.includes("--version") ? "1.2.3" : "-p --json --effort",
        });
      },
      readConfigText: () => undefined,
      tcpConnect: () => Promise.resolve(true),
      env: { PATH: "/usr/bin:/bin" },
      homeDir: "/fake-home",
      now: () => clockMs,
    },
    { p2SuccessTtlMs: OK_TTL_MS, p2FailureTtlMs: FAIL_TTL_MS, totalBudgetMs: 4000 },
  );

  let cur: PreflightModelState = "empty";
  statesSeen.add(cur);
  const edgeKeys: string[] = [];
  for (const action of trace) {
    const step = stepPreflightModel(cur, action);
    const key = `${cur}|${action}|${step.next}`;
    edgeKeys.push(key);
    callsThisAction = 0;
    mode = action === "probeFail" ? "fail" : "ok";
    if (action === "probeOk" || action === "probeFail") {
      const r = await pre.preflight();
      await Promise.resolve();
      if (callsThisAction !== step.calls || r.ok !== step.ok) {
        return {
          failureCount: 1,
          firstFailure: `轨迹 [${trace.join(" -> ")}] 在状态 ${cur} 执行 ${action}：实得 calls=${callsThisAction} ok=${r.ok}，模型期望 calls=${step.calls} ok=${String(step.ok)}`,
        };
      }
      if (pre.lastResult() !== r) {
        return {
          failureCount: 1,
          firstFailure: `轨迹 [${trace.join(" -> ")}] 在 ${action} 后 lastResult() 与本次返回结果不是同一对象`,
        };
      }
    } else if (action === "tick10") {
      clockMs += QUANTUM_MS;
    } else {
      pre.clearCache();
    }
    cur = step.next;
    statesSeen.add(cur);
  }
  for (const k of edgeKeys) edgeCounts.set(k, (edgeCounts.get(k) ?? 0) + 1);
  return { failureCount: 0 };
}

function allTracesUpToDepth(maxDepth: number): PreflightAction[][] {
  const out: PreflightAction[][] = [];
  const walk = (prefix: PreflightAction[]): void => {
    if (prefix.length > 0) out.push(prefix);
    if (prefix.length === maxDepth) return;
    for (const action of PREFLIGHT_ACTIONS) walk([...prefix, action]);
  };
  walk([]);
  return out;
}

export interface PreflightModelResult extends SuiteResult {
  traces: number;
  tracesExecuted: number;
  singleflightRounds: number;
  states: string[];
  transitions: Array<{ from: string; action: string; to: string; traversals: number }>;
}

/** 预检 TTL 缓存状态机：穷举所有长度 ≤5 动作序列在真实 preflighter 上重放，核对缓存命中/过期/清空；另测并发单飞。 */
export async function checkPreflightModel(
  factory: PreflightFactory = createFreehandPreflighter,
): Promise<PreflightModelResult> {
  const bag = makeBag();
  const traces = allTracesUpToDepth(5);
  const edgeCounts = new Map<string, number>();
  const statesSeen = new Set<PreflightModelState>();

  let tracesExecuted = 0;
  for (const trace of traces) {
    tracesExecuted++;
    const r = await runOneModelTrace(factory, trace, edgeCounts, statesSeen);
    if (r.failureCount > 0) {
      fail(bag, r.firstFailure ?? "未知轨迹失败");
      if (bag.failureCount >= 20) break;
    }
  }

  for (const s of PREFLIGHT_MODEL_STATES) {
    if (!statesSeen.has(s)) fail(bag, `模型状态未在真实重放中到达：${s}`);
  }

  const transitions: Array<{ from: string; action: string; to: string; traversals: number }> = [];
  for (const from of PREFLIGHT_MODEL_STATES) {
    for (const action of PREFLIGHT_ACTIONS) {
      const step = stepPreflightModel(from, action);
      const key = `${from}|${action}|${step.next}`;
      const count = edgeCounts.get(key) ?? 0;
      if (count < 1) fail(bag, `模型边未被真实重放覆盖：${from} --${action}--> ${step.next}`);
      transitions.push({ from, action, to: step.next, traversals: count });
    }
  }

  // 并发单飞（singleflight）验证：同步并发 5 次同 key preflight 必须共享同一个 Promise 且底层探测只跑一次。
  const sfRounds = 50;
  for (let i = 0; i < sfRounds; i++) {
    let versionCalls = 0;
    const p = factory(
      { executable: "fh", envAllow: [] },
      {
        resolveExecutable: () => "/fake/fh",
        isExecutableFile: () => true,
        execFile: (_file, args) => {
          if (args.includes("--version")) versionCalls++;
          return Promise.resolve({
            stdout: args.includes("--version") ? "1.2.3" : "-p --json --effort",
          });
        },
        readConfigText: () => undefined,
        tcpConnect: () => Promise.resolve(true),
        env: { PATH: "/usr/bin:/bin" },
        homeDir: "/fake-home",
      },
      { totalBudgetMs: 4000 },
    );
    const promises = Array.from({ length: 5 }, () => p.preflight());
    const samePromise = promises.every((x) => x === promises[0]);
    const results = await Promise.all(promises);
    if (!samePromise || results.some((r) => !r.ok) || versionCalls !== 1) {
      fail(bag, `并发单飞失败：samePromise=${samePromise} versionCalls=${versionCalls}（预期 1）`);
    }
  }

  return {
    ...toSuite("preflight-ttl-model-conformance", traces.length, bag),
    traces: traces.length,
    tracesExecuted,
    singleflightRounds: sfRounds,
    states: [...PREFLIGHT_MODEL_STATES],
    transitions,
  };
}

export interface FeatureMapResult {
  modules: Array<{ file: string; breakpointCount: number }>;
  totalEntries: number;
  problems: string[];
  ok: boolean;
}

const FEATURE_MODULES = [
  "src/core/process-tree.ts",
  "src/core/pool.ts",
  "src/core/budget.ts",
  "src/core/freehand-preflight.ts",
] as const;

/** feature map 活地图：直接校验 CASES 里这四个模块条目数充足、标题与测试文件真实存在。 */
export function verifyFeatureMapFromCases(): FeatureMapResult {
  const subset = CASES.filter((c) => (FEATURE_MODULES as readonly string[]).includes(c.file));
  const problems = breakpointSpecProblems(subset, (testPath) => {
    try {
      return readFileSync(resolve(REPO_ROOT, testPath), "utf8");
    } catch {
      return undefined;
    }
  });
  const modules = FEATURE_MODULES.map((file) => ({
    file,
    breakpointCount: subset.filter((c) => c.file === file).length,
  }));
  for (const m of modules) {
    if (m.breakpointCount < 3) {
      problems.push(`模块 ${m.file} 在 CASES 中的映射不足 3 条（仅 ${m.breakpointCount}）`);
    }
  }
  return { modules, totalEntries: subset.length, problems, ok: problems.length === 0 };
}

export interface VerificationReport {
  schemaVersion: 1;
  seedNote: string;
  ok: boolean;
  suites: SuiteResult[];
  model: PreflightModelResult;
  featureMap: FeatureMapResult;
}

/** 跑全部底线不变量 + 状态机对拍 + feature map 校验。两次运行返回对象 JSON 完全一致。 */
export async function runInvariantVerification(): Promise<VerificationReport> {
  const pool = checkPoolInvariants();
  const budget = checkBudgetInvariants();
  const tree = await checkProcessTreeInvariants();
  const model = await checkPreflightModel();
  const featureMap = verifyFeatureMapFromCases();
  const ok = pool.ok && budget.ok && tree.ok && model.ok && featureMap.ok;
  return {
    schemaVersion: 1,
    seedNote:
      "fixed-seeds: pool=20270101 budget=20270102 tree=20270103; model exhaustive depth<=5 + 50 singleflight",
    ok,
    suites: [pool, budget, tree],
    model: {
      name: model.name,
      cases: model.cases,
      failureCount: model.failureCount,
      samples: model.samples,
      ok: model.ok,
      traces: model.traces,
      tracesExecuted: model.tracesExecuted,
      singleflightRounds: model.singleflightRounds,
      states: model.states,
      transitions: model.transitions,
    },
    featureMap,
  };
}

const STATE_ALIAS: Record<string, string> = {
  empty: "S0",
  "ok@q0": "S1",
  "ok@q1": "S2",
  "ok@q2": "S3",
  "ok@q3": "S4",
  "fail@q0": "S5",
  "fail@q1": "S6",
  "fail@q2": "S7",
  "fail@q3": "S8",
};

/** 把真实重放验证过的状态与边渲染成 Mermaid 状态图（供人审直接贴进支持 Mermaid 的预览）。 */
export function renderMermaidStatechart(report: VerificationReport): string {
  const lines = ["stateDiagram-v2", "  [*] --> S0"];
  for (const s of report.model.states) {
    const alias = STATE_ALIAS[s] ?? s;
    lines.push(`  state "${s}" as ${alias}`);
  }
  for (const t of report.model.transitions) {
    const from = STATE_ALIAS[t.from] ?? t.from;
    const to = STATE_ALIAS[t.to] ?? t.to;
    lines.push(`  ${from} --> ${to} : ${t.action} (×${t.traversals})`);
  }
  return lines.join("\n") + "\n";
}

export function renderSummaryMarkdown(report: VerificationReport): string {
  const lines = [
    "# 底线不变量与状态机验证产物",
    "",
    `- 总体结论：**${report.ok ? "通过" : "未通过"}**`,
    `- 种子与穷举说明：${report.seedNote}`,
    "",
    "## 各验证层结果",
    "",
    "| 层 | 运行规模 | 失败数 | 结论 |",
    "|---|---|---:|---|",
  ];
  for (const s of report.suites) {
    lines.push(`| ${s.name} | ${s.cases} | ${s.failureCount} | ${s.ok ? "✅" : "❌"} |`);
  }
  lines.push(
    `| ${report.model.name} | ${report.model.traces} 条完整轨迹 + ${report.model.singleflightRounds} 轮并发单飞 | ${report.model.failureCount} | ${report.model.ok ? "✅" : "❌"} |`,
  );
  lines.push("");
  lines.push("## 状态机覆盖（preflight TTL 缓存，10ms 时间格）");
  lines.push("");
  lines.push(`- 有限状态数：${report.model.states.length}（9 个可达状态全部实测到达）`);
  lines.push(
    `- 状态 × 动作迁移边：${report.model.transitions.length} 条（全部在真实实现上重放 ≥1 次）`,
  );
  lines.push(`- 状态图见同目录 statechart.mmd；逐条边次数见 report.json`);
  lines.push("");
  lines.push("## feature map（复用 CASES 活地图）");
  lines.push("");
  for (const m of report.featureMap.modules) {
    lines.push(`- ${m.file}：${m.breakpointCount} 条对应破坏点（测试文件与指名标题均已核实存在）`);
  }
  lines.push(
    `- 映射合计 ${report.featureMap.totalEntries} 条，标题校验问题 ${report.featureMap.problems.length} 条`,
  );
  if (report.model.samples.length > 0) {
    lines.push("", "## 失败样例（前 10 条）", "");
    for (const s of report.model.samples) lines.push(`- ${s}`);
  }
  return lines.join("\n") + "\n";
}

export function writeVerificationArtifacts(report: VerificationReport, outDir: string): string[] {
  mkdirSync(outDir, { recursive: true });
  const paths = [
    resolve(outDir, "report.json"),
    resolve(outDir, "statechart.mmd"),
    resolve(outDir, "summary.md"),
  ];
  writeFileSync(paths[0]!, JSON.stringify(report, null, 2) + "\n");
  writeFileSync(paths[1]!, renderMermaidStatechart(report));
  writeFileSync(paths[2]!, renderSummaryMarkdown(report));
  return paths;
}

function parseOutDirArg(argv: readonly string[]): { outDir?: string } | { error: string } {
  let outDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--out-dir" || arg.startsWith("--out-dir=")) {
      if (outDir !== undefined) return { error: "--out-dir 只能指定一次" };
      const value = arg === "--out-dir" ? argv[++i] : arg.slice("--out-dir=".length);
      if (!value || value.startsWith("--")) return { error: "--out-dir 需要目录路径" };
      outDir = value;
    } else {
      return { error: `未知参数：${arg}（支持 --out-dir <目录>）` };
    }
  }
  return outDir === undefined ? {} : { outDir };
}

async function main(): Promise<number> {
  const parsed = parseOutDirArg(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(`verify-invariants 参数错误：${parsed.error}`);
    return 2;
  }
  const report = await runInvariantVerification();
  if (parsed.outDir !== undefined) {
    const files = writeVerificationArtifacts(report, parsed.outDir);
    for (const f of files) console.log(`已写入验证产物：${f}`);
  }
  console.log(
    `verify-invariants 结论：${report.ok ? "✅ 全部通过" : "❌ 存在失败"}｜` +
      report.suites.map((s) => `${s.name}: ${s.cases} 例/${s.failureCount} 失败`).join("；") +
      `；preflight 模型 ${report.model.states.length} 态 ${report.model.transitions.length} 边 / ${report.model.traces} 条轨迹对拍：${report.model.failureCount} 失败` +
      `；feature map ${report.featureMap.totalEntries} 条：${report.featureMap.ok ? "✅" : "❌"}`,
  );
  for (const s of [...report.suites, report.model]) {
    for (const sample of s.samples) console.log(`  样例：${sample}`);
  }
  return report.ok ? 0 : 1;
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err);
      process.exitCode = 1;
    },
  );
}
