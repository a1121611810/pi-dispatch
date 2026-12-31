import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  parseProcessTable,
  planDescendantKill,
  signalDescendantTree,
  terminateExternalTree,
  type ProcessRow,
} from "../src/core/process-tree.ts";

test("planDescendantKill：PPID 跨 session 抓后代、先叶后根、跳过自身 pid/pgid 与 pid<=0", () => {
  const rows: ProcessRow[] = [
    { pid: 100, ppid: 1, pgid: 100 },
    { pid: 101, ppid: 100, pgid: 5000 }, // 新 session 的 bash
    { pid: 102, ppid: 101, pgid: 5000 }, // 孙进程
    { pid: 103, ppid: 100, pgid: 888 }, // 与父方同 pgid，跳过
    { pid: 104, ppid: 102, pgid: 5000 },
    { pid: 200, ppid: 1, pgid: 200 }, // 无关进程
    { pid: 0, ppid: 100, pgid: 1 },
    { pid: -5, ppid: 100, pgid: 1 },
  ];
  const order = planDescendantKill(rows, 100, 999, 888);
  assert.deepEqual(order, [104, 102, 101, 100]);
  assert.equal(planDescendantKill(rows, -1, 999).length, 0);
  assert.equal(planDescendantKill(rows, 999, 999).includes(999), false);
});

test("parseProcessTable：跳表头、坏行、非整数与负 pid，支持无表头 ps 输出", () => {
  const rows = parseProcessTable(
    "PID PPID PGID\n  1 0 1\n  20 1 30\nbad row\nx y z\n-2 1 3\n  21 20 30 extra\n",
  );
  assert.deepEqual(rows, [
    { pid: 1, ppid: 0, pgid: 1 },
    { pid: 20, ppid: 1, pgid: 30 },
    { pid: 21, ppid: 20, pgid: 30 },
  ]);
});

test("signalDescendantTree：可注入 IO 记录先叶后根信号且不碰自身 pid", async () => {
  const signals: string[] = [];
  const sent = await signalDescendantTree(50, "SIGTERM", {
    readTable: () => Promise.resolve("50 1 50\n51 50 50\n52 51 52\n53 50 999\n"),
    kill: (pid, sig) => signals.push(`${pid}:${sig}`),
    selfPid: 999,
    selfPgid: 999,
  });
  assert.deepEqual(sent, [52, 51, 50]);
  assert.deepEqual(signals, ["52:SIGTERM", "51:SIGTERM", "50:SIGTERM"]);
  // 读 ps 失败不抛
  const failed = await signalDescendantTree(50, "SIGKILL", {
    readTable: async () => {
      await Promise.resolve();
      throw new Error("ps missing");
    },
    kill: () => {
      throw new Error("must not kill");
    },
  });
  assert.deepEqual(failed, []);
});

test("真实跨 session 孙进程整树清理：terminateExternalTree 后根与 detached sleep 均消失", async () => {
  // 用 node 起一个 detached sleep 孙进程（跨 pgid/session），模拟 Freehand bash start_new_session
  const script = [
    'const { spawn } = require("node:child_process");',
    'const g = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });',
    "console.log(g.pid);",
    "g.unref();",
    "setTimeout(() => {}, 30000);",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  const grandPid = await new Promise<number>((resolvePromise, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("timeout waiting grandchild pid")), 5000);
    child.stdout!.on("data", (chunk) => {
      out += String(chunk);
      const n = Number(out.trim());
      if (Number.isInteger(n) && n > 0 && out.includes("\n")) {
        clearTimeout(timer);
        resolvePromise(n);
      }
    });
  });
  const rootPid = child.pid!;
  try {
    await terminateExternalTree(rootPid, { termGraceMs: 150 });
    // 轮询最多 2s 等内核回收
    const deadline = Date.now() + 2000;
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    while ((alive(rootPid) || alive(grandPid)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(alive(rootPid), false, "根进程已退出");
    assert.equal(alive(grandPid), false, "跨 session 孙进程无残留");
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      // 已死
    }
    try {
      process.kill(grandPid, "SIGKILL");
    } catch {
      // 已死
    }
  }
});

