// pi TUI 常驻面：在飞/排队状态给人看。模型面终态通知仍走 turn 边界的 sendMessage（src/index.ts deliver），不动这里。
// 只在 ctx.mode === "tui" 时挂载；core 不 import 这里。

import type { EntryRenderer } from "@earendil-works/pi-coding-agent";

import { formatFallbackYellowText, formatSkippedYellowText } from "./core/freehand-skip.ts";
import type { TaskRecord } from "./core/record-types.ts";
import { processStartMs } from "./core/storage/probe.ts";
import type { SteerOutcome, TaskStatus } from "./core/task-types.ts";
import {
  TUI_FREEHAND_STATUS_KEY,
  backendTaskTag,
  composeBudgetedWidgetLines,
  renderFreehandBannerLine,
  renderFreehandFooterStatus,
} from "./core/tui-backend-lines.ts";

export const TUI_WIDGET_KEY = "pi-dispatch";
export const TUI_STATUS_KEY = "pi-dispatch";
export { TUI_FREEHAND_STATUS_KEY };

/** 父会话 JSONL 里的 customType：普通 custom 条目，只显示、不进模型上下文。 */
export const PROGRESS_ENTRY_TYPE = "dispatch:progress";
export const PROGRESS_WIDGET_KEY = "pi-dispatch-progress";
export const PROGRESS_PREFIX = "进展:";

export interface ProgressCardData {
  taskId: string;
  title: string;
  body: string;
  at: number;
  /** 人类可读的任务短标（可选）：新写入时由父方从任务原文提取；旧记录没有则不显示后缀。 */
  label?: string;
}

type ProgressTheme = { fg(color: "accent" | "text" | "muted", text: string): string };

const ANSI_SGR_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");
// 常见全宽区间（CJK / 全角标点 / 常见 emoji）；盒线、▏ 等按终端窄字符 1 列算。
const WIDE_CHAR_RE =
  /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;

/** 去掉 ANSI 后的真实终端显示列宽（中文 2 列、英文 1 列）。 */
export function progressDisplayColumns(text: string): number {
  let columns = 0;
  for (const ch of text.replaceAll(ANSI_SGR_RE, "")) columns += WIDE_CHAR_RE.test(ch) ? 2 : 1;
  return columns;
}

