#!/usr/bin/env node
// 按环节分账的 token 量具。
//
// 问题：派发记录只记孩子的用量，父方自己那几十轮完全没进账。
// 「一轮跑下来哪个环节最费 token」没有工具能答 ⇒ 这里把它沉成可复跑的量具。
//
// 口径（本文件的判定权在代码与测试里，文档只复述）：
//   一轮            = 一条带 usage 的 assistant 消息
//   一轮的 prompt   = usage.input + usage.cacheRead
//   相邻两轮的差   = 上一轮的工具结果带进上下文的新 token（这一轮没有工具结果 ⇒ 差值 0）
//   归因           = 把差值按该轮各工具结果的字符数比例分摊给对应工具
//   存活轮数       = 该工具带进来的 token 之后还会被重发的轮数 = 总轮数 − 该轮序号
//   tokenTurns     = 分摊到的 token × 存活轮数（回答「哪个环节最费」的主指标）
//
// 成本不自己编价格：会话里的 usage.cost 常常是 0（免费路由），输出只给 token 口径。
//
// 用法：
//   node scripts/token-stages.ts [--sessions <dir>] [--dispatch <dir>] [--since <ISO>] [--json]

import { type Dirent, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";

// ── 环节分类表 ──────────────────────────────────────────────────────────────

/** 环节名。分类表的产物顺序＝报告里的行序。 */
export const STAGES = [
  "读码检索",
  "执行命令",
  "改写",
  "派单",
  "观察验收",
  "其它",
  "纯文本输出",
] as const;

export type Stage = (typeof STAGES)[number];

/** 工具名 → 环节。固定映射（不含 bash——bash 要看命令内容）。 */
export const STAGE_TOOL_MAP: Readonly<Record<string, Stage>> = {
  read: "读码检索",
  ctx_execute: "读码检索",
  ctx_search: "读码检索",
  ctx_resume: "读码检索",
  edit: "改写",
  write: "改写",
  dispatch_task: "派单",
  dispatch_list: "观察验收",
  dispatch_read: "观察验收",
  dispatch_review: "观察验收",
  dispatch_status: "观察验收",
};

/**
 * 只读查看类命令表。
 *
 * 命中这些命令的 bash 调用算「读码检索」，其余算「执行命令」。
 * 表是数据不是 if 链——单测直接对它断言，破坏点也指着它。
 */
export const READ_ONLY_COMMANDS: readonly string[] = [
  "awk",
  "basename",
  "cat",
  "cksum",
  "comm",
  "cut",
  "date",
  "df",
  "diff",
  "dirname",
  "du",
  "echo",
  "egrep",
  "env",
  "false",
  "fgrep",
  "file",
  "find",
  "fold",
  "grep",
  "head",
  "hostname",
  "id",
  "jq",
  "less",
  "ls",
  "md5sum",
  "more",
  "nl",
  "od",
  "printenv",
  "printf",
  "ps",
  "pwd",
  "readlink",
  "realpath",
  "rev",
  "rg",
  "sed",
  "seq",
  "shasum",
  "sort",
  "stat",
  "strings",
  "tail",
  "tr",
  "true",
  "type",
  "uname",
  "uniq",
  "uptime",
  "wc",
  "which",
  "whoami",
  "xxd",
  "yq",
];

/** git 的只读子命令。 */
export const GIT_READ_ONLY_SUBCOMMANDS: readonly string[] = [
  "blame",
  "cat-file",
  "cherry",
  "check-attr",
  "check-ignore",
  "describe",
  "diff",
  "diff-index",
  "diff-tree",
  "for-each-ref",
  "grep",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "merge-base",
  "name-rev",
  "reflog",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "show-ref",
  "status",
  "symbolic-ref",
  "verify-commit",
  "whatchanged",
];

/**
 * git 里「同一个子命令有时读有时写」的那几个：只读当且仅当带这些旗标。
 * 没列到的子命令一律算写（git worktree add 之类要建目录的绝不能算读）。
 */
export const GIT_READ_ONLY_FLAGS: Readonly<Record<string, readonly string[]>> = {
  branch: ["-a", "-r", "-l", "--list", "--all", "--remotes", "--show-current", "-v", "-vv"],
  remote: ["-v", "--verbose", "show"],
  tag: ["-l", "--list"],
  stash: ["list"],
  config: ["--get", "--get-all", "--get-regexp", "--list", "-l"],
  worktree: ["list"],
};

/** memory 检索类工具（名字里带 memory）。 */
const MEMORY_TOOL_RE = /memory/i;

// ── 会话日志解析 ────────────────────────────────────────────────────────────

export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  cost: number;
};

