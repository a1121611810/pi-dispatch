import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { shadowStorePath } from "../src/core/freehand-snapshot.ts";
import {
  buildShadowGitPrefix,
  cleanGitEnv,
  detectIgnoreCase,
  previewUndo,
  readSnapshotIndex,
  resolveStorePaths,
  runGitShadow,
  snapshotDiff,
  undo,
  undoLockPath,
  type ShadowGitRunner,
} from "../src/host/freehand-snapshot-store.ts";

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  env.GIT_AUTHOR_NAME = "FH Test";
  env.GIT_AUTHOR_EMAIL = "fh-test@example.invalid";
  env.GIT_COMMITTER_NAME = "FH Test";
  env.GIT_COMMITTER_EMAIL = "fh-test@example.invalid";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

function gitBuf(args: string[], input?: string | Buffer): Buffer {
  return execFileSync("git", args, {
    input,
    env: cleanEnv(),
    maxBuffer: 32 * 1024 * 1024,
  });
}

function git(args: string[], input?: string | Buffer): string {
  return gitBuf(args, input).toString("utf8").trim();
}

type TreeFiles = Record<string, string | Buffer | { data: string | Buffer; mode?: string }>;

function writeTree(storeDir: string, files: TreeFiles): string {
  const normalized: Record<string, { data: string | Buffer; mode: string }> = {};
  for (const [k, v] of Object.entries(files)) {
    if (typeof v === "object" && v !== null && !Buffer.isBuffer(v) && "data" in v) {
      normalized[k] = { data: v.data, mode: v.mode ?? "100644" };
    } else {
      normalized[k] = { data: v as string | Buffer, mode: "100644" };
    }
  }

  function build(prefix: string): string {
    const dirs = new Set<string>();
    const direct = new Map<string, { data: string | Buffer; mode: string }>();
    for (const [p, v] of Object.entries(normalized)) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) direct.set(rest, v);
      else dirs.add(rest.slice(0, slash));
    }
    const lines: string[] = [];
    for (const d of [...dirs].sort()) {
      lines.push(`040000 tree ${build(prefix + d + "/")}\t${d}\n`);
    }
    for (const [name, v] of [...direct.entries()].sort()) {
      const oid = git([`--git-dir=${storeDir}`, "hash-object", "-w", "--stdin"], v.data);
      lines.push(`${v.mode} blob ${oid}\t${name}\n`);
    }
    return git([`--git-dir=${storeDir}`, "mktree"], lines.join(""));
  }
  return build("");
}

function writeCommit(storeDir: string, tree: string, message: string, parent?: string): string {
  const args = [`--git-dir=${storeDir}`, "commit-tree", tree];
  if (parent !== undefined) args.push("-p", parent);
  return git(args, message);
}

function clearDirContents(dir: string): void {
  for (const name of readdirSync(dir)) {
    rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

function writeWorkFiles(workdir: string, files: Record<string, string | Buffer>): void {
  clearDirContents(workdir);
  for (const [rel, data] of Object.entries(files)) {
    const abs = path.join(workdir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, data);
  }
}

interface BaseFixture {
  root: string;
  freehandHome: string;
  sessionsRoot: string;
  sessionId: string;
  sessionDir: string;
  workdir: string;
  workdirReal: string;
  storeDir: string;
  nowSeconds: number;
}

function createBaseFixture(): BaseFixture {
  const root = mkdtempSync(path.join(tmpdir(), "fh-snap-store-"));
  const freehandHome = path.join(root, ".freehand");
  const sessionId = "session-alpha";
  const sessionsRoot = path.join(freehandHome, "sessions");
  const sessionDir = path.join(sessionsRoot, sessionId);
  const workdir = path.join(root, "project");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  const workdirReal = realpathSync(workdir);
  const storeDir = shadowStorePath({
    sessionDir,
    freehandHome,
    resolvedWorkdir: workdirReal,
    hasLegacyStore: false,
  });
  // 独立公式复核一次 storeDir 位置，避免纯函数自证
  const expectedHash = createHash("sha256").update(workdirReal, "utf8").digest("hex").slice(0, 16);
  assert.equal(storeDir, path.join(freehandHome, "snapshots", `project-${expectedHash}`));
  git(["-c", "init.defaultBranch=main", "init", "--bare", storeDir]);
  return {
    root,
    freehandHome,
    sessionsRoot,
    sessionId,
    sessionDir,
    workdir,
    workdirReal,
    storeDir,
    nowSeconds: Math.floor(Date.now() / 1000),
  };
}

async function withBaseFixture(run: (f: BaseFixture) => Promise<void> | void): Promise<void> {
  const f = createBaseFixture();
  try {
    await run(f);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
}

interface TwoTurnFixture extends BaseFixture {
  c0: string;
  c1: string;
  c2: string;
  entries: Array<Record<string, unknown>>;
  indexRaw: string;
  lastParams: {
    sessionDir: string;
    workdir: string;
    freehandHome: string;
    nowSeconds: number;
    expectedCommit: string;
    expectedEnd: string;
    expectedEntryCount: number;
  };
}

function setupTwoTurns(f: BaseFixture): TwoTurnFixture {
  const t0 = writeTree(f.storeDir, {
    "a.txt": "v0\n",
    "keep.txt": "keep0\n",
    "del.txt": "del0\n",
  });
  const c0 = writeCommit(f.storeDir, t0, "turn 0 start\n");
  const t1 = writeTree(f.storeDir, {
    "a.txt": "v1\n",
    "keep.txt": "keep1\n",
    "del.txt": "del1\n",
    "run.sh": { data: "echo before\n", mode: "100755" },
  });
  const c1 = writeCommit(f.storeDir, t1, 'turn 1 end\n\nleft out: ["secret.env"]\n', c0);
  const t2 = writeTree(f.storeDir, {
    "a.txt": "v2\n",
    "keep.txt": "keep2\n",
    "run.sh": { data: "echo after\n", mode: "100755" },
    "newfile.txt": "added-in-turn\n",
    "secret.env": "snap-secret-content\n",
  });
  const c2 = writeCommit(f.storeDir, t2, "turn 2 end\n", c1);

  const base = f.nowSeconds - 600;
  const entries: Array<Record<string, unknown>> = [
    { commit: c0, end: c1, time: base, end_time: base + 50, owner: f.sessionId, label: "one" },
    {
      commit: c1,
      end: c2,
      time: base + 100,
      end_time: base + 160,
      owner: f.sessionId,
      label: "two",
    },
  ];
  const indexRaw = JSON.stringify(entries, null, 1) + "\n";
  writeFileSync(path.join(f.sessionDir, "snapshots.json"), indexRaw);
  writeWorkFiles(f.workdir, {
    "a.txt": "v2\n",
    "keep.txt": "keep2\n",
    "run.sh": "echo after\n",
    "newfile.txt": "added-in-turn\n",
    "secret.env": "LIVE_SECRET_ORIGINAL\n",
    "untouched.txt": "UNTOUCHED_USER_FILE\n",
  });
  chmodSync(path.join(f.workdir, "run.sh"), 0o755);
  return {
    ...f,
    c0,
    c1,
    c2,
    entries,
    indexRaw,
    lastParams: {
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      nowSeconds: f.nowSeconds,
      expectedCommit: c1,
      expectedEnd: c2,
      expectedEntryCount: 2,
    },
  };
}

async function withTwoTurns(run: (f: TwoTurnFixture) => Promise<void>): Promise<void> {
  await withBaseFixture(async (base) => {
    await run(setupTwoTurns(base));
  });
}

function assertTwoTurnDiskBefore(f: TwoTurnFixture): void {
  assert.equal(readFileSync(path.join(f.workdir, "a.txt"), "utf8"), "v2\n");
  assert.equal(readFileSync(path.join(f.workdir, "keep.txt"), "utf8"), "keep2\n");
  assert.equal(readFileSync(path.join(f.workdir, "run.sh"), "utf8"), "echo after\n");
  assert.equal(readFileSync(path.join(f.workdir, "newfile.txt"), "utf8"), "added-in-turn\n");
  assert.equal(existsSync(path.join(f.workdir, "del.txt")), false);
  assert.equal(readFileSync(path.join(f.workdir, "secret.env"), "utf8"), "LIVE_SECRET_ORIGINAL\n");
  assert.equal(
    readFileSync(path.join(f.workdir, "untouched.txt"), "utf8"),
    "UNTOUCHED_USER_FILE\n",
  );
  assert.equal(readFileSync(path.join(f.sessionDir, "snapshots.json"), "utf8"), f.indexRaw);
}

function assertTwoTurnDiskRestored(f: TwoTurnFixture): void {
  assert.equal(readFileSync(path.join(f.workdir, "a.txt"), "utf8"), "v1\n");
  assert.equal(readFileSync(path.join(f.workdir, "keep.txt"), "utf8"), "keep1\n");
  assert.equal(readFileSync(path.join(f.workdir, "del.txt"), "utf8"), "del1\n");
  assert.equal(readFileSync(path.join(f.workdir, "run.sh"), "utf8"), "echo before\n");
  assert.equal(statSync(path.join(f.workdir, "run.sh")).mode & 0o777, 0o755);
  assert.equal(existsSync(path.join(f.workdir, "newfile.txt")), false);
  assert.equal(readFileSync(path.join(f.workdir, "secret.env"), "utf8"), "LIVE_SECRET_ORIGINAL\n");
  assert.equal(
    readFileSync(path.join(f.workdir, "untouched.txt"), "utf8"),
    "UNTOUCHED_USER_FILE\n",
  );
}

function independentFileSha1(absPath: string): string {
  return git(["hash-object", "--no-filters", absPath]);
}

test("readSnapshotIndex：ENOENT、坏 JSON、EACCES 等读取失败、自定义 fileIO 注入映射正确", () => {
  withSyncTemp((dir) => {
    const missing = readSnapshotIndex({ sessionDir: dir });
    assert.deepEqual(missing, { status: "no-checkpoint", rawText: null });

    writeFileSync(path.join(dir, "snapshots.json"), "{broken");
    const bad = readSnapshotIndex({ sessionDir: dir, nowSeconds: 10 });
    assert.equal(bad.status, "invalid-index");
    assert.equal(bad.rawText, "{broken");

    const eacces = readSnapshotIndex({
      sessionDir: dir,
      fileIO: {
        readFile: () => {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        },
      },
    });
    assert.equal(eacces.status, "invalid-index");
    assert.equal(eacces.rawText, null);

    const nonObjThrow = readSnapshotIndex({
      sessionDir: dir,
      fileIO: {
        readFile: () => {
          throw "plain-string-throw";
        },
      },
    });
    assert.equal(nonObjThrow.status, "invalid-index");

    const fakeText = JSON.stringify([{ commit: "a".repeat(40), time: 1, end: "b".repeat(40) }]);
    const injected = readSnapshotIndex({
      sessionDir: dir,
      nowSeconds: 10,
      fileIO: { readFile: (p) => (assert.equal(p, path.join(dir, "snapshots.json")), fakeText) },
    });
    assert.equal(injected.status, "ok");
    assert.equal(injected.rawText, fakeText);
  });
});

function withSyncTemp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), "fh-snap-unit-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("resolveStorePaths：legacy HEAD 优先、标准仓校验、无 HEAD 与非目录报 no-snapshot-store", () => {
  withSyncTemp((root) => {
    const sessionDir = path.join(root, "sessions", "s1");
    const workdir = path.join(root, "proj");
    const freehandHome = path.join(root, ".freehand");
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(workdir, { recursive: true });
    mkdirSync(path.join(freehandHome, "snapshots"), { recursive: true });

    const none = resolveStorePaths({ sessionDir, workdir, freehandHome });
    assert.deepEqual(none, { ok: false, code: "no-snapshot-store" });

    const workdirReal = realpathSync(workdir);
    const storeDir = shadowStorePath({
      sessionDir,
      freehandHome,
      resolvedWorkdir: workdirReal,
      hasLegacyStore: false,
    });
    git(["init", "--bare", storeDir]);
    const resolved = resolveStorePaths({ sessionDir, workdir, freehandHome });
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      assert.equal(resolved.storeDir, storeDir);
      assert.equal(resolved.legacy, false);
      assert.equal(resolved.workdirReal, workdirReal);
    }

    const legacy = path.join(sessionDir, "snapshots.git");
    mkdirSync(legacy);
    // 目录存在但缺 HEAD 时不算 legacy 仓
    assert.equal(resolveStorePaths({ sessionDir, workdir, freehandHome }).ok, true);
    git(["-c", "init.defaultBranch=main", "init", "--bare", legacy]);
    const withLegacy = resolveStorePaths({ sessionDir, workdir, freehandHome });
    assert.equal(withLegacy.ok && withLegacy.legacy, true);
    if (withLegacy.ok) assert.equal(withLegacy.storeDir, legacy);

    // HEAD 变成目录而非文件存在性检查之外：storeDir 指向普通文件时报 no-snapshot-store
    const fileStore = path.join(freehandHome, "not-a-dir");
    writeFileSync(fileStore, "x");
    rmSync(storeDir, { recursive: true });
    symlinkSync(fileStore, storeDir);
    rmSync(legacy, { recursive: true, force: true });
    assert.deepEqual(resolveStorePaths({ sessionDir, workdir, freehandHome }), {
      ok: false,
      code: "no-snapshot-store",
    });

    // workdir 已删除时回退 path.resolve
    const goneWorkdir = path.join(root, "deleted-proj");
    const rGone = resolveStorePaths({ sessionDir, workdir: goneWorkdir, freehandHome });
    assert.equal(rGone.ok, false);
  });
});

