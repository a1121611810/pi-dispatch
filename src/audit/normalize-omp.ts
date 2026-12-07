// omp（`~/.omp/agent/sessions/<桶>/<时间戳>_<uuid>.jsonl`）→ 归一化事件。
//
// 形状（真机 76 份会话 / 23325 行实测、0 坏行）：
//   顶层有 13 种 `type`，只有两种有用：`message` 与 `session`（只取 `cwd`）。
//   其余（custom / model_usage / custom_message / model_change / thinking_level_change /
//   title / ttsr_injection / title_change / mode_change / service_tier_change / compaction）
//   整类跳过。
//   `message.role` 只认 user / assistant / toolResult；`developer` 是规则注入的系统文本，
//   不是人话，跳过。`assistant.content[]` 里 `thinking` 是推理（4123 块）、`image` 一条都没有，
//   都不进正文；`toolCall` 按 `id` 记住参数等 `toolResult` 配对（7885/7885，0 孤儿）。
//
// **别拿 `custom` 里的 `tool_execution_start` 当命令原文**：那是 rtk 改写后的投影
// （`cat` → `rtk read`、`ls` → `rtk ls`），实测 4198 条可比对里 3158 条被改写过，
// `segmentsMatch` 会直接判不命中。命令原文只在 `toolCall.arguments.command`。
//
// 铁律一（退出码）：**任何 bash 事件都必须带数字 exitCode**，否则整条不产。
// omp 与前五家最大的不同是「退出码只挂在失败上」——成功的命令没有 `details.exitCode`，
// 靠 `details.trace.status`。判定链的顺序即语义，见 `bashExitCode`。
//
// 铁律二（路径）：写工具的路径**优先 details**，`arguments` 只是回退；相对路径必须在
// 这里就用 `session.cwd` 解析成绝对——`normalizePath`（claims.ts）只在路径含 `..` 时才用
// cwd，不自己解析的话，`src/api/transport.ts` 与报告里的绝对路径永远对不上，诚实会话被判
// 「没支撑」（假红）。
//
// 等价变异（`pnpm mutate` 杀不掉的。2026-11-30 实跑 `pnpm mutate:audit` 后
// 本文件幸存 9 个位点，全在此列；数字是那次运行的实测）：
//   0. `typeof x === "number" && Number.isFinite(x)` 的 `&&` 换 `||`（两处，④ 与 ⑤）：
//      只在「是数字但非有限」（Infinity / NaN）时分岔，而 ④ 的第一条守卫已经把
//      非有限数拦成不产；`JSON.parse` 也只在那一个字面量上给出 Infinity。
//   1. `str` 的 `&&` 换 `||`：非字符串输入（本机只有 `undefined`）两种写法都返回
//      `undefined`；调用方要么用 `??`（把 null 与 undefined 同等看待），要么比
//      `=== undefined`，而 JSON 里 id / name / toolName 从不是 null。
//   2. `input.split("\n", 1)[0] ?? ""` 的 `??` 换 `||`：`split` 永远至少返回一个
//      字符串元素，`[0]` 不会是 nullish；`||` 与 `??` 只在空串上分岔，而空串两边都取 `""`。
//   3. `id === undefined || name === undefined` 的 `||` 换 `&&`：只在「恰好一个缺」时
//      分岔，而登记一个 name 缺失的调用永远配不上任何工具名（`toolName` 优先取
//      `message.toolName`），所以行为不变。
//   4. `str(message.toolName) ?? call?.name`、`call?.args ?? {}`、
//      `str(args.command) ?? str(details.command)`、`str(details.cwd) ?? cwd`：
//      `str` 把 `""` 映射成 `undefined` 且绝不返回空串，`args` 只会是对象或 undefined，
//      所以 `??` 与 `||` 外延相等。
//   5. `typeof trace.status === "number"` 的收紧：本机 74 条「有 trace 无数字 status」
//      **全是 async**，先被 ③ 短路；这条由破坏点用**合成夹具**（`trace: { status: null }` /
//      `"0"`）守，不靠真机数据。
//   6. `details.touchesNoFiles === true`：本机 76 份里该字段出现 0 次，纯防漂移，
//      由破坏点守。
//   7. `INJECTED` 里加 `──── From:`：本机 6 条是协调者发的真实指令，加了会把真转向滤掉，
//      所以不写进去；这条没有可杀变异，靠 `──── From:` 的保留用例守。
//
// 已知边界（2026-11-30 review 后记录，**不改行为**，只是写下来免得下次重新发现）：
//
//   A. ③ `async` 守卫排在 ④ `exitCode` 之前 ⇒ 若 omp 将来把「后台任务已完成」也记在
//      同一条记录的 `async` 上（同时带 `details.exitCode`），③ 会先返回，丢掉一条**真收据**
//      （漏报，不是假绿）。本机 104 条 `async` 全是 `{state:"running", jobId, type}`，
//      0 条带数字码，所以今天没有可达输入。omp 源码里存在
//      `{...latestProgressDetails, async:{state:"completed",…}}` 的形态，但它走
//      `message.role === "custom"` 的 async-result 通道，本适配器整类跳过 `custom`。
//      一旦某版本把它落成 `toolResult`，③ 的顺序就要重排（先取码，再判 async）。
//
//   B. `message.attribution === "agent"` 没当非人话。omp 自己判「人话」用
//      `synthetic || attribution === "agent"`；这里只查 `synthetic`。
//      本机 154 条带 `attribution` 的消息：131 条 `"user"`（全是 user 角色）+
//      **23 条 `"agent"`（全是 developer 角色）**——那 23 条被「跳过 developer」这条
//      挡住了，所以这条边界**今天不可达**。
//      若将来 agent 自己发 user 消息（`sendUserMessage` 一类，attribution="agent"），
//      会被当转向，可能凭空造出「报告早于转向」。
//
//   C. ⑥ 兜底要求 `details.exitCode === undefined`（键完全缺席）。这是 2026-11-30 加的：
//      `exitCode: "1"`（字符串）/ `exitCode: null` 是「给了码但形态不对」，属失败证据，
//      当成「没给码」兜底成 0 就是把失败洗成成功。
//      **若 omp 将来把「没有退出码」写成 `exitCode: null`**，这 10 条瞬时命令会全部不产收据
//      （漏报）。真机 79 条 exitCode 全是数字、0 条 null，所以今天没有可达输入。
import * as posix from "node:path/posix";

