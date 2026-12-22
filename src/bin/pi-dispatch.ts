// `pi-dispatch` 命令行入口：装完第一个该敲的命令。
//
// 目前只有一个子命令 demo（也是默认）：零配置、不调模型、不开网络，
// 用包里的审计引擎现场对两份样张下判词。退出码：0 成功，2 用法错误。
import { parseArgs } from "node:util";

import { renderDemo, type DemoSelection } from "./demo.ts";

const USAGE = `用法：pi-dispatch demo [--case both|liar|honest] [--color|--no-color] [--width N]

  demo                       十秒演示：拿真实收据核对一份子代理报告（判词由审计引擎现场算出）
  --case <both|liar|honest>  只跑其中一份样张（默认 both）
  --width <48..100>          排版宽度（默认终端宽度，认不到用 80）
  --color / --no-color       强制开关颜色（默认 TTY 且未设 NO_COLOR 时开）
  -h, --help                 显示这段说明`;

const CASES: readonly DemoSelection[] = ["both", "liar", "honest"];

interface Parsed {
  help: boolean;
  color: boolean;
  which: DemoSelection;
  width?: number;
}
type ParseResult = Parsed | { error: string };

function parse(argv: string[], isTty: boolean, env: NodeJS.ProcessEnv): ParseResult {
  let values: {
    help?: boolean;
    color?: boolean;
    "no-color"?: boolean;
    case?: string;
    width?: string;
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
      },
    });
    values = parsed.values;
    positionals = parsed.positionals;
  } catch {
    return { error: "参数写法不认识（见下面的用法）" };
  }
  if (values.help === true) return { help: true, color: false, which: "both" };
  const command = positionals[0] ?? "demo";
  if (command !== "demo") return { error: `未知子命令：${command}（目前只有 demo）` };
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
  if (values.color === true && values["no-color"] === true)
    return { error: "--color 和 --no-color 只能给一个" };
  const color =
    values["no-color"] === true
      ? false
      : values.color === true
        ? true
        : isTty && (env.NO_COLOR ?? "") === "";
  return { help: false, color, which, ...(width !== undefined ? { width } : {}) };
}

function main(argv: string[]): number {
  const stdout = process.stdout;
  const parsed = parse(argv, Boolean(stdout.isTTY), process.env);
  if ("error" in parsed) {
    console.error(USAGE);
    console.error(`pi-dispatch: ${parsed.error}`);
    return 2;
  }
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }
  const terminalWidth =
    stdout.isTTY && typeof stdout.columns === "number" && stdout.columns > 0 ? stdout.columns : 80;
  console.log(
    renderDemo({
      color: parsed.color,
      which: parsed.which,
      width: parsed.width ?? terminalWidth,
    }),
  );
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
