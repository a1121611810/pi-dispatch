// pi TUI 常驻面门面：看板投影在 tui-board.ts，键盘动作在 tui-actions.ts，
// 工具回执在 tui-receipts.ts，Workflow 缓存在 tui-workflow.ts。core 不 import 这里。

import type { TaskNotification } from "./core/notifications.ts";
import type { TaskRecord } from "./core/record-types.ts";
import type { TaskRegistry } from "./core/registry.ts";
import { processStartMs } from "./core/storage/probe.ts";
import type { SteerOutcome, TaskStatus } from "./core/task-types.ts";
import {
  isSessionRecord,
  projectBoard,
  renderBoardLines,
  type BoardModel,
  type TuiOwner,
  type WorkflowSummary,
} from "./tui-board.ts";
import { WorkflowCache } from "./tui-workflow.ts";

export {
  displayWidth,
  firstLine,
  formatDuration,
  isSessionRecord,
  projectBoard,
  renderBoardLines,
  truncateToWidth,
  WIDGET_MAX_LINES,
  type BoardBucket,
  type BoardModel,
  type BoardRow,
  type TuiOwner,
  type WorkflowSummary,
} from "./tui-board.ts";
export {
  actionsFor,
  dispatchChoiceLabel,
  dispatchTaskOptions,
  formatReviewError,
  runDispatchCommand,
  CANCEL_CONFIRM,
  TAKEOVER_CONFIRM,
  type DispatchDeps,
  type DispatchUi,
} from "./tui-actions.ts";
export {
  dispatchToolRenderers,
  linesComponent,
  PARENT_TOOL_NAMES,
  type ParentToolName,
  type ReceiptComponent,
} from "./tui-receipts.ts";
export { WorkflowCache } from "./tui-workflow.ts";

export const TUI_WIDGET_KEY = "pi-dispatch";
export const TUI_STATUS_KEY = "pi-dispatch";

/** 结构兼容 pi 的 Component（不依赖未导出的 pi-tui 类型）。 */
export interface BoardComponent {
  render(width: number): string[];
  invalidate(): void;
  dispose?(): void;
}

export type WidgetContent =
  | string[]
  | ((tui: unknown, theme: unknown) => BoardComponent)
  | undefined;

function count(records: readonly TaskRecord[], status: TaskStatus): number {
  return records.reduce((n, r) => (r.status === status ? n + 1 : n), 0);
}

/** 兼容导出的字符串看板（RPC 回退与既有调用方）；新接线走 projectBoard + Component。 */
export function renderWidgetLines(
  records: readonly TaskRecord[],
  owner: TuiOwner,
  width = 100,
  reviewingIds?: ReadonlySet<string>,
  workflowSummary?: (r: TaskRecord) => WorkflowSummary | undefined,
): string[] | undefined {
  const lines = renderBoardLines(
    projectBoard(records, owner, reviewingIds, workflowSummary),
    width,
  );
  return lines.length > 0 ? lines : undefined;
}

/** footer 一行：无进行中/排队/待审/暂停时 undefined。常态 attach 不再写 footer。 */
export function renderStatusText(
  records: readonly TaskRecord[],
  owner: TuiOwner,
): string | undefined {
  const mine = records.filter((r) => isSessionRecord(r, owner));
  const flying = count(mine, "running") + count(mine, "stopping");
  const queued = count(mine, "queued");
  const review = count(mine, "awaiting_review");
  const paused = count(mine, "paused");
  if (flying + queued + review + paused === 0) return undefined;
  const bad = count(mine, "failed") + count(mine, "lost");
  const coord = review > 0 || paused > 0 ? ` · 待审${review} · 暂停${paused}` : "";
  const base = `派单 进行中${flying} · 排队${queued}${coord}`;
  return bad > 0 ? `${base} · 败/丢${bad}` : base;
}

/** 面板与 /steer、/dispatch 用同一个 owner 戳；不一致会互相看不见任务。 */
export function currentOwner(): TuiOwner {
  return { pid: process.pid, startMs: processStartMs(process.pid) ?? 0 };
}

/** 可被 /steer 选中的任务：本会话 + running；按派发时间升序，同刻按 id。 */
export function runningSteerTargets(records: readonly TaskRecord[], owner: TuiOwner): TaskRecord[] {
  return records
    .filter((record) => isSessionRecord(record, owner) && record.status === "running")
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id));
}

