#!/usr/bin/env node
// 入口层与 init 的变异测试对账门禁（四道反假绿闸）：
//   闸 1 测试文件存在 + 基线测试退 0 且 TAP pass 数 ≥ MIN_PASS（防删用例假绿）；
//   闸 2 mutator --scan --no-coverage 每个目标文件位点数 > 0 且 ≥ MIN_SITES（堵 nothing to run 退 0）；
//   闸 3 全量 --mutate-all --no-coverage 实跑：退出码只收 0/3，Total 行与位点日志对得上、
//        killed + survived + uncovered === sites 且与 scan 位点总数一致、timeout 为 0；
//   闸 4 幸存白名单闸：所有幸存必须能在 EQUIVALENT_MUTANTS 里找到（未登记幸存 > 0 即退 1）。
//
// 用法：node scripts/check-mutations.ts [--group a|b|c|d]

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildWrapperTestCommand } from "./mutation-audit.ts";
import { auditWrapperLog } from "./t0-mutation-gate.ts";
import { isDirectInvocation, passedCount } from "./test.ts";

export interface MutationGroup {
  id: "a" | "b" | "c" | "d";
  files: string[];
  testCommand: string;
  minPass: number;
  minSites: Record<string, number>;
}

export const GROUP_A: MutationGroup = {
  id: "a",
  files: ["src/bin/audit-runner.ts", "src/bin/discover-session.ts", "src/audit-extension.ts"],
  testCommand:
    "node scripts/test.ts test/audit-runner.test.ts test/discover-session.test.ts test/audit-extension.test.ts test/session-audit-cli.test.ts",
  minPass: 112,
  minSites: {
    "src/bin/audit-runner.ts": 210,
    "src/bin/discover-session.ts": 41,
    "src/audit-extension.ts": 225,
  },
};

export const GROUP_B: MutationGroup = {
  id: "b",
  files: ["src/bin/init.ts", "src/bin/mcp.ts", "scripts/check-mutations.ts"],
  testCommand:
    "node scripts/test.ts test/init-cli.test.ts test/mcp-server.test.ts test/check-mutations.test.ts",
  minPass: 30,
  minSites: {
    "src/bin/init.ts": 185,
    "src/bin/mcp.ts": 3,
    "scripts/check-mutations.ts": 100,
  },
};

export const GROUP_C: MutationGroup = {
  id: "c",
  files: [
    "src/core/freehand-switch.ts",
    "src/core/freehand-skip.ts",
    "src/core/freehand-preflight.ts",
    "src/host/freehand-protocol.ts",
    "src/core/process-tree.ts",
    "src/core/tui-backend-lines.ts",
  ],
  testCommand:
    "node scripts/test.ts test/freehand-switch.test.ts test/freehand-skip.test.ts test/freehand-preflight.test.ts test/freehand-protocol.test.ts test/process-tree.test.ts test/tui-freehand.test.ts",
  minPass: 91,
  minSites: {
    "src/core/freehand-switch.ts": 51,
    "src/core/freehand-skip.ts": 61,
    "src/core/freehand-preflight.ts": 120,
    "src/host/freehand-protocol.ts": 173,
    "src/core/process-tree.ts": 62,
    "src/core/tui-backend-lines.ts": 33,
  },
};

export const GROUP_D: MutationGroup = {
  id: "d",
  files: [
    "src/core/freehand-snapshot.ts",
    "src/core/freehand-review.ts",
    "src/core/freehand-undo.ts",
  ],
  testCommand:
    "node scripts/test.ts test/freehand-snapshot.test.ts test/freehand-review.test.ts test/freehand-undo.test.ts",
  minPass: 129,
  minSites: {
    "src/core/freehand-snapshot.ts": 293,
    "src/core/freehand-review.ts": 116,
    "src/core/freehand-undo.ts": 102,
  },
};

export const MUTATION_GROUPS: readonly MutationGroup[] = [GROUP_A, GROUP_B, GROUP_C, GROUP_D];

/** 真等价幸存白名单：match 用稳定的 old -> new 片段（不含行号），证明文字写在 docs/audit-mutation.md 同编号下。 */
export const EQUIVALENT_MUTANTS: Array<{ id: string; file: string; match: string }> = [
  { id: "M-ENTRY-1", file: "src/bin/discover-session.ts", match: "?? -> ||" },
];

export interface MutantSurvivor {
  file: string;
  line: number;
  mutation: string;
}

export interface MutatorStats {
  sites: number;
  killed: number;
  survived: number;
  uncovered: number;
  timeout: number;
  survivors: MutantSurvivor[];
}

