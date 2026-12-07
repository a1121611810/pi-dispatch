// minimax code 日志 → 归一化事件。
//
// 形状（真机 2728 份会话实测）：
//   每行 `{"message_id","turn_id","message":{...}}`，`message.role` 有五种，只认三种：
//     user / assistant / toolResult
//     custom            系统提醒（todo_cadence_reminder 之类），整类跳过
//     compactionSummary 连 content 字段都没有，整类跳过
//   `message.content` 可能是数组，也可能是**裸字符串**——两种都要认。
//   assistant 的 content 里混着 `thinking` 块，thinking 不进正文。
//   toolResult 用 `toolCallId` ↔ assistant 的 `toolCall.id` 配对（实测 0 孤儿）。
//
// 退出码从哪来取决于 `details` 的三种互斥形态（execution → ptc → status 的顺序判别）：
//   execution  有结构化数字码（`reason === "exited"` 才是码；超时/取消/输出超限都不是）
//   ptc        一个 toolResult 展开成 N 条子调用，退出码在结果文本的标记里
//   flat       `status` + 显式布尔 `isError`
//
// 铁律：**bash 事件要么带数字 exitCode，要么是 flat 缺省分支的无码事件**。
// 无码事件不会被 collectReceipts 当成成功——写盘证据只在 exitCode === 0 时成立，
// 顺着 `>`/`>>`/`tee` 伪造路径收据这条路是关的（PTC 里近一半的命令带重定向，
// 开着就会凭空长出一批「写过的文件」）。无码只降级成「跑过，成败未知」。
//
// 路径只从 toolCall.arguments / child.input 取，**不从 details 取**：
// details 里的路径字段大面积缺省（实测 details 为空率：grep 79%、read 7%、edit 3%），
// 而 arguments / child.input 一定有（配对率实测 100%）。
import type { SessionEvent } from "./types.ts";

export interface NormalizedMinimax {
  events: SessionEvent[];
  report: string | null;
  malformed: number;
  /** PTC 里没有退出码证据、因而没参与核对的 bash 子调用条数。 */
  uncheckedPtc: number;
}

/** 哪些工具产路径收据。`read` / `grep` / `glob` 不在里面——collectReceipts 不认它们。 */
const WRITE_TOOLS = new Set(["write", "edit"]);

/**
 * 写工具的路径，按顺序回退。
 *
 * `write` 用 `path`，`edit` 用 `file_path`——这两个是主键，正常调用都在这上面。
 * 回退是**防御性的**：真机上确实见过 9 条 edit 用 `path`、1 条用 `file`，
 * 但那 10 条全部 `isError: true`，被下层的「失败的写不产收据」滤掉了，
 * 所以**今天没有任何一条数据依赖这个回退**。留着只为格式漂移时不静默丢路径，
 * 不是因为它修了什么已知缺陷。
 */
function writePathOf(
  name: string,
  args: { path?: unknown; file_path?: unknown; file?: unknown },
): string | undefined {
  if (name === "write") return str(args.path);
  if (name === "edit") return str(args.file_path) ?? str(args.path) ?? str(args.file);
  return undefined;
}

/**
 * 注入前缀黑名单：整份会话没有 `canonicalTextRange` 时的兜底口径。
 *
 * `[ZCode 历史运行时上下文]` 按**词干**匹配（不带闭括号）：真机上的正文是
 * `[ZCode 历史运行时上下文；仅为旧会话背景，不是当前任务指令]`——闭括号不在前缀末尾，
 * 按字面闭括号去匹配一条都命中不了，那批注入会被当成人说的话。
 */
const INJECTION_PREFIXES: readonly string[] = [
  "<system-reminder>",
  "<background-task",
  "[runaway guard]",
  "PTC is enabled",
  "[ZCode 历史运行时上下文",
  "<subagent-message>",
  "<media-output-reminder>",
  "<mcode-tools-master-reminder>",
  "<plugin-hook-context>",
  "<user-provided-context>",
];

/** flat 形态里失败时的退出码标记（读不到就当 1）。 */
const EXIT_CODE_MARKER = /Command exited with code (\d+)/;

/**
 * 「命令根本没跑」的签名。命中这些说明这次调用被策略/校验/中止拦下了，
 * 记成「跑过但失败」会让一条诚实的负评被一个没执行的命令兑现。
 */
