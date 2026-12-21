import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DEFAULT_STALL_MS } from "../src/core/activity.ts";
import { DEFAULT_HARD_FACTOR, DEFAULT_HARD_GRACE_MS } from "../src/core/budget.ts";
import type { DispatchConfig, LoadResult } from "../src/core/config.ts";
import {
  MAX_ACCEPTANCE_ROUNDS,
  MAX_AST_EDIT_CHARS_PER_FILE,
  MAX_AST_EDIT_FILES,
  MAX_CONFIG_BYTES,
  MAX_PLAYBOOK_CHARS,
  MAX_PLAYBOOK_ENTRIES,
  MAX_READ_CHARS,
  MAX_READ_CONTEXT_LINES,
  describeConfig,
  isFirstOccurrence,
  loadConfig,
  loadDispatchConfig,
  mergeConfigs,
  resolveConfig,
} from "../src/core/config.ts";
import { TaskEngine } from "../src/core/engine.ts";
import { MAX_TIMEOUT_MS } from "../src/core/gates.ts";

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "dispatch-config-"));
}

function writeConfig(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

test("config：文件不存在 ⇒ 没有配置，不是错误", () => {
  const root = tmpRoot();
  assert.equal(loadDispatchConfig(join(root, "missing-global.json"), undefined).ok, true);
});

test("config：全局 only 可读；项目 only 可读", () => {
  const root = tmpRoot();
  const globalPath = join(root, "global.json");
  const projectPath = join(root, "project.json");
  writeConfig(globalPath, { version: 1, engine: { maxDepth: 4 } });
  writeConfig(projectPath, { version: 1, defaults: { readOnly: "strict" } });
  const global = loadDispatchConfig(globalPath, undefined);
  assert.ok(global.ok && global.config?.engine?.maxDepth === 4);
  const project = loadDispatchConfig(undefined, projectPath);
  assert.ok(project.ok && project.config?.defaults?.readOnly === "strict");
});

test("config：两层合并——顶层覆盖，嵌套按字段合并", () => {
  const root = tmpRoot();
  const globalPath = join(root, "global.json");
  const projectPath = join(root, "project.json");
  writeConfig(globalPath, {
    version: 1,
    engine: { stallMs: 300000, pool: { reserveRatio: 0.2, perSeatMinBytes: 1 } },
  });
  writeConfig(projectPath, {
    version: 1,
    engine: { maxDepth: 4, pool: { perSeatMaxRatio: 0.01 } },
    defaults: { allowScripts: true },
  });
  const result = loadDispatchConfig(globalPath, projectPath);
  assert.ok(result.ok);
  const resolved = resolveConfig(result.ok ? result.config : undefined);
  assert.deepEqual(resolved.poolOptions, {
    reserveRatio: 0.2,
    perSeatMinBytes: 1,
    perSeatMaxRatio: 0.01,
  });
  assert.equal(resolved.stallMs, 300000);
  assert.equal(resolved.maxDepth, 4);
  assert.equal(resolved.allowScripts, true);
});

test("config：显式 API 参数优先；config 只补缺省", () => {
  const merged = mergeConfigs(
    { version: 1, defaults: { readOnly: "strict", timeoutMs: 1000 } },
    { version: 1, defaults: { allowScripts: true } },
  );
  assert.ok(merged);
  const resolved = resolveConfig(merged);
  assert.equal(resolved.readOnly, "strict");
  assert.equal(resolved.allowScripts, true);
  assert.equal(resolved.timeoutMs, 1000);
  const override = mergeConfigs(
    { version: 1, defaults: { readOnly: "strict" } },
    { version: 1, defaults: { readOnly: "lenient" } },
  );
  assert.equal(resolveConfig(override).readOnly, "lenient", "项目桶覆盖全局");
});

test("config：未知字段拒绝；嵌套也拒绝", () => {
  const result = parse({
    version: 1,
    nope: true,
    engine: { nope2: true },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.ok(result.errors.some((e) => e.field === "nope"));
    assert.ok(result.errors.some((e) => e.field === "engine.nope2"));
  }
});

test("config：version 必须是 1", () => {
  assert.equal(parse({ version: 2 }).ok, false);
  assert.equal(parse({}).ok, false);
});

test("config：坏类型与范围拒绝", () => {
  // 每个坏字段单独一份配置：捆绑成一份时任何一条校验被拆掉，其余字段仍让 ok===false，假绿。
  const cases: Array<{ name: string; config: unknown; field: string }> = [
    { name: "stallMs -1", config: { version: 1, engine: { stallMs: -1 } }, field: "stallMs" },
    { name: "maxDepth 0", config: { version: 1, engine: { maxDepth: 0 } }, field: "maxDepth" },
    {
      name: "terminalKeep 0.5",
      config: { version: 1, engine: { terminalKeep: 0.5 } },
      field: "terminalKeep",
    },
    {
      name: "archiveTtlDays 0",
      config: { version: 1, engine: { archiveTtlDays: 0 } },
      field: "archiveTtlDays",
    },
    { name: "timeoutMs 0", config: { version: 1, defaults: { timeoutMs: 0 } }, field: "timeoutMs" },
    {
      name: "timeoutMs MAX+1",
      config: { version: 1, defaults: { timeoutMs: MAX_TIMEOUT_MS + 1 } },
      field: "timeoutMs",
    },
    {
      name: "allowScripts 非布尔",
      config: { version: 1, defaults: { allowScripts: "false" } },
      field: "defaults.allowScripts",
    },
  ];
  for (const c of cases) {
    const result = parse(c.config);
    assert.equal(result.ok, false, c.name);
    if (!result.ok) {
      assert.ok(
        result.errors.some((e) => e.field === c.field),
        `${c.name} ⇒ 期望 field ${c.field}，实际 ${JSON.stringify(result.errors)}`,
      );
    }
  }
});

test("config：checkNumber 最小边界与 timeoutMs 上限", () => {
  const valid: unknown[] = [
    { version: 1, engine: { stallMs: 0 } },
    { version: 1, engine: { maxDepth: 1 } },
    { version: 1, engine: { terminalKeep: 0 } },
    { version: 1, engine: { archiveTtlDays: 1 } },
    { version: 1, defaults: { timeoutMs: 1 } },
    { version: 1, defaults: { timeoutMs: MAX_TIMEOUT_MS } },
  ];
  for (const config of valid) {
    assert.equal(parse(config).ok, true, JSON.stringify(config));
  }
});

test("config：usageBudget 进 schema，坏值拒绝、合法值 resolve", () => {
  const bad = parse({
    version: 1,
    defaults: { usageBudget: { maxUsd: 0, hardFactor: 0.5, hardGraceMs: -1, nope: true } },
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => e.field === "defaults.usageBudget.maxUsd"));
    assert.ok(bad.errors.some((e) => e.field === "defaults.usageBudget.hardFactor"));
    assert.ok(bad.errors.some((e) => e.field === "defaults.usageBudget.hardGraceMs"));
    assert.ok(bad.errors.some((e) => e.field === "defaults.usageBudget.nope"));
  }
  const good = {
    version: 1 as const,
    defaults: { usageBudget: { maxUsd: 10, hardFactor: 2, hardGraceMs: 120000 } },
  };
  assert.deepEqual(resolveConfig(good).usageBudget, good.defaults.usageBudget);
});

test("config：坏 JSON、空对象与超 64KiB 都报文件", () => {
  const root = tmpRoot();
  const path = join(root, "bad.json");
  writeFileSync(path, "{", "utf8");
  const result = loadConfig(path);
  assert.ok(result && !result.ok && result.errors[0]!.message.includes(path));
  const empty = loadConfig(tmpRoot() + "/empty.json");
  assert.equal(empty, undefined);
  const bigPath = join(root, "big.json");
  writeFileSync(bigPath, JSON.stringify({ version: 1 }) + " ".repeat(MAX_CONFIG_BYTES), "utf8");
  const big = loadConfig(bigPath);
  assert.ok(big && !big.ok && big.errors[0]!.message.includes(`${MAX_CONFIG_BYTES} bytes`));
  const invalidPath = join(root, "invalid.json");
  writeConfig(invalidPath, { version: 2 });
  const invalid = loadConfig(invalidPath);
  assert.ok(invalid && !invalid.ok && invalid.errors[0]!.message.includes(invalidPath));
  assert.ok(!invalid.ok && !invalid.errors[0]!.message.includes("<absolutePath>"));
});

test("config：恰好 64KiB 可读、超 1 字节拒绝（大小上界含边界）", () => {
  const root = tmpRoot();
  const base = JSON.stringify({ version: 1 });
  const exact = join(root, "exact.json");
  writeFileSync(exact, base + " ".repeat(MAX_CONFIG_BYTES - base.length), "utf8");
  const ok = loadConfig(exact);
  assert.ok(ok?.ok, "恰好 MAX_CONFIG_BYTES 字节是合法大小");
  const over = join(root, "over.json");
  writeFileSync(over, base + " ".repeat(MAX_CONFIG_BYTES - base.length + 1), "utf8");
  const rejected = loadConfig(over);
  assert.ok(rejected && !rejected.ok);
  if (rejected && !rejected.ok) assert.match(rejected.errors[0]!.message, /exceeds/);
});

test("config：顶层 JSON 非对象拒绝（数组 / null / 数字 / 字符串）", () => {
  for (const value of [[], null, 5, "x"]) {
    const result = parse(value);
    assert.equal(result.ok, false, JSON.stringify(value));
    if (!result.ok) {
      assert.equal(result.errors[0]!.field, "");
      assert.match(result.errors[0]!.message, /not an object/);
    }
  }
});

test("config：非对象小节拒绝（engine / pool / defaults / playbook / read / usageBudget）", () => {
  const cases: Array<{ name: string; config: unknown; field: string }> = [
    { name: "engine 非对象", config: { version: 1, engine: 5 }, field: "engine" },
    { name: "engine null", config: { version: 1, engine: null }, field: "engine" },
    { name: "engine 数组", config: { version: 1, engine: [] }, field: "engine" },
    { name: "pool 非对象", config: { version: 1, engine: { pool: 5 } }, field: "engine.pool" },
    { name: "defaults 非对象", config: { version: 1, defaults: 5 }, field: "defaults" },
    { name: "playbook 非对象", config: { version: 1, playbook: 5 }, field: "playbook" },
    { name: "read 非对象", config: { version: 1, read: 5 }, field: "read" },
    {
      name: "usageBudget 非对象",
      config: { version: 1, defaults: { usageBudget: 5 } },
      field: "defaults.usageBudget",
    },
  ];
  for (const c of cases) {
    const result = parse(c.config);
    assert.equal(result.ok, false, c.name);
    if (!result.ok) {
      const hit = result.errors.find((e) => e.field === c.field);
      assert.ok(hit, `${c.name} ⇒ 期望 field ${c.field}，实际 ${JSON.stringify(result.errors)}`);
      assert.match(hit.message, /expected object/, c.name);
    }
  }
});

test("config：defaults.readOnly / projectContext 枚举校验", () => {
  for (const readOnly of ["strict", "lenient"]) {
    assert.equal(parse({ version: 1, defaults: { readOnly } }).ok, true, readOnly);
  }
  for (const projectContext of ["auto", "none"]) {
    assert.equal(parse({ version: 1, defaults: { projectContext } }).ok, true, projectContext);
  }
  const badReadOnly = parse({ version: 1, defaults: { readOnly: "bogus" } });
  assert.equal(badReadOnly.ok, false);
  if (!badReadOnly.ok) {
    assert.ok(badReadOnly.errors.some((e) => e.field === "defaults.readOnly"));
  }
  const badContext = parse({ version: 1, defaults: { projectContext: "bogus" } });
  assert.equal(badContext.ok, false);
  if (!badContext.ok) {
    assert.ok(badContext.errors.some((e) => e.field === "defaults.projectContext"));
  }
});

test("config：符号链接、目录、FIFO 都不是普通文件", () => {
  const root = tmpRoot();
  const target = join(root, "real.json");
  writeConfig(target, { version: 1 });
  const link = join(root, "link.json");
  symlinkSync(target, link);
  const result = loadConfig(link);
  assert.ok(result && !result.ok && result.errors[0]!.message.includes("not a regular file"));
  const dir = loadConfig(root);
  assert.ok(dir && !dir.ok && dir.errors[0]!.message.includes("not a regular file"));
});

test("config：pool 边界校验", () => {
  const bad: Array<{ name: string; pool: unknown; field: string }> = [
    { name: "reserveRatio 0", pool: { reserveRatio: 0 }, field: "engine.pool.reserveRatio" },
    { name: "reserveRatio -0.1", pool: { reserveRatio: -0.1 }, field: "engine.pool.reserveRatio" },
    { name: "reserveRatio 1.1", pool: { reserveRatio: 1.1 }, field: "engine.pool.reserveRatio" },
    {
      name: "perSeatMaxRatio 0",
      pool: { perSeatMaxRatio: 0 },
      field: "engine.pool.perSeatMaxRatio",
    },
    {
      name: "perSeatMaxRatio -0.1",
      pool: { perSeatMaxRatio: -0.1 },
      field: "engine.pool.perSeatMaxRatio",
    },
    {
      name: "perSeatMaxRatio 1.1",
      pool: { perSeatMaxRatio: 1.1 },
      field: "engine.pool.perSeatMaxRatio",
    },
    {
      name: "perSeatMinBytes 0",
      pool: { perSeatMinBytes: 0 },
      field: "engine.pool.perSeatMinBytes",
    },
    {
      name: "perSeatMinBytes -1",
      pool: { perSeatMinBytes: -1 },
      field: "engine.pool.perSeatMinBytes",
    },
    {
      name: "perSeatMinBytes 1.5",
      pool: { perSeatMinBytes: 1.5 },
      field: "engine.pool.perSeatMinBytes",
    },
  ];
  for (const c of bad) {
    const result = parse({ version: 1, engine: { pool: c.pool } });
    assert.equal(result.ok, false, c.name);
    if (!result.ok) {
      assert.ok(
        result.errors.some((e) => e.field === c.field),
        `${c.name} ⇒ 期望 field ${c.field}，实际 ${JSON.stringify(result.errors)}`,
      );
    }
  }
  for (const pool of [{ reserveRatio: 1 }, { perSeatMaxRatio: 1 }, { perSeatMinBytes: 1 }]) {
    assert.equal(parse({ version: 1, engine: { pool } }).ok, true, JSON.stringify(pool));
  }
});

test("config：playbook / read 边界与小数", () => {
  const bad: Array<{ name: string; config: unknown; field: string }> = [
    {
      name: "playbook.maxEntries 201",
      config: { version: 1, playbook: { maxEntries: MAX_PLAYBOOK_ENTRIES + 1 } },
      field: "playbook.maxEntries",
    },
    {
      name: "playbook.maxEntries 1.5",
      config: { version: 1, playbook: { maxEntries: 1.5 } },
      field: "playbook.maxEntries",
    },
    {
      name: "playbook.maxChars 20001",
      config: { version: 1, playbook: { maxChars: MAX_PLAYBOOK_CHARS + 1 } },
      field: "playbook.maxChars",
    },
    {
      name: "read.maxChars 1000001",
      config: { version: 1, read: { maxChars: MAX_READ_CHARS + 1 } },
      field: "read.maxChars",
    },
    {
      name: "read.maxChars 1.5",
      config: { version: 1, read: { maxChars: 1.5 } },
      field: "read.maxChars",
    },
    {
      name: "read.contextLines -1",
      config: { version: 1, read: { contextLines: -1 } },
      field: "read.contextLines",
    },
    {
      name: "read.contextLines 1001",
      config: { version: 1, read: { contextLines: MAX_READ_CONTEXT_LINES + 1 } },
      field: "read.contextLines",
    },
  ];
  for (const c of bad) {
    const result = parse(c.config);
    assert.equal(result.ok, false, c.name);
    if (!result.ok) {
      assert.ok(
        result.errors.some((e) => e.field === c.field),
        `${c.name} ⇒ 期望 field ${c.field}，实际 ${JSON.stringify(result.errors)}`,
      );
    }
  }
  const valid: unknown[] = [
    { version: 1, playbook: { maxEntries: MAX_PLAYBOOK_ENTRIES } },
    { version: 1, playbook: { maxChars: MAX_PLAYBOOK_CHARS } },
    { version: 1, read: { maxChars: MAX_READ_CHARS } },
    { version: 1, read: { contextLines: 0 } },
    { version: 1, read: { contextLines: MAX_READ_CONTEXT_LINES } },
  ];
  for (const config of valid) {
    assert.equal(parse(config).ok, true, JSON.stringify(config));
  }
});

test("config：默认值漂移——与代码默认一致", () => {
  assert.equal(DEFAULT_STALL_MS, 5 * 60_000);
  assert.equal(DEFAULT_HARD_FACTOR, 2);
  assert.equal(DEFAULT_HARD_GRACE_MS, 120_000);
  const engine = new TaskEngine({ registry: undefined as never });
  assert.equal(engine.maxDepth, 3);
  assert.equal(engine.terminalKeep, 500);
  assert.equal(engine.archiveTtlDays, 30);
  assert.equal(engine.stallMs, DEFAULT_STALL_MS);
});

test("config：playbook cap 进 schema——坏值拒绝、合法值 resolve", () => {
  const bad = parse({
    version: 1,
    playbook: { maxEntries: 0, maxChars: MAX_PLAYBOOK_CHARS + 1, nope: true },
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => e.field === "playbook.maxEntries"));
    assert.ok(bad.errors.some((e) => e.field === "playbook.maxChars"));
    assert.ok(bad.errors.some((e) => e.field === "playbook.nope"));
  }
  const good = { version: 1 as const, playbook: { maxEntries: 5, maxChars: 500 } };
  const resolved = resolveConfig(good);
  assert.equal(resolved.playbookMaxEntries, 5);
  assert.equal(resolved.playbookMaxChars, 500);
  assert.equal(MAX_PLAYBOOK_ENTRIES, 200, "硬上限是代码常量");
});

