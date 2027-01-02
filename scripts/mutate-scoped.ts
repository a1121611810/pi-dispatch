#!/usr/bin/env node
// 窄范围变异跑器：只跑指定（或相对 base 变更的）src 文件，配自动测试映射 + 超时对账。
//
// 退出码：0 = 全杀且对账通过；3 = 对账通过但有幸存；1 = 跑器/环境/对账失败（禁止把超时当杀）；2 = 未起跑（参数/目标/映射错）。
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

import { CASES } from "./breakpoints.ts";
import { MUTATION_GROUPS, findMutatorExecutable } from "./check-mutations.ts";
import { T0_MUTATION_GROUPS, parseFunctionScan } from "./mutation-analysis.ts";
import { runAuditedMutator } from "./mutation-audit.ts";
import type { AuditRunResult } from "./mutation-audit.ts";
import { scrubbedEnv } from "./test-env.ts";
import { isDirectInvocation } from "./test.ts";

interface ScopedPlan {
  positionals: string[];
  base: string;
  tests?: string[];
  lines?: string;
  lineSet?: Set<number>;
  maxFiles: number;
  maxSites: number;
  timeoutFactor: number;
  maxWorkers: number;
  maxMinutes: number;
  budgetMinutes: number;
  dir?: string;
  suite?: string;
  maxSitesExplicit?: boolean;
}

export const DEFAULT_MUTATE_TIMEOUT_FACTOR = 10;
export const DEFAULT_MUTATE_MAX_FILES = 3;
export const DEFAULT_MUTATE_MAX_SITES = 120;
export const DEFAULT_MUTATE_BUDGET_MIN = 5;
export const DEFAULT_PER_TARGET_MAX_MIN = 3;
export const MAX_MUTATE_BUDGET_MIN = 15;
export const AUDIT_PRESET_TEST_FILES: readonly string[] = [
  "test/session-audit.test.ts",
  "test/session-audit-normalize.test.ts",
  "test/session-audit-fuzz.test.ts",
  "test/session-audit-normalize-fuzz.test.ts",
  "test/session-audit-omp-malformed.test.ts",
  "test/session-audit-opencode.test.ts",
];
const SUITE_NAMES = new Set(["a", "b", "c", "d", "audit", "t0-discipline", "t0-breakpoint"]);

export function remainingTargetMinutes(
  remainingMs: number,
  perTargetMaxMin: number,
  minChunkMs = 30_000,
): number | undefined {
  if (!Number.isFinite(remainingMs) || remainingMs < minChunkMs) return undefined;
  const byRemaining = Math.floor(remainingMs / 60_000);
  const capped = byRemaining < perTargetMaxMin ? byRemaining : perTargetMaxMin;
  return capped < 1 ? 1 : capped;
}
function parsePositiveInt(raw: string | undefined, flag: string): number | string {
  if (raw === undefined || !/^\d+$/.test(raw)) return `${flag} 需要正整数，收到 ${String(raw)}`;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return `${flag} 需要正整数，收到 ${raw}`;
  return n;
}

