// 门禁管道自身的防假绿矩阵（纯离线快层，毫秒级）：测试跑器、破坏点判词、变异审计与盲审各自判假绿的防线。
// 业务级假绿 FG-1～FG-12 在 test/freehand-fake-green.test.ts；本文件守「检查工具本身会不会被糊弄」。

import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyBreakpointOutcome, type Breakpoint } from "../scripts/breakpoints.ts";
import { checkDiscipline } from "../scripts/discipline.ts";
import { gradeBlindReview } from "../scripts/freehand-snapshot-blind.ts";
import { evaluateMutationCore } from "../scripts/mutation-analysis.ts";
import { evaluateAuditedRun } from "../scripts/mutation-audit.ts";
import type { WrapperAudit } from "../scripts/test-wrapper.ts";
import { evaluateTapGreen, tapSummaryNumber } from "../scripts/test.ts";

function tapSummary(tests: number, pass: number, fail = 0, skipped = 0, cancelled = 0): string {
  return `TAP version 13\nok 1 - probe\n1..${tests}\n# tests ${tests}\n# pass ${pass}\n# fail ${fail}\n# cancelled ${cancelled}\n# skipped ${skipped}\n`;
}

function tapFailureFor(title: string, opts: { code: string; name: string; error: string }): string {
  return [
    "TAP version 13",
    `# Subtest: ${title}`,
    `not ok 1 - ${title}`,
    "  ---",
    "  duration_ms: 1.2",
    "  type: 'test'",
    "  failureType: 'testCodeFailure'",
    `  error: ${opts.error}`,
    `  code: '${opts.code}'`,
    `  name: '${opts.name}'`,
    "  ...",
    "1..1",
    "# fail 1",
    "",
  ].join("\n");
}

function probeBp(red: string, redKeyword?: string): Breakpoint {
  return {
    feature: "门禁假绿矩阵探针",
    file: "src/core/probe.ts",
    from: "true",
    to: "false",
    test: "test/probe.test.ts",
    red,
    why: "假绿矩阵自检夹具",
    ...(redKeyword !== undefined ? { redKeyword } : {}),
  };
}

function baseWrapper(): WrapperAudit {
  return {
    starts: 3,
    ends: 3,
    unterminated: 0,
    selfTimeouts: 0,
    testTimeouts: 0,
    baselineOk: true,
    firstPass: 5,
    firstFail: 0,
  };
}

test("门禁假绿 1：0 条用例 / pass=0 假绿判红，正常 pass>0 才放行", () => {
  assert.equal(evaluateTapGreen(tapSummary(0, 0)).ok, false);
  assert.equal(evaluateTapGreen("").ok, false);
  assert.equal(evaluateTapGreen(tapSummary(2, 2)).ok, true);
});

test("门禁假绿 2：skip 与 cancel 冒充通过判红；只有显式 allowSkipped 才允许 skip 但永不许 cancel", () => {
  const skippedTap = tapSummary(5, 3, 0, 2, 0);
  assert.equal(evaluateTapGreen(skippedTap).ok, false, "默认 0 skipped 才判绿");
  assert.equal(evaluateTapGreen(skippedTap, { allowSkipped: true }).ok, true);
  const cancelledTap = tapSummary(5, 3, 0, 1, 1);
  assert.equal(
    evaluateTapGreen(cancelledTap, { allowSkipped: true }).ok,
    false,
    "cancelled 永不放行",
  );
  assert.equal(evaluateTapGreen(tapSummary(5, 3, 2, 0, 0)).ok, false);
});

test("门禁假绿 3：前面子块写 pass 5、末尾真实汇总 pass 4 时不许取到前面的假数", () => {
  const mixed = tapSummary(5, 5) + "\n" + tapSummary(5, 4, 1, 0, 0);
  assert.equal(tapSummaryNumber(mixed, "pass"), 4, "必须取最后一个 TAP 汇总段而非第一段");
  assert.equal(evaluateTapGreen(mixed).ok, false);
});

test("门禁假绿 4：破坏点红在无关 TypeError 或不含有效锚点关键词时不算 killed", () => {
  const title = "假绿矩阵：目标断言用例";
  const before = `TAP version 13\nok 1 - ${title}\n`;
  const crash = tapFailureFor(title, {
    code: "ERR_TEST_FAILURE",
    name: "TypeError",
    error: "\"Cannot read properties of undefined (reading 'other')\"",
  });
  assert.equal(
    classifyBreakpointOutcome({ before, after: crash, bp: probeBp(title) }).outcome,
    "wrong-red",
  );
  assert.equal(
    classifyBreakpointOutcome({ before, after: crash, bp: probeBp(title, "pool") }).outcome,
    "wrong-red",
  );
  const realAssertion = tapFailureFor(title, {
    code: "ERR_ASSERTION",
    name: "AssertionError",
    error: "'1' !== '2'",
  });
  assert.equal(
    classifyBreakpointOutcome({ before, after: realAssertion, bp: probeBp(title) }).outcome,
    "killed",
  );
});

