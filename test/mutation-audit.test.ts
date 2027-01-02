import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { T0RunParsed } from "../scripts/mutation-analysis.ts";
import {
  buildMutatorArgs,
  buildWrapperTestCommand,
  evaluateAuditedRun,
  runAuditedMutator,
} from "../scripts/mutation-audit.ts";
import type { WrapperAudit } from "../scripts/test-wrapper.ts";

function baseParsed(over: Partial<T0RunParsed> = {}): T0RunParsed {
  return {
    totalRowKilled: 2,
    totalRowSurvived: 0,
    totalRowUncovered: 0,
    totalRowSites: 2,
    killedLines: 2,
    survivors: [],
    timeoutLines: 0,
    uncoveredLines: 0,
    ...over,
  };
}

function baseWrapper(over: Partial<WrapperAudit> = {}): WrapperAudit {
  return {
    starts: 3,
    ends: 3,
    unterminated: 0,
    selfTimeouts: 0,
    testTimeouts: 0,
    baselineOk: true,
    firstPass: 5,
    firstFail: 0,
    ...over,
  };
}

test("buildWrapperTestCommand：单引号包裹与转义、process.execPath、绝对 wrapperLog、默认与自定义超时", () => {
  const cmd = buildWrapperTestCommand(
    ["test/a.test.ts", "test/it's.test.ts"],
    "/tmp/x/wrapper.jsonl",
  );
  assert.ok(cmd.startsWith(`'${process.execPath}' `));
  assert.ok(cmd.includes(`'${join(process.cwd(), "scripts", "test-wrapper.ts")}'`));
  assert.ok(cmd.includes("--log '/tmp/x/wrapper.jsonl'"));
  assert.ok(cmd.includes("--timeout-ms 30000 --test-timeout-ms 20000 -- "));
  assert.ok(cmd.endsWith("'test/a.test.ts' 'test/it'\\''s.test.ts'"));

  const custom = buildWrapperTestCommand(["test/a.test.ts"], join(process.cwd(), "rel.jsonl"), {
    wrapperTimeoutMs: 45000,
    testTimeoutMs: 30000,
  });
  assert.ok(custom.includes("--timeout-ms 45000 --test-timeout-ms 30000"));
  assert.ok(custom.includes(`--log '${join(process.cwd(), "rel.jsonl")}'`));
});

test("buildMutatorArgs：固定 --no-coverage --mutate-all、预算、可选 --lines、target 与 --test-command", () => {
  const a = buildMutatorArgs({
    target: "src/x.ts",
    tests: ["t"],
    testCommand: "CMD",
    timeoutFactor: 4,
    maxWorkers: 2,
  });
  assert.deepEqual(a, [
    "--no-coverage",
    "--mutate-all",
    "--timeout-factor",
    "4",
    "--max-workers",
    "2",
    "src/x.ts",
    "--test-command",
    "CMD",
  ]);
  const withLines = buildMutatorArgs({
    target: "src/x.ts",
    tests: ["t"],
    lines: "3,7",
    testCommand: "CMD",
    timeoutFactor: 6,
    maxWorkers: 4,
  });
  assert.deepEqual(withLines.slice(4, 7), ["--max-workers", "4", "--lines"]);
  assert.deepEqual(withLines.slice(7, 10), ["3,7", "src/x.ts", "--test-command"]);
  assert.ok(!a.includes("--lines"));
});

interface ScenarioSpec {
  sites: number;
  k?: number;
  s?: number;
  t?: number;
  u?: number;
  exitCode?: number;
  signal?: string;
  starts?: number;
  ends?: number;
  selfTimeouts?: number;
  testTimeouts?: number;
  unterminated?: number;
  baselineOk?: boolean;
  totalRowKilled?: number;
  totalRowSurvived?: number;
  totalRowUncovered?: number;
}

function scenario(s: ScenarioSpec): Parameters<typeof evaluateAuditedRun>[0] {
  const k = s.k ?? s.sites;
  const sv = s.s ?? 0;
  const t = s.t ?? 0;
  const u = s.u ?? 0;
  return {
    exitCode: s.exitCode ?? (sv > 0 ? 3 : 0),
    signal: s.signal ?? null,
    parsed: baseParsed({
      killedLines: k,
      survivors: Array.from({ length: sv }, (_, i) => ({
        file: "src/x.ts",
        line: i + 1,
        mutation: "m",
      })),
      timeoutLines: t,
      uncoveredLines: u,
      totalRowKilled: s.totalRowKilled ?? k,
      totalRowSurvived: s.totalRowSurvived ?? sv,
      totalRowUncovered: s.totalRowUncovered ?? u,
    }),
    wrapper: baseWrapper({
      starts: s.starts ?? s.sites + 1,
      ends: s.ends ?? s.sites + 1,
      selfTimeouts: s.selfTimeouts ?? 0,
      testTimeouts: s.testTimeouts ?? 0,
      unterminated: s.unterminated ?? 0,
      baselineOk: s.baselineOk ?? true,
    }),
    expectedSites: s.sites,
  };
}