export function parseMutateScopedArgs(argv: readonly string[]): ScopedPlan | { error: string } {
  const positionals: string[] = [];
  let base = "HEAD";
  let baseGiven = false;
  let tests: string[] | undefined;
  let lines: string | undefined;
  let lineSet: Set<number> | undefined;
  let maxFiles = DEFAULT_MUTATE_MAX_FILES;
  let maxSites = DEFAULT_MUTATE_MAX_SITES;
  let maxSitesExplicit = false;
  let suite: string | undefined;
  let timeoutFactor = DEFAULT_MUTATE_TIMEOUT_FACTOR;
  // 默认 4 worker：不吃满 CPU（10 核机器的 40%）——并发太高会卡死系统，且测试互相抢 CPU 放大墙钟。
  let maxWorkers = 4;
  let maxMinutes = DEFAULT_PER_TARGET_MAX_MIN;
  let budgetMinutes = DEFAULT_MUTATE_BUDGET_MIN;
  let dir: string | undefined;

  const valueOf = (
    i: number,
    flag: string,
    inline: string | undefined,
  ): { value?: string; next: number; error?: string } => {
    const value = inline !== undefined ? inline : argv[i + 1];
    if (value === undefined || value === "" || (inline === undefined && value.startsWith("--"))) {
      return { next: i, error: `${flag} 缺少取值` };
    }
    return { value, next: inline !== undefined ? i : i + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const v = valueOf(i, flag, inline);
    if (v.error !== undefined) return { error: v.error };
    i = v.next;
    const raw = v.value!;
    if (flag === "--base") {
      base = raw;
      baseGiven = true;
    } else if (flag === "--tests") {
      const items = raw.split(",");
      if (items.some((t) => t === "" || /[\s'"]/.test(t) || !t.endsWith(".test.ts"))) {
        return { error: `--tests 每项须为无空白引号的 .test.ts 路径：${raw}` };
      }
      tests = [...new Set(items)];
    } else if (flag === "--lines") {
      const parts = raw.split(",");
      const nums: number[] = [];
      for (const p of parts) {
        const n = parsePositiveInt(p, "--lines");
        if (typeof n === "string") return { error: n };
        nums.push(n);
      }
      const unique = [...new Set(nums)].sort((a, b) => a - b);
      lines = unique.join(",");
      lineSet = new Set(unique);
    } else if (flag === "--max-files") {
      const n = parsePositiveInt(raw, flag);
      if (typeof n === "string") return { error: n };
      maxFiles = n;
    } else if (flag === "--max-workers") {
      const n = parsePositiveInt(raw, flag);
      if (typeof n === "string") return { error: n };
      maxWorkers = n;
    } else if (flag === "--max-minutes") {
      const n = parsePositiveInt(raw, flag);
      if (typeof n === "string") return { error: n };
      maxMinutes = n;
    } else if (flag === "--max-sites") {
      const n = parsePositiveInt(raw, flag);
      if (typeof n === "string") return { error: n };
      maxSites = n;
      maxSitesExplicit = true;
    } else if (flag === "--budget-minutes") {
      const n = parsePositiveInt(raw, flag);
      if (typeof n === "string") return { error: n };
      if (n > MAX_MUTATE_BUDGET_MIN) {
        return {
          error: `--budget-minutes 最大 ${MAX_MUTATE_BUDGET_MIN} 分钟（与外层沙箱超时配套保证内层先停），收到 ${n}`,
        };
      }
      budgetMinutes = n;
    } else if (flag === "--dir") {
      if (dir !== undefined || !raw.startsWith("src/") || raw.includes("..")) {
        return { error: `--dir 需为 src/ 下的子目录（只能指定一次），收到 ${raw}` };
      }
      dir = raw.replace(/\/$/, "");
    } else if (flag === "--suite") {
      if (suite !== undefined || !SUITE_NAMES.has(raw)) {
        return {
          error: `--suite 只接受 a、b、c、d、audit、t0-discipline 或 t0-breakpoint（只能指定一次），收到 ${raw}`,
        };
      }
      suite = raw;
    } else if (flag === "--timeout-factor") {
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) return { error: `--timeout-factor 需要正数，收到 ${raw}` };
      timeoutFactor = n;
    } else {
      return { error: `未知旗标：${flag}` };
    }
  }

  if (baseGiven && positionals.length > 0) {
    return { error: "--base 与位置参数源文件不能同时给出" };
  }
  if (dir !== undefined && (baseGiven || positionals.length > 0)) {
    return { error: "--dir 不能与 --base 或位置参数文件同时使用（--dir 只过滤 HEAD 变更）" };
  }
  if (
    suite !== undefined &&
    (positionals.length > 0 || baseGiven || dir !== undefined || tests !== undefined)
  ) {
    return {
      error: "--suite 不能与位置参数、--base、--dir 或 --tests 同时使用（预设自带目标与测试）",
    };
  }
  return {
    positionals,
    base,
    ...(tests !== undefined ? { tests } : {}),
    ...(lines !== undefined ? { lines, lineSet } : {}),
    ...(dir !== undefined ? { dir } : {}),
    ...(suite !== undefined ? { suite } : {}),
    ...(maxSitesExplicit ? { maxSitesExplicit: true } : {}),
    maxFiles,
    maxSites,
    timeoutFactor,
    maxWorkers,
    maxMinutes,
    budgetMinutes,
  };
}

function isSrcTarget(path: string, exists: (p: string) => boolean): boolean {
  return (
    path.startsWith("src/") &&
    path.endsWith(".ts") &&
    !path.endsWith(".test.ts") &&
    !path.endsWith(".d.ts") &&
    !path.includes("..") &&
    exists(path)
  );
}

/** 目标文件选择（纯逻辑 + 注入 IO）。 */
export function pickTargetFiles(
  plan: {
    positionals: readonly string[];
    base: string;
    maxFiles: number;
    lines?: string;
    dir?: string;
  },
  deps: { exists: (path: string) => boolean; listBase: (base: string) => string[] },
): { files: string[]; error?: never } | { files?: never; error: string } {
  let files: string[];
  if (plan.positionals.length > 0) {
    for (const p of plan.positionals) {
      if (!isSrcTarget(p, deps.exists)) {
        return {
          error: `非法或不存在的目标源文件：${p}（须为存在的 src/**/*.ts，且非 .test.ts/.d.ts）`,
        };
      }
    }
    files = [...new Set(plan.positionals)].sort();
  } else {
    let listed: string[];
    try {
      listed = deps.listBase(plan.base);
    } catch (error) {
      return { error: `git 枚举 base=${plan.base} 变更失败：${(error as Error).message}` };
    }
    const prefix = plan.dir === undefined ? undefined : `${plan.dir.replace(/\/$/, "")}/`;
    files = [
      ...new Set(
        listed.filter(
          (f) => isSrcTarget(f, deps.exists) && (prefix === undefined || f.startsWith(prefix)),
        ),
      ),
    ].sort();
  }
  if (files.length === 0) return { error: "没有可选的 src 目标文件（0 个目标不退 0）" };
  if (files.length > plan.maxFiles) {
    return {
      error: `目标文件 ${files.length} 个超过 --max-files=${plan.maxFiles} 上限：请显式缩小文件范围或调大 --max-files`,
    };
  }
  if (plan.lines !== undefined && files.length !== 1) {
    return { error: `--lines 仅允许恰好 1 个目标源文件，当前有 ${files.length} 个` };
  }
  return { files };
}

/** 解析测试文本里的相对 import，判断它是否指向 target。 */
function importsTarget(testFile: string, text: string, target: string): boolean {
  const re = /\b(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const spec = m[1]!;
    if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
    const base = posix.normalize(posix.join(posix.dirname(testFile), spec));
    const candidates = new Set<string>([base]);
    if (base.endsWith(".js")) candidates.add(`${base.slice(0, -3)}.ts`);
    if (!base.endsWith(".ts")) {
      candidates.add(`${base}.ts`);
      candidates.add(`${base}/index.ts`);
    }
    if (candidates.has(target)) return true;
  }
  return false;
}

export const AUTO_MAP_EXCLUDE_TESTS: ReadonlySet<string> = new Set([
  // 不变量/模型验证测试故意自带大量循环与自注入假实现，跑时秒级，且坏变异下会挂起；不进自动 import 映射，
  // 它验证的是不变量层本身（由 pnpm verify:invariants 跑）；CASES 显式收录或 --tests 显式指定仍允许。
  "test/verify-invariants.test.ts",
]);

/** 合并「破坏点账本 CASES 对应测试」与「相对 import 引用该目标文件的测试」（排除重型验证测试），去重排序。 */
export function mapTestsForTarget(
  target: string,
  casePairs: readonly { file: string; test: string }[],
  texts: Record<string, string>,
  testFiles: readonly string[],
): string[] {
  const out = new Set<string>();
  const testSet = new Set(testFiles);
  for (const pair of casePairs) {
    if (pair.file === target && testSet.has(pair.test)) out.add(pair.test);
  }
  for (const tf of testFiles) {
    if (!tf.endsWith(".test.ts") || AUTO_MAP_EXCLUDE_TESTS.has(tf)) continue;
    const text = texts[tf];
    if (text !== undefined && importsTarget(tf, text, target)) out.add(tf);
  }
  return [...out].sort();
}

function defaultListBase(base: string): string[] {
  const run = (args: string[]): string => {
    const r = spawnSync("git", args, { encoding: "utf8", env: scrubbedEnv() });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} 退出码 ${String(r.status)}`);
    return r.stdout;
  };
  const diff = run(["diff", "--name-only", "--diff-filter=ACMR", base]).split("\n");
  const others = run(["ls-files", "--others", "--exclude-standard"]).split("\n");
  return [...new Set([...diff, ...others].map((s) => s.trim()).filter(Boolean))].sort();
}

function defaultListTsFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (dir === "test/fixtures" || dir.startsWith("test/fixtures/")) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && full.endsWith(".ts")) out.push(full);
    }
  };
  for (const root of ["src", "test"]) {
    if (existsSync(root)) walk(root);
  }
  return out.sort();
}

function defaultFindMutator(): string | undefined {
  return findMutatorExecutable(process.env.PATH ?? "", homedir(), (p) => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function defaultScan(
  mutatorBin: string,
  target: string,
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(mutatorBin, ["--scan", "--no-coverage", target], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    env: scrubbedEnv(),
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

export interface MutateScopedDeps {
  exists?: (path: string) => boolean;
  listBase?: (base: string) => string[];
  readText?: (path: string) => string;
  listTsFiles?: () => string[];
  casePairs?: readonly { file: string; test: string }[];
  findMutator?: () => string | undefined;
  scan?: (
    mutatorBin: string,
    target: string,
  ) => { status: number | null; stdout: string; stderr?: string };
  audit?: (opts: Parameters<typeof runAuditedMutator>[0]) => AuditRunResult;
  out?: (s: string) => void;
  err?: (s: string) => void;
  now?: () => number;
}

/** 窄范围变异编排：可注入全部 IO；失败时立即停止后续目标并保留现场。 */
export function runMutateScoped(argv: readonly string[], deps: MutateScopedDeps = {}): number {
  const out = deps.out ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const exists = deps.exists ?? existsSync;
  const readText = deps.readText ?? ((p: string) => readFileSync(p, "utf8"));
  const now = deps.now ?? Date.now;

  const parsed = parseMutateScopedArgs(argv);
  if ("error" in parsed) {
    err(`mutate-scoped 参数错误：${parsed.error}`);
    return 2;
  }
  if (parsed.tests !== undefined) {
    for (const t of parsed.tests) {
      if (!exists(t)) {
        err(`mutate-scoped --tests 文件不存在：${t}`);
        return 2;
      }
    }
  }

  let targets: string[] = [];
  let testsByTarget: Record<string, string[]> = {};
  let t0TargetFunctions: string[] | undefined;
  const linesByTarget: Record<string, string> = {};

  const listBase = deps.listBase ?? defaultListBase;
  const targetDeps = { exists, listBase };

  if (parsed.suite === "audit") {
    const auditPick = pickTargetFiles(
      { positionals: [], base: "HEAD", maxFiles: parsed.maxFiles, dir: "src/audit" },
      targetDeps,
    );
    if (auditPick.error !== undefined) {
      err("mutate-scoped --suite audit 无可用变更目标: " + auditPick.error);
      return 2;
    }
    targets = auditPick.files;
    for (const t of targets) testsByTarget[t] = [...AUDIT_PRESET_TEST_FILES];
  } else if (parsed.suite === "t0-discipline" || parsed.suite === "t0-breakpoint") {
    const wantFile =
      parsed.suite === "t0-discipline" ? "scripts/discipline.ts" : "scripts/breakpoints.ts";
    const g = T0_MUTATION_GROUPS.find((x) => x.file === wantFile);
    if (!g || !exists(g.file)) {
      err("mutate-scoped T0 预设目标不存在: " + parsed.suite);
      return 2;
    }
    targets = [g.file];
    testsByTarget[g.file] = [...g.testFiles];
    t0TargetFunctions = [...g.targetFunctions];
  } else if (parsed.suite !== undefined) {
    const group = MUTATION_GROUPS.find((g) => g.id === parsed.suite);
    if (!group) {
      err("mutate-scoped 未知 suite: " + parsed.suite);
      return 2;
    }
    targets = [...group.files];
    const tests = group.testCommand.split(/\s+/).filter((t) => t.endsWith(".test.ts"));
    for (const t of targets) testsByTarget[t] = [...tests];
  } else {
    const picked = pickTargetFiles(
      {
        positionals: parsed.positionals,
        base: parsed.base,
        maxFiles: parsed.maxFiles,
        ...(parsed.lines !== undefined ? { lines: parsed.lines } : {}),
        ...(parsed.dir !== undefined ? { dir: parsed.dir } : {}),
      },
      targetDeps,
    );
    if (picked.error !== undefined) {
      err("mutate-scoped 目标错误: " + picked.error);
      return 2;
    }
    targets = picked.files;
    if (parsed.tests !== undefined) {
      for (const t of targets) testsByTarget[t] = [...parsed.tests];
    } else {
      const allTs = (deps.listTsFiles ?? defaultListTsFiles)().filter(
        (f) => !(f === "test/fixtures" || f.startsWith("test/fixtures/")),
      );
      const testFiles = allTs.filter((f) => f.startsWith("test/") && f.endsWith(".test.ts"));
      const texts: Record<string, string> = {};
      for (const f of allTs) {
        try {
          texts[f] = readText(f);
        } catch {
          // 并发删除或不可读文件跳过
        }
      }
      const casePairs = deps.casePairs ?? CASES.map((c) => ({ file: c.file, test: c.test }));
      for (const target of targets) {
        const mapped = mapTestsForTarget(target, casePairs, texts, testFiles);
        if (mapped.length === 0) {
          err(
            "mutate-scoped 无法为 " +
              target +
              " 映射到测试；请用 --tests 显式指定（绝不退回全量测试）",
          );
          return 2;
        }
        testsByTarget[target] = mapped;
      }
    }
  }

  const mutatorBin = deps.findMutator ? deps.findMutator() : defaultFindMutator();
  if (!mutatorBin) {
    err("mutate-scoped 找不到可执行的 mutator（PATH 与 ~/.local/bin 均未命中）");
    return 1;
  }
  const scan = deps.scan ?? defaultScan;

  // 先一次性为所有目标扫描位点：任何扫描失败或 0 位点都在跑任何 mutator 测试前退出。
  const expectedByTarget = new Map<string, number>();
  const scanProblems: string[] = [];
  for (const target of targets) {
    let status: number | null = null;
    let count = 0;
    let scanError: string | undefined;
    try {
      const r = scan(mutatorBin, target);
      status = r.status;
      if (r.status !== 0) {
        scanError = `mutator --scan ${target} 退出码 ${String(r.status)}：${(r.stderr ?? "").slice(-300)}`;
      } else {
        const sites = parseFunctionScan(r.stdout).filter((s) => s.file === target);
        const t0Fns = t0TargetFunctions;
        let selected = sites;
        if (t0Fns !== undefined) {
          selected = sites.filter((s) => t0Fns.includes(s.defn ?? ""));
          const uniqueLines = [...new Set(selected.map((s) => s.line))].sort((a, b) => a - b);
          linesByTarget[target] = uniqueLines.join(",");
        } else if (parsed.lineSet) {
          selected = sites.filter((s) => parsed.lineSet!.has(s.line));
        }
        count = selected.length;
      }
    } catch (error) {
      scanError = `mutator --scan ${target} 异常：${(error as Error).message}`;
    }
    if (scanError !== undefined || status !== 0) {
      scanProblems.push(scanError ?? `扫描 ${target} 失败`);
    } else {
      expectedByTarget.set(target, count);
    }
  }
  if (scanProblems.length > 0) {
    for (const p of scanProblems) err(`mutate-scoped 扫描失败：${p}`);
    return 1;
  }
  for (const target of targets) {
    if (expectedByTarget.get(target) === 0) {
      err(
        `mutate-scoped 目标 ${target}${parsed.lines ? ` --lines ${parsed.lines}` : ""} 扫描位点为 0，拒绝空跑`,
      );
      return 2;
    }
  }

  // 内环位点总预算：超预算在启动任何 mutator 前退出码 2，绝不偷偷抽样冒充全量。
  const totalPlannedSites = [...expectedByTarget.values()].reduce((sum, n) => sum + n, 0);
  const maxSitesLimit =
    parsed.suite !== undefined && parsed.maxSitesExplicit !== true
      ? Number.POSITIVE_INFINITY
      : parsed.maxSites;
  if (totalPlannedSites > maxSitesLimit) {
    const breakdown = targets.map((t) => `${t}=${expectedByTarget.get(t)}`).join(", ");
    err(
      `mutate-scoped 计划位点总数 ${totalPlannedSites} 超过 --max-sites=${parsed.maxSites} 内环预算（${breakdown}）。` +
        "拒绝开跑：请显式指定更少文件、用 --lines 缩到改动行，或显式加 --max-sites 提高预算（绝不自动抽样冒充全量）。",
    );
    return 2;
  }

  const audit =
    deps.audit ?? ((opts: Parameters<typeof runAuditedMutator>[0]) => runAuditedMutator(opts));
  const startedAt = now();
  const budgetMs = parsed.budgetMinutes * 60_000;
  let totalSurvived = 0;
  for (const [idx, target] of targets.entries()) {
    const allocMin = remainingTargetMinutes(budgetMs - (now() - startedAt), parsed.maxMinutes);
    if (allocMin === undefined) {
      const remainingTargets = targets.slice(idx).join(", ");
      err(
        `mutate-scoped 内环总时间预算（${parsed.budgetMinutes} 分钟）已耗尽，不再启动新目标；未运行目标按未验证记录（不计通过）：${remainingTargets}`,
      );
      return 1;
    }
    const expected = expectedByTarget.get(target)!;
    const tests = testsByTarget[target]!;
    out(
      `\n=== mutate-scoped ${target}：位点 ${expected}，测试 ${tests.length} 个（${tests.join(" ")}）===`,
    );
    const r = audit({
      target,
      tests,
      expectedSites: expected,
      plan: {
        timeoutFactor: parsed.timeoutFactor,
        maxWorkers: parsed.maxWorkers,
        maxMinutes: allocMin,
        ...(linesByTarget[target] !== undefined
          ? { lines: linesByTarget[target] }
          : parsed.lines !== undefined
            ? { lines: parsed.lines }
            : {}),
      },
      mutatorBin,
    });
    totalSurvived += r.survived;
    out(
      `${r.ok ? "✅" : "❌"} ${target}：killed=${r.killed ?? "?"} survived=${r.survived} ok=${r.ok}｜${r.detail.split("\n")[0] ?? ""}`,
    );
    if (!r.ok) {
      for (const p of r.problems) err(`  判红原因：${p}`);
      if (r.logDir) err(`  保留排查日志目录：${r.logDir}`);
      if (r.detail) err(`  尾部详情：\n${r.detail}`);
      for (const s of r.survivors ?? []) err(`  幸存：${s.file}:${s.line} ${s.mutation}`);
      err("mutate-scoped 因目标未通过审计而提前停止，后续目标不再运行");
      return 1;
    }
    for (const s of r.survivors ?? []) {
      out(`  幸存明细：${s.file}:${s.line} ${s.mutation}`);
    }
  }

  out(`\nmutate-scoped 汇总：目标 ${targets.length} 个全部对账通过，总幸存 ${totalSurvived}`);
  return totalSurvived > 0 ? 3 : 0;
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exitCode = runMutateScoped(process.argv.slice(2));
}