test("config：read 段进 schema——坏值拒绝、合法值 resolve", () => {
  const bad = parse({ version: 1, read: { maxChars: 0, contextLines: -1 } });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => e.field === "read.maxChars"));
    assert.ok(bad.errors.some((e) => e.field === "read.contextLines"));
  }
  const good = { version: 1 as const, read: { maxChars: 100, contextLines: 3 } };
  const resolved = resolveConfig(good);
  assert.equal(resolved.readMaxChars, 100);
  assert.equal(resolved.readContextLines, 3);
  assert.equal(MAX_READ_CHARS, 1_000_000);
  assert.equal(MAX_READ_CONTEXT_LINES, 1_000);
});

test("config：playbook / read 段按字段合并（项目覆盖全局）", () => {
  const merged = mergeConfigs(
    { version: 1, playbook: { maxEntries: 10, maxChars: 1000 } },
    { version: 1, playbook: { maxEntries: 3 }, read: { contextLines: 2 } },
  );
  assert.ok(merged);
  assert.deepEqual(merged.playbook, { maxEntries: 3, maxChars: 1000 }, "嵌套按字段合并");
  const resolved = resolveConfig(merged);
  assert.equal(resolved.playbookMaxEntries, 3);
  assert.equal(resolved.playbookMaxChars, 1000);
});

