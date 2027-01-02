#!/usr/bin/env node
// 变异位点解析、输出解析、回执审计判定与定向变异门禁执行（原 t0-mutation-gate.ts 的分析/门禁主体迁入本文件）。
// 测试包装器与回执审计逻辑在 ./test-wrapper.ts，本模块单向依赖它。

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { findMutatorExecutable } from "./check-mutations.ts";
import { T0_DISCIPLINE_EQUIVALENT, T0_BREAKPOINT_EQUIVALENT } from "./mutation-exemptions.ts";
import type { T0EquivalentSite } from "./mutation-exemptions.ts";
export type { T0EquivalentSite } from "./mutation-exemptions.ts";
import { scrubbedEnv } from "./test-env.ts";
import { auditWrapperLog, summaryCount, TEST_WRAPPER_PATH } from "./test-wrapper.ts";
import type { WrapperAudit } from "./test-wrapper.ts";
import { isDirectInvocation, passedCount } from "./test.ts";

const SELF_PATH = fileURLToPath(import.meta.url);
const MIN_REASON_CHARS = 30;

/** 用全文件唯一且行首对齐的上下文锚点解析当前行号；锚点缺失、非行首对齐或不唯一时返回 undefined。 */
export function resolveAnchorLine(text: string, anchor: string): number | undefined {
  const idx = text.indexOf(anchor);
  if (idx < 0) return undefined;
  if (idx !== 0 && text[idx - 1] !== "\n") return undefined;
  if (text.indexOf(anchor, idx + 1) !== -1) return undefined;
  return text.slice(0, idx).split("\n").length;
}

export interface T0MutationGroup {
  id: string;
  file: string;
  targetFunctions: readonly string[];
  /** 文件内明确不属于本组 #14/#31 纯逻辑范围的外部 IO / 进程适配函数（只记录，不排除其他目标外函数 silently）。 */
  excludedIoFunctions: readonly string[];
  testFiles: string[];
  minPass: number;
  minSites: number;
  equivalent: readonly T0EquivalentSite[];
}

export const T0_MUTATION_GROUPS: readonly T0MutationGroup[] = [
  {
    id: "discipline",
    file: "scripts/discipline.ts",
    targetFunctions: [
      "stripCodeComments",
      "arrayLiteralSpan",
      "topLevelObjects",
      "unescapeQuoted",
      "stringField",
      "testTitlesOf",
      "countBreakpointEntries",
      "caseFilesOf",
      "parseUncoverable",
      "isValidUncoverable",
      "uncoveredFilesFromText",
      "uncoveredGuardProblems",
      "countTestCases",
      "sameLines",
      "checkDiscipline",
      "oxfmtNormalizer",
    ],
    excludedIoFunctions: ["readFileOrEmpty"],
    testFiles: ["test/discipline.test.ts"],
    // 下界只作防漏兜底：对应 test/discipline.test.ts（纯逻辑那份）的用例数。
    // git 场景那 12 条在 test/discipline-gate.test.ts，窄变异不跑它。
    minPass: 34,
    minSites: 100,
    equivalent: T0_DISCIPLINE_EQUIVALENT,
  },
  {
    id: "breakpoint-outcome",
    file: "scripts/breakpoints.ts",
    targetFunctions: [
      "tapEscaped",
      "isGreen",
      "isRed",
      "redLineRegex",
      "escapeRe",
      "targetBlockLines",
      "indentOf",
      "isBlockHeader",
      "failureBlock",
      "isAssertionFailure",
      "keywordAllowedFor",
      "classifyBreakpointOutcome",
      "breakpointSpecProblems",
    ],
    excludedIoFunctions: ["countOf", "runOne", "check", "main"],
    testFiles: ["test/test-runner.test.ts"],
    minPass: 27,
    minSites: 40,
    equivalent: T0_BREAKPOINT_EQUIVALENT,
  },
];

export interface ScanSite {
  file: string;
  line: number;
  mutation: string;
  defn: string;
}

export function parseFunctionScan(output: string): ScanSite[] {
  const sites: ScanSite[] = [];
  const re = /^(?: {2}|\* )(\S+):(\d+)\s+(.+?)\s{2}\[defn\/([^\]]+)\]\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    sites.push({
      file: m[1]!,
      line: Number(m[2]),
      mutation: m[3]!.trim(),
      defn: m[4]!,
    });
  }
  const header = /^Scan: (\d+) mutation sites in (\S+)\s*$/gm.exec(output);
  if (header && Number(header[1]) !== sites.length) {
    throw new Error(`scan 头部位点 ${header[1]} 与实际位点行 ${sites.length} 不一致`);
  }
  return sites;
}

export function selectTargetSites(all: readonly ScanSite[], group: T0MutationGroup): ScanSite[] {
  const fns = new Set(group.targetFunctions);
  return all.filter((s) => s.file === group.file && fns.has(s.defn));
}

function siteKey(s: { file: string; line: number; mutation: string; defn?: string }): string {
  return `${s.file}\u0000${s.line}\u0000${s.mutation}${s.defn !== undefined ? `\u0000${s.defn}` : ""}`;
}

