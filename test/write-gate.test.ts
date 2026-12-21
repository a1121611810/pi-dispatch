// 写后语法校验门（孩子侧）：edit/write 成功后 parse 回读，坏语法回滚 + tool_result 改错。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Lang } from "@ast-grep/napi";

import { TaskEngine, childEnvFor } from "../src/core/engine.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { registerWriteGate } from "../src/index.ts";
import {
  DEFAULT_WRITE_GATE_ENABLED,
  WRITE_GATE_ENV,
  checkWriteResult,
  hasSyntaxError,
  rememberWriteCall,
  type WriteGateState,
} from "../src/write-gate/gate.ts";
import { fakeChildHost } from "./helpers/child-host.ts";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "write-gate-"));
}

test("write-gate：合法写入放行（不替换 tool_result、不改文件）", () => {
  const dir = tmpDir();
  const file = join(dir, "a.ts");
  writeFileSync(file, "const x = 1;\n", "utf8");
  const state: WriteGateState = new Map();
  rememberWriteCall(state, { toolCallId: "c1", toolName: "edit", input: { path: "a.ts" } }, dir);
  assert.equal(state.size, 1);
  writeFileSync(file, "const x = 2;\n", "utf8");
  const result = checkWriteResult(state, { toolCallId: "c1", toolName: "edit", isError: false });
  assert.equal(result, undefined, "语法没问题 ⇒ 不替换结果");
  assert.equal(readFileSync(file, "utf8"), "const x = 2;\n", "文件保持新内容");
  assert.equal(state.size, 0, "pending 记录已清");
});

test("write-gate：坏语法被回滚并改写成错误（structuredContent 不带残留）", () => {
  const dir = tmpDir();
  const file = join(dir, "a.ts");
  writeFileSync(file, "const x = 1;\n", "utf8");
  const state: WriteGateState = new Map();
  rememberWriteCall(state, { toolCallId: "c1", toolName: "write", input: { path: "a.ts" } }, dir);
  writeFileSync(file, "const x = ;\n", "utf8");
  const result = checkWriteResult(state, { toolCallId: "c1", toolName: "write", isError: false });
  assert.ok(result);
  assert.equal(result.isError, true);
  assert.equal(
    result.content[0]!.text,
    "写后语法校验失败：a.ts 解析出错，已回滚这次写入；请重读该文件后重试",
  );
  assert.equal(
    "structuredContent" in result,
    false,
    "只回 content + isError，旧 structuredContent 不残留",
  );
  assert.equal(readFileSync(file, "utf8"), "const x = 1;\n", "回滚到改前内容");
});

test("write-gate：改前文件不存在 ⇒ 回滚 = 删除新文件", () => {
  const dir = tmpDir();
  const file = join(dir, "new.ts");
  const state: WriteGateState = new Map();
  rememberWriteCall(state, { toolCallId: "c1", toolName: "write", input: { path: "new.ts" } }, dir);
  assert.equal(existsSync(file), false);
  writeFileSync(file, "function {\n", "utf8");
  const result = checkWriteResult(state, { toolCallId: "c1", toolName: "write", isError: false });
  assert.ok(result);
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /写后语法校验失败：new.ts/);
  assert.equal(existsSync(file), false, "改前不存在 ⇒ 删掉坏的新文件");
});

test("write-gate：不支持的扩展名跳过（.md/.json/.txt 不校验不过问）", () => {
  const dir = tmpDir();
  const state: WriteGateState = new Map();
  for (const name of ["notes.md", "data.json", "plain.txt"]) {
    const file = join(dir, name);
    rememberWriteCall(state, { toolCallId: name, toolName: "write", input: { path: name } }, dir);
    writeFileSync(file, "{ broken [[[", "utf8");
    const result = checkWriteResult(state, {
      toolCallId: name,
      toolName: "write",
      isError: false,
    });
    assert.equal(result, undefined, `${name} 不支持 ⇒ 跳过`);
    assert.equal(readFileSync(file, "utf8"), "{ broken [[[", "不支持的扩展名不动文件");
  }
  // 但支持的语言才报
  assert.equal(hasSyntaxError("const x = ;", Lang.TypeScript), true);
  assert.equal(hasSyntaxError("const x = 1;", Lang.TypeScript), false);
});

