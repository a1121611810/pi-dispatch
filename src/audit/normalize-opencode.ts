// opencode 会话日志 → 归一化事件。
//
// 输入形状（由 `src/bin/opencode-source.ts` 产出，**本仓内部约定**，不进公开 API）：
//   每行一个 JSON：`{"table":"session"|"message"|"part","data":{…}}`
//
//   - `session` 行（恰好一条，流首）：`{id, directory, version, family}`
//     `family` = `"v2"` | `"v1"`，决定下面两行的键名取值。
//   - `message` 行：`{id, type, seq, data:{…}}`
//     `type` 是上游的 `session_message.type`（user / assistant / system / synthetic / idle / …）
//   - `part` 行：`{…}`，即一条 part 的 `data`。**两条布局都摊成这个形状**：
//     v2 的表布局来自 `session_part.data`；内联布局来自 `session_message.data.content[]`
//     里的元素。归一化器因此不需要知道布局差异。
//
// 为什么 reader 不直接产出 `SessionEvent`：归一化层必须是纯函数，才能用真机样本喂、
// 才能进 `mutate:audit` 的变异范围。DB 的 I/O 与 `node:sqlite` 的 import 在 `src/bin/`，
// 不进 `src/audit/`（否则会随 `exports["./audit"]` 进公开面，Node 22 上人人吃
// `ExperimentalWarning`）。
//
// 元数据实测（本机 167 会话 / 6190 message / 9893 part，2026-12-01）：
//   - 工具名 17 种（两种布局合并）：shell 4964 / read 1475 / compress 303 / execute 259 /
//     grep 186 / edit 140 / write 91 / webfetch 42 / glob 41 / skill 25 / websearch 15 /
//     acp_status 5 / bash 4 / suppress 1 / subagent 1 / question 1 / codegraph.* 1
//   - **只有 `shell` / `bash` 带退出码**；写类工具（write/edit）和 read 类都不带
//   - `session_message.type` 六种：assistant 5512 / idle 237 / user 226 / system 148 /
//     synthetic 66 / model-switched 1
//
// 铁律一（退出码）：任何 bash 事件都必须带数字 exitCode，否则整条不产 —— 见 `opencodeExitCode`
// 的三道闸。无码事件会被 `collectReceipts` 当成成功，顺着 `>` / `>>` 伪造路径收据。
//
// 铁律二（正文）：`reasoning` 不进正文；`system` / `synthetic` / `idle` / `model-switched`
// 整类跳过。`synthetic` 尤其关键 —— 实测里有一条装的是整个项目的 `AGENTS.md` 全文，
// 当 user 消息会造出「假转向」，把报告判成 stale（假红）。
import type { SessionEvent } from "./types.ts";

export interface NormalizedOpencode {
  events: SessionEvent[];
  report: string | null;
  malformed: number;
  /**
   * `execute` 里嵌套的工具调用数。这些调用**没有退出码**，不产命令收据（铁律一），
   * 但也不能静默丢掉 —— 计数报给 CLI 的 notes，用户才分得清「没有」与「跳过了」。
   */
  nestedToolCalls: number;
}

/** 归一化器认的三种工具角色。其余一律不产收据。 */
const WRITE_TOOLS = new Set(["write", "edit"]);
const BASH_TOOLS = new Set(["shell", "bash"]);
const READ_TOOLS = new Set(["read", "grep", "glob", "webfetch", "websearch"]);

/** 进正文的消息类型。其余（system/synthetic/idle/model-switched/自定义）整类跳过。 */
const TEXT_ROLES = new Set(["user", "assistant"]);

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const obj = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * 写类工具的路径。
 *
 * **v1 与 v2 的键名不同，这是最容易漏的一条**：v1 legacy `part` 表用 `filePath`
 * （上游 `opencode/src/tool/write.ts:22`），v2 用 `path`。照 v2 写 v1 分支，
 * v1 的写路径收据一条都产不出来。
 *
 * `edit` 还有第三处：`state.metadata.files[].file`（v2 实测 63/63 都有）。
 */
function writePathOf(
  name: string,
  state: Record<string, unknown>,
  family: string,
): string | undefined {
  const input = obj(state.input);
  if (name === "write") {
    return family === "v1"
      ? (str(input.filePath) ?? str(input.path))
      : (str(input.path) ?? str(input.filePath));
  }
  // edit：主键优先，再兜底 metadata.files[]
  const direct =
    family === "v1"
      ? (str(input.filePath) ?? str(input.path))
      : (str(input.path) ?? str(input.filePath));
  if (direct !== undefined) return direct;
  const files = obj(state.metadata).files;
  if (!Array.isArray(files)) return undefined;
  for (const file of files) {
    const path = str(obj(file).file);
    if (path !== undefined) return path;
  }
  return undefined;
}

