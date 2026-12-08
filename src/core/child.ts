import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";

import { BLACKBOARD_READ, BLACKBOARD_WRITE } from "./blackboard.ts";
import { steerSeqFromText, textOfContent, type SteerEvidence } from "./steer.ts";
import type {
  ChildDelivery,
  ChildReport,
  CommandOutcome,
  ChildUsage,
  ClaimCoverage,
  Deliverable,
  Isolation,
  ReportChannel,
} from "./types.ts";

// 起子代理：拼命令 + spawn。
// 「子代理的话不可信，子代理的动作可信」——这里只负责让它跑起来并把原始输出接住。

/** stderr 只留尾巴：喷涌的输出会把主方的内存撑爆。 */
const STDERR_KEEP_CHARS = 64 * 1024;

/** 孩子 stdout 的内存上限，超了砍头留尾（报告和用量在最末尾）。 */
export const STDOUT_KEEP_CHARS = 16 * 1024 * 1024;

export interface ChildHandle {
  pid: number;
  onOutput(callback: (chunk: string) => void): void;
  onExit(callback: (exitCode: number, stderr: string) => void): void;
  kill(signal: NodeJS.Signals): void;
}

export type SpawnChild = (
  argv: string[],
  env: NodeJS.ProcessEnv,
  options?: { cwd?: string },
) => ChildHandle;

/**
 * 子进程以用户身份跑（信任姿态与所有 pi 扩展一致，无 OS 沙箱）。
 * 三条硬规矩：
 *   ① 听 close 不听 exit —— exit 会比管道里的数据先来，一来就收工，丢掉最后的报告和用量。
 *   ② 起不来要报错，不能崩 —— spawn 失败只发 error，不许抛未捕获异常把主方带走。
 *   ③ 退出可能早于你订阅 —— 晚订阅要补发一次退出码，否则会永远等不到。
 */
export function spawnChild(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  options?: { cwd?: string },
): ChildHandle {
  const child = spawn(argv[0]!, argv.slice(1), {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    // 不给 cwd 时**连键都不出现**：省掉一个假键，父方「共享目录」这件事就不被伪装成「指定了目录」。
    ...(options?.cwd ? { cwd: options.cwd } : {}),
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + String(chunk)).slice(-STDERR_KEEP_CHARS);
  });
  // stdout 必须**无条件**排空：管道缓冲满了子进程会卡在写上面，永远不退出。
  // 订阅者只是「旁听」，没订阅时也不能让管道堵死（实测：不消费 stdout ⇒ close 事件不来）。
  const listeners: Array<(chunk: string) => void> = [];
  child.stdout.on("data", (chunk) => {
    const text = String(chunk);
    for (const listener of listeners) listener(text);
  });
  let exitCode: number | null = null;
  let onExit: ((code: number, stderr: string) => void) | undefined;
  // close 对「被信号杀死」的进程给 (null, signal)：按 POSIX 记 128+signo（SIGKILL=137、SIGTERM=143）；
  // 起不来（spawn error，code=-1）或信号不明才记 -1。
  const settle = (code: number | null, signal: NodeJS.Signals | null = null): void => {
    if (exitCode !== null) return;
    const signo = signal ? osConstants.signals[signal] : undefined;
    exitCode = code ?? (signo !== undefined ? 128 + signo : -1);
    onExit?.(exitCode, stderr);
  };
  // spawn 失败（ENOENT 等）只发 error 不发 exit：不监听会以未捕获异常崩掉宿主
  child.on("error", (error) => {
    stderr = `${stderr}spawn error: ${error.message}\n`.slice(-STDERR_KEEP_CHARS);
    settle(-1);
  });
  // close 等 stdio 流关闭后才触发；exit 可能早于管道尾部数据（报告/usage 会丢尾）
  child.on("close", (code, signal) => settle(code, signal));
  return {
    pid: child.pid ?? 0,
    onOutput: (callback) => {
      listeners.push(callback);
    },
    onExit: (callback) => {
      onExit = callback;
      if (exitCode !== null) callback(exitCode, stderr); // 订阅晚于退出：补发
    },
    kill: (signal) => {
      child.kill(signal);
    },
  };
}

/** 附加块：告诉子代理它是什么、交付物是什么。 */
export const SUBAGENT_CONTEXT_BLOCK = [
  "<pi-dispatch-context>",
  "你是被派出去的子代理：看不到父方的对话，你的最后一段话就是交付物。",
  "你的最终消息就是父方读到的东西——把结论写在正文里，不要只放在 JSON 块里。",
  "</pi-dispatch-context>",
].join("\n");

/** 块内吞用户原文的地方做实体转义——未转义的 <> 会伪造标签、破坏块边界。 */
function escapeXmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** 回执工具名——契约块与解析器共用，别写两处。 */
export const CHILD_REPORT_TOOL_NAME = "child_report";

/**
 * 报告契约。刻意零 import——这里是契约的唯一持有者。
 * 报告是摘要，**交付物是正文**——不能把正文藏进 JSON 块。
 */
export const REPORT_CONTRACT_BLOCK = [
  "<child-report-contract>",
  `Before finishing, deliver a child report — preferably by calling the ${CHILD_REPORT_TOOL_NAME} tool (its schema fixes the shape); if that tool is not available, put a fenced JSON block at the very end of your final message:`,
  "```json",
  '{ "summary": "one sentence conclusion", "why": "why you conclude so", "assessment": "how it actually went", "findings": [{ "what": "claim", "evidence": "where it comes from" }], "files_touched": ["relative/path"], "verified": [{ "command": "pnpm test", "exitCode": 0 }], "usage": { "input": 0, "output": 0, "cost": 0, "turns": 0 } }',
  "```",
  "Rules: the report is a SUMMARY — it is NOT the deliverable. The deliverable is your prose answer, in exactly the format the task asked for; never hide the deliverable inside the JSON block.",
  'The report judges in three sections. "summary" = what you concluded (one sentence). "why" = why you conclude so — if your instructions contained a <pi-dispatch-why> block, take it as input (answer the parent\'s actual motive); otherwise reason from the task text alone. "assessment" = how the work actually went — quality judgment, problems hit, deviations, what remains unverified; its main anchor is the same: the why block if you received one, else the task text.',
  'Goodhart pin: "assessment" must name at least one concrete problem, risk, limitation, or thing to recheck. If it is uniformly positive, the parent treats the whole report as not delivered.',
  '"files_touched", "verified" and "usage" are a receipt for the parent\'s machine cross-check, not prose — keep them exact: files you actually touched, checks you actually ran (commands exactly as run).',
  "Do NOT write report/summary .md files — your final message is what the parent reads.",
  "findings/files_touched/verified/usage may be omitted when empty.",
  "</child-report-contract>",
].join("\n");

/**
 * 工具通道的入参形状——与契约块里的 JSON 例子一一对应。
 * pi 按它校验孩子的调用；父方从 toolResult 的 details.report 读回。
 */
export const CHILD_REPORT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "one sentence conclusion" },
    why: {
      type: "string",
      description:
        "why you conclude so — take the <pi-dispatch-why> block as input if you received one, else reason from the task text",
    },
    assessment: {
      type: "string",
      description:
        "how it actually went: quality judgment, problems hit, deviations, what remains unverified; must name at least one concrete problem/risk/limitation/recheck — uniformly positive is treated as not delivered",
    },
    findings: {
      type: "array",
      description: "load-bearing evidence only; omit this field when empty",
      items: {
        type: "object",
        properties: { what: { type: "string" }, evidence: { type: "string" } },
        required: ["what"],
      },
    },
    files_touched: {
      type: "array",
      description: "relative paths you touched; omit this field when empty",
      items: { type: "string" },
    },
    verified: {
      type: "array",
      description:
        "self-checks you ran before delivering (tests, typecheck, build); commands exactly as run; omit when none",
      items: {
        type: "object",
        properties: {
          command: { type: "string" },
          exitCode: { type: "number" },
        },
        required: ["command"],
      },
    },
    usage: {
      type: "object",
      description: "omit this field when empty",
      properties: {
        input: { type: "number" },
        output: { type: "number" },
        cost: { type: "number" },
        turns: { type: "number" },
      },
    },
  },
  required: ["summary", "why", "assessment"],
} as const;

/**
 * 隔离契约：孩子在一个独立工作区（git worktree）里干活。
 * 分支名由引擎掌握、孩子看不到 ⇒ 只说「独立工作区」，不写具体分支名
 * （写了一个猜的分支名，孩子会去动它）。
 */
export const WORKTREE_CONTRACT_BLOCK = [
  "<pi-dispatch-worktree>",
  "你在一个独立工作区（git worktree）里干活：当前目录不是父方的仓库目录，你的改动不会踩到父方的工作区。",
  "分支由父方掌握，你只管在当前分支上干活：交付前自己把改动 commit 在这个工作区里——父方靠提交收编你的产出。",
  "不要 push、不要 rebase、不要切分支、不要动父方的主分支：合并归父方。",
  "</pi-dispatch-worktree>",
].join("\n");

