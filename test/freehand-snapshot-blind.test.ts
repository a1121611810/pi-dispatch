// 离线盲审重台架层（integration 慢层）：只保留 runBlind 全量随机台架验证（单次约数秒）。
// 毫秒级 BlindGate 状态机与 gradeBlindReview/gradeBlindUndo 负控规则已移至快层 test/blind-gate-rules.test.ts。
// 真模型盲测（盲测 A 路由核对 / 盲测 B pi 对照）归手动入口 pnpm test:mode --suite blind-route / blind-ab。
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { runBlind } from "../scripts/freehand-snapshot-blind.ts";

test("runBlind 小规模 all：8+8 全过，scores.json 先写盘、key 权限 0600、随机类别打乱但每类数量正确", async () => {
  const res = await runBlind({
    part: "all",
    reviewCount: 8,
    undoCount: 8,
    seed: 12345,
    keepDir: true,
  });
  const baseDir = res.baseDir;
  try {
    assert.equal(res.ok, true);
    assert.equal(res.report.review?.passed, 8);
    assert.equal(res.report.review?.total, 8);
    assert.equal(res.report.undo?.passed, 8);
    assert.equal(res.report.undo?.total, 8);
    assert.equal(existsSync(path.join(baseDir, "scores.json")), true);
    assert.equal(existsSync(path.join(baseDir, "key", "sealed-plan.json")), true);
    assert.equal(statSync(path.join(baseDir, "key", "sealed-plan.json")).mode & 0o777, 0o600);
    const key = JSON.parse(readFileSync(path.join(baseDir, "key", "sealed-plan.json"), "utf8")) as {
      review: Record<string, string>;
      undo: Record<string, string>;
    };
    assert.equal(Object.keys(key.review).length, 8);
    assert.equal(Object.keys(key.undo).length, 8);
    for (const stat of res.report.review?.byCategory ?? []) {
      assert.equal(stat.total, 2);
      assert.equal(stat.passed, 2);
    }
    for (const stat of res.report.undo?.byCategory ?? []) {
      assert.equal(stat.total, 2);
      assert.equal(stat.passed, 2);
    }
    assert.equal(existsSync(baseDir), true, "keepDir=true 时目录保留");
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
  assert.equal(existsSync(baseDir), false);
});

test("runBlind 固定 seed 两次运行分类统计结果确定性一致（默认清理临时目录）", async () => {
  const a = await runBlind({ part: "all", reviewCount: 8, undoCount: 8, seed: 777 });
  const b = await runBlind({ part: "all", reviewCount: 8, undoCount: 8, seed: 777 });
  assert.equal(a.ok && b.ok, true);
  assert.deepEqual(a.report.review?.byCategory, b.report.review?.byCategory);
  assert.deepEqual(a.report.undo?.byCategory, b.report.undo?.byCategory);
  assert.deepEqual(a.report.review?.passed, b.report.review?.passed);
  assert.deepEqual(a.report.undo?.passed, b.report.undo?.passed);
  assert.equal(existsSync(a.baseDir), false, "未传 keepDir 时盲测结束自动清理临时目录");
});
