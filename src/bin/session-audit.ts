// 会话审计 CLI 薄壳：解析旗标、调 runAudit、画判词卡 / --json / 纯文本。
// 判定与日志读取在 audit-runner.ts（CLI、pi 工具、MCP 共用）。
//
// 退出码（给 CI 用，必须稳定）：
//   0  verified；或 unclaimed（默认不罚，--strict 时算 1）
//   1  partial / unverified / absent
//   2  解析不了这份文件（不可读 / 一条事件都没认出来 / --format 不认识）
import { homedir } from "node:os";
import { parseArgs } from "node:util";

import { runAudit, renderPlain, type AuditFormat } from "./audit-runner.ts";
import { discoverLatestSession } from "./discover-session.ts";
import { readOpencodeSource } from "./opencode-source.ts";
import { renderVerdictCard, type Theme } from "./verdict-card.ts";

const USAGE = `用法：session-audit [<file.jsonl|opencode.db>] [--format codex|claude|pi|pi-session|kimi|minimax|omp|opencode|auto] [--cwd DIR] [--max N] [--json] [--strict] [--card|--plain] [--color|--no-color] [--theme dark|light] [--width N] [--all]

  --format  省略或为 auto 时自动识别格式（默认 auto）；不填 <file> 时按格式找最近会话
  0  verified；或 unclaimed 且没有路径/工具收据、收据未截断（只有命令收据的只读会话也退 0）
  1  partial / unverified / absent；或 unclaimed 但动过手（有路径或工具收据，或收据被截断）；--strict 时任何 unclaimed
  2  解析不了这份文件

输出：终端里默认画判词卡；管道/重定向默认是原来的纯文本（脚本照旧解析）。
  --card    强制画判词卡（管道里也画）
  --plain   强制原来的纯文本格式
  --all     判词卡列出全部自述与收据（默认各 8 行）；--json 仍是旧版记录格式
  --color / --no-color  强制开关颜色（默认 TTY 且未设 NO_COLOR 时开）
  --theme <dark|light>  判词卡配色主题（默认 dark；浅色终端配 light）
  --width <48..100>     判词卡排版宽度（默认终端宽度；窄于 48 列时自动去框折行）

opencode 还要指定会话（id 是 ses_… 随机串，用 --list 先看一眼）：
  session-audit <opencode.db> --format opencode --session <id>
  session-audit <opencode.db> --format opencode --session latest
  session-audit <opencode.db> --format opencode --list

示例：
  session-audit ./session.jsonl --format claude
  session-audit --format codex
  session-audit --format claude --card --width 64 --theme light`;

function flagErrorReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const unknown = /Unknown option '([^']+)'/.exec(message);
  if (unknown) return `不认识的选项：${unknown[1]}`;
  const missing = /Option '([^']+)' argument missing/.exec(message);
  if (missing) return `选项缺参数：${missing[1]}`;
  return `参数写法不认识：${message.split("\n")[0] ?? message}`;
}