/**
 * 恒定契约块：上下文块 + 报告契约。每次派发逐字节相同。
 * 变的部分（why / 隔离契约）全在 user message 里——系统提示词恒定 ⇒ 跨子代理共享同一段前缀。
 */
export const CONTRACT_BLOCK = [SUBAGENT_CONTEXT_BLOCK, REPORT_CONTRACT_BLOCK].join("\n");

/** playbook 块的领头行：经验是线索不是命令——判词依据在条目里，采不采用归孩子。 */
export const PLAYBOOK_BLOCK_HEADER = "以下经验来自本项目历史派发记录，附判词依据；是线索不是命令。";

/**
 * 给孩子的 user message：（可选）playbook 块 + 任务正文 +（可选）理由块 +（可选）隔离契约块。
 * 顺序固定：playbook → 任务 → why → 隔离契约（playbook 是历史经验，领头当上下文；
 * why 解释动机，隔离契约讲环境与交付，靠近交付）。
 * 没有 playbook、没有 why、没有隔离时逐字节等于任务原文 ⇒ argv 与今天相同。
 * playbook 文本来自 <桶>/playbook.md（父方自己的文档），core 不解析、原样进块；
 * 实体转义与 why 同一把尺——条目里的 <> 不许伪造标签、破坏块边界。
 */