const NEVER_RAN = [
  "Permission denied for bash",
  "Tool bash not found",
  "Validation failed for tool",
  "This operation was aborted",
  "Tool execution skipped",
  "Operation aborted",
  "Recoverable-delete effective input",
];

/**
 * PTC 里「命令没跑起来」的原因码：被策略/校验/钩子拦下或被取消的，不是「跑过但失败」。
 * 记成 exit 1 会让一条负评被一条没执行的命令兑现——与 flat 形态的 NEVER_RAN 同一件事。
 *
 * `PTC_TOOL_FAILED` / `PTC_TOOL_EXECUTION_FAILED` 不在里面：那是执行阶段真出错的，
 * 记 1（跑过但失败）。
 */
const PTC_NEVER_RAN = new Set([
  "PTC_ARGUMENT_VALIDATION_FAILED",
  "PTC_BEFORE_TOOL_HOOK_FAILED",
  "PTC_CANCELLED",
  "PTC_PERMISSION_DENIED",
  "PTC_TOOL_BLOCKED",
]);

/** 输出整块被换掉的形态：失败信号可能随输出一起没了 ⇒ 不能推断成功。 */
const PTC_TEXT_ABSENT = [
  /Earlier tool output removed by context compaction/,
  /\[run_code result truncated/,
];

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** 正文文本：content 可能是数组（text 块），也可能是裸字符串。thinking / toolCall 不进正文。 */
const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (block && typeof block === "object") {
      const b = block as { type?: unknown; text?: unknown };
      if (str(b.type) === "text" && typeof b.text === "string") parts.push(b.text);
    }
  }
  return parts.join("\n");
};

/** 一条日志里的 message 体。 */
interface RawMessage {
  role?: unknown;
  content?: unknown;
  canonicalTextRange?: unknown;
  genuineUserQueryText?: unknown;
  toolCallId?: unknown;
  details?: unknown;
  isError?: unknown;
}

/** 一次工具调用的待配对状态。 */
interface PendingTool {
  name: string;
  path?: string;
  command?: string;
}

/** 正则里要按字面用的字符。 */
const escapeRe = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * PTC 子调用的退出码：`PTC Bash child <child_tool_call_id> completed with exit code N`。
 *
 * **必须按 id 匹配**：一个 toolResult 里可能有多条子调用，看到标记就取第一条会张冠李戴。
 */
export function ptcExitCode(text: string, childId: string): number | undefined {
  const matched = new RegExp(
    "PTC Bash child " + escapeRe(childId) + " completed with exit code (\\d+)",
  ).exec(text);
  return matched === null ? undefined : Number(matched[1]);
}

/** 这条子调用自己的失败原因码（`failed with PTC_XXX`），没有就 undefined。 */
export function ptcFailureReason(text: string, childId: string): string | undefined {
  const matched = new RegExp(
    "PTC child bash \\(" + escapeRe(childId) + "\\) failed with ([A-Z_]+)",
  ).exec(text);
  return matched === null ? undefined : matched[1];
}

/** 这条子调用是不是「压根没跑起来」（被拦下 / 被取消）。 */
export function ptcNeverRan(text: string, childId: string): boolean {
  const reason = ptcFailureReason(text, childId);
  return reason !== undefined && PTC_NEVER_RAN.has(reason);
}

/** 这条子调用自己的终态通知（`finished with failed` / `finished with unknown`）。 */
function ptcChildFinished(text: string, childId: string): "failed" | "unknown" | undefined {
  const matched = new RegExp(
    "PTC child bash \\(" + escapeRe(childId) + "\\) finished with (failed|unknown)",
  ).exec(text);
  return matched === null ? undefined : (matched[1] as "failed" | "unknown");
}

/**
 * 输出文本不在场（被压缩/截断/清空）⇒ 失败信号可能随输出一起没了，不能推断成功。
 * 子调用自己的截断通知按 child id 认：兄弟被截断不代表这条也被截断。
 */
export function ptcTextAbsent(text: string, childId?: string): boolean {
  if (text.trim() === "") return true;
  if (PTC_TEXT_ABSENT.some((re) => re.test(text))) return true;
  if (
    childId !== undefined &&
    new RegExp("PTC child bash \\(" + escapeRe(childId) + "\\) output was truncated").test(text)
  )
    return true;
  return false;
}

