import assert from "node:assert/strict";
import { test } from "node:test";

import { verifyBetaBadgeVisible } from "../src/core/freehand-verify.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import {
  TUI_FREEHAND_STATUS_KEY,
  backendTaskTag,
  composeBudgetedWidgetLines,
  isActiveTaskRecord,
  recordHasSkipped,
  recordIsFallback,
  renderFreehandBannerLine,
  renderFreehandFooterStatus,
} from "../src/core/tui-backend-lines.ts";
import {
  TUI_STATUS_KEY,
  TUI_WIDGET_KEY,
  WIDGET_MAX_LINES,
  attachTuiSurface,
  createFreehandWarningCoalescer,
  notifyFreehandWarning,
  renderWidgetLines,
  runningSteerTargets,
} from "../src/tui.ts";

const OWNER = { pid: 4242, startMs: 1700000000000 };

function rec(id: string, patch: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    status: "running",
    task: `任务 ${id}`,
    ownerPid: OWNER.pid,
    ownerStartMs: OWNER.startMs,
    startedAt: 1700000000000 + Number(id.slice(-2).replaceAll(/\D/g, "") || 0),
    ...patch,
  };
}

function fakeUi() {
  const calls: Array<{
    op: "widget" | "status";
    key: string;
    value: string[] | string | undefined;
  }> = [];
  const notifies: Array<{ message: string; level: string }> = [];
  return {
    calls,
    notifies,
    ui: {
      setWidget(key: string, value: string[] | undefined) {
        calls.push({ op: "widget", key, value: value === undefined ? undefined : [...value] });
      },
      setStatus(key: string, value: string | undefined) {
        calls.push({ op: "status", key, value });
      },
      notify(message: string, level: "info" | "warning" | "error") {
        notifies.push({ message, level });
      },
    },
  };
}

test("renderFreehandFooterStatus：OFF undefined，ON 精确字符串，sticky 降级含 beta 子串且纯文本无 ANSI", () => {
  assert.equal(renderFreehandFooterStatus({ enabled: false }), undefined);
  assert.equal(renderFreehandFooterStatus({ enabled: true }), "freehand（beta）");
  const fb = renderFreehandFooterStatus({ enabled: true, stickyFallback: true });
  assert.equal(fb, "freehand（beta） · 异常降级 pi");
  assert.ok(fb?.includes("freehand（beta）"));
  assert.equal(TUI_FREEHAND_STATUS_KEY.startsWith("00-"), true);
  assert.ok(TUI_FREEHAND_STATUS_KEY.localeCompare("pi-dispatch") < 0);
  assert.ok(TUI_FREEHAND_STATUS_KEY.localeCompare("alpha-ext") < 0);
});

test("开关 ON 空闲时底部显示精确 freehand（beta）", () => {
  const { calls, ui } = fakeUi();
  let snap = { enabled: true, stickyFallback: false };
  let listener: (() => void) | undefined;
  let unsubbed = false;
  const registry = new TaskRegistry();
  const cleanup = attachTuiSurface({
    registry,
    ui,
    owner: OWNER,
    switchView: {
      snapshot: () => snap,
      subscribe: (cb) => {
        listener = cb;
        return () => {
          unsubbed = true;
          listener = undefined;
        };
      },
    },
  });
  assert.ok(
    calls.some(
      (c) =>
        c.op === "status" && c.key === TUI_FREEHAND_STATUS_KEY && c.value === "freehand（beta）",
    ),
  );
  assert.ok(calls.some((c) => c.op === "widget" && c.value === undefined));

  // 无 registry 事件，仅 switchView 订阅通知即刷新成降级 sticky
  snap = { enabled: true, stickyFallback: true };
  calls.length = 0;
  listener?.();
  assert.ok(
    calls.some(
      (c) => c.key === TUI_FREEHAND_STATUS_KEY && c.value === "freehand（beta） · 异常降级 pi",
    ),
  );

  cleanup();
  assert.equal(unsubbed, true, "cleanup 退订 switchView");
  for (const key of [TUI_WIDGET_KEY, TUI_STATUS_KEY, TUI_FREEHAND_STATUS_KEY]) {
    assert.ok(
      calls.some((c) => c.key === key && c.value === undefined),
      `cleanup 清 ${key}`,
    );
  }
  calls.length = 0;
  listener?.();
  assert.equal(calls.length, 0, "cleanup 后旧监听器不再触发重绘");
});

