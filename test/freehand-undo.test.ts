import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { shadowStorePath } from "../src/core/freehand-snapshot.ts";
import {
  UNDO_USAGE_LINE,
  checkFreehandUndoEligibility,
  executeFreehandUndoCommand,
  formatUndoPreview,
  parseFreehandUndoArgs,
  previewUndoCodeMessage,
  type FreehandUndoCommandDeps,
} from "../src/core/freehand-undo.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { isRestorableRecord } from "../src/core/storage/paths.ts";
import {
  inspectFreehandSnapshot,
  previewUndo,
  readSnapshotIndex,
  undo,
} from "../src/host/freehand-snapshot-store.ts";

const SHA_C = "c".repeat(40);
const SHA_E = "e".repeat(40);

function anchor(overrides: Partial<NonNullable<TaskRecord["freehandSnapshot"]>> = {}) {
  return { sessionDir: "/tmp/fh-s", commit: SHA_C, end: SHA_E, entryCount: 2, ...overrides };
}

function baseRecord(extra: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "fh-task-0001",
    status: "succeeded",
    task: "undo me",
    backend: "freehand",
    workCwd: "/tmp/work-a",
    freehandSnapshot: anchor(),
    ...extra,
  } as TaskRecord;
}

function depsSpy(overrides: Partial<FreehandUndoCommandDeps> = {}): {
  deps: FreehandUndoCommandDeps;
  calls: { preview: number; undo: number; submit: number; confirm: number };
  inFlight: Set<string>;
  previews: unknown[];
  undos: unknown[];
} {
  const calls = { preview: 0, undo: 0, submit: 0, confirm: 0 };
  const inFlight = new Set<string>();
  const previews: unknown[] = [];
  const undos: unknown[] = [];
  const deps: FreehandUndoCommandDeps = {
    preview: (p) => {
      calls.preview++;
      previews.push(p);
      return Promise.resolve({
        ok: true as const,
        commit: SHA_C,
        files: ["src/a.txt", "src/new.txt"],
        ops: [
          { kind: "write" as const, path: "src/a.txt" },
          { kind: "delete" as const, path: "src/new.txt" },
        ],
      });
    },
    undo: (p) => {
      calls.undo++;
      undos.push(p);
      return Promise.resolve({
        ok: true as const,
        files: [
          { path: "src/a.txt", action: "write" },
          { path: "src/new.txt", action: "delete" },
        ],
        removedCheckpoint: { commit: SHA_C, end: SHA_E },
      });
    },
    confirmSelect: () => {
      calls.confirm++;
      return Promise.resolve("确认恢复这些文件");
    },
    inFlight,
    submitUndone: (taskId) => {
      void taskId;
      calls.submit++;
      return Promise.resolve(true);
    },
    ...overrides,
  };
  return { deps, calls, inFlight, previews, undos };
}

test("parseFreehandUndoArgs 非 undo 参数一律返回 not-undo", () => {
  for (const raw of ["", "   ", "on", "diff abcd", "review", "undoer abcd", "Undo abcd"]) {
    assert.deepEqual(parseFreehandUndoArgs(raw), { kind: "not-undo" }, raw);
  }
});

test("parseFreehandUndoArgs undo 缺 id、短 id、危险字符、多余 token 报精确用法", () => {
  for (const raw of ["undo", "undo abc", "undo ab/cd", "undo abcd extra more", "undo a b c"]) {
    assert.deepEqual(parseFreehandUndoArgs(raw), { kind: "error", message: UNDO_USAGE_LINE }, raw);
  }
});

test("parseFreehandUndoArgs undo 合法形态解析 confirm 与 --yes 归一", () => {
  assert.deepEqual(parseFreehandUndoArgs("undo abcd"), {
    kind: "undo",
    taskId: "abcd",
    confirm: false,
  });
  assert.deepEqual(parseFreehandUndoArgs(" undo task_123 confirm "), {
    kind: "undo",
    taskId: "task_123",
    confirm: true,
  });
  assert.deepEqual(parseFreehandUndoArgs("undo task_123 --yes"), {
    kind: "undo",
    taskId: "task_123",
    confirm: true,
  });
  assert.deepEqual(parseFreehandUndoArgs("undo abcd nope"), {
    kind: "error",
    message: UNDO_USAGE_LINE,
  });
});

test("checkFreehandUndoEligibility 基线合法放行与未找到任务", () => {
  const rec = baseRecord();
  assert.deepEqual(checkFreehandUndoEligibility({ record: rec, allRecords: [rec] }), { ok: true });
  assert.deepEqual(checkFreehandUndoEligibility({ record: undefined, allRecords: [] }), {
    ok: false,
    code: "not-found",
    message: "未找到指定任务",
  });
});

