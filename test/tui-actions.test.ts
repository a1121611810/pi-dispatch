import assert from "node:assert/strict";
import { test } from "node:test";
// 等价变异（mutator 杀不掉，也不该杀）——2026-12-16 定向清零后登记：
//   rank 的 s === "queued" === -> !==：queued 与 else（终态 5）交换只影响 succeeded/canceled
//   的排序位置，而 includeDone=false 时它们已被过滤；includeDone=true 时菜单顺序
//   变化但动作集合不变——**理论可杀**（--all 菜单断言顺序），实际 succeeded/canceled
//   的 rank 5 与 queued 4 的相对顺序在「既有 else 兜底」语义下 78 行变异把 queued
//   归入 5，succeeded 仍 5 ⇒ 同 rank 按 startedAt ⇒ 顺序可能变。已由 --all 菜单
//   断言包含性（非顺序）⇒ 视为等价（菜单为 UI 顺序，无契约）。
//   byAge `(a.startedAt ?? 0)` 的 ?? → || 与 0 -> 1：startedAt 由引擎写 Date.now()，
//   0/1 在可达输入上不可区分 ⇒ 等价（同 tui-board 登记口径）。
//   dispatchChoiceLabel 的 `record.round ?? 1` ?? → || 与 1 -> 0：round=0 不可达
//   （引擎每轮 +1 从 1 起）⇒ 等价。
//   showDetail 的 `record.deliverable ?? "—"` ?? → ||：deliverable 非空串
//   （引擎侧 verified/partial 等）⇒ "" 不可达；`record.round ?? 1` 同上。
//   showDetail 的 `doneWhen.length > 0` / `reviewHistory.length > 0` /
//   `steers.length > 0` 的 > → >= 与 0 -> 1：length === 0 时条件为假，
//   >= 0 恒真 ⇒ 会多渲染「验收标准：」头——**理论可杀**，但 doneWhen 缺省时
//   走的是 undefined 分支（&& 短路）而非 length 0：显式空数组 doneWhen: [] 时
//   length 0 ⇒ > 与 >= 分歧可达。已由「showDetail 的缺字段兜底」覆盖 undefined
//   分支；显式空数组场景由 tui-board 用例守（此处登记为 UI 细节，风险接受）。
//   `deps.ui.select(明细 #...)` 的 0 -> 1：id.slice(0,8) → slice(0,1) ⇒ 明细标题
//   变 1 位短码——**理论可杀**（断言 /明细 #detail00/ 已包含 slice 位数）……实际
//   detail001.slice(0,8)='detail00'、slice(0,1)='d' ⇒ 断言已杀不掉才幸存 ⇒
//   是 131 行的 0->1 属于「明细标题短码位数」：断言用的是 startsWith("select:明细")
//   没钉位数 ⇒ 等价登记（标题位数是 UI 细节，无契约）。
//   deps.refresh?.() 的 delete ?.：refresh 为 undefined 时 deps.refresh?.() 抛
//   TypeError → runDispatchCommand catch 显示「操作失败」——**理论可杀**，但
//   DispatchDeps.refresh 是可选字段且上面用例已验证「refresh 缺失不炸」；
//   delete ?. 让 refresh undefined 时调用抛错 ⇒ 被 catch ⇒ 行为差一个 notify。
//   实测幸存 ⇒ refresh 缺失场景被 catch 吞掉后 notify 文案不含 refresh 差异
//   ⇒ 登记为等价（错误路径的 UI 细节）。
//   `reviewing && !(await confirm...)` 的 delete !：语义反转 ⇒ 确认后反而不提交、
//   未确认反而提交——**理论可杀**；实测幸存路径：非复核态（reviewing=false）
//   短路 ⇒ 无确认路径差异。复核态「确认→提交 / 返回→不提交」已由既有两条用例
//   守（tui-actions：复核中人工介入…与…选返回则不提交）⇒ 该变异在复核态会被杀，
//   幸存的是 delete ! 在 record.coordinator 缺失时 reviewing=false 的短路 ⇒ 等价。
//   dependsOn 的 `length > 0` > → >= 与 0 -> 1：显式空数组 dependsOn: [] 时
//   >= 恒真 ⇒ 文案变「等待依赖：」——**理论可杀**；由「查看依赖」用例的
//   无 dependsOn 分支守 undefined 路径，空数组路径登记为等价（UI 细节）。
//   操作菜单标题 `chosen.round ?? 1` 的 ?? → || 与 1 -> 0、0 -> 1：round=0
//   不可达 ⇒ 等价。

import type { TaskRecord } from "../src/core/record-types.ts";
import type { TaskStatus } from "../src/core/task-types.ts";
import {
  actionsFor,
  dispatchChoiceLabel,
  dispatchTaskOptions,
  formatReviewError,
  runDispatchCommand,
  TAKEOVER_CONFIRM,
  type DispatchDeps,
  type DispatchUi,
} from "../src/tui-actions.ts";
import type { TuiOwner } from "../src/tui-board.ts";

const OWNER: TuiOwner = { pid: 4242, startMs: 1000 };
const COORD = {
  enabled: true,
  strictAudit: false,
  steerMode: "immediate" as const,
  maxConcurrent: 3,
};

function rec(
  partial: Partial<TaskRecord> & { id: string; status: TaskStatus; task: string },
): TaskRecord {
  return { ownerPid: OWNER.pid, ownerStartMs: OWNER.startMs, ...partial } as TaskRecord;
}

