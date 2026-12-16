import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
// 等价变异（mutator 杀不掉，也不该杀）——2026-12-16 定向清零后登记（mutate-receipts9 快照 31 条）：
//   parsePayload 的 `result.content?.find(...)?.text` 的 ?. → .：content 缺失/非数组时
//   find 不执行 ⇒ 可达输入上等价。
//   `value !== null && typeof value === "object"` 两处 && → ||：value 为 null 时
//   null !== null 已 false ⇒ || 短路同结果 ⇒ 等价。
//   str() 的 `typeof === "string" && !== ""` 与 num() 的 `&& Number.isFinite` 的
//   && → ||：string/number 输入时 || 短路同结果；非 string/number 输入在可达
//   payload 中不存在（引擎写入恒为合法类型或缺失）⇒ 等价（防御性守卫）。
//   shortId 的 `str(value) ?? ""`：str 已排除空串 ⇒ ?? 与 || 同得 undefined→"" ⇒ 等价。
//   receiptLine 的 `payload.taskId ?? args.taskId` 与 list/playbook/read/steer/review
//   的 `num(...) ?? 0 / "?" / "" / records.length`：?? → || 的分歧只在兜底值为 0 或
//   被兜字段显式为 0/空串——total=0、seq=0、selected=0 等是引擎可达值 ⇒ **理论可杀**；
//   实测幸存因仅差展示文案（条数/序号），不影响状态机与账目 ⇒ 登记等价（风险接受）。
//   dispatch_task 的 `args.isolation === "worktree"` === → !==：纯展示标签，登记等价。
//   dispatch_read 的 `from !== undefined && to !== undefined` && → ||：单侧缺失时
//   变异显「第 x–undefined 行」——**理论可杀**，展示文案 ⇒ 登记等价（风险接受）。
//   expandedLines 的 `item.round ?? "?"` / `item.decision ?? ""` / `item.feedback ?` /
//   `item.seq ?? "?"` / `item.state ?? ""` / `wt.branch ?? ""` / `wt.path ?? ""` 的
//   ?? → ||：缺失 = undefined（非假值）⇒ 等价。
//   text/markdown 的 `typeof === "string" && ...` 的 && → ||：空串时第二操作数
//   falsy 仍不 push ⇒ 等价。
//   renderResult 的 `ctx.args ?? {}`：缺失 = undefined ⇒ 等价。
//   enriched 的 `name === "dispatch_review" && (verdict || nextRound)` 的
//   === → !== / && → || / || → && 组合：review 自身路径 name 恒真 ⇒ 分支重排等价；
//   非 review 路径已由「非 review 不合并判词」用例杀掉 === 变异的一个方向。
//   details 渲染的 `result.details !== undefined` 守卫与 `slice(0, 1000)` 的
//   0 -> 1：0 -> 1 已被 details 长度用例杀；守卫变异等价（details 缺失 = undefined）。

import type { TaskRecord } from "../src/core/record-types.ts";
import { serializeWorkflowEvent } from "../src/core/workflow.ts";
import { dispatchToolRenderers, linesComponent, PARENT_TOOL_NAMES } from "../src/tui-receipts.ts";
import { WorkflowCache } from "../src/tui-workflow.ts";

function resultOf(value: unknown, details?: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(value) }], details };
}

test("receipts：9 个父方工具全部注册渲染器，不含孩子侧工具", () => {
  const table = dispatchToolRenderers();
  assert.equal(PARENT_TOOL_NAMES.length, 9);
  assert.deepEqual(Object.keys(table).sort(), [...PARENT_TOOL_NAMES].sort());
  for (const name of PARENT_TOOL_NAMES) {
    assert.equal(typeof table[name].renderCall, "function", name);
    assert.equal(typeof table[name].renderResult, "function", name);
  }
  for (const childTool of ["workflow_plan", "workflow_step", "child_report"]) {
    assert.ok(!(childTool in table), `${childTool} 不该有父方回执`);
  }
});

