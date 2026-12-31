import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildFreehandReview,
  executeFreehandReviewCommand,
  formatFreehandReviewText,
  parseFreehandReviewArgs,
  pickTaskByIdOrPrefix,
  sanitizeReviewReason,
  type FreehandReviewCard,
  type FreehandReviewRunnerDeps,
} from "../src/core/freehand-review.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { isRestorableRecord } from "../src/core/storage/paths.ts";
import { createFreehandStreamParser } from "../src/host/freehand-protocol.ts";

const SHA_B = "b".repeat(40);
const SHA_E = "e".repeat(40);

function mkTask(id: string, extra: Partial<TaskRecord> = {}): TaskRecord {
  return { id, task: "task-" + id, status: "succeeded", ...extra } as TaskRecord;
}

function mkAnchor(overrides: Partial<NonNullable<TaskRecord["freehandSnapshot"]>> = {}) {
  return {
    sessionDir: "/tmp/fh-sess",
    commit: SHA_B,
    end: SHA_E,
    entryCount: 1,
    ...overrides,
  };
}

function baseSnapRecord(): TaskRecord {
  return {
    id: "rec-snap-001",
    status: "succeeded",
    task: "snap task",
    backend: "freehand",
    externalRef: { externalId: "sess-1", sessionDir: "/tmp/fh-sess" },
    freehandSnapshot: mkAnchor(),
  };
}

test("快照审查卡：有文件改动判 changes 且统计由 files 重算求和", () => {
  const card = buildFreehandReview({
    taskId: "task-abcdefgh",
    status: "succeeded",
    diffOutcome: {
      ok: true,
      files: [
        { path: "a.ts", status: "M", binary: false, added: 3, deleted: 1 },
        { path: "b.bin", status: "M", binary: true, added: 0, deleted: 0 },
      ],
      cut: true,
      totalAdded: 999,
      totalDeleted: 888,
      totalFiles: 77,
    },
  });
  assert.equal(card.kind, "freehand-snapshot-diff");
  assert.equal(card.schemaVersion, 1);
  assert.equal(card.reviewKind, "freehand-snapshot-diff");
  assert.equal(card.taskId, "task-abcdefgh");
  assert.equal(card.status, "succeeded");
  assert.equal(card.snapshotState, "changes");
  assert.equal(card.files.length, 2);
  assert.equal(card.totalFiles, 2);
  assert.equal(card.totalAdded, 3);
  assert.equal(card.totalDeleted, 1);
  assert.equal(card.cut, true);
  assert.equal("unavailableReason" in card, false);
  assert.ok(card.notes.length >= 1);
  assert.ok(card.notes[0]!.includes("非模型自述判词"));
  assert.ok(!card.notes[0]!.includes("verified") && !card.notes[0]!.includes("已核实"));
});

test("快照审查卡：有效空 files 判 no-changes 且不标 unavailableReason", () => {
  const card = buildFreehandReview({
    taskId: "t1",
    status: "done",
    diffOutcome: { ok: true, files: [], cut: false },
  });
  assert.equal(card.snapshotState, "no-changes");
  assert.deepEqual(card.files, []);
  assert.equal(card.totalFiles, 0);
  assert.equal(card.totalAdded, 0);
  assert.equal(card.totalDeleted, 0);
  assert.equal(card.cut, false);
  assert.equal(card.unavailableReason, undefined);
});

test("快照审查卡：缺锚判 unavailable 且 files 与统计为空", () => {
  const card = buildFreehandReview({
    taskId: "t1",
    status: "done",
    diffOutcome: { anchorMissing: true },
  });
  assert.equal(card.snapshotState, "unavailable");
  assert.deepEqual(card.files, []);
  assert.equal(card.totalFiles, 0);
  assert.equal(card.totalAdded, 0);
  assert.equal(card.totalDeleted, 0);
  assert.equal(card.cut, false);
  assert.equal(typeof card.unavailableReason, "string");
  assert.ok(card.unavailableReason !== undefined && card.unavailableReason.length > 0);
});

test("快照审查卡：diff ok:false 带 reason 时脱敏路径与双向/控制字符", () => {
  const card = buildFreehandReview({
    taskId: "t1",
    status: "done",
    diffOutcome: {
      ok: false,
      code: "invalid-checkpoint",
      reason: "fatal\u0007 失败\n对象不存在 /tmp/private-dir/abc \u202Eevil\u202C end",
    },
  });
  assert.equal(card.snapshotState, "unavailable");
  assert.equal(card.unavailableReason, "fatal 失败 对象不存在 <路径> evil end");
  assert.deepEqual(card.files, []);
  assert.equal(card.totalFiles, 0);
  assert.equal(card.totalAdded, 0);
  assert.equal(card.totalDeleted, 0);
  assert.equal(card.cut, false);
});

test("快照审查卡：diff ok:false 无 reason 时用 code 作为原因", () => {
  const card = buildFreehandReview({
    taskId: "t1",
    status: "done",
    diffOutcome: { ok: false, code: "no-snapshot-store" },
  });
  assert.equal(card.snapshotState, "unavailable");
  assert.equal(card.unavailableReason, "no-snapshot-store");
});

