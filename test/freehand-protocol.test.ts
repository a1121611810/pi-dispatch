import assert from "node:assert/strict";
import { test } from "node:test";

import { totalTokens } from "../src/core/budget.ts";
import { spawnChild, type ChildHandle } from "../src/core/child.ts";
import {
  FREEHAND_CONTRACT_BLOCK,
  FREEHAND_UNTRUSTED_HEADLESS,
  buildFreehandArgv,
  buildFreehandHost,
  buildFreehandPrompt,
  createFreehandStreamParser,
  freehandBashOutcome,
  freehandStderrProjectInstructions,
  freehandUsageOf,
} from "../src/host/freehand-protocol.ts";

function lines(...objs: unknown[]): string {
  return objs.map((o) => JSON.stringify(o)).join("\n") + "\n";
}

function parseAll(stream: string, opts?: { trustCostUsd?: boolean; workCwd?: string }) {
  const parser = createFreehandStreamParser(opts);
  parser.push(stream);
  return parser.finish();
}

test("buildFreehandArgv：固定 -p - --json，可选 model/effort，正文绝不进 argv 也不拼冒号后缀", () => {
  assert.deepEqual(buildFreehandArgv({ executable: "fh-bin", task: "秘密正文" } as never), [
    "fh-bin",
    "-p",
    "-",
    "--json",
  ]);
  assert.deepEqual(
    buildFreehandArgv({
      executable: "fh",
      model: "provider/model",
      thinkingLevel: "off",
    }),
    ["fh", "-p", "-", "--json", "--model", "provider/model", "--effort", "none"],
  );
  assert.deepEqual(buildFreehandArgv({ thinkingLevel: "xhigh" }), [
    "freehand",
    "-p",
    "-",
    "--json",
    "--effort",
    "xhigh",
  ]);
  assert.deepEqual(buildFreehandArgv({ effort: "max" }), [
    "freehand",
    "-p",
    "-",
    "--json",
    "--effort",
    "max",
  ]);
  assert.deepEqual(buildFreehandArgv({ thinkingLevel: "minimal" }), [
    "freehand",
    "-p",
    "-",
    "--json",
  ]);
});

test("buildFreehandPrompt：契约块同源 + buildUserMessage，正文含任务/why/doneWhen", () => {
  const prompt = buildFreehandPrompt({
    task: "实现 X",
    why: "因为 Y",
    doneWhen: [{ criterion: "测试绿", verify: "pnpm test" }],
  });
  assert.ok(prompt.startsWith(`${FREEHAND_CONTRACT_BLOCK}\n\n`));
  assert.ok(prompt.includes("实现 X"));
  assert.ok(prompt.includes("因为 Y"));
  assert.ok(prompt.includes("pnpm test"));
  assert.equal(prompt.includes("--strict"), false);

  const host = buildFreehandHost({ executable: "my-fh", trustCostUsd: true });
  assert.equal(host.stopSignal, "SIGINT");
  const specPrompt = host.buildPrompt?.({ task: "abc", thinkingLevel: "low" });
  assert.ok(specPrompt?.includes("abc"));
  assert.deepEqual(host.buildArgv({ task: "abc", model: "m1", thinkingLevel: "low" }), [
    "my-fh",
    "-p",
    "-",
    "--json",
    "--model",
    "m1",
    "--effort",
    "low",
  ]);
});

function collectExit(handle: ChildHandle): Promise<{ code: number; stderr: string; out: string }> {
  return new Promise((resolvePromise) => {
    let out = "";
    handle.onOutput((c) => {
      out += c;
    });
    handle.onExit((code, stderr) => resolvePromise({ code, stderr, out }));
  });
}

test("spawnChild：给了 stdinText 走 pipe 写到 EOF 并吞 EPIPE；默认 stdin ignore 不变", async () => {
  const script =
    "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{console.log('GOT:'+d)});";
  const r = await collectExit(
    spawnChild([process.execPath, "-e", script], process.env, { stdinText: "你好 -p @file" }),
  );
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), "GOT:你好 -p @file");

  // 子进程秒退导致 stdin EPIPE 也不崩父进程
  const early = await collectExit(
    spawnChild([process.execPath, "-e", "process.exit(7)"], process.env, {
      stdinText: "x".repeat(64 * 1024),
    }),
  );
  assert.equal(early.code, 7);

  // 默认（无 stdinText）保持 stdin ignore：子进程 stdin 立即 EOF
  const ignoreScript = "process.stdin.on('end',()=>console.log('EOF'));process.stdin.resume();";
  const ignored = await collectExit(
    spawnChild([process.execPath, "-e", ignoreScript], process.env),
  );
  assert.equal(ignored.code, 0);
  assert.equal(ignored.out.trim(), "EOF");
});

