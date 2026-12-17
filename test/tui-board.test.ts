import assert from "node:assert/strict";
import { test } from "node:test";
// 等价变异（mutator 杀不掉，也不该杀）——2026-12-16 定向清零后登记（mutate-board8 快照 18 条）：
//   firstLine 的 `split("\\n", 1)[0]?.trim() ?? ""`：split 至少返回一个元素（空串也返回 [""]），
//   ?. 的左值永不为 nullish ⇒ ?. → . 等价；?? → || 分歧只在左值为假串 ""，
//   而 "" || "" === "" ⇒ 等价。
//   displayWidth 的 `codePointAt(0) ?? 0`：for..of 元素永不为 nullish ⇒ ?? → || 等价；
//   `?? 0` → `?? 1`：cp=0（U+0000）走 isWide(0)=false ⇒ 0 与 1 都落到「计 1」分支前
//   的 continue 判定外——实际 cp=0 计 0 是由 0->1 变异后 width += 1 变化暴露，
//   已由「U+0000 计 0」杀不掉的只剩 ?? → ||（同上）。
//   doneRecords 排序 `(b.finishedAt ?? 0) - (a.finishedAt ?? 0)` 的 ?? → ||：
//   分歧只在 finishedAt === 0（假值）；0 || 0 === 0 ⇒ 兜底结果相同 ⇒ 等价；
//   0 -> 1：finishedAt 缺失记为 1，与显式 0（同为假值路径）仅在同位排序时差 1ms——
//   两者都为 0/1 时差值 -1 ≠ 0 ⇒ 走 localeCompare 决胜，而 id 序与时间序一致
//   （时间大的记录 id 不保证大）——**理论可杀**，但需要 finishedAt 恰为 0 的记录，
//   引擎写的是 Date.now() ⇒ 可达输入上 0 不可达 ⇒ 等价。
//   byAge `(a.startedAt ?? 0)` 的 ?? → || 与 0 -> 1：同上，startedAt 由引擎写
//   Date.now()，0/1 在可达输入上不可区分。
//   projectBoard 的 `round: last.round ?? 1` / `doneWhenCount: last.doneWhen?.length ?? 0`
//   / `round = r.round ?? 1` / `doneWhenCount: r.doneWhen?.length ?? 0` 的 ?? → ||：
//   分歧只在 round === 0（round 从 1 起算，0 不可达——引擎每轮 +1）与
//   doneWhen.length === 0（空数组 length=0 是真值路径上的假值：0 || 0 === 0 ⇒ 等价）。
//   `round ?? 1` → `?? 0`（1 -> 0）：round=0 不可达 ⇒ 等价。
//   `Math.max(0, finishedAt - startedAt)` 的 0 -> 1：钳位值 0 变 1 ⇒ 只有
//   finishedAt < startedAt 的脏数据可区分；引擎单调时钟下不可达 ⇒ 等价。
//   statusHint `cost ?? ((...) && r.stopReason ? ... : undefined)` 的 ?? → ||：
//   分歧只在 cost 为空串（costHint 返回 join 的非空串或 undefined）⇒ 等价。
//   running workMs 的 `bucket === "running" && r.startedAt !== undefined` 的 && → ||：
//   分歧只在 bucket === "running" 但 startedAt 缺失——此时 || 让 wf?.workMs 分支
//   提前成立（wf undefined ⇒ 走 startedAt undefined ⇒ {}）⇒ 结果同 ⇒ 等价。
//   decision 行 `if (parts.length > 0)` 的 > → >=：parts 恒含 waitMs（decision 桶
//   恒拼 waitMs 键）⇒ length ≥ 1 恒成立 ⇒ > 与 >= 不可区分 ⇒ 等价。
//   合并行占位字段 `taskId: queued[0]!.taskId` / `round: 1` / `doneWhenCount: 0`：
//   渲染只消费 shortId（tail）与 title（固定文案）；taskId/round/doneWhenCount
//   当前无消费路径（queued 行 meta 恒空）⇒ 变异不可区分 ⇒ 等价（结构契约，
//   /dispatch 菜单走的是 dispatchTaskOptions 不经这行）。

import type { TaskRecord } from "../src/core/record-types.ts";
import type { TaskStatus } from "../src/core/task-types.ts";
import {
  displayWidth,
  firstLine,
  formatDuration,
  projectBoard,
  renderBoardLines,
  truncateToWidth,
  type TuiOwner,
} from "../src/tui-board.ts";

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

test("tui-board：awaiting_review 按审核回合分桶排序（待你拍板 > 失败 > 暂停 > 复核中 > 进行中 > 排队）", () => {
  const records = [
    rec({ id: "q1", status: "queued", task: "排队" }),
    rec({ id: "r1", status: "running", task: "在跑", startedAt: 20 }),
    rec({
      id: "rev1",
      status: "awaiting_review",
      task: "复核中",
      coordinator: COORD,
      startedAt: 10,
    }),
    rec({ id: "p1", status: "paused", task: "暂停", startedAt: 15 }),
    rec({ id: "f1", status: "failed", task: "失败", startedAt: 5, finishedAt: 8 }),
    rec({ id: "d1", status: "awaiting_review", task: "待拍板", coordinator: COORD, startedAt: 30 }),
    rec({ id: "r2", status: "running", task: "先在跑", startedAt: 12 }),
    rec({ id: "s1", status: "succeeded", task: "完成", startedAt: 1, finishedAt: 4 }),
  ];
  const model = projectBoard(records, OWNER, new Set(["rev1"]), undefined, 100_000);
  assert.deepEqual(
    model.rows.map((row) => row.taskId),
    ["d1", "f1", "p1", "rev1", "r2", "r1", "q1"],
  );
  assert.equal(model.counts.done, 1);
  assert.equal(model.doneCount, 1);
  // 协调者关闭时即使 id 在 reviewingIds 里也不进「复核中」
  const offModel = projectBoard(
    [{ ...records[2]!, coordinator: undefined }],
    OWNER,
    new Set(["rev1"]),
  );
  assert.equal(offModel.rows[0]!.bucket, "decision");
});

test("tui-board：同桶按 startedAt 升序稳定排序", () => {
  const model = projectBoard(
    [
      rec({ id: "b", status: "running", task: "乙", startedAt: 30 }),
      rec({ id: "c", status: "running", task: "丙", startedAt: 10 }),
      rec({ id: "a", status: "running", task: "甲", startedAt: 20 }),
    ],
    OWNER,
  );
  assert.deepEqual(
    model.rows.map((r) => r.taskId),
    ["c", "a", "b"],
  );
});

test("tui-board：CJK 与 emoji 按显示列宽计 2，尾省略后不超宽", () => {
  assert.equal(displayWidth("中文ab"), 6);
  assert.equal(displayWidth("🚀x"), 3);
  const clipped = truncateToWidth("中文标题abcdef", 9);
  assert.ok(displayWidth(clipped) <= 9);
  assert.ok(clipped.endsWith("…"));
  assert.equal(truncateToWidth("中文ab", 6), "中文ab", "恰好等宽不截断");

  const lines = renderBoardLines(
    projectBoard(
      [
        rec({
          id: "cjk1",
          status: "running",
          task: "修复中文看板折行与超长标题省略问题🚀",
          startedAt: 1,
        }),
      ],
      OWNER,
      new Set(),
      undefined,
      5000,
    ),
    52,
  );
  for (const line of lines) assert.ok(displayWidth(line) <= 52, `超宽：${line}`);
});

