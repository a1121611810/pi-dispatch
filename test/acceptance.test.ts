// 父方验收 + 自动返工（引擎侧）与验收纯函数（core/acceptance.ts）。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  DEFAULT_ACCEPTANCE_MAX_ROUNDS,
  DEFAULT_VERIFY_TIMEOUT_MS,
  VERIFY_OUTPUT_TAIL_CHARS,
  acceptanceCheckOf,
  acceptanceFeedback,
  acceptanceReportOf,
  checkPassed,
  defaultVerifyRunner,
  outputTailOf,
  verifyChecksOf,
  type AcceptanceCheck,
  type VerifyRunner,
} from "../src/core/acceptance.ts";
import { buildUserMessage } from "../src/core/child-contract.ts";
import type { ChildHandle } from "../src/core/child.ts";
import { TaskEngine } from "../src/core/engine.ts";
import { NotificationCenter } from "../src/core/notifications.ts";
import type { MachineReader, MachineSpec } from "../src/core/pool.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";
import type { GitRunner } from "../src/core/worktree.ts";
import { acceptanceHint } from "../src/index.ts";
import { fakeChildHost } from "./helpers/child-host.ts";

const GiB = 1024 * 1024 * 1024;

function machineReader(): MachineReader {
  const spec: MachineSpec = { totalBytes: 24 * GiB, cpus: 10 };
  return { readSpec: () => spec, readAvailable: () => 5369 * 1024 * 1024 };
}

interface ScriptedChild {
  stdout?: string;
  exitCode?: number;
  delayMs?: number;
}

function scriptedSpawn(script: ScriptedChild[]): {
  spawn: (argv: string[], env: NodeJS.ProcessEnv, options?: { cwd?: string }) => ChildHandle;
  argvs: string[][];
  cwds: Array<string | undefined>;
} {
  let index = 0;
  const argvs: string[][] = [];
  const cwds: Array<string | undefined> = [];
  const spawn = (argv: string[], _env: NodeJS.ProcessEnv, options?: { cwd?: string }) => {
    argvs.push([...argv]);
    cwds.push(options?.cwd);
    const opts = script[Math.min(index, script.length - 1)] ?? {};
    index += 1;
    const listeners: Array<(chunk: string) => void> = [];
    const exitListeners: Array<(code: number, stderr: string) => void> = [];
    let exitCode: number | null = null;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number): void => {
      if (exitCode !== null) return;
      exitCode = code;
      if (timer) clearTimeout(timer);
      for (const listener of exitListeners) listener(code, "");
    };
    timer = setTimeout(() => {
      if (opts.stdout) for (const listener of listeners) listener(opts.stdout);
      finish(opts.exitCode ?? 0);
    }, opts.delayMs ?? 5);
    return {
      pid: 2000 + index,
      onOutput: (cb: (chunk: string) => void) => listeners.push(cb),
      onExit: (cb: (code: number, stderr: string) => void) => {
        exitListeners.push(cb);
        if (exitCode !== null) cb(exitCode, "");
      },
      kill: () => finish(143),
    };
  };
  return { spawn, argvs, cwds };
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) assert.ok(cond(), "在飞期间应已看到实况计数");
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 5));
  }
}

function makeEngine(opts: {
  script?: ScriptedChild[];
  verifyRunner?: VerifyRunner;
  acceptanceMaxRounds?: number;
  repoRoot?: string;
  registry?: TaskRegistry;
  storage?: Storage;
  git?: GitRunner;
  isGitRepo?: () => boolean;
}) {
  const registry = opts.registry ?? new TaskRegistry();
  const host = scriptedSpawn(opts.script ?? [{}]);
  const engine = new TaskEngine({
    registry,
    machineReader: machineReader(),
    host: fakeChildHost(host.spawn),
    hostMode: "one-shot",
    repoRoot: opts.repoRoot,
    acceptanceMaxRounds: opts.acceptanceMaxRounds,
    verifyRunner: opts.verifyRunner,
    storage: opts.storage,
    git: opts.git,
    isGitRepo: opts.isGitRepo,
    stallMs: 0,
  });
  return { engine, registry, host };
}

