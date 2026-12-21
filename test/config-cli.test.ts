import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { MAX_CONFIG_BYTES } from "../src/core/config.ts";

// CLI 层：退出码是给 CI 用的契约。真 HOME + 真文件读写，不用 dist（源码改了测试要跟着变）。
const root = fileURLToPath(new URL("../", import.meta.url));

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "src/bin/config.ts", ...args],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR },
    },
  );
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

function withHome(fn: (home: string, rootDir: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "cfg-cli-test-"));
  const old = process.env.HOME;
  process.env.HOME = home;
  try {
    fn(home, join(home, ".pi", "dispatch"));
  } finally {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
  }
}

function write(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

test("CLI config get：文件不存在提示后退出 0；有文件打印原文", () => {
  // 直接 import src 常量：让变异跑器把本文件一起复制进变异沙箱（否则子进程读的是未变异的源码）。
  assert.equal(MAX_CONFIG_BYTES, 64 * 1024);
  withHome((_home, rootDir) => {
    const missing = run(["get"]);
    assert.equal(missing.status, 0);
    assert.match(missing.stdout, /没有配置文件/);
    const global = join(rootDir, "config.json");
    write(global, { version: 1, engine: { stallMs: 7 } });
    const got = run(["get"]);
    assert.equal(got.status, 0);
    assert.equal(JSON.parse(got.stdout).engine.stallMs, 7);
    write(global, { version: 2 });
    const bad = run(["get"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /invalid config version/);
  });
});

test("CLI config set：新建 / 改值 / 备份 / 原子写 / 读回", () => {
  withHome((_home, rootDir) => {
    const global = join(rootDir, "config.json");
    const created = run(["set", "engine.stallMs", "300000"]);
    assert.equal(created.status, 0);
    assert.equal(JSON.parse(readFileSync(global, "utf8")).version, 1);
    assert.equal(JSON.parse(readFileSync(global, "utf8")).engine.stallMs, 300000);
    const changed = run(["set", "defaults.allowScripts", "true"]);
    assert.equal(changed.status, 0);
    const after = JSON.parse(readFileSync(global, "utf8"));
    assert.equal(after.defaults.allowScripts, true);
    assert.equal(after.engine.stallMs, 300000, "没碰的字段留住");
    const bak = JSON.parse(readFileSync(global + ".bak", "utf8"));
    assert.equal(bak.defaults, undefined, "bak 是写前的那份");
  });
});

test("CLI config set：坏值 / 未知字段拒绝写，退出 1 且目标不变", () => {
  withHome((_home, rootDir) => {
    const global = join(rootDir, "config.json");
    write(global, { version: 1, engine: { stallMs: 5 } });
    const before = readFileSync(global, "utf8");
    const bad = run(["set", "engine.stallMs", "--", "-1"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /stallMs/);
    assert.equal(readFileSync(global, "utf8"), before);
    const unknown = run(["set", "engine.nope", "1"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown field/);
  });
});

test("CLI config set：version 不能被改，退出 1", () => {
  withHome((_home, rootDir) => {
    const global = join(rootDir, "config.json");
    write(global, { version: 1 });
    const bad = run(["set", "version", "2"]);
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(readFileSync(global, "utf8")).version, 1);
  });
});

test("CLI config validate：OK 退 0，坏配置退 1，不写文件", () => {
  withHome((_home, rootDir) => {
    const global = join(rootDir, "config.json");
    const missing = run(["validate"]);
    assert.equal(missing.status, 0, "没文件也不算坏配置");
    write(global, { version: 1, engine: { stallMs: 3 } });
    const good = run(["validate"]);
    assert.equal(good.status, 0);
    assert.match(good.stdout, /engine.stallMs OK/);
    write(global, { version: 2 });
    const before = readFileSync(global, "utf8");
    const bad = run(["validate"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /invalid config version/);
    assert.equal(readFileSync(global, "utf8"), before, "validate 不改文件");
  });
});

test("CLI config：--scope project 定位项目桶，项目覆盖 global", () => {
  withHome((home, rootDir) => {
    const project = join(home, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
    // --project 用真实路径；桶编码与扩展/playbook CLI 同一套。
    const set = run(["set", "engine.stallMs", "99", "--scope", "project", "--project", project]);
    assert.equal(set.status, 0);
    const global = join(rootDir, "config.json");
    write(global, { version: 1, engine: { stallMs: 1 } });
    // 项目桶覆盖全局，set 的整体校验按合并结果做（这里两边都合法）。
    const got = run(["get", "--scope", "project", "--project", project]);
    assert.equal(got.status, 0);
    assert.equal(JSON.parse(got.stdout).engine.stallMs, 99);
    const globalGet = run(["get", "--scope", "global"]);
    assert.equal(JSON.parse(globalGet.stdout).engine.stallMs, 1);
  });
});