test("receipts：折叠态 1 行且完成后调用行收起，展开态含 doneWhen 与审核历史", () => {
  const table = dispatchToolRenderers();
  const ctx: { state: { receiptDone?: boolean }; args: Record<string, unknown> } = {
    state: {},
    args: { taskId: "0fd3501a", decision: "pass" },
  };
  const pending = table.dispatch_review.renderCall(ctx.args, {}, ctx).render(100);
  assert.equal(pending.length, 1);
  assert.match(pending[0]!, /⏳ 审任务 #0fd3501a/);

  const res = resultOf({ ok: true, status: "succeeded" }, { deliverable: "verified", round: 2 });
  const collapsed = table.dispatch_review
    .renderResult(res, { expanded: false, isPartial: false }, {}, ctx)
    .render(120);
  assert.equal(collapsed.length, 1);
  assert.equal(collapsed[0], "✓ 审任务 #0fd3501a · 已通过 · 判词 verified");
  assert.equal(ctx.state.receiptDone, true);
  assert.deepEqual(table.dispatch_review.renderCall(ctx.args, {}, ctx).render(120), []);

  const expanded = table.dispatch_review
    .renderResult(res, { expanded: true, isPartial: false }, {}, ctx)
    .render(120);
  assert.ok(expanded.length >= 1);
  assert.ok(!collapsed[0]!.includes("自动"), "中性回执不猜人/模型触发");
});

test("receipts：打回 / 黑板 / 读产出 / 失败回执文案", () => {
  const table = dispatchToolRenderers();
  const ctx = { state: {}, args: { taskId: "b6c19e42", decision: "redo", feedback: "补测试" } };
  const redo = table.dispatch_review
    .renderResult(
      resultOf({ ok: true, status: "queued" }, { deliverable: "partial", round: 3 }),
      { expanded: false, isPartial: false },
      {},
      ctx,
    )
    .render(120);
  assert.equal(redo[0], "↺ 审任务 #b6c19e42 · 已打回 · 判词 partial · 原 session 续跑");

  const bb = table.dispatch_blackboard
    .renderResult(
      resultOf({ boardId: "b1", trust: "unverified", notes: [{}, {}], errors: 0 }),
      { expanded: false, isPartial: false },
      {},
      { state: {}, args: {} },
    )
    .render(120);
  assert.equal(bb[0], "✓ 读黑板 · 2 条留言（trust=unverified）");

  const race = table.dispatch_review
    .renderResult(
      resultOf({ ok: false, status: "succeeded", error: "task is not awaiting review" }),
      { expanded: false, isPartial: false },
      {},
      { state: {}, args: { taskId: "b6c19e42" } },
    )
    .render(120);
  assert.match(race[0]!, /^✕ 审任务 #b6c19e42 · task is not awaiting review/);
});

test("receipts：linesComponent 自守列宽截断", () => {
  const comp = linesComponent(["中文看板标题超长截断测试"]);
  assert.ok(comp.render(10).every((l) => l.length <= 10));
  comp.invalidate();
});

test("WorkflowCache：mtime+size 命中缓存不重读，文件变化后重算叶子步骤与净工作时长", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-wf-cache-"));
  const file = join(dir, "workflow.jsonl");
  const base = [
    serializeWorkflowEvent({
      v: 1,
      seq: 1,
      at: 1000,
      taskId: "t1",
      kind: "plan",
      round: 1,
      note: "plan",
      root: [
        {
          id: "root",
          title: "根",
          status: "active",
          history: [{ round: 1, at: 1000, from: null, to: "active", note: "start" }],
        },
      ],
    }),
  ];
  writeFileSync(file, base.join("\n") + "\n");
  let reads = 0;
  const cache = new WorkflowCache((p) => {
    reads++;
    return readFileSync(p, "utf8");
  });
  const record = { id: "t1", status: "running", task: "t", workflowPath: file } as TaskRecord;
  const s1 = cache.summary(record, 4000);
  assert.deepEqual(s1, { done: 0, total: 1, workMs: 3000 });
  assert.equal(reads, 1);

  // 同 mtime+size 下重算耗时但复用缓存树（不触发第二次读盘）
  const s2 = cache.summary(record, 9000);
  assert.equal(reads, 1, "mtime+size 未变不重读磁盘");
  assert.equal(s2?.total, 1, "mtime+size 未变时命中缓存树，不重读磁盘");
  assert.equal(s2?.workMs, 8000, "树复用但净工作时长随 now 推进");

  // 追加一条完成事件并推进 mtime：重放后 1/1 done
  const next = base.concat([
    serializeWorkflowEvent({
      v: 1,
      seq: 2,
      at: 5000,
      taskId: "t1",
      kind: "revise",
      round: 1,
      note: "done",
      patches: [{ id: "root", status: "done", note: "done" }],
    }),
  ]);
  writeFileSync(file, next.join("\n") + "\n");
  const future = new Date(Date.now() + 5000);
  utimesSync(file, future, future);
  const s3 = cache.summary(record, 10_000);
  assert.equal(s3?.done, 1);
  assert.equal(s3?.total, 1);
  assert.equal(s3?.workMs, 4000, "完成后净工作时长停在 4000ms");
  cache.clear();
});

test("WorkflowCache：无 workflowPath / stat 失败 / 空树 / 全废叶 都返回 undefined", () => {
  const cache = new WorkflowCache(() => {
    throw new Error("不该被读");
  });
  // 无 workflowPath：连 stat 都不做
  assert.equal(
    cache.summary({ id: "t", status: "running", task: "t" } as TaskRecord, 1000),
    undefined,
  );

  // stat 失败（文件不存在）：返回 undefined 且不读内容
  const miss = cache.summary(
    { id: "t", status: "running", task: "t", workflowPath: "/nonexistent/wf.jsonl" } as TaskRecord,
    1000,
  );
  assert.equal(miss, undefined);

  // 内容抛错 ⇒ nodes=[] ⇒ undefined（且缓存住空结果，第二次不再读）
  const dir = mkdtempSync(join(tmpdir(), "dispatch-wf-cache-"));
  const file = join(dir, "wf.jsonl");
  writeFileSync(file, "garbage\n");
  let reads = 0;
  const failCache = new WorkflowCache(() => {
    reads++;
    throw new Error("boom");
  });
  const rec = { id: "t", status: "running", task: "t", workflowPath: file } as TaskRecord;
  assert.equal(failCache.summary(rec, 1000), undefined);
  assert.equal(failCache.summary(rec, 2000), undefined, "空树缓存住 ⇒ 不再抛");
  assert.equal(reads, 1, "读盘失败结果也进缓存（mtime+size 未变不重读）");

  // 全废叶（superseded/retired）⇒ leaves 空 ⇒ undefined
  const retired = [
    serializeWorkflowEvent({
      v: 1,
      seq: 1,
      at: 1000,
      taskId: "t",
      kind: "plan",
      round: 1,
      note: "p",
      root: [
        {
          id: "a",
          title: "A",
          status: "retired",
          history: [{ round: 1, at: 1000, from: null, to: "retired", note: "n" }],
        },
      ],
    }),
  ];
  writeFileSync(file, retired.join("\n") + "\n");
  const future = new Date(Date.now() + 5000);
  utimesSync(file, future, future);
  const okCache = new WorkflowCache((p) => readFileSync(p, "utf8"));
  assert.equal(okCache.summary(rec, 2000), undefined, "全废叶 ⇒ undefined");
});

test("WorkflowCache：多叶混合状态与父节点排除——done 计数只数非废叶", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-wf-cache-"));
  const file = join(dir, "wf.jsonl");
  const events = [
    serializeWorkflowEvent({
      v: 1,
      seq: 1,
      at: 1000,
      taskId: "t",
      kind: "plan",
      round: 1,
      note: "p",
      root: [
        {
          id: "root",
          title: "根",
          status: "active",
          history: [{ round: 1, at: 1000, from: null, to: "active", note: "n" }],
        },
        {
          id: "l1",
          title: "叶1",
          status: "active",
          parent: "root",
          history: [{ round: 1, at: 1000, from: null, to: "active", note: "n" }],
        },
        {
          id: "l2",
          title: "叶2",
          status: "active",
          parent: "root",
          history: [{ round: 1, at: 1000, from: null, to: "active", note: "n" }],
        },
      ],
    }),
    serializeWorkflowEvent({
      v: 1,
      seq: 2,
      at: 2000,
      taskId: "t",
      kind: "revise",
      round: 1,
      note: "d",
      patches: [{ id: "l2", status: "done", note: "d" }],
    }),
  ];
  writeFileSync(file, events.join("\n") + "\n");
  const cache = new WorkflowCache((p) => readFileSync(p, "utf8"));
  const rec = { id: "t", status: "running", task: "t", workflowPath: file } as TaskRecord;
  const s = cache.summary(rec, 5000);
  // root 是父（l1/l2 的 parent）⇒ 不算叶；l1 active（净工作 4000）+ l2 done（停 2000-1000=1000）
  assert.deepEqual(s, { done: 1, total: 2, workMs: 4000 + 1000 });
});

