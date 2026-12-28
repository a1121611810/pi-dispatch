// pi 的线上格式：这一层认识 pi，core 不认识。
//
// 搬进来的都是「pi 长什么样」：拼子代理的命令行（旗标、版本门、工具名单）、
// 读 pi --mode json 的事件流（角色、工具事件、退出码的位置）、回执工具的入参形状。
// 规则不搬：收据的三个上限与淘汰规则在 core/evidence/receipts.ts，
// 报告的形状与提示词契约在 core/child-contract.ts。
//
// 依赖方向：host → core。反向不许出现——core 不许 import 本文件。

import { BLACKBOARD_READ, BLACKBOARD_WRITE } from "../core/blackboard.ts";
import {
  CHILD_PROGRESS_TOOL_NAME,
  CHILD_REPORT_TOOL_NAME,
  CONTRACT_BLOCK,
  buildUserMessage,
  normalizeReport,
  type ChildProgress,
} from "../core/child-contract.ts";
import type { ParsedChildStream, StreamParser } from "../core/child-stream-types.ts";
import type { ChildReport } from "../core/delivery-types.ts";
import {
  createReceiptSink,
  ONLINE_LIMITS,
  type ReceiptLimits,
  type ReceiptSink,
} from "../core/evidence/receipts.ts";
import { attributableRedirectTargets } from "../core/match.ts";
import { effectiveModel, nonEmpty } from "../core/model.ts";
import { PROGRESS_BODY_MAX_CHARS, PROGRESS_TITLE_MAX_CHARS } from "../core/progress.ts";
import { steerSeqFromText, textOfContent, type SteerEvidence } from "../core/steer.ts";
import type { DoneWhenCheck, Isolation } from "../core/task-types.ts";
import { isToolReceiptTool, toolCallArgsOf } from "../core/tool-calls.ts";
import type { ChildUsage, TurnUsage } from "../core/usage-types.ts";
/**
 * 工具通道的入参形状——与契约块里的 JSON 例子一一对应。
 * pi 按它校验孩子的调用；父方从 toolResult 的 details.report 读回。
 */
export const CHILD_REPORT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "one sentence" },
    why: { type: "string", description: "why you conclude" },
    assessment: {
      type: "string",
      description: "went; >=1 concrete issue",
    },
    findings: {
      type: "array",
      description: "evidence",
      items: {
        type: "object",
        properties: { what: { type: "string" }, evidence: { type: "string" } },
        required: ["what"],
      },
    },
    files_touched: {
      type: "array",
      description: "paths",
      items: { type: "string" },
    },
    verified: {
      type: "array",
      description: "commands run",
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
      description: "counts",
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

/** 进展工具的入参形状（注册在卡 2 的 index.ts 接线，schema 与长度上限共用一份常量）。 */
export const CHILD_PROGRESS_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", minLength: 1, maxLength: PROGRESS_TITLE_MAX_CHARS },
    body: { type: "string", minLength: 1, maxLength: PROGRESS_BODY_MAX_CHARS },
  },
  required: ["title", "body"],
} as const;

/**
 * 隔离契约：孩子在一个独立工作区（git worktree）里干活。
 * 分支名由引擎掌握、孩子看不到 ⇒ 只说「独立工作区」，不写具体分支名
 * （写了一个猜的分支名，孩子会去动它）。

/** 只读档位的读集。 */
export const READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

/**
 * 会改文件的工具（pi 内置的 edit / write + 本扩展给孩子装的 ast_edit）。收据只认白名单——
 * 黑名单会把「任何带 path 参数的调用」都当改文件，`child_report` 多传个 path 就能伪造收据。
 * 名单里的每个工具都必须在 PATH_ARGS_OF 有路径参数落点（scripts/ast-tools-gate.ts 判）。
 */