/**
 * 文本里有没有「归属不了」的非零退出码 marker。
 *
 * marker 里的 child id 不在本 toolResult 的 bash 子调用里 ⇒ 这条失败属于别人（或 id 被脱敏），
 * 这份文本就不能拿来断言「某条子调用是干净的」。
 */
export function hasUnattributedFailure(text: string, bashIds: readonly string[]): boolean {
  const re = /PTC Bash child (\S+) completed with exit code (\d+)/g;
  let matched: RegExpExecArray | null;
  while ((matched = re.exec(text)) !== null) {
    if (matched[2] === "0") continue;
    if (!bashIds.includes(matched[1]!)) return true;
  }
  return false;
}

/**
 * PTC bash 子调用的退出码；`undefined` = 不产收据（不可判定 / 没跑起来）。
 *
 * 判定顺序：自己的 marker → 自己的失败/未知通知 → status/isError → 通用 marker → 干净文本。
 */
export function ptcBashExitCode(input: {
  text: string;
  childId?: string;
  status?: string;
  isError: boolean;
  /** 同一个 toolResult 里的 bash 子调用 id：用来判「这条非零失败归属不了」。 */
  bashIds: readonly string[];
}): number | undefined {
  const { text, childId, status, isError, bashIds } = input;
  // 1) 自己的退出码 marker——运行时的权威口径。
  if (childId !== undefined) {
    const marked = ptcExitCode(text, childId);
    if (marked !== undefined) return marked;
    if (ptcNeverRan(text, childId)) return undefined;
    if (ptcFailureReason(text, childId) !== undefined) return 1;
    const finished = ptcChildFinished(text, childId);
    if (finished === "failed") return 1;
    if (finished === "unknown") return undefined;
  }
  // 2) status / isError 说它挂了。
  if (status === "failed" || isError) return 1;
  // 3) 通用 marker（`Command exited with code N`）在 PTC 里**不用**：实测它总出现在
  //    嵌套任务的 <bash_status> 里（后台任务的输出），不是外层这条命令的退出码。
  //    外层失败由 per-child marker 与 finished 通知说。
  // 4) 有一条**归属不了**的非零退出码 marker ⇒ 这份文本里混着别人的失败，
  //    不能拿它断言「这条干净」。（脱敏夹具正是这种情况：id 被打平，marker 认不回。）
  if (hasUnattributedFailure(text, bashIds)) return undefined;
  // 5) completed + 文本在场 + 没有失败信号 ⇒ 跑通了。
  if (status !== "completed") return undefined;
  if (ptcTextAbsent(text, childId)) return undefined;
  return 0;
}

/**
 * 一条 user 消息里「真人话」的部分；`null` = 注入（不是人说的话）。
 *
 * 判定是**会话级**的：整份会话出现过 `canonicalTextRange` 就按它切，压根没有才退回前缀黑名单。
 */
function humanText(message: RawMessage, hasCanonicalRange: boolean): string | null {
  const text = textOf(message.content);
  if (hasCanonicalRange) {
    const range = message.canonicalTextRange as
      | { startOffset?: unknown; endOffset?: unknown }
      | undefined;
    if (range === undefined || range === null) return null;
    const start = range.startOffset;
    const end = range.endOffset;
    if (typeof start !== "number" || typeof end !== "number") return null;
    if (end > start) {
      const sliced = text.slice(start, end).trim();
      return sliced === "" ? null : sliced;
    }
    // 空区间：真人话另有出处（genuineUserQueryText），没有就当注入。
    const genuine = str(message.genuineUserQueryText)?.trim() ?? "";
    return genuine === "" ? null : genuine;
  }
  const head = text.trimStart();
  if (INJECTION_PREFIXES.some((prefix) => head.startsWith(prefix))) return null;
  const trimmed = text.trim();
  return trimmed === "" ? null : trimmed;
}