export type ToolInvocation = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** 工具结果的字符数（没有结果 ⇒ 0）。 */
  resultChars: number;
};

export type Turn = {
  /** 0 起的轮次序号。 */
  index: number;
  model: string;
  usage: Usage;
  /** input + cacheRead。 */
  prompt: number;
  tools: ToolInvocation[];
};

export type SessionParse = {
  turns: Turn[];
  /** 会话用的模型（model_change 行优先，缺了看最后一条 assistant）。 */
  model: string;
  /** 跳过的不认识的行数（session / model_change / 自定义行……）。 */
  skippedLines: number;
};

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** usage.cost 可能是数字，也可能是 { total } 这样的对象——两种都收。 */
function costOf(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (value && typeof value === "object" && "total" in value) {
    return num((value as { total: unknown }).total);
  }
  return 0;
}

function usageOf(raw: unknown): Usage {
  const u = (raw ?? {}) as Record<string, unknown>;
  return {
    input: num(u.input),
    output: num(u.output),
    cacheRead: num(u.cacheRead),
    cacheWrite: num(u.cacheWrite),
    reasoning: num(u.reasoning),
    totalTokens: num(u.totalTokens),
    cost: costOf(u.cost),
  };
}

/** 工具结果消息里的文本（content 是 { type: "text", text } 的数组）。 */
function resultText(raw: unknown): string {
  if (!Array.isArray(raw)) return "";
  let out = "";
  for (const item of raw) {
    if (item && typeof item === "object" && "text" in item) {
      out += str((item as { text: unknown }).text);
    }
  }
  return out;
}

/**
 * 解析一段会话日志（JSONL）。
 *
 * 只认 `type === "message"`：assistant 的 usage 与 toolCall、toolResult 的文本。
 * 其余行（session / model_change / thinking_level_change / 自定义行）跳过，不报错。
 */
export function parseSession(text: string): SessionParse {
  const turns: Turn[] = [];
  const resultChars = new Map<string, number>();
  let model = "";
  let skippedLines = 0;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skippedLines++;
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      skippedLines++;
      continue;
    }
    const row = parsed as Record<string, unknown>;
    const type = str(row.type);

    if (type === "model_change") {
      const changed = str(row.modelId);
      if (changed) model = changed;
      continue;
    }
    if (type !== "message") {
      skippedLines++;
      continue;
    }

    const message = (row.message ?? {}) as Record<string, unknown>;
    const role = str(message.role);

    if (role === "toolResult") {
      const id = str(message.toolCallId);
      const chars = resultText(message.content).length;
      resultChars.set(id, (resultChars.get(id) ?? 0) + chars);
      continue;
    }
    if (role !== "assistant") continue;
    if (!message.usage) continue; // 一轮 = 一条带 usage 的 assistant 消息

    const usage = usageOf(message.usage);
    const turnModel = str(message.model);
    if (turnModel) model = turnModel;

    const tools: ToolInvocation[] = [];
    const content = message.content;
    if (Array.isArray(content)) {
      for (const item of content) {
        if (!item || typeof item !== "object") continue;
        const part = item as Record<string, unknown>;
        if (str(part.type) !== "toolCall") continue;
        const args =
          part.arguments && typeof part.arguments === "object"
            ? (part.arguments as Record<string, unknown>)
            : {};
        tools.push({ id: str(part.id), name: str(part.name), args, resultChars: 0 });
      }
    }

    turns.push({
      index: turns.length,
      model: turnModel,
      usage,
      prompt: usage.input + usage.cacheRead,
      tools,
    });
  }

  for (const turn of turns) {
    for (const tool of turn.tools) {
      tool.resultChars = resultChars.get(tool.id) ?? 0;
    }
  }

  return { turns, model, skippedLines };
}

