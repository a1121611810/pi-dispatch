import { deliverableVerdictOf } from "../audit/verdict-core.ts";
import { failureNote, type ChildFailure } from "./child-failure.ts";
import type { ClaimCoverage, DoneWhenReport, WhyCoverage } from "./delivery-types.ts";
import type { TaskRecord } from "./record-types.ts";
import { isTerminal, type SteerState, type TaskStatus } from "./task-types.ts";
import type { WorktreeInfo } from "./worktree-types.ts";

// 状态机：queued 入队即存在；终态没有出边。
// 往终态上写的迟到消息静默丢弃——竞态下这是常事，不报错。

/** 收据只能前进：迟到的 sent 不许把 seen 降回去。 */
const STEER_ORDER: Readonly<Record<SteerState, number>> = {
  sent: 0,
  undelivered: 1,
  queued: 2,
  delivered: 3,
  seen: 4,
};

const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  queued: ["running", "canceled", "lost"],
  running: ["stopping", "succeeded", "failed", "lost"],
  stopping: ["succeeded", "canceled", "failed", "lost"],
  succeeded: [],
  failed: [],
  canceled: [],
  lost: [],
};

export type TaskCommand =
  | { kind: "spawn"; record: TaskRecord }
  /**
   * 装载磁盘上的既有记录（重启恢复）：插入内存，但**不发状态变迁事件**。
   *
   * 为什么单独一条命令：spawn 是「新建一条任务」，emit 的 prev 是 null，
   * 监听器据此判定「状态变了」⇒ 推进终态通知队列。而恢复时装载的往往
   * **已经是终态**的历史记录（上次会话跑完、没收到通知的那批）——
   * 把它们当「刚跑完」重播一遍，父方每次开会话就被一个月前的旧通知刷屏
   * （2026-12-16 实测：13 条 11 月的旧任务被重播，白烧上下文）。
   *
   * 装载不是变迁 ⇒ 不发事件。TUI 面板不靠事件过滤（它按 owner 戳挑自己的任务），
   * 持久化靠「写入即落盘」（本命令不改记录 ⇒ 不必重写磁盘）。
   */
  | { kind: "restore"; record: TaskRecord }
  | { kind: "transition"; id: string; to: TaskStatus }
  | { kind: "stop"; id: string; reason: string; cancelIntent?: boolean }
  | { kind: "cancel-queued"; id: string; reason: string }
  | {
      kind: "resolve-exit";
      id: string;
      exitCode: number;
      detail?: string;
      notStarted?: boolean;
      /**
       * 宿主报的错（provider 错误码与消息）。pi 报错时进程仍以 0 退出——
       * 没有这一项，「孩子没跑起来」会被记成 succeeded + absent。
       */
      failure?: ChildFailure;
    }
  | { kind: "reconcile-lost"; id: string; reason: string }
  | {
      kind: "attach-worktree";
      id: string;
      worktree: WorktreeInfo;
    }
  | {
      kind: "attach-report";
      id: string;
      report: TaskRecord["report"];
      channel: TaskRecord["reportChannel"];
      model?: string;
      delivery?: TaskRecord["delivery"];
      /** 引擎观测到的真实用量（与报告独立：孩子没交报告，账也要有） */
      usage?: TaskRecord["usage"];
      /** 引擎算的缓存复用观测（与报告独立：孩子没交报告，观测也要有） */
      cache?: TaskRecord["cache"];
      /** 自述对不上收据（没有实测支撑） */
      unverified?: boolean;
      /** 自检自述一条都没兑现（收据完整时，声称的命令没一条对得上） */
      verifyUnverified?: boolean;
      /** 收据不完整（上限／流被切／结局不可知；那一维没法对质，判词不给盖章） */
      receiptTruncated?: boolean;
      /** assessment 空转（小窗资格粗筛） */
      vacuous?: boolean;
      /** 改动自述只对上一部分（0 < matched < claimed） */
      deliveryPartial?: ClaimCoverage;
      /** 自检自述只对上一部分 */
      verifyPartial?: ClaimCoverage;
      /** 验收标准的核验报告（只看真实收据；没给验收标准时不出现） */
      doneWhenChecks?: DoneWhenReport;
      /** why 覆盖判定的事实（父方问了几个、孩子答了几条；没给 why 时不出现） */
      whyCoverage?: WhyCoverage;
    }
  | {
      kind: "attach-steer";
      id: string;
      steers: NonNullable<TaskRecord["steers"]>;
      reportStale?: boolean;
    }
  | {
      kind: "attach-acceptance";
      id: string;
      acceptance: NonNullable<TaskRecord["acceptance"]>;
    }
  | {
      kind: "attach-rework";
      id: string;
      rounds: number;
    }
  | { kind: "attach-output"; id: string; outputPath: string; truncated?: boolean }
  | {
      kind: "attach-runtime";
      id: string;
      ownedProcess?: TaskRecord["ownedProcess"];
      externalRef?: TaskRecord["externalRef"];
      freehandSnapshot?: TaskRecord["freehandSnapshot"];
      model?: string;
      projectInstructionsApplied?: boolean;
      diagnosticNotes?: string[];
      tracePath?: string;
      traceTruncated?: boolean;
    }
  | {
      kind: "attach-undone";
      id: string;
      undone: NonNullable<TaskRecord["undone"]>;
    }
  | {
      kind: "attach-budget";
      id: string;
      budget: NonNullable<TaskRecord["budget"]>;
      exhausted?: boolean;
    };