test("session 头 schema 闸、ExternalRef、跨 chunk 等价与 EOF 半行冲刷、坏行不毒化", () => {
  const stream = lines(
    { type: "session", schema: 1, id: "sess-123", path: "/private/secret/sess-123" },
    { type: "text", delta: "第一段" },
    { type: "model_call", turn: 2 },
    { type: "text", delta: "最终正文" },
    {
      type: "result",
      status: "done",
      summary: "最终交付摘要",
      model: "fh-model",
      usage: { input_tokens: 100, output_tokens: 20, cached_tokens: 30, cache_write_tokens: 10 },
    },
  );
  const full = createFreehandStreamParser();
  full.push(stream);
  const once = full.finish();
  assert.equal(once.text, "最终交付摘要");
  assert.equal(once.runError, undefined);
  assert.deepEqual(once.externalRef, {
    externalId: "sess-123",
    sessionDir: "/private/secret/sess-123",
  });
  assert.deepEqual(full.runtimeInfo?.(), { externalId: "sess-123" });
  assert.equal(once.observedModel, "fh-model");

  for (const step of [1, 2, 7, 13, 64]) {
    const p = createFreehandStreamParser();
    for (let i = 0; i < stream.length; i += step) p.push(stream.slice(i, i + step));
    assert.deepEqual(p.finish(), once, `chunk step=${step} 等价`);
  }

  const withBad = parseAll("garbage line\n{bad json\n[1,2]\n" + stream.trim() + '\n{"type":');
  assert.equal(withBad.text, "最终交付摘要");
  assert.equal(withBad.delivery.malformed, 4);
  assert.equal(parseAll(stream + "{not-json-tail").text, "最终交付摘要");
  assert.equal(parseAll(stream + "{not-json-tail").delivery.malformed, 1);

  const badSchema = parseAll(
    lines(
      { type: "session", schema: 2, id: "s2" },
      { type: "result", status: "done", summary: "x" },
    ),
  );
  assert.ok(badSchema.runError?.includes("schema"));
});

test("早退 error result 可无 session/model/usage；非 done 非 interrupted 状态全部设 runError，正文取最后非空段", () => {
  const early = parseAll(
    lines({ type: "result", status: "error", error_code: "credentials", summary: "缺少凭证" }),
  );
  assert.ok(early.runError?.includes("freehand error"));
  assert.equal(early.text, "缺少凭证");
  assert.equal(early.observedUsageTotal, null);
  assert.equal(early.observedModel, null);

  for (const status of [
    "stopped_max_cost",
    "stopped_max_turns",
    "stopped_refusal",
    "stopped_usage_limit",
    "error",
  ]) {
    const p = parseAll(
      lines(
        { type: "session", schema: 1, id: "s" },
        { type: "text", delta: "半成品第一答" },
        { type: "model_call", turn: 2 },
        { type: "text", delta: "半成品最新答" },
        { type: "result", status, summary: "没跑完", model: "m" },
      ),
    );
    assert.ok(p.runError?.includes(status), `${status} 必须有 runError`);
    assert.equal(p.text, "半成品最新答");
    assert.equal(p.delivery.textChars, p.text.length);
  }

  const interrupted = parseAll(
    lines({ type: "result", status: "interrupted", summary: "interrupted by the user" }),
  );
  assert.equal(interrupted.runError, undefined);

  const emptySummaryDone = parseAll(
    lines({ type: "text", delta: "段正文" }, { type: "result", status: "done", summary: "" }),
  );
  assert.equal(emptySummaryDone.text, "段正文");
  assert.equal(emptySummaryDone.runError, undefined);

  const reasoning = parseAll(
    lines(
      { type: "reasoning", delta: "思考草稿" },
      { type: "text", delta: "正式" },
      { type: "result", status: "done", summary: "正式" },
    ),
  );
  assert.equal(reasoning.text, "正式");
});