// ── 环节分类 ────────────────────────────────────────────────────────────────

/** 把命令串切成 `&&` / `||` / `;` / `|` / 换行 分隔的段。 */
export function splitCommand(command: string): string[] {
  return command
    .split(/&&|\|\||[;\n|]/g)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** 去掉段首的环境变量赋值与包装命令（sudo / env / time / xargs …）。 */
function stripWrapper(segment: string): string {
  let rest = segment.trim();
  const wrappers = ["sudo", "env", "time", "nice", "nohup", "command", "builtin", "xargs"];
  let changed = true;
  while (changed) {
    changed = false;
    const assign = /^([A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)/.exec(rest);
    if (assign) {
      rest = rest.slice(assign[1]!.length);
      changed = true;
      continue;
    }
    for (const wrapper of wrappers) {
      const prefix = `${wrapper} `;
      if (rest.startsWith(prefix)) {
        rest = rest.slice(prefix.length).trim();
        changed = true;
        break;
      }
    }
  }
  return rest;
}

/** 段里有没有写盘（重定向）。 */
function hasRedirect(segment: string): boolean {
  return /(^|[^0-9<>])>{1,2}([^&]|$)/.test(segment) || /\btee\b/.test(segment);
}

/** 只读命令带写旗标 ⇒ 不算读（sed -i / find -delete / find -exec …）。 */
function readOnlyCommandWithWriteFlag(command: string, args: string[]): boolean {
  if (command === "sed" && args.some((a) => a === "-i" || a.startsWith("-i"))) return true;
  if (command === "find") {
    if (args.some((a) => a === "-delete" || a === "-exec" || a === "-execdir" || a === "-ok")) {
      return true;
    }
  }
  if (command === "rg" && args.some((a) => a === "--replace" || a.startsWith("--replace="))) {
    return true;
  }
  return false;
}

/** git 的子命令是不是只读。 */
export function gitSubcommandIsReadOnly(subcommand: string, args: string[]): boolean {
  if (GIT_READ_ONLY_SUBCOMMANDS.includes(subcommand)) return true;
  const flags = GIT_READ_ONLY_FLAGS[subcommand];
  if (!flags) return false;
  if (subcommand === "remote") {
    const first = args[0];
    if (first && flags.includes(first)) return true;
    return args.length === 0;
  }
  if (subcommand === "stash") {
    const first = args[0];
    return first === undefined || flags.includes(first);
  }
  if (subcommand === "config") {
    return args.some((a) => flags.includes(a));
  }
  if (subcommand === "worktree") {
    const first = args[0];
    return first === undefined || flags.includes(first);
  }
  // branch / tag：只读旗标在，或者压根没给子动作。
  const nonFlag = args.filter((a) => !a.startsWith("-"));
  if (nonFlag.length > 0) return false;
  if (args.length === 0) return true;
  return args.some((a) => flags.includes(a));
}

/** 去掉 git 的前置旗标（-C / --git-dir / -c …），取出子命令。 */
function gitParts(rest: string): { subcommand: string; args: string[] } {
  const tokens = rest.split(/\s+/).filter(Boolean);
  const args: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (!token.startsWith("-")) break;
    args.push(token);
    if (["-C", "--git-dir", "--work-tree", "-c", "--namespace"].includes(token)) {
      if (i + 1 < tokens.length) {
        args.push(tokens[i + 1]!);
        i += 1;
      }
    }
    i += 1;
  }
  const subcommand = tokens[i] ?? "";
  return { subcommand, args: args.concat(tokens.slice(i + 1)) };
}

/**
 * 这条 bash 命令是不是只读查看。
 *
 * 判定：按 `&&` / `||` / `;` / `|` 切成段，**每一段**都只读才算只读。
 * 段里出现重定向 ⇒ 写。
 */
export function isReadOnlyBash(command: string): boolean {
  const segments = splitCommand(command ?? "");
  if (segments.length === 0) return false;
  return segments.every(isReadOnlySegment);
}

function isReadOnlySegment(rawSegment: string): boolean {
  const segment = stripWrapper(rawSegment);
  if (!segment) return true;
  if (hasRedirect(segment)) return false;
  // 命令替换里跑的东西也算命令的一部分——保守起见递归判定。
  const substitution = /\$\(([^()]*)\)/.exec(segment);
  if (substitution?.[1] && !isReadOnlyBash(substitution[1])) return false;

  const tokens = segment.split(/\s+/).filter(Boolean);
  const head = tokens[0] ?? "";
  const command = head.split("/").pop() ?? head;
  const args = tokens.slice(1);

  if (command === "git") {
    const { subcommand, args: gitArgs } = gitParts(tokens.slice(1).join(" "));
    if (!subcommand) return false;
    return gitSubcommandIsReadOnly(subcommand, gitArgs);
  }
  if (!READ_ONLY_COMMANDS.includes(command)) return false;
  if (readOnlyCommandWithWriteFlag(command, args)) return false;
  return true;
}

/**
 * 工具名 + 参数 → 环节。
 *
 * 分类表是数据（STAGE_TOOL_MAP / READ_ONLY_COMMANDS），不是散在 if 里的硬编码——
 * 单测直接对它断言，破坏点也指着表里的某一项。
 */
export function classifyTool(name: string, args: Record<string, unknown> = {}): Stage {
  if (name === "bash") {
    const command = typeof args.command === "string" ? args.command : "";
    return isReadOnlyBash(command) ? "读码检索" : "执行命令";
  }
  const mapped = STAGE_TOOL_MAP[name];
  if (mapped) return mapped;
  if (MEMORY_TOOL_RE.test(name)) return "读码检索";
  return "其它";
}

// ── 归因 ────────────────────────────────────────────────────────────────────

export type StageStat = {
  stage: Stage;
  /** 落在这个环节上的轮次数（一轮里多个工具 ⇒ 每环节各记一次）。 */
  turns: number;
  /** 带进上下文的 token（分摊后的原始量）。 */
  contextTokens: number;
  /** 放大后的开销：上下文 token × 存活轮数。 */
  tokenTurns: number;
  output: number;
  reasoning: number;
  /** tokenTurns 占全程的比例（0–1）。 */
  share: number;
};

export type ToolStat = {
  tool: string;
  calls: number;
  contextTokens: number;
  tokenTurns: number;
  output: number;
  reasoning: number;
  share: number;
};

export type Attribution = {
  stages: StageStat[];
  tools: ToolStat[];
  turns: number;
  promptTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  tokenTurns: number;
};

type Bucket = {
  calls: number;
  turns: number;
  contextTokens: number;
  tokenTurns: number;
  output: number;
  reasoning: number;
};

function emptyBucket(): Bucket {
  return { calls: 0, turns: 0, contextTokens: 0, tokenTurns: 0, output: 0, reasoning: 0 };
}

/**
 * 把一轮轮次归因到环节与工具。
 *
 *   相邻两轮的 prompt 差 = 上一轮工具结果带进上下文的新 token
 *   分摊                = 按各工具结果的字符数比例（取整到 token）
 *   存活轮数            = 总轮数 − 该轮序号（0 起算 ⇒ n − 1 − i）
 *   tokenTurns          = 分摊量 × 存活轮数
 */
export function attributeTurns(turns: Turn[]): Attribution {
  const stageBuckets = new Map<Stage, Bucket>();
  const toolBuckets = new Map<string, Bucket>();
  for (const stage of STAGES) stageBuckets.set(stage, emptyBucket());

  const n = turns.length;
  let promptTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;

  for (const turn of turns) {
    promptTokens += turn.prompt;
    outputTokens += turn.usage.output;
    reasoningTokens += turn.usage.reasoning;

    if (turn.tools.length === 0) {
      const bucket = stageBuckets.get("纯文本输出")!;
      bucket.turns += 1;
      bucket.output += turn.usage.output;
      bucket.reasoning += turn.usage.reasoning;
      continue;
    }

    const next = turns[turn.index + 1];
    const diff = next ? Math.max(0, next.prompt - turn.prompt) : 0;
    const totalChars = turn.tools.reduce((sum, tool) => sum + tool.resultChars, 0);
    const survival = n - 1 - turn.index;

    // 分摊：按字符数比例。没有结果文本 ⇒ 该工具分不到 token。
    const shares = turn.tools.map((tool) =>
      totalChars > 0 ? Math.round((diff * tool.resultChars) / totalChars) : 0,
    );
    const shareSum = shares.reduce((sum, value) => sum + value, 0);

    // output / reasoning 按分摊量分给各工具；分摊量全 0 时均分。
    const weights =
      shareSum > 0
        ? shares.map((value) => value / shareSum)
        : turn.tools.map(() => 1 / turn.tools.length);

    turn.tools.forEach((tool, position) => {
      const share = shares[position] ?? 0;
      const weight = weights[position] ?? 0;
      const stage = classifyTool(tool.name, tool.args);

      const stageBucket = stageBuckets.get(stage)!;
      stageBucket.turns += 1;
      stageBucket.contextTokens += share;
      stageBucket.tokenTurns += share * survival;
      stageBucket.output += turn.usage.output * weight;
      stageBucket.reasoning += turn.usage.reasoning * weight;

      const toolBucket = toolBuckets.get(tool.name) ?? emptyBucket();
      toolBucket.calls += 1;
      toolBucket.contextTokens += share;
      toolBucket.tokenTurns += share * survival;
      toolBucket.output += turn.usage.output * weight;
      toolBucket.reasoning += turn.usage.reasoning * weight;
      toolBuckets.set(tool.name, toolBucket);
    });
  }

  const totalTokenTurns = [...stageBuckets.values()].reduce((sum, b) => sum + b.tokenTurns, 0);
  const stages: StageStat[] = STAGES.map((stage) => {
    const bucket = stageBuckets.get(stage)!;
    return {
      stage,
      turns: bucket.turns,
      contextTokens: bucket.contextTokens,
      tokenTurns: bucket.tokenTurns,
      output: bucket.output,
      reasoning: bucket.reasoning,
      share: totalTokenTurns > 0 ? bucket.tokenTurns / totalTokenTurns : 0,
    };
  });

  const tools: ToolStat[] = [...toolBuckets.entries()]
    .map(([tool, bucket]) => ({
      tool,
      calls: bucket.calls,
      contextTokens: bucket.contextTokens,
      tokenTurns: bucket.tokenTurns,
      output: bucket.output,
      reasoning: bucket.reasoning,
      share: totalTokenTurns > 0 ? bucket.tokenTurns / totalTokenTurns : 0,
    }))
    .sort((a, b) => b.tokenTurns - a.tokenTurns || a.tool.localeCompare(b.tool));

  return {
    stages,
    tools,
    turns: n,
    promptTokens,
    outputTokens,
    reasoningTokens,
    tokenTurns: totalTokenTurns,
  };
}

// ── 会话/记录扫描 ───────────────────────────────────────────────────────────

export type Role = "parent" | "child";

export type SessionReport = {
  path: string;
  role: Role;
  model: string;
  attribution: Attribution;
};

export type RecordReport = {
  taskId: string;
  path: string;
  status: string;
  model: string;
  usage: RecordUsage;
  /** 这一单的用量取自哪儿：引擎观察到的 / 孩子自报的 / 没有。 */
  usageSource: RecordUsageSource;
  toolCalls: Record<string, number>;
};

export type RecordUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
};

