// U4：dependsOn 的排队语义 + seatsFree 的只读口径。
//
// 引擎探针用假 spawn（不起真 pi 进程）：每单按任务正文领一份脚本，
// 谁等谁由记录状态判定，不靠 sleep 猜时序。
//
// 等价变异（本探针杀不掉，也不该杀）：
//   - `#cancelBlocked` 里的 `#inputs.has`：恢复来的排队记录没有输入，恢复流程会把它们标
//     lost，取消与否都观察不到同一份记录上的差别。
//   - `#canceling` 去重：没有并发第二次扫描时，重复 submit 的第二次 `cancel-queued`
//     会因「已经不是 queued」原样返回，两向同值。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ChildHandle } from "../src/core/child.ts";
import { TaskEngine } from "../src/core/engine.ts";
import type { MachineReader, MachineSpec } from "../src/core/pool.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";
import type { TaskStatus } from "../src/core/task-types.ts";
import { fakeChildHost } from "./helpers/child-host.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/** 24 GiB / 10 核的机器；缺省 5369 MiB 可用 ⇒ 5 座（与 engine.test.ts 同一台假机器）。 */
function machineReader(availableBytes = 5369 * MiB): MachineReader {
  const spec: MachineSpec = { totalBytes: 24 * GiB, cpus: 10 };
  return { readSpec: () => spec, readAvailable: () => availableBytes };
}

type Script = { delayMs?: number; exitCode?: number };

/** 可控的孩子：到点发电、按脚本退出（假的也要拽住事件循环，否则派发后进程立刻退出）。 */
function taskChild(script: Script): ChildHandle {
  const outputListeners: Array<(chunk: string) => void> = [];
  const exitListeners: Array<(code: number, stderr: string) => void> = [];
  let exitCode: number | null = null;
  const finish = (code: number): void => {
    if (exitCode !== null) return;
    exitCode = code;
    clearTimeout(timer);
    for (const listener of exitListeners) listener(code, "");
  };
  const timer = setTimeout(() => finish(script.exitCode ?? 0), script.delayMs ?? 5);
  return {
    pid: 1000 + Math.floor(Math.random() * 9000),
    onOutput: (cb) => outputListeners.push(cb),
    onExit: (cb) => {
      exitListeners.push(cb);
      if (exitCode !== null) cb(exitCode, "");
    },
    kill: () => finish(143),
  };
}

/** 按任务正文领脚本：argv[1] 由下面这份 buildArgv 写成任务正文。 */
function makeEngine(
  options: {
    availableBytes?: number;
    scripts?: Record<string, Script>;
    storage?: Storage;
    hostMode?: "long-lived" | "one-shot";
  } = {},
): { registry: TaskRegistry; engine: TaskEngine } {
  const scripts = options.scripts ?? {};
  const registry = new TaskRegistry();
  const engine = new TaskEngine({
    registry,
    machineReader: machineReader(options.availableBytes),
    host: fakeChildHost(
      (argv) => taskChild(scripts[argv[1] ?? ""] ?? {}),
      (request) => ["task", request.task],
    ),
    storage: options.storage,
    hostMode: options.hostMode,
  });
  return { registry, engine };
}

/** 一次性宿主的 waiter 会不会被叫醒：3 秒内不落定就算挂死父方。 */
async function raceHang<T>(promise: Promise<T>, ms = 3000): Promise<T | "HANG"> {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<"HANG">((resolve) => {
    timer = setTimeout(() => resolve("HANG"), ms);
  });
  try {
    return await Promise.race([promise, hang]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const tick = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function waitForStatus(
  registry: TaskRegistry,
  taskId: string,
  status: TaskStatus,
  timeoutMs = 3000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`等 ${taskId} 到 ${status} 超时`)), timeoutMs);
    const check = (): void => {
      if (registry.get(taskId)?.status === status) {
        clearTimeout(timer);
        resolve();
      }
    };
    registry.subscribe(check);
    check();
  });
}

/** 受理成功的派发一定带编号（长驻宿主返回 handle）。 */
function taskIdOf(outcome: { status: string; taskId?: string }): string {
  if (outcome.taskId === undefined) assert.fail(`应受理，实际 ${outcome.status}`);
  return outcome.taskId;
}

test("dependsOn：未知任务 id 拒单（不留记录）", async () => {
  const { registry, engine } = makeEngine();
  const out = await engine.dispatch({ task: "B", dependsOn: ["ghost-id"] });
  if (out.status !== "rejected") return assert.fail(`应拒单，实际 ${out.status}`);
  assert.match(out.errorMessage, /未知任务 id/);
  assert.equal(registry.list().length, 0, "拒单在铸编号前：一条记录都不许留");
});

test("dependsOn：B 在 A 结束前保持 queued，A 成功后自动起", async () => {
  const { registry, engine } = makeEngine({ scripts: { A: { delayMs: 120 } } });
  const a = taskIdOf(await engine.dispatch({ task: "A" }));
  await waitForStatus(registry, a, "running");
  const b = taskIdOf(await engine.dispatch({ task: "B", dependsOn: [a] }));

  await tick(40); // 给「提前起 B」足够的机会冒头
  assert.equal(registry.get(b)?.status, "queued", "依赖没落定，B 不许起");
  assert.equal(registry.get(a)?.status, "running");

  await waitForStatus(registry, b, "succeeded");
  const aDone = registry.get(a)!;
  const bDone = registry.get(b)!;
  assert.ok(
    (bDone.startedAt ?? 0) >= (aDone.finishedAt ?? 0),
    "B 必须等 A 落了终态才起（不是等下一次 5s 唤醒）",
  );
});

