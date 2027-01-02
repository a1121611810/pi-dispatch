// scripts/mutation-analysis.ts 与 scripts/test-wrapper.ts 的纯判定、位点选择、包装器回执与门禁单测。
// 除一条真机失败语义自检外，均用注入 spawn 模拟 mutator 输出，不真跑 mutator。

import assert from "node:assert/strict";
import type { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  T0_MUTATION_GROUPS,
  evaluateT0MutationRun,
  mutationParts,
  parseFunctionScan,
  parseLcovForFile,
  parseT0RunOutput,
  verifyByteProofShape,
  runByteExactEquivalenceProofs,
  runT0MutationGate,
  resolveAnchorLine,
  runT0SelfCheck,
  sameSiteMultiset,
  selectTargetSites,
  type T0MutationGroup,
} from "../scripts/mutation-analysis.ts";
import { auditWrapperLog } from "../scripts/test-wrapper.ts";
import type { WrapperAudit } from "../scripts/test-wrapper.ts";
import { tempRoot } from "./helpers/temp-root.ts";

const G0 = T0_MUTATION_GROUPS[0]!;
const EQ0 = G0.equivalent[0]!;
const OTHER_EQ = G0.equivalent[1]!;

function currentLineOf(eq: { file: string; anchor: string }): number {
  const n = resolveAnchorLine(readFileSync(eq.file, "utf8"), eq.anchor);
  if (n === undefined) throw new Error("测试锚点无法解析: " + eq.file);
  return n;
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
    survivors: [{ file: EQ0.file, line: currentLineOf(EQ0), mutation: EQ0.mutation }],
    timeoutLines: 0,
    uncoveredLines: 0,
  };
  return {
    exitCode: 3,
    parsed: { ...parsed, ...(overrides.parsed as object | undefined) },
    expectedSites: 3,
    equivalent: [EQ0],
    readFileText: (file: string) => readFileSync(file, "utf8"),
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
      assert.ok(!("line" in eq), `等价表禁止存行号字段：${eq.file}`);
      assert.ok(eq.reason.trim().length >= 30, `理由过短：${eq.file}`);
      const curLine = currentLineOf(eq);
      const srcLine = lines[curLine - 1]!;
      const { from } = mutationParts(eq.mutation);
      assert.equal(srcLine.split(eq.needle).length - 1, 1, `needle 唯一：${srcLine}`);
      assert.ok(eq.needle.includes(from));
      const key = `${eq.file}:${curLine}:${eq.mutation}`;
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
    ["陈旧等价", { equivalent: [EQ0, OTHER_EQ] }],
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
    ["包装器回执多于启动（假回执）", { wrapper: { starts: 3, ends: 4, unterminated: 0 } }],
    ["uncovered 明细非0", { parsed: { uncoveredLines: 1 } }],
    ["Total uncovered 列非0", { parsed: { totalRowUncovered: 1 } }],
    ["执行次数少于 基线+位点", { wrapper: { starts: 3, ends: 3 } }],
    ["mutator 内部基线失败", { wrapper: { baselineOk: false } }],
    ["重复等价键", { equivalent: [EQ0, EQ0] }],
    ["理由过短", { equivalent: [{ ...EQ0, reason: "短" }] }],
    ["源码文件不存在", { readFileText: () => undefined }],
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
  assert.ok(timeoutDisguised.problems.some((p) => p.includes("超时")));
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
  const targetLineNo = currentLineOf(ambigEq);
  const fake = ((_cmd: string, _args: readonly string[], opts: { cwd?: string }) => {
    const src = readFileSync(join(opts.cwd!, tinyGroup.file), "utf8");
    const line = src.split("\n")[targetLineNo - 1]!;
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

test("去行号等价表抗漂移：目标代码上方插入 100 行后锚点自动解析新行号并精确匹配 survivor", () => {
  assert.equal("line" in EQ0, false);
  const baseText = readFileSync(EQ0.file, "utf8");
  const origLine = currentLineOf(EQ0);
  const shiftedBy = 100;
  const r = evaluateT0MutationRun({
    exitCode: 3,
    parsed: {
      totalRowKilled: 0,
      totalRowSurvived: 1,
      totalRowUncovered: 0,
      totalRowSites: 1,
      killedLines: 0,
      survivors: [{ file: EQ0.file, line: origLine + shiftedBy, mutation: EQ0.mutation }],
      timeoutLines: 0,
      uncoveredLines: 0,
    },
    expectedSites: 1,
    equivalent: [EQ0],
    readFileText: (file: string) =>
      file === EQ0.file ? "// 插入行\n".repeat(shiftedBy) + baseText : undefined,
    wrapper: wrapperOk(2, 39),
  });
  assert.equal(r.ok, true, r.problems.join("\n"));

  const dup = evaluateT0MutationRun({
    exitCode: 3,
    parsed: {
      totalRowKilled: 0,
      totalRowSurvived: 1,
      totalRowUncovered: 0,
      totalRowSites: 1,
      killedLines: 0,
      survivors: [{ file: EQ0.file, line: origLine + shiftedBy, mutation: EQ0.mutation }],
      timeoutLines: 0,
      uncoveredLines: 0,
    },
    expectedSites: 1,
    equivalent: [EQ0],
    readFileText: () => EQ0.anchor + "\n" + EQ0.anchor,
    wrapper: wrapperOk(2, 39),
  });
  assert.equal(dup.ok, false);
});

test("去行号锚点边界矩阵：resolveAnchorLine 首字符/非行首/行号求和与判定逐分支临界精确覆盖", () => {
  const A = "anchor_token_xyz";
  assert.equal(resolveAnchorLine(A + "\nrest", A), 1); // 首字符 idx=0 必须合法且行号 1
  assert.equal(resolveAnchorLine("\n" + A + "\nend", A), 2); // 第 2 行（idx=1 前为换行）行号须为 2
  assert.equal(resolveAnchorLine("x" + A, A), undefined); // idx=1 非行首对齐拒绝
  assert.equal(resolveAnchorLine("xx" + A, A), undefined); // idx=2 非行首对齐拒绝
  assert.equal(resolveAnchorLine("line0\n" + A, A), 2); // 正常第 2 行定位
  assert.equal(resolveAnchorLine(A + "\n" + A, A), undefined); // 重复锚点拒绝
  assert.equal(resolveAnchorLine("other text", A), undefined); // 不存在锚点拒绝

  // 精确构造等价匹配的多个独立失败维度
  const anchorText = "alpha beta gamma";
  const mkEval = (over: Record<string, unknown>) =>
    evaluateT0MutationRun({
      exitCode: 3,
      parsed: {
        totalRowKilled: 0,
        totalRowSurvived: 1,
        totalRowUncovered: 0,
        totalRowSites: 10,
        killedLines: 0,
        survivors: [{ file: EQ0.file, line: 1, mutation: EQ0.mutation }],
        timeoutLines: 0,
        uncoveredLines: 0,
      },
      expectedSites: 1,
      equivalent: [EQ0],
      readFileText: () => anchorText,
      wrapper: wrapperOk(2, 5),
      ...over,
    });

  // 1) countedSites 精确求和（killed + survived + timeoutLines 三个非退化值）
  const sumCase = mkEval({
    exitCode: 2, // 非法退出码无所谓，只看 countedSites 返回值
    parsed: {
      totalRowKilled: 3,
      totalRowSurvived: 1,
      totalRowUncovered: 0,
      totalRowSites: 10,
      killedLines: 3,
      survivors: [{ file: EQ0.file, line: 1, mutation: "m1" }],
      timeoutLines: 2,
      uncoveredLines: 0,
    },
    equivalent: [],
  });
  assert.equal(sumCase.countedSites, 6);

  // 2) 第 2 条等价项理由恰好 30 字：不许报理由过短；若第 2 条改短则文案必须是「等价第 2 条」和 #2
  const okAnchorEq = { ...EQ0, reason: "x".repeat(30) };
  assert.equal("line" in okAnchorEq, false);
  const exactLen = evaluateT0MutationRun({
    exitCode: 3,
    parsed: {
      totalRowKilled: 2,
      totalRowSurvived: 1,
      totalRowUncovered: 0,
      totalRowSites: 3,
      killedLines: 2,
      survivors: [{ file: EQ0.file, line: currentLineOf(EQ0), mutation: EQ0.mutation }],
      timeoutLines: 0,
      uncoveredLines: 0,
    },
    expectedSites: 3,
    equivalent: [okAnchorEq],
    readFileText: () => readFileSync(EQ0.file, "utf8"),
    wrapper: wrapperOk(4, 39),
  });
  assert.equal(exactLen.ok, true, exactLen.problems.join("\n"));

  const twoShort = evaluateT0MutationRun({
    exitCode: 3,
    parsed: {
      totalRowKilled: 2,
      totalRowSurvived: 2,
      totalRowUncovered: 0,
      totalRowSites: 4,
      killedLines: 2,
      survivors: [
        { file: EQ0.file, line: currentLineOf(EQ0), mutation: EQ0.mutation },
        { file: EQ0.file, line: currentLineOf(OTHER_EQ), mutation: OTHER_EQ.mutation },
      ],
      timeoutLines: 0,
      uncoveredLines: 0,
    },
    expectedSites: 4,
    equivalent: [okAnchorEq, { ...OTHER_EQ, reason: "短" }],
    readFileText: () => readFileSync(EQ0.file, "utf8"),
    wrapper: wrapperOk(5, 39),
  });
  assert.equal(twoShort.ok, false);
  assert.ok(
    twoShort.problems.some((p) => p.includes("等价第 2 条理由过短")),
    twoShort.problems.join("\n"),
  );
  assert.ok(
    twoShort.problems.some((p) => p.includes(`${EQ0.file}#2`)),
    twoShort.problems.join("\n"),
  );

  // 3) needle 分支各自独立成立时必须判 needle 错误：
  //    (a) 仅 needle.trim()==="" 成立（空格在行内恰好 1 次、from 为单个空格）
  const spaceMut = " " + " -> " + "z";
  assert.equal(mutationParts(spaceMut).from, " ");
  const wsOnly = evaluateT0MutationRun({
    exitCode: 3,
    parsed: {
      totalRowKilled: 1,
      totalRowSurvived: 1,
      totalRowUncovered: 0,
      totalRowSites: 2,
      killedLines: 1,
      survivors: [{ file: EQ0.file, line: 1, mutation: spaceMut }],
      timeoutLines: 0,
      uncoveredLines: 0,
    },
    expectedSites: 2,
    equivalent: [
      { file: EQ0.file, anchor: "x y", needle: " ", mutation: spaceMut, reason: "x".repeat(31) },
    ],
    readFileText: () => "x y",
    wrapper: wrapperOk(3, 39),
  });
  assert.equal(wsOnly.ok, false, "仅空格 needle 必须单独判错（卡 || vs &&）");
  assert.ok(wsOnly.problems.some((p) => p.includes("等价 needle")));

  //    (b) 仅 !needle.includes(from) 成立（needle 在行内恰好 1 次、非空、不含 from）
  const noFromOnly = evaluateT0MutationRun({
    exitCode: 3,
    parsed: {
      totalRowKilled: 1,
      totalRowSurvived: 1,
      totalRowUncovered: 0,
      totalRowSites: 2,
      killedLines: 1,
      survivors: [{ file: EQ0.file, line: 1, mutation: "0 -> 1" }],
      timeoutLines: 0,
      uncoveredLines: 0,
    },
    expectedSites: 2,
    equivalent: [
      { file: EQ0.file, anchor: "ab yy", needle: "yy", mutation: "0 -> 1", reason: "x".repeat(31) },
    ],
    readFileText: () => "ab yy",
    wrapper: wrapperOk(3, 39),
  });
  assert.equal(noFromOnly.ok, false, "仅 needle 不含 from 必须单独判错（卡 || vs &&）");
  assert.ok(noFromOnly.problems.some((p) => p.includes("等价 needle")));
});

test("统一等价主表：61 条唯一数据源无 line、带 proof 且字节逆还原自检全过，删等价登记立即判未登记幸存", async () => {
  const ex = await import("../scripts/mutation-exemptions.ts");
  assert.equal(ex.ALL_EQUIVALENT_SITES.length, 61);
  assert.equal(ex.EQUIVALENT_MUTANTS.length, 1);
  assert.deepEqual(ex.EQUIVALENT_MUTANTS[0], {
    id: "M-ENTRY-1",
    file: "src/bin/discover-session.ts",
    match: "?? -> ||",
  });
  for (const eq of ex.ALL_EQUIVALENT_SITES) {
    assert.equal("line" in eq, false);
    assert.equal(eq.proof?.kind, "byte-exact");
    const text = readFileSync(eq.file, "utf8");
    const ln = resolveAnchorLine(text, eq.anchor);
    assert.notEqual(ln, undefined, "锚点须唯一解析: " + eq.file + " " + eq.mutation);
    const srcLine = text.split("\n")[ln! - 1]!;
    assert.equal(verifyByteProofShape(srcLine, eq.mutation, eq.needle), undefined);
  }

  const dropped = evaluateT0MutationRun(validInput({ equivalent: [] }));
  assert.equal(dropped.ok, false);
  assert.equal(dropped.unregistered.length, 1);
  assert.ok(dropped.problems.some((p) => p.includes("未登记幸存")));

  const missingProof = evaluateT0MutationRun(
    validInput({ equivalent: [{ ...EQ0, proof: undefined }] }),
  );
  assert.equal(missingProof.ok, false);
  assert.ok(missingProof.problems.some((p) => p.includes("proof")));

  assert.ok(verifyByteProofShape("abc 1 def", "1 -> 1", "1") !== undefined);
  assert.ok(verifyByteProofShape("abc 1 def", "0 -> 2", "1") !== undefined);
  assert.equal(verifyByteProofShape("abc 1 def", "1 -> 2", "1"), undefined);
});