test("checkFreehandUndoEligibility 拒绝普通 pi 任务与降级 pi 任务", () => {
  const pi = baseRecord({ backend: "pi", freehandSnapshot: undefined });
  assert.deepEqual(checkFreehandUndoEligibility({ record: pi, allRecords: [pi] }), {
    ok: false,
    code: "not-freehand",
    message: "该任务由 pi 执行，不能用 Freehand 快照回滚",
  });
  const fb = baseRecord({
    backend: "pi",
    requestedBackend: "freehand",
    freehandSnapshot: undefined,
  });
  assert.deepEqual(checkFreehandUndoEligibility({ record: fb, allRecords: [fb] }), {
    ok: false,
    code: "not-freehand",
    message: "该任务因异常已降级 pi 执行，不能用 Freehand 快照回滚，请用 git 处理",
  });
});

test("checkFreehandUndoEligibility 拒绝未终态 queued 任务", () => {
  const r = baseRecord({ status: "queued" });
  const res = checkFreehandUndoEligibility({ record: r, allRecords: [r] });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "task-active");
    assert.ok(res.message.includes("queued"));
  }
});

test("checkFreehandUndoEligibility 拒绝未终态 running 任务", () => {
  const r = baseRecord({ status: "running" });
  const res = checkFreehandUndoEligibility({ record: r, allRecords: [r] });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "task-active");
    assert.ok(res.message.includes("running"));
  }
});

test("checkFreehandUndoEligibility 拒绝未终态 stopping 任务", () => {
  const r = baseRecord({ status: "stopping" });
  const res = checkFreehandUndoEligibility({ record: r, allRecords: [r] });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "task-active");
    assert.ok(res.message.includes("stopping"));
  }
});

test("checkFreehandUndoEligibility 拒绝 already-undone 与缺快照锚", () => {
  const done = baseRecord({ undone: { at: 1700000000000, source: "human", files: [] } });
  const rDone = checkFreehandUndoEligibility({ record: done, allRecords: [done] });
  assert.equal(rDone.ok, false);
  if (!rDone.ok) {
    assert.equal(rDone.code, "already-undone");
    assert.ok(rDone.message.includes(new Date(1700000000000).toISOString()));
  }
  const noAnchor = baseRecord({ freehandSnapshot: undefined });
  assert.deepEqual(checkFreehandUndoEligibility({ record: noAnchor, allRecords: [noAnchor] }), {
    ok: false,
    code: "no-snapshot-anchor",
    message: "该 Freehand 任务没有可用的快照检查点锚，无法执行快照回滚",
  });
});

test("checkFreehandUndoEligibility 同 session 或同 workdir 在飞 Freehand 兄弟判 session-busy", () => {
  const self = baseRecord();
  const sameSessSibling = baseRecord({
    id: "fh-sibling-1",
    status: "running",
    freehandSnapshot: anchor(),
  });
  assert.equal(
    checkFreehandUndoEligibility({ record: self, allRecords: [self, sameSessSibling] }).ok,
    false,
  );

  const sameWdSibling = baseRecord({
    id: "fh-sibling-2",
    status: "queued",
    freehandSnapshot: anchor({ sessionDir: "/tmp/other-sess" }),
    workCwd: "/tmp/work-a",
  });
  const rBusy = checkFreehandUndoEligibility({ record: self, allRecords: [self, sameWdSibling] });
  assert.deepEqual(rBusy, {
    ok: false,
    code: "session-busy",
    message: "同会话或同工作目录有其它 Freehand 任务正在执行，请等它结束后再撤销",
  });
});

test("checkFreehandUndoEligibility 不误拒：终态兄弟、pi 兄弟、空 workdir 同名不误配", () => {
  const self = baseRecord();
  const termSibling = baseRecord({ id: "fh-term-1", status: "succeeded" });
  const piSibling = baseRecord({ id: "pi-sib-1", backend: "pi", status: "running" });
  assert.deepEqual(
    checkFreehandUndoEligibility({
      record: self,
      allRecords: [self, termSibling, piSibling],
    }),
    { ok: true },
  );

  const noWd = baseRecord({ workCwd: undefined });
  const otherNoWd = baseRecord({
    id: "fh-no-wd-2",
    status: "running",
    workCwd: undefined,
    freehandSnapshot: anchor({ sessionDir: "/tmp/other-sess-empty-wd" }),
  });
  assert.deepEqual(checkFreehandUndoEligibility({ record: noWd, allRecords: [noWd, otherNoWd] }), {
    ok: true,
  });
});