/** 用量的来源：observed = 引擎从事件流逐轮累加；self-reported = 孩子自报。 */
export type RecordUsageSource = "observed" | "self-reported" | "none";

const EMPTY_RECORD_USAGE: RecordUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
};

/** 这个用量对象有没有非零值（全零 ⇒ 当作没交）。 */
export function isNonZeroUsage(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const usage = raw as Record<string, unknown>;
  return ["input", "output", "cacheRead", "cacheWrite", "cost"].some(
    (key) => num(usage[key]) !== 0,
  );
}

/**
 * 派发记录里的用量取值：**引擎观察到的（顶层 usage）为准，孩子自报（report.usage）兜底**。
 *
 * 与 `src/core/engine.ts` 写记录那一行（`usage: record.usage ?? record.report?.usage`）同一份口径——
 * 顶层 usage 是引擎从事件流逐轮累加的真实用量，自报是孩子自己说的，同一件事只有一个事实源。
 *
 * 顶层有非零值就用它；顶层没有或全零，才回退到 `report.usage`；都没有 ⇒ 这一单没用量。
 */
export function pickRecordUsage(raw: Record<string, unknown>): {
  usage: RecordUsage;
  source: RecordUsageSource;
} {
  const observed = raw.usage;
  const selfReported = (raw.report as Record<string, unknown> | undefined)?.usage;
  const preferred = isNonZeroUsage(observed) ? observed : selfReported;
  if (!isNonZeroUsage(preferred)) {
    return { usage: { ...EMPTY_RECORD_USAGE }, source: "none" };
  }
  const usage = preferred as Record<string, unknown>;
  return {
    usage: {
      input: num(usage.input),
      output: num(usage.output),
      cacheRead: num(usage.cacheRead),
      cacheWrite: num(usage.cacheWrite),
      cost: num(usage.cost),
    },
    source: preferred === observed ? "observed" : "self-reported",
  };
}