// ── 纯函数 ──────────────────────────────────────────────────────────────────

test("验收纯函数：verifyChecksOf 只留带非空 verify 的条目；outputTailOf 截尾", () => {
  assert.deepEqual(verifyChecksOf(undefined), []);
  assert.deepEqual(verifyChecksOf([{ criterion: "人工看" }]), []);
  assert.deepEqual(
    verifyChecksOf([
      { criterion: "人工看" },
      { criterion: "空验证", verify: "   " },
      { criterion: "跑测试", verify: "pnpm test" },
    ]),
    [{ criterion: "跑测试", verify: "pnpm test" }],
  );
  assert.equal(outputTailOf("short", 10), "short");
  assert.equal(outputTailOf("exact!", 6), "exact!", "恰好等于上限不截");
  assert.equal(outputTailOf("0123456789", 4), "6789", "只留末尾 max 个字符");
  assert.equal(VERIFY_OUTPUT_TAIL_CHARS, 2000);
  assert.equal(DEFAULT_ACCEPTANCE_MAX_ROUNDS, 1);
  assert.ok(DEFAULT_VERIFY_TIMEOUT_MS > 0);
});

test("验收纯函数：checkPassed / acceptanceCheckOf / acceptanceReportOf 口径", () => {
  const base: AcceptanceCheck = { command: "x", exitCode: 0, outputTail: "" };
  assert.equal(checkPassed(base), true);
  assert.equal(checkPassed({ ...base, exitCode: 1 }), false);
  assert.equal(checkPassed({ ...base, exitCode: 0, timedOut: true }), false, "超时即使 0 也不算过");

  const check = acceptanceCheckOf(
    { criterion: "c1", verify: "pnpm test" },
    { exitCode: 1, output: "x".repeat(2500) },
  );
  assert.equal(check.criterion, "c1");
  assert.equal(check.command, "pnpm test");
  assert.equal(check.exitCode, 1);
  assert.equal(check.outputTail.length, 2000);
  assert.equal("timedOut" in check, false);
  assert.equal("error" in check, false);
  const timedOut = acceptanceCheckOf(
    { criterion: "c2", verify: "slow" },
    { exitCode: -1, output: "o", timedOut: true, error: "killed" },
  );
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.error, "killed");
  const noVerify = acceptanceCheckOf({ criterion: "c3" }, { exitCode: 0, output: "" });
  assert.equal(noVerify.command, "");

  assert.equal(acceptanceReportOf([base], 0).passed, true);
  assert.deepEqual(acceptanceReportOf([base, { ...base, exitCode: 2 }], 2), {
    passed: false,
    rounds: 2,
    checks: [base, { ...base, exitCode: 2 }],
  });
});

test("验收纯函数：acceptanceFeedback 只列失败项（退出码/超时/起不来 + 输出尾）", () => {
  const ok: AcceptanceCheck = { command: "ok", exitCode: 0, outputTail: "fine" };
  const failed: AcceptanceCheck = { command: "pnpm test", exitCode: 1, outputTail: "boom tail" };
  const timeout: AcceptanceCheck = {
    command: "slow",
    exitCode: -1,
    outputTail: "   ",
    timedOut: true,
  };
  const spawnErr: AcceptanceCheck = {
    command: "nope",
    exitCode: -1,
    outputTail: "e",
    error: "ENOENT",
  };
  const text = acceptanceFeedback([ok, failed, timeout, spawnErr]);
  assert.ok(!text.includes("- 命令 ok"), "通过的项不进反馈");
  assert.ok(text.includes("- 命令 pnpm test 失败：退出码 1"));
  assert.ok(text.includes("输出尾部：\nboom tail"));
  assert.ok(text.includes("- 命令 slow 失败：超时"));
  assert.ok(text.includes("（无输出）"));
  assert.ok(text.includes("- 命令 nope 失败：无法运行（ENOENT）"));
  assert.equal(acceptanceFeedback([ok]), "");

  const message = buildUserMessage({
    task: "干活",
    doneWhen: [{ criterion: "跑测试", verify: "pnpm test" }],
    acceptanceFeedback: "退出码 1 <script> & tail",
  });
  assert.ok(message.includes("<pi-dispatch-acceptance-feedback>"));
  assert.ok(message.includes("父方验收未通过"));
  assert.ok(message.includes("&lt;script&gt; &amp; tail"), "反馈文本做 XML 转义");
  assert.ok(!buildUserMessage({ task: "干活" }).includes("acceptance-feedback"));
});