test("formatUndoPreview 统计 write/delete、超 20 截断、三句诚实提示与 worktree 提示", () => {
  const ops = Array.from({ length: 21 }, (_, i) => ({
    kind: i % 2 === 0 ? ("write" as const) : ("delete" as const),
    path: `src/f${i}.ts`,
  }));
  const text = formatUndoPreview({
    record: baseRecord({ isolation: "worktree" }),
    preview: { commit: SHA_C, files: ops.map((o) => o.path), ops },
  });
  const writeCount = ops.filter((o) => o.kind === "write").length;
  const deleteCount = ops.length - writeCount;
  assert.ok(text.includes(`将恢复 ${writeCount} 个文件，将移除 ${deleteCount} 个新增文件`));
  assert.ok(text.includes("恢复 src/f0.ts") && text.includes("删除 src/f1.ts"));
  assert.ok(!text.includes("src/f20.ts") || text.includes("…另有 1 个"));
  assert.ok(!text.includes(" src/f20.ts\n") && !text.endsWith("src/f20.ts"));
  assert.ok(text.includes("…另有 1 个"));
  assert.ok(text.includes("① 仅恢复工作区文件到该回合前状态，不回滚项目 Git 分支中已有的 commit"));
  assert.ok(
    text.includes(
      "② `.gitignore` 忽略项、`node_modules`、超大或快照超时未入库的文件不在恢复范围内",
    ),
  );
  assert.ok(
    text.includes(
      "③ 历史 `deliverable`/`acceptance` 保留为交付时刻判词，Undo 后会另记 `undone` 回执",
    ),
  );
  assert.ok(text.includes("本单在隔离 worktree 中：若你已将 worktree 分支合并进主仓"));

  const nonWt = formatUndoPreview({
    record: baseRecord(),
    preview: { commit: SHA_C, files: [], ops: [] },
  });
  assert.ok(!nonWt.includes("本单在隔离 worktree 中"));
  assert.ok(nonWt.includes("将恢复 0 个文件，将移除 0 个新增文件"));
});

test("previewUndoCodeMessage 所有原因码映射精确且无路径泄露", () => {
  assert.equal(
    previewUndoCodeMessage("conflict", {
      conflicts: [
        { path: "a.txt", reason: "r" },
        { path: "b.ts", reason: "r" },
      ],
    }),
    "为避免覆盖任务后的修改，整单未回滚、0 文件改动（冲突文件：a.txt、b.ts）",
  );
  assert.equal(
    previewUndoCodeMessage("conflict"),
    "为避免覆盖任务后的修改，整单未回滚、0 文件改动",
  );
  assert.equal(
    previewUndoCodeMessage("checkpoint-mismatch"),
    "检查点已被后续回合顶掉或已被撤销，未回滚任何文件",
  );
  assert.equal(previewUndoCodeMessage("already-undone"), "该单已撤销过，不可重复撤销");
  assert.equal(
    previewUndoCodeMessage("overlap"),
    "同目录有其它会话并发回合重叠，为避免误撤其它回合未执行回滚",
  );
  assert.equal(previewUndoCodeMessage("no-checkpoint"), "快照索引缺失或损坏，未执行回滚");
  assert.equal(previewUndoCodeMessage("invalid-index"), "快照索引缺失或损坏，未执行回滚");
  assert.equal(
    previewUndoCodeMessage("disabled-path"),
    "工作目录处于 HOME/根目录/Freehand 配置目录，快照回滚禁用",
  );
  assert.equal(previewUndoCodeMessage("locked"), "另一撤销进程持有锁，请稍后重试");
  assert.equal(
    previewUndoCodeMessage("CRITICAL_PARTIAL_UNDO", { backupDir: "/tmp/bak-1" }),
    "撤销中途失败且自动补偿未完成，请人工检查工作目录并查看备份\n备份目录：/tmp/bak-1",
  );
  assert.equal(
    previewUndoCodeMessage("CRITICAL_PARTIAL_UNDO"),
    "撤销中途失败且自动补偿未完成，请人工检查工作目录并查看备份",
  );
  assert.equal(
    previewUndoCodeMessage("unknown-x", { detail: "/tmp/private-path stderr" }),
    "回滚未执行（原因码：unknown-x），未写入 undone 回执",
  );
});