test("detectIgnoreCase 与 buildShadowGitPrefix 固定前缀与布尔分支", () => {
  assert.equal(typeof detectIgnoreCase("/nonexistent-dir-xyz-123"), "boolean");
  const p1 = buildShadowGitPrefix({ storeDir: "/tmp/s.git", workdir: "/tmp/w", ignoreCase: true });
  assert.ok(p1.includes("core.fsmonitor=false"));
  assert.ok(p1.includes("core.autocrlf=false"));
  assert.ok(p1.includes("core.ignorecase=true"));
  assert.ok(p1.some((a, i) => a === "-c" && p1[i + 1]?.startsWith("core.hooksPath=")));
  assert.ok(p1.includes("--git-dir=/tmp/s.git"));
  assert.ok(p1.includes("--work-tree=/tmp/w"));
  const p2 = buildShadowGitPrefix({ storeDir: "/tmp/s.git", workdir: "/tmp/w", ignoreCase: false });
  assert.ok(p2.includes("core.ignorecase=false"));
});

test("cleanGitEnv 擦除全部 GIT_* 并设置隔离配置", () => {
  const cleaned = cleanGitEnv({
    PATH: "/usr/bin",
    HOME: "/tmp/fake-home",
    GIT_DIR: "/decoy/.git",
    GIT_WORK_TREE: "/decoy",
    GIT_INDEX_FILE: "/decoy/index",
    GIT_CONFIG_COUNT: "1",
  });
  assert.deepEqual(cleaned, {
    PATH: "/usr/bin",
    HOME: "/tmp/fake-home",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  });
});

test("runGitShadow 正常返回 Buffer，非零退出、超输出上限、超时均拒绝", async () => {
  const out = await runGitShadow(["--version"]);
  assert.ok(Buffer.isBuffer(out) && out.toString("utf8").includes("git version"));

  await assert.rejects(
    runGitShadow(["-c", "core.hooksPath=/dev/null", "--git-dir=/nonexistent-git-dir", "status"]),
    /git-exit-/,
  );
  await assert.rejects(
    runGitShadow(["hash-object", "--stdin"], {
      input: Buffer.from("hello world this is a long payload"),
      maxOutputBytes: 8,
    }),
    /git-output-too-large|git-exit-/,
  );
  await assert.rejects(
    runGitShadow(["-c", "alias.sleepy=!exec sleep 1", "sleepy"], { timeoutMs: 100 }),
    /git-timeout/,
  );
});