test("验收纯函数：defaultVerifyRunner 真跑（退出码/输出/超时/起不来）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "verify-runner-"));
  const ok = await defaultVerifyRunner("echo hello && echo err >&2", { cwd: dir, timeoutMs: 5000 });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.output.includes("hello"), true);
  assert.equal(ok.output.includes("err"), true, "stdout 与 stderr 都收");
  assert.equal(ok.timedOut, undefined);

  const fail = await defaultVerifyRunner("echo bad; exit 7", { cwd: dir, timeoutMs: 5000 });
  assert.equal(fail.exitCode, 7);
  assert.equal(fail.output.includes("bad"), true);

  const big = await defaultVerifyRunner(`node -e "process.stdout.write('x'.repeat(10000))"`, {
    cwd: dir,
    timeoutMs: 5000,
  });
  assert.equal(big.output.length, VERIFY_OUTPUT_TAIL_CHARS * 4, "输出内存上限恰为 4×2000");
  assert.ok(big.output.endsWith("xxxx"));

  const killed = await defaultVerifyRunner("kill -TERM $$", { cwd: dir, timeoutMs: 5000 });
  assert.equal(killed.exitCode, -1, "被信号杀掉记 -1");
  assert.ok(
    killed.error !== undefined && killed.error.includes("SIGTERM"),
    `信号名要带出来（实际：${String(killed.error)}）`,
  );

  const slow = await defaultVerifyRunner("sleep 5", { cwd: dir, timeoutMs: 60 });
  assert.equal(slow.timedOut, true);
  assert.equal(slow.exitCode, -1);

  const missingCwd = await defaultVerifyRunner("true", {
    cwd: join(dir, "no-such-dir"),
    timeoutMs: 5000,
  });
  assert.equal(missingCwd.exitCode, -1);
  assert.ok(missingCwd.error !== undefined && missingCwd.error !== "");
});

// ── 引擎级 ──────────────────────────────────────────────────────────────────

test("验收：verify 全过 ⇒ 无返工，acceptance.passed=true / rounds=0；cwd=项目根", async () => {
  const calls: Array<{ command: string; cwd: string }> = [];
  const runner: VerifyRunner = async (command, options) => {
    await Promise.resolve();
    calls.push({ command, cwd: options.cwd });
    return { exitCode: 0, output: "all good" };
  };
  const { engine, host } = makeEngine({
    script: [{}],
    verifyRunner: runner,
    repoRoot: "/repo/root",
  });
  const result = (await engine.dispatch({
    task: "干活",
    doneWhen: [{ criterion: "tests pass", verify: "pnpm test" }],
  })) as unknown as Record<string, unknown>;
  assert.equal(result.status, "succeeded");
  assert.equal(host.argvs.length, 1, "通过 ⇒ 只有 1 个孩子");
  assert.deepEqual(calls, [{ command: "pnpm test", cwd: "/repo/root" }]);
  assert.deepEqual(result.acceptance, {
    passed: true,
    rounds: 0,
    checks: [
      { criterion: "tests pass", command: "pnpm test", exitCode: 0, outputTail: "all good" },
    ],
  });
});