test("executeFreehandUndoCommand 未找到与多候选时不调用 preview/undo 且不占锁", async () => {
  const { deps, calls, inFlight } = depsSpy();
  const r1 = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: "zzzz9999", confirm: true },
    allRecords: [baseRecord()],
    deps,
  });
  assert.deepEqual(r1, { text: "未找到匹配「zzzz9999」的任务", executed: false });
  assert.deepEqual(
    r1,
    await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: "zzzz9999", confirm: true },
      allRecords: [baseRecord()],
      deps,
    }),
  );
  assert.equal(calls.preview, 0);
  assert.equal(calls.undo, 0);
  assert.equal(inFlight.size, 0);

  const recs = [baseRecord({ id: "abcd1111" }), baseRecord({ id: "abcd2222" })];
  const rAmb = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: "abcd", confirm: true },
    allRecords: recs,
    deps,
  });
  assert.equal(rAmb.executed, false);
  assert.ok(rAmb.text.includes("匹配多个任务"));
  assert.equal(calls.preview, 0);
});

test("executeFreehandUndoCommand eligibility 拒绝时不调 preview/undo，inFlight 已占用也直接忽略", async () => {
  const pi = baseRecord({ backend: "pi" });
  const s1 = depsSpy();
  const r1 = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: pi.id, confirm: true },
    allRecords: [pi],
    deps: s1.deps,
  });
  assert.deepEqual(r1, {
    text: "该任务由 pi 执行，不能用 Freehand 快照回滚",
    executed: false,
  });
  assert.equal(s1.calls.preview, 0);
  assert.equal(s1.inFlight.size, 0);

  const rec = baseRecord();
  const s2 = depsSpy();
  s2.inFlight.add(rec.id);
  const r2 = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: rec.id, confirm: true },
    allRecords: [rec],
    deps: s2.deps,
  });
  assert.deepEqual(r2, { text: "该任务正在执行回滚，忽略重复请求", executed: false });
  assert.equal(s2.calls.preview, 0);
  assert.equal(s2.inFlight.has(rec.id), true);
});

test("executeFreehandUndoCommand 无 confirm 且无 confirmSelect 返回预览提示且 undo 0 次", async () => {
  const rec = baseRecord();
  const { deps, calls, inFlight } = depsSpy({ confirmSelect: undefined });
  const r = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: rec.id, confirm: false },
    allRecords: [rec],
    deps,
  });
  assert.equal(r.executed, false);
  assert.ok(r.text.includes("【快照回滚预览】"));
  assert.ok(r.text.includes(`/freehand undo ${rec.id.slice(0, 8)} confirm`));
  assert.ok(!r.text.includes("已取消"));
  assert.equal(calls.undo, 0);
  assert.equal(calls.submit, 0);
  assert.equal(inFlight.size, 0);
});

test("executeFreehandUndoCommand confirmSelect 取消或 undefined 时 undo 0 次并返回已取消", async () => {
  const rec = baseRecord();
  for (const answer of ["取消", undefined]) {
    const seenTitles: string[] = [];
    const seenOpts: string[][] = [];
    const { deps, calls, inFlight } = depsSpy({
      confirmSelect: (title, options) => {
        seenTitles.push(title);
        seenOpts.push(options);
        return Promise.resolve(answer);
      },
    });
    const r = await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: false },
      allRecords: [rec],
      deps,
    });
    assert.equal(r.executed, false);
    assert.ok(r.text.endsWith("\n\n已取消：未修改任何文件。"));
    assert.deepEqual(seenTitles, [`撤销这些文件改动？任务 ${rec.id.slice(0, 8)}`]);
    assert.deepEqual(seenOpts, [["确认恢复这些文件", "取消"]]);
    assert.equal(calls.undo, 0);
    assert.equal(calls.submit, 0);
    assert.equal(inFlight.size, 0);
  }
});

test("executeFreehandUndoCommand preview ok:false 时不弹确认、不 undo、不写回执", async () => {
  const rec = baseRecord();
  const { deps, calls, inFlight } = depsSpy({
    preview: () =>
      Promise.resolve({
        ok: false as const,
        code: "conflict",
        conflicts: [{ path: "src/a.txt", reason: "changed" }],
      }),
  });
  const r = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: rec.id, confirm: false },
    allRecords: [rec],
    deps,
  });
  assert.deepEqual(r, {
    text: "为避免覆盖任务后的修改，整单未回滚、0 文件改动（冲突文件：src/a.txt）",
    executed: false,
  });
  assert.equal(calls.confirm, 0);
  assert.equal(calls.undo, 0);
  assert.equal(calls.submit, 0);
  assert.equal(inFlight.size, 0);
});