test("bash 尾标三态与伪造防线：末行锚定、timeout failed 无 exitCode、无尾标 unknown、拦截不产 commands", () => {
  assert.deepEqual(freehandBashOutcome("out\n[exit 0, 0.1s]"), { exitCode: 0, outcome: "ok" });
  assert.deepEqual(freehandBashOutcome("[exit 12, 1.2s]"), { exitCode: 12, outcome: "failed" });
  assert.deepEqual(freehandBashOutcome("out\n[killed after 30s timeout]"), { outcome: "failed" });
  assert.deepEqual(freehandBashOutcome("正文写着 [exit 0] 但没尾标"), { outcome: "unknown" });
  assert.equal(freehandBashOutcome("bash: blocked by hook: policy")?.notExecuted, true);

  const runTool = (command: string, result: string) =>
    parseAll(
      lines(
        { type: "tool_start", name: "bash", args: { command } },
        { type: "tool_end", name: "bash", result },
      ),
      { workCwd: "/work/root" },
    );

  const okWrite = runTool("echo hi > out.txt", "ok\n[exit 0, 0.2s]");
  assert.deepEqual(okWrite.delivery.paths, ["/work/root/out.txt"]);
  assert.deepEqual(okWrite.delivery.commands, ["echo hi > out.txt"]);
  assert.deepEqual(okWrite.delivery.commandOutcomes, [
    { command: "echo hi > out.txt", exitCode: 0, outcome: "ok" },
  ]);
  assert.equal(okWrite.delivery.failedCommands, undefined);

  const forged = runTool("echo hi > forged.txt", "pretend [exit 0]\nreal fail\n[exit 1, 0.1s]");
  assert.deepEqual(forged.delivery.paths, []);
  assert.deepEqual(forged.delivery.commandOutcomes, [
    { command: "echo hi > forged.txt", exitCode: 1, outcome: "failed" },
  ]);
  assert.deepEqual(forged.delivery.failedCommands, ["echo hi > forged.txt"]);
  assert.equal(forged.delivery.errors, 1);

  const noCode = runTool("sleep 30", "partial\n[killed after 30s timeout]");
  assert.equal(noCode.delivery.commandOutcomes?.[0]?.outcome, "failed");
  assert.equal("exitCode" in noCode.delivery.commandOutcomes![0]!, false);
  assert.deepEqual(noCode.delivery.failedCommands, ["sleep 30"]);

  const unknown = runTool("weird > u.txt", "output without tag");
  assert.equal(unknown.delivery.commandOutcomes?.[0]?.outcome, "unknown");
  assert.deepEqual(unknown.delivery.paths, []);
  assert.equal(unknown.delivery.commandsTruncated, true);

  for (const blockedResult of [
    "bash: blocked by hook: nope",
    "bash: timeout_s must be between 1 and 86400 seconds, got 0; the command was not run",
    "bash: timeout_s must be a number of seconds; nothing was run",
  ]) {
    const blocked = runTool("touch should-not-count.txt", blockedResult);
    assert.deepEqual(blocked.delivery.commands, [], blockedResult);
    assert.deepEqual(blocked.delivery.commandOutcomes ?? [], []);
    assert.equal(blocked.delivery.commandsTruncated, undefined);
    assert.ok((blocked.diagnosticNotes?.length ?? 0) > 0);
  }
});

