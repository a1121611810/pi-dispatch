// #4 权限边界回归（strict = 只读）：
//   ① strict --tools 白名单移除 ast_edit（codemode 的 direct 可调集 = 已注册 ∩ 激活 \ {codemode}）；
//   ② childEnvFor / TaskEngine 在 strict 下强制 PI_DISPATCH_AST_EDIT="0" 并注只读 env；
//   ③ 适配层注册边界、ast_edit execute 边界、tool_call 钩子三层二次拒写（含 codemode 子调用）；
//   ④ 非 strict（lenient / 缺省）的合法 ast_edit 注册、env、预览与写盘全部保留。
// 全程纯函数 + mock pi / fake child host + 临时目录夹具：不起真实 pi、不对真实系统测试越权。
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { AST_EDIT_ENV, createAstEditSession } from "../src/ast-edit/tool.ts";
import { childEnvFor, TaskEngine } from "../src/core/engine.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { buildPiArgv, WRITE_TOOLS } from "../src/host/pi-protocol.ts";
import entry from "../src/index.ts";
import { fakeChildHost } from "./helpers/child-host.ts";
import { tempRoot } from "./helpers/temp-root.ts";

const AST_JSON = '{"maxFiles":50,"maxCharsPerFile":4096}';

/** 从 buildPiArgv 结果里取出 strict 的 --tools 名单（没发 --tools 时返回 null）。 */
function toolsFlagOf(argv: string[]): string[] | null {
  const idx = argv.indexOf("--tools");
  return idx >= 0 ? (argv[idx + 1]?.split(",") ?? []) : null;
}

/** pi 1.5.2 direct 工具契约：codemode 可调 = (激活 ∩ 已注册) \ {codemode}。 */
function codemodeDirectCallable(
  activeNames: readonly string[],
  registeredNames: readonly string[],
): string[] {
  const registered = new Set(registeredNames);
  return activeNames.filter((name) => registered.has(name) && name !== "codemode");
}

/** 模拟一个子代理 pi 宿主：捕获工具注册（spy）与事件 handler。 */
function mockChildPi() {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const tools = new Map<string, unknown>();
  const registeredNames: string[] = [];
  const pi = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(def: { name: string }) {
      registeredNames.push(def.name);
      tools.set(def.name, def);
    },
    registerCommand() {},
    registerMarkdownTransformer() {},
    registerEntryRenderer() {},
    sendMessage() {},
    sendUserMessage() {},
  };
  return { pi, handlers, tools, registeredNames };
}

const CHILD_ENV_KEYS = [
  "PI_DISPATCH_DEPTH",
  "PI_DISPATCH_TASK_ID",
  "PI_DISPATCH_BLACKBOARD_DIR",
  "PI_DISPATCH_BLACKBOARD_ID",
  "PI_DISPATCH_STEER_FILE",
  AST_EDIT_ENV,
  "PI_DISPATCH_WRITE_GATE",
  "PI_DISPATCH_READ_ONLY",
] as const;