export const WRITE_TOOLS: readonly string[] = ["edit", "write", "ast_edit"];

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
  /** 验收标准（逐条判据 + 可选的验证命令）。给了就在 user message 里加验收标准块。 */
  doneWhen?: readonly DoneWhenCheck[];
  /** 父方验收失败反馈（返工轮）。给了就在 user message 里加失败反馈块。 */
  acceptanceFeedback?: string;
  /** 会话当前模型（调用没给时的回落）。 */
  sessionModel?: string;
  /** pi 版本——--no-mcp 只在 1.1.0 之后有。 */
  piVersion?: string;
  /** pi 可执行文件。默认走 PATH 里的 pi。 */
  piPath?: string;
}

/**
 * --no-mcp 出现于 pi 1.1.0；解不出版本按不支持处理（发了会报错）。
 */
export function supportsNoMcp(piVersion?: string): boolean {
  return versionAtLeast(piVersion, 1, 1);
}

/**
 * --tools 的增量语义（`+name`）从 pi 1.1.0 起才有（1.1.0 之前 --tools 是纯白名单：
 * 源码里没有 `options.tools?.some(isToolModifier)` 那条分支）。
 *
 * 事实依据：pi 的 CHANGELOG「[1.1.0] - 2026-10-07 · New Features」写着
 * “Adjust default tools with `+name`/`-name`”；本机装的 pi 1.5.2 的 dist 里
 * 有 `isToolModifier` / `applyToolModifiers`，且 `--tools +codemode` 实测能把
 * codemode 激活（2026-12-13 真机跑，见 test/child.test.ts 的用例）。
 *
 * 老版本上发 `--tools +codemode` ⇒ 白名单里只有「+codemode」这个不存在的名字
 * ⇒ 孩子的工具全被砍掉（连回执工具都没了）。老版本上宁可什么都不发。
 */
export function supportsToolModifiers(piVersion?: string): boolean {
  return versionAtLeast(piVersion, 1, 1);
}

/** 版本号比较：解不出 major/minor ⇒ 当作不支持（发了会报错）。 */
function versionAtLeast(piVersion: string | undefined, major: number, minor: number): boolean {
  if (!piVersion) return false;
  const [rawMajor = "0", rawMinor = "0"] = piVersion.trim().replace(/^v/, "").split(".");
  const M = Number.parseInt(rawMajor, 10);
  const m = Number.parseInt(rawMinor, 10);
  if (Number.isNaN(M) || Number.isNaN(m)) return false;
  return M > major || (M === major && m >= minor);
}
/**
 * 拼子代理的命令行。
 * 每一段都有理由（规格第 10 节）：
 *   -p --no-session --mode json  不留磁盘状态；输出是机器能读的事件流
 *   --append-system-prompt       挂恒定契约块（上下文 + 报告契约）——逐字节相同 ⇒ 前缀可共享
 *   --no-extensions --no-skills  减重：砍掉自动发现带进孩子的散文与技能
 *   -e builtin:codemode          allowScripts 时把写程序的能力显式带进来
 *   --tools 名单                 只读档位收窄；带 codemode 才不会被名单砍掉
 *   --tools +codemode            非 strict + allowScripts：激活 codemode（增量语义）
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
  // allowScripts：显式 -e 装得进来（不受 --no-extensions 影响）⇒ 减量效果不丢。
  // 但 codemode 这个内置扩展注册为 inactive：装进来 ≠ 工具可用，激活靠 --tools。
  //   strict 档的白名单里已经列了 codemode ⇒ 点名即激活，不用再发第二个 --tools。
  //   非 strict 档用增量语义 `--tools +codemode`：默认工具全保留，只加这一个。
  if (options.allowScripts) {
    argv.push("-e", "builtin:codemode");
    if (options.readOnly !== "strict" && supportsToolModifiers(options.piVersion)) {
      argv.push("--tools", "+codemode");
    }
  }
  // `--` 分隔符：任务后面的一切都是位置参数，不许被当旗标
  // （pi 的 args.js 有 `--` 分支：1.0.0 起就有，见 node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js）
  argv.push("--", buildUserMessage(options));
  return argv;
}

/**
 * 只读档位的工具名单；非 strict 不收窄——收窄会把 bash/edit/write 全砍掉。
 * allowScripts 时读集里必须含 codemode，否则「能力进来了也调不到」
 * （实测：--tools 白名单会砍掉没列进去的扩展工具）。
 * ast_edit 也列在白名单里：strict 档的 --tools 会把它砍掉（没开 astEdit 时孩子没注册
 * 这个工具，列个不存在的名字不激活任何东西）。
 * 黑板是唯一的例外：strict 档也放行黑板那两个工具——只读子代理要能跟兄弟交换信息。
 */
