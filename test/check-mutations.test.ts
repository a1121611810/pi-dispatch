// scripts/check-mutations.ts 的纯函数单测与反假绿闸自证（不真跑 mutator 全量）。
// 夹具 test/fixtures/mutator-sample.txt 来自一次真实 mutator 小样本运行（去掉绝对路径的 Wrote 行）。
import assert from "node:assert/strict";
import type { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  EQUIVALENT_MUTANTS,
  GROUP_A,
  GROUP_B,
  GROUP_C,
  GROUP_D,
  MUTATION_GROUPS,
  checkScanMinimums,
  evaluateMutationRun,
  parseMutatorOutput,
  parseScanCounts,
  findMutatorExecutable,
  runCheckMutations,
  type MutatorStats,
} from "../scripts/check-mutations.ts";
import { TMP_LEFTOVER_PREFIXES } from "../scripts/test.ts";

const root = new URL("../", import.meta.url);
const sampleText = readFileSync(new URL("test/fixtures/mutator-sample.txt", root), "utf8");

function baseStats(overrides: Partial<MutatorStats> = {}): MutatorStats {
  return {
    sites: 10,
    killed: 9,
    survived: 1,
    uncovered: 0,
    timeout: 0,
    survivors: [{ file: "src/bin/x.ts", line: 12, mutation: "=== -> !==" }],
    ...overrides,
  };
}

test("check-mutations 解析器：真实 mutator 样本校准（31 杀 2 幸存 33 位点），明细逐条还原", () => {
  const stats = parseMutatorOutput(sampleText);
  assert.equal(stats.sites, 33);
  assert.equal(stats.killed, 31);
  assert.equal(stats.survived, 2);
  assert.equal(stats.uncovered, 0);
  assert.equal(stats.timeout, 0);
  assert.equal(stats.survivors.length, 2);
  assert.deepEqual(stats.survivors, [
    { file: "src/bin/discover-session.ts", line: 55, mutation: "?? -> ||" },
    { file: "src/bin/discover-session.ts", line: 151, mutation: "=== -> !==" },
  ]);

  // 带 delete !（无 ->）与 TIMEOUT 标签的合成输出
  const synthetic = [
    "KILLED    src/bin/x.ts:56 delete !",
    "TIMEOUT   src/bin/x.ts:57 true -> false",
    "SURVIVED  src/bin/x.ts:58 < -> <=",
    "Function Namespace Killed Survived Uncovered Sites Score",
    "--------------------------------------------------------------------------------------",
    "Total   1  1  0  3  50.0%",
  ].join("\n");
  // timeoutLines=1 时 killedLines=1 与 Total killed 1 一致，survivors 1 与 Total survived 1 一致
  const s = parseMutatorOutput(synthetic);
  assert.equal(s.timeout, 1);
  assert.equal(s.survivors[0]?.mutation, "< -> <=");
  const trailing = "SURVIVED  src/x.ts:58 === -> !==   \nTotal   0  1  0  1  0.0%";
  assert.equal(parseMutatorOutput(trailing).survivors[0]?.mutation, "=== -> !==");
  const skippedText = [
    "KILLED    src/a.ts:1 === -> !==",
    "Skipped src/b.ts:2 ...",
    "Skipping src/c.ts:3 ...",
    "Total   1  0  2  3  100.0%",
  ].join("\n");
  assert.equal(
    parseMutatorOutput(skippedText).uncovered,
    4,
    "Skipped/Skipping 行计入 uncovered 使账不平被拦",
  );
});

test("check-mutations 解析器反假绿：缺 Total、多 Total、明细与统计不一致一律抛错而非默认 0 幸存", () => {
  assert.throws(() => parseMutatorOutput("mutator ran and nothing printed"), /Total/);
  assert.throws(() => parseMutatorOutput(`${sampleText}\nTotal 31 2 0 33 93.9%`), /恰好 1 条/);
  const missingOneSurvived = ["KILLED    src/a.ts:1 === -> !==", "Total   1  1  0  2  50.0%"].join(
    "\n",
  );
  assert.throws(() => parseMutatorOutput(missingOneSurvived), /SURVIVED/);
  const missingKilled = ["SURVIVED  src/a.ts:1 === -> !==", "Total   2  1  0  3  50.0%"].join("\n");
  assert.throws(() => parseMutatorOutput(missingKilled), /KILLED/);
});

