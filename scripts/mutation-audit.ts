// 变异实跑对账层：给 mutator 套上超时感知的 test-wrapper，核对「真杀了」而非「超时伪装 KILLED」。
//
// 背景：mutator worker 把测试超时被 SIGKILL 与普通非零退出一样记成 KILLED。
// 本模块只做三件事：拼包装器测试命令与 mutator 参数（纯函数）、核对回执与位点账（纯函数）、
// 为单个目标建独立临时回执目录跑 mutator（每次调用独立 log，绝不跨目标共用）。
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { darwinUserTempDir } from "./prepush-breakpoints.ts";
import { auditWrapperLog, parseT0RunOutput } from "./t0-mutation-gate.ts";
import type { T0RunParsed, WrapperAudit } from "./t0-mutation-gate.ts";
import { scrubbedEnv } from "./test-env.ts";

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

/** 生成经 t0-mutation-gate --test-wrapper 跑指定测试文件的 shell 命令。 */
export function buildWrapperTestCommand(
  tests: readonly string[],
  wrapperLog: string,
  opts: { wrapperTimeoutMs?: number; testTimeoutMs?: number } = {},
): string {
  const wrapperTimeoutMs = opts.wrapperTimeoutMs ?? 30_000;
  const testTimeoutMs = opts.testTimeoutMs ?? 20_000;
  const gatePath = join(process.cwd(), "scripts", "t0-mutation-gate.ts");
  const files = tests.map(shellQuote).join(" ");
  return `${shellQuote(process.execPath)} ${shellQuote(gatePath)} --test-wrapper --log ${shellQuote(resolve(wrapperLog))} --timeout-ms ${wrapperTimeoutMs} --test-timeout-ms ${testTimeoutMs} -- ${files}`;
}

/** 拼 mutator argv：固定 --no-coverage --mutate-all 与超时/并发预算，最后 --test-command。 */
export function buildMutatorArgs(opts: {
  target: string;
  tests: readonly string[];
  lines?: string;
  testCommand: string;
  timeoutFactor: number;
  maxWorkers: number;
}): string[] {
  const args = [
    "--no-coverage",
    "--mutate-all",
    "--timeout-factor",
    String(opts.timeoutFactor),
    "--max-workers",
    String(opts.maxWorkers),
  ];
  if (opts.lines !== undefined) args.push("--lines", opts.lines);
  args.push(opts.target, "--test-command", opts.testCommand);
  return args;
}

/** 纯函数：对账一次 mutator 运行。任何一项不满足都写进 problems 并判 ok=false。 */
export function evaluateAuditedRun(input: {
  exitCode: number | null;
  signal: string | null;
  parsed: T0RunParsed;
  wrapper: WrapperAudit;
  expectedSites: number;
}): { ok: boolean; problems: string[] } {
  const { exitCode, signal, parsed, wrapper, expectedSites } = input;
  const problems: string[] = [];
  const survived = parsed.survivors.length;

  if (exitCode !== 0 && exitCode !== 3) {
    problems.push(`mutator 退出码 ${String(exitCode)} 非法（只允许 0 或 3）`);
  } else if ((exitCode === 3) !== survived > 0) {
    problems.push(
      `mutator 退出码 ${exitCode} 与幸存数 ${survived} 不一致（幸存>0 须退 3，全杀须退 0）`,
    );
  }
  if (signal !== null) {
    problems.push(`mutator 被信号 ${signal} 终止（疑外层预算超时被强杀）`);
  }

  const counted = parsed.killedLines + survived + parsed.timeoutLines;
  if (expectedSites <= 0 || counted !== expectedSites) {
    problems.push(
      `位点账不平：killed(${parsed.killedLines}) + survived(${survived}) + timeout(${parsed.timeoutLines}) = ${counted}，预期位点 ${expectedSites}`,
    );
  }
  if (parsed.totalRowKilled !== parsed.killedLines || parsed.totalRowSurvived !== survived) {
    problems.push(
      `Total 行与明细不符：Total(K=${parsed.totalRowKilled},S=${parsed.totalRowSurvived}) vs 明细(K=${parsed.killedLines},S=${survived})`,
    );
  }
  if (parsed.uncoveredLines !== 0 || parsed.totalRowUncovered !== 0) {
    problems.push(
      `存在未覆盖位点：明细 ${parsed.uncoveredLines}，Total ${parsed.totalRowUncovered}`,
    );
  }

  const timeoutTotal =
    parsed.timeoutLines + wrapper.selfTimeouts + wrapper.testTimeouts + wrapper.unterminated;
  if (timeoutTotal !== 0) {
    problems.push(
      `存在超时/未闭合测试运行，不得算作正常 KILLED：mutator TIMEOUT=${parsed.timeoutLines} 包装器自超时=${wrapper.selfTimeouts} node testTimeout=${wrapper.testTimeouts} 未闭合=${wrapper.unterminated}`,
    );
  }

  if (wrapper.starts !== expectedSites + 1 || wrapper.ends !== expectedSites + 1) {
    problems.push(
      `包装器执行次数不符：starts=${wrapper.starts} ends=${wrapper.ends}，预期各 ${expectedSites + 1}（1 次基线 + ${expectedSites} 位点）`,
    );
  }
  if (wrapper.baselineOk !== true) {
    problems.push(
      `基线运行不通过：baselineOk=${wrapper.baselineOk}（首次 pass=${wrapper.firstPass} fail=${wrapper.firstFail}）`,
    );
  }
  return { ok: problems.length === 0, problems };
}

