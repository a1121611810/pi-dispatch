import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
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
import { executeFreehandUndoCommand } from "../src/core/freehand-undo.ts";
import { formatUndoPreview } from "../src/core/freehand-undo.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";
import { isRestorableRecord } from "../src/core/storage/paths.ts";
import { previewUndo, readSnapshotIndex, undo } from "../src/host/freehand-snapshot-store.ts";
import piDispatchEntry from "../src/index.ts";

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  env.GIT_AUTHOR_NAME = "FH U";
  env.GIT_AUTHOR_EMAIL = "fh-u@example.invalid";
  env.GIT_COMMITTER_NAME = "FH U";
  env.GIT_COMMITTER_EMAIL = "fh-u@example.invalid";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

function git(args: string[], input?: string): string {
  return execFileSync("git", args, { input, env: cleanGitEnv(), encoding: "utf8" }).trim();
}

interface UndoFixture {
  root: string;
  freehandHome: string;
  sessionDir: string;
  sessionId: string;
  workdir: string;
  storeDir: string;
  beforeCommit: string;
  afterCommit: string;
  indexPath: string;
  indexRaw: string;
}

function makeTree(storeDir: string, files: Record<string, string>): string {
  const lines: string[] = [];
  for (const [name, content] of Object.entries(files).sort()) {
    const oid = git([`--git-dir=${storeDir}`, "hash-object", "-w", "--stdin"], content);
    lines.push(`100644 blob ${oid}\t${name}\n`);
  }
  return git([`--git-dir=${storeDir}`, "mktree"], lines.join(""));
}