test("快照审查卡 skippedParams 仅在非空时复制保留", () => {
  const withSkip = buildFreehandReview({
    taskId: "t1",
    status: "done",
    skippedParams: ["usageBudget", "auditOnComplete"],
    diffOutcome: { ok: true, files: [], cut: false },
  });
  assert.deepEqual(withSkip.skippedParams, ["usageBudget", "auditOnComplete"]);
  const emptySkip = buildFreehandReview({
    taskId: "t1",
    status: "done",
    skippedParams: [],
    diffOutcome: { ok: true, files: [], cut: false },
  });
  assert.equal("skippedParams" in emptySkip, false);
  const undefSkip = buildFreehandReview({
    taskId: "t1",
    status: "done",
    diffOutcome: { ok: true, files: [], cut: false },
  });
  assert.equal("skippedParams" in undefSkip, false);
});

test("sanitizeReviewReason 单独替换行首绝对路径与括号/冒号后路径", () => {
  assert.equal(sanitizeReviewReason("/tmp/a/b 失败"), "<路径> 失败");
  assert.equal(sanitizeReviewReason("错误(/tmp/a/b)"), "错误(<路径>)");
  assert.equal(sanitizeReviewReason("见：/Users/test/x/y"), "见：<路径>");
  assert.equal(sanitizeReviewReason("比例 a/b 不变"), "比例 a/b 不变");
});

test("sanitizeReviewReason 限长 ≤200 码点且纯空白/控制输入兜底非空", () => {
  const long = "a".repeat(250) + "/tmp/secret";
  const cleaned = sanitizeReviewReason(long);
  assert.equal(cleaned.length, 200);
  const exact200 = sanitizeReviewReason("b".repeat(200));
  assert.equal(exact200.length, 200);
  assert.equal(sanitizeReviewReason(" \u0000\n\t\u202E ").length > 0, true);
});

test("formatFreehandReviewText changes 按 maxFiles 截断并标 binary 与 skippedParams", () => {
  const card: FreehandReviewCard = {
    kind: "freehand-snapshot-diff",
    schemaVersion: 1,
    reviewKind: "freehand-snapshot-diff",
    taskId: "abcd1234efgh",
    status: "succeeded",
    snapshotState: "changes",
    files: [
      { path: "src/a.ts", status: "M", added: 2, deleted: 1, binary: false },
      { path: "bin/x.png", status: "M", added: 0, deleted: 0, binary: true },
      { path: "src/third.ts", status: "A", added: 5, deleted: 0, binary: false },
    ],
    totalFiles: 3,
    totalAdded: 7,
    totalDeleted: 1,
    cut: false,
    skippedParams: ["usageBudget", "timeoutMs"],
    notes: [],
  };
  const text = formatFreehandReviewText(card, { maxFiles: 2 });
  assert.ok(
    text.startsWith("【快照审查】任务 abcd1234（succeeded）快照内改动 3 个文件（+7 / -1）"),
  );
  assert.ok(text.includes("  M src/a.ts (+2/-1)"));
  assert.ok(text.includes("  M bin/x.png (binary)"));
  assert.ok(!text.includes("src/third.ts"));
  assert.ok(text.includes("…另有 1 个文件未列出"));
  assert.ok(text.includes("本单已跳过保护参数：usageBudget、timeoutMs——相关保护未生效"));
  assert.ok(
    text.includes("可用 /freehand diff abcd1234 查看完整 diff；/freehand undo abcd1234 预览回滚"),
  );
  assert.ok(!text.includes("verified") && !text.includes("已核实"));
});

test("formatFreehandReviewText 文件数恰好等于 maxFiles 时不报未列出且默认上限 20", () => {
  const files = Array.from({ length: 21 }, (_, i) => ({
    path: `f${i}.ts`,
    status: "M",
    added: 1,
    deleted: 0,
    binary: false,
  }));
  const card = buildFreehandReview({
    taskId: "t",
    status: "ok",
    diffOutcome: { ok: true, files, cut: false },
  });
  const defaultText = formatFreehandReviewText(card);
  assert.ok(defaultText.includes("…另有 1 个文件未列出"));
  const exactCard = { ...card, files: files.slice(0, 2), totalFiles: 2 };
  assert.ok(!formatFreehandReviewText(exactCard, { maxFiles: 2 }).includes("未列出"));
  assert.ok(formatFreehandReviewText(exactCard, { maxFiles: 0 }).includes("…另有 2 个文件未列出"));
});

test("formatFreehandReviewText no-changes 与 unavailable 输出各自文案", () => {
  const noChange = buildFreehandReview({
    taskId: "task12345678",
    status: "succeeded",
    diffOutcome: { ok: true, files: [], cut: false },
  });
  const t1 = formatFreehandReviewText(noChange);
  assert.ok(t1.includes("快照覆盖范围内 0 文件改动（只读或未改快照内文件）"));
  assert.ok(!t1.includes("快照回查不可用"));

  const unavail = buildFreehandReview({
    taskId: "task12345678",
    status: "succeeded",
    diffOutcome: { ok: false, code: "no-snapshot-store" },
  });
  const t2 = formatFreehandReviewText(unavail);
  assert.ok(t2.includes("快照回查不可用：no-snapshot-store"));
  assert.ok(!t2.includes("快照内改动"));
  const noReasonCard = { ...unavail, unavailableReason: undefined };
  assert.ok(formatFreehandReviewText(noReasonCard).includes("快照回查不可用：未知原因"));
});