test("dependsOn：依赖 failed / canceled / lost ⇒ 本任务转 canceled 并写明 stopReason", async () => {
  for (const status of ["failed", "canceled", "lost"] as const) {
    const { registry, engine } = makeEngine();
    const depId = `dep-${status}`;
    // 直接在账上放一条已终态、没成功的依赖：三种终态一视同仁
    await registry.submit({ kind: "spawn", record: { id: depId, status, task: "dep" } });
    const b = taskIdOf(await engine.dispatch({ task: "B", dependsOn: [depId] }));
    await waitForStatus(registry, b, "canceled");
    const bDone = registry.get(b)!;
    assert.match(bDone.stopReason ?? "", new RegExp(depId), `${status}：stopReason 要点名依赖`);
    assert.match(bDone.stopReason ?? "", new RegExp(status), `${status}：stopReason 要写明终态`);
    assert.equal(bDone.startedAt, undefined, "没起来过就不许有 startedAt");
  }
});

test("dependsOn：队首被阻塞时后面的独立任务先起", async () => {
  const { registry, engine } = makeEngine({
    scripts: { A: { delayMs: 400 }, C: {} },
  });
  const a = taskIdOf(await engine.dispatch({ task: "A" }));
  await waitForStatus(registry, a, "running");
  const b = taskIdOf(await engine.dispatch({ task: "B", dependsOn: [a] }));
  const c = taskIdOf(await engine.dispatch({ task: "C" }));

  await waitForStatus(registry, c, "succeeded");
  assert.equal(registry.get(b)?.status, "queued", "B 排在 C 前面，但依赖没落定 ⇒ 不许挡 C");
  assert.equal(registry.get(a)?.status, "running");

  await waitForStatus(registry, b, "succeeded");
  const bDone = registry.get(b)!;
  const cDone = registry.get(c)!;
  assert.ok((cDone.startedAt ?? 0) <= (bDone.startedAt ?? 0), "C 必须先于 B 起");
});

test("dependsOn：恢复时依赖 id 未知 ⇒ 放行并记 note", async () => {
  const root = mkdtempSync(join(tmpdir(), "dispatch-depends-"));
  try {
    const storage = new Storage(root, root);
    const ghost: TaskRecord = { id: "q-ghost", status: "queued", task: "Q", dependsOn: ["ghost"] };
    const known: TaskRecord = {
      id: "q-known",
      status: "queued",
      task: "K",
      dependsOn: ["q-ghost"],
    };
    storage.persistRecord(ghost);
    storage.persistRecord(known);

    const { registry, engine } = makeEngine({ storage });
    await engine.ready;

    assert.equal(engine.skippedRecords, 0, "依赖字段不许把记录挡在结构闸外");
    const ghostRecord = registry.get("q-ghost");
    assert.ok(ghostRecord, "依赖 id 不在账上也要装进来（放行，不无限等）");
    assert.match(
      (ghostRecord.notes ?? []).join("|"),
      /dependsOn 未知 id 已放行：ghost/,
      "放行要留 note，不能悄悄放",
    );
    const knownRecord = registry.get("q-known");
    assert.ok(knownRecord);
    assert.doesNotMatch(
      (knownRecord.notes ?? []).join("|"),
      /未知 id/,
      "依赖在账上就不该记这条 note",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("seatsFree：只读，等于 min(座位上限, 此刻池子座位) − 已占用", async () => {
  const { registry, engine } = makeEngine({ scripts: { A: { delayMs: 120 } } });
  assert.equal(engine.seatsFree(), 5, "24 GiB 机器此刻 5 座，空闲时全在");

  const a = taskIdOf(await engine.dispatch({ task: "A" }));
  await waitForStatus(registry, a, "running");
  assert.equal(engine.seatsFree(), 4, "跑一个就少一个（claimed 算占用）");

  await waitForStatus(registry, a, "succeeded");
  await tick(20); // 终态事件先于 finally 还座，等它落定
  assert.equal(engine.seatsFree(), 5, "结束还座");

  // 池子比上限更紧：可用 3500 MiB ⇒ 2 座 ⇒ min(5, 2) 取小的那个
  const tight = makeEngine({ availableBytes: 3500 * MiB });
  assert.equal(tight.engine.seatsFree(), 2, "上限不是唯一约束，池子紧时按池子算");
});

test("dependsOn：一次性宿主——依赖已 failed ⇒ waiter 被叫醒，3 秒内返回 canceled（不挂死父方）", async () => {
  // 一次性宿主里 dispatch() 的 promise 就是终态 waiter：它不落定，父方就一直挂着。
  // 依赖已 failed 的排队任务走 #cancelBlockedNow —— 那条路必须把 waiter 叫醒。
  const { registry, engine } = makeEngine({ hostMode: "one-shot" });
  await registry.submit({
    kind: "spawn",
    record: { id: "dep-failed", status: "failed", task: "dep" },
  });

  const outcome = await raceHang(engine.dispatch({ task: "B", dependsOn: ["dep-failed"] }));
  if (outcome === "HANG")
    return assert.fail("依赖失败的排队任务没叫醒一次性宿主的 waiter：父方被挂死");
  assert.equal(outcome.status, "canceled", "依赖已失败 ⇒ 本任务转 canceled");
  assert.match(outcome.errorMessage ?? "", /dep-failed/, "取消理由要点名依赖");
  const record = registry.get(outcome.taskId);
  assert.equal(record?.status, "canceled");
  assert.equal(record?.startedAt, undefined, "没起来过就不许有 startedAt");
});