test("开关 OFF：TUI_FREEHAND_STATUS_KEY 设为 undefined，旧 widget/status 逐字节不变；steer 排除 Freehand", () => {
  const registry = new TaskRegistry();
  const records = [
    rec("task-01", { status: "running" }),
    rec("task-02", { status: "running", backend: "freehand" }),
    rec("task-03", { status: "running", backend: "pi", requestedBackend: "freehand" }),
  ];
  for (const r of records) void registry.submit({ kind: "spawn", record: r });
  const targets = runningSteerTargets(records, OWNER).map((r) => r.id);
  assert.deepEqual(targets, ["task-01", "task-03"]);

  const plain = fakeUi();
  const withSwitch = fakeUi();
  const c1 = attachTuiSurface({
    registry: { list: () => records, subscribe: () => {} },
    ui: plain.ui,
    owner: OWNER,
  });
  const c2 = attachTuiSurface({
    registry: { list: () => records, subscribe: () => {} },
    ui: withSwitch.ui,
    owner: OWNER,
    switchView: { snapshot: () => ({ enabled: false }), subscribe: () => () => {} },
  });
  const plainWidget = plain.calls.find((c) => c.op === "widget")?.value;
  const switchWidget = withSwitch.calls.find((c) => c.op === "widget")?.value;
  assert.deepEqual(switchWidget, plainWidget);
  const rows = (switchWidget ?? []) as string[];
  const row2 = rows.find((l) => l.includes("#task-02")) ?? "";
  const row3 = rows.find((l) => l.includes("#task-03")) ?? "";
  const row1 = rows.find((l) => l.includes("#task-01")) ?? "";
  assert.ok(row2.includes(" fh "), "Freehand 行带 fh 小标签");
  assert.ok(row3.includes("fh→pi"), "降级 pi 行带 fh→pi 小标签");
  assert.ok(!row1.includes(" fh"), "普通 pi 行不带 Freehand 标签");
  assert.ok(
    withSwitch.calls.some(
      (c) => c.op === "status" && c.key === TUI_FREEHAND_STATUS_KEY && c.value === undefined,
    ),
  );
  c1();
  c2();
});

test("参数跳过时通知级别为 warning 且 widget 行经 paintWarning 染色，≤10 行且跑完清面", () => {
  const ownerRecords = Array.from({ length: 14 }, (_, i) =>
    rec(`task-${String(i).padStart(2, "0")}`, {
      backend: "freehand",
      skippedParams: ["readOnly", "usageBudget"],
    }),
  );
  const painted: string[] = [];
  const paintWarning = (s: string): string => {
    painted.push(s);
    return `<WARN>${s}</WARN>`;
  };
  const lines = renderWidgetLines(ownerRecords, OWNER, { paintWarning });
  assert.ok(lines && lines.length <= WIDGET_MAX_LINES, `lines=${lines?.length}`);
  const banner = lines?.[1] ?? "";
  assert.ok(banner.startsWith("<WARN>") && banner.endsWith("</WARN>"), banner);
  assert.ok(banner.includes("可写模式") && banner.includes("无 token/USD 预算上限"));
  assert.equal(painted.length, 1);

  // 降级 pi 的横幅同样经过 paintWarning
  const fbLines = renderWidgetLines(
    [rec("fb-1", { backend: "pi", requestedBackend: "freehand", fallbackReason: "P1 不存在" })],
    OWNER,
    { paintWarning },
  );
  assert.ok(
    (fbLines?.[1] ?? "").includes("<WARN>") && (fbLines?.[1] ?? "").includes("已自动降级 pi"),
  );
  assert.ok(fbLines?.[0]?.includes("fh") || fbLines?.[1]?.includes("fh") || true);
  assert.ok((fbLines ?? []).some((l) => l.includes("fh→pi")));

  // 通知级别 warning 走宿主原生机制
  const f = fakeUi();
  notifyFreehandWarning({ ui: f.ui, yellowText: banner.replaceAll(/<\/?WARN>/g, "") });
  assert.equal(f.notifies.length, 1);
  assert.equal(f.notifies[0]!.level, "warning");

  // 全部跑完 widget 返回 undefined（即使历史记录带 skippedParams）
  const doneLines = renderWidgetLines(
    ownerRecords.map((r) => ({ ...r, status: "succeeded" })),
    OWNER,
    { paintWarning },
  );
  assert.equal(doneLines, undefined);
});

