import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_COORDINATOR_CONFIG } from "../src/core/coordinator-policy.ts";
import { snapshotOf } from "../src/core/coordinator-policy.ts";
import { addChildUsage, isWithinManagedDir, shouldReuseWorktree } from "../src/core/engine.ts";
import { isPiCliLaunch } from "../src/core/pi-launch.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { applyResume, applyReview, applyReviewReady, TaskRegistry } from "../src/core/registry.ts";

function baseRecord(status: TaskRecord["status"]): TaskRecord {
  return {
    id: "t1",
    status,
    task: "干活",
    coordinator: { ...snapshotOf(DEFAULT_COORDINATOR_CONFIG) },
    round: 1,
    startedAt: 1000,
  };
}

test("P1：审核就绪——running → awaiting_review，带轮次与判词", () => {
  const reg = new TaskRegistry();
  void reg.submit({ kind: "spawn", record: baseRecord("running") });
  return reg.submit({ kind: "review-ready", id: "t1", exitCode: 0 }).then((r) => {
    assert.equal(r.record.status, "awaiting_review");
    assert.equal(r.record.exitCode, 0);
    assert.equal(r.record.round, 1);
  });
});

test("P1：审核 pass → succeeded（终态）", () => {
  const reg = new TaskRegistry();
  void reg.submit({ kind: "spawn", record: baseRecord("awaiting_review") });
  return reg.submit({ kind: "review", id: "t1", decision: "pass", at: 2000 }).then((r) => {
    assert.equal(r.record.status, "succeeded");
    assert.equal(r.record.reviewHistory?.length, 1);
    assert.equal(r.record.reviewHistory?.[0]?.decision, "pass");
  });
});

test("P1：审核 redo → queued（round+1，清终态时刻，留反馈）", () => {
  const reg = new TaskRegistry();
  void reg.submit({ kind: "spawn", record: baseRecord("awaiting_review") });
  return reg
    .submit({
      kind: "review",
      id: "t1",
      decision: "redo",
      feedback: "步骤2缺边界用例",
      at: 2000,
    })
    .then((r) => {
      assert.equal(r.record.status, "queued");
      assert.equal(r.record.round, 2);
      assert.equal(r.record.finishedAt, undefined);
      assert.equal(r.record.stopReason, "步骤2缺边界用例");
    });
});

test("P1：resume——paused → queued（保留 sessionFile，round+1）", () => {
  const reg = new TaskRegistry();
  void reg.submit({
    kind: "spawn",
    record: { ...baseRecord("paused"), sessionFile: "/bucket/sessions/t1/s1.jsonl" },
  });
  return reg.submit({ kind: "resume", id: "t1", at: 3000 }).then((r) => {
    assert.equal(r.record.status, "queued");
    assert.equal(r.record.round, 2);
    assert.equal(r.record.sessionFile, "/bucket/sessions/t1/s1.jsonl");
  });
});

test("P1：状态机守门——只有正确状态才接受审核命令", () => {
  // 引擎分流保证只有协调者任务提交 review-ready；状态机层守的是「状态」这一维。
  assert.equal(
    applyReviewReady(baseRecord("queued"), { kind: "review-ready", id: "t1", exitCode: 0 }),
    undefined,
  );
  assert.equal(
    applyReview(baseRecord("running"), { kind: "review", id: "t1", decision: "pass", at: 1 }),
    undefined,
  );
  assert.equal(
    applyResume(baseRecord("awaiting_review"), { kind: "resume", id: "t1", at: 1 }),
    undefined,
  );
});

test("P1：跨轮 usage 累加，不被第二轮覆盖", () => {
  const sum = addChildUsage(
    { input: 100, output: 50, cost: 1 },
    { input: 200, output: 80, cost: 2 },
  );
  assert.equal(sum.input, 300);
  assert.equal(sum.output, 130);
  assert.equal(sum.cost, 3);
  assert.equal(addChildUsage(undefined, { input: 5 }).input, 5);
});

test("C2：session 文件必须在受管目录内（路径伪造被拒）", () => {
  assert.equal(isWithinManagedDir("/bucket/sessions/t1/s.jsonl", "/bucket/sessions/t1"), true);
  assert.equal(isWithinManagedDir("/bucket/other/s.jsonl", "/bucket/sessions/t1"), false);
  assert.equal(isWithinManagedDir("/bucket/sessions/t11/s.jsonl", "/bucket/sessions/t1"), false);
});

test("坑 4：worktree 跨轮复用——round>=2 且目录存在", () => {
  assert.equal(
    shouldReuseWorktree({ path: "/wt/t1" }, 2, () => true),
    true,
  );
  assert.equal(
    shouldReuseWorktree({ path: "/wt/t1" }, 1, () => true),
    false,
  );
  assert.equal(
    shouldReuseWorktree({ path: "/wt/t1" }, 2, () => false),
    false,
  );
  assert.equal(
    shouldReuseWorktree(undefined, 2, () => true),
    false,
  );
});

test("坑 3：预算硬门走 stop 不带 pause 意图——stopping 的 resolve-exit 不转 paused", () => {
  const reg = new TaskRegistry();
  // 模拟预算硬门：stop 不带 intent，record 上没有 stopIntent
  void reg.submit({ kind: "spawn", record: baseRecord("running") });
  void reg.submit({ kind: "stop", id: "t1", reason: "budget exhausted" });
  return reg.submit({ kind: "resolve-exit", id: "t1", exitCode: 143 }).then((r) => {
    assert.equal(r.record.status, "canceled", "预算硬门必须 canceled，不是 paused");
    assert.equal(r.record.stopIntent, undefined);
  });
});

test("坑 3：只有显式 pause 意图才让 stopping → paused", () => {
  const reg = new TaskRegistry();
  void reg.submit({ kind: "spawn", record: baseRecord("running") });
  void reg.submit({ kind: "stop", id: "t1", reason: "user pause", intent: "pause" });
  return reg.submit({ kind: "resolve-exit", id: "t1", exitCode: 143 }).then((r) => {
    assert.equal(r.record.status, "paused");
    assert.equal(r.record.stopIntent, undefined, "pause 消费后清空，防下次误转");
  });
});

test("单层边界：bash 起 pi 被识别（含 npx/pnpm/node 形式）", () => {
  assert.equal(isPiCliLaunch("pi -p hi"), true);
  assert.equal(isPiCliLaunch("npx pi --version"), true);
  assert.equal(isPiCliLaunch("pnpm exec pi -p x"), true);
  assert.equal(isPiCliLaunch("node /path/pi.js -p x"), true);
  assert.equal(isPiCliLaunch("echo pi && pnpm test"), false);
  assert.equal(isPiCliLaunch("FOO=1 pnpm test"), false);
  assert.equal(isPiCliLaunch("cat > pi.txt"), false);
});

test("P1：严格审核配置快照钉死——默认 strictAudit=false", () => {
  const snap = snapshotOf(DEFAULT_COORDINATOR_CONFIG);
  assert.equal(snap.strictAudit, false);
  assert.equal(snap.enabled, true);
  assert.equal(snap.maxConcurrent, 3);
});