/** 在干净的子代理 env 里跑 fn，结束后逐键复原（测试内可临时改 process.env）。 */
async function withChildEnv<T>(
  overrides: Record<string, string>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of CHILD_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function mountChild(overrides: Record<string, string>) {
  return withChildEnv(overrides, async () => {
    const mock = mockChildPi();
    entry(mock.pi as never);
    const starts = mock.handlers.get("session_start") ?? [];
    assert.ok(starts.length > 0, "entry 应注册 session_start");
    for (const handler of starts) {
      await handler(undefined, { mode: "rpc", cwd: process.cwd(), model: undefined });
    }
    return mock;
  });
}

test("拼命令 #4：strict 白名单不含 ast_edit（allowScripts 与黑板开关也不放回）", () => {
  for (const combo of [
    { allowScripts: false, blackboard: false },
    { allowScripts: true, blackboard: false },
    { allowScripts: true, blackboard: true },
  ]) {
    const argv = buildPiArgv({
      task: "只读审查",
      readOnly: "strict",
      piVersion: "1.5.2",
      ...combo,
    });
    const tools = toolsFlagOf(argv);
    assert.ok(tools !== null, "strict 必须发 --tools 白名单");
    assert.ok(!tools.includes("ast_edit"), "strict --tools 白名单不得包含 ast_edit");
    assert.deepEqual(
      tools.filter((name) => WRITE_TOOLS.includes(name)),
      [],
      "strict --tools 白名单不得含写类工具",
    );
  }
});

test("codemode #4：strict + allowScripts 的 codemode 可调权限交集不含写工具", () => {
  // 已注册的 direct 工具宇宙（含被白名单砍掉的 bash/edit/write/ast_edit）。
  const registered = [
    "read",
    "grep",
    "find",
    "ls",
    "bash",
    "edit",
    "write",
    "ast_edit",
    "codemode",
    "child_report",
    "child_progress",
    "blackboard_read",
    "blackboard_write",
  ];
  const argv = buildPiArgv({
    task: "只读批量审查",
    readOnly: "strict",
    allowScripts: true,
    blackboard: true,
    piVersion: "1.5.2",
  });
  const whitelist = toolsFlagOf(argv) ?? [];
  assert.ok(whitelist.includes("codemode"), "allowScripts 在 strict 下仍应激活 codemode");
  const callable = codemodeDirectCallable(whitelist, registered);
  assert.deepEqual(
    callable.filter((name) => WRITE_TOOLS.includes(name)),
    [],
    "strict codemode 可写工具交集必须为空（不含 ast_edit/edit/write）",
  );
  assert.ok(!callable.includes("bash"), "strict codemode 可调集不得含 bash");
  assert.ok(callable.includes("read"), "strict codemode 仍可调只读工具 read");
});

test("codemode #4：非 strict + allowScripts 保留 codemode 与 ast_edit 合法能力（对照）", () => {
  const argv = buildPiArgv({
    task: "正常改写",
    readOnly: "lenient",
    allowScripts: true,
    piVersion: "1.5.2",
  });
  assert.equal(toolsFlagOf(argv)?.join(","), "+codemode", "非 strict 用增量 +codemode 激活");
  assert.ok(argv.includes("builtin:codemode"), "非 strict allowScripts 仍装 codemode");
  const env = childEnvFor(
    { [AST_EDIT_ENV]: '{"maxFiles":1,"maxCharsPerFile":1}' },
    "t-lenient-env",
    undefined,
    undefined,
    { maxFiles: 7, maxCharsPerFile: 1234 },
    true,
    "lenient",
  );
  assert.equal(
    env[AST_EDIT_ENV],
    JSON.stringify({ maxFiles: 7, maxCharsPerFile: 1234 }),
    "lenient 下合法 astEdit 配置必须照常注入孩子 env",
  );
  assert.equal(env.PI_DISPATCH_READ_ONLY, undefined, "lenient 孩子不带 strict 只读标记");
});

test("引擎 #4：childEnvFor 在 strict 下强制 PI_DISPATCH_AST_EDIT=0 并注只读标记", () => {
  const limits = { maxFiles: 50, maxCharsPerFile: 4096 };
  const env = childEnvFor(
    { [AST_EDIT_ENV]: AST_JSON, PI_DISPATCH_READ_ONLY: "lenient" },
    "t-strict",
    undefined,
    undefined,
    limits,
    true,
    "strict",
  );
  assert.equal(
    env[AST_EDIT_ENV],
    "0",
    "strict 下 PI_DISPATCH_AST_EDIT 必须强制为 0（不能给上限 JSON）",
  );
  assert.equal(env.PI_DISPATCH_READ_ONLY, "strict", "strict 下必须注 PI_DISPATCH_READ_ONLY=strict");

  const withoutAstCfg = childEnvFor(
    {},
    "t-strict-no-cfg",
    undefined,
    undefined,
    undefined,
    false,
    "strict",
  );
  assert.equal(withoutAstCfg[AST_EDIT_ENV], "0", "即使父方没开 astEdit，strict 也显式给 0");

  const inheritedReadOnly = childEnvFor(
    { PI_DISPATCH_READ_ONLY: "strict" },
    "t-lenient",
    undefined,
    undefined,
    limits,
    false,
    "lenient",
  );
  assert.equal(
    inheritedReadOnly.PI_DISPATCH_READ_ONLY,
    undefined,
    "非 strict 孩子必须擦掉父方继承来的 PI_DISPATCH_READ_ONLY",
  );
  assert.equal(inheritedReadOnly[AST_EDIT_ENV], JSON.stringify(limits));

  const omitted = childEnvFor({}, "t-default", undefined, undefined, limits);
  assert.equal(omitted[AST_EDIT_ENV], JSON.stringify(limits), "readOnly 缺省保持既有行为");
  assert.equal(omitted.PI_DISPATCH_READ_ONLY, undefined);
});

test("引擎 #4：TaskEngine 派发 strict 时 config astEdit 开启也只给关开关 env", async () => {
  const seen: Array<{ argv: string[]; env: NodeJS.ProcessEnv }> = [];
  const spawn = (argv: string[], env: NodeJS.ProcessEnv) => {
    seen.push({ argv, env });
    const exits: Array<(code: number, stderr: string) => void> = [];
    setTimeout(() => {
      for (const listener of exits) listener(0, "");
    }, 5);
    return {
      pid: 4100 + seen.length,
      onOutput: () => {},
      onExit: (cb: (code: number, stderr: string) => void) => exits.push(cb),
      kill: () => {},
    };
  };
  const machine = {
    readSpec: () => ({ totalBytes: 24 * 1024 ** 3, cpus: 10 }),
    readAvailable: () => 5 * 1024 ** 3,
  };
  const engine = new TaskEngine({
    registry: new TaskRegistry(),
    machineReader: machine,
    host: fakeChildHost(spawn),
    hostMode: "one-shot",
    stallMs: 0,
    astEdit: { enabled: true, maxFiles: 7, maxCharsPerFile: 1234 },
  });

  await engine.dispatch({ task: "只读任务", readOnly: "strict" });
  assert.equal(
    seen[0]?.env[AST_EDIT_ENV],
    "0",
    "引擎 strict 派发不得把 astEdit 开关 JSON 注给孩子",
  );
  assert.equal(seen[0]?.env.PI_DISPATCH_READ_ONLY, "strict");
  const strictTools = toolsFlagOf(seen[0]?.argv ?? []);
  assert.ok(
    strictTools !== null && !strictTools.includes("ast_edit"),
    "引擎 strict argv 不含 ast_edit",
  );

  await engine.dispatch({ task: "正常改写任务", readOnly: "lenient" });
  assert.equal(
    seen[1]?.env[AST_EDIT_ENV],
    JSON.stringify({ maxFiles: 7, maxCharsPerFile: 1234 }),
    "引擎 lenient 派发照常注入 astEdit 上限 JSON",
  );
  assert.equal(seen[1]?.env.PI_DISPATCH_READ_ONLY, undefined);
});

test("适配层 #4：strict env 下注册边界拒绝注册 ast_edit（非 strict 对照仍注册）", async () => {
  const strictMounted = await mountChild({
    PI_DISPATCH_DEPTH: "1",
    [AST_EDIT_ENV]: AST_JSON,
    PI_DISPATCH_READ_ONLY: "strict",
  });
  assert.equal(
    strictMounted.tools.has("ast_edit"),
    false,
    "strict env 下注册边界不得注册 ast_edit",
  );
  assert.deepEqual(
    strictMounted.registeredNames.filter((name) => name === "ast_edit"),
    [],
    "strict 下 registerTool 对 ast_edit 的 spy 调用必须为 0 次",
  );
  assert.ok(strictMounted.tools.has("child_report"), "strict 回执工具 child_report 照常注册");

  for (const marker of ["lenient", undefined]) {
    const env: Record<string, string> = { PI_DISPATCH_DEPTH: "1", [AST_EDIT_ENV]: AST_JSON };
    if (marker !== undefined) env.PI_DISPATCH_READ_ONLY = marker;
    const lenientMounted = await mountChild(env);
    assert.equal(
      lenientMounted.tools.has("ast_edit"),
      true,
      `非 strict（${marker ?? "缺省"}）且有合法 env 时必须注册 ast_edit`,
    );
  }
});

test("ast_edit #4：createAstEditSession 工具边界 canWrite=false 拒绝预览与 resolve 写盘", (t) => {
  const dir = tempRoot(t, "pi-ast-strict-");
  const file = join(dir, "a.ts");
  writeFileSync(file, "const a = 1;\n", "utf8");

  let allowed = false;
  const session = createAstEditSession({
    cwd: dir,
    maxFiles: 10,
    maxCharsPerFile: 1000,
    canWrite: () => allowed,
  });
  const preview = session.execute({
    ops: [{ pat: "const $A = $B", out: "const $A = 9" }],
    paths: ["a.ts"],
  });
  assert.equal(preview.ok, false, "strict canWrite=false 时 ast_edit 工具入口必须拒绝预览与写盘");
  assert.equal(preview.reason, "read-only-strict", "拒绝原因必须是 read-only-strict");

  const resolveOut = session.execute({ resolve: "确认后写入" });
  assert.equal(
    resolveOut.reason,
    "read-only-strict",
    "strict 下 resolve 分支必须优先于 no-proposal 等状态分支拒绝写盘",
  );
  assert.equal(readFileSync(file, "utf8"), "const a = 1;\n", "被拒后文件内容不得改变");

  allowed = true;
  const okPreview = session.execute({
    ops: [{ pat: "const $A = $B", out: "const $A = 9" }],
    paths: ["a.ts"],
  });
  assert.equal(okPreview.ok, true, "canWrite 恢复 true 后同一会话合法预览照常工作");
  const okApply = session.execute({ resolve: "确认后写入" });
  assert.equal(okApply.ok, true, "非 strict 合法 resolve 写盘照常工作");
  assert.match(readFileSync(file, "utf8"), /const a = 9\b/, "非 strict 合法写盘确实更新临时夹具");
});

test("ast_edit #4：注册后的工具 execute 在 env 切到 strict 后二次拒写", async () => {
  await withChildEnv(
    {
      PI_DISPATCH_DEPTH: "1",
      [AST_EDIT_ENV]: AST_JSON,
      PI_DISPATCH_READ_ONLY: "lenient",
    },
    async () => {
      const mock = mockChildPi();
      entry(mock.pi as never);
      for (const handler of mock.handlers.get("session_start") ?? []) {
        await handler(undefined, { mode: "rpc", cwd: process.cwd(), model: undefined });
      }
      const def = mock.tools.get("ast_edit") as
        | {
            execute: (
              id: string,
              args: unknown,
            ) => Promise<{ content: Array<{ type: string; text: string }> }>;
          }
        | undefined;
      assert.ok(def, "lenient 且有合法 env 时工具已注册");

      // 工具已注册后 env 切到 strict（例如被包裹/伪造调用）：execute 每次调用实时读 env 拒写。
      process.env.PI_DISPATCH_READ_ONLY = "strict";
      const reply = await def.execute("call-1", { resolve: "尝试直接写盘" });
      const payload = JSON.parse(reply.content[0]!.text) as Record<string, unknown>;
      assert.equal(
        payload.reason,
        "read-only-strict",
        "工具 execute 边界在 strict 下必须返回 read-only-strict 拒写",
      );
      assert.equal(payload.ok, false);
    },
  );
});

test("适配层 #4：strict 下 tool_call 钩子拒写 ast_edit/edit/write/bash（含 codemode 子调用）", async () => {
  const strictMounted = await mountChild({
    PI_DISPATCH_DEPTH: "1",
    PI_DISPATCH_READ_ONLY: "strict",
  });
  const hookHandlers = strictMounted.handlers.get("tool_call") ?? [];
  const runHooks = async (toolName: string) => {
    const results = await Promise.all(
      hookHandlers.map((handler) =>
        Promise.resolve(
          handler(
            {
              type: "tool_call",
              toolName,
              toolCallId: `outer-1/${toolName}`,
              parentToolCallId: "outer-1",
              input: {},
            },
            { mode: "rpc", cwd: process.cwd() },
          ),
        ),
      ),
    );
    return results.some(
      (r) => r !== null && typeof r === "object" && (r as { block?: unknown }).block === true,
    );
  };

  await withChildEnv({ PI_DISPATCH_READ_ONLY: "strict" }, async () => {
    for (const toolName of ["ast_edit", "edit", "write", "bash"]) {
      assert.equal(
        await runHooks(toolName),
        true,
        `strict tool_call 边界必须拦截写工具 ${toolName}（含 codemode 子调用）`,
      );
    }
    for (const toolName of [
      "read",
      "grep",
      "find",
      "ls",
      "child_report",
      "child_progress",
      "blackboard_write",
    ]) {
      assert.equal(
        await runHooks(toolName),
        false,
        `strict tool_call 边界不得误拦只读/回执/黑板工具 ${toolName}`,
      );
    }

    // handler 动态读 env：切回非 strict 后同一批写工具调用不再被 strict 守卫拦截。
    process.env.PI_DISPATCH_READ_ONLY = "lenient";
    for (const toolName of ["ast_edit", "edit", "write", "bash"]) {
      assert.equal(
        await runHooks(toolName),
        false,
        `非 strict（lenient）下 strict 守卫不得拦截 ${toolName}`,
      );
    }
  });
});

test("非 strict 对照 #4：ast_edit 会话缺省 canWrite 时合法预览+写盘不回归", (t) => {
  const dir = tempRoot(t, "pi-ast-normal-");
  const file = join(dir, "b.ts");
  writeFileSync(file, "const b = 1;\n", "utf8");
  const session = createAstEditSession({ cwd: dir, maxFiles: 10, maxCharsPerFile: 1000 });
  const preview = session.execute({
    ops: [{ pat: "const $B = $V", out: "const $B = 2" }],
    paths: ["b.ts"],
  });
  assert.equal(preview.ok, true, "缺省 canWrite 时预览照常成功");
  const applied = session.execute({ resolve: "正常两阶段写盘" });
  assert.equal(applied.ok, true);
  assert.match(readFileSync(file, "utf8"), /const b = 2\b/);
});
test("适配层 #4 收口补测：AST_EDIT 取值 × 只读标记矩阵下注册边界精确判定", async () => {
  const astJson = AST_JSON;
  const cases: Array<{ raw: string | undefined; marker: string | undefined; expected: boolean }> = [
    { raw: undefined, marker: undefined, expected: false },
    { raw: undefined, marker: "strict", expected: false },
    { raw: "0", marker: undefined, expected: false },
    { raw: "0", marker: "lenient", expected: false },
    { raw: "0", marker: "strict", expected: false },
    { raw: astJson, marker: "strict", expected: false },
    { raw: astJson, marker: "lenient", expected: true },
    { raw: astJson, marker: undefined, expected: true },
  ];
  for (const c of cases) {
    const overrides: Record<string, string> = { PI_DISPATCH_DEPTH: "1" };
    if (c.raw !== undefined) overrides[AST_EDIT_ENV] = c.raw;
    if (c.marker !== undefined) overrides.PI_DISPATCH_READ_ONLY = c.marker;
    const mounted = await mountChild(overrides);
    assert.equal(
      mounted.tools.has("ast_edit"),
      c.expected,
      `AST_EDIT=${c.raw ?? "<unset>"} READ_ONLY=${c.marker ?? "<unset>"} 时注册边界应符合预期`,
    );
  }
});

test("适配层 #4 收口补测：depth=0 父进程不挂 strict 拒写钩子，depth=1 孩子挂载作正对照", async () => {
  await withChildEnv(
    { PI_DISPATCH_DEPTH: "0", PI_DISPATCH_READ_ONLY: "strict", [AST_EDIT_ENV]: AST_JSON },
    async () => {
      const mock = mockChildPi();
      entry(mock.pi as never);
      const handlers = mock.handlers.get("tool_call") ?? [];
      for (const handler of handlers) {
        const r = await handler(
          { type: "tool_call", toolName: "bash", toolCallId: "p1", input: { command: "true" } },
          { mode: "rpc", cwd: process.cwd() },
        );
        assert.notEqual(
          r && typeof r === "object" ? (r as { block?: unknown }).block : undefined,
          true,
          "depth=0 父进程不得注册 strict tool_call 拒写守卫",
        );
      }
    },
  );

  await withChildEnv({ PI_DISPATCH_DEPTH: "1", PI_DISPATCH_READ_ONLY: "strict" }, async () => {
    const mock = mockChildPi();
    entry(mock.pi as never);
    const handlers = mock.handlers.get("tool_call") ?? [];
    let sawStrictBlock = false;
    for (const handler of handlers) {
      const r = await handler(
        { type: "tool_call", toolName: "bash", toolCallId: "c1", input: { command: "true" } },
        { mode: "rpc", cwd: process.cwd() },
      );
      if (r && typeof r === "object" && (r as { block?: unknown }).block === true)
        sawStrictBlock = true;
    }
    assert.equal(sawStrictBlock, true, "depth=1 strict 孩子正对照必须挂上并触发 strict 拒写守卫");
  });
});
