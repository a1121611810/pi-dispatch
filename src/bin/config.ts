// config CLI：人在终端显式读写/校验配置（高权限、低频，不注册成会话工具）。
// 退出码：0 成功；1 校验失败 / 写入失败；2 用法错误。
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  loadConfig,
  loadDispatchConfig,
  validateConfigObject,
  writeConfigField,
} from "../core/config.ts";
import { findProjectRoot } from "../core/storage/paths.ts";
import { defaultRootDir, playbookPaths } from "../playbook/refresh.ts";

const USAGE = `用法：pi-dispatch-config <get|set|validate> [参数]

  get [--scope global|project] [--project <path>]
    打印指定 scope 的原始 config；文件不存在返回提示，退出 0。
  set <dotted.field> <jsonValue> [--scope global|project] [--project <path>]
    按点路径改一个字段，值按 JSON 解析（engine.stallMs 300000 / defaults.allowScripts true）。
  validate [--scope global|project] [--project <path>]
    只校验不写，逐字段报 OK 或错误，退出 0/1。`;

function fail(message: string, code: number): never {
  console.error(message);
  process.exit(code);
}

/** 全局 = <根>/config.json；项目 = <根>/<桶>/config.json（与 playbook CLI 同一个桶定位）。 */
function configPaths(opts: { scope: string; project?: string }): { target: string; other: string } {
  const rootDir = defaultRootDir();
  const globalPath = join(rootDir, "config.json");
  const projectRoot = findProjectRoot(resolve(opts.project ?? process.cwd()));
  const projectPath = join(playbookPaths(rootDir, projectRoot).bucketDir, "config.json");
  return opts.scope === "project"
    ? { target: projectPath, other: globalPath }
    : { target: globalPath, other: projectPath };
}

function main(): void {
  const args = (() => {
    try {
      return parseArgs({
        allowPositionals: true,
        options: {
          scope: { type: "string", default: "global" },
          project: { type: "string" },
        },
      });
    } catch (error) {
      fail((error as Error).message + "\n\n" + USAGE, 2);
    }
  })();
  const [command, ...rest] = args.positionals;
  const scope = args.values.scope ?? "global";
  if (scope !== "global" && scope !== "project")
    fail("--scope 只能是 global 或 project\n\n" + USAGE, 2);
  const opts = { scope, project: args.values.project };
  const { target, other } = configPaths(opts);

  if (command === "get") {
    if (rest.length !== 0) fail(USAGE, 2);
    const loaded = loadConfig(target);
    if (loaded === undefined) {
      console.log("（没有配置文件：" + target + "）");
      return;
    }
    if (!loaded.ok) {
      for (const error of loaded.errors) console.error(error.message);
      process.exit(1);
    }
    process.stdout.write(readFileSync(target, "utf8"));
    return;
  }

  if (command === "set") {
    const [field, rawValue, ...extra] = rest;
    if (field === undefined || rawValue === undefined || extra.length !== 0) fail(USAGE, 2);
    let value: unknown;
    try {
      value = JSON.parse(rawValue);
    } catch (error) {
      fail("值不是合法 JSON：" + (error as Error).message, 2);
    }
    const result = writeConfigField(target, other, scope === "project", field!, value);
    if (!result.ok) {
      for (const error of result.errors) console.error(error.message);
      process.exit(1);
    }
    console.log("已写 " + target + "：" + field + " = " + JSON.stringify(value));
    return;
  }

  if (command === "validate") {
    if (rest.length !== 0) fail(USAGE, 2);
    const loaded = loadConfig(target);
    if (loaded === undefined) {
      console.log("（没有配置文件：" + target + "）");
      return;
    }
    if (!loaded.ok) {
      for (const error of loaded.errors) console.error(error.message);
      process.exit(1);
    }
    const errors = validateConfigObject(loaded.value, target);
    if (errors.length > 0) {
      for (const error of errors) console.error(error.message);
      process.exit(1);
    }
    // 另一层也读一遍：两层合并后仍要合法（与 set 的写前校验同一口径）。
    const both = loadDispatchConfig(
      scope === "project" ? other : target,
      scope === "project" ? target : other,
    );
    if (!both.ok) {
      for (const error of both.errors) console.error(error.message);
      process.exit(1);
    }
    const raw = loaded.value as unknown as Record<string, unknown>;
    const leaves: Array<[string, unknown]> = [];
    const walk = (value: unknown, prefix: string): void => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        if (prefix !== "") leaves.push([prefix, value]);
        return;
      }
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        walk(child, prefix === "" ? key : prefix + "." + key);
      }
    };
    walk(raw, "");
    for (const [field, value] of leaves) console.log(field + " OK = " + JSON.stringify(value));
    return;
  }

  fail(USAGE, 2);
}

main();