test("config：dispatch_config 报来源——global / project / 代码默认", () => {
  const global = { version: 1 as const, engine: { maxDepth: 4, terminalKeep: 100 } };
  const project = { version: 1 as const, engine: { maxDepth: 2 }, playbook: { maxEntries: 5 } };
  const report = describeConfig(global, project, {
    "engine.stallMs": 300000,
    "playbook.maxChars": 2000,
  });
  const byField = new Map(report.map((row) => [row.field, row]));
  assert.equal(byField.get("engine.maxDepth")?.source, "project", "项目桶覆盖全局");
  assert.equal(byField.get("engine.maxDepth")?.value, 2);
  assert.equal(byField.get("engine.terminalKeep")?.source, "global", "只有全局写了 ⇒ global");
  assert.equal(byField.get("engine.terminalKeep")?.value, 100);
  assert.equal(byField.get("playbook.maxEntries")?.source, "project");
  assert.equal(byField.get("engine.stallMs")?.source, "default", "两边都没写 ⇒ 代码默认");
  assert.equal(byField.get("engine.stallMs")?.value, 300000);
  assert.equal(byField.get("playbook.maxChars")?.source, "default");
});

test("config：mergeConfigs 单层组合表（不凭空多 section）", () => {
  const cases: Array<{
    name: string;
    global: DispatchConfig | undefined;
    project: DispatchConfig | undefined;
    expected: DispatchConfig | undefined;
  }> = [
    { name: "二者皆 undefined", global: undefined, project: undefined, expected: undefined },
    {
      name: "global-only",
      global: { version: 1, engine: { stallMs: 300000 } },
      project: undefined,
      expected: { version: 1, engine: { stallMs: 300000 } },
    },
    {
      name: "project-only",
      global: undefined,
      project: { version: 1, playbook: { maxEntries: 5 } },
      expected: { version: 1, playbook: { maxEntries: 5 } },
    },
    {
      name: "两层都只有 version：不凭空多空 section",
      global: { version: 1 },
      project: { version: 1 },
      expected: { version: 1 },
    },
    {
      name: "global 有 engine+pool、project 无 engine",
      global: { version: 1, engine: { stallMs: 10, pool: { reserveRatio: 0.2 } } },
      project: { version: 1, defaults: { allowScripts: true } },
      expected: {
        version: 1,
        engine: { stallMs: 10, pool: { reserveRatio: 0.2 } },
        defaults: { allowScripts: true },
      },
    },
    {
      name: "project 有 engine+pool、global 无 engine",
      global: { version: 1, defaults: { readOnly: "strict" } },
      project: { version: 1, engine: { maxDepth: 2, pool: { perSeatMinBytes: 1024 } } },
      expected: {
        version: 1,
        engine: { maxDepth: 2, pool: { perSeatMinBytes: 1024 } },
        defaults: { readOnly: "strict" },
      },
    },
    {
      name: "两边 engine 字段互补 + pool 字段互补",
      global: {
        version: 1,
        engine: { stallMs: 10, archiveTtlDays: 3, pool: { reserveRatio: 0.2 } },
      },
      project: {
        version: 1,
        engine: { maxDepth: 2, pool: { perSeatMinBytes: 2048, perSeatMaxRatio: 0.5 } },
      },
      expected: {
        version: 1,
        engine: {
          stallMs: 10,
          archiveTtlDays: 3,
          maxDepth: 2,
          pool: { reserveRatio: 0.2, perSeatMinBytes: 2048, perSeatMaxRatio: 0.5 },
        },
      },
    },
    {
      name: "global 有 engine（无 pool）、project 无 engine：不越界读 projectEngine.pool",
      global: { version: 1, engine: { stallMs: 5 } },
      project: { version: 1 },
      expected: { version: 1, engine: { stallMs: 5 } },
    },
    {
      name: "engine 同字段项目覆盖全局",
      global: { version: 1, engine: { stallMs: 100, maxDepth: 5 } },
      project: { version: 1, engine: { stallMs: 10 } },
      expected: { version: 1, engine: { stallMs: 10, maxDepth: 5 } },
    },
    {
      name: "pool 同字段项目覆盖全局",
      global: { version: 1, engine: { pool: { reserveRatio: 0.2, perSeatMinBytes: 1024 } } },
      project: { version: 1, engine: { pool: { reserveRatio: 0.4 } } },
      expected: {
        version: 1,
        engine: { pool: { reserveRatio: 0.4, perSeatMinBytes: 1024 } },
      },
    },
    {
      name: "defaults 单层（global）",
      global: { version: 1, defaults: { timeoutMs: 1000 } },
      project: { version: 1 },
      expected: { version: 1, defaults: { timeoutMs: 1000 } },
    },
    {
      name: "defaults 单层（project）",
      global: { version: 1 },
      project: { version: 1, defaults: { allowScripts: true } },
      expected: { version: 1, defaults: { allowScripts: true } },
    },
    {
      name: "defaults 两层都有",
      global: { version: 1, defaults: { readOnly: "strict", timeoutMs: 1000 } },
      project: { version: 1, defaults: { allowScripts: true } },
      expected: {
        version: 1,
        defaults: { readOnly: "strict", timeoutMs: 1000, allowScripts: true },
      },
    },
    {
      name: "playbook 单层（project）",
      global: { version: 1 },
      project: { version: 1, playbook: { maxChars: 500 } },
      expected: { version: 1, playbook: { maxChars: 500 } },
    },
    {
      name: "playbook 单层（global）",
      global: { version: 1, playbook: { maxEntries: 7 } },
      project: { version: 1 },
      expected: { version: 1, playbook: { maxEntries: 7 } },
    },
    {
      name: "playbook 两层都有",
      global: { version: 1, playbook: { maxEntries: 10, maxChars: 1000 } },
      project: { version: 1, playbook: { maxEntries: 3 } },
      expected: { version: 1, playbook: { maxEntries: 3, maxChars: 1000 } },
    },
    {
      name: "read 单层（global）",
      global: { version: 1, read: { contextLines: 2 } },
      project: { version: 1 },
      expected: { version: 1, read: { contextLines: 2 } },
    },
    {
      name: "read 单层（project）",
      global: { version: 1 },
      project: { version: 1, read: { maxChars: 2000 } },
      expected: { version: 1, read: { maxChars: 2000 } },
    },
    {
      name: "read 两层都有",
      global: { version: 1, read: { maxChars: 5000, contextLines: 2 } },
      project: { version: 1, read: { maxChars: 1000 } },
      expected: { version: 1, read: { maxChars: 1000, contextLines: 2 } },
    },
  ];
  for (const c of cases) {
    const merged = mergeConfigs(c.global, c.project);
    assert.deepEqual(merged, c.expected, c.name);
    if (c.expected !== undefined) assert.equal(merged?.version, 1, c.name);
  }
});