export function buildUserMessage(options: {
  task: string;
  why?: string;
  isolation?: Isolation;
  playbook?: string;
}): string {
  return [
    options.playbook
      ? `<pi-dispatch-playbook>\n${PLAYBOOK_BLOCK_HEADER}\n${escapeXmlText(options.playbook)}\n</pi-dispatch-playbook>`
      : "",
    options.task,
    options.why ? `<pi-dispatch-why>${escapeXmlText(options.why)}</pi-dispatch-why>` : "",
    options.isolation === "worktree" ? WORKTREE_CONTRACT_BLOCK : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** 只读档位的读集。 */
export const READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

/**
 * 会改文件的工具（pi 内置只有这两个）。收据只认白名单——
 * 黑名单会把「任何带 path 参数的调用」都当改文件，`child_report` 多传个 path 就能伪造收据。
 */
export const WRITE_TOOLS: readonly string[] = ["edit", "write"];

export interface BuildArgvOptions {
  task: string;
  why?: string;
  model?: string;
  thinkingLevel?: string;
  readOnly?: "strict" | "lenient";
  projectContext?: "auto" | "none";
  /** 子代理能不能写脚本批量调工具。 */
  allowScripts?: boolean;
  /** 隔离档位。给了 worktree 就追加隔离契约段（cwd 由引擎用 spawn 第三参给）。 */
  isolation?: Isolation;
  /** 要不要开共享黑板。开了 strict 档也放行黑板那两个工具（唯一的白名单例外）。 */
  blackboard?: boolean;
  /** 孩子自己的扩展文件路径——用 -e 装进孩子，回执工具才在。 */
  childExtensionPath?: string;
  /** playbook 文本（<桶>/playbook.md 的原样内容）。给了就在 user message 领头加经验块。 */
  playbook?: string;
  /** 会话当前模型（调用没给时的回落）。 */
  sessionModel?: string;
  /** pi 版本——--no-mcp 只在 1.1.0 之后有。 */
  piVersion?: string;
  /** pi 可执行文件。默认走 PATH 里的 pi。 */
  piPath?: string;
}

/** 空串是坏值（会变成 `--model ""`），当没给处理。 */
function nonEmpty(value: string | undefined): string | undefined {
  return value && value.trim() !== "" ? value : undefined;
}

/**
 * --no-mcp 出现于 pi 1.1.0；解不出版本按不支持处理（发了会报错）。
 */
export function supportsNoMcp(piVersion?: string): boolean {
  if (!piVersion) return false;
  const [major = "0", minor = "0"] = piVersion.trim().replace(/^v/, "").split(".");
  const M = Number.parseInt(major, 10);
  const m = Number.parseInt(minor, 10);
  if (Number.isNaN(M) || Number.isNaN(m)) return false;
  return M > 1 || (M === 1 && m >= 1);
}
/**
 * 拼子代理的命令行。
 * 每一段都有理由（规格第 10 节）：
 *   -p --no-session --mode json  不留磁盘状态；输出是机器能读的事件流
 *   --append-system-prompt       挂恒定契约块（上下文 + 报告契约）——逐字节相同 ⇒ 前缀可共享
 *   --no-extensions --no-skills  减重：砍掉自动发现带进孩子的散文与技能
 *   -e builtin:codemode          allowScripts 时把写程序的能力显式带进来
 *   --tools 名单                 只读档位收窄；带 codemode 才不会被名单砍掉
 *   user message 放最后          playbook + 任务 + why + 隔离契约（变的内容不进系统提示词）
 */
export function buildPiArgv(options: BuildArgvOptions): string[] {
  const argv = [nonEmpty(options.piPath) ?? "pi", "-p", "--no-session", "--mode", "json"];
  argv.push("--append-system-prompt", CONTRACT_BLOCK);
  // 减量：砍自动发现带进孩子的宿主面散文与技能
  argv.push("--no-extensions", "--no-skills");
  // 回执工具：把本扩展自己装进孩子（显式 -e 不受 --no-extensions 影响）
  if (options.childExtensionPath) argv.push("-e", options.childExtensionPath);
  // 孩子的固定税一大块：项目上下文（AGENTS.md/CLAUDE.md）
  if (options.projectContext === "none") argv.push("--no-context-files");
  if (supportsNoMcp(options.piVersion)) argv.push("--no-mcp");
  // 解析序：调用参数 → 会话当前模型；思考档位挂 :<thinking> 后缀
  // 空串是坏值（会变成 --model ""），当没给处理
  const model = effectiveModel({ model: options.model, sessionModel: options.sessionModel });
  if (model) {
    const thinking = nonEmpty(options.thinkingLevel);
    const modelArg = thinking ? `${model}:${thinking}` : model;
    argv.push("--model", modelArg);
  }
  argv.push(...strictToolsArgv(options));
  // allowScripts：命令行显式给的扩展不受 --no-extensions 影响 ⇒ 减量效果不丢
  if (options.allowScripts) argv.push("-e", "builtin:codemode");
  // `--` 分隔符：任务后面的一切都是位置参数，不许被当旗标
  // （pi 的 args.js 有 `--` 分支：1.0.0 起就有，见 node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js）
  argv.push("--", buildUserMessage(options));
  return argv;
}

/**
 * 模型解析序：调用给的 → 会话当前模型。空串是坏值，当没给处理。
 * 抽成一处是因为 buildPiArgv 与引擎都要它（引擎要用它查模型目录）。
 */
export function effectiveModel(options: {
  model?: string;
  sessionModel?: string;
}): string | undefined {
  const model = nonEmpty(options.model) ?? nonEmpty(options.sessionModel);
  return model;
}

/**
 * 只读档位的工具名单；非 strict 不收窄——收窄会把 bash/edit/write 全砍掉。
 * allowScripts 时读集里必须含 codemode，否则「能力进来了也调不到」
 * （实测：--tools 白名单会砍掉没列进去的扩展工具）。
 * 黑板是唯一的例外：strict 档也放行黑板那两个工具——只读子代理要能跟兄弟交换信息。
 */
function strictToolsArgv(options: BuildArgvOptions): string[] {
  if (options.readOnly !== "strict") return [];
  const tools = [
    ...READ_ONLY_TOOLS,
    CHILD_REPORT_TOOL_NAME,
    ...(options.allowScripts ? ["codemode"] : []),
    ...(options.blackboard ? [BLACKBOARD_READ, BLACKBOARD_WRITE] : []),
  ];
  return ["--tools", tools.join(",")];
}

/** 从 pi 的事件流里抽出来的东西。 */
export interface ParsedChildStream {
  /** 最后一条 assistant 消息的文本部分（「最后一段胜出」） */
  text: string;
  /** 工具通道读到的报告 */
  toolReport: ChildReport | null;
  /** 宿主侧 message_end 上报的 usage */
  observedUsage: ChildUsage | null;
  /** 所有轮次的用量合计（每轮 usage 是单次请求量，账要按累计算） */
  observedUsageTotal: ChildUsage | null;
  /** 逐轮用量明细（缓存复用分析要它；累计 == observedUsageTotal） */
  observedTurns: TurnUsage[];
  /** 流里实测到的孩子模型/provider */
  observedModel: string | null;
  observedProvider: string | null;
  /** 孩子的真实工具轨迹——父核对结论用，不靠模型自述 */
  delivery: ChildDelivery;
  /** pi 在 system 消息里给孩子声明的工具名（父方事实，不是模型自述） */
  declaredTools: string[];
  /** 运行中转向的投递证据（queue_update → user 回显 → assistant） */
  steerEvidence: SteerEvidence;
}

/** 路径清单上限：父面只看前几条，超出部分不记。 */
const MAX_PATHS = 20;

/** 命令清单上限：留最近 N 条——对质关心的是交付前跑没跑。 */
const MAX_COMMANDS = 20;
/** 单条命令保留长度：超长截尾。匹配方向是「声称 ⊆ 观测」，截观测的尾不伤命中。 */
const COMMAND_KEEP_CHARS = 500;

/** 事件流的累积器。解析分四个小家，各自只碰自己那部分。 */
interface StreamAcc {
  text: string;
  toolReport: ChildReport | null;
  observedUsage: ChildUsage | null;
  /** 所有轮次的用量合计（每轮 usage 是单次请求量，账要按累计算） */
  usageTotal: ChildUsage | null;
  /** 逐轮用量明细（缓存复用分析要它；累计 == usageTotal） */
  turns: TurnUsage[];
  observedModel: string | null;
  observedProvider: string | null;
  tools: Record<string, number>;
  paths: string[];
  commands: string[];
  /** 每条命令的结局（末次胜）：真实退出码 + 三态（与 commands 同受上限） */
  outcomes: Map<string, CommandOutcome>;
  /** 有收据但配不上 toolCallId 的维度：结局未知，按「证据丢了」处理 */
  lostPath: boolean;
  lostCommand: boolean;
  /** 收据撞到上限丢过条目：截断是丢了证据，判「对不上」时要放行 */
  pathsTruncated: boolean;
  commandsTruncated: boolean;
  errors: number;
  /** 畸形事件行数（不是合法事件）：好行照留，坏行计数。 */
  malformed: number;
  /** pi 给孩子声明的工具名（system 消息的 sections.tools） */
  declaredTools: string[];
  queuedSteers: Array<{ seq: number; line: number }>;
  deliveredSteers: Array<{ seq: number; line: number }>;
  seenSteers: Array<{ seq: number; line: number }>;
  /** user 回显后还没等到 assistant 的 seq */
  pendingSeen: number[];
  reportLine?: number;
  /**
   * 已发起但还没收到 end 的工具调用：toolCallId → 这次调用要记的收据。
   * 失败的调用不算「碰过」——不然 5 次全失败的 edit、跑挂的 `pnpm test` 都能凑出自述对上。
   * end 事件带 toolCallId 但不带 args，所以收据只能在 start 时暂存、end 时再定去留。
   */
  pendingWrites: Map<string, { path?: string; command?: string }>;
}

/** 事件流里只关心这几种形状。 */
interface StreamEvent {
  type?: string;
  message?: {
    role?: string;
    toolName?: string;
    model?: string;
    provider?: string;
    content?: Array<{ type?: string; text?: string }>;
    /** system 消息的段落（sections.tools = 声明的工具清单） */
    sections?: unknown;
    usage?: {
      input?: number;
      output?: number;
      cost?: { total?: number } | number;
      cacheRead?: number;
      cacheWrite?: number;
    };
    structuredContent?: unknown;
    details?: unknown;
  };
  toolName?: string;
  args?: { path?: unknown; command?: unknown };
  isError?: boolean;
  /** 工具结果：pi 的 bash 把真实退出码放在 result.structuredContent.exit_code */
  result?: { isError?: boolean; structuredContent?: { exit_code?: unknown } };
  /** 工具调用 id：start 与 end 带同一个值，用来把「发起」和「成败」配成一对 */
  toolCallId?: string;
  steering?: unknown;
}

function emptyStreamAcc(): StreamAcc {
  return {
    text: "",
    toolReport: null,
    observedUsage: null,
    usageTotal: null,
    turns: [],
    observedModel: null,
    observedProvider: null,
    // 无原型对象：工具名 "__proto__" / "constructor" 也能正常计数
    tools: Object.create(null) as Record<string, number>,
    paths: [],
    commands: [],
    outcomes: new Map(),
    lostPath: false,
    lostCommand: false,
    pathsTruncated: false,
    commandsTruncated: false,
    errors: 0,
    malformed: 0,
    declaredTools: [],
    queuedSteers: [],
    deliveredSteers: [],
    seenSteers: [],
    pendingSeen: [],
    pendingWrites: new Map(),
  };
}

function evidenceOf(acc: StreamAcc): SteerEvidence {
  return {
    queued: acc.queuedSteers,
    delivered: acc.deliveredSteers,
    seen: acc.seenSteers,
    ...(acc.reportLine !== undefined ? { reportLine: acc.reportLine } : {}),
  };
}

/**
 * pi 给孩子声明的工具名（system 消息的 sections.tools，形如 "- codemode: 跑脚本"）。
 * 这是父方观测到的事实：codemode 在不在声明里，看的是 pi 打的工具清单，
 * 不是孩子正文里复述的字符串。
 */
export function declaredToolNames(sections: unknown): string[] {
  if (!sections || typeof sections !== "object" || !("tools" in sections)) return [];
  const tools = sections.tools;
  if (typeof tools !== "string") return [];
  const names: string[] = [];
  for (const line of tools.split("\n")) {
    const match = /^\s*-\s+([A-Za-z0-9_.-]+)\s*:/.exec(line);
    if (match && !names.includes(match[1]!)) names.push(match[1]!);
  }
  return names;
}

/**
 * 这是一次写类工具调用要记的路径（读类工具与 bash 不给路径）。
 * 读类工具（read/grep/find/ls）不算——读过不等于改过，否则「自述改了 N 个文件」
 * 只要把那 N 个文件读一遍就能对上（实测可洗白）。
 */
function writablePath(toolName: string, args: { path?: unknown } | undefined): string | undefined {
  // 白名单而不是黑名单。黑名单只排读类工具，于是**任何**带 `path` 参数的工具调用成功
  // 都会被当成「改过文件」——`child_report` 多传一个 `path` 就能凭空造一条收据换到
  // 「已核对」（实测可达）。pi 内置的写类工具只有 edit / write。
  // shortcut: `sed -i` / `cat >` 这类 bash 副作用没有 args.path，进不了路径收据——
  // 全程用 bash 改文件又不写正文的孩子可能被判 absent。要么看 worktree，要么认这个盲区。
  if (!WRITE_TOOLS.includes(toolName)) return undefined;
  const path = args?.path;
  if (typeof path !== "string" || !path) return undefined;
  return path;
}

/**
 * 记一条改过的路径。到上限就丢并置 truncated。
 * 只在工具调用**成功**后才调（见 takeToolEvent）：失败的不算碰过。
 */
function recordPath(path: string, acc: StreamAcc): void {
  if (acc.paths.includes(path)) return;
  if (acc.paths.length >= MAX_PATHS) {
    acc.pathsTruncated = true;
    return;
  }
  acc.paths.push(path);
}

/**
 * 这次调用要记的命令串（只有 bash——它的效果就是命令行，codemode 最终也走 bash 执行）。
 * 与 `writablePath` 对称：只回答「要记什么」，不落账（落账时机由 takeToolEvent 定）。
 */
function commandOf(toolName: string, args: { command?: unknown } | undefined): string | undefined {
  if (toolName !== "bash") return undefined;
  const command = args?.command;
  if (typeof command !== "string" || !command) return undefined;
  return command.length > COMMAND_KEEP_CHARS ? `${command.slice(0, COMMAND_KEEP_CHARS)}…` : command;
}

/**
 * 记一条跑过的命令。原样记串不解析；保最近 N 条（交付前的验证命令在尾部）。
 * 成功失败都记——跑过就是出勤。是不是「兑现」看 failedCommands（见 claimSatisfied）：
 * 声称 exitCode:0 的自述不能拿一条失败观测顶过去。
 */
function recordCommandText(command: string, acc: StreamAcc): void {
  // 同一串重跑：移到队尾（淘汰顺序按最近一次跑），旧条目只留一条。
  const at = acc.commands.indexOf(command);
  if (at >= 0) acc.commands.splice(at, 1);
  acc.commands.push(command);
  if (acc.commands.length > MAX_COMMANDS) {
    const dropped = acc.commands.shift();
    // 淘汰必须同步：结局账只能是 commands 的子集，
    // 否则两本账的窗口错位，会把「跑挂过、后来被挤出结局列表」的命令当成功。
    if (dropped !== undefined) acc.outcomes.delete(dropped);
    acc.commandsTruncated = true;
  }
}

/**
 * 记一条命令的结局（末次胜）。
 * 同一条命令后来跑通了 ⇒ 覆盖旧结局（「跑挂 → 改代码 → 再跑通过」是常态，
 * 不覆盖的话这个最常见的动作会被判成谎报）。
 * 掩码过的「成功」不算数：`pnpm test || true` 整条成功，测试未必过 ⇒ 不覆盖已有的失败结局。
 */
function recordCommandOutcome(command: string, outcome: ToolOutcome, acc: StreamAcc): void {
  const prev = acc.outcomes.get(command);
  if (prev?.outcome === "failed" && outcome.outcome === "ok" && hasMaskingSeparator(command))
    return;
  acc.outcomes.set(command, {
    command,
    ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
    outcome: outcome.outcome,
  });
}

/**
 * 一次工具执行到底成没成——**三态**，不是两态。
 *
 * 为什么不是两态：pi 的 bash 把真实退出码放在 result.structuredContent.exit_code，
 * 而旧口径只看 isError——没有 isError 就当成功。于是「结局完全未知的一次执行」
 * 在账上长得跟成功一模一样（命令进 commands、路径进 paths）。
 *
 * 判定顺序（保守优先）：isError=true ⇒ failed；否则退出码非 0 ⇒ failed；
 * 退出码 0 ⇒ ok；否则 isError=false ⇒ ok（跑通但没码）；两个信号都没有 ⇒ unknown。
 */
export interface ToolOutcome {
  /** 真实退出码（0..255 的整数才认）；没有就缺省 */
  exitCode?: number;
  /** 三态结局 */
  outcome: "ok" | "failed" | "unknown";
}

export function toolOutcomeOf(event: {
  isError?: boolean;
  result?: { isError?: boolean; structuredContent?: { exit_code?: unknown } };
}): ToolOutcome {
  const raw = event.result?.structuredContent?.exit_code;
  const exitCode =
    typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 255 ? raw : undefined;
  const isError = event.isError === true || event.result?.isError === true;
  if (isError) {
    // isError 与 exit_code=0 打架时取失败，但**不带 0 码**：
    // 审计层只认退出码（exit 0 = 跑通，还产写盘证据），
    // 一个报错的执行不能带着 0 码进账——否则它能兑现「声称跑通」的自述。
    return { ...(exitCode !== undefined && exitCode !== 0 ? { exitCode } : {}), outcome: "failed" };
  }
  if (exitCode !== undefined) return { exitCode, outcome: exitCode === 0 ? "ok" : "failed" };
  const ok = event.isError === false || event.result?.isError === false;
  return { outcome: ok ? "ok" : "unknown" };
}

/**
 * 工具轨迹：start 计次并把收据**暂存**，end 计错并决定去留。
 *
 * 为什么要等 end：`isError` 只在 end 上，start 时不知道这次调用成没成。
 * 之前 start 就落账，于是两条洗白通道（都实测可达）：
 *   - 5 次全失败的 edit 也算「碰过 5 个文件」⇒ 照着自述写一遍就换到「已核对」
 *   - 跑挂的 `pnpm test` 也算「跑过」⇒ 声称 `exitCode: 0` 照样「已核对」
 * 路径和命令都按同一套走：**成了才算兑现**。
 */
function takeToolEvent(event: StreamEvent, acc: StreamAcc): void {
  if (event.type === "tool_execution_start") {
    const name = typeof event.toolName === "string" ? event.toolName : "unknown";
    acc.tools[name] = (acc.tools[name] ?? 0) + 1;
    const callId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
    const path = writablePath(name, event.args);
    const command = commandOf(name, event.args);
    // 没有 toolCallId 就配不上 end，不知道这次调用成没成 ⇒ 不落账；
    // 但要记下「这一维有东西没核到」，否则收据凭空变少、判词会把诚实孩子判成没支撑。
    if (callId === undefined) {
      if (path !== undefined) acc.lostPath = true;
      if (command !== undefined) acc.lostCommand = true;
    }
    if (callId !== undefined && (path !== undefined || command !== undefined)) {
      acc.pendingWrites.set(callId, {
        ...(path !== undefined ? { path } : {}),
        ...(command !== undefined ? { command } : {}),
      });
    }
  } else if (event.type === "tool_execution_end") {
    const outcome = toolOutcomeOf(event);
    if (outcome.outcome === "failed") acc.errors++;
    const callId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
    if (callId === undefined) return;
    const pending = acc.pendingWrites.get(callId);
    if (pending === undefined) return;
    acc.pendingWrites.delete(callId);
    // 路径：只有**已知跑通**才算改到东西。
    // 结局未知（既没退出码也没 isError）不是成功——但也不能当失败：那一维的证据是缺的，
    // 记 lostPath ⇒ 判词按「没法对质」放行，而不是误判「对不上」冤枉诚实孩子。
    if (pending.path !== undefined) {
      if (outcome.outcome === "ok") recordPath(pending.path, acc);
      else if (outcome.outcome === "unknown") acc.lostPath = true;
    }
    // 命令：跑过就是跑过——失败也记账，但要带上结局。
    // 整条丢掉的话，诚实报告「我跑了 pnpm test，它 exit 1」的孩子会被判成谎报；
    // 而「声称 exitCode:0」的自述又要靠这个结局才能被拆穿。
    if (pending.command !== undefined) {
      recordCommandText(pending.command, acc);
      recordCommandOutcome(pending.command, outcome, acc);
      // 结局未知（既没退出码也没 isError）：命令确实观测到了，只是成败不可知。
      // 这一维的收据**不可判定** ⇒ 记 lostCommand（与路径侧同构）⇒ 判词按「没法核对」
      // 放行，而不是把它算成「谎报」——命令观测到了，只是没拿到结局。
      if (outcome.outcome === "unknown") acc.lostCommand = true;
    }
  }
}

/** 用量：自报的 cacheRead/cacheWrite/cost 缺省就不出键。逐字段 finite——NaN 会污染账。 */
function takeUsage(usage: NonNullable<NonNullable<StreamEvent["message"]>["usage"]>): ChildUsage {
  const cost = typeof usage.cost === "number" ? usage.cost : usage.cost?.total;
  return {
    input: finiteNumber(usage.input),
    output: finiteNumber(usage.output),
    ...(usage.cacheRead !== undefined ? { cacheRead: finiteNumber(usage.cacheRead) } : {}),
    ...(usage.cacheWrite !== undefined ? { cacheWrite: finiteNumber(usage.cacheWrite) } : {}),
    ...(cost !== undefined ? { cost: finiteNumber(cost) } : {}),
  };
}

/** 一轮 assistant 回合的用量明细：缓存复用分析要它（首轮 = 数组第 0 个）。 */
export interface TurnUsage {
  /** 本轮 prompt 的未命中 token */
  input: number;
  output: number;
  /** 本轮命中缓存的 token */
  cacheRead: number;
  cacheWrite: number;
  /** 本轮 prompt 总 token（input + cacheRead + cacheWrite） */
  promptTokens: number;
}

/** ChildUsage → TurnUsage：缺席字段按 0（与 addUsage 的口径一致），promptTokens 当场钉死。 */
function turnUsageOf(usage: ChildUsage): TurnUsage {
  const input = usage.input ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  return {
    input,
    output: usage.output ?? 0,
    cacheRead,
    cacheWrite,
    promptTokens: input + cacheRead + cacheWrite,
  };
}

/** 有限数才留（NaN / Infinity 一律当没给）。 */
function finiteNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** assistant 消息：正文「最后一段胜出」，顺带记模型与用量。 */
function takeAssistant(message: NonNullable<StreamEvent["message"]>, acc: StreamAcc): void {
  // 工具回执的文本不能当正文——交付物只从 assistant 消息取
  if (message.role !== "assistant") return;
  if (typeof message.model === "string") acc.observedModel = message.model;
  if (typeof message.provider === "string") acc.observedProvider = message.provider;
  // content 形状随 pi 版本变：非数组按「没有文本」跳过；元素不是对象也跳过（content:[null] 不许炸）
  const parts = Array.isArray(message.content) ? message.content : [];
  acc.text = parts
    .filter(
      (part): part is { type?: string; text?: string } =>
        Boolean(part) && typeof part === "object" && part.type === "text",
    )
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("\n");
  if (message.usage) {
    const usage = takeUsage(message.usage);
    acc.observedUsage = usage;
    // 逐轮明细：首轮复用率要从第 0 轮算，只有总额时分不出「首轮」与「全程」
    acc.turns.push(turnUsageOf(usage));
    // 正文取最后一条，用量要累加——每一轮都花了钱
    acc.usageTotal = addUsage(acc.usageTotal, usage);
  }
}

/** 用量累加：逐轮相加（每轮 usage 是单次请求量，不是累计值）。 */
function addUsage(total: ChildUsage | null, next: ChildUsage): ChildUsage {
  const sum = (a: number | undefined, b: number | undefined): number => (a ?? 0) + (b ?? 0);
  return {
    input: sum(total?.input, next.input),
    output: sum(total?.output, next.output),
    cacheRead: sum(total?.cacheRead, next.cacheRead),
    cacheWrite: sum(total?.cacheWrite, next.cacheWrite),
    cost: sum(total?.cost, next.cost),
  };
}

/** queue_update / steering 元素：字符串或 {text}；其余形状忽略。 */
function steerText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { text?: unknown }).text === "string")
    return (value as { text: string }).text;
  return textOfContent(value);
}