test("formatFreehandReviewText patchPath、空 patchPath、cut 与空 skippedParams 分支", () => {
  const base = buildFreehandReview({
    taskId: "task12345678",
    status: "ok",
    diffOutcome: { ok: true, files: [], cut: true },
  });
  const withPatch = {
    ...base,
    patchPath: "/tmp/pi-fh-review-x/snapshot-task.patch",
    skippedParams: [],
  };
  const text = formatFreehandReviewText(withPatch);
  assert.ok(text.includes("完整 diff 文件：/tmp/pi-fh-review-x/snapshot-task.patch"));
  assert.ok(text.includes("diff 文本已按上限截断"));
  assert.ok(!text.includes("本单已跳过保护参数"));

  const emptyPatch = formatFreehandReviewText({ ...base, patchPath: "", cut: false });
  assert.ok(!emptyPatch.includes("完整 diff 文件："));
  assert.ok(!emptyPatch.includes("diff 文本已按上限截断"));
});

test("parseFreehandReviewArgs 开关子命令与未知命令交回 switch", () => {
  for (const raw of ["", "   ", "on", "off", "status", " on extra ", "xyz", "undo2"]) {
    assert.deepEqual(parseFreehandReviewArgs(raw), { kind: "switch" }, raw);
  }
});

test("parseFreehandReviewArgs diff 合法 taskId 与可选相对路径", () => {
  assert.deepEqual(parseFreehandReviewArgs("diff abcd"), { kind: "diff", taskId: "abcd" });
  assert.deepEqual(parseFreehandReviewArgs("  diff task_1-2  src/a-b.ts "), {
    kind: "diff",
    taskId: "task_1-2",
    path: "src/a-b.ts",
  });
});

test("parseFreehandReviewArgs diff 缺 id、短 id、非法 id 报用法错误", () => {
  for (const raw of ["diff", "diff abc", "diff abc$def"]) {
    const r = parseFreehandReviewArgs(raw);
    assert.equal(r.kind, "error", raw);
  }
});

test("parseFreehandReviewArgs diff 危险路径与多余参数报用法错误", () => {
  for (const raw of [
    "diff abcd ../x",
    "diff abcd /abs",
    "diff abcd a\\b",
    "diff abcd ok.ts extra",
  ]) {
    const r = parseFreehandReviewArgs(raw);
    assert.equal(r.kind, "error", raw);
  }
});

test("parseFreehandReviewArgs review 参数校验与无参数", () => {
  assert.deepEqual(parseFreehandReviewArgs("review"), { kind: "review" });
  assert.deepEqual(parseFreehandReviewArgs("review Abc_1"), { kind: "review", taskId: "Abc_1" });
  for (const raw of ["review a b", "review abc", "review abcd extra"]) {
    assert.equal(parseFreehandReviewArgs(raw).kind, "error", raw);
  }
});

test("parseFreehandReviewArgs undo 明确提示尚未开放", () => {
  for (const raw of ["undo", "undo abcd"]) {
    const r = parseFreehandReviewArgs(raw);
    assert.equal(r.kind, "error");
    if (r.kind === "error") assert.ok(r.message.includes("/freehand undo <taskId>"));
  }
});

test("pickTaskByIdOrPrefix 精确命中优先于前缀匹配（含短 id）", () => {
  const recs = [mkTask("abcd-full"), mkTask("abcd")];
  const exact = pickTaskByIdOrPrefix(recs, "abcd");
  assert.equal(exact.ok, true);
  if (exact.ok) assert.equal(exact.record.id, "abcd");
  const exactShort = pickTaskByIdOrPrefix(recs, "x".slice(0, 1));
  assert.equal(exactShort.ok, false);
});

test("pickTaskByIdOrPrefix 恰好 4 位及更长唯一前缀命中", () => {
  const recs = [mkTask("abcd1234-1"), mkTask("wxyz9999-2")];
  const found = pickTaskByIdOrPrefix(recs, "abcd");
  assert.equal(found.ok, true);
  if (found.ok) assert.equal(found.record.id, "abcd1234-1");
});

test("pickTaskByIdOrPrefix 3 位非精确短前缀不做模糊匹配", () => {
  const found = pickTaskByIdOrPrefix([mkTask("abcd1234-1")], "abc");
  assert.equal(found.ok, false);
  if (!found.ok) assert.equal(found.code, "not-found");
});

test("pickTaskByIdOrPrefix 多候选前缀返回 ambiguous 并列短 id", () => {
  const found = pickTaskByIdOrPrefix([mkTask("abcd1234-1"), mkTask("abcd9999-2")], "abcd");
  assert.equal(found.ok, false);
  if (!found.ok) {
    assert.equal(found.code, "ambiguous");
    assert.ok(found.message.includes("abcd1234") && found.message.includes("abcd9999"));
  }
});

test("pickTaskByIdOrPrefix 零命中返回 not-found", () => {
  const found = pickTaskByIdOrPrefix([mkTask("abcd1234")], "zzzz");
  assert.equal(found.ok, false);
  if (!found.ok) assert.equal(found.code, "not-found");
});

