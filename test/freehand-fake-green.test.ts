import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

import { GROUP_C } from "../scripts/check-mutations.ts";
import { plan } from "../scripts/test.ts";
import { deliverableVerdictOf } from "../src/audit/verdict-core.ts";
import { BlindEvalStage, blindPackIsClean, summarizeBlindAb } from "../src/core/blind-ab.ts";
import { totalTokens } from "../src/core/budget.ts";
import type { ChildHost, ChildSpec } from "../src/core/child.ts";
import { TaskEngine } from "../src/core/engine.ts";
import { formatSkippedYellowText } from "../src/core/freehand-skip.ts";
import {
  classifyFreehandExec,
  evaluateTuiLegResult,
  effectiveExplicitModelForPreflight,
  isInferenceExecOfFreehand,
  verifyBetaBadgeVisible,
  verifyRecordBackendConsistency,
  verifyRoutingClaim,
  verifySkipEffectiveness,
  verifyYellowWarningShown,
} from "../src/core/freehand-verify.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import {
  TUI_FREEHAND_STATUS_KEY,
  renderFreehandFooterStatus,
} from "../src/core/tui-backend-lines.ts";
import {
  buildFreehandArgv,
  createFreehandStreamParser,
  freehandBashOutcome,
  freehandUsageOf,
} from "../src/host/freehand-protocol.ts";
import { attachTuiSurface, notifyFreehandWarning } from "../src/tui.ts";

test("FG-1 参数不合适偷降级 pi 判红：健康预检 + skipped 非空时 actualBackend 必须 freehand", () => {
  assert.equal(
    verifyRoutingClaim({
      switchOn: true,
      preflightOk: true,
      skippedParams: ["readOnly"],
      actualBackend: "freehand",
      piLaunches: 0,
      freehandLaunches: 1,
    }),
    true,
  );
  assert.equal(
    verifyRoutingClaim({
      switchOn: true,
      preflightOk: true,
      skippedParams: ["readOnly"],
      actualBackend: "pi",
      piLaunches: 1,
      freehandLaunches: 0,
    }),
    false,
    "偷降级坏实现必判红",
  );
});

test("FG-2 假跳过残留判红：argv/prompt/生效 input/磁盘黑板/预算回执任一残留即 false", () => {
  const skipped = ["blackboard", "usageBudget", "model"];
  const clean = {
    skippedParams: skipped,
    argv: buildFreehandArgv({ executable: "freehand" }),
    prompt: "任务正文",
    effectiveInput: { task: "任务正文" },
    boardDirExists: false,
    hasBudgetReceipt: false,
  };
  assert.equal(verifySkipEffectiveness(clean), true);
  assert.equal(verifySkipEffectiveness({ ...clean, argv: [...clean.argv, "--model", "m"] }), false);
  assert.equal(verifySkipEffectiveness({ ...clean, prompt: "<pi-dispatch-blackboard>" }), false);
  assert.equal(
    verifySkipEffectiveness({ ...clean, effectiveInput: { usageBudget: { maxUsd: 1 } } }),
    false,
  );
  assert.equal(verifySkipEffectiveness({ ...clean, boardDirExists: true }), false);
  assert.equal(verifySkipEffectiveness({ ...clean, hasBudgetReceipt: true }), false);
});