test("check-mutations 位点闸：--scan 计数含 * 变更标记行、与 Scan 头交叉核对、0 位点判红", () => {
  const scanOut = [
    "Scan: 3 mutation sites in src/a.ts",
    "  src/a.ts:10 === -> !==  [defn/f]",
    "* src/a.ts:11 delete !  [defn/f]",
    "  src/a.ts:12 ?? -> ||  [defn/g]",
    "Scan: 1 mutation sites in src/b.ts",
    "  src/b.ts:5 0 -> 1  [defn/h]",
  ].join("\n");
  assert.deepEqual(parseScanCounts(scanOut), { "src/a.ts": 3, "src/b.ts": 1 });
  assert.deepEqual(
    parseScanCounts("Scan: 0 mutation sites in src/empty.ts\n"),
    {},
    "0 位点头不抛错且计数 0",
  );
  // 头 3 行实际只列 1 行：必须抛错，不能按 1 或 0 混过去
  assert.throws(
    () =>
      parseScanCounts("Scan: 3 mutation sites in src/a.ts\n  src/a.ts:10 === -> !==  [defn/f]\n"),
    /不一致/,
  );

  assert.deepEqual(checkScanMinimums({ "src/a.ts": 3 }, { "src/a.ts": 2 }), []);
  assert.deepEqual(
    checkScanMinimums({ "src/a.ts": 3 }, { "src/a.ts": 3 }),
    [],
    "位点数恰好等于下界时放行",
  );
  assert.deepEqual(
    checkScanMinimums({ "src/a.ts": 1 }, { "src/a.ts": 0 }),
    [],
    "n=1 且下界 0 时不误报 0 位点",
  );
  assert.equal(
    checkScanMinimums({}, { "src/missing.ts": 0 }).length,
    1,
    "缺失 key 且下界 0 也报 0 位点",
  );
  const zeroProblems = checkScanMinimums({ "src/a.ts": 0 }, { "src/a.ts": 0, "src/b.ts": 2 });
  assert.equal(zeroProblems.length, 2, "一个 0 位点、一个缺失文件都要报问题");
  assert.ok(zeroProblems.some((p) => p.includes("0")));
  const lowProblems = checkScanMinimums({ "src/a.ts": 5 }, { "src/a.ts": 10 });
  assert.equal(lowProblems.length, 1);
  assert.ok(lowProblems[0]!.includes("低于下界"));
});

test("check-mutations 幸存白名单闸：未登记幸存数大于 0 判红，匹配 file+片段才豁免", () => {
  const inputBase = {
    scanSitesByFile: { "src/bin/x.ts": 10 },
    expectedSites: 10,
    exitCode: 3,
  };
  const unreg = evaluateMutationRun({
    ...inputBase,
    stats: baseStats(),
    equivalent: EQUIVALENT_MUTANTS,
  });
  assert.equal(unreg.ok, false, "unregistered 未登记幸存必须判红");
  assert.equal(unreg.unregistered.length, 1, "unregistered 数量应为 1");
  assert.ok(unreg.problems.some((p) => p.includes("未登记非等价幸存")));

  const wrongMatch = evaluateMutationRun({
    ...inputBase,
    stats: baseStats(),
    equivalent: [{ file: "src/bin/x.ts", match: "+ -> -" }],
  });
  assert.equal(wrongMatch.unregistered.length, 1, "白名单 match 片段不匹配不得豁免");

  // file 不同不豁免
  const wrongFile = evaluateMutationRun({
    ...inputBase,
    stats: baseStats(),
    equivalent: [{ file: "src/bin/other.ts", match: "=== -> !==" }],
  });
  assert.equal(wrongFile.unregistered.length, 1, "白名单 file 不匹配不得豁免");

  // 匹配 file + 稳定片段时放行（且退出码 0/3 均可）
  const registered = evaluateMutationRun({
    ...inputBase,
    exitCode: 0,
    stats: baseStats(),
    equivalent: [{ file: "src/bin/x.ts", match: "=== ->" }],
  });
  assert.equal(registered.ok, true, registered.problems.join("; "));
  assert.equal(registered.unregistered.length, 0);
});

