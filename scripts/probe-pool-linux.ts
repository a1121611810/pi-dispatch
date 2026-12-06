// Linux 内存探针：打印 /proc/meminfo 的读数 + 按 src/core/pool.ts 的口径算出的座位数。
//
// 用途：座位池的公式在 macOS 上只能靠估算（没有 /proc/meminfo），这台机器上的数是
// 「猜」的；这个脚本把 Linux 上真实的读数与公式结果打出来，供人工核对公式假设
// （预留 10%、每座 max(512MiB, 总内存×2%)）在真实机器上是否成立。
//
// **本机（macOS）没跑过**：这里既没有 /proc/meminfo，脚本会在第一步就退出。
// 输出请在 Linux 上人工核对，不要拿 macOS 的结果冒充。
import { readFileSync } from "node:fs";
import { cpus } from "node:os";

import {
  DEFAULT_POOL_OPTIONS,
  parseMemAvailable,
  parseMemTotal,
  perSeatBytes,
  poolBytes,
  seatCount,
} from "../src/core/pool.ts";

const MEMINFO = "/proc/meminfo";

function main(): void {
  if (process.platform !== "linux") {
    console.log("本机不是 Linux（platform=" + process.platform + "），跑不了这个探针。");
    console.log("请在 Linux 上跑：node scripts/probe-pool-linux.ts");
    return;
  }
  let meminfo: string;
  try {
    meminfo = readFileSync(MEMINFO, "utf8");
  } catch (error) {
    console.log(
      "读不到 " + MEMINFO + "：" + (error instanceof Error ? error.message : String(error)),
    );
    return;
  }

  const totalBytes = parseMemTotal(meminfo);
  const availableBytes = parseMemAvailable(meminfo);
  const perSeat = perSeatBytes(totalBytes);
  const pool = poolBytes(availableBytes, totalBytes);
  const seats = seatCount(pool, perSeat);

  const gib = (bytes: number): string => (bytes / 1024 ** 3).toFixed(2) + " GiB";
  console.log("MemTotal      " + totalBytes + " B (" + gib(totalBytes) + ")");
  console.log("MemAvailable  " + availableBytes + " B (" + gib(availableBytes) + ")");
  console.log("核数          " + cpus().length);
  console.log("预留比例      " + DEFAULT_POOL_OPTIONS.reserveRatio);
  console.log("每座份额      " + perSeat + " B (" + gib(perSeat) + ")");
  console.log("池子量        " + pool + " B (" + gib(pool) + ")");
  console.log("座位数        " + seats);
}

main();
