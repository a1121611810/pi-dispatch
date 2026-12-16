// /dispatch [短码] 键盘动作菜单：全程走 pi 原生 ctx.ui.select / input，零新增依赖。
import { renderDoneWhenLine } from "./core/done-when.ts";
import type { TaskRecord } from "./core/record-types.ts";
import type { SteerOutcome, TaskStatus } from "./core/task-types.ts";
import { firstLine, isSessionRecord, truncateToWidth, type TuiOwner } from "./tui-board.ts";

export interface DispatchUi {
  select(title: string, options: string[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
  notify(message: string, level: "info" | "warning" | "error"): void;
  pasteToEditor?(text: string): void;
}

export interface ReviewResult {
  ok: boolean;
  status: TaskStatus;
  error?: string;
}

export interface DispatchDeps {
  hasUI: boolean;
  args: string;
  owner: TuiOwner;
  records: readonly TaskRecord[];
  reviewingIds?: ReadonlySet<string>;
  ui: DispatchUi;
  review(taskId: string, decision: "pass" | "redo", feedback?: string): Promise<ReviewResult>;
  resume(taskId: string): Promise<ReviewResult>;
  stop(taskId: string, reason: string, intent?: "pause"): Promise<void>;
  steer(taskId: string, text: string): Promise<SteerOutcome>;
  refresh?(): void;
}

export const TAKEOVER_CONFIRM =
  "协调者可能同时在审；引擎先到先赢，迟到方会收到 review 竞态拒绝。确认人工介入？";
export const CANCEL_CONFIRM = "取消会终止子进程（排队中则直接抽掉），确认取消？";

export function formatReviewError(error: string | undefined): string {
  if (error && (error.includes("not awaiting review") || error.includes("review 竞态"))) {
    return "该任务已由协调者或人工结案";
  }
  return error ?? "操作未完成";
}

export function actionsFor(record: TaskRecord, isReviewing: boolean): string[] {
  switch (record.status) {
    case "awaiting_review":
      return isReviewing
        ? ["查看对质明细", "人工通过（二次确认）", "人工打回（二次确认）"]
        : ["审核通过", "打回重跑（输入反馈）", "查看对质明细"];
    case "running":
      return ["插话纠偏（/steer）", "暂停（可恢复）", "取消（二次确认）", "查看对质明细"];
    case "paused":
      return ["恢复续跑", "查看对质明细", "取消（二次确认）"];
    case "queued":
      return ["查看依赖", "取消排队（二次确认）"];
    case "failed":
    case "lost":
      return ["查看原因", "查产出", "重派（复制任务描述）"];
    default:
      return ["查看对质明细"];
  }
}

export function dispatchTaskOptions(
  records: readonly TaskRecord[],
  owner: TuiOwner,
  includeDone: boolean,
): TaskRecord[] {
  const rank = (s: TaskStatus): number =>
    s === "awaiting_review"
      ? 0
      : s === "failed" || s === "lost"
        ? 1
        : s === "paused"
          ? 2
          : s === "running"
            ? 3
            : s === "queued"
              ? 4
              : 5;
  return records
    .filter(
      (r) =>
        isSessionRecord(r, owner) &&
        (includeDone || (r.status !== "succeeded" && r.status !== "canceled")),
    )
    .sort(
      (a, b) =>
        rank(a.status) - rank(b.status) ||
        (a.startedAt ?? 0) - (b.startedAt ?? 0) ||
        a.id.localeCompare(b.id),
    );
}

export function dispatchChoiceLabel(record: TaskRecord, index: number): string {
  const round = (record.round ?? 1) > 1 ? ` R${record.round}` : "";
  return truncateToWidth(
    `${index + 1}) ${record.status} #${record.id.slice(0, 8)}${round} ${firstLine(record.task)}`,
    88,
  );
}

async function confirmAction(ui: DispatchUi, title: string): Promise<boolean> {
  const yes = "确认";
  const no = "返回";
  const picked = await ui.select(title, [yes, no]);
  return picked === yes;
}

async function showDetail(deps: DispatchDeps, record: TaskRecord): Promise<void> {
  const lines = [
    `判词：${record.deliverable ?? "—"} · 轮次 R${record.round ?? 1} · 状态 ${record.status}`,
    ...(record.doneWhen && record.doneWhen.length > 0
      ? ["验收标准：", ...record.doneWhen.map((d, i) => `  ${i + 1}. ${renderDoneWhenLine(d)}`)]
      : ["验收标准：未提供"]),
    ...(record.stopReason ? [`停止原因：${record.stopReason}`] : []),
    ...(record.worktree ? [`worktree：${record.worktree.branch} · ${record.worktree.path}`] : []),
    ...(record.reviewHistory && record.reviewHistory.length > 0
      ? [
          "审核历史：",
          ...record.reviewHistory
            .slice(-5)
            .map((h) => `  R${h.round} ${h.decision}${h.feedback ? `：${h.feedback}` : ""}`),
        ]
      : []),
    ...(record.steers && record.steers.length > 0
      ? [`转向：${record.steers.map((s) => `seq ${s.seq} ${s.state}`).join(" · ")}`]
      : []),
    "（Esc 关闭）",
  ];
  await deps.ui.select(`明细 #${record.id.slice(0, 8)}`, lines);
}

async function runTaskAction(
  deps: DispatchDeps,
  record: TaskRecord,
  action: string,
): Promise<void> {
  const short = record.id.slice(0, 8);
  const reviewing =
    record.coordinator?.enabled === true && deps.reviewingIds?.has(record.id) === true;
  if (action === "查看对质明细" || action === "查看原因") {
    await showDetail(deps, record);
    return;
  }
  if (action === "查产出") {
    const ok = await confirmAction(deps.ui, `用 dispatch_read 读取 #${short} 产出？`);
    if (ok)
      deps.ui.notify(`请调用 dispatch_read({ taskId: "${record.id}" }) 查看带行锚产出`, "info");
    return;
  }
  if (action === "重派（复制任务描述）") {
    if (deps.ui.pasteToEditor) {
      deps.ui.pasteToEditor(record.task);
      deps.ui.notify("已把原任务描述填入编辑器，补充后重新派发", "info");
    } else {
      deps.ui.notify(record.task, "info");
    }
    return;
  }
  if (action === "审核通过" || action === "人工通过（二次确认）") {
    if (reviewing && !(await confirmAction(deps.ui, TAKEOVER_CONFIRM))) return;
    const res = await deps.review(record.id, "pass");
    if (res.ok) deps.ui.notify(`✓ 审任务 #${short} · 已通过`, "info");
    else
      deps.ui.notify(
        formatReviewError(res.error),
        res.error?.includes("strictAudit") ? "error" : "warning",
      );
    deps.refresh?.();
    return;
  }
  if (action === "打回重跑（输入反馈）" || action === "人工打回（二次确认）") {
    const feedback = await deps.ui.input(`打回 #${short}：`, "写清要补什么（原 session 续跑 R+1）");
    if (feedback === undefined) return;
    if (feedback.trim() === "") {
      deps.ui.notify("打回原因不能为空，没发", "warning");
      return;
    }
    if (reviewing && !(await confirmAction(deps.ui, TAKEOVER_CONFIRM))) return;
    const res = await deps.review(record.id, "redo", feedback.trim());
    if (res.ok) deps.ui.notify(`↺ 审任务 #${short} · 已打回 · 原 session 续跑`, "info");
    else deps.ui.notify(formatReviewError(res.error), "warning");
    deps.refresh?.();
    return;
  }
  if (action === "插话纠偏（/steer）") {
    if (deps.ui.pasteToEditor) {
      deps.ui.pasteToEditor(`/steer #${short} `);
      deps.ui.notify("已填入 /steer，补一句话回车发送", "info");
    } else {
      const text = await deps.ui.input(`转向 #${short}：`, "一句话，下一回合生效");
      if (text === undefined) return;
      if (text.trim() === "") {
        deps.ui.notify("空转向，没发", "warning");
        return;
      }
      const outcome = await deps.steer(record.id, text.trim());
      if (outcome.ok) deps.ui.notify(`已受理 #${short} · seq ${outcome.seq} · state=sent`, "info");
      else deps.ui.notify(outcome.error, "error");
    }
    return;
  }
  if (action === "暂停（可恢复）") {
    await deps.stop(record.id, "user pause", "pause");
    deps.ui.notify(`Ⅱ 已暂停 #${short}（保留 worktree 与 session）`, "info");
    deps.refresh?.();
    return;
  }
  if (action === "恢复续跑") {
    const res = await deps.resume(record.id);
    if (res.ok) deps.ui.notify(`✓ 恢复任务 #${short} · 已重新排队续跑`, "info");
    else deps.ui.notify(formatReviewError(res.error), "warning");
    deps.refresh?.();
    return;
  }
  if (action === "取消（二次确认）" || action === "取消排队（二次确认）") {
    if (!(await confirmAction(deps.ui, CANCEL_CONFIRM))) return;
    await deps.stop(record.id, "user cancel");
    deps.ui.notify(`✓ 停任务 #${short} · 已取消`, "info");
    deps.refresh?.();
    return;
  }
  if (action === "查看依赖") {
    deps.ui.notify(
      record.dependsOn && record.dependsOn.length > 0
        ? `等待依赖：${record.dependsOn.map((id) => `#${id.slice(0, 8)}`).join("、")}`
        : "无显式依赖，等待座位释放",
      "info",
    );
  }
}

/** /dispatch [短码]：无参列会话任务选择器；带短码直达动作菜单；--all 含已完成。 */
export async function runDispatchCommand(deps: DispatchDeps): Promise<void> {
  if (!deps.hasUI) return;
  const raw = deps.args.trim();
  const includeDone = raw === "--all";
  const mine = deps.records.filter((r) => isSessionRecord(r, deps.owner));
  if (mine.length === 0) {
    deps.ui.notify("本会话还没有派发任务", "warning");
    return;
  }
  let target: TaskRecord | undefined;
  if (!includeDone && raw !== "") {
    const key = raw.replace(/^#/, "").toLowerCase();
    const matches = mine.filter((r) => r.id.toLowerCase().startsWith(key));
    if (matches.length === 0) {
      deps.ui.notify(`没有匹配短码 #${key} 的本会话任务（/dispatch --all 查全账）`, "warning");
      return;
    }
    if (matches.length > 1) {
      deps.ui.notify(
        `短码 #${key} 不唯一：${matches.map((m) => `#${m.id.slice(0, 8)}`).join("、")}`,
        "warning",
      );
      return;
    }
    target = matches[0];
  }
  const candidates = dispatchTaskOptions(deps.records, deps.owner, includeDone);
  if (candidates.length === 0) {
    deps.ui.notify("没有未结任务（/dispatch --all 看已完成）", "info");
    return;
  }
  if (!target) {
    const options = candidates.map(dispatchChoiceLabel);
    const picked = await deps.ui.select("派单任务（↑↓ 选择，Enter 管理）", options);
    if (picked === undefined) return;
    const index = options.indexOf(picked);
    if (index < 0) {
      deps.ui.notify("选择器返回了未知选项，未执行", "error");
      return;
    }
    target = candidates[index];
  }
  const chosen = target;
  if (!chosen) return;
  const actions = actionsFor(chosen, deps.reviewingIds?.has(chosen.id) === true);
  const action = await deps.ui.select(
    `操作 #${chosen.id.slice(0, 8)} · R${chosen.round ?? 1}`,
    actions,
  );
  if (action === undefined) return;
  if (!actions.includes(action)) {
    deps.ui.notify("选择器返回了未知动作，未执行", "error");
    return;
  }
  try {
    await runTaskAction(deps, chosen, action);
  } catch (error) {
    deps.ui.notify(`操作失败：${error instanceof Error ? error.message : String(error)}`, "error");
  }
}
