// 验收标准（doneWhen）的形状校验与提示词渲染。
//
// 类型在 task-types.ts（那是纯类型模块，运行期导出不许长在那儿）；运行期在这。
//
// 判据是父方给的「什么算做完」；验证命令是「孩子该跑的那条」——跑没跑、跑成没跑成，
// 事后拿孩子交回来的真实命令收据核（不看模型自述）。

import type { DoneWhenCheck } from "./task-types.ts";

/**
 * doneWhen 的形状校验：判据必须是非空字符串；验证命令给了就必须是字符串。
 * 受理时查一次（错形状拒单，不留记录不占座位）。工具参数不可信 ⇒ 形状在这里定死。
 */
export function parseDoneWhen(value: unknown): { checks: DoneWhenCheck[] } | { error: string } {
  if (value === undefined) return { checks: [] };
  if (!Array.isArray(value)) return { error: "doneWhen 必须是数组" };
  const checks: DoneWhenCheck[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return { error: "doneWhen 的每一条必须是对象" };
    const raw = item as { criterion?: unknown; verify?: unknown };
    if (typeof raw.criterion !== "string" || raw.criterion.trim() === "") {
      return { error: "doneWhen 的每一条都要有非空的 criterion" };
    }
    if (raw.verify !== undefined && typeof raw.verify !== "string") {
      return { error: "doneWhen 的 verify 必须是字符串" };
    }
    checks.push({
      criterion: raw.criterion.trim(),
      ...(typeof raw.verify === "string" && raw.verify.trim() !== ""
        ? { verify: raw.verify.trim() }
        : {}),
    });
  }
  return { checks };
}

/** 验收标准的一行：判据 + 该跑的验证命令（命令要真跑，父方拿收据作证）。 */
export function doneWhenLine(check: DoneWhenCheck): string {
  return check.verify === undefined || check.verify === ""
    ? check.criterion
    : `${check.criterion}｜验证：跑 ${check.verify}`;
}