test("check-mutations 账平与位点闸：0 位点、账不平、超时非 0、非法退出码一律判红", () => {
  // timeout 非 0 单独不满足（其余账平）
  const timeoutRun = evaluateMutationRun({
    stats: baseStats({ timeout: 1 }),
    scanSitesByFile: { "src/bin/x.ts": 10 },
    expectedSites: 10,
    exitCode: 0,
    equivalent: [{ file: "src/bin/x.ts", match: "=== -> !==" }],
  });
  assert.equal(timeoutRun.ok, false, "timeout 非 0 必须判红");

  // uncovered 非 0 单独判红（账平保持：8 + 1 + 1 === 10）
  const uncovRun = evaluateMutationRun({
    stats: baseStats({ killed: 8, uncovered: 1 }),
    scanSitesByFile: { "src/bin/x.ts": 10 },
    expectedSites: 10,
    exitCode: 0,
    equivalent: [{ file: "src/bin/x.ts", match: "=== -> !==" }],
  });
  assert.equal(uncovRun.ok, false, "uncovered 非 0 必须判红");

  // 0 位点判红
  const zeroSites = evaluateMutationRun({
    stats: baseStats({ sites: 0, killed: 0, survived: 0, survivors: [] }),
    scanSitesByFile: { "src/bin/x.ts": 0 },
    expectedSites: 0,
    exitCode: 0,
    equivalent: [],
  });
  assert.equal(zeroSites.ok, false, "0 位点必须判红（堵 nothing to run 退 0）");

  // expectedSites 恰好为 1（下界边界）时正常放行
  const oneSite = evaluateMutationRun({
    stats: baseStats({ sites: 1, killed: 1, survived: 0, survivors: [] }),
    scanSitesByFile: { "src/bin/x.ts": 1 },
    expectedSites: 1,
    exitCode: 0,
    equivalent: [],
  });
  assert.equal(oneSite.ok, true, "expectedSites=1 且账平应放行");

  // 账不平：killed + survived != sites
  const unbalanced = evaluateMutationRun({
    stats: baseStats({ killed: 3, survived: 0, survivors: [] }),
    scanSitesByFile: { "src/bin/x.ts": 10 },
    expectedSites: 10,
    exitCode: 0,
    equivalent: [],
  });
  assert.equal(unbalanced.ok, false, "killed+survived+uncovered !== sites 账不平必须判红");
  assert.ok(unbalanced.problems.some((p) => p.includes("账不平")));

  // sites 与 scan 总数不一致（有跳过）
  const skippedSome = evaluateMutationRun({
    stats: baseStats({ sites: 9, killed: 9, survived: 0, survivors: [] }),
    scanSitesByFile: { "src/bin/x.ts": 10 },
    expectedSites: 10,
    exitCode: 0,
    equivalent: [],
  });
  assert.equal(skippedSome.ok, false, "执行位点与 scan 数不一致必须判红");

  // 退出码只接受 0 或 3
  for (const code of [1, 2, null]) {
    const r = evaluateMutationRun({
      stats: baseStats({ killed: 10, survived: 0, survivors: [] }),
      scanSitesByFile: { "src/bin/x.ts": 10 },
      expectedSites: 10,
      exitCode: code,
      equivalent: [],
    });
    assert.equal(r.ok, false, `退出码 ${code} 必须判红`);
  }
  const exitThreeAllKilled = evaluateMutationRun({
    stats: baseStats({ killed: 10, survived: 0, survivors: [] }),
    scanSitesByFile: { "src/bin/x.ts": 10 },
    expectedSites: 10,
    exitCode: 3,
    equivalent: [],
  });
  assert.equal(exitThreeAllKilled.ok, true, "全杀但 mutator 返回 3 的边界仍按账判定放行");
});

