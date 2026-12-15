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