export interface MutationEvaluationInput {
  stats: MutatorStats;
  scanSitesByFile: Record<string, number>;
  expectedSites: number;
  exitCode: number | null;
  equivalent: readonly { file: string; match: string }[];
}

/** 从 mutator --scan 输出统计每个文件的位点数（行首可能是两空格或 "* " 变更标记），并与 Scan 头交叉核对。 */
export function parseScanCounts(output: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const re = /^(?: {2}|\* )([^\s:]+):(\d+)\s+(.+?)\s{2}\[defn\/[^\]]+\]\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    const file = m[1]!;
    counts[file] = (counts[file] || 0) + 1;
  }
  const headers = [...output.matchAll(/^Scan: (\d+) mutation sites in (\S+)\s*$/gm)];
  for (const h of headers) {
    const expected = Number(h[1]);
    const actual = counts[h[2]!] || 0;
    if (expected !== actual) {
      throw new Error(
        `--scan 位点行数(${actual})与头部声明(${expected})在 ${h[2]} 不一致，拒绝误判位点数`,
      );
    }
  }
  return counts;
}

/** 位点闸纯判定：每个目标文件位点数 > 0 且 ≥ 配置下界，否则返回问题清单。 */
export function checkScanMinimums(
  counts: Record<string, number>,
  minSites: Record<string, number>,
): string[] {
  const problems: string[] = [];
  for (const [file, min] of Object.entries(minSites)) {
    const n = counts[file] || 0;
    if (n <= 0) problems.push(`位点闸：${file} 扫描到位点数 0（拒绝 nothing to run 假绿）`);
    else if (n < min) problems.push(`位点闸：${file} 位点数 ${n} 低于下界 ${min}`);
  }
  return problems;
}

/** 解析 mutator 运行输出：Total 行与 KILLED/SURVIVED/TIMEOUT 明细行对不上就抛错（禁止默认 0 幸存）。 */
export function parseMutatorOutput(output: string): MutatorStats {
  const totalMatches = [...output.matchAll(/^Total\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/gm)];
  if (totalMatches.length !== 1) {
    throw new Error(`mutator 输出 Total 统计行应恰好 1 条，实得 ${totalMatches.length} 条，判红`);
  }
  const t = totalMatches[0]!;
  const killed = Number(t[1]);
  const survived = Number(t[2]);
  const uncovered = Number(t[3]);
  const sites = Number(t[4]);

  const survivors: MutantSurvivor[] = [];
  let killedLines = 0;
  let timeoutLines = 0;
  const siteRe = /^(KILLED|SURVIVED|TIMEOUT)\s+(\S+):(\d+)\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = siteRe.exec(output)) !== null) {
    if (m[1] === "KILLED") killedLines++;
    else if (m[1] === "SURVIVED")
      survivors.push({ file: m[2]!, line: Number(m[3]), mutation: m[4]!.trim() });
    else timeoutLines++;
  }
  if (killedLines !== killed) {
    throw new Error(
      `mutator 明细 KILLED 行数 ${killedLines} 与 Total killed ${killed} 不一致，判红`,
    );
  }
  if (survivors.length !== survived) {
    throw new Error(
      `mutator 明细 SURVIVED 行数 ${survivors.length} 与 Total survived ${survived} 不一致（日志可能被截断或格式漂移），判红`,
    );
  }
  const skippedLines = [...output.matchAll(/^(?:Skipped|Skipping)\s/gm)].length;
  return {
    sites,
    killed,
    survived,
    uncovered: uncovered + skippedLines,
    timeout: timeoutLines,
    survivors,
  };
}