test("isRestorableRecord 放行合法 freehandSnapshot 与 externalRef.sessionDir 及 undefined", () => {
  assert.equal(isRestorableRecord(baseSnapRecord()), true);
  const plain = baseSnapRecord();
  delete plain.freehandSnapshot;
  delete plain.externalRef;
  assert.equal(isRestorableRecord(plain), true);
  const exact4k = baseSnapRecord();
  exact4k.freehandSnapshot = mkAnchor({ sessionDir: "s".repeat(4096) });
  exact4k.externalRef = { externalId: "e", sessionDir: "d".repeat(4096) };
  exact4k.freehandSnapshot.entryCount = 100000;
  assert.equal(isRestorableRecord(exact4k), true);
});

test("isRestorableRecord 拒绝非法 freehandSnapshot 各字段", () => {
  const badSnapshots: unknown[] = [
    null,
    "not-an-object",
    [],
    mkAnchor({ sessionDir: "" }),
    mkAnchor({ sessionDir: "x".repeat(4097) }),
    mkAnchor({ sessionDir: 123 as unknown as string }),
    mkAnchor({ commit: "bad" }),
    mkAnchor({ commit: "A".repeat(40) }),
    mkAnchor({ commit: 123 as unknown as string }),
    mkAnchor({ end: "g".repeat(40) }),
    mkAnchor({ end: "b".repeat(39) }),
    mkAnchor({ entryCount: 0 }),
    mkAnchor({ entryCount: 1.5 }),
    mkAnchor({ entryCount: 100001 }),
    mkAnchor({ entryCount: "2" as unknown as number }),
    { commit: SHA_B, end: SHA_E, entryCount: 1 },
  ];
  for (const snap of badSnapshots) {
    const rec = { ...baseSnapRecord(), freehandSnapshot: snap } as unknown as TaskRecord;
    assert.equal(isRestorableRecord(rec), false, JSON.stringify(snap));
  }
});

test("isRestorableRecord 拒绝非法 externalRef.sessionDir", () => {
  for (const bad of ["", "x".repeat(4097), 123, null]) {
    const rec = baseSnapRecord();
    rec.externalRef = { externalId: "e", sessionDir: bad as unknown as string };
    assert.equal(isRestorableRecord(rec), false);
  }
});

test("registry attach-runtime 写入 freehandSnapshot 且后续 reducer 保留它", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "restore", record: mkTask("t-snap-reg", { status: "running" }) });
  const anchor = mkAnchor();
  await reg.submit({ kind: "attach-runtime", id: "t-snap-reg", freehandSnapshot: anchor });
  assert.deepEqual(reg.get("t-snap-reg")?.freehandSnapshot, anchor);
  await reg.submit({ kind: "attach-output", id: "t-snap-reg", outputPath: "/tmp/out.log" });
  assert.deepEqual(reg.get("t-snap-reg")?.freehandSnapshot, anchor);
});

test("parser session.path 仅绝对路径且 externalId 存在时写入 sessionDir", () => {
  const good = createFreehandStreamParser();
  good.push(JSON.stringify({ type: "session", schema: 1, id: "s1", path: "/tmp/fh-s1" }) + "\n");
  assert.deepEqual(good.finish().externalRef, { externalId: "s1", sessionDir: "/tmp/fh-s1" });

  const rel = createFreehandStreamParser();
  rel.push(
    JSON.stringify({ type: "session", schema: 1, id: "s2", path: "relative/sess" }) +
      "\n" +
      JSON.stringify({ type: "session", schema: 1, id: "s2", path: 42 }) +
      "\n",
  );
  assert.deepEqual(rel.finish().externalRef, { externalId: "s2" });

  const noId = createFreehandStreamParser();
  noId.push(JSON.stringify({ type: "session", schema: 1, path: "/tmp/fh-no-id" }) + "\n");
  assert.equal(noId.finish().externalRef, undefined);
});

function depsWithSpies(overrides: Partial<FreehandReviewRunnerDeps> = {}): {
  deps: FreehandReviewRunnerDeps;
  runCalls: unknown[];
  patchCalls: unknown[];
} {
  const runCalls: unknown[] = [];
  const patchCalls: unknown[] = [];
  const deps: FreehandReviewRunnerDeps = {
    runDiff: (input) => {
      runCalls.push(input);
      return Promise.resolve({
        ok: true as const,
        files: [{ path: "real.ts", status: "M", added: 1, deleted: 0, binary: false }],
        cut: false,
        patch: "--- a/real.ts\n+++ b/real.ts\n+real\n",
      });
    },
    writePatch: (input) => {
      patchCalls.push(input);
      return Promise.resolve({ ok: true as const, path: "/tmp/pi-fh-review-test/snapshot.patch" });
    },
    ...overrides,
  };
  return { deps, runCalls, patchCalls };
}

test("executeFreehandReviewCommand pi 任务拒绝回查且不调用 runDiff", async () => {
  const { deps, runCalls } = depsWithSpies();
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "diff", taskId: "pi-task-001" },
    records: [mkTask("pi-task-001", { backend: "pi" })],
    nowMs: 1000,
    deps,
  });
  assert.ok(r.text.includes("该任务由 pi 执行，不是 Freehand 任务"));
  assert.equal(r.persisted, false);
  assert.equal(runCalls.length, 0);
});