function homeDir(): string {
  return process.env.HOME ?? homedir();
}

/** 路径里的家目录换成 ~ —— 报告贴进文档时不会带出家目录。 */
export function tildify(path: string): string {
  const home = homeDir();
  if (!home) return path;
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

function walk(root: string, match: (name: string) => boolean): string[] {
  const out: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: Dirent<string>[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && match(entry.name)) out.push(full);
    }
  }
  return out.sort();
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** 读文件；读不出来（权限、目录已删、瞬时不可达）返回 null，不抛。 */
function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export type ScanOptions = {
  sessionsDir: string;
  dispatchDir: string;
  since?: Date;
};

export type ScanResult = {
  sessions: SessionReport[];
  records: RecordReport[];
  notes: string[];
};

/** 扫描会话与派发记录。路径不存在只记一条 note，不抛。 */
export function scan(options: ScanOptions): ScanResult {
  const notes: string[] = [];
  const sessions: SessionReport[] = [];
  const sinceMs = options.since ? options.since.getTime() : undefined;

  const withinSince = (path: string): boolean => sinceMs === undefined || mtimeOf(path) >= sinceMs;

  const parentFiles = walk(options.sessionsDir, (name) => name.endsWith(".jsonl"));
  if (parentFiles.length === 0) {
    notes.push(`父方会话目录没有 .jsonl：${tildify(options.sessionsDir)}`);
  }
  for (const file of parentFiles) {
    if (!withinSince(file)) continue;
    const text = readTextOrNull(file);
    if (text === null) {
      notes.push(`会话读不出来，跳过：${tildify(file)}`);
      continue;
    }
    const parsed = parseSession(text);
    if (parsed.turns.length === 0) continue;
    sessions.push({
      path: tildify(file),
      role: "parent",
      model: parsed.model,
      attribution: attributeTurns(parsed.turns),
    });
  }

  const dispatchFiles = walk(options.dispatchDir, (name) => name.endsWith(".json"));
  if (dispatchFiles.length === 0) {
    notes.push(`派发记录目录没有 .json：${tildify(options.dispatchDir)}`);
  }

  const childFiles = walk(options.dispatchDir, (name) => name.endsWith(".jsonl"));
  for (const file of childFiles) {
    if (!withinSince(file)) continue;
    const text = readTextOrNull(file);
    if (text === null) {
      notes.push(`会话读不出来，跳过：${tildify(file)}`);
      continue;
    }
    const parsed = parseSession(text);
    if (parsed.turns.length === 0) continue;
    sessions.push({
      path: tildify(file),
      role: "child",
      model: parsed.model,
      attribution: attributeTurns(parsed.turns),
    });
  }

  const records: RecordReport[] = [];
  for (const file of dispatchFiles) {
    if (!withinSince(file)) continue;
    let raw: Record<string, unknown>;
    try {
      const text = readTextOrNull(file);
      if (text === null) {
        notes.push(`派发记录读不出来，跳过：${tildify(file)}`);
        continue;
      }
      raw = JSON.parse(text) as Record<string, unknown>;
    } catch {
      notes.push(`派发记录读不出来，跳过：${tildify(file)}`);
      continue;
    }
    const { usage, source } = pickRecordUsage(raw);
    const delivery = (raw.delivery ?? {}) as Record<string, unknown>;
    const tools = (delivery.tools ?? {}) as Record<string, unknown>;
    const toolCalls: Record<string, number> = {};
    for (const [name, count] of Object.entries(tools)) {
      if (typeof count === "number") toolCalls[name] = count;
    }
    records.push({
      taskId:
        typeof raw.id === "string"
          ? raw.id
          : file
              .split(sep)
              .pop()!
              .replace(/\.json$/, ""),
      path: tildify(file),
      status: typeof raw.status === "string" ? raw.status : "",
      model: typeof raw.model === "string" ? raw.model : "",
      usage,
      usageSource: source,
      toolCalls,
    });
  }

  return { sessions, records, notes };
}