/** queue_update：只记带标记的 seq；空队列不清已有证据。 */
function takeQueueUpdate(event: StreamEvent, acc: StreamAcc, line: number): void {
  const items = Array.isArray(event.steering) ? event.steering : [];
  for (const item of items) {
    const seq = steerSeqFromText(steerText(item));
    if (seq === undefined) continue;
    if (!acc.queuedSteers.some((entry) => entry.seq === seq)) acc.queuedSteers.push({ seq, line });
  }
}

/** user 回显：首行精确标记 + 该 seq 已进过 steering 队列才算送达（初始 prompt 伪造不算）。 */
function takeUserSteer(
  message: NonNullable<StreamEvent["message"]>,
  acc: StreamAcc,
  line: number,
): void {
  const seq = steerSeqFromText(textOfContent(message.content));
  if (seq === undefined) return;
  if (!acc.queuedSteers.some((entry) => entry.seq === seq)) return;
  if (!acc.deliveredSteers.some((entry) => entry.seq === seq)) {
    acc.deliveredSteers.push({ seq, line });
    acc.pendingSeen.push(seq);
  }
}

/** assistant 回合：回显后的第一条 assistant 记 seen；再后面的不重复记。 */
function takeAssistantSeen(acc: StreamAcc, line: number): void {
  for (const seq of acc.pendingSeen) {
    if (!acc.seenSteers.some((entry) => entry.seq === seq)) acc.seenSteers.push({ seq, line });
  }
  acc.pendingSeen = [];
}