test("snapshotDiff 基本 turn 对比：M/A/D、二进制统计、totals 与默认 entry.end", async () => {
  await withBaseFixture(async (f) => {
    const before = writeTree(f.storeDir, {
      "mod.txt": "line1\nline2\n",
      "del.txt": "gone content\n",
      "bin.dat": Buffer.from([0, 1, 2, 3, 0, 255]),
    });
    const bCommit = writeCommit(f.storeDir, before, "before turn\n");
    const after = writeTree(f.storeDir, {
      "mod.txt": "line1\nline3\nline4\n",
      "add.txt": "newly added line\n",
      "bin.dat": Buffer.from([0, 1, 2, 3, 4, 5, 0, 254]),
    });
    const endCommit = writeCommit(f.storeDir, after, "after turn\n", bCommit);
    const entries = [
      { commit: bCommit, end: endCommit, time: f.nowSeconds - 10, end_time: f.nowSeconds - 5 },
    ];
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify(entries, null, 1) + "\n",
    );

    const r = await snapshotDiff({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      commit: bCommit,
      nowSeconds: f.nowSeconds,
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.commit, bCommit);
    assert.equal(r.to, endCommit);
    assert.equal(r.cut, false);
    assert.deepEqual(r.files.map((x) => x.path).sort(), [
      "add.txt",
      "bin.dat",
      "del.txt",
      "mod.txt",
    ]);
    const bin = r.files.find((x) => x.path === "bin.dat");
    assert.deepEqual(bin, { path: "bin.dat", status: "M", binary: true, added: 0, deleted: 0 });
    const del = r.files.find((x) => x.path === "del.txt");
    assert.deepEqual(del, { path: "del.txt", status: "D", binary: false, added: 0, deleted: 1 });
    assert.equal(r.totalFiles, 4);
    assert.equal(
      r.totalAdded,
      r.files.reduce((s, x) => s + x.added, 0),
    );
    assert.equal(r.totalDeleted, 2);
    assert.equal(r.totalAdded, 3);
    assert.ok(r.patch.includes("newly added line"));
    assert.ok(r.patch.includes("line3"));
  });
});

test("snapshotDiff 显式 to 与 path 过滤只返回目标路径，literal pathspec 防 magic 注入", async () => {
  await withTwoTurns(async (f) => {
    const explicit = await snapshotDiff({
      ...f.lastParams,
      commit: f.c0,
      to: f.c2,
    });
    assert.equal(explicit.ok, true);
    if (explicit.ok) assert.ok(explicit.files.length > 2);

    const onlyA = await snapshotDiff({
      ...f.lastParams,
      commit: f.c1,
      path: "a.txt",
    });
    assert.equal(onlyA.ok, true);
    if (onlyA.ok) {
      assert.deepEqual(
        onlyA.files.map((x) => x.path),
        ["a.txt"],
      );
      assert.ok(!onlyA.patch.includes("keep2"));
      assert.ok(!onlyA.patch.includes("added-in-turn"));
    }

    const magic = await snapshotDiff({
      ...f.lastParams,
      commit: f.c1,
      path: ":(top)a.txt",
    });
    assert.equal(magic.ok, true);
    if (magic.ok) assert.deepEqual(magic.files, []);

    const unsafe = await snapshotDiff({
      ...f.lastParams,
      commit: f.c1,
      path: "../outside",
    });
    assert.deepEqual(unsafe, { ok: false, code: "unsafe-path" });
  });
});

test("snapshotDiff omitted：A 按 before left_out 排除、D 按 end left_out 排除且 patch 干净", async () => {
  await withBaseFixture(async (f) => {
    const before = writeTree(f.storeDir, {
      "normal-del.txt": "NORMAL_DELETE_MARKER\n",
      "end-ignored/gone.txt": "OMITTED_D_CONTENT_TOKEN\n",
    });
    const bCommit = writeCommit(
      f.storeDir,
      before,
      'before\nleft out: ["pre.env", "ignored-dir/"]\n',
    );
    const after = writeTree(f.storeDir, {
      "normal-new.txt": "NORMAL_ADD_MARKER\n",
      "pre.env": "OMITTED_A_ENV_TOKEN\n",
      "ignored-dir/new.txt": "OMITTED_A_DIR_TOKEN\n",
    });
    const endCommit = writeCommit(
      f.storeDir,
      after,
      'after\nleft out: ["end-ignored/"]\n',
      bCommit,
    );
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([
        { commit: bCommit, end: endCommit, time: f.nowSeconds - 20, end_time: f.nowSeconds - 10 },
      ]),
    );
    const r = await snapshotDiff({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      commit: bCommit,
      nowSeconds: f.nowSeconds,
    });
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.deepEqual(r.files.map((x) => x.path).sort(), ["normal-del.txt", "normal-new.txt"]);
      assert.ok(r.patch.includes("NORMAL_DELETE_MARKER"));
      assert.ok(r.patch.includes("NORMAL_ADD_MARKER"));
      assert.ok(!r.patch.includes("OMITTED_"));
      assert.ok(!r.patch.includes("pre.env"));
      assert.ok(!r.patch.includes("end-ignored"));
      assert.ok(!r.patch.includes("ignored-dir"));
    }
  });
});

test("snapshotDiff 拒绝缺 end、to now、坏 sha、不存在对象、坏 left_out、非法 maxChars 与缺影子仓", async () => {
  await withTwoTurns(async (f) => {
    const base = {
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      commit: f.c1,
      nowSeconds: f.nowSeconds,
    };
    assert.deepEqual(await snapshotDiff({ ...base, commit: "xyz" }), {
      ok: false,
      code: "invalid-checkpoint",
    });
    assert.deepEqual(await snapshotDiff({ ...base, to: "now" }), {
      ok: false,
      code: "invalid-checkpoint",
    });
    assert.deepEqual(await snapshotDiff({ ...base, to: "e".repeat(40) }), {
      ok: false,
      code: "invalid-checkpoint",
    });
    assert.deepEqual(await snapshotDiff({ ...base, maxChars: -1 }), {
      ok: false,
      code: "invalid-max-chars",
    });
    assert.deepEqual(await snapshotDiff({ ...base, maxChars: 500_001 }), {
      ok: false,
      code: "invalid-max-chars",
    });
    assert.deepEqual(await snapshotDiff({ ...base, maxChars: 1.5 }), {
      ok: false,
      code: "invalid-max-chars",
    });

    // 无 end 且未传 to
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([{ commit: f.c1, time: f.nowSeconds - 10 }]),
    );
    assert.deepEqual(await snapshotDiff(base), { ok: false, code: "checkpoint-incomplete" });

    // 非 hex 的 end
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([{ commit: f.c1, end: "bad-end", time: f.nowSeconds - 10 }]),
    );
    assert.deepEqual(await snapshotDiff(base), { ok: false, code: "checkpoint-incomplete" });

    // 坏 left_out 在 Diff 中明确失败
    const badLoTree = writeTree(f.storeDir, { "a.txt": "badlo\n" });
    const badLoCommit = writeCommit(f.storeDir, badLoTree, "msg\nleft out: {broken\n");
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([
        {
          commit: badLoCommit,
          end: badLoTree.length > 0 ? badLoCommit : badLoCommit,
          time: f.nowSeconds - 10,
        },
      ]),
    );
    const badLo = await snapshotDiff({ ...base, commit: badLoCommit, to: badLoCommit });
    assert.deepEqual(badLo, { ok: false, code: "invalid-left-out" });

    // 无影子仓
    const emptyDir = path.join(f.root, "no-store-session");
    mkdirSync(emptyDir);
    writeFileSync(
      path.join(emptyDir, "snapshots.json"),
      JSON.stringify([{ commit: f.c1, end: f.c2, time: f.nowSeconds - 5 }]),
    );
    const emptyWorkdir = path.join(f.root, "no-store-workdir");
    mkdirSync(emptyWorkdir);
    assert.deepEqual(await snapshotDiff({ ...base, sessionDir: emptyDir, workdir: emptyWorkdir }), {
      ok: false,
      code: "no-snapshot-store",
    });
  });
});

test("snapshotDiff maxChars 截断按码点安全截断且 0 与 500000 边界合法", async () => {
  await withBaseFixture(async (f) => {
    const t1 = writeTree(f.storeDir, { "u.txt": "aaaa\n" });
    const c1 = writeCommit(f.storeDir, t1, "t1");
    const longLine = "😀".repeat(100) + "\n";
    const t2 = writeTree(f.storeDir, { "u.txt": longLine });
    const c2 = writeCommit(f.storeDir, t2, "t2", c1);
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([{ commit: c1, end: c2, time: f.nowSeconds - 5, end_time: f.nowSeconds - 2 }]),
    );
    const base = {
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      commit: c1,
      nowSeconds: f.nowSeconds,
    };
    const uncut = await snapshotDiff(base);
    assert.equal(uncut.ok && !uncut.cut, true);
    const zero = await snapshotDiff({ ...base, maxChars: 0 });
    assert.equal(zero.ok && zero.cut && zero.patch === "", true);
    const full = await snapshotDiff({ ...base, maxChars: 500_000 });
    assert.equal(full.ok && !full.cut, true);
    if (uncut.ok) {
      const targetLen = Array.from(uncut.patch).length - 7;
      const cutRes = await snapshotDiff({ ...base, maxChars: targetLen });
      assert.equal(cutRes.ok, true);
      if (cutRes.ok) {
        assert.equal(cutRes.cut, true);
        assert.equal(Array.from(cutRes.patch).length, targetLen);
        // 无孤立代理项：所有代理对均完整
        assert.equal(Buffer.from(cutRes.patch, "utf8").toString("utf8"), cutRes.patch);
        assert.ok(!cutRes.patch.includes("\uFFFD"));
      }
    }
  });
});

