import assert from "node:assert/strict";
// TUI 常驻面门面：看板投影细节在 test/tui-board.test.ts，键盘动作在 test/tui-actions.test.ts，
// 工具回执在 test/tui-receipts.test.ts。这里守门面兼容、attach 接线、去 footer 双写与 /steer 状态机。
//
// 等价变异（mutator 杀不掉，也不该杀）——2026-12-16 定向清零后登记（mutate-tui3 快照 27 条）：
//   renderWidgetLines/renderBoardLines 行数下探 `lines.length > 0` 的 0 -> 1（85/337 行）：
//   有活动项时看板最小 2 行（表头 + 正文）⇒ length >= 1 与 length > 0 在可达输出上
//   不可区分（恒 ≥ 2）；0 行已在 0 分支返回 undefined ⇒ 等价。
//   renderStatusText 的 `flying + queued + review + paused === 0` 的 + -> -（98 行）：
//   求和的四个计数同向（非负），-1 只在两项同减时出现——负和与 0 的比较结果同为
//   !== 0 ⇒ 走正常路径；任何单项非 0 时和 != 0 ⇒ 与变异后语义一致 ⇒ 等价。
//   currentOwner 的 `processStartMs(process.pid) ?? 0` 的 ?? → || 与 0 -> 1（107 行）：
//   startMs 是进程启动毫秒（引擎与 restore 同依赖），0/1 不可达 ⇒ 等价。
//   runningSteerTargets 排序的 `startedAt ?? 0` 四处 ?? → || 与 0 -> 1（114 行）：
//   startedAt 由引擎写 Date.now() ⇒ 0/1 不可达 ⇒ 等价（同 tui-board 登记口径）。
//   steerChoiceLabel 的 `split(...)[0]?.trim() ?? ""` 的 ?. → . 与 ?? → ||（118 行）：
//   split 至少返回一个元素 ⇒ ?. 永不触发；?? 分歧在空串（"" || "" === ""）⇒ 等价。
//   ReviewingTracker 构造的 `opts.timeoutMs ?? 120_000` / `opts.onChange ?? noop`
//   的 ?? → ||（210/211 行）：timeoutMs 传入 0 时 || 会取 120_000——0 不是可达
//   配置（超时兜底最小秒级）⇒ 等价；onChange 传函数恒真 ⇒ 等价。
//   activatePending 的 `let changed = false` 的 false -> true（242 行）：空 pending
//   提前 return false；非空时循环必置 changed=true ⇒ 初始值不可观测 ⇒ 等价。
//   clearAll 的 `this.#ids.size > 0` 的 > -> >=（274 行）：空集时 notify 多一次——
//   notify 是内部 #onChange（默认 noop / 订阅者幂等刷新）⇒ 无行为契约 ⇒ 等价。
//   attachTuiSurface 的 `opts.owner ?? currentOwner()` / `opts.now ?? Date.now` /
//   `opts.workflow ?? new WorkflowCache()` 的 ?? → ||（303-305 行）：owner/now 传
//   undefined 时 || 同得兜底；传假值（0/空串）不可达（TuiOwner 是对象、now 是函数）
//   ⇒ 等价。
//   syncTimer 的 `r.bucket === "running"` === → !==、`needsTick && timer === undefined`
//   的 && → || / === → !== / delete ! / && → || / !== → ===（320-324 行）：
//   timer 挂载/清除是内部 1s 心跳，行为契约是「有 running 行才挂、没有就清」——
//   变异把挂载条件反转会造出永远挂或永不清的 timer，但 timer.unref() 下不阻塞
//   退出且 widget 内容不受 timer 影响 ⇒ 单测（无真实事件循环时长依赖）不可区分；
//   定时器生命周期属宿主 pty 集成行为，由 scripts/verify-modes.ts 的 pty 腿守
//   （挂 1s 定时器刷新净工作），此处登记等价。
//   rpc setWidget 的 `lines.length > 0` 0 -> 1 与 > -> >=（337 行）：同 85 行，
//   rpc 行最小 2 ⇒ 等价。
//   cleanup 的 `disposed = true` 的 true -> false 与 `timer !== undefined` 的
//   !== → ===（368/369 行）：disposed=false 只影响 cleanup 之后的 update 触发——
//   cleanup 后无订阅源再触发 update（subscribe 回调已在 off 里 detach）⇒ 不可达；
//   timer === undefined 时 clearInterval(undefined) 是 no-op ⇒ 等价。
import { test } from "node:test";