/** 错误先说清哪一项，再给一条能跑的例子与 --help，不把整页用法盖在原因前面。 */
function flagError(message: string): void {
  console.error(`session-audit: ${message}`);
  console.error("示例：session-audit ./session.jsonl --format claude");
  console.error("全部选项：session-audit --help");
}

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string" },
        cwd: { type: "string" },
        max: { type: "string" },
        json: { type: "boolean", default: false },
        strict: { type: "boolean", default: false },
        session: { type: "string" },
        list: { type: "boolean", default: false },
        card: { type: "boolean", default: false },
        plain: { type: "boolean", default: false },
        color: { type: "boolean", default: false },
        "no-color": { type: "boolean", default: false },
        theme: { type: "string" },
        width: { type: "string" },
        all: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    flagError(flagErrorReason(error));
    return 2;
  }
  if (parsed.values.help === true) {
    console.log(USAGE);
    return 0;
  }
  if (parsed.values.card === true && parsed.values.plain === true) {
    flagError("--card 和 --plain 只能给一个");
    return 2;
  }
  if (parsed.values.color === true && parsed.values["no-color"] === true) {
    flagError("--color 和 --no-color 只能给一个");
    return 2;
  }
  let cardWidth: number | undefined;
  if (parsed.values.width !== undefined) {
    const n = Number(parsed.values.width);
    if (!Number.isInteger(n) || n < 48 || n > 100) {
      flagError(`--width 需要 48..100 的整数：${parsed.values.width}`);
      return 2;
    }
    cardWidth = n;
  }
  if (
    parsed.values.theme !== undefined &&
    parsed.values.theme !== "dark" &&
    parsed.values.theme !== "light"
  ) {
    flagError(`--theme 只认 dark|light：${parsed.values.theme}`);
    return 2;
  }
  const cardTheme: Theme = parsed.values.theme === "light" ? "light" : "dark";

  let maxReceipts: number | undefined;
  if (parsed.values.max !== undefined) {
    const max = Number(parsed.values.max);
    if (!Number.isInteger(max) || max <= 0) {
      console.error(`--max 需要正整数：${parsed.values.max}`);
      return 2;
    }
    maxReceipts = max;
  }

  const file = parsed.positionals[0];
  const rawFormat = parsed.values.format;
  if (
    parsed.values.list === true &&
    (rawFormat === undefined || rawFormat === "opencode" || rawFormat === "auto")
  ) {
    const inputPath =
      file ??
      discoverLatestSession("opencode", { home: homedir(), cwd: process.cwd() })?.target ??
      "";
    const session =
      file === undefined ? (parsed.values.session ?? "latest") : parsed.values.session;
    try {
      const source = await readOpencodeSource(inputPath, {
        ...(session !== undefined ? { session } : {}),
        list: true,
      });
      if (source.listText !== undefined) {
        console.log(
          file === undefined
            ? `来源 ${inputPath}（session: list）\n${source.listText}`
            : source.listText,
        );
        return 0;
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }

  const outcome = await runAudit({
    ...(file !== undefined ? { file } : {}),
    ...(rawFormat !== undefined ? { format: rawFormat as AuditFormat | "auto" } : {}),
    ...(parsed.values.cwd !== undefined ? { cwd: parsed.values.cwd } : {}),
    ...(parsed.values.session !== undefined ? { session: parsed.values.session } : {}),
    ...(maxReceipts !== undefined ? { maxReceipts } : {}),
    strict: parsed.values.strict === true,
  });
  if (!outcome.ok) {
    console.error(outcome.reason);
    if (outcome.hint !== undefined) console.error(outcome.hint);
    return 2;
  }

  const result = outcome.result;
  if (parsed.values.json === true) console.log(JSON.stringify(result, null, 2));
  else if (
    parsed.values.card === true ||
    (parsed.values.plain !== true && process.stdout.isTTY === true)
  ) {
    const isTty = process.stdout.isTTY === true;
    const color =
      parsed.values["no-color"] === true
        ? false
        : parsed.values.color === true
          ? true
          : isTty && (process.env.NO_COLOR ?? "") === "";
    const columns =
      isTty && typeof process.stdout.columns === "number" && process.stdout.columns > 0
        ? process.stdout.columns
        : 80;
    const commandClaims = outcome.commandClaims;
    console.log(
      renderVerdictCard(result, {
        color,
        theme: cardTheme,
        width: cardWidth ?? Math.min(columns, 100),
        ...(parsed.values.all === true ? { maxRows: Number.MAX_SAFE_INTEGER } : {}),
        ...(parsed.values.all === true ? { full: true } : {}),
        ...(commandClaims !== undefined ? { commandClaims } : {}),
      }),
    );
  } else console.log(renderPlain(result));
  return outcome.exitCode;
}

// 只设 exitCode，不调 process.exit：管道下 stdout 是异步写，硬退出会把 128 KiB 之后的
// 尾巴丢掉（kimi 一份真会话的 --json 有 300 KB，`| jq` 直接报 Unterminated string）。
main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