test("验收：verify 失败 ⇒ 起第二个孩子，prompt 带失败输出；返工成功 ⇒ succeeded + rounds=1", async () => {
  let verifies = 0;
  const runner: VerifyRunner = async () => {
    await Promise.resolve();
    verifies += 1;
    return verifies === 1
      ? { exitCode: 1, output: "FAIL suite boom\n" }
      : { exitCode: 0, output: "ok" };
  };
  const { engine, host } = makeEngine({
    script: [{}, {}],
    verifyRunner: runner,
    acceptanceMaxRounds: 1,
    repoRoot: "/repo/root",
  });
  const result = (await engine.dispatch({
    task: "修 bug",
    doneWhen: [{ criterion: "tests pass", verify: "pnpm test" }],
  })) as unknown as Record<string, unknown>;
  assert.equal(result.status, "succeeded");
  assert.equal(host.argvs.length, 2, "失败 ⇒ 起了第二个孩子");
  const firstMsg = host.argvs[0]!.at(-1)!;
  const secondMsg = host.argvs[1]!.at(-1)!;
  assert.ok(!firstMsg.includes("pi-dispatch-acceptance-feedback"), "首轮没有反馈块");
  assert.ok(secondMsg.includes("<pi-dispatch-acceptance-feedback>"));
  assert.ok(secondMsg.includes("pnpm test"));
  assert.ok(secondMsg.includes("退出码 1"));
  assert.ok(secondMsg.includes("FAIL suite boom"));
  assert.equal((result.acceptance as { passed: boolean }).passed, true);
  assert.equal((result.acceptance as { rounds: number }).rounds, 1);
  assert.equal(verifies, 2);
});

test("验收：超 maxRounds ⇒ 停（默认 1 轮返工），passed=false；通知能看出未过", async () => {
  let verifies = 0;
  const runner: VerifyRunner = async () => {
    await Promise.resolve();
    verifies += 1;
    return { exitCode: 2, output: `bad round ${verifies}` };
  };
  const registry = new TaskRegistry();
  const notifications = new NotificationCenter();
  notifications.attach(registry);
  const { engine, host } = makeEngine({
    script: [{}, {}],
    verifyRunner: runner,
    registry,
  });
  const result = (await engine.dispatch({
    task: "干活",
    doneWhen: [{ criterion: "ok", verify: "check" }],
  })) as {
    taskId: string;
    status: string;
    acceptance?: { passed: boolean; rounds: number; checks: AcceptanceCheck[] };
  };
  assert.equal(result.status, "succeeded", "孩子成功终态不变；验收失败单独记");
  assert.equal(host.argvs.length, 2, "默认 maxRounds=1 ⇒ 首次 + 1 轮返工");
  assert.equal(verifies, 2);
  assert.equal(result.acceptance?.passed, false);
  assert.equal(result.acceptance?.rounds, 1);
  assert.equal(result.acceptance?.checks[0]?.exitCode, 2);
  const note = notifications.drain()[0]!.find((entry) => entry.taskId === result.taskId)!;
  assert.equal(note.acceptance?.passed, false);
  assert.match(acceptanceHint(note.acceptance!), /父方验收 未通过（1\/1 项失败，返工 1 轮）/);
  assert.match(
    acceptanceHint({
      passed: true,
      rounds: 0,
      checks: [{ command: "check", exitCode: 0, outputTail: "" }],
    }),
    /父方验收 通过（1 项，返工 0 轮）/,
  );
});

test("验收：maxRounds=0 ⇒ 只验收不返工；maxRounds=2 ⇒ rounds 记对", async () => {
  const failRunner: VerifyRunner = async () => {
    await Promise.resolve();
    return { exitCode: 1, output: "fail" };
  };
  const noRework = makeEngine({
    script: [{}],
    verifyRunner: failRunner,
    acceptanceMaxRounds: 0,
  });
  const r0 = (await noRework.engine.dispatch({
    task: "干活",
    doneWhen: [{ criterion: "ok", verify: "check" }],
  })) as { acceptance?: { passed: boolean; rounds: number } };
  assert.equal(noRework.host.argvs.length, 1, "maxRounds=0 不返工");
  assert.equal(r0.acceptance?.passed, false);
  assert.equal(r0.acceptance?.rounds, 0);

  let verifies = 0;
  const twoRoundRunner: VerifyRunner = async () => {
    await Promise.resolve();
    verifies += 1;
    return verifies < 3
      ? { exitCode: 1, output: `fail ${verifies}` }
      : { exitCode: 0, output: "ok" };
  };
  const twoRounds = makeEngine({
    script: [{}, {}, {}],
    verifyRunner: twoRoundRunner,
    acceptanceMaxRounds: 2,
  });
  const r2 = (await twoRounds.engine.dispatch({
    task: "干活",
    doneWhen: [{ criterion: "ok", verify: "check" }],
  })) as { acceptance?: { passed: boolean; rounds: number } };
  assert.equal(twoRounds.host.argvs.length, 3);
  assert.equal(r2.acceptance?.passed, true);
  assert.equal(r2.acceptance?.rounds, 2);
  assert.ok(twoRounds.host.argvs[1]!.at(-1)!.includes("fail 1"));
  assert.ok(twoRounds.host.argvs[2]!.at(-1)!.includes("fail 2"));
  assert.ok(!twoRounds.host.argvs[2]!.at(-1)!.includes("fail 1"), "反馈只列当轮失败");
});

