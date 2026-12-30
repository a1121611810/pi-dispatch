// 测试临时目录统一助手：mkdtempSync + t.after 清理（测试过/挂/提前 return 都会清）。
// 不在测试结束时留下 os.tmpdir() 残留——「无新增残留」靠 t.after 兜住，不靠下轮清扫。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export function tempRoot(t: TestContext, prefix = "pi-dispatch-t-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