test("tui-board：四档列宽降级与 R1 步骤条 / R2+ 诚实降级", () => {
  const wf = () => ({ done: 2, total: 5, workMs: 192_000 });
  const r1 = rec({
    id: "r1",
    status: "running",
    task: "重构看板",
    coordinator: COORD,
    round: 1,
    startedAt: 1000,
  });
  const full = renderBoardLines(projectBoard([r1], OWNER, new Set(), wf, 193_000), 100);
  assert.match(full[1]!, /██░░░ 2\/5/);
  assert.match(full[1]!, /净工作 3m12s/);
  assert.match(full[1]!, /→ \/dispatch #r1/);

  const compact = renderBoardLines(projectBoard([r1], OWNER, new Set(), wf, 193_000), 72);
  assert.ok(!compact[1]!.includes("█"));
  assert.match(compact[1]!, /步骤 2\/5/);
  assert.ok(!compact[1]!.includes("/dispatch #"));

  const narrow = renderBoardLines(projectBoard([r1], OWNER, new Set(), wf, 193_000), 52);
  assert.ok(!narrow[1]!.includes("净工作"));

  const tiny = renderBoardLines(
    projectBoard(
      [r1, rec({ id: "d1", status: "awaiting_review", task: "待审", coordinator: COORD })],
      OWNER,
    ),
    40,
  );
  assert.equal(tiny.length, 1);
  assert.match(tiny[0]!, /1 待拍板 · 1 进行中 · \/dispatch/);

  // R2+ 不拿 R1 旧树冒充步骤进度
  const r2 = renderBoardLines(
    projectBoard([{ ...r1, round: 2 }], OWNER, new Set(), wf, 193_000),
    100,
  );
  assert.ok(!r2[1]!.includes("█"));
  assert.ok(!r2[1]!.includes("2/5"));
  assert.match(r2[1]!, /R2/);

  // 协调者关闭时不调用 workflowSummary
  let called = 0;
  projectBoard([{ ...r1, coordinator: undefined }], OWNER, new Set(), () => {
    called++;
    return { done: 1, total: 2 };
  });
  assert.equal(called, 0);
});

test("tui-board：20 任务不超高（≤9 行）且保留已完成行，全终态返回空", () => {
  const records = [
    ...Array.from({ length: 20 }, (_, i) =>
      rec({
        id: `task${String(i).padStart(4, "0")}`,
        status: "running",
        task: `任务${i}`,
        startedAt: i,
      }),
    ),
    rec({ id: "done0001", status: "succeeded", task: "已完成", startedAt: 1, finishedAt: 5000 }),
  ];
  const lines = renderBoardLines(projectBoard(records, OWNER), 100);
  assert.equal(lines.length, 9);
  assert.match(lines[8]!, /已完成 1 项/);
  assert.match(lines[8]!, /另 13 项/);

  const allDone = projectBoard(
    records.map((r) => ({ ...r, status: "succeeded" as const })),
    OWNER,
  );
  assert.equal(allDone.active, false);
  assert.deepEqual(renderBoardLines(allDone, 100), []);
});

test("tui-board：排队 >1 合并一行，待审行带判词与验收条数", () => {
  const lines = renderBoardLines(
    projectBoard(
      [
        rec({
          id: "d1",
          status: "awaiting_review",
          task: "交卷",
          coordinator: COORD,
          deliverable: "verified",
          doneWhen: ["a", "b"],
          finishedAt: 10_000,
        }),
        rec({ id: "q1", status: "queued", task: "排1" }),
        rec({ id: "q2", status: "queued", task: "排2" }),
      ],
      OWNER,
      new Set(),
      undefined,
      91_000,
    ),
    100,
  );
  assert.match(lines[1]!, /verified · 2 条验收 · 已等 1m21s/);
  assert.match(lines[2]!, /2 项等座位\/依赖/);
  assert.equal(lines.length, 3);
});

test("tui-board：displayWidth/isWide 的 Unicode 区间端点（起止各一 + 段外一位）", () => {
  // 每段：段前一个码位（1 列）、段起点（2 列）、段终点（2 列）、段后一个码位（1 列）
  const cases: Array<[number, string]> = [
    [0x10ff, "段前"],
    [0x1100, "段起"],
    [0x115f, "段终"],
    [0x1160, "段后"],
    [0x2e7f, "段前"],
    [0x2e80, "段起"],
    [0xa4cf, "段终"],
    [0xa4d0, "段后"],
    [0x303f, "排除位"],
    [0xabff, "段前"],
    [0xac00, "段起"],
    [0xd7a3, "段终"],
    [0xd7a4, "段后"],
    [0xf8ff, "段前"],
    [0xf900, "段起"],
    [0xfaff, "段终"],
    [0xfb00, "段后"],
    [0xfe2f, "段前"],
    [0xfe30, "段起"],
    [0xfe4f, "段终"],
    [0xfe50, "段后"],
    [0xfeff, "段前"],
    [0xff00, "段起"],
    [0xff60, "段终"],
    [0xff61, "段后"],
    [0xffdf, "段前"],
    [0xffe0, "段起"],
    [0xffe6, "段终"],
    [0xffe7, "段后"],
    [0x1f2ff, "段前"],
    [0x1f300, "段起"],
    [0x1faff, "段终"],
    [0x1fb00, "段后"],
    [0x1ffff, "段前"],
    [0x20000, "段起"],
    [0x3fffd, "段终"],
  ];
  for (const [cp, tag] of cases) {
    const ch = String.fromCodePoint(cp);
    const w = displayWidth(ch);
    if (cp === 0x303f) {
      assert.equal(w, 1, `0x303f 在 2e80–a4cf 段内被显式排除，应计 1（${tag}）`);
    } else {
      const wide =
        (cp >= 0x1100 && cp <= 0x115f) ||
        (cp >= 0x2e80 && cp <= 0xa4cf) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe30 && cp <= 0xfe4f) ||
        (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f300 && cp <= 0x1faff) ||
        (cp >= 0x20000 && cp <= 0x3fffd);
      assert.equal(w, wide ? 2 : 1, `U+${cp.toString(16)}（${tag}）宽窄判定`);
    }
  }
});

test("tui-board：displayWidth 控制符与组合符计 0", () => {
  assert.equal(displayWidth("\u0007"), 0, "0x1f 以下计 0");
  assert.equal(displayWidth("\u001f"), 0);
  assert.equal(displayWidth("\u0020"), 1, "0x20 是空格，计 1");
  assert.equal(displayWidth("\u007f"), 0, "0x7f 计 0");
  assert.equal(displayWidth("\u009f"), 0, "0x80–0x9f C1 计 0");
  assert.equal(displayWidth("\u00a0"), 1, "0xa0 不在 C1 段，计 1");
  assert.equal(displayWidth("\u0300"), 0, "组合附加符 0x300–0x36f 计 0");
  assert.equal(displayWidth("\u036f"), 0);
  assert.equal(displayWidth("\u0370"), 1, "0x370 不在组合段");
});

test("tui-board：truncateToWidth 的边界（0 列 / 1 列 / 恰好 / 差一列）", () => {
  assert.equal(truncateToWidth("abc", 0), "", "0 列返回空串");
  assert.equal(truncateToWidth("abc", -1), "", "负列返回空串");
  assert.equal(truncateToWidth("中文", 4), "中文", "恰好等宽");
  assert.equal(truncateToWidth("中文", 3), "中…", "差 1 列砍到 maxCols-1 再加省略号");
  assert.equal(truncateToWidth("ab", 1), "…", "1 列放不下任何字符");
  // 4 列：a(1) + 中(2) = 3 列已用，b 再 1 列恰 = 4，能放下（上限是排他比较
  // used + cw > maxCols - 1 ⇒ 4 > 3 为假 ⇒ 放进 b）。
  assert.equal(truncateToWidth("a中b", 4), "a中b", "恰好填满不省略");
  assert.equal(truncateToWidth("a中bc", 4), "a中…", "第 5 列放不下 ⇒ 砍到 maxCols-1 加省略号");
});