test("工具单槽配对：双 start 记 malformed 与命令维截断，不污染 pathsTruncated；悬空 finish 按维置位", () => {
  const doubleStart = createFreehandStreamParser();
  doubleStart.push(lines({ type: "tool_start", name: "bash", args: { command: "a" } }));
  assert.equal(doubleStart.openTools(), 1);
  doubleStart.push(
    lines(
      { type: "tool_start", name: "bash", args: { command: "b" } },
      { type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" },
    ),
  );
  const ds = doubleStart.finish();
  assert.equal(doubleStart.openTools(), 0);
  assert.ok((ds.delivery.malformed ?? 0) >= 1);
  assert.equal(ds.delivery.commandsTruncated, true);
  assert.equal(ds.delivery.pathsTruncated, undefined);

  const dangling = createFreehandStreamParser();
  dangling.push(lines({ type: "tool_start", name: "bash", args: { command: "sleep 5 > f" } }));
  assert.equal(dangling.openTools(), 1);
  const df = dangling.finish();
  assert.equal(dangling.openTools(), 0);
  assert.equal(df.delivery.commandsTruncated, true);
  assert.equal(df.delivery.pathsTruncated, undefined);

  const nonBashDangling = createFreehandStreamParser();
  nonBashDangling.push(lines({ type: "tool_start", name: "read", args: { path: "x" } }));
  const nf = nonBashDangling.finish();
  assert.equal(nf.delivery.pathsTruncated, undefined);
  assert.equal(nf.delivery.commandsTruncated, undefined);
  assert.equal(nf.delivery.tools.read, 1);

  const orphanEnd = parseAll(lines({ type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" }));
  assert.ok((orphanEnd.delivery.malformed ?? 0) >= 1);
});

test("usage 缓存减除不双算、trustCostUsd 默认关、observedTurns 为空、stderr 未信任识别", () => {
  const usage = {
    input_tokens: 1000,
    cached_tokens: 800,
    cache_write_tokens: 100,
    output_tokens: 50,
    cost_usd: 0,
  };
  const mapped = freehandUsageOf(usage, false);
  assert.deepEqual(mapped, { input: 100, cacheRead: 800, cacheWrite: 100, output: 50 });
  assert.equal(totalTokens(mapped!), 1050);
  assert.equal((mapped as import("../src/core/usage-types.ts").ChildUsage | null)?.cost, undefined);
  const trusted = freehandUsageOf({ ...usage, cost_usd: 0.125 }, true);
  assert.equal(trusted?.cost, 0.125);
  assert.deepEqual(
    freehandUsageOf({ input_tokens: 10, cached_tokens: 20, cache_write_tokens: 5 }),
    {
      input: 0,
      cacheRead: 20,
      cacheWrite: 5,
      output: 0,
    },
  );
  assert.equal(freehandUsageOf(null), null);
  assert.equal(freehandUsageOf("bad"), null);

  const p = createFreehandStreamParser();
  assert.deepEqual(p.snapshot(), { usage: null, turns: 0 });
  p.push(lines({ type: "result", status: "done", summary: "ok", usage }));
  assert.deepEqual(p.turns, []);
  assert.deepEqual(p.snapshot().turns, 0);
  const done = p.finish();
  assert.equal(done.observedUsageTotal?.input, 100);
  assert.equal(done.observedTurns.length, 0);

  assert.equal(
    freehandStderrProjectInstructions(`prefix ${FREEHAND_UNTRUSTED_HEADLESS} suffix`),
    false,
  );
  assert.equal(freehandStderrProjectInstructions("normal stderr"), undefined);
  assert.equal(done.steerEvidence.queued.length, 0);
});

test("buildFreehandHost：真实 launch(stdin/cwd) 与 parser(options) 消费 JSONL，trustCostUsd 与 workCwd 生效", async () => {
  const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { realpathSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "fh-host-real-"));
  try {
    const stub = join(dir, "fh-stub.mjs");
    writeFileSync(
      stub,
      [
        `#!${process.execPath}`,
        "let input = '';",
        "process.stdin.on('data', (c) => { input += String(c); });",
        "process.stdin.on('end', () => {",
        "  const summary = JSON.stringify({ cwd: process.cwd(), hasPrompt: input.includes('FH_HOST_STDIN') });",
        "  const rows = [",
        "    { type: 'session', schema: 1, id: 'host-sess-1' },",
        "    { type: 'tool_start', name: 'bash', args: { command: 'printf hi > rel.txt' } },",
        "    { type: 'tool_end', name: 'bash', result: '[exit 0, 0.1s]' },",
        "    { type: 'result', status: 'done', summary, model: 'm-host', usage: { input_tokens: 20, cached_tokens: 5, cache_write_tokens: 3, output_tokens: 4, cost_usd: 0.25 } },",
        "  ];",
        "  process.stdout.write(rows.map((r) => JSON.stringify(r)).join('\\n') + '\\n');",
        "});",
      ].join("\n"),
      "utf8",
    );
    chmodSync(stub, 0o755);

    const runHost = (host: ReturnType<typeof buildFreehandHost>, withCwdAndStdin: boolean) =>
      new Promise<{ code: number; out: string }>((resolvePromise, reject) => {
        const argv = host.buildArgv({
          task: "FH_HOST_STDIN task",
          model: "m-explicit",
          thinkingLevel: "low",
        });
        const spec = {
          argv,
          env: { ...process.env },
          ...(withCwdAndStdin
            ? {
                cwd: dir,
                stdinText: host.buildPrompt?.({ task: "FH_HOST_STDIN task" }) ?? "",
              }
            : {}),
        };
        const child = host.launch(spec);
        let out = "";
        child.onOutput((c) => {
          out += c;
        });
        child.onExit((code) => {
          if (code !== 0) reject(new Error(`stub exit ${code}: ${out}`));
          else resolvePromise({ code, out });
        });
      });

    const trustedHost = buildFreehandHost({ executable: stub, trustCostUsd: true });
    assert.equal(
      trustedHost.buildArgv({ task: "x", executable: "/abs/snapshot-fh" })[0],
      "/abs/snapshot-fh",
    );
    const r1 = await runHost(trustedHost, true);
    const p1 = trustedHost.parser({ workCwd: dir });
    p1.push(r1.out);
    const parsed1 = p1.finish();
    const meta1 = JSON.parse(parsed1.text) as { cwd: string; hasPrompt: boolean };
    assert.equal(meta1.cwd, realpathSync(dir), "launch 把 spec.cwd 传给了真实子进程 cwd");
    assert.equal(meta1.hasPrompt, true, "launch 把 spec.stdinText 写进子进程 stdin");
    assert.equal(parsed1.observedUsageTotal?.cost, 0.25, "trustCostUsd:true 时 parser 保留 cost");
    assert.equal(
      parsed1.observedUsageTotal?.input,
      12,
      "trustCostUsd:true 时 parser 仍是 Freehand 解析器且减除缓存",
    );
    assert.deepEqual(
      parsed1.delivery.paths,
      [resolve(dir, "rel.txt")],
      "parser options.workCwd 用于相对重定向路径",
    );

    const defaultHost = buildFreehandHost({ executable: stub });
    const r2 = await runHost(defaultHost, true);
    const p2 = defaultHost.parser(); // 无 options 调用
    p2.push(r2.out);
    const parsed2 = p2.finish();
    assert.equal(parsed2.observedUsageTotal?.cost, undefined, "trustCostUsd 默认 false 不写 cost");
    assert.deepEqual(parsed2.delivery.paths, ["rel.txt"], "parser() 未传 workCwd 时保留相对路径");

    const r3 = await runHost(defaultHost, false); // 无 stdinText / cwd 的 launch 分支
    const p3 = defaultHost.parser();
    p3.push(r3.out);
    const parsed3 = p3.finish();
    assert.equal(parsed3.text.includes('"hasPrompt":false'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildFreehandArgv 精确优先级：effort 空串不回落 thinkingLevel、effort 覆盖 thinkingLevel、可执行名空白回退", () => {
  assert.deepEqual(buildFreehandArgv({ thinkingLevel: "low", effort: "" }), [
    "freehand",
    "-p",
    "-",
    "--json",
  ]);
  assert.deepEqual(buildFreehandArgv({ thinkingLevel: "low", effort: "high" }), [
    "freehand",
    "-p",
    "-",
    "--json",
    "--effort",
    "high",
  ]);
  assert.deepEqual(buildFreehandArgv({ executable: "   ", model: "   " }), [
    "freehand",
    "-p",
    "-",
    "--json",
  ]);
  assert.deepEqual(buildFreehandArgv({ executable: "my-fh", model: "m" }), [
    "my-fh",
    "-p",
    "-",
    "--json",
    "--model",
    "m",
  ]);
});

test("isFreehandUnexecutedBash 三分支精确组合与 freehandBashOutcome diagnostic 120 字截断、负退出码", async () => {
  const { isFreehandUnexecutedBash } = await import("../src/host/freehand-protocol.ts");
  assert.equal(isFreehandUnexecutedBash("  bash: ordinary failure"), false);
  assert.equal(isFreehandUnexecutedBash("bash: detail the command was not run here"), true);
  assert.equal(isFreehandUnexecutedBash("prefix: the command was not run"), false);
  assert.equal(isFreehandUnexecutedBash("wrapper note; nothing was run"), true);
  assert.equal(isFreehandUnexecutedBash("bash: timeout_s must be a positive integer"), true);

  const longBlocked = `bash: blocked by hook: ${"z".repeat(200)}`;
  assert.deepEqual(freehandBashOutcome(longBlocked), {
    outcome: "unknown",
    notExecuted: true,
    diagnostic: `bash 未执行（钩子或参数拦截）：${longBlocked.trim().slice(0, 120)}`,
  });
  assert.deepEqual(freehandBashOutcome("[exit -3, 0.5s]"), { exitCode: -3, outcome: "failed" });
  assert.deepEqual(freehandBashOutcome("[exit 0, 0.1s]\n\n"), { exitCode: 0, outcome: "ok" });
});

test("freehandUsageOf 边界：空对象全零、cost_usd 0 与默认 trustCostUsd、负数/NaN/Infinity/字符串/null", () => {
  assert.deepEqual(freehandUsageOf({}), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(freehandUsageOf({ cost_usd: 0.5 }), {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
  assert.deepEqual(freehandUsageOf({ cost_usd: 0 }, true), {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
  });
  assert.deepEqual(
    freehandUsageOf(
      {
        input_tokens: -1,
        cached_tokens: Infinity,
        cache_write_tokens: "5",
        output_tokens: NaN,
        cost_usd: -0.1,
      },
      true,
    ),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
  assert.deepEqual(
    freehandUsageOf({
      input_tokens: 10,
      cached_tokens: -5,
      cache_write_tokens: 3,
      output_tokens: 2,
    }),
    { input: 7, output: 2, cacheRead: 0, cacheWrite: 3 },
  );
  assert.equal(freehandUsageOf([]), null);
  assert.equal(freehandUsageOf(undefined), null);
});

test("事件行类型严格判定：{type 非字符串/空串/缺失} 与原始类型/数组行各记 1 次 malformed", () => {
  for (const line of [
    '{"type":123}',
    '{"type":""}',
    "{}",
    '{"type":null}',
    "null",
    "123",
    "true",
    '"str"',
    "[1,2]",
  ]) {
    const r = parseAll(line + "\n");
    assert.equal(r.delivery.malformed, 1, line);
    assert.equal(r.text, "", line);
  }
  // 纯空行/空白行不计 malformed
  const r = parseAll(
    "\n   \n" +
      lines(
        { type: "reasoning", delta: "思考" },
        { type: "result", status: "done", summary: "ok" },
      ),
  );
  assert.equal(r.delivery.malformed, undefined);
});

test("parser 正文切段与 text 三来源优先级：interrupted / error / 无 result / done 空 summary", () => {
  // cutSegment 空白段不覆盖 lastNonEmptySegment
  const ws = parseAll(
    lines(
      { type: "text", delta: "第一段" },
      { type: "model_call" },
      { type: "text", delta: "   " },
      { type: "model_call" },
      { type: "result", status: "done", summary: "  " },
    ),
  );
  assert.equal(ws.text, "第一段");

  const mk = (rows: unknown[]) => parseAll(lines(...rows));
  // interrupted：currentText > lastNonEmptySegment > summary
  const baseSeg = [
    { type: "text", delta: "旧段" },
    { type: "model_call" },
    { type: "result", status: "interrupted", summary: "摘要S" },
  ];
  assert.equal(mk(baseSeg).text, "旧段");
  assert.equal(
    mk([...baseSeg.slice(0, 2), { type: "text", delta: "当前段" }, baseSeg[2]]).text,
    "当前段",
  );
  assert.equal(mk([{ type: "result", status: "interrupted", summary: "摘要S" }]).text, "摘要S");
  assert.equal(mk([{ type: "result", status: "interrupted", summary: "" }]).text, "");

  // 非 done 非 interrupted 状态：runError 精确字符串（summary 空用 status；长 summary oneLine 截 200）
  assert.equal(
    mk([{ type: "result", status: "error", summary: "详细原因" }]).runError,
    "freehand error: 详细原因",
  );
  assert.equal(
    mk([{ type: "result", status: "error", summary: "" }]).runError,
    "freehand error: error",
  );
  assert.equal(mk([{ type: "result", status: "error" }]).runError, "freehand error: error");
  const longSum = "s".repeat(201);
  assert.equal(
    mk([{ type: "result", status: "error", summary: longSum }]).runError,
    `freehand error: ${"s".repeat(200)}…`,
  );
  const exact200 = "s".repeat(200);
  assert.equal(
    mk([{ type: "result", status: "error", summary: exact200 }]).runError,
    `freehand error: ${exact200}`,
  );
  assert.equal(
    mk([{ type: "result", status: "error", summary: "第一行\n第二行" }]).runError,
    "freehand error: 第一行 第二行",
  );
  // error 状态正文三来源
  assert.equal(
    mk([
      { type: "text", delta: "cur" },
      { type: "result", status: "error", summary: "sum" },
    ]).text,
    "cur",
  );
  assert.equal(
    mk(
      baseSeg.map((r) =>
        (r as { type: string }).type === "result"
          ? { type: "result", status: "stopped_max_turns", summary: "sum" }
          : r,
      ),
    ).text,
    "旧段",
  );
  assert.equal(mk([{ type: "result", status: "error", summary: "sum" }]).text, "sum");

  // 无 result：currentText 或 lastNonEmptySegment，无 runError
  assert.equal(mk([{ type: "text", delta: "cur-only" }]).text, "cur-only");
  assert.equal(mk([{ type: "text", delta: "seg-a" }, { type: "model_call" }]).text, "seg-a");
  assert.equal(mk([{ type: "text", delta: "seg-a" }, { type: "model_call" }]).runError, undefined);

  // schemaError 优先于非 done runError（kills schemaError || fallback 的 && 变异）
  const badSchemaErr = mk([
    { type: "session", schema: 2 },
    { type: "result", status: "error", summary: "s" },
  ]);
  assert.equal(badSchemaErr.runError, "Freehand session schema 非 1（2）");
});

test("工具单槽精确 malformed 计数与结果非字符串处理、未执行 diagnostic 去重", () => {
  // 无 pending 的孤儿 tool_end：bash 置 commandsTruncated，read 不置；malformed 精确 1
  const orphanBash = parseAll(lines({ type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" }));
  assert.equal(orphanBash.delivery.malformed, 1);
  assert.equal(orphanBash.delivery.commandsTruncated, true);
  const orphanRead = parseAll(lines({ type: "tool_end", name: "read" }));
  assert.equal(orphanRead.delivery.malformed, 1);
  assert.equal(orphanRead.delivery.commandsTruncated, undefined);
  assert.equal(orphanRead.delivery.commandOutcomes, undefined);

  // 名字不匹配记 1 次 malformed 但仍按 pending bash 结算；名字匹配不记 malformed
  const mismatch = parseAll(
    lines(
      { type: "tool_start", name: "bash", args: { command: "echo hi > mm.txt" } },
      { type: "tool_end", name: "read", result: "[exit 0, 0.1s]" },
    ),
  );
  assert.equal(mismatch.delivery.malformed, 1);
  assert.deepEqual(mismatch.delivery.paths, ["mm.txt"]);
  assert.deepEqual(mismatch.delivery.commands, ["echo hi > mm.txt"]);

  const match = parseAll(
    lines({ type: "tool_start", name: "read" }, { type: "tool_end", name: "read", result: "ok" }),
  );
  assert.equal(match.delivery.malformed, undefined);
  assert.deepEqual({ ...match.delivery.tools }, { read: 1 });

  // tool_end 无 name（非字符串）不触发名字不匹配分支
  const noEndName = parseAll(
    lines(
      { type: "tool_start", name: "bash", args: { command: "true" } },
      { type: "tool_end", result: "[exit 0, 0.1s]" },
    ),
  );
  assert.equal(noEndName.delivery.malformed, undefined);
  assert.equal(noEndName.delivery.errors, 0);

  // 非 bash 后接 bash 双 start：前一个非 bash 不计 lostCommands 维度（name 检查精确）
  const nonBashOverwrite = parseAll(
    lines(
      { type: "tool_start", name: "read" },
      { type: "tool_start", name: "bash", args: { command: "ls" } },
      { type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" },
    ),
  );
  assert.equal(nonBashOverwrite.delivery.malformed, 1);
  assert.equal(nonBashOverwrite.delivery.commandsTruncated, undefined);
  assert.deepEqual(nonBashOverwrite.delivery.commands, ["ls"]);
  assert.deepEqual({ ...nonBashOverwrite.delivery.tools }, { read: 1, bash: 1 });

  // bash 工具计数累加（两次 start/end）且 tools[name] || 0 生效
  const twoBash = parseAll(
    lines(
      { type: "tool_start", name: "bash", args: { command: "a" } },
      { type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" },
      { type: "tool_start", name: "bash", args: { command: "b" } },
      { type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" },
    ),
  );
  assert.equal(twoBash.delivery.tools.bash, 2);

  // name 为空串/缺失 → unknown；args 为 null/缺省 → 不崩且 bash 缺 command 记截断
  const unknownName = parseAll(
    lines(
      { type: "tool_start", name: "" },
      { type: "tool_end" },
      { type: "tool_start", name: 123 },
      { type: "tool_end" },
    ),
  );
  assert.deepEqual({ ...unknownName.delivery.tools }, { unknown: 2 });

  for (const args of [{}, { command: 123 }, null]) {
    const r = parseAll(
      lines(
        { type: "tool_start", name: "bash", ...(args !== null ? { args } : { args: null }) },
        { type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" },
      ),
    );
    assert.deepEqual(r.delivery.commands, []);
    assert.equal(r.delivery.commandOutcomes, undefined);
    assert.equal(r.delivery.commandsTruncated, true);
    assert.equal(r.delivery.errors, 0);
  }
  // tool_start 完全不带 args 键 → ?.command 短路不抛错
  const noArgs = parseAll(
    lines(
      { type: "tool_start", name: "bash" },
      { type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" },
    ),
  );
  assert.equal(noArgs.delivery.commandsTruncated, true);

  // result 非字符串按空串处理 → unknown + lostCommands
  const nonStrResult = parseAll(
    lines(
      { type: "tool_start", name: "bash", args: { command: "cmd-x" } },
      { type: "tool_end", name: "bash", result: 123 },
    ),
  );
  assert.deepEqual(nonStrResult.delivery.commandOutcomes, [
    { command: "cmd-x", outcome: "unknown" },
  ]);
  assert.equal(nonStrResult.delivery.commandsTruncated, true);

  // 相同未执行 diagnostic 去重为 1 条
  const blockedTwo = parseAll(
    lines(
      { type: "tool_start", name: "bash", args: { command: "c1" } },
      { type: "tool_end", name: "bash", result: "bash: blocked by hook: dup" },
      { type: "tool_start", name: "bash", args: { command: "c2" } },
      { type: "tool_end", name: "bash", result: "bash: blocked by hook: dup" },
    ),
  );
  assert.deepEqual(blockedTwo.diagnosticNotes, [
    "bash 未执行（钩子或参数拦截）：bash: blocked by hook: dup",
  ]);
});

test("tool_end result 非字符串含数组也按空串判 unknown；失败命令 errors 与 failedCommands 精确对应", () => {
  const arrResult = parseAll(
    lines(
      { type: "tool_start", name: "bash", args: { command: "cmd-arr" } },
      { type: "tool_end", name: "bash", result: ["[exit 0, 0.1s]"] },
    ),
  );
  assert.deepEqual(arrResult.delivery.commandOutcomes, [
    { command: "cmd-arr", outcome: "unknown" },
  ]);

  const clean = parseAll(
    lines(
      { type: "tool_start", name: "bash", args: { command: "echo a > ok.txt" } },
      { type: "tool_end", name: "bash", result: "[exit 0, 0.0s]" },
    ),
  );
  assert.deepEqual(
    { ...clean.delivery, tools: { ...clean.delivery.tools } },
    {
      tools: { bash: 1 },
      paths: ["ok.txt"],
      commands: ["echo a > ok.txt"],
      commandOutcomes: [{ command: "echo a > ok.txt", outcome: "ok", exitCode: 0 }],
      errors: 0,
      textChars: 0,
    },
  );
  assert.equal("failedCommands" in clean.delivery, false);
  assert.equal("commandOutcomes" in parseAll("").delivery, false);
  assert.equal("malformed" in clean.delivery, false);
  assert.equal(clean.diagnosticNotes, undefined);

  // workCwd 拼接与绝对路径不拼接
  const absOut = parseAll(
    lines(
      { type: "tool_start", name: "bash", args: { command: "echo a > /tmp/fh-abs-ok.txt" } },
      { type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" },
    ),
    { workCwd: "/work/root" },
  );
  assert.deepEqual(absOut.delivery.paths, ["/tmp/fh-abs-ok.txt"]);
  const noCwd = parseAll(
    lines(
      { type: "tool_start", name: "bash", args: { command: "echo a > rel-out.txt" } },
      { type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" },
    ),
  );
  assert.deepEqual(noCwd.delivery.paths, ["rel-out.txt"]);

  // 超出 maxPaths=20 触发 pathsTruncated 字面量 true
  const manyRows: unknown[] = [];
  for (let i = 0; i < 25; i++) {
    manyRows.push({ type: "tool_start", name: "bash", args: { command: `echo ${i} > f${i}.txt` } });
    manyRows.push({ type: "tool_end", name: "bash", result: "[exit 0, 0.1s]" });
  }
  const many = parseAll(lines(...manyRows));
  assert.equal(many.delivery.pathsTruncated, true);
  assert.equal(many.delivery.paths.length, 20);
});

test("session id 空串/多 session 不覆盖/schema 非 1 与 text.delta 非字符串、前导空行与 openTools/runtimeInfo", () => {
  const emptyId = parseAll(lines({ type: "session", schema: 1, id: "" }));
  assert.equal(emptyId.externalRef, undefined);

  const twoSessions = parseAll(
    lines(
      { type: "session", schema: 1, id: "first-sess" },
      { type: "session", schema: 1, id: "second-sess" },
    ),
  );
  assert.deepEqual(twoSessions.externalRef, { externalId: "first-sess" });

  const noIdSession = parseAll(lines({ type: "session", schema: "1", id: 99 }));
  assert.equal(noIdSession.externalRef, undefined);
  assert.ok(noIdSession.runError?.includes("schema"));

  const badDelta = parseAll(lines({ type: "text", delta: 42 }, { type: "text" }));
  assert.equal(badDelta.delivery.malformed, 2);
  assert.equal(badDelta.text, "");

  // 前导空行让 buffer 以 \n 开头（index=0）：drain 循环也必须消费后续 JSON 行
  const leadingNl = parseAll(
    "\n\n" +
      lines({ type: "text", delta: "hi" }, { type: "result", status: "done", summary: "done-hi" }),
  );
  assert.equal(leadingNl.text, "done-hi");
  assert.equal(leadingNl.delivery.malformed, undefined);

  const p = createFreehandStreamParser();
  assert.deepEqual(p.runtimeInfo?.(), {});
  assert.equal(p.openTools(), 0);
  p.push(lines({ type: "session", schema: 1, id: "rt-1" }, { type: "tool_start", name: "read" }));
  assert.deepEqual(p.runtimeInfo?.(), { externalId: "rt-1" });
  assert.equal(p.openTools(), 1);
});

test("session.path 相对路径不进 sessionDir（externalRef 严格只有 externalId）", () => {
  const p = createFreehandStreamParser();
  p.push(
    JSON.stringify({ type: "session", schema: 1, id: "sess-x", path: "relative/path" }) +
      "\n" +
      JSON.stringify({ type: "session", schema: 1, id: "sess-x2", path: "also/relative" }) +
      "\n",
  );
  const res = p.finish();
  assert.deepEqual(res.externalRef, { externalId: "sess-x" });
  assert.equal("sessionDir" in res.externalRef, false);
});

test("session.path 第二帧不覆盖第一帧已捕获的 sessionDir", () => {
  const p = createFreehandStreamParser();
  p.push(
    JSON.stringify({ type: "session", schema: 1, id: "sess-first", path: "/tmp/fh-first" }) +
      "\n" +
      JSON.stringify({ type: "session", schema: 1, id: "sess-second", path: "/tmp/fh-second" }) +
      "\n",
  );
  const res = p.finish();
  assert.equal(res.externalRef?.sessionDir, "/tmp/fh-first");
  assert.deepEqual(res.externalRef, { externalId: "sess-first", sessionDir: "/tmp/fh-first" });
});
