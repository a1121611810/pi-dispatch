// 进程存活探测：主方还在不在（进程号 + 启动时刻，两个都对才算活着）。
// 纯只读探针——不写盘、不改任何状态。

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * 主方存活判定：进程号 + 启动时刻，两个都对才算活着。
 * 光看进程号会认错人——进程号会被系统重复使用。
 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 解析 `/proc/<pid>/stat` 的 starttime（第 22 字段，自系统启动的时钟嘀嗒数）。
 * 不能按空格切：第 2 字段是 `(comm)`，进程名可以含空格。从最后一个 `)` 之后切。
 */
export function parseProcStatStarttime(stat: string): number | undefined {
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  // `)` 之后还有 20 个字段，starttime 是第 20 个（整体第 22）
  const ticks = Number(
    stat
      .slice(close + 1)
      .trim()
      .split(/\s+/)[19],
  );
  return Number.isFinite(ticks) ? ticks : undefined;
}

/**
 * ps 子进程的环境：锁 LC_ALL=C——输出跟 locale 走，中文环境会是「三 11月/18 …」，
 * Date.parse 得 NaN，活着的会话被标失联。抽成函数是为了任何平台都钉得住这条
 * （CI 跑 Linux，走 /proc，压根不调 ps）。
 */
export function psLstartEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "C" };
}

/** 主方进程的启动时刻（毫秒）。macOS 用 ps -o lstart；Linux 用 /proc/<pid>/stat。 */
export function processStartMs(pid: number): number | undefined {
  try {
    if (process.platform === "darwin") {
      const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: psLstartEnv(),
      }).trim();
      const t = Date.parse(out);
      return Number.isNaN(t) ? undefined : t;
    }
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const startTicks = parseProcStatStarttime(stat);
    if (startTicks === undefined) return undefined;
    const ticksPerSec = 100;
    const btime = Number(/btime\s+(\d+)/.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
    return btime * 1000 + (startTicks / ticksPerSec) * 1000;
  } catch {
    return undefined;
  }
}