test("executeFreehandUndoCommand undo ok:false 时不调 submitUndone 且不含已记回执字样", async () => {
  const rec = baseRecord();
  const { deps, calls, inFlight } = depsSpy({
    undo: () => Promise.resolve({ ok: false as const, code: "checkpoint-mismatch" }),
  });
  const r = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: rec.id, confirm: true },
    allRecords: [rec],
    deps,
  });
  assert.equal(r.executed, false);
  assert.equal(r.text, previewUndoCodeMessage("checkpoint-mismatch"));
  assert.ok(!r.text.includes("已记 undone 回执"));
  assert.equal(calls.submit, 0);
  assert.equal(inFlight.size, 0);
});

test("executeFreehandUndoCommand 成功路径写精确 undone 回执且参数走任务 workCwd", async () => {
  const rec = baseRecord();
  const submitted: unknown[] = [];
  const { deps, inFlight } = depsSpy({
    submitUndone: (id, undone) => {
      submitted.push([id, undone]);
      return Promise.resolve(true);
    },
    nowMs: () => 1700000000123,
  });
  const r = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: rec.id, confirm: true },
    allRecords: [rec],
    deps,
  });
  assert.equal(r.executed, true);
  assert.equal(r.persisted, true);
  assert.ok(
    r.text.startsWith("回滚完成：恢复/移除了 2 个文件，已记 undone 回执（历史判词保留）。"),
  );
  assert.ok(r.text.includes("  恢复 src/a.txt") && r.text.includes("  移除 src/new.txt"));
  assert.ok(!r.text.includes("主仓中已合并"));
  assert.deepEqual(submitted, [
    [
      rec.id,
      {
        at: 1700000000123,
        source: "human",
        files: [
          { path: "src/a.txt", status: "restored" },
          { path: "src/new.txt", status: "removed" },
        ],
      },
    ],
  ]);
  assert.equal(submitted.length, 1);

  assert.equal(inFlight.size, 0);
});

test("executeFreehandUndoCommand undo 成功但 submitUndone 返回 false 时诚实报落盘失败", async () => {
  const rec = baseRecord();
  const { deps, inFlight } = depsSpy({ submitUndone: () => Promise.resolve(false) });
  const r = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: rec.id, confirm: true },
    allRecords: [rec],
    deps,
  });
  assert.equal(r.executed, true);
  assert.equal(r.persisted, false);
  assert.ok(r.text.includes("undone 账本回执落盘失败"));
  assert.ok(!r.text.includes("已记 undone 回执"));
  assert.equal(inFlight.size, 0);
});

test("executeFreehandUndoCommand worktree 记录用 worktree.path 并在成功文本附 worktree 提示", async () => {
  const wtPath = "/tmp/fh-worktree-dir";
  const rec = baseRecord({
    isolation: "worktree",
    workCwd: "/tmp/parent-cwd",
    worktree: { path: wtPath, branch: "pi-dispatch/t", baseCommit: SHA_C },
  });
  const { deps, undos } = depsSpy();
  const r = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: rec.id, confirm: true },
    allRecords: [rec],
    deps,
  });
  assert.equal((undos[0] as { workdir: string }).workdir, wtPath);
  assert.ok(r.text.includes("主仓中已合并的 commit 不会被本次文件恢复撤回"));
  assert.equal(r.persisted, true);
});

test("executeFreehandUndoCommand 确认等待期间已被撤（getRecord 返回 undone）则不再 undo", async () => {
  const rec = baseRecord();
  const { deps, calls } = depsSpy({
    getRecord: () => baseRecord({ undone: { at: 999, source: "human", files: [] } }),
  });
  const r = await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: rec.id, confirm: false },
    allRecords: [rec],
    deps,
  });
  assert.equal(r.executed, false);
  assert.equal(calls.undo, 0);
});

test("executeFreehandUndoCommand 并发 5 个请求共享 inFlight 最多执行 1 次且结束后锁清空", async () => {
  const rec = baseRecord();
  const inFlight = new Set<string>();
  let undoCalls = 0;
  const deps: FreehandUndoCommandDeps = {
    preview: () =>
      Promise.resolve({
        ok: true as const,
        commit: SHA_C,
        files: ["a"],
        ops: [{ kind: "write" as const, path: "a" }],
      }),
    undo: () => {
      undoCalls++;
      return new Promise((resolve) => {
        const t = setTimeout(() => {
          resolve({
            ok: true as const,
            files: [{ path: "a", action: "write" }],
            removedCheckpoint: { commit: SHA_C, end: SHA_E },
          });
        }, 50);
        t.unref?.();
      });
    },
    inFlight,
    submitUndone: () => Promise.resolve(true),
  };
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      executeFreehandUndoCommand({
        parsed: { kind: "undo", taskId: rec.id, confirm: true },
        allRecords: [rec],
        deps,
      }),
    ),
  );
  assert.equal(undoCalls, 1);
  assert.equal(results.filter((r) => r.executed).length, 1);
  assert.equal(results.filter((r) => !r.executed).length, 4);
  assert.equal(inFlight.size, 0);
});