export function sameSiteMultiset(a: readonly ScanSite[], b: readonly ScanSite[]): boolean {
  const count = (xs: readonly ScanSite[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(siteKey(x), (m.get(siteKey(x)) ?? 0) + 1);
    return m;
  };
  const ma = count(a);
  const mb = count(b);
  if (ma.size !== mb.size) return false;
  for (const [k, v] of ma) if (mb.get(k) !== v) return false;
  return true;
}

export interface T0RunParsed {
  totalRowKilled: number;
  totalRowSurvived: number;
  totalRowUncovered: number;
  totalRowSites: number;
  killedLines: number;
  survivors: Array<{ file: string; line: number; mutation: string }>;
  timeoutLines: number;
  uncoveredLines: number;
}

export function parseT0RunOutput(output: string): T0RunParsed {
  const totals = [...output.matchAll(/^Total\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*$/gm)];
  if (totals.length !== 1) {
    throw new Error(`mutator Total 行应恰好 1 条，实得 ${totals.length}`);
  }
  const t = totals[0]!;
  const parsed: T0RunParsed = {
    totalRowKilled: Number(t[1]),
    totalRowSurvived: Number(t[2]),
    totalRowUncovered: Number(t[3]),
    totalRowSites: Number(t[4]),
    killedLines: 0,
    survivors: [],
    timeoutLines: 0,
    uncoveredLines: 0,
  };
  const re = /^(KILLED|SURVIVED|TIMEOUT|UNCOVERED)\s+(\S+):(\d+)\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    const kind = m[1];
    if (kind === "KILLED") parsed.killedLines++;
    else if (kind === "SURVIVED")
      parsed.survivors.push({
        file: m[2]!,
        line: Number(m[3]),
        mutation: m[4]!.trim(),
      });
    else if (kind === "TIMEOUT") parsed.timeoutLines++;
    else parsed.uncoveredLines++;
  }
  return parsed;
}

export function mutationParts(mutation: string): { from: string; to: string } {
  if (mutation.startsWith("delete ")) return { from: mutation.slice("delete ".length), to: "" };
  const idx = mutation.indexOf(" -> ");
  if (idx < 0) throw new Error(`无法解析变异描述：${mutation}`);
  return { from: mutation.slice(0, idx), to: mutation.slice(idx + 4) };
}

export interface T0MutationEvalInput {
  exitCode: number | null;
  parsed: T0RunParsed;
  expectedSites: number;
  equivalent: readonly T0EquivalentSite[];
  readFileText: (file: string) => string | undefined;
  wrapper: WrapperAudit;
}

export interface T0MutationEvalResult {
  ok: boolean;
  problems: string[];
  unregistered: Array<{ file: string; line: number; mutation: string }>;
  unusedEquivalent: T0EquivalentSite[];
  countedSites: number;
}

/** 字节级 proof 逆还原重算：从 srcLine 定位 needle 内的 from 替换为 to 后，反向替换回 from 必须逐字节等于 srcLine。 */
export function verifyByteProofShape(
  srcLine: string,
  mutation: string,
  needle: string,
): string | undefined {
  if (needle.trim() === "") return "needle 为空";
  const parts = mutationParts(mutation);
  if (parts.from === parts.to) return "from 与 to 相同无实际变异";
  const posInNeedle = needle.indexOf(parts.from);
  if (posInNeedle < 0) return "needle 不含 from";
  const idxNeedle = srcLine.indexOf(needle);
  const start = idxNeedle + posInNeedle;
  if (idxNeedle < 0 || start < 0) return "needle 不在源码行中";
  const mutated = srcLine.slice(0, start) + parts.to + srcLine.slice(start + parts.from.length);
  if (mutated === srcLine) return "替换后行字节未变化";
  const restored = mutated.slice(0, start) + parts.from + mutated.slice(start + parts.to.length);
  return restored === srcLine ? undefined : "逆还原后与原行字节不一致";
}

