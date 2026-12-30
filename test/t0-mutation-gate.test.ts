// scripts/t0-mutation-gate.ts 的纯判定、位点选择、包装器回执与 CLI 门禁单测。
// 除一条真机失败语义自检外，均用注入 spawn 模拟 mutator 输出，不真跑 mutator。

import assert from "node:assert/strict";
import type { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  T0_MUTATION_GROUPS,
  auditWrapperLog,
  evaluateT0MutationRun,
  mutationParts,
  parseFunctionScan,
  parseLcovForFile,
  parseT0RunOutput,
  runByteExactEquivalenceProofs,
  runT0MutationGate,
  runT0SelfCheck,
  sameSiteMultiset,
  selectTargetSites,
  type T0MutationGroup,
  type WrapperAudit,
} from "../scripts/t0-mutation-gate.ts";
import { tempRoot } from "./helpers/temp-root.ts";

const G0 = T0_MUTATION_GROUPS[0]!;
const EQ0 = G0.equivalent[0]!;

function readProjectLine(file: string, line: number): string | undefined {
  return readFileSync(file, "utf8").split("\n")[line - 1];
}

function wrapperOk(runs: number, pass = 39): WrapperAudit {
  return {
    starts: runs,
    ends: runs,
    unterminated: 0,
    selfTimeouts: 0,
    testTimeouts: 0,
    baselineOk: true,
    firstPass: pass,
    firstFail: 0,
  };
}

function validInput(overrides: Record<string, unknown> = {}) {
  const parsed = {
    totalRowKilled: 2,
    totalRowSurvived: 1,
    totalRowUncovered: 0,
    totalRowSites: 50, // 切片 Total Sites 列可以是整文件位点数，执行账看 countedSites
    killedLines: 2,
    survivors: [{ file: EQ0.file, line: EQ0.line, mutation: EQ0.mutation }],
    timeoutLines: 0,
    uncoveredLines: 0,
  };
  return {
    exitCode: 3,
    parsed: { ...parsed, ...(overrides.parsed as object | undefined) },
    expectedSites: 3,
    equivalent: [EQ0],
    readSourceLine: readProjectLine,
    wrapper: { ...wrapperOk(4), ...(overrides.wrapper as object | undefined) },
    ...Object.fromEntries(
      Object.entries(overrides).filter(([k]) => k !== "parsed" && k !== "wrapper"),
    ),
  };
}

test("t0 配置自检：按候选真实文件布局、目标函数存在、等价 needle 唯一且理由具体", () => {
  assert.deepEqual(
    T0_MUTATION_GROUPS.map((g) => g.file),
    ["scripts/discipline.ts", "scripts/breakpoints.ts"],
  );
  for (const g of T0_MUTATION_GROUPS) {
    const src = readFileSync(g.file, "utf8");
    const lines = src.split("\n");
    for (const fn of g.targetFunctions) {
      assert.ok(
        new RegExp(`(?:\\bfunction\\s+${fn}\\s*\\(|\\bconst\\s+${fn}\\b)`).test(src),
        `目标函数存在：${fn}`,
      );
    }
    for (const io of g.excludedIoFunctions) {
      assert.ok(!g.targetFunctions.includes(io), `IO 函数不混入纯规则目标：${io}`);
      assert.ok(
        new RegExp(`\\b(?:function|const)\\s+${io}\\b`).test(src),
        `IO 函数标注真实：${io}`,
      );
    }
    for (const f of g.testFiles) assert.ok(f.endsWith(".test.ts") && exists(f), f);
    const seen = new Set<string>();
    for (const eq of g.equivalent) {
      assert.ok(g.targetFunctions.length > 0 && eq.file === g.file);
      assert.ok(eq.reason.trim().length >= 30, `${eq.file}:${eq.line} 理由过短`);
      const srcLine = lines[eq.line - 1]!;
      const { from } = mutationParts(eq.mutation);
      assert.equal(srcLine.split(eq.needle).length - 1, 1, `needle 唯一：${srcLine}`);
      assert.ok(eq.needle.includes(from));
      const key = `${eq.file}:${eq.line}:${eq.mutation}`;
      assert.ok(!seen.has(key), `等价键不重复：${key}`);
      seen.add(key);
    }
  }
});