test("executeFreehandUndoCommand undo 或 preview 抛异常后 finally 清空 inFlight", async () => {
  const rec = baseRecord();
  const { deps, inFlight } = depsSpy({ undo: () => Promise.reject(new Error("boom-undo")) });
  await assert.rejects(
    executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: true },
      allRecords: [rec],
      deps,
    }),
    /boom-undo/,
  );
  assert.equal(inFlight.size, 0);

  const s2 = depsSpy({ preview: () => Promise.reject(new Error("boom-preview")) });
  await assert.rejects(
    executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: true },
      allRecords: [rec],
      deps: s2.deps,
    }),
    /boom-preview/,
  );
  assert.equal(s2.inFlight.size, 0);
});

test("isRestorableRecord 对合法 undone 放行、对坏形状全部拒绝", () => {
  const base = { id: "t-undone-1", status: "succeeded", task: "x", backend: "freehand" };
  const good = {
    ...base,
    undone: { at: 1700000000, source: "human", files: [{ path: "a.ts", status: "restored" }] },
  };
  assert.equal(isRestorableRecord(good), true);
  assert.equal(
    isRestorableRecord({ ...base, undone: { at: 0, source: "human", files: [] } }),
    true,
  );
  assert.equal(
    isRestorableRecord({
      ...base,
      undone: {
        at: 1,
        source: "human",
        files: Array.from({ length: 5000 }, () => ({ path: "p", status: "s" })),
      },
    }),
    true,
  );

  const badList: unknown[] = [
    { at: NaN, source: "human", files: [] },
    { at: Infinity, source: "human", files: [] },
    { at: "123", source: "human", files: [] },
    { at: 1, source: "model", files: [] },
    { at: 1, source: "human", files: "not-array" },
    {
      at: 1,
      source: "human",
      files: Array.from({ length: 5001 }, () => ({ path: "p", status: "s" })),
    },
    { at: 1, source: "human", files: [null] },
    { at: 1, source: "human", files: [{ status: "restored" }] },
    { at: 1, source: "human", files: [{ path: "", status: "restored" }] },
    { at: 1, source: "human", files: [{ path: "x".repeat(1025), status: "restored" }] },
    { at: 1, source: "human", files: [{ path: "a.ts", status: "" }] },
    { at: 1, source: "human", files: [{ path: "a.ts", status: "x".repeat(33) }] },
    null,
  ];
  for (const u of badList) {
    assert.equal(
      isRestorableRecord({ ...base, undone: u }),
      false,
      JSON.stringify(u)?.slice(0, 80),
    );
  }
});

test("registry attach-undone 首次写入触发订阅且二次提交幂等不覆盖", async () => {
  const reg = new TaskRegistry();
  const emitted: Array<{ id: string; undoneAt?: number }> = [];
  reg.subscribe((next) => emitted.push({ id: next.id, undoneAt: next.undone?.at }));
  await reg.submit({ kind: "restore", record: baseRecord({ id: "reg-u-1" }) });
  assert.equal(emitted.length, 0);

  const first = await reg.submit({
    kind: "attach-undone",
    id: "reg-u-1",
    undone: { at: 1000, source: "human", files: [{ path: "a", status: "restored" }] },
  });
  assert.equal(first.changed, true);
  assert.equal(emitted.length, 1);
  assert.equal(reg.get("reg-u-1")?.undone?.at, 1000);

  const second = await reg.submit({
    kind: "attach-undone",
    id: "reg-u-1",
    undone: { at: 2000, source: "human", files: [] },
  });
  assert.equal(second.changed, false);
  assert.equal(emitted.length, 1, "幂等拒绝不重复发事件");
  assert.equal(reg.get("reg-u-1")?.undone?.at, 1000);
});

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  env.GIT_AUTHOR_NAME = "FH T";
  env.GIT_AUTHOR_EMAIL = "fh-t@example.invalid";
  env.GIT_COMMITTER_NAME = "FH T";
  env.GIT_COMMITTER_EMAIL = "fh-t@example.invalid";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

function git(args: string[], input?: string): string {
  return execFileSync("git", args, {
    input,
    env: cleanGitEnv(),
    encoding: "utf8",
  }).trim();
}