test("验收：无 doneWhen / 无 verify / 孩子失败 / runner 抛错 的路径", async () => {
  let runnerCalls = 0;
  const runner: VerifyRunner = async () => {
    await Promise.resolve();
    runnerCalls += 1;
    return { exitCode: 0, output: "" };
  };
  const e1 = makeEngine({ script: [{}], verifyRunner: runner });
  const r1 = (await e1.engine.dispatch({ task: "t" })) as unknown as Record<string, unknown>;
  assert.equal(r1.status, "succeeded");
  assert.equal("acceptance" in r1, false);

  const e2 = makeEngine({ script: [{}], verifyRunner: runner });
  const r2 = (await e2.engine.dispatch({
    task: "t",
    doneWhen: [{ criterion: "人工看" }],
  })) as unknown as Record<string, unknown>;
  assert.equal(r2.status, "succeeded");
  assert.equal("acceptance" in r2, false);

  const e3 = makeEngine({
    script: [{ exitCode: 1 }, {}],
    verifyRunner: runner,
  });
  const r3 = (await e3.engine.dispatch({
    task: "t",
    doneWhen: [{ criterion: "c", verify: "check" }],
  })) as unknown as Record<string, unknown>;
  assert.equal(r3.status, "failed");
  assert.equal(e3.host.argvs.length, 1, "失败任务不触发返工");
  assert.equal("acceptance" in r3, false);
  assert.equal(runnerCalls, 0, "前三种场景都没跑 verify");

  // runner 抛错 ⇒ 记成 exitCode -1 + error，不炸
  const throwing: VerifyRunner = async () => {
    await Promise.resolve();
    throw new Error("runner exploded");
  };
  const e4 = makeEngine({ script: [{}], verifyRunner: throwing, acceptanceMaxRounds: 0 });
  const r4 = (await e4.engine.dispatch({
    task: "t",
    doneWhen: [{ criterion: "c", verify: "check" }],
  })) as { acceptance?: { passed: boolean; checks: AcceptanceCheck[] } };
  assert.equal(r4.acceptance?.passed, false);
  assert.equal(r4.acceptance?.checks[0]?.exitCode, -1);
  assert.equal(r4.acceptance?.checks[0]?.error, "runner exploded");
});

test("验收：verify 超时/起不来 ⇒ 失败并在反馈块写清超时/无法运行", async () => {
  let verifies = 0;
  const runner: VerifyRunner = async () => {
    await Promise.resolve();
    verifies += 1;
    return verifies === 1
      ? { exitCode: -1, output: "partial out", timedOut: true }
      : { exitCode: -1, output: "", error: "spawn EACCES" };
  };
  const { engine, host } = makeEngine({
    script: [{}, {}, {}],
    verifyRunner: runner,
    acceptanceMaxRounds: 2,
  });
  const result = (await engine.dispatch({
    task: "t",
    doneWhen: [{ criterion: "c", verify: "slow" }],
  })) as { acceptance?: { passed: boolean; rounds: number; checks: AcceptanceCheck[] } };
  assert.equal(host.argvs.length, 3);
  assert.equal(result.acceptance?.passed, false);
  assert.equal(result.acceptance?.rounds, 2);
  assert.equal(result.acceptance?.checks[0]?.error, "spawn EACCES");
  assert.equal(result.acceptance?.checks[0]?.exitCode, -1);
  const secondMsg = host.argvs[1]!.at(-1)!;
  assert.ok(secondMsg.includes("超时"));
  assert.ok(secondMsg.includes("partial out"));
  const thirdMsg = host.argvs[2]!.at(-1)!;
  assert.ok(thirdMsg.includes("无法运行（spawn EACCES）"));
});