/** 共享变异审计核心判定：退出码/幸存一致、信号终止、位点账平、Total 行一致、未覆盖 0、超时/未闭合 0、执行次数与基线核对。 */
export function evaluateMutationCore(input: {
  exitCode: number | null;
  signal?: string | null;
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
  if (signal !== null && signal !== undefined) {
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

  // 真超时信号：mutator 或 wrapper 自己认定的超时。wrapper 回执缺失不算红——
  // mutator 超时杀挂起的突变体时用 SIGKILL，wrapper 来不及写 end 回执；
  // 只要 Total 行账平（上方 counted 与 Total 一致检查已过）且每个位点都起过测试，
  // 这些突变体已被 mutator 按其账本记为 killed（挂起 ⇒ 测试没过 ⇒ 非幸存）。
  const timeoutTotal = parsed.timeoutLines + wrapper.selfTimeouts + wrapper.testTimeouts;
  if (timeoutTotal !== 0) {
    problems.push(
      `存在超时测试运行：mutator TIMEOUT=${parsed.timeoutLines} 包装器自超时=${wrapper.selfTimeouts} node testTimeout=${wrapper.testTimeouts}`,
    );
  }

  // starts 必须对（每位点都起过一次测试）；ends 允许少于 starts（SIGKILL 丢回执），
  // 但多于 starts 是假回执 ⇒ 红。
  if (wrapper.starts !== expectedSites + 1) {
    problems.push(
      `包装器启动次数不符：starts=${wrapper.starts}，预期 ${expectedSites + 1}（1 次基线 + ${expectedSites} 位点）`,
    );
  }
  if (wrapper.ends > wrapper.starts) {
    problems.push(`包装器回执多于启动：starts=${wrapper.starts} ends=${wrapper.ends}`);
  }
  if (wrapper.baselineOk !== true) {
    problems.push(
      `基线运行不通过：baselineOk=${wrapper.baselineOk}（首次 pass=${wrapper.firstPass} fail=${wrapper.firstFail}）`,
    );
  }
  return { ok: problems.length === 0, problems };
}

/** 精确等价集核对（在共享判定核心之上追加等价登记、源码 needle 与未用条目检查）。 */
export function evaluateT0MutationRun(input: T0MutationEvalInput): T0MutationEvalResult {
  const { parsed, equivalent } = input;
  const core = evaluateMutationCore({
    exitCode: input.exitCode,
    parsed: input.parsed,
    wrapper: input.wrapper,
    expectedSites: input.expectedSites,
  });
  const problems: string[] = [...core.problems];
  const survived = parsed.survivors.length;
  const countedSites = parsed.killedLines + survived + parsed.timeoutLines;

  const keyOf = (s: { file: string; line: number; mutation: string }) =>
    `${s.file}\u0000${s.line}\u0000${s.mutation}`;
  const eqKeys = new Map<string, T0EquivalentSite>();
  const resolvedKeys = new Map<T0EquivalentSite, string>();
  equivalent.forEach((eq, i) => {
    const reasonLabel = `${eq.file}#${i + 1}`;
    if (eq.reason.trim().length < MIN_REASON_CHARS) {
      problems.push(`等价第 ${i + 1} 条理由过短（<${MIN_REASON_CHARS} 字）：${reasonLabel}`);
    }
    const text = input.readFileText(eq.file);
    const lineNo = text === undefined ? undefined : resolveAnchorLine(text, eq.anchor);
    if (text === undefined || lineNo === undefined) {
      problems.push(`等价锚点不存在或不唯一：${reasonLabel}`);
      return;
    }
    const srcLine = text.split("\n")[lineNo - 1]!;
    const parts = mutationParts(eq.mutation);
    if (eq.proof?.kind !== "byte-exact") {
      problems.push(`等价缺少 proof 登记：${reasonLabel}`);
    }
    const shapeErr = verifyByteProofShape(srcLine, eq.mutation, eq.needle);
    if (shapeErr !== undefined) {
      problems.push(`proof 复验失败：${reasonLabel} ${shapeErr}`);
    }
    if (
      eq.needle.trim() === "" ||
      srcLine.split(eq.needle).length - 1 !== 1 ||
      !eq.needle.includes(parts.from)
    ) {
      problems.push(`等价 needle 在锚点行不唯一或不包含 from：${reasonLabel} ${eq.needle}`);
      return;
    }
    const k = keyOf({ file: eq.file, line: lineNo, mutation: eq.mutation });
    if (eqKeys.has(k)) problems.push(`等价键重复登记：${reasonLabel}`);
    eqKeys.set(k, eq);
    resolvedKeys.set(eq, k);
  });

  const survivorKeys = new Set<string>();
  const unregistered: T0MutationEvalResult["unregistered"] = [];
  for (const s of parsed.survivors) {
    const k = keyOf(s);
    survivorKeys.add(k);
    if (!eqKeys.has(k)) unregistered.push(s);
  }
  const unusedEquivalent = equivalent.filter((eq) => {
    const k = resolvedKeys.get(eq);
    return k === undefined || !survivorKeys.has(k);
  });
  if (unregistered.length > 0) problems.push(`未登记幸存 ${unregistered.length} 条`);
  if (unusedEquivalent.length > 0)
    problems.push(
      `陈旧/未命中等价条目 ${unusedEquivalent.length} 条（本轮已被杀掉或不在选中范围）`,
    );

  return { ok: problems.length === 0, problems, unregistered, unusedEquivalent, countedSites };
}

/** 解析 LCOV 中目标文件的 DA 行命中与 FNDA 函数调用次数（合并同名 SF 段，取累加）。 */
export function parseLcovForFile(
  text: string,
  targetFile: string,
): { da: Map<number, number>; fnda: Map<string, number> } {
  const norm = (p: string) => p.replaceAll("\\", "/").replace(/^\.\//, "");
  const da = new Map<number, number>();
  const fnda = new Map<string, number>();
  let current: string | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("SF:")) current = norm(line.slice(3).trim());
    else if (line === "end_of_record") current = undefined;
    else if (
      current &&
      (current === norm(targetFile) || current.endsWith(`/${norm(targetFile)}`))
    ) {
      if (line.startsWith("DA:")) {
        const [n, h] = line.slice(3).split(",");
        da.set(Number(n), (da.get(Number(n)) ?? 0) + Number(h));
      } else if (line.startsWith("FNDA:")) {
        const rest = line.slice(5);
        const comma = rest.indexOf(",");
        if (comma > 0) {
          const hits = Number(rest.slice(0, comma));
          const name = rest.slice(comma + 1).trim();
          fnda.set(name, (fnda.get(name) ?? 0) + hits);
        }
      }
    }
  }
  return { da, fnda };
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function testCommandFor(group: T0MutationGroup, wrapperLog: string): string {
  const files = group.testFiles.map(shellQuote).join(" ");
  return `${shellQuote(process.execPath)} ${shellQuote(TEST_WRAPPER_PATH)} --test-wrapper --log ${shellQuote(wrapperLog)} --timeout-ms 45000 --test-timeout-ms 30000 -- ${files}`;
}

export interface T0GateDeps {
  spawn?: typeof spawnSync;
  cwd?: string;
  pathEnv?: string;
  homeDir?: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  groups?: readonly T0MutationGroup[];
}

export interface GroupRunSummary {
  id: string;
  file: string;
  targetFunctions: readonly string[];
  excludedIoFunctions: readonly string[];
  testFiles: string[];
  selectedSiteLines: number[];
  selectedSiteCount: number;
  wholeFileScanSites: number;
  wholeFileSitesColumn: number;
  baselinePass: number;
  coveragePass: number;
  coveredSelectedSites: number;
  uncoveredSelectedSites: Array<{ line: number; mutation: string }>;
  functionHits: Record<string, number>;
  countedSites: number;
  killed: number;
  survived: number;
  registeredEquivalentSurvivors: number;
  unregisteredSurvivors: number;
  unusedEquivalent: number;
  timeout: number;
  uncovered: number;
  wrapper: WrapperAudit;
  mutatorExitCode: number | null;
  ok: boolean;
  problems: string[];
  unregisteredDetail: Array<{ file: string; line: number; mutation: string }>;
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 保证 mutator 不读到上一轮 .metrics 结转，跑完恢复原状态且不留下目录。 */
function withCleanMetrics<T>(root: string, fn: () => T): T {
  const metrics = join(root, ".metrics");
  let backupDir: string | undefined;
  if (existsSync(metrics)) {
    backupDir = tempDir("t0-metrics-backup-");
    renameSync(metrics, join(backupDir, ".metrics"));
  }
  try {
    return fn();
  } finally {
    rmSync(metrics, { recursive: true, force: true });
    if (backupDir) {
      renameSync(join(backupDir, ".metrics"), metrics);
      rmSync(backupDir, { recursive: true, force: true });
    }
  }
}

/** 真机自检：区分正常断言失败、测试超时与“被 mutator 当 KILLED 的测试超时”。 */
export function runT0SelfCheck(deps: T0GateDeps = {}): {
  ok: boolean;
  problems: string[];
  dir: string;
} {
  const runSpawn = deps.spawn ?? spawnSync;
  const outDir = mkdtempSync(join(tmpdir(), "t0-gate-selfcheck-"));
  const problems: string[] = [];
  const writeFixture = (name: string, body: string) => {
    const p = join(outDir, name);
    writeFileSync(p, body);
    return p;
  };
  const passFile = writeFixture(
    "pass.test.mjs",
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => assert.equal(1, 1));\n',
  );
  const failFile = writeFixture(
    "fail.test.mjs",
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("bad", () => assert.equal(1, 2));\n',
  );
  const hangFile = writeFixture(
    "hang.test.mjs",
    'import { test } from "node:test";\ntest("hang", async () => { await new Promise(() => {}); });\n',
  );

  const runOne = (file: string, testTimeoutMs: number, tag: string) => {
    const log = join(outDir, `${tag}.jsonl`);
    const r = runSpawn(
      process.execPath,
      [
        TEST_WRAPPER_PATH,
        "--test-wrapper",
        "--log",
        log,
        "--timeout-ms",
        "8000",
        "--test-timeout-ms",
        String(testTimeoutMs),
        "--",
        file,
      ],
      {
        cwd: deps.cwd || process.cwd(),
        encoding: "utf8",
        timeout: 20_000,
        env: scrubbedEnv({ ...process.env, TMPDIR: getDarwinTmp() }),
      },
    );
    const audit = auditWrapperLog(readFileSync(log, "utf8"), {
      expectFirstBaseline: false,
    });
    return { status: r.status, audit };
  };

  try {
    const pass = runOne(passFile, 5000, "pass");
    if (pass.status !== 0 || pass.audit.firstPass !== 1 || pass.audit.firstFail !== 0)
      problems.push(`自检正对照失败：${JSON.stringify(pass)}`);

    const fail = runOne(failFile, 5000, "fail");
    if (
      fail.status === 0 ||
      fail.audit.firstFail < 1 ||
      fail.audit.selfTimeouts !== 0 ||
      fail.audit.testTimeouts !== 0
    )
      problems.push(
        `自检断言失败语义不对（应非0且普通 fail、非 timeout）：${JSON.stringify(fail)}`,
      );

    const hang = runOne(hangFile, 200, "hang");
    if (hang.status === 0 || hang.audit.testTimeouts + hang.audit.selfTimeouts < 1)
      problems.push(`自检超时未被识别为 timeout：${JSON.stringify(hang)}`);

    // 关键假绿回归：把上面 hang 包装器回执喂给纯判定（假设 mutator 把它显示成 KILLED/exit 0），必须判红。
    const fakeOkParsed: T0RunParsed = {
      totalRowKilled: 2,
      totalRowSurvived: 0,
      totalRowUncovered: 0,
      totalRowSites: 2,
      killedLines: 2,
      survivors: [],
      timeoutLines: 0,
      uncoveredLines: 0,
    };
    const disguised = evaluateT0MutationRun({
      exitCode: 0,
      parsed: fakeOkParsed,
      expectedSites: 2,
      equivalent: [],
      readFileText: () => "x",
      wrapper: {
        ...hang.audit,
        starts: 3,
        ends: 3,
        unterminated: 0,
        baselineOk: true,
      },
    });
    if (disguised.ok || !disguised.problems.some((p) => p.includes("超时"))) {
      problems.push("自检失败：mutator 把测试超时记成 KILLED 时门禁未识别 timeout");
    }
  } finally {
    if (problems.length === 0) rmSync(outDir, { recursive: true, force: true });
  }
  return { ok: problems.length === 0, problems, dir: outDir };
}

function getDarwinTmp(): string {
  return process.env.TMPDIR || tmpdir();
}

/** 用真实 Node --test LCOV 覆盖率核对：选中的每个位点所在源码行均被执行、每个目标函数均被调用。 */
function runCoverageCheck(
  group: T0MutationGroup,
  selected: readonly ScanSite[],
  logDir: string,
  runSpawn: typeof spawnSync,
  cwd: string,
): {
  pass: number;
  coveredSelected: number;
  uncovered: Array<{ line: number; mutation: string }>;
  functionHits: Record<string, number>;
  error?: string;
} {
  const lcovPath = join(logDir, `group-${group.id}.lcov`);
  const tapPath = join(logDir, `group-${group.id}.tap`);
  rmSync(lcovPath, { force: true });
  rmSync(tapPath, { force: true });
  const r = runSpawn(
    process.execPath,
    [
      "--test",
      "--experimental-test-coverage",
      "--test-reporter=lcov",
      `--test-reporter-destination=${lcovPath}`,
      "--test-reporter=tap",
      `--test-reporter-destination=${tapPath}`,
      ...group.testFiles,
    ],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: scrubbedEnv({ ...process.env, TMPDIR: getDarwinTmp() }),
    },
  );
  if (r.status !== 0 || !existsSync(lcovPath) || !existsSync(tapPath)) {
    return {
      pass: 0,
      coveredSelected: 0,
      uncovered: selected.map((s) => ({ line: s.line, mutation: s.mutation })),
      functionHits: {},
      error: `coverage 测试命令退出码 ${r.status}`,
    };
  }
  const tapText = readFileSync(tapPath, "utf8");
  const pass = passedCount(tapText) ?? 0;
  const { da, fnda } = parseLcovForFile(readFileSync(lcovPath, "utf8"), group.file);
  const uncovered = selected
    .filter((s) => (da.get(s.line) ?? 0) <= 0)
    .map((s) => ({ line: s.line, mutation: s.mutation }));
  const functionHits: Record<string, number> = {};
  for (const fn of group.targetFunctions) functionHits[fn] = fnda.get(fn) ?? 0;
  return {
    pass,
    coveredSelected: selected.length - uncovered.length,
    uncovered,
    functionHits,
  };
}

function runOneGroup(
  group: T0MutationGroup,
  ctx: {
    cwd: string;
    logDir: string;
    mutatorBin: string;
    runSpawn: typeof spawnSync;
    out: (s: string) => void;
    err: (s: string) => void;
  },
): GroupRunSummary {
  const { cwd, logDir, mutatorBin, runSpawn, out, err } = ctx;
  const baseSummary: GroupRunSummary = {
    id: group.id,
    file: group.file,
    targetFunctions: group.targetFunctions,
    excludedIoFunctions: group.excludedIoFunctions,
    testFiles: group.testFiles,
    selectedSiteLines: [],
    selectedSiteCount: 0,
    wholeFileScanSites: 0,
    wholeFileSitesColumn: 0,
    baselinePass: 0,
    coveragePass: 0,
    coveredSelectedSites: 0,
    uncoveredSelectedSites: [],
    functionHits: {},
    countedSites: 0,
    killed: 0,
    survived: 0,
    registeredEquivalentSurvivors: 0,
    unregisteredSurvivors: 0,
    unusedEquivalent: 0,
    timeout: 0,
    uncovered: 0,
    wrapper: {
      starts: 0,
      ends: 0,
      unterminated: 0,
      selfTimeouts: 0,
      testTimeouts: 0,
      baselineOk: false,
      firstPass: 0,
      firstFail: 0,
    },
    mutatorExitCode: null,
    ok: false,
    problems: [],
    unregisteredDetail: [],
  };
  const failFast = (msg: string): GroupRunSummary => {
    err(`[${group.id}] ${msg}`);
    return { ...baseSummary, problems: [msg] };
  };

  const sourceText = readFileSync(join(cwd, group.file), "utf8");
  for (const fn of group.targetFunctions) {
    if (!new RegExp(`(?:\\bfunction\\s+${fn}\\s*\\(|\\bconst\\s+${fn}\\b)`).test(sourceText)) {
      return failFast(`目标函数在候选文件中不存在：${group.file}#${fn}`);
    }
  }
  for (const f of group.testFiles) {
    if (!existsSync(join(cwd, f))) return failFast(`测试文件不存在：${f}`);
  }

  out(`\n=== T0 组 ${group.id}（${group.file}，目标函数 ${group.targetFunctions.length} 个） ===`);

  // 闸 1：独立基线 + 真 LCOV 覆盖（覆盖与基线 pass 必须一致且全部选中位点行覆盖）
  const baseWrapLog = join(logDir, `group-${group.id}-gate-baseline.jsonl`);
  rmSync(baseWrapLog, { force: true });
  const baseRun = runSpawn(
    process.execPath,
    [
      TEST_WRAPPER_PATH,
      "--test-wrapper",
      "--log",
      baseWrapLog,
      "--timeout-ms",
      "45000",
      "--test-timeout-ms",
      "30000",
      "--",
      ...group.testFiles,
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
      env: scrubbedEnv({ ...process.env, TMPDIR: getDarwinTmp() }),
    },
  );
  writeFileSync(
    join(logDir, `group-${group.id}-gate-baseline.log`),
    `${baseRun.stdout}\n${baseRun.stderr}`,
  );
  const baseAudit = auditWrapperLog(readFileSync(baseWrapLog, "utf8"), {
    expectFirstBaseline: true,
    minPass: group.minPass,
  });
  if (baseRun.status !== 0 || !baseAudit.baselineOk) {
    return failFast(
      `基线包装器失败：status=${baseRun.status} pass=${baseAudit.firstPass} fail=${baseAudit.firstFail}`,
    );
  }
  const baselinePass = baseAudit.firstPass;

  // 闸 2：整文件真实 scan → 按目标函数筛选 → --lines scan 多重集核对
  const fullScan = runSpawn(mutatorBin, ["--scan", "--no-coverage", "--root", cwd, group.file], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: scrubbedEnv({ ...process.env }),
  });
  writeFileSync(join(logDir, `group-${group.id}-full-scan.log`), fullScan.stdout || "");
  if (fullScan.status !== 0) return failFast(`整文件 --scan 退出码 ${fullScan.status}`);
  let allSites: ScanSite[];
  try {
    allSites = parseFunctionScan(fullScan.stdout || "");
  } catch (e) {
    return failFast(`scan 解析失败：${(e as Error).message}`);
  }
  const selected = selectTargetSites(allSites, group);
  baseSummary.wholeFileScanSites = allSites.filter((s) => s.file === group.file).length;
  baseSummary.selectedSiteLines = [...new Set(selected.map((s) => s.line))].sort((a, b) => a - b);
  baseSummary.selectedSiteCount = selected.length;
  if (selected.length < group.minSites || selected.length === 0) {
    return failFast(`选中位点数 ${selected.length} 低于下界 ${group.minSites}`);
  }
  // 每个文件行只属于一个函数；用 --lines 传精确函数行集合，再用 scan 多重集等式证明无越界选中。
  const linesArg = baseSummary.selectedSiteLines.join(",");
  const sliceScan = runSpawn(
    mutatorBin,
    ["--scan", "--no-coverage", "--root", cwd, "--lines", linesArg, group.file],
    { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: scrubbedEnv({ ...process.env }) },
  );
  writeFileSync(join(logDir, `group-${group.id}-slice-scan.log`), sliceScan.stdout || "");
  if (sliceScan.status !== 0) return failFast(`切片 --scan 退出码 ${sliceScan.status}`);
  const sliceSites = parseFunctionScan(sliceScan.stdout || "");
  if (!sameSiteMultiset(selected, sliceSites)) {
    return failFast(
      `--lines 切片 scan 多重集(${sliceSites.length})与目标函数筛选(${selected.length})不一致`,
    );
  }

  const covFull = runCoverageCheck(group, selected, logDir, runSpawn, cwd);
  baseSummary.coveragePass = covFull.pass;
  baseSummary.coveredSelectedSites = covFull.coveredSelected;
  baseSummary.uncoveredSelectedSites = covFull.uncovered;
  baseSummary.functionHits = covFull.functionHits;
  baseSummary.baselinePass = baselinePass;
  if (covFull.error || covFull.pass !== baselinePass) {
    return failFast(
      `覆盖基线不一致或失败：${covFull.error || `covPass=${covFull.pass} baseline=${baselinePass}`}`,
    );
  }
  if (covFull.uncovered.length > 0) {
    return failFast(
      `选中位点真实未覆盖 ${covFull.uncovered.length} 个：${JSON.stringify(covFull.uncovered.slice(0, 10))}`,
    );
  }
  const zeroHitFns = group.targetFunctions.filter((fn) => (covFull.functionHits[fn] ?? 0) <= 0);
  if (zeroHitFns.length > 0) {
    return failFast(`目标函数未被所选测试执行（FNDA=0）：${zeroHitFns.join(", ")}`);
  }
  out(
    `闸 1/2 通过：基线 pass=${baselinePass}，LCOV 选中位点覆盖 ${covFull.coveredSelected}/${selected.length}，目标函数 FNDA 全 >0；切片 scan=${selected.length}（整文件 scan ${baseSummary.wholeFileScanSites}）`,
  );

  // 闸 3：干净 .metrics 下整切片实跑（经超时感知包装器）
  const mutLog = join(logDir, `group-${group.id}-run.log`);
  let runRes: ReturnType<typeof spawnSync> | undefined;
  withCleanMetrics(cwd, () => {
    runRes = runSpawn(
      mutatorBin,
      [
        "--no-coverage",
        "--mutate-all",
        "--timeout-factor",
        "50",
        "--max-workers",
        "6",
        "--root",
        cwd,
        "--lines",
        linesArg,
        group.file,
        "--test-command",
        testCommandFor(group, join(logDir, `group-${group.id}-wrapper.jsonl`)),
      ],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 45 * 60 * 1000,
        killSignal: "SIGKILL",
        env: scrubbedEnv({ ...process.env, TMPDIR: getDarwinTmp() }),
      },
    );
  });
  const r = runRes!;
  writeFileSync(mutLog, `${r.stdout || ""}\n--- STDERR ---\n${r.stderr || ""}`);
  let parsed: T0RunParsed;
  try {
    parsed = parseT0RunOutput(`${r.stdout || ""}\n${r.stderr || ""}`);
  } catch (e) {
    return {
      ...baseSummary,
      mutatorExitCode: r.status,
      problems: [`run 输出解析失败：${(e as Error).message}`],
    };
  }
  const wrapperLogPath = join(logDir, `group-${group.id}-wrapper.jsonl`);
  const wrapper = auditWrapperLog(readFileSync(wrapperLogPath, "utf8"), {
    expectFirstBaseline: true,
    minPass: group.minPass,
  });
  const verdict = evaluateT0MutationRun({
    exitCode: r.status,
    parsed,
    expectedSites: selected.length,
    equivalent: group.equivalent,
    readFileText: (f) => readFileSync(f, "utf8"),
    wrapper,
  });
  const timeout =
    parsed.timeoutLines + wrapper.selfTimeouts + wrapper.testTimeouts + wrapper.unterminated;
  baseSummary.wholeFileSitesColumn = parsed.totalRowSites;
  baseSummary.countedSites = verdict.countedSites;
  baseSummary.killed = parsed.killedLines;
  baseSummary.survived = parsed.survivors.length;
  baseSummary.registeredEquivalentSurvivors = parsed.survivors.length - verdict.unregistered.length;
  baseSummary.unregisteredSurvivors = verdict.unregistered.length;
  baseSummary.unusedEquivalent = verdict.unusedEquivalent.length;
  baseSummary.timeout = timeout;
  baseSummary.uncovered = parsed.uncoveredLines + parsed.totalRowUncovered;
  baseSummary.wrapper = wrapper;
  baseSummary.mutatorExitCode = r.status;
  baseSummary.problems = verdict.problems;
  baseSummary.unregisteredDetail = verdict.unregistered;
  baseSummary.ok = verdict.ok;

  const ledger = `sites(counted)=${verdict.countedSites} = killed(${parsed.killedLines}) + survived(${parsed.survivors.length}) [scan=${selected.length}, TotalSitesColumn=${parsed.totalRowSites}] / 未登记幸存=${verdict.unregistered.length} / 白名单命中=${parsed.survivors.length - verdict.unregistered.length} / timeout=${timeout} / uncovered=${baseSummary.uncovered}`;
  out(
    `${verdict.ok ? "✅" : "❌"} [${group.id}] ${ledger}；mutator 原始 exit=${r.status}，门禁组判定=${verdict.ok ? 0 : 1}`,
  );
  for (const p of verdict.problems) err(`  判红：${p}`);
  return baseSummary;
}

