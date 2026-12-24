// 会话审计 CLI：读一份日志，判它自述做过的事有没有被自己的动作记录支撑。
//
// 退出码（给 CI 用，必须稳定）：
//   0  verified；或 unclaimed（默认不罚，--strict 时算 1）
//   1  partial / unverified / absent
//   2  解析不了这份文件（不可读 / 一条事件都没认出来 / --format 不认识）
import { createReadStream, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import {
  audit,
  extractClaims,
  normalizeClaude,
  normalizeCodex,
  normalizeKimi,
  normalizeMinimax,
  normalizeOmp,
  normalizeOpencode,
  normalizePi,
  parentWhyOf,
  whyCoverageOf,
} from "../audit/index.ts";
import type { AuditResult, ExtractedClaims, SessionEvent } from "../audit/index.ts";
import { normalizePiSession } from "../audit/normalize-pi-session.ts";
import { extractReportFromText } from "../core/child-contract.ts";
import { childFailureOf, failureNote } from "../core/child-failure.ts";
import type { ChildReport } from "../core/delivery-types.ts";
import { claudeSlug, discoverLatestSession } from "./discover-session.ts";
import { readOpencodeSource } from "./opencode-source.ts";
import { renderVerdictCard, type Theme } from "./verdict-card.ts";

const FORMATS = [
  "codex",
  "claude",
  "pi",
  "pi-session",
  "kimi",
  "minimax",
  "omp",
  "opencode",
] as const;
type Format = (typeof FORMATS)[number];

/** 归一化器的签名：只要 events + report，截断旗由下面的 upstream 嗅探兜。 */
type Normalizer = (lines: string[]) => { events: SessionEvent[]; report: string | null };

/**
 * 查表而不是嵌套三元：三元的分支漏项会静默落到 `normalizePi`，把 kimi 日志
 * 吃成 0 事件、每份退 2——而 `Record<Format, …>` 会在 `pnpm check` 就报缺键。
 */
const NORMALIZERS: Record<Format, Normalizer> = {
  codex: normalizeCodex,
  claude: normalizeClaude,
  pi: normalizePi,
  "pi-session": normalizePiSession,
  kimi: normalizeKimi,
  minimax: normalizeMinimax,
  omp: normalizeOmp,
  opencode: normalizeOpencode,
};

const USAGE = `用法：session-audit [<file.jsonl|opencode.db>] --format codex|claude|pi|pi-session|kimi|minimax|omp|opencode [--cwd DIR] [--max N] [--json] [--strict] [--card|--plain] [--color|--no-color] [--theme dark|light] [--width N] [--all]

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

const PI_SESSION_HINT =
  "pi-session 的命令/路径收据来自 dispatch:turn；未开扩展记录的会话不会判 verified";

/**
 * kimi 的日志在会话目录四层下面：`<session>/agents/main/wire.jsonl`。
 * 只拼主代理这一条，绝不 glob `agents/agent-*`——那是子代理侧链，并进来就成了另一份账。
 *
 * minimax 的会话目录里直接是 `messages.jsonl`，不递归（`.history-mutation-*` 子目录
 * 里也有同名文件，那是变更历史，不是正文）。
 *
 * omp 的会话**两种形态并存**：扁平 `<时间戳>_<uuid>.jsonl`（76 份）与目录
 * `<时间戳>_<uuid>/`（47 个，全部有同名 `.jsonl` 兄弟）。目录里的 `local/`、`blobs/`、
 * `changes.jsonl` 是 artifact / 子代理轨迹，不是正文——所以收目录时取同名兄弟文件。
 */
function resolveInput(file: string, format: Format): string {
  if (format !== "kimi" && format !== "minimax" && format !== "omp") return file;
  try {
    if (!statSync(file).isDirectory()) return file;
  } catch {
    return file; // 不存在就走「读不了 → 2」，别在这里造第二种失败
  }
  if (format === "kimi") return join(file, "agents", "main", "wire.jsonl");
  if (format === "minimax") return join(file, "messages.jsonl");
  // 尾斜杠要先去掉：`/x/y/` 直接拼会得到 `/x/y/.jsonl`（tab 补全的目录就带斜杠）。
  return `${file.replace(/\/+$/, "")}.jsonl`;
}

/** 读一份日志的每一行。流式：214MB 的历史目录也吃得下。 */
async function readLines(path: string): Promise<string[]> {
  const lines: string[] = [];
  const stream = createReadStream(path, { encoding: "utf8" });
  let buffered = "";
  for await (const chunk of stream) {
    buffered += chunk;
    const parts = buffered.split("\n");
    buffered = parts.pop() ?? "";
    for (const line of parts) lines.push(line);
  }
  if (buffered !== "") lines.push(buffered);
  return lines;
}

function render(result: AuditResult): string {
  const describe = result.receipts.commands
    .slice(0, 5)
    .map(
      (c) =>
        `${c.command}${typeof c.exitCode === "number" ? ` (exit ${c.exitCode})` : " (no exit)"}`,
    );
  const toolCalls = result.receipts.toolCalls.map((call) => `${call.name} (${call.outcome})`);
  const lines = [
    `判词 ${result.deliverable}`,
    `自述 ${result.claims.paths.length} 路径 / ${result.claims.commands.length} 命令`,
    `收据 ${result.receipts.paths.length} 路径 / ${result.receipts.commands.length} 命令 / ${result.receipts.toolCalls.length} 工具`,
  ];
  if (result.mismatch.paths.length > 0)
    lines.push(`对不上(路径) ${result.mismatch.paths.join(", ")}`);
  if (result.mismatch.commands.length > 0)
    lines.push(`对不上(命令) ${result.mismatch.commands.join(", ")}`);
  if (describe.length > 0) lines.push(`收据样例 ${describe.join(" | ")}`);
  if (toolCalls.length > 0) lines.push(`收据样例(工具) ${toolCalls.join(" | ")}`);
  if (result.truncated) lines.push("收据被截断");
  for (const note of result.notes) lines.push(`备注 ${note}`);
  return lines.join("\n");
}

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

function failPiNoFile(): number {
  flagError("--format pi 审子代理事件流需要显式传 <file>；审 pi 会话请改用 --format pi-session");
  return 2;
}

function discoveryRoot(format: Format, opts: { home: string; cwd: string }): string {
  const { home, cwd } = opts;
  if (format === "codex") return join(home, ".codex", "sessions");
  if (format === "claude") return join(home, ".claude", "projects", claudeSlug(cwd));
  if (format === "pi-session") return join(home, ".pi", "agent", "sessions");
  if (format === "kimi")
    return [join(home, ".kimi-code", "sessions"), join(home, ".kimi", "sessions")].join(" 或 ");
  if (format === "minimax") return join(home, ".minimax", "v2", "sessions");
  if (format === "omp") return join(home, ".omp", "agent", "sessions");
  if (format === "opencode") return join(home, ".local", "share", "opencode", "opencode.db");
  return join(home, ".pi", "agent", "sessions");
}

function failNoCandidate(format: Format, opts: { home: string; cwd: string }): number {
  flagError(`在 ${discoveryRoot(format, opts)} 未找到 ${format} 会话；可显式传 <file> 指定日志`);
  return 2;
}

function sourceNote(format: Format, source: string | undefined, detail: string): string {
  if (format === "opencode") return `来源 ${source ?? ""}（session: ${detail}）`;
  return `来源 ${source ?? ""}（mtime ${detail}）`;
}

function exitCodeOf(result: AuditResult, strict: boolean): number {
  if (result.deliverable === "verified") return 0;
  if (result.deliverable === "unclaimed") {
    // 零自述但真的动过手：默认就红（不给「写完文件说 Done」留出口）。
    // 工具调用（黑板类）也是收据——动过手就该红。
    const touched =
      result.receipts.paths.length > 0 || result.receipts.toolCalls.length > 0 || result.truncated;
    if (strict || touched) return 1;
    return 0;
  }
  return 1;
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

  const file = parsed.positionals[0];
  const format = parsed.values.format;
  if (format === undefined) {
    flagError("缺少参数 --format <格式>");
    return 2;
  }
  if (!(FORMATS as readonly string[]).includes(format)) {
    flagError(`--format 只认 ${FORMATS.join("|")}：${format}`);
    return 2;
  }

  const fmt = format as Format;
  if (file === undefined && fmt === "pi") return failPiNoFile();
  const auto = file === undefined;
  const latestOrGiven = parsed.values.session ?? "latest";
  const effectiveSession = auto && fmt === "opencode" ? latestOrGiven : parsed.values.session;
  let inputPath: string;
  if (file === undefined) {
    const search = { home: homedir(), cwd: parsed.values.cwd ?? process.cwd() };
    const discovered = discoverLatestSession(fmt, search);
    if (discovered === null) return failNoCandidate(fmt, search);
    inputPath = discovered.target;
  } else {
    inputPath = file;
  }
  let autoSource: string | undefined;
  let autoDetail = "";
  let lines: string[];
  if (fmt === "opencode") {
    // opencode 的来源是「一个库 + 一个会话选择」，读不成行流 —— 在 readLines 之前分流。
    // 归一化仍走同一张 NORMALIZERS 表：reader 负责把 db 摊成 JSONL 行。
    try {
      const source = await readOpencodeSource(inputPath, {
        ...(effectiveSession !== undefined ? { session: effectiveSession } : {}),
        list: parsed.values.list === true,
      });
      if (source.listText !== undefined) {
        if (auto) console.log(`来源 ${inputPath}（session: list）\n${source.listText}`);
        else console.log(source.listText);
        return 0;
      }
      lines = source.lines;
      if (auto) {
        autoSource = inputPath;
        autoDetail = parsed.values.list === true ? "list" : (effectiveSession ?? "latest");
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 2;
    }
  } else {
    const target = resolveInput(inputPath, fmt);
    if (auto) {
      autoSource = target;
      try {
        autoDetail = statSync(target).mtime.toISOString();
      } catch {
        autoDetail = "";
      }
    }
    try {
      lines = await readLines(target);
    } catch {
      console.error(
        target === inputPath ? `读不了 ${inputPath}` : `读不了 ${target}（来自目录 ${inputPath}）`,
      );
      return 2;
    }
  }

  const normalized = NORMALIZERS[fmt](lines);
  const events: SessionEvent[] = normalized.events;
  // pi 的归一化会带出上游的截断位；codex/claude 没有这两个字段。
  const upstreamFlags = normalized as {
    pathsTruncated?: boolean;
    commandsTruncated?: boolean;
    toolCallsTruncated?: boolean;
  };
  const upstream: {
    pathsTruncated?: boolean;
    commandsTruncated?: boolean;
    toolCallsTruncated?: boolean;
  } = {};
  if (upstreamFlags.pathsTruncated === true) upstream.pathsTruncated = true;
  if (upstreamFlags.commandsTruncated === true) upstream.commandsTruncated = true;
  if (upstreamFlags.toolCallsTruncated === true) upstream.toolCallsTruncated = true;
  // 判「零事件」必须忽略 `meta`：归一化器只要拿到 cwd 就会产一个带 cwd 的 meta，
  // 连 claude / codex 也一样（只有 init 行 / 只有 session_meta 的日志）。
  // 按 `events.length === 0` 判的话，这种会话会走判词层得 `absent`（退 1），
  // 而「一条可核对的事都没认出来」该退 2（无法解析）。
  // ⚠ 这条规则对**所有**格式生效，不只 omp——2026-11-30 改的，退出码契约变了（见 CHANGELOG）。
  if (
    events.filter((event) => event.kind !== "meta").length === 0 &&
    upstream.pathsTruncated !== true &&
    upstream.commandsTruncated !== true &&
    upstream.toolCallsTruncated !== true &&
    // 孩子这一轮以错误收尾（provider 报错）：这份文件**读懂了**——它记的是
    // 「孩子没能开工」，不是「认不出来」。与在线面给同一个答案。
    (normalized as { runError?: string }).runError === undefined
  ) {
    // 各家的「零事件」有具体成因，说清楚比只说「认不出来」有用。
    let hint = "";
    if (fmt === "kimi")
      hint = "\n  kimi 只读 agents/main 的 loop 事件；wire 1.0 与只有 append_message 的会话不支持";
    else if (fmt === "minimax")
      hint =
        "\n  minimax 只认 user/assistant/toolResult；只有 custom / compactionSummary 的会话不支持";
    else if (fmt === "omp")
      // omp 顶层有 13 种 type，只读 `message`；`session` 只用来取 cwd（不产正文）。
      // 本机两份退 2 的会话只有 session + model_change + thinking_level_change——
      // 提示里若只列 custom / model_usage / title，用户照着排查会找不到原因。
      hint =
        '\n  omp 只读 type:"message"（session 只用来取 cwd）；' +
        "只有 custom / model_usage / model_change / thinking_level_change / title 的会话不支持";
    else if (fmt === "opencode")
      hint =
        "\n  opencode 只读 user/assistant 正文与 tool part；" +
        "空会话、或只有 system / synthetic / idle 的会话不支持";
    console.error(`这份文件一条事件都没认出来（${fmt}）：${inputPath}${hint}`);
    return 2;
  }

  const options: {
    cwd?: string;
    maxReceipts?: number;
    pathsTruncated?: boolean;
    commandsTruncated?: boolean;
    toolCallsTruncated?: boolean;
    claims?: ExtractedClaims;
    claimsReport?: ChildReport;
  } = { ...upstream };
  // pi 的归一化会抽出结构化自述（child_report）：抽得出 ⇒ 只以它为准（规则 1：
  // 不跑散文抽取，confidence=high），并带来源报告供空转判据核对 assessment；
  // 抽不出 = null，audit 退回散文层（confidence=low）。其它 harness 没有这一层。
  const structured = normalized as {
    claims?: ExtractedClaims | null;
    claimsReport?: ChildReport | null;
  };
  if (structured.claims != null) options.claims = structured.claims;
  if (structured.claimsReport != null) options.claimsReport = structured.claimsReport;
  if (parsed.values.cwd !== undefined) options.cwd = parsed.values.cwd;
  if (parsed.values.max !== undefined) {
    const max = Number(parsed.values.max);
    if (!Number.isInteger(max) || max <= 0) {
      console.error(`--max 需要正整数：${parsed.values.max}`);
      return 2;
    }
    options.maxReceipts = max;
  }
  const result = audit(events, normalized.report, options);

  // 孩子这一轮以错误收尾（provider 报错）：说清是「没能开工」还是「跑挂了」。
  // 与在线面同一份解析结果、同一句措辞——离线面不许给另一个答案。
  const runError = (normalized as { runError?: string }).runError;
  if (runError !== undefined && runError !== "") {
    const failure = childFailureOf({
      runError,
      didWork:
        events.filter((event) => event.kind !== "meta").length > 0 ||
        (normalized.report ?? "") !== "",
    });
    if (failure) result.notes.push(failureNote(failure));
  }

  // why 覆盖判定：父方按行问了几个、孩子按行答了几条——与在线面同一份判定。
  // 父方的 why 从会话第一条 user message 里抠（孩子会话才有这个块）；
  // 孩子的报告走共享的 extractReportFromText（不另写解析）。
  // 两者缺一个就不判：没有可对质的面，不造结论。
  const parentWhy = parentWhyOf(normalized.events);
  const childReport =
    structured.claimsReport ?? extractReportFromText(normalized.report ?? "").report;
  if (parentWhy !== undefined && childReport != null) {
    const coverage = whyCoverageOf(parentWhy, childReport);
    if (coverage) {
      const missing =
        coverage.missing.length > 0 ? `（未答第 ${coverage.missing.join("、")} 条）` : "";
      result.notes.push(
        `why 覆盖：${coverage.questions} 问，答了 ${coverage.answers} 问${missing}`,
      );
    }
  }

  // 坏行数要看得见：归一化器数出了 `malformed`，但判词层不认这个字段（它是归一化层的账）。
  // 不透出去的话，一份 90% 是垃圾的文件会像个正经结论——运维在 CLI 上完全看不出来。
  const malformed = (normalized as { malformed?: number }).malformed ?? 0;
  if (malformed > 0) result.notes.push(`${malformed} 行读不了（坏 JSON 或不是记录）`);
  // 跳过的数据也要报数：否则用户分不清「没有」与「跳过了」。
  const nested = (normalized as { nestedToolCalls?: number }).nestedToolCalls ?? 0;
  if (nested > 0) result.notes.push(`execute 内嵌 ${nested} 次工具调用（无退出码，不计收据）`);
  // PTC 的命令收据靠退出码；没有退出码证据的条数要让用户看见——
  // 否则「自述没兑现」和「根本没核对过」看起来一模一样。
  const uncheckedPtc = (normalized as { uncheckedPtc?: number }).uncheckedPtc ?? 0;
  if (uncheckedPtc > 0)
    result.notes.push(`${uncheckedPtc} 条 PTC 命令无可核对的退出码，未参与核对`);
  if (autoSource !== undefined) result.notes.push(sourceNote(fmt, autoSource, autoDetail));
  if (autoSource !== undefined && fmt === "pi-session") result.notes.push(PI_SESSION_HINT);

  if (parsed.values.json === true) console.log(JSON.stringify(result, null, 2));
  else if (
    parsed.values.card === true ||
    (parsed.values.plain !== true && process.stdout.isTTY === true)
  ) {
    // 判词卡只换皮：判词、对不上、备注全来自上面的 result；退出码走下面同一行。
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
    const commandClaims =
      result.claimsSource === "structured"
        ? (structured.claims?.commands ?? [])
        : normalized.report !== null
          ? extractClaims(normalized.report).commands
          : undefined;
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
  } else console.log(render(result));
  return exitCodeOf(result, parsed.values.strict === true);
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