test("t0 范围裁定：#31 含 default oxfmtNormalizer，#14 仅分类纯函数不含 runner", () => {
  const d = T0_MUTATION_GROUPS.find((g) => g.id === "discipline")!;
  assert.ok(d.targetFunctions.includes("oxfmtNormalizer"));
  assert.ok(!d.excludedIoFunctions.includes("oxfmtNormalizer"));
  const b = T0_MUTATION_GROUPS.find((g) => g.id === "breakpoint-outcome")!;
  for (const runner of ["countOf", "runOne", "check", "main"]) {
    assert.ok(!b.targetFunctions.includes(runner));
  }
});

function exists(p: string): boolean {
  try {
    readFileSync(p);
    return true;
  } catch {
    return false;
  }
}

test("parseFunctionScan / selectTargetSites / sameSiteMultiset：按 defn 归属筛选并保留重复位点计数", () => {
  const scan = [
    "Scan: 3 mutation sites in scripts/x.ts",
    "  scripts/x.ts:10 a -> b  [defn/f1]",
    "* scripts/x.ts:10 a -> b  [defn/f1]",
    "  scripts/x.ts:20 c -> d  [defn/other]",
    "",
  ].join("\n");
  const all = parseFunctionScan(scan);
  assert.equal(all.length, 3);
  const g: T0MutationGroup = {
    ...G0,
    file: "scripts/x.ts",
    targetFunctions: ["f1"],
  };
  const sel = selectTargetSites(all, g);
  assert.equal(sel.length, 2, "同行同描述的两个不同字节位点都必须保留");
  assert.equal(sameSiteMultiset(sel, [sel[0]!, sel[1]!]), true);
  assert.equal(sameSiteMultiset(sel, [sel[0]!]), false, "少一个同键位点多重集不等");
  assert.throws(() => parseFunctionScan(scan.replace("Scan: 3", "Scan: 9")), /不一致/);
});

test("parseT0RunOutput：解析明细与 Total 各列", () => {
  const text = [
    "KILLED     scripts/discipline.ts:10 a -> b",
    "SURVIVED   scripts/discipline.ts:11 c -> d",
    "TIMEOUT    scripts/discipline.ts:12 e -> f",
    "UNCOVERED  scripts/discipline.ts:13 g -> h",
    "Total                                         1        1          1    10  50.0%",
  ].join("\n");
  const p = parseT0RunOutput(text);
  assert.deepEqual(
    [
      p.totalRowKilled,
      p.totalRowSurvived,
      p.totalRowUncovered,
      p.totalRowSites,
      p.killedLines,
      p.survivors.length,
      p.timeoutLines,
      p.uncoveredLines,
    ],
    [1, 1, 1, 10, 1, 1, 1, 1],
  );
  assert.throws(() => parseT0RunOutput("没有 Total 行"), /Total 行/);
});

test("evaluateT0MutationRun：精确等价集与全杀放行（含 exitCode 与幸存一致性）", () => {
  assert.equal(evaluateT0MutationRun(validInput()).ok, true);
  const allKilled = validInput({
    exitCode: 0,
    parsed: { killedLines: 3, survivors: [], totalRowKilled: 3, totalRowSurvived: 0 },
    equivalent: [],
  });
  assert.equal(evaluateT0MutationRun(allKilled).ok, true);
});

