// 收据规则：一份实现，在线离线共用。
//
// 此前在线（core/child.ts 的 recordPath / recordCommandText / recordCommandOutcome）
// 与离线（audit/receipts.ts 的 collectReceipts）各写了一份「路径保最先 N /
// 命令保最近 N / 命令去重移到队尾 / 撞顶置 truncated」。两份没有共享实现，
// 也没有测试钉住——实测两份已经分叉：离线侧不去重（每条 bash 事件都留一条收据），
// 结局取首次；在线侧去重（重跑只留一条）且结局取末次。同一份证据，两边答案不同。
// 现在规则住在这里，两边各自把证据喂进来。
//
// 规则（逐条，改这里等于改两边的行为）：
//   路径   去重；撞顶丢**新的**（保最先 N 条）
//   命令   去重（重跑移到队尾，只留一条）；先记再淘汰（保最近 N 条）；撞顶丢**旧的**
//   结局   末次胜；掩码过的「成功」不覆盖失败；淘汰命令时结局同步淘汰
// 身份用**原始串**：去重键与掩码判据都按原文算，截断（单条命令上限）只作展示。
// 截断当身份 ⇒ 两条前 500 字相同的不同命令撞键、
//   工具   先记再淘汰（保最近 N 条）；结局不可知也置截断位
// 撞顶都置对应的 truncated 位——「丢了证据」不能被当成「没做过」。
import type { CommandOutcome } from "../delivery-types.ts";
import { hasMaskingSeparator } from "../match.ts";
import { isToolReceiptTool, toolReceiptOf, type ToolCallReceipt } from "../tool-calls.ts";

/** 一个窗口长什么样：三个维度各一份上限，再加单条命令的字符上限。 */
export interface ReceiptLimits {
  /** 路径维窗口：保最先 N 条，撞顶丢新的。 */
  maxPaths: number;
  /** 命令维窗口：保最近 N 条（重跑去重后移到队尾）。 */
  maxCommands: number;
  /** 工具调用维窗口（黑板类）：保最近 N 条。 */
  maxToolCalls: number;
  /** 单条命令保留的字符数：超了截尾打 …（Infinity = 不截）。 */
  maxCommandChars: number;
}

/**
 * 在线实时快照的窗口。
 *
 * 任务还在跑，delivery 立刻落库 ⇒ 内存与库体积有约束。
 * 三个值互相独立，各按**在线自己**的分位数定（实测 465 份真实子代理任务日志）：
 *   paths     最大 20，0/465 会话超限 ⇒ 20 够用（保最先 N 条，丢的是最新的路径）
 *   commands  最大 65 ⇒ 65（取实测最大：真实任务里不再被截断；再高只是白占内存）
 *   toolCalls 最大 2 ⇒ 20（黑板类调用量小，20 早已够用，不动）
 */
export const ONLINE_LIMITS: ReceiptLimits = {
  maxPaths: 20,
  maxCommands: 65,
  maxToolCalls: 20,
  maxCommandChars: 500,
};

/**
 * 离线审计的窗口：证据全在手上，默认**全留**。
 *
 * 离线的 `--max N` 是显式上限（能收紧也能放宽）；默认这一份就是「不设限」。
 */
export const UNLIMITED_LIMITS: ReceiptLimits = {
  maxPaths: Number.POSITIVE_INFINITY,
  maxCommands: Number.POSITIVE_INFINITY,
  maxToolCalls: Number.POSITIVE_INFINITY,
  maxCommandChars: Number.POSITIVE_INFINITY,
};

/** 喂给 sink 的一条命令结局（在线是 ToolOutcome，离线是退出码）。 */
export interface CommandOutcomeInput {
  outcome: "ok" | "failed" | "unknown";
  exitCode?: number;
}

/** 收据的收集口：在线与离线都往这里喂证据，规则只有这一份。 */
export interface ReceiptSink {
  /** 记一条改过的路径。 */
  addPath(path: string): void;
  /** 记一条跑过的命令（**原始串**：重跑移到队尾，撞顶丢最旧的）。 */
  noteCommand(command: string): void;
  /** 记一条命令的结局（**原始串**：末次胜；掩码过的「成功」不覆盖失败）。 */
  noteOutcome(command: string, outcome: CommandOutcomeInput): void;
  /** 记一次工具调用（黑板类）：只有已知跑通的才产收据。 */
  noteToolCall(
    name: string,
    args: Record<string, string> | undefined,
    outcome: CommandOutcomeInput["outcome"],
  ): void;
  /** 路径窗口（保最先 N 条）。 */
  readonly paths: readonly string[];
  /** 命令窗口（保最近 N 条，已去重）。 */
  readonly commands: readonly string[];
  /** 命令结局：与 commands 同序，没有结局的跳过。 */
  readonly outcomes: readonly CommandOutcome[];
  /** 工具调用收据（保最近 N 条）。 */
  readonly toolCalls: readonly ToolCallReceipt[];
  /** 路径维丢过证据。 */
  readonly pathsTruncated: boolean;
  /** 命令维丢过证据。 */
  readonly commandsTruncated: boolean;
  /** 工具维丢过证据。 */
  readonly toolCallsTruncated: boolean;
}

