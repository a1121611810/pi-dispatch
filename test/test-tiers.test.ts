import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { test } from "node:test";

import { INTEGRATION_TESTS, partitionTestFiles, selectPureTargets } from "../scripts/test-tiers.ts";
import { extractTierOption, plan } from "../scripts/test.ts";

test("partitionTestFiles：名单过滤、去重、pure 取补集且排序", () => {
  const all = ["test/b.test.ts", "test/a.test.ts", "test/c.test.ts", "test/a.test.ts"];
  const r = partitionTestFiles(all, [
    "test/b.test.ts",
    "test/b.test.ts",
    "test/missing.test.ts",
    "src/x.ts",
  ]);
  assert.deepEqual(r.integration, ["test/b.test.ts"]);
  assert.deepEqual(r.pure, ["test/a.test.ts", "test/c.test.ts"]);
});

test("selectPureTargets：无显式目标给整份 pure；有显式目标只留 pure 内项并保序去重", () => {
  const pure = ["test/a.test.ts", "test/b.test.ts"];
  const allCopy = selectPureTargets([], pure);
  assert.deepEqual(allCopy, pure);
  assert.notEqual(allCopy, pure);
  assert.deepEqual(
    selectPureTargets(
      ["test/b.test.ts", "test/z.test.ts", "test/a.test.ts", "test/b.test.ts"],
      pure,
    ),
    ["test/b.test.ts", "test/a.test.ts"],
  );
});

test("extractTierOption：支持 --tier pure 与 --tier=integration，非 pure/integration 或重复给报错", () => {
  const a = extractTierOption(["--tier", "pure", "test/x.test.ts", "--experimental-test-coverage"]);
  assert.equal(a.error, undefined);
  assert.equal(a.tier, "pure");
  assert.deepEqual(a.rest, ["test/x.test.ts", "--experimental-test-coverage"]);

  const b = extractTierOption(["--tier=integration", "--test-concurrency=2"]);
  assert.equal(b.tier, "integration");
  assert.deepEqual(b.rest, ["--test-concurrency=2"]);

  assert.ok(extractTierOption(["--tier", "slow"]).error !== undefined);
  assert.ok(extractTierOption(["--tier=fast"]).error !== undefined);
  assert.ok(extractTierOption(["--tier"]).error !== undefined);
  assert.ok(extractTierOption(["--tier=pure", "--tier", "pure"]).error !== undefined);
  assert.ok(extractTierOption(["--tier", "pure", "--tier=integration"]).error !== undefined);

  const passthrough = extractTierOption(["test/a.test.ts", "--test-name-pattern=x"]);
  assert.equal(passthrough.tier, undefined);
  assert.deepEqual(passthrough.rest, ["test/a.test.ts", "--test-name-pattern=x"]);
});

test("extractTierOption + plan：--tier 与 pure 绝不漏进 node --test 目标", () => {
  const e = extractTierOption(["--tier", "pure"]);
  const p = plan(e.rest);
  assert.equal(p[0], "--test");
  assert.ok(!p.includes("pure") && !p.includes("--tier"));

  const explicit = extractTierOption(["--tier=pure", "test/a.test.ts", "--test-reporter=tap"]);
  assert.deepEqual(explicit.rest, ["test/a.test.ts", "--test-reporter=tap"]);
  assert.ok(!plan(explicit.rest).includes("--tier"));
});

test("仓库真实 INTEGRATION_TESTS：存在、在 test/ 根下 .test.ts、无重复，且与 pure 拼回完整集合无漏无多", () => {
  assert.ok(
    new Set(INTEGRATION_TESTS).size === INTEGRATION_TESTS.length,
    "INTEGRATION_TESTS 有重复",
  );
  for (const f of INTEGRATION_TESTS) {
    assert.match(f, /^test\/[^/]+\.test\.ts$/, `路径不在 test/ 根下：${f}`);
    assert.ok(existsSync(f), `文件不存在：${f}`);
  }
  const allTestFiles = readdirSync("test")
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => `test/${f}`);
  const { pure, integration } = partitionTestFiles(allTestFiles, INTEGRATION_TESTS);
  const union = new Set([...pure, ...integration]);
  assert.equal(pure.length + integration.length, union.size, "pure 与 integration 有交集");
  assert.equal(union.size, new Set(allTestFiles).size, "切分总数与真实文件数不一致");
  for (const f of allTestFiles) assert.ok(union.has(f), `漏了 ${f}`);
  assert.ok(pure.length > integration.length, "pure 文件数应多于 integration");
});