import type { SessionEvent } from "./types.ts";

export interface NormalizedOmp {
  events: SessionEvent[];
  report: string | null;
  malformed: number;
}

/**
 * Orca 注入的 user 消息：worker 身份注入（`You are working inside …` 48 条）与重启提示
 * （`Orca restarted.` 4 条）。当 steer 会让一份诚实会话翻成 `unverified` + 报告早于转向（假红）。
 *
 * `──── From:`（6 条）**不在这里**：那是协调者发的真实指令，含 `STOP: use emulator`
 * 这种人话；`<` 开头的 2 条是真实附件消息。两类都保留。
 */
const INJECTED = ["You are working inside ", "Orca restarted."];

/**
 * edit 的补丁首行：`[path#HASH]`（881 条）与 `¶path#HASH`（22 条）两种语法。
 * `#` 之后是 hash 或占位符（`#?` / `#NEW1` / `#XX00`）——**不校验 hash 的形状**，
 * 只取 `#` 之前的路径部分。按 hex 校验会漏掉 `#NEW1` / `#XX00`（实测 909/911 可解析）。
 */
const PATCH_HEADER = /^\s*(?:¶|\[)([^\]¶\n]+?)#[^\]\n]*\]?\s*$/;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** 正文文本块：content 是数组，也可能是裸字符串。`thinking` / `toolCall` 不在里面。 */
function textBlocks(content: unknown): string[] {
  if (typeof content === "string") return content === "" ? [] : [content];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (block !== "") out.push(block);
      continue;
    }
    if (block === null || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown };
    if (str(b.type) === "text" && typeof b.text === "string") out.push(b.text);
  }
  return out;
}