export interface CommandResult {
  record: TaskRecord;
  /** null = 无写入（spawn 插入）；非 null 但 changed=false = 判定拒绝写入（竞态常态） */
  fromStatus: TaskStatus | null;
  changed: boolean;
}

type AttachWorktreeCommand = Extract<TaskCommand, { kind: "attach-worktree" }>;
type AttachSteerCommand = Extract<TaskCommand, { kind: "attach-steer" }>;
type ResolveExitCommand = Extract<TaskCommand, { kind: "resolve-exit" }>;
type AttachBudgetCommand = Extract<TaskCommand, { kind: "attach-budget" }>;

/**
 * worktree 回执：磁盘观测事实，不是生命周期——全状态可写（含终态），永不改 status。
 * 终态上的迟到写入是崩溃恢复对账，无害。
 * 返回新记录（记录不可变），changed 恒真（每次都换一个对象）。
 */
export function applyAttachWorktree(
  current: TaskRecord,
  command: AttachWorktreeCommand,
): CommandResult {
  const next: TaskRecord = { ...current, worktree: command.worktree };
  return { record: next, fromStatus: current.status, changed: true };
}

/**
 * 预算回执：全状态可写（含终态），永不改 status——它是观测事实，不是生命周期。
 * 终态上的迟到写入是崩溃恢复对账，无害。
 */
export function applyAttachBudget(
  current: TaskRecord,
  command: AttachBudgetCommand,
): CommandResult {
  const next: TaskRecord = {
    ...current,
    budget: command.budget,
    ...(command.exhausted ? { budgetExhausted: true as const } : {}),
  };
  return { record: next, fromStatus: current.status, changed: true };
}

/**
 * 终态都带判词：退出码 0 也要说清交付有没有实测支撑，两件事分开记。
 * failed / canceled 同样要判——「没有交付」本身就是一条判词（通常是 absent），
 * 父方看到「failed + absent」就知道这单既没成功也没交东西，而不是对着 undefined 猜。
 *
 * 正文窗口在 src/index.ts 的 hasReliableReport 里另有一道门：**只有 succeeded** 才可能换小窗。
 * 失败的任务即便报告里的自述全对上，也拿全文——失败最需要看死因看现场，
 * 「报告可信」不等于「进程没崩」。
 */
