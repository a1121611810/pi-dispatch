// why 的分工与覆盖判定（可测装置）。
//
// 这一份用例钉三件事：
//   1 抽取只有一份（src/audit/report-claims.ts）：按行拆，空行不算，转义不改条数；
//   2 判定只有一份（src/audit/verdict-core.ts 的 whyCoverageOf）：**多行 why 才判覆盖**
//     （单行 why 没有「漏答第几条」这回事 ⇒ 不判）；顺序对应 ⇒ 未答点名第几条；
//   3 判据重复只记一笔、不拒单（verdict-core.ts 的 duplicateCriteria）。
//
// 离线面（会话审计 CLI）走同一份抽取与判定：这里用 normalizePiSession 钉住
// 「从孩子会话的第一条 user message 里抠出父方的 why」。
import assert from "node:assert/strict";
import { test } from "node:test";

import { parentWhyOf, reportWhyLines, whyBlockOf, whyLines } from "../src/audit/report-claims.ts";
import type { SessionEvent } from "../src/audit/types.ts";
import { duplicateCriteria, whyCoverageOf } from "../src/audit/verdict-core.ts";
import { extractReportFromText } from "../src/core/child-contract.ts";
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
  assert.deepEqual(whyCoverageOf("问一\n问二", report("答一\n答二\n答三")), {
    questions: 2,
    answers: 3,
    missing: [],
  });
});

test("覆盖判定：单行 why 不判覆盖（q=1 没有「漏答第几条」）", () => {
  // 甲方案：默认写法是一段 why ⇒ 覆盖判定只在父方确实按行提问时才有意义。
  // 单行判了只是恒真的噪音（实测默认路径上答全率 80%，那是 q=1 便宜来的）。
  assert.equal(whyCoverageOf("问一", report("答一")), undefined);
  assert.equal(whyCoverageOf("问一", report("答一\n答二\n答三")), undefined);
  assert.equal(whyCoverageOf("问一", report("")), undefined);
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

test("离线面（会话审计 CLI 这条路）：第一条 user message 里的 why 块 → 同一个覆盖判定", () => {
  // 离线面走归一化事件：父方的 why 在第一条 user message 里，
  // 孩子的报告走共享的 extractReportFromText（不另写解析）。
  const events: SessionEvent[] = [
    {
      kind: "message",
      role: "user",
      text: "干活\n<pi-dispatch-why>问一\n问二</pi-dispatch-why>",
    },
  ];
  const parentWhy = parentWhyOf(events);
  assert.equal(parentWhy, "问一\n问二");
  const child = extractReportFromText(
    '结论\n```json\n{"summary":"结论","why":"答一","assessment":"有一条限制"}\n```',
  ).report;
  assert.deepEqual(whyCoverageOf(parentWhy, child), {
    questions: 2,
    answers: 1,
    missing: [2],
  });
  // 没有 why 块（别的会话）⇒ 不判覆盖。
  assert.equal(parentWhyOf([{ kind: "message", role: "user", text: "干活" }]), undefined);
});

test("抽取：why 里的字面 \\n 也算换行（空行不算）", () => {
  // 模型常把换行写成两个字符（反斜杠 + n）——按换行算，与真换行同权。
  assert.deepEqual(whyLines("问一\\n问二"), ["问一", "问二"], "字面 \\n 也算换行");
  assert.deepEqual(
    whyLines("问一\n问二\\n问三"),
    ["问一", "问二", "问三"],
    "真换行与字面 \\n 同权",
  );
  assert.deepEqual(whyLines("问一\\n\\n问二"), ["问一", "问二"], "连续字面 \\n 的空行照旧丢掉");
  assert.deepEqual(whyLines(undefined), []);
});

test("抽取：代码片段里的字面 \\n 不算换行", () => {
  // 行内反引号 span 里的字面 \\n 是内容，不拆。
  assert.deepEqual(whyLines("改这里 `printf 'a\\nb'` 就行"), ["改这里 `printf 'a\\nb'` 就行"]);
  // 围栏代码块里的同上。
  assert.deepEqual(whyLines("说明\n```sh\nprintf 'a\\nb'\n```\n尾"), [
    "说明",
    "```sh",
    "printf 'a\\nb'",
    "```",
    "尾",
  ]);
});

test("覆盖判定：孩子用字面 \\n 分段也能算答全", () => {
  assert.deepEqual(whyCoverageOf("问一\n问二\n问三", report("答一\\n答二\\n答三")), {
    questions: 3,
    answers: 3,
    missing: [],
  });
});