test("previewUndo 正常返回计划且不写任何文件或索引；0 ops 空回合成功", async () => {
  await withTwoTurns(async (f) => {
    const p = await previewUndo(f.lastParams);
    assert.equal(p.ok, true);
    if (p.ok) {
      assert.equal(p.commit, f.c1);
      assert.equal(p.end, f.c2);
      assert.deepEqual(p.ops.map((o) => o.path).sort(), [
        "a.txt",
        "del.txt",
        "keep.txt",
        "newfile.txt",
        "run.sh",
      ]);
      assert.ok(p.ops.some((o) => o.kind === "delete" && o.path === "newfile.txt"));
      assert.ok(p.ops.some((o) => o.kind === "write" && o.path === "del.txt"));
    }
    assertTwoTurnDiskBefore(f);
  });
});

test("previewUndo 对符号链接、目录、missing 等异常当前 kind 返回 conflict 而不抛错", async () => {
  await withBaseFixture(async (f) => {
    const t1 = writeTree(f.storeDir, { "a.txt": "before\n" });
    const c1 = writeCommit(f.storeDir, t1, "c1");
    const t2 = writeTree(f.storeDir, { "a.txt": "after\n" });
    const c2 = writeCommit(f.storeDir, t2, "c2", c1);
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([
        { commit: c1, end: c2, time: f.nowSeconds - 10, end_time: f.nowSeconds - 5 },
      ]),
    );
    writeWorkFiles(f.workdir, {});

    symlinkSync(path.join(f.root, "target-nonexistent"), path.join(f.workdir, "a.txt"));
    const sym = await previewUndo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
    });
    assert.equal(sym.ok, false);
    if (!sym.ok) assert.equal(sym.code, "conflict");

    rmSync(path.join(f.workdir, "a.txt"));
    mkdirSync(path.join(f.workdir, "a.txt"));
    const dirKind = await previewUndo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
    });
    assert.equal(dirKind.ok, false);

    clearDirContents(f.workdir);
    const missing = await previewUndo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
    });
    assert.equal(missing.ok, false);
  });
});

test("undo 全链路成功：恢复内容/删除新增/还原已删文件与权限、CAS 弹最后一条", async () => {
  await withTwoTurns(async (f) => {
    const r = await undo(f.lastParams);
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.deepEqual(r.removedCheckpoint, { commit: f.c1, end: f.c2 });
      assert.equal(r.files.length, 5);
    }
    assertTwoTurnDiskRestored(f);
    assert.equal(
      readFileSync(path.join(f.sessionDir, "snapshots.json"), "utf8"),
      JSON.stringify(f.entries.slice(0, 1), null, 1) + "\n",
    );
    assert.equal(existsSync(undoLockPath(f.storeDir)), false);
    // 前一检查点 commit 仍可访问
    git([`--git-dir=${f.storeDir}`, "cat-file", "-e", f.c0]);
    git([`--git-dir=${f.storeDir}`, "cat-file", "-e", f.c1]);
  });
});

test("FG-8 多检查点只弹最后一条：前 2 条保留、commit 可访问且早期状态不被触碰", async () => {
  await withBaseFixture(async (f) => {
    const trees = ["s0\n", "s1\n", "s2\n", "s3\n"].map((content, i) =>
      writeTree(f.storeDir, { "state.txt": content, [`mark${i}.txt`]: content }),
    );
    const c0 = writeCommit(f.storeDir, trees[0]!, "entry A commit");
    const c1 = writeCommit(f.storeDir, trees[1]!, "entry B commit", c0);
    const c2 = writeCommit(f.storeDir, trees[2]!, "entry C commit", c1);
    const c3 = writeCommit(f.storeDir, trees[3]!, "entry D commit", c2);
    const base = f.nowSeconds - 400;
    const entries = [
      { commit: c0, end: c1, time: base, end_time: base + 20, owner: f.sessionId },
      { commit: c1, end: c2, time: base + 40, end_time: base + 60, owner: f.sessionId },
      { commit: c2, end: c3, time: base + 80, end_time: base + 100, owner: f.sessionId },
    ];
    const raw = JSON.stringify(entries, null, 1) + "\n";
    writeFileSync(path.join(f.sessionDir, "snapshots.json"), raw);
    writeWorkFiles(f.workdir, {
      "state.txt": "s3\n",
      "mark0.txt": "s0\n",
      "mark1.txt": "s1\n",
      "mark3.txt": "s3\n",
    });

    const r = await undo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      nowSeconds: f.nowSeconds,
      expectedCommit: c2,
      expectedEnd: c3,
      expectedEntryCount: 3,
    });
    assert.equal(r.ok, true);
    assert.equal(readFileSync(path.join(f.workdir, "state.txt"), "utf8"), "s2\n");
    assert.equal(readFileSync(path.join(f.workdir, "mark0.txt"), "utf8"), "s0\n");
    assert.equal(readFileSync(path.join(f.workdir, "mark1.txt"), "utf8"), "s1\n");
    // mark3 在 before 树 c2 中也存在？c2 树含 mark2，不含 mark3 -> mark3 应被删除
    assert.equal(existsSync(path.join(f.workdir, "mark3.txt")), false);
    assert.equal(
      readFileSync(path.join(f.sessionDir, "snapshots.json"), "utf8"),
      JSON.stringify(entries.slice(0, 2), null, 1) + "\n",
    );
    for (const sha of [c0, c1, c2]) {
      git([`--git-dir=${f.storeDir}`, "cat-file", "-e", sha]);
    }
  });
});

test("FG-1 丢失/损坏/过期索引与无 end 检查点绝不报 0 文件成功，真空回合返回空成功", async () => {
  await withBaseFixture(async (f) => {
    const t = writeTree(f.storeDir, { "f.txt": "same\n" });
    const c = writeCommit(f.storeDir, t, "same commit");
    writeFileSync(path.join(f.workdir, "f.txt"), "same\n");
    const indexPath = path.join(f.sessionDir, "snapshots.json");
    const base = {
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      nowSeconds: f.nowSeconds,
    };

    // 1. 文件丢失
    assert.equal((await snapshotDiff({ ...base, commit: c, to: c })).ok, false);
    assert.equal((await previewUndo(base)).ok, false);

    // 2. 坏 JSON / 非数组 / 坏哈希
    for (const badText of ["{not-json", "{}", JSON.stringify([{ commit: "zz", time: 1 }])]) {
      writeFileSync(indexPath, badText);
      const d = await snapshotDiff({ ...base, commit: c, to: c });
      assert.deepEqual(d, { ok: false, code: "invalid-index" });
      const p = await previewUndo(base);
      assert.equal(p.ok, false);
      if (!p.ok) assert.equal(p.code, "invalid-index");
      const u = await undo({
        ...base,
        expectedCommit: c,
        expectedEnd: c,
        expectedEntryCount: 1,
      });
      assert.equal(u.ok, false);
      if (!u.ok) assert.equal(u.code, "invalid-index");
    }

    // 3. 过期索引（保留规则为空）
    const oldTime = f.nowSeconds - 31 * 86400;
    writeFileSync(indexPath, JSON.stringify([{ commit: c, end: c, time: oldTime }]));
    assert.equal((await snapshotDiff({ ...base, commit: c, to: c })).ok, false);
    assert.equal((await previewUndo(base)).ok, false);
    assert.equal(
      (await undo({ ...base, expectedCommit: c, expectedEnd: c, expectedEntryCount: 1 })).ok,
      false,
    );

    // 4. 无 end / 非 hex end
    writeFileSync(indexPath, JSON.stringify([{ commit: c, time: f.nowSeconds - 10 }]));
    assert.equal((await snapshotDiff({ ...base, commit: c })).ok, false);
    assert.equal((await previewUndo(base)).ok, false);
    writeFileSync(
      indexPath,
      JSON.stringify([{ commit: c, end: "not-hex", time: f.nowSeconds - 10 }]),
    );
    assert.equal((await snapshotDiff({ ...base, commit: c })).ok, false);
    assert.equal((await previewUndo(base)).ok, false);

    // 5. 阳性对照：真 commit===end 且内容相同 → ok:true files:[] 与 previewUndo 0 ops
    writeFileSync(
      indexPath,
      JSON.stringify([{ commit: c, end: c, time: f.nowSeconds - 20, end_time: f.nowSeconds - 10 }]),
    );
    const goodDiff = await snapshotDiff({ ...base, commit: c });
    assert.equal(goodDiff.ok, true);
    if (goodDiff.ok) {
      assert.deepEqual(goodDiff.files, []);
      assert.equal(goodDiff.patch, "");
      assert.equal(goodDiff.totalFiles, 0);
    }
    const goodPreview = await previewUndo(base);
    assert.equal(goodPreview.ok, true);
    if (goodPreview.ok) assert.deepEqual(goodPreview.ops, []);

    const emptyUndo = await undo({
      ...base,
      expectedCommit: c,
      expectedEnd: c,
      expectedEntryCount: 1,
    });
    assert.equal(emptyUndo.ok, true);
    assert.deepEqual(JSON.parse(readFileSync(indexPath, "utf8")), []);
  });
});

