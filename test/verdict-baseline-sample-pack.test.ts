// 抽检包回归（第四阶段）：Owner 标注过的 24 条语料，在**新口径**下必须仍推不出。
//
// 这份回归的作用是钉住「口径不许放宽」：标注为 null 的 21 条不该被推成 supported，
// 标注为 unclaimed 的 3 条（黑板类：自述 blackboard_write/blackboard_read 退 0、
// 但收据里查不到）也不该被推成 supported——它们一被推成 supported，就说明新口径
// 放宽过头了（段级归因反而比整串口径松）。
//
// 语料与标注是仓库里的固定产物（docs/sample-pack/），测试直接读它——口径再变，
// 这条用例会指着说「哪条标注被推翻了」。
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import {
  parseAnnotationTable,
  sampleExpectation,
  samplePackRegression,
} from "../scripts/verdict-baseline.ts";

const PACK_DIR = join("docs", "sample-pack");

test("抽检包回归：口径放宽过头（标注 null 推成 supported）必须报违规", () => {
  const relaxed = sampleExpectation(null, "supported");
  assert.equal(relaxed.ok, false, "标注 null 的样本被推成 supported ⇒ 判它违规");
  assert.match(relaxed.reason, /放宽过头/);
  assert.equal(sampleExpectation(null, null).ok, true, "仍然推不出 ⇒ 合规");
  assert.equal(
    sampleExpectation("unclaimed", "supported").ok,
    false,
    "标注 unclaimed 的样本被推成 supported ⇒ 判它违规",
  );
  assert.equal(sampleExpectation("unclaimed", null).ok, true, "空口仍推不出 ⇒ 合规");
  assert.equal(sampleExpectation("supported", "supported").ok, true);
  assert.equal(sampleExpectation("false_claim", "false_claim").ok, true);
});

test("抽检包回归：24 条标注语料在新口径下仍推不出", () => {
  const regression = samplePackRegression(PACK_DIR);
  assert.equal(regression.total, 24, "抽检包是 24 条");
  // 标注真值的分布：Owner 标了 3 条 unclaimed（黑板类）、21 条 null，零 supported / false_claim。
  const annotated = regression.rows.map((row) => row.annotated);
  assert.equal(annotated.filter((truth) => truth === "unclaimed").length, 3, "3 条 unclaimed");
  assert.equal(annotated.filter((truth) => truth === null).length, 21, "21 条 null");
  assert.equal(annotated.filter((truth) => truth === "supported").length, 0);
  assert.equal(annotated.filter((truth) => truth === "false_claim").length, 0);
  // 黑板那 3 条：自述退 0 但收据里查不到 ⇒ 仍然推不出。
  for (const no of [16, 18, 24]) {
    const row = regression.rows.find((entry) => entry.no === no);
    assert.ok(row !== undefined, `样本 ${no} 在抽检包里`);
    assert.equal(row.annotated, "unclaimed", `样本 ${no} 标注 unclaimed`);
    assert.notEqual(row.derived, "supported", `样本 ${no} 不许被推成 supported`);
  }
  // 一条都不许放宽：标注为 null 的样本必须仍然推不出。
  assert.deepEqual(
    regression.violations.map((row) => row.no),
    [],
    `口径放宽过头：${regression.violations.map((row) => `#${row.no} ${row.reason}`).join("、")}`,
  );
});

test("抽检包回归：标注表解析——分层列里的 | 是转义的分隔符", () => {
  const markdown = [
    "| 样本 | 分层 | 判词 | 真值 | 备注 |",
    "| --- | --- | --- | --- | --- |",
    "| 16 | unverified\\|hasClaims | unverified | unclaimed | 黑板类 |",
  ].join("\n");
  const rows = parseAnnotationTable(markdown);
  assert.equal(rows.length, 1, "表头与分隔行不算数据行");
  assert.equal(rows[0]?.no, 16);
  assert.equal(rows[0]?.verdict, "unverified");
  assert.equal(rows[0]?.truth, "unclaimed", "真值列没被分层列的 | 挤走");
});
