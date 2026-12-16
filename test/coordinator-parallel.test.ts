import assert from "node:assert/strict";
import { test } from "node:test";

import type { ChildHandle, ChildHost, ChildLaunchRequest } from "../src/core/child.ts";
import { DEFAULT_COORDINATOR_CONFIG } from "../src/core/coordinator-policy.ts";
import { TaskEngine } from "../src/core/engine.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { createStreamParser } from "../src/host/pi-protocol.ts";

const GiB = 1024 * 1024 * 1024;
const machine = {
  readSpec: () => ({ totalBytes: 24 * GiB, cpus: 10 }),
  readAvailable: () => 12 * GiB,
};

/** 假孩子：可控在飞数量，退出由测试释放。 */
function pendingHost(onLaunch: () => void): { host: ChildHost; release: (n: number) => void } {
  const pending: Array<(code: number, stderr: string) => void> = [];
  return {
    host: {
      buildArgv: (r: ChildLaunchRequest) => ["pi", "--", r.task],
      launch: (): ChildHandle => {
        onLaunch();
        const listeners: Array<(c: number, stderr: string) => void> = [];
        let exited = false;
        pending.push((code: number, stderr: string) => {
          if (exited) return;
          exited = true;
          for (const l of listeners) l(code, stderr);
        });
        return {
          pid: 1,
          onOutput: () => {},
          onExit: (cb) => {
            listeners.push(cb);
          },
          kill: () => {},
        };
      },
      parser: () => createStreamParser(),
    },
    release: (n: number) => pending[n]?.(0, ""),
  };
}

test("P3：maxConcurrent=2 —— 3 张独立事项只起 2 个，第 3 张排队", async () => {
  let launched = 0;
  const { host, release } = pendingHost(() => launched++);
  const registry = new TaskRegistry();
  const engine = new TaskEngine({
    registry,
    machineReader: machine,
    host,
    hostMode: "long-lived",
    coordinatorConfig: () => ({ ...DEFAULT_COORDINATOR_CONFIG, maxConcurrent: 2 }),
  });
  const h1 = await engine.dispatch({ task: "A" });
  const h2 = await engine.dispatch({ task: "B" });
  const h3 = await engine.dispatch({ task: "C" });
  assert.ok("taskId" in h1 && "taskId" in h2 && "taskId" in h3);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(launched, 2, "并发上限 2：只起两个");
  assert.equal(registry.get(h3.taskId)?.status, "queued", "第 3 张仍在排队");
  // 释放一个 ⇒ 第 3 张补位
  release(0);
  for (let i = 0; i < 50; i++) {
    if (launched >= 3) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(launched, 3, "座位释放后补位起第 3 个");
  await engine.shutdown();
});

test("P3：同拍连发 4 张协调者事项（maxConcurrent=3）—— 第 4 张排队，前 3 个终态后才补位", async () => {
  let launched = 0;
  const { host, release } = pendingHost(() => launched++);
  const registry = new TaskRegistry();
  const engine = new TaskEngine({
    registry,
    machineReader: machine,
    host,
    hostMode: "long-lived",
    coordinatorConfig: () => ({ ...DEFAULT_COORDINATOR_CONFIG, maxConcurrent: 3 }),
  });
  // 同一拍连续派发（不逐个 await）：queued → running 还在微任务链上，4 张都已被认领但尚未落盘 running
  const [h1, h2, h3, h4] = await Promise.all([
    engine.dispatch({ task: "A" }),
    engine.dispatch({ task: "B" }),
    engine.dispatch({ task: "C" }),
    engine.dispatch({ task: "D" }),
  ]);
  assert.ok("taskId" in h1 && "taskId" in h2 && "taskId" in h3 && "taskId" in h4);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(launched, 3, "同拍 4 连发也只能起 3 个，第 4 个不得越过 maxConcurrent=3");
  assert.equal(registry.get(h4.taskId)?.status, "queued", "第 4 张保持 queued");
  for (const id of [h1.taskId, h2.taskId, h3.taskId]) {
    assert.equal(registry.get(id)?.status, "running");
  }

  // 前 3 个全部走完协调者审核到终态 succeeded ⇒ 释放座位，第 4 张才补位
  for (const n of [0, 1, 2]) {
    release(n);
    const id = [h1.taskId, h2.taskId, h3.taskId][n]!;
    for (let i = 0; i < 50 && registry.get(id)?.status !== "awaiting_review"; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const reviewed = await engine.review(id, "pass");
    assert.equal(reviewed.ok, true);
  }
  for (let i = 0; i < 50; i++) {
    if (launched >= 4) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(launched, 4, "前 3 个进入终态后第 4 个补位启动");
  release(3);
  for (let i = 0; i < 50 && registry.get(h4.taskId)?.status !== "awaiting_review"; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal((await engine.review(h4.taskId, "pass")).ok, true);
  for (const id of [h1.taskId, h2.taskId, h3.taskId, h4.taskId]) {
    assert.equal(registry.get(id)?.status, "succeeded");
  }
  await engine.shutdown();
});

test("P3：非协调者 0.7.8 路径不受 maxConcurrent 限制 —— 同拍 4 连发全部立即启动", async () => {
  let launched = 0;
  const { host, release } = pendingHost(() => launched++);
  const registry = new TaskRegistry();
  const engine = new TaskEngine({
    registry,
    machineReader: machine,
    host,
    hostMode: "long-lived",
  });
  const handles = await Promise.all([
    engine.dispatch({ task: "A" }),
    engine.dispatch({ task: "B" }),
    engine.dispatch({ task: "C" }),
    engine.dispatch({ task: "D" }),
  ]);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(launched, 4, "非协调者路径不设逻辑并发闸");
  for (const h of handles) {
    assert.ok("taskId" in h);
    assert.equal(registry.get(h.taskId)?.coordinator, undefined);
  }
  for (let i = 0; i < 4; i++) release(i);
  await engine.shutdown();
});