function strictToolsArgv(options: BuildArgvOptions): string[] {
  if (options.readOnly !== "strict") return [];
  const tools = [
    ...READ_ONLY_TOOLS,
    CHILD_REPORT_TOOL_NAME,
    CHILD_PROGRESS_TOOL_NAME,
    "ast_edit",
    ...(options.allowScripts ? ["codemode"] : []),
    ...(options.blackboard ? [BLACKBOARD_READ, BLACKBOARD_WRITE] : []),
  ];
  return ["--tools", tools.join(",")];
}

// 收据的三个上限与规则都住在 core/evidence/receipts.ts（在线离线共用一份）——
// 这里只负责把证据喂进去。在线的窗口是 ONLINE_LIMITS，离线（normalize-pi）传无限。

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
  /** 收据：路径 / 命令 / 结局 / 工具调用四维的收集口（规则在 core/evidence/receipts.ts） */
  sink: ReceiptSink;
  /** 有收据但配不上 toolCallId 的维度：结局未知，按「证据丢了」处理 */
  lostPath: boolean;
  lostCommand: boolean;
  /** 工具调用维度（黑板类）的丢证据位 */
  lostToolCall: boolean;
  errors: number;
  /** 畸形事件行数（不是合法事件）：好行照留，坏行计数。 */
  malformed: number;
  /**
   * 这一轮以错误收尾时宿主给的失败原因（provider 错误码与消息）。
   * 空 = 没出错。pi 的 provider 报错时**进程仍以 0 退出**——只看退出码会把
   * 「孩子没跑起来」记成「成功但什么都没交」。
   */
  runError?: string;
  /** 在飞的工具调用计数（start/end 成对进出；停滞护栏要看它）。 */
  toolOpen: number;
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
  pendingWrites: Map<string, { paths?: string[]; command?: string }>;
  /**
   * 已发起但还没收到 end 的**工具调用**（黑板类）：toolCallId → 工具名 + 参数。
   * 与 pendingWrites 同一套「start 暂存、end 定去留」——失败的调用不产收据。
   */
  pendingTools: Map<string, { name: string; args?: Record<string, string> }>;
  /** 已发起未收到 end 的 child_progress：toolCallId → 入参（与收据同一套「成了才算」）。 */
  pendingProgress: Map<string, ChildProgress>;
}

/** 事件流里只关心这几种形状。 */
interface StreamEvent {
  type?: string;
  message?: {
    role?: string;
    toolName?: string;
    model?: string;
    provider?: string;
    /** 这一轮为什么收尾（pi 的取值：stop / toolUse / length / error / aborted） */
    stopReason?: string;
    /** 收尾原因是 error 时，宿主给的失败原因（provider 错误码与消息都在里面） */
    errorMessage?: string;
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
  args?: Record<string, unknown>;
  isError?: boolean;
  /** 工具结果：pi 的 bash 把真实退出码放在 result.structuredContent.exit_code */
  result?: { isError?: boolean; structuredContent?: { exit_code?: unknown } };
  /** 工具调用 id：start 与 end 带同一个值，用来把「发起」和「成败」配成一对 */
  toolCallId?: string;
  steering?: unknown;
}

function emptyStreamAcc(limits: ReceiptLimits): StreamAcc {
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
    sink: createReceiptSink(limits),
    lostPath: false,
    lostCommand: false,
    lostToolCall: false,
    errors: 0,
    malformed: 0,
    toolOpen: 0,
    declaredTools: [],
    queuedSteers: [],
    deliveredSteers: [],
    seenSteers: [],
    pendingSeen: [],
    pendingWrites: new Map(),
    pendingTools: new Map(),
    pendingProgress: new Map(),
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
 * 白名单而不是黑名单：黑名单只排读类工具，于是**任何**带 `path` 参数的工具调用成功
 * 都会被当成「改过文件」——`child_report` 多传一个 `path` 就能凭空造一条收据换到
 * 「已核对」（实测可达）。每个写类工具的路径参数形状钉在 PATH_ARGS_OF（与 WRITE_TOOLS 对齐）。
 * `sed -i` 这类 bash 副作用没有 args.path，进不了路径收据——重定向收据只认
 * `>` / `>>` / `tee`，`sed -i` 本身仍是已知盲区。
 */
const PATH_ARGS_OF: Record<string, (args: { path?: unknown; paths?: unknown }) => string[]> = {
  edit: (args) => singlePath(args.path),
  write: (args) => singlePath(args.path),
  ast_edit: (args) => pathList(args.paths),
};

function singlePath(value: unknown): string[] {
  return typeof value === "string" && value !== "" ? [value] : [];
}

function pathList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item !== "");
}