test("验收：返工轮实况记进记录（reworkRounds），在飞可见且与 acceptance.rounds 不互相覆盖", async () => {
  let verifies = 0;
  const runner: VerifyRunner = async () => {
    await Promise.resolve();
    verifies += 1;
    return verifies === 1 ? { exitCode: 1, output: "fail1" } : { exitCode: 0, output: "ok" };
  };
  const registry = new TaskRegistry();
  const { engine, host } = makeEngine({
    script: [{}, { delayMs: 120 }],
    verifyRunner: runner,
    registry,
  });
  const outcomePromise = engine.dispatch({
    task: "返工活",
    doneWhen: [{ criterion: "c", verify: "check" }],
  });
  // 在飞期间：返工轮一起飞，记录里就有实况计数（不是等终态才出现）
  await waitFor(() => registry.list().some((record) => record.reworkRounds === 1), 3000);
  const result = (await outcomePromise) as unknown as { taskId: string; status: string };
  assert.equal(result.status, "succeeded");
  assert.equal(host.argvs.length, 2);
  const record = registry.get(result.taskId);
  assert.equal(record?.reworkRounds, 1, "在飞实况保留到终态");
  assert.equal(record?.acceptance?.rounds, 1, "终态结论仍记用掉的返工轮数，两者不互相覆盖");

  // 首轮就过：不落 reworkRounds 键（不影响 acceptance）
  const pass = makeEngine({ script: [{}], verifyRunner: runner, registry: new TaskRegistry() });
  const passResult = (await pass.engine.dispatch({
    task: "一遍过",
    doneWhen: [{ criterion: "c", verify: "check" }],
  })) as unknown as { taskId: string };
  const passRecord = pass.registry.get(passResult.taskId);
  assert.equal("reworkRounds" in (passRecord ?? {}), false, "没过返工 ⇒ 不出现该键");
  assert.equal(passRecord?.acceptance?.rounds, 0);
});

test("验收：worktree 隔离 ⇒ 父方在 worktree 跑 verify，返工孩子同一 worktree", async () => {
  const root = mkdtempSync(join(tmpdir(), "acceptance-wt-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const storage = new Storage(join(root, "dispatch"), project);
  const git: GitRunner = (args) => {
    if (args[0] === "rev-parse" && args[1] === "--verify") {
      return Promise.resolve({ code: 0, stdout: "base123\n", stderr: "" });
    }
    if (args[0] === "worktree" && args[1] === "add") {
      mkdirSync(args[4]!, { recursive: true });
    }
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  let verifies = 0;
  const cwds: string[] = [];
  const runner: VerifyRunner = async (_command, options) => {
    await Promise.resolve();
    cwds.push(options.cwd);
    verifies += 1;
    return verifies === 1 ? { exitCode: 1, output: "wt fail" } : { exitCode: 0, output: "ok" };
  };
  const { engine, registry, host } = makeEngine({
    script: [{}, {}],
    verifyRunner: runner,
    repoRoot: project,
    storage,
    git,
    isGitRepo: () => true,
  });
  const result = (await engine.dispatch({
    task: "隔离活",
    isolation: "worktree",
    doneWhen: [{ criterion: "c", verify: "check" }],
  })) as { taskId: string; acceptance?: { passed: boolean; rounds: number } };
  assert.equal(result.acceptance?.passed, true);
  assert.equal(result.acceptance?.rounds, 1);
  const wtPath = registry.get(result.taskId)?.worktree?.path;
  assert.ok(wtPath !== undefined && wtPath !== "");
  assert.equal(host.argvs.length, 2);
  assert.equal(host.cwds[0], wtPath, "孩子在 worktree 里跑");
  assert.equal(host.cwds[1], wtPath, "返工孩子同一个 worktree");
  assert.deepEqual(cwds, [wtPath, wtPath], "父方 verify 也在 worktree 里跑");
});
