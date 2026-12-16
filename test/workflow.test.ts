import assert from "node:assert/strict";
import { test } from "node:test";

import { projectWorkflow } from "../src/core/workflow.ts";

test("workflow：跨轮事件按 (round, seq) 去重，两轮各自从 seq=1 起都保留", () => {
  const nodes = projectWorkflow([
    {
      v: 1,
      seq: 1,
      at: 1000,
      taskId: "t",
      round: 1,
      kind: "plan",
      root: [
        { id: "a", title: "步骤A", status: "active", history: [] },
        { id: "b", title: "步骤B", status: "pending", history: [] },
      ],
      note: "R1 计划",
    },
    {
      v: 1,
      seq: 2,
      at: 2000,
      taskId: "t",
      round: 1,
      kind: "revise",
      patches: [{ id: "a", status: "pending", note: "R1 打回" }],
      note: "R1 修订",
    },
    {
      v: 1,
      seq: 1,
      at: 3000,
      taskId: "t",
      round: 2,
      kind: "revise",
      patches: [{ id: "a", status: "done", note: "R2 完成" }],
      note: "R2 修订",
    },
  ]);
  const a = nodes.find((node) => node.id === "a")!;
  assert.equal(a.status, "done", "R2 的修订没有被当作 R1 重放丢弃");
  assert.deepEqual(
    a.history.map((rev) => rev.round),
    [1, 2],
    "两轮修订都在历史里",
  );
  assert.deepEqual(
    a.history.map((rev) => rev.note),
    ["R1 打回", "R2 完成"],
  );
});

test("workflow：同一轮同一 seq 重放仍然幂等不重复打补丁", () => {
  const nodes = projectWorkflow([
    {
      v: 1,
      seq: 1,
      at: 1000,
      taskId: "t",
      round: 1,
      kind: "plan",
      root: [{ id: "a", title: "步骤A", status: "active", history: [] }],
      note: "计划",
    },
    {
      v: 1,
      seq: 2,
      at: 2000,
      taskId: "t",
      round: 1,
      kind: "revise",
      patches: [{ id: "a", status: "done", note: "完成" }],
      note: "完成",
    },
    {
      v: 1,
      seq: 2,
      at: 3000,
      taskId: "t",
      round: 1,
      kind: "revise",
      patches: [{ id: "a", status: "pending", note: "重复" }],
      note: "重复 seq",
    },
  ]);
  assert.equal(nodes[0]!.status, "done");
  assert.equal(nodes[0]!.history.length, 1);
});