test("check-mutations 固定分组与卫生契约：A/B 文件与测试命令精确、测试文件存在、gitignore 与临时前缀", () => {
  assert.deepEqual(GROUP_A.files, [
    "src/bin/audit-runner.ts",
    "src/bin/discover-session.ts",
    "src/audit-extension.ts",
  ]);
  assert.equal(
    GROUP_A.testCommand,
    "node scripts/test.ts test/audit-runner.test.ts test/discover-session.test.ts test/audit-extension.test.ts test/session-audit-cli.test.ts",
  );
  assert.deepEqual(GROUP_B.files, [
    "src/bin/init.ts",
    "src/bin/mcp.ts",
    "scripts/check-mutations.ts",
  ]);
  assert.equal(
    GROUP_B.testCommand,
    "node scripts/test.ts test/init-cli.test.ts test/mcp-server.test.ts test/check-mutations.test.ts",
  );
  assert.equal(MUTATION_GROUPS.length, 4);
  assert.equal(GROUP_D.id, "d");
  assert.equal(GROUP_C.id, "c");
  for (const g of MUTATION_GROUPS) {
    assert.ok(g.minPass > 1);
    for (const t of g.testCommand.split(/\s+/).filter((x) => x.endsWith(".test.ts"))) {
      assert.ok(existsSync(fileURLToPath(new URL(t, root))), `组 ${g.id} 测试文件存在：${t}`);
    }
    for (const f of g.files) {
      assert.ok(g.minSites[f]! > 0, `MIN_SITES[${f}] > 0`);
    }
  }

  const gitignore = readFileSync(new URL(".gitignore", root), "utf8");
  assert.ok(
    gitignore.split("\n").some((l) => l.trim() === ".metrics/"),
    ".gitignore 含 .metrics/",
  );
  assert.ok(
    gitignore.split("\n").some((l) => l.trim() === "target/"),
    ".gitignore 含 target/",
  );
  assert.ok(
    TMP_LEFTOVER_PREFIXES.includes("dispatch-init-"),
    "TMP_LEFTOVER_PREFIXES 含 dispatch-init-",
  );
});

function buildRunText(total: number, killed: number, survivorLines: string[] = []): string {
  const lines: string[] = [];
  for (let i = 0; i < killed; i++) lines.push(`KILLED    src/bin/x.ts:${i + 1} a -> b`);
  lines.push(...survivorLines);
  lines.push(
    "Function Namespace Killed Survived Uncovered Sites Score",
    "--------------------------------------------------------------------------------------",
    `Total   ${killed}   ${survivorLines.length}   0   ${total}   99.0%`,
  );
  return lines.join("\n");
}

interface FakeScenario {
  failGateForGroup?: "a" | "b" | "c" | "d";
  baselineStatus?: number;
  baselinePass?: number | "missing";
  scanStatus?: number;
  zeroSiteFile?: string;
  runStatus?: number | null;
  runRawGarbage?: boolean;
  runUnregisteredSurvivor?: boolean;
  runMismatchParse?: boolean;
  missingTestFile?: string;
  mutatorOnPath?: boolean;
}