function deliverablePatch(current: TaskRecord): Partial<TaskRecord> {
  // verdictVersion 随判词口径走（单一源见 src/audit/verdict.ts）：口径再变时，
  // 读面按版本识别老结论，老记录由 deliverableOf 读时重算（鲜算为准，规则 5）。
  // notes 与判词同一次算出来（deliverableVerdictOf）——父方要看得见「无可核面」
  // 这条 note，不能让它只躺在判词对象里（第七阶段）。
  const { deliverable, notes } = deliverableVerdictOf(current);
  return {
    deliverable,
    ...(notes.length > 0 ? { notes } : {}),
    verdictVersion: VERDICT_VERSION,
  };
}

/** 当前判词口径版本。1 = 合并前（core/audit 双链）；2 = 单一源（第二阶段）。 */
export const VERDICT_VERSION = 2;

/**
 * 退出状态映射（#1 四格）：
 *   stopping + 取消意图（含缺省）⇒ canceled（SIGTERM 优雅 exit 0、预算硬门、超时都一样）；
 *   stopping + 无取消意图（cancelIntent=false，子进程先 exit 0、stop 来晚）且 exit 0 ⇒ succeeded；
 *   running ⇒ exitCode 0 为 succeeded，非 0 为 failed。
 */
export function resolveExitStatus(
  record: TaskRecord,
  exitCode: number,
  cancelIntent: boolean = record.cancelIntent ?? true,
): TaskStatus {
  if (record.status !== "stopping") return exitCode === 0 ? "succeeded" : "failed";
  if (cancelIntent || exitCode !== 0) return "canceled";
  return "succeeded";
}

/**
 * resolve-exit 的判定：
 *   stopping ⇒ resolveExitStatus（主动取消意图 canceled；stop 来晚的 exit 0 为 succeeded）；
 *   running ⇒ succeeded / failed（notStarted 清 startedAt；非零退出的死因进 stopReason）；
 *   终态 ⇒ undefined（迟到消息静默丢弃）。
 * 只算「去哪 + 补什么」，真正的写入仍由 #move 在写锁内做。
 */
export function applyResolveExit(
  current: TaskRecord,
  command: ResolveExitCommand,
): { to: TaskStatus; patch: Partial<TaskRecord> } | undefined {
  if (current.status === "stopping") {
    const to = resolveExitStatus(current, command.exitCode);
    return {
      to,
      patch: {
        ...deliverablePatch(current),
        ...(command.notStarted ? { startedAt: undefined } : {}),
        // 叫停过也要记真实退出码：孩子确实以 143 退出的，账上不该回落 -1
        exitCode: command.exitCode,
        // 自然成功（stop 来晚）清掉取消理由；取消态的 stopReason（用户叫停理由）优先于退出 detail
        ...(to === "succeeded"
          ? { stopReason: undefined }
          : command.exitCode !== 0 && command.detail && !current.stopReason
            ? { stopReason: command.detail }
            : {}),
      },
    };
  }
  if (current.status === "running") {
    // 宿主报了错 ⇒ 这一轮没跑成：终态是 failed，哪怕进程以 0 退出
    // （pi 的 provider 报错就是这样退的）。死因进 stopReason，note 说清是哪一种。
    const failure = command.failure;
    const verdict = deliverablePatch(current);
    return {
      to: failure ? "failed" : resolveExitStatus(current, command.exitCode),
      patch: {
        // 判词对所有终态都落账（见 deliverablePatch）：failed 也有「交付了什么」要说
        ...verdict,
        // 孩子压根没起（建 worktree 失败 / 等名额被叫停）：startedAt 要清——
        // 记录里 startedAt 有值必须恒等于「孩子真起过」。
        ...(command.notStarted ? { startedAt: undefined } : {}),
        exitCode: command.exitCode,
        // 孩子自己非零退出：死因进 stopReason——errorMessage 第一行才可读（模型和调用方最先读它）
        ...(command.exitCode !== 0 && command.detail ? { stopReason: command.detail } : {}),
        // 宿主报的错：死因落 stopReason（provider 错误码与消息），note 说清是哪种失败
        ...(failure
          ? {
              ...(current.stopReason ? {} : { stopReason: failure.message }),
              notes: [...(verdict.notes ?? []), failureNote(failure)],
            }
          : {}),
      },
    };
  }
  return undefined;
}

