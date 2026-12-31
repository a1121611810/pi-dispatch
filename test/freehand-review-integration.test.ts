import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { ChildHost, ChildSpec } from "../src/core/child.ts";
import { TaskEngine, type EngineDeps } from "../src/core/engine.ts";
import { shadowStorePath } from "../src/core/freehand-snapshot.ts";
import type { MachineReader } from "../src/core/pool.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";
import { isRestorableRecord } from "../src/core/storage/paths.ts";
import {
  buildFreehandArgv,
  buildFreehandPrompt,
  createFreehandStreamParser,
} from "../src/host/freehand-protocol.ts";
import {
  inspectFreehandSnapshot,
  snapshotDiff,
  writeFreehandReviewPatch,
} from "../src/host/freehand-snapshot-store.ts";
import { buildPiArgv, createStreamParser } from "../src/host/pi-protocol.ts";
import {
  createFreehandSnapshotInspector,
  freehandControllerForEngine,
  registerFreehandSwitchCommand,
  startSession,
} from "../src/index.ts";

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  env.GIT_AUTHOR_NAME = "FH Int";
  env.GIT_AUTHOR_EMAIL = "fh-int@example.invalid";
  env.GIT_COMMITTER_NAME = "FH Int";
  env.GIT_COMMITTER_EMAIL = "fh-int@example.invalid";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