test("evaluateT0MutationRun 反假绿矩阵：账不平/漏跑/未登记/陈旧/退出码矛盾/超时/未覆盖全拒", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["未登记幸存", { parsed: { survivors: [{ file: G0.file, line: 9999, mutation: "0 -> 1" }] } }],
    ["陈旧等价", { equivalent: [EQ0, { ...EQ0, line: EQ0.line + 1 }] }],
    ["位点账不平", { expectedSites: 4 }],
    [
      "countedSites 为 0",
      {
        expectedSites: 0,
        parsed: { killedLines: 0, survivors: [], totalRowKilled: 0, totalRowSurvived: 0 },
        wrapper: wrapperOk(1),
        exitCode: 0,
        equivalent: [],
      },
    ],
    ["退出码 1/2/null", { exitCode: 2 }],
    ["有幸存却 exit 0", { exitCode: 0 }],
    [
      "全杀却 exit 3",
      {
        exitCode: 3,
        parsed: { killedLines: 3, survivors: [], totalRowKilled: 3, totalRowSurvived: 0 },
        equivalent: [],
      },
    ],
    ["Total 与明细 K 不符", { parsed: { totalRowKilled: 1 } }],
    ["Total 与明细 S 不符", { parsed: { totalRowSurvived: 0 } }],
    [
      "timeoutLines 非0",
      { parsed: { timeoutLines: 1, killedLines: 1, totalRowKilled: 1 }, expectedSites: 3 },
    ],
    ["mutator 把超时算 KILLED 但包装器 selfTimeout", { wrapper: { selfTimeouts: 1 } }],
    ["mutator 把超时算 KILLED 但包装器 testTimeout", { wrapper: { testTimeouts: 1 } }],
    ["包装器被外部 SIGKILL 只剩 start", { wrapper: { unterminated: 1 } }],
    ["uncovered 明细非0", { parsed: { uncoveredLines: 1 } }],
    ["Total uncovered 列非0", { parsed: { totalRowUncovered: 1 } }],
    ["执行次数少于 基线+位点", { wrapper: { starts: 3, ends: 3 } }],
    ["mutator 内部基线失败", { wrapper: { baselineOk: false } }],
    ["重复等价键", { equivalent: [EQ0, EQ0] }],
    ["理由过短", { equivalent: [{ ...EQ0, reason: "短" }] }],
    ["源码行不存在", { readSourceLine: () => undefined }],
    ["needle 不在源码行", { equivalent: [{ ...EQ0, needle: "绝不存在的token" }] }],
  ];
  for (const [name, patch] of cases) {
    const r = evaluateT0MutationRun(validInput(patch));
    assert.equal(r.ok, false, `${name} 必须判红`);
  }
  // 上面个别 case 若只因辅助计数连带判红不够精准，单独验证核心问题文案
  const unreg = evaluateT0MutationRun(validInput(cases[0]![1]));
  assert.ok(unreg.problems.some((p) => p.includes("未登记幸存")));
  const stale = evaluateT0MutationRun(validInput(cases[1]![1]));
  assert.ok(stale.problems.some((p) => p.includes("陈旧/未命中")));
  const timeoutDisguised = evaluateT0MutationRun(
    validInput({
      exitCode: 0,
      parsed: { killedLines: 3, survivors: [], totalRowKilled: 3, totalRowSurvived: 0 },
      equivalent: [],
      wrapper: { testTimeouts: 1 },
    }),
  );
  assert.ok(timeoutDisguised.problems.some((p) => p.includes("timeout")));
});

