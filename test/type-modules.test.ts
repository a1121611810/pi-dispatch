// 类型模块的守门：运行期导出住对地方，类型模块别长胖。
//
// 背景：core/types.ts 曾是 453 行的公共大口袋（19 个文件 import 它），
// P1 把它按领域拆成 usage/task/delivery/budget/thinking/worktree/record-types
// 七个类型模块 + 一个 c0.ts 运行期模块；P2 把那个 0 扇入的桶删掉了。
//
// 留下来的这条约束：**类型模块只装类型**。运行期导出（TASK_STATUSES /
// TERMINAL_STATUSES / isTerminal / hasC0）住在 task-types.ts 与 c0.ts，
// 且就这四个——不许回到某个「大口袋」里，也不许长出新的一批。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/** 纯类型模块：一个运行期导出都不许有。 */
const TYPE_ONLY_MODULES = [
  "src/core/usage-types.ts",
  "src/core/delivery-types.ts",
  "src/core/budget-types.ts",
  "src/core/thinking-types.ts",
  "src/core/worktree-types.ts",
  "src/core/record-types.ts",
  "src/core/task-types.ts",
];

/** 有运行期导出的模块：模块 → 允许的导出名单（不多不少）。 */
const MODULES_WITH_VALUES = new Map<string, string[]>([
  ["src/core/task-types.ts", ["TASK_STATUSES", "TERMINAL_STATUSES", "isTerminal"]],
  ["src/core/c0.ts", ["hasC0"]],
]);

function valueExportsOf(module: string): string[] {
  const source = readFileSync(join(repoRoot, module), "utf8");
  return [...source.matchAll(/^export (?:const|function|class|let|var) (\w+)/gm)].map(
    (match) => match[1] as string,
  );
}

test("已登记的运行期导出住在对的模块里", () => {
  const missing: string[] = [];
  for (const [module, expected] of MODULES_WITH_VALUES) {
    const found = valueExportsOf(module);
    for (const name of expected) {
      if (!found.includes(name)) missing.push(`${module} 该导出 ${name}`);
    }
  }
  assert.deepEqual(missing, [], "运行期导出搬家后不能丢");
});

test("类型模块只装类型：没有别的运行期导出", () => {
  const extra: string[] = [];
  for (const module of TYPE_ONLY_MODULES) {
    const allowed = MODULES_WITH_VALUES.get(module) ?? [];
    for (const name of valueExportsOf(module)) {
      if (!allowed.includes(name)) extra.push(`${module} 多出运行期导出 ${name}`);
    }
  }
  for (const [module, allowed] of MODULES_WITH_VALUES) {
    for (const name of valueExportsOf(module)) {
      if (!allowed.includes(name)) extra.push(`${module} 多出运行期导出 ${name}`);
    }
  }
  assert.deepEqual(extra, [], "类型模块长出运行期导出 ⇒ 「类型口袋」在长胖");
});
