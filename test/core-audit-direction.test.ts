// core → audit 的依赖方向：core 只许走判词那两个口。
//
// 判词链的唯一实现在 src/audit/verdict.ts，core 侧适配器在 verdict-core.ts；
// 其余 audit 模块（归一化、收据采集、散文抽取）都是**离线面**的东西，
// core 依赖它们就是把「跑完之后的审计」倒灌进「跑的时候」。
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildGraph, type ImportEdge } from "./helpers/import-graph.ts";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/** core 唯一被允许依赖的两个 audit 模块。 */
const ALLOWED_AUDIT = new Set(["src/audit/verdict.ts", "src/audit/verdict-core.ts"]);

test("core 只许 import 判词那两处（audit/verdict.ts 与 verdict-core.ts）", () => {
  const edges = buildGraph(repoRoot).edges;
  const offenders = edges
    .filter((edge: ImportEdge) => {
      if (!edge.from.startsWith("src/core/")) return false;
      if (edge.to === undefined || !edge.to.startsWith("src/audit/")) return false;
      return !ALLOWED_AUDIT.has(edge.to);
    })
    .map((edge: ImportEdge) => `${edge.from} -> ${edge.to}（${edge.kind}）`);
  assert.deepEqual(offenders, [], "core 只许依赖判词那两个口，其余 audit 模块不许碰");
});

test("判词那两个口确实被用着（不是空名单）", () => {
  const used = new Set(
    buildGraph(repoRoot)
      .edges.filter((edge: ImportEdge) => edge.to !== undefined && ALLOWED_AUDIT.has(edge.to))
      .map((edge: ImportEdge) => edge.to as string),
  );
  assert.deepEqual([...used].sort(), [...ALLOWED_AUDIT].sort(), "判词那两个口都该有依赖者");
});

test("core/child.ts 不许 import 任何 ../audit/ 模块（判词已经脱离它）", () => {
  // child.ts 曾经为了「保持既有 import 路径不变」把判词整块再导出一遍——
  // 那是对外的过河拆桥：core 里于是没有任何一个函数真的需要 audit，
  // 却凭空多出一条 core → audit 的边。判词的使用方（engine / registry / index）
  // 现在各自直接 import 判词那两个口。
  const edges = buildGraph(repoRoot).edges;
  const offenders = edges
    .filter((edge: ImportEdge) => {
      if (edge.from !== "src/core/child.ts") return false;
      return edge.to !== undefined && edge.to.startsWith("src/audit/");
    })
    .map((edge: ImportEdge) => `${edge.from} -> ${edge.to}（${edge.kind}）`);
  assert.deepEqual(offenders, [], "child.ts 不许碰 audit：判词的使用方各自直接 import");
});