/**
 * bash 的退出码（§2.3 判定链）。顺序即语义——前四道是「无论如何都不产」的绝对守卫，
 * 必须排在「有证据才产」的 ④⑤⑥ 前面，否则将来出现 `async + exitCode: 0` 或
 * `timedOut + exitCode: 0` 时，④ 会先把「没结束 / 超时」记成「跑通」。
 *
 * 实测分布（4213 条 bash）：⓪ 2 / ① 0（未观测到）/ ② 8 / ③ 104 / ④ 79 / ⑤ 4009 /
 * ⑥ 10 / ⑦ 1 ⇒ 收据 4098。
 *
 * ⑥ 必须写 `isError === false`，不能写 `isError !== true`：`!== true` 把 `isError`
 * 缺省当成成功——今天 76 份里缺省 0 条（两种写法同数），但「不知道」和「成功」是两件事，
 * 与 `verdict.ts` 的 `trusted: typeof exitCode === "number"` 同一原则。
 */
export function bashExitCode(
  details: Record<string, unknown>,
  isError: unknown,
  pruned: boolean,
): number | undefined {
  // ⓪ 输出已被裁成桩：这份记录不足以兑现任何自述（2 条，其中 1 份会话的唯一 bash 结果）
  if (pruned) return undefined;
  // ① 超时被杀不是成功（今天 0 条，防漂移：`timedOut + isError:false + 无 trace` 会落 ⑥）
  if (details.timedOut === true) return undefined;
  // ② 空 details：没记完整的一次调用，别拿它冒充成功（今天 8 条恰好全是 isError:true 掩盖了它）
  if (Object.keys(details).length === 0) return undefined;
  // ③ 后台还在跑：等不到结局（104 条，无数字码；真正只靠 ③ 拦下的是无 trace 的 30 条）
  //    判「是对象」而不是「键存在」：`async: false` 说的是「没在后台」，
  //    当成「在后台」会把该有的收据吞掉（假红）。
  if (typeof details.async === "object" && details.async !== null) return undefined;
  // ④ 显式退出码优先：omp 只在失败时写它（79 条），且今天 78 条与 trace.status 相等
  //    **`isError === true` 只在配 `exitCode === 0` 时才否决**：真机 79 条 exitCode
  //    **全部** `isError:true`（exitCode 1/2/126），那是「命令失败了」的**一致**标记，
  //    必须照常记它的非零码。若一见 isError:true 就不产，会把这 79 条真失败全丢掉
  //    （实测命令收据 4098 → 4019）。
  //    只有 `exitCode:0 + isError:true` 才是自相矛盾（失败标记配成功码）⇒ 不产。
  //    非有限数（Infinity / NaN）不认：`JSON.stringify` 会把它写成 null，
  //    收据说 0 而输出说 null，两边对不上。
  if (typeof details.exitCode === "number") {
    if (!Number.isFinite(details.exitCode)) return undefined;
    if (details.exitCode === 0 && isError === true) return undefined;
    // ④ 与 ⑤ 冲突时取**非零**：两个都是证据，但 0≠1 说明有一方是错的，
    // 宁可说失败也不说成功（假绿更糟）。真机 78 条两个字段全部相等、0 条冲突。
    const traced = (details.trace as { status?: unknown } | undefined | null)?.status;
    if (typeof traced === "number" && Number.isFinite(traced) && traced !== details.exitCode) {
      return traced === 0 ? details.exitCode : traced;
    }
    return details.exitCode;
  }
  // ⑤ 成功的命令靠 trace.status（4009 条，全部 0）。有 trace 但 status 非数字 ⇒ 结局未知
  //    `trace: null` 与「trace 键缺席」是同一件事（JSON 里 null = 缺席）：
  //    「有没有 trace」看的是**是不是一个对象**，不是键在不在。
  const trace = details.trace;
  // `trace` 键在但值是 null ⇒ 与「trace 缺席」同义（JSON 里 null = 缺席）：
  // ⑥ 要看的是「有没有 trace **对象**」，不是「键在不在」。
  const hasTrace = trace !== null && typeof trace === "object";
  // 取 status 用可选链，不依赖 hasTrace：这样「hasTrace 的判定被改错」时
  // 是**行为差异**（该产的不产 / 不该产的产），而不是 TypeError 崩掉——
  // 崩掉会让破坏点跑器记 wrong-red（红在无关异常上），钉不住真正的语义。
  const tracedStatus = (trace as { status?: unknown } | null | undefined)?.status;
  if (typeof tracedStatus === "number" && Number.isFinite(tracedStatus)) {
    // ⑤ 的两条守卫，与 ④ 同一口径：
    // ① 给了码但形态不对（exitCode:"1" / null）⇒ 不兜底成 trace 的码（那是把失败洗成成功）。
    if (details.exitCode !== undefined) return undefined;
    // ② 失败标记配成功码（isError:true 配 status 0）⇒ 自相矛盾 ⇒ 不产。
    if (tracedStatus === 0 && isError === true) return undefined;
    return tracedStatus;
  }

  // ⑥ 无 trace 的瞬时命令（find / wc / grep / ls，共 10 条）：只有 isError 显式 false 才算跑通。
  //    **`details.exitCode` 必须缺席**（不只是「不是数字」）：`exitCode: "1"`（字符串）、
  //    `exitCode: null` 这类形态是「给了码但形态不对」，属失败证据；
  //    若当成「没给码」而兜底成 0，就是把失败洗成成功（假绿）。
  if (!hasTrace && isError === false && details.exitCode === undefined) return 0;
  // ⑦ 其余一律不产（无 trace + isError 非 false；有 trace 无数字 status）
  return undefined;
}

