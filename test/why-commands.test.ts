// why 里的可执行命令与验收标准的 verify 对账（只提醒，不拒单）。
//
// 这一份用例钉三件事：
//   1 抽取只认**代码字面量**（行内反引号 span + 围栏代码块），首 token 命中 runner 闭集；
//   2 对账口径：verify 规范化后等于命令、或以「命令 + 一个空格」开头 ⇒ 算已登记；
//   3 层边界：提示词、路径字面量、非 runner（ls / cat）一律不抽。
import assert from "node:assert/strict";
import { test } from "node:test";

import { whyCommandsWithoutVerify } from "../src/audit/verdict-core.ts";
import { whyUnverifiedHint } from "../src/index.ts";

const noChecks: { criterion: string; verify?: string }[] = [];

test("why 里的命令没登记 verify ⇒ 点名那条命令", () => {
  assert.deepEqual(whyCommandsWithoutVerify("先跑 `pnpm test` 看门禁", noChecks), ["pnpm test"]);
});

test("why 里的命令登记了 verify ⇒ 不再提醒", () => {
  assert.deepEqual(
    whyCommandsWithoutVerify("先跑 `pnpm test` 看门禁", [
      { criterion: "门禁全绿", verify: "pnpm test" },
    ]),
    [],
  );
});

test("verify 更具体也算登记（`pnpm test -- --run` 覆盖 `pnpm test`）", () => {
  assert.deepEqual(
    whyCommandsWithoutVerify("先跑 `pnpm test` 看门禁", [
      { criterion: "门禁全绿", verify: "pnpm test -- --run" },
    ]),
    [],
  );
});

test("verify 的空白与大小写差异不算差异", () => {
  assert.deepEqual(
    whyCommandsWithoutVerify("先跑 `pnpm test` 看门禁", [
      { criterion: "门禁全绿", verify: "  PNPM   TEST  " },
    ]),
    [],
  );
});

test("提示词与路径字面量不算命令", () => {
  assert.deepEqual(
    whyCommandsWithoutVerify("要么保守实现，要么先问清楚，另见 `src/x.ts`", noChecks),
    [],
  );
});

test("反引号里的非 runner（ls / cat）不算命令", () => {
  assert.deepEqual(whyCommandsWithoutVerify("先 `ls` 再 `cat`", noChecks), []);
});

test("围栏代码块里的命令算命令", () => {
  assert.deepEqual(whyCommandsWithoutVerify("照着跑：\n\n```bash\npnpm test\n```\n", noChecks), [
    "pnpm test",
  ]);
});

test("多条命令去重且保首次出现的顺序", () => {
  assert.deepEqual(
    whyCommandsWithoutVerify("`pnpm test` 然后 `pnpm test` 再 `pnpm build`", noChecks),
    ["pnpm test", "pnpm build"],
  );
});

test("边界：why 空 / 没给 ⇒ 没有命令可对账", () => {
  assert.deepEqual(whyCommandsWithoutVerify(undefined, noChecks), []);
  assert.deepEqual(whyCommandsWithoutVerify("", noChecks), []);
  assert.deepEqual(
    whyCommandsWithoutVerify("", [{ criterion: "门禁全绿", verify: "pnpm test" }]),
    [],
  );
});

test("一条登记了、另一条没登记 ⇒ 只点名没登记那条", () => {
  assert.deepEqual(
    whyCommandsWithoutVerify("`pnpm test` 和 `pnpm build`", [
      { criterion: "门禁全绿", verify: "pnpm test" },
    ]),
    ["pnpm build"],
  );
});

test("verify 比命令更具体 ⇒ 仍提醒（登记要更笼统才算覆盖）", () => {
  assert.deepEqual(
    whyCommandsWithoutVerify("跑 `pnpm test -- --run`", [
      { criterion: "门禁全绿", verify: "pnpm test" },
    ]),
    ["pnpm test -- --run"],
  );
});

test("提醒文本：点名命令并说清处理动作", () => {
  const hint = whyUnverifiedHint(["pnpm test"]);
  assert.match(hint, /pnpm test/);
  assert.match(hint, /未登记 verify/);
});
