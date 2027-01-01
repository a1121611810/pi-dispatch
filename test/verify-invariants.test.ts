import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  PREFLIGHT_MODEL_STATES,
  checkBudgetInvariants,
  checkPoolInvariants,
  checkPreflightModel,
  checkProcessTreeInvariants,
  renderMermaidStatechart,
  runInvariantVerification,
  stepPreflightModel,
  writeVerificationArtifacts,
} from "../scripts/verify-invariants.ts";
import { totalTokens } from "../src/core/budget.ts";
import { createFreehandPreflighter } from "../src/core/freehand-preflight.ts";
import { maxConcurrentStarts, perSeatBytes, poolBytes, seatCount } from "../src/core/pool.ts";
import {
  planDescendantKill,
  survivingTreeTargets,
  terminateExternalTree,
} from "../src/core/process-tree.ts";

test("验证套件真实 src 全过，且两次运行报告逐字节一致（确定性）", async () => {
  const a = await runInvariantVerification();
  const b = await runInvariantVerification();
  assert.equal(a.ok, true, JSON.stringify([...a.suites, a.model].filter((s) => !s.ok)));
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.model.states.length, 9);
  assert.equal(a.model.transitions.length, 36);
  assert.ok(a.model.transitions.every((t) => t.traversals >= 1));
  assert.equal(a.model.traces, 1364);
  assert.deepEqual(
    a.suites.map((s) => s.cases),
    [3000, 3000, 2000],
  );
  assert.equal(a.featureMap.problems.length, 0);
  assert.ok(a.featureMap.totalEntries >= 30);
});

test("状态图渲染合法且确定，产物写入目录后可完整读回", async () => {
  const report = await runInvariantVerification();
  const mmd = renderMermaidStatechart(report);
  assert.ok(mmd.startsWith("stateDiagram-v2\n  [*] --> S0\n"));
  assert.ok(mmd.includes('state "ok@q2" as S3'));
  assert.equal(mmd, renderMermaidStatechart(report));

  const dir = mkdtempSync(join(tmpdir(), "pd-verify-artifacts-"));
  try {
    const files = writeVerificationArtifacts(report, dir);
    assert.equal(files.length, 3);
    const parsed = JSON.parse(readFileSync(files[0]!, "utf8"));
    assert.equal(parsed.ok, true);
    assert.equal(readFileSync(files[1]!, "utf8"), mmd);
    assert.ok(readFileSync(files[2]!, "utf8").includes("statechart.mmd"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("状态机抽象自身 stepPreflightModel 边界行为准确", () => {
  assert.deepEqual(stepPreflightModel("empty", "probeOk"), { next: "ok@q0", calls: 2, ok: true });
  assert.deepEqual(stepPreflightModel("empty", "probeFail"), {
    next: "fail@q0",
    calls: 1,
    ok: false,
  });
  assert.deepEqual(stepPreflightModel("ok@q1", "probeFail"), { next: "ok@q1", calls: 0, ok: true });
  assert.deepEqual(stepPreflightModel("ok@q2", "probeOk"), { next: "ok@q2", calls: 0, ok: true });
  assert.deepEqual(stepPreflightModel("ok@q3", "tick10"), { next: "ok@q3", calls: 0 });
  assert.deepEqual(stepPreflightModel("fail@q1", "probeFail"), {
    next: "fail@q1",
    calls: 0,
    ok: false,
  });
  assert.deepEqual(stepPreflightModel("fail@q2", "probeFail"), {
    next: "fail@q0",
    calls: 1,
    ok: false,
  });
  assert.equal(PREFLIGHT_MODEL_STATES.length, 9);
});

test("假绿负控 1：池子『永远允许开新座』的坏实现必须被不变量抓出", () => {
  const bad = {
    canOpenAnother: () => true,
    seatCount,
    maxConcurrentStarts,
    perSeatBytes,
    poolBytes,
  };
  const r = checkPoolInvariants(bad, 500);
  assert.equal(r.ok, false);
  assert.ok(r.failureCount > 0);
});

test("假绿负控 2：预算『永远 ok』的坏实现必须被不变量抓出", () => {
  const bad = {
    evaluateBudget: () => ({ phase: "ok" as const }),
    totalTokens,
  };
  const r = checkBudgetInvariants(bad, 500);
  assert.equal(r.ok, false);
  assert.ok(r.failureCount > 0);
});

test("假绿负控 3：进程树『误杀自身或漏宽限』的坏实现必须被抓出", async () => {
  const bad = {
    planDescendantKill: (
      rows: Parameters<typeof planDescendantKill>[0],
      rootPid: number,
      selfPid?: number,
      selfPgid?: number,
    ) => {
      void rows;
      void selfPgid;
      return rootPid <= 0 ? [selfPid ?? 0] : [selfPid ?? 0, rootPid];
    },
    survivingTreeTargets,
    terminateExternalTree,
  };
  const r1 = await checkProcessTreeInvariants(bad, 300);
  assert.equal(r1.ok, false);

  const badTerm = {
    planDescendantKill,
    survivingTreeTargets,
    terminateExternalTree: (
      rootPid: number,
      deps: Parameters<typeof terminateExternalTree>[1] = {},
    ) => terminateExternalTree(rootPid, { ...deps, termGraceMs: (deps?.termGraceMs ?? 2000) + 1 }),
  };
  const r2 = await checkProcessTreeInvariants(badTerm, 300);
  assert.equal(r2.ok, false, "termGraceMs 参数透传被改动也必须被时序检查抓到");
});

test("假绿负控 4：破坏缓存语义的坏 preflighter 必须被模型对拍抓出", async () => {
  // 每次 preflight 都偷偷清空缓存：会让缓存命中本应 0 次底层探测的地方发生真实探测，破坏模型对拍。
  const badFactory: typeof createFreehandPreflighter = (config, io, opts) => {
    const real = createFreehandPreflighter(config, io, opts);
    return {
      preflight: (model?: string) => {
        real.clearCache();
        return real.preflight(model);
      },
      clearCache: () => real.clearCache(),
      lastResult: () => real.lastResult(),
    };
  };

  const r = await checkPreflightModel(badFactory);
  assert.equal(r.ok, false);
  assert.ok(r.tracesExecuted < r.traces, "遇到失败样例应记录并截断后续无效轨迹");
  assert.ok(r.samples.some((s) => s.includes("calls=")));
});