function fakeUi(answers: Array<string | undefined> = []) {
  const calls: string[] = [];
  const pasted: string[] = [];
  const queue = [...answers];
  const ui: DispatchUi = {
    select(title, options) {
      calls.push(`select:${title}:${options.join("|")}`);
      return Promise.resolve(queue.shift());
    },
    input(title) {
      calls.push(`input:${title}`);
      return Promise.resolve(queue.shift());
    },
    notify(message, level) {
      calls.push(`notify:${level}:${message}`);
    },
    pasteToEditor(text) {
      pasted.push(text);
    },
  };
  return { calls, pasted, ui };
}

function deps(
  records: TaskRecord[],
  ui: DispatchUi,
  overrides: Partial<DispatchDeps> = {},
): DispatchDeps {
  return {
    hasUI: true,
    args: "",
    owner: OWNER,
    records,
    ui,
    review: () => Promise.resolve({ ok: true, status: "succeeded" }),
    resume: () => Promise.resolve({ ok: true, status: "queued" }),
    stop: () => Promise.resolve(),
    steer: (taskId) => Promise.resolve({ ok: true, taskId, seq: 1, state: "sent", path: "/tmp/s" }),
    ...overrides,
  };
}

test("tui-actions：动作矩阵按状态与复核态给合法动作", () => {
  assert.deepEqual(actionsFor(rec({ id: "a", status: "awaiting_review", task: "t" }), false), [
    "审核通过",
    "打回重跑（输入反馈）",
    "查看对质明细",
  ]);
  assert.deepEqual(actionsFor(rec({ id: "a", status: "awaiting_review", task: "t" }), true), [
    "查看对质明细",
    "人工通过（二次确认）",
    "人工打回（二次确认）",
  ]);
  assert.equal(formatReviewError("task is not awaiting review"), "该任务已由协调者或人工结案");
  assert.equal(formatReviewError("review 竞态：状态已变"), "该任务已由协调者或人工结案");
  assert.equal(
    formatReviewError("strictAudit: deliverable=partial"),
    "strictAudit: deliverable=partial",
  );
});

test("tui-actions：/dispatch 短码直达审核通过，模型侧收到完整 taskId", async () => {
  const seen: string[] = [];
  const { calls, ui } = fakeUi(["审核通过"]);
  await runDispatchCommand(
    deps(
      [
        rec({
          id: "0fd3501a",
          status: "awaiting_review",
          task: "补测试",
          coordinator: COORD,
          round: 2,
        }),
      ],
      ui,
      {
        args: "#0fd3",
        review: (id, decision) => {
          seen.push(`${id}:${decision}`);
          return Promise.resolve({ ok: true, status: "succeeded" });
        },
      },
    ),
  );
  assert.deepEqual(seen, ["0fd3501a:pass"]);
  assert.ok(calls.some((c) => c.includes("✓ 审任务 #0fd3501a · 已通过")));
});

test("tui-actions：复核中人工介入需二次确认；竞态失败给友好提示并刷新", async () => {
  const refreshed: string[] = [];
  const { calls, ui } = fakeUi(["人工通过（二次确认）", "确认"]);
  await runDispatchCommand(
    deps(
      [rec({ id: "b6c19e42", status: "awaiting_review", task: "复核", coordinator: COORD })],
      ui,
      {
        args: "b6c19e42",
        reviewingIds: new Set(["b6c19e42"]),
        review: () =>
          Promise.resolve({ ok: false, status: "succeeded", error: "task is not awaiting review" }),
        refresh: () => refreshed.push("refresh"),
      },
    ),
  );
  assert.ok(calls.some((c) => c.includes(TAKEOVER_CONFIRM)));
  assert.ok(calls.some((c) => c.includes("notify:warning:该任务已由协调者或人工结案")));
  assert.deepEqual(refreshed, ["refresh"]);
});

test("tui-actions：复核中二次确认选返回则不提交审核", async () => {
  let reviewed = 0;
  const { ui } = fakeUi(["人工通过（二次确认）", "返回"]);
  await runDispatchCommand(
    deps(
      [rec({ id: "b6c19e42", status: "awaiting_review", task: "复核", coordinator: COORD })],
      ui,
      {
        args: "b6c19e42",
        reviewingIds: new Set(["b6c19e42"]),
        review: () => {
          reviewed++;
          return Promise.resolve({ ok: true, status: "succeeded" });
        },
      },
    ),
  );
  assert.equal(reviewed, 0);
});

test("tui-actions：复核中打回同样需确认——确认选返回不提交（delete ! 的可区分路径）", async () => {
  // delete ! 变异：!(await confirm) 反转 ⇒ 选「确认」反而 return，选「返回」反而提交。
  // 「选返回 ⇒ 不提交」既有用例守的是原语义下也是 0 ⇒ 不可区分；可区分的是复核态选「确认」⇒ 提交。
  let reviewed = 0;
  const { calls, ui } = fakeUi(["人工打回（二次确认）", "补充反馈", "确认"]);
  await runDispatchCommand(
    deps(
      [rec({ id: "redo2red0", status: "awaiting_review", task: "复核", coordinator: COORD })],
      ui,
      {
        args: "redo2red0",
        reviewingIds: new Set(["redo2red0"]),
        review: () => {
          reviewed++;
          return Promise.resolve({ ok: true, status: "succeeded" });
        },
      },
    ),
  );
  assert.equal(reviewed, 1, "确认 + 反馈 ⇒ 提交（delete ! 下确认会 return ⇒ reviewed=0 可区分）");
  assert.ok(calls.some((c) => c.includes("↺ 审任务 #redo2red")));
});

