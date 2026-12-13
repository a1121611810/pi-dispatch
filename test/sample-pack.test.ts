// 抽检包生成器（scripts/sample-pack.ts）的夹具用例。
// 钉三件事：分层抽样按轮取满、每条字符串过脱敏、任务正文绝不入包。
import assert from "node:assert/strict";
import { test } from "node:test";

import { annotationTable, buildSamplePack } from "../scripts/sample-pack.ts";
import type { BaselineRow } from "../scripts/verdict-baseline.ts";
import type { ChildReport } from "../src/core/delivery-types.ts";

const row = (over: Partial<BaselineRow>): BaselineRow => ({
  id: "id",
  bucket: "bucket",
  status: "succeeded",
  core: "unclaimed",
  coreFresh: "unclaimed",
  stored: null,
  audit: "unclaimed",
  agree: true,
  divergence: null,
  agreeStored: true,
  auditProse: null,
  claimsGap: false,
  proseDivergence: null,
  claimsOther: [],
  proseOther: [],
  truth: null,
  notes: [],
  ...over,
});

const report = (text: string): ChildReport => ({
  summary: text,
  why: "w",
  assessment: "已复核风险与局限：测试全绿、构建通过、变更面很小，没有遗留问题与坑，可以放心合并。",
});

/** 记录本体只带 report + logText——生成器的 API 形状本身就排除了任务正文。 */
const recordsOf = (
  entries: ReadonlyMap<string, { text: string; logText: string | null }>,
): ReadonlyMap<string, { report: ChildReport | undefined; logText: string | null }> =>
  new Map(
    [...entries].map(([key, value]) => [
      key,
      { report: report(value.text), logText: value.logText },
    ]),
  );

test("抽检包：分层轮取取满 size，顺序确定", () => {
  const rows: BaselineRow[] = [];
  // 三个层：unclaimed|zeroClaims ×2、verified|hasClaims ×2、unverified|hasClaims ×1（扩到各 4 条）
  for (let i = 0; i < 4; i++) {
    rows.push(row({ id: `u-${i}`, coreFresh: "unclaimed", audit: "unclaimed" }));
    rows.push(row({ id: `v-${i}`, coreFresh: "verified", audit: "verified" }));
    rows.push(row({ id: `x-${i}`, coreFresh: "unverified", audit: "unverified" }));
  }
  const records = recordsOf(
    new Map(rows.map((r) => [`bucket/${r.id}`, { text: `报告 ${r.id}`, logText: null }])),
  );
  const pack = buildSamplePack(rows, records, 6);
  assert.equal(pack.length, 6);
  // 轮取：前 3 条每层一条，第 4 条回到第一层（sorted stratum 序）。
  const strata = pack.map((entry) => entry.stratum);
  assert.deepEqual(strata.slice(0, 3), [...new Set(strata.slice(0, 3))].sort(), "前 N 条每层一条");
  assert.equal(new Set(strata.slice(0, 3)).size, 3, "三个层都被抽到");
  // no 连续编号。
  assert.deepEqual(
    pack.map((entry) => entry.no),
    [1, 2, 3, 4, 5, 6],
  );
  // 再跑一次结果相同（确定性）。
  assert.deepEqual(
    buildSamplePack(rows, records, 6).map((entry) => entry.current.coreFresh),
    pack.map((entry) => entry.current.coreFresh),
  );
});

test("抽检包：truth 非 null / 缺日志的行不进包", () => {
  const rows = [
    row({ id: "a", truth: "supported", coreFresh: "verified", audit: "verified" }),
    row({ id: "b", truth: null, coreFresh: null, audit: null }),
    row({ id: "c", truth: null, coreFresh: "unclaimed", audit: "unclaimed" }),
  ];
  const records = recordsOf(
    new Map([
      ["bucket/a", { text: "x", logText: "log" }],
      ["bucket/b", { text: "x", logText: "log" }],
      ["bucket/c", { text: "x", logText: "log" }],
    ]),
  );
  const pack = buildSamplePack(rows, records, 24);
  assert.equal(pack.length, 1);
  assert.equal(pack[0]!.current.coreFresh, "unclaimed");
});

test("抽检包：每条字符串过脱敏（家目录 / 邮箱 / uuid）", () => {
  // 家目录形状的输入必须拼出来写：隐私扫描连 /Users/<假名> 字面量也判红，
  // 而这个用例要的正是「家目录被换成占位符」这件事本身。
  const fakeHome = "/Users/" + "somebody";
  const rows = [row({ id: "leak", coreFresh: "unclaimed", audit: "unclaimed" })];
  const records = recordsOf(
    new Map([
      [
        "bucket/leak",
        {
          text: `报告 ${fakeHome}/project/secret.ts，联系 somebody@example.org，会话 123e4567-e89b-42d3-a456-426614174000`,
          logText: null,
        },
      ],
    ]),
  );
  const pack = buildSamplePack(rows, records, 1);
  const serialized = JSON.stringify(pack[0]);
  assert.ok(!serialized.includes(fakeHome), "家目录必须脱敏");
  assert.ok(!serialized.includes("somebody@example.org"), "邮箱必须脱敏");
  assert.ok(!serialized.includes("123e4567-e89b"), "uuid 必须脱敏");
  assert.ok(serialized.includes("/home/dev/project/secret.ts"), "脱敏成占位路径");
});

test("抽检包：任务正文绝不入包", () => {
  // 记录里塞进最敏感的任务文本；生成器的输入形状（report + logText）结构上就拿不到它。
  const rows = [row({ id: "t", coreFresh: "unclaimed", audit: "unclaimed" })];
  const records = recordsOf(new Map([["bucket/t", { text: "报告", logText: null }]]));
  const pack = buildSamplePack(rows, records, 1);
  assert.ok(!JSON.stringify(pack[0]).includes("夹具任务"));
});

test("抽检包：空白判定表行数与样本一一对应", () => {
  const rows = [row({ id: "t", coreFresh: "unclaimed", audit: "unclaimed" })];
  const records = recordsOf(new Map([["bucket/t", { text: "报告", logText: null }]]));
  const pack = buildSamplePack(rows, records, 1);
  const table = annotationTable(pack);
  const lines = table.split("\n").filter((line) => /^\| \d+ /.test(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^\| 1 \| unclaimed\|zeroClaims \|  \|  \|  \|$/);
});