/** 从既有 task 原文提炼短标（优先冒号/括号前的短主题，如「登录联调：…」→「登录联调」），不拿任务 ID 冒充。 */
export function progressTaskLabel(task: string): string | undefined {
  const firstLine = task
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (firstLine === undefined) return undefined;
  const head = (firstLine.split(/[：:—（(]/, 1)[0] ?? "").trim();
  const source = (head.length >= 2 ? head : firstLine).replaceAll(/\s+/g, " ").trim();
  const chars = Array.from(source).slice(0, 14).join("").trim();
  return chars.length > 0 ? chars : undefined;
}

interface StyledChar {
  ch: string;
  muted: boolean;
}

/** 从队首取一行（不超过 cap 列，且至少取 1 个字符；cap ≥ 2 时含宽字符也不超 cap）。 */
function takeRow<T extends StyledChar>(chars: T[], cap: number): [T[], T[]] {
  let width = 0;
  let taken = 0;
  for (const item of chars) {
    const w = WIDE_CHAR_RE.test(item.ch) ? 2 : 1;
    if (taken > 0 && width + w > cap) break;
    width += w;
    taken += 1;
    if (width >= cap) break;
  }
  return [chars.slice(0, taken), chars.slice(taken)];
}

/** 按显示列宽折行：capacity ≥ 2 时任何一行都不超 capacity。 */
function wrapChars<T extends StyledChar>(chars: T[], capacity: number): T[][] {
  if (chars.length === 0) return [[]];
  const lines: T[][] = [];
  let rest = chars;
  while (rest.length > 0) {
    const [row, next] = takeRow(rest, capacity);
    lines.push(row);
    rest = next;
  }
  return lines;
}

function renderStyledChars(chars: StyledChar[], theme: ProgressTheme): string {
  let out = "";
  let index = 0;
  while (index < chars.length) {
    const muted = chars[index]!.muted;
    let end = index + 1;
    while (end < chars.length && chars[end]!.muted === muted) end += 1;
    const run = chars
      .slice(index, end)
      .map((c) => c.ch)
      .join("");
    out += muted ? theme.fg("muted", run) : theme.fg("text", run);
    index = end;
  }
  return out;
}

/**
 * 进展卡文案：首行精确以 ASCII 冒号的 `进展:` 开头（`进展:title · label`），title 正文色，label 与正文 muted。
 * 正文全显不硬截、按真实显示列宽折行且续行悬挂缩进 2 列。纯函数，便于测宽屏/窄屏/超窄屏。
 */
export function renderProgressLines(
  data: ProgressCardData,
  theme: ProgressTheme,
  width = 120,
): string[] {
  const maxWidth = Math.max(8, Math.floor(width) || 120);
  const label = data.label?.trim();
  const suffix = label ? ` · ${label}` : "";
  const headerChars: StyledChar[] = [
    ...Array.from(data.title, (ch) => ({ ch, muted: false })),
    ...Array.from(suffix, (ch) => ({ ch, muted: true })),
  ];
  const prefixWidth = progressDisplayColumns(PROGRESS_PREFIX);
  const prefix = theme.fg("text", PROGRESS_PREFIX);
  const continuationPrefix = " ".repeat(prefixWidth);
  const headerRows = wrapChars(headerChars, maxWidth - prefixWidth);
  const headerLines = headerRows.map(
    (row, index) => (index === 0 ? prefix : continuationPrefix) + renderStyledChars(row, theme),
  );

  const bodyLines: string[] = [];
  for (const paragraph of data.body.replaceAll("\t", "  ").split("\n")) {
    let rest = Array.from(paragraph, (ch) => ({ ch, muted: true }));
    let first = true;
    while (rest.length > 0) {
      const indent = first ? "" : "  ";
      const [row, next] = takeRow(rest, first ? maxWidth : maxWidth - 2);
      bodyLines.push(indent + theme.fg("muted", row.map((c) => c.ch).join("")));
      rest = next;
      first = false;
    }
  }
  return [...headerLines, ...bodyLines];
}

function progressCardDataOf(value: unknown): ProgressCardData | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (
    typeof v.taskId !== "string" ||
    typeof v.title !== "string" ||
    typeof v.body !== "string" ||
    typeof v.at !== "number"
  ) {
    return undefined;
  }
  const label = typeof v.label === "string" && v.label.trim() !== "" ? v.label : undefined;
  return { taskId: v.taskId, title: v.title, body: v.body, at: v.at, ...(label ? { label } : {}) };
}

/**
 * 本次进程刚 appendEntry 的实时 data 引用集合：实时只进固定 widget、不进聊天；
 * 重开/resume 从磁盘 JSON.parse 出来的是新对象引用 ⇒ WeakSet 不命中 ⇒ 历史卡照常回放。
 * 用 WeakSet 而非时间戳集合，避免同进程 /resume 旧会话时把历史回放也误抑制。
 */
const liveOnlyProgressData = new WeakSet<object>();

export function markLiveOnlyProgress(data: object): void {
  liveOnlyProgressData.add(data);
}

/**
 * 工厂层注册一次的 entry renderer：实时 entry_appended 被 WeakSet 拦在聊天之外，重开回放共用本渲染器。
 * 用零内边距自绘组件而非 pi-tui Text：Text 默认 paddingX=1/paddingY=1 在窄屏吃掉两列，
 * 且包未顶层链接；这里每次 render(width) 都按宿主给的当前宽度实时折行，不加背景高亮。
 */