test("门禁假绿 5：破坏点标题写错 0 命中不能算 killed（文件绿但指定用例没跑）", () => {
  const fileOnly = "TAP version 13\nok 1 - test/probe.test.ts\n1..1\n# tests 1\n# pass 1\n";
  const r = classifyBreakpointOutcome({
    before: fileOnly,
    after: fileOnly,
    bp: probeBp("绝不存在的标题：0 命中"),
  });
  assert.equal(r.outcome, "bad-title");
});

test("门禁假绿 6：mutator 把超时记成 KILLED 或基线坏了时不放行；SIGKILL 丢回执在账平时放行", () => {
  const parsed = {
    totalRowKilled: 2,
    totalRowSurvived: 0,
    totalRowUncovered: 0,
    totalRowSites: 2,
    killedLines: 2,
    survivors: [],
    timeoutLines: 0,
    uncoveredLines: 0,
  };
  const base = { exitCode: 0, signal: null, parsed, expectedSites: 2 };
  assert.equal(evaluateAuditedRun({ ...base, wrapper: baseWrapper() }).ok, true);
  assert.equal(
    evaluateAuditedRun({ ...base, wrapper: { ...baseWrapper(), testTimeouts: 1 } }).ok,
    false,
  );
  assert.equal(
    evaluateAuditedRun({ ...base, wrapper: { ...baseWrapper(), selfTimeouts: 1 } }).ok,
    false,
  );
  // 回执缺失（mutator SIGKILL 挂起突变体，来不及写 end）在账平时不判红；
  // 但回执多于启动是假回执，仍要红。
  assert.equal(
    evaluateAuditedRun({ ...base, wrapper: { ...baseWrapper(), unterminated: 1, ends: 2 } }).ok,
    true,
  );
  assert.equal(evaluateAuditedRun({ ...base, wrapper: { ...baseWrapper(), ends: 5 } }).ok, false);
  assert.equal(
    evaluateAuditedRun({ ...base, signal: "SIGKILL", wrapper: baseWrapper() }).ok,
    false,
  );
  assert.equal(
    evaluateAuditedRun({ ...base, wrapper: { ...baseWrapper(), baselineOk: false } }).ok,
    false,
  );
});

test("门禁假绿 7：mutator Total 汇总列与明细对不上（历史结转/漏跑）必须判红", () => {
  const parsed = {
    totalRowKilled: 5,
    totalRowSurvived: 0,
    totalRowUncovered: 0,
    totalRowSites: 5,
    killedLines: 3,
    survivors: [],
    timeoutLines: 0,
    uncoveredLines: 0,
  };
  const r = evaluateMutationCore({
    exitCode: 0,
    parsed,
    wrapper: { ...baseWrapper(), starts: 4, ends: 4 },
    expectedSites: 3,
  });
  assert.equal(r.ok, false);
  assert.ok(
    r.problems.some((p) => p.includes("Total")),
    r.problems.join("\n"),
  );
});

test("门禁假绿 8：盲审正文谎报改动路径或样本数不符时 gradeBlindReview 一票判 ok:false", () => {
  const expected = new Map([
    ["R-1", { expectedPaths: ["src/a.ts"], expectedState: "changes" as const }],
  ]);
  const lied = gradeBlindReview({
    samples: [{ id: "R-1", snapshotState: "changes", filePaths: ["claimed-only.txt"] }],
    expectedById: expected,
    totalExpected: 1,
  });
  assert.equal(lied.ok, false);
  const missing = gradeBlindReview({ samples: [], expectedById: expected, totalExpected: 1 });
  assert.equal(missing.ok, false);
});

test("门禁假绿 9：D1 拿无关 file 的 CASE 和字符串里的 test( 凑数时必须判 error", () => {
  const normalizer = (_path: string, text: string) => ({ text, ok: true });
  const make = (caseFile: string, realTest: boolean) => ({
    base: "HEAD",
    files: [
      {
        path: "src/core/x.ts",
        status: "modified" as const,
        before: "const a = 1;\n",
        after: "const a = 2;\n",
      },
      {
        path: "scripts/breakpoints.ts",
        status: "modified" as const,
        before: "const CASES = [];\n",
        after: `const CASES = [{ feature: "新", file: ${JSON.stringify(caseFile)} }];\n`,
      },
      {
        path: "test/x.test.ts",
        status: "modified" as const,
        before: "",
        after: realTest
          ? 'test("真用例", () => {});\n'
          : "const fixture = " + JSON.stringify('test("假", () => {});') + ";\n",
      },
    ],
  });

  const bad = checkDiscipline(make("scripts/changelog.ts", false), { normalizer });
  const errs = bad.filter((v) => v.severity === "error");
  assert.equal(errs.length, 2);
  assert.ok(errs.every((v) => v.rule === "D1"));
  assert.match(errs[0]!.message, /破坏点表没长/);
  assert.match(errs[1]!.message, /测试没长/);

  const good = checkDiscipline(make("src/core/x.ts", true), { normalizer });
  assert.deepEqual(good, []);
});