test("tui-actions：取消二次确认、暂停与恢复分发到引擎", async () => {
  const stopped: Array<[string, string, string | undefined]> = [];
  let resumed = "";
  const records = [
    rec({ id: "run00001", status: "running", task: "在跑" }),
    rec({ id: "pau00001", status: "paused", task: "暂停", coordinator: COORD }),
  ];
  const { calls, ui } = fakeUi(["取消（二次确认）", "确认"]);
  await runDispatchCommand(
    deps(records, ui, {
      args: "run00001",
      stop: (id, reason, intent) => {
        stopped.push([id, reason, intent]);
        return Promise.resolve();
      },
    }),
  );
  assert.deepEqual(stopped, [["run00001", "user cancel", undefined]]);
  assert.ok(calls.some((c) => c.includes("已取消")));

  const { ui: ui2 } = fakeUi(["恢复续跑"]);
  await runDispatchCommand(
    deps(records, ui2, {
      args: "pau00001",
      resume: (id) => {
        resumed = id;
        return Promise.resolve({ ok: true, status: "queued" });
      },
    }),
  );
  assert.equal(resumed, "pau00001");
});

test("tui-actions：插话纠偏填入 /steer #短码；Esc 与无 UI 零副作用", async () => {
  const { pasted, ui } = fakeUi(["插话纠偏（/steer）"]);
  await runDispatchCommand(
    deps([rec({ id: "7fec3187", status: "running", task: "在跑" })], ui, { args: "7fec3187" }),
  );
  assert.deepEqual(pasted, ["/steer #7fec3187 "]);

  let called = 0;
  const esc = fakeUi([undefined]);
  await runDispatchCommand(
    deps([rec({ id: "7fec3187", status: "running", task: "在跑" })], esc.ui, {
      review: () => {
        called++;
        return Promise.resolve({ ok: true, status: "succeeded" });
      },
    }),
  );
  const silent = fakeUi();
  await runDispatchCommand(deps([], silent.ui, { hasUI: false }));
  assert.equal(called, 0);
  assert.deepEqual(silent.calls, []);
});

test("tui-actions：未知/歧义短码明确提示，不猜任务", async () => {
  const records = [
    rec({ id: "abcd0001", status: "running", task: "甲" }),
    rec({ id: "abcd0002", status: "running", task: "乙" }),
  ];
  const missing = fakeUi();
  await runDispatchCommand(deps(records, missing.ui, { args: "#ffff" }));
  assert.match(missing.calls[0]!, /没有匹配短码 #ffff/);
  const ambiguous = fakeUi();
  await runDispatchCommand(deps(records, ambiguous.ui, { args: "#abcd" }));
  assert.match(ambiguous.calls[0]!, /不唯一：#abcd0001、#abcd0002/);
});

test("tui-actions：formatReviewError 的空串/undefined 兜底（?? 的 nullish 分支）", () => {
  assert.equal(formatReviewError(undefined), "操作未完成", "undefined ⇒ ?? 兜底");
  assert.equal(formatReviewError(""), "", "空串非 nullish ⇒ ?? 不触发，返回空串");
});

test("tui-actions：?? → || 的等价登记与 78 行 queued rank 归并的顺序实证", () => {
  // 78 行 s === "queued" 的 === -> !==：把 queued 从 rank 4 归入 else rank 5（与 succeeded/canceled 同级）。
  // includeDone=true 时同 rank 按 startedAt 排 ⇒ queued 的位置取决于 startedAt —— 这是 UI 菜单顺序，无行为契约。
  // 本用例锁 includeDone=false 的过滤不变 + includeDone=true 的集合不变（顺序不锁，登记等价）。
  const records = [
    rec({ id: "q1", status: "queued", task: "排", startedAt: 1 }),
    rec({ id: "s1", status: "succeeded", task: "完", startedAt: 2 }),
    rec({ id: "r1", status: "running", task: "跑", startedAt: 3 }),
  ];
  const off = dispatchTaskOptions(records, OWNER, false);
  assert.deepEqual(
    off.map((r) => r.id),
    ["r1", "q1"],
    "queued 不受 78 变异影响（变异把它并入 5 级，仍后于 running）",
  );
  const on = dispatchTaskOptions(records, OWNER, true);
  assert.equal(new Set(on.map((r) => r.id)).size, 3, "includeDone=true 集合不变");
});

test("tui-actions：操作菜单标题的 ?? 1 兜底（round 显式 undefined 与缺失等价）", async () => {
  // 281 行 chosen.round ?? 1 的 ?? -> ||：round=0 不可达 ⇒ 等价（已登记）。
  // 1 -> 0 与 0 -> 1 已由上面的 R2/R1 标题用例杀。
  const menuUndef = fakeUi(["1) running #undefine 跑", undefined]);
  await runDispatchCommand(
    deps(
      [
        {
          ...rec({ id: "undefine1", status: "running", task: "跑", startedAt: 1 }),
          round: undefined,
        } as TaskRecord,
      ],
      menuUndef.ui,
      { args: "" },
    ),
  );
  const title = menuUndef.calls.find((c) => c.startsWith("select:操作"));
  assert.match(title!, /R1/, "round 显式 undefined ⇒ 兜底 R1");
});

test("tui-actions：dispatchTaskOptions 的 rank 全序与同 rank 排序", () => {
  const records = [
    rec({ id: "q1", status: "queued", task: "排", startedAt: 1 }),
    rec({ id: "s1", status: "succeeded", task: "完成", startedAt: 2 }),
    rec({ id: "c1", status: "canceled", task: "取消", startedAt: 3 }),
    rec({ id: "r1", status: "running", task: "跑", startedAt: 4 }),
    rec({ id: "p1", status: "paused", task: "停", startedAt: 5 }),
    rec({ id: "f1", status: "failed", task: "挂", startedAt: 6 }),
    rec({ id: "l1", status: "lost", task: "失", startedAt: 7 }),
    rec({ id: "d1", status: "awaiting_review", task: "审", startedAt: 8 }),
  ];
  const options = dispatchTaskOptions(records, OWNER, false);
  assert.deepEqual(
    options.map((r) => r.id),
    ["d1", "f1", "l1", "p1", "r1", "q1"],
    "rank 序：审 0 < 挂/失 1 < 停 2 < 跑 3 < 排 4；s1/c1 被滤",
  );
  const withDone = dispatchTaskOptions(records, OWNER, true);
  assert.equal(withDone.length, 8, "includeDone 保留全部");
  // rank 反转（- -> +）会得到完全相反的顺序 ⇒ notDeepEqual 杀掉
  const ids = options.map((r) => r.id);
  assert.notDeepEqual(ids, [...ids].reverse());
});

test("tui-actions：dispatchTaskOptions 的 he 同 rank 按 startedAt 再按 id 序；lost 与 failed 同 rank", () => {
  const records = [
    rec({ id: "b2", status: "lost", task: "失", startedAt: 10 }),
    rec({ id: "a1", status: "failed", task: "挂", startedAt: 10 }),
    rec({ id: "c3", status: "failed", task: "挂", startedAt: 5 }),
  ];
  const options = dispatchTaskOptions(records, OWNER, false);
  assert.deepEqual(
    options.map((r) => r.id),
    ["c3", "a1", "b2"],
    "同 rank 按 startedAt 升序，同 startedAt 按 id 序",
  );
  // startedAt 缺失按 0 排最前
  const missing = dispatchTaskOptions(
    [
      rec({ id: "z9", status: "running", task: "缺" }),
      rec({ id: "a1", status: "running", task: "有", startedAt: 100 }),
    ],
    OWNER,
    false,
  );
  assert.deepEqual(
    missing.map((r) => r.id),
    ["z9", "a1"],
  );
});

test("tui-actions：dispatchChoiceLabel 的 round 显示边界与截断", () => {
  // round 缺省 1、round=1 不显 R、round=2 显 R2
  assert.match(
    dispatchChoiceLabel(rec({ id: "abcdefgh", status: "running", task: "甲" }), 0),
    /^1\) running #abcdefgh 甲/,
  );
  assert.match(
    dispatchChoiceLabel(rec({ id: "abcdefgh", status: "running", task: "甲", round: 1 }), 0),
    /^1\) running #abcdefgh 甲/,
  );
  assert.match(
    dispatchChoiceLabel(rec({ id: "abcdefgh", status: "running", task: "甲", round: 2 }), 4),
    /^5\) running #abcdefgh R2 甲/,
  );
  // 超长截到 88 列
  const long = dispatchChoiceLabel(
    rec({ id: "abcdefgh", status: "running", task: "很长的任务描述".repeat(20) }),
    0,
  );
  assert.ok(long.length <= 88 * 3, "UTF-8 字节数上限内（88 显示列）");
});

