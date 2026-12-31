import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ChildHandle, ChildHost, ChildLaunchRequest, ChildSpec } from "../src/core/child.ts";
import { TaskEngine, type EngineDeps } from "../src/core/engine.ts";
import type { MachineReader } from "../src/core/pool.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";
import type { DispatchInput } from "../src/core/task-types.ts";
import {
  buildFreehandArgv,
  buildFreehandPrompt,
  createFreehandStreamParser,
} from "../src/host/freehand-protocol.ts";
import { buildPiArgv, createStreamParser } from "../src/host/pi-protocol.ts";

const GiB = 1024 * 1024 * 1024;

function machine(availableGiB = 16): MachineReader {
  return {
    readSpec: () => ({ totalBytes: 32 * GiB, cpus: 10 }),
    readAvailable: () => availableGiB * GiB - 4 * GiB,
  };
}

interface FakeChild extends ChildHandle {
  finish(code: number, stderr?: string): void;
  signals: NodeJS.Signals[];
  spec: ChildSpec;
}

function makeFakeHost(
  kind: "pi" | "freehand",
  opts: {
    auto?: boolean;
    stdoutFor?: (spec: ChildSpec, index: number) => string;
    stderrFor?: (spec: ChildSpec) => string;
    exitCodeFor?: (spec: ChildSpec, index: number) => number;
    delayMs?: number;
  } = {},
) {
  const specs: ChildSpec[] = [];
  const children: FakeChild[] = [];
  const host: ChildHost = {
    stopSignal: kind === "freehand" ? "SIGINT" : undefined,
    buildArgv: (request: ChildLaunchRequest) =>
      kind === "pi"
        ? buildPiArgv({ ...request, piVersion: "1.5.2", piPath: "pi" })
        : buildFreehandArgv({
            executable: "freehand-stub",
            ...(request.model ? { model: request.model } : {}),
            ...(request.thinkingLevel ? { thinkingLevel: request.thinkingLevel } : {}),
          }),
    ...(kind === "freehand"
      ? { buildPrompt: (r: ChildLaunchRequest) => buildFreehandPrompt(r) }
      : {}),
    parser: (parserOpts) =>
      kind === "pi" ? createStreamParser() : createFreehandStreamParser(parserOpts),
    launch: (spec) => {
      const index = specs.length;
      specs.push(spec);
      const listeners: Array<(s: string) => void> = [];
      const exits: Array<(c: number, stderr: string) => void> = [];
      const signals: NodeJS.Signals[] = [];
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (code: number, stderr = opts.stderrFor?.(spec) ?? ""): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        for (const cb of exits) cb(code, stderr);
      };
      const fake: FakeChild = {
        pid: 20_000 + index * 10 + (kind === "freehand" ? 1 : 2),
        spec,
        signals,
        finish,
        onOutput: (cb) => listeners.push(cb),
        onExit: (cb) => {
          exits.push(cb);
          if (done) cb(0, "");
        },
        kill: (signal) => {
          signals.push(signal);
          finish(signal === "SIGINT" ? 130 : 143, `killed ${signal}`);
        },
      };
      children.push(fake);
      if (opts.auto !== false) {
        timer = setTimeout(() => {
          const out = opts.stdoutFor?.(spec, index) ?? defaultStdout(kind, `ok-${index}`);
          for (const cb of listeners) cb(out);
          finish(opts.exitCodeFor?.(spec, index) ?? 0);
        }, opts.delayMs ?? 5);
      }
      return fake;
    },
  };
  return { host, specs, children };
}