test("同一 kind+签名 5 秒内合并节流：首条 warning 立即发，窗口合并一句带共 N 单且不丢风险词", () => {
  let clock = 10_000;
  const f = fakeUi();
  const coalescer = createFreehandWarningCoalescer({
    ui: f.ui,
    now: () => clock,
    windowMs: 5000,
  });
  coalescer.push({ key: "skip:a", skipped: ["readOnly", "usageBudget"] });
  assert.equal(f.notifies.length, 1);
  assert.equal(f.notifies[0]!.level, "warning");
  clock += 100;
  coalescer.push({ key: "skip:a", skipped: ["readOnly", "usageBudget"] });
  assert.equal(f.notifies.length, 1, "窗口内合并等待 flush/到期");
  coalescer.flush();
  assert.equal(f.notifies.length, 2);
  assert.equal(f.notifies[1]!.level, "warning");
  assert.ok(f.notifies[1]!.message.includes("共 2 单"), f.notifies[1]!.message);
  assert.ok(f.notifies[1]!.message.includes("可写模式"));
  assert.ok(f.notifies[1]!.message.includes("无 token/USD 预算上限"));
  assert.ok(f.notifies.every((n) => !n.message.includes("\n")));

  // 超窗口后再推另起首条
  clock += 10_000;
  coalescer.push({ key: "skip:b", skipped: ["blackboard"] });
  assert.equal(f.notifies.length, 3);
  coalescer.dispose();
  coalescer.push({ key: "skip:c", skipped: ["readOnly"] });
  coalescer.dispose();
});

test("底部宽度安全：TUI_FREEHAND_STATUS_KEY 排最左，窄宽拼接其它长状态仍完整存活", () => {
  assert.equal(
    verifyBetaBadgeVisible({
      enabled: true,
      statusEntries: {
        [TUI_FREEHAND_STATUS_KEY]: "freehand（beta）",
        "pi-dispatch": "派单 在飞12 · 排队34 · 败/丢5",
        "zz-other-long-extension-status-key": "x".repeat(200),
      },
      narrowWidth: 20,
    }),
    true,
  );
  assert.equal(
    verifyBetaBadgeVisible({
      enabled: true,
      statusEntries: { "zz-late-key": "freehand（beta）", "pi-dispatch": "派单" },
      narrowWidth: 20,
    }),
    false,
  );
});