export function steerChoiceLabel(record: TaskRecord): string {
  const first = record.task.split("\n", 1)[0]?.trim() ?? "";
  const snippet = first.length > 36 ? `${first.slice(0, 36)}…` : first;
  return `#${record.id.slice(0, 8)} ${snippet}`;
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
    deps.ui.notify("没有进行中任务（排队中的先 dispatch_stop 再重派）", "warning");
    return;
  }
  let target = targets[0]!;
  if (targets.length > 1) {
    const options = renderSteerOptions(targets);
    const choice = await deps.ui.select("转向哪个进行中任务？", options);
    if (choice === undefined) return;
    const index = options.indexOf(choice);
    if (index < 0) {
      deps.ui.notify("选择器返回了未知选项，没发", "error");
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
    deps.ui.notify("空转向，没发", "warning");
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

/**
 * 「◌ 复核中」适配层只读标志：只有空闲 triggerTurn 触发的 before_agent_start(custom)
 * 才把 stage 的待审通知激活为复核中；忙时 followUp 不触发该事件，保持「◇ 待你拍板」。
 * 清除挂在 agent_settled（clearAll）、registry 离开 awaiting_review、或超时兜底。
 */
export class ReviewingTracker {
  readonly #ids = new Set<string>();
  readonly #pending = new Set<string>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #listeners = new Set<() => void>();
  readonly #timeoutMs: number;
  readonly #onChange: () => void;

  constructor(opts: { timeoutMs?: number; onChange?: () => void } = {}) {
    this.#timeoutMs = opts.timeoutMs ?? 120_000;
    this.#onChange = opts.onChange ?? (() => undefined);
  }

  get ids(): ReadonlySet<string> {
    return this.#ids;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #notify(): void {
    this.#onChange();
    for (const listener of this.#listeners) listener();
  }

  has(taskId: string): boolean {
    return this.#ids.has(taskId);
  }

  /** deliver 投递前登记本批待审通知（尚未确证父会话空闲）。 */
  stage(batch: readonly TaskNotification[]): void {
    for (const n of batch) {
      if (n.kind === "review") this.#pending.add(n.taskId);
    }
  }

  /** before_agent_start(custom) 确认是通知唤醒：激活复核中并挂超时兜底。 */
  activatePending(): boolean {
    if (this.#pending.size === 0) return false;
    let changed = false;
    for (const id of this.#pending) {
      this.#pending.delete(id);
      if (this.#ids.has(id)) continue;
      this.#ids.add(id);
      changed = true;
      const timer = setTimeout(() => {
        this.#timers.delete(id);
        if (this.#ids.delete(id)) this.#notify();
      }, this.#timeoutMs);
      timer.unref();
      this.#timers.set(id, timer);
    }
    if (changed) this.#notify();
    return changed;
  }

  clearOnTransition(next: TaskRecord): boolean {
    if (next.status === "awaiting_review") return false;
    this.#pending.delete(next.id);
    const timer = this.#timers.get(next.id);
    if (timer) clearTimeout(timer);
    this.#timers.delete(next.id);
    const removed = this.#ids.delete(next.id);
    if (removed) this.#notify();
    return removed;
  }

  clearAll(): void {
    this.#pending.clear();
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    if (this.#ids.size > 0) {
      this.#ids.clear();
      this.#notify();
    }
  }
}

/** 接线用的最小 ui 面（ctx.ui 结构兼容）。 */
export interface TuiUi {
  setWidget(key: string, content: WidgetContent): void;
  setStatus(key: string, text: string | undefined): void;
}

/**
 * 订阅 registry 驱动看板；同拍事件用 queueMicrotask 合并一次刷新；
 * 有进行中任务才挂 1s unref 定时器刷净工作时长；常态不写 footer，cleanup 清掉残留。
 */
export function attachTuiSurface(opts: {
  registry: Pick<TaskRegistry, "subscribe" | "list">;
  ui: TuiUi;
  /** 测试注入；缺省用本进程戳。 */
  owner?: TuiOwner;
  /** rpc 模式回退 string[] 看板；默认 tui 用结构化 Component 工厂。 */
  mode?: "tui" | "rpc";
  reviewing?: ReviewingTracker;
  workflow?: WorkflowCache;
  now?: () => number;
}): () => void {
  // shortcut: ps 读不到本进程启动时刻时面板静默空白；engine 判活同依赖 ps，残宿主下不是面板独有的问题
  const owner = opts.owner ?? currentOwner();
  const now = opts.now ?? Date.now;
  const workflow = opts.workflow ?? new WorkflowCache();
  let disposed = false;
  let queuedMicrotask = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const buildModel = (): BoardModel =>
    projectBoard(
      opts.registry.list(),
      owner,
      opts.reviewing?.ids,
      (r) => workflow.summary(r, now()),
      now(),
    );

  const syncTimer = (model: BoardModel): void => {
    const needsTick = model.rows.some((r) => r.bucket === "running");
    if (needsTick && timer === undefined) {
      timer = setInterval(() => scheduleUpdate(), 1_000);
      timer.unref();
    } else if (!needsTick && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const update = (): void => {
    if (disposed) return;
    try {
      const model = buildModel();
      syncTimer(model);
      if (opts.mode === "rpc") {
        const lines = renderBoardLines(model, 100);
        opts.ui.setWidget(TUI_WIDGET_KEY, lines.length > 0 ? lines : undefined);
      } else {
        opts.ui.setWidget(
          TUI_WIDGET_KEY,
          model.active
            ? (_tui, _theme) => ({
                invalidate(): void {},
                render: (width: number) => renderBoardLines(buildModel(), width),
              })
            : undefined,
        );
      }
    } catch {
      // best-effort：面板挂了不影响派发
    }
  };

  function scheduleUpdate(): void {
    if (disposed || queuedMicrotask) return;
    queuedMicrotask = true;
    queueMicrotask(() => {
      queuedMicrotask = false;
      update();
    });
  }

  update();
  opts.registry.subscribe(scheduleUpdate);
  const offReview = opts.reviewing?.subscribe(scheduleUpdate);
  return () => {
    offReview?.();
    disposed = true;
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    try {
      opts.ui.setWidget(TUI_WIDGET_KEY, undefined);
      opts.ui.setStatus(TUI_STATUS_KEY, undefined);
    } catch {
      // best-effort 同上
    }
  };
}
