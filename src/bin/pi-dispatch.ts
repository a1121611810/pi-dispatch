// `pi-dispatch` 命令行入口：装完第一个该敲的命令。
//
// 子命令：demo（默认，零配置、不调模型、不开网络，用包里的审计引擎现场对两份样张下判词）、
// audit（原样透传给同级的 session-audit CLI）与 mcp（stdio MCP server 透传）。退出码：0 成功，2 用法错误。
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { demoJson, renderDemo, type DemoSelection } from "./demo.ts";
import { runInit } from "./init.ts";
import type { Theme } from "./verdict-card.ts";

const USAGE = `用法：pi-dispatch <子命令> [选项]

  demo                       一屏对比：内置老实与谎报两份样例，判词由审计引擎现场算出
  audit                      审一份会话日志（省略文件或 --format 时自动识别；参数与离线审计 CLI 相同）
  mcp                        启动 stdio MCP server（工具 audit_session，stdio 由本进程直接继承）
  init                       非交互配置四入口（--link-cli / --mcp / --skill / --local / --dry-run / --force）
  --case <both|liar|honest>  默认 both 一屏对比；liar / honest 看该样张的完整判词卡
  --width <48..100>          排版宽度（默认终端宽度，认不到或窄于 48 列时自动收窄）
  --theme <dark|light>       配色主题（默认 dark；浅色终端配 light）
  --color / --no-color       强制开关颜色（默认 TTY 且未设 NO_COLOR 时开）
  --json                     把样张的真实审计结果原样输出为 JSON（不画卡）
  -h, --help                 显示这段说明

示例：
  npx @goodali/pi-dispatch demo
  npx @goodali/pi-dispatch demo --case honest --theme light
  npx @goodali/pi-dispatch demo --json`;

const CASES: readonly DemoSelection[] = ["both", "liar", "honest"];
const THEMES: readonly Theme[] = ["dark", "light"];

interface Parsed {
  help: boolean;
  color: boolean;
  which: DemoSelection;
  width?: number;
  theme: Theme;
  json: boolean;
}
type ParseResult = Parsed | { error: string };

function flagErrorReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const unknown = /Unknown option '([^']+)'/.exec(message);
  if (unknown) return `不认识的选项：${unknown[1]}`;
  const missing = /Option '([^']+)' argument missing/.exec(message);
  if (missing) return `选项缺参数：${missing[1]}`;
  return `参数写法不认识：${message.split("\n")[0] ?? message}`;
}

function parse(argv: string[], isTty: boolean, env: NodeJS.ProcessEnv): ParseResult {
  let values: {
    help?: boolean;
    color?: boolean;
    "no-color"?: boolean;
    case?: string;
    width?: string;
    theme?: string;
    json?: boolean;
  };
  let positionals: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        color: { type: "boolean", default: false },
        "no-color": { type: "boolean", default: false },
        case: { type: "string" },
        width: { type: "string" },
        theme: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch (error) {
    return { error: flagErrorReason(error) };
  }
  if (values.help === true)
    return { help: true, color: false, which: "both", theme: "dark", json: false };
  const command = positionals[0] ?? "demo";
  if (command !== "demo")
    return { error: `未知子命令：${command}（可用子命令：demo、audit、mcp、init）` };
  if (positionals.length > 1) return { error: `多余的参数：${positionals.slice(1).join(" ")}` };
  const which = (values.case ?? "both") as DemoSelection;
  if (!CASES.includes(which)) return { error: `--case 只认 both|liar|honest：${values.case}` };
  let width: number | undefined;
  if (values.width !== undefined) {
    const n = Number(values.width);
    if (!Number.isInteger(n) || n < 48 || n > 100)
      return { error: `--width 需要 48..100 的整数：${values.width}` };
    width = n;
  }
  const theme = (values.theme ?? "dark") as Theme;
  if (!THEMES.includes(theme)) return { error: `--theme 只认 dark|light：${values.theme}` };
  if (values.color === true && values["no-color"] === true)
    return { error: "--color 和 --no-color 只能给一个" };
  const color =
    values["no-color"] === true
      ? false
      : values.color === true
        ? true
        : isTty && (env.NO_COLOR ?? "") === "";
  return {
    help: false,
    color,
    which,
    theme,
    json: values.json === true,
    ...(width !== undefined ? { width } : {}),
  };
}

function runAuditPassthrough(args: string[]): number {
  const isTs = import.meta.url.endsWith(".ts");
  const script = new URL(isTs ? "./session-audit.ts" : "./session-audit.js", import.meta.url);
  const argv = isTs
    ? ["--experimental-strip-types", fileURLToPath(script), ...args]
    : [fileURLToPath(script), ...args];
  const result = spawnSync(process.execPath, argv, { stdio: "inherit", env: process.env });
  return result.status ?? 2;
}

async function runMcpPassthrough(): Promise<number> {
  const isTs = import.meta.url.endsWith(".ts");
  const script = new URL(isTs ? "./mcp.ts" : "./mcp.js", import.meta.url);
  const argv = isTs
    ? ["--experimental-strip-types", fileURLToPath(script)]
    : [fileURLToPath(script)];
  return await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, argv, { stdio: "inherit", env: process.env });
    const forward = (signal: NodeJS.Signals): void => {
      child.kill(signal);
    };
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    const cleanup = (): void => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
    };
    child.on("error", (error) => {
      cleanup();
      console.error(error.message);
      resolve(1);
    });
    child.on("close", (code) => {
      cleanup();
      resolve(code ?? 1);
    });
  });
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === "audit") return runAuditPassthrough(argv.slice(1));
  if (argv[0] === "mcp") return await runMcpPassthrough();
  if (argv[0] === "init") return runInit(argv.slice(1));
  const stdout = process.stdout;
  const parsed = parse(argv, Boolean(stdout.isTTY), process.env);
  if ("error" in parsed) {
    console.error(`pi-dispatch: ${parsed.error}`);
    console.error("示例：pi-dispatch demo --width 64");
    console.error("全部选项：pi-dispatch --help");
    return 2;
  }
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  if (parsed.json) {
    console.log(JSON.stringify(demoJson(parsed.which), null, 2));
    return 0;
  }
  const terminalWidth =
    stdout.isTTY && typeof stdout.columns === "number" && stdout.columns > 0 ? stdout.columns : 80;
  console.log(
    renderDemo({
      color: parsed.color,
      which: parsed.which,
      width: parsed.width ?? terminalWidth,
      theme: parsed.theme,
    }),
  );
  return 0;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