test("tui-board：firstLine 取首行去首尾空白，空串与纯空白", () => {
  assert.equal(firstLine("  hello \n  world  "), "hello");
  assert.equal(firstLine("\n\n"), "", "首行是空白 ⇒ trim 为空");
  assert.equal(firstLine(""), "");
});

test("tui-board：formatDuration 的分钟边界与负值钳零", () => {
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(59_999), "59s", "不足 1 分钟不带 m");
  assert.equal(formatDuration(60_000), "1m00s", "恰好 1 分钟");
  assert.equal(formatDuration(-5), "0s", "负毫秒钳到 0");
});

test("tui-board：costHint 两个提示单独与叠加（经 statusHint 进行中行）", () => {
  const base = {
    ownerPid: OWNER.pid,
    ownerStartMs: OWNER.startMs,
    id: "c1",
    status: "running" as const,
    task: "成本",
    startedAt: 1,
  };
  const lines1 = renderBoardLines(
    projectBoard([{ ...base, budgetExhausted: true }], OWNER, new Set(), undefined, 2000),
    100,
  );
  assert.match(lines1[1]!, /｜预算到点/);
  const lines2 = renderBoardLines(
    projectBoard(
      [
        {
          ...base,
          thinking: { adjusted: true, requested: "high", effective: "low", modelKnown: true },
        },
      ],
      OWNER,
      new Set(),
      undefined,
      2000,
    ),
    100,
  );
  assert.match(lines2[1]!, /｜档位 high→low/);
  const lines3 = renderBoardLines(
    projectBoard(
      [
        {
          ...base,
          budgetExhausted: true,
          thinking: { adjusted: true, requested: "high", effective: "low", modelKnown: true },
        },
      ],
      OWNER,
      new Set(),
      undefined,
      2000,
    ),
    100,
  );
  assert.match(lines3[1]!, /预算到点｜档位 high→low/, "两个提示按序拼接");
  // adjusted 但缺 requested/effective ⇒ 不出提示
  const lines4 = renderBoardLines(
    projectBoard(
      [{ ...base, thinking: { adjusted: true, modelKnown: false } }],
      OWNER,
      new Set(),
      undefined,
      2000,
    ),
    100,
  );
  assert.ok(!lines4[1]!.includes("档位"));
});

test("tui-board：projectBoard 记录缺 startedAt/round/doneWhen/deliverable 时的兜底", () => {
  // 排序：startedAt 缺失按 0，round 缺失按 1；id 相同 startedAt 时按 id 序
  const model = projectBoard(
    [
      rec({ id: "b", status: "running", task: "乙" }),
      rec({ id: "a", status: "running", task: "甲", startedAt: 5 }),
    ],
    OWNER,
  );
  assert.deepEqual(
    model.rows.map((r) => r.taskId),
    ["b", "a"],
    "缺 startedAt 排最前",
  );
  assert.equal(model.rows[0]!.round, 1, "round 缺省 1");
  assert.equal(model.rows[0]!.doneWhenCount, 0, "doneWhen 缺省 0 条");
  assert.ok(!("deliverable" in model.rows[0]!), "无判词不带 deliverable 键");
});

test("tui-board：全终态但只剩失败/丢失时也清屏（counts 仍计入）", () => {
  const model = projectBoard(
    [
      rec({ id: "f1", status: "failed", task: "挂了", startedAt: 1, finishedAt: 2 }),
      rec({ id: "l1", status: "lost", task: "失联" }),
      rec({ id: "d1", status: "canceled", task: "取消", finishedAt: 9 }),
    ],
    OWNER,
  );
  assert.equal(model.active, false);
  assert.equal(model.counts.done, 1, "canceled 计入完成");
  assert.equal(model.lastDone?.taskId, "d1");
});

test("tui-board：lastDone 取 finishedAt 最新；无时间戳时按 id 序；workMs 只在两端都有时给", () => {
  const model = projectBoard(
    [
      rec({ id: "d2", status: "succeeded", task: "旧", startedAt: 1, finishedAt: 100 }),
      rec({ id: "d1", status: "succeeded", task: "新", startedAt: 5, finishedAt: 200 }),
    ],
    OWNER,
  );
  assert.equal(model.lastDone?.taskId, "d1", "finishedAt 大的排前");
  assert.equal(model.lastDone?.workMs, 195);

  // 只有 finishedAt、缺 startedAt 的记录本身就是最新完成 ⇒ 不给 workMs
  const noTime = projectBoard(
    [rec({ id: "d2", status: "succeeded", task: "缺 startedAt", finishedAt: 100 })],
    OWNER,
  );
  assert.equal(noTime.lastDone?.taskId, "d2");
  assert.ok(!("workMs" in noTime.lastDone!), "缺 startedAt 或 finishedAt 都不给 workMs");
  // 全体缺 finishedAt：排序退回 id 序，仍不给 workMs
  const noFinish = projectBoard(
    [
      rec({ id: "d2", status: "succeeded", task: "乙缺" }),
      rec({ id: "d1", status: "succeeded", task: "甲缺" }),
    ],
    OWNER,
  );
  assert.equal(noFinish.lastDone?.taskId, "d1", "都缺 finishedAt 时按 id 序取 d1");
  assert.ok(!("workMs" in noFinish.lastDone!));

  const roundRec = projectBoard(
    [rec({ id: "d3", status: "succeeded", task: "多轮", round: 3, finishedAt: 1 })],
    OWNER,
  );
  assert.equal(roundRec.lastDone?.round, 3);
});

test("tui-board：running 行的净工作 fallback（无 workflow 时 now-startedAt）与 decision 的 waitMs 取 finishedAt 优先", () => {
  const model = projectBoard(
    [
      rec({ id: "r1", status: "running", task: "在跑", startedAt: 1000 }),
      rec({
        id: "d1",
        status: "awaiting_review",
        task: "待审",
        coordinator: COORD,
        startedAt: 1000,
        finishedAt: 5000,
      }),
    ],
    OWNER,
    new Set(),
    () => undefined,
    8000,
  );
  assert.equal(
    model.rows[1]!.workMs,
    7000,
    "running 有 coordinator 但 summary 返回 undefined ⇒ fallback now-startedAt（running 排在 decision 之后）",
  );
  // 完全无 coordinator：不调 summary，无步骤；但挂钟净工作仍给（fallback 不依赖协调者）
  let coordCalls = 0;
  const noCoord = projectBoard(
    [rec({ id: "r2", status: "running", task: "无协调", startedAt: 1000 })],
    OWNER,
    new Set(),
    () => {
      coordCalls++;
      return { done: 1, total: 2 };
    },
    8000,
  );
  assert.equal(coordCalls, 0, "协调者关闭不调 summary");
  assert.ok(!("steps" in noCoord.rows[0]!), "无步骤条");
  assert.equal(noCoord.rows[0]!.workMs, 7000, "净工作 fallback：now - startedAt");
  assert.equal(model.rows[0]!.waitMs, 3000, "decision 的 waitMs 用 finishedAt（比 startedAt 晚）");

  const noFinish = projectBoard(
    [
      rec({
        id: "d2",
        status: "awaiting_review",
        task: "待审",
        coordinator: COORD,
        startedAt: 1000,
      }),
    ],
    OWNER,
    new Set(),
    undefined,
    8000,
  );
  assert.equal(noFinish.rows[0]!.waitMs, 7000, "无 finishedAt 退回 startedAt");
});

test("tui-board：failed/paused 行带 stopReason，running 行的 stopReason 不进 meta 而进 ｜cost", () => {
  const lines = renderBoardLines(
    projectBoard(
      [
        rec({ id: "f1", status: "failed", task: "挂了", startedAt: 1, stopReason: "exit 1" }),
        rec({ id: "p1", status: "paused", task: "暂停", startedAt: 2, stopReason: "用户暂停" }),
      ],
      OWNER,
    ),
    100,
  );
  assert.match(lines[1]!, /· exit 1/);
  assert.match(lines[2]!, /· 用户暂停/);

  // running + budgetExhausted：costHint 才走 ｜cost 尾巴（stopReason 只给 failed/paused）
  const runLines = renderBoardLines(
    projectBoard(
      [rec({ id: "r1", status: "running", task: "在跑", startedAt: 1, budgetExhausted: true })],
      OWNER,
    ),
    100,
  );
  assert.match(runLines[1]!, /｜预算到点/);
  assert.ok(!runLines[1]!.includes(" · 预算到点"), "running 的成本提示走 ｜cost 不走 meta");
});