/** 单条命令按上限截尾（超长截尾，打 … 尾巴）。 */
function clipCommand(command: string, maxChars: number): string {
  if (maxChars === Number.POSITIVE_INFINITY) return command;
  return command.length > maxChars ? `${command.slice(0, maxChars)}…` : command;
}

/** 造一个收据收集口。规则只有这一份：在线与离线共用。 */
export function createReceiptSink(limits: ReceiptLimits): ReceiptSink {
  const paths: string[] = [];
  const commands: string[] = [];
  /**
   * 每条命令的结局（末次胜）：真实退出码 + 三态（与 commands 同受上限）。
   * 键是**原始串**——去重与掩码判据都按原文，截断只作展示。
   */
  const outcomes = new Map<string, CommandOutcome>();
  const toolCalls: ToolCallReceipt[] = [];
  let pathsTruncated = false;
  let commandsTruncated = false;
  let toolCallsTruncated = false;

  return {
    addPath(path: string): void {
      if (paths.includes(path)) return;
      if (paths.length >= limits.maxPaths) {
        pathsTruncated = true;
        return;
      }
      paths.push(path);
    },
    noteCommand(command: string): void {
      // 身份是原始串：截断只作展示（get commands 时才截）。
      // 同一串重跑：移到队尾（淘汰顺序按最近一次跑），旧条目只留一条。
      const at = commands.indexOf(command);
      if (at >= 0) commands.splice(at, 1);
      commands.push(command);
      if (commands.length > limits.maxCommands) {
        const dropped = commands.shift();
        // 淘汰必须同步：结局账只能是 commands 的子集，
        // 否则两本账的窗口错位，会把「跑挂过、后来被挤出结局列表」的命令当成功。
        if (dropped !== undefined) outcomes.delete(dropped);
        commandsTruncated = true;
      }
    },
    noteOutcome(command: string, outcome: CommandOutcomeInput): void {
      const prev = outcomes.get(command);
      // 掩码过的「成功」不算数：`pnpm test || true` 整条成功，测试未必过 ⇒
      // 不覆盖已有的失败结局。
      if (prev?.outcome === "failed" && outcome.outcome === "ok" && hasMaskingSeparator(command))
        return;
      outcomes.set(command, {
        command: clipCommand(command, limits.maxCommandChars),
        ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
        outcome: outcome.outcome,
      });
    },
    noteToolCall(
      name: string,
      args: Record<string, string> | undefined,
      outcome: CommandOutcomeInput["outcome"],
    ): void {
      if (!isToolReceiptTool(name)) return;
      const receipt = toolReceiptOf(name, outcome, args);
      if (receipt === undefined) {
        // 结局不可知 = 证据不全（不是「没做」）：那一维没法对质。
        if (outcome === "unknown") toolCallsTruncated = true;
        return;
      }
      // 上限与命令维同一口径：先记再淘汰（留最近 N 条），撞顶丢证据 ⇒ 置位。
      toolCalls.push(receipt);
      if (toolCalls.length > limits.maxToolCalls) {
        toolCalls.shift();
        toolCallsTruncated = true;
      }
    },
    get paths(): readonly string[] {
      return paths;
    },
    get commands(): readonly string[] {
      // 展示层截尾：身份（去重 / 掩码判据）始终是原始串。
      return commands.map((command) => clipCommand(command, limits.maxCommandChars));
    },
    get outcomes(): readonly CommandOutcome[] {
      return commands
        .map((command) => outcomes.get(command))
        .filter((outcome): outcome is CommandOutcome => outcome !== undefined);
    },
    get toolCalls(): readonly ToolCallReceipt[] {
      return toolCalls;
    },
    get pathsTruncated(): boolean {
      return pathsTruncated;
    },
    get commandsTruncated(): boolean {
      return commandsTruncated;
    },
    get toolCallsTruncated(): boolean {
      return toolCallsTruncated;
    },
  };
}