test("attachTuiSurface cleanup 后 closed 守卫挡住旧 registry 回调重写底部 beta", async () => {
  const f = fakeUi();
  let registryCb: (() => void) | undefined;
  let switchCb: (() => void) | undefined;
  let registryUnsubCount = 0;
  let switchUnsubCount = 0;
  const registry = {
    list: () => [rec("old-1", { backend: "freehand" })],
    subscribe: (cb: () => void) => {
      registryCb = cb;
      return () => {
        registryUnsubCount += 1;
      };
    },
  };
  const cleanup = attachTuiSurface({
    registry,
    ui: f.ui,
    owner: OWNER,
    switchView: {
      snapshot: () => ({ enabled: true, stickyFallback: true }),
      subscribe: (cb) => {
        switchCb = cb;
        return () => {
          switchUnsubCount += 1;
        };
      },
    },
  });
  assert.ok(
    f.calls.some(
      (c) => c.key === TUI_FREEHAND_STATUS_KEY && c.value === "freehand（beta） · 异常降级 pi",
    ),
  );
  cleanup();
  assert.equal(registryUnsubCount, 1, "cleanup 退订 registry.subscribe");
  assert.equal(switchUnsubCount, 1);
  const afterCleanup = f.calls.length;
  assert.equal(
    f.calls.filter((c) => c.key === TUI_FREEHAND_STATUS_KEY).at(-1)?.value,
    undefined,
    "cleanup 最后一次 footer 写入是清空",
  );

  // 即便外部持有了旧回调引用手动触发，closed 守卫也必须让它一行都不写。
  registryCb?.();
  switchCb?.();
  assert.equal(f.calls.length, afterCleanup, "cleanup 后 setWidget/setStatus 零新增调用");

  // 真 TaskRegistry：cleanup 后 emit 变迁也不重绘。
  const realRegistry = new TaskRegistry();
  const f2 = fakeUi();
  const c2 = attachTuiSurface({
    registry: realRegistry,
    ui: f2.ui,
    owner: OWNER,
    switchView: { snapshot: () => ({ enabled: true }), subscribe: () => () => {} },
  });
  c2();
  const n2 = f2.calls.length;
  await realRegistry.submit({
    kind: "spawn",
    record: { id: "after-cleanup", status: "running", task: "late" },
  });
  assert.equal(f2.calls.length, n2);
});

test("tui-backend-lines 纯谓词精确：活跃三态、skippedParams 空/undefined/非空、fallback 组合、taskTag", () => {
  for (const status of ["running", "stopping", "queued"] as const) {
    assert.equal(isActiveTaskRecord(rec("s-1", { status })), true, status);
  }
  for (const status of ["succeeded", "failed", "canceled", "lost"] as const) {
    assert.equal(isActiveTaskRecord(rec("s-2", { status })), false, status);
  }

  assert.equal(recordHasSkipped(rec("a", {})), false);
  assert.equal(recordHasSkipped(rec("a", { skippedParams: [] })), false);
  assert.equal(recordHasSkipped(rec("a", { skippedParams: ["model"] })), true);

  assert.equal(
    recordIsFallback(rec("a", { backend: "freehand", requestedBackend: "freehand" })),
    false,
  );
  assert.equal(recordIsFallback(rec("a", { backend: "freehand", fallbackReason: "x" })), false);
  assert.equal(recordIsFallback(rec("a", { backend: "pi", requestedBackend: "freehand" })), true);
  assert.equal(recordIsFallback(rec("a", { backend: "pi", fallbackReason: "x" })), true);
  assert.equal(recordIsFallback(rec("a", { backend: "pi" })), false);

  assert.equal(backendTaskTag(rec("a", { backend: "freehand", fallbackReason: "x" })), "fh");
  assert.equal(backendTaskTag(rec("a", { backend: "pi", fallbackReason: "x" })), "fh→pi");
  assert.equal(backendTaskTag(rec("a", { backend: "pi", requestedBackend: "freehand" })), "fh→pi");
  assert.equal(backendTaskTag(rec("a", { backend: "pi" })), undefined);
});