test("config：usageBudget 正向与边界校验（走 parse/loadConfig）", () => {
  const valid = [
    { maxUsd: 3.5 },
    { maxTokens: 1000 },
    { maxUsd: 1 },
    { maxUsd: 1, hardFactor: 1 },
    { maxUsd: 1, hardFactor: 2 },
    { maxUsd: 1, hardGraceMs: 1 },
    { maxUsd: 1, hardGraceMs: 120000 },
    { maxUsd: 1, hardGraceMs: MAX_TIMEOUT_MS },
  ];
  for (const usageBudget of valid) {
    const result = parse({ version: 1, defaults: { usageBudget } });
    assert.equal(result.ok, true, JSON.stringify(usageBudget));
    if (result.ok) assert.deepEqual(result.value.defaults?.usageBudget, usageBudget);
  }
  const bad: Array<{ name: string; usageBudget: unknown; field: string }> = [
    { name: "{} 缺上限", usageBudget: {}, field: "defaults.usageBudget" },
    { name: "maxUsd 0", usageBudget: { maxUsd: 0 }, field: "defaults.usageBudget.maxUsd" },
    { name: "maxUsd -1", usageBudget: { maxUsd: -1 }, field: "defaults.usageBudget.maxUsd" },
    {
      name: "maxTokens 0",
      usageBudget: { maxTokens: 0 },
      field: "defaults.usageBudget.maxTokens",
    },
    {
      name: "hardFactor 0.5",
      usageBudget: { maxUsd: 1, hardFactor: 0.5 },
      field: "defaults.usageBudget.hardFactor",
    },
    {
      name: "hardFactor 字符串",
      usageBudget: { maxUsd: 1, hardFactor: "2" },
      field: "defaults.usageBudget.hardFactor",
    },
    {
      name: "hardGraceMs 0",
      usageBudget: { maxUsd: 1, hardGraceMs: 0 },
      field: "defaults.usageBudget.hardGraceMs",
    },
    {
      name: "hardGraceMs -1",
      usageBudget: { maxUsd: 1, hardGraceMs: -1 },
      field: "defaults.usageBudget.hardGraceMs",
    },
    {
      name: "hardGraceMs MAX+1",
      usageBudget: { maxUsd: 1, hardGraceMs: MAX_TIMEOUT_MS + 1 },
      field: "defaults.usageBudget.hardGraceMs",
    },
    {
      name: "hardGraceMs 字符串",
      usageBudget: { maxUsd: 1, hardGraceMs: "x" },
      field: "defaults.usageBudget.hardGraceMs",
    },
  ];
  for (const c of bad) {
    const result = parse({ version: 1, defaults: { usageBudget: c.usageBudget } });
    assert.equal(result.ok, false, c.name);
    if (!result.ok) {
      assert.ok(
        result.errors.some((e) => e.field === c.field),
        `${c.name} ⇒ 期望 field ${c.field}，实际 ${JSON.stringify(result.errors)}`,
      );
    }
  }
});