/**
 * 终态淘汰的排序比较器：先按结束时刻（缺失当 0），同刻按编号字典序。
 * 抽成具名函数是为了能直接钉住「同刻时编号大的一方排在后面」——
 * 只经 Array.sort 观察时，返回 0 与 1 在互异 id 上会得到同一个序，变异杀不掉。
 */
export function compareTerminal(a: TaskRecord, b: TaskRecord): number {
  const at = a.finishedAt ?? 0;
  const bt = b.finishedAt ?? 0;
  if (at !== bt) return at - bt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * 转向收据：按 seq upsert，保留第一次写入的正文与时刻，只补 state 与时间。
 * 终态上的迟到写入静默丢弃（与报告/产出同一姿态）。
 */
export function applyAttachSteer(current: TaskRecord, command: AttachSteerCommand): CommandResult {
  if (isTerminal(current.status))
    return { record: current, fromStatus: current.status, changed: false };
  const bySeq = new Map((current.steers ?? []).map((steer) => [steer.seq, steer]));
  for (const steer of command.steers) {
    const previous = bySeq.get(steer.seq);
    const state =
      previous && STEER_ORDER[previous.state] > STEER_ORDER[steer.state]
        ? previous.state
        : steer.state;
    bySeq.set(
      steer.seq,
      previous ? { ...previous, ...steer, state, text: previous.text, at: previous.at } : steer,
    );
  }
  const next: TaskRecord = {
    ...current,
    steers: [...bySeq.values()].sort((a, b) => a.seq - b.seq),
    ...(command.reportStale ? { reportStale: true as const } : {}),
  };
  return { record: next, fromStatus: current.status, changed: true };
}

/** 记录的唯一合法写入者。判定在写锁内做，命令不点名目标终态。 */
export class TaskRegistry {
  readonly #records = new Map<string, TaskRecord>();
  #writeTail: Promise<unknown> = Promise.resolve();
  readonly #listeners: Array<(next: TaskRecord, prev: TaskRecord | null) => void>;

  constructor(listener?: (next: TaskRecord, prev: TaskRecord | null) => void) {
    this.#listeners = listener ? [listener] : [];
  }

  subscribe(listener: (next: TaskRecord, prev: TaskRecord | null) => void): () => void {
    this.#listeners.push(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const index = this.#listeners.indexOf(listener);
      if (index >= 0) this.#listeners.splice(index, 1);
    };
  }

  #emit(next: TaskRecord, prev: TaskRecord | null): void {
    for (const listener of this.#listeners) listener(next, prev);
  }

  get(id: string): TaskRecord | undefined {
    return this.#records.get(id);
  }

  list(): TaskRecord[] {
    return [...this.#records.values()];
  }

  /**
   * 终态痕迹容量边界：按 (finishedAt, taskId) 最老先出挤掉，返回被挤掉的记录。
   * 返回对象而不是编号——调用方要拿它去归档，回查时记录已经从内存删掉了。
   * 只挤终态——还在「在等」「在跑」「要停」的是活账，永不挤。
   */
  evictTerminal(keep: number): TaskRecord[] {
    const terminal: TaskRecord[] = [];
    for (const record of this.#records.values()) {
      if (isTerminal(record.status)) terminal.push(record);
    }
    // 排序键：结束时刻（缺失当 0）+ 编号。写成显式比较而不是三元嵌套——
    // 同值时靠编号定序，缺失一律当 0，不引入「缺失比 0 新」的语义。
    terminal.sort(compareTerminal);
    const evicted = terminal.slice(0, Math.max(0, terminal.length - keep));
    for (const record of evicted) this.#records.delete(record.id);
    return evicted;
  }

  submit(command: TaskCommand): Promise<CommandResult> {
    const result: Promise<CommandResult> = this.#writeTail.then(() => this.#apply(command));
    this.#writeTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  #apply(command: TaskCommand): CommandResult {
    switch (command.kind) {
      case "spawn": {
        if (this.#records.has(command.record.id))
          throw new Error(`duplicate task id ${command.record.id}`);
        this.#records.set(command.record.id, command.record);
        this.#emit(command.record, null);
        return { record: command.record, fromStatus: null, changed: true };
      }
      case "restore": {
        // 装载既有记录：插入内存，不发变迁事件（见 TaskCommand 里的「restore」说明）。
        // 重复编号抛错（由恢复循环 catch 兜底，保留先装的记录）。
        if (this.#records.has(command.record.id))
          throw new Error(`duplicate task id ${command.record.id}`);
        this.#records.set(command.record.id, command.record);
        return { record: command.record, fromStatus: command.record.status, changed: true };
      }
      case "transition":
        return this.#move(command.id, command.to, {});
      case "stop":
        return this.#move(command.id, "stopping", {
          stopReason: command.reason,
          cancelIntent: command.cancelIntent ?? true,
        });
      case "cancel-queued": {
        // 写入器读当前状态——还是 queued 才 canceled，不是则原样返回、不写、不报错
        const current = this.#require(command.id);
        if (current.status !== "queued")
          return { record: current, fromStatus: current.status, changed: false };
        return this.#move(command.id, "canceled", { stopReason: command.reason });
      }
      case "resolve-exit": {
        const current = this.#require(command.id);
        const next = applyResolveExit(current, command);
        if (!next) return { record: current, fromStatus: current.status, changed: false };
        return this.#move(command.id, next.to, next.patch);
      }
      case "reconcile-lost":
        return this.#move(command.id, "lost", { stopReason: command.reason });
      case "attach-report": {
        // 报告随记录存活；终态上的迟到报告静默丢弃（竞态常态）
        const current = this.#require(command.id);
        if (isTerminal(current.status))
          return { record: current, fromStatus: current.status, changed: false };
        const next: TaskRecord = {
          ...current,
          report: command.report,
          reportChannel: command.channel,
          delivery: command.delivery ?? current.delivery,
          usage: command.usage ?? current.usage,
          ...(command.cache !== undefined
            ? { cache: command.cache }
            : current.cache !== undefined
              ? { cache: current.cache }
              : {}),
          ...(command.model !== undefined ? { model: command.model } : {}),
          ...(command.unverified ? { deliveryUnverified: true } : {}),
          ...(command.verifyUnverified ? { verifyUnverified: true } : {}),
          ...(command.receiptTruncated ? { receiptTruncated: true } : {}),
          ...(command.vacuous ? { assessmentVacuous: true } : {}),
          ...(command.deliveryPartial ? { deliveryPartial: command.deliveryPartial } : {}),
          ...(command.verifyPartial ? { verifyPartial: command.verifyPartial } : {}),
          ...(command.doneWhenChecks ? { doneWhenChecks: command.doneWhenChecks } : {}),
          ...(command.whyCoverage ? { whyCoverage: command.whyCoverage } : {}),
        };
        this.#records.set(command.id, next);
        this.#emit(next, current);
        return { record: next, fromStatus: current.status, changed: true };
      }
      case "attach-runtime": {
        const current = this.#require(command.id);
        const next: TaskRecord = {
          ...current,
          ...(command.ownedProcess !== undefined ? { ownedProcess: command.ownedProcess } : {}),
          ...(command.externalRef !== undefined ? { externalRef: command.externalRef } : {}),
          ...(command.freehandSnapshot !== undefined
            ? { freehandSnapshot: command.freehandSnapshot }
            : {}),
          ...(command.model !== undefined ? { model: command.model } : {}),
          ...(command.projectInstructionsApplied !== undefined
            ? { projectInstructionsApplied: command.projectInstructionsApplied }
            : {}),
          ...(command.diagnosticNotes !== undefined
            ? { diagnosticNotes: [...command.diagnosticNotes] }
            : {}),
          ...(command.tracePath !== undefined ? { tracePath: command.tracePath } : {}),
          ...(command.traceTruncated !== undefined
            ? { traceTruncated: command.traceTruncated }
            : {}),
        };
        this.#records.set(command.id, next);
        this.#emit(next, current);
        return { record: next, fromStatus: current.status, changed: true };
      }
      case "attach-worktree": {
        const current = this.#require(command.id);
        const next = applyAttachWorktree(current, command);
        this.#records.set(command.id, next.record);
        this.#emit(next.record, current);
        return next;
      }
      case "attach-budget": {
        const current = this.#require(command.id);
        const next = applyAttachBudget(current, command);
        this.#records.set(command.id, next.record);
        this.#emit(next.record, current);
        return next;
      }
      case "attach-steer": {
        const current = this.#require(command.id);
        const next = applyAttachSteer(current, command);
        if (next.changed) {
          this.#records.set(command.id, next.record);
          this.#emit(next.record, current);
        }
        return next;
      }
      case "attach-acceptance": {
        const current = this.#require(command.id);
        if (isTerminal(current.status))
          return { record: current, fromStatus: current.status, changed: false };
        const next: TaskRecord = { ...current, acceptance: command.acceptance };
        this.#records.set(command.id, next);
        this.#emit(next, current);
        return { record: next, fromStatus: current.status, changed: true };
      }
      case "attach-rework": {
        // 在飞实况（返工轮数）：全状态可写（含终态的迟到对账），永不改 status。
        const current = this.#require(command.id);
        if (isTerminal(current.status))
          return { record: current, fromStatus: current.status, changed: false };
        const next: TaskRecord = { ...current, reworkRounds: command.rounds };
        this.#records.set(command.id, next);
        this.#emit(next, current);
        return { record: next, fromStatus: current.status, changed: true };
      }
      case "attach-undone": {
        const current = this.#require(command.id);
        if (current.undone !== undefined) {
          return { record: current, fromStatus: current.status, changed: false };
        }
        const next: TaskRecord = { ...current, undone: command.undone };
        this.#records.set(command.id, next);
        this.#emit(next, current);
        return { record: next, fromStatus: current.status, changed: true };
      }
      case "attach-output": {
        // 产出路径挂记录：任务链的「产出」锚点；终态上的迟到写入静默丢弃
        const current = this.#require(command.id);
        if (isTerminal(current.status))
          return { record: current, fromStatus: current.status, changed: false };
        const next: TaskRecord = {
          ...current,
          outputPath: command.outputPath,
          outputTruncated: command.truncated ?? false,
        };
        this.#records.set(command.id, next);
        this.#emit(next, current);
        return { record: next, fromStatus: current.status, changed: true };
      }
    }
  }

  #require(id: string): TaskRecord {
    const record = this.#records.get(id);
    if (!record) throw new Error(`unknown task id ${id}`);
    return record;
  }

  #move(id: string, to: TaskStatus, patch: Partial<TaskRecord>): CommandResult {
    const current = this.#require(id);
    if (isTerminal(current.status))
      return { record: current, fromStatus: current.status, changed: false };
    if (!ALLOWED_TRANSITIONS[current.status].includes(to)) {
      throw new Error(`illegal transition ${current.status} → ${to}`);
    }
    const next: TaskRecord = {
      ...current,
      ...patch,
      status: to,
      // 出队转 running 的那一刻盖 startedAt，durationMs 量孩子跑起来之后的时间。
      // patch 显式给了 startedAt（notStarted ⇒ undefined）就照 patch 走：
      // 孩子压根没起，记录里不能留起始时刻。
      startedAt:
        "startedAt" in patch ? patch.startedAt : to === "running" ? Date.now() : current.startedAt,
      finishedAt: isTerminal(to) ? Date.now() : current.finishedAt,
      // 判词对所有终态都落账，统一在这里兜：不然「同是终态」有的有判词有的没有
      // （走 resolve-exit 的有、走 cancel-queued / reconcile-lost / 直接 transition 的没有），
      // 判词轴就成了半截的。已由 patch 算好的（resolve-exit）不覆盖。
      ...(isTerminal(to) && !("deliverable" in patch) ? deliverablePatch(current) : {}),
    };
    this.#records.set(id, next);
    this.#emit(next, current);
    return { record: next, fromStatus: current.status, changed: true };
  }
}