test("auditWrapperLog：start/end 配对、孤儿/损坏行、基线与超时计数", () => {
  const good = [
    { type: "start", id: "a", startedAt: 100 },
    { type: "end", id: "a", status: 0, pass: 39, fail: 0, selfTimedOut: false, testTimeout: false },
    { type: "start", id: "b", startedAt: 200 },
    { type: "end", id: "b", status: 1, pass: 30, fail: 9, selfTimedOut: false, testTimeout: false },
  ];
  const text = good.map((x) => JSON.stringify(x)).join("\n");
  const a = auditWrapperLog(text, { expectFirstBaseline: true, minPass: 39 });
  assert.equal(a.unterminated, 0);
  assert.equal(a.baselineOk, true);
  assert.equal(a.starts, 2);

  const missingEnd = auditWrapperLog(
    good
      .slice(0, 3)
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  assert.equal(missingEnd.unterminated, 1);
  const orphanEnd = auditWrapperLog(JSON.stringify(good[1]));
  assert.equal(orphanEnd.unterminated, 1);
  const corrupt = auditWrapperLog(`${text}\n{bad json`);
  assert.equal(corrupt.unterminated, 1);
});

test("mutationParts 与 parseLcovForFile：delete/替换解析、跨 SF 段合并与 end_of_record 边界", () => {
  assert.deepEqual(mutationParts("delete ?."), { from: "?.", to: "" });
  assert.deepEqual(mutationParts("> -> >="), { from: ">", to: ">=" });
  assert.throws(() => mutationParts("坏格式"), /无法解析/);
  const lcov = [
    "TN:",
    "SF:scripts/discipline.ts",
    "DA:10,0",
    "FNDA:0,foo",
    "end_of_record",
    "SF:/abs/root/scripts/discipline.ts",
    "DA:10,3",
    "DA:11,2",
    "FNDA:5,foo",
    "end_of_record",
    "SF:scripts/other.ts",
    "DA:10,99",
    "end_of_record",
  ].join("\n");
  const { da, fnda } = parseLcovForFile(lcov, "scripts/discipline.ts");
  assert.equal(da.get(10), 3);
  assert.equal(da.get(11), 2);
  assert.equal(fnda.get("foo"), 5);
});

test("门禁 CLI：未知参数与未知 --group 退 2 且不 spawn；自检查失败退 1、通过退 0", (t) => {
  const calls: string[][] = [];
  const fake = ((cmd: string, args: readonly string[]) => {
    calls.push([cmd, ...args]);
    const isFail = args.some((x) => String(x).endsWith("fail.test.mjs"));
    const isHang = args.some((x) => String(x).endsWith("hang.test.mjs"));
    const logIdx = args.indexOf("--log");
    if (logIdx >= 0) {
      const log = args[logIdx + 1]!;
      appendFileSync(
        log,
        JSON.stringify({ type: "start", id: log, startedAt: 1 }) +
          "\n" +
          JSON.stringify({
            type: "end",
            id: log,
            status: isFail || isHang ? 1 : 0,
            pass: isFail || isHang ? 0 : 1,
            fail: isFail ? 1 : 0,
            selfTimedOut: false,
            testTimeout: isHang,
          }) +
          "\n",
      );
    }
    return { status: isFail || isHang ? 1 : 0, stdout: "", stderr: "" };
  }) as unknown as typeof spawnSync;

  const dir = tempRoot(t, "t0-cli-test-");
  assert.equal(runT0MutationGate(["--bad"], { spawn: fake, cwd: process.cwd() }), 2);
  assert.equal(runT0MutationGate(["--group", "nope"], { spawn: fake, cwd: process.cwd() }), 2);
  assert.equal(calls.length, 0);

  assert.equal(
    runT0MutationGate(["--self-check-only", "--log-dir", dir], {
      spawn: fake,
      cwd: process.cwd(),
    }),
    0,
  );

  // 若测试超时也被 fake 伪装成普通通过，自检必须判红退 1
  const lyingFake = ((cmd: string, args: readonly string[]) => {
    const logIdx = args.indexOf("--log");
    if (logIdx >= 0) {
      const log = args[logIdx + 1]!;
      appendFileSync(
        log,
        JSON.stringify({ type: "start", id: log, startedAt: 1 }) +
          "\n" +
          JSON.stringify({
            type: "end",
            id: log,
            status: 0,
            pass: 1,
            fail: 0,
            selfTimedOut: false,
            testTimeout: false,
          }) +
          "\n",
      );
    }
    return { status: 0, stdout: "", stderr: "" };
  }) as unknown as typeof spawnSync;
  assert.equal(
    runT0MutationGate(["--self-check-only", "--log-dir", join(dir, "lie")], {
      spawn: lyingFake,
      cwd: process.cwd(),
    }),
    1,
  );
});

test("字节精确等价证明器：用注入 spawn 验证主 needle 存活与 siblingNeedle 被杀语义", () => {
  const bpGroup = T0_MUTATION_GROUPS[1]!;
  const ambigEq = bpGroup.equivalent.find((e) => e.siblingNeedle)!;
  const tinyGroup: T0MutationGroup = {
    ...bpGroup,
    equivalent: [ambigEq],
  };
  const fake = ((_cmd: string, _args: readonly string[], opts: { cwd?: string }) => {
    const src = readFileSync(join(opts.cwd!, tinyGroup.file), "utf8");
    const line = src.split("\n")[ambigEq.line - 1]!;
    const isMain = line.includes("?? 1") && line.includes("[0]");
    const isSibling = line.includes("[1]") && line.includes("?? 0");
    if (isSibling) return { status: 1, stdout: "ℹ pass 15\nℹ fail 12\n", stderr: "" };
    if (isMain) return { status: 0, stdout: "ℹ pass 27\nℹ fail 0\n", stderr: "" };
    return { status: 0, stdout: "ℹ pass 27\nℹ fail 0\n", stderr: "" };
  }) as unknown as typeof spawnSync;
  const r = runByteExactEquivalenceProofs([tinyGroup], {
    cwd: process.cwd(),
    runSpawn: fake,
  });
  assert.equal(r.ok, true, JSON.stringify(r.records));
  assert.equal(r.records[0]!.sibling?.fail, 12);
});

test("真机失败语义自检：真实包装器跑 pass / assertion fail / test-timeout，全区分正确", () => {
  const r = runT0SelfCheck({ cwd: process.cwd() });
  assert.equal(r.ok, true, r.problems.join("\n"));
});