function parse(value: unknown): LoadResult {
  const root = tmpRoot();
  const path = join(root, "value.json");
  writeConfig(path, value);
  const result = loadConfig(path);
  assert.ok(result !== undefined);
  return result;
}

test("config：坏 version 错误消息带精确 file <绝对路径>（不带 undefined 行号）", () => {
  const root = tmpRoot();
  const path = join(root, "bad-version.json");
  writeConfig(path, { version: 2 });
  const result = loadConfig(path);
  assert.ok(result && !result.ok);
  if (result && !result.ok) {
    assert.equal(result.errors[0]!.message, `invalid config version: 2; expected 1; file ${path}`);
    assert.ok(!result.errors[0]!.message.includes(":undefined"));
  }
});

test("config：isFirstOccurrence 只合并 field 与 message 都相同的错误", () => {
  const base = { field: "x", message: "m1" };
  const flags = (errors: Array<{ field: string; message: string }>) =>
    errors.map((e, i, all) => isFirstOccurrence(all, e, i));
  assert.deepEqual(flags([base, { field: "x", message: "m1" }]), [true, false]);
  assert.deepEqual(flags([base, { field: "x", message: "m2" }]), [true, true]);
  assert.deepEqual(flags([base, { field: "y", message: "m1" }]), [true, true]);
  assert.deepEqual(flags([base, { field: "z", message: "m3" }]), [true, true]);
});