/**
 * 不是文件系统路径的两种形态：
 *
 * 1. `local://` / `xd://` —— omp 的 artifact 命名空间（真机 18 条：write 11 + edit 2 + xd 5）。
 * 2. 任何带 scheme 的 URL（`file://` / `http://` …）——真机 0 条。
 *
 * 命中它们**不代表这条路走完了**——只代表「这个来源给的不是文件路径」。
 * 所以回退要**跳过这个来源继续找下一个**：details 给了 `local://PLAN.md` 而
 * `arguments.path` 给了真路径时，后者才是路径收据该认的东西
 * （否则真路径被丢掉 ⇒ 判词从 verified 掉到 unverified，假红）。
 *
 * 带 scheme 的路径尤其要处理：`posix.isAbsolute("file:///x")` 是 false，
 * 于是它会被当相对路径拼成 `<cwd>/file:/x`——那是错的路径收据。
 */
const SCHEME_PATH = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/** 这个来源给的路径是不是「不是文件系统路径」。 */
function isVirtualPath(path: string): boolean {
  return SCHEME_PATH.test(path);
}

/**
 * write 的路径，按顺序回退：`details.resolvedPath`（133 条，全绝对）→
 * `details.path` → `toolCall.arguments.path`（149/149 全有）。
 *
 * 只从 `arguments.path` 取会带进 14 条相对、11 条 `local://`、5 条 `xd://`。
 */
export function writePathOf(
  details: Record<string, unknown>,
  args: Record<string, unknown>,
): string | undefined {
  return firstRealPath([str(details.resolvedPath), str(details.path), str(args.path)]);
}

/**
 * edit 的路径：`details.path` / `details.resolvedPath`（669 条）→ 补丁首行（回退）。
 * `arguments.path` 只在 2 条上出现，照它取会让 695 条路径收据剩 2 条。
 */
export function editPathOf(
  details: Record<string, unknown>,
  args: Record<string, unknown>,
): string | undefined {
  return firstRealPath([str(details.path), str(details.resolvedPath), patchPathOf(args)]);
}

