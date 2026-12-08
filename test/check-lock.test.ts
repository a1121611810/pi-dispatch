import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 并发锁：判定是纯函数（decideExisting / formatBusy / formatStale / encode-decode），
// 拿锁是 O_EXCL + 信号处理。夹具不跑整套破坏点：子进程脚本只 import 锁模块、拿锁、待命。
//
// 等价变异（mutator 杀不掉，也不该杀）：
//   `isAlive` 的 EPERM 分支 —— 本机跑不出「进程存在但 kill(pid, 0) 报权限错」的状态 ⇒ 等价。
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  acquire,
  decideExisting,
  decodeLock,
  encodeLock,
  formatBusy,
  formatStale,
  lockPath,
} from "../scripts/check-lock.ts";

const LOCK_MODULE = fileURLToPath(new URL("../scripts/check-lock.ts", import.meta.url));

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "dispatch-lock-"));
}

/** 子进程：拿锁后把路径写到 stdout，收到 SIGTERM 才退出（信号钩子必须释放锁）。 */
const HOLDER_SCRIPT = `
import { acquire } from ${JSON.stringify(LOCK_MODULE)};
const handle = acquire(process.argv[2]);
console.log(handle.path);
setInterval(() => {}, 1000);
`;

/** 第二个进程：拿锁，要么立刻失败（活锁），要么接管（陈旧锁）后马上释放。 */
const CONTENDER_SCRIPT = `
import { acquire } from ${JSON.stringify(LOCK_MODULE)};
const handle = acquire(process.argv[2]);
console.log("acquired:" + handle.path);
handle.release();
`;

/** 子进程：拿锁后抛未捕获异常（exit 钩子必须释放锁）。 */
const CRASH_SCRIPT = `
import { acquire } from ${JSON.stringify(LOCK_MODULE)};
acquire(process.argv[2]);
throw new Error("probe-boom");
`;

function scriptFile(root: string, name: string, script: string): string {
  const file = join(root, name);
  writeFileSync(file, script, "utf8");
  return file;
}

function runScript(script: string, root: string, extra: string[] = []) {
  const file = scriptFile(root, `probe-${Math.random().toString(36).slice(2)}.ts`, script);
  const result = spawnSync(process.execPath, [file, root, ...extra], {
    encoding: "utf8",
    timeout: 15_000,
  });
  rmSync(file, { force: true });
  return result;
}

/** 起一个长期持锁的子进程：stdout 拿到锁路径才算拿锁成功。 */
function startHolder(root: string): Promise<{ child: ReturnType<typeof spawn>; path: string }> {
  const file = scriptFile(root, "holder.ts", HOLDER_SCRIPT);
  const child = spawn(process.execPath, [file, root], { stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("持锁子进程没输出锁路径")), 10_000);
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("\n")) {
        clearTimeout(timer);
        resolve({ child, path: out.trim().split("\n")[0] ?? "" });
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** 收掉子进程并等它退出：否则 stdout 管道会吊着测试进程的事件循环。 */
async function stopHolder(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill(signal);
  await exited;
}

test("并发锁：锁内容能编码解码，坏内容按无主处理", () => {
  const info = { pid: 4242, host: "probe-host", startedAt: 1_700_000_000_000 };
  assert.deepEqual(decodeLock(encodeLock(info)), info);
  assert.equal(decodeLock("{"), null);
  assert.equal(decodeLock('{"pid":0,"host":"h","startedAt":1}'), null);
  assert.equal(decodeLock('{"pid":1,"host":1,"startedAt":1}'), null);
});

test("并发锁：活进程立刻拒绝，死进程的锁判陈旧可接管", () => {
  const text = encodeLock({ pid: process.pid, host: "probe-host", startedAt: 1 });
  const busy = decideExisting(text);
  assert.equal(busy.kind, "busy");
  assert.match(
    formatBusy(busy as Extract<typeof busy, { kind: "busy" }>),
    /正在跑（pid \d+，开始时间/,
  );

  const stale = decideExisting(encodeLock({ pid: 99_999_999, host: "probe-host", startedAt: 2 }));
  assert.equal(stale.kind, "stale");
  assert.match(
    formatStale(stale as Extract<typeof stale, { kind: "stale" }>),
    /接管了上一个异常退出的锁/,
  );

  const broken = decideExisting("not-json");
  assert.equal(broken.kind, "stale");
});

test("并发锁：第二个进程被拒绝，不等待、不抢锁", async () => {
  const root = tempRoot();
  let holder: Awaited<ReturnType<typeof startHolder>> | undefined;
  try {
    holder = await startHolder(root);
    const path = holder.path;
    assert.equal(existsSync(path), true);
    assert.equal(decodeLock(readFileSync(path, "utf8"))?.pid, holder.child.pid);

    const contender = runScript(CONTENDER_SCRIPT, root);
    assert.notEqual(contender.status, 0, "第二个实例必须立刻失败");
    assert.match(contender.stderr, /另一个 check:breakpoints 正在跑（pid \d+，开始时间/);
    assert.doesNotMatch(contender.stdout, /acquired:/);
    assert.equal(decodeLock(readFileSync(path, "utf8"))?.pid, holder.child.pid, "活锁不许被抢");
  } finally {
    if (holder) await stopHolder(holder.child, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("并发锁：陈旧锁被接管，日志说清接管了异常退出的锁", () => {
  const root = tempRoot();
  writeFileSync(
    lockPath(root),
    encodeLock({ pid: 99_999_999, host: "dead-host", startedAt: 1 }),
    "utf8",
  );
  const result = runScript(CONTENDER_SCRIPT, root);
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /接管了上一个异常退出的锁/);
    assert.match(result.stdout, /acquired:/);
    assert.equal(existsSync(lockPath(root)), false, "接管后正常释放");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("并发锁：正常结束后锁消失；SIGTERM 也释放", async () => {
  const root = tempRoot();
  let holder: Awaited<ReturnType<typeof startHolder>> | undefined;
  try {
    const handle = acquire(root);
    assert.equal(existsSync(handle.path), true);
    assert.equal(decodeLock(readFileSync(handle.path, "utf8"))?.pid, process.pid);
    handle.release();
    assert.equal(existsSync(handle.path), false, "正常结束锁必须消失");
    handle.release(); // 重复释放不许误删别人的锁
    assert.equal(existsSync(handle.path), false);

    holder = await startHolder(root);
    assert.equal(existsSync(lockPath(root)), true);
    await stopHolder(holder.child, "SIGTERM");
    assert.equal(existsSync(lockPath(root)), false, "SIGTERM 必须释放锁");

    const held = acquire(root);
    writeFileSync(
      held.path,
      encodeLock({ pid: process.pid, host: "other-host", startedAt: 1 }),
      "utf8",
    );
    held.release();
    assert.equal(existsSync(held.path), true, "不是自己的锁不许删");
  } finally {
    if (holder) await stopHolder(holder.child, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("并发锁：未捕获异常也释放锁", () => {
  const root = tempRoot();
  try {
    const result = runScript(CRASH_SCRIPT, root);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /probe-boom/);
    assert.equal(existsSync(lockPath(root)), false, "未捕获异常退出后锁必须消失");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