function writablePaths(
  toolName: string,
  args: { path?: unknown; paths?: unknown } | undefined,
): string[] {
  if (!WRITE_TOOLS.includes(toolName)) return [];
  const extract = PATH_ARGS_OF[toolName];
  if (extract === undefined) return [];
  return extract(args ?? {});
}

/**
 * 记一条改过的路径。到上限就丢并置 truncated。
 * 只在工具调用**成功**后才调（见 takeToolEvent）：失败的不算碰过。
 */
function recordPath(path: string, acc: StreamAcc): void {
  acc.sink.addPath(path);
}

/**
 * 这次调用要记的命令串（只有 bash——它的效果就是命令行，codemode 最终也走 bash 执行）。
 * 与 `writablePath` 对称：只回答「要记什么」，不落账（落账时机由 takeToolEvent 定）。
 */
function commandOf(toolName: string, args: { command?: unknown } | undefined): string | undefined {
  if (toolName !== "bash") return undefined;
  const command = args?.command;
  if (typeof command !== "string" || !command) return undefined;
  return command;
}

/**
 * 记一条跑过的命令。原样记串不解析；保最近 N 条（交付前的验证命令在尾部）。
 * 成功失败都记——跑过就是出勤。是不是「兑现」看 failedCommands（见 claimSatisfied）：
 * 声称 exitCode:0 的自述不能拿一条失败观测顶过去。
 */
function recordCommandText(command: string, acc: StreamAcc): void {
  acc.sink.noteCommand(command);
}

/**
 * 记一条命令的结局（末次胜）。
 * 同一条命令后来跑通了 ⇒ 覆盖旧结局（「跑挂 → 改代码 → 再跑通过」是常态，
 * 不覆盖的话这个最常见的动作会被判成谎报）。
 * 掩码过的「成功」不算数：`pnpm test || true` 整条成功，测试未必过 ⇒ 不覆盖已有的失败结局。
 */
