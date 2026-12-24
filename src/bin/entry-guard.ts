// 直接执行守卫（与 scripts/test.ts 的 isDirectInvocation 同口径）：
// 用 realpath 比对，兼容 mutator overlay / 软链；不能 import scripts/test.ts 进运行时 src——
// 打包成单文件后脚本顶部的自启动判断会被内联并指向产物自己，导致产物误跑测试门禁。
import { realpathSync } from "node:fs";

export function isDirectInvocation(argv1: string | undefined, self: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(self);
  } catch {
    return false;
  }
}