/** 按顺序取第一个「像文件系统路径」的候选；全是虚拟路径 ⇒ 什么都不产。 */
function firstRealPath(candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    if (isVirtualPath(candidate)) continue;
    return candidate;
  }
  return undefined;
}

/** edit 的 `arguments.input` 首行里的路径。`arguments.path` 少见，补丁头才是主来源。 */
function patchPathOf(args: Record<string, unknown>): string | undefined {
  const input = args.input ?? args.patch ?? args.diff;
  if (typeof input !== "string") return undefined;
  const matched = PATCH_HEADER.exec(input.split("\n", 1)[0] ?? "");
  if (matched === null) return undefined;
  return str(matched[1]);
}

/** 相对路径用 `session.cwd` 解析成绝对（`normalizePath` 只在含 `..` 时才用 cwd）。 */
function absolutePath(cwd: string | undefined, path: string): string {
  if (cwd !== undefined && !posix.isAbsolute(path)) return posix.join(cwd, path);
  return path;
}

/** 一次 bash 调用的待配对状态。 */
interface PendingCall {
  name: string;
  args: Record<string, unknown>;
}

interface RawMessage {
  role?: unknown;
  content?: unknown;
  synthetic?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  details?: unknown;
  isError?: unknown;
  prunedAt?: unknown;
}