export const renderProgressEntry: EntryRenderer = (entry, _options, theme) => {
  if (
    entry.data !== null &&
    typeof entry.data === "object" &&
    liveOnlyProgressData.has(entry.data)
  ) {
    return undefined;
  }
  const data = progressCardDataOf(entry.data);
  if (!data) return undefined;
  return {
    render: (width: number) => renderProgressLines(data, theme, width),
    invalidate() {},
  };
};

/** 宿主 InteractiveMode.MAX_WIDGET_LINES = 10；超了宿主只给一行截断提示，行数预算自己守。 */
export const WIDGET_MAX_LINES = 10;
/** 任务行里描述的上限：CJK 全宽会折行，给终端窄窗口留余量。 */
const SNIPPET_MAX_CHARS = 36;

/** 主方戳：引擎派发时盖 ownerPid=process.pid + ownerStartMs=processStartMs(pid)。 */
export interface TuiOwner {
  pid: number;
  startMs: number;
}

/**
 * 本会话记录 = 主方戳两个都对（与引擎 restore 判活同口径）。
 * restore 装回的历史记录、同项目别家进程的记录，全部排除——不污染面板计数。
 */
export function isSessionRecord(record: TaskRecord, owner: TuiOwner): boolean {
  return record.ownerPid === owner.pid && record.ownerStartMs === owner.startMs;
}

const ACTIVE_TEXT: Readonly<Record<string, string>> = {
  running: "在飞",
  stopping: "收队",
  queued: "排队",
};

function count(records: readonly TaskRecord[], status: TaskStatus): number {
  return records.reduce((n, r) => (r.status === status ? n + 1 : n), 0);
}

function snippet(task: string): string {
  const first = task.split("\n", 1)[0]?.trim() ?? "";
  return first.length > SNIPPET_MAX_CHARS ? `${first.slice(0, SNIPPET_MAX_CHARS)}…` : first;
}

/**
 * 行内成本提示：预算到点 / 档位降级。
 * 没有就不占位——面板行宽有限，提示只在真发生时出现。
 */
function costHint(record: TaskRecord): string {
  const hints: string[] = [];
  if (record.budgetExhausted) hints.push("预算到点");
  if (record.thinking?.adjusted && record.thinking.requested && record.thinking.effective)
    hints.push(`档位 ${record.thinking.requested}→${record.thinking.effective}`);
  // 返工实况：只在飞提示；排队不显示，终态不进面板（规则不变）。
  if (
    record.status === "running" &&
    (record.reworkRounds === undefined ? 0 : record.reworkRounds) > 0
  )
    hints.push(`返工第${record.reworkRounds}轮`);
  return hints.length > 0 ? `｜${hints.join("｜")}` : "";
}

/** 汇总行：在飞（含收队中）/排队 + 本会话终态四计数。 */
function summaryLine(records: readonly TaskRecord[]): string {
  const flying = count(records, "running") + count(records, "stopping");
  return (
    `派单｜在飞 ${flying} · 排队 ${count(records, "queued")} · ` +
    `跑完 ${count(records, "succeeded")} · 失败 ${count(records, "failed")} · ` +
    `取消 ${count(records, "canceled")} · 丢失 ${count(records, "lost")}`
  );
}

/**
 * widget 行（≤10 行）；无在飞/排队时返回 undefined（全跑完即清）。
 * 终态只进汇总计数——面板是「正在干」的面，账在 dispatch_list。
 */
export function renderWidgetLines(
  records: readonly TaskRecord[],
  owner: TuiOwner,
  options?: { paintWarning?: (text: string) => string },
): string[] | undefined {
  const mine = records.filter((r) => isSessionRecord(r, owner));
  const active = mine.filter((r) => r.status === "running" || r.status === "stopping");
  const queued = mine.filter((r) => r.status === "queued");
  if (active.length + queued.length === 0) return undefined;
  const byAge = (a: TaskRecord, b: TaskRecord): number => (a.startedAt ?? 0) - (b.startedAt ?? 0);
  const lines = [...active.sort(byAge), ...queued].map((r) => {
    const tag = backendTaskTag(r);
    return `#${r.id.slice(0, 8)} ${tag ? `${tag} ` : ""}${ACTIVE_TEXT[r.status] ?? r.status} ${snippet(r.task)}${costHint(r)}`;
  });
  const banner = renderFreehandBannerLine([...active, ...queued], options?.paintWarning);
  return composeBudgetedWidgetLines(summaryLine(mine), lines, banner, WIDGET_MAX_LINES);
}