test("terminateExternalTree 固定名单：根在宽限内死掉、子进程 reparent 仍从固定名单 SIGKILL，护自身 pid/pgid", async () => {
  const calls: Array<{ phase: string; pid: number; sig: string }> = [];
  let phase = "term";
  const tableAtTerm = "50 1 50\n51 50 500\n52 51 500\n53 50 888\n99 1 999\n";
  const tableAfter = "51 1 500\n52 1 500\n98 1 500\n53 1 888\n"; // 50 已死；51/52 reparent 到 1
  let phaseIdx = 0;
  await terminateExternalTree(50, {
    readTable: () => {
      phaseIdx += 1;
      return Promise.resolve(phaseIdx === 1 ? tableAtTerm : tableAfter);
    },
    kill: (pid, sig) => calls.push({ phase, pid, sig: String(sig) }),
    sleep: () => {
      phase = "kill";
      return Promise.resolve();
    },
    selfPid: 999,
    selfPgid: 888,
  });
  const termPids = calls.filter((c) => c.sig === "SIGTERM").map((c) => c.pid);
  const killPids = calls.filter((c) => c.sig === "SIGKILL").map((c) => c.pid);
  assert.deepEqual(termPids, [52, 51, 50], "初始名单先叶后根且排除自身 pgid=888 的 53");
  assert.deepEqual(killPids, [52, 51], "根死后 51/52 仍按固定名单杀；新进程 98 与同组 53 不碰");
  assert.ok(calls.every((c) => c.pid > 0 && c.pid !== 999));

  // 预先固定 fixedTargets：读表时根已死（PPID 链断），仍按外部传入固定名单清
  const sent: Array<[number, string]> = [];
  await terminateExternalTree(50, {
    fixedTargets: [52, 51, 50],
    readTable: () => Promise.resolve("51 1 500\n52 1 500\n"),
    kill: (pid, sig) => sent.push([pid, String(sig)]),
    sleep: () => Promise.resolve(),
    selfPid: 999,
    selfPgid: 888,
  });
  assert.deepEqual(
    sent.filter(([, s]) => s === "SIGKILL").map(([p]) => p),
    [52, 51],
  );
});

test("survivingTreeTargets：纯函数只筛固定名单幸存者且护自身 pid/pgid", async () => {
  const { survivingTreeTargets } = await import("../src/core/process-tree.ts");
  const rows = [
    { pid: 52, ppid: 1, pgid: 500 },
    { pid: 53, ppid: 1, pgid: 888 },
    { pid: 60, ppid: 1, pgid: 500 },
  ];
  assert.deepEqual(survivingTreeTargets(rows, [52, 51, 53, 999], 999, 888, 50), [52]);
});

test("parseProcessTable 严格整数与 pid=0 边界、planDescendantKill rootPid/selfPgid/pgid 边界", () => {
  const parsed = parseProcessTable(
    "0 1 2\n1 0 1\n1.5 2 3\n3 1.5 4\n4 5 1.2\nabc 1 2\n5 x 2\n6 1 x\n7 3 4 extra stuff\n",
  );
  assert.deepEqual(parsed, [
    { pid: 1, ppid: 0, pgid: 1 },
    { pid: 7, ppid: 3, pgid: 4 },
  ]);

  assert.deepEqual(planDescendantKill([], 0, 999, 0), []);
  assert.deepEqual(planDescendantKill([{ pid: 2, ppid: 1, pgid: 2 }], 1, 999, 0), [2, 1]);
  assert.deepEqual(planDescendantKill([{ pid: 1, ppid: 50, pgid: 5 }], 0, 999, 0), []);

  // 默认 selfPgid=0（不传第 4 参）时 pgid=1 子进程不被保护
  assert.deepEqual(planDescendantKill([{ pid: 2, ppid: 50, pgid: 1 }], 50, 999), [2, 50]);
  // selfPgid=1 时 pgid=1 子进程被保护，但 rootPid 自身若 pgid=selfPgid 仍保留
  assert.deepEqual(planDescendantKill([{ pid: 2, ppid: 50, pgid: 1 }], 50, 999, 1), [50]);
  assert.deepEqual(planDescendantKill([], 50, 999, 1), [50]);
  assert.deepEqual(planDescendantKill([], 50, 50, 1), []);
  // selfPgid=0 时 pgid=0 的子进程不被保护（selfPgid > 0 守卫）
  assert.deepEqual(planDescendantKill([{ pid: 7, ppid: 50, pgid: 0 }], 50, 999, 0), [7, 50]);
  // byParent 直接传入 pid<=0 行也跳过；同父多子都保留
  const direct = [
    { pid: 1, ppid: 50, pgid: 5 },
    { pid: 0, ppid: 50, pgid: 5 },
    { pid: -2, ppid: 50, pgid: 5 },
    { pid: 11, ppid: 50, pgid: 5 },
    { pid: 12, ppid: 50, pgid: 5 },
  ];
  assert.deepEqual(planDescendantKill(direct, 50, 999, 0), [1, 11, 12, 50]);
  // 环（child.ppid 指回祖先）不死循环且不重复访问
  const cyclic = [
    { pid: 60, ppid: 50, pgid: 60 },
    { pid: 50, ppid: 60, pgid: 50 },
  ];
  assert.deepEqual(planDescendantKill(cyclic, 50, 999, 0), [60, 50]);
});