export interface AuditRunResult {
  ok: boolean;
  survived: number;
  problems: string[];
  detail: string;
  logDir?: string;
  killed?: number;
  survivors?: Array<{ file: string; line: number; mutation: string }>;
}

type SpawnLike = (
  cmd: string,
  args: readonly string[],
  opts: Record<string, unknown>,
) => {
  status: number | null;
  signal?: string | null;
  stdout?: string | null;
  stderr?: string | null;
};

const defaultSpawn: SpawnLike = (cmd, args, opts) =>
  spawnSync(cmd, [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: Number(opts.timeout ?? 60_000),
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024,
    env: opts.env as NodeJS.ProcessEnv,
  });

/** 薄执行层：为单个目标建独立临时日志目录，跑 mutator 后读 wrapper 回执对账；失败保留 logDir。 */
export function runAuditedMutator(
  opts: {
    target: string;
    tests: readonly string[];
    expectedSites: number;
    plan: { timeoutFactor: number; maxWorkers: number; maxMinutes: number; lines?: string };
    mutatorBin: string;
  },
  deps: {
    spawn?: SpawnLike;
    env?: NodeJS.ProcessEnv;
    tmpParent?: string;
    readWrapperLog?: (path: string) => string;
  } = {},
): AuditRunResult {
  const runSpawn = deps.spawn ?? defaultSpawn;
  const env = scrubbedEnv({ ...(deps.env ?? process.env) });
  if (env.PD_SEATBELT_ACTIVE !== "1") {
    const sysTmp = darwinUserTempDir();
    if (sysTmp !== undefined) env.TMPDIR = sysTmp;
  }
  const tmpRoot = realpathSync(deps.tmpParent ?? env.TMPDIR ?? tmpdir());
  const logDir = mkdtempSync(join(tmpRoot, "pd-mut-audit-"));
  const wrapperLog = join(logDir, "wrapper.jsonl");
  const testCommand = buildWrapperTestCommand(opts.tests, wrapperLog);
  const args = buildMutatorArgs({
    target: opts.target,
    tests: opts.tests,
    ...(opts.plan.lines !== undefined ? { lines: opts.plan.lines } : {}),
    testCommand,
    timeoutFactor: opts.plan.timeoutFactor,
    maxWorkers: opts.plan.maxWorkers,
  });

  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  let signal: string | null = null;
  const problems: string[] = [];

  try {
    const r = runSpawn(opts.mutatorBin, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
      timeout: opts.plan.maxMinutes * 60_000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    });
    exitCode = r.status;
    signal = r.signal ?? null;
    stdout = r.stdout ?? "";
    stderr = r.stderr ?? "";
  } catch (error) {
    problems.push(`spawn mutator 抛错：${(error as Error).message}`);
  }

  let parsed: T0RunParsed | undefined;
  try {
    parsed = parseT0RunOutput(`${stdout}\n${stderr}`);
  } catch (error) {
    problems.push(`解析 mutator 输出失败：${(error as Error).message}`);
  }

  let wrapperText = "";
  try {
    wrapperText = deps.readWrapperLog
      ? deps.readWrapperLog(wrapperLog)
      : readFileSync(wrapperLog, "utf8");
  } catch (error) {
    problems.push(`读取包装器回执失败：${(error as Error).message}`);
  }
  const wrapper = auditWrapperLog(wrapperText, { expectFirstBaseline: true, minPass: 1 });

  if (parsed !== undefined) {
    const verdict = evaluateAuditedRun({
      exitCode,
      signal,
      parsed,
      wrapper,
      expectedSites: opts.expectedSites,
    });
    problems.push(...verdict.problems);
  }
  const ok = problems.length === 0;
  const summary = parsed
    ? `sites=${opts.expectedSites} killed=${parsed.killedLines} survived=${parsed.survivors.length} timeout=${parsed.timeoutLines} starts=${wrapper.starts} ends=${wrapper.ends} unterminated=${wrapper.unterminated} selfTimeouts=${wrapper.selfTimeouts} testTimeouts=${wrapper.testTimeouts} baselineOk=${wrapper.baselineOk}`
    : `sites=${opts.expectedSites} starts=${wrapper.starts} ends=${wrapper.ends}`;
  const detail = [
    summary,
    `--- stdout tail ---\n${stdout.slice(-1000)}`,
    `--- stderr tail ---\n${stderr.slice(-1000)}`,
  ].join("\n");
  const survivors = parsed?.survivors ?? [];
  if (ok) {
    try {
      rmSync(logDir, { recursive: true, force: true });
    } catch {
      // 清不掉临时回执不影响已通过的对账结论
    }
    return { ok: true, survived: 0, problems: [], detail, killed: parsed?.killedLines, survivors };
  }
  return {
    ok: false,
    survived: survivors.length,
    problems,
    detail,
    logDir,
    killed: parsed?.killedLines,
    survivors,
  };
}