/** 账平 + 0 位点 + 超时 + 退出码 + 幸存白名单综合判定（纯函数）。 */
export function evaluateMutationRun(input: MutationEvaluationInput): {
  ok: boolean;
  problems: string[];
  unregistered: MutantSurvivor[];
} {
  const { stats } = input;
  const problems: string[] = [];
  if (input.exitCode !== 0 && input.exitCode !== 3) {
    problems.push(`mutator 退出码 ${input.exitCode} 非法（只接受 0 或 3，拒绝 || true）`);
  }
  if (input.expectedSites <= 0) {
    problems.push(
      `位点闸失败：执行位点总数 ${stats.sites} / scan 位点 ${input.expectedSites} 为 0`,
    );
  }
  if (stats.killed + stats.survived !== stats.sites) {
    problems.push(
      `账不平：killed(${stats.killed}) + survived(${stats.survived}) !== sites(${stats.sites})（uncovered=${stats.uncovered}）`,
    );
  }
  if (stats.sites !== input.expectedSites) {
    problems.push(
      `执行位点 sites(${stats.sites}) 与 --scan 位点总数(${input.expectedSites}) 不一致（有跳过/漏跑）`,
    );
  }
  if (stats.timeout !== 0 || stats.uncovered !== 0) {
    problems.push(
      `timeout 或 uncovered 非 0：timeout=${stats.timeout} uncovered=${stats.uncovered}`,
    );
  }
  const unregistered = stats.survivors.filter(
    (s) => !input.equivalent.some((e) => e.file === s.file && s.mutation.includes(e.match)),
  );
  if (unregistered.length > 0) {
    problems.push(`未登记非等价幸存 ${unregistered.length} 条（白名单外幸存判红）`);
  }
  return { ok: problems.length === 0, problems, unregistered };
}

const MAX_BUFFER_LARGE = 64 * 1024 * 1024;
const MAX_BUFFER_SMALL = 16 * 1024 * 1024;
const MUTATOR_TIMEOUT_MS = 45 * 60 * 1000;

/** 在 PATH 里找 mutator，找不到回退 homeDir/.local/bin/mutator（纯决策，isExecutable 注入）。 */
export function findMutatorExecutable(
  pathEnv: string,
  homeDir: string,
  isExecutable: (p: string) => boolean,
): string | undefined {
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, "mutator");
    if (isExecutable(candidate)) return candidate;
  }
  const fallback = join(homeDir, ".local", "bin", "mutator");
  return isExecutable(fallback) ? fallback : undefined;
}

export interface CheckMutationsDeps {
  spawn?: typeof spawnSync;
  exists?: (p: string) => boolean;
  isExecutable?: (p: string) => boolean;
  pathEnv?: string;
  homeDir?: string;
  logDir?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
  equivalent?: readonly { file: string; match: string }[];
  maxSitesBudget?: number;
  mutatorTimeoutMs?: number;
}