test("survivingTreeTargets 全条件边界：pid 0/1/负、重复、自身 pid、自身 pgid 0/1、rootPid 例外、不在表内", async () => {
  const { survivingTreeTargets } = await import("../src/core/process-tree.ts");
  const rows = [
    { pid: 0, ppid: 1, pgid: 0 },
    { pid: 1, ppid: 1, pgid: 500 },
    { pid: 52, ppid: 1, pgid: 888 },
    { pid: 53, ppid: 1, pgid: 1 },
    { pid: 54, ppid: 1, pgid: 0 },
    { pid: 999, ppid: 1, pgid: 500 },
  ];
  // pid=0 排除、pid=1 在 selfPgid=0 下保留；重复 pid 去重；不在表内 777 跳过；自身 999 跳过
  assert.deepEqual(
    survivingTreeTargets(rows, [0, 1, 1, 777, 999, 52, 52, 54], 999, 0, 50),
    [1, 52, 54],
  );
  // selfPgid=1 时非根 pgid=1 的 53 被排除，pgid=888 的 52 保留
  assert.deepEqual(survivingTreeTargets(rows, [53, 52], 999, 1, 50), [52]);
  // selfPgid=888 时非根 52 排除，但若 52 恰为 rootPid 则不排除
  assert.deepEqual(survivingTreeTargets(rows, [52], 999, 888, 52), [52]);
  assert.deepEqual(survivingTreeTargets(rows, [52], 999, 888, 50), []);
});

function withGetpgid<T>(
  stub: ((pid: number) => number) | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const p = process as unknown as { getpgid?: (pid: number) => number };
  const saved = p.getpgid;
  if (stub) p.getpgid = stub;
  else delete p.getpgid;
  return fn().finally(() => {
    if (saved) p.getpgid = saved;
    else delete p.getpgid;
  });
}

test("ownIds 默认 selfPgid/selfPid 解析与 getpgid 缺省/异常/返回值边界（经 signalDescendantTree 观测）", async () => {
  const table = "50 1 50\n51 50 777\n52 50 1\n53 50 0\n";
  const readTable = () => Promise.resolve(table);

  // deps.selfPgid 显式提供时不调用 getpgid
  let calls = 0;
  await withGetpgid(
    () => {
      calls += 1;
      return 1;
    },
    async () => {
      const sent = await signalDescendantTree(50, "SIGTERM", {
        readTable,
        kill: () => undefined,
        selfPid: 999,
        selfPgid: 777,
      });
      assert.deepEqual(sent, [52, 53, 50]); // 51 的 pgid=777 被保护
    },
  );
  assert.equal(calls, 0);

  // getpgid 返回 777 → 保护 pgid 777 的 51；返回 0 → selfPgid 0 不保护 pgid 0 的 53
  await withGetpgid(
    () => 777,
    async () => {
      assert.deepEqual(
        await signalDescendantTree(50, "SIGTERM", {
          readTable,
          kill: () => undefined,
          selfPid: 999,
        }),
        [52, 53, 50],
      );
    },
  );
  await withGetpgid(
    () => 0,
    async () => {
      assert.deepEqual(
        await signalDescendantTree(50, "SIGTERM", {
          readTable,
          kill: () => undefined,
          selfPid: 999,
        }),
        [51, 52, 53, 50],
      );
    },
  );
  // getpgid 抛错 → catch selfPgid=0（pgid=1 的 52 不被误保护）
  await withGetpgid(
    () => {
      throw new Error("getpgid EPERM");
    },
    async () => {
      assert.deepEqual(
        await signalDescendantTree(50, "SIGTERM", {
          readTable,
          kill: () => undefined,
          selfPid: 999,
        }),
        [51, 52, 53, 50],
      );
    },
  );
  // getpgid 不存在 → selfPgid=0
  await withGetpgid(undefined, async () => {
    assert.deepEqual(
      await signalDescendantTree(50, "SIGTERM", { readTable, kill: () => undefined, selfPid: 999 }),
      [51, 52, 53, 50],
    );
  });
  // selfPid 传 0 时保持 0（不回落 process.pid）→ 子表中出现 process.pid 也不被当自身保护
  await withGetpgid(
    () => 888,
    async () => {
      const sent = await signalDescendantTree(50, "SIGTERM", {
        readTable: () => Promise.resolve(`50 1 50\n${process.pid} 50 12345\n`),
        kill: () => undefined,
        selfPid: 0,
        selfPgid: 888,
      });
      assert.deepEqual(sent, [process.pid, 50]);
    },
  );
});