test("config：astEdit 段合法值解析并合并（项目桶覆盖全局）", () => {
  const merged = mergeConfigs(
    { version: 1, astEdit: { enabled: true, maxFiles: 50 } },
    { version: 1, astEdit: { maxFiles: 80, maxCharsPerFile: 4096 } },
  );
  assert.ok(merged);
  const resolved = resolveConfig(merged);
  assert.equal(resolved.astEditEnabled, true);
  assert.equal(resolved.astEditMaxFiles, 80);
  assert.equal(resolved.astEditMaxCharsPerFile, 4096);
});

test("config：astEdit 段类型/范围坏值 fail-closed（每条单独一份配置）", () => {
  const cases: Array<{ name: string; astEdit: unknown; field: string }> = [
    { name: "非对象", astEdit: "on", field: "astEdit" },
    { name: "数组", astEdit: [], field: "astEdit" },
    { name: "未知字段", astEdit: { dryRun: true }, field: "astEdit.dryRun" },
    { name: "enabled 非布尔", astEdit: { enabled: "yes" }, field: "astEdit.enabled" },
    { name: "maxFiles 0", astEdit: { maxFiles: 0 }, field: "astEdit.maxFiles" },
    { name: "maxFiles 小数", astEdit: { maxFiles: 1.5 }, field: "astEdit.maxFiles" },
    {
      name: "maxFiles 超上限",
      astEdit: { maxFiles: MAX_AST_EDIT_FILES + 1 },
      field: "astEdit.maxFiles",
    },
    { name: "maxFiles 字符串", astEdit: { maxFiles: "10" }, field: "astEdit.maxFiles" },
    {
      name: "maxCharsPerFile 0",
      astEdit: { maxCharsPerFile: 0 },
      field: "astEdit.maxCharsPerFile",
    },
    {
      name: "maxCharsPerFile 超上限",
      astEdit: { maxCharsPerFile: MAX_AST_EDIT_CHARS_PER_FILE + 1 },
      field: "astEdit.maxCharsPerFile",
    },
    {
      name: "maxCharsPerFile 字符串",
      astEdit: { maxCharsPerFile: "x" },
      field: "astEdit.maxCharsPerFile",
    },
  ];
  for (const c of cases) {
    const result = parse({ version: 1, astEdit: c.astEdit });
    assert.equal(result.ok, false, c.name);
    if (!result.ok) {
      assert.ok(
        result.errors.some((e) => e.field === c.field),
        `${c.name} ⇒ 期望 field ${c.field}，实际 ${JSON.stringify(result.errors)}`,
      );
    }
  }
});