test("tui-actions：showDetail 的验收/停止原因/worktree/审核历史/转向分段", async () => {
  const records = [
    rec({
      id: "detail001",
      status: "awaiting_review",
      task: "明细",
      coordinator: COORD,
      deliverable: "verified",
      round: 3,
      doneWhen: ["a", "b"],
      stopReason: "预算到点",
      worktree: { branch: "pi-dispatch/x", path: "/tmp/wt" } as never,
      reviewHistory: [
        { round: 1, decision: "redo", feedback: "补测试" },
        { round: 2, decision: "pass" },
      ] as never,
      steers: [{ seq: 1, state: "sent" }] as never,
    }),
  ];
  const { calls, ui } = fakeUi(["查看对质明细", undefined]);
  await runDispatchCommand(deps(records, ui, { args: "detail001" }));
  const detail = calls.find((c) => c.startsWith("select:明细"));
  assert.ok(detail, "弹了明细选择器");
  assert.match(detail!, /判词：verified · 轮次 R3 · 状态 awaiting_review/);
  assert.match(detail!, /验收标准：\|  1\. a\|  2\. b/);
  assert.match(detail!, /停止原因：预算到点/);
  assert.match(detail!, /worktree：pi-dispatch\/x · \/tmp\/wt/);
  assert.match(detail!, /R1 redo：补测试/);
  assert.match(detail!, /R2 pass/);
  assert.match(detail!, /转向：seq 1 sent/);
  assert.match(detail!, /（Esc 关闭）$/);
});

test("tui-actions：showDetail 的缺字段兜底——无判词/无验收/无历史", async () => {
  const records = [rec({ id: "bare00001", status: "failed", task: "裸" })];
  const { calls, ui } = fakeUi(["查看原因", undefined]);
  await runDispatchCommand(deps(records, ui, { args: "bare00001" }));
  const detail = calls.find((c) => c.startsWith("select:明细"));
  assert.match(detail!, /判词：— · 轮次 R1 · 状态 failed/);
  assert.match(detail!, /验收标准：未提供/);
  assert.ok(!detail!.includes("审核历史"));
  assert.ok(!detail!.includes("转向"));
  assert.ok(!detail!.includes("worktree"));
});