test("FG-4 Undo 适配器/对象校验失败绝不成功，且磁盘哈希保持事务前而非 before", async () => {
  await withTwoTurns(async (f) => {
    // A. 在第 2 次 cat-file blob 读取时注入失败（第 1 个文件已真实写入）→ 回滚到 after 状态
    let blobReads = 0;
    const flakyGit: ShadowGitRunner = (argv, opts) => {
      const catBlobIdx = argv.indexOf("cat-file");
      if (catBlobIdx !== -1 && argv[catBlobIdx + 1] === "blob") {
        blobReads++;
        if (blobReads === 2) throw new Error("injected-git-adapter-failure-on-second-blob");
      }
      return runGitShadow(argv, opts);
    };
    const r1 = await undo({ ...f.lastParams, runGit: flakyGit });
    assert.equal(r1.ok, false);
    if (!r1.ok) {
      assert.notEqual(r1.code, "ok");
      assert.equal(r1.code, "apply-rolled-back");
      assert.equal(r1.detail, "injected-git-adapter-failure-on-second-blob");
      assert.ok(!r1.detail?.includes(f.root));
      assert.ok(blobReads >= 2, "至少一个文件已写入后才注入第二次失败");
    }
    assertTwoTurnDiskBefore(f);
    assert.equal(
      independentFileSha1(path.join(f.workdir, "a.txt")),
      git([`--git-dir=${f.storeDir}`, "rev-parse", `${f.c2}:a.txt`]),
    );

    // B. 不存在的 40 hex commit 对象（通过 entry 但 cat-file -e 拒绝）
    const ghost = "1234567890abcdef1234567890abcdef12345678";
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([
        { commit: ghost, end: f.c2, time: f.nowSeconds - 50, end_time: f.nowSeconds - 20 },
      ]),
    );
    const r2 = await undo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      nowSeconds: f.nowSeconds,
      expectedCommit: ghost,
      expectedEnd: f.c2,
      expectedEntryCount: 1,
    });
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.code, "invalid-checkpoint");
    assert.equal(readFileSync(path.join(f.workdir, "a.txt"), "utf8"), "v2\n");
  });
});

test("FG-5 用户在任务后追加 sentinel 时 Undo 返回 conflict 且磁盘原字节保留", async () => {
  await withTwoTurns(async (f) => {
    const sentinel = "\nUSER_SENTINEL_AFTER_TURN_请不要动我\n";
    writeFileSync(
      path.join(f.workdir, "a.txt"),
      readFileSync(path.join(f.workdir, "a.txt")),
      "utf8",
    );
    const target = path.join(f.workdir, "a.txt");
    writeFileSync(target, "v2\n" + sentinel);
    const p = await previewUndo(f.lastParams);
    assert.equal(p.ok, false);
    if (!p.ok) assert.equal(p.code, "conflict");

    const u = await undo(f.lastParams);
    assert.equal(u.ok, false);
    if (!u.ok) assert.equal(u.code, "conflict");
    assert.equal(readFileSync(target, "utf8"), "v2\n" + sentinel);
    assert.equal(readFileSync(path.join(f.sessionDir, "snapshots.json"), "utf8"), f.indexRaw);
  });
});

test("FG-6 .gitignore 中途变更：预存被忽略文件即使出现在 diff A 中也绝不删除", async () => {
  await withTwoTurns(async (f) => {
    assertTwoTurnDiskBefore(f);
    const u = await undo(f.lastParams);
    assert.equal(u.ok, true);
    assert.equal(
      readFileSync(path.join(f.workdir, "secret.env"), "utf8"),
      "LIVE_SECRET_ORIGINAL\n",
    );
    assert.equal(existsSync(path.join(f.workdir, "secret.env")), true);
  });
});

test("FG-7 4 个文件在 index=2 写入前与 onBeforeIndexCommit 注入失败均完整补偿且释放锁", async () => {
  await withBaseFixture(async (f) => {
    const beforeFiles = {
      "f1.txt": "before1\n",
      "f2.txt": "before2\n",
      "f3.txt": "before3\n",
      "f4.txt": "before4\n",
    };
    const afterFiles = {
      "f1.txt": "after1\n",
      "f2.txt": "after2\n",
      "f3.txt": "after3\n",
      "f4.txt": "after4\n",
    };
    const t1 = writeTree(f.storeDir, beforeFiles);
    const c1 = writeCommit(f.storeDir, t1, "t1");
    const t2 = writeTree(f.storeDir, afterFiles);
    const c2 = writeCommit(f.storeDir, t2, "t2", c1);
    const entries = [{ commit: c1, end: c2, time: f.nowSeconds - 50, end_time: f.nowSeconds - 10 }];
    const raw = JSON.stringify(entries, null, 1) + "\n";
    const writeIdx = () => writeFileSync(path.join(f.sessionDir, "snapshots.json"), raw);
    const baseParams = {
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      nowSeconds: f.nowSeconds,
      expectedCommit: c1,
      expectedEnd: c2,
      expectedEntryCount: 1,
    };

    writeIdx();
    writeWorkFiles(f.workdir, afterFiles);
    const seenIndices: number[] = [];
    const r1 = await undo({
      ...baseParams,
      hooks: {
        onBeforeWriteFile: (index) => {
          seenIndices.push(index);
          if (index === 2) throw new Error("inject-fail-before-third-write");
        },
      },
    });
    assert.equal(r1.ok, false);
    if (!r1.ok) {
      assert.equal(r1.code, "apply-rolled-back");
      assert.equal(r1.detail, "inject-fail-before-third-write");
    }
    assert.deepEqual(seenIndices, [0, 1, 2]);
    assert.deepEqual(readdirSync(f.workdir).sort(), ["f1.txt", "f2.txt", "f3.txt", "f4.txt"]);
    for (const [name, content] of Object.entries(afterFiles)) {
      assert.equal(readFileSync(path.join(f.workdir, name), "utf8"), content);
      assert.notEqual(
        independentFileSha1(path.join(f.workdir, name)),
        git([`--git-dir=${f.storeDir}`, "rev-parse", `${c1}:${name}`]),
      );
    }
    assert.equal(readFileSync(path.join(f.sessionDir, "snapshots.json"), "utf8"), raw);
    assert.equal(existsSync(undoLockPath(f.storeDir)), false);
    // 目录里也无 *.tmp 残留
    assert.ok(readdirSync(f.workdir).every((n) => !n.endsWith(".tmp")));

    // 紧接着拿锁并跑第二次应成功
    const retry = await undo(baseParams);
    assert.equal(retry.ok, true);
    for (const [name, content] of Object.entries(beforeFiles)) {
      assert.equal(readFileSync(path.join(f.workdir, name), "utf8"), content);
    }

    // 恢复成事务前再测 onBeforeIndexCommit（此时 4 个文件都已写完）
    writeIdx();
    writeWorkFiles(f.workdir, afterFiles);
    const writtenOrder: string[] = [];
    const r2 = await undo({
      ...baseParams,
      hooks: {
        onBeforeWriteFile: (_index, filePath) => {
          writtenOrder.push(filePath);
        },
        onBeforeIndexCommit: () => {
          throw new Error("inject-fail-before-index-commit");
        },
      },
    });
    assert.equal(writtenOrder.length, 4);
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.code, "apply-rolled-back");
    for (const [name, content] of Object.entries(afterFiles)) {
      assert.equal(readFileSync(path.join(f.workdir, name), "utf8"), content);
    }
    assert.equal(readFileSync(path.join(f.sessionDir, "snapshots.json"), "utf8"), raw);
    assert.equal(existsSync(undoLockPath(f.storeDir)), false);
  });
});

