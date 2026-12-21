import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  getConfigField,
  loadConfig,
  setConfigField,
  verifyWrittenValue,
  writeConfigField,
} from "../src/core/config.ts";

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "dispatch-config-write-"));
}

function read(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function write(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

test("config set：文件不存在时新建含 version:1 的文件，字段按点路径写入", () => {
  const root = tmpRoot();
  const target = join(root, "config.json");
  const result = writeConfigField(target, undefined, false, "engine.stallMs", 300000);
  assert.equal(result.ok, true);
  assert.equal(read(target).version, 1);
  assert.equal(getConfigField(read(target), "engine.stallMs"), 300000);
  assert.equal(existsSync(target + ".bak"), false, "新建不产生备份");
});

test("config set：改值保留另一字段，version 不能被 set 改掉", () => {
  const root = tmpRoot();
  const target = join(root, "config.json");
  write(target, { version: 1, engine: { stallMs: 1, maxDepth: 3 } });
  const ok = writeConfigField(target, undefined, false, "engine.stallMs", 42);
  assert.equal(ok.ok, true);
  assert.equal(getConfigField(read(target), "engine.stallMs"), 42);
  assert.equal(getConfigField(read(target), "engine.maxDepth"), 3, "没碰的字段留着");
  const bad = writeConfigField(target, undefined, false, "version", 2);
  assert.equal(bad.ok, false);
  if (!bad.ok)
    assert.match(bad.errors[0]!.message, /version 字段不能改/, "拒绝理由就是 version 不可改");
  assert.equal(read(target).version, 1, "version 仍是 1");
});

test("config set：写前先整体校验，坏值拒绝写（目标文件原样）", () => {
  const root = tmpRoot();
  const target = join(root, "config.json");
  write(target, { version: 1, engine: { stallMs: 5 } });
  const before = readFileSync(target, "utf8");
  const bad = writeConfigField(target, undefined, false, "engine.stallMs", -1);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.errors.map((e) => e.message).join("\n"), /stallMs/);
  assert.equal(readFileSync(target, "utf8"), before, "校验不过不落文件");
});

test("config set：未知字段拒绝，复用 core 的白名单", () => {
  const root = tmpRoot();
  const target = join(root, "project.json");
  const other = join(root, "global.json");
  write(other, { version: 1 });
  write(target, { version: 1 });
  // 顶层未知字段：合并会把它丢掉，只有写前校验单文件这一层能拦住它。
  const bad = writeConfigField(target, other, true, "noSuchField", 1);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.errors.map((e) => e.message).join("\n"), /unknown field/);
  assert.equal(existsSync(target + ".bak"), false, "校验不过不备份也不写");
});

test("config set：写前先合并另一层校验，跨层冲突拒绝写", () => {
  const root = tmpRoot();
  const target = join(root, "project.json");
  const other = join(root, "global.json");
  write(other, { version: 1, defaults: { timeoutMs: 100 } });
  write(target, { version: 1 });
  const bad = writeConfigField(target, other, true, "defaults.timeoutMs", 0);
  assert.equal(bad.ok, false);
  assert.equal(read(target).defaults, undefined, "目标文件没被改");
});

test("config set：目标已存在时先备份成 .bak（覆盖旧 bak），再原子写", () => {
  const root = tmpRoot();
  const target = join(root, "config.json");
  write(target, { version: 1, engine: { stallMs: 1 } });
  write(target + ".bak", { version: 1, engine: { stallMs: 777 } });
  const beforeIno = statSync(target).ino;
  const ok = writeConfigField(target, undefined, false, "engine.stallMs", 9);
  assert.equal(ok.ok, true);
  assert.ok(existsSync(target + ".bak"), "写前必须备份");
  assert.equal(getConfigField(read(target + ".bak"), "engine.stallMs"), 1, "bak 是写前的旧内容");
  assert.equal(existsSync(target + ".tmp"), false, "tmp 被 rename 掉了");
  assert.notEqual(statSync(target).ino, beforeIno, "原子写：rename 换了 inode，不是原地覆盖");
  const reread = loadConfig(target);
  assert.ok(reread?.ok);
  assert.equal(getConfigField(reread.ok ? reread.value : undefined, "engine.stallMs"), 9);
});

test("config set：写后读回核对，目标字段等于写入值", () => {
  const root = tmpRoot();
  const target = join(root, "config.json");
  const ok = writeConfigField(target, undefined, false, "defaults.allowScripts", true);
  assert.equal(ok.ok, true);
  const again = loadConfig(target);
  assert.ok(again?.ok);
  assert.equal(getConfigField(again.ok ? again.value : undefined, "defaults.allowScripts"), true);
});

// setConfigField 不改入参（纯函数）；getConfigField 在非对象路径上安全返回 undefined。
test("config set：写后读回不一致时报错（读回核对能被验红）", () => {
  const errors = verifyWrittenValue(
    { ok: true, value: { version: 1, engine: { stallMs: 1 } } },
    "engine.stallMs",
    999,
    "config.json",
  );
  assert.ok(errors.length > 0);
  assert.match(errors[0]!.message, /写后读回不一致/);
  assert.deepEqual(
    verifyWrittenValue(
      { ok: true, value: { version: 1, engine: { stallMs: 999 } } },
      "engine.stallMs",
      999,
      "config.json",
    ),
    [],
  );
});

