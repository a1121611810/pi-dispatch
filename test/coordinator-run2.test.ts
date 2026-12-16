import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ChildHandle, ChildHost, ChildLaunchRequest } from "../src/core/child.ts";
import { DEFAULT_COORDINATOR_CONFIG } from "../src/core/coordinator-policy.ts";
import { TaskEngine } from "../src/core/engine.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";
import { createStreamParser } from "../src/host/pi-protocol.ts";

const GiB = 1024 * 1024 * 1024;
async function waitStatus(registry: TaskRegistry, id: string, status: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (registry.get(id)?.status === status) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

const machine = {
  readSpec: () => ({ totalBytes: 24 * GiB, cpus: 10 }),
  readAvailable: () => 6 * GiB,
};

/** 两轮续跑：每轮吐 session 头 + 一条 assistant，退出 0；首轮 spawn 后写 session 文件。 */
function makeHost(
  argvs: string[][],
  sessionDirHolder: { value: string },
  envs?: Array<Record<string, string | undefined>>,
): ChildHost {
  const buildArgv = (r: ChildLaunchRequest): string[] => {
    const out = ["pi", "-p"];
    if (r.resumeSessionFile) out.push("--session", r.resumeSessionFile);
    else if (r.sessionDir) {
      out.push("--session-dir", r.sessionDir);
      sessionDirHolder.value = r.sessionDir;
    } else out.push("--no-session");
    out.push("--", r.task);
    return out;
  };
  return {
    buildArgv,
    launch: (spec) => {
      argvs.push([...spec.argv]);
      envs?.push({ ...spec.env });
      const listeners: Array<(s: string) => void> = [];
      const exits: Array<(c: number, e: string) => void> = [];
      let done = false;
      setTimeout(() => {
        const stdout = [
          JSON.stringify({ type: "session", version: 3, id: "sess-A", cwd: "/work" }),
          JSON.stringify({
            type: "message_end",
            message: { role: "assistant", content: [{ type: "text", text: "done" }] },
          }),
        ].join("\n");
        for (const l of listeners) l(stdout);
        // 首轮：把 session 文件写到受管目录，引擎才能认出并落账
        if (sessionDirHolder.value) {
          mkdirSync(sessionDirHolder.value, { recursive: true });
          writeFileSync(join(sessionDirHolder.value, "sess-A.jsonl"), stdout + "\n", "utf8");
        }
        done = true;
        for (const l of exits) l(0, "");
      }, 5);
      const handle: ChildHandle = {
        pid: 1,
        onOutput: (cb) => listeners.push(cb),
        onExit: (cb) => {
          exits.push(cb);
          if (done) cb(0, "");
        },
        kill: () => {},
      };
      return handle;
    },
    parser: () => createStreamParser(),
  };
}

test("引擎两轮续跑：round2 用 --session 恢复，不带 --no-session/--session-dir", async () => {
  const home = mkdtempSync(join(tmpdir(), "coord-run2-"));
  const project = mkdtempSync(join(tmpdir(), "coord-proj-"));
  const storage = new Storage(home, project);
  const argvs: string[][] = [];
  const holder = { value: "" };
  const envs: Array<Record<string, string | undefined>> = [];
  const host = makeHost(argvs, holder, envs);
  const registry = new TaskRegistry();
  const engine = new TaskEngine({
    registry,
    machineReader: machine,
    host,
    storage,
    hostMode: "long-lived",
    coordinatorConfig: () => ({ ...DEFAULT_COORDINATOR_CONFIG }),
  });
  const outcome = await engine.dispatch({ task: "干活" });
  assert.ok("taskId" in outcome);
  const taskId = outcome.taskId;
  // 等第一轮进待审（假进程用 setTimeout(5)，要真等时钟）
  await waitStatus(registry, taskId, "awaiting_review");
  assert.equal(registry.get(taskId)?.status, "awaiting_review");
  assert.equal(registry.get(taskId)?.sessionId, "sess-A");
  // 打回 → round2 用 --session 续跑
  const review = await engine.review(taskId, "redo", "补边界用例");
  assert.equal(review.ok, true);
  await waitStatus(registry, taskId, "awaiting_review");
  assert.equal(registry.get(taskId)?.round, 2);
  assert.equal(argvs.length, 2, "起了两次进程");
  assert.deepEqual(
    envs.map((e) => e.PI_DISPATCH_ROUND),
    ["1", "2"],
    "每轮把孩子真实轮次注入 PI_DISPATCH_ROUND",
  );
  const r2 = argvs[1]!;
  assert.ok(r2.includes("--session"), "第二轮带 --session");
  assert.ok(
    r2.some((a) => a.endsWith("sess-A.jsonl")),
    "恢复的是同一 session 文件",
  );
  assert.ok(!r2.includes("--no-session"));
  assert.ok(!r2.includes("--session-dir"));
  const r1 = argvs[0]!;
  assert.ok(r1.includes("--session-dir"), "第一轮带 --session-dir");
  assert.ok(!r1.includes("--no-session"));
  await engine.shutdown();
});