/**
 * 一条工具调用事件的退出码。三道闸，顺序固定：
 *
 * ① `state.status !== "completed"` —— 工具层没跑完，不产收据
 * ② `metadata.status === "running"` —— 壳里还在跑（挪到后台），不产收据
 * ③ 退出码必须是**有限数字** —— 字符串 / null / Infinity 都不算
 *
 * **两个闸是并集覆盖本机全部 53 条无码 shell**（闸一抓 5：4 条 error + 1 条 running；
 * 闸二抓 48；两闸不相交，5+48=53，漏网 0）。别用 `metadata.shellID` 当闸 ——
 * 它只覆盖 52/53，是非必要条件。
 *
 * v1 的退出码位置与 v2 不同：legacy `part` 表在 `metadata.exit`，
 * V2/core 的 `session_message` 在 `structured.exit`。reader 用 `family` 告诉这里走哪条。
 */
export function opencodeExitCode(
  state: Record<string, unknown>,
  family: string,
): number | undefined {
  if (str(state.status) !== "completed") return undefined;
  const meta = obj(state.metadata);
  if (str(meta.status) === "running") return undefined;
  const exit = family === "v1" && meta.exit === undefined ? obj(state.structured).exit : meta.exit;
  if (typeof exit !== "number" || !Number.isFinite(exit)) return undefined;
  return exit;
}

/**
 * `execute` 里嵌套了几次工具调用。
 *
 * 口径必须写死，否则 `stats.nestedToolCalls` 没法实现、也没法验：**只数
 * `state.input.code` 里形如 `工具名(` 的调用起点**，同一个工具名重复出现各算一次。
 * 这是保守下界 —— 它不会漏掉真调用，但会把字符串字面量里的同名也数进去。
 * 宁可多报（用户看到「N 次」，实际可能是 N-k 次）也不可少报（少报就成了静默丢弃）。
 */