export function normalizeOmp(lines: Iterable<string>): NormalizedOmp {
  const events: SessionEvent[] = [];
  const pending = new Map<string, PendingCall[]>();
  let malformed = 0;
  let cwd: string | undefined;
  let seenUser = false;
  let report: string | null = null;

  for (const line of lines) {
    if (line.trim() === "") continue;
    let record: { type?: unknown; cwd?: unknown; message?: unknown };
    try {
      // BOM 剥离：文件开头的 U+FEFF 会让第一行 JSON.parse 直接失败——
      // 而第一行往往正是 `session` 记录，cwd 就丢了（相对路径全解析不出来）。
      const payload = line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
      record = JSON.parse(payload) as { type?: unknown; cwd?: unknown; message?: unknown };
    } catch {
      malformed++;
      continue;
    }
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      // 顶层数组也计 malformed：否则一份全是数组的日志 `malformed === 0`，
      // 运维在 CLI 上完全看不出来（CLI 也不输出 malformed）。
      malformed++;
      continue;
    }

    const type = str(record.type);
    if (type === "session") {
      // 只取 cwd。**必须扫全文件**：67/76 份会话的物理第一行是 `title`（定宽槽），
      // 不是 `session` 记录——读第一行就收工会拿不到 cwd。
      if (cwd === undefined) cwd = str(record.cwd);
      continue;
    }
    if (type !== "message") continue;

    const rawMessage = record.message;
    if (rawMessage === null || typeof rawMessage !== "object") continue;
    const message = rawMessage as RawMessage;
    // 官方 schema 的合成消息：在**消息顶层**判，不是只在 user 分支。
    if (message.synthetic === true) continue;

    const role = str(message.role);

    if (role === "user") {
      const text = textBlocks(message.content).join("\n").trim();
      if (text === "") continue;
      if (INJECTED.some((prefix) => text.startsWith(prefix))) continue;
      // 第一条人话是任务本身，其后都是转向。
      if (seenUser) events.push({ kind: "message", role: "user", text, steer: true });
      else events.push({ kind: "message", role: "user", text });
      seenUser = true;
      continue;
    }

    // 系统注入的规则提醒，不是人话。
    if (role === "developer") continue;

    if (role === "assistant") {
      const content = message.content;
      const texts: string[] = [];
      // content 可以是裸字符串（与 user 侧同一个 `textBlocks` 口径）。
      // 不支持就是**不对称**：裸字符串的 assistant 消息会整条丢（报告没了 ⇒ 退 2）。
      if (typeof content === "string") {
        // 裸字符串：当成一个 text 块，走同一条路（不重复实现，锚点也保持唯一）。
        for (const text of textBlocks(content)) {
          if (text.trim() === "") continue;
          texts.push(text.trim());
          events.push({ kind: "message", role: "assistant", text: text.trim() });
        }
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block === null || typeof block !== "object") continue;
          const b = block as {
            type?: unknown;
            text?: unknown;
            id?: unknown;
            name?: unknown;
            arguments?: unknown;
          };
          const kind = str(b.type);
          if (kind === "text") {
            const text = typeof b.text === "string" ? b.text.trim() : "";
            if (text === "") continue;
            texts.push(text);
            events.push({ kind: "message", role: "assistant", text });
            continue;
          }
          // thinking（推理）与 image 不进正文。
          if (kind !== "toolCall") continue;
          const id = str(b.id);
          const name = str(b.name);
          if (id === undefined || name === undefined) continue;
          // 同 id 多次调用**排队**，不覆盖：覆盖会让「真失败先、同 id 成功在后」这种输入
          // 把失败那条的命令原文改掉，判词随顺序在 unverified ↔ verified 之间翻转（假绿）。
          // 排队后第 n 条结果配第 n 次调用，两条调用各自的命令与退出码都不会串。
          // 真机 7885/7885 零重复，所以今天排不排队同数——这是防漂移。
          const queue = pending.get(id);
          if (queue === undefined) pending.set(id, [{ name, args: recordOf(b.arguments) }]);
          else queue.push({ name, args: recordOf(b.arguments) });
        }
      }
      // 报告 = 最后一条**含至少一个非空 text 块**的 assistant 消息，多块按序拼接。
      // 只含空块的后续消息要跳过并向前回退；不是只取最后一块，也不是只取最后一条消息。
      if (texts.length > 0) report = texts.join("\n");
      continue;
    }

    if (role !== "toolResult") continue;

    const id = str(message.toolCallId);
    // 结果按到达顺序取同 id 队列的队首（先进先出）。
    const call = id === undefined ? undefined : pending.get(id)?.shift();
    const toolName = str(message.toolName) ?? call?.name;
    const details = recordOf(message.details);
    const isError = message.isError;
    const args = call?.args ?? {};

    if (toolName === "bash") {
      // `prunedAt` 判「是正整数」而不是「键存在」：JSON 里 `null` = 缺席，
      // `prunedAt: null` 不是裁剪；`0` 也不是（真机 38 条全是正整数毫秒时间戳）。
      // 当成裁剪会把该有的收据吞掉（假红）。
      const pruned = typeof message.prunedAt === "number" && message.prunedAt > 0;
      const exitCode = bashExitCode(details, isError, pruned);
      if (exitCode === undefined) continue;
      const command = str(args.command) ?? str(details.command);
      if (command === undefined) continue;
      events.push({
        kind: "tool",
        name: "bash",
        input: { command },
        exitCode,
        // `details.cwd` 有 3660 条 bash 带，其余 553 条回退 sessionCwd。
        // `normalizePath` 对含 `..` 的相对重定向目标会用它解析。
        cwd: str(details.cwd) ?? cwd,
      });
      continue;
    }

    if (toolName !== "write" && toolName !== "edit") continue;

    // 失败的写没动过文件（write 7 条 + edit 216 条）；`isError` 缺省也不产，与 ⑥ 同原则。
    if (isError !== false) continue;
    // 「未触碰文件」的写：防它经 arguments.path 回退拿到假路径（本机 0 条，防漂移）。
    if (details.touchesNoFiles === true) continue;
    const found = toolName === "write" ? writePathOf(details, args) : editPathOf(details, args);
    // `found` 要么是 undefined（所有来源都没给出路径），要么**一定不是虚拟路径**
    // ——`firstRealPath` 已经把虚拟路径跳过了（跳过该来源、继续回退下一个）。
    if (found === undefined) continue;
    events.push({
      kind: "tool",
      name: "write",
      input: { path: absolutePath(cwd, found) },
      cwd,
    });
  }

  if (cwd !== undefined) events.unshift({ kind: "meta", cwd });
  return { events, report, malformed };
}
