import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";

import type { ChildHost } from "../src/core/child.ts";
import { TaskEngine } from "../src/core/engine.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";
import { isRestorableRecord } from "../src/core/storage/paths.ts";
import { buildFreehandHost } from "../src/host/freehand-protocol.ts";

const MACHINE = {
  readSpec: () => ({ totalBytes: 32 * 1024 ** 3, cpus: 8 }),
  readAvailable: () => 16 * 1024 ** 3,
};

function tempStorage() {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-fh-restore-"));
  return {
    dir,
    storage: new Storage(join(dir, "root"), join(dir, "proj")),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const BASE_REC: TaskRecord = {
  id: "rec-ok-1",
  status: "running",
  task: "恢复测试",
  backend: "freehand",
  workCwd: "/tmp/work",
  ownedProcess: { pid: 5555, processStartMs: 2222, commandSignature: "freehand -p --json" },
  externalRef: { externalId: "sess-9" },
  skippedParams: ["readOnly"],
  freehandEffort: "low",
  tracePath: "/tmp/trace.jsonl",
  traceTruncated: false,
};

test("isRestorableRecord：Freehand 新字段合法形状通过，坏形状一律挡在恢复入口外", () => {
  assert.equal(isRestorableRecord(BASE_REC), true);
  const badPatches: Array<Partial<TaskRecord>> = [
    { backend: "other" as never },
    { requestedBackend: "other" as never },
    { skippedParams: [123 as never] },
    { skippedParams: "readOnly" as never },
    { workCwd: 123 as never },
    { fallbackReason: {} as never },
    { traceTruncated: "yes" as never },
    { projectInstructionsApplied: 0 as never },
    { diagnosticNotes: [null] as never },
    { externalRef: { externalId: "" } },
    { ownedProcess: { pid: 0, processStartMs: 1, commandSignature: "x" } },
    { ownedProcess: { pid: -2, processStartMs: 1, commandSignature: "x" } },
    { ownedProcess: { pid: 1.5, processStartMs: 1, commandSignature: "x" } },
    { ownedProcess: { pid: 10, processStartMs: Number.NaN, commandSignature: "x" } },
    { ownedProcess: { pid: 10, processStartMs: 1, commandSignature: "" } },
  ];
  for (const patch of badPatches) {
    assert.equal(isRestorableRecord({ ...BASE_REC, ...patch }), false, JSON.stringify(patch));
  }
  assert.equal(isRestorableRecord({ id: "pi-1", status: "succeeded", task: "旧 pi 记录" }), true);
});

test("engine：spawn 出 pid 立即写 attach-runtime ownedProcess 并落盘（模型回合未结束已在盘上）", async () => {
  const { storage, cleanup } = tempStorage();
  try {
    const base = buildFreehandHost({ executable: "freehand" });
    const handles: Array<{ finish: () => void }> = [];
    const fakeHost: ChildHost = {
      ...base,
      launch: (_spec) => {
        const exits: Array<(c: number, s: string) => void> = [];
        const outListeners: Array<(s: string) => void> = [];
        let done = false;
        const obj = {
          finish: () => {
            if (done) return;
            done = true;
            for (const cb of outListeners)
              cb(JSON.stringify({ type: "result", status: "done", summary: "done" }) + "\n");
            for (const cb of exits) cb(0, "");
          },
        };
        handles.push(obj);
        return {
          pid: process.pid, // 用真活 pid 让 processStartMs 真读到值；kill 只记录不真杀宿主
          onOutput: (cb: (s: string) => void) => outListeners.push(cb),
          onExit: (cb: (c: number, s: string) => void) => exits.push(cb),
          kill: () => obj.finish(),
        };
      },
    };
    const registry = new TaskRegistry();
    const engine = new TaskEngine({
      registry,
      storage,
      host: fakeHost,
      freehandHost: fakeHost,
      freehandEnabled: () => true,
      machineReader: MACHINE,
      sessionCwd: join(storage.worktreesDir, ".."),
    });
    await engine.ready;
    const handle = await engine.dispatch({ task: "落 ownedProcess" });
    const id = "taskId" in handle ? handle.taskId : "";
    for (let i = 0; i < 100 && !engine.registry.get(id)?.ownedProcess; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const memRec = engine.registry.get(id)!;
    assert.equal(memRec.status, "running", "模型回合还没结束");
    assert.equal(memRec.ownedProcess?.pid, process.pid);
    const onDisk = JSON.parse(readFileSync(storage.recordPath(id), "utf8")) as TaskRecord;
    assert.equal(onDisk.ownedProcess?.pid, process.pid);
    assert.ok(onDisk.ownedProcess!.processStartMs > 0);
    assert.ok(onDisk.ownedProcess!.commandSignature.includes("freehand"));
    handles[0]!.finish();
    for (let i = 0; i < 100 && engine.registry.get(id)?.status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await engine.shutdown();
  } finally {
    cleanup();
  }
});

test("#restore：无主 Freehand 核验 pid+启动时间+命令特征后清后代树，并用 reconcile-lost 持久化 lost", async () => {
  for (const scenario of [
    { matchStart: true, matchCmd: true, shouldKill: true },
    { matchStart: true, matchCmd: false, shouldKill: false },
    { matchStart: false, matchCmd: true, shouldKill: false },
  ]) {
    const { storage, cleanup } = tempStorage();
    try {
      const orphan: TaskRecord = {
        id: "orphan-fh-01",
        status: "running",
        task: "上次崩掉的 Freehand",
        ownerPid: 888_888,
        ownerStartMs: 111_111,
        backend: "freehand",
        ownedProcess: { pid: 5555, processStartMs: 2222, commandSignature: "freehand -p --json" },
      };
      storage.persistRecord(orphan);
      const killedTrees: number[] = [];
      const engine = new TaskEngine({
        registry: new TaskRegistry(),
        storage,
        host: buildFreehandHost(),
        machineReader: MACHINE,
        ownerProbes: {
          alive: (pid) => pid === 5555, // 原 owner 888888 已死；子进程 5555 仍活
          startMs: (pid) => (pid === 5555 ? (scenario.matchStart ? 2222 : 9999) : undefined),
        },
        processCommandLine: () =>
          scenario.matchCmd ? "python /opt/fh/freehand -p - --json" : "vim unrelated.txt",
        terminateTree: async (pid) => {
          await Promise.resolve();
          killedTrees.push(pid);
        },
      });
      await engine.ready;
      assert.deepEqual(killedTrees, scenario.shouldKill ? [5555] : [], JSON.stringify(scenario));
      const rec = engine.registry.get("orphan-fh-01")!;
      assert.equal(rec.status, "lost");
      assert.equal(rec.stopReason, "lost_on_session_restart");
      const disk = JSON.parse(readFileSync(storage.recordPath(rec.id), "utf8")) as TaskRecord;
      assert.equal(disk.status, "lost", "reconcile-lost 触发订阅落盘，重启再读也是 lost");
      await engine.shutdown();
    } finally {
      cleanup();
    }
  }
});

test("恢复结构闸坏 ownedProcess 的记录被跳过并计 skippedRecords；storage 归档与清理覆盖 trace.jsonl", async () => {
  const { storage, cleanup } = tempStorage();
  try {
    const bad: TaskRecord = { ...BASE_REC, id: "bad-owned-1" };
    storage.persistRecord(bad);
    writeFileSync(
      storage.recordPath("bad-owned-1"),
      JSON.stringify({ ...bad, ownedProcess: { pid: -1 } }),
    );
    const engine = new TaskEngine({
      registry: new TaskRegistry(),
      storage,
      host: buildFreehandHost(),
      machineReader: MACHINE,
    });
    await engine.ready;
    assert.equal(engine.skippedRecords, 1);
    assert.equal(engine.registry.get("bad-owned-1"), undefined);
    await engine.shutdown();

    const id = "trace-arch-1";
    const rec: TaskRecord = { id, status: "succeeded", task: "t", finishedAt: Date.now() };
    storage.persistOutput(id, "正文产出");
    storage.persistTrace(id, "脱敏 trace 行\n");
    const traceDir = join(storage.recordPath(id), "..");
    void traceDir;
    storage.archiveOne(rec);
    assert.equal(existsSync(storage.recordPath(id)), false);
    const gzPath = join(storage.recordPath(id), "..", "..", "archive", `${id}.trace.gz`);
    // 直接用桶 archive 路径找：recordPath 在 records/ 下，archive 与 records 同级
    const archiveDir = join(storage.recordPath(id), "..", "..", "archive");
    const actualGz = join(archiveDir, `${id}.trace.gz`);
    assert.ok(existsSync(actualGz), `存在 ${actualGz}（${gzPath}）`);
    assert.equal(gunzipSync(readFileSync(actualGz)).toString("utf8"), "脱敏 trace 行\n");
    assert.equal(existsSync(storage.traceFilePath(id)), false, "归档后热 trace 删除");

    // TTL 清理把 .trace.gz 一并清掉
    const old = new Date(Date.now() - 10 * 86_400_000);
    utimesSync(actualGz, old, old);
    assert.ok(statSync(actualGz).mtimeMs < Date.now() - 5 * 86_400_000);
    storage.purgeExpiredArchive(1);
    assert.equal(existsSync(actualGz), false);
  } finally {
    cleanup();
  }
});
