import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { TaskEngine } from "../src/core/engine.ts";
import type { MachineReader } from "../src/core/pool.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";

function fakeMachine(totalBytes: number, availableBytes: number): MachineReader {
  return {
    readSpec: () => ({ totalBytes, cpus: 4 }),
    readAvailable: () => availableBytes,
  };
}

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "config-pool-"));
  const project = join(root, "project");
  mkdirSync(join(project, ".git"), { recursive: true });
  return root;
}

test("config pool：poolOptions 改变 #seatCap，config 值不被代码默认吞掉", () => {
  const root = fixture();
  const storage = new Storage(join(root, "dispatch"), join(root, "project"));
  const machine = fakeMachine(4 * 1024 ** 3, 3 * 1024 ** 3);
  const narrow = new TaskEngine({
    registry: new TaskRegistry(),
    storage,
    machineReader: machine,
    poolOptions: { reserveRatio: 0.2, perSeatMinBytes: 2 * 1024 ** 3, perSeatMaxRatio: 0.5 },
  });
  const wide = new TaskEngine({
    registry: new TaskRegistry(),
    storage,
    machineReader: machine,
    poolOptions: { reserveRatio: 0.2, perSeatMinBytes: 512 * 1024 ** 2, perSeatMaxRatio: 0.1 },
  });
  assert.equal(wide.seatsFree(), 5);
  assert.equal(narrow.seatsFree(), 1);
});

test("config pool：config 生效后 #canStart 不回退代码默认", async () => {
  const root = fixture();
  const storage = new Storage(join(root, "dispatch"), join(root, "project"));
  const machine = fakeMachine(4 * 1024 ** 3, 3 * 1024 ** 3);
  const { spawn } = (() => {
    let resolve: (() => void) | undefined;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return {
      spawn: () => ({
        pid: 1,
        onOutput: () => {},
        onExit: (callback: (code: number, stderr: string) => void) => {
          void promise.then(() => callback(0, ""));
        },
        kill: () => resolve?.(),
      }),
    };
  })();
  const engine = new TaskEngine({
    registry: new TaskRegistry(),
    storage,
    machineReader: machine,
    hostMode: "one-shot",
    host: {
      buildArgv: () => ["node", "-e", ""],
      parser: () => ({
        push: () => {},
        finish: () => ({
          text: "",
          toolReport: null,
          observedUsage: null,
          observedUsageTotal: null,
          observedTurns: [],
          observedModel: null,
          observedProvider: null,
          delivery: { tools: {}, paths: [], commands: [], errors: 0, textChars: 0 },
          declaredTools: [],
          steerEvidence: { queued: [], delivered: [], seen: [] },
        }),
        snapshot: () => ({ usage: null, turns: 0 }),
        turns: [],
        openTools: () => 0,
      }),
      launch: spawn,
    },
    poolOptions: { reserveRatio: 0.5, perSeatMinBytes: 3 * 1024 ** 3, perSeatMaxRatio: 0.5 },
  });
  const outcome = await engine.dispatch({ task: "干活" });
  assert.equal("status" in outcome ? outcome.status : "", "rejected");
  assert.match(
    "errorMessage" in outcome ? (outcome.errorMessage ?? "") : "",
    /machine is too tight/,
  );
  assert.equal(engine.seatsFree(), 0);
  await engine.shutdown();
});