test("executeFreehandReviewCommand 降级 pi 任务提示降级且不调用 runDiff", async () => {
  const { deps, runCalls } = depsWithSpies();
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "diff", taskId: "fb-task-001" },
    records: [mkTask("fb-task-001", { backend: "pi", requestedBackend: "freehand" })],
    nowMs: 1000,
    deps,
  });
  assert.ok(r.text.includes("已降级 pi 执行"));
  assert.equal(r.persisted, false);
  assert.equal(runCalls.length, 0);
});

test("executeFreehandReviewCommand Freehand 缺快照锚拒绝且不调用 runDiff", async () => {
  const { deps, runCalls } = depsWithSpies();
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "diff", taskId: "fh-task-001" },
    records: [mkTask("fh-task-001", { backend: "freehand" })],
    nowMs: 1000,
    deps,
  });
  assert.ok(r.text.includes("没有可用的快照检查点锚"));
  assert.equal(r.persisted, false);
  assert.equal(runCalls.length, 0);
});

test("executeFreehandReviewCommand 找不到任务与歧义前缀都不调用 runDiff", async () => {
  const { deps, runCalls } = depsWithSpies();
  const r1 = await executeFreehandReviewCommand({
    parsed: { kind: "diff", taskId: "zzzz9999" },
    records: [mkTask("abcd0001")],
    nowMs: 1,
    deps,
  });
  assert.deepEqual(r1, {
    text: "未找到匹配「zzzz9999」的任务",
    persisted: false,
  });
  const r2 = await executeFreehandReviewCommand({
    parsed: { kind: "diff", taskId: "abcd" },
    records: [mkTask("abcd0001"), mkTask("abcd0002")],
    nowMs: 1,
    deps,
  });
  assert.equal(r2.persisted, false);
  assert.ok(r2.text.includes("匹配多个任务"));
  assert.equal(runCalls.length, 0);
});

test("executeFreehandReviewCommand 正常有锚任务按 commit→end 调 runDiff、写 patch 并输出卡", async () => {
  const { deps, runCalls, patchCalls } = depsWithSpies();
  const rec = mkTask("fh-task-002", {
    backend: "freehand",
    workCwd: "/tmp/work-wd",
    skippedParams: ["maxCost"],
    freehandSnapshot: mkAnchor({ sessionDir: "/tmp/sess-2" }),
  });
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "diff", taskId: "fh-task-002", path: "real.ts" },
    records: [rec],
    nowMs: 12345,
    workdirFallback: "/tmp/fallback-wd",
    freehandHome: "/tmp/fh-home-x",
    deps,
  });
  assert.equal(r.persisted, true);
  assert.equal(r.card?.snapshotState, "changes");
  assert.deepEqual(r.card?.skippedParams, ["maxCost"]);
  assert.equal(r.card?.patchPath, "/tmp/pi-fh-review-test/snapshot.patch");
  assert.equal(runCalls.length, 1);
  assert.deepEqual(runCalls[0], {
    sessionDir: "/tmp/sess-2",
    workdir: "/tmp/work-wd",
    commit: SHA_B,
    to: SHA_E,
    freehandHome: "/tmp/fh-home-x",
    path: "real.ts",
  });
  assert.equal(patchCalls.length, 1);
  assert.ok(r.text.includes("real.ts") && r.text.includes("完整 diff 文件："));
});

test("executeFreehandReviewCommand workdir 与 freehandHome 缺省时不传多余键", async () => {
  const { deps, runCalls } = depsWithSpies();
  const rec = mkTask("fh-task-003", {
    backend: "freehand",
    freehandSnapshot: mkAnchor(),
  });
  const r1 = await executeFreehandReviewCommand({
    parsed: { kind: "review", taskId: "fh-task-003" },
    records: [rec],
    nowMs: 1,
    workdirFallback: "/tmp/fallback-only",
    deps,
  });
  assert.equal(r1.card?.snapshotState, "changes");
  assert.deepEqual(runCalls[0], {
    sessionDir: "/tmp/fh-sess",
    workdir: "/tmp/fallback-only",
    commit: SHA_B,
    to: SHA_E,
  });

  await executeFreehandReviewCommand({
    parsed: { kind: "review", taskId: "fh-task-003" },
    records: [rec],
    nowMs: 1,
    deps,
  });
  assert.deepEqual(runCalls[1], {
    sessionDir: "/tmp/fh-sess",
    workdir: "",
    commit: SHA_B,
    to: SHA_E,
  });
});

test("executeFreehandReviewCommand runDiff ok:false 映射 unavailable 且不写 patch", async () => {
  const { deps, patchCalls } = depsWithSpies({
    runDiff: () => Promise.resolve({ ok: false as const, code: "invalid-checkpoint" }),
  });
  const rec = mkTask("fh-task-004", { backend: "freehand", freehandSnapshot: mkAnchor() });
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "review", taskId: "fh-task-004" },
    records: [rec],
    nowMs: 1,
    deps,
  });
  assert.equal(r.card?.snapshotState, "unavailable");
  assert.equal(r.card?.unavailableReason, "invalid-checkpoint");
  assert.equal(patchCalls.length, 0);
});

test("executeFreehandReviewCommand runDiff ok:true 但 patch 为空时不写 patch", async () => {
  const { deps, patchCalls } = depsWithSpies({
    runDiff: () => Promise.resolve({ ok: true as const, files: [], cut: false, patch: "" }),
  });
  const rec = mkTask("fh-task-004b", { backend: "freehand", freehandSnapshot: mkAnchor() });
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "review", taskId: "fh-task-004b" },
    records: [rec],
    nowMs: 1,
    deps,
  });
  assert.equal(r.card?.snapshotState, "no-changes");
  assert.equal(patchCalls.length, 0);
});