function defaultStdout(kind: "pi" | "freehand", text: string): string {
  if (kind === "pi") {
    return (
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
          usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },
        },
      }) + "\n"
    );
  }
  return (
    JSON.stringify({ type: "session", schema: 1, id: `fh-sess-${text}` }) +
    "\n" +
    JSON.stringify({ type: "text", delta: text }) +
    "\n" +
    JSON.stringify({
      type: "result",
      status: "done",
      summary: text,
      model: "fh-default-model",
      usage: {
        input_tokens: 100,
        cached_tokens: 30,
        cache_write_tokens: 10,
        output_tokens: 20,
        cost_usd: 0,
      },
    }) +
    "\n"
  );
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-fh-engine-"));
  const storage = new Storage(join(dir, "store"), join(dir, "repo"));
  return { dir, storage, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function idOf(out: unknown): string {
  return out !== null &&
    typeof out === "object" &&
    "taskId" in out &&
    typeof (out as { taskId?: unknown }).taskId === "string"
    ? (out as { taskId: string }).taskId
    : "";
}

function baseDeps(
  registry: TaskRegistry,
  piHost: ChildHost,
  extra: Partial<EngineDeps> = {},
): EngineDeps {
  return {
    registry,
    host: piHost,
    machineReader: machine(),
    hostMode: "long-lived",
    isGitRepo: () => false,
    sessionModel: () => "session/model",
    childHasExtension: true,
    verifyRunner: () => Promise.resolve({ exitCode: 0, output: "" }),
    ...extra,
  };
}

test("开关 OFF 全 pi 金样本：argv / cwd / 初始 TaskRecord 键集合 / 结果文本与无 freehand 引擎 deep-equal", async () => {
  const runOne = async (withSwitchDeps: boolean) => {
    const { dir: _dir, storage, cleanup } = tempEnv();
    try {
      const pi = makeFakeHost("pi");
      const fh = makeFakeHost("freehand");
      const registry = new TaskRegistry();
      const initialKeys: string[][] = [];
      registry.subscribe((next, prev) => {
        if (!prev) initialKeys.push(Object.keys(next).sort());
      });
      let preflightCalls = 0;
      const engine = new TaskEngine(
        baseDeps(registry, pi.host, {
          storage,
          ...(withSwitchDeps
            ? {
                freehandHost: fh.host,
                freehandEnabled: () => false,
                freehandPreflight: async () => {
                  await Promise.resolve();
                  preflightCalls += 1;
                  return { ok: true };
                },
              }
            : {}),
        }),
      );
      const out = await engine.dispatch({
        task: "普通 pi 任务",
        why: "理由",
        readOnly: "strict",
        usageBudget: { maxUsd: 2 },
        thinkingLevel: "high",
      });
      await engine.shutdown();
      return {
        piSpecs: pi.specs.map((s) => ({ argv: s.argv, cwd: s.cwd })),
        initialKeys,
        preflightCalls,
        fhLaunches: fh.specs.length,
        status: "status" in out ? out.status : "",
        text: "text" in out ? out.text : "",
        recordKeys: Object.keys(registry.list()[0]!).sort(),
        recordModel: registry.list()[0]?.model,
        recordBudget: registry.list()[0]?.budget,
        recordThinking: registry.list()[0]?.thinking,
      };
    } finally {
      cleanup();
    }
  };
  const baseline = await runOne(false);
  const switchedOff = await runOne(true);
  assert.equal(baseline.preflightCalls, 0);
  assert.equal(switchedOff.preflightCalls, 0, "开关 OFF 不做任何预检 IO");
  assert.equal(switchedOff.fhLaunches, 0);
  assert.deepEqual(switchedOff, baseline);
});

test("参数不合适但 Freehand 健康：只派 Freehand 且 pi launch 为 0，跳过项不进 argv/prompt/预算/黑板/审计", async () => {
  const { dir: _dir, storage, cleanup } = tempEnv();
  try {
    mkdirSync(dirname(storage.playbookPath()), { recursive: true });
    writeFileSync(storage.playbookPath(), "- [manual] 历史经验\n", "utf8");
    const pi = makeFakeHost("pi");
    const fh = makeFakeHost("freehand");
    const decisions: string[] = [];
    const engine = new TaskEngine(
      baseDeps(new TaskRegistry(), pi.host, {
        storage,
        freehandHost: fh.host,
        freehandEnabled: () => true,
        freehandPreflight: () => Promise.resolve({ ok: true }),
        onBackendDecision: (d) => decisions.push(d.yellowText),
      }),
    );
    const raw: DispatchInput & { auditOnComplete?: boolean } = {
      task: "带一堆 Freehand 不接的参数",
      readOnly: "strict",
      projectContext: "none",
      allowScripts: true,
      blackboard: true,
      usageBudget: { maxUsd: 5, maxTokens: 10000 },
      auditOnComplete: true,
      thinkingLevel: "minimal",
      model: "provider/model:high",
    };
    const handle = await engine.dispatch(raw);
    assert.equal(handle.status, "queued");
    const id = "taskId" in handle ? handle.taskId : "";
    await waitFor(() => engine.registry.get(id)?.status === "succeeded");
    await engine.shutdown();

    assert.equal(fh.specs.length, 1);
    assert.equal(pi.specs.length, 0, "piHost 调用次数必须为 0（参数不合适绝不偷降级 pi）");
    const rec = engine.registry.get(id)!;
    assert.equal(rec.backend, "freehand");
    assert.deepEqual(rec.skippedParams, [
      "readOnly",
      "projectContext",
      "allowScripts",
      "blackboard",
      "usageBudget",
      "thinkingLevel",
      "model",
    ]);
    assert.equal("fallbackReason" in rec, false, "skipped 与 fallbackReason 互斥");
    assert.equal(rec.budget, undefined);
    assert.equal(rec.blackboard, undefined);
    assert.equal(existsSync(storage.blackboardsDir), false, "不创建磁盘黑板目录");
    assert.equal(rec.playbook, undefined, "Freehand 默认不注入 playbook");
    assert.equal(rec.model, "fh-default-model", "终态用 result.model 回填");
    assert.equal(rec.cache, undefined);
    assert.equal("cache" in rec, false, "observedTurns 空时省略 cache 键");
    assert.equal(rec.usage?.input, 60);
    assert.equal(rec.usage?.cacheRead, 30);
    assert.equal(rec.usage?.cost, undefined);
    assert.equal(rec.externalRef?.externalId, "fh-sess-ok-0");

    const spec = fh.specs[0]!;
    assert.deepEqual(spec.argv, ["freehand-stub", "-p", "-", "--json"]);
    assert.ok(spec.stdinText?.includes(raw.task));
    assert.equal(spec.stdinText?.includes("<pi-dispatch-playbook>"), false);
    assert.equal("cwd" in spec, true, "非隔离 Freehand workCwd 显式写入 cwd");
    assert.ok(
      decisions[0]?.includes("可写模式") && decisions[0]?.includes("无 token/USD 预算上限"),
    );
    assert.equal(existsSync(storage.recordPath(id)), true);
  } finally {
    cleanup();
  }
});

test("精确映射 thinkingLevel 与正常 model 传 --effort/--model 并记 freehandEffort；显式 playbook:true 注入", async () => {
  const { storage, cleanup } = tempEnv();
  try {
    mkdirSync(dirname(storage.playbookPath()), { recursive: true });
    writeFileSync(storage.playbookPath(), "- [manual] 经验条目\n", "utf8");
    const pi = makeFakeHost("pi");
    const fh = makeFakeHost("freehand");
    const engine = new TaskEngine(
      baseDeps(new TaskRegistry(), pi.host, {
        storage,
        freehandHost: fh.host,
        freehandEnabled: () => true,
        freehandPreflight: () => Promise.resolve({ ok: true }),
      }),
    );
    const out = await engine.dispatch({
      task: "显式模型与档位",
      model: "provider/good-model",
      thinkingLevel: "high",
      playbook: true,
    } as DispatchInput);
    const id = "taskId" in out ? out.taskId : "";
    await waitFor(() => engine.registry.get(id)?.status === "succeeded");
    await engine.shutdown();
    assert.deepEqual(fh.specs[0]!.argv, [
      "freehand-stub",
      "-p",
      "-",
      "--json",
      "--model",
      "provider/good-model",
      "--effort",
      "high",
    ]);
    assert.equal(engine.registry.get(id)?.freehandEffort, "high");
    assert.equal(engine.registry.get(id)?.skippedParams, undefined);
    assert.ok(fh.specs[0]!.stdinText?.includes("<pi-dispatch-playbook>"));
    assert.equal(pi.specs.length, 0);
  } finally {
    cleanup();
  }
});

test("Freehand 本体预检异常：自动降级 pi 并给原始未净化参数（strict/预算/黑板/model/档位），不写 skippedParams", async () => {
  const { storage, cleanup } = tempEnv();
  try {
    const pi = makeFakeHost("pi");
    const fh = makeFakeHost("freehand");
    const decisions: Array<{
      fallbackReason?: string;
      skippedParams: string[];
      yellowText: string;
    }> = [];
    const engine = new TaskEngine(
      baseDeps(new TaskRegistry(), pi.host, {
        storage,
        freehandHost: fh.host,
        freehandEnabled: () => true,
        freehandPreflight: () => Promise.resolve({ ok: false, reason: "P3 config.json 损坏" }),
        onBackendDecision: (d) => decisions.push(d),
      }),
    );
    const out = await engine.dispatch({
      task: "降级也要完整参数",
      readOnly: "strict",
      usageBudget: { maxUsd: 3 },
      blackboard: true,
      thinkingLevel: "low",
    });
    const id = "taskId" in out ? out.taskId : "";
    await waitFor(() => engine.registry.get(id)?.status === "succeeded");
    await engine.shutdown();

    assert.equal(fh.specs.length, 0);
    assert.equal(pi.specs.length, 1);
    const rec = engine.registry.get(id)!;
    assert.equal(rec.backend, "pi");
    assert.equal(rec.requestedBackend, "freehand");
    assert.equal(rec.fallbackReason, "P3 config.json 损坏");
    assert.equal("skippedParams" in rec, false);
    assert.ok(rec.budget && rec.budget.maxUsd === 3);
    assert.ok(rec.blackboard, "预算与黑板交给 pi 原生执行");
    assert.equal(rec.model, "session/model");
    assert.ok(pi.specs[0]!.argv.includes("--tools"), "pi strict 工具收窄保留");
    assert.ok(pi.specs[0]!.argv.some((a) => a.includes("session/model:low")));
    assert.equal(decisions.length, 1);
    assert.deepEqual(decisions[0]!.skippedParams, []);
    assert.ok(decisions[0]!.yellowText.includes("已自动降级 pi 并保留原参数"));
  } finally {
    cleanup();
  }
});

test("非 done exitCode=0 的 Freehand 终态判 failed（stopped_max_cost），正文取最后非空段", async () => {
  const pi = makeFakeHost("pi");
  const fh = makeFakeHost("freehand", {
    stdoutFor: () =>
      [
        { type: "session", schema: 1, id: "s-stop" },
        { type: "text", delta: "半成品" },
        {
          type: "result",
          status: "stopped_max_cost",
          summary: "成本上限停",
          model: "m",
          usage: { input_tokens: 10, output_tokens: 3 },
        },
      ]
        .map((o) => JSON.stringify(o))
        .join("\n") + "\n",
    exitCodeFor: () => 0,
  });
  const engine = new TaskEngine(
    baseDeps(new TaskRegistry(), pi.host, {
      freehandHost: fh.host,
      freehandEnabled: () => true,
      freehandPreflight: () => Promise.resolve({ ok: true }),
    }),
  );
  const out = await engine.dispatch({ task: "会被预算停但 rc 0" });
  const id = idOf(out);
  await waitFor(() => engine.registry.get(id)?.status === "failed");
  assert.equal(engine.registry.get(id)?.status, "failed");
  await engine.shutdown();
});

test("通用结构/安全闸优先拒单（拒单不跳过不降级，0 spawn 0 record）；Freehand 放行 -/@ 开头正文", async () => {
  const pi = makeFakeHost("pi");
  const fh = makeFakeHost("freehand");
  const engine = new TaskEngine(
    baseDeps(new TaskRegistry(), pi.host, {
      freehandHost: fh.host,
      freehandEnabled: () => true,
      freehandPreflight: () => Promise.resolve({ ok: true }),
      maxDepth: 1,
    }),
  );
  const invalids: DispatchInput[] = [
    { task: "   " },
    { task: "has\0nul" },
    { task: "字".repeat(30_000) }, // UTF-8 > 64KiB
    { task: "ok", dependsOn: ["../bad"] },
    { task: "ok", dependsOn: "x" as never },
    { task: "ok", dependsOn: ["missing-id"] },
    { task: "ok", doneWhen: [{ criterion: 123 as never }] },
    { task: "ok", isolation: "worktree" }, // 非 git 仓
    { task: "ok", allowScripts: "yes" as never },
  ];
  for (const input of invalids) {
    const r = await engine.dispatch(input);
    assert.equal(r.status, "rejected", JSON.stringify(input).slice(0, 60));
  }
  assert.equal(fh.specs.length + pi.specs.length, 0, "非法任务 0 spawn");
  assert.equal(engine.registry.list().length, 0, "非法任务 0 record");

  for (const task of ["-dash 开头走 stdin", "@file 开头走 stdin"]) {
    const out = await engine.dispatch({ task });
    assert.notEqual(out.status, "rejected", task);
  }
  await waitFor(
    () => fh.specs.length === 2 && engine.registry.list().every((r) => r.status === "succeeded"),
  );
  await engine.shutdown();
  assert.equal(pi.specs.length, 0);

  // 开关 OFF 时 - 与 @ 仍被 pi argv 闸拒绝
  const piOff = makeFakeHost("pi");
  const offEngine = new TaskEngine(baseDeps(new TaskRegistry(), piOff.host));
  assert.equal((await offEngine.dispatch({ task: "-dash" })).status, "rejected");
  assert.equal((await offEngine.dispatch({ task: "@file" })).status, "rejected");
  await offEngine.shutdown();
});

test("受理快照铁律 + Freehand 槽满不堵 pi：排队后 /freehand off 不改已排队后端", async () => {
  const pi = makeFakeHost("pi", { auto: false });
  const fh = makeFakeHost("freehand", { auto: false });
  let enabled = true;
  const engine = new TaskEngine(
    baseDeps(new TaskRegistry(), pi.host, {
      freehandHost: fh.host,
      freehandEnabled: () => enabled,
      freehandPreflight: () => Promise.resolve({ ok: true }),
      freehandMaxConcurrent: 1,
    }),
  );
  const h1 = await engine.dispatch({ task: "FH 1", readOnly: "strict" });
  const h2 = await engine.dispatch({ task: "FH 2 排队", usageBudget: { maxTokens: 500 } });
  await waitFor(() => engine.registry.get(idOf(h1))?.status === "running");
  assert.equal(engine.registry.get(idOf(h2))?.status, "queued");
  await waitFor(() => fh.specs.length === 1);
  assert.equal(fh.specs.length, 1, "Freehand maxConcurrent=1 槽满只排第二单");
  assert.equal(engine.registry.get(idOf(h2))?.backend, "freehand");

  // Freehand 槽满时 pi 任务照常启动不堵
  const p1 = await engine.dispatch({ task: "pi 插队正常起" }, { forceBackend: "pi" });
  await waitFor(() => pi.specs.length === 1 && engine.registry.get(idOf(p1))?.status === "running");
  assert.equal(pi.specs.length, 1, "Freehand 槽满不堵 pi");

  // 拨 off 后，已排队 h2 快照仍是 Freehand
  enabled = false;
  fh.children[0]!.finish(0);
  // 让假 FH1 输出结果再结束
  fh.children[0]!.finish(0);
  // auto:false 没有推 stdout，resolve-exit 会因 rc=0 判 succeeded；推不出正文无妨
  await waitFor(() => engine.registry.get(idOf(h2))?.status === "running");
  assert.equal(fh.specs.length, 2, "排队的 Freehand 快照后端不随开关 off 改成 pi");
  assert.equal(pi.specs.length, 1);
  assert.deepEqual(engine.registry.get(idOf(h2))?.skippedParams, ["usageBudget"]);

  pi.children[0]!.finish(0);
  fh.children[1]!.finish(0);
  await waitFor(() =>
    Boolean(
      engine.registry.get(idOf(h2)) &&
      ["succeeded", "failed", "canceled"].includes(engine.registry.get(idOf(h2))!.status),
    ),
  );
  await engine.shutdown();
});

test("受理快照：预检通过后排队期间二进制坏掉不重判预检，spawn/运行失败如实 failed 不重派 pi", async () => {
  const pi = makeFakeHost("pi");
  const fh = makeFakeHost("freehand", {
    stdoutFor: () => "",
    exitCodeFor: () => 2,
  });
  let preflightCalls = 0;
  const engine = new TaskEngine(
    baseDeps(new TaskRegistry(), pi.host, {
      freehandHost: fh.host,
      freehandEnabled: () => true,
      freehandPreflight: async () => {
        await Promise.resolve();
        preflightCalls += 1;
        return { ok: true };
      },
    }),
  );
  const out = await engine.dispatch({ task: "运行期失败不重派" });
  await waitFor(() => engine.registry.get(idOf(out))?.status === "failed");
  assert.equal(engine.registry.get(idOf(out))?.status, "failed");
  assert.equal(fh.specs.length, 1);
  assert.equal(pi.specs.length, 0);
  assert.equal(preflightCalls, 1);
  await engine.shutdown();
});

test("Freehand maxRounds=0（verify 失败也不返工），verify cwd 与 spawn cwd 同为 sessionCwd，cache 省略", async () => {
  const sessionDir = mkdtempSync(join(tmpdir(), "dispatch-fh-sessioncwd-"));
  try {
    const pi = makeFakeHost("pi");
    const fh = makeFakeHost("freehand");
    const verifyCwds: string[] = [];
    const engine = new TaskEngine(
      baseDeps(new TaskRegistry(), pi.host, {
        freehandHost: fh.host,
        freehandEnabled: () => true,
        freehandPreflight: () => Promise.resolve({ ok: true }),
        sessionCwd: sessionDir,
        repoRoot: "/different/repo-root",
        acceptanceMaxRounds: 2,
        verifyRunner: async (_cmd, opts) => {
          await Promise.resolve();
          verifyCwds.push(opts.cwd);
          return { exitCode: 1, output: "fail" };
        },
      }),
    );
    const out = await engine.dispatch({
      task: "验收失败不自动返工",
      doneWhen: [{ criterion: "过测试", verify: "npm test" }],
    });
    await waitFor(() => engine.registry.get(idOf(out))?.status === "succeeded");
    assert.equal(
      engine.registry.get(idOf(out))?.status,
      "succeeded",
      "verify 失败不改退出码终态但 acceptance 记未过",
    );
    assert.equal(fh.specs.length, 1, "Freehand maxRounds=0 只跑一轮 child");
    assert.equal(fh.specs[0]!.cwd, sessionDir);
    assert.deepEqual(verifyCwds, [sessionDir]);
    const rec = engine.registry.get("taskId" in out ? out.taskId : "")!;
    assert.equal(rec.acceptance?.passed, false);
    assert.equal(rec.cache, undefined);
    await engine.shutdown();
  } finally {
    rmSync(sessionDir, { recursive: true, force: true });
  }
});

test("Freehand stop 发 SIGINT、steer 拒 Freehand 不影响 pi、shutdown 对 Freehand SIGINT 对 pi SIGTERM", async () => {
  const { storage, cleanup } = tempEnv();
  try {
    const pi = makeFakeHost("pi", { auto: false });
    const fh = makeFakeHost("freehand", { auto: false });
    const engine = new TaskEngine(
      baseDeps(new TaskRegistry(), pi.host, {
        storage,
        freehandHost: fh.host,
        freehandEnabled: () => false,
      }),
    );
    // Freehand 任务用 forceBackend
    const hF = await engine.dispatch({ task: "FH steer stop" }, { forceBackend: "freehand" });
    const hP = await engine.dispatch({ task: "PI steer stop" }, { forceBackend: "pi" });
    await waitFor(() => fh.specs.length === 1 && pi.specs.length === 1);
    await waitFor(
      () =>
        engine.registry.get(idOf(hF))?.status === "running" &&
        engine.registry.get(idOf(hP))?.status === "running",
    );

    const steerF = await engine.steer(idOf(hF), "改方向");
    assert.equal(steerF.ok, false);
    if (!steerF.ok) assert.match(steerF.error, /Freehand/);
    const steerP = await engine.steer(idOf(hP), "pi 可以转向");
    assert.equal(steerP.ok, true, "pi steer 不受影响");

    await engine.stop(idOf(hF), "用户叫停");
    assert.deepEqual(fh.children[0]!.signals, ["SIGINT"]);
    await waitFor(() => engine.registry.get(idOf(hF))?.status === "canceled");

    // 再起一个 FH 测 shutdown SIGINT
    const hF2 = await engine.dispatch({ task: "shutdown 测" }, { forceBackend: "freehand" });
    await waitFor(
      () => fh.children.length === 2 && engine.registry.get(idOf(hF2))?.status === "running",
    );
    await engine.shutdown();
    assert.deepEqual(fh.children[1]!.signals, ["SIGINT"]);
    assert.deepEqual(pi.children[0]!.signals, ["SIGTERM"]);
  } finally {
    cleanup();
  }
});

test("Freehand output.log 写正文供直读，trace.jsonl 脱敏写盘；deliverablePatch notes 语义不被诊断污染", async () => {
  const { storage, cleanup } = tempEnv();
  const secret = "fh-test-secret-" + "value123";
  const prev = process.env.FH_TEST_SECRET;
  process.env.FH_TEST_SECRET = secret;
  try {
    const body = "这是交付正文，包含 fenced 报告";
    const fh = makeFakeHost("freehand", {
      stdoutFor: () =>
        [
          { type: "session", schema: 1, id: "sess-trace-1" },
          { type: "tool_start", name: "bash", args: { command: `echo ${secret} > /tmp/x` } },
          { type: "tool_end", name: "bash", result: `bash: blocked by hook: ${secret}` },
          {
            type: "result",
            status: "done",
            summary: body,
            model: "observed-model",
            usage: { input_tokens: 5, output_tokens: 2 },
          },
        ]
          .map((o) => JSON.stringify(o))
          .join("\n") + "\n",
      stderrFor: () =>
        "This folder is not trusted, so its AGENTS.md and project skills are left out. To load them, run `freehand` here once and trust the folder.\n",
    });
    const pi = makeFakeHost("pi");
    const engine = new TaskEngine(
      baseDeps(new TaskRegistry(), pi.host, {
        storage,
        freehandHost: fh.host,
        freehandEnabled: () => true,
        freehandPreflight: () => Promise.resolve({ ok: true }),
      }),
    );
    const out = await engine.dispatch({ task: "落盘与脱敏" });
    const id = "taskId" in out ? out.taskId : "";
    await waitFor(() => engine.registry.get(id)?.status === "succeeded");
    const rec = engine.registry.get(id)!;
    assert.equal(readFileSync(rec.outputPath!, "utf8"), body);
    assert.equal(await engine.readOutput(id), body);
    assert.equal(rec.traceTruncated, false);
    assert.ok(rec.tracePath && existsSync(rec.tracePath));
    const trace = readFileSync(rec.tracePath!, "utf8");
    assert.equal(trace.includes(secret), false, "trace.jsonl 不含 env secret 原文");
    assert.ok(trace.includes("[REDACTED]"));
    assert.equal(rec.projectInstructionsApplied, false, "未信任告警记 false 但不触发降级 pi");
    assert.equal(pi.specs.length, 0);
    assert.equal(
      rec.diagnosticNotes?.some((n) => n.includes("bash 未执行")),
      true,
    );
    assert.ok(
      rec.notes === undefined || rec.notes.every((n) => !n.includes("bash 未执行")),
      "diagnosticNotes 不混进判词 notes",
    );
    await engine.shutdown();
  } finally {
    if (prev === undefined) delete process.env.FH_TEST_SECRET;
    else process.env.FH_TEST_SECRET = prev;
    cleanup();
  }
});

test("registry attach-runtime 可写观测字段且 isRestorableRecord 校验新字段形状", async () => {
  const registry = new TaskRegistry();
  await registry.submit({
    kind: "spawn",
    record: { id: "rt-1", status: "queued", task: "t" },
  });
  const r = await registry.submit({
    kind: "attach-runtime",
    id: "rt-1",
    ownedProcess: { pid: 1234, processStartMs: 1000, commandSignature: "freehand -p --json" },
    externalRef: { externalId: "s1" },
    traceTruncated: true,
  });
  assert.equal(r.record.ownedProcess?.pid, 1234);
  assert.equal(r.record.traceTruncated, true);
});

test("适配层集成：真 stub Freehand 二进制过 P1-P4、stdin 跑完、工具返回后端行、auditOnComplete 进 opted 附快照审查", async () => {
  const { default: piDispatchEntry, AUDIT_COMPLETION_DETAILS_KIND_FOR_TEST } =
    await import("../src/index.ts").then(async (m) => ({
      default: m.default,
      AUDIT_COMPLETION_DETAILS_KIND_FOR_TEST: (await import("../src/core/notifications.ts"))
        .AUDIT_COMPLETION_DETAILS_KIND,
    }));
  void AUDIT_COMPLETION_DETAILS_KIND_FOR_TEST;
  const home = mkdtempSync(join(tmpdir(), "dispatch-fh-adapter-home-"));
  const prevHome = process.env.HOME;
  const prevDepth = process.env.PI_DISPATCH_DEPTH;
  process.env.HOME = home;
  delete process.env.PI_DISPATCH_DEPTH;
  try {
    const stub = join(home, "fh-tool-stub.mjs");
    writeFileSync(
      stub,
      [
        `#!${process.execPath}`,
        "const a = process.argv.slice(2);",
        'if (a.includes("--version")) { console.log("freehand 0.2.2"); process.exit(0); }',
        'if (a.includes("--help")) { console.log("-p, --print  --json  --effort"); process.exit(0); }',
        "let s = '';",
        "process.stdin.on('data', (c) => { s += String(c); });",
        "process.stdin.on('end', () => {",
        '  if (!s.includes("适配层真子进程")) process.exit(9);',
        '  console.log(JSON.stringify({ type: "session", schema: 1, id: "stub-sess-001" }));',
        '  console.log(JSON.stringify({ type: "tool_start", name: "bash", args: { command: "echo x > blocked.txt" } }));',
        '  console.log(JSON.stringify({ type: "tool_end", name: "bash", result: "bash: blocked by hook: policy" }));',
        '  console.error("This folder is not trusted, so its AGENTS.md and project skills are left out.");',
        '  console.log(JSON.stringify({ type: "text", delta: "stub 正文" }));',
        '  console.log(JSON.stringify({ type: "result", status: "done", summary: "stub 正文", model: "stub-model", usage: { input_tokens: 20, cached_tokens: 5, cache_write_tokens: 0, output_tokens: 4 } }));',
        "});",
      ].join("\n"),
      "utf8",
    );
    chmodSync(stub, 0o755);
    const cfgDir = join(home, ".pi", "dispatch");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, "config.json"),
      JSON.stringify({ version: 1, freehand: { enabled: true, executable: stub } }),
    );

    const tools = new Map<
      string,
      {
        execute: (
          id: string,
          args: Record<string, unknown>,
        ) => Promise<{ content: Array<{ text: string }> }>;
      }
    >();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
    const notifications: Array<{ text: string; level: string }> = [];
    const sentMessages: Array<{ content?: string; details?: unknown }> = [];
    const fakePi = {
      registerTool(def: {
        name: string;
        execute: (
          id: string,
          args: Record<string, unknown>,
        ) => Promise<{ content: Array<{ text: string }> }>;
      }) {
        tools.set(def.name, def);
      },
      registerCommand(
        name: string,
        def: { handler: (args: string, ctx: unknown) => Promise<void> },
      ) {
        commands.set(name, def);
      },
      registerMarkdownTransformer() {},
      registerEntryRenderer() {},
      on(event: string, cb: (ev: unknown, ctx: unknown) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(cb);
        handlers.set(event, list);
        return () => {};
      },
      appendEntry() {},
      sendMessage(message: { content?: string; details?: unknown }) {
        sentMessages.push(message);
        return Promise.resolve();
      },
    };
    piDispatchEntry(fakePi as never);
    assert.ok(commands.has("freehand"), "depth 0 注册 /freehand");

    const projectDir = join(home, "proj");
    mkdirSync(join(projectDir, ".git"), { recursive: true });
    const ctx = {
      hasUI: true,
      mode: "rpc",
      cwd: projectDir,
      ui: {
        notify: (text: string, level: string) => notifications.push({ text, level }),
        setWidget() {},
        setStatus() {},
      },
      modelRegistry: { getAll: () => [] },
    };
    for (const cb of handlers.get("session_start") ?? []) await cb({}, ctx);

    const fhTool = tools.get("dispatch_task")!;
    const t0 = Date.now();
    const first = await fhTool.execute("call-1", {
      taskDescription: "适配层真子进程",
      readOnly: "strict",
      usageBudget: { maxUsd: 2 },
      auditOnComplete: true,
    });
    assert.ok(Date.now() - t0 < 15000);
    const firstText = first.content[0]!.text;
    const noteAt = firstText.lastIndexOf("\n后端：");
    const parsedFirst = JSON.parse(noteAt >= 0 ? firstText.slice(0, noteAt) : firstText);
    assert.equal(parsedFirst.status, "queued");
    const taskId = parsedFirst.taskId as string;
    assert.ok(first.content[0]!.text.includes("\n后端：freehand（beta）"), first.content[0]!.text);
    assert.ok(first.content[0]!.text.includes("已跳过参数"));

    const listTool = tools.get("dispatch_list")!;
    let row: Record<string, unknown> | undefined;
    for (let i = 0; i < 200; i++) {
      const listed = JSON.parse((await listTool.execute("list-1", {})).content[0]!.text) as {
        records: Array<Record<string, unknown>>;
      };
      row = listed.records.find((r) => r.id === taskId);
      if (row && ["succeeded", "failed", "canceled", "lost"].includes(String(row.status))) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(row?.status, "succeeded", JSON.stringify(row));
    assert.equal(row?.backend, "freehand");
    assert.deepEqual(row?.skippedParams, ["readOnly", "usageBudget"]);
    assert.equal(
      row?.projectInstructionsApplied,
      false,
      "未信任 stderr 落 projectInstructionsApplied=false",
    );
    assert.ok(
      Array.isArray(row?.diagnosticNotes) &&
        row.diagnosticNotes.length > 0 &&
        row.diagnosticNotes.length <= 3 &&
        row.diagnosticNotes.every((n) => typeof n === "string" && n.length <= 120),
      `dispatch_list 带精简 diagnosticNotes：${JSON.stringify(row?.diagnosticNotes)}`,
    );
    let untrustedNotice = false;
    for (let i = 0; i < 40; i++) {
      untrustedNotice = sentMessages.some(
        (m) =>
          typeof m.content === "string" &&
          m.content.includes("项目 AGENTS.md/技能未加载（目录未信任）"),
      );
      if (untrustedNotice) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(untrustedNotice, true, "终态通知正文带目录未信任提示");
    let auditDetailsMsg: { details?: unknown } | undefined;
    for (let i = 0; i < 80; i++) {
      auditDetailsMsg = sentMessages.find(
        (m) =>
          (m.details as { kind?: string } | undefined)?.kind ===
          AUDIT_COMPLETION_DETAILS_KIND_FOR_TEST,
      );
      if (auditDetailsMsg) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(
      auditDetailsMsg !== undefined,
      "Freehand 传 auditOnComplete:true 时完成通知附快照审查 details",
    );
    const dObj = auditDetailsMsg?.details as { tasks?: Array<Record<string, unknown>> } | undefined;
    const auditTasks = dObj?.tasks ?? [];
    const matched = auditTasks.find((t) => t.taskId === taskId);
    assert.ok(matched !== undefined, "details.tasks 包含该 Freehand 任务");
    assert.equal(matched.backend, "freehand");

    // 未传 auditOnComplete 的第二个 Freehand 任务不进 opted（不再产生第二条带 details 的新通知任务）
    sentMessages.length = 0;
    const secondCall = await fhTool.execute("call-2-plain", {
      taskDescription: "适配层真子进程 不授权审计",
    });
    const sText = secondCall.content[0]!.text;
    const sAt = sText.lastIndexOf("\n后端：");
    const p2 = JSON.parse(sAt >= 0 ? sText.slice(0, sAt) : sText) as { taskId: string };
    await new Promise((r) => setTimeout(r, 500));
    const detailsForPlain = sentMessages.filter((m) => {
      const ds = m.details as { kind?: string; tasks?: Array<{ taskId?: string }> } | undefined;
      return (
        ds?.kind === AUDIT_COMPLETION_DETAILS_KIND_FOR_TEST &&
        ds.tasks?.some((t) => t.taskId === p2.taskId)
      );
    });
    assert.equal(detailsForPlain.length, 0, "未授权 auditOnComplete 的 Freehand 任务不附 details");

    // /freehand 命令会话覆盖：off 后 status 报关闭
    await commands.get("freehand")!.handler("off", ctx);
    assert.ok(notifications.some((n) => n.text.includes("已关闭")));
    await commands.get("freehand")!.handler("status", ctx);
    assert.ok(notifications.some((n) => n.text.includes("关闭") && n.text.includes(stub)));

    for (const cb of handlers.get("session_shutdown") ?? []) await cb({}, ctx);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevDepth === undefined) delete process.env.PI_DISPATCH_DEPTH;
    else process.env.PI_DISPATCH_DEPTH = prevDepth;
    rmSync(home, { recursive: true, force: true });
  }
});

function nonExitingFreehandHost(fh: ReturnType<typeof makeFakeHost>, exitOnSignal: boolean) {
  const signalsByHandle: NodeJS.Signals[][] = [];
  const wrapped: ChildHost = {
    ...fh.host,
    launch: (spec) => {
      const base = fh.host.launch(spec);
      const signals: NodeJS.Signals[] = [];
      signalsByHandle.push(signals);
      const proxy: ChildHandle = {
        pid: base.pid,
        onOutput: (cb) => base.onOutput(cb),
        onExit: (cb) => base.onExit(cb),
        kill: (sig) => {
          signals.push(sig);
          if (exitOnSignal) base.kill(sig);
        },
      };
      return proxy;
    },
  };
  return { host: wrapped, signalsByHandle };
}

test("Freehand shutdown：SIGINT 不退出时宽限到期调用进程树兜底并把 stopping 记录收尾取消", async () => {
  const pi = makeFakeHost("pi");
  const fh = makeFakeHost("freehand", { auto: false });
  const wrapped = nonExitingFreehandHost(fh, false);
  const treeCalls: Array<{ pid: number; fixed?: readonly number[] }> = [];
  const capturedFrom: number[] = [];
  const engine = new TaskEngine(
    baseDeps(new TaskRegistry(), pi.host, {
      freehandHost: wrapped.host,
      freehandEnabled: () => true,
      freehandPreflight: () => Promise.resolve({ ok: true }),
      freehandStopGraceMs: 20,
      captureTreeTargets: (pid) => {
        capturedFrom.push(pid);
        return Promise.resolve([pid + 500, pid]);
      },
      terminateTree: (pid, fixed) => {
        treeCalls.push({ pid, fixed });
        return Promise.resolve();
      },
    }),
  );
  const out = await engine.dispatch({ task: "卡死在工具里的 Freehand" });
  const id = idOf(out);
  for (let i = 0; i < 100 && engine.registry.get(id)?.status !== "running"; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  await waitFor(() => wrapped.signalsByHandle.length === 1);
  await engine.shutdown();
  assert.deepEqual(wrapped.signalsByHandle[0], ["SIGINT"], "shutdown 立即给 Freehand 发 SIGINT");
  assert.equal(engine.registry.get(id)?.status, "stopping", "未响应 SIGINT 时仍在 stopping");
  assert.deepEqual(treeCalls, [], "宽限到期前不提前强杀");
  await new Promise((r) => setTimeout(r, 80));
  const rootPid = capturedFrom[0]!;
  assert.ok(rootPid > 0);
  assert.deepEqual(
    treeCalls,
    [{ pid: rootPid, fixed: [rootPid + 500, rootPid] }],
    "宽限后调用了整树兜底且带事前快照名单",
  );
  assert.equal(
    engine.registry.get(id)?.status,
    "canceled",
    "stopping 记录被收尾成取消终态而非永久挂着",
  );
});

test("Freehand stop：根收到 SIGINT 立即退出、#children 已清后，宽限兜底仍按固定名单清 detached 后代", async () => {
  const pi = makeFakeHost("pi");
  const fh = makeFakeHost("freehand", { auto: false });
  const wrapped = nonExitingFreehandHost(fh, true); // 根收到 SIGINT 立即退出
  const treeCalls: Array<{ pid: number; fixed?: readonly number[] }> = [];
  const engine = new TaskEngine(
    baseDeps(new TaskRegistry(), pi.host, {
      freehandHost: wrapped.host,
      freehandEnabled: () => true,
      freehandPreflight: () => Promise.resolve({ ok: true }),
      freehandStopGraceMs: 20,
      captureTreeTargets: () => Promise.resolve([99001]), // stop 那一刻抓到的 detached sleep PID
      terminateTree: (pid, fixed) => {
        treeCalls.push({ pid, fixed });
        return Promise.resolve();
      },
    }),
  );
  const out = await engine.dispatch({ task: "根先退但 detached 残留" });
  const id = idOf(out);
  await waitFor(
    () => engine.registry.get(id)?.status === "running" && wrapped.signalsByHandle.length === 1,
  );
  await engine.stop(id, "用户叫停");
  await waitFor(() => engine.registry.get(id)?.status === "canceled");
  assert.equal(treeCalls.length, 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(treeCalls.length, 1, "根死后兜底没有因 #children.has=false 空放");
  assert.deepEqual(treeCalls[0]!.fixed, [99001], "清理用的是 stop 时预抓的 detached PID 名单");
});

test("受理快照：预检挂起期间调用方改 task/usageBudget/doneWhen，降级 pi 仍用受理时克隆值", async () => {
  const pi = makeFakeHost("pi");
  const fh = makeFakeHost("freehand");
  let preflightStarted = false;
  let resolvePre: (r: { ok: boolean; reason?: string }) => void = () => {};
  const preGate = new Promise<{ ok: boolean; reason?: string }>((r) => {
    resolvePre = r;
  });
  const engine = new TaskEngine(
    baseDeps(new TaskRegistry(), pi.host, {
      freehandHost: fh.host,
      freehandEnabled: () => true,
      freehandPreflight: () => {
        preflightStarted = true;
        return preGate;
      },
    }),
  );
  const budget = { maxUsd: 5 };
  const raw: DispatchInput = {
    task: "受理时的原始任务",
    usageBudget: budget,
    doneWhen: [{ criterion: "原始判据" }],
  };
  const pending = engine.dispatch(raw);
  await waitFor(() => preflightStarted);
  raw.task = "MUTATED_TASK_DURING_PREFLIGHT";
  budget.maxUsd = 0.001;
  raw.doneWhen![0]!.criterion = "MUTATED_CRITERION";
  resolvePre({ ok: false, reason: "P2 --help 失败" });
  await pending;
  await waitFor(() =>
    engine.registry
      .list()
      .some((r) => r.requestedBackend === "freehand" && r.status === "succeeded"),
  );
  const rec = engine.registry.list().find((r) => r.requestedBackend === "freehand")!;
  assert.equal(rec.status, "succeeded");
  assert.equal(rec.backend, "pi");
  assert.equal(rec.task, "受理时的原始任务", "record.task 用受理时快照");
  assert.equal(rec.budget?.maxUsd, 5, "降级 pi 的预算用受理时值而非中途篡改值");
  assert.equal(rec.doneWhen?.[0]?.criterion, "原始判据");
  assert.ok(pi.specs[0]!.argv.join("\n").includes("受理时的原始任务"));
  assert.equal(pi.specs[0]!.argv.join("\n").includes("MUTATED_TASK_DURING_PREFLIGHT"), false);
  await engine.shutdown();
});

test("Freehand trace 截断：原始 stdout 砍头后 traceTruncated=true 且 outputTruncated 如实标记", async () => {
  const { storage, cleanup } = tempEnv();
  try {
    const longDelta = "x".repeat(5000);
    const fh = makeFakeHost("freehand", {
      stdoutFor: () =>
        [
          { type: "text", delta: longDelta },
          { type: "result", status: "done", summary: "短正文交付", model: "m" },
        ]
          .map((o) => JSON.stringify(o))
          .join("\n") + "\n",
    });
    const pi = makeFakeHost("pi");
    const engine = new TaskEngine(
      baseDeps(new TaskRegistry(), pi.host, {
        storage,
        freehandHost: fh.host,
        freehandEnabled: () => true,
        freehandPreflight: () => Promise.resolve({ ok: true }),
        stdoutKeepChars: 128, // 远低于 5000 字符原始流
      }),
    );
    const out = await engine.dispatch({ task: "大流砍头测试" });
    const id = idOf(out);
    await waitFor(() => engine.registry.get(id)?.status === "succeeded");
    const rec = engine.registry.get(id)!;
    assert.equal(rec.traceTruncated, true, "内存砍过头时 traceTruncated 不能写 false");
    assert.equal(rec.outputTruncated, true, "Freehand 也不硬写 outputTruncated=false");
    assert.ok(rec.tracePath && readFileSync(rec.tracePath, "utf8").length < 1000);
    await engine.shutdown();
  } finally {
    cleanup();
  }
});

test("usageBudget：合法预算开关 ON 跳过并派 Freehand，畸形 {hardFactor} 无上限预算由通用闸拒单", async () => {
  const pi = makeFakeHost("pi");
  const fh = makeFakeHost("freehand");
  const engine = new TaskEngine(
    baseDeps(new TaskRegistry(), pi.host, {
      freehandHost: fh.host,
      freehandEnabled: () => true,
      freehandPreflight: () => Promise.resolve({ ok: true }),
    }),
  );
  const good = await engine.dispatch({ task: "合法预算跳过", usageBudget: { maxUsd: 2 } });
  const bad = await engine.dispatch({ task: "畸形预算拒单", usageBudget: { hardFactor: 1.5 } });
  assert.equal(bad.status, "rejected", "无 maxUsd/maxTokens 的畸形预算必须拒单");
  const goodId = idOf(good);
  await waitFor(() => engine.registry.get(goodId)?.status === "succeeded");
  assert.equal(engine.registry.get(goodId)?.backend, "freehand");
  assert.deepEqual(engine.registry.get(goodId)?.skippedParams, ["usageBudget"]);
  assert.equal(engine.registry.get(goodId)?.budget, undefined);
  assert.equal(fh.specs.length, 1, "畸形预算 0 spawn Freehand");
  assert.equal(pi.specs.length, 0, "畸形预算 0 spawn pi（不借降级放行）");
  await engine.shutdown();
});

test("相对路径 executable：预检解析基于 sessionCwd 的绝对真实路径，spawn argv[0] 与之逐字相同", async () => {
  const { realpathSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "fh-rel-exe-"));
  try {
    const stub = join(dir, "fh-rel-stub");
    writeFileSync(
      stub,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "freehand 0.2.9"; exit 0; fi',
        'if [ "$1" = "--help" ]; then echo "-p, --print  --json  --effort"; exit 0; fi',
        "exit 0",
      ].join("\n"),
      "utf8",
    );
    chmodSync(stub, 0o755);
    const fhHome = join(dir, "fh-home");
    const { createFreehandPreflighter } = await import("../src/core/freehand-preflight.ts");
    const preflighter = createFreehandPreflighter(
      { executable: "./fh-rel-stub", envAllow: [], sessionCwd: dir },
      { env: { ...process.env, FREEHAND_HOME: fhHome } },
    );
    const pre = await preflighter.preflight();
    assert.equal(pre.ok, true, pre.ok ? "" : pre.reason);
    const expectedAbs = realpathSync(stub);
    assert.equal(pre.ok && pre.executablePath, expectedAbs);

    const pi = makeFakeHost("pi");
    const fh = makeFakeHost("freehand");
    const recordingHost: ChildHost = {
      ...fh.host,
      buildArgv: (req) =>
        buildFreehandArgv({
          executable: req.executable ?? "fallback-fh",
          ...(req.model ? { model: req.model } : {}),
        }),
      launch: fh.host.launch,
    };
    const engine = new TaskEngine(
      baseDeps(new TaskRegistry(), pi.host, {
        sessionCwd: dir, // 与父进程 process.cwd() 不同，证明基准是 sessionCwd
        freehandHost: recordingHost,
        freehandEnabled: () => true,
        freehandPreflight: (m) => preflighter.preflight(m),
      }),
    );
    const out = await engine.dispatch({ task: "验证相对 executable 同源" });
    const id = idOf(out);
    await waitFor(() => engine.registry.get(id)?.status === "succeeded");
    assert.equal(
      fh.specs[0]!.argv[0],
      expectedAbs,
      "预检 P1/P2 检查路径与实际 spawn argv[0] 逐字相同",
    );
    await engine.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("终态通知：Freehand 目录未信任补未加载提示，普通 pi 通知文本不变", async () => {
  const { NotificationCenter } = await import("../src/core/notifications.ts");
  const { deliver } = await import("../src/index.ts");
  const runDeliver = async (extra: Partial<TaskRecord>): Promise<string> => {
    const registry = new TaskRegistry();
    const nc = new NotificationCenter();
    nc.attach(registry);
    await registry.submit({
      kind: "spawn",
      record: {
        id: extra.backend === "freehand" ? "fh-notice-01" : "pi-notice-01",
        status: "running",
        task: "t",
        ...extra,
      },
    });
    await registry.submit({
      kind: "transition",
      id: extra.backend === "freehand" ? "fh-notice-01" : "pi-notice-01",
      to: "succeeded",
    });
    const sent: Array<{ content?: string }> = [];
    deliver(
      { sendMessage: (m: { content?: string }) => (sent.push(m), Promise.resolve()) } as never,
      nc,
    );
    return sent.map((m) => m.content ?? "").join("\n");
  };
  const fhText = await runDeliver({
    backend: "freehand",
    projectInstructionsApplied: false,
    diagnosticNotes: Array.from({ length: 5 }, (_, i) => `${i}-${"长".repeat(140)}`),
  });
  assert.ok(fhText.includes("项目 AGENTS.md/技能未加载（目录未信任）"), fhText);
  const piText = await runDeliver({ backend: undefined });
  assert.equal(
    piText.includes("项目 AGENTS.md/技能未加载（目录未信任）"),
    false,
    "普通 pi 通知不带未信任提示",
  );

  const { compactDiagnosticNotes } = await import("../src/core/notifications.ts");
  const compacted = compactDiagnosticNotes(
    Array.from({ length: 5 }, (_, i) => `${i}-${"x".repeat(200)}`),
  );
  assert.equal(compacted.length, 3, "最多前 3 条诊断");
  assert.ok(
    compacted.every((s) => s.length <= 120),
    "每条截断到 120 字",
  );
});

test("生产 TUI 接线：参数跳过后 ui.notify 收到 warning 风险黄字且 widget 横幅经 theme.fg(warning) 染色", async () => {
  const { default: piDispatchEntry } = await import("../src/index.ts");
  const { TUI_FREEHAND_STATUS_KEY: fhKey } = await import("../src/core/tui-backend-lines.ts");
  const home = mkdtempSync(join(tmpdir(), "fh-prod-tui-home-"));
  const prevHome = process.env.HOME;
  const prevDepth = process.env.PI_DISPATCH_DEPTH;
  process.env.HOME = home;
  delete process.env.PI_DISPATCH_DEPTH;
  try {
    const stub = join(home, "fh-tool-stub.mjs");
    writeFileSync(
      stub,
      [
        `#!${process.execPath}`,
        "const a = process.argv.slice(2);",
        'if (a.includes("--version")) { console.log("freehand 0.2.2"); process.exit(0); }',
        'if (a.includes("--help")) { console.log("-p, --print  --json  --effort"); process.exit(0); }',
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        '  console.log(JSON.stringify({ type: "session", schema: 1, id: "prod-tui-sess" }));',
        '  console.log(JSON.stringify({ type: "result", status: "done", summary: "完成", model: "m" }));',
        "});",
      ].join("\n"),
      "utf8",
    );
    chmodSync(stub, 0o755);
    mkdirSync(join(home, ".pi", "dispatch"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "dispatch", "config.json"),
      JSON.stringify({ version: 1, freehand: { enabled: true, executable: stub } }),
    );

    const tools = new Map<
      string,
      {
        execute: (
          id: string,
          args: Record<string, unknown>,
        ) => Promise<{ content: Array<{ text: string }> }>;
      }
    >();
    const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
    const notifies: Array<{ message: string; level: string }> = [];
    const widgetCalls: Array<string[] | undefined> = [];
    const statusMap = new Map<string, string | undefined>();
    const themeTokens: string[] = [];
    const fakePi = {
      registerTool(def: {
        name: string;
        execute: (
          id: string,
          args: Record<string, unknown>,
        ) => Promise<{ content: Array<{ text: string }> }>;
      }) {
        tools.set(def.name, def);
      },
      registerCommand() {},
      registerMarkdownTransformer() {},
      registerEntryRenderer() {},
      on(event: string, cb: (ev: unknown, ctx: unknown) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(cb);
        handlers.set(event, list);
        return () => {};
      },
      appendEntry() {},
      sendMessage() {
        return Promise.resolve();
      },
    };
    piDispatchEntry(fakePi as never);
    const projectDir = join(home, "proj");
    mkdirSync(projectDir, { recursive: true });
    const ctx = {
      hasUI: true,
      mode: "tui",
      cwd: projectDir,
      ui: {
        theme: {
          fg: (token: string, s: string) => {
            themeTokens.push(token);
            return `<THEME:${token}>${s}</THEME>`;
          },
        },
        notify: (message: string, level: string) => notifies.push({ message, level }),
        setWidget: (_key: string, content: string[] | undefined) =>
          widgetCalls.push(content ? [...content] : content),
        setStatus: (key: string, text: string | undefined) => statusMap.set(key, text),
      },
      modelRegistry: { getAll: () => [] },
    };
    for (const cb of handlers.get("session_start") ?? []) await cb({}, ctx);

    const toolResult = await tools.get("dispatch_task")!.execute("prod-tui-1", {
      taskDescription: "生产接线跳过参数测试",
      readOnly: "strict",
      usageBudget: { maxUsd: 1 },
    });
    assert.ok(toolResult.content[0]!.text.includes("后端：freehand（beta）"));

    const warningNotifies = notifies.filter(
      (n) =>
        n.level === "warning" &&
        n.message.includes("可写模式") &&
        n.message.includes("无 token/USD 预算上限"),
    );
    assert.ok(
      warningNotifies.length >= 1,
      `生产 onBackendDecision→coalescer→ui.notify(warning) 必须触发：${JSON.stringify(notifies)}`,
    );

    assert.ok(
      themeTokens.includes("warning"),
      "paintWarning 注入的 theme.fg 必须以 warning token 调用",
    );
    const paintedWidget = widgetCalls.find((lines) =>
      (lines ?? []).some(
        (line) =>
          line.includes("<THEME:warning>") &&
          line.includes("可写模式") &&
          line.includes("无 token/USD 预算上限"),
      ),
    );
    assert.ok(
      paintedWidget,
      `setWidget 行里必须出现 theme.fg(warning) 染色横幅：${JSON.stringify(widgetCalls)}`,
    );
    assert.ok(String(statusMap.get(fhKey)).includes("freehand（beta）"), "底部 beta 不受影响");

    // 新 session_start 触发旧会话 cleanup，清 TUI 与计时器
    for (const cb of handlers.get("session_start") ?? []) await cb({}, { ...ctx, mode: "rpc" });
    for (const cb of handlers.get("session_shutdown") ?? []) await cb({}, { ...ctx, mode: "rpc" });
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevDepth === undefined) delete process.env.PI_DISPATCH_DEPTH;
    else process.env.PI_DISPATCH_DEPTH = prevDepth;
    rmSync(home, { recursive: true, force: true });
  }
});