test("write-gate：只认 edit/write；失败结果不动；坏事件形状/缺 id 忽略", () => {
  const dir = tmpDir();
  const state: WriteGateState = new Map();
  // 非写类工具不记
  for (const toolName of ["bash", "read", "ast_edit", "child_report", "writex"]) {
    rememberWriteCall(state, { toolCallId: toolName, toolName, input: { path: "a.ts" } }, dir);
  }
  // 缺 toolCallId / 空 id / 坏 input / 坏 path 都不记
  rememberWriteCall(state, { toolName: "edit", input: { path: "a.ts" } }, dir);
  rememberWriteCall(state, { toolCallId: "", toolName: "edit", input: { path: "a.ts" } }, dir);
  rememberWriteCall(state, { toolCallId: "x1", toolName: "edit", input: null }, dir);
  rememberWriteCall(state, { toolCallId: "x2", toolName: "edit", input: [] }, dir);
  rememberWriteCall(state, { toolCallId: "x3", toolName: "edit", input: {} }, dir);
  rememberWriteCall(state, { toolCallId: "x4", toolName: "edit", input: { path: 5 } }, dir);
  rememberWriteCall(state, { toolCallId: "x5", toolName: "edit", input: { path: "" } }, dir);
  rememberWriteCall(
    state,
    { toolCallId: "x6", toolName: "edit", input: Object.assign([], { path: "a.ts" }) },
    dir,
  );
  assert.equal(state.size, 0, "全都没记（数组带 path 也不行）");

  // 失败的写（isError=true）不校验不回滚
  const file = join(dir, "a.ts");
  writeFileSync(file, "const x = 1;\n", "utf8");
  rememberWriteCall(state, { toolCallId: "e1", toolName: "edit", input: { path: "a.ts" } }, dir);
  writeFileSync(file, "const x = ;\n", "utf8");
  assert.equal(
    checkWriteResult(state, { toolCallId: "e1", toolName: "edit", isError: true }),
    undefined,
  );
  assert.equal(readFileSync(file, "utf8"), "const x = ;\n", "失败结果不回滚");
  assert.equal(state.size, 0);

  // 没记过的 id / 缺 id / 结果工具名对不上 ⇒ 不动作
  assert.equal(
    checkWriteResult(state, { toolCallId: "nope", toolName: "edit", isError: false }),
    undefined,
  );
  assert.equal(checkWriteResult(state, { toolName: "edit", isError: false }), undefined);
  rememberWriteCall(state, { toolCallId: "e2", toolName: "edit", input: { path: "a.ts" } }, dir);
  assert.equal(
    checkWriteResult(state, { toolCallId: "e2", toolName: "bash", isError: false }),
    undefined,
  );
  // 结果时文件已不在（读不回）⇒ 不误报
  rememberWriteCall(
    state,
    { toolCallId: "e3", toolName: "write", input: { path: "gone.ts" } },
    dir,
  );
  writeFileSync(join(dir, "gone.ts"), "const y = ;\n", "utf8");
  const readFail = checkWriteResult(
    state,
    { toolCallId: "e3", toolName: "write", isError: false },
    {
      readFile: () => {
        throw new Error("EACCES");
      },
    },
  );
  assert.equal(readFail, undefined);
});

test("write-gate：回滚失败也在错误里说清（不静默谎称已回滚）", () => {
  const dir = tmpDir();
  const file = join(dir, "a.ts");
  writeFileSync(file, "const x = 1;\n", "utf8");
  const state: WriteGateState = new Map();
  rememberWriteCall(state, { toolCallId: "c1", toolName: "edit", input: { path: "a.ts" } }, dir);
  writeFileSync(file, "const x = ;\n", "utf8");
  const result = checkWriteResult(
    state,
    { toolCallId: "c1", toolName: "edit", isError: false },
    {
      writeFile: () => {
        throw new Error("EACCES");
      },
    },
  );
  assert.ok(result);
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /回滚失败：EACCES/);
  // 新建文件回滚时文件已经不在了（rm -f 语义）：不把「已经没了」当回滚失败
  const stateGone: WriteGateState = new Map();
  rememberWriteCall(
    stateGone,
    { toolCallId: "c3", toolName: "write", input: { path: "gone.ts" } },
    dir,
  );
  const goneResult = checkWriteResult(
    stateGone,
    { toolCallId: "c3", toolName: "write", isError: false },
    { readFile: () => "const broken = ;\n" },
  );
  assert.ok(goneResult);
  assert.equal(
    goneResult.content[0]!.text,
    "写后语法校验失败：gone.ts 解析出错，已回滚这次写入；请重读该文件后重试",
  );
  // 删除路径失败同样说清
  const state2: WriteGateState = new Map();
  rememberWriteCall(state2, { toolCallId: "c2", toolName: "write", input: { path: "b.ts" } }, dir);
  writeFileSync(join(dir, "b.ts"), "const b = ;\n", "utf8");
  const result2 = checkWriteResult(
    state2,
    { toolCallId: "c2", toolName: "write", isError: false },
    {
      removeFile: () => {
        throw new Error("EROFS");
      },
    },
  );
  assert.ok(result2);
  assert.match(result2.content[0]!.text, /回滚失败：EROFS/);
});