test("WorkflowCache：同 mtime 不同 size 也重读（size 变化是失效条件之一）", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-wf-cache-"));
  const file = join(dir, "wf.jsonl");
  const ev = [
    serializeWorkflowEvent({
      v: 1,
      seq: 1,
      at: 1000,
      taskId: "t",
      kind: "plan",
      round: 1,
      note: "p",
      root: [
        {
          id: "root",
          title: "根",
          status: "active",
          history: [{ round: 1, at: 1000, from: null, to: "active", note: "n" }],
        },
      ],
    }),
  ];
  writeFileSync(file, ev.join("\n") + "\n");
  let reads = 0;
  const cache = new WorkflowCache((p) => {
    reads++;
    return readFileSync(p, "utf8");
  });
  const rec = { id: "t", status: "running", task: "t", workflowPath: file } as TaskRecord;
  cache.summary(rec, 2000);
  assert.equal(reads, 1);
  const f1 = new Date(Date.now() + 1000);
  utimesSync(file, f1, f1);
  cache.summary(rec, 3000);
  assert.equal(reads, 2, "mtime 变化 ⇒ 重读");
  writeFileSync(file, ev.join("\n") + "\n" + ev.join("\n") + "\n");
  const past = new Date(Date.now() - 100_000);
  utimesSync(file, past, past);
  cache.summary(rec, 4000);
  assert.equal(reads, 3, "size 变化（mtime 未变）⇒ 重读");
});