test("executeFreehandReviewCommand runDiff 抛异常映射 unavailable 且原因脱敏", async () => {
  const { deps } = depsWithSpies({
    runDiff: () => Promise.reject(new Error("boom /tmp/secret-dir/file failed\nline2")),
  });
  const rec = mkTask("fh-task-005", { backend: "freehand", freehandSnapshot: mkAnchor() });
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "review", taskId: "fh-task-005" },
    records: [rec],
    nowMs: 1,
    deps,
  });
  assert.equal(r.card?.snapshotState, "unavailable");
  assert.ok(r.card?.unavailableReason?.includes("<路径>"));
  assert.ok(!r.card?.unavailableReason?.includes("/tmp"));

  const nonErrDeps = depsWithSpies({
    runDiff: () => Promise.reject("string-throw"),
  }).deps;
  const r2 = await executeFreehandReviewCommand({
    parsed: { kind: "review", taskId: "fh-task-005" },
    records: [rec],
    nowMs: 1,
    deps: nonErrDeps,
  });
  assert.equal(r2.card?.snapshotState, "unavailable");
  assert.equal(r2.card?.unavailableReason, "run-diff-threw");
});

test("executeFreehandReviewCommand writePatch 返回 ok:false 或抛错仍给文本卡且 notes 标注", async () => {
  const rec = mkTask("fh-task-006", { backend: "freehand", freehandSnapshot: mkAnchor() });
  const badWriters: FreehandReviewRunnerDeps["writePatch"][] = [
    () => Promise.resolve({ ok: false }),
    () => Promise.reject(new Error("disk full")),
  ];
  for (const writePatch of badWriters) {
    const { deps } = depsWithSpies({ writePatch });
    const r = await executeFreehandReviewCommand({
      parsed: { kind: "review", taskId: "fh-task-006" },
      records: [rec],
      nowMs: 1,
      deps,
    });
    assert.equal(r.persisted, true);
    assert.equal(r.card?.patchPath, undefined);
    assert.ok(r.card?.notes.some((n) => n.includes("完整 diff 落盘不可用")));
    assert.ok(!r.text.includes("完整 diff 文件："));
  }
});

test("executeFreehandReviewCommand review 无 taskId 无 selectTask 提示显式指定", async () => {
  const { deps, runCalls } = depsWithSpies();
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "review" },
    records: [mkTask("fh1", { backend: "freehand", status: "succeeded" })],
    nowMs: 1,
    deps,
  });
  assert.ok(r.text.includes("显式给 taskId"));
  assert.equal(r.persisted, false);
  assert.equal(runCalls.length, 0);
});

test("executeFreehandReviewCommand review 无 taskId 经 selectTask 候选筛选排序后选中执行", async () => {
  const { deps, runCalls } = depsWithSpies();
  const records = [
    mkTask("fh-old-0001", {
      backend: "freehand",
      status: "succeeded",
      finishedAt: 100,
      freehandSnapshot: mkAnchor({ commit: "1".repeat(40), end: "2".repeat(40) }),
    }),
    mkTask("fh-new-0002", {
      backend: "freehand",
      status: "succeeded",
      finishedAt: 500,
      freehandSnapshot: mkAnchor({ commit: "3".repeat(40), end: "4".repeat(40) }),
    }),
    mkTask("fh-running", { backend: "freehand", status: "running", finishedAt: 999 }),
    mkTask("pi-done-001", { backend: "pi", status: "succeeded", finishedAt: 888 }),
    mkTask("fh-no-time", { backend: "freehand", status: "done" as TaskRecord["status"] }),
  ];
  let seenOptions: Array<{ taskId: string; label: string }> = [];
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "review" },
    records,
    nowMs: 1,
    deps,
    selectTask: (options) => {
      seenOptions = options.map((o) => ({ taskId: o.taskId, label: o.label }));
      assert.equal(options[0]?.taskId, "fh-new-0002");
      assert.equal(options[1]?.taskId, "fh-old-0001");
      return Promise.resolve("fh-old-0001");
    },
  });
  assert.equal(r.persisted, true);
  assert.equal(r.card?.taskId, "fh-old-0001");
  assert.equal(seenOptions.length, 2);
  assert.equal(runCalls.length, 1);
});

test("executeFreehandReviewCommand review 无 taskId 取消选择时不跑 runDiff", async () => {
  const { deps, runCalls } = depsWithSpies();
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "review" },
    records: [mkTask("fh-1", { backend: "freehand", status: "succeeded" })],
    nowMs: 1,
    deps,
    selectTask: () => Promise.resolve(undefined),
  });
  assert.equal(r.text, "已取消选择");
  assert.equal(r.persisted, false);
  assert.equal(runCalls.length, 0);
});

test("executeFreehandReviewCommand selectTask 返回不存在的 id 时回退 not-found 提示", async () => {
  const { deps, runCalls } = depsWithSpies();
  const r = await executeFreehandReviewCommand({
    parsed: { kind: "review" },
    records: [mkTask("fh-1", { backend: "freehand", status: "succeeded" })],
    nowMs: 1,
    deps,
    selectTask: () => Promise.resolve("missing-id-xyz"),
  });
  assert.ok(r.text.includes("未找到匹配"));
  assert.equal(runCalls.length, 0);
});