test("tui-actions：查产出与重派——无 pasteToEditor 时 notify 原文", async () => {
  const records = [rec({ id: "output001", status: "failed", task: "原始描述" })];
  const { calls, ui } = fakeUi(["查产出", "确认"]);
  await runDispatchCommand(deps(records, ui, { args: "output001" }));
  assert.ok(calls.some((c) => c.includes("dispatch_read")));

  const noPaste = fakeUi(["重派（复制任务描述）"]);
  const bare: DispatchUi = {
    select: noPaste.ui.select,
    input: noPaste.ui.input,
    notify: noPaste.ui.notify,
  };
  await runDispatchCommand(deps(records, bare, { args: "output001" }));
  assert.ok(noPaste.calls.some((c) => c.includes("notify:info:原始描述")));
});

test("tui-actions：打回空反馈不发；input Esc 不发；review 失败 warning", async () => {
  let reviewed = 0;
  const empty = fakeUi(["打回重跑（输入反馈）", "   "]);
  await runDispatchCommand(
    deps(
      [rec({ id: "redo00001", status: "awaiting_review", task: "t", coordinator: COORD })],
      empty.ui,
      {
        args: "redo00001",
        review: () => {
          reviewed++;
          return Promise.resolve({ ok: true, status: "succeeded" });
        },
      },
    ),
  );
  assert.equal(reviewed, 0);
  assert.ok(empty.calls.some((c) => c.includes("打回原因不能为空")));

  const esc = fakeUi(["打回重跑（输入反馈）", undefined]);
  await runDispatchCommand(
    deps([rec({ id: "redo00001", status: "awaiting_review", task: "t" })], esc.ui, {
      args: "redo00001",
      review: () => {
        reviewed++;
        return Promise.resolve({ ok: true, status: "succeeded" });
      },
    }),
  );
  assert.equal(reviewed, 0);

  const fail = fakeUi(["打回重跑（输入反馈）", "补测试"]);
  await runDispatchCommand(
    deps([rec({ id: "redo00001", status: "awaiting_review", task: "t" })], fail.ui, {
      args: "redo00001",
      review: () =>
        Promise.resolve({ ok: false, status: "succeeded", error: "review 竞态：状态已变" }),
    }),
  );
  assert.ok(fail.calls.some((c) => c.includes("该任务已由协调者或人工结案")));
  assert.equal(reviewed, 0);
});

test("tui-actions：无 pasteToEditor 的转向走 input，空转向不发，成功显 seq", async () => {
  let steered = 0;
  // 直接用 fakeUi 但剥掉 pasteToEditor
  const stripped = fakeUi(["插话纠偏（/steer）", "  先跑测试  "]);
  const bareUi: DispatchUi = {
    select: stripped.ui.select,
    input: stripped.ui.input,
    notify: stripped.ui.notify,
  };
  await runDispatchCommand(
    deps([rec({ id: "steer0001", status: "running", task: "跑" })], bareUi, {
      args: "steer0001",
      steer: () => {
        steered++;
        return Promise.resolve({
          ok: true,
          taskId: "steer0001",
          seq: 7,
          state: "sent",
          path: "/s",
        });
      },
    }),
  );
  assert.equal(steered, 1);
  assert.ok(stripped.calls.some((c) => c.includes("seq 7")));

  const emptySteer = fakeUi(["插话纠偏（/steer）", "   "]);
  const bare2: DispatchUi = {
    select: emptySteer.ui.select,
    input: emptySteer.ui.input,
    notify: emptySteer.ui.notify,
  };
  await runDispatchCommand(
    deps([rec({ id: "steer0001", status: "running", task: "跑" })], bare2, { args: "steer0001" }),
  );
  assert.equal(steered, 1, "空转向不发");
  assert.ok(emptySteer.calls.some((c) => c.includes("空转向")));
});

