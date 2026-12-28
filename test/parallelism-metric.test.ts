// U5：并发引导与座位提示的可观测输出。
// 座位提示取的就是 engine.seatsFree()（适配层原样喂给 seatHint），这里用受控机器
// 读数造真引擎，断言提示值 = 引擎读数；countParallelism 是写进 dispatch:turn 的判据本身。
// turn_end 钩子落 dispatch:turn 用假 pi 的 appendEntry 直接看 payload 形状。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { TaskEngine } from "../src/core/engine.ts";
import type { MachineReader, MachineSpec } from "../src/core/pool.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { countParallelism, seatHint, type TurnDispatchFact } from "../src/dispatch-guidance.ts";
import entry from "../src/index.ts";
import { fakeChildHost } from "./helpers/child-host.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/** 受控机器：24 GiB / 10 核；可用字节决定此刻池子座位。 */
function machineReader(availableBytes: number): MachineReader {
  const spec: MachineSpec = { totalBytes: 24 * GiB, cpus: 10 };
  return { readSpec: () => spec, readAvailable: () => availableBytes };
}

function makeEngine(availableBytes: number): TaskEngine {
  return new TaskEngine({
    registry: new TaskRegistry(),
    machineReader: machineReader(availableBytes),
    host: fakeChildHost(() => ({
      pid: 1000,
      onOutput: () => {},
      onExit: () => {},
      kill: () => {},
    })),
    hostMode: "long-lived",
  });
}

test("独立任务：座位 >=2 时给出并行提示，提示值就是空座数", () => {
  const hint = seatHint(4);
  assert.ok(hint, "空座 4 必须给提示");
  assert.equal(hint.seatsFree, 4);
  assert.match(hint.hint, /并行/);
  assert.match(hint.hint, /dependsOn/);
});

test("座位紧张：不提示；提示值始终反映 engine.seatsFree()", () => {
  // 5369 MiB 可用 ⇒ 池子 5369-2457=2912 MiB ÷ 512 MiB = 5 座（与 engine.test.ts 同口径）。
  const roomy = makeEngine(5369 * MiB);
  const roomyFree = roomy.seatsFree();
  assert.equal(roomyFree, 5);
  assert.deepEqual(seatHint(roomyFree), {
    seatsFree: 5,
    hint: "当前还有 5 个空座，互不依赖的活可以一次多派几条并行跑（有依赖的用 dependsOn 排队）。",
  });

  // 座位被占满或为负 ⇒ 不提示，更不谎报 0 之外的数。
  for (const tight of [1, 0, -2]) assert.equal(seatHint(tight), undefined);

  // 机器变挤：可用 3000 MiB ⇒ 池子 3000-2457=543 MiB ÷ 512 = 1 座 ⇒ 紧张，无提示。
  const tightEngine = makeEngine(3000 * MiB);
  const tightFree = tightEngine.seatsFree();
  assert.equal(tightFree, 1);
  assert.equal(seatHint(tightFree), undefined, "1 座不提示");
});

test("countParallelism：空座单派无依赖 = soloWhileIdle 1；多派 = 0", () => {
  const solo: TurnDispatchFact = {
    seatsFree: 3,
    dependsOn: undefined,
    isolation: undefined,
    readOnly: undefined,
    othersActive: 0,
  };
  assert.deepEqual(countParallelism([solo]), {
    dispatches: 1,
    soloWhileIdle: 1,
    riskyParallel: 0,
    seatsFreeMin: 3,
  });
  assert.equal(
    countParallelism([solo, { ...solo, seatsFree: 2 }]).soloWhileIdle,
    0,
    "一次派两条不算空座单派",
  );
  // 有依赖、别的任务在跑、座位紧张都不算无声串行。
  assert.equal(countParallelism([{ ...solo, dependsOn: ["A"] }]).soloWhileIdle, 0);
  assert.equal(countParallelism([{ ...solo, othersActive: 1 }]).soloWhileIdle, 0);
  assert.equal(countParallelism([{ ...solo, seatsFree: 1 }]).soloWhileIdle, 0);
});

test("countParallelism：并行写无隔离 = riskyParallel 1，seatsFreeMin 取最小", () => {
  const fact: TurnDispatchFact = {
    seatsFree: 5,
    dependsOn: undefined,
    isolation: undefined,
    readOnly: undefined,
    othersActive: 1,
  };
  assert.equal(countParallelism([fact, fact]).riskyParallel, 1);
  assert.equal(
    countParallelism([
      { ...fact, isolation: "worktree" },
      { ...fact, readOnly: "strict" },
    ]).riskyParallel,
    0,
    "两条各自隔离/只读就不算冒险",
  );
  assert.equal(
    countParallelism([
      { ...fact, seatsFree: 4 },
      { ...fact, seatsFree: 2 },
    ]).seatsFreeMin,
    2,
  );
});