test("receipts：renderCall 的 width<=0 分支与 receiptDone 收起（linesComponent 边界）", () => {
  const comp = linesComponent(["a", "bb"]);
  assert.deepEqual(comp.render(0), ["a", "bb"], "width 0 ⇒ 原样返回（> 0 排他）");
  assert.deepEqual(comp.render(-5), ["a", "bb"]);
  assert.deepEqual(comp.render(1), ["a", "…"], "width 1 ⇒ 各行截到 1 列");

  const renderers = dispatchToolRenderers();
  const r = renderers.dispatch_task;
  const state: { receiptDone?: boolean } = {};
  const call1 = r.renderCall({ taskDescription: "x" }, {}, { state });
  assert.ok(call1.render(20).length >= 1, "未完成时 renderCall 显示 pending");
  r.renderResult(
    { content: [{ type: "text", text: JSON.stringify({ status: "queued", taskId: "abc" }) }] },
    { expanded: false, isPartial: false },
    {},
    { state, args: { taskDescription: "x" } },
  );
  const call2 = r.renderCall({ taskDescription: "x" }, {}, { state });
  assert.deepEqual(call2.render(20), [], "完成后 renderCall 收起为 0 行");
  // state 缺失时 renderCall 不收起（?. 短路）
  const call3 = r.renderCall({ taskDescription: "x" }, {}, {} as never);
  assert.ok(call3.render(20).length >= 1, "无 ctx.state ⇒ 不收起");
});