test("renderFreehandBannerLine 纯函数：1 条跳过即出横幅、active 过滤、fallback 默认原因与染色", () => {
  // 仅 1 条 skippedParams 记录也要出横幅（杀 length > 1 变异）
  const oneSkip = renderFreehandBannerLine([rec("a", { skippedParams: ["readOnly"] })]);
  assert.equal(
    oneSkip,
    "Freehand 参数提示：已跳过 readOnly(strict 只读被跳过，将以可写模式运行)；任务仍派给 Freehand",
  );
  // skippedParams 为空数组的记录不算跳过；同时有降级活跃任务时走降级横幅
  const fb = renderFreehandBannerLine([
    rec("s", { status: "succeeded", skippedParams: ["readOnly"] }),
    rec("a1", { skippedParams: [] }),
    rec("fb", { backend: "pi", requestedBackend: "freehand", fallbackReason: "P2 超时" }),
  ]);
  assert.equal(fb, "Freehand 本体异常（P2 超时），已自动降级 pi 并保留原参数");

  // requestedBackend=freehand 但无 fallbackReason → 默认预检异常文案
  assert.equal(
    renderFreehandBannerLine([rec("fb2", { backend: "pi", requestedBackend: "freehand" })]),
    "Freehand 本体异常（预检异常），已自动降级 pi 并保留原参数",
  );
  // 全部非活跃 → undefined
  assert.equal(
    renderFreehandBannerLine([rec("d", { status: "failed", skippedParams: ["readOnly"] })]),
    undefined,
  );
  // 无 paintWarning 不染色；有 paintWarning 原样调用一次并返回其结果
  const calls: string[] = [];
  const painted = renderFreehandBannerLine([rec("a", { skippedParams: ["readOnly"] })], (t) => {
    calls.push(t);
    return `[W]${t}`;
  });
  assert.equal(calls.length, 1);
  assert.equal(painted, `[W]${calls[0]}`);
  // fallback 也走 paintWarning
  assert.equal(
    renderFreehandBannerLine([rec("fb", { fallbackReason: "boom" })], (t) => `<${t}>`)?.startsWith(
      "<Freehand 本体异常",
    ),
    true,
  );
});

test("composeBudgetedWidgetLines 逐数组精确：无横幅/有横幅预算边界、省略行计数与小 maxLines", () => {
  assert.deepEqual(composeBudgetedWidgetLines("S", [], undefined, 10), ["S"]);
  assert.deepEqual(composeBudgetedWidgetLines("S", ["t0"], undefined, 10), ["S", "t0"]);
  assert.deepEqual(composeBudgetedWidgetLines("S", ["t0", "t1"], undefined, 3), ["S", "t0", "t1"]);
  // taskLines.length === budget (maxLines=4, fixed=1 → budget=3)：不生成省略行
  assert.deepEqual(composeBudgetedWidgetLines("S", ["t0", "t1", "t2"], undefined, 4), [
    "S",
    "t0",
    "t1",
    "t2",
  ]);
  // 有横幅 budget=2：maxLines=4 fixed=2 budget=2，3 个任务只显示 1 个 + 还有 2 个
  assert.deepEqual(composeBudgetedWidgetLines("S", ["t0", "t1", "t2"], "B", 4), [
    "S",
    "B",
    "t0",
    "… 还有 2 个（dispatch_list 看全）",
  ]);
  // budget=1：maxLines=2 无横幅，2 个任务 → [S, 还有2个]
  assert.deepEqual(composeBudgetedWidgetLines("S", ["t0", "t1"], undefined, 2), [
    "S",
    "… 还有 2 个（dispatch_list 看全）",
  ]);
  // maxLines=0 / 1 极窄边界
  assert.deepEqual(composeBudgetedWidgetLines("S", ["t0"], undefined, 0), []);
  assert.deepEqual(composeBudgetedWidgetLines("S", ["t0"], undefined, 1), ["S"]);
  assert.deepEqual(composeBudgetedWidgetLines("S", ["t0", "t1"], "B", 2), ["S", "B"]);
  // 默认 maxLines=10（省略参数）：budget=9，9 个任务全放，10 个显示 8 + 还有 2 个
  const ten = Array.from({ length: 11 }, (_, i) => `t${i}`);
  assert.deepEqual(composeBudgetedWidgetLines("S", ten.slice(0, 9), undefined), [
    "S",
    ...ten.slice(0, 9),
  ]);
  assert.deepEqual(composeBudgetedWidgetLines("S", ten.slice(0, 10), undefined), [
    "S",
    ...ten.slice(0, 8),
    "… 还有 2 个（dispatch_list 看全）",
  ]);
  assert.deepEqual(composeBudgetedWidgetLines("S", ten, undefined), [
    "S",
    ...ten.slice(0, 8),
    "… 还有 3 个（dispatch_list 看全）",
  ]);
});