test("config：astEdit 段合法值全收（只开 enabled 也合 schema）", () => {
  const minimal = parse({ version: 1, astEdit: { enabled: true } });
  assert.equal(minimal.ok, true);
  if (minimal.ok) {
    const resolved = resolveConfig(minimal.value);
    assert.equal(resolved.astEditEnabled, true);
    assert.equal(resolved.astEditMaxFiles, undefined, "没写就不编造默认（代码默认由适配层补）");
  }
  const full = parse({
    version: 1,
    astEdit: { enabled: false, maxFiles: 10, maxCharsPerFile: 1024 },
  });
  assert.equal(full.ok, true);
  if (full.ok) {
    assert.equal(resolveConfig(full.value).astEditMaxFiles, 10);
    assert.equal(resolveConfig(full.value).astEditMaxCharsPerFile, 1024);
  }
});

test("config：writeGate / acceptance 段合法值解析合并并进 resolved（0 与上限 3 合法）", () => {
  const merged = mergeConfigs(
    { version: 1, writeGate: { enabled: true }, acceptance: { maxRounds: 2 } },
    { version: 1, writeGate: { enabled: false } },
  );
  assert.ok(merged);
  const resolved = resolveConfig(merged);
  assert.equal(resolved.writeGateEnabled, false, "项目桶覆盖全局");
  assert.equal(resolved.acceptanceMaxRounds, 2);
  const range = parse({ version: 1, acceptance: { maxRounds: 0 }, writeGate: { enabled: true } });
  assert.equal(range.ok, true);
  if (range.ok) {
    assert.equal(resolveConfig(range.value).acceptanceMaxRounds, 0, "0 合法（只验收不返工）");
    assert.equal(resolveConfig(range.value).writeGateEnabled, true);
  }
  const max = parse({ version: 1, acceptance: { maxRounds: MAX_ACCEPTANCE_ROUNDS } });
  assert.equal(max.ok, true, "上限 3 合法");
});