test("CAS 保护：onBeforeWriteFile 外部改动 snapshots.json 触发回滚并恢复原索引与文件", async () => {
  await withTwoTurns(async (f) => {
    const indexPath = path.join(f.sessionDir, "snapshots.json");
    const r = await undo({
      ...f.lastParams,
      hooks: {
        onBeforeWriteFile: (index) => {
          if (index === 0) writeFileSync(indexPath, f.indexRaw + " ");
        },
      },
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "apply-rolled-back");
    assertTwoTurnDiskBefore(f);
    assert.equal(readFileSync(indexPath, "utf8"), f.indexRaw);
  });
});

test("FG-9 6 个并发 undo 只成功 1 个、其余拒绝、锁释放且旧 expected 重放必拒", async () => {
  await withTwoTurns(async (f) => {
    const results = await Promise.all(Array.from({ length: 6 }, () => undo({ ...f.lastParams })));
    const okOnes = results.filter((r) => r.ok);
    assert.equal(okOnes.length, 1);
    for (const r of results) {
      if (!r.ok) assert.ok(r.code === "locked" || r.code === "checkpoint-mismatch");
    }
    assertTwoTurnDiskRestored(f);
    const afterRaw = readFileSync(path.join(f.sessionDir, "snapshots.json"), "utf8");
    assert.equal(afterRaw, JSON.stringify(f.entries.slice(0, 1), null, 1) + "\n");
    assert.equal(existsSync(undoLockPath(f.storeDir)), false);

    const replay = await undo(f.lastParams);
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.code, "checkpoint-mismatch");
    assert.equal(readFileSync(path.join(f.sessionDir, "snapshots.json"), "utf8"), afterRaw);
  });
});

test("锁机制：活 pid 占锁拒绝，死 pid ESRCH 残留锁清理后继续执行并写 owner JSON", async () => {
  await withTwoTurns(async (f) => {
    const lockDir = undoLockPath(f.storeDir);
    mkdirSync(lockDir);
    writeFileSync(
      path.join(lockDir, "owner"),
      JSON.stringify({ pid: process.pid, at: Date.now() }),
    );
    try {
      const busy = await undo(f.lastParams);
      assert.deepEqual(busy, { ok: false, code: "locked" });
      assert.equal(existsSync(lockDir), true);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }

    // 已退出子进程的 pid → ESRCH
    const child = spawnSync(process.execPath, ["-e", "0"], { env: cleanEnv() });
    assert.equal(child.status, 0);
    mkdirSync(lockDir);
    writeFileSync(path.join(lockDir, "owner"), JSON.stringify({ pid: child.pid, at: Date.now() }));
    const r = await undo(f.lastParams);
    assert.equal(r.ok, true);
    assert.equal(existsSync(lockDir), false);

    // 目录 owner 缺失 pid 且 mtime 很新 → 视为占用（先造回合法索引供后续用例独立运行）
    writeFileSync(path.join(f.sessionDir, "snapshots.json"), f.indexRaw);
    mkdirSync(lockDir);
    writeFileSync(path.join(lockDir, "owner"), JSON.stringify({ at: Date.now() }));
    try {
      assert.deepEqual(await undo(f.lastParams), { ok: false, code: "locked" });
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  });
});

test("预览/撤销前置拒绝：expected 各锚点、alreadyUndone、busy、disabled、索引变动", async () => {
  await withTwoTurns(async (f) => {
    const pWrongCommit = await previewUndo({ ...f.lastParams, expectedCommit: f.c0 });
    assert.equal(!pWrongCommit.ok && pWrongCommit.code === "checkpoint-mismatch", true);
    const pWrongEnd = await previewUndo({ ...f.lastParams, expectedEnd: f.c0 });
    assert.equal(!pWrongEnd.ok && pWrongEnd.code === "checkpoint-mismatch", true);
    const pWrongCount = await previewUndo({ ...f.lastParams, expectedEntryCount: 1 });
    assert.equal(!pWrongCount.ok && pWrongCount.code === "checkpoint-mismatch", true);
    assertTwoTurnDiskBefore(f);

    const uBusy = await undo({ ...f.lastParams, sessionHasActiveTask: true });
    assert.equal(!uBusy.ok && uBusy.code === "session-busy", true);
    const uDone = await undo({ ...f.lastParams, alreadyUndone: true });
    assert.equal(!uDone.ok && uDone.code === "already-undone", true);

    // workdir 恰好等于 freehandHome → disabled-path（在临时目录内，不碰真实 HOME）
    const uDisabled = await undo({
      sessionDir: f.sessionDir,
      workdir: f.freehandHome,
      freehandHome: f.freehandHome,
      nowSeconds: f.nowSeconds,
      expectedCommit: f.c1,
      expectedEnd: f.c2,
      expectedEntryCount: 2,
    });
    assert.equal(!uDisabled.ok && uDisabled.code === "disabled-path", true);
  });
});

test("会话重叠：同 workdir 兄弟会话重叠拒绝，不同 workdir 忽略，同 commit 或 owner 豁免", async () => {
  await withTwoTurns(async (f) => {
    const sibling = path.join(f.sessionsRoot, "session-beta");
    mkdirSync(sibling, { recursive: true });
    const siblingEntry = [
      {
        commit: "9".repeat(40),
        end: "8".repeat(40),
        time: f.nowSeconds - 480,
        end_time: f.nowSeconds - 460,
        owner: "other-session",
      },
    ];
    writeFileSync(path.join(sibling, "snapshots.json"), JSON.stringify(siblingEntry));
    writeFileSync(path.join(sibling, "config.json"), JSON.stringify({ workdir: f.workdir }));

    const overlapPreview = await previewUndo(f.lastParams);
    assert.equal(!overlapPreview.ok && overlapPreview.code === "overlap", true);
    const overlapUndo = await undo(f.lastParams);
    assert.equal(!overlapUndo.ok && overlapUndo.code === "overlap", true);
    assertTwoTurnDiskBefore(f);

    // 不同 workdir 的同兄弟会话不重叠
    const otherProj = path.join(f.root, "other-proj");
    mkdirSync(otherProj);
    writeFileSync(path.join(sibling, "config.json"), JSON.stringify({ workdir: otherProj }));
    const diffWd = await previewUndo(f.lastParams);
    assert.equal(diffWd.ok, true);

    // 同 workdir 但 entry.owner === selfSessionId 或 commit 属于本会话 → 豁免
    writeFileSync(path.join(sibling, "config.json"), JSON.stringify({ workdir: f.workdir }));
    writeFileSync(
      path.join(sibling, "snapshots.json"),
      JSON.stringify([
        {
          commit: "9".repeat(40),
          time: f.nowSeconds - 480,
          end_time: f.nowSeconds - 460,
          owner: f.sessionId,
        },
      ]),
    );
    assert.equal((await previewUndo(f.lastParams)).ok, true);
    writeFileSync(
      path.join(sibling, "snapshots.json"),
      JSON.stringify([
        { commit: f.c1, time: f.nowSeconds - 480, end_time: f.nowSeconds - 460, owner: "other" },
      ]),
    );
    assert.equal((await previewUndo(f.lastParams)).ok, true);
  });
});

test("FG-11 GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE 诱饵污染下 diff 与 undo 只动影子仓", async () => {
  const decoyRoot = mkdtempSync(path.join(tmpdir(), "fh-decoy-repo-"));
  const savedEnv: Record<string, string | undefined> = {};
  const keys = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];
  for (const k of keys) savedEnv[k] = process.env[k];

  try {
    const decoy = path.join(decoyRoot, "decoy");
    mkdirSync(decoy);
    git(["-c", "init.defaultBranch=main", "init", decoy]);
    writeFileSync(path.join(decoy, "tracked.txt"), "DECOY_ORIGINAL\n");
    git(["-C", decoy, "add", "tracked.txt"]);
    git([
      "-C",
      decoy,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-m",
      "decoy",
    ]);
    const decoyHeadBefore = git(["-C", decoy, "rev-parse", "HEAD"]);
    const decoyStatusBefore = git(["-C", decoy, "status", "--porcelain"]);

    await withTwoTurns(async (f) => {
      process.env.GIT_DIR = path.join(decoy, ".git");
      process.env.GIT_WORK_TREE = decoy;
      process.env.GIT_INDEX_FILE = path.join(decoy, ".git", "index");
      process.env.GIT_COMMON_DIR = path.join(decoy, ".git");

      const d = await snapshotDiff({
        sessionDir: f.sessionDir,
        workdir: f.workdir,
        freehandHome: f.freehandHome,
        commit: f.c1,
        nowSeconds: f.nowSeconds,
      });
      assert.equal(d.ok, true);
      if (d.ok) assert.ok(d.patch.includes("v2"));

      const u = await undo(f.lastParams);
      assert.equal(u.ok, true);
      assertTwoTurnDiskRestored(f);
    });

    assert.equal(git(["-C", decoy, "rev-parse", "HEAD"]), decoyHeadBefore);
    assert.equal(readFileSync(path.join(decoy, "tracked.txt"), "utf8"), "DECOY_ORIGINAL\n");
    assert.equal(git(["-C", decoy, "status", "--porcelain"]), decoyStatusBefore);
  } finally {
    for (const k of keys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(decoyRoot, { recursive: true, force: true });
  }
});

test("git argv 安全契约：固定前缀、白名单只读子命令、无外部 diff/写命令、字面 pathspec", async () => {
  await withTwoTurns(async (f) => {
    const recorded: string[][] = [];
    const recorder: ShadowGitRunner = (argv, opts) => {
      recorded.push([...argv]);
      return runGitShadow(argv, opts);
    };
    const forbidden = new Set([
      "checkout",
      "reset",
      "clean",
      "apply",
      "commit",
      "commit-tree",
      "write-tree",
      "update-index",
      "hash-object",
      "mktree",
      "add",
      "rm",
      "mv",
    ]);
    const allowed = new Set(["diff", "ls-tree", "cat-file", "show", "ls-files"]);

    const d = await snapshotDiff({
      ...f.lastParams,
      commit: f.c1,
      path: "a.txt",
      runGit: recorder,
    });
    assert.equal(d.ok, true);
    const u = await undo({ ...f.lastParams, runGit: recorder });
    assert.equal(u.ok, true);
    assert.ok(recorded.length >= 8);

    for (const argv of recorded) {
      assert.equal(argv[0], "-c");
      const hpIdx = argv.indexOf("-c");
      assert.ok(argv.some((a, i) => a === "-c" && argv[i + 1]?.startsWith("core.hooksPath=")));
      assert.ok(hpIdx !== -1);
      assert.ok(argv.includes("core.fsmonitor=false"));
      assert.ok(argv.includes("core.autocrlf=false"));
      assert.ok(argv.some((a) => a === "core.ignorecase=true" || a === "core.ignorecase=false"));
      assert.ok(argv.includes(`--git-dir=${f.storeDir}`));
      assert.ok(argv.includes(`--work-tree=${f.workdirReal}`));
      const subcommand = argv.find((a) => allowed.has(a) || forbidden.has(a));
      assert.ok(subcommand !== undefined, argv.join(" "));
      assert.ok(!forbidden.has(subcommand), `禁止子命令 ${subcommand}`);
      assert.ok(allowed.has(subcommand));
      assert.ok(!argv.includes("--no-index"));
      for (const magic of argv.filter((a) => a.startsWith(":("))) {
        assert.ok(magic.startsWith(":(literal)"), magic);
      }
    }

    // 字面 pathspec 参数必须位于 -- 之后
    const diffPatchCall = recorded.find((argv) => {
      const i = argv.indexOf("diff");
      return i !== -1 && argv[i + 1] !== "--name-status" && argv[i + 1] !== "--numstat";
    });
    assert.ok(diffPatchCall);
    const dd = diffPatchCall.indexOf("--");
    assert.ok(dd !== -1 && diffPatchCall.slice(dd + 1).every((p) => p.startsWith(":(literal)")));

    const beforeNowCount = recorded.length;
    const nowRes = await snapshotDiff({
      ...f.lastParams,
      commit: f.c1,
      to: f.c2,
      now: true,
      runGit: recorder,
    });
    assert.equal(nowRes.ok, true, JSON.stringify(nowRes));
    if (nowRes.ok) assert.equal(nowRes.now, true);
    const newCalls = recorded.slice(beforeNowCount);
    assert.ok(newCalls.length >= 3);
    for (const argv of newCalls) {
      assert.ok(argv.includes(`--git-dir=${f.storeDir}`));
      assert.ok(argv.includes(`--work-tree=${f.workdirReal}`));
      assert.ok(!argv.includes("--no-index"));
      const sub = argv.find((a) => allowed.has(a) || forbidden.has(a));
      assert.ok(sub !== undefined && allowed.has(sub) && !forbidden.has(sub), argv.join(" "));
    }
  });
});

test("legacy snapshots.git 单会话影子仓被优先选用并完成 previewUndo 与 undo", async () => {
  await withBaseFixture(async (f) => {
    const legacy = path.join(f.sessionDir, "snapshots.git");
    git(["init", "--bare", legacy]);
    const t1 = writeTree(legacy, { "f.txt": "legacy-before\n" });
    const c1 = writeCommit(legacy, t1, "legacy c1");
    const t2 = writeTree(legacy, { "f.txt": "legacy-after\n" });
    const c2 = writeCommit(legacy, t2, "legacy c2", c1);
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([
        { commit: c1, end: c2, time: f.nowSeconds - 20, end_time: f.nowSeconds - 5 },
      ]),
    );
    writeWorkFiles(f.workdir, { "f.txt": "legacy-after\n" });

    const resolved = resolveStorePaths(f);
    assert.equal(resolved.ok && resolved.storeDir === legacy, true);
    const p = await previewUndo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
    });
    assert.equal(p.ok, true);
    const u = await undo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      expectedCommit: c1,
      expectedEnd: c2,
      expectedEntryCount: 1,
    });
    assert.equal(u.ok, true);
    assert.equal(readFileSync(path.join(f.workdir, "f.txt"), "utf8"), "legacy-before\n");
  });
});