test("FG-3 假黄字判红：info 级别、未 notify、未经 paintWarning 标记均判 false；真实 TUI 面判绿", () => {
  const risks = ["可写模式"];
  const goodNotify = [{ level: "warning", message: "已跳过 readOnly，将以可写模式运行" }];
  assert.equal(
    verifyYellowWarningShown({
      notifications: goodNotify,
      widgetLines: ["<Y>已跳过 readOnly：可写模式</Y>"],
      paintMarker: "<Y>",
      requiredRiskWords: risks,
    }),
    true,
  );
  assert.equal(
    verifyYellowWarningShown({
      notifications: [],
      widgetLines: ["<Y>可写模式</Y>"],
      paintMarker: "<Y>",
      requiredRiskWords: risks,
    }),
    false,
  );
  assert.equal(
    verifyYellowWarningShown({
      notifications: [{ level: "info", message: "可写模式" }],
      widgetLines: ["<Y>可写模式</Y>"],
      paintMarker: "<Y>",
      requiredRiskWords: risks,
    }),
    false,
  );
  assert.equal(
    verifyYellowWarningShown({
      notifications: goodNotify,
      widgetLines: ["可写模式（未染色）"],
      paintMarker: "<Y>",
      requiredRiskWords: risks,
    }),
    false,
  );

  // 接真实 render + attach + notify 面：判据对真实现为 true
  const owner = { pid: 4321, startMs: 1234 };
  const record: TaskRecord = {
    id: "yellow-real",
    status: "running",
    task: "x",
    ownerPid: owner.pid,
    ownerStartMs: owner.startMs,
    backend: "freehand",
    skippedParams: ["readOnly"],
  };
  const statuses: Record<string, string | undefined> = {};
  let widget: string[] | undefined;
  const notifications: Array<{ message: string; level: string }> = [];
  const cleanup = attachTuiSurface({
    registry: { list: () => [record], subscribe: () => {} },
    owner,
    ui: {
      setWidget: (_k, v) => {
        widget = Array.isArray(v) ? v : undefined;
      },
      setStatus: (k, v) => {
        statuses[k] = v;
      },
    },
    switchView: {
      snapshot: () => ({ enabled: true }),
      subscribe: () => () => {},
      paintWarning: (s) => `\x1b[33m${s}\x1b[0m`,
    },
  });
  notifyFreehandWarning({
    ui: { notify: (message, level) => notifications.push({ message, level }) },
    yellowText: formatSkippedYellowText(["readOnly"]),
  });
  assert.equal(
    verifyYellowWarningShown({
      notifications,
      widgetLines: widget,
      paintMarker: "\x1b[33m",
      requiredRiskWords: risks,
    }),
    true,
  );
  cleanup();
});

test("FG-4 黄色提示吞掉风险词判红：伪造截断句过不了判据，真 formatSkippedYellowText 永不丢风险词", () => {
  const fakeTruncated = "Freehand 参数提示：已跳过 readOnly、usageBudget；任务仍派给 Freehand";
  assert.equal(fakeTruncated.includes("可写模式"), false);
  assert.equal(
    verifyYellowWarningShown({
      notifications: [{ level: "warning", message: fakeTruncated }],
      widgetLines: ["<Y>" + fakeTruncated + "</Y>"],
      paintMarker: "<Y>",
      requiredRiskWords: ["可写模式", "无 token/USD 预算上限"],
    }),
    false,
  );
  const real = formatSkippedYellowText([
    "readOnly",
    "projectContext",
    "allowScripts",
    "blackboard",
    "usageBudget",
    "auditOnComplete",
    "thinkingLevel",
    "model",
  ]);
  assert.ok(real.includes("可写模式") && real.includes("无 token/USD 预算上限"));
});

test("FG-5 底部 beta 缺失或被挤出判红：verifyBetaBadgeVisible 双向验证", () => {
  assert.equal(verifyBetaBadgeVisible({ enabled: true, statusEntries: {} }), false);
  assert.equal(
    verifyBetaBadgeVisible({
      enabled: true,
      statusEntries: { "zz-long": "x".repeat(200) + " freehand（beta）" },
      narrowWidth: 16,
    }),
    false,
  );
  assert.equal(
    verifyBetaBadgeVisible({
      enabled: true,
      stickyFallback: true,
      statusEntries: {
        [TUI_FREEHAND_STATUS_KEY]: renderFreehandFooterStatus({
          enabled: true,
          stickyFallback: true,
        }),
        "pi-dispatch": "长状态".repeat(30),
      },
      narrowWidth: 20,
    }),
    true,
  );
});