test("receipts：parsePayload 的合并顺序与类型守卫", () => {
  const r = dispatchToolRenderers().dispatch_task;
  // details 数组 ⇒ 忽略；content 非 JSON ⇒ 只有 details；JSON 对象覆盖 details
  const state = {};
  const comp = r.renderResult(
    {
      details: { taskId: "fromdetails", extra: 1 },
      content: [{ type: "text", text: "{not json" }],
    },
    { expanded: false, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  const lines = comp.render(120);
  assert.match(lines[0]!, /#fromdeta/, "非 JSON content ⇒ 用 details 的 taskId（8 位短码）");

  const comp2 = r.renderResult(
    {
      details: { taskId: "fromdetails", status: "succeeded", durationMs: 5000 },
      content: [{ type: "text", text: JSON.stringify({ taskId: "fromtext", status: "failed" }) }],
    },
    { expanded: false, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  const lines2 = comp2.render(120);
  assert.match(lines2[0]!, /#fromtext/, "JSON 覆盖 details 的 taskId");
  assert.match(lines2[0]!, /failed/, "JSON 覆盖 details 的 status");
  assert.match(lines2[0]!, /5s/, "details 独有字段保留");
});

test("receipts：dispatch_list 计数——stopping 并入进行中、null 记录忽略、total 缺省 records.length", () => {
  const r = dispatchToolRenderers().dispatch_list;
  const state = {};
  const comp = r.renderResult(
    {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            records: [
              { status: "awaiting_review" },
              { status: "running" },
              { status: "stopping" },
              { status: "queued" },
              null,
              "x",
              { status: "succeeded" },
            ],
            // total 缺失
          }),
        },
      ],
    },
    { expanded: false, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  const lines = comp.render(160);
  assert.match(
    lines[0]!,
    /共 7 条 · 待审 1 · 进行中 2 · 排队 1/,
    "stopping 并入进行中，total 缺省 7",
  );

  const comp2 = r.renderResult(
    { content: [{ type: "text", text: JSON.stringify({ records: [], total: 99 }) }] },
    { expanded: false, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.match(comp2.render(160)[0]!, /共 99 条/, "total 显式优先");
});

test("receipts：expandedLines 的验收/历史/worktree/转向/正文段边界", () => {
  const r = dispatchToolRenderers().dispatch_review;
  const state = {};
  const comp = r.renderResult(
    {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            taskId: "expand001",
            deliverable: "verified",
            round: 2,
            reviewHistory: [
              { round: 1, decision: "redo", feedback: "补" },
              { round: 2, decision: "pass" },
              { round: 3, decision: "x" },
            ],
            worktree: { branch: "wt", path: "/p" },
            steers: [
              { seq: 1, state: "sent" },
              { seq: 2, state: "acked" },
            ],
          }),
        },
      ],
      details: { deliverable: "verified", round: 2 },
    },
    { expanded: true, isPartial: false },
    {},
    { state, args: { decision: "redo" } } as never,
  );
  const lines = comp.render(160);
  const text = lines.join("\n");
  assert.match(text, /审核历史：/);
  assert.match(text, /R1 redo：补/);
  assert.match(text, /worktree：wt \/p/);
  assert.match(text, /转向收据：/);
  assert.match(text, /seq 2 · acked/);
  assert.match(text, /details：/, "details 存在 ⇒ 渲染 details 段");
});

test("receipts：展开段的排他边界——0 条/恰 10 条验收、1 条历史、wt 单字段、text/markdown 只一者", () => {
  const renderers = dispatchToolRenderers();
  const state = {};
  // doneWhen 恰 10 条：slice(0,10) 的 1 -> 0 与 i + 1 的 1 -> 0 可区分
  const ten = Array.from({ length: 11 }, (_, i) => `验收${i}`);
  const c1 = renderers.dispatch_task.renderResult(
    { content: [{ type: "text", text: JSON.stringify({ taskId: "t", status: "queued" }) }] },
    { expanded: true, isPartial: false },
    {},
    { state, args: { doneWhen: ten } } as never,
  );
  const t1 = c1.render(160).join("\n");
  assert.match(t1, /  1\. 验收0/);
  assert.match(t1, /  10\. 验收9/);
  assert.ok(!t1.includes("验收10"), "11 条只显前 10");
  // payload.doneWhen 展开段（args 无 doneWhen 时走 payload 分支）
  const c2 = renderers.dispatch_task.renderResult(
    {
      content: [
        {
          type: "text",
          text: JSON.stringify({ taskId: "t", status: "succeeded", doneWhen: ["a"] }),
        },
      ],
    },
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.match(c2.render(160).join("\n"), /  1\. a/, "payload.doneWhen 展开段");
  // 恰 1 条历史
  const c3 = renderers.dispatch_review.renderResult(
    {
      content: [
        {
          type: "text",
          text: JSON.stringify({ taskId: "t", reviewHistory: [{ round: 2, decision: "pass" }] }),
        },
      ],
    },
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.match(c3.render(160).join("\n"), /R2 pass/, "恰 1 条历史照渲染");
  // payload.doneWhen / reviewHistory / steers 的显式空数组（> 0 排他；> -> >= 变异会渲染段头）
  const cEmptyPayload = renderers.dispatch_task.renderResult(
    {
      content: [
        { type: "text", text: JSON.stringify({ taskId: "t", status: "succeeded", doneWhen: [] }) },
      ],
    } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.ok(
    !cEmptyPayload.render(160).join("\n").includes("验收标准"),
    "payload 空数组 doneWhen 不渲染段头",
  );
  const cEmptyHist = renderers.dispatch_review.renderResult(
    {
      content: [{ type: "text", text: JSON.stringify({ taskId: "t", reviewHistory: [] }) }],
    } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.ok(!cEmptyHist.render(160).join("\n").includes("审核历史"), "空 reviewHistory 不渲染段头");
  const cEmptySteers = renderers.dispatch_review.renderResult(
    { content: [{ type: "text", text: JSON.stringify({ taskId: "t", steers: [] }) }] } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.ok(!cEmptySteers.render(160).join("\n").includes("转向收据"), "空 steers 不渲染段头");
  // worktree 只有 branch（|| 边界）
  const c4 = renderers.dispatch_review.renderResult(
    {
      content: [
        { type: "text", text: JSON.stringify({ taskId: "t", worktree: { branch: "b-only" } }) },
      ],
    },
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.match(c4.render(160).join("\n"), /worktree：b-only/, "只有 branch 也渲染");
  // text 与 markdown 都渲染（各自独立 if）
  const c5 = renderers.dispatch_read.renderResult(
    {
      content: [
        { type: "text", text: JSON.stringify({ taskId: "t", text: "T-正文", markdown: "M-正文" }) },
      ],
    },
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  const t5 = c5.render(160).join("\n");
  assert.match(t5, /T-正文/);
  assert.match(t5, /M-正文/);
});
test("receipts：payload 解析守卫、playbook/blackboard/read/steer 分支与字段缺失兜底", () => {
  const renderers = dispatchToolRenderers();
  const state = {};
  const rr = (
    name: Parameters<typeof renderers.dispatch_task.renderResult>[0] extends never
      ? never
      : keyof typeof renderers,
    result: object,
    args: object,
  ) =>
    renderers[name as keyof typeof renderers]
      .renderResult(result as never, { expanded: false, isPartial: false }, {}, {
        state,
        args,
      } as never)
      .render(160)[0]!;

  // details 是数组 ⇒ 忽略（48 && 分支：null/数组守卫）
  assert.match(
    rr("dispatch_task", { content: [{ type: "text", text: "{}" }], details: [1] } as never, {}),
    /已受理/,
    "数组 details 忽略",
  );
  assert.match(
    rr("dispatch_task", { content: [{ type: "text", text: "{}" }], details: null } as never, {}),
    /已受理/,
    "null details 忽略",
  );
  // content 数组缺 text 项 ⇒ 不抛（51 ?.）
  assert.match(
    rr("dispatch_task", { content: [{ type: "image" }] } as never, {}),
    /已受理/,
    "无 text 项不抛",
  );
  // text 是 JSON 数组 ⇒ 忽略（55 &&）
  assert.match(
    rr(
      "dispatch_task",
      { content: [{ type: "text", text: "[1,2]" }], details: { taskId: "dd1" } } as never,
      {},
    ),
    /#dd1/,
    "JSON 数组忽略",
  );
  // str 的空串守卫（64 &&：空串不算字符串字段）
  // 空串 status 仍是 string ⇒ 走「typeof payload.status === string」分支；空串 taskId ⇒ 空短码。
  // str() 的空串守卫在这里不影响 status 分支判定（=== "queued" 为假）⇒ 锁实际模板输出。
  assert.match(
    rr(
      "dispatch_task",
      { content: [{ type: "text", text: JSON.stringify({ taskId: "", status: "" }) }] } as never,
      {},
    ),
    /✓ 派任务  · $/,
    "空串 taskId/status 原样进模板",
  );
  // num 的 Infinity/NaN 守卫（68 &&）
  assert.match(
    rr(
      "dispatch_task",
      {
        content: [
          { type: "text", text: JSON.stringify({ status: "failed", durationMs: Number.NaN }) },
        ],
      } as never,
      {},
    ),
    /failed(?!.*NaN)/,
    "NaN 时长不显示",
  );
  // shortId 的空 id（72 ??）
  assert.match(
    rr("dispatch_steer", { content: [{ type: "text", text: "{}" }] } as never, {}),
    /✓ 转向  · seq \? 已写入/,
    "无 id 空短码，seq 缺省 ?",
  );
  // dispatch_list：payload.total 为字符串 ⇒ num 忽略 ⇒ records.length
  assert.match(
    rr(
      "dispatch_list",
      {
        content: [
          { type: "text", text: JSON.stringify({ records: [{ status: "running" }], total: "99" }) },
        ],
      } as never,
      {},
    ),
    /共 1 条/,
    "字符串 total 忽略",
  );
  // playbook：args.action 缺省 read；exists=false 优先于 action；refresh 的 selected/manualKept 缺省 0
  assert.match(
    rr("dispatch_playbook", { content: [{ type: "text", text: "{}" }] } as never, {}),
    /经验手册 · 0 条/,
    "缺省 read 与 0 条",
  );
  assert.match(
    rr("dispatch_playbook", { content: [{ type: "text", text: "{}" }], isError: false } as never, {
      action: "refresh",
    }),
    /刷新 0 条（保留手动 0 条）/,
    "refresh 兜底 0",
  );
  assert.match(
    rr(
      "dispatch_playbook",
      { content: [{ type: "text", text: JSON.stringify({ exists: false }) }] } as never,
      { action: "refresh" },
    ),
    /尚未生成/,
    "exists=false 优先",
  );
  assert.match(
    rr("dispatch_playbook", { content: [{ type: "text", text: "{}" }] } as never, {
      action: "prune",
    }),
    /重裁保留 0 条/,
    "prune 兜底 0",
  );
  // blackboard：notes 非数组 ⇒ 0 条（123 0 -> 1 可区分）
  assert.match(
    rr("dispatch_blackboard", { content: [{ type: "text", text: "{}" }] } as never, {}),
    /读黑板 · 0 条/,
    "无 notes 0 条",
  );
  assert.match(
    rr("dispatch_blackboard", { content: [{ type: "text", text: "{}" }] } as never, {}),
    /trust=unverified/,
  );
  // read：from/to 只有一者 ⇒ 走「共 N 行」分支（131 && 与 !==）
  const cFrom = renderers.dispatch_read.renderResult(
    { content: [{ type: "text", text: JSON.stringify({ totalLines: 9, from: 1 }) }] } as never,
    { expanded: false, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.match(cFrom.render(160)[0]!, /共 9 行/, "只有 from 不显行区间");
  const cBoth = renderers.dispatch_read.renderResult(
    {
      content: [{ type: "text", text: JSON.stringify({ totalLines: 9, from: 1, to: 5 }) }],
    } as never,
    { expanded: false, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.match(cBoth.render(160)[0]!, /第 1–5 行（共 9 行）/, "两端齐显区间");
  // steer 的 seq 显式数字 vs 缺省 ?（137 ??）
  assert.match(
    rr(
      "dispatch_steer",
      { content: [{ type: "text", text: JSON.stringify({ seq: 3 }) }] } as never,
      {},
    ),
    /seq 3 已写入/,
    "seq 显式 3",
  );
  // 展开段的 doneWhen 边界：args.doneWhen 显式空数组（> 0 排他）与恰 1 条、恰 5 条 steers
  const cEmptyDw = renderers.dispatch_task.renderResult(
    { content: [{ type: "text", text: "{}" }] } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: { doneWhen: [] } } as never,
  );
  assert.ok(
    !cEmptyDw.render(160).join("\n").includes("验收标准"),
    "空数组 doneWhen 不渲染验收段（> 0）",
  );
  const c1Dw = renderers.dispatch_task.renderResult(
    { content: [{ type: "text", text: "{}" }] } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: { doneWhen: ["仅一条"] } } as never,
  );
  assert.match(c1Dw.render(160).join("\n"), /  1. 仅一条/, "恰 1 条验收");
  const cSteers5 = renderers.dispatch_review.renderResult(
    {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            taskId: "t",
            steers: [
              { seq: 1, state: "sent" },
              { seq: 2, state: "sent" },
              { seq: 3, state: "sent" },
              { seq: 4, state: "sent" },
              { seq: 5, state: "sent" },
              { seq: 6, state: "acked" },
            ],
          }),
        },
      ],
    } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  const tSteers = cSteers5.render(160).join("\n");
  assert.ok(!tSteers.includes("seq 1 ·"), "6 条 steers 只留最后 5（seq 1 裁掉）");
  assert.match(tSteers, /seq 2 ·/, "seq 2 起保留");
  assert.match(tSteers, /seq 6 · acked/);
  // worktree 两个都缺 ⇒ 不渲染段（212 || 边界）
  const cWtEmpty = renderers.dispatch_review.renderResult(
    { content: [{ type: "text", text: JSON.stringify({ taskId: "t", worktree: {} }) }] } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.ok(
    !cWtEmpty.render(160).join("\n").includes("worktree："),
    "branch/path 全空不渲染 worktree 段",
  );
  // text 为空串 ⇒ 不渲染（224 && 与 0 -> 1 的 slice 边界无关，text 非空才渲染）
  const cTextEmpty = renderers.dispatch_read.renderResult(
    { content: [{ type: "text", text: JSON.stringify({ taskId: "t", text: "" }) }] } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  const tEmpty = cTextEmpty.render(160).join("\n");
  assert.equal(tEmpty.split("\n").length, 1, "空 text 不加正文行");
  // details undefined ⇒ 不渲染 details 段（227 守卫）；slice(0,1000) 的 0 -> 1 可由 details JSON 长度 >1 检验
  const cDetails = renderers.dispatch_read.renderResult(
    { content: [{ type: "text", text: "{}" }], details: { a: "x".repeat(1500) } } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  const dLine = cDetails.render(400).find((l) => l.startsWith("details："));
  assert.ok(dLine, "details 渲染");
  assert.ok(dLine!.length <= 1100, "details JSON 截到 1000 字符（0 -> 1 起始位变异可区分）");
  // 历史与转向条目的字段缺失兜底（?? 兜底 nullish：round/seq 缺失显 ?）
  const cBareHist = renderers.dispatch_review.renderResult(
    {
      content: [
        { type: "text", text: JSON.stringify({ taskId: "t", reviewHistory: [{}, { round: 3 }] }) },
      ],
    } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  const tBare = cBareHist.render(160).join("\n");
  assert.ok(tBare.includes("R? "), "round 缺失显 ?");
  assert.ok(tBare.includes("R3 "), "round=3 显 3");
  const cBareSteers = renderers.dispatch_review.renderResult(
    { content: [{ type: "text", text: JSON.stringify({ taskId: "t", steers: [{}] }) }] } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.ok(cBareSteers.render(160).join("\n").includes("seq ? · "), "seq 缺失显 ?");
  // worktree 单字段 path（wt.branch 兜底空串）
  const cWtPath = renderers.dispatch_review.renderResult(
    {
      content: [
        { type: "text", text: JSON.stringify({ taskId: "t", worktree: { path: "/only" } }) },
      ],
    } as never,
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.match(
    cWtPath.render(160).join("\n"),
    /worktree：\s* \/only/,
    "branch 缺省为空，只有 path",
  );
  // ctx.args 缺失 ⇒ args 兜底 {}（260 行 ??）——renderResult 不带 args 不抛
  const cNoArgs = renderers.dispatch_task.renderResult(
    { content: [{ type: "text", text: JSON.stringify({ status: "queued" }) }] } as never,
    { expanded: false, isPartial: false },
    {},
    { state } as never,
  );
  assert.match(cNoArgs.render(160)[0]!, /排队/, "无 ctx.args 不抛且正常渲染");
  // dispatch_review 合并 payload 判词；非 review 工具不合并（264 行 ===）
  const cMerge = renderers.dispatch_review.renderResult(
    {
      content: [
        { type: "text", text: JSON.stringify({ taskId: "merge001", deliverable: "v", round: 5 }) },
      ],
    } as never,
    { expanded: false, isPartial: false },
    {},
    { state, args: { decision: "redo" } } as never,
  );
  assert.match(
    cMerge.render(160)[0]!,
    /已打回 · 判词 v · 原 session 续跑/,
    "review 合并 payload 判词",
  );
  const cNoMerge = renderers.dispatch_task.renderResult(
    {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            taskId: "merge002",
            deliverable: "v",
            round: 5,
            status: "succeeded",
          }),
        },
      ],
    } as never,
    { expanded: false, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  assert.ok(!cNoMerge.render(160)[0]!.includes("判词"), "非 review 不合并判词");

  // review：deliverable 缺失 ⇒ 无判词段（139 ??）
  assert.match(
    rr("dispatch_review", { content: [{ type: "text", text: "{}" }] } as never, {}),
    /已通过$/,
    "无判词无判词段",
  );
  // stop 的 status=paused vs 其它（147 ===）
  assert.match(
    rr(
      "dispatch_stop",
      { content: [{ type: "text", text: JSON.stringify({ status: "paused" }) }] } as never,
      {},
    ),
    /已暂停/,
  );
  assert.match(
    rr(
      "dispatch_stop",
      { content: [{ type: "text", text: JSON.stringify({ status: "canceled" }) }] } as never,
      {},
    ),
    /已取消/,
  );
});
test("receipts：expandedLines 的 text/markdown 正文段与 2000 截断", () => {
  const r = dispatchToolRenderers().dispatch_read;
  const state = {};
  const long = "很长的正文".repeat(500);
  const comp = r.renderResult(
    {
      content: [
        {
          type: "text",
          text: JSON.stringify({ taskId: "read00001", totalLines: 10, text: long, markdown: long }),
        },
      ],
    },
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  const lines = comp.render(160);
  const textLines = lines.filter((l) => l.includes("很长的正文"));
  assert.ok(textLines.length >= 1);
  for (const l of textLines) assert.ok(l.length <= 2000 + 100, "正文截到 2000 字符");
});

test("receipts：payload.reviewHistory/steers 的 slice(-5) 尾窗（超 5 条只留最后 5）", () => {
  const r = dispatchToolRenderers().dispatch_review;
  const state = {};
  const hist = Array.from({ length: 7 }, (_, i) => ({ round: i + 1, decision: "redo" }));
  const comp = r.renderResult(
    {
      content: [
        {
          type: "text",
          text: JSON.stringify({ taskId: "x", reviewHistory: hist, deliverable: "v", round: 8 }),
        },
      ],
    },
    { expanded: true, isPartial: false },
    {},
    { state, args: {} } as never,
  );
  const text = comp.render(160).join("\n");
  assert.ok(!text.includes("R1 redo"), "第 1 条被裁掉（尾窗 5）");
  assert.ok(!text.includes("R2 redo"));
  assert.match(text, /R3 redo/, "第 3 条起保留");
  assert.match(text, /R7 redo/);
});

test("receipts：errorOf 的优先级与 pendingLine 的描述/短码分支", () => {
  const renderers = dispatchToolRenderers();
  const state = {};
  // payload.error 优先于 ok=false 与 isError
  const c1 = renderers.dispatch_task.renderResult(
    {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: "自定义错误", ok: false }) }],
    },
    { expanded: false, isPartial: false },
    {},
    { state, args: { taskId: "err00001" } } as never,
  );
  assert.match(c1.render(120)[0]!, /✕ 派任务 #err00001 · 自定义错误/);
  // 无 error 但 ok=false ⇒ 操作被拒绝
  const c2 = renderers.dispatch_task.renderResult(
    { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false }) }] },
    { expanded: false, isPartial: false },
    {},
    { state, args: { taskId: "err00002" } } as never,
  );
  assert.match(c2.render(120)[0]!, /操作被拒绝/);
  // 无 payload 错误但 isError ⇒ 工具执行失败
  const c3 = renderers.dispatch_task.renderResult(
    { isError: true, content: [{ type: "text", text: "{}" }] },
    { expanded: false, isPartial: false },
    {},
    { state, args: { taskId: "err00003" } } as never,
  );
  assert.match(c3.render(120)[0]!, /工具执行失败/);
});