function timeoutProblem(t: number, selfT: number, testT: number): string {
  return `存在超时测试运行：mutator TIMEOUT=${t} 包装器自超时=${selfT} node testTimeout=${testT}`;
}

test("evaluateAuditedRun 精确对账：全杀/幸存/最小位点合法输入返回 ok=true", () => {
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 2 })), { ok: true, problems: [] });
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 1 })), { ok: true, problems: [] });
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 3, k: 2, s: 1 })), {
    ok: true,
    problems: [],
  });
});

test("evaluateAuditedRun 规则 1：退出码与 signal 判红不串其它规则", () => {
  for (const [input, want] of [
    [scenario({ sites: 2, exitCode: 1 }), ["mutator 退出码 1 非法（只允许 0 或 3）"]],
    [scenario({ sites: 2, exitCode: 2 }), ["mutator 退出码 2 非法（只允许 0 或 3）"]],
    [
      scenario({ sites: 2, exitCode: 3, s: 0, k: 2 }),
      ["mutator 退出码 3 与幸存数 0 不一致（幸存>0 须退 3，全杀须退 0）"],
    ],
    [
      scenario({ sites: 2, k: 1, s: 1, exitCode: 0 }),
      ["mutator 退出码 0 与幸存数 1 不一致（幸存>0 须退 3，全杀须退 0）"],
    ],
  ] as const) {
    const r = evaluateAuditedRun(input);
    assert.equal(r.ok, false);
    assert.deepEqual(r.problems, want);
  }
  const sig = evaluateAuditedRun(scenario({ sites: 2, signal: "SIGKILL" }));
  assert.equal(sig.problems.length, 1);
  assert.ok(sig.problems[0]!.includes("被信号 SIGKILL 终止"));
});

test("evaluateAuditedRun 规则 2：边界/组合算子/算术与文案精确锁定", () => {
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 0, k: 0 })), {
    ok: false,
    problems: ["位点账不平：killed(0) + survived(0) + timeout(0) = 0，预期位点 0"],
  });
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 3, k: 2 })).problems, [
    "位点账不平：killed(2) + survived(0) + timeout(0) = 2，预期位点 3",
  ]);
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 4, k: 2, s: 1 })).problems, [
    "位点账不平：killed(2) + survived(1) + timeout(0) = 3，预期位点 4",
  ]);
  // 位点计数含 timeout 项：counted 与 timeout 规则双重覆盖，断言唯一精确文案防相互掩蔽。
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 3, k: 2, t: 1 })).problems, [
    timeoutProblem(1, 0, 0),
  ]);
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 1, totalRowKilled: 2 })).problems, [
    "Total 行与明细不符：Total(K=2,S=0) vs 明细(K=1,S=0)",
  ]);
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 1, totalRowSurvived: 1 })).problems, [
    "Total 行与明细不符：Total(K=1,S=1) vs 明细(K=1,S=0)",
  ]);
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 1, u: 1 })).problems, [
    "存在未覆盖位点：明细 1，Total 1",
  ]);
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 1, totalRowUncovered: 1 })).problems, [
    "存在未覆盖位点：明细 0，Total 1",
  ]);
});

test("evaluateAuditedRun 规则 3：全部 7 个真超时组合精确判红；回执缺失在账平时放行", () => {
  const flags = ["t", "selfTimeouts", "testTimeouts"] as const;
  for (let mask = 1; mask < 8; mask++) {
    const spec: ScenarioSpec = { sites: 2 };
    for (let bit = 0; bit < 3; bit++) {
      if ((mask & (1 << bit)) !== 0) {
        const f = flags[bit]!;
        if (f === "t") spec.t = 1;
        else spec[f] = 1;
      }
    }
    if (spec.t !== undefined) spec.k = 2 - spec.t;
    const r = evaluateAuditedRun(scenario(spec));
    const want = timeoutProblem(spec.t ?? 0, spec.selfTimeouts ?? 0, spec.testTimeouts ?? 0);
    assert.equal(r.ok, false, `组合 mask=${mask} 应判红`);
    assert.deepEqual(r.problems, [want], `组合 mask=${mask} 应只报超时项精确一条`);
  }
  // 回执缺失（SIGKILL 丢 end）在账平时放行；ends 多于 starts 是假回执 ⇒ 红
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 2, unterminated: 1 })), {
    ok: true,
    problems: [],
  });
  assert.equal(evaluateAuditedRun(scenario({ sites: 2, ends: 4 })).ok, false);
});