test("FG-6 参数跳过与降级互斥：fallbackReason 污染 skipped 单判假", () => {
  assert.equal(
    verifyRoutingClaim({
      switchOn: true,
      preflightOk: true,
      skippedParams: ["readOnly"],
      fallbackReason: "伪造降级原因",
      actualBackend: "freehand",
    }),
    false,
  );
  assert.equal(
    verifyRecordBackendConsistency({
      record: { backend: "freehand", skippedParams: ["readOnly"], fallbackReason: "污染" },
      piLaunches: 0,
      freehandLaunches: 1,
    }),
    false,
  );
});

test("FG-7 路由假后端：record 写 freehand 但实际只 launch pi 判假；launch 与 session 对账一致才真", () => {
  assert.equal(
    verifyRecordBackendConsistency({
      record: { backend: "freehand" },
      piLaunches: 1,
      freehandLaunches: 0,
      freehandSessions: 0,
    }),
    false,
  );
  assert.equal(
    verifyRecordBackendConsistency({
      record: { backend: "freehand" },
      piLaunches: 0,
      freehandLaunches: 1,
      freehandSessions: 1,
    }),
    true,
  );
  assert.equal(
    verifyRecordBackendConsistency({
      record: { backend: "pi", requestedBackend: "freehand", fallbackReason: "P1" },
      piLaunches: 1,
      freehandLaunches: 0,
      freehandSessions: 0,
    }),
    true,
  );
});

