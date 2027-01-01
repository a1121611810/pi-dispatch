// 离线盲审纯规则与负控快层（pure）：毫秒级状态机、Diff/Undo 判分负控与入口参数自检。
// 重台架 runBlind 留在慢层 test/freehand-snapshot-blind.test.ts；真模型盲测走 pnpm test:mode --suite。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkBlindArtifactDir, findArtifactSecrets } from "../scripts/blind-artifact-scan.ts";
import { BlindGate, gradeBlindReview, gradeBlindUndo } from "../scripts/freehand-snapshot-blind.ts";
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

test("盲测报告扩展与负控：Wilson 区间/配对完整数计算、缺密封计划抛错、产物含模拟 token 被隐私规则拦截", async () => {
  const { summarizeBlindAbExtra, wilson95Interval } =
    await import("../scripts/blind-ab-summary.ts");
  const { unblindAndJudgeBlindBackend } = await import("../scripts/blind-backend-check.ts");
  const { scanText } = await import("../scripts/privacy.ts");

  assert.deepEqual(wilson95Interval(5, 5), [0.5655, 1]); // 5/5 全过上界为 1、下界 < 1 不虚报 100% 确定
  const s = summarizeBlindAbExtra({
    pairsTotal: 20,
    completePairs: 18,
    infraFailedTotal: 2,
    piAssigned: 20,
    piSucceeded: 15,
    freehandAssigned: 20,
    freehandSucceeded: 10,
  });
  assert.equal(s.completePairs, 18);
  assert.equal(s.infraFailedTotal, 2);
  assert.ok(s.wilson95.pi[0] < 0.75 && s.wilson95.pi[1] > 0.75);
  assert.ok(s.wilson95.freehand[0] < s.wilson95.pi[0]);

  assert.throws(() =>
    unblindAndJudgeBlindBackend("/nonexistent-sealed-plan-does-not-exist.json", {}, 0),
  );

  const fakeTokenText = JSON.stringify({
    answer: `token is ${"sk-" + "1234567890abcdef"} inside report`,
  });
  const hits = scanText(fakeTokenText, "fake-blind-report.json");
  assert.ok(
    hits.some((h) => h.kind.startsWith("secret")),
    "模拟 openai token 必须被 scanText 抓到",
  );
  assert.deepEqual(
    scanText(JSON.stringify({ answer: "clean report without secrets" }), "clean.json"),
    [],
  );
});

test("U6 脱敏扫描：只拦 secret 命中，放过路由名与路径", () => {
  const routeOnly = JSON.stringify({
    model: ["testvendor", ["group", "private-route"].join("/")].join("/"),
    dir: ["", "Users", "somebody123", "work"].join("/"),
  });
  assert.deepEqual(findArtifactSecrets(routeOnly, "route-only.json"), []);
  const fakeKey = "sk-" + "1234567890abcdef";
  const withSecret = `model group route ok\n{\n  "answer": "${fakeKey}"\n}`;
  const hits = findArtifactSecrets(withSecret, "answer.txt");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.kind, "secret:openai-key");
  assert.equal(hits[0]?.line, 3);
});

test("U6 脱敏扫描：目录扫描检出模拟 token 时退出码非零、干净目录为 0，报告不回显原文", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pd-blind-scan-"));
  try {
    const pack = path.join(dir, "blind-packs", "pair-000", "A");
    mkdirSync(pack, { recursive: true });
    writeFileSync(path.join(dir, "report.json"), JSON.stringify({ model: "group/example" }));
    writeFileSync(path.join(pack, "answer.txt"), "clean answer");
    writeFileSync(path.join(pack, "x.png"), `sk-${"1234567890abcdef"}`);
    assert.deepEqual(checkBlindArtifactDir(dir), { exitCode: 0, report: "" });

    const token = "sk-" + "abcdef123456789";
    writeFileSync(path.join(pack, "delivery.diff"), `line1\nline2\n+ ${token}\n`);
    const dirty = checkBlindArtifactDir(dir);
    assert.equal(dirty.exitCode, 1, "含模拟 token 的产物目录必须给非零退出码");
    assert.match(dirty.report, /delivery\.diff:3 \[secret:openai-key\]/);
    assert.ok(!dirty.report.includes(token), "脱敏报告不得包含 token 原文");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
