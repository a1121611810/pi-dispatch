// why 的分工与覆盖判定（可测装置）。
//
// 这一份用例钉三件事：
//   1 抽取只有一份（src/audit/report-claims.ts）：按行拆，空行不算，转义不改条数；
//   2 判定只有一份（src/audit/verdict-core.ts 的 whyCoverageOf）：顺序对应 ⇒ 未答点名第几条；
//   3 判据重复只记一笔、不拒单（verdict-core.ts 的 duplicateCriteria）。
//
// 离线面（会话审计 CLI）走同一份抽取与判定：这里用 normalizePiSession 钉住
// 「从孩子会话的第一条 user message 里抠出父方的 why」。
import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizePiSession } from "../src/audit/normalize-pi-session.ts";
import { reportWhyLines, whyBlockOf, whyLines } from "../src/audit/report-claims.ts";
import { duplicateCriteria, whyCoverageOf } from "../src/audit/verdict-core.ts";
import type { ChildReport } from "../src/core/delivery-types.ts";
import { dupCriteriaHint, whyCoverageHint } from "../src/index.ts";

/** 造一份孩子报告（只有三段必填）。 */
function report(why: string): ChildReport {
  return { summary: "结论", why, assessment: "有一条限制" };
}

test("抽取：why 按行拆，空行不算", () => {
  assert.deepEqual(whyLines("问一\n\n  \n问二"), ["问一", "问二"]);
  assert.deepEqual(whyLines(undefined), []);
  assert.deepEqual(reportWhyLines(report("答一\n\n答二")), ["答一", "答二"]);
});

test("抽取：user message 里的 why 块转义后条数不变（离线面与在线面同数）", () => {
  const block = whyBlockOf("干活\n<pi-dispatch-why>问一 & 问二\n问三</pi-dispatch-why>");
  assert.equal(block, "问一 & 问二\n问三");
  assert.equal(whyLines(block).length, 2, "转义不改行数 ⇒ 两边算出的问题条数一致");
  assert.equal(whyBlockOf("没有 why 块"), undefined);
});

test("覆盖判定：回应少于问题时点名缺的是第几条", () => {
  const coverage = whyCoverageOf("问一\n问二\n问三", report("答一\n答二"));
  assert.deepEqual(coverage, { questions: 3, answers: 2, missing: [3] });
});

test("覆盖判定：回应条数够（或多）就是答全", () => {
  assert.deepEqual(whyCoverageOf("问一\n问二", report("答一\n答二")), {
    questions: 2,
    answers: 2,
    missing: [],
  });
  assert.deepEqual(whyCoverageOf("问一", report("答一\n答二\n答三")), {
    questions: 1,
    answers: 3,
    missing: [],
  });
});

test("覆盖判定：没给 why 就不判（不造 0/0 的假结论）", () => {
  assert.equal(whyCoverageOf(undefined, report("答一")), undefined);
  assert.equal(whyCoverageOf("", report("答一")), undefined);
});

test("判据重复：既在 why 又在 done_when 的判据要记一笔（不拒单）", () => {
  const checks = [{ criterion: "门禁全绿" }, { criterion: "类型检查通过" }];
  assert.deepEqual(duplicateCriteria("先确保门禁全绿，再看别的\n别的", checks), ["门禁全绿"]);
  assert.deepEqual(duplicateCriteria("只提动机，不提判据", checks), []);
  // 标点不同也算同一条（比较时抹掉标点与空白）。
  assert.deepEqual(duplicateCriteria("门禁全绿，勿忘", checks), ["门禁全绿"]);
});

test("回执文案：覆盖与判据重复都点给父方看", () => {
  assert.equal(
    whyCoverageHint({ questions: 3, answers: 2, missing: [3] }),
    "|why 覆盖：3 问，答了 2 问（未答第 3 条）",
  );
  assert.equal(
    whyCoverageHint({ questions: 2, answers: 2, missing: [] }),
    "|why 覆盖：2 问，答了 2 问",
  );
  assert.match(dupCriteriaHint(["门禁全绿"]), /门禁全绿/);
  assert.match(dupCriteriaHint(["门禁全绿"]), /只留一处/);
});

test("离线面：从孩子会话的第一条 user message 里抠出父方的 why 并算覆盖", () => {
  const lines = [
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: "干活\n<pi-dispatch-why>问一\n问二</pi-dispatch-why>",
          },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: '结论\n```json\n{"summary":"结论","why":"答一","assessment":"有一条限制"}\n```',
          },
        ],
      },
    }),
  ];
  const normalized = normalizePiSession(lines);
  assert.equal(normalized.parentWhy, "问一\n问二");
  assert.deepEqual(whyCoverageOf(normalized.parentWhy, normalized.claimsReport), {
    questions: 2,
    answers: 1,
    missing: [2],
  });
});