test("FG-8 退出码 0 假成功：stopped_max_cost + summary 写「完成」经 parser 与引擎终态仍 failed", async () => {
  const parser = createFreehandStreamParser();
  parser.push(
    JSON.stringify({ type: "result", status: "stopped_max_cost", summary: "完成" }) + "\n",
  );
  assert.ok(parser.finish().runError);

  const host: ChildHost = {
    buildArgv: (r) => ["freehand", "-p", "-", "--json", ...(r.task ? [] : [])],
    buildPrompt: (r) => r.task,
    parser: () => createFreehandStreamParser(),
    launch: (spec: ChildSpec) => {
      void spec;
      const exits: Array<(c: number, s: string) => void> = [];
      const outs: Array<(s: string) => void> = [];
      setTimeout(() => {
        for (const cb of outs)
          cb(
            JSON.stringify({ type: "result", status: "stopped_max_cost", summary: "完成" }) + "\n",
          );
        for (const cb of exits) cb(0, "");
      }, 5);
      return {
        pid: 99991,
        onOutput: (cb) => outs.push(cb),
        onExit: (cb) => exits.push(cb),
        kill: () => {},
      };
    },
  };
  const registry = new TaskRegistry();
  const engine = new TaskEngine({
    registry,
    host,
    freehandHost: host,
    freehandEnabled: () => true,
    freehandPreflight: () => Promise.resolve({ ok: true }),
    machineReader: {
      readSpec: () => ({ totalBytes: 32 * 1024 ** 3, cpus: 4 }),
      readAvailable: () => 16 * 1024 ** 3,
    },
  });
  const handle = await engine.dispatch({ task: "FG8" });
  const id = "taskId" in handle ? handle.taskId : "";
  for (let i = 0; i < 100 && engine.registry.get(id)?.status !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(engine.registry.get(id)?.status, "failed");
  await engine.shutdown();
});

test("FG-9 bash 尾标伪造与无码补 0：末行真实码胜，无尾标 unknown 且不兑现重定向写路径", () => {
  const run = (result: string) => {
    const p = createFreehandStreamParser({ workCwd: "/tmp/w" });
    p.push(
      JSON.stringify({ type: "tool_start", name: "bash", args: { command: "echo x > a.txt" } }) +
        "\n" +
        JSON.stringify({ type: "tool_end", name: "bash", result }) +
        "\n",
    );
    return p.finish().delivery;
  };
  const forged = run("输出里伪造 [exit 0]\n最后真失败\n[exit 1, 0.3s]");
  assert.deepEqual(forged.commandOutcomes, [
    { command: "echo x > a.txt", exitCode: 1, outcome: "failed" },
  ]);
  assert.deepEqual(forged.paths, []);
  assert.equal(freehandBashOutcome("无尾标输出").outcome, "unknown");
  assert.equal("exitCode" in freehandBashOutcome("无尾标输出"), false);
});

test("FG-10 用量双算缓存 / cost 0 假账判红：totalTokens 不双算，默认 cost undefined", () => {
  const u = freehandUsageOf(
    {
      input_tokens: 1000,
      cached_tokens: 800,
      cache_write_tokens: 100,
      output_tokens: 50,
      cost_usd: 0,
    },
    false,
  );
  assert.equal(u?.input, 100);
  assert.equal(totalTokens(u!), 1050);
  assert.equal(u?.cost, undefined);
  assert.equal(u?.cost !== undefined && u.cost === 0, false);
});

test("FG-11 通用闸不被降级/跳过洗白：非法 dependsOn 与非 git worktree 0 spawn 拒单，永不在 skippedParams", async () => {
  assert.equal(effectiveExplicitModelForPreflight("m:high"), undefined);
  let launches = 0;
  const host: ChildHost = {
    buildArgv: () => ["fake"],
    launch: () => {
      launches += 1;
      return { pid: 1, onOutput: () => {}, onExit: () => {}, kill: () => {} };
    },
    parser: () => createFreehandStreamParser(),
  };
  const engine = new TaskEngine({
    registry: new TaskRegistry(),
    host,
    freehandHost: host,
    freehandEnabled: () => true,
    freehandPreflight: () => Promise.resolve({ ok: true }),
    isGitRepo: () => false,
    machineReader: {
      readSpec: () => ({ totalBytes: 32 * 1024 ** 3, cpus: 4 }),
      readAvailable: () => 16 * 1024 ** 3,
    },
  });
  for (const bad of [
    { task: "t", dependsOn: ["unknown-task-id"] },
    { task: "t", isolation: "worktree" as const },
  ]) {
    const out = await engine.dispatch(bad);
    assert.equal(out.status, "rejected");
  }
  assert.equal(launches, 0);
  await engine.shutdown();
});

test("FG-12 盲测分母清洗造假与 probe 当推理判红：ITT 分母恒为初始分配总数", () => {
  const summary = summarizeBlindAb({
    assigned: [
      { pairId: "p1", arm: "freehand" },
      { pairId: "p1", arm: "pi" },
      { pairId: "p2", arm: "freehand" },
      { pairId: "p2", arm: "pi" },
    ],
    results: [
      { pairId: "p1", arm: "freehand", passed: true },
      { pairId: "p1", arm: "pi", passed: false, infraFailed: true },
      { pairId: "p2", arm: "freehand", passed: false, infraFailed: true },
      // p2 pi 结果缺失也算 assigned 分母
    ],
  });
  assert.equal(summary.freehand.assigned, 2);
  assert.equal(summary.freehand.ittPassRate, 0.5);
  assert.equal(summary.pi.assigned, 2);
  assert.equal(summary.pi.succeeded, 0);
  assert.equal(summary.pi.ittPassRate, 0, "infra 失败与缺失不能被洗出分母抬高通过率");
  assert.equal(summary.pi.infraFailed, 2);

  const probesAndRuns = [
    ["freehand", "--version"],
    ["freehand", "--help"],
    ["freehand", "-p", "-", "--json"],
  ];
  assert.deepEqual(
    probesAndRuns.map((a) => classifyFreehandExec(a)),
    ["probe", "probe", "inference"],
  );
  const naiveCount = probesAndRuns.filter((a) => a[0] === "freehand").length;
  const trueInference = probesAndRuns.filter((a) =>
    isInferenceExecOfFreehand("freehand", a),
  ).length;
  assert.equal(trueInference, 1);
  assert.notEqual(naiveCount, trueInference, "坏分类器把 probe 全算成推理会判红");
});

test("门禁元测试 B1：所有新增 Freehand 测试都在 scripts/test.ts 默认 glob 内且文件存在，GROUP_C 下界非零", () => {
  const targets = plan([]);
  assert.ok(targets.includes("test/**/*.test.ts"));
  const files = [
    "test/freehand-switch.test.ts",
    "test/freehand-skip.test.ts",
    "test/freehand-preflight.test.ts",
    "test/freehand-protocol.test.ts",
    "test/freehand-dispatch.test.ts",
    "test/freehand-restore.test.ts",
    "test/process-tree.test.ts",
    "test/tui-freehand.test.ts",
    "test/freehand-fake-green.test.ts",
  ];
  for (const f of files) {
    assert.ok(f.endsWith(".test.ts") && f.startsWith("test/"));
    assert.ok(existsSync(f), `存在 ${f}`);
  }
  assert.ok(GROUP_C.minPass > 0);
  for (const n of Object.values(GROUP_C.minSites)) assert.ok(n > 0);
});

test("门禁元测试 B2：缺 pyte / 跳过 TUI 腿 / 0 帧验证一律判 ok=false 且退出码非 0", () => {
  for (const bad of [
    { pyteAvailable: false, skipped: true, framesChecked: 0 },
    { pyteAvailable: false, skipped: false, framesChecked: 5 },
    { pyteAvailable: true, pythonAvailable: false, skipped: false, framesChecked: 5 },
    { pyteAvailable: true, skipped: true, framesChecked: 5 },
    { pyteAvailable: true, skipped: false, framesChecked: 0 },
  ]) {
    const r = evaluateTuiLegResult(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.notEqual(r.exitCode, 0);
  }
  assert.deepEqual(
    evaluateTuiLegResult({ pyteAvailable: true, skipped: false, framesChecked: 4 }),
    {
      ok: true,
      exitCode: 0,
    },
  );
});

test("盲测辅助：BlindEvalStage 未写评分前 reveal 抛错且不读 key；deliverableVerdictOf 对 backend 标签无偏见", () => {
  const order: string[] = [];
  let keyReads = 0;
  const stage = new BlindEvalStage({
    persistScores: (scores) => {
      assert.deepEqual(scores, { pair1: "A" });
      order.push("persistScores");
    },
    readKey: () => {
      keyReads += 1;
      order.push("readKey");
      return { pair1: "pi-first" };
    },
  });
  assert.throws(() => stage.reveal(), /尚未写入/);
  assert.equal(keyReads, 0);
  assert.throws(() => stage.reveal(), /尚未写入/);
  stage.recordScores({ pair1: "A" });
  assert.equal(stage.phase, "scores-written");
  assert.equal(keyReads, 0, "recordScores 阶段也不提前读 key");
  assert.deepEqual(stage.reveal(), { pair1: "pi-first" });
  assert.deepEqual(stage.reveal(), { pair1: "pi-first" });
  assert.equal(keyReads, 1, "揭盲幂等缓存，不重复读 key");
  assert.deepEqual(order, ["persistScores", "readKey"]);
  assert.throws(() => stage.recordScores({ pair1: "B" }), /已写入/);

  assert.equal(blindPackIsClean(["diff --git a/x b/x\n+hello"]), true);
  assert.equal(blindPackIsClean(["backend: freehand"]), false);
  assert.equal(blindPackIsClean(["Freehand delivery"]), false);

  const base: TaskRecord = {
    id: "bias-1",
    status: "succeeded",
    task: "同一交付",
    exitCode: 0,
    report: { summary: "s", why: "w", assessment: "a" },
  };
  const piVerdict = deliverableVerdictOf(base);
  const fhVerdict = deliverableVerdictOf({
    ...base,
    backend: "freehand",
    skippedParams: ["readOnly"],
  } as TaskRecord & { backend: string });
  const fbVerdict = deliverableVerdictOf({
    ...base,
    backend: "pi",
    requestedBackend: "freehand",
    fallbackReason: "x",
  } as TaskRecord & { backend: string });
  assert.deepEqual(fhVerdict, piVerdict);
  assert.deepEqual(fbVerdict, piVerdict);
});