function recordCommandOutcome(command: string, outcome: ToolOutcome, acc: StreamAcc): void {
  acc.sink.noteOutcome(command, outcome);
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
    acc.toolOpen += 1;
    const name = typeof event.toolName === "string" ? event.toolName : "unknown";
    acc.tools[name] = (acc.tools[name] ?? 0) + 1;
    const callId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
    const paths = writablePaths(name, event.args);
    const command = commandOf(name, event.args);
    // 没有 toolCallId 就配不上 end，不知道这次调用成没成 ⇒ 不落账；
    // 但要记下「这一维有东西没核到」，否则收据凭空变少、判词会把诚实孩子判成没支撑。
    if (callId === undefined) {
      if (paths.length > 0) acc.lostPath = true;
      if (command !== undefined) acc.lostCommand = true;
      if (isToolReceiptTool(name)) acc.lostToolCall = true;
    }
    if (callId !== undefined && (paths.length > 0 || command !== undefined)) {
      acc.pendingWrites.set(callId, {
        ...(paths.length > 0 ? { paths } : {}),
        ...(command !== undefined ? { command } : {}),
      });
    }
    // 工具调用收据（黑板类）：第三维——调用有语义，但不是路径也不是命令。
    if (isToolReceiptTool(name) && callId !== undefined) {
      acc.pendingTools.set(callId, { name, args: toolCallArgsOf(event.args) });
    }
  } else if (event.type === "tool_execution_end") {
    acc.toolOpen = Math.max(0, acc.toolOpen - 1);
    const outcome = toolOutcomeOf(event);
    if (outcome.outcome === "failed") acc.errors++;
    const callId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
    if (callId === undefined) return;
    // 工具调用收据（黑板类）：**已知跑通**才产收据——失败/未知都不产
    // （失败＝什么都没写/读到；未知＝结局不可知 ⇒ 那一维证据不全，另置 lost 位）。
    const pendingTool = acc.pendingTools.get(callId);
    if (pendingTool !== undefined) {
      acc.pendingTools.delete(callId);
      // 上限与「跑通才产收据」的口径都在 sink 里（在线离线同一份）。
      const before = acc.sink.toolCallsTruncated;
      acc.sink.noteToolCall(pendingTool.name, pendingTool.args, outcome.outcome);
      if (!before && acc.sink.toolCallsTruncated) acc.lostToolCall = true;
    }
    const pending = acc.pendingWrites.get(callId);
    if (pending === undefined) return;
    acc.pendingWrites.delete(callId);
    // 路径：只有**已知跑通**才算改到东西。
    // 结局未知（既没退出码也没 isError）不是成功——但也不能当失败：那一维的证据是缺的，
    // 记 lostPath ⇒ 判词按「没法对质」放行，而不是误判「对不上」冤枉诚实孩子。
    if (pending.paths !== undefined) {
      if (outcome.outcome === "ok") {
        for (const path of pending.paths) recordPath(path, acc);
      } else if (outcome.outcome === "unknown") acc.lostPath = true;
    }
    // 命令：跑过就是跑过——失败也记账，但要带上结局。
    // 整条丢掉的话，诚实报告「我跑了 pnpm test，它 exit 1」的孩子会被判成谎报；
    // 而「声称 exitCode:0」的自述又要靠这个结局才能被拆穿。
    if (pending.command !== undefined) {
      recordCommandText(pending.command, acc);
      recordCommandOutcome(pending.command, outcome, acc);
      // 重定向写盘证据（规则 4）：整串成功 + 目标所在段可推，才算改过那个文件。
      // 与离线 collectReceipts / 裁判表 truthPathsOf 共用 attributableRedirectTargets
      // （同一份 scanCommand 段归因，不是第二份解析）。`printf x > f || true` 整串退 0
      // 但段不可推 ⇒ 不记；`cmd ; echo` 的前段被分号掩掉 ⇒ 不记。
      if (outcome.outcome === "ok" && outcome.exitCode === 0) {
        for (const target of attributableRedirectTargets(pending.command)) {
          if (target.known) recordPath(target.path, acc);
        }
      }

      // 结局未知（既没退出码也没 isError）：命令确实观测到了，只是成败不可知。
      // 这一维的收据**不可判定** ⇒ 记 lostCommand（与路径侧同构）⇒ 判词按「没法核对」
      // 放行，而不是把它算成「谎报」——命令观测到了，只是没拿到结局。
      if (outcome.outcome === "unknown") acc.lostCommand = true;
    }
  }
}

/**
 * child_progress 的 start/end 配对：start 只认本工具 + 非空 toolCallId + 字符串入参才暂存；
 * end 按 callId 取出即删，仅当 toolOutcomeOf 判出 ok 才回调（isError=true / unknown 都不报）。
 */
