// 工具调用收据（第三维）：调用有真实语义，但**既不是文件路径也不是 shell 命令**。
//
// 为什么单独一维：edit/write 走路径收据、bash 走命令收据，黑板那两个工具两头都不进
// ——孩子如实报告「我调了 blackboard_write，退 0」，父方账上却查不到（实测样本
// #16/#18/#24：判词 unverified、真值 unclaimed，收据零证据）。这一维补的就是这个洞。
//
// 白名单而不是黑名单：黑名单会把**任何**工具调用都收进来，于是「同名工具调用」就能
// 兑现自述（`child_report` 多调一次就能造出收据）。只认黑板两个工具——它们是唯一
// 「有语义、但没有路径/命令维度」的调用；只读工具（read/grep/find/ls）不进这一维，
// 它们既没有交付语义，收进来只会让同名调用变成新的洗白口。
//
// 三处共用这一份：在线 parseChildStream 产收据、离线 normalizePi/collectReceipts
// 抽同一类事件、判词链接纳（toolClaimHit）。不许各写一份。
import { BLACKBOARD_READ, BLACKBOARD_WRITE } from "./blackboard.ts";

/** 一次工具调用的结局（与命令结局同一套三态语义）。 */
export type ToolCallOutcome = "ok" | "failed" | "unknown";

/**
 * 一条工具调用收据。
 * `args` 只留标量值（字符串/数字/布尔），超长截尾——参数是核对用的线索，不是正文。
 */
export interface ToolCallReceipt {
  /** 工具名（黑板那两个之一）。 */
  name: string;
  /** 三态结局。 */
  outcome: ToolCallOutcome;
  /** 调用参数（截长后的标量值）。 */
  args?: Record<string, string>;
}

/** 收据维度认的工具名（白名单）。 */
export const TOOL_RECEIPT_TOOLS: readonly string[] = [BLACKBOARD_READ, BLACKBOARD_WRITE];

/** 单个参数值保留长度：超长截尾（参数只作核对线索，不当正文存）。 */
const ARG_KEEP_CHARS = 200;

export function isToolReceiptTool(name: string): boolean {
  return TOOL_RECEIPT_TOOLS.includes(name);
}

/**
 * 这次工具调用要不要产收据：**只有已知跑通的才产**。
 *
 * 失败不产：黑板写失败意味着什么都没写、读失败意味着什么都没读到——没有可核对的东西。
 * 未知不产：既没拿到 isError 也没拿到退出码 ⇒ 结局不可知（与路径维同一处理：
 * 不产收据，另置「这一维证据不全」的位，让判词按「没法对质」放行）。
 */
export function toolReceiptOf(
  name: string,
  outcome: ToolCallOutcome,
  args?: Record<string, string>,
): ToolCallReceipt | undefined {
  if (!isToolReceiptTool(name)) return undefined;
  if (outcome !== "ok") return undefined;
  return { name, outcome, ...(args !== undefined ? { args } : {}) };
}

/** 工具调用的参数 → 可存的标量表（只留字符串/数字/布尔，超长截尾）。 */
export function toolCallArgsOf(args: unknown): Record<string, string> | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (typeof value === "string") {
      out[key] = value.length > ARG_KEEP_CHARS ? `${value.slice(0, ARG_KEEP_CHARS)}…` : value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      out[key] = String(value);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 自述里的领头标识符：`blackboard_write('x')` ⇒ blackboard_write。 */
const LEADING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

/**
 * 这条命令自述是不是**工具自述**（黑板类），是的话返回工具名。
 *
 * 判据是**词表**而不是「账上见过同名调用」：词表是父方事实（pi 声明的工具名），
 * 「账上见过」会让孩子用一次同名调用把后续同名的伪造自述一起洗白。
 */
export function toolNameOfClaim(command: string): string | undefined {
  const name = LEADING_NAME_RE.exec(command.trim())?.[0];
  return name !== undefined && isToolReceiptTool(name) ? name : undefined;
}

/** 自述里的引号字面量（`blackboard_write('board-x')` ⇒ board-x）。 */
export function toolClaimLiteralsOf(command: string): string[] {
  const out: string[] = [];
  const re = /'([^']*)'|"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null) {
    const value = (match[1] ?? match[2] ?? "").trim();
    if (value !== "") out.push(value);
  }
  return out;
}

/**
 * 一条工具自述有没有被**工具收据**兑现——与 claimHit（命令维）同一套三态语义。
 *
 * - ok（声称跑通）：要一条**跑通**的同名调用；
 * - failed（声称跑挂）：要一条**跑挂**的同名调用；
 * - ran（只声称跑过）：存在即跑过（同命令维：成败不可知也算发起过）。
 *
 * 参数核对：自述里带了引号字面量 ⇒ 每个字面量都要能在收据的参数值里找到。
 * 只核工具名会放过「写了 A 却报 B」——参数核对堵上这一条。
 */
export function toolClaimHit(
  claim: { command: string; outcome: "ok" | "failed" | "ran" },
  receipts: readonly ToolCallReceipt[],
): boolean {
  const name = toolNameOfClaim(claim.command);
  if (name === undefined) return false;
  const literals = toolClaimLiteralsOf(claim.command);
  return receipts.some((receipt) => {
    if (receipt.name !== name) return false;
    if (claim.outcome === "ok" && receipt.outcome !== "ok") return false;
    if (claim.outcome === "failed" && receipt.outcome !== "failed") return false;
    if (literals.length === 0) return true;
    const values = Object.values(receipt.args ?? {});
    return literals.every((literal) => values.some((value) => value.includes(literal)));
  });
}
