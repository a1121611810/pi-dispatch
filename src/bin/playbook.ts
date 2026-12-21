// playbook CLI：维护项目经验手册（<桶>/playbook.md）。
//
// 退出码（给 CI 用，必须稳定）：
//   0  成功
//   1  格式错误（check / prune / refresh 撞到坏文件，行号已报）或 read 时文件不存在
//   2  用法错误（不认识的子命令 / 缺参数）
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadDispatchConfig, resolveConfig } from "../core/config.ts";
import { findProjectRoot } from "../core/storage/paths.ts";
import { parsePlaybook, type PlaybookCap } from "../playbook/format.ts";
import {
  defaultRootDir,
  playbookPaths,
  PlaybookFormatError,
  type PlaybookPaths,
  prunePlaybook,
  refreshPlaybook,
  resolvePlaybookCap,
} from "../playbook/refresh.ts";

const USAGE = `用法：playbook <refresh|read|prune|check> [--project <path>]

  refresh  从历史派发记录重刷统计条目（## manual 节原样保留），按上限裁好落盘
  read     打印当前 playbook.md
  prune    不重新统计，只把现有文件按上限重裁（上限 = config 的 playbook 段，没配就是 20 条 / 2000 字符）
  check    校验 playbook.md 格式；格式错误报行号

  --project  项目路径（默认当前目录；桶按项目根定位，与扩展同一个桶）`;

function fail(message: string, code: number): never {
  console.error(message);
  process.exit(code);
}

function reportFormatError(error: PlaybookFormatError): never {
  console.error(error.message);
  process.exit(1);
}

/**
 * cap 的来源：读同一份 config（全局 <根>/config.json + 项目桶 <根>/<桶>/config.json），
 * 走 core/config.ts 的同一个 resolver——CLI 与会话工具口径不许各写一套。
 * 坏配置 ⇒ 退 1（不静默用默认值）。
 */
function loadCap(rootDir: string, paths: PlaybookPaths): Partial<PlaybookCap> {
  const result = loadDispatchConfig(
    join(rootDir, "config.json"),
    join(paths.bucketDir, "config.json"),
  );
  if (!result.ok) {
    console.error(result.errors.map((error) => error.message).join("\n"));
    process.exit(1);
  }
  return resolvePlaybookCap(resolveConfig(result.config));
}

function main(): void {
  const args = (() => {
    try {
      return parseArgs({
        allowPositionals: true,
        options: { project: { type: "string" } },
      });
    } catch (error) {
      fail(`${(error as Error).message}\n\n${USAGE}`, 2);
    }
  })();
  const [command, ...extra] = args.positionals;
  if (!command || extra.length > 0 || !["refresh", "read", "prune", "check"].includes(command)) {
    fail(USAGE, 2);
  }
  const projectRoot = findProjectRoot(resolve(args.values.project ?? process.cwd()));
  const rootDir = defaultRootDir();
  const paths = playbookPaths(rootDir, projectRoot);

  if (command === "refresh") {
    try {
      const result = refreshPlaybook(paths.recordsDir, paths.playbookPath, loadCap(rootDir, paths));
      console.log(
        `已重刷 ${result.path}：记录 ${result.totalRecords} 条 · 统计组 ${result.groups} · ` +
          `手动条目保留 ${result.manualKept} · 入选 ${result.selected} · 裁掉 ${result.dropped}`,
      );
    } catch (error) {
      if (error instanceof PlaybookFormatError) reportFormatError(error);
      throw error;
    }
    return;
  }
  if (command === "read") {
    if (!existsSync(paths.playbookPath)) {
      fail(`（还没有 playbook：${paths.playbookPath}——先跑 playbook refresh）`, 1);
    }
    process.stdout.write(readFileSync(paths.playbookPath, "utf8"));
    return;
  }
  if (command === "prune") {
    if (!existsSync(paths.playbookPath)) {
      fail(`（还没有 playbook：${paths.playbookPath}——先跑 playbook refresh）`, 1);
    }
    try {
      const result = prunePlaybook(paths.recordsDir, paths.playbookPath, loadCap(rootDir, paths));
      console.log(`已重裁 ${result.path}：保留 ${result.kept} 条 · 裁掉 ${result.dropped} 条`);
    } catch (error) {
      if (error instanceof PlaybookFormatError) reportFormatError(error);
      throw error;
    }
    return;
  }
  // check
  if (!existsSync(paths.playbookPath)) {
    fail(`（还没有 playbook：${paths.playbookPath}——先跑 playbook refresh）`, 1);
  }
  const parsed = parsePlaybook(readFileSync(paths.playbookPath, "utf8"));
  if (!parsed.ok) {
    for (const error of parsed.errors) console.error(`第 ${error.line} 行：${error.message}`);
    process.exit(1);
  }
  const manual = parsed.entries.filter((entry) => entry.kind === "manual").length;
  console.log(
    `格式 OK：${paths.playbookPath}（手动 ${manual} 条 · 统计 ${parsed.entries.length - manual} 条）`,
  );
}

main();