test("captureProcessTreeTargets 回退与默认 readTable；signalDescendantTree/terminateExternalTree 默认 IO 与名单边界", async () => {
  const { captureProcessTreeTargets } = await import("../src/core/process-tree.ts");
  const rejectTable = () => Promise.reject(new Error("ps down"));
  assert.deepEqual(
    await captureProcessTreeTargets(50, { readTable: rejectTable, selfPid: 999, selfPgid: 1 }),
    [50],
  );
  assert.deepEqual(
    await captureProcessTreeTargets(1, { readTable: rejectTable, selfPid: 999, selfPgid: 1 }),
    [1],
  );
  assert.deepEqual(
    await captureProcessTreeTargets(0, { readTable: rejectTable, selfPid: 999, selfPgid: 1 }),
    [],
  );
  assert.deepEqual(
    await captureProcessTreeTargets(-2, { readTable: rejectTable, selfPid: 999 }),
    [],
  );
  assert.deepEqual(
    await captureProcessTreeTargets(50, { readTable: rejectTable, selfPid: 50, selfPgid: 1 }),
    [],
  );
  // 不传 readTable 走真实 ps defaultReadTable：解析当前进程表且不抛错
  const realTargets = await captureProcessTreeTargets(process.pid, { selfPid: 0, selfPgid: 1 });
  assert.ok(Array.isArray(realTargets));

  // signalDescendantTree 不传 kill 走 defaultKill（对不存在的 pid 99999999 ESRCH 被吞）；同时 kill spy 不被忽略
  const nonexistent = 99999999;
  const viaDefaultKill = await signalDescendantTree(nonexistent, "SIGTERM", {
    readTable: () => Promise.resolve(`${nonexistent} 1 ${nonexistent}\n`),
    selfPid: 999,
    selfPgid: 1,
  });
  assert.deepEqual(viaDefaultKill, [nonexistent]);

  // terminateExternalTree 省略 sleep（termGraceMs=1 真实等待）与 readTable 第二次抛错 → 不发 SIGKILL
  const sigs: string[] = [];
  let phase = 0;
  await terminateExternalTree(50, {
    fixedTargets: [0, 1, -5, 50, 999],
    readTable: () => {
      phase += 1;
      return Promise.reject(new Error("ps gone after term"));
    },
    kill: (pid, sig) => sigs.push(`${pid}:${sig}`),
    selfPid: 999,
    selfPgid: 777,
    termGraceMs: 1,
  });
  // pid<=0 与 selfPid=999 不发 SIGTERM；pid=1 也照发（pid>0）；root 死后读表失败不杀
  assert.deepEqual(sigs, ["1:SIGTERM", "50:SIGTERM"]);

  // 省略 sleep 与 termGraceMs（默认 2000）太久——改传 termGraceMs:0 + 省略 sleep 走 defaultSleep(0)
  const t0 = Date.now();
  await terminateExternalTree(50, {
    fixedTargets: [50],
    readTable: () => Promise.resolve("50 1 50\n"),
    kill: () => undefined,
    selfPid: 999,
    selfPgid: 1,
    termGraceMs: 0,
  });
  assert.ok(Date.now() - t0 < 1500);
});

test("terminateExternalTree 默认宽限 sleep 在无其它句柄子进程中不被事件循环提前排空", () => {
  const modPath = fileURLToPath(new URL("../src/core/process-tree.ts", import.meta.url));
  const script = [
    `import { terminateExternalTree } from ${JSON.stringify(modPath)};`,
    'await terminateExternalTree(999999, { termGraceMs: 40, fixedTargets: [], readTable: () => Promise.resolve(""), kill: () => {} });',
    'console.log("PROBE_DONE");',
  ].join("\n");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(
    r.status,
    0,
    `子进程应正常退出完成宽限，实际 status=${r.status} signal=${r.signal} stderr=${r.stderr.slice(-200)}`,
  );
  assert.ok(r.stdout.includes("PROBE_DONE"), `子进程应执行到宽限结束，stdout=${r.stdout}`);
});