/** 工具通道的报告：structuredContent > details.report > details 本体。 */
function takeToolReport(
  message: NonNullable<StreamEvent["message"]>,
  acc: StreamAcc,
  line: number,
): void {
  if (message.role !== "toolResult" || message.toolName !== CHILD_REPORT_TOOL_NAME) return;
  const candidate = (message.structuredContent ??
    (message.details as { report?: unknown })?.report ??
    message.details) as ChildReport | undefined;
  if (candidate && typeof candidate.summary === "string") {
    acc.toolReport = normalizeReport(candidate);
    acc.reportLine = line;
  }
}

/** 只处理转向证据；返回是否已消费该事件。 */
function takeSteerEvent(event: StreamEvent, acc: StreamAcc, line: number): boolean {
  if (event.type === "queue_update") {
    takeQueueUpdate(event, acc, line);
    return true;
  }
  if (event.type !== "message_end" || !event.message) return false;
  if (event.message.role === "user") {
    takeUserSteer(event.message, acc, line);
    return true;
  }
  if (event.message.role === "assistant") {
    takeAssistantSeen(acc, line);
    return true;
  }
  return false;
}

/**
 * 一行 JSON 变成一个事件；畸形行返回 undefined（不许毒化整次解析）。
 * `type` 必须是字符串：`{"type":5}` 不是事件，是坏数据。
 */
function parseLine(line: string): StreamEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const event = parsed as StreamEvent;
    if (event.type !== undefined && typeof event.type !== "string") return undefined;
    return event;
  } catch {
    return undefined;
  }
}

/**
 * 解析 pi --mode json 的事件流（JSONL，一行一个 JSON 对象）。
 * 单个畸形事件不许毒化整次解析——content 形状随 pi 版本变。
 */
/** 一个事件怎么进累积器：分支与顺序照旧，只是从循环里挪出来给增量解析器复用。 */
function consumeEvent(event: StreamEvent, acc: StreamAcc, lineNo: number): void {
  if (event.type === "queue_update") {
    takeSteerEvent(event, acc, lineNo);
    return;
  }
  if (event.type?.startsWith("tool_execution_")) {
    takeToolEvent(event, acc);
    return;
  }
  if (event.type !== "message_end" || !event.message) return;
  // system 消息里的 sections.tools = pi 给孩子声明的工具清单（父方事实）
  if (event.message.role === "system") {
    for (const name of declaredToolNames(event.message.sections)) {
      if (!acc.declaredTools.includes(name)) acc.declaredTools.push(name);
    }
    return;
  }
  if (event.message.role === "user") {
    takeSteerEvent(event, acc, lineNo);
    return;
  }
  if (event.message.role === "assistant") {
    takeAssistant(event.message, acc);
    takeSteerEvent(event, acc, lineNo);
  }
  takeToolReport(event.message, acc, lineNo);
}

/** 累积器 → 解析结果。 */
function finishAcc(acc: StreamAcc): ParsedChildStream {
  // 收尾时有 start 没 end ⇒ 那次调用的结局不知道（子代理被杀、日志被切）。
  // 这是**证据丢了**，不是「没做过」：按维度置截断位，让判词按「没法对质」处理。
  // 只置真的悬着的那一维——一条悬空的 bash 不该把路径那一维也标成不可信。
  let danglingPath = false;
  let danglingCommand = false;
  for (const pending of acc.pendingWrites.values()) {
    if (pending.path !== undefined) danglingPath = true;
    if (pending.command !== undefined) danglingCommand = true;
  }
  // 结局账：按 commands 的顺序取（两本账对齐）；失败的另投影成 failedCommands——
  // 旧记录只有那个字段，保留它，历史判词与失败证据都不丢。
  const outcomes = acc.commands
    .map((command) => acc.outcomes.get(command))
    .filter((outcome): outcome is CommandOutcome => outcome !== undefined);
  const failedCommands = outcomes
    .filter((outcome) => outcome.outcome === "failed")
    .map((outcome) => outcome.command);
  return {
    text: acc.text,
    toolReport: acc.toolReport,
    observedUsage: acc.observedUsage,
    observedUsageTotal: acc.usageTotal,
    observedTurns: acc.turns,
    observedModel: acc.observedModel,
    observedProvider: acc.observedProvider,
    delivery: {
      tools: acc.tools,
      paths: acc.paths,
      commands: acc.commands,
      ...(failedCommands.length > 0 ? { failedCommands } : {}),
      ...(outcomes.length > 0 ? { commandOutcomes: outcomes } : {}),
      errors: acc.errors,
      textChars: acc.text.length,
      ...(acc.malformed > 0 ? { malformed: acc.malformed } : {}),
      ...(acc.pathsTruncated || danglingPath || acc.lostPath
        ? { pathsTruncated: true as const }
        : {}),
      ...(acc.commandsTruncated || danglingCommand || acc.lostCommand
        ? { commandsTruncated: true as const }
        : {}),
    },
    declaredTools: acc.declaredTools,
    steerEvidence: evidenceOf(acc),
  };
}

/**
 * 事件流的增量解析器：喂一截解析一截（半行自己留着），finish() 冲刷末尾的半行。
 *
 * 为什么要有它：父方只保留孩子 stdout 的尾巴（16MB 上限），退出后若拿这份尾巴重解析，
 * 早先的用量、工具通道报告与路径收据全丢了 ⇒ 账上的花费偏小、明明交了报告却被判没交。
 * 改成边喂边解析，解析吃的是**完整流**；喂完整流与一次性解析同一段流结果相等（由等价用例钉住）。
 */
export interface StreamParser {
  /** 喂一段 stdout；跨 chunk 的半行自己留着。 */
  push(chunk: string): void;
  /** 冲刷末尾的半行并交出结果（流结束时调一次）。 */
  finish(): ParsedChildStream;
  /** 运行中快照：判预算要它。 */
  snapshot(): { usage: ChildUsage | null; turns: number };
  /** 逐轮明细——缓存命中分析要它。turns.length 恒等于 snapshot().turns。 */
  turns: TurnUsage[];
}

export function createStreamParser(): StreamParser {
  const acc = emptyStreamAcc();
  let buffer = "";
  let lineNo = 0;
  const consumeLine = (line: string): void => {
    lineNo += 1;
    const event = parseLine(line);
    if (!event) {
      // 坏行计数：不是坏 JSON（那是半行/噪声）也算——「这一行不是事件」就是畸形
      if (line.trim() !== "") acc.malformed += 1;
      return;
    }
    consumeEvent(event, acc, lineNo);
  };
  const drain = (final: boolean): void => {
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      consumeLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
    if (final && buffer !== "") {
      consumeLine(buffer);
      buffer = "";
    }
  };
  return {
    push(chunk: string): void {
      buffer += chunk;
      drain(false);
    },
    finish(): ParsedChildStream {
      drain(true);
      return finishAcc(acc);
    },
    snapshot(): { usage: ChildUsage | null; turns: number } {
      return { usage: acc.usageTotal, turns: acc.turns.length };
    },
    turns: acc.turns,
  };
}

/**
 * 解析 pi --mode json 的事件流（JSONL，一行一个 JSON 对象）。
 * 单个畸形事件不许毒化整次解析——content 形状随 pi 版本变。
 */
export function parseChildStream(stdout: string): ParsedChildStream {
  const parser = createStreamParser();
  parser.push(stdout);
  return parser.finish();
}

/**
 * prompt 通道：从最终文本抠最后一个 fenced JSON 块；解析失败或没有 = none。
 * 三种通道：tool / prompt-json / none——不要合并。
 */