/** 假 pi：带 appendEntry，能驱动 turn_end 钩子；其余只记 handler。 */
function fakePi() {
  const handlers = new Map<string, Set<(...args: unknown[]) => unknown>>();
  const entries: Array<{ customType: string; data: unknown }> = [];
  const tools = new Map<string, { execute?: (id: string, args: unknown) => Promise<unknown> }>();
  const pi = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
      return () => set.delete(handler);
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ customType, data });
    },
    registerTool(def: { name: string; execute?: (id: string, args: unknown) => Promise<unknown> }) {
      tools.set(def.name, def);
    },
    registerCommand() {},
    registerMarkdownTransformer() {},
    registerEntryRenderer() {},
    sendMessage() {},
    sendUserMessage() {},
  };
  return { pi, handlers, entries, tools };
}

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

test("CLI：`--format pi-session` 走 normalize-pi-session 入口，能读出并发读数", () => {
  const fixture = join(projectRoot, "test/fixtures/session-audit/pi-session-receipts.jsonl");
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "src/bin/session-audit.ts",
      fixture,
      "--format",
      "pi-session",
      "--json",
    ],
    { cwd: projectRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(child.status, 0, `CLI 应识别 pi-session，实际退 ${child.status}：${child.stderr}`);
  const result = JSON.parse(child.stdout) as {
    deliverable: string;
    receipts: { commands: Array<{ command: string; exitCode?: number }> };
  };
  assert.equal(result.deliverable, "verified");
  assert.ok(
    result.receipts.commands.some(
      (command) => command.command === "node --test" && command.exitCode === 0,
    ),
    "dispatch:turn 里的收据命令应归一化进结果",
  );
});

test("turn_end 写 dispatch:turn：收据三态正确、unknown 不写 0", async () => {
  const home = mkdtempSync(join(tmpdir(), "pd-parallel-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const { pi, handlers, entries } = fakePi();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    entry(pi as any);
    await [...(handlers.get("session_start") ?? [])][0]!(undefined, {
      mode: "rpc",
      cwd: home,
      model: undefined,
    });

    const start = [...(handlers.get("tool_execution_start") ?? [])][0]!;
    const end = [...(handlers.get("tool_execution_end") ?? [])][0]!;
    const turn = [...(handlers.get("turn_end") ?? [])][0]!;

    start({ toolCallId: "c1", toolName: "bash", args: { command: "pnpm test" } });
    end({
      toolCallId: "c1",
      toolName: "bash",
      result: { structuredContent: { exit_code: 0 } },
      isError: false,
    });
    // timeout/abort：没有 structuredContent ⇒ exitCode 缺失，不许写 0。
    start({ toolCallId: "c2", toolName: "bash", args: { command: "sleep 999" } });
    end({ toolCallId: "c2", toolName: "bash", result: undefined, isError: true });
    start({ toolCallId: "c3", toolName: "write", args: { path: "src/a.ts" } });
    end({ toolCallId: "c3", toolName: "write", result: { details: {} }, isError: false });

    turn({});

    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.customType, "dispatch:turn");
    const data = entries[0]!.data as {
      receipts: { paths: string[]; commands: Array<{ command: string; exitCode?: number }> };
      parallelism: unknown;
    };
    assert.deepEqual(data.receipts.paths, [join(home, "src/a.ts")]);
    assert.deepEqual(data.receipts.commands, [
      { command: "pnpm test", exitCode: 0 },
      { command: "sleep 999" },
    ]);
    assert.deepEqual(data.parallelism, {
      dispatches: 0,
      soloWhileIdle: 0,
      riskyParallel: 0,
      // 本回合没有派发 ⇒ 没有座位读数（undefined，不是 0——0 是「读到了，没座位」）。
      seatsFreeMin: undefined,
    });
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});

// #12：一次性宿主没有座位读数（记 undefined，不是 0）。
// 一次性宿主（print/json）结构上不可能并行 ⇒ 座位读数不存在；记一个数（哪怕是 0）
// 会把「没座位」与「没有座位」混成一件。
//
// 派发用空任务正文 ⇒ 安检拒单（不起子代理，纯本地），但读数照样要记进本回合。
async function seatReadoutOf(
  mode: string,
): Promise<{ dispatches: number; seatsFreeMin: number | undefined }> {
  const home = mkdtempSync(join(tmpdir(), "pd-seat-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const { pi, handlers, entries, tools } = fakePi();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    entry(pi as any);
    await [...(handlers.get("session_start") ?? [])][0]!(undefined, {
      mode,
      cwd: home,
      model: undefined,
    });
    const dispatchTask = tools.get("dispatch_task") as {
      execute: (id: string, args: unknown) => Promise<unknown>;
    };
    await dispatchTask.execute("t1", { taskDescription: "" });
    [...(handlers.get("turn_end") ?? [])][0]!({});

    assert.equal(entries.length, 1);
    const data = entries[0]!.data as {
      parallelism: { dispatches: number; seatsFreeMin: number | undefined };
    };
    return data.parallelism;
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
}

test("#12：一次性宿主没有座位读数 ⇒ seatsFreeMin 是 undefined（不是 0）", async () => {
  const oneShot = await seatReadoutOf("print");
  assert.equal(oneShot.dispatches, 1, "派发过一次（拒单也算派发）");
  assert.equal(oneShot.seatsFreeMin, undefined, "一次性宿主：没有读数（不是 0）");

  const longLived = await seatReadoutOf("rpc");
  assert.equal(longLived.dispatches, 1);
  assert.equal(typeof longLived.seatsFreeMin, "number", "长驻宿主有座位可读 ⇒ 有读数");
});