test("105 条检查点（截断到 100）加过期旧项：锚 entryCount 与 previewUndo/undo 口径一致", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "fh-undo-retain-"));
  try {
    const freehandHome = path.join(root, ".freehand");
    const sessionDir = path.join(freehandHome, "sessions", "s-retain");
    const workdir = path.join(root, "proj");
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    const workdirReal = realpathSync(workdir);
    const storeDir = shadowStorePath({
      sessionDir,
      freehandHome,
      resolvedWorkdir: workdirReal,
      hasLegacyStore: false,
    });
    git(["-c", "init.defaultBranch=main", "init", "--bare", storeDir]);

    const blobB = git(
      [`--git-dir=${storeDir}`, "hash-object", "-w", "--stdin"],
      "before-content\n",
    );
    const blobA = git([`--git-dir=${storeDir}`, "hash-object", "-w", "--stdin"], "after-content\n");
    const treeBefore = git([`--git-dir=${storeDir}`, "mktree"], `100644 blob ${blobB}\ta.txt\n`);
    const treeAfter = git([`--git-dir=${storeDir}`, "mktree"], `100644 blob ${blobA}\ta.txt\n`);
    const c0 = git([`--git-dir=${storeDir}`, "commit-tree", treeBefore], "before\n");
    const c1 = git([`--git-dir=${storeDir}`, "commit-tree", treeAfter, "-p", c0], "after\n");

    const nowSec = 1_700_000_000;
    const oldSec = nowSec - 31 * 86400;
    const items: Array<Record<string, unknown>> = [
      { commit: "a".repeat(40), end: "b".repeat(40), time: oldSec, end_time: oldSec },
    ];
    for (let i = 0; i < 105; i++) {
      if (i === 104) {
        items.push({ commit: c0, end: c1, time: nowSec, end_time: nowSec, owner: "s-retain" });
      } else {
        items.push({
          commit: i.toString(16).padStart(40, "0"),
          end: "b".repeat(40),
          time: nowSec - 100 + i * 0.5,
          end_time: nowSec - 99 + i * 0.5,
        });
      }
    }
    assert.equal(items.length, 106);
    writeFileSync(path.join(sessionDir, "snapshots.json"), JSON.stringify(items), "utf8");
    writeFileSync(path.join(workdir, "a.txt"), "after-content\n", "utf8");

    const anchorRes = await inspectFreehandSnapshot({
      sessionDir,
      startedAt: (nowSec - 10) * 1000,
      finishedAt: (nowSec + 10) * 1000,
      freehandHome,
      nowSeconds: nowSec + 1,
    });
    assert.deepEqual(anchorRes, {
      sessionDir,
      commit: c0,
      end: c1,
      entryCount: 100,
    });

    const common = {
      sessionDir,
      workdir: workdirReal,
      freehandHome,
      expectedCommit: anchorRes!.commit,
      expectedEnd: anchorRes!.end,
      expectedEntryCount: anchorRes!.entryCount,
      nowSeconds: nowSec + 2,
    };
    const pv = await previewUndo(common);
    assert.equal(pv.ok, true);
    const ur = await undo(common);
    assert.equal(ur.ok, true);
    assert.equal(readFileSync(path.join(workdir, "a.txt"), "utf8"), "before-content\n");

    const afterIdx = readSnapshotIndex({ sessionDir, nowSeconds: nowSec + 3 });
    assert.equal(afterIdx.status, "ok");
    if (afterIdx.status === "ok") {
      assert.equal(afterIdx.entries.length, 99, "保留后条目减 1");
      assert.equal(afterIdx.allEntries.length, 99, "磁盘写回条目总数也减 1");
    }
    assert.equal(existsSync(path.join(sessionDir, "snapshots.json")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recordWorkdir 经 preview 入参锁定：worktree 缺 worktree 对象时回退 workCwd 而不抛错", async () => {
  const rec = baseRecord({
    isolation: "worktree",
    worktree: undefined,
    workCwd: "/tmp/wd-only-path",
  });
  const { deps, previews } = depsSpy();
  let r: Awaited<ReturnType<typeof executeFreehandUndoCommand>> | undefined;
  let threw = false;
  try {
    r = await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: true },
      allRecords: [rec],
      deps,
    });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, "worktree 缺 worktree 对象不得抛 TypeError");
  assert.equal(r?.executed, true);
  assert.equal((previews[0] as { workdir: string }).workdir, "/tmp/wd-only-path");
});