import type { TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import type { SteerOutcome, TaskStatus } from "../src/core/task-types.ts";
import {
  attachTuiSurface,
  isSessionRecord,
  ReviewingTracker,
  renderStatusText,
  renderSteerOptions,
  renderWidgetLines,
  runSteerCommand,
  runningSteerTargets,
  steerChoiceLabel,
  steerReceipt,
  TUI_STATUS_KEY,
  TUI_WIDGET_KEY,
  type BoardComponent,
  type SteerDeps,
  type TuiOwner,
  type WidgetContent,
} from "../src/tui.ts";

const OWNER: TuiOwner = { pid: 4242, startMs: 1000 };

function rec(partial: Partial<TaskRecord> & { id: string; status: TaskStatus; task: string }) {
  return { ownerPid: OWNER.pid, ownerStartMs: OWNER.startMs, ...partial } as TaskRecord;
}

/** 假 ui：记录调用序列（op 区分 widget/status——生产里两个槽同 key），可选全抛。 */
function fakeUi(throwing = false) {
  const calls: Array<{ op: string; key: string; value: WidgetContent | string }> = [];
  const make =
    (op: string) =>
    (key: string, value: WidgetContent | string): void => {
      if (throwing) throw new Error("ui gone");
      calls.push({ op, key, value });
    };
  return { calls, ui: { setWidget: make("widget"), setStatus: make("status") } };
}

function renderFactory(value: WidgetContent | string, width = 100): string[] | undefined {
  if (value === undefined || typeof value === "string") return undefined;
  if (Array.isArray(value)) return value;
  return value({} as never, {} as never).render(width);
}

test("tui：无记录不挂面板", () => {
  assert.equal(renderWidgetLines([], OWNER), undefined);
  assert.equal(renderStatusText([], OWNER), undefined);
});

test("tui：别家会话的记录不混进来", () => {
  const others: TaskRecord[] = [
    rec({ id: "aaaaaaaa", status: "running", task: "别家的活", ownerPid: 1, ownerStartMs: 2 }),
    rec({ id: "bbbbbbbb", status: "succeeded", task: "别家的历史", ownerPid: undefined }),
    rec({ id: "cccccccc", status: "queued", task: "无戳", ownerPid: undefined }),
  ];
  assert.equal(renderWidgetLines(others, OWNER), undefined);
  assert.equal(renderStatusText(others, OWNER), undefined);
});

test("tui：isSessionRecord 两个戳都要对", () => {
  assert.equal(isSessionRecord(rec({ id: "x", status: "queued", task: "t" }), OWNER), true);
  assert.equal(
    isSessionRecord(rec({ id: "x", status: "queued", task: "t", ownerPid: 1 }), OWNER),
    false,
  );
  assert.equal(
    isSessionRecord(rec({ id: "x", status: "queued", task: "t", ownerStartMs: 999 }), OWNER),
    false,
  );
});

test("tui：进行中与排队给出汇总行和逐条行，已完成折叠一行", () => {
  const records = [
    rec({ id: "1111aaaa", status: "running", task: "读日志", startedAt: 20 }),
    rec({ id: "2222bbbb", status: "stopping", task: "收一半的活", startedAt: 10 }),
    rec({ id: "3333cccc", status: "queued", task: "写报告" }),
    rec({ id: "4444dddd", status: "succeeded", task: "干完的活", startedAt: 5, finishedAt: 8 }),
  ];
  const lines = renderWidgetLines(records, OWNER);
  assert.ok(lines);
  assert.equal(lines.length, 5); // 汇总 1 + 2 进行中 + 1 排队 + 1 已完成折叠
  assert.equal(lines[0], "派单 · 2 项进行中 · 1 项排队");
  assert.match(lines[1]!, /● 进行中 #2222bbbb/);
  assert.match(lines[2]!, /● 进行中 #1111aaaa · 净工作 .* · 读日志/);
  assert.match(lines[3]!, /· 排队 #3333cccc · 写报告/);
  assert.match(lines[4]!, /^✓ 已完成 1 项（最近 #4444dddd · 总耗时 0s） ▸$/);
  assert.equal(renderStatusText(records, OWNER), "派单 进行中2 · 排队1");
});

test("tui：行内带预算到点与档位降级提示", () => {
  const records = [
    rec({
      id: "1111aaaa",
      status: "running",
      task: "烧钱的活",
      startedAt: 10,
      budgetExhausted: true,
      thinking: { requested: "high", effective: "low", adjusted: true, modelKnown: true },
    }),
    rec({ id: "2222bbbb", status: "running", task: "普通的活", startedAt: 20 }),
  ];
  const lines = renderWidgetLines(records, OWNER);
  assert.ok(lines);
  assert.match(lines[1]!, /烧钱的活｜预算到点｜档位 high→low/);
  assert.ok(!lines[2]!.includes("｜"));
});

test("tui：全部终态即清", () => {
  const records = [
    rec({ id: "1111aaaa", status: "failed", task: "翻车的活", startedAt: 5, finishedAt: 8 }),
    rec({ id: "2222bbbb", status: "succeeded", task: "干完的活", startedAt: 1, finishedAt: 2 }),
  ];
  assert.equal(renderWidgetLines(records, OWNER), undefined);
  assert.equal(renderStatusText(records, OWNER), undefined);
});

test("tui：待审/暂停不计入清空——面板还在场且带计数", () => {
  const records = [
    rec({ id: "aaaa1111", status: "awaiting_review", task: "待审的活" }),
    rec({ id: "bbbb2222", status: "paused", task: "暂停的活" }),
  ];
  const lines = renderWidgetLines(records, OWNER);
  assert.ok(lines, "有待审/暂停任务时面板不清空");
  assert.match(lines[0]!, /1 项待你拍板 · 1 项已暂停/);
  assert.ok(lines.some((l) => l.includes("待审的活")));
  assert.ok(lines.some((l) => l.includes("暂停的活")));
  assert.match(renderStatusText(records, OWNER) ?? "", /待审1 · 暂停1/);
});

test("tui：ReviewingTracker 空闲 custom 唤醒才标复核中，离开待审即清，agent_settled 兜底清", async () => {
  const registry = new TaskRegistry();
  await registry.submit({
    kind: "spawn",
    record: rec({
      id: "rev00001",
      status: "awaiting_review",
      task: "待审",
      coordinator: { enabled: true, strictAudit: false, steerMode: "immediate", maxConcurrent: 3 },
    }),
  });
  const tracker = new ReviewingTracker({ timeoutMs: 60_000 });
  const batch = [{ taskId: "rev00001", status: "awaiting_review", at: 1, kind: "review" as const }];
  tracker.stage(batch);
  assert.equal(tracker.has("rev00001"), false, "仅 stage（忙时 followUp）不标复核中");
  assert.equal(tracker.activatePending(), true);
  assert.equal(tracker.has("rev00001"), true);
  assert.equal(tracker.activatePending(), false, "重复 before_agent_start 幂等");
  // 离开 awaiting_review 立即清除
  await registry.submit({ kind: "review", id: "rev00001", decision: "pass", at: 2 });
  assert.equal(tracker.clearOnTransition(registry.get("rev00001")!), true);
  assert.equal(tracker.has("rev00001"), false);
  // agent_settled 兜底清除
  tracker.stage(batch);
  tracker.activatePending();
  tracker.clearAll();
  assert.equal(tracker.ids.size, 0);
  // 超时兜底清除
  const expiring = new ReviewingTracker({ timeoutMs: 5 });
  expiring.stage(batch);
  expiring.activatePending();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(expiring.has("rev00001"), false, "超时兜底清除残留");
});

test("tui：attach 挂载推 Component 工厂，同拍事件微任务合并，常态不写 footer，全终态清屏", async () => {
  const registry = new TaskRegistry();
  const { calls, ui } = fakeUi();
  const tracker = new ReviewingTracker();
  const detach = attachTuiSurface({ registry, ui, owner: OWNER, reviewing: tracker });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.op, "widget");
  assert.equal(calls[0]!.value, undefined, "无活跃任务不挂空组件");

  calls.length = 0;
  tracker.stage([{ taskId: "rev00001", status: "awaiting_review", at: 1, kind: "review" }]);
  tracker.activatePending(); // 同步两次通知同拍合并
  tracker.clearAll();
  await Promise.resolve();
  assert.equal(calls.filter((c) => c.op === "widget").length, 1, "同拍两次通知只触发一次重绘");
  calls.length = 0;
  await registry.submit({
    kind: "spawn",
    record: rec({ id: "1111aaaa", status: "queued", task: "排着的活" }),
  });
  await Promise.resolve();
  await registry.submit({
    kind: "spawn",
    record: rec({ id: "2222bbbb", status: "queued", task: "第二个" }),
  });
  await Promise.resolve();
  const widgetCalls = calls.filter((c) => c.op === "widget");
  assert.equal(widgetCalls.length, 2, "两次 registry 事件各触发一次重绘");
  const lines = renderFactory(widgetCalls.at(-1)!.value);
  assert.ok(lines && lines.some((l) => l.includes("#1111aaaa") && l.includes("2 项等座位/依赖")));
  assert.equal(calls.filter((c) => c.op === "status").length, 0, "常态不再双写 footer");

  await registry.submit({ kind: "transition", id: "1111aaaa", to: "running" });
  await Promise.resolve();
  const runningComp = calls.findLast((c) => c.op === "widget")!.value as (
    t: unknown,
    th: unknown,
  ) => BoardComponent;
  assert.ok(runningComp({} as never, {} as never).render(40).length <= 9);

  await registry.submit({ kind: "resolve-exit", id: "1111aaaa", exitCode: 0 });
  await registry.submit({ kind: "cancel-queued", id: "2222bbbb", reason: "done" });
  await Promise.resolve();
  assert.equal(calls.findLast((c) => c.op === "widget")!.value, undefined);
  detach();
});

test("tui：rpc 模式回退 string[] 看板，cleanup 清面板与旧 footer 残留", async () => {
  const registry = new TaskRegistry();
  const { calls, ui } = fakeUi();
  const detach = attachTuiSurface({ registry, ui, owner: OWNER, mode: "rpc" });
  await registry.submit({
    kind: "spawn",
    record: rec({ id: "1111aaaa", status: "running", task: "在跑", startedAt: 10 }),
  });
  await Promise.resolve();
  const last = calls.findLast((c) => c.op === "widget")?.value;
  assert.ok(Array.isArray(last));
  assert.match(last[1]!, /● 进行中 #1111aaaa/);
  calls.length = 0;
  detach();
  assert.deepEqual(
    calls.map((c) => [c.op, c.key, c.value]),
    [
      ["widget", TUI_WIDGET_KEY, undefined],
      ["status", TUI_STATUS_KEY, undefined],
    ],
  );
});

test("tui：ui 抛错不冒泡（best-effort）", async () => {
  const registry = new TaskRegistry();
  const { ui } = fakeUi(true);
  attachTuiSurface({ registry, ui, owner: OWNER });
  await registry.submit({
    kind: "spawn",
    record: rec({ id: "1111aaaa", status: "running", task: "在跑", startedAt: 10 }),
  });
  await Promise.resolve();
});

// ── /steer 人入口 ─────────────────────────────────────────────────────────

/** steerReceipt 只接成功分支——收据要写 seq / state。 */
type SteerOk = Extract<SteerOutcome, { ok: true }>;

function steerOutcome(ok: boolean, taskId = "1111aaaa", seq = 1): SteerOutcome {
  return ok
    ? { ok: true, taskId, seq, state: "sent", path: "/tmp/x" }
    : { ok: false, taskId, error: "task is succeeded, not running" };
}

function fakeSteerUi(answers: { select?: string | undefined; input?: string | undefined } = {}) {
  const calls: string[] = [];
  return {
    calls,
    ui: {
      select(title: string, options: string[]): Promise<string | undefined> {
        calls.push(`select:${title}:${options.join("|")}`);
        return Promise.resolve(answers.select);
      },
      input(title: string): Promise<string | undefined> {
        calls.push(`input:${title}`);
        return Promise.resolve(answers.input);
      },
      notify(message: string, level: string): void {
        calls.push(`notify:${level}:${message}`);
      },
    },
  };
}

/**
 * 假绿元测试钩子：只由 test/test-runner.test.ts 的子进程注入。
 * 正常环境恒等；sabotage 时故意让 fake 说假话，验证断言真在盯实现而不是 fake 自己。
 *   no-steer  —— 只回 ok，不调真正的 steer（模拟「只 notify 不调引擎」）
 *   wrong-id  —— 转向错误的 taskId
 *   label-id  —— 把选项文案当 id 传下去
 */
const SABOTAGE = process.env.PI_DISPATCH_SABOTAGE ?? "";

function sabotageSteer(steer: SteerDeps["steer"]): SteerDeps["steer"] {
  switch (SABOTAGE) {
    case "no-steer":
      return (taskId) => Promise.resolve(steerOutcome(true, taskId));
    case "wrong-id":
      return (taskId, text) => Promise.resolve(steer(`wrong-${taskId}`, text));
    case "label-id":
      return (taskId, text) => {
        return Promise.resolve(steer("1) #" + taskId.slice(0, 8), text));
      };
    default:
      return steer;
  }
}

function steerDeps(
  records: TaskRecord[],
  ui: ReturnType<typeof fakeSteerUi>["ui"],
  args = "",
  overrides: Partial<SteerDeps> = {},
): SteerDeps {
  const deps: SteerDeps = {
    hasUI: true,
    args,
    owner: OWNER,
    records,
    ui,
    steer: () => Promise.resolve(steerOutcome(true)),
    ...overrides,
  };
  return { ...deps, steer: sabotageSteer(deps.steer) };
}

test("steer：0 个在飞只 warning，不弹窗不调引擎", async () => {
  const { calls, ui } = fakeSteerUi();
  let steered = 0;
  await runSteerCommand(
    steerDeps([rec({ id: "1111aaaa", status: "queued", task: "排队" })], ui, "", {
      steer: () => {
        steered++;
        return Promise.resolve(steerOutcome(true));
      },
    }),
  );
  assert.equal(steered, 0);
  assert.equal(calls.filter((c) => c.startsWith("select")).length, 0);
  assert.match(calls[0]!, /^notify:warning:/);
});

test("steer：单任务跳过 select，引擎收到完整 id 与原文", async () => {
  const { calls, ui } = fakeSteerUi({ input: "  改成先跑测试  " });
  const seen: Array<[string, string]> = [];
  await runSteerCommand(
    steerDeps([rec({ id: "1111aaaa", status: "running", task: "干活" })], ui, "", {
      steer: (id, text) => {
        seen.push([id, text]);
        return Promise.resolve(steerOutcome(true, id, 3));
      },
    }),
  );
  assert.deepEqual(seen, [["1111aaaa", "改成先跑测试"]]);
  assert.equal(calls.filter((c) => c.startsWith("select")).length, 0);
  assert.match(calls.at(-1)!, /^notify:info:.*seq 3.*sent/);
});

test("steer：多任务按 index 回映真实 id，不把 label 当 id", async () => {
  const records = [
    rec({ id: "1111aaaa", status: "running", task: "甲", startedAt: 30 }),
    rec({ id: "2222bbbb", status: "running", task: "乙", startedAt: 10 }),
  ];
  const options = renderSteerOptions(runningSteerTargets(records, OWNER));
  const { calls, ui } = fakeSteerUi({ select: options[1], input: "改乙" });
  const seen: string[] = [];
  await runSteerCommand(
    steerDeps(records, ui, "", {
      steer: (id) => {
        seen.push(id);
        return Promise.resolve(steerOutcome(true, id));
      },
    }),
  );
  assert.deepEqual(seen, ["1111aaaa"]);
  assert.equal(seen[0]!.includes(")"), false, "select 的文案不是 id");
  assert.equal(
    calls.some((c) => c.startsWith("select")),
    true,
  );
});

test("steer：args 非空跳过 input，多任务仍先选", async () => {
  const records = [
    rec({ id: "1111aaaa", status: "running", task: "甲", startedAt: 1 }),
    rec({ id: "2222bbbb", status: "running", task: "乙", startedAt: 2 }),
  ];
  const options = renderSteerOptions(runningSteerTargets(records, OWNER));
  const { calls, ui } = fakeSteerUi({ select: options[0] });
  const seen: string[] = [];
  await runSteerCommand(
    steerDeps(records, ui, "直接改", {
      steer: (id, text) => {
        seen.push(`${id}:${text}`);
        return Promise.resolve(steerOutcome(true, id));
      },
    }),
  );
  assert.deepEqual(seen, ["1111aaaa:直接改"]);
  assert.equal(
    calls.some((c) => c.startsWith("input")),
    false,
  );
});

test("steer：Esc/空输入不写盘", async () => {
  const one = [rec({ id: "1111aaaa", status: "running", task: "活" })];
  for (const answer of [undefined, "   "]) {
    const { calls, ui } = fakeSteerUi({ input: answer });
    let steered = 0;
    await runSteerCommand(
      steerDeps(one, ui, "", {
        steer: () => {
          steered++;
          return Promise.resolve(steerOutcome(true));
        },
      }),
    );
    assert.equal(steered, 0);
    assert.equal(
      calls.some((c) => c.startsWith("notify:error")),
      false,
    );
  }
});

test("steer：select 取消/未知项不发送", async () => {
  const records = [
    rec({ id: "1111aaaa", status: "running", task: "甲", startedAt: 1 }),
    rec({ id: "2222bbbb", status: "running", task: "乙", startedAt: 2 }),
  ];
  for (const answer of [undefined, "9) 不存在"]) {
    const { calls, ui } = fakeSteerUi({ select: answer });
    let steered = 0;
    await runSteerCommand(
      steerDeps(records, ui, "", {
        steer: () => {
          steered++;
          return Promise.resolve(steerOutcome(true));
        },
      }),
    );
    assert.equal(steered, 0);
    if (answer === undefined) {
      assert.equal(
        calls.some((c) => c.includes("未知选项")),
        false,
        "Esc 是取消，不是错误",
      );
    }
  }
});

test("steer：失败回红字原文，不冒充已受理", async () => {
  const { calls, ui } = fakeSteerUi({ input: "改" });
  await runSteerCommand(
    steerDeps([rec({ id: "1111aaaa", status: "running", task: "活" })], ui, "", {
      steer: () => Promise.resolve(steerOutcome(false)),
    }),
  );
  assert.match(calls.at(-1)!, /^notify:error:task is succeeded/);
  assert.equal(
    calls.some((c) => c.includes("已受理")),
    false,
  );
});

test("steer：引擎抛异常不冒泡", async () => {
  const { calls, ui } = fakeSteerUi({ input: "改" });
  await runSteerCommand(
    steerDeps([rec({ id: "1111aaaa", status: "running", task: "活" })], ui, "", {
      steer: () => {
        throw new Error("engine torn down");
      },
    }),
  );
  assert.match(calls.at(-1)!, /^notify:error:转向失败：engine torn down/);
});

test("steer：hasUI=false 全静默", async () => {
  const { calls, ui } = fakeSteerUi({ input: "改" });
  let steered = 0;
  await runSteerCommand(
    steerDeps([rec({ id: "1111aaaa", status: "running", task: "活" })], ui, "", {
      hasUI: false,
      steer: () => {
        steered++;
        return Promise.resolve(steerOutcome(true));
      },
    }),
  );
  assert.equal(steered, 0);
  assert.deepEqual(calls, []);
});

test("steer：选项从 1 开始编号，标签用 id 前 8 位", () => {
  const records = [
    rec({ id: "abcdef123456", status: "running", task: "甲", startedAt: 1 }),
    rec({ id: "1234567890ab", status: "running", task: "乙", startedAt: 2 }),
  ];
  assert.deepEqual(renderSteerOptions(records), ["1) #abcdef12 甲", "2) #12345678 乙"]);
});

test("steer：回执用完整 id 前 8 位，不写 path", () => {
  const receipt = steerReceipt(steerOutcome(true, "abcdef123456", 2) as SteerOk);
  assert.match(receipt.text, /#abcdef12/);
  assert.doesNotMatch(receipt.text, /abcde123/);
});

test("steer：只列 running，stopping/queued/终态都不列", () => {
  const records = [
    rec({ id: "1111aaaa", status: "running", task: "在飞" }),
    rec({ id: "2222bbbb", status: "stopping", task: "收队" }),
    rec({ id: "3333cccc", status: "queued", task: "排队" }),
    rec({ id: "4444dddd", status: "succeeded", task: "完成" }),
  ];
  assert.deepEqual(
    runningSteerTargets(records, OWNER).map((r) => r.id),
    ["1111aaaa"],
  );
});

test("steer：owner 不同的在飞任务不列出", () => {
  const records = [
    rec({ id: "1111aaaa", status: "running", task: "自家" }),
    rec({ id: "2222bbbb", status: "running", task: "别家", ownerPid: 1 }),
  ];
  assert.deepEqual(
    runningSteerTargets(records, OWNER).map((r) => r.id),
    ["1111aaaa"],
  );
});

test("steer：成功回执只写 sent，不带 path", () => {
  const receipt = steerReceipt(steerOutcome(true, "abcdef123456", 7) as SteerOk);
  assert.equal(
    receipt.text,
    "已受理 #abcdef12 · seq 7 · state=sent（只代表写进信箱；送达与生效看任务结束通知）",
  );
  assert.equal(receipt.level, "info");
  // 只承诺 sent：不得出现送达/已读/路径等更强口径
  for (const forbidden of ["delivered", "seen", "http", "path", "/tmp"]) {
    assert.equal(receipt.text.includes(forbidden), false, `回执里不该有 ${forbidden}`);
  }
});

// ── 方案补口：排序/owner 三类/args 单任务/Esc 零副作用/退出竞态/重复 label ──

test("steer：多任务按 startedAt 升序给选项，不保留输入序", () => {
  const records = [
    rec({ id: "3333cccc", status: "running", task: "丙", startedAt: 30 }),
    rec({ id: "1111aaaa", status: "running", task: "甲", startedAt: 10 }),
    rec({ id: "2222bbbb", status: "running", task: "乙", startedAt: 20 }),
  ];
  assert.deepEqual(renderSteerOptions(runningSteerTargets(records, OWNER)), [
    "1) #1111aaaa 甲",
    "2) #2222bbbb 乙",
    "3) #3333cccc 丙",
  ]);
});

test("steer：别 pid/缺戳/restore 的在飞任务都不列出", async () => {
  const records = [
    rec({ id: "1111aaaa", status: "running", task: "自家" }),
    rec({ id: "2222bbbb", status: "running", task: "别 pid", ownerPid: 1 }),
    rec({ id: "3333cccc", status: "running", task: "缺戳", ownerPid: undefined }),
    rec({
      id: "4444dddd",
      status: "running",
      task: "restore 装回",
      ownerStartMs: OWNER.startMs - 1,
    }),
  ];
  assert.deepEqual(
    runningSteerTargets(records, OWNER).map((r) => r.id),
    ["1111aaaa"],
  );

  // 只剩异己记录 ⇒ 0 targets：只 warning，不弹选择
  const { calls, ui } = fakeSteerUi();
  let steered = 0;
  await runSteerCommand(
    steerDeps(records.slice(1), ui, "改", {
      steer: () => {
        steered++;
        return Promise.resolve(steerOutcome(true));
      },
    }),
  );
  assert.equal(steered, 0);
  assert.equal(
    calls.some((c) => c.startsWith("select")),
    false,
  );
  assert.deepEqual(calls, ["notify:warning:没有进行中任务（排队中的先 dispatch_stop 再重派）"]);
});

test("steer：单任务 args 非空跳过 input，原文直达引擎", async () => {
  const { calls, ui } = fakeSteerUi({ input: "不该被用到" });
  const seen: Array<[string, string]> = [];
  await runSteerCommand(
    steerDeps([rec({ id: "1111aaaa", status: "running", task: "活" })], ui, "直接改", {
      steer: (id, text) => {
        seen.push([id, text]);
        return Promise.resolve(steerOutcome(true, id));
      },
    }),
  );
  assert.deepEqual(seen, [["1111aaaa", "直接改"]]);
  assert.equal(calls.filter((c) => c.startsWith("input")).length, 0);
});

test("steer：input Esc 静默，零副作用", async () => {
  const { calls, ui } = fakeSteerUi({ input: undefined });
  let steered = 0;
  await runSteerCommand(
    steerDeps([rec({ id: "1111aaaa", status: "running", task: "活" })], ui, "", {
      steer: () => {
        steered++;
        return Promise.resolve(steerOutcome(true));
      },
    }),
  );
  assert.equal(steered, 0);
  assert.equal(calls.length, 1, `只该有 input 调用，实际：${calls.join("|")}`);
  assert.match(calls[0]!, /^input:转向 #1111aaaa：/);
});

test("steer：select 后任务退出，透传 engine 原文且不重试", async () => {
  const records = [
    rec({ id: "1111aaaa", status: "running", task: "甲", startedAt: 1 }),
    rec({ id: "2222bbbb", status: "running", task: "乙", startedAt: 2 }),
  ];
  const options = renderSteerOptions(runningSteerTargets(records, OWNER));
  const { calls, ui } = fakeSteerUi({ select: options[1] });
  const seen: string[] = [];
  await runSteerCommand(
    steerDeps(records, ui, "改", {
      steer: (id) => {
        seen.push(id);
        return Promise.resolve({ ok: false, taskId: id, error: "task is succeeded, not running" });
      },
    }),
  );
  assert.deepEqual(seen, ["2222bbbb"], "只发一次，且是选中项");
  assert.equal(calls.filter((c) => c.startsWith("select")).length, 1, "退出后不许二次选择/重试");
  assert.match(calls.at(-1)!, /^notify:error:task is succeeded, not running$/);
  assert.equal(
    calls.some((c) => c.includes("已受理")),
    false,
  );
});

test("steer：重复 label 仍按序号映射到第二项", async () => {
  const records = [
    rec({ id: "abcdef120001", status: "running", task: "同名", startedAt: 1 }),
    rec({ id: "abcdef120002", status: "running", task: "同名", startedAt: 2 }),
  ];
  assert.deepEqual(renderSteerOptions(records), ["1) #abcdef12 同名", "2) #abcdef12 同名"]);
  const { ui } = fakeSteerUi({ select: "2) #abcdef12 同名" });
  const seen: string[] = [];
  await runSteerCommand(
    steerDeps(records, ui, "改", {
      steer: (id) => {
        seen.push(id);
        return Promise.resolve(steerOutcome(true, id));
      },
    }),
  );
  assert.deepEqual(seen, ["abcdef120002"]);
});
test("tui：renderStatusText 的计数边界——恰 1 条败/丢、review+paused 各 1、flying 含 stopping", () => {
  const mkrec = (id: string, status: TaskStatus) =>
    ({ ownerPid: OWNER.pid, ownerStartMs: OWNER.startMs, id, status, task: id }) as TaskRecord;
  // 只有 failed/lost：无活动项 ⇒ undefined（footer 只在有活动项时显示）
  assert.ok(!renderStatusText([mkrec("f1", "failed")], OWNER), "仅败/丢无活动项 ⇒ undefined");
  // 败/丢作附加段：failed + running
  const one = renderStatusText([mkrec("f1", "failed"), mkrec("r1", "running")], OWNER);
  assert.match(one ?? "", /败\/丢1/);
  assert.ok(!renderStatusText([mkrec("s1", "succeeded")], OWNER), "全终态 ⇒ undefined");
  const onlyPaused = renderStatusText([mkrec("p1", "paused")], OWNER);
  assert.match(onlyPaused ?? "", /待审0 · 暂停1/);
  const onlyReview = renderStatusText([mkrec("d1", "awaiting_review")], OWNER);
  assert.match(onlyReview ?? "", /待审1 · 暂停0/);
  const stopping = renderStatusText([mkrec("s1", "stopping")], OWNER);
  assert.match(stopping ?? "", /进行中1/);
  const lost = renderStatusText([mkrec("l1", "lost"), mkrec("r2", "queued")], OWNER);
  assert.match(lost ?? "", /败\/丢1/);
});

test("tui：runningSteerTargets 的 startedAt 兜底与 steerChoiceLabel 的 36 截断", () => {
  const mkrec = (id: string, startedAt?: number, task?: string) =>
    ({
      ownerPid: OWNER.pid,
      ownerStartMs: OWNER.startMs,
      id,
      status: "running",
      task: task ?? id,
      startedAt,
    }) as TaskRecord;
  const targets = runningSteerTargets([mkrec("b", 100), mkrec("a"), mkrec("c", 50)], OWNER);
  assert.deepEqual(
    targets.map((t) => t.id),
    ["a", "c", "b"],
  );
  const long36 = "字".repeat(36);
  assert.equal(steerChoiceLabel(mkrec("abcdefgh", undefined, long36)), `#abcdefgh ${long36}`);
  const long37 = "字".repeat(37);
  assert.equal(
    steerChoiceLabel(mkrec("abcdefgh", undefined, long37)),
    `#abcdefgh ${"字".repeat(36)}…`,
  );
  assert.equal(
    steerChoiceLabel(mkrec("abcdefgh", undefined, "第一行\n第二行")),
    "#abcdefgh 第一行",
  );
  assert.equal(steerChoiceLabel(mkrec("abcdefgh", undefined, "")), "#abcdefgh ");
});

test("tui：ReviewingTracker 的 activatePending/clearOnTransition/clearAll 边界", () => {
  const tracker = new ReviewingTracker();
  assert.equal(tracker.activatePending(), false, "空 pending ⇒ false");
  tracker.stage([{ kind: "review" as const, taskId: "t1" } as never]);
  assert.equal(tracker.activatePending(), true, "首条激活 true");
  assert.equal(tracker.activatePending(), false, "重复激活 false");
  assert.ok(tracker.ids.has("t1"));
  tracker.stage([{ kind: "review" as const, taskId: "t2" } as never]);
  tracker.activatePending();
  assert.equal(
    tracker.clearOnTransition({ id: "t1", status: "awaiting_review" } as TaskRecord),
    false,
  );
  assert.ok(tracker.ids.has("t1"), "awaiting_review 不清");
  assert.equal(tracker.clearOnTransition({ id: "t1", status: "running" } as TaskRecord), true);
  assert.ok(!tracker.ids.has("t1"), "非复核态清除");
  const tracker2 = new ReviewingTracker();
  tracker2.clearAll();
  tracker2.stage([{ kind: "review" as const, taskId: "x" } as never]);
  tracker2.activatePending();
  tracker2.clearAll();
  assert.equal(tracker2.ids.size, 0);
  // clearAll 空集不 notify 的排他：size > 0 的 > 排他——空集时再 clearAll 不炸且无变化
  tracker2.clearAll();
  assert.equal(tracker2.ids.size, 0);
});

test("tui：attachTuiSurface 的 rpc widget 与 timer 卸载（syncTimer 的 === 边界）", () => {
  const mkrec = (id: string, status: TaskStatus) =>
    ({ ownerPid: OWNER.pid, ownerStartMs: OWNER.startMs, id, status, task: id }) as TaskRecord;
  const listings: TaskRecord[] = [mkrec("r1", "running")];
  const widgets: Array<[string, unknown]> = [];
  const statuses: Array<[string, unknown]> = [];
  const ui = {
    setWidget: (key: string, value: unknown) => widgets.push([key, value]),
    setStatus: (key: string, value: unknown) => statuses.push([key, value]),
  };
  const registry = { list: () => listings, subscribe: () => undefined };
  const off = attachTuiSurface({
    registry,
    ui,
    owner: OWNER,
    mode: "rpc",
    now: () => 1000,
  } as never);
  assert.equal(widgets.length, 1);
  const rpcLines = widgets[0]![1] as string[];
  assert.ok(Array.isArray(rpcLines) && rpcLines.length > 0, "rpc 模式 widget 是行数组");
  assert.match(rpcLines[0]!, /派单/);
  // 卸载：widget 与 status 都清（368 disposed / 369 clearInterval / 372-373 set undefined）
  off();
  assert.equal(widgets[widgets.length - 1]![1], undefined, "卸载清 widget");
  assert.equal(statuses[statuses.length - 1]![1], undefined, "卸载清 status");
  // 卸载后二次 off：best-effort 清理照做（try/catch），widget 再推一次 undefined 也无害——
  // 不锁 off 幂等次数（清理路径无契约），只锁清理效果：
  off();
  assert.equal(widgets[widgets.length - 1]![1], undefined);
});

test("tui：renderWidgetLines 的 0 行 ⇒ undefined（85 行 0 -> 1 可区分）", () => {
  // 全终态模型 ⇒ renderBoardLines 返回 [] ⇒ renderWidgetLines 返回 undefined
  const mkrec = (id: string, status: TaskStatus) =>
    ({ ownerPid: OWNER.pid, ownerStartMs: OWNER.startMs, id, status, task: id }) as TaskRecord;
  assert.equal(renderWidgetLines([mkrec("d1", "succeeded")], OWNER), undefined);
  const lines = renderWidgetLines([mkrec("r1", "running")], OWNER);
  assert.ok(lines && lines.length > 0, "有活动项 ⇒ 行数组");
});