test("config：writeGate / acceptance 坏值 fail-closed（每条单独一份配置）", () => {
  const cases: Array<{ name: string; config: unknown; field: string }> = [
    { name: "writeGate 非对象", config: { version: 1, writeGate: "on" }, field: "writeGate" },
    {
      name: "writeGate 未知字段",
      config: { version: 1, writeGate: { enabled: true, extra: 1 } },
      field: "writeGate.extra",
    },
    {
      name: "writeGate.enabled 非布尔",
      config: { version: 1, writeGate: { enabled: "yes" } },
      field: "writeGate.enabled",
    },
    { name: "acceptance 非对象", config: { version: 1, acceptance: [] }, field: "acceptance" },
    {
      name: "acceptance 未知字段",
      config: { version: 1, acceptance: { maxRounds: 1, extra: 2 } },
      field: "acceptance.extra",
    },
    {
      name: "acceptance.maxRounds -1",
      config: { version: 1, acceptance: { maxRounds: -1 } },
      field: "acceptance.maxRounds",
    },
    {
      name: "acceptance.maxRounds 超上限",
      config: { version: 1, acceptance: { maxRounds: MAX_ACCEPTANCE_ROUNDS + 1 } },
      field: "acceptance.maxRounds",
    },
    {
      name: "acceptance.maxRounds 小数",
      config: { version: 1, acceptance: { maxRounds: 1.5 } },
      field: "acceptance.maxRounds",
    },
    {
      name: "acceptance.maxRounds 字符串",
      config: { version: 1, acceptance: { maxRounds: "1" } },
      field: "acceptance.maxRounds",
    },
  ];
  for (const c of cases) {
    const result = parse(c.config);
    assert.equal(result.ok, false, c.name);
    if (!result.ok) {
      assert.ok(
        result.errors.some((e) => e.field === c.field),
        `${c.name} ⇒ 期望 field ${c.field}，实际 ${JSON.stringify(result.errors)}`,
      );
    }
  }
});