test("undo 恢复二进制非 UTF-8 字节与嵌套路径原 blob 字节不损坏", async () => {
  await withBaseFixture(async (f) => {
    const binBefore = Buffer.from([0, 255, 192, 128, 10, 13, 0, 254, 127, 1, 0]);
    const binAfter = Buffer.from([9, 9, 0, 255, 255, 0, 65, 66, 67]);
    const t1 = writeTree(f.storeDir, {
      "sub/deep/data.bin": binBefore,
      "sub/deep/keep.txt": "before-keep\n",
    });
    const c1 = writeCommit(f.storeDir, t1, "before");
    const t2 = writeTree(f.storeDir, {
      "sub/deep/data.bin": binAfter,
      "sub/deep/keep.txt": "after-keep\n",
    });
    const c2 = writeCommit(f.storeDir, t2, "after", c1);
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([
        { commit: c1, end: c2, time: f.nowSeconds - 20, end_time: f.nowSeconds - 5 },
      ]),
    );
    mkdirSync(path.join(f.workdir, "sub/deep"), { recursive: true });
    writeFileSync(path.join(f.workdir, "sub/deep/data.bin"), binAfter);
    writeFileSync(path.join(f.workdir, "sub/deep/keep.txt"), "after-keep\n");

    const u = await undo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      expectedCommit: c1,
      expectedEnd: c2,
      expectedEntryCount: 1,
    });
    assert.equal(u.ok, true);
    assert.ok(readFileSync(path.join(f.workdir, "sub/deep/data.bin")).equals(binBefore));
    assert.equal(readFileSync(path.join(f.workdir, "sub/deep/keep.txt"), "utf8"), "before-keep\n");
  });
});

test("undo 事务中崩溃点在写第 1 个文件前（index=0）时索引与磁盘原样不动", async () => {
  await withTwoTurns(async (f) => {
    const r = await undo({
      ...f.lastParams,
      hooks: {
        onBeforeWriteFile: () => {
          throw new Error("fail-at-zero");
        },
      },
    });
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.code, "apply-rolled-back");
      assert.equal(r.detail, "fail-at-zero");
    }
    assertTwoTurnDiskBefore(f);
    assert.equal(existsSync(undoLockPath(f.storeDir)), false);
  });
});

test("previewUndo 缺影子仓与 undo 缺影子仓均返回 no-snapshot-store 且不建锁", async () => {
  await withBaseFixture(async (f) => {
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([
        {
          commit: "a".repeat(40),
          end: "b".repeat(40),
          time: f.nowSeconds - 5,
          end_time: f.nowSeconds - 2,
        },
      ]),
    );
    rmSync(f.storeDir, { recursive: true, force: true });
    const p = await previewUndo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
    });
    assert.deepEqual(p, { ok: false, code: "no-snapshot-store" });
    const u = await undo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      expectedCommit: "a".repeat(40),
      expectedEnd: "b".repeat(40),
      expectedEntryCount: 1,
    });
    assert.deepEqual(u, { ok: false, code: "no-snapshot-store" });
    assert.equal(existsSync(undoLockPath(f.storeDir)), false);
  });
});