const NESTED_CALL = /(?:^|[^A-Za-z0-9_.$])([A-Za-z_$][A-Za-z0-9_$.]*)\s*\(/g;

export function nestedCallsIn(code: string): number {
  let count = 0;
  NESTED_CALL.lastIndex = 0;
  while (NESTED_CALL.exec(code) !== null) count++;
  return count;
}

interface PendingMessage {
  role: "assistant" | "user";
  texts: string[];
}

export function normalizeOpencode(lines: Iterable<string>): NormalizedOpencode {
  const events: SessionEvent[] = [];
  const textsByMessage = new Map<string, PendingMessage>();
  /** messageId → role：v1 的 part 行不带 role，靠 message 行给的这条查表。 */
  const rolesByMessage = new Map<string, "assistant" | "user">();
  /** 每条 message 的正文按加入顺序收集；报告取 seq 最大的 assistant。 */
  const ordered: Array<{
    seq: number;
    role: "assistant" | "user";
    text: string;
    messageId: string;
  }> = [];
  let malformed = 0;
  let nestedToolCalls = 0;
  let family = "v2";
  let cwd: string | undefined;

  /** 按出现顺序累积正文：同一 message 的 text part 拼接，换行分隔。 */
  const pushText = (messageId: string, role: "assistant" | "user", text: string, seq: number) => {
    const trimmed = text.trim();
    if (trimmed === "") return;
    const existing = textsByMessage.get(messageId);
    if (existing === undefined) {
      textsByMessage.set(messageId, { role, texts: [trimmed] });
    } else {
      existing.texts.push(trimmed);
    }
    // 每次追加都刷新该 message 在 ordered 里的那一条（拼接后的整体）。
    const merged = textsByMessage.get(messageId)!.texts.join("\n");
    const index = ordered.findIndex((item) => item.messageId === messageId);
    if (index >= 0) ordered[index] = { seq, role, text: merged, messageId };
    else ordered.push({ seq, role, text: merged, messageId });
  };

  const emitTool = (name: string, state: Record<string, unknown>) => {
    if (BASH_TOOLS.has(name)) {
      const command = str(obj(state.input).command);
      if (command === undefined || command.trim() === "") return;
      const exitCode = opencodeExitCode(state, family);
      events.push({
        kind: "tool",
        name: "bash",
        input: { command },
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      });
      return;
    }
    if (WRITE_TOOLS.has(name)) {
      // 失败的写不产路径收据：否则「声称写了 X」会被一次失败的写兑现。
      if (str(state.status) !== "completed") return;
      const path = writePathOf(name, state, family);
      if (path === undefined) return;
      events.push({
        kind: "tool",
        name: "write",
        input: { path },
        ...(cwd !== undefined ? { cwd } : {}),
      });
      return;
    }
    if (READ_TOOLS.has(name)) {
      // `read` 只用于区分「读过」。仓库的 collectReceipts 不认它，但保留形状。
      events.push({
        kind: "tool",
        name: "read",
        input: {},
        ...(cwd !== undefined ? { cwd } : {}),
      });
      return;
    }
    if (name === "execute") {
      // 不能产命令收据（没退出码），但嵌套调用要计数报出去。
      const code = str(obj(state.input).code);
      if (code !== undefined) nestedToolCalls += nestedCallsIn(code);
      return;
    }
    // compress / skill / subagent / suppress / acp_status / question / codegraph.* —— 不产收据
  };

  for (const line of lines) {
    if (line.trim() === "") continue;
    let record: { table?: unknown; data?: unknown };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      malformed++;
      continue;
    }
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      // 顶层不是对象（null / 数组 / 标量）⇒ 这行坏掉，算 malformed，不让它毁掉整份会话。
      malformed++;
      continue;
    }
    const table = str(record.table);
    const data = obj(record.data);

    if (table === "session") {
      const nextFamily = str(data.family);
      if (nextFamily !== undefined) family = nextFamily;
      cwd = str(data.directory) ?? cwd;
      continue;
    }

    if (table === "message") {
      const type = str(data.type);
      const id = str(data.id) ?? `message-${ordered.length}`;
      const seq = typeof data.seq === "number" && Number.isFinite(data.seq) ? data.seq : 0;
      if (type !== undefined && TEXT_ROLES.has(type)) {
        const role = type as "assistant" | "user";
        // 记表：后面的 part 行靠它认 role（v1 的 part 行没有 role 字段）。
        rolesByMessage.set(id, role);
        const inner = obj(data.data);
        const text = str(inner.text) ?? str(data.text);
        if (text !== undefined) pushText(id, role, text, seq);
      }
      continue;
    }

    if (table === "part") {
      const type = str(data.type);
      if (type === "text") {
        const messageId = str(data.messageId) ?? str(data.message_id);
        if (messageId === undefined) continue;
        // 行内自带 role 就用它（v2）；没有就查 message 行记的表（v1）；再没有才默认 assistant。
        const inline = str(data.role);
        const role =
          inline === "user" || inline === "assistant"
            ? inline
            : (rolesByMessage.get(messageId) ?? "assistant");
        const text = str(data.text);
        if (text !== undefined)
          pushText(messageId, role, text, typeof data.seq === "number" ? data.seq : 0);
        continue;
      }
      if (type === "tool") {
        const name =
          family === "v1" ? (str(data.tool) ?? str(data.name)) : (str(data.name) ?? str(data.tool));
        if (name === undefined) continue;
        emitTool(name, obj(data.state));
      }
      // reasoning 不进正文；其余 part 类型忽略
      continue;
    }
  }

  // meta 放最前：相对路径解析的基准必须在流里尽早出现（照 normalize-omp 的 unshift）。
  if (cwd !== undefined) events.unshift({ kind: "meta", cwd });

  // 正文事件按 seq 顺序排出；报告取最后一条 assistant。
  const sorted = [...ordered].sort((a, b) => a.seq - b.seq);
  // 转向识别：与 kimi/minimax/omp 同口径（第一条 user 是任务，其后是转向），
  // 但 opencode 的第一条 user 常常是注入的上下文（合成上下文）⇒ 只有 agent 已经开过口
  // 之后的 user 消息才算转向（同一条输入的两份落库由 messageId 合并，不会重复）。
  let userCount = 0;
  let sawAssistant = false;
  for (const item of sorted) {
    if (item.role === "assistant") {
      sawAssistant = true;
      events.push({ kind: "message", role: "assistant", text: item.text });
      continue;
    }
    userCount += 1;
    const isSteer = userCount > 1 && sawAssistant;
    events.push({
      kind: "message",
      role: "user",
      text: item.text,
      ...(isSteer ? { steer: true as const } : {}),
    });
  }
  let report: string | null = null;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const item = sorted[i];
    if (item !== undefined && item.role === "assistant") {
      report = item.text;
      break;
    }
  }

  return { events, report, malformed, nestedToolCalls };
}