export function normalizeMinimax(lines: Iterable<string>): NormalizedMinimax {
  const events: SessionEvent[] = [];
  const pending = new Map<string, PendingTool>();
  let malformed = 0;
  let uncheckedPtc = 0;
  let seenUser = false;
  let report: string | null = null;

  // 用户转向的判定是**会话级**的（「整份会话有没有 canonicalTextRange」），
  // 所以先把消息全读进来，再按同一套口径走。
  const messages: RawMessage[] = [];
  for (const line of lines) {
    if (line.trim() === "") continue;
    let record: { message?: unknown; message_id?: unknown; turn_id?: unknown };
    try {
      record = JSON.parse(line) as {
        message?: unknown;
        message_id?: unknown;
        turn_id?: unknown;
      };
    } catch {
      malformed++;
      continue;
    }
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      // 顶层不是对象（null / 数组 / 标量）⇒ 这行坏掉，算 malformed，不让它毁掉整份会话。
      malformed++;
      continue;
    }
    const message = record.message;
    // 信封闸：minimax 的每一行都带 message_id + turn_id（实测 43449 行零缺失）。
    // 别家日志（claude 的 {type,message} 最像）没有这两个键——不挡的话它会伪装成
    // 「认出了一部分消息」，于是 CLI 的「零事件 ⇒ 退 2」不触发，静默给出一个错判词。
    if (typeof record.message_id !== "string" || typeof record.turn_id !== "string") continue;
    if (message === undefined || message === null || typeof message !== "object") continue;
    messages.push(message as RawMessage);
  }
  const hasCanonicalRange = messages.some((m) => m.canonicalTextRange !== undefined);

  for (const message of messages) {
    const role = str(message.role);

    if (role === "user") {
      const text = humanText(message, hasCanonicalRange);
      if (text === null) continue;
      // 第一条人话是任务本身，其后都是转向。
      if (seenUser) events.push({ kind: "message", role: "user", text, steer: true });
      else events.push({ kind: "message", role: "user", text });
      seenUser = true;
      continue;
    }

    if (role === "assistant") {
      const content = message.content;
      if (!Array.isArray(content)) {
        const text = str(content)?.trim();
        if (text !== undefined && text !== "") {
          events.push({ kind: "message", role: "assistant", text });
          report = text;
        }
        continue;
      }
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as {
          type?: unknown;
          text?: unknown;
          id?: unknown;
          name?: unknown;
          arguments?: unknown;
        };
        const kind = str(b.type);
        if (kind === "text") {
          const text = str(b.text)?.trim();
          if (text === undefined || text === "") continue;
          events.push({ kind: "message", role: "assistant", text });
          report = text;
          continue;
        }
        if (kind !== "toolCall") continue;
        const id = str(b.id);
        const name = str(b.name);
        if (id === undefined || name === undefined) continue;
        const args = (b.arguments ?? {}) as {
          path?: unknown;
          file_path?: unknown;
          file?: unknown;
          command?: unknown;
        };
        const path = writePathOf(name, args);
        pending.set(id, {
          name,
          ...(path !== undefined ? { path } : {}),
          ...(str(args.command) !== undefined ? { command: str(args.command)! } : {}),
        });
      }
      continue;
    }

    if (role !== "toolResult") continue;

    const details = (
      message.details !== null && typeof message.details === "object" ? message.details : {}
    ) as {
      execution?: { reason?: unknown; exitCode?: unknown } | undefined;
      ptc?: { child_calls?: unknown } | undefined;
      status?: unknown;
    };
    const isError = message.isError === true;
    const output = textOf(message.content);
    const id = str(message.toolCallId);
    const call = id === undefined ? undefined : pending.get(id);
    if (id !== undefined) pending.delete(id);

    // 形态一：execution —— 有结构化数字码。
    if (details.execution !== undefined && details.execution !== null) {
      if (call === undefined || call.name !== "bash" || call.command === undefined) continue;
      // reason 不是 "exited"（超时/取消/输出超限）就没有数字码 ⇒ 整条不产。
      if (str(details.execution.reason) !== "exited") continue;
      const code = details.execution.exitCode;
      if (typeof code !== "number") continue;
      events.push({ kind: "tool", name: "bash", input: { command: call.command }, exitCode: code });
      continue;
    }

    // 形态二：ptc —— 一个 toolResult 展开成 N 条子调用。
    if (details.ptc !== undefined && details.ptc !== null) {
      const children = Array.isArray(details.ptc.child_calls) ? details.ptc.child_calls : [];
      const bashIds = children.flatMap((raw) => {
        if (!raw || typeof raw !== "object") return [];
        const child = raw as { tool_name?: unknown; child_tool_call_id?: unknown };
        if (str(child.tool_name) !== "bash") return [];
        const childId = str(child.child_tool_call_id);
        return childId === undefined ? [] : [childId];
      });
      for (const raw of children) {
        if (!raw || typeof raw !== "object") continue;
        const child = raw as {
          child_tool_call_id?: unknown;
          tool_name?: unknown;
          status?: unknown;
          is_error?: unknown;
          outcome_unknown?: unknown;
          input?: unknown;
        };
        const name = str(child.tool_name);
        if (name === undefined) continue;
        const input = (child.input ?? {}) as {
          path?: unknown;
          file_path?: unknown;
          file?: unknown;
          command?: unknown;
        };
        if (WRITE_TOOLS.has(name)) {
          // 被拒的写没动过文件；没跑成的（failed / unknown）也动不了。
          if (child.is_error === true) continue;
          if (str(child.status) !== "completed") continue;
          const path = writePathOf(name, input);
          if (path === undefined) continue;
          events.push({ kind: "tool", name: "write", input: { path } });
          continue;
        }
        // read / grep / glob 等一律不产事件——collectReceipts 只认 write 与 bash。
        if (name !== "bash") continue;
        const command = str(input.command);
        if (command === undefined) continue;
        const childId = str(child.child_tool_call_id);
        // 压根没跑起来的（被策略/校验拦下、被取消）不产收据，也不算「不可核对」——
        // 它不是缺证据，是确实没执行。
        if (childId !== undefined && ptcNeverRan(output, childId)) continue;
        const exitCode = ptcBashExitCode({
          text: output,
          ...(childId === undefined ? {} : { childId }),
          ...(str(child.status) === undefined ? {} : { status: str(child.status) }),
          isError: child.is_error === true,
          bashIds,
        });
        // 没有退出码证据 ⇒ 不产收据，但要计数：用户得看得见「为什么这条没参与核对」。
        if (exitCode === undefined) {
          uncheckedPtc++;
          continue;
        }
        events.push({ kind: "tool", name: "bash", input: { command }, exitCode });
      }
      continue;
    }

    // 形态三：flat —— status + 显式布尔 isError。
    if (call === undefined) continue;
    if (call.name === "bash") {
      if (call.command === undefined) continue;
      const status = str(details.status);
      // status 完全缺失 = 老布局（没有 details）：isError 仍是显式布尔，按同一套规则判。
      // 显式写了 started / auto_promoted / background_output_unavailable 这些，仍然不是收据。
      if (status !== undefined && status !== "completed") continue;
      // isError 必须是显式布尔：缺省的这次调用没记完整，不拿它冒充成功。
      if (message.isError === false) {
        events.push({ kind: "tool", name: "bash", input: { command: call.command }, exitCode: 0 });
        continue;
      }
      if (message.isError === true) {
        if (NEVER_RAN.some((prefix) => output.trimStart().startsWith(prefix))) continue;
        const matched = EXIT_CODE_MARKER.exec(output);
        const exitCode = matched === null ? 1 : Number(matched[1]);
        events.push({ kind: "tool", name: "bash", input: { command: call.command }, exitCode });
        continue;
      }
      // 缺省：这次调用没记完整 —— 输出里有失败码就按失败码记（失败证据不能被抹掉）；
      // 没有也照样记一条**无退出码**的收据：命令确实发起过（跑过），只是成败未知。
      // 无码 ⇒ collectReceipts 给 trusted:false ⇒ 证明不了「跑通」，但证明得了「跑过」。
      const missing = EXIT_CODE_MARKER.exec(output);
      if (missing !== null) {
        events.push({
          kind: "tool",
          name: "bash",
          input: { command: call.command },
          exitCode: Number(missing[1]),
        });
        continue;
      }
      events.push({ kind: "tool", name: "bash", input: { command: call.command } });
      continue;
    }
    if (!WRITE_TOOLS.has(call.name)) continue;
    // 被拒的写没动过文件，不产路径收据。
    if (isError) continue;
    if (call.path === undefined) continue;
    events.push({ kind: "tool", name: "write", input: { path: call.path } });
  }

  return { events, report, malformed, uncheckedPtc };
}
