// doneWhen 的运行期纯规则：形状校验、渲染、verify 对照工具收据。
// 零 IO、零外部依赖——类型只从 task-types / delivery-types 取。

import type { CommandOutcome } from "./delivery-types.ts";
import type { DoneWhenItem } from "./task-types.ts";

/** 一条结构化 verify 的对照结果（strictAudit 与待审通知共用）。 */
export interface DoneWhenVerifyCheck {
  id: string;
  text: string;
  command: string;
  expectExit: number;
  matched: boolean;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/**
 * doneWhen 形状校验：合法返回 null，非法返回原因。
 * 兼容旧 string[] 与结构化 { id, text, verify?: { command, expectExit? } }。
 * 只看形状，不执行验收。
 */
export function validateDoneWhen(value: unknown): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value))
    return "invalid doneWhen：必须是数组（元素为字符串或 { id, text, verify? }）";
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    if (typeof item === "string") continue;
    const where = `doneWhen[${i}]`;
    if (!isPlainObject(item)) return `invalid ${where}：必须是字符串或 { id, text, verify? } 对象`;
    if (!isNonEmptyString(item.id)) return `invalid ${where}.id：必须是非空字符串`;
    if (!isNonEmptyString(item.text)) return `invalid ${where}.text：必须是非空字符串`;
    if (item.verify === undefined) continue;
    if (!isPlainObject(item.verify))
      return `invalid ${where}.verify：必须是 { command, expectExit? } 对象`;
    if (!isNonEmptyString(item.verify.command))
      return `invalid ${where}.verify.command：必须是非空字符串`;
    if (item.verify.expectExit !== undefined) {
      const code = item.verify.expectExit;
      if (typeof code !== "number" || !Number.isInteger(code) || code < 0 || code > 255)
        return `invalid ${where}.verify.expectExit：必须是 0..255 的整数退出码（不 coerce）`;
    }
  }
  return null;
}

/** 深拷贝 doneWhen（受理时钉死，排队/续跑期间调用方改数组不影响这一单）。 */
export function cloneDoneWhen(doneWhen: readonly DoneWhenItem[]): DoneWhenItem[] {
  return doneWhen.map((item) =>
    typeof item === "string"
      ? item
      : {
          id: item.id,
          text: item.text,
          ...(item.verify
            ? {
                verify: {
                  command: item.verify.command,
                  ...(item.verify.expectExit !== undefined
                    ? { expectExit: item.verify.expectExit }
                    : {}),
                },
              }
            : {}),
        },
  );
}

/** 单条验收标准的渲染文本：旧字符串原样返回；结构化条目带 id / text / verify 命令与期望退出码。 */
export function renderDoneWhenLine(item: unknown): string {
  if (typeof item === "string") return item;
  if (!isPlainObject(item) || typeof item.id !== "string" || typeof item.text !== "string")
    return String(item);
  const verify = item.verify;
  if (!isPlainObject(verify) || typeof verify.command !== "string")
    return `[${item.id}] ${item.text}`;
  const expectExit = typeof verify.expectExit === "number" ? verify.expectExit : 0;
  return `[${item.id}] ${item.text}（验证命令：${verify.command}，期望退出码 ${expectExit}）`;
}

/**
 * 结构化 doneWhen 里带 verify 的条目逐条对照真实工具收据。
 * 命中只认 record.delivery.commandOutcomes：command 精确相等且真实退出码等于 expectExit（默认 0）。
 * 模型自述不算、没有退出码的记录不算；没有 verify 或旧字符串格式返回空数组（行为不变）。
 */
export function verifyChecks(
  doneWhen: readonly DoneWhenItem[] | undefined,
  outcomes: readonly CommandOutcome[] | undefined,
): DoneWhenVerifyCheck[] {
  const checks: DoneWhenVerifyCheck[] = [];
  for (const item of doneWhen ?? []) {
    if (typeof item === "string" || !item.verify) continue;
    const { command } = item.verify;
    const expectExit = item.verify.expectExit ?? 0;
    const matched = (outcomes ?? []).some(
      (outcome) =>
        outcome.command === command &&
        typeof outcome.exitCode === "number" &&
        outcome.exitCode === expectExit,
    );
    checks.push({ id: item.id, text: item.text, command, expectExit, matched });
  }
  return checks;
}

/** verify 未命中的条目（strictAudit 拒 pass 用）。 */
export function unmetVerifyChecks(
  doneWhen: readonly DoneWhenItem[] | undefined,
  outcomes: readonly CommandOutcome[] | undefined,
): DoneWhenVerifyCheck[] {
  return verifyChecks(doneWhen, outcomes).filter((check) => !check.matched);
}