test("补充边界：sanitize 1 字符与长度 0 分支、单文件 changes、单条 skippedParams", () => {
  assert.equal(sanitizeReviewReason("x"), "x");
  assert.equal(sanitizeReviewReason(""), "快照回查失败");

  const oneFile = buildFreehandReview({
    taskId: "t",
    status: "ok",
    skippedParams: ["onlyOne"],
    diffOutcome: {
      ok: true,
      files: [{ path: "only.ts", status: "A", added: 1, deleted: 0, binary: false }],
      cut: false,
    },
  });
  assert.equal(oneFile.snapshotState, "changes");
  assert.deepEqual(oneFile.skippedParams, ["onlyOne"]);
});

test("补充边界：patchPath 为 undefined 不打印路径行、unavailableReason 为空串按 ?? 语义", () => {
  const base = buildFreehandReview({
    taskId: "t",
    status: "ok",
    diffOutcome: { ok: true, files: [], cut: false },
  });
  assert.ok(!formatFreehandReviewText(base).includes("完整 diff 文件："));
  const unavail = buildFreehandReview({
    taskId: "t",
    status: "ok",
    diffOutcome: { ok: false, code: "x" },
  });
  assert.ok(
    formatFreehandReviewText({ ...unavail, unavailableReason: "" }).includes("快照回查不可用：\n"),
  );
});

test("补充边界：review 候选上限 20 与 finishSortKey 排序及 label 精确格式", async () => {
  const { deps } = depsWithSpies();
  const records: TaskRecord[] = Array.from({ length: 25 }, (_, i) =>
    mkTask(`fh-${String(i).padStart(4, "0")}`, {
      backend: "freehand",
      status: "succeeded",
      finishedAt: 1000 + i * 10,
    }),
  );
  records.push(
    mkTask("fh-undef-time", { backend: "freehand", status: "succeeded", finishedAt: undefined }),
  );
  let capturedIds: string[] = [];
  let capturedLabels: string[] = [];
  await executeFreehandReviewCommand({
    parsed: { kind: "review" },
    records,
    nowMs: 1,
    deps,
    selectTask: (options) => {
      capturedIds = options.map((o) => o.taskId);
      capturedLabels = options.map((o) => o.label);
      return Promise.resolve(undefined);
    },
  });
  assert.equal(capturedIds.length, 20);
  assert.equal(capturedIds[0], "fh-0024");
  assert.equal(capturedIds[19], "fh-0005");
  assert.ok(capturedLabels[0]!.startsWith("fh-0024 · succeeded · "));
});

test("补充边界：finishSortKey 对 finishedAt=0 与 undefined 的区分", async () => {
  const { deps } = depsWithSpies();
  const records = [
    mkTask("fh-zero", { backend: "freehand", status: "succeeded", finishedAt: 0 }),
    mkTask("fh-undef", { backend: "freehand", status: "succeeded", finishedAt: undefined }),
  ];
  let ids: string[] = [];
  await executeFreehandReviewCommand({
    parsed: { kind: "review" },
    records,
    nowMs: 1,
    deps,
    selectTask: (options) => {
      ids = options.map((o) => o.taskId);
      return Promise.resolve(undefined);
    },
  });
  assert.deepEqual(ids, ["fh-zero", "fh-undef"]);
});

test("补充边界：workCwd 为空串时 ?? 语义保留空串而不回退 fallback", async () => {
  const { deps, runCalls } = depsWithSpies();
  const rec = mkTask("fh-empty-wc", {
    backend: "freehand",
    workCwd: "",
    freehandSnapshot: mkAnchor(),
  });
  await executeFreehandReviewCommand({
    parsed: { kind: "review", taskId: "fh-empty-wc" },
    records: [rec],
    nowMs: 1,
    workdirFallback: "/tmp/fb",
    deps,
  });
  assert.equal((runCalls[0] as { workdir: string }).workdir, "");
});

test("补充锋利断言：format skippedParams 空数组不出跳过行、单元素数组精确输出", () => {
  const emptySkip = buildFreehandReview({
    taskId: "t",
    status: "ok",
    diffOutcome: { ok: true, files: [], cut: false },
  });
  const withEmpty = formatFreehandReviewText({ ...emptySkip, skippedParams: [] });
  assert.equal(withEmpty.includes("本单已跳过保护参数"), false);
  const withOne = formatFreehandReviewText({ ...emptySkip, skippedParams: ["readOnly"] });
  assert.ok(withOne.includes("（本单已跳过保护参数：readOnly——相关保护未生效）"));
  assert.equal(withOne.includes("、readOnly"), false);
});

test("补充锋利断言：L194 重构后各子命令分支互不错入", () => {
  for (const token of ["on", "off", "status", "help", "diffx", "reviewer", "undo2"]) {
    assert.deepEqual(parseFreehandReviewArgs(token), { kind: "switch" }, token);
  }
  assert.deepEqual(parseFreehandReviewArgs(""), { kind: "switch" });
  assert.deepEqual(parseFreehandReviewArgs("diff abcd"), { kind: "diff", taskId: "abcd" });
  assert.deepEqual(parseFreehandReviewArgs("review abcd"), { kind: "review", taskId: "abcd" });
  assert.deepEqual(parseFreehandReviewArgs("undo"), {
    kind: "error",
    message: "用法：/freehand undo <taskId> [confirm]（预览确认后回滚该单快照内文件改动）",
  });
});