function git(args: string[], input?: string): string {
  return execFileSync("git", args, {
    input,
    env: cleanGitEnv(),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

function makeTree(storeDir: string, files: Record<string, string>): string {
  const lines: string[] = [];
  for (const [name, content] of Object.entries(files).sort()) {
    const oid = git([`--git-dir=${storeDir}`, "hash-object", "-w", "--stdin"], content);
    lines.push(`100644 blob ${oid}\t${name}\n`);
  }
  return git([`--git-dir=${storeDir}`, "mktree"], lines.join(""));
}

function makeCommit(storeDir: string, tree: string, msg: string, parent?: string): string {
  const args = [`--git-dir=${storeDir}`, "commit-tree", tree];
  if (parent !== undefined) args.push("-p", parent);
  return git(args, msg);
}

interface GitFixture {
  root: string;
  freehandHome: string;
  sessionDir: string;
  sessionId: string;
  workdir: string;
  storeDir: string;
  beforeCommit: string;
  endCommit: string;
}

function setupGitSnapshotFixture(prefix: string): GitFixture {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const freehandHome = path.join(root, "fh-home");
  const sessionId = "sess-int-001";
  const sessionDir = path.join(freehandHome, "sessions", sessionId);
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
  git(["-c", "init.defaultBranch=main", "init", "--bare", storeDir]);
  const t0 = makeTree(storeDir, {
    "real-alpha.ts": "export const v = 1;\n",
    "unchanged-only-in-tree.ts": "untouched content\n",
  });
  const beforeCommit = makeCommit(storeDir, t0, "before turn\nleft out: []\n");
  const t1 = makeTree(storeDir, {
    "real-alpha.ts": "export const v = 2;\n",
    "added-beta.txt": "beta-added-line\n",
    "unchanged-only-in-tree.ts": "untouched content\n",
  });
  const endCommit = makeCommit(storeDir, t1, "turn end\nleft out: []\n", beforeCommit);
  return {
    root,
    freehandHome,
    sessionDir,
    sessionId,
    workdir: workdirReal,
    storeDir,
    beforeCommit,
    endCommit,
  };
}

function writeIndexEntries(f: GitFixture, entries: unknown[]): string {
  const raw = JSON.stringify(entries, null, 1) + "\n";
  writeFileSync(path.join(f.sessionDir, "snapshots.json"), raw, "utf8");
  return raw;
}

test("inspectFreehandSnapshot 只从保留 entries 中按时间窗与合法 end 取最后一项", async () => {
  const f = setupGitSnapshotFixture("fh-insp-");
  try {
    const startedAt = 1_700_000_000_000;
    const finishedAt = startedAt + 30_000;
    const inSec = startedAt / 1000 + 10;
    const outOld = startedAt / 1000 - 15.01;
    const inLeftEdge = startedAt / 1000 - 15;
    const outFuture = finishedAt / 1000 + 15.01;

    writeIndexEntries(f, [
      { commit: "a".repeat(40), end: "1".repeat(40), time: outOld, end_time: outOld },
      { commit: "b".repeat(40), end: "not-hex", time: inSec, end_time: inSec },
      { commit: "c".repeat(40), time: inSec, end_time: inSec },
      { commit: "d".repeat(40), end: "2".repeat(40), time: inLeftEdge, end_time: inLeftEdge },
      { commit: "e".repeat(40), end: "3".repeat(40), time: inSec, end_time: inSec },
      { commit: "f".repeat(40), end: "4".repeat(40), time: outFuture, end_time: outFuture },
    ]);
    const anchor = await inspectFreehandSnapshot({
      sessionDir: f.sessionDir,
      startedAt,
      finishedAt,
      freehandHome: f.freehandHome,
      nowSeconds: inSec + 10,
    });
    assert.deepEqual(anchor, {
      sessionDir: f.sessionDir,
      commit: "e".repeat(40),
      end: "3".repeat(40),
      entryCount: 6,
    });

    // end_time 缺省时回退 time
    writeIndexEntries(f, [{ commit: "1".repeat(40), end: "5".repeat(40), time: inSec }]);
    const fallbackTime = await inspectFreehandSnapshot({
      sessionDir: f.sessionDir,
      startedAt,
      finishedAt,
      freehandHome: f.freehandHome,
      nowSeconds: inSec + 10,
    });
    assert.equal(fallbackTime?.commit, "1".repeat(40));
    assert.equal(fallbackTime?.entryCount, 1);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("inspectFreehandSnapshot 对无索引、坏 JSON、过期索引或窗内无候选均返回 undefined", async () => {
  const f = setupGitSnapshotFixture("fh-insp-none-");
  try {
    const now = 1_700_000_000;
    assert.equal(
      await inspectFreehandSnapshot({
        sessionDir: f.sessionDir,
        startedAt: now * 1000,
        finishedAt: now * 1000,
      }),
      undefined,
    );
    writeFileSync(path.join(f.sessionDir, "snapshots.json"), "{broken", "utf8");
    assert.equal(
      await inspectFreehandSnapshot({
        sessionDir: f.sessionDir,
        startedAt: now * 1000,
        finishedAt: now * 1000,
      }),
      undefined,
    );
    // 过期索引（最新 time 超过 30 天）保留后 entries 为空
    const stale = now - 31 * 86400;
    writeIndexEntries(f, [
      { commit: "a".repeat(40), end: "b".repeat(40), time: stale, end_time: stale },
    ]);
    assert.equal(
      await inspectFreehandSnapshot({
        sessionDir: f.sessionDir,
        startedAt: stale * 1000,
        finishedAt: (stale + 5) * 1000,
        nowSeconds: now,
      }),
      undefined,
    );
    // 新鲜但不在任务窗口内
    writeIndexEntries(f, [{ commit: "a".repeat(40), end: "b".repeat(40), time: now - 3600 }]);
    assert.equal(
      await inspectFreehandSnapshot({
        sessionDir: f.sessionDir,
        startedAt: now * 1000,
        finishedAt: now * 1000,
      }),
      undefined,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("writeFreehandReviewPatch 写 0600 独占文件与 0700 私有目录且 taskId 清洗文件名", async () => {
  const written = await writeFreehandReviewPatch({
    taskId: "../bad id/slash",
    patch: "diff --git a/x b/x\n+new-content\n",
  });
  assert.equal(written.ok, true);
  if (!written.ok) return;
  try {
    assert.equal(existsSync(written.path), true);
    assert.equal(path.basename(written.path).includes("/"), false);
    assert.ok(path.basename(written.path).startsWith("snapshot-"));
    assert.equal(path.basename(written.path), "snapshot-___bad_id_slash.patch");
    assert.equal(readFileSync(written.path, "utf8"), "diff --git a/x b/x\n+new-content\n");
    assert.equal(statSync(written.path).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(written.path)).mode & 0o777, 0o700);
  } finally {
    rmSync(path.dirname(written.path), { recursive: true, force: true });
  }
});

function machineReader(): MachineReader {
  const GiB = 1024 * 1024 * 1024;
  return {
    readSpec: () => ({ totalBytes: 32 * GiB, cpus: 8 }),
    readAvailable: () => 20 * GiB,
  };
}

async function waitUntil(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitUntil timeout");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeFakeHost(kind: "pi" | "freehand", freehandStdout: string): ChildHost {
  return {
    buildArgv: (req) =>
      kind === "pi"
        ? buildPiArgv({ ...req, piVersion: "1.5.2", piPath: "pi" })
        : buildFreehandArgv({ executable: "fh-stub" }),
    ...(kind === "freehand" ? { buildPrompt: (r) => buildFreehandPrompt(r) } : {}),
    parser: (opts) => (kind === "pi" ? createStreamParser() : createFreehandStreamParser(opts)),
    launch: (spec: ChildSpec) => {
      void spec;
      const listeners: Array<(s: string) => void> = [];
      const exits: Array<(c: number, e: string) => void> = [];
      const timer = setTimeout(() => {
        for (const cb of listeners) cb(freehandStdout);
        for (const cb of exits) cb(0, "");
      }, 10);
      timer.unref();
      return {
        pid: kind === "freehand" ? 31001 : 31002,
        onOutput: (cb) => listeners.push(cb),
        onExit: (cb) => {
          exits.push(cb);
        },
        kill: () => {
          clearTimeout(timer);
          for (const cb of exits) cb(143, "killed");
        },
      };
    },
  };
}

function engineDepsForFreehand(f: GitFixture, storage: Storage): EngineDeps {
  const stdout =
    JSON.stringify({ type: "session", schema: 1, id: f.sessionId, path: f.sessionDir }) +
    "\n" +
    JSON.stringify({ type: "text", delta: "正文声称改了 imaginary-hacked-file.ts" }) +
    "\n" +
    JSON.stringify({
      type: "result",
      status: "done",
      summary: "完成 imaginary-hacked-file.ts",
      model: "stub-model",
      usage: { input_tokens: 10, output_tokens: 5 },
    }) +
    "\n";
  return {
    registry: new TaskRegistry(),
    host: makeFakeHost("pi", ""),
    freehandHost: makeFakeHost("freehand", stdout),
    freehandEnabled: () => true,
    freehandPreflight: () => Promise.resolve({ ok: true as const, executablePath: "fh-stub" }),
    machineReader: machineReader(),
    storage,
    sessionCwd: f.workdir,
    hostMode: "long-lived",
    isGitRepo: () => false,
    freehandSnapshotInspector: createFreehandSnapshotInspector(f.freehandHome),
  };
}

test("真实引擎终态经 createFreehandSnapshotInspector 钉锚、落盘并通过 Storage 重启恢复", async () => {
  const f = setupGitSnapshotFixture("fh-engine-anchor-");
  try {
    writeIndexEntries(f, [
      {
        commit: f.beforeCommit,
        end: f.endCommit,
        time: Date.now() / 1000,
        end_time: Date.now() / 1000,
        owner: f.sessionId,
      },
    ]);
    const storage = new Storage(path.join(f.root, "store"), f.workdir);
    const engine = new TaskEngine(engineDepsForFreehand(f, storage));
    const out = await engine.dispatch({ task: "修改 real-alpha 并新增 beta", readOnly: "strict" });
    const taskId = (out as { taskId: string }).taskId;
    await waitUntil(() => engine.registry.get(taskId)?.status === "succeeded");
    const rec = engine.registry.get(taskId)!;
    assert.equal(rec.backend, "freehand");
    assert.deepEqual(rec.externalRef, { externalId: f.sessionId, sessionDir: f.sessionDir });
    assert.deepEqual(rec.freehandSnapshot, {
      sessionDir: f.sessionDir,
      commit: f.beforeCommit,
      end: f.endCommit,
      entryCount: 1,
    });
    assert.ok(!JSON.stringify(rec.freehandSnapshot).includes("imaginary-hacked-file.ts"));
    await engine.shutdown();

    // 磁盘 JSON 校验
    const diskFile = storage.recordPath(taskId);
    assert.equal(existsSync(diskFile), true, diskFile);
    const diskRaw = JSON.parse(readFileSync(diskFile, "utf8")) as Record<string, unknown>;
    assert.deepEqual(diskRaw.freehandSnapshot, rec.freehandSnapshot);
    assert.equal(isRestorableRecord(diskRaw), true);

    // 模拟重启：新 Storage + 新 TaskEngine 恢复
    const storage2 = new Storage(path.join(f.root, "store"), f.workdir);
    const restoredList = storage2.restoreRecords().filter((r) => r.id === taskId);
    assert.equal(restoredList.length, 1, "新 Storage.restoreRecords 恢复出该记录");
    assert.equal(isRestorableRecord(restoredList[0]), true);
    assert.deepEqual(restoredList[0]?.freehandSnapshot, rec.freehandSnapshot);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("inspector 抛错或返回 undefined 不影响 Freehand 任务正常终态", async () => {
  const f = setupGitSnapshotFixture("fh-engine-no-anchor-");
  try {
    const deps = engineDepsForFreehand(f, new Storage(path.join(f.root, "store"), f.workdir));
    deps.freehandSnapshotInspector = () => Promise.reject(new Error("inspector boom"));
    const engine = new TaskEngine(deps);
    const out = await engine.dispatch({ task: "测试 inspector 异常容错", readOnly: "strict" });
    const taskId = (out as { taskId: string }).taskId;
    await waitUntil(() => engine.registry.get(taskId)?.status === "succeeded");
    assert.equal(engine.registry.get(taskId)?.freehandSnapshot, undefined);
    assert.deepEqual(engine.registry.get(taskId)?.externalRef, {
      externalId: f.sessionId,
      sessionDir: f.sessionDir,
    });
    await engine.shutdown();
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("真实命令控制器 /freehand diff 与 review 发持久卡、写 patch、拒 pi 任务且防正文幻觉（FG-2/FG-3）", async () => {
  const f = setupGitSnapshotFixture("fh-cmd-e2e-");
  const prevHome = process.env.HOME;
  const prevFhHome = process.env.FREEHAND_HOME;
  const prevDepth = process.env.PI_DISPATCH_DEPTH;
  const patchDirs: string[] = [];

  try {
    process.env.HOME = f.root;
    process.env.FREEHAND_HOME = f.freehandHome;
    delete process.env.PI_DISPATCH_DEPTH;

    writeIndexEntries(f, [
      {
        commit: f.beforeCommit,
        end: f.endCommit,
        time: Date.now() / 1000,
        end_time: Date.now() / 1000,
        owner: f.sessionId,
      },
    ]);

    // 真实 stub 可执行文件，供 startSession 的 preflight（--version/--help）与子进程运行使用
    const stub = path.join(f.root, "fh-stub.mjs");
    writeFileSync(
      stub,
      [
        `#!${process.execPath}`,
        "const a = process.argv.slice(2);",
        'if (a.includes("--version")) { console.log("freehand 0.2.2"); process.exit(0); }',
        'if (a.includes("--help")) { console.log("-p, --print --json --effort"); process.exit(0); }',
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        `  console.log(JSON.stringify({ type: "session", schema: 1, id: ${JSON.stringify(f.sessionId)}, path: ${JSON.stringify(f.sessionDir)} }));`,
        '  console.log(JSON.stringify({ type: "text", delta: "我修改了 imaginary-hacked-file.ts" }));',
        '  console.log(JSON.stringify({ type: "result", status: "done", summary: "完成 imaginary-hacked-file.ts", model: "m", usage: { input_tokens: 5, output_tokens: 3 } }));',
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

    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const sent: Array<{ msg: Record<string, unknown>; opts?: Record<string, unknown> }> = [];
    const notifies: string[] = [];
    const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
    const fakePi = {
      registerCommand(
        name: string,
        def: { handler: (args: string, ctx: unknown) => Promise<void> },
      ) {
        commands.set(name, def);
      },
      on(event: string, cb: (ev: unknown, ctx: unknown) => unknown) {
        const arr = handlers.get(event) ?? [];
        arr.push(cb);
        handlers.set(event, arr);
        return () => {};
      },
      appendEntry() {},
      sendMessage(msg: Record<string, unknown>, opts?: Record<string, unknown>) {
        sent.push({ msg, opts });
        return Promise.resolve();
      },
    };
    registerFreehandSwitchCommand(fakePi as never);
    assert.equal(commands.has("freehand"), true);

    const session = startSession(
      fakePi as never,
      {
        hasUI: true,
        mode: "rpc",
        cwd: f.workdir,
        ui: {
          notify: (t: string) => notifies.push(t),
          setWidget: () => {},
          select: () => Promise.resolve(undefined),
          theme: { fg: (_t: string, s: string) => s },
        },
        modelRegistry: { getAll: () => [] },
      } as never,
    );
    const engine = session.engine;
    try {
      // 直接通过 dispatch 工具或 engine.dispatch 派一个 Freehand 任务
      const out = await engine.dispatch({ task: "真实 Freehand 快照回查任务", readOnly: "strict" });
      const taskId = (out as { taskId: string }).taskId;
      await waitUntil(() => engine.registry.get(taskId)?.status === "succeeded");
      assert.deepEqual(engine.registry.get(taskId)?.freehandSnapshot, {
        sessionDir: f.sessionDir,
        commit: f.beforeCommit,
        end: f.endCommit,
        entryCount: 1,
      });

      const cmd = commands.get("freehand")!;
      const cmdCtx = {
        hasUI: true,
        mode: "rpc",
        cwd: f.workdir,
        ui: {
          notify: (t: string) => notifies.push(t),
          setWidget: () => {},
          select: () => Promise.resolve(undefined),
        },
      };

      sent.length = 0;
      await cmd.handler(`diff ${taskId}`, cmdCtx);
      const diffCards = sent.filter((s) => s.msg.customType === "freehand-review");
      assert.ok(diffCards.length >= 1, "应发出持久 freehand-review 卡");
      assert.equal(diffCards[0]!.opts?.triggerTurn, false);
      assert.equal(diffCards[0]!.msg.display, true);
      const diffText = String(diffCards[0]!.msg.content);
      assert.ok(diffText.includes("real-alpha.ts"), diffText);
      assert.ok(diffText.includes("added-beta.txt"), diffText);
      assert.ok(!diffText.includes("unchanged-only-in-tree.ts"), "未改文件不应混入 diff 文本");
      assert.ok(
        !diffText.includes("imaginary-hacked-file.ts"),
        "FG-2：快照审查不得包含正文自述幻觉文件",
      );

      const patchLine = diffText.split("\n").find((l) => l.startsWith("完整 diff 文件："));
      assert.ok(patchLine !== undefined, "审查文本应含 patch 文件行");
      const patchPath = patchLine.slice("完整 diff 文件：".length);
      patchDirs.push(path.dirname(patchPath));
      assert.equal(existsSync(patchPath), true);
      const patchContent = readFileSync(patchPath, "utf8");
      assert.ok(patchContent.includes("+export const v = 2;"), patchContent);
      assert.ok(patchContent.includes("beta-added-line"), patchContent);

      // /freehand review <taskId>
      sent.length = 0;
      await cmd.handler(`review ${taskId.slice(0, 8)}`, cmdCtx);
      const reviewCards = sent.filter((s) => s.msg.customType === "freehand-review");
      assert.equal(reviewCards.length, 1);
      const reviewText = String(reviewCards[0]!.msg.content);
      assert.ok(reviewText.includes("real-alpha.ts"));
      assert.ok(!reviewText.includes("imaginary-hacked-file.ts"));
      const rPatchLine = reviewText.split("\n").find((l) => l.startsWith("完整 diff 文件："));
      if (rPatchLine) patchDirs.push(path.dirname(rPatchLine.slice("完整 diff 文件：".length)));

      // 路径过滤后只含指定文件
      sent.length = 0;
      await cmd.handler(`diff ${taskId} real-alpha.ts`, cmdCtx);
      const filteredText = String(
        sent.find((s) => s.msg.customType === "freehand-review")?.msg.content ?? "",
      );
      assert.ok(filteredText.includes("real-alpha.ts"));
      assert.ok(!filteredText.includes("added-beta.txt"), "path 过滤后不应包含 added-beta.txt");
      const fPatchLine = filteredText.split("\n").find((l) => l.startsWith("完整 diff 文件："));
      if (fPatchLine) patchDirs.push(path.dirname(fPatchLine.slice("完整 diff 文件：".length)));

      // pi 任务拒绝且不发 patch
      await engine.registry.submit({
        kind: "restore",
        record: {
          id: "pi-task-record-1",
          status: "succeeded",
          task: "pi 任务",
          backend: "pi",
        } as never,
      });
      sent.length = 0;
      await cmd.handler("diff pi-task-record-1", cmdCtx);
      const piMsg = sent.find((s) => s.msg.customType === "freehand-review");
      assert.ok(piMsg !== undefined);
      assert.ok(String(piMsg.msg.content).includes("该任务由 pi 执行"));
      assert.ok(!String(piMsg.msg.content).includes("完整 diff 文件："));

      // 无 taskId 且取消 select
      sent.length = 0;
      await cmd.handler("review", {
        ...cmdCtx,
        ui: { ...cmdCtx.ui, select: () => Promise.resolve(undefined) },
      });
      assert.ok(notifies.some((n) => n.includes("已取消选择")));

      // UI select 选中 label 后正确映射回 taskId 并执行回查
      sent.length = 0;
      await cmd.handler("review", {
        ...cmdCtx,
        ui: {
          ...cmdCtx.ui,
          select: (_title: string, options: string[]) =>
            Promise.resolve(options.find((o) => o.includes(taskId.slice(0, 8)))),
        },
      });
      const selText = String(
        sent.find((s) => s.msg.customType === "freehand-review")?.msg.content ?? "",
      );
      assert.ok(selText.includes("real-alpha.ts"), "UI 选中后应输出该任务真实 diff 卡");

      // sendMessage 抛错时回退 setWidget（≤10 行）
      const widgets: string[][] = [];
      const realSend = fakePi.sendMessage;
      fakePi.sendMessage = () => {
        throw new Error("sendMessage unsupported");
      };
      try {
        await cmd.handler(`review ${taskId}`, {
          ...cmdCtx,
          ui: {
            ...cmdCtx.ui,
            setWidget: (_k: string, lines?: string[]) => widgets.push(lines ?? []),
          },
        });
        assert.equal(widgets.length, 1);
        assert.ok(widgets[0]!.length <= 10 && widgets[0]!.length > 0);
      } finally {
        fakePi.sendMessage = realSend;
      }

      // 回归：switch on/off/status 带 ctx 与不带 ctx 均工作
      const ctrl = freehandControllerForEngine(engine)!;
      const switchNotes: string[] = [];
      await ctrl.runCommand("off", (m) => switchNotes.push(m));
      await ctrl.runCommand("status", (m) => switchNotes.push(m), cmdCtx);
      assert.ok(switchNotes.some((n) => n.includes("关闭")));
      await cmd.handler("undo", cmdCtx);
      assert.ok(notifies.some((n) => n.includes("用法：/freehand undo")));
    } finally {
      session.cleanup();
      await engine.shutdown();
    }
  } finally {
    for (const d of patchDirs) rmSync(d, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevFhHome === undefined) delete process.env.FREEHAND_HOME;
    else process.env.FREEHAND_HOME = prevFhHome;
    if (prevDepth === undefined) delete process.env.PI_DISPATCH_DEPTH;
    else process.env.PI_DISPATCH_DEPTH = prevDepth;
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("writeFreehandReviewPatch 文件名超长失败返回 ok:false 且不泄露异常", async () => {
  const r = await writeFreehandReviewPatch({ taskId: "a".repeat(300), patch: "x" });
  assert.deepEqual(r, { ok: false });
});
test("真实命令控制器 /freehand diff --now 比回合结束快照与当前目录而非回合纯净 diff", async () => {
  const f = setupGitSnapshotFixture("fh-now-cmd-");
  try {
    const t0 = makeTree(f.storeDir, { "base.txt": "base0\n", "turnOnly.txt": "stay-same\n" });
    const c0 = makeCommit(f.storeDir, t0, "before\n");
    const tEnd = makeTree(f.storeDir, {
      "base.txt": "base0\n",
      "turnOnly.txt": "stay-same\n",
      "in-turn.txt": "in-turn-v2\n",
    });
    const cEnd = makeCommit(f.storeDir, tEnd, "turn end\n", c0);
    writeFileSync(
      path.join(f.sessionDir, "snapshots.json"),
      JSON.stringify([
        {
          commit: c0,
          end: cEnd,
          time: Math.floor(Date.now() / 1000) - 30,
          end_time: Math.floor(Date.now() / 1000) - 10,
        },
      ]),
    );
    writeFileSync(path.join(f.workdir, "base.txt"), "base0\n");
    writeFileSync(path.join(f.workdir, "turnOnly.txt"), "stay-same\n");
    writeFileSync(path.join(f.workdir, "in-turn.txt"), "in-turn-v2\n");
    writeFileSync(path.join(f.workdir, "post-turn-only.txt"), "ONLY_AFTER_TURN_CONTENT\n");
    const rec = {
      id: "task-now-integ-01",
      status: "succeeded",
      task: "t",
      backend: "freehand",
      workCwd: f.workdir,
      freehandSnapshot: { sessionDir: f.sessionDir, commit: c0, end: cEnd, entryCount: 1 },
    } as const;
    const { executeFreehandReviewCommand } = await import("../src/core/freehand-review.ts");
    const execDeps = {
      runDiff: async (input: {
        sessionDir: string;
        workdir: string;
        commit: string;
        to: string;
        now?: boolean;
      }) => {
        const d = await snapshotDiff({
          sessionDir: input.sessionDir,
          workdir: input.workdir,
          freehandHome: f.freehandHome,
          commit: input.commit,
          to: input.to,
          ...(input.now === true ? { now: true } : {}),
        });
        if (!d.ok) return { ok: false as const, code: d.code };
        return { ok: true as const, files: d.files, cut: d.cut, patch: d.patch };
      },
      writePatch: (p: { taskId: string; patch: string }) => writeFreehandReviewPatch(p),
    };
    const outLive = await executeFreehandReviewCommand({
      parsed: { kind: "diff", taskId: rec.id, now: true },
      records: [rec],
      nowMs: 1,
      deps: execDeps,
    });
    assert.equal(outLive.persisted, true);
    assert.ok(outLive.text.startsWith("【实时对比：回合结束快照 end → 当前工作目录"));
    assert.ok(outLive.text.includes("post-turn-only.txt"));
    assert.ok(
      outLive.text.includes("in-turn.txt") === false,
      "in-turn.txt 回合后未变，不在 end→now 列表",
    );
    const outPure = await executeFreehandReviewCommand({
      parsed: { kind: "diff", taskId: rec.id },
      records: [rec],
      nowMs: 1,
      deps: execDeps,
    });
    assert.equal(outPure.persisted, true);
    assert.ok(!outPure.text.startsWith("【实时对比"));
    assert.ok(
      outPure.text.includes("in-turn.txt"),
      "不带 --now 显示回合纯净 diff 里的 in-turn.txt",
    );
    assert.ok(!outPure.text.includes("post-turn-only.txt"));
    for (const patchPath of [outLive.card?.patchPath, outPure.card?.patchPath]) {
      if (patchPath && existsSync(patchPath)) {
        assert.ok(readFileSync(patchPath, "utf8").length > 0);
        rmSync(path.dirname(patchPath), { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