export function runCheckMutations(argv: string[], deps: CheckMutationsDeps = {}): number {
  const out = deps.out || ((line: string) => console.log(line));
  const err = deps.err || ((line: string) => console.error(line));
  const runSpawn = deps.spawn || spawnSync;
  const fileExists = deps.exists || existsSync;
  const checkExec =
    deps.isExecutable ||
    ((p: string): boolean => {
      try {
        accessSync(p, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });

  let onlyGroup: "a" | "b" | "c" | "d" | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--group" && (next === "a" || next === "b" || next === "c" || next === "d")) {
      onlyGroup = next;
      i++;
    } else {
      err(`check-mutations: 不认识的参数：${arg}（只支持 --group a、b、c 或 d）`);
      return 2;
    }
  }
  const groups = MUTATION_GROUPS.filter((g) => onlyGroup === undefined || g.id === onlyGroup);
  const pathEnv = deps.pathEnv || process.env.PATH || "";
  const homeDir = deps.homeDir !== undefined ? deps.homeDir : homedir();
  const mutatorBin = findMutatorExecutable(pathEnv, homeDir, checkExec);
  if (mutatorBin === undefined) {
    err("check-mutations: 找不到 mutator 可执行文件（PATH 与 ~/.local/bin/mutator 均无）");
    return 1;
  }

  const logDir = deps.logDir || mkdtempSync(join(tmpdir(), "dispatch-mutate-gate-"));
  out(`日志目录（保留供核查）：${logDir}`);

  let allOk = true;
  for (const group of groups) {
    out(`\n=== 组 ${group.id.toUpperCase()}：${group.files.join(", ")} ===`);
    const testFiles = group.testCommand.split(/\s+/).filter((t) => t.endsWith(".test.ts"));
    const missing = testFiles.filter((f) => !fileExists(f));
    if (missing.length > 0) {
      err(`闸 1 失败：测试文件不存在 ${missing.join(", ")}`);
      allOk = false;
      continue;
    }

    // 闸 1：基线测试直跑（不走 mutator）
    const baseline = runSpawn(process.execPath, ["scripts/test.ts", ...testFiles], {
      encoding: "utf8",
      env: { ...process.env },
      maxBuffer: MAX_BUFFER_LARGE,
    });
    const baselineOut = baseline.stdout || "";
    const baselineErr = baseline.stderr || "";
    writeFileSync(join(logDir, `group-${group.id}-baseline.log`), `${baselineOut}\n${baselineErr}`);
    const pass = passedCount(`${baselineOut}\n${baselineErr}`);
    if (baseline.status !== 0 || pass === undefined || pass < group.minPass) {
      err(
        `闸 1 失败：基线测试未达标（退出码 ${baseline.status}，pass=${pass}，下界 MIN_PASS=${group.minPass}）`,
      );
      allOk = false;
      continue;
    }
    out(
      `闸 1 通过：测试文件 ${testFiles.length} 个都在，基线 pass=${pass}（下界 ${group.minPass}）`,
    );

    // 闸 2：--scan 位点数
    const scan = runSpawn(mutatorBin, ["--scan", "--no-coverage", ...group.files], {
      encoding: "utf8",
      maxBuffer: MAX_BUFFER_SMALL,
    });
    if (scan.status !== 0) {
      err(`闸 2 失败：mutator --scan 退出码 ${scan.status}：${scan.stderr}`);
      allOk = false;
      continue;
    }
    const scanStdout = scan.stdout || "";
    const scanCounts = parseScanCounts(scanStdout);
    writeFileSync(join(logDir, `group-${group.id}-scan.log`), scanStdout);
    const scanProblems = checkScanMinimums(scanCounts, group.minSites);
    if (scanProblems.length > 0) {
      err(`闸 2 失败：\n  ${scanProblems.join("\n  ")}`);
      allOk = false;
      continue;
    }
    const expectedSites = Object.values(scanCounts).reduce((sum, n) => sum + n, 0);
    out(`闸 2 通过：各文件位点 ${JSON.stringify(scanCounts)}，合计 ${expectedSites}`);

    if (deps.maxSitesBudget !== undefined && expectedSites > deps.maxSitesBudget) {
      err(
        `预算闸拦截：组 ${group.id.toUpperCase()} 位点 ${expectedSites} 超过 --max-sites=${deps.maxSitesBudget}，未启动 mutator 正式跑`,
      );
      return 2;
    }

    const useT0 = deps.spawn === undefined;
    const wrapperLogPath = join(logDir, `group-${group.id}-wrapper.jsonl`);
    // 闸 3：全量正式跑
    const run = runSpawn(
      mutatorBin,
      [
        "--no-coverage",
        "--mutate-all",
        "--timeout-factor",
        "5",
        "--max-workers",
        "6",
        ...group.files,
        "--test-command",
        useT0 ? buildWrapperTestCommand(testFiles, wrapperLogPath) : group.testCommand,
      ],
      {
        encoding: "utf8",
        maxBuffer: MAX_BUFFER_LARGE,
        timeout: deps.mutatorTimeoutMs ?? MUTATOR_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
    );
    const runStdout = run.stdout || "";
    const runStderr = run.stderr || "";
    const logFile = join(logDir, `group-${group.id}-run.log`);
    writeFileSync(logFile, `${runStdout}\n--- STDERR ---\n${runStderr}`);
    out(`全量 mutator 退出码：${run.status}（完整日志：${logFile}）`);
    if (run.status !== 0 && run.status !== 3) {
      err(`闸 3 失败：mutator 退出码 ${run.status}（只接受 0 或 3）`);
      allOk = false;
      continue;
    }

    let stats: MutatorStats;
    try {
      stats = parseMutatorOutput(`${runStdout}\n${runStderr}`);
    } catch (error) {
      err(`闸 3 失败：解析 mutator 输出失败：${(error as Error).message}`);
      allOk = false;
      continue;
    }

    // 闸 4 + 账平
    const verdict = evaluateMutationRun({
      stats,
      scanSitesByFile: scanCounts,
      expectedSites,
      exitCode: run.status,
      equivalent: deps.equivalent || EQUIVALENT_MUTANTS,
    });
    out(
      `组 ${group.id.toUpperCase()} 实测账：位点 ${stats.sites} / 杀掉 ${stats.killed} / 幸存 ${stats.survived}（未登记 ${verdict.unregistered.length}）/ 超时 ${stats.timeout}`,
    );
    if (!verdict.ok) {
      allOk = false;
      for (const p of verdict.problems) err(`判红：${p}`);
      for (const s of verdict.unregistered) {
        err(`未登记幸存 ${s.file}:${s.line} ${s.mutation}`);
      }
    }

    if (useT0) {
      let logText = "";
      try {
        logText = readFileSync(wrapperLogPath, "utf8");
      } catch {
        logText = "";
      }
      const t0 = auditCheckMutationsWrapper(logText, expectedSites);
      if (!t0.ok) {
        allOk = false;
        for (const p of t0.problems) err(`T0 回执审计判红：${p}`);
      } else {
        out("T0 回执审计通过：执行次数账平，0 超时/未闭合（超时不算 KILLED）");
      }
    }
  }

  return allOk ? 0 : 1;
}

export const DEFAULT_CHECK_MUTATIONS_MAX_SITES = 600;
export const CHECK_MUTATIONS_SINGLE_GROUP_BUDGET_MS = 10 * 60_000;

export function auditCheckMutationsWrapper(
  logText: string,
  expectedSites: number,
): { ok: boolean; problems: string[] } {
  const w = auditWrapperLog(logText, { expectFirstBaseline: true, minPass: 1 });
  const problems: string[] = [];
  if (w.selfTimeouts + w.testTimeouts + w.unterminated > 0) {
    problems.push(
      `存在超时/未闭合测试：selfTimeouts=${w.selfTimeouts} testTimeouts=${w.testTimeouts} unterminated=${w.unterminated}（超时不得算作 KILLED）`,
    );
  }
  if (w.starts !== expectedSites + 1 || w.ends !== expectedSites + 1) {
    problems.push(
      `回执执行次数不符：starts=${w.starts} ends=${w.ends}，预期各 ${expectedSites + 1}（防超时掐死漏记）`,
    );
  }
  if (!w.baselineOk) {
    problems.push(`T0 基线运行不达标：pass=${w.firstPass} fail=${w.firstFail}`);
  }
  return { ok: problems.length === 0, problems };
}

export function shouldRunCheckMutationsInSandbox(
  platform: string,
  activeMarker: string | undefined,
): boolean {
  return platform === "darwin" && activeMarker !== "1";
}

export function parseCheckMutationsCli(
  argv: readonly string[],
): { group?: "a" | "b" | "c" | "d"; full: boolean; maxSites: number } | { error: string } {
  let group: "a" | "b" | "c" | "d" | undefined;
  let full = false;
  let maxSites = DEFAULT_CHECK_MUTATIONS_MAX_SITES;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--group") {
      const next = argv[++i];
      if (group !== undefined || (next !== "a" && next !== "b" && next !== "c" && next !== "d")) {
        return { error: "--group 只接受 a、b、c 或 d 且只能指定一次" };
      }
      group = next;
    } else if (arg === "--full") {
      if (full) return { error: "--full 重复" };
      full = true;
    } else if (arg === "--max-sites") {
      const next = argv[++i];
      const n = next !== undefined && /^\d+$/.test(next) ? Number(next) : NaN;
      if (!Number.isSafeInteger(n) || n <= 0) return { error: "--max-sites 需要正整数" };
      maxSites = n;
    } else {
      return { error: `不支持的参数：${arg}（支持 --group <a|b|c|d> / --full / --max-sites <N>）` };
    }
  }
  if (!group && !full) {
    return {
      error:
        "拒绝默认全跑 A–D 四组（约 1,815 个位点，历史几十分钟）。日常窄变异用 pnpm mutate <文件>；跑单组用 pnpm check:mutations --group a；确要全四组请显式加 --full。",
    };
  }
  return group === undefined ? { full, maxSites } : { group, full, maxSites };
}