test("recordWorkdir 经 preview 入参锁定：非 worktree 标记时优先用 workCwd 而非 worktree.path", async () => {
  const rec = baseRecord({
    isolation: undefined,
    workCwd: "/tmp/wd-real-dir",
    worktree: { path: "/tmp/wt-other-dir", branch: "b", baseCommit: SHA_C },
  });
  const { deps, previews } = depsSpy();
  await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: rec.id, confirm: true },
    allRecords: [rec],
    deps,
  });
  assert.equal((previews[0] as { workdir: string }).workdir, "/tmp/wd-real-dir");

  for (const wc of ["", undefined] as const) {
    const { deps: d2, previews: p2 } = depsSpy();
    await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: true },
      allRecords: [baseRecord({ workCwd: wc, isolation: undefined })],
      deps: d2,
    });
    assert.equal((p2[0] as { workdir: string }).workdir, "");
  }
});

test("eligibility 跳过 freehandSnapshot 缺失的在飞 Freehand 兄弟而不抛 TypeError", () => {
  const self = baseRecord();
  const noSnapSibling = baseRecord({
    id: "fh-sib-nosnap",
    status: "running",
    workCwd: "/tmp/other-workdir-not-same",
    freehandSnapshot: undefined,
  });
  let res: ReturnType<typeof checkFreehandUndoEligibility> | undefined;
  let threw = false;
  try {
    res = checkFreehandUndoEligibility({ record: self, allRecords: [self, noSnapSibling] });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, "无锚兄弟不得触发 TypeError");
  assert.deepEqual(res, { ok: true });
});

test("formatUndoPreview 首行精确等于任务前8位与检查点前8位固定文案", () => {
  const text = formatUndoPreview({
    record: baseRecord({ id: "abcdefgh999999" }),
    preview: { commit: "12345678abcdef", files: [], ops: [] },
  });
  const firstLine = text.split("\n")[0];
  assert.equal(firstLine, "【快照回滚预览】任务 abcdefgh（检查点 12345678）");
});

test("formatUndoPreview 恰好 20 个操作时不显示未列出提示且 20 个全部列出", () => {
  const ops = Array.from({ length: 20 }, (_, i) => ({
    kind: i === 0 ? ("delete" as const) : ("write" as const),
    path: `p${i}.txt`,
  }));
  const text = formatUndoPreview({
    record: baseRecord({ id: "rec20" }),
    preview: { commit: SHA_C, files: ops.map((o) => o.path), ops },
  });
  const lines = text.split("\n");
  assert.equal(lines[1], `将恢复 19 个文件，将移除 1 个新增文件`);
  assert.equal(
    lines.some((l) => l.includes("…另有")),
    false,
  );
  for (const op of ops) {
    assert.ok(lines.includes(`  ${op.kind === "write" ? "恢复" : "删除"} ${op.path}`), op.path);
  }
});

test("previewUndoCodeMessage conflict 在 extra 缺省、conflicts 缺省、空数组与 12 项时精确输出", () => {
  const baseText = "为避免覆盖任务后的修改，整单未回滚、0 文件改动";
  const extraArgs: Array<{ conflicts?: Array<{ path: string; reason: string }> } | undefined> = [
    undefined,
    {},
    { conflicts: [] },
  ];
  for (const arg of extraArgs) {
    let out = "";
    let threw = false;
    try {
      out = previewUndoCodeMessage("conflict", arg);
    } catch {
      threw = true;
    }
    assert.equal(threw, false);
    assert.equal(out, baseText);
  }
  const twelve = Array.from({ length: 12 }, (_, i) => ({ path: `c${i}.txt`, reason: "r" }));
  assert.equal(
    previewUndoCodeMessage("conflict", { conflicts: twelve }),
    `${baseText}（冲突文件：c0.txt、c1.txt、c2.txt、c3.txt、c4.txt、c5.txt、c6.txt、c7.txt、c8.txt、c9.txt）`,
  );
});

test("传给 deps.preview 的 baseParams 精确包含 alreadyUndone:false 与 sessionHasActiveTask:false", async () => {
  const rec = baseRecord();
  const { deps, previews, undos } = depsSpy();
  await executeFreehandUndoCommand({
    parsed: { kind: "undo", taskId: rec.id, confirm: true },
    allRecords: [rec],
    deps,
  });
  const expectedParams = {
    sessionDir: "/tmp/fh-s",
    workdir: "/tmp/work-a",
    expectedCommit: SHA_C,
    expectedEnd: SHA_E,
    expectedEntryCount: 2,
    alreadyUndone: false,
    sessionHasActiveTask: false,
  };
  assert.deepEqual(previews[0], expectedParams);
  assert.deepEqual(undos[0], expectedParams);
});