export function extractReportFromText(text: string): {
  report: ChildReport | null;
  channel: ReportChannel;
} {
  const blocks = [...text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)```/g)];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const raw = blocks[i]![1]!.trim();
    if (!raw.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(raw) as ChildReport;
      if (typeof parsed.summary === "string" && parsed.summary.length > 0) {
        return { report: normalizeReport(parsed), channel: "prompt-json" };
      }
    } catch {
      // 不是合法 JSON 的报告块：继续往前找；都没有就是 none
    }
  }
  return { report: null, channel: "none" };
}

/** 报告散文段的上限：summary/why/assessment 各 2KB——report 本身是限字摘要，这是「有回执优先」档的前提。 */
const REPORT_PROSE_MAX_CHARS = 2048;

/** 自称命令的保留长度：声称要短，截尾只伤奇葩不构成误报。 */
const VERIFIED_COMMAND_MAX_CHARS = 200;

function clipReportProse(text: string): string {
  return text.length > REPORT_PROSE_MAX_CHARS ? `${text.slice(0, REPORT_PROSE_MAX_CHARS)}…` : text;
}

export function normalizeReport(parsed: ChildReport): ChildReport {
  return {
    summary: clipReportProse(parsed.summary),
    why: typeof parsed.why === "string" ? clipReportProse(parsed.why) : "",
    assessment: typeof parsed.assessment === "string" ? clipReportProse(parsed.assessment) : "",
    findings: Array.isArray(parsed.findings)
      ? parsed.findings.filter((f) => typeof f?.what === "string").slice(0, MAX_REPORT_ITEMS)
      : undefined,
    files_touched: Array.isArray(parsed.files_touched)
      ? parsed.files_touched
          .filter((f): f is string => typeof f === "string")
          .slice(0, MAX_REPORT_ITEMS)
      : undefined,
    verified: Array.isArray(parsed.verified)
      ? parsed.verified
          .filter((v) => typeof v?.command === "string")
          .slice(0, MAX_REPORT_ITEMS)
          .map((v) => ({
            command:
              v.command.length > VERIFIED_COMMAND_MAX_CHARS
                ? `${v.command.slice(0, VERIFIED_COMMAND_MAX_CHARS)}…`
                : v.command,
            // 退出码只认 0..255 的整数：别的形状当没给（-1 / 999 / NaN 不是进程退出码）
            ...(typeof v.exitCode === "number" &&
            Number.isInteger(v.exitCode) &&
            v.exitCode >= 0 &&
            v.exitCode <= 255
              ? { exitCode: v.exitCode }
              : {}),
          }))
      : undefined,
    usage: normalizeUsage(parsed.usage),
  };
}

/** 报告里清单类字段的条数上限：孩子自报一万条也不许撑爆父方的内存与列表。 */
const MAX_REPORT_ITEMS = 50;

/** 自报用量逐字段必须是有限数：NaN / Infinity 会污染账。 */
function normalizeUsage(usage: ChildUsage | undefined): ChildUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const out: ChildUsage = {};
  for (const field of ["input", "output", "cost", "turns", "cacheRead", "cacheWrite"] as const) {
    const value = usage[field];
    if (typeof value === "number" && Number.isFinite(value)) out[field] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * assessment 是否空转——小窗资格粗筛，不是判词。判词只走 deliverableOf（零命中=unverified，
 * 部分命中=partial）：仓里没有分数/倒扣那套记账，谁也别照着注释想象它存在。
 * 启发式三判据：缺/空、过短（<40 字符）、负面清单信号词零命中。伪问题骗得过词表也进不了正分，无妨。
 */
const ASSESSMENT_SIGNALS = [
  "problem",
  "risk",
  "issue",
  "limitation",
  "deviation",
  "concern",
  "caveat",
  "recheck",
  "fail",
  "wrong",
  "missing",
  "bug",
  "debt",
  "担心",
  "问题",
  "风险",
  "不足",
  "局限",
  "偏差",
  "遗留",
  "待复核",
  "缺陷",
  "坑",
  "错误",
  "没做",
  "未完成",
];

export function assessmentVacuous(report: ChildReport | undefined): boolean {
  const text = report?.assessment?.trim() ?? "";
  if (text.length < 40) return true;
  return !ASSESSMENT_SIGNALS.some((signal) => text.includes(signal));
}

/**
 * 交付核对：自述的路径和收据里的路径是不是同一个文件。
 * 两边写法常不同（相对 vs 绝对），所以比结尾；但按分隔符对齐，
 * 否则 a.ts 会命中 xa.ts。
 */
export function pathMatches(claim: string, path: string): boolean {
  return claim === path || path.endsWith(`/${claim}`) || claim.endsWith(`/${path}`);
}

/** 自述改了文件、收据里一个都对不上 ⇒ 没有实测支撑。没自述或没收据时不判。 */
export function deliveryUnverified(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): boolean {
  const claims = pathClaims(report);
  // 截断过就不判：丢的是收据条目，不是「没改过」的证据
  if (claims.length === 0 || !delivery || delivery.pathsTruncated) return false;
  // 恢复出来的旧记录可能只有 `delivery: {}`：裸读数组会抛错，把整条队列堵死。
  const paths = delivery.paths ?? [];
  return !claims.some((claim) => paths.some((path) => pathMatches(claim, path)));
}

/**
 * 自检自述里的命令（去空白）。对质与覆盖度共用同一口径——
 * 分成两处复制的话，一处改了另一处不变，硬旗和覆盖度就会对同一份自述给出不同答案。
 */
function commandClaims(
  report: ChildReport | undefined,
): Array<{ command: string; exitCode?: number }> {
  return (report?.verified ?? []).filter((claim) => claim.command.trim().length > 0);
}

/**
 * 改动自述里的路径（去空白）。与 commandClaims 同构——判词、硬旗、覆盖度、
 * 截断判定都得数「可核对的条数」，口径必须只有一处。
 * 之前路径侧完全没过滤：`files_touched: ["  "]` 也能换到「已核对」，
 * 与命令侧 `verified: [{command: "   "}]` 是同一个洞的两个入口。
 */
function pathClaims(report: ChildReport | undefined): string[] {
  // 与命令侧同构：命令走 normalizeCommand（会 trim），路径侧原来不 trim，
  // 于是 `files_touched: [" /a.ts "]` 配收据 `/a.ts` 会永远对不上（冤枉诚实孩子）。
  return (report?.files_touched ?? []).map((path) => path.trim()).filter((path) => path.length > 0);
}

/**
 * 一条自述命令是否被观测到。
 *
 * 复合命令（`ls && pnpm test && pnpm lint`）的**每一段**都要被观测到才算兑现。
 * 之前用的是「任一段命中即算整条对上」——那孩子只要跑过 `ls` 就能拿一条
 * 声称三个命令都跑过的自述换到「已核对」（实测可达）。
 * 段内仍用 `segmentsMatch`（token 级 + 参数交错容忍）；段间要求每一段各自有出处，
 * 但不要求来自同一条 bash（真机常常拆成多次调用）。
 */
function claimSatisfied(
  claim: { command: string; exitCode?: number },
  observations: CommandOutcome[],
): boolean {
  // 明确声称「exitCode:0」= 声称跑通了：只认**已知跑通**的观测。
  // 结局未知（既没退出码也没 isError）不是跑通——它只是"不知道"，
  // 拿它顶账等于把「没证据」当「有证据」。
  // 没写 exitCode 的只声称「跑过」——诚实报告「跑了但挂了」不该被判成谎报。
  const wantOk = claim.exitCode === 0;
  const claimTruncated =
    claim.command.length >= VERIFIED_COMMAND_MAX_CHARS && claim.command.endsWith("…");
  const claimText = claim.command.replaceAll(/\s+/g, " ").trim();
  const usable = (observation: CommandOutcome): boolean => !wantOk || observation.outcome === "ok";

  // 照实抄整串（含多行）永远算兑现——「commands exactly as run」写的就该认，
  // 不该因为观测侧不按换行切而冤枉它。
  if (
    observations.some(
      (observation) =>
        usable(observation) && observation.command.replaceAll(/\s+/g, " ").trim() === claimText,
    )
  ) {
    return true;
  }

  // 否则逐段对质：声称的每一段都要在某条观测里找到出处，
  // 声称跑通时还要求那一段的成败没被掩码（scanCommand 的 known）。
  const claimSegs = scanCommand(claim.command, true);
  if (claimSegs.length === 0) return false;
  const observedSegs = observations
    .filter(usable)
    .map((observation) => scanCommand(observation.command, false));
  return claimSegs.every((seg) =>
    observedSegs.some((segs) =>
      segs.some(
        (os) => (!wantOk || os.known) && segmentsMatch(seg.tokens, os.tokens, claimTruncated),
      ),
    ),
  );
}

/**
 * 收据里的命令观测（带三态结局）。
 *
 * 旧记录（只有 failedCommands、没有 commandOutcomes）按**旧口径回退**：
 * 不在失败名单里的视作 ok——历史判词不变，失败证据也不丢。
 * 新记录里 commandOutcomes 缺哪条命令，那条就是结局未知。
 */
function observationsOf(delivery: ChildDelivery | undefined): CommandOutcome[] {
  if (!delivery) return [];
  const commands = delivery.commands ?? [];
  const outcomes = delivery.commandOutcomes;
  if (outcomes === undefined) {
    const failed = new Set(delivery.failedCommands ?? []);
    return commands.map((command) => ({
      command,
      outcome: failed.has(command) ? ("failed" as const) : ("ok" as const),
    }));
  }
  const byCommand = new Map(outcomes.map((outcome) => [outcome.command, outcome]));
  return commands.map(
    (command) => byCommand.get(command) ?? { command, outcome: "unknown" as const },
  );
}

/**
 * 自检对质：报告声称的自检一条都没兑现 ⇒ 声称没有实测支撑。
 * 没声称就不判（只读档孩子没有 bash，契约允许 omit 此字段）。
 *
 * 只在命令收据**那一维完整**时才判：收据被截断（上限／流被切／结局不明）时，
 * 那一维本来就对不了质——那是「没法核对」，不是指控（见 receiptGap）。
 * 段级 × token 级：命令必须「是」观测里跑过的一条命令，不能只是别人嘴里的词
 * （echo/grep 正文里的同名字符串不算跑过）。参数交错与环境变量前缀容忍；
 * 方向仍是宁漏勿冤：标了由父方复核，和 deliveryUnverified 一个哲学。
 * shortcut: 不认 time/sudo/npx 等 wrapper 前缀（会误标未跑），误报出现再补白名单。
 * shortcut: 旗标一律当装饰——`pnpm lint --help` 能满足声称的 `pnpm lint`。
 * 收紧它会把「旗标写法不同」的正常情况判成谎报，按 spec「别乱报警」的优先级放行。
 * shortcut: 刻意构造的字符串（转义引号、旗标值冒充 token）已按 shell 语义处理，
 * 但字符串启发式对「专门造一个来骗」的输入不可能做到滴水不漏——判词只是给父方的线索，
 * 真正的保证是父方会复核（spec「旗标≠一定在撒谎」）。
 */
export function verifyUnverified(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): boolean {
  const claims = commandClaims(report);
  // 截断过就不判：观测只留最近 N 条，旧命令被挤掉不是「没跑过」
  if (claims.length === 0 || !delivery || delivery.commandsTruncated) return false;
  const observations = observationsOf(delivery);
  return !claims.some((claim) => claimSatisfied(claim, observations));
}

/**
 * 改动自述的覆盖度：声称几条、对上几条。只在「部分对上」时返回（全对上/零对上都不返回）。
 * 与 deliveryUnverified 同一套匹配（路径结尾对齐分隔符）；截断过就不算——
 * 丢的是证据，不是罪证，这时候判「对不上」是冤枉真干活的孩子。
 */
export function deliveryCoverage(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): ClaimCoverage | undefined {
  const claims = pathClaims(report);
  if (!delivery || delivery.pathsTruncated) return undefined;
  const paths = delivery.paths ?? [];
  const hit = claims.filter((claim) => paths.some((path) => pathMatches(claim, path)));
  return hit.length > 0 && hit.length < claims.length
    ? { claimed: claims.length, matched: hit.length }
    : undefined;
}

/** 自检自述的覆盖度。同构于 deliveryCoverage，匹配走段级 × token 级。 */
export function verifyCoverage(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): ClaimCoverage | undefined {
  const claims = commandClaims(report);
  if (!delivery || delivery.commandsTruncated) return undefined;
  const observations = observationsOf(delivery);
  const seen = claims.filter((claim) => claimSatisfied(claim, observations));
  return seen.length > 0 && seen.length < claims.length
    ? { claimed: claims.length, matched: seen.length }
    : undefined;
}

/** deliverableOf 的入参：TaskRecord 结构上就满足它，所以 registry 直接丢记录进来。 */
export interface DeliverableInput {
  report?: ChildReport | undefined;
  delivery?: ChildDelivery | undefined;
  deliveryUnverified?: boolean;
  verifyUnverified?: boolean;
  assessmentVacuous?: boolean;
  reportStale?: true | undefined;
  deliveryPartial?: ClaimCoverage;
  verifyPartial?: ClaimCoverage;
}

/**
 * 收据缺口：被截断的那一维**有可核对的自述**，于是那一维没法对质。
 *
 * 判词、引擎、通知三处都用这一份口径——分开算的话，通知会说错降级原因
 * （实测：没交报告 + 命令收据截断 ⇒ 判词因「没报告」而 unverified，
 * 通知却说「收据超出上限」，而那一维根本没有自述要核）。
 */
export function receiptGap(
  report: ChildReport | undefined,
  delivery: ChildDelivery | undefined,
): boolean {
  if (!delivery) return false;
  // 「缺口」＝截断过**且确实有条自述在保留的收据里找不到**。
  // 只按「有自述 + 截断过」算的话，21 条命令之后声称最后一条（它就留在收据里、
  // 也确实对得上）也会被判「没法核对」——那是冤枉，不是保守。
  const paths = delivery.paths ?? [];
  const pathGap =
    delivery.pathsTruncated === true &&
    pathClaims(report).some((claim) => !paths.some((path) => pathMatches(claim, path)));
  const observations = observationsOf(delivery);
  const commandGap =
    delivery.commandsTruncated === true &&
    commandClaims(report).some((claim) => !claimSatisfied(claim, observations));
  return pathGap || commandGap;
}

/**
 * 交付判词。退出码只说进程怎么了，这一列说交付有没有实测支撑——两条轴分开记。
 * 只在定终态时算一次（registry 是唯一合法写入者），永不改 status。
 *   absent     没交报告、正文空的、也没改过文件（空跑：跑了个寂寞）
 *   unverified 有正文没报告，或自述零命中，或 assessment 空转，或报告早于转向，或收据没法对质
 *   partial    有自述，只对上一部分
 *   unclaimed  有报告但没有可核对的自述——只读分析任务的诚实形态，不罚
 *   verified   有自述且全对上
 */
export function deliverableOf(record: DeliverableInput): Deliverable {
  // absent 量的是「父方收到什么」：没报告、没正文、也没改过任何文件。
  // 只看正文会把「改了文件但没写正文」的孩子误判成空跑——它明明动过手，worktree 层面有痕迹。
  // 但**只看 paths 不看 commands**：跑一句 `ls` 不代表有交付，拿 commands 当豁免会让
  // 「跑了个 ls 就啥也没交」也失去空跑信号（实测过这个滑档）。
  // 收据被截断时不下「空跑」结论：证据丢了不等于什么都没做，那是两条不同的话。
  // 用可选链读数组：恢复出来的旧记录可能只有 `delivery: {}`，裸 `.length` 会抛错堵死队列。
  if (
    !record.report &&
    (record.delivery?.textChars ?? 0) === 0 &&
    (record.delivery?.paths?.length ?? 0) === 0 &&
    record.delivery?.pathsTruncated !== true
  ) {
    return "absent";
  }
  if (!record.report) return "unverified";
  // 没有收据就没法对质——导出函数要自己兜住，别指望调用方一定传（引擎路径总有，但这是公开 API）。
  if (!record.delivery) return "unverified";
  if (
    record.deliveryUnverified ||
    record.verifyUnverified ||
    record.assessmentVacuous ||
    record.reportStale
  ) {
    return record.deliveryPartial || record.verifyPartial ? "partial" : "unverified";
  }
  if (record.deliveryPartial || record.verifyPartial) return "partial";
  // 收据被上限截断、那一维又有自述 ⇒ 没法对质。不点指控旗（丢的是证据不是罪证），
  // 但也绝不盖章——否则「先攒满 20 条收据，再随便写」就是一条洗白通道（实测可达）。
  if (receiptGap(record.report, record.delivery)) return "unverified";
  // 声称数按过滤后的口径数：空白自述（`files_touched: ["  "]` 或
  // `verified: [{command: "   "}]`）不是可核对的项，不能换到「已核对」。
  const claims = pathClaims(record.report).length + commandClaims(record.report).length;
  return claims === 0 ? "unclaimed" : "verified";
}

/**
 * 一条切出来的命令段。
 * `known` ＝ 整条命令成功时，这一段的成功能否被推出来：
 * 只有和末尾用 `&&` 串起来的那些段才算（`a && b` 成功 ⇒ a、b 都成功）；
 * 一旦中间隔了 `;` `|` `||` `&` 或换行，前面那些段的成败就被掩掉了。
 */
export interface CommandSegment {
  tokens: string[];
  /** 成败可信（退出码能代表这一段）。 */
  known: boolean;
  /**
   * 这一段的失败可推：整条退出码非零时，能断定「就是这一段失败了」。
   * `known` 回答「它跑通了吗」，`failed` 回答「是它挂的吗」——两个问题不一样：
   * `a && b` 退 1 时两边都不 known 也不可推（不知谁挂），`a ; b` 退 1 时 b 可推。
   */
  failed: boolean;
}

/**
 * 扫一遍命令串，切成段并标出每段「整条成功时能否推出它成功」。引号和反斜杠按 shell 的意思处理：
 * 引号内的分隔符不切、`\"` 不是闭合引号（否则 `echo "x\" && pnpm test"` 会被切出
 * 一段干净的 pnpm test）。`&` 紧邻 `>` 是重定向（2>&1 / &>log），不算控制符。
 *
 * 信任按 shell 的优先级建树后**自顶向下**传播——`|` 最高，`&&`/`||` 同级左结合，
 * `;`/`&`/未加引号换行最低：
 *   And(l,r)           ⇒ 两边都可推（`a && b` 成功 ⇒ a、b 都成功）
 *   Or(l,r)            ⇒ 两边都不可推（`a || b` 成功只说明「至少一边」，另一条可能根本没跑）
 *   Seq(l,r)/Pipe(l,r) ⇒ 只有右边可推；左边的成败被整条退出码掩掉
 * 父节点不可推时，整棵子树一律不可推。观测侧不按换行切——heredoc 正文留在 cat 段里，
 * 段首对不上声称命令。
 */
export function scanCommand(command: string, splitNewlines: boolean): CommandSegment[] {
  type Sep = "and" | "or" | "seq" | "pipe";
  type Node = { leaf: number } | { op: Sep; l: Node; r: Node };
  const stages: string[][] = [];
  const seps: Sep[] = [];
  let quote: string | null = null;
  const hasHeredoc = command.includes("<<");
  let current = "";

  const takeTokens = (): string[] => {
    const tokens = current.trim().replaceAll(/\s+/g, " ").split(" ").filter(Boolean);
    // 环境变量前缀（FOO=1 cmd）不是命令本体：声称 `pnpm test` 不该被 `FOO=1` 挡住。
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]!)) tokens.shift();
    current = "";
    return tokens;
  };
  const closeStage = (): void => {
    const tokens = takeTokens();
    if (tokens.length > 0) stages.push(tokens);
  };
  // 分隔符只在「上一段已经闭合」时记账：`a && ` 的尾巴不产生空段。
  const pushSep = (sep: Sep): void => {
    closeStage();
    if (stages.length > 0 && seps.length === stages.length - 1) seps.push(sep);
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote !== null) {
      current += ch;
      if (ch === "\\" && i + 1 < command.length) {
        current += command[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[++i]!;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1];
    if (ch === "\n" || ch === "\r") {
      // 未加引号的换行就是命令分隔符：整条退出码只反映最后一行，
      // 所以它前面的命令成败一律不可信（和 `;` 同罪）。
      // 例外：heredoc 的正文里有换行，那不是命令——把正文留在 cat 那一段里
      // （段首是 cat，声称的命令自然对不上），整条按「掩码」处理。
      if (splitNewlines || !hasHeredoc) pushSep("seq");
      else current += " ";
      continue;
    }
    if (ch === "&" && next === "&") {
      pushSep("and");
      i++;
      continue;
    }
    if (ch === "&") {
      const prev = command[i - 1];
      if (prev === ">" || next === ">") {
        current += ch;
        continue;
      }
      pushSep("seq");
      continue;
    }
    if (ch === "|" && next === "|") {
      pushSep("or");
      i++;
      continue;
    }
    if (ch === "|") {
      pushSep("pipe");
      continue;
    }
    if (ch === ";") {
      pushSep("seq");
      continue;
    }
    current += ch;
  }
  closeStage();
  // 尾部悬挂的分隔符（`a;` / `a &&`）不参与建树：段已经闭合，后面没有段了。
  // 不丢的话会造出一个幽灵叶子，把 `a;` 里的 a 判成「成败被掩」。
  while (seps.length > 0 && seps.length >= stages.length) seps.pop();

  if (stages.length === 0) return [];

  // 优先级爬升建树（`|` 最高；`&&`/`||` 同级；`;`/`&`/换行最低），全部左结合。
  const PREC: Record<Sep, number> = { pipe: 3, and: 2, or: 2, seq: 1 };
  let cursor = 0;
  const parseExpr = (minPrec: number): Node => {
    let left: Node = { leaf: cursor };
    while (cursor < seps.length) {
      const op = seps[cursor]!;
      if (PREC[op] < minPrec) break;
      cursor++;
      left = { op, l: left, r: parseExpr(PREC[op] + 1) };
    }
    return left;
  };
  const tree = parseExpr(1);

  const known = stages.map(() => false);
  const failed = stages.map(() => false);
  const markAll = (node: Node, value: boolean): void => {
    if ("leaf" in node) known[node.leaf] = value;
    else {
      markAll(node.l, value);
      markAll(node.r, value);
    }
  };
  const failAll = (node: Node, value: boolean): void => {
    if ("leaf" in node) failed[node.leaf] = value;
    else {
      failAll(node.l, value);
      failAll(node.r, value);
    }
  };
  // 失败可推位：只有「退出码必然来自这一段」才为真。
  const markFail = (node: Node, trusted: boolean): void => {
    if (!trusted) {
      failAll(node, false);
      return;
    }
    if ("leaf" in node) {
      failed[node.leaf] = true;
      return;
    }
    if (node.op === "and") {
      // 失败可能出在任一侧，不能指向某一条。
      failAll(node.l, false);
      failAll(node.r, false);
      return;
    }
    if (node.op === "or") {
      // 无论哪侧失败，被点到的那条确实跑过并失败。
      failAll(node.l, true);
      failAll(node.r, true);
      return;
    }
    if (node.op === "pipe") {
      // 有没有 `set -o pipefail` 看不出来：退出码可能来自左侧。
      failAll(node.l, false);
      failAll(node.r, false);
      return;
    }
    // seq：退出码来自最后一条，右边可推。
    failAll(node.l, false);
    markFail(node.r, true);
  };
  const mark = (node: Node, trusted: boolean): void => {
    if (!trusted) {
      markAll(node, false);
      return;
    }
    if ("leaf" in node) {
      known[node.leaf] = true;
      return;
    }
    if (node.op === "and") {
      mark(node.l, true);
      mark(node.r, true);
      return;
    }
    if (node.op === "or") {
      markAll(node.l, false);
      markAll(node.r, false);
      return;
    }
    // seq / pipe：左边成败被整条退出码掩掉，右边继承。
    mark(node.l, false);
    mark(node.r, true);
  };
  mark(tree, true);
  markFail(tree, true);
  // `pipefail` 会让管道的退出码归属整体不可知——整条降级。
  if (/pipefail/.test(command)) failAll(tree, false);

  return stages.map((tokens, index) => ({
    tokens,
    known: known[index] === true,
    failed: failed[index] === true,
  }));
}
/**
 * 这条命令的成败有没有被掩码（`;` `|` `||` 后台 `&` 未加引号的换行）。
 * 直接复用扫描器的结论——两处各写一遍扫描器是上一轮漂移的根因。
 */
function hasMaskingSeparator(command: string): boolean {
  return scanCommand(command, false).some((seg) => !seg.known);
}

/**
 * 两个 token 是否同一个。观测侧可能被截断（带 …），那时按前缀认；
 * **自述侧只有自己也被截断**（超过报告上限、由 normalizeReport 打的 …）才当通配——
 * 否则 `verified:[{command:"…"}]` 能命中任意一条观测，一条 ls 就换到「已核对」。
 */
function tokensEquivalent(claimTok: string, obsTok: string, claimTruncated: boolean): boolean {
  if (claimTok === obsTok) return true;
  if (obsTok.endsWith("…")) return claimTok.startsWith(obsTok.slice(0, -1));
  if (claimTruncated && claimTok.endsWith("…")) return obsTok.startsWith(claimTok.slice(0, -1));
  return false;
}

/**
 * 自述的一段 vs 观测的一段。
 * 自述 token 要按序出现，中间只许夹旗标**及其值**（值被吃掉，不能反手当自述 token，
 * 否则 `npm --prefix test install` 能满足声称的 `npm test`）。
 * 观测比自述多出来的尾巴（--coverage 之类）放行。
 */
export function segmentsMatch(
  claim: string[],
  observed: string[],
  claimTruncated: boolean,
): boolean {
  if (claim.length === 0) return false;
  let j = 0;
  let afterFlag = false;
  for (let i = 0; i < observed.length && j < claim.length; i++) {
    const token = observed[i]!;
    if (afterFlag) {
      afterFlag = false;
      continue;
    }
    if (tokensEquivalent(claim[j]!, token, claimTruncated)) {
      j++;
      continue;
    }
    if (token.startsWith("-")) {
      afterFlag = true;
      continue;
    }
    return false;
  }
  return j === claim.length;
}