export interface EquivalentProofRecord {
  file: string;
  line: number;
  mutation: string;
  needle: string;
  exitCode: number | null;
  pass: number;
  fail: number;
  durationMs: number;
  sibling?: { needle: string; exitCode: number | null; pass: number; fail: number };
  ok: boolean;
}

/** 在独立临时副本中对每条等价项做字节精确替换并真跑测试，证明不是 0 跑/漏跑/兄弟位点混淆。 */
export function runByteExactEquivalenceProofs(
  groups: readonly T0MutationGroup[],
  deps: { cwd?: string; runSpawn?: typeof spawnSync } = {},
): { ok: boolean; records: EquivalentProofRecord[]; error?: string } {
  const cwd = deps.cwd || process.cwd();
  const runSpawn = deps.runSpawn || spawnSync;
  const records: EquivalentProofRecord[] = [];
  for (const group of groups) {
    const tmp = mkdtempSync(join(tmpdir(), "t0-byte-proof-"));
    try {
      for (const entry of ["package.json", "tsconfig.json"]) {
        if (existsSync(join(cwd, entry))) cpSync(join(cwd, entry), join(tmp, entry));
      }
      for (const dir of ["scripts", "test", "src", "prompts"]) {
        if (existsSync(join(cwd, dir))) cpSync(join(cwd, dir), join(tmp, dir), { recursive: true });
      }
      if (existsSync(join(cwd, "node_modules"))) {
        symlinkSync(join(cwd, "node_modules"), join(tmp, "node_modules"), "dir");
      }
      const targetPath = join(tmp, group.file);
      const original = readFileSync(targetPath, "utf8");
      const runTests = () => {
        const start = Date.now();
        const r = runSpawn(process.execPath, ["scripts/test.ts", ...group.testFiles], {
          cwd: tmp,
          encoding: "utf8",
          timeout: 90_000,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024 * 1024,
          env: scrubbedEnv({ ...process.env, TMPDIR: getDarwinTmp() }),
        });
        const combined = `${r.stdout || ""}\n${r.stderr || ""}`;
        return {
          status: r.status,
          pass: passedCount(combined) ?? 0,
          fail: summaryCount(combined, "fail"),
          durationMs: Date.now() - start,
        };
      };

      // 该临时副本先验基线（未改动源码）pass 数
      writeFileSync(targetPath, original);
      const base = runTests();
      if (base.status !== 0 || base.pass < group.minPass) {
        return {
          ok: false,
          records,
          error: `${group.id} 字节证明临时副本基线失败：${JSON.stringify(base)}`,
        };
      }

      const applyNeedle = (lineNo: number, needle: string, mut: string) => {
        const lines = original.split("\n");
        const line = lines[lineNo - 1]!;
        if (line.split(needle).length - 1 !== 1)
          throw new Error(`needle 不唯一：${lineNo} ${needle}`);
        const { from, to } = mutationParts(mut);
        const posInNeedle = needle.indexOf(from);
        if (posInNeedle < 0) throw new Error(`needle 不含 from：${needle} ${from}`);
        const start = line.indexOf(needle) + posInNeedle;
        lines[lineNo - 1] = line.slice(0, start) + to + line.slice(start + from.length);
        writeFileSync(targetPath, lines.join("\n"));
      };

      for (const eq of group.equivalent) {
        const lineNo = resolveAnchorLine(original, eq.anchor);
        if (lineNo === undefined) throw new Error("等价锚点无法唯一解析: " + eq.mutation);
        applyNeedle(lineNo, eq.needle, eq.mutation);
        const main = runTests();
        writeFileSync(targetPath, original);
        let sibling: EquivalentProofRecord["sibling"];
        let siblingOk = true;
        if (eq.siblingNeedle) {
          applyNeedle(lineNo, eq.siblingNeedle, eq.mutation);
          const sib = runTests();
          writeFileSync(targetPath, original);
          sibling = {
            needle: eq.siblingNeedle,
            exitCode: sib.status,
            pass: sib.pass,
            fail: sib.fail,
          };
          siblingOk = sib.status !== 0 && sib.fail > 0 && sib.pass < base.pass;
        }
        const ok = main.status === 0 && main.pass === base.pass && main.fail === 0 && siblingOk;
        records.push({
          file: eq.file,
          line: lineNo,
          mutation: eq.mutation,
          needle: eq.needle,
          exitCode: main.status,
          pass: main.pass,
          fail: main.fail,
          durationMs: main.durationMs,
          ...(sibling ? { sibling } : {}),
          ok,
        });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return { ok: records.every((r) => r.ok) && records.length > 0, records };
}

export function runT0MutationGate(argv: string[], deps: T0GateDeps = {}): number {
  const out = deps.out || ((s: string) => console.log(s));
  const err = deps.err || ((s: string) => console.error(s));
  const runSpawn = deps.spawn || spawnSync;
  const allGroups = deps.groups || T0_MUTATION_GROUPS;
  const cwd = deps.cwd || process.cwd();

  let onlyGroup: string | undefined;
  let logDir: string | undefined;
  let mode: "gate" | "self-check-only" | "prove-equivalents" = "gate";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === "--group" && next && allGroups.some((g) => g.id === next)) {
      onlyGroup = next;
      i++;
    } else if (a === "--log-dir" && next) {
      logDir = resolve(next);
      i++;
    } else if (a === "--self-check-only") {
      mode = "self-check-only";
    } else if (a === "--prove-equivalents") {
      mode = "prove-equivalents";
    } else {
      err(`t0-mutation-gate: 不认识的参数：${argv.slice(i).join(" ")}`);
      return 2;
    }
  }

  const groups = allGroups.filter((g) => onlyGroup === undefined || g.id === onlyGroup);
  const finalLogDir = logDir || mkdtempSync(join(tmpdir(), "t0-mutation-gate-"));
  mkdirSync(finalLogDir, { recursive: true });
  out(`日志目录：${finalLogDir}`);

  if (mode === "self-check-only") {
    const sc = runT0SelfCheck({ cwd, spawn: runSpawn });
    const summary = { ok: sc.ok, problems: sc.problems, dir: sc.dir };
    writeFileSync(join(finalLogDir, "self-check.json"), JSON.stringify(summary, null, 2) + "\n");
    out(`门禁自检：${sc.ok ? "通过" : "失败"} ${JSON.stringify(summary)}`);
    for (const p of sc.problems) err(p);
    return sc.ok ? 0 : 1;
  }

  const pathEnv = deps.pathEnv !== undefined ? deps.pathEnv : process.env.PATH || "";
  const homeDir = deps.homeDir !== undefined ? deps.homeDir : homedir();
  const checkExec = (p: string): boolean => {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const mutatorBin = findMutatorExecutable(pathEnv, homeDir, checkExec);
  if (!mutatorBin) {
    err("t0-mutation-gate: 找不到 mutator 可执行文件");
    return 1;
  }

  if (mode === "prove-equivalents") {
    const proof = runByteExactEquivalenceProofs(groups, { cwd, runSpawn });
    writeFileSync(
      join(finalLogDir, "equivalence-proof.json"),
      JSON.stringify({ ok: proof.ok, error: proof.error, records: proof.records }, null, 2) + "\n",
    );
    out(
      `字节精确定位等价证明：${proof.records.filter((r) => r.ok).length}/${proof.records.length} 通过（ok=${proof.ok}）`,
    );
    for (const badRecord of proof.records.filter((item) => !item.ok)) {
      err(
        `等价实证失败：${badRecord.file}:${badRecord.line} ${badRecord.mutation} ${JSON.stringify(badRecord)}`,
      );
    }
    if (proof.error) err(proof.error);
    return proof.ok ? 0 : 1;
  }

  // 门禁模式默认先跑真机自检（超时 vs 普通断言失败 + 超时伪装 KILLED 判红）。
  const selfCheck = runT0SelfCheck({ cwd, spawn: runSpawn });
  writeFileSync(join(finalLogDir, "self-check.json"), JSON.stringify(selfCheck, null, 2) + "\n");
  if (!selfCheck.ok) {
    for (const p of selfCheck.problems) err(`自检判红：${p}`);
    return 1;
  }
  out(
    "闸 0 通过：真机失败语义自检（pass / assertion fail / test timeout / 超时伪装 KILLED）全符合",
  );

  const summaries: GroupRunSummary[] = [];
  for (const g of groups) {
    summaries.push(runOneGroup(g, { cwd, logDir: finalLogDir, mutatorBin, runSpawn, out, err }));
  }
  const ok =
    summaries.every((s) => s.ok) && summaries.length === groups.length && groups.length > 0;
  const summaryFile = join(finalLogDir, "t0-mutation-summary.json");
  writeFileSync(
    summaryFile,
    JSON.stringify(
      {
        ok,
        cwd,
        groups: summaries,
        totals: {
          selectedSites: summaries.reduce((n, s) => n + s.selectedSiteCount, 0),
          countedSites: summaries.reduce((n, s) => n + s.countedSites, 0),
          killed: summaries.reduce((n, s) => n + s.killed, 0),
          survived: summaries.reduce((n, s) => n + s.survived, 0),
          unregisteredSurvivors: summaries.reduce((n, s) => n + s.unregisteredSurvivors, 0),
          timeout: summaries.reduce((n, s) => n + s.timeout, 0),
          uncovered: summaries.reduce((n, s) => n + s.uncovered, 0),
        },
      },
      null,
      2,
    ) + "\n",
  );
  out(`T0 总判定：${ok ? "PASS" : "FAIL"}（汇总 ${summaryFile}）`);
  return ok ? 0 : 1;
}

if (isDirectInvocation(process.argv[1], SELF_PATH)) {
  process.exitCode = runT0MutationGate(process.argv.slice(2));
}