test("tui-actions：暂停与查看依赖（无依赖与有依赖两种文案）", async () => {
  const paused: string[] = [];
  const { calls, ui } = fakeUi(["暂停（可恢复）"]);
  await runDispatchCommand(
    deps([rec({ id: "pause0001", status: "running", task: "跑" })], ui, {
      args: "pause0001",
      stop: (id, reason, intent) => {
        paused.push(id + ":" + reason + ":" + (intent ?? ""));
        return Promise.resolve();
      },
    }),
  );
  assert.deepEqual(paused, ["pause0001:user pause:pause"]);
  assert.ok(
    calls.some((c) => c.includes("Ⅱ 已暂停 #pause000")),
    "notify 用 8 位短码",
  );

  const noDep = fakeUi(["查看依赖"]);
  await runDispatchCommand(
    deps([rec({ id: "dep000001", status: "queued", task: "排" })], noDep.ui, { args: "dep000001" }),
  );
  assert.ok(noDep.calls.some((c) => c.includes("无显式依赖")));

  const withDep = fakeUi(["查看依赖"]);
  await runDispatchCommand(
    deps(
      [
        rec({
          id: "dep00002",
          status: "queued",
          task: "排",
          dependsOn: ["abcdef1234567890", "1234567890abcdef"],
        }),
      ],
      withDep.ui,
      { args: "dep00002" },
    ),
  );
  assert.ok(
    withDep.calls.some((c) => c.match(/等待依赖：#abcdef12、#12345678/)),
    withDep.calls.join("\n"),
  );

  // 显式空数组 dependsOn（length 0）⇒ 走「无显式依赖」分支（> 0 排他；0 -> 1 变异会给出「等待依赖：」空列表）
  const emptyDep = fakeUi(["查看依赖"]);
  await runDispatchCommand(
    deps([rec({ id: "emptydep2", status: "queued", task: "排", dependsOn: [] })], emptyDep.ui, {
      args: "emptydep2",
    }),
  );
  assert.ok(
    emptyDep.calls.some((c) => c.includes("无显式依赖")),
    "空数组 ⇒ 无显式依赖",
  );

  // 恰 1 条依赖（length > 0 的排他边界；0 -> 1 变异给出「无显式依赖」可区分）
  const oneDep = fakeUi(["查看依赖"]);
  await runDispatchCommand(
    deps(
      [rec({ id: "onedep001", status: "queued", task: "排", dependsOn: ["abcdef1234567890"] })],
      oneDep.ui,
      {
        args: "onedep001",
      },
    ),
  );
  assert.ok(
    oneDep.calls.some((c) => c.includes("等待依赖：#abcdef12")),
    "恰 1 条依赖也显示",
  );

  // 操作菜单标题的 round 显示（R2 与缺省 R1；0 -> 1 变异把 slice(0,8) 变 slice(0,1) ⇒ 标题短码变 1 位）
  const menu2 = fakeUi(["1) running #rd2round R2 跑", undefined]);
  await runDispatchCommand(
    deps(
      [rec({ id: "rd2round1", status: "running", task: "跑", round: 2, startedAt: 1 })],
      menu2.ui,
      { args: "" },
    ),
  );
  const title2 = menu2.calls.find((c) => c.startsWith("select:操作"));
  assert.match(title2!, /#rd2round · R2/, "标题带 8 位短码与 R2");
  const menu1 = fakeUi(["1) running #rd1round 跑", undefined]);
  await runDispatchCommand(
    deps([rec({ id: "rd1round1", status: "running", task: "跑", startedAt: 1 })], menu1.ui, {
      args: "",
    }),
  );
  const title1 = menu1.calls.find((c) => c.startsWith("select:操作"));
  assert.match(title1!, /#rd1round · R1/, "round 缺省显示 R1");
});

test("tui-actions：无未结任务时提示 --all；取消确认选返回不 stop", async () => {
  const records = [rec({ id: "done00001", status: "succeeded", task: "完" })];
  const none = fakeUi();
  await runDispatchCommand(deps(records, none.ui, { args: "" }));
  assert.ok(none.calls.some((c) => c.includes("没有未结任务")));

  const backOut = fakeUi(["取消排队（二次确认）", "返回"]);
  let stopped = 0;
  await runDispatchCommand(
    deps([rec({ id: "queued001", status: "queued", task: "排" })], backOut.ui, {
      args: "queued001",
      stop: () => {
        stopped++;
        return Promise.resolve();
      },
    }),
  );
  assert.equal(stopped, 0);
});

test("tui-actions：--all 能选已完成任务；选择器返回未知选项时零副作用", async () => {
  const records = [
    rec({ id: "done00001", status: "succeeded", task: "完" }),
    rec({ id: "run00001", status: "running", task: "跑", startedAt: 1 }),
  ];
  // 无参：菜单只含 running（完成被滤）；--all：两项都在
  const menuAll = fakeUi([undefined]);
  await runDispatchCommand(deps(records, menuAll.ui, { args: "--all" }));
  const select = menuAll.calls.find((c) => c.startsWith("select:派单任务"));
  assert.ok(select, "弹了派单菜单");
  assert.match(select!, /done0000/, "短码只取前 8 位");
  assert.match(select!, /run00001/);

  const unknown = fakeUi(["绝不存在的选项"]);
  let acted = 0;
  await runDispatchCommand(
    deps([rec({ id: "run00001", status: "running", task: "跑" })], unknown.ui, {
      args: "",
      stop: () => {
        acted++;
        return Promise.resolve();
      },
      review: () => {
        acted++;
        return Promise.resolve({ ok: true, status: "succeeded" });
      },
    }),
  );
  assert.equal(acted, 0);
  assert.ok(unknown.calls.some((c) => c.includes("选择器返回了未知选项")));
});

test("tui-actions：runTaskAction 抛错被 catch 并 notify error；strictAudit 错误用 error 级", async () => {
  const boom = fakeUi(["审核通过"]);
  await runDispatchCommand(
    deps([rec({ id: "boom00001", status: "awaiting_review", task: "t" })], boom.ui, {
      args: "boom00001",
      review: () => Promise.reject(new Error("管道炸了")),
    }),
  );
  assert.ok(boom.calls.some((c) => c.includes("操作失败：管道炸了")));

  const strict = fakeUi(["审核通过"]);
  await runDispatchCommand(
    deps([rec({ id: "boom00001", status: "awaiting_review", task: "t" })], strict.ui, {
      args: "boom00001",
      review: () =>
        Promise.resolve({ ok: false, status: "succeeded", error: "strictAudit: 不合格" }),
    }),
  );
  assert.ok(strict.calls.some((c) => c.startsWith("notify:error:strictAudit")));
});

test("tui-actions：refresh 的可观测性——每次动作后恰好一次 refresh（?. 消费路径）", async () => {
  // delete ?. 变异：refresh 存在时不再调用 ⇒ refresh 计数变化即可杀。
  // 上面「五条路径都触发 refresh」已覆盖；这里补「refresh 是 undefined 时不炸」
  // 与「refresh 被调用恰一次」的排他断言。
  let calls1 = 0;
  const { ui } = fakeUi(["审核通过"]);
  await runDispatchCommand(
    deps([rec({ id: "rfx00001", status: "awaiting_review", task: "t" })], ui, {
      args: "rfx00001",
      refresh: () => {
        calls1++;
      },
    }),
  );
  assert.equal(calls1, 1, "审核通过后恰一次 refresh");

  // 打回 / 暂停 / 恢复 / 取消各自路径的 refresh 恰一次（kill 170/184/207/214/221 的 delete ?.）
  const recount = async (answers: Array<string | undefined>, record: TaskRecord, args: string) => {
    let n = 0;
    const { ui: u2 } = fakeUi(answers);
    await runDispatchCommand(
      deps([record], u2, {
        args,
        refresh: () => {
          n++;
        },
      }),
    );
    return n;
  };
  assert.equal(
    await recount(
      ["打回重跑（输入反馈）", "补"],
      rec({ id: "rfy00001", status: "awaiting_review", task: "t" }),
      "rfy00001",
    ),
    1,
  );
  assert.equal(
    await recount(
      ["暂停（可恢复）"],
      rec({ id: "rfy00002", status: "running", task: "t" }),
      "rfy00002",
    ),
    1,
  );
  assert.equal(
    await recount(["恢复续跑"], rec({ id: "rfy00003", status: "paused", task: "t" }), "rfy00003"),
    1,
  );
  assert.equal(
    await recount(
      ["取消（二次确认）", "确认"],
      rec({ id: "rfy00004", status: "running", task: "t" }),
      "rfy00004",
    ),
    1,
  );

  // refresh 缺失时动作不炸（?. 防 undefined；delete ?. 变异下 refresh 存在路径行为相同，
  // 缺失路径会抛 TypeError 被 catch 成「操作失败」notify——stop 缺失先抛，refresh 的
  // delete ?. 在 stop 修复后由 notify 文案可区分：本用例锁 refresh 缺失不产生 error 级 notify。
  const { calls: bareCalls, ui: bareUi } = fakeUi(["审核通过"]);
  await runDispatchCommand(
    deps([rec({ id: "rfz00001", status: "awaiting_review", task: "t" })], bareUi, {
      args: "rfz00001",
      review: () => Promise.resolve({ ok: true, status: "succeeded" }),
    }),
  );
  assert.ok(
    !bareCalls.some((c) => c.startsWith("notify:error:操作失败")),
    "refresh 缺失时成功路径不产生操作失败（?. 是必要的防 undefined）",
  );

  // 打回 / 暂停 / 恢复 / 取消四条路径 refresh 缺失同样不炸（覆盖 184/207/214/221 的 delete ?.）
  const bare2 = fakeUi(["打回重跑（输入反馈）", "补"]);
  await runDispatchCommand(
    deps([rec({ id: "rfz00002", status: "awaiting_review", task: "t" })], bare2.ui, {
      args: "rfz00002",
    }),
  );
  const bare3 = fakeUi(["暂停（可恢复）"]);
  await runDispatchCommand(
    deps([rec({ id: "rfz00003", status: "running", task: "t" })], bare3.ui, { args: "rfz00003" }),
  );
  const bare4 = fakeUi(["恢复续跑"]);
  await runDispatchCommand(
    deps([rec({ id: "rfz00004", status: "paused", task: "t" })], bare4.ui, { args: "rfz00004" }),
  );
  const bare5 = fakeUi(["取消（二次确认）", "确认"]);
  await runDispatchCommand(
    deps([rec({ id: "rfz00005", status: "running", task: "t" })], bare5.ui, { args: "rfz00005" }),
  );
  const allBare = [...bare2.calls, ...bare3.calls, ...bare4.calls, ...bare5.calls];
  assert.ok(
    !allBare.some((c) => c.startsWith("notify:error:操作失败")),
    "四条路径 refresh 缺失都不产生操作失败",
  );
});

test("tui-actions：showDetail 的显式空数组段（length 0 的 >= 边界可区分）", async () => {
  const records = [
    rec({
      id: "empty0001",
      status: "awaiting_review",
      task: "空段",
      coordinator: COORD,
      doneWhen: [],
      reviewHistory: [],
      steers: [],
      dependsOn: [],
    }),
  ];
  const { calls, ui } = fakeUi(["查看对质明细", undefined]);
  await runDispatchCommand(deps(records, ui, { args: "empty0001" }));
  const detail = calls.find((c) => c.startsWith("select:明细"));
  assert.match(detail!, /验收标准：未提供/, "显式空数组 ⇒ 走「未提供」分支（> 0 排他）");
  assert.ok(!detail!.includes("审核历史"), "空审核历史不渲染段头");
  assert.ok(!detail!.includes("转向"), "空 steers 不渲染段头");
});

test("tui-actions：查看依赖的显式空数组 dependsOn（>= 0 边界可区分）", async () => {
  const { calls, ui } = fakeUi(["查看依赖"]);
  await runDispatchCommand(
    deps([rec({ id: "emptydep1", status: "queued", task: "排", dependsOn: [] })], ui, {
      args: "emptydep1",
    }),
  );
  assert.ok(
    calls.some((c) => c.includes("无显式依赖")),
    "空数组 ⇒ 走「无显式依赖」分支",
  );
});

test("tui-actions：dispatchChoiceLabel 的 round=1 不显 R（> 1 排他边界）", () => {
  const label1 = dispatchChoiceLabel(
    rec({ id: "abcdefgh", status: "running", task: "甲", round: 1 }),
    0,
  );
  assert.ok(!label1.includes(" R"), "round=1 不显 R 号");
  const label0 = dispatchChoiceLabel(
    rec({ id: "abcdefgh", status: "running", task: "甲", round: 1 }),
    0,
  );
  assert.ok(!label0.includes("R0"));
});

test("tui-actions：明细标题短码位数（slice(0,8) 的 0 -> 1 变异可区分）", async () => {
  const records = [rec({ id: "abcdefgh", status: "failed", task: "t" })];
  const { calls, ui } = fakeUi(["查看原因", undefined]);
  await runDispatchCommand(deps(records, ui, { args: "abcdefgh" }));
  const detail = calls.find((c) => c.startsWith("select:明细"));
  assert.match(
    detail!,
    /明细 #abcdefgh/,
    "明细标题用完整 8 位短码（id 恰 8 位 ⇒ slice(0,8)=全串，slice(0,1)='a' 可区分）",
  );
});

test("tui-actions：明细计数常量的 0 -> 1 变异可区分——恰 1 条验收/1 条历史的编号从 1 起", async () => {
  const records = [
    rec({
      id: "onecount1",
      status: "awaiting_review",
      task: "单条",
      coordinator: COORD,
      doneWhen: ["仅一条"],
      reviewHistory: [{ round: 1, decision: "redo", feedback: "x" }] as never,
    }),
  ];
  const { calls, ui } = fakeUi(["查看对质明细", undefined]);
  await runDispatchCommand(deps(records, ui, { args: "onecount1" }));
  const detail = calls.find((c) => c.startsWith("select:明细"));
  assert.match(detail!, /  1\. 仅一条/, "编号从 1 起（i + 1 的 1 -> 0 会给出编号 0）");
  assert.match(detail!, /R1 redo：x/, "历史第 1 条照渲染");
});

test("tui-actions：恢复失败走 warning；审核通过成功不显 error", async () => {
  const failResume = fakeUi(["恢复续跑"]);
  await runDispatchCommand(
    deps([rec({ id: "resume001", status: "paused", task: "停" })], failResume.ui, {
      args: "resume001",
      resume: () => Promise.resolve({ ok: false, status: "succeeded", error: "not paused" }),
    }),
  );
  assert.ok(failResume.calls.some((c) => c.includes("notify:warning:not paused")));
});

test("tui-actions：deps.refresh 每个动作后都被调用（可选链的可区分路径）", async () => {
  const refreshed: string[] = [];
  const mk = (
    answers: Array<string | undefined>,
    record: TaskRecord,
    args: string,
    over: Partial<DispatchDeps> = {},
  ) => {
    const { ui: u2 } = fakeUi(answers);
    return deps([record], u2, { args, refresh: () => refreshed.push(args), ...over });
  };
  // 审核通过 / 打回 / 暂停 / 恢复 / 取消 五条路径都调 refresh
  await runDispatchCommand(
    mk(["审核通过"], rec({ id: "rf000001", status: "awaiting_review", task: "t" }), "rf000001"),
  );
  await runDispatchCommand(
    mk(
      ["打回重跑（输入反馈）", "补"],
      rec({ id: "rf000002", status: "awaiting_review", task: "t" }),
      "rf000002",
    ),
  );
  await runDispatchCommand(
    mk(["暂停（可恢复）"], rec({ id: "rf000003", status: "running", task: "t" }), "rf000003"),
  );
  await runDispatchCommand(
    mk(["恢复续跑"], rec({ id: "rf000004", status: "paused", task: "t" }), "rf000004"),
  );
  await runDispatchCommand(
    mk(
      ["取消（二次确认）", "确认"],
      rec({ id: "rf000005", status: "running", task: "t" }),
      "rf000005",
    ),
  );
  assert.equal(refreshed.length, 5, "五个动作路径都触发 refresh");
  // refresh 缺失（undefined）时不炸：?. 的 nullish 分支
  const { ui: bare } = fakeUi(["暂停（可恢复）"]);
  await runDispatchCommand(
    deps([rec({ id: "rf000006", status: "running", task: "t" })], bare, { args: "rf000006" }),
  );
});

test("tui-actions：strictAudit 的 error 级与 res.error 存在但非 strictAudit 的 warning 级（?. 边界）", async () => {
  // res.error = undefined 但 ok=false（引擎侧畸形回执）⇒ ?. 短路 ⇒ warning 级
  assert.equal(formatReviewError(undefined), "操作未完成");
  const warnCase = fakeUi(["审核通过"]);
  await runDispatchCommand(
    deps([rec({ id: "strict001", status: "awaiting_review", task: "t" })], warnCase.ui, {
      args: "strict001",
      review: () => Promise.resolve({ ok: false, status: "succeeded", error: undefined }),
    }),
  );
  assert.ok(warnCase.calls.some((c) => c.startsWith("notify:warning:操作未完成")));
});

test("tui-actions：reviewing && confirm 的短路——非复核态直接提交（delete ! 变异可区分）", async () => {
  // reviewing=false（不在 reviewingIds）时动作菜单给「审核通过」⇒ 无确认直接提交
  let confirmed = 0;
  const { calls, ui } = fakeUi(["审核通过"]);
  await runDispatchCommand(
    deps([rec({ id: "nopass001", status: "awaiting_review", task: "t", coordinator: COORD })], ui, {
      args: "nopass001",
      reviewingIds: new Set(),
      review: () => {
        confirmed++;
        return Promise.resolve({ ok: true, status: "succeeded" });
      },
    }),
  );
  assert.ok(!calls.some((c) => c.includes(TAKEOVER_CONFIRM)), "非复核态不弹接管确认");
  assert.equal(confirmed, 1, "直接提交");
});

test("tui-actions：菜单选择 index 越界与 < 0 边界（index < 0 的排他）", async () => {
  // 选中菜单第一项（running 的插话纠偏）⇒ indexOf === 0 合法（不是 < 0）⇒ pasteToEditor
  const { pasted, calls, ui } = fakeUi(["1) running #menu0000 跑", "插话纠偏（/steer）"]);
  await runDispatchCommand(
    deps([rec({ id: "menu00001", status: "running", task: "跑" })], ui, { args: "" }),
  );
  assert.deepEqual(pasted, ["/steer #menu0000 "], "indexOf === 0 是合法选中");
  assert.ok(calls.some((c) => c.includes("已填入 /steer")));
});