test("tui-board：stopping 归入 running 桶；reviewing 行带核对条数", () => {
  const lines = renderBoardLines(
    projectBoard(
      [
        rec({ id: "s1", status: "stopping", task: "停中", startedAt: 1 }),
        rec({
          id: "v1",
          status: "awaiting_review",
          task: "复核",
          coordinator: COORD,
          doneWhen: ["a", "b", "c"],
        }),
      ],
      OWNER,
      new Set(["v1"]),
    ),
    100,
  );
  assert.match(lines[0]!, /1 项复核中 · 1 项进行中/, "stopping 计入进行中，表头先复核中后进行中");
  assert.match(lines[1]!, /核对 3 条验收/, "reviewing 是第 0 桶，复核行紧跟表头");
});

test("tui-board：9 行硬顶——无已完成行时也不超（修复 bodyBudget 恒减 2）", () => {
  const records = Array.from({ length: 20 }, (_, i) =>
    rec({
      id: `t${String(i).padStart(4, "0")}`,
      status: "running",
      task: `任务${i}`,
      startedAt: i,
    }),
  );
  const lines = renderBoardLines(projectBoard(records, OWNER), 100);
  assert.equal(lines.length, 9, "无 doneLine 时 header + 7 正文 + 提示行 = 9");
  assert.match(lines[8]!, /还有 13 项/);
  assert.ok(!lines[8]!.includes("已完成"), "无已完成时末行不带已完成前缀");
});

test("tui-board：恰好 9 行的临界（8 正文 + header，无截断）与 10 行临界（进截断分支）", () => {
  // 7 正文 + doneLine = 1+7+1 = 9 ⇒ 不截断
  const seven = Array.from({ length: 7 }, (_, i) =>
    rec({ id: `a${i}`, status: "running", task: `甲${i}`, startedAt: i }),
  );
  const withDone = projectBoard(
    [...seven, rec({ id: "z", status: "succeeded", task: "完", finishedAt: 1 })],
    OWNER,
  );
  const lines9 = renderBoardLines(withDone, 100);
  assert.equal(lines9.length, 9);
  assert.match(lines9[8]!, /^✓ 已完成 1 项/, "未进截断分支时末行是纯完成行");

  // 8 正文 + doneLine = 10 ⇒ 截断为 9 行
  const eight = Array.from({ length: 8 }, (_, i) =>
    rec({ id: `b${i}`, status: "running", task: `乙${i}`, startedAt: i }),
  );
  const lines10 = renderBoardLines(
    projectBoard(
      [...eight, rec({ id: "z", status: "succeeded", task: "完", finishedAt: 1 })],
      OWNER,
    ),
    100,
  );
  assert.equal(lines10.length, 9);
  assert.match(lines10[8]!, /另 1 项/);

  // 8 正文无 doneLine = 9 ⇒ 不截断
  const lines8 = renderBoardLines(projectBoard(eight, OWNER), 100);
  assert.equal(lines8.length, 9);
});

