// 运行期依赖方向的静态检查。
//
// 为什么只查**值**依赖：`import type` 擦除后不产生加载顺序，类型环不会在运行时出事；
// 值依赖成环才是真问题（初始化顺序、单测互链）。
//
// 为什么先断言「扫描器没漏读」：图空 ⇒ 无环 ⇒ 假绿。所以先钉住
//「每条相对说明符都解析到真实文件」，扫描器坏了先红在这一条。
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildGraph, findCycles, type Graph, type ImportEdge } from "./helpers/import-graph.ts";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..");

function graph(): Graph {
  return buildGraph(repoRoot);
}

test("扫描器没漏读：每条相对说明符都解析到真实文件", () => {
  const unresolved = graph().edges.filter(
    (edge: ImportEdge) => edge.to === undefined && edge.specifier.startsWith("."),
  );
  assert.deepEqual(
    unresolved.map((edge: ImportEdge) => `${edge.from} -> ${edge.specifier}`),
    [],
    "有相对说明符解析不到文件——扫描器漏读了，图不可信",
  );
});

test("运行期依赖无环：src 的值 import 图里没有环", () => {
  const cycles = findCycles(graph(), ["value"]);
  assert.deepEqual(
    cycles.map((cycle: string[]) => cycle.join(" -> ")),
    [],
    "值依赖成环：模块加载顺序开始互相等",
  );
});

test("完整依赖图无环：类型边也算进来（值 + 类型合并）", () => {
  const cycles = findCycles(graph(), ["value", "type"]);
  assert.deepEqual(
    cycles.map((cycle: string[]) => cycle.join(" -> ")),
    [],
    "类型边也成环：依赖方向拧着，改一处牵一片（拆分前这里有 11 条）",
  );
});

test("依赖方向：core 不许依赖 index / tui / playbook", () => {
  const forbidden = graph().edges.filter((edge: ImportEdge) => {
    if (!edge.from.startsWith("src/core/")) return false;
    if (edge.to === undefined) return false;
    return (
      edge.to === "src/index.ts" || edge.to === "src/tui.ts" || edge.to.startsWith("src/playbook/")
    );
  });
  assert.deepEqual(
    forbidden.map((edge: ImportEdge) => `${edge.from} -> ${edge.to}`),
    [],
    "core 是下层，不许回头依赖入口层 / 展示层 / playbook",
  );
});