test("补充锋利断言：review 候选 label 精确等于短 id + status + 前 30 字 task", async () => {
  const { deps } = depsWithSpies();
  const taskText = "这是一段长度明显超过三十个字符的任务描述文本用来核对截断长度是否严格为三十";
  const id = "abcdefgh1234";
  let gotLabel = "";
  await executeFreehandReviewCommand({
    parsed: { kind: "review" },
    records: [
      mkTask(id, { backend: "freehand", status: "succeeded", task: taskText, finishedAt: 10 }),
    ],
    nowMs: 1,
    deps,
    selectTask: (options) => {
      gotLabel = options[0]!.label;
      return Promise.resolve(undefined);
    },
  });
  assert.equal(gotLabel, "abcdefgh · succeeded · " + taskText.slice(0, 30));
});

test("补充锋利断言：runDiff ok:false 有 reason 用 reason、无 reason 用 code 且不产 reason 键", async () => {
  const rec = mkTask("fh-reason-1", { backend: "freehand", freehandSnapshot: mkAnchor() });
  const withReason = depsWithSpies({
    runDiff: () =>
      Promise.resolve({
        ok: false as const,
        code: "git-exit-128",
        reason: "specific-bad-commit-reason",
      }),
  });
  const r1 = await executeFreehandReviewCommand({
    parsed: { kind: "review", taskId: "fh-reason-1" },
    records: [rec],
    nowMs: 1,
    deps: withReason.deps,
  });
  assert.equal(r1.card?.unavailableReason, "specific-bad-commit-reason");

  const recWithSkip = mkTask("fh-reason-2", {
    backend: "freehand",
    freehandSnapshot: mkAnchor(),
    skippedParams: undefined,
  });
  const r2 = await executeFreehandReviewCommand({
    parsed: { kind: "review", taskId: "fh-reason-2" },
    records: [recWithSkip],
    nowMs: 1,
    deps: withReason.deps,
  });
  assert.equal(r2.card !== undefined && "skippedParams" in r2.card, false);
});
test("parseFreehandReviewArgs --now 位置灵活、精确键集合与非法参数拒绝", () => {
  assert.deepEqual(parseFreehandReviewArgs("diff abcd --now"), {
    kind: "diff",
    taskId: "abcd",
    now: true,
  });
  const p1 = parseFreehandReviewArgs("diff abcd path/a.ts --now");
  const p2 = parseFreehandReviewArgs("diff abcd --now path/a.ts");
  assert.deepEqual(p1, { kind: "diff", taskId: "abcd", path: "path/a.ts", now: true });
  assert.deepEqual(p2, p1);
  const noNow = parseFreehandReviewArgs("diff abcd");
  assert.deepEqual(noNow, { kind: "diff", taskId: "abcd" });
  assert.equal("now" in noNow, false);
  const newUsage = "用法：/freehand diff <taskId> [相对路径] [--now]";
  for (const raw of [
    "diff abcd --now --now",
    "diff abcd --foo",
    "diff abcd -x",
    "diff abcd a.ts b.ts",
    "diff abcd a.ts --now b.ts",
    "diff abcd --now a b",
    "diff abcd --now ../escape",
    "diff abcd -",
  ]) {
    assert.deepEqual(parseFreehandReviewArgs(raw), { kind: "error", message: newUsage }, raw);
  }
});

test("executeFreehandReviewCommand --now 透传 runDiff now:true 并在文本首行标注实时口径；不带 --now 时不传 now 键", async () => {
  const runArgs: unknown[] = [];
  const rec = mkTask("fh-now-task-01", {
    backend: "freehand",
    workCwd: "/tmp/now-wd",
    freehandSnapshot: mkAnchor(),
  });
  const { deps } = depsWithSpies({
    runDiff: (input) => {
      runArgs.push(input);
      return Promise.resolve({
        ok: true as const,
        files: [{ path: "real.ts", status: "M", added: 1, deleted: 0, binary: false }],
        cut: false,
        patch: "--- a/real.ts\n+++ b/real.ts\n",
      });
    },
  });
  const withNow = await executeFreehandReviewCommand({
    parsed: { kind: "diff", taskId: rec.id, now: true },
    records: [rec],
    nowMs: 1,
    deps,
  });
  assert.equal(runArgs.length, 1);
  assert.equal((runArgs[0] as Record<string, unknown>).now, true);
  assert.equal(
    withNow.text.split("\n")[0],
    "【实时对比：回合结束快照 end → 当前工作目录（含回合结束后的改动，非回合纯净 diff）】",
  );
  assert.ok(withNow.text.includes("【快照审查】任务 fh-now-t"));
  const withoutNow = await executeFreehandReviewCommand({
    parsed: { kind: "diff", taskId: rec.id },
    records: [rec],
    nowMs: 1,
    deps,
  });
  assert.equal("now" in (runArgs[1] as Record<string, unknown>), false);
  assert.ok(withoutNow.text.startsWith("【快照审查】任务 fh-now-t"));
});