test("write-gate：registerWriteGate 只在 env 开关为 1 时挂 handler，事件流 tool_call→tool_result 回滚", () => {
  assert.equal(DEFAULT_WRITE_GATE_ENABLED, true);
  const fakePi = () => {
    const handlers = new Map<string, Array<(event: unknown) => unknown>>();
    return {
      handlers,
      pi: {
        on(event: string, handler: (event: unknown) => unknown) {
          handlers.set(event, [...(handlers.get(event) ?? []), handler]);
          return () => {};
        },
      } as never,
    };
  };

  const oldEnv = process.env[WRITE_GATE_ENV];
  const oldCwd = process.cwd();
  const dir = tmpDir();
  try {
    delete process.env[WRITE_GATE_ENV];
    const off = fakePi();
    registerWriteGate(off.pi);
    assert.equal(off.handlers.size, 0, "env 没开不挂 handler");

    process.env[WRITE_GATE_ENV] = "1";
    const on = fakePi();
    registerWriteGate(on.pi);
    assert.deepEqual([...on.handlers.keys()].sort(), ["tool_call", "tool_result"]);
    process.chdir(dir);
    writeFileSync(join(dir, "a.ts"), "const x = 1;\n", "utf8");
    const call = on.handlers.get("tool_call")![0]!;
    const result = on.handlers.get("tool_result")![0]!;
    call({ toolCallId: "t1", toolName: "edit", input: { path: "a.ts" } });
    writeFileSync(join(dir, "a.ts"), "const x = ;\n", "utf8");
    const replaced = result({ toolCallId: "t1", toolName: "edit", isError: false });
    assert.ok(replaced);
    assert.equal((replaced as { isError: boolean }).isError, true);
    assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "const x = 1;\n");
  } finally {
    process.chdir(oldCwd);
    if (oldEnv === undefined) delete process.env[WRITE_GATE_ENV];
    else process.env[WRITE_GATE_ENV] = oldEnv;
  }
});

test("write-gate：childEnvFor 走 env 通道（开了注开关、没开擦掉继承来的）", () => {
  const inherited = { [WRITE_GATE_ENV]: "1" };
  const cleared = childEnvFor(inherited, "t1");
  assert.equal(WRITE_GATE_ENV in cleared, false, "没开就擦掉继承来的开关");
  const enabled = childEnvFor(inherited, "t2", undefined, undefined, undefined, true);
  assert.equal(enabled[WRITE_GATE_ENV], "1");
  const off = childEnvFor(inherited, "t3", undefined, undefined, undefined, false);
  assert.equal(WRITE_GATE_ENV in off, false);
});

test("write-gate：engine 把 writeGate 开关经 childEnvFor 注给孩子（开=1，关/缺省擦掉继承来的）", async () => {
  const seen: NodeJS.ProcessEnv[] = [];
  const spawn = (_argv: string[], env: NodeJS.ProcessEnv) => {
    seen.push(env);
    const exits: Array<(code: number, stderr: string) => void> = [];
    setTimeout(() => {
      for (const listener of exits) listener(0, "");
    }, 5);
    return {
      pid: 3000 + seen.length,
      onOutput: () => {},
      onExit: (cb: (code: number, stderr: string) => void) => exits.push(cb),
      kill: () => {},
    };
  };
  const machine = {
    readSpec: () => ({ totalBytes: 24 * 1024 ** 3, cpus: 10 }),
    readAvailable: () => 5 * 1024 ** 3,
  };
  const make = (writeGate?: boolean) =>
    new TaskEngine({
      registry: new TaskRegistry(),
      machineReader: machine,
      host: fakeChildHost(spawn, () => ["pi"]),
      hostMode: "one-shot",
      stallMs: 0,
      ...(writeGate === undefined ? {} : { writeGate }),
    });
  await make(true).dispatch({ task: "t" });
  assert.equal(seen[0]?.PI_DISPATCH_WRITE_GATE, "1", "开了就注开关");
  const old = process.env[WRITE_GATE_ENV];
  process.env[WRITE_GATE_ENV] = "1";
  try {
    await make(false).dispatch({ task: "t" });
    assert.equal(WRITE_GATE_ENV in (seen[1] ?? {}), false, "关了擦掉继承来的开关");
  } finally {
    if (old === undefined) delete process.env[WRITE_GATE_ENV];
    else process.env[WRITE_GATE_ENV] = old;
  }
});