test("undo 对坏 left_out 的 commit message 拒绝执行且绝不进入文件备份/写入阶段", async () => {
  await withBaseFixture(async (f) => {
    const t1 = writeTree(f.storeDir, { "keep-me.txt": "ORIGINAL\n" });
    const c1 = writeCommit(f.storeDir, t1, 'subject\nleft out: ["broken"');
    const t2 = writeTree(f.storeDir, { "keep-me.txt": "CHANGED\n" });
    const c2 = writeCommit(f.storeDir, t2, "after", c1);
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([
        { commit: c1, end: c2, time: f.nowSeconds - 20, end_time: f.nowSeconds - 5 },
      ]),
    );
    writeWorkFiles(f.workdir, { "keep-me.txt": "CHANGED\n" });
    const p = await previewUndo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
    });
    assert.deepEqual(p, { ok: false, code: "invalid-left-out" });
    const u = await undo({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      expectedCommit: c1,
      expectedEnd: c2,
      expectedEntryCount: 1,
    });
    assert.equal(u.ok, false);
    if (!u.ok) assert.equal(u.code, "invalid-left-out");
    assert.equal(readFileSync(path.join(f.workdir, "keep-me.txt"), "utf8"), "CHANGED\n");
    assert.equal(existsSync(undoLockPath(f.storeDir)), false);
  });
});

test("readSnapshotIndex 默认 nowSeconds 使用当前时间且非过期索引正常保留", async () => {
  await withBaseFixture((f) => {
    const nowSec = Math.floor(Date.now() / 1000);
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([{ commit: "a".repeat(40), end: "b".repeat(40), time: nowSec - 5 }]),
    );
    const idx = readSnapshotIndex({ sessionDir: f.sessionDir });
    assert.equal(idx.status, "ok");
    if (idx.status === "ok") assert.equal(idx.entries.length, 1);
  });
});
test("snapshotDiff now:true 对比 end→当前工作目录（新增/修改/删除、gitignore 与 left_out 排除、path 过滤与截断）", async () => {
  await withBaseFixture(async (f) => {
    const tBefore = writeTree(f.storeDir, { "base.txt": "b0\n", "turnOnly.txt": "t0\n" });
    const c0 = writeCommit(f.storeDir, tBefore, "before\n");
    const tEnd = writeTree(f.storeDir, {
      "base.txt": "b0\n",
      "turnOnly.txt": "turn-added-unchanged-on-disk\n",
      "mod.txt": "m1\nm2\n",
      "gone.txt": "will-be-deleted\n",
    });
    const cEnd = writeCommit(f.storeDir, tEnd, 'end\nleft out: ["ignored-left/"]\n', c0);
    const nowSec = f.nowSeconds;
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([{ commit: c0, end: cEnd, time: nowSec - 60, end_time: nowSec - 10 }]),
    );
    writeWorkFiles(f.workdir, {
      "base.txt": "b0\n",
      "turnOnly.txt": "turn-added-unchanged-on-disk\n",
      "mod.txt": "m1\nMOD-USER\nm2\n",
      "userNew.txt": "u1\nu2\n",
      "a.txt": "x\n",
      "a.txt.bak": "should-not-match-a-txt\n",
      "ignored-left/secret.txt": "LEFT_OUT_SECRET\n",
      "normal-ignore.log": "IGNORED_LOG\n",
    });
    writeFileSync(path.join(f.workdir, ".gitignore"), "*.log\nignored-left/\n");
    const r = await snapshotDiff({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      commit: c0,
      now: true,
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.now, true);
    assert.equal(r.commit, c0);
    assert.equal(r.to, cEnd);
    assert.equal(r.cut, false);
    const byPath = new Map(r.files.map((file) => [file.path, file]));
    assert.equal(byPath.has("turnOnly.txt"), false);
    assert.deepEqual(byPath.get("mod.txt"), {
      path: "mod.txt",
      status: "M",
      binary: false,
      added: 1,
      deleted: 0,
    });
    assert.deepEqual(byPath.get("gone.txt"), {
      path: "gone.txt",
      status: "D",
      binary: false,
      added: 0,
      deleted: 1,
    });
    assert.deepEqual(byPath.get("userNew.txt"), {
      path: "userNew.txt",
      status: "A",
      binary: false,
      added: 2,
      deleted: 0,
    });
    assert.equal(byPath.has("normal-ignore.log"), false);
    assert.equal(byPath.has("ignored-left/secret.txt"), false);
    assert.ok(r.patch.includes("MOD-USER"));
    assert.ok(!r.patch.includes("IGNORED_LOG") && !r.patch.includes("LEFT_OUT_SECRET"));
    const filtered = await snapshotDiff({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      commit: c0,
      now: true,
      path: "a.txt",
    });
    assert.equal(filtered.ok, true);
    if (filtered.ok)
      assert.deepEqual(
        filtered.files.map((x) => x.path),
        ["a.txt"],
      );
    mkdirSync(path.join(f.workdir, "src"), { recursive: true });
    writeFileSync(path.join(f.workdir, "src", "child.txt"), "child\n");
    const dirPrefix = await snapshotDiff({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      commit: c0,
      now: true,
      path: "src",
    });
    assert.equal(dirPrefix.ok, true);
    if (dirPrefix.ok)
      assert.deepEqual(
        dirPrefix.files.map((x) => x.path),
        ["src/child.txt"],
      );
    const cutRes = await snapshotDiff({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      commit: c0,
      now: true,
      maxChars: 10,
    });
    assert.equal(cutRes.ok, true);
    if (cutRes.ok) {
      assert.equal(cutRes.cut, true);
      assert.equal(Array.from(cutRes.patch).length, 10);
    }
    const normal = await snapshotDiff({
      sessionDir: f.sessionDir,
      workdir: f.workdir,
      freehandHome: f.freehandHome,
      commit: c0,
    });
    assert.equal(normal.ok, true);
    if (normal.ok) assert.equal("now" in normal, false);
    assert.equal(existsSync(path.join(f.storeDir, "index")), false);
  });
});

test("snapshotDiff now:true 安全边界：磁盘符号链接/目录不当普通文件跟随读取且不泄露外部文件内容", async () => {
  await withBaseFixture(async (fx) => {
    const externalSecret = path.join(fx.root, "outside-secret.txt");
    const externalToken = "EXTERNAL_SYMLINK_TARGET_SECRET_987654";
    writeFileSync(externalSecret, externalToken, "utf8");
    const tEnd = writeTree(fx.storeDir, {
      "linkme.txt": "original-link-target\n",
      "dir-as-file.txt": "orig-dir\n",
    });
    const cEnd = writeCommit(fx.storeDir, tEnd, "end\n");
    writeFileSync(
      path.join(fx.sessionDir, "snapshots.json"),
      JSON.stringify([
        { commit: cEnd, end: cEnd, time: fx.nowSeconds - 10, end_time: fx.nowSeconds - 2 },
      ]),
    );
    symlinkSync(externalSecret, path.join(fx.workdir, "linkme.txt"));
    mkdirSync(path.join(fx.workdir, "dir-as-file.txt"), { recursive: true });
    writeFileSync(
      path.join(fx.workdir, "dir-as-file.txt", "inside.txt"),
      "INSIDE_DIR_CONTENT",
      "utf8",
    );
    const r = await snapshotDiff({
      sessionDir: fx.sessionDir,
      workdir: fx.workdir,
      freehandHome: fx.freehandHome,
      commit: cEnd,
      now: true,
      to: cEnd,
    });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.ok(!r.patch.includes(externalToken));
    assert.ok(!r.files.some((item) => item.path === "dir-as-file.txt" && item.status === "A"));
    assert.deepEqual(
      r.files.find((item) => item.path === "dir-as-file.txt"),
      {
        path: "dir-as-file.txt",
        status: "D",
        binary: false,
        added: 0,
        deleted: 1,
      },
    );
    assert.deepEqual(
      r.files.find((item) => item.path === "linkme.txt"),
      {
        path: "linkme.txt",
        status: "D",
        binary: false,
        added: 0,
        deleted: 1,
      },
    );
    assert.equal(readFileSync(externalSecret, "utf8"), externalToken);
    assert.equal(existsSync(path.join(fx.storeDir, "index")), false);
  });
});