test("tui-board：列宽临界 48 / 64 / 84 的档位切换", () => {
  const model = projectBoard(
    [
      rec({
        id: "r1",
        status: "running",
        task: "在跑",
        coordinator: COORD,
        round: 1,
        startedAt: 1000,
      }),
    ],
    OWNER,
    new Set(),
    () => ({ done: 2, total: 5 }),
    2000,
  );
  // 47：单行汇总
  assert.equal(renderBoardLines(model, 47).length, 1);
  // 48：进多行但 tier 2（无步骤图形、无 tail）
  const w48 = renderBoardLines(model, 48);
  assert.ok(w48.length > 1);
  assert.ok(!w48[1]!.includes("█"));
  assert.ok(!w48[1]!.includes("/dispatch #"));
  // 64：tier 1（文字步骤，无 tail）
  const w64 = renderBoardLines(model, 64);
  assert.match(w64[1]!, /步骤 2\/5/);
  assert.ok(!w64[1]!.includes("/dispatch #"));
  // 84：tier 0（图形步骤 + tail）
  const w84 = renderBoardLines(model, 84);
  assert.match(w84[1]!, /██░░░ 2\/5/);
  assert.match(w84[1]!, /→ \/dispatch #r1/);
  // 表头剥掉图标前缀
  assert.match(w84[0]!, /^派单 · 1 项进行中/);
});

test("tui-board：单个排队不合并；queued 与 done 混合时折叠行保留", () => {
  const lines = renderBoardLines(
    projectBoard(
      [
        rec({ id: "q1", status: "queued", task: "排1" }),
        rec({ id: "d1", status: "succeeded", task: "完", startedAt: 1, finishedAt: 61_000 }),
      ],
      OWNER,
    ),
    100,
  );
  assert.match(lines[1]!, /#q1/, "单个排队保留短码");
  assert.match(lines[2]!, /已完成 1 项.*总耗时 1m00s/);
});

test("tui-board：stepText 的 done 超出 total 钳制与 done=0", () => {
  const mk = () =>
    rec({
      id: "s1",
      status: "running",
      task: "步骤",
      coordinator: COORD,
      round: 1,
      startedAt: 1,
    });
  // done > total：filled 钳到 total，░ 数为 0
  const over = renderBoardLines(
    projectBoard([mk()], OWNER, new Set(), () => ({ done: 7, total: 5 }), 2000),
    100,
  );
  assert.match(over[1]!, /█████ 7\/5/, "filled 钳到 total=5，无 ░");
  // done = 0：全 ░
  const zero = renderBoardLines(
    projectBoard([mk()], OWNER, new Set(), () => ({ done: 0, total: 5 }), 2000),
    100,
  );
  assert.match(zero[1]!, /░░░░░ 0\/5/);
});

test("tui-board：rowLine 的 0 值边界——doneWhenCount=0 不显示验收、waitMs 无 finishedAt 也显示", () => {
  // decision 无 deliverable、无 doneWhen、无 finishedAt/startedAt ⇒ parts 空 ⇒ 无 meta
  const bare = renderBoardLines(
    projectBoard(
      [rec({ id: "d1", status: "awaiting_review", task: "裸", coordinator: COORD })],
      OWNER,
      new Set(),
      undefined,
      5000,
    ),
    100,
  );
  assert.equal(
    bare[1]!,
    "◇ 待你拍板 #d1 · 已等 0s · 裸 → /dispatch #d1",
    "waitMs 无时间戳退回 now ⇒ 已等 0s",
  );

  // doneWhenCount = 0 但有 deliverable ⇒ 只显判词
  const onlyDeliverable = renderBoardLines(
    projectBoard(
      [
        rec({
          id: "d2",
          status: "awaiting_review",
          task: "有判词",
          coordinator: COORD,
          deliverable: "verified",
        }),
      ],
      OWNER,
    ),
    100,
  );
  assert.equal(
    onlyDeliverable[1]!,
    "◇ 待你拍板 #d2 · verified · 已等 0s · 有判词 → /dispatch #d2",
    "无 startedAt/finishedAt ⇒ 已等 0s",
  );

  // reviewing 且 doneWhenCount = 0 ⇒ meta 空
  const reviewing0 = renderBoardLines(
    projectBoard(
      [rec({ id: "v1", status: "awaiting_review", task: "复核", coordinator: COORD })],
      OWNER,
      new Set(["v1"]),
    ),
    100,
  );
  assert.equal(
    reviewing0[1]!,
    "◌ 复核中 #v1 · 复核 → /dispatch #v1",
    "0 条验收不给 meta 段，tail 照拼",
  );
});

test("tui-board：排队恰好 1 个不合并（>1 排他），合并行字段不泄露短码", () => {
  const lines = renderBoardLines(
    projectBoard(
      [
        rec({ id: "q1", status: "queued", task: "排1" }),
        rec({ id: "q2", status: "queued", task: "排2" }),
        rec({ id: "r1", status: "running", task: "跑", startedAt: 1 }),
      ],
      OWNER,
    ),
    100,
  );
  const merged = lines[2]!;
  assert.match(merged, /2 项等座位\/依赖/);
  assert.ok(merged.includes("#q1"), "合并行 tail 用第一个排队的短码");
  assert.ok(!merged.includes("排1"), "合并行不泄露单个任务标题");
});

test("tui-board：queued=0 与 queued=1 的 total 临界（9 行边界不含排队合并行）", () => {
  // queued 恰 1：不合并，visibleRows 不变
  const one = renderBoardLines(
    projectBoard(
      [
        ...Array.from({ length: 7 }, (_, i) =>
          rec({ id: `a${i}`, status: "running", task: `甲${i}`, startedAt: i }),
        ),
        rec({ id: "q1", status: "queued", task: "排1" }),
      ],
      OWNER,
    ),
    100,
  );
  assert.equal(one.length, 9);
  assert.match(one[8]!, /#q1/, "排队不合并，8 行正文全保");
});

test("tui-board：doneWhen 计数与 budgetExhausted 同时出现在 decision 行（cost 与 meta 共存）", () => {
  const lines = renderBoardLines(
    projectBoard(
      [
        rec({
          id: "d1",
          status: "awaiting_review",
          task: "双提示",
          coordinator: COORD,
          deliverable: "verified",
          doneWhen: ["a"],
          budgetExhausted: true,
        }),
      ],
      OWNER,
    ),
    120,
  );
  assert.match(
    lines[1]!,
    /verified · 1 条验收 · 已等 0s · 双提示｜预算到点/,
    "meta 走 · cost 走 ｜",
  );
});

test("tui-board：排序比较器的 0 值边界——缺时间戳按 0 排、时间相同按 id 序、负时间不交换", () => {
  // doneRecords：都缺 finishedAt ⇒ ?? 0 生效，按 id 序（d10 < d2 字典序）
  const done = projectBoard(
    [
      rec({ id: "d2", status: "succeeded", task: "乙" }),
      rec({ id: "d10", status: "succeeded", task: "甲" }),
    ],
    OWNER,
  );
  assert.equal(done.lastDone?.taskId, "d10", "都缺 finishedAt ⇒ ?? 0 ⇒ 按 id 字典序 d10 < d2");

  // activeRecords：startedAt 一个缺一个 0 ⇒ ?? 0 与显式 0 同位，按 id 序
  const mixed = projectBoard(
    [
      rec({ id: "z9", status: "running", task: "缺时间" }),
      rec({ id: "a1", status: "running", task: "零", startedAt: 0 }),
    ],
    OWNER,
  );
  assert.deepEqual(
    mixed.rows.map((r) => r.taskId),
    ["a1", "z9"],
    "startedAt 0 与缺省同位，按 id 序",
  );

  // 同 startedAt ⇒ localeCompare 决定次序
  const same = projectBoard(
    [
      rec({ id: "b", status: "running", task: "乙", startedAt: 5 }),
      rec({ id: "a", status: "running", task: "甲", startedAt: 5 }),
    ],
    OWNER,
  );
  assert.deepEqual(
    same.rows.map((r) => r.taskId),
    ["a", "b"],
  );
});

test("tui-board：doneWhenCount ?? 0 的空数组与非空数组边界", () => {
  const model = projectBoard(
    [
      rec({
        id: "d1",
        status: "awaiting_review",
        task: "空验收",
        coordinator: COORD,
        doneWhen: [],
      }),
      rec({
        id: "d2",
        status: "awaiting_review",
        task: "一条",
        coordinator: COORD,
        doneWhen: ["x"],
      }),
    ],
    OWNER,
  );
  assert.equal(model.rows[0]!.doneWhenCount, 0, "空数组计 0");
  assert.equal(model.rows[1]!.doneWhenCount, 1);
});

test("tui-board：Math.max(1, floor(width))——0 与负宽退到 1 列仍渲染单行汇总", () => {
  const model = projectBoard(
    [
      rec({ id: "q1", status: "queued", task: "排1" }),
      rec({ id: "r1", status: "running", task: "跑", startedAt: 1 }),
    ],
    OWNER,
  );
  const w0 = renderBoardLines(model, 0);
  assert.equal(w0.length, 1, "width 0 ⇒ safeWidth 1 ⇒ 仍出一行");
  assert.equal(displayWidth(w0[0]!), 1, "1 列内只有省略号");
  const wNeg = renderBoardLines(model, -10);
  assert.equal(wNeg.length, 1);
  assert.equal(displayWidth(wNeg[0]!), 1);
  // 小数宽取整
  const wFrac = renderBoardLines(model, 50.9);
  assert.equal(wFrac.length > 1, true, "50.9 ⇒ floor 50 ⇒ 多行");
});

test("tui-board：queued.length > 1 的排他边界（恰 1 个不进合并）与合并行的 round/doneWhenCount 固定值", () => {
  const one = projectBoard(
    [
      rec({ id: "q1", status: "queued", task: "排1" }),
      rec({ id: "r1", status: "running", task: "跑", startedAt: 1 }),
    ],
    OWNER,
  );
  const linesOne = renderBoardLines(one, 100);
  assert.match(linesOne[2]!, /#q1 · 排1/, "恰 1 个排队保留原始行");

  // 2 个排队：合并行 round 固定 1、doneWhenCount 固定 0 —— tier 2 下不显 R 号
  const two = renderBoardLines(
    projectBoard(
      [
        rec({ id: "q1", status: "queued", task: "排1" }),
        rec({ id: "q2", status: "queued", task: "排2" }),
        rec({ id: "q3", status: "queued", task: "排3" }),
      ],
      OWNER,
    ),
    52,
  );
  assert.match(two[1]!, /3 项等座位\/依赖/, "合并行标题带总数");
});

test("tui-board：lastDone 的 round=0 不改写（?? 只对 nullish）、doneWhen 空、负 workMs 钳 0", () => {
  // round 显式 0：?? 不触发（0 非 nullish）⇒ round 保留 0
  const r0 = projectBoard(
    [rec({ id: "d1", status: "succeeded", task: "完", round: 0, startedAt: 10, finishedAt: 5 })],
    OWNER,
  );
  assert.equal(r0.lastDone?.round, 0, "round=0 非 nullish，?? 不兜底");
  assert.ok(
    !("workMs" in r0.lastDone!) || r0.lastDone!.workMs === 0,
    "finishedAt < startedAt ⇒ Math.max(0,·) 钳 0",
  );
  if ("workMs" in r0.lastDone!) assert.equal(r0.lastDone!.workMs, 0);

  // doneWhen 显式空数组 ⇒ 计 0
  const d0 = projectBoard(
    [rec({ id: "d2", status: "succeeded", task: "完", doneWhen: [], finishedAt: 1 })],
    OWNER,
  );
  assert.equal(d0.lastDone!.doneWhenCount, 0);
});

test("tui-board：failed 行的 && 短路——stopReason 存在但 bucket 非 failed/paused ⇒ statusHint 走 cost", () => {
  // queued + stopReason：statusHint 无（cost 空），queued 行 meta 不显 stopReason
  const lines = renderBoardLines(
    projectBoard([rec({ id: "q1", status: "queued", task: "排队", stopReason: "奇怪" })], OWNER),
    100,
  );
  assert.ok(!lines[1]!.includes("奇怪"), "queued 行不显 stopReason");

  // paused 无 stopReason ⇒ 无 meta
  const paused = renderBoardLines(
    projectBoard([rec({ id: "p1", status: "paused", task: "暂停", startedAt: 1 })], OWNER),
    100,
  );
  assert.match(paused[1]!, /^Ⅱ 已暂停 #p1 · 暂停/, "无 stopReason 无 meta");
});

test("tui-board：running 的 workMs 钳 0（startedAt 晚于 now）与 decision 的 waitMs 钳 0", () => {
  const model = projectBoard(
    [
      rec({ id: "r1", status: "running", task: "未来", startedAt: 9000 }),
      rec({
        id: "d1",
        status: "awaiting_review",
        task: "未来",
        coordinator: COORD,
        startedAt: 9000,
        finishedAt: 9500,
      }),
    ],
    OWNER,
    new Set(),
    () => undefined,
    8000,
  );
  const run = model.rows[1]!;
  assert.equal(run.workMs, 0, "now < startedAt ⇒ 钳 0");
  const dec = model.rows[0]!;
  assert.equal(dec.waitMs, 0, "now < finishedAt ⇒ 钳 0");
});

test("tui-board：tier 0 才显净工作（tier 1 隐瞒但步骤保留）；parts 恒非空时 meta 恒拼", () => {
  const r1 = rec({
    id: "r1",
    status: "running",
    task: "长任务",
    coordinator: COORD,
    round: 1,
    startedAt: 1000,
  });
  const wf = () => ({ done: 1, total: 3, workMs: 60_000 });
  const tier0 = renderBoardLines(projectBoard([r1], OWNER, new Set(), wf, 61_000), 90);
  assert.match(tier0[1]!, /净工作 1m00s/);
  const tier1 = renderBoardLines(projectBoard([r1], OWNER, new Set(), wf, 61_000), 70);
  assert.match(tier1[1]!, /步骤 1\/3/);
  assert.ok(!tier1[1]!.includes("净工作"), "tier 1 不显净工作");
});

test("tui-board：reviewing 行 doneWhenCount 恰 1（> 0 排他边界）", () => {
  const lines = renderBoardLines(
    projectBoard(
      [
        rec({
          id: "v1",
          status: "awaiting_review",
          task: "复核",
          coordinator: COORD,
          doneWhen: ["x"],
        }),
      ],
      OWNER,
      new Set(["v1"]),
    ),
    100,
  );
  assert.match(lines[1]!, /核对 1 条验收/);
});

test("tui-board：lastDone 的 round 缺省 1、doneWhen 缺省 0（?? 兜底 nullish）", () => {
  const d = projectBoard(
    [rec({ id: "d9", status: "succeeded", task: "完", finishedAt: 1 })],
    OWNER,
  );
  assert.equal(d.lastDone!.round, 1, "round 缺失 ⇒ ?? 1");
  assert.equal(d.lastDone!.doneWhenCount, 0, "doneWhen 缺失 ⇒ ?? 0");
});

test("tui-board：doneRecords 排序的 ?? 0 —— finishedAt 显式 0 与缺失同位按 id 序", () => {
  const model = projectBoard(
    [
      rec({ id: "b1", status: "succeeded", task: "乙零", finishedAt: 0 }),
      rec({ id: "a2", status: "succeeded", task: "甲缺" }),
    ],
    OWNER,
  );
  assert.equal(
    model.lastDone?.taskId,
    "a2",
    "?? 0 ⇒ b1.finishedAt=0 与 a2 缺省同位 ⇒ id 序 a2 < b1",
  );

  // 正常 finishedAt 大者在前（?? 未触发）
  const newer = projectBoard(
    [
      rec({ id: "b1", status: "succeeded", task: "旧", finishedAt: 10 }),
      rec({ id: "a2", status: "succeeded", task: "新", finishedAt: 20 }),
    ],
    OWNER,
  );
  assert.equal(newer.lastDone?.taskId, "a2", "finishedAt 20 > 10 ⇒ a2 在前");
});

test("tui-board：byAge 的 ?? 0 同位与 localeCompare 决胜（queued 与 running 混合）", () => {
  const model = projectBoard(
    [
      rec({ id: "z1", status: "queued", task: "缺时间" }),
      rec({ id: "a1", status: "queued", task: "零", startedAt: 0 }),
      rec({ id: "m1", status: "queued", task: "中", startedAt: 0 }),
    ],
    OWNER,
  );
  assert.deepEqual(
    model.rows.map((r) => r.taskId),
    ["a1", "m1", "z1"],
    "同位按 id 字典序",
  );
});

test("tui-board：round 缺省 ?? 1 在 running 行（bucket 上的 wf 判定 round===1）", () => {
  let called = 0;
  const lines = renderBoardLines(
    projectBoard(
      [rec({ id: "r1", status: "running", task: "跑", coordinator: COORD, startedAt: 1000 })],
      OWNER,
      new Set(),
      () => {
        called++;
        return { done: 1, total: 2 };
      },
      2000,
    ),
    100,
  );
  assert.equal(called, 1, "round 缺省 1 ⇒ R1 ⇒ 读 workflow");
  assert.match(lines[1]!, /1\/2/);
});

test("tui-board：doneWhenCount ?? 0 在 decision 行——缺 doneWhen 不显验收段", () => {
  const lines = renderBoardLines(
    projectBoard(
      [
        rec({
          id: "d1",
          status: "awaiting_review",
          task: "待审",
          coordinator: COORD,
          deliverable: "verified",
        }),
      ],
      OWNER,
    ),
    100,
  );
  assert.ok(!lines[1]!.includes("条验收"), "doneWhen 缺失 ⇒ 计 0 ⇒ 不显验收段");
});

test("tui-board：queued[0] 的合并行 taskId/shortId 取第一个排队（tier 0 tail 指向它）", () => {
  const lines = renderBoardLines(
    projectBoard(
      [
        rec({ id: "q9", status: "queued", task: "排9" }),
        rec({ id: "q1", status: "queued", task: "排1" }),
      ],
      OWNER,
    ),
    100,
  );
  // 排序后 q1 在前（同 startedAt 按 id 序）⇒ 合并行 shortId = q1，无表头正文行
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /→ \/dispatch #q1/, "合并行 tail 用排序后第一个排队的短码");
});

test("tui-board：空串任务与含换行的 lastDone/firstLine（?? 兜底的 nullish-only 性质）", () => {
  // last.doneWhen 显式 undefined ⇄ ?? 0；last.round 显式 undefined ⇄ ?? 1
  const d = projectBoard(
    [
      rec({
        id: "d1",
        status: "succeeded",
        task: "第一行\n第二行",
        round: undefined,
        finishedAt: 1,
      }),
    ],
    OWNER,
  );
  assert.equal(d.lastDone!.round, 1);
  assert.equal(d.lastDone!.title, "第一行");
});

test("tui-board：displayWidth 的 codePointAt ?? 0 与 0 值本身（U+0000 计 0）", () => {
  assert.equal(displayWidth("\u0000"), 0, "U+0000 的 cp=0 计 0");
  assert.equal(displayWidth("\u0000abc"), 3, "NUL 不占列");
});

test("tui-board：doneRecords 的 ?? 0 三个分支——一方缺一方有按有值方胜", () => {
  const model = projectBoard(
    [
      rec({ id: "b1", status: "succeeded", task: "有值", finishedAt: 50 }),
      rec({ id: "a2", status: "succeeded", task: "缺值" }),
    ],
    OWNER,
  );
  assert.equal(model.lastDone?.taskId, "b1", "50 - 0 = 50 > 0 ⇒ b1 在前");
});

test("tui-board：byAge 的 ?? 0——一方缺一方有 startedAt，有值方排后", () => {
  const model = projectBoard(
    [
      rec({ id: "b1", status: "running", task: "有值", startedAt: 50 }),
      rec({ id: "a2", status: "running", task: "缺值" }),
    ],
    OWNER,
  );
  assert.deepEqual(
    model.rows.map((r) => r.taskId),
    ["a2", "b1"],
    "0 - 50 < 0 ⇒ 缺值方在前",
  );
});

test("tui-board：decision 行 parts 恒非空时 > 与 >= 等价吗——0 条 parts 的排他边界", () => {
  // decision 行 parts = [deliverable, doneWhen>0?验收, waitMs]；waitMs 恒存在 ⇒ parts 恒 ≥1
  // ⇒ > 0 与 >= 0 在 decision 行等价（恒真）⇒ 幸存。但 reviewing/running 无 waitMs：
  // reviewing 0 条验收 ⇒ parts 空 ⇒ parts.length > 0 假 ⇒ 无 meta（297 行已守）。
  // running 无步骤无净工作（tier 1 且无 wf）⇒ parts 空 ⇒ 无 meta。
  const run = renderBoardLines(
    projectBoard([rec({ id: "r1", status: "running", task: "裸跑", startedAt: 1 })], OWNER),
    70,
  );
  assert.equal(run[1]!, "● 进行中 #r1 · 裸跑", "tier 1 无步骤无净工作 ⇒ 无 meta");
});

test("tui-board：合并行 fixed 字段——taskId/shortId 来自 queued[0]，round=1 与 doneWhenCount=0 是占位值", () => {
  const model = projectBoard(
    [
      rec({ id: "q2", status: "queued", task: "排2", round: 5, doneWhen: ["x"] }),
      rec({ id: "q1", status: "queued", task: "排1", round: 3 }),
    ],
    OWNER,
  );
  // 直接造合并行：模拟 renderBoardLines 内部（排序后 q1 第一）
  const lines = renderBoardLines(model, 100);
  assert.match(lines[1]!, /#q1 · 2 项等座位\/依赖 → \/dispatch #q1/);
  // 合并行的 round/doneWhenCount 固定占位不影响显示（queued 行 meta 为空）
  assert.ok(!lines[1]!.includes("验收"));
});

test("tui-board：doneWhen 显式 undefined 的 lastDone 计 0（?? 的 nullish 分支）", () => {
  const d = projectBoard(
    [{ ...rec({ id: "d1", status: "succeeded", task: "完", finishedAt: 1 }), doneWhen: undefined }],
    OWNER,
  );
  assert.equal(d.lastDone!.doneWhenCount, 0, "显式 undefined ⇒ ?? 0");
});

test("tui-board：doneRecords ?? 0 —— b 缺 a 显式 0，同位按 id 序（a < b）", () => {
  const model = projectBoard(
    [
      rec({ id: "b1", status: "succeeded", task: "乙" }),
      rec({ id: "a1", status: "succeeded", task: "甲", finishedAt: 0 }),
    ],
    OWNER,
  );
  assert.equal(model.lastDone?.taskId, "a1", "0 - 0 = 0 ⇒ id 序 a1 < b1");
});

test("tui-board：byAge ?? 0 —— 缺与显式 0 同位按 id 序（queued 两枚）", () => {
  const model = projectBoard(
    [
      rec({ id: "b1", status: "queued", task: "乙" }),
      rec({ id: "a1", status: "queued", task: "甲", startedAt: 0 }),
    ],
    OWNER,
  );
  assert.deepEqual(
    model.rows.map((r) => r.taskId),
    ["a1", "b1"],
    "0-0=0 ⇒ id 序",
  );
});

test("tui-board：round ?? 1 的 lastDone（显式 undefined 与缺失都兜 1）", () => {
  const model = projectBoard(
    [{ ...rec({ id: "d1", status: "succeeded", task: "完", finishedAt: 1 }), round: undefined }],
    OWNER,
  );
  assert.equal(model.lastDone!.round, 1);
});

test("tui-board：decision 行 parts.length > 0 的边界——parts 为空不可能（waitMs 恒在），running/reviewing 的空 parts 已守", () => {
  // 295 行的 > → >= 幸存：decision 行 waitMs 恒存在 ⇒ parts 恒 ≥ 1 ⇒ > 与 >= 不可区分。
  // 真正可区分的是 rowLine 里 parts 为空的行（reviewing 0 条、running 裸）——已在其它用例守。
  // 这里补 decision 行恒有 waitMs 的实证：无 startedAt/finishedAt ⇒ waitMs=0 ⇒ 仍拼「已等 0s」。
  const lines = renderBoardLines(
    projectBoard(
      [rec({ id: "d1", status: "awaiting_review", task: "裸", coordinator: COORD })],
      OWNER,
    ),
    100,
  );
  assert.match(lines[1]!, /已等 0s/);
});

test("tui-board：合并行占位字段——tier 1 下合并行不显 round 也不显验收", () => {
  const lines = renderBoardLines(
    projectBoard(
      [
        rec({ id: "q2", status: "queued", task: "排2", round: 5, doneWhen: ["x"] }),
        rec({ id: "q1", status: "queued", task: "排1", round: 3, doneWhen: ["y"] }),
      ],
      OWNER,
    ),
    70,
  );
  assert.match(lines[1]!, /· 排队 #q1 · 2 项等座位\/依赖/, "tier 1 无 tail");
  assert.ok(!lines[1]!.includes("R"), "合并行 round 占位 1 不显 R 号");
  assert.ok(!lines[1]!.includes("验收"), "doneWhenCount 占位 0 不显验收");
});

test("tui-board：合并行占位字段的消费路径——taskId 不进渲染但必须与 queued[0] 一致（防以后接线时取错）", () => {
  // 340/343/345 的占位字段当前渲染不消费（合并行 title 固定、tail 用 shortId），
  // 但 rowLine 的 tier 2 分支用 title，tier 0/1 用 shortId。占位字段是结构契约。
  // 这里锁 shortId 与 tail 的绑定：变异 shortId（341 行不在幸存清单 ⇒ 已被杀）。
  // taskId（340）变异 0→1 不可能（taskId 是字符串）——幸存的 0->1 是 345 doneWhenCount。
  // 合并行 doneWhenCount=0 ⇒ 若变异为 1，queued 行的 meta 分支（297 reviewing / 292 decision）
  // 不消费 queued 的 doneWhenCount ⇒ 等价。锁结构与显示分离的契约：
  const model = projectBoard(
    [
      rec({ id: "q2", status: "queued", task: "排2", doneWhen: ["a", "b"] }),
      rec({ id: "q1", status: "queued", task: "排1" }),
    ],
    OWNER,
  );
  const lines = renderBoardLines(model, 100);
  assert.ok(!lines[1]!.includes("验收"), "queued 行（含合并行）永不显验收段");
  assert.match(lines[1]!, /#q1/);
});

test("tui-board：rowLine 295 行 parts.length > 0 的排他边界经 reviewing 行验证", () => {
  // 295 行是 decision 分支的 if (parts.length > 0) —— decision 的 parts 恒含 waitMs
  // ⇒ > 0 与 >= 0 等价。但变异若让空 parts 也拼 " · "，decision 不可能空 ⇒ 幸存。
  // 本条直接断言 decision 行恒有 meta 分隔：
  const lines = renderBoardLines(
    projectBoard(
      [rec({ id: "d1", status: "awaiting_review", task: "x", coordinator: COORD })],
      OWNER,
    ),
    100,
  );
  assert.match(lines[1]!, /#d1 · 已等 0s · x/);
});

test("tui-board：协调者时间线按 dependsOn 链式串联（父→子、WorkflowSummary 步骤与待审/暂停状态）", () => {
  const records = [
    rec({
      id: "aaaaaaaa-0001",
      status: "running",
      task: "根任务",
      coordinator: COORD,
      round: 1,
      startedAt: 10,
    }),
    rec({
      id: "bbbbbbbb-0002",
      status: "awaiting_review",
      task: "待审任务",
      coordinator: COORD,
      dependsOn: ["aaaaaaaa-0001"],
      startedAt: 20,
    }),
    rec({
      id: "cccccccc-0003",
      status: "paused",
      task: "暂停任务",
      coordinator: COORD,
      dependsOn: ["bbbbbbbb-0002"],
      startedAt: 30,
    }),
    rec({ id: "dddddddd-0004", status: "queued", task: "等依赖", dependsOn: ["cccccccc-0003"] }),
  ];
  const model = projectBoard(
    records,
    OWNER,
    new Set(),
    (r) => (r.id === "aaaaaaaa-0001" ? { done: 1, total: 3, workMs: 5000 } : { done: 2, total: 4 }),
    10_000,
  );
  const timeline = model.timeline;
  assert.ok(timeline, "有 dependsOn 时产出时间线");
  assert.deepEqual(
    timeline.map((n) => n.taskId),
    ["aaaaaaaa-0001", "bbbbbbbb-0002", "cccccccc-0003", "dddddddd-0004"],
  );
  assert.deepEqual(
    timeline.map((n) => n.depth),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    timeline.map((n) => n.status),
    ["running", "awaiting_review", "paused", "queued"],
  );
  assert.deepEqual(timeline[0]!.steps, { done: 1, total: 3 });
  assert.deepEqual(timeline[1]!.steps, { done: 2, total: 4 }, "待审节点也带 workflow 进度");
  assert.deepEqual(timeline[1]!.parents, ["aaaaaaaa-0001"]);
  const lines = renderBoardLines(model, 120);
  assert.match(lines[1]!, /^● 进行中 #aaaaaaaa · 步骤 1\/3 · 根任务$/, "根节点无缩进无父引用");
  assert.match(lines[2]!, /^  ↳ ◇ 待你拍板 #bbbbbbbb · 步骤 2\/4 · 待审任务 ← #aaaaaaaa$/);
  assert.match(lines[3]!, /^    ↳ Ⅱ 已暂停 #cccccccc · 步骤 2\/4 · 暂停任务 ← #bbbbbbbb$/);
  assert.match(lines[4]!, /^      ↳ · 排队 #dddddddd · 等依赖 ← #cccccccc$/);
  for (const line of lines) assert.ok(displayWidth(line) <= 120, `超宽：${line}`);
});

test("tui-board：时间线多父多子与无依赖时保持原看板投影", () => {
  const multi = projectBoard(
    [
      rec({ id: "aaaaaaaa-0001", status: "running", task: "甲", startedAt: 1 }),
      rec({ id: "bbbbbbbb-0002", status: "running", task: "乙", startedAt: 2 }),
      rec({
        id: "cccccccc-0003",
        status: "queued",
        task: "丙",
        dependsOn: ["aaaaaaaa-0001", "bbbbbbbb-0002"],
      }),
      rec({ id: "dddddddd-0004", status: "queued", task: "丁", dependsOn: ["aaaaaaaa-0001"] }),
      rec({
        id: "eeeeeeee-0005",
        status: "queued",
        task: "戊",
        dependsOn: ["aaaaaaaa-0001", "bbbbbbbb-0002"],
      }),
    ],
    OWNER,
  );
  const timeline = multi.timeline!;
  assert.deepEqual(
    timeline.map((n) => n.taskId),
    ["aaaaaaaa-0001", "bbbbbbbb-0002", "cccccccc-0003", "dddddddd-0004", "eeeeeeee-0005"],
    "父先于子，根按 startedAt 排",
  );
  assert.deepEqual(timeline[2]!.parents, ["aaaaaaaa-0001", "bbbbbbbb-0002"], "多父全部保留");
  assert.equal(timeline[2]!.depth, 1);
  assert.deepEqual(timeline[3]!.parents, ["aaaaaaaa-0001"]);
  assert.equal(timeline[3]!.depth, 1);
  assert.equal(timeline[0]!.depth, 0);
  const lines = renderBoardLines(multi, 120);
  assert.ok(
    lines.some((l) => l.includes("← #aaaaaaaa,#bbbbbbbb")),
    "多父以逗号串出",
  );
  assert.ok(lines.some((l) => l.includes("← #aaaaaaaa") && !l.includes("#bbbbbbbb")));

  // 无依赖（含显式空数组）：不产出 timeline，渲染与旧看板一致
  const plain = projectBoard(
    [
      rec({ id: "p1", status: "running", task: "裸跑", startedAt: 1 }),
      rec({ id: "p2", status: "queued", task: "空依赖", dependsOn: [] }),
    ],
    OWNER,
  );
  assert.equal(plain.timeline, undefined);
  assert.equal("timeline" in plain, false);
  const plainLines = renderBoardLines(plain, 100);
  assert.ok(plainLines.every((l) => !l.includes("↳")));
  assert.match(plainLines[1]!, /^● 进行中 #p1 · .*裸跑 → \/dispatch #p1$/);
});

test("tui-board：时间线未知依赖/断链/自依赖与循环依赖安全降级", () => {
  const foreign = rec({ id: "foreign-0001", status: "running", task: "别家", startedAt: 1 });
  const records = [
    rec({
      id: "aaaaaaaa-0001",
      status: "running",
      task: "环甲",
      dependsOn: ["bbbbbbbb-0002"],
      startedAt: 10,
    }),
    rec({
      id: "bbbbbbbb-0002",
      status: "paused",
      task: "环乙",
      dependsOn: ["aaaaaaaa-0001"],
      startedAt: 20,
    }),
    rec({
      id: "cccccccc-0003",
      status: "running",
      task: "断链",
      dependsOn: ["ghost-dep-0001"],
      startedAt: 30,
    }),
    rec({
      id: "dddddddd-0004",
      status: "running",
      task: "自依赖",
      dependsOn: ["dddddddd-0004"],
      startedAt: 40,
    }),
    rec({
      id: "eeeeeeee-0005",
      status: "queued",
      task: "跨会话依赖",
      dependsOn: ["foreign-0001"],
      startedAt: 50,
    }),
    { ...foreign, ownerPid: 9999 },
  ];
  const model = projectBoard(records, OWNER);
  const timeline = model.timeline!;
  assert.deepEqual(
    timeline.map((n) => n.taskId).sort(),
    ["aaaaaaaa-0001", "bbbbbbbb-0002", "cccccccc-0003", "dddddddd-0004", "eeeeeeee-0005"],
    "循环/断链节点不丢也不重复，别家会话节点不混入",
  );
  const byId = new Map(timeline.map((n) => [n.taskId, n]));
  assert.equal(byId.get("aaaaaaaa-0001")!.cycle, true);
  assert.equal(byId.get("bbbbbbbb-0002")!.cycle, true);
  assert.equal(byId.get("dddddddd-0004")!.cycle, true, "自依赖算环");
  assert.equal(byId.get("cccccccc-0003")!.cycle, false);
  assert.deepEqual(byId.get("cccccccc-0003")!.missingDeps, ["ghost-dep-0001"]);
  assert.deepEqual(
    byId.get("eeeeeeee-0005")!.missingDeps,
    ["foreign-0001"],
    "别家会话的 id 视为断链",
  );
  for (const node of timeline) assert.ok(Number.isFinite(node.depth) && node.depth >= 0);
  const lines = renderBoardLines(model, 120);
  assert.ok(lines.length <= 9, "时间线仍守 ≤9 行");
  assert.ok(
    lines.some((l) => l.includes("依赖未知 #ghost-de")),
    "未知依赖显式标出",
  );
  assert.ok(
    lines.some((l) => l.includes("↻循环")),
    "环节点带循环标记",
  );
});