function setupUndoFixture(prefix: string): UndoFixture {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const freehandHome = path.join(root, ".freehand");
  const sessionId = "sess-undo-1";
  const sessionDir = path.join(freehandHome, "sessions", sessionId);
  const workdir = path.join(root, "project");
  mkdirSync(workdir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const workdirReal = realpathSync(workdir);
  const storeDir = shadowStorePath({
    sessionDir,
    freehandHome,
    resolvedWorkdir: workdirReal,
    hasLegacyStore: false,
  });
  git(["-c", "init.defaultBranch=main", "init", "--bare", storeDir]);

  const t0 = makeTree(storeDir, { "keep.txt": "keep\n" });
  const c0 = git([`--git-dir=${storeDir}`, "commit-tree", t0], "entry zero\n");
  const tBefore = makeTree(storeDir, {
    "a.txt": "before-a\n",
    "gone.txt": "before-gone\n",
    "keep.txt": "keep\n",
  });
  const beforeCommit = git(
    [`--git-dir=${storeDir}`, "commit-tree", tBefore, "-p", c0],
    "turn start\n",
  );
  const tAfter = makeTree(storeDir, {
    "a.txt": "after-a\n",
    "new.txt": "brand-new\n",
    "keep.txt": "keep\n",
  });
  const afterCommit = git(
    [`--git-dir=${storeDir}`, "commit-tree", tAfter, "-p", beforeCommit],
    "turn end\n",
  );

  const nowSec = Math.floor(Date.now() / 1000);
  const entries = [
    { commit: c0, end: beforeCommit, time: nowSec - 120, end_time: nowSec - 90, owner: sessionId },
    {
      commit: beforeCommit,
      end: afterCommit,
      time: nowSec - 30,
      end_time: nowSec - 5,
      owner: sessionId,
    },
  ];
  const indexPath = path.join(sessionDir, "snapshots.json");
  const indexRaw = JSON.stringify(entries, null, 1) + "\n";
  writeFileSync(indexPath, indexRaw, "utf8");

  writeWorkdirAfter(workdir);

  return {
    root,
    freehandHome,
    sessionDir,
    sessionId,
    workdir: workdirReal,
    storeDir,
    beforeCommit,
    afterCommit,
    indexPath,
    indexRaw,
  };
}

function writeWorkdirAfter(workdir: string): void {
  writeFileSync(path.join(workdir, "keep.txt"), "keep\n");
  writeFileSync(path.join(workdir, "a.txt"), "after-a\n");
  writeFileSync(path.join(workdir, "new.txt"), "brand-new\n");
  rmSync(path.join(workdir, "gone.txt"), { force: true });
}

async function seedRegWithRecord(
  f: UndoFixture,
  storage: Storage,
  extra: Partial<TaskRecord> = {},
): Promise<{ reg: TaskRegistry; rec: TaskRecord }> {
  const reg = new TaskRegistry((next) => {
    storage.persistRecord(next);
  });
  const rec: TaskRecord = {
    id: "fh-undo-task-001",
    status: "succeeded",
    task: "修改 a 新增 new 删除 gone",
    backend: "freehand",
    startedAt: Date.now() - 60_000,
    finishedAt: Date.now(),
    workCwd: f.workdir,
    freehandSnapshot: {
      sessionDir: f.sessionDir,
      commit: f.beforeCommit,
      end: f.afterCommit,
      entryCount: 2,
    },
    ...extra,
  };
  await reg.submit({ kind: "restore", record: rec });
  storage.persistRecord(rec);
  return { reg, rec };
}

function realDeps(f: UndoFixture, reg: TaskRegistry) {
  return {
    inFlight: new Set<string>(),
    preview: (p: {
      sessionDir: string;
      workdir: string;
      expectedCommit: string;
      expectedEnd: string;
      expectedEntryCount: number;
      alreadyUndone: boolean;
      sessionHasActiveTask: boolean;
    }) =>
      previewUndo({
        sessionDir: p.sessionDir,
        workdir: p.workdir,
        freehandHome: f.freehandHome,
        expectedCommit: p.expectedCommit,
        expectedEnd: p.expectedEnd,
        expectedEntryCount: p.expectedEntryCount,
        alreadyUndone: p.alreadyUndone,
        sessionHasActiveTask: p.sessionHasActiveTask,
      }),
    undo: (p: {
      sessionDir: string;
      workdir: string;
      expectedCommit: string;
      expectedEnd: string;
      expectedEntryCount: number;
      alreadyUndone: boolean;
      sessionHasActiveTask: boolean;
    }) =>
      undo({
        sessionDir: p.sessionDir,
        workdir: p.workdir,
        freehandHome: f.freehandHome,
        expectedCommit: p.expectedCommit,
        expectedEnd: p.expectedEnd,
        expectedEntryCount: p.expectedEntryCount,
        alreadyUndone: p.alreadyUndone,
        sessionHasActiveTask: p.sessionHasActiveTask,
      }),
    submitUndone: async (taskId: string, undoneReceipt: NonNullable<TaskRecord["undone"]>) => {
      const res = await reg.submit({ kind: "attach-undone", id: taskId, undone: undoneReceipt });
      return res.changed || reg.get(taskId)?.undone !== undefined;
    },
  };
}

test("真实 git + Storage：无 confirm 不改盘，confirm 恢复三态文件、落 undone 回执且二次拒绝（FG-8）", async () => {
  const f = setupUndoFixture("fh-undo-int-");
  try {
    const storage = new Storage(path.join(f.root, "store"), f.workdir);
    const { reg, rec } = await seedRegWithRecord(f, storage);
    const deps = realDeps(f, reg);

    // 1. 不带 confirm 且无 confirmSelect：只预览不执行，磁盘完全不变
    const previewOnly = await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: false },
      allRecords: reg.list(),
      deps,
    });
    assert.equal(previewOnly.executed, false);
    assert.ok(previewOnly.text.includes("未执行：请先核对以上清单"));
    assert.equal(readFileSync(path.join(f.workdir, "a.txt"), "utf8"), "after-a\n");
    assert.equal(existsSync(path.join(f.workdir, "new.txt")), true);
    assert.equal(existsSync(path.join(f.workdir, "gone.txt")), false);
    assert.equal(readFileSync(f.indexPath, "utf8"), f.indexRaw);

    // 2. 带 confirm 执行
    const done = await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: true },
      allRecords: reg.list(),
      deps,
    });
    assert.equal(done.executed, true);
    assert.equal(done.persisted, true);
    assert.ok(done.text.includes("已记 undone 回执"));

    assert.equal(readFileSync(path.join(f.workdir, "a.txt"), "utf8"), "before-a\n");
    assert.equal(existsSync(path.join(f.workdir, "new.txt")), false);
    assert.equal(readFileSync(path.join(f.workdir, "gone.txt"), "utf8"), "before-gone\n");
    assert.equal(readFileSync(path.join(f.workdir, "keep.txt"), "utf8"), "keep\n");

    const diskJsonPath = storage.recordPath(rec.id);
    const diskJson = JSON.parse(readFileSync(diskJsonPath, "utf8")) as TaskRecord;
    assert.equal(isRestorableRecord(diskJson), true);
    assert.equal(diskJson.undone?.source, "human");
    assert.ok(typeof diskJson.undone?.at === "number");
    assert.deepEqual(diskJson.undone?.files, [
      { path: "a.txt", status: "restored" },
      { path: "gone.txt", status: "restored" },
      { path: "new.txt", status: "removed" },
    ]);
    const restored = storage.restoreRecords().find((r) => r.id === rec.id);
    assert.deepEqual(restored?.undone, diskJson.undone);

    const idxAfter = readSnapshotIndex({ sessionDir: f.sessionDir });
    assert.equal(idxAfter.status, "ok");
    if (idxAfter.status === "ok") assert.equal(idxAfter.entries.length, 1, "只剩前一条检查点");

    // 3. 连续第二次撤销：eligibility already-undone 拒绝，磁盘与索引都不动
    const second = await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: true },
      allRecords: reg.list(),
      deps,
    });
    assert.equal(second.executed, false);
    assert.ok(second.text.includes("不可重复撤销"));
    assert.equal(readFileSync(path.join(f.workdir, "a.txt"), "utf8"), "before-a\n");
    assert.equal(readFileSync(path.join(f.workdir, "gone.txt"), "utf8"), "before-gone\n");
    const idxSecond = readSnapshotIndex({ sessionDir: f.sessionDir });
    if (idxSecond.status === "ok") assert.equal(idxSecond.entries.length, 1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("FG-5 用户在任务后追加 USER_SENTINEL_XYZ：Undo 拒绝且原字节与索引原样保留", async () => {
  const f = setupUndoFixture("fh-undo-sentinel-");
  try {
    const storage = new Storage(path.join(f.root, "store"), f.workdir);
    const { reg, rec } = await seedRegWithRecord(f, storage);
    const target = path.join(f.workdir, "a.txt");
    writeFileSync(target, "after-a\nUSER_SENTINEL_XYZ\n", "utf8");

    const r = await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: true },
      allRecords: reg.list(),
      deps: realDeps(f, reg),
    });
    assert.equal(r.executed, false);
    assert.ok(r.text.includes("0 文件改动"), r.text);
    assert.equal(readFileSync(target, "utf8"), "after-a\nUSER_SENTINEL_XYZ\n");
    assert.equal(readFileSync(f.indexPath, "utf8"), f.indexRaw);
    const diskJson = JSON.parse(readFileSync(storage.recordPath(rec.id), "utf8")) as TaskRecord;
    assert.equal(diskJson.undone, undefined);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("worktree 隔离记录预览提示合并风险并在 worktree.path 上执行", async () => {
  const f = setupUndoFixture("fh-undo-wt-");
  try {
    const storage = new Storage(path.join(f.root, "store"), f.workdir);
    const wtPath = path.join(f.root, "wt-copy");
    mkdirSync(wtPath, { recursive: true });
    writeWorkdirAfter(wtPath);
    const wtStoreDir = shadowStorePath({
      sessionDir: f.sessionDir,
      freehandHome: f.freehandHome,
      resolvedWorkdir: realpathSync(wtPath),
      hasLegacyStore: false,
    });
    cpSync(f.storeDir, wtStoreDir, { recursive: true });
    const { reg, rec } = await seedRegWithRecord(f, storage, {
      isolation: "worktree",
      worktree: { path: wtPath, branch: "pi-dispatch/wt1", baseCommit: f.beforeCommit },
      workCwd: f.workdir,
    });

    const r = await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: false },
      allRecords: reg.list(),
      deps: { ...realDeps(f, reg), inFlight: new Set(), confirmSelect: undefined },
    });
    assert.equal(r.executed, false);
    assert.ok(r.text.includes("本单在隔离 worktree 中：若你已将 worktree 分支合并进主仓"), r.text);
    const previewOnlyText = formatUndoPreview({
      record: rec,
      preview: {
        commit: f.beforeCommit,
        files: ["a.txt"],
        ops: [{ kind: "write", path: "a.txt" }],
      },
    });
    assert.ok(previewOnlyText.includes("本单在隔离 worktree 中"));

    const done = await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: rec.id, confirm: true },
      allRecords: reg.list(),
      deps: realDeps(f, reg),
    });
    assert.equal(done.executed, true);
    assert.ok(done.text.includes("主仓中已合并的 commit 不会被本次文件恢复撤回"));
    assert.equal(readFileSync(path.join(wtPath, "a.txt"), "utf8"), "before-a\n");
    assert.equal(
      readFileSync(path.join(f.workdir, "a.txt"), "utf8"),
      "after-a\n",
      "主目录 workCwd 文件未被碰",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("piDispatchEntry 真实 /freehand undo confirm 发持久卡且 dispatch_list 带 undone、未撤单不带键", async () => {
  const f = setupUndoFixture("fh-undo-pi-");
  const prevHome = process.env.HOME;
  const prevFhHome = process.env.FREEHAND_HOME;
  const prevDepth = process.env.PI_DISPATCH_DEPTH;
  try {
    process.env.HOME = f.root;
    process.env.FREEHAND_HOME = f.freehandHome;
    delete process.env.PI_DISPATCH_DEPTH;

    const stub = path.join(f.root, "fh-stub-undo.mjs");

    const seqFile = path.join(f.root, "stub-seq.txt");
    writeFileSync(seqFile, "0");
    writeFileSync(
      stub,
      [
        `#!${process.execPath}`,
        'import fs from "node:fs";',
        "const a = process.argv.slice(2);",
        'if (a.includes("--version")) { console.log("freehand 0.2.2"); process.exit(0); }',
        'if (a.includes("--help")) { console.log("-p, --print --json --effort"); process.exit(0); }',
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        `  const seqPath = ${JSON.stringify(seqFile)};`,
        "  const n = Number(fs.readFileSync(seqPath, 'utf8')) + 1; fs.writeFileSync(seqPath, String(n));",
        `  const sid = n === 1 ? ${JSON.stringify(f.sessionId)} : ${JSON.stringify(f.sessionId)} + "-2";`,
        `  const dir = ${JSON.stringify(path.dirname(f.sessionDir))} + "/" + sid;`,
        "  console.log(JSON.stringify({ type: 'session', schema: 1, id: sid, path: dir }));",
        "  console.log(JSON.stringify({ type: 'result', status: 'done', summary: 'done', model: 'm', usage: { input_tokens: 5, output_tokens: 3 } }));",
        "});",
      ].join("\n"),
      "utf8",
    );
    chmodSync(stub, 0o755);

    const cfgDir = path.join(f.root, ".pi", "dispatch");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      path.join(cfgDir, "config.json"),
      JSON.stringify({ version: 1, freehand: { enabled: true, executable: stub } }),
    );

    const tools = new Map<
      string,
      {
        execute: (
          id: string,
          args: Record<string, unknown>,
        ) => Promise<{ content: Array<{ text: string }> }>;
      }
    >();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
    const sent: Array<{ content?: string; customType?: string; display?: boolean }> = [];
    const sentOpts: Array<{ triggerTurn?: boolean }> = [];
    const notifies: string[] = [];
    const fakePi = {
      registerTool(def: {
        name: string;
        execute: (
          id: string,
          args: Record<string, unknown>,
        ) => Promise<{ content: Array<{ text: string }> }>;
      }) {
        tools.set(def.name, def);
      },
      registerCommand(
        name: string,
        def: { handler: (args: string, ctx: unknown) => Promise<void> },
      ) {
        commands.set(name, def);
      },
      registerMarkdownTransformer() {},
      registerEntryRenderer() {},
      on(event: string, cb: (ev: unknown, ctx: unknown) => unknown) {
        const arr = handlers.get(event) ?? [];
        arr.push(cb);
        handlers.set(event, arr);
        return () => {};
      },
      appendEntry() {},
      sendMessage(
        msg: { content?: string; customType?: string; display?: boolean },
        opts?: { triggerTurn?: boolean },
      ) {
        sent.push(msg);
        sentOpts.push(opts ?? {});
        return Promise.resolve();
      },
    };
    piDispatchEntry(fakePi as never);

    const ctx = {
      hasUI: true,
      mode: "rpc",
      cwd: f.workdir,
      ui: {
        notify: (text: string) => notifies.push(text),
        setWidget() {},
        setStatus() {},
        select: () => Promise.resolve("确认恢复这些文件"),
      },
      modelRegistry: { getAll: () => [] },
    };
    for (const cb of handlers.get("session_start") ?? []) await cb({}, ctx);

    try {
      const tool = tools.get("dispatch_task")!;
      const d1 = await tool.execute("u1", {
        taskDescription: "undo 集成任务 1",
        readOnly: "strict",
      });
      const p1 = JSON.parse(d1.content[0]!.text.split("\n后端：")[0]!) as { taskId: string };
      const d2 = await tool.execute("u2", {
        taskDescription: "不撤销的集成任务 2",
        readOnly: "strict",
      });
      const p2 = JSON.parse(d2.content[0]!.text.split("\n后端：")[0]!) as { taskId: string };

      const listTool = tools.get("dispatch_list")!;
      let rows: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 200; i++) {
        const listed = JSON.parse((await listTool.execute("l1", {})).content[0]!.text) as {
          records: Array<Record<string, unknown>>;
        };
        rows = listed.records;
        const r1 = rows.find((r) => r.id === p1.taskId);
        const r2 = rows.find((r) => r.id === p2.taskId);
        if (r1?.status === "succeeded" && r2?.status === "succeeded") break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const row1Before = rows.find((r) => r.id === p1.taskId)!;
      const row2Before = rows.find((r) => r.id === p2.taskId)!;
      assert.equal("undone" in row1Before, false);
      assert.equal("undone" in row2Before, false);

      // 只有任务 1 的 sessionDir 有我们预置的快照索引（任务 2 的 sid-2 无索引，inspector 不钉锚或找不同锚）
      const cmd = commands.get("freehand")!;
      sent.length = 0;
      sentOpts.length = 0;
      await cmd.handler(`undo ${p1.taskId} confirm`, ctx);

      const card = sent.find((m) => m.customType === "freehand-review");
      assert.ok(card !== undefined, "应发出持久 undo 回执卡");
      assert.ok(String(card.content).includes("已记 undone 回执"), String(card.content));
      const cardIdx = sent.indexOf(card);
      assert.equal(sentOpts[cardIdx]?.triggerTurn, false);

      const listedAfter = JSON.parse((await listTool.execute("l-after", {})).content[0]!.text) as {
        records: Array<Record<string, unknown>>;
      };
      const t1After = listedAfter.records.find((r) => r.id === p1.taskId)!;
      assert.ok(t1After.undone !== undefined, "dispatch_list 已撤销任务带 undone 字段");
      const undoneObj = t1After.undone as { source: string; files: unknown[] };
      assert.equal(undoneObj.source, "human");
      assert.ok(undoneObj.files.length > 0);
      const t2After = listedAfter.records.find((r) => r.id === p2.taskId)!;
      assert.equal("undone" in t2After, false, "未撤销任务的 dispatch_list 不带 undone 键");
    } finally {
      for (const cb of handlers.get("session_shutdown") ?? []) await cb({}, ctx);
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevFhHome === undefined) delete process.env.FREEHAND_HOME;
    else process.env.FREEHAND_HOME = prevFhHome;
    if (prevDepth === undefined) delete process.env.PI_DISPATCH_DEPTH;
    else process.env.PI_DISPATCH_DEPTH = prevDepth;
    rmSync(f.root, { recursive: true, force: true });
  }
});