function makeFakeHarness(scenario: FakeScenario = {}) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const outs: string[] = [];
  const errs: string[] = [];
  const fakeSpawn = (cmd: string, args: readonly string[]) => {
    const argv = [...args];
    calls.push({ cmd, args: argv });
    const respond = (status: number | null, stdout: string, stderr = "") => ({
      status,
      stdout,
      stderr,
    });
    if (cmd === process.execPath && argv[0] === "scripts/test.ts") {
      const g = scenario.failGateForGroup ?? "all";
      const matched = MUTATION_GROUPS.find((group) =>
        group.testCommand
          .split(/\s+/)
          .filter((t) => t.endsWith(".test.ts"))
          .some((t) => argv.includes(t)),
      );
      const group =
        matched?.id ?? (argv.some((a) => a.includes("audit-runner.test.ts")) ? "a" : "b");
      const fail = g === group;
      const status = scenario.baselineStatus !== undefined && fail ? scenario.baselineStatus : 0;
      const passVal =
        fail && scenario.baselinePass === "missing"
          ? "no tap summary"
          : `# pass ${fail && typeof scenario.baselinePass === "number" ? scenario.baselinePass : 500}\n`;
      return respond(status, passVal, "baseline-diag-stderr");
    }
    if (argv.includes("--scan")) {
      const group = MUTATION_GROUPS.find((g) => g.files.some((f) => argv.includes(f))) ?? GROUP_A;
      const chunks: string[] = [];
      for (const f of group.files) {
        const n = scenario.zeroSiteFile === f ? 0 : group.minSites[f]! + 2;
        chunks.push(`Scan: ${n} mutation sites in ${f}`);
        for (let i = 0; i < n; i++) chunks.push(`  ${f}:1 a -> b  [defn/f]`);
      }
      const st = scenario.scanStatus !== undefined ? scenario.scanStatus : 0;
      return respond(st, chunks.join("\n") + "\n", st !== 0 ? "scan boom" : "");
    }
    if (argv.includes("--mutate-all")) {
      const group = MUTATION_GROUPS.find((g) => g.files.some((f) => argv.includes(f))) ?? GROUP_A;
      const total = group.files.reduce(
        (sum, f) => sum + (scenario.zeroSiteFile === f ? 0 : group.minSites[f]! + 2),
        0,
      );
      const target = scenario.failGateForGroup ?? "all";
      const fail = target === "all" || target === group.id;
      const st = scenario.runStatus !== undefined ? scenario.runStatus : 0;
      if (fail && scenario.runRawGarbage) return respond(st, "no total row here");
      if (fail && scenario.runMismatchParse)
        return respond(
          st,
          ["KILLED    src/a.ts:1 a -> b", `Total 1 1 0 ${total} 100.0%`].join("\n"),
        );
      if (fail && scenario.runUnregisteredSurvivor) {
        const surv = ["SURVIVED  src/bin/init.ts:99 === -> !=="];
        return respond(3, buildRunText(total, total - 1, surv));
      }
      return respond(st, buildRunText(total, total, []), "run-diag-stderr");
    }
    return respond(0, "");
  };

  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-cm-gate-"));
  const logDir = join(dir, "logs");
  mkdirSync(logDir, { recursive: true });
  const deps = {
    spawn: fakeSpawn as unknown as typeof spawnSync,
    exists: (p: string) => p !== scenario.missingTestFile,
    pathEnv: "/fake-mutator-bin",
    homeDir: join(dir, "fake-home"),
    logDir,
    out: (l: string) => outs.push(l),
    err: (l: string) => errs.push(l),
    isExecutable: (p: string) =>
      scenario.mutatorOnPath !== false && p === "/fake-mutator-bin/mutator",
  };
  return {
    dir,
    logDir,
    calls,
    outs,
    errs,
    deps,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("runCheckMutations 全绿路径与 --group a/b/c/d 过滤：fake spawn 驱动退出 0 且组选择精确", () => {
  for (const [args, expectedCalls] of [
    [[], 12],
    [["--group", "a"], 3],
    [["--group", "b"], 3],
    [["--group", "c"], 3],
    [["--group", "d"], 3],
  ] as const) {
    const h = makeFakeHarness();
    try {
      const code = runCheckMutations([...args], h.deps);
      assert.equal(code, 0, h.errs.join("\n"));
      assert.equal(h.calls.length, expectedCalls, `args=${args} 应跑 ${expectedCalls} 次 spawn`);
      const baselineCalls = h.calls.filter((c) => c.args[0] === "scripts/test.ts");
      if (args[1] === "a") {
        assert.ok(
          baselineCalls.every((c) => c.args.some((a) => a.includes("audit-runner.test.ts"))),
        );
      } else if (args[1] === "b") {
        assert.ok(baselineCalls.every((c) => c.args.some((a) => a.includes("init-cli.test.ts"))));
      } else if (args[1] === "c") {
        assert.ok(
          baselineCalls.every((c) => c.args.some((a) => a.includes("freehand-skip.test.ts"))),
        );
      } else if (args[1] === "d") {
        assert.ok(
          baselineCalls.every((c) => c.args.some((a) => a.includes("freehand-snapshot.test.ts"))),
        );
      } else {
        assert.equal(baselineCalls.length, 4);
      }
      // mutator 参数契约：必须带 --mutate-all、--no-coverage、--timeout-factor 5、--max-workers 6 与单字符串 --test-command
      const runCalls = h.calls.filter((c) => c.args.includes("--mutate-all"));
      assert.equal(runCalls.length, expectedCalls / 3);
      for (const rc of runCalls) {
        assert.ok(rc.args.includes("--no-coverage"));
        const tf = rc.args.indexOf("--timeout-factor");
        assert.equal(rc.args[tf + 1], "5");
        const mw = rc.args.indexOf("--max-workers");
        assert.equal(rc.args[mw + 1], "6");
        assert.equal(typeof rc.args[rc.args.indexOf("--test-command") + 1], "string");
        assert.ok(rc.cmd.endsWith("mutator"));
      }
      // 日志文件确实落盘（含完整 stdout/stderr）
      const logGroup = (args as readonly string[])[1] ?? "a";
      assert.ok(existsSync(join(h.logDir, `group-${logGroup}-run.log`)));
      assert.ok(h.outs.join("\n").includes("实测账"));
      const gA = (args as readonly string[])[1] ?? "a";
      assert.ok(
        readFileSync(join(h.logDir, `group-${gA}-baseline.log`), "utf8").includes(
          "baseline-diag-stderr",
        ),
      );
      assert.ok(
        readFileSync(join(h.logDir, `group-${gA}-run.log`), "utf8").includes("run-diag-stderr"),
      );
    } finally {
      h.cleanup();
    }
  }

  // exit 3 但幸存全部命中白名单（equivalent 注入）也判绿
  const h3 = makeFakeHarness({ runUnregisteredSurvivor: true });
  try {
    assert.equal(
      runCheckMutations(["--group", "b"], {
        ...h3.deps,
        equivalent: [{ file: "src/bin/init.ts", match: "=== -> !==" }],
      }),
      0,
    );
  } finally {
    h3.cleanup();
  }
});

test("runCheckMutations 参数错与 mutator 缺失：退 2 / 退 1 且不误放行", () => {
  for (const bad of [["--bogus"], ["--group"], ["--group", "z"]]) {
    const h = makeFakeHarness();
    try {
      assert.equal(runCheckMutations(bad, h.deps), 2);
      assert.equal(h.calls.length, 0, "参数错误不 spawn 任何命令");
    } finally {
      h.cleanup();
    }
  }
  const noBin = makeFakeHarness({ mutatorOnPath: false });
  try {
    assert.equal(runCheckMutations(["--group", "a"], noBin.deps), 1);
    assert.ok(noBin.errs.join("\n").includes("找不到 mutator"));
    assert.equal(noBin.calls.length, 0);
  } finally {
    noBin.cleanup();
  }
});

test("runCheckMutations 闸 1 反假绿：缺测试文件、基线非 0、缺 pass 计数、pass 低于下界均退 1 且不跑该组变异", () => {
  // 缺测试文件：A 组 happy 先跑、B 组缺文件跳过——A 组照常完成（不中断），总退 1
  const miss = makeFakeHarness({ missingTestFile: "test/init-cli.test.ts" });
  try {
    assert.equal(runCheckMutations([], miss.deps), 1);
    assert.ok(miss.errs.join("\n").includes("测试文件不存在"));
    const runs = miss.calls.filter((c) => c.args.includes("--mutate-all"));
    assert.equal(runs.length, 3, "缺文件的组不进入正式 mutator，其余三组仍跑完");
  } finally {
    miss.cleanup();
  }

  // 基线非 0 但输出 pass 计数（测 || 左支独立生效）
  const bStatus = makeFakeHarness({ failGateForGroup: "b", baselineStatus: 1 });
  try {
    assert.equal(runCheckMutations(["--group", "b"], bStatus.deps), 1);
    assert.equal(bStatus.calls.filter((c) => c.args.includes("--mutate-all")).length, 0);
  } finally {
    bStatus.cleanup();
  }

  // 基线 status 0 但 TAP 缺 pass 行（pass === undefined 分支）
  const bNoPass = makeFakeHarness({ failGateForGroup: "b", baselinePass: "missing" });
  try {
    assert.equal(runCheckMutations(["--group", "b"], bNoPass.deps), 1);
    assert.ok(bNoPass.errs.join("\n").includes("pass=undefined"));
  } finally {
    bNoPass.cleanup();
  }

  // pass 恰好低于下界：用 A 组真实下界构造 minPass-1
  const h = makeFakeHarness();
  try {
    const lowSpawn = (cmd: string, args: readonly string[]) => {
      if (cmd === process.execPath && args[0] === "scripts/test.ts")
        return { status: 0, stdout: `# pass ${GROUP_A.minPass - 1}\n`, stderr: "" };
      return { status: 0, stdout: "# pass 500\n", stderr: "" };
    };
    assert.equal(
      runCheckMutations(["--group", "a"], {
        ...h.deps,
        spawn: lowSpawn as unknown as typeof spawnSync,
      }),
      1,
    );
    assert.ok(h.errs.join("\n").includes("闸 1 失败"));
  } finally {
    h.cleanup();
  }

  // pass 恰好等于 minPass 时必须放行（杀 < -> <= 变异）：fake harness 默认给 500，构造等于下界的精确 fake
  const hEq = makeFakeHarness();
  try {
    const eqSpawn = (cmd: string, args: readonly string[]) => {
      const a = [...args];
      if (cmd === process.execPath && a[0] === "scripts/test.ts")
        return { status: 0, stdout: `# pass ${GROUP_B.minPass}\n`, stderr: "" };
      if (a.includes("--scan")) {
        const parts: string[] = [];
        for (const f of GROUP_B.files) {
          const n = GROUP_B.minSites[f]!;
          parts.push(`Scan: ${n} mutation sites in ${f}`);
          for (let i = 0; i < n; i++) parts.push(`  ${f}:1 a -> b  [defn/f]`);
        }
        return { status: 0, stdout: parts.join("\n"), stderr: "" };
      }
      const total = GROUP_B.files.reduce((s, f) => s + GROUP_B.minSites[f]!, 0);
      return { status: 0, stdout: buildRunText(total, total), stderr: "" };
    };
    assert.equal(
      runCheckMutations(["--group", "b"], {
        ...hEq.deps,
        spawn: eqSpawn as unknown as typeof spawnSync,
      }),
      0,
      "pass 恰好等于下界应放行",
    );
  } finally {
    hEq.cleanup();
  }
});

test("runCheckMutations 闸 2/3/4 反假绿：scan 非 0、位点 0、mutator 退 2、解析失败、未登记幸存、部分失败均退 1", () => {
  const scanFail = makeFakeHarness({ failGateForGroup: "a", scanStatus: 2 });
  try {
    assert.equal(runCheckMutations(["--group", "a"], scanFail.deps), 1);
    assert.ok(scanFail.errs.join("\n").includes("scan boom"));
    assert.equal(scanFail.calls.filter((c) => c.args.includes("--mutate-all")).length, 0);
  } finally {
    scanFail.cleanup();
  }

  const zeroScan = makeFakeHarness({ zeroSiteFile: "src/bin/mcp.ts" });
  try {
    assert.equal(runCheckMutations(["--group", "b"], zeroScan.deps), 1);
    assert.ok(zeroScan.errs.join("\n").includes("位点闸"));
    assert.equal(zeroScan.calls.filter((c) => c.args.includes("--mutate-all")).length, 0);
  } finally {
    zeroScan.cleanup();
  }

  for (const code of [1, 2, null]) {
    const runBad = makeFakeHarness({ runStatus: code });
    try {
      assert.equal(
        runCheckMutations(["--group", "a"], runBad.deps),
        1,
        `run.status=${code} 必须退 1`,
      );
      assert.ok(runBad.errs.join("\n").includes("闸 3 失败"));
    } finally {
      runBad.cleanup();
    }
  }

  const garbage = makeFakeHarness({ runRawGarbage: true });
  try {
    assert.equal(runCheckMutations(["--group", "a"], garbage.deps), 1);
    assert.ok(garbage.errs.join("\n").includes("解析 mutator 输出失败"));
  } finally {
    garbage.cleanup();
  }

  const mismatch = makeFakeHarness({ runMismatchParse: true });
  try {
    assert.equal(runCheckMutations(["--group", "a"], mismatch.deps), 1);
  } finally {
    mismatch.cleanup();
  }

  // A 组未登记幸存判红，其余三组仍照常跑完，整体退 1 且打印每条未登记位置
  const partial = makeFakeHarness({ failGateForGroup: "a", runUnregisteredSurvivor: true });
  try {
    assert.equal(runCheckMutations([], partial.deps), 1);
    assert.ok(partial.errs.some((l) => l.includes("未登记幸存 src/bin/init.ts:99")));
    assert.equal(partial.calls.filter((c) => c.args.includes("--mutate-all")).length, 4);
  } finally {
    partial.cleanup();
  }
});

test("findMutatorExecutable：跳过空目录与不可执行文件、回退 home 目录、全无时 undefined；默认 deps 走真 accessSync", (t) => {
  const execs = new Set(["/b/mutator", "/h/.local/bin/mutator"]);
  const check = (p: string): boolean => execs.has(p);
  assert.equal(findMutatorExecutable("/a::/b", "/h", check), "/b/mutator");
  assert.equal(
    findMutatorExecutable("/a:/b", "/h", (p) => p === "/h/.local/bin/mutator"),
    "/h/.local/bin/mutator",
  );
  assert.equal(
    findMutatorExecutable("", "/h", () => false),
    undefined,
  );

  // runCheckMutations 默认 isExecutable（真 accessSync）+ 默认 console err
  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-exec-"));
  try {
    const mutPath = join(dir, "mutator");
    writeFileSync(mutPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(mutPath, 0o755);
    // 假 spawn 全绿跑通默认 checkExec 与默认 logDir（mkdtempSync）路径
    const h = makeFakeHarness();
    try {
      const logs: string[] = [];
      const realSpawn = h.deps.spawn;
      const code = runCheckMutations(["--group", "b"], {
        ...h.deps,
        isExecutable: undefined,
        pathEnv: dir,
        logDir: undefined,
        out: (l) => logs.push(l),
        spawn: ((cmd: string, args: readonly string[], opts?: unknown) =>
          realSpawn(cmd, args, opts as never)) as unknown as typeof spawnSync,
      });
      assert.equal(code, 0, logs.join("\n"));
      const logLine = logs.find((l) => l.startsWith("日志目录（保留供核查）："))!;
      const createdDir = logLine.slice("日志目录（保留供核查）：".length);
      rmSync(createdDir, { recursive: true, force: true });
    } finally {
      h.cleanup();
    }
    // 默认 checkExec 找不到（目录里没有可执行 mutator 且 homeDir 假）：走默认 console.error 返回 1
    const emptyDir = mkdtempSync(join(tmpdir(), "dispatch-init-noexec-"));
    try {
      const errLines: string[] = [];
      const spy = t.mock.method(console, "error", (...args: unknown[]) => {
        errLines.push(args.map(String).join(" "));
      });
      try {
        const code = runCheckMutations(["--group", "a"], { pathEnv: emptyDir, homeDir: emptyDir });
        assert.equal(code, 1);
        assert.ok(errLines.some((l) => l.includes("找不到 mutator")));
      } finally {
        spy.mock.restore();
      }
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runCheckMutations 未传 deps.pathEnv 时回落 process.env.PATH（非空 PATH 字符串不被 || 变异抹掉）", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-pathfall-"));
  const homeDir = mkdtempSync(join(tmpdir(), "dispatch-init-pathhome-"));
  const mutPath = join(dir, "mutator");
  writeFileSync(mutPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(mutPath, 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = dir;
  const h = makeFakeHarness();
  try {
    const code = runCheckMutations(["--group", "b"], {
      ...h.deps,
      pathEnv: undefined,
      homeDir,
      isExecutable: undefined,
    });
    assert.equal(code, 0, h.errs.join("\n"));
    assert.ok(h.calls.some((call) => call.cmd === mutPath));
  } finally {
    process.env.PATH = prevPath;
    h.cleanup();
    rmSync(dir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  }
});
