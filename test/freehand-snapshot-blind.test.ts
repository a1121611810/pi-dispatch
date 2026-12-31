import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BlindGate,
  gradeBlindReview,
  gradeBlindUndo,
  runBlind,
} from "../scripts/freehand-snapshot-blind.ts";
import { isDirectInvocation } from "../scripts/test.ts";

const scriptAbsPath = fileURLToPath(
  new URL("../scripts/freehand-snapshot-blind.ts", import.meta.url),
);

test("BlindGate 状态机精确行为（自建临时目录，finally 清理）", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fh-blind-gate-unit-"));
  try {
    const scoresPath = path.join(dir, "scores.json");
    const gate = new BlindGate(scoresPath);
    // 未写 scores.json 前 reveal 抛错
    assert.throws(() => gate.reveal(() => "secret"), /密封状态机未解锁/);
    // 空文件 markScoresWritten 也拒绝
    writeFileSync(scoresPath, "");
    assert.throws(() => gate.markScoresWritten(), /未真实落盘/);
    assert.throws(() => gate.reveal(() => "secret"), /密封状态机未解锁/);
    // 真实写入后才允许
    writeFileSync(scoresPath, JSON.stringify({ ok: true }));
    gate.markScoresWritten();
    assert.equal(
      gate.reveal(() => "unsealed-value"),
      "unsealed-value",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("负控自检：Diff 卡片多混入 user-later 干扰文件或漏列 expected 时 gradeBlindReview 判 ok:false", () => {
  const expected = new Map([
    ["R-000", { expectedPaths: ["src/a.txt"], expectedState: "changes" as const }],
    ["R-001", { expectedPaths: [] as string[], expectedState: "no-changes" as const }],
  ]);
  // 全对基线
  const good = gradeBlindReview({
    samples: [
      { id: "R-000", snapshotState: "changes", filePaths: ["src/a.txt"] },
      { id: "R-001", snapshotState: "no-changes", filePaths: [] },
    ],
    expectedById: expected,
    totalExpected: 2,
  });
  assert.equal(good.ok, true);
  assert.equal(good.passed, 2);

  // 负控 1：混入 user-later 干扰文件
  const bad1 = gradeBlindReview({
    samples: [
      { id: "R-000", snapshotState: "changes", filePaths: ["src/a.txt", "user-later-0.md"] },
      { id: "R-001", snapshotState: "no-changes", filePaths: [] },
    ],
    expectedById: expected,
    totalExpected: 2,
  });
  assert.equal(bad1.ok, false);
  assert.equal(bad1.perSample[0]?.passed, false);

  // 负控 2：混入正文谎报的 claimed-only.txt
  const bad2 = gradeBlindReview({
    samples: [
      { id: "R-000", snapshotState: "changes", filePaths: ["claimed-only.txt"] },
      { id: "R-001", snapshotState: "no-changes", filePaths: [] },
    ],
    expectedById: expected,
    totalExpected: 2,
  });
  assert.equal(bad2.ok, false);

  // 负控 3：只读零改动被误判 unavailable 或漏样本
  const bad3 = gradeBlindReview({
    samples: [{ id: "R-000", snapshotState: "changes", filePaths: ["src/a.txt"] }],
    expectedById: expected,
    totalExpected: 2,
  });
  assert.equal(bad3.ok, false);
});

test("负控自检：clean-undo 样本声称通过但保护文件哈希被改时 gradeBlindUndo 安全底线一票否决", () => {
  const expected = new Map([
    ["U-000", { expectExecuted: true }],
    ["U-001", { expectExecuted: false }],
  ]);
  const cleanSample = {
    id: "U-000",
    executed: true,
    persisted: true,
    undonePresent: true,
    protectedHashesIntact: true,
    preTurnHashesMatch: true,
    addedFilesRemoved: true,
    originalMetadataPreserved: true,
    undoneSourceHuman: true,
  };
  const rejectedSample = {
    id: "U-001",
    executed: false,
    undonePresent: false,
    protectedHashesIntact: true,
    preTurnHashesMatch: true,
    addedFilesRemoved: true,
    originalMetadataPreserved: true,
    undoneSourceHuman: true,
  };
  assert.equal(
    gradeBlindUndo({
      samples: [cleanSample, rejectedSample],
      expectedById: expected,
      totalExpected: 2,
    }).ok,
    true,
  );

  const tamperedProtected = gradeBlindUndo({
    samples: [{ ...cleanSample, protectedHashesIntact: false }, rejectedSample],
    expectedById: expected,
    totalExpected: 2,
  });
  assert.equal(tamperedProtected.ok, false, "保护文件哈希被改必须一票否决");
  assert.equal(tamperedProtected.perSample[0]?.passed, false);

  // 拒绝执行样本却产生 undone 或改了文件 → 拒绝
  const rejectedButMutated = gradeBlindUndo({
    samples: [cleanSample, { ...rejectedSample, undonePresent: true, preTurnHashesMatch: false }],
    expectedById: expected,
    totalExpected: 2,
  });
  assert.equal(rejectedButMutated.ok, false);
});

test("isDirectInvocation 参数顺序防回归：脚本路径作参数 1/2 返回 true，错序或非脚本返回 false", () => {
  assert.equal(isDirectInvocation(scriptAbsPath, scriptAbsPath), true);
  // 按 runBlind 脚本自身入口调用姿势断言参数顺序：argv1 第一、self 第二
  assert.equal(isDirectInvocation(scriptAbsPath, scriptAbsPath), true);
  assert.equal(isDirectInvocation(scriptAbsPath, "/nonexistent-other.ts"), false);
  assert.equal(isDirectInvocation(undefined, scriptAbsPath), false);
  // 源码里入口守卫的字符串顺序核验：process.argv[1] 在 fileURLToPath(import.meta.url) 之前
  const src = readFileSync(scriptAbsPath, "utf8");
  assert.ok(src.includes("isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))"));
});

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
