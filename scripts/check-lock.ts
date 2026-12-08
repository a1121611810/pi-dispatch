// check:breakpoints 的并发锁：破坏点跑器会临时改写源码再复原，两个实例并行会互相
// 读到对方改到一半的源码（实测锚点「出现 0 次」），所以必须同一时刻只有一个实例。
//
// 口径与 scripts/verdicts.ts / scripts/docs-facts.ts 同源：判定是纯函数，不碰 I/O，
// 自带夹具用例（test/check-lock.test.ts），也进破坏点表。这里只把「状态怎么判」和
// 「怎么拿锁」分开：纯函数负责判，acquire 负责原子创建与信号注册。

import { randomUUID } from "node:crypto";
import { closeSync, linkSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

/** 锁目录：放系统临时目录，不进仓库（也不会被 git/隐私扫描看到）。 */
export const LOCK_NAME = "pi-dispatch-breakpoints.lock";

export function lockPath(root: string): string {
  return join(root, LOCK_NAME);
}

/** 写进锁文件的内容：谁、哪台机器、什么时候开始。 */
export type LockInfo = { pid: number; host: string; startedAt: number };

export function encodeLock(info: LockInfo): string {
  return `${JSON.stringify(info)}\n`;
}

/** 坏文件（人删了一半、旧版本格式）按无主处理：不当活锁，也不静默忽略。 */
export function decodeLock(text: string): LockInfo | null {
  try {
    const value = JSON.parse(text) as Partial<LockInfo>;
    if (
      !Number.isInteger(value.pid) ||
      (value.pid as number) <= 0 ||
      typeof value.host !== "string" ||
      typeof value.startedAt !== "number" ||
      !Number.isFinite(value.startedAt)
    ) {
      return null;
    }
    return { pid: value.pid as number, host: value.host, startedAt: value.startedAt };
  } catch {
    return null;
  }
}

/** 进程还活着吗。ESRCH=没这个进程，EPERM=有但不属于我们（仍算活着，不许抢）。 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type LockDecision =
  | { kind: "busy"; info: LockInfo | null; text: string }
  | { kind: "stale"; info: LockInfo | null; text: string };

/**
 * 既有锁怎么处理：活着 ⇒ busy（立刻失败，不等待）；死了 ⇒ stale（接管并说清）。
 * 文件读不出来当作无人持有：link 的 EEXIST 已经保证此刻没有活锁，坏文件只是残留。
 */
export function decideExisting(text: string): LockDecision {
  const info = decodeLock(text);
  if (info === null || !isAlive(info.pid)) return { kind: "stale", info, text };
  return { kind: "busy", info, text };
}

export function formatBusy(decision: Extract<LockDecision, { kind: "busy" }>): string {
  const info = decision.info;
  if (info === null)
    return `另一个 check:breakpoints 正在跑（锁文件内容看不懂：${decision.text.trim()}）`;
  return `另一个 check:breakpoints 正在跑（pid ${info.pid}，开始时间 ${new Date(info.startedAt).toISOString()}）`;
}

export function formatStale(decision: Extract<LockDecision, { kind: "stale" }>): string {
  const info = decision.info;
  return info === null
    ? "接管了上一个异常退出的锁（内容损坏，原持锁进程不在）"
    : `接管了上一个异常退出的锁（pid ${info.pid}，开始时间 ${new Date(info.startedAt).toISOString()}）`;
}

export type LockHandle = { path: string; release: () => void };

export class LockBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockBusyError";
  }
}

/**
 * 拿锁：先把完整内容写进临时文件，再硬链接到固定锁路径——`link` 在目标已存在时
 * 原子失败（EEXIST），所以别人读到的锁文件永远是完整的，不会撞上「刚创建还没写完」
 * 的空窗。遇到活锁立刻失败，遇到陈旧锁说明后接管。
 */
export function acquire(root: string, now = Date.now()): LockHandle {
  const path = lockPath(root);
  const info: LockInfo = { pid: process.pid, host: hostname(), startedAt: now };
  while (true) {
    const temp = join(root, `.${LOCK_NAME}.${process.pid}.${randomUUID()}.tmp`);
    const fd = openSync(temp, "wx");
    try {
      writeSync(fd, encodeLock(info));
    } finally {
      closeSync(fd);
    }
    let linked = false;
    try {
      linkSync(temp, path);
      linked = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let text = "";
      try {
        text = readFileSync(path, "utf8");
      } catch {
        text = "";
      }
      const decision = decideExisting(text);
      if (decision.kind === "busy") throw new LockBusyError(formatBusy(decision));
      console.error(formatStale(decision));
      try {
        unlinkSync(path);
      } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkError;
      }
    } finally {
      try {
        unlinkSync(temp);
      } catch {
        // 临时文件删不掉只是残留，不影响锁路径
      }
    }
    if (linked) break;
  }

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      const current = readFileSync(path, "utf8");
      const owner = decodeLock(current);
      // 不属于自己的锁不许删（pid + host + 开始时间都对上才算自己的）。
      if (owner?.pid !== info.pid || owner.host !== info.host || owner.startedAt !== info.startedAt)
        return;
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`破坏点锁释放失败（${path}）：${(error as Error).message}`);
      }
    }
  };

  const onSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    release();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  const sigint = (): void => onSignal("SIGINT");
  const sigterm = (): void => onSignal("SIGTERM");
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  const detach = (): void => {
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
  };
  // 进程自己异常退出时也要释放；正常 release 会先摘掉这个钩子。
  const onExit = (): void => {
    detach();
    release();
  };
  process.once("exit", onExit);
  const releaseWithCleanup = (): void => {
    release();
    detach();
    process.off("exit", onExit);
  };
  return { path, release: releaseWithCleanup };
}