function takeProgressEvent(
  event: StreamEvent,
  acc: StreamAcc,
  onProgress: ((progress: ChildProgress) => void) | undefined,
): void {
  if (!onProgress) return;
  const callId =
    typeof event.toolCallId === "string" && event.toolCallId !== "" ? event.toolCallId : undefined;
  if (callId === undefined) return;
  if (event.type === "tool_execution_start") {
    if (event.toolName !== CHILD_PROGRESS_TOOL_NAME) return;
    const args = event.args;
    if (typeof args?.title !== "string" || typeof args?.body !== "string") return;
    acc.pendingProgress.set(callId, {
      title: args.title.slice(0, PROGRESS_TITLE_MAX_CHARS),
      body: args.body.slice(0, PROGRESS_BODY_MAX_CHARS),
    });
    return;
  }
  if (event.type === "tool_execution_end") {
    const pending = acc.pendingProgress.get(callId);
    if (pending === undefined) return;
    acc.pendingProgress.delete(callId);
    if (toolOutcomeOf(event).outcome !== "ok") return;
    onProgress(pending);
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
  // 以错误收尾（provider 报错 / 运行期错误）：失败原因只在这里，退出码仍是 0。
  if (message.stopReason === "error" && typeof message.errorMessage === "string") {
    const reason = firstLine(message.errorMessage);
    if (reason !== "") acc.runError = reason;
  }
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

/** 失败原因取第一行（provider 错误是一整行 JSON，模型与调用方先读得懂第一行）。 */
function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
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
  let danglingToolCall = false;
  for (const pending of acc.pendingWrites.values()) {
    if (pending.paths !== undefined) danglingPath = true;
    if (pending.command !== undefined) danglingCommand = true;
  }
  // 工具调用（黑板类）：有 start 没 end ⇒ 结局不可知 ⇒ 那一维证据不全。
  if (acc.pendingTools.size > 0) danglingToolCall = true;
  // 结局账：按 commands 的顺序取（两本账对齐）；失败的另投影成 failedCommands——
  // 旧记录只有那个字段，保留它，历史判词与失败证据都不丢。
  const outcomes = acc.sink.outcomes;
  const failedCommands = outcomes
    .filter((outcome) => outcome.outcome === "failed")
    .map((outcome) => outcome.command);
  return {
    text: acc.text,
    toolReport: acc.toolReport,
    ...(acc.runError !== undefined ? { runError: acc.runError } : {}),
    observedUsage: acc.observedUsage,
    observedUsageTotal: acc.usageTotal,
    observedTurns: acc.turns,
    observedModel: acc.observedModel,
    observedProvider: acc.observedProvider,
    delivery: {
      tools: acc.tools,
      paths: [...acc.sink.paths],
      commands: [...acc.sink.commands],
      ...(failedCommands.length > 0 ? { failedCommands } : {}),
      ...(outcomes.length > 0 ? { commandOutcomes: [...outcomes] } : {}),
      ...(acc.sink.toolCalls.length > 0 ? { toolCalls: [...acc.sink.toolCalls] } : {}),
      errors: acc.errors,
      textChars: acc.text.length,
      ...(acc.malformed > 0 ? { malformed: acc.malformed } : {}),
      ...(acc.sink.pathsTruncated || danglingPath || acc.lostPath
        ? { pathsTruncated: true as const }
        : {}),
      ...(acc.sink.commandsTruncated || danglingCommand || acc.lostCommand
        ? { commandsTruncated: true as const }
        : {}),
      ...(acc.lostToolCall || danglingToolCall || acc.sink.toolCallsTruncated
        ? { toolCallsTruncated: true as const }
        : {}),
    },
    declaredTools: acc.declaredTools,
    steerEvidence: evidenceOf(acc),
  };
}

// 解析器的接口形状住在 core/child-stream-types.ts（core 要拿解析结果，不认识线上格式）；
// 这里只给 pi 的那一份实现。

export function createStreamParser(
  limits: ReceiptLimits = ONLINE_LIMITS,
  onProgress?: (progress: ChildProgress) => void,
): StreamParser {
  const acc = emptyStreamAcc(limits);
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
    takeProgressEvent(event, acc, onProgress);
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
    openTools(): number {
      return acc.toolOpen;
    },
    turns: acc.turns,
  };
}

/**
 * 解析 pi --mode json 的事件流（JSONL，一行一个 JSON 对象）。
 * 单个畸形事件不许毒化整次解析——content 形状随 pi 版本变。
 */
export function parseChildStream(
  stdout: string,
  limits: ReceiptLimits = ONLINE_LIMITS,
): ParsedChildStream {
  const parser = createStreamParser(limits);
  parser.push(stdout);
  return parser.finish();
}
