// 子代理进展卡片：清洗与确定性节流的唯一实现（纯 core，不认识宿主线上格式）。
//
// 为什么收在 core：孩子不可信——长度、控制符、刷屏频率与条数都不能靠提示词自觉。
// host 只负责把「发起 + 跑成了」配成一次 ChildProgress，这里决定卡片放不放行。
// 超限只丢弃并计数：绝不抛错、绝不杀孩子、不影响任务成败。

import type { ChildProgress } from "./child-contract.ts";

/** 卡片字符上限（精确截断，不额外追加省略号，保证总长不超上限）。 */
export const PROGRESS_TITLE_MAX_CHARS = 80;
export const PROGRESS_BODY_MAX_CHARS = 600;

/** 节流与配额默认值：同一 child 最小间隔 15s（首条立即放行），每孩 12 条，每会话 200 条。 */
export const PROGRESS_MIN_INTERVAL_MS = 15_000;
export const PROGRESS_MAX_PER_CHILD = 12;
export const PROGRESS_MAX_PER_SESSION = 200;

/** 引擎交给订阅者的进展：已清洗、已节流，附任务编号与放行时刻。 */
export interface TaskProgress {
  taskId: string;
  title: string;
  body: string;
  at: number;
}

export type ProgressDropReason =
  | "session_quota"
  | "empty"
  | "child_quota"
  | "duplicate"
  | "rate_limited";

export type ProgressGateResult =
  | { ok: true; value: TaskProgress }
  | { ok: false; reason: ProgressDropReason };

export interface ProgressGateOptions {
  minIntervalMs?: number;
  maxPerChild?: number;
  maxPerSession?: number;
  now?: () => number;
}

/* oxlint-disable no-control-regex -- 剥离的正是转义序列与控制字符本身 */
const ANSI_RE =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b[ -/]*[@-~]/g;
// C0 里只留 \n 与 \t（正文可换行/缩进），\r 也剥掉（防回车覆盖行）；再剥 DEL 与 C1。
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
/* oxlint-enable no-control-regex */

/** 剥 ANSI 转义序列与 C0/C1/DEL 控制字符（保留 \n \t），去首尾空白后精确截断。 */
export function cleanProgressText(text: string, maxChars: number): string {
  return text.replaceAll(ANSI_RE, "").replaceAll(CONTROL_RE, "").trim().slice(0, maxChars);
}

/**
 * 每引擎（= 每会话）一个实例：跨孩子共享会话配额，按 taskId 分孩子记限频/去重/配额。
 * 只记「已放行」的上一条：被拒掉的重复/超速卡既不占配额，也不刷新限频时钟。
 */
export class ProgressGate {
  readonly #minIntervalMs: number;
  readonly #maxPerChild: number;
  readonly #maxPerSession: number;
  readonly #now: () => number;
  readonly #children = new Map<string, { lastAt: number; count: number; lastText: string }>();
  #sessionCount = 0;
  readonly #dropped: Record<ProgressDropReason, number> = {
    session_quota: 0,
    empty: 0,
    child_quota: 0,
    duplicate: 0,
    rate_limited: 0,
  };

  constructor(options: ProgressGateOptions = {}) {
    this.#minIntervalMs =
      options.minIntervalMs === undefined ? PROGRESS_MIN_INTERVAL_MS : options.minIntervalMs;
    this.#maxPerChild =
      options.maxPerChild === undefined ? PROGRESS_MAX_PER_CHILD : options.maxPerChild;
    this.#maxPerSession =
      options.maxPerSession === undefined ? PROGRESS_MAX_PER_SESSION : options.maxPerSession;
    this.#now = options.now === undefined ? Date.now : options.now;
  }

  /** 按丢弃原因累计的次数（快照副本）。 */
  get dropped(): Readonly<Record<ProgressDropReason, number>> {
    return { ...this.#dropped };
  }

  /** 判定一张卡：会话配额 → 清洗/空卡 → 每孩配额 → 去重 → 限频 → 放行。 */
  accept(taskId: string, card: ChildProgress): ProgressGateResult {
    const now = this.#now();
    if (this.#sessionCount >= this.#maxPerSession) {
      this.#dropped.session_quota += 1;
      return { ok: false, reason: "session_quota" };
    }
    const title = cleanProgressText(card.title, PROGRESS_TITLE_MAX_CHARS);
    const body = cleanProgressText(card.body, PROGRESS_BODY_MAX_CHARS);
    if (title === "" || body === "") {
      this.#dropped.empty += 1;
      return { ok: false, reason: "empty" };
    }
    const prev = this.#children.get(taskId);
    const prevCount = prev === undefined ? 0 : prev.count;
    if (prevCount >= this.#maxPerChild) {
      this.#dropped.child_quota += 1;
      return { ok: false, reason: "child_quota" };
    }
    const textKey = `${title}\n${body}`;
    if (prev !== undefined && prev.lastText === textKey) {
      this.#dropped.duplicate += 1;
      return { ok: false, reason: "duplicate" };
    }
    if (prev !== undefined && now - prev.lastAt < this.#minIntervalMs) {
      this.#dropped.rate_limited += 1;
      return { ok: false, reason: "rate_limited" };
    }
    const count = prevCount + 1;
    this.#children.set(taskId, { lastAt: now, count, lastText: textKey });
    this.#sessionCount += 1;
    return { ok: true, value: { taskId, title, body, at: now } };
  }
}