async function runCli(): Promise<number> {
  const parsed = parseCheckMutationsCli(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(`check-mutations：${parsed.error}`);
    return 2;
  }
  const runArgs = [
    ...(parsed.group ? ["--group", parsed.group] : []),
    "--max-sites",
    String(parsed.maxSites),
    ...(parsed.full ? ["--full"] : []),
  ];
  const runCheckArgs = parsed.group ? ["--group", parsed.group] : [];
  if (shouldRunCheckMutationsInSandbox(process.platform, process.env.PD_SEATBELT_ACTIVE)) {
    const { runMacosSandbox } = await import("./macos-sandbox.ts");
    const outerTimeoutMs = parsed.full ? 65 * 60_000 : 15 * 60_000;
    return runMacosSandbox([
      "--timeout-ms",
      String(outerTimeoutMs),
      "--",
      process.execPath,
      "scripts/check-mutations.ts",
      ...runArgs,
    ]);
  }
  const deps: CheckMutationsDeps = { maxSitesBudget: parsed.maxSites };
  if (!parsed.full) deps.mutatorTimeoutMs = CHECK_MUTATIONS_SINGLE_GROUP_BUDGET_MS;
  else deps.mutatorTimeoutMs = 15 * 60_000;
  return runCheckMutations(runCheckArgs, deps);
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err);
      process.exitCode = 1;
    },
  );
}