test("evaluateAuditedRun 规则 4/5：启动次数必须精确、回执不许多于启动，基线必须绿", () => {
  for (const [starts, ends, problems] of [
    [1, 1, ["包装器启动次数不符：starts=1，预期 5（1 次基线 + 4 位点）"]],
    [5, 6, ["包装器回执多于启动：starts=5 ends=6"]],
    [
      2,
      6,
      [
        "包装器启动次数不符：starts=2，预期 5（1 次基线 + 4 位点）",
        "包装器回执多于启动：starts=2 ends=6",
      ],
    ],
  ] as const) {
    const r = evaluateAuditedRun(scenario({ sites: 4, starts, ends }));
    assert.equal(r.ok, false);
    assert.deepEqual(r.problems, problems);
  }
  assert.deepEqual(evaluateAuditedRun(scenario({ sites: 2, baselineOk: false })), {
    ok: false,
    problems: ["基线运行不通过：baselineOk=false（首次 pass=5 fail=0）"],
  });
});

test("runAuditedMutator：假 spawn 全杀时对账通过并清理 logDir；超时伪装 KILLED 时判红并保留 logDir", () => {
  const parent = mkdtempSync(join(tmpdir(), "pd-audit-unit-"));
  const dirsToClean: string[] = [parent];
  try {
    const okStdout = "Total 2 0 0 2 0.5s\nKILLED src/x.ts:1 1 -> 0\nKILLED src/x.ts:2 2 -> 3\n";
    const makeFakeSpawn =
      (mode: "ok" | "self-timeout") => (_cmd: string, args: readonly string[]) => {
        const tcIdx = args.indexOf("--test-command");
        const testCmd = String(args[tcIdx + 1]);
        const logPath = /--log '([^']+)'/.exec(testCmd)![1]!;
        mkdirSync(join(logPath, ".."), { recursive: true });
        const lines: string[] = [];
        for (let i = 0; i < 3; i++) {
          lines.push(JSON.stringify({ type: "start", id: `r${i}`, startedAt: i + 1 }));
          lines.push(
            JSON.stringify({
              type: "end",
              id: `r${i}`,
              status: mode === "self-timeout" && i === 1 ? 1 : 0,
              pass: mode === "self-timeout" && i === 1 ? 3 : 5,
              fail: mode === "self-timeout" && i === 1 ? 2 : 0,
              selfTimedOut: mode === "self-timeout" && i === 1,
              testTimeout: false,
            }),
          );
        }
        writeFileSync(logPath, lines.join("\n") + "\n");
        return { status: 0, signal: null, stdout: okStdout, stderr: "" };
      };

    const opts = {
      target: "src/x.ts",
      tests: ["test/x.test.ts"],
      expectedSites: 2,
      plan: { timeoutFactor: 4, maxWorkers: 2, maxMinutes: 5 },
      mutatorBin: "/fake/mutator",
      env: { TMPDIR: parent, PD_SEATBELT_ACTIVE: "1" },
      tmpParent: parent,
    };

    const okRes = runAuditedMutator(opts, { spawn: makeFakeSpawn("ok") });
    assert.deepEqual([okRes.ok, okRes.survived, okRes.problems], [true, 0, []]);
    assert.match(okRes.detail, /sites=2 killed=2 survived=0/);
    assert.ok(!("logDir" in okRes) || okRes.logDir === undefined);

    const badRes = runAuditedMutator(opts, { spawn: makeFakeSpawn("self-timeout") });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.logDir !== undefined && existsSync(badRes.logDir));
    assert.ok(badRes.problems.some((p) => p.includes("存在超时测试运行")));
    if (badRes.logDir) dirsToClean.push(badRes.logDir);

    const throwRes = runAuditedMutator(opts, {
      spawn: () => {
        throw new Error("boom-spawn");
      },
    });
    assert.equal(throwRes.ok, false);
    assert.ok(throwRes.problems.some((p) => p.includes("boom-spawn")));
    if (throwRes.logDir) dirsToClean.push(throwRes.logDir);
  } finally {
    for (const d of dirsToClean) rmSync(d, { recursive: true, force: true });
  }
});

test("判定单源契约：窄审计入口与共享核心 evaluateMutationCore 结果逐项一致", async () => {
  const { evaluateMutationCore } = await import("../scripts/mutation-analysis.ts");
  const samples = [
    scenario({ sites: 2 }),
    scenario({ sites: 1, exitCode: 1 }),
    scenario({ sites: 2, signal: "SIGKILL" }),
    scenario({ sites: 3, k: 2 }),
    scenario({ sites: 2, t: 1, k: 1 }),
    scenario({ sites: 2, ends: 4 }),
    scenario({ sites: 2, baselineOk: false }),
  ];
  for (const input of samples) {
    assert.deepEqual(evaluateAuditedRun(input), evaluateMutationCore(input));
  }
});