test("config set：project scope 且无 global 文件（otherPath 不存在或 undefined）也成功", () => {
  const root = tmpRoot();
  const target = join(root, "project.json");
  const missing = join(root, "missing-global.json");
  const withMissing = writeConfigField(target, missing, true, "engine.stallMs", 42);
  assert.equal(withMissing.ok, true);
  const written = read(target);
  assert.equal(written.version, 1);
  assert.equal(getConfigField(written, "engine.stallMs"), 42);
  const second = join(root, "project2.json");
  const withUndefined = writeConfigField(second, undefined, true, "engine.maxDepth", 2);
  assert.equal(withUndefined.ok, true);
  assert.equal(getConfigField(read(second), "engine.maxDepth"), 2);
});

test("config set：读回不到文件时要报错且带文件名", () => {
  const errors = verifyWrittenValue(undefined, "engine.stallMs", 1, "config.json");
  assert.equal(errors.length, 1);
  assert.match(errors[0]!.message, /写后读不到文件/);
  assert.match(errors[0]!.message, /config\.json/);
});

test("config set：目标文件本身已是坏配置时拒绝写（不悄悄覆盖坏文件）", () => {
  const root = tmpRoot();
  const target = join(root, "config.json");
  write(target, { version: 2 });
  const before = readFileSync(target, "utf8");
  const bad = writeConfigField(target, undefined, false, "engine.stallMs", 1);
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.match(bad.errors.map((e) => e.message).join("\n"), /invalid config version/);
  }
  assert.equal(readFileSync(target, "utf8"), before, "坏文件原样保留");
});

test("config set：点路径中间层是非对象（字符串 / 数组）时新建对象，不展开原值", () => {
  const fromString = setConfigField({ version: 1, x: "ab" }, "x.y", 1);
  assert.deepEqual(getConfigField(fromString, "x"), { y: 1 });
  const fromArray = setConfigField({ version: 1, list: [1, 2] }, "list.y", 1);
  assert.deepEqual(getConfigField(fromArray, "list"), { y: 1 });
});

test("config set：global scope 坏值只报一次（written 与 merged 同一对象时不去重会重复）", () => {
  const root = tmpRoot();
  const target = join(root, "config.json");
  write(target, { version: 1 });
  const bad = writeConfigField(target, undefined, false, "engine.maxDepth", 0);
  assert.equal(bad.ok, false);
  if (bad.ok) return;
  const key = bad.errors.map((e) => e.field + "|" + e.message);
  assert.equal(key.length, new Set(key).size, "同一条错误只出现一次");
  assert.equal(key.length, 1, "global 下这条错误恰好一条");
});

test("config set：project scope 另一层坏配置的各条错误都保留（跨层真实错误不被误删）", () => {
  const root = tmpRoot();
  const target = join(root, "project.json");
  const other = join(root, "global.json");
  // 全局层两条不同错误：version 与 stallMs。项目层合法。
  write(other, { version: 2, engine: { stallMs: -1 } });
  write(target, { version: 1 });
  const bad = writeConfigField(target, other, true, "engine.maxDepth", 0);
  assert.equal(bad.ok, false);
  if (bad.ok) return;
  const messages = bad.errors.map((e) => e.message).join("\n");
  assert.match(messages, /version/, "全局层 version 错误要留住");
  assert.match(messages, /stallMs/, "全局层 stallMs 错误也要留住");
});
test("config set：同一文件里不同字段的错误都保留（去重不误删真实错误）", () => {
  const root = tmpRoot();
  const target = join(root, "config.json");
  write(target, { version: 1 });
  // 一次 set 造两条不同错误：maxUsd 与 hardFactor 各一条，去重不应误删其中任何一条。
  const bad = writeConfigField(target, undefined, false, "defaults.usageBudget", {
    maxUsd: -1,
    hardFactor: 0,
  });
  assert.equal(bad.ok, false);
  if (bad.ok) return;
  const messages = bad.errors.map((e) => e.message).join("\n");
  assert.match(messages, /usageBudget\.maxUsd/, "maxUsd 的错要留住");
  assert.match(messages, /usageBudget\.hardFactor/, "hardFactor 的错要留住");
});

test("config set：纯函数不改入参；点路径读遇到非对象返回 undefined", () => {
  const raw = { version: 1, engine: { stallMs: 1 } } as Record<string, unknown>;
  const out = setConfigField(raw, "engine.stallMs", 2);
  assert.equal(getConfigField(raw, "engine.stallMs"), 1, "入参没被改");
  assert.equal(getConfigField(out, "engine.stallMs"), 2);
  assert.equal(getConfigField({ engine: 1 }, "engine.stallMs"), undefined);
  assert.equal(getConfigField({ engine: null }, "engine.stallMs"), undefined, "null 中间层不抛");
  assert.equal(getConfigField({ list: [1, 2] }, "list.0"), undefined, "数组不当对象读");
});