/** footer 一行：无在飞/排队时 undefined。 */
export function renderStatusText(
  records: readonly TaskRecord[],
  owner: TuiOwner,
): string | undefined {
  const mine = records.filter((r) => isSessionRecord(r, owner));
  const flying = count(mine, "running") + count(mine, "stopping");
  const queued = count(mine, "queued");
  if (flying + queued === 0) return undefined;
  const bad = count(mine, "failed") + count(mine, "lost");
  return bad > 0
    ? `派单 在飞${flying} · 排队${queued} · 败/丢${bad}`
    : `派单 在飞${flying} · 排队${queued}`;
}

/** 面板与 /steer 用同一个 owner 戳；不一致会互相看不见任务。 */
export function currentOwner(): TuiOwner {
  return { pid: process.pid, startMs: processStartMs(process.pid) ?? 0 };
}

/** 可被 /steer 选中的任务：本会话 + running；按派发时间升序，同刻按 id。 */
export function runningSteerTargets(records: readonly TaskRecord[], owner: TuiOwner): TaskRecord[] {
  return records
    .filter((record) => isSessionRecord(record, owner) && record.status === "running")
    .filter((record) => record.backend !== "freehand")
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id));
}

export function steerChoiceLabel(record: TaskRecord): string {
  return `#${record.id.slice(0, 8)} ${snippet(record.task)}`;
}

/** 序号让选项字符串唯一；调用方用 index 回映记录，绝不解析字符串当 id。 */
export function renderSteerOptions(targets: readonly TaskRecord[]): string[] {
  return targets.map((record, index) => `${index + 1}) ${steerChoiceLabel(record)}`);
}

export function steerReceipt(outcome: Extract<SteerOutcome, { ok: true }>): {
  text: string;
  level: "info";
} {
  return {
    text: `已受理 #${outcome.taskId.slice(0, 8)} · seq ${outcome.seq} · state=sent（只代表写进信箱；送达与生效看任务结束通知）`,
    level: "info",
  };
}