// ── 渲染 ────────────────────────────────────────────────────────────────────

function fmt(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

type Totals = {
  sessions: number;
  turns: number;
  promptTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  tokenTurns: number;
};

function totalsOf(sessions: SessionReport[]): Totals {
  return sessions.reduce<Totals>(
    (acc, session) => {
      acc.sessions += 1;
      acc.turns += session.attribution.turns;
      acc.promptTokens += session.attribution.promptTokens;
      acc.outputTokens += session.attribution.outputTokens;
      acc.reasoningTokens += session.attribution.reasoningTokens;
      acc.tokenTurns += session.attribution.tokenTurns;
      return acc;
    },
    {
      sessions: 0,
      turns: 0,
      promptTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      tokenTurns: 0,
    },
  );
}

function renderSession(session: SessionReport): string {
  const lines: string[] = [];
  const role = session.role === "parent" ? "父方" : "孩子";
  lines.push(`## ${role}会话 · ${session.path}`);
  lines.push("");
  lines.push(`- 角色：${role}`);
  lines.push(`- 模型：${session.model || "（未记录）"}`);
  lines.push(`- 轮次：${session.attribution.turns}`);
  lines.push(
    `- prompt 合计：${fmt(session.attribution.promptTokens)}　output：${fmt(
      session.attribution.outputTokens,
    )}　reasoning：${fmt(session.attribution.reasoningTokens)}`,
  );
  lines.push("");
  lines.push("| 环节 | 轮次 | 上下文token | tokenTurns | output | reasoning | tokenTurns占比 |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const stage of session.attribution.stages) {
    if (stage.turns === 0 && stage.tokenTurns === 0) continue;
    lines.push(
      `| ${stage.stage} | ${stage.turns} | ${fmt(stage.contextTokens)} | ${fmt(
        stage.tokenTurns,
      )} | ${fmt(stage.output)} | ${fmt(stage.reasoning)} | ${pct(stage.share)} |`,
    );
  }
  lines.push("");
  lines.push("工具级细分（同一口径，按工具名拆）：");
  lines.push("");
  lines.push("| 工具 | 次数 | 上下文token | tokenTurns | tokenTurns占比 |");
  lines.push("| --- | ---: | ---: | ---: | ---: |");
  for (const tool of session.attribution.tools) {
    lines.push(
      `| ${tool.tool} | ${tool.calls} | ${fmt(tool.contextTokens)} | ${fmt(
        tool.tokenTurns,
      )} | ${pct(tool.share)} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** 渲染 markdown 报告。 */
export function renderMarkdown(result: ScanResult, scope: Record<string, string>): string {
  const lines: string[] = [];
  lines.push("# 按环节分账的 token 量具");
  lines.push("");
  lines.push(`- 父方会话目录：${scope.sessionsDir}`);
  lines.push(`- 派发目录：${scope.dispatchDir}`);
  lines.push(`- 时间过滤（会话文件 mtime）：${scope.since}`);
  lines.push("");

  for (const session of result.sessions) {
    lines.push(renderSession(session));
  }

  if (result.records.length > 0) {
    lines.push("## 派发记录（孩子账，仓内已有的那份）");
    lines.push("");
    lines.push("| 任务 | 状态 | 模型 | 用量来源 | input | output | cacheRead | 工具调用 |");
    lines.push("| --- | --- | --- | --- | ---: | ---: | ---: | --- |");
    for (const record of result.records) {
      const tools = Object.entries(record.toolCalls)
        .sort((a, b) => b[1] - a[1])
        .map(([name, count]) => `${name} ${count}`)
        .join("、");
      lines.push(
        `| ${record.taskId} | ${record.status} | ${record.model || "—"} | ${
          record.usageSource === "observed"
            ? "引擎观察"
            : record.usageSource === "self-reported"
              ? "孩子自报"
              : "无"
        } | ${fmt(
          record.usage.input,
        )} | ${fmt(record.usage.output)} | ${fmt(record.usage.cacheRead)} | ${tools || "—"} |`,
      );
    }
    lines.push("");
  }

  const parents = totalsOf(result.sessions.filter((s) => s.role === "parent"));
  const children = totalsOf(result.sessions.filter((s) => s.role === "child"));
  const all = totalsOf(result.sessions);

  lines.push("## 合计");
  lines.push("");
  lines.push("| 范围 | 会话 | 轮次 | prompt | output | reasoning | tokenTurns |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const [label, totals] of [
    ["父方合计", parents],
    ["孩子合计", children],
    ["总计", all],
  ] as const) {
    lines.push(
      `| ${label} | ${totals.sessions} | ${totals.turns} | ${fmt(totals.promptTokens)} | ${fmt(
        totals.outputTokens,
      )} | ${fmt(totals.reasoningTokens)} | ${fmt(totals.tokenTurns)} |`,
    );
  }
  lines.push("");

  if (result.notes.length > 0) {
    lines.push("## 口径备注");
    lines.push("");
    for (const note of result.notes) lines.push(`- ${note}`);
    lines.push("");
  }

  return lines.join("\n");
}

// ── CLI ─────────────────────────────────────────────────────────────────────

export type CliOptions = {
  sessionsDir: string;
  dispatchDir: string;
  since?: Date;
  json: boolean;
};

export function parseArgs(argv: readonly string[]): CliOptions {
  const home = homeDir();
  const options: CliOptions = {
    sessionsDir: join(home, ".pi", "agent", "sessions"),
    dispatchDir: join(home, ".pi", "dispatch"),
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--sessions") {
      const value = argv[i + 1];
      if (value) {
        options.sessionsDir = value;
        i += 1;
      }
    } else if (arg === "--dispatch") {
      const value = argv[i + 1];
      if (value) {
        options.dispatchDir = value;
        i += 1;
      }
    } else if (arg === "--since") {
      const value = argv[i + 1];
      if (value) {
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) {
          throw new Error(`--since 不是合法时间：${value}`);
        }
        options.since = parsed;
        i += 1;
      }
    }
  }
  return options;
}

export function run(argv: readonly string[]): string {
  const options = parseArgs(argv);
  const result = scan({
    sessionsDir: options.sessionsDir,
    dispatchDir: options.dispatchDir,
    since: options.since,
  });
  const scope = {
    sessionsDir: tildify(options.sessionsDir),
    dispatchDir: tildify(options.dispatchDir),
    since: options.since ? options.since.toISOString() : "（不限）",
  };
  if (options.json) {
    const parents = result.sessions.filter((s) => s.role === "parent");
    const children = result.sessions.filter((s) => s.role === "child");
    return JSON.stringify(
      {
        scope,
        sessions: result.sessions,
        records: result.records,
        totals: {
          parent: totalsOf(parents),
          child: totalsOf(children),
          all: totalsOf(result.sessions),
        },
        notes: result.notes,
      },
      null,
      2,
    );
  }
  return renderMarkdown(result, scope);
}

function main(): void {
  try {
    process.stdout.write(`${run(process.argv.slice(2))}\n`);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) main();