export interface SteerUi {
  select(title: string, options: string[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
  notify(message: string, level: "info" | "warning" | "error"): void;
}

export interface SteerDeps {
  hasUI: boolean;
  args: string;
  owner: TuiOwner;
  records: readonly TaskRecord[];
  ui: SteerUi;
  steer(taskId: string, text: string): Promise<SteerOutcome>;
}

/** 人直接转向的唯一状态机：0/1/多任务、args、Esc、空输入、任务退出都在这里。 */
export async function runSteerCommand(deps: SteerDeps): Promise<void> {
  if (!deps.hasUI) return;
  const targets = runningSteerTargets(deps.records, deps.owner);
  if (targets.length === 0) {
    deps.ui.notify("没有正在运行的任务（排队中的先 dispatch_stop 再重派）", "warning");
    return;
  }
  let target = targets[0]!;
  if (targets.length > 1) {
    const options = renderSteerOptions(targets);
    const choice = await deps.ui.select("转向哪个正在运行的任务？", options);
    if (choice === undefined) return;
    const index = options.indexOf(choice);
    if (index < 0) {
      deps.ui.notify("选择器返回了未知选项，未发送", "error");
      return;
    }
    target = targets[index]!;
  }
  let text = deps.args.trim();
  if (text === "") {
    const answer = await deps.ui.input(`转向 #${target.id.slice(0, 8)}：`, "一句话，下一回合生效");
    if (answer === undefined) return;
    text = answer.trim();
  }
  if (text === "") {
    deps.ui.notify("转向内容为空，未发送", "warning");
    return;
  }
  try {
    const outcome = await deps.steer(target.id, text);
    if (outcome.ok) {
      const receipt = steerReceipt(outcome);
      deps.ui.notify(receipt.text, receipt.level);
    } else {
      deps.ui.notify(outcome.error, "error");
    }
  } catch (error) {
    deps.ui.notify(`转向失败：${error instanceof Error ? error.message : String(error)}`, "error");
  }
}

type ProgressWidgetComponent = { render(width: number): string[]; invalidate(): void };

/** 接线用的最小 ui 面（ctx.ui 结构兼容）。 */
export interface TuiUi {
  setWidget(
    key: string,
    content:
      | string[]
      | ((tui: unknown, theme: ProgressTheme) => ProgressWidgetComponent)
      | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void;
  setStatus(key: string, text: string | undefined): void;
}

/** 固定区当前展示的实时进展（只放内存，不写进聊天）。refresh 由 attachTuiSurface 注入。 */
export interface ProgressWidgetState {
  current?: { taskId: string; data: ProgressCardData };
  refresh?: () => void;
}

function isInFlight(records: readonly TaskRecord[], taskId: string): boolean {
  return records.some(
    (record) =>
      record.id === taskId && (record.status === "running" || record.status === "stopping"),
  );
}

/**
 * 订阅 registry 驱动 widget + footer；返回清面句柄（会话重配/关机时调）。
 * 进展固定区放在 placement=aboveEditor（输入框上方），且每次先 set progress widget 再 set
 * `pi-dispatch` 状态 widget——pi 公开 setExtensionWidget 对同 key 先删后插（Map 尾插），所以
 * 先 progress 后 status 让 Map 顺序恒为 [progress, 状态]，即进展在状态区上方，两键独立互不合并。
 * UI 调用 best-effort：宿主面挂了不拖垮派发。
 */
export interface SwitchTuiSnapshot {
  enabled: boolean;
  stickyFallback?: boolean;
}

export function attachTuiSurface(opts: {
  registry: {
    list(): TaskRecord[];
    subscribe(cb: () => void): (() => void) | void;
  };
  ui: TuiUi;
  /** 测试注入；缺省用本进程戳。 */
  owner?: TuiOwner;
  progress?: ProgressWidgetState;
  switchView?: {
    snapshot(): SwitchTuiSnapshot;
    subscribe(cb: () => void): () => void;
    paintWarning?(text: string): string;
  };
}): () => void {
  // shortcut: ps 读不到本进程启动时刻时面板静默空白；engine 判活同依赖 ps，残宿主下不是面板独有的问题
  const owner = opts.owner ?? currentOwner();
  let progressShown = false;
  let closed = false;
  const update = (): void => {
    if (closed) return;
    try {
      const records = opts.registry.list();
      let card: ProgressCardData | undefined;
      const current = opts.progress?.current;
      if (current !== undefined) {
        if (isInFlight(records, current.taskId)) card = current.data;
        else opts.progress!.current = undefined;
      }
      if (card !== undefined) {
        opts.ui.setWidget(
          PROGRESS_WIDGET_KEY,
          (_tui, theme) => ({
            render: (width: number) => renderProgressLines(card, theme, width),
            invalidate() {},
          }),
          { placement: "aboveEditor" },
        );
        progressShown = true;
      } else if (progressShown) {
        opts.ui.setWidget(PROGRESS_WIDGET_KEY, undefined, { placement: "aboveEditor" });
        progressShown = false;
      }
      // 状态 widget 总在 progress 之后 set：Map 尾插顺序保证派单状态区在进展下方
      const widget = opts.switchView
        ? renderWidgetLines(records, owner, { paintWarning: opts.switchView.paintWarning })
        : renderWidgetLines(records, owner);
      opts.ui.setWidget(TUI_WIDGET_KEY, widget);
      opts.ui.setStatus(TUI_STATUS_KEY, renderStatusText(records, owner));
      if (opts.switchView) {
        opts.ui.setStatus(
          TUI_FREEHAND_STATUS_KEY,
          renderFreehandFooterStatus(opts.switchView.snapshot()),
        );
      }
    } catch {
      // best-effort：面板挂了不影响派发
    }
  };
  if (opts.progress) opts.progress.refresh = update;
  update();
  const unsubscribeRegistry = opts.registry.subscribe(update);
  const unsubscribeSwitch = opts.switchView?.subscribe(update);
  return () => {
    closed = true;
    if (opts.progress) {
      opts.progress.current = undefined;
      opts.progress.refresh = undefined;
    }
    try {
      unsubscribeRegistry?.();
      unsubscribeSwitch?.();
      if (progressShown) {
        opts.ui.setWidget(PROGRESS_WIDGET_KEY, undefined, { placement: "aboveEditor" });
        progressShown = false;
      }
      opts.ui.setWidget(TUI_WIDGET_KEY, undefined);
      opts.ui.setStatus(TUI_STATUS_KEY, undefined);
      if (opts.switchView) opts.ui.setStatus(TUI_FREEHAND_STATUS_KEY, undefined);
    } catch {
      // best-effort 同上
    }
  };
}

/** 宿主原生黄色提示主落点（pi 的 warning 走 theme.fg("warning", ...) 持久渲染在聊天区）。 */
export function notifyFreehandWarning(opts: {
  ui: { notify(message: string, level: "info" | "warning" | "error"): void };
  yellowText: string;
}): void {
  const yellowText = opts.yellowText;
  if (!yellowText) return;
  opts.ui.notify(yellowText, "warning");
}

/** 同一 kind+签名 5s 窗口合并：首条立即发 warning，窗口内其余合并成一句「共 N 单」再发一次。 */
export function createFreehandWarningCoalescer(opts: {
  ui: { notify(message: string, level: "info" | "warning" | "error"): void };
  now?: () => number;
  windowMs?: number;
}): {
  push(entry: { key: string; skipped?: readonly string[]; fallbackReason?: string }): void;
  flush(): void;
  dispose(): void;
} {
  const now = opts.now ?? Date.now;
  const windowMs = opts.windowMs ?? 5000;
  let current:
    | {
        key: string;
        startedAt: number;
        count: number;
        skipped: string[];
        fallbackReason?: string;
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const emitBatch = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const batch = current;
    current = undefined;
    if (!batch || batch.count <= 1) return;
    let text: string;
    if (batch.skipped.length > 0) {
      text = formatSkippedYellowText(batch.skipped, { batchCount: batch.count });
    } else {
      const base = formatFallbackYellowText(batch.fallbackReason ?? "预检异常");
      const suffix = `（本批共 ${batch.count} 单）`;
      text =
        base.length + suffix.length <= 160
          ? base + suffix
          : base.slice(0, 160 - suffix.length) + suffix;
    }
    notifyFreehandWarning({ ui: opts.ui, yellowText: text });
  };

  return {
    push(entry): void {
      if (now() - (current?.startedAt ?? 0) > windowMs) emitBatch();
      if (!current || current.key !== entry.key) {
        emitBatch();
        current = {
          key: entry.key,
          startedAt: now(),
          count: 1,
          skipped: [...(entry.skipped ?? [])],
          ...(entry.fallbackReason !== undefined ? { fallbackReason: entry.fallbackReason } : {}),
        };
        const firstText =
          current.skipped.length > 0
            ? formatSkippedYellowText(current.skipped)
            : formatFallbackYellowText(current.fallbackReason ?? "预检异常");
        notifyFreehandWarning({ ui: opts.ui, yellowText: firstText });
        timer = setTimeout(() => emitBatch(), windowMs);
        timer.unref?.();
      } else {
        current.count += 1;
        if (entry.skipped) {
          current.skipped = [...new Set([...current.skipped, ...entry.skipped])];
        }
      }
    },
    flush(): void {
      emitBatch();
    },
    dispose(): void {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      current = undefined;
    },
  };
}
