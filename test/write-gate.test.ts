// 写后语法校验门（孩子侧）：edit/write 成功后 parse 回读，坏语法回滚 + tool_result 改错。
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Lang } from "@ast-grep/napi";

import { TaskEngine, childEnvFor } from "../src/core/engine.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { registerWriteGate } from "../src/index.ts";
import {
  BASH_SNAPSHOT_MAX_FILES,
  BASH_SNAPSHOT_MAX_FILE_BYTES,
  DEFAULT_WRITE_GATE_ENABLED,
  WRITE_GATE_ENV,
  checkWriteResult,
  hasSyntaxError,
  rememberBashCall,
  rememberWriteCall,
  snapshotCodeFiles,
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

// ── bash 覆盖：快照 + 重扫对比 + 回滚 ───────────────────────────────────────

test("write-gate：snapshotCodeFiles 只收代码文件，跳过 node_modules/.git/dist/隐藏目录/符号链接/非代码", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "a.ts"), "const a = 1;\n", "utf8");
  writeFileSync(join(dir, "notes.md"), "# hi", "utf8");
  writeFileSync(join(dir, "data.json"), "{}", "utf8");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "b.js"), "const b = 1;\n", "utf8");
  for (const skipped of ["node_modules", ".git", "dist", ".hidden"]) {
    mkdirSync(join(dir, skipped));
    writeFileSync(join(dir, skipped, "bad.ts"), "const x = ;\n", "utf8");
  }
  symlinkSync(join(dir, "a.ts"), join(dir, "link.ts"));
  const snap = snapshotCodeFiles(dir);
  assert.deepEqual([...snap.files.keys()].sort(), ["a.ts", "sub/b.js"]);
  assert.equal(snap.files.get("a.ts"), "const a = 1;\n");
  assert.equal(snap.truncated, false);
  assert.deepEqual(snap.limits, {
    maxFileBytes: BASH_SNAPSHOT_MAX_FILE_BYTES,
    maxFiles: BASH_SNAPSHOT_MAX_FILES,
  });
  assert.equal(BASH_SNAPSHOT_MAX_FILE_BYTES, 512 * 1024);
  assert.equal(BASH_SNAPSHOT_MAX_FILES, 2000);
  // 读不了的目录不炸：当空快照
  const missing = snapshotCodeFiles(join(dir, "no-such-dir"));
  assert.equal(missing.files.size, 0);
  assert.equal(missing.truncated, false);
});

test("write-gate：snapshotCodeFiles 单文件大小上限与文件数上限（超限跳过 / 记 truncated）", () => {
  const dir = tmpDir();
  const small = "const s = 1;\n";
  writeFileSync(join(dir, "small.ts"), small, "utf8");
  writeFileSync(join(dir, "big.ts"), "const big = 1;\n".repeat(10), "utf8");
  const bySize = snapshotCodeFiles(dir, { maxFileBytes: 20 });
  assert.deepEqual([...bySize.files.keys()], ["small.ts"], "超大小上限的文件跳过");
  const exactBytes = snapshotCodeFiles(dir, { maxFileBytes: small.length });
  assert.ok(exactBytes.files.has("small.ts"), "恰好等于大小上限要收");

  const many = tmpDir();
  for (const name of ["a.ts", "b.ts", "c.ts"]) {
    writeFileSync(join(many, name), "const x = 1;\n", "utf8");
  }
  const two = snapshotCodeFiles(many, { maxFiles: 2 });
  assert.deepEqual([...two.files.keys()], ["a.ts", "b.ts"]);
  assert.equal(two.truncated, true, "撞文件数上限 ⇒ truncated 并跳过后续");
  // 恰好等于上限且后面没有更多代码文件 ⇒ 不算截断
  const exactCountDir = tmpDir();
  writeFileSync(join(exactCountDir, "a.ts"), "const x = 1;\n", "utf8");
  writeFileSync(join(exactCountDir, "b.ts"), "const x = 1;\n", "utf8");
  writeFileSync(join(exactCountDir, "note.md"), "x", "utf8");
  const exactCount = snapshotCodeFiles(exactCountDir, { maxFiles: 2 });
  assert.equal(exactCount.truncated, false);
  assert.equal(exactCount.files.size, 2);
});

test("bash 写坏代码文件 ⇒ 回滚并在 tool_result 写清（isError=true）", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "a.ts"), "const a = 1;\n", "utf8");
  const state: WriteGateState = new Map();
  rememberBashCall(
    state,
    { toolCallId: "b1", toolName: "bash", input: { command: "perl -i -pe 's/1/;/'" } },
    dir,
  );
  assert.equal(state.size, 1);
  writeFileSync(join(dir, "a.ts"), "const a = ;\n", "utf8");
  const result = checkWriteResult(state, { toolCallId: "b1", toolName: "bash", isError: false });
  assert.ok(result);
  assert.equal(result.isError, true);
  assert.equal(
    result.content[0]!.text,
    "bash 调用把 a.ts 写成语法错误，已回滚该文件到调用前内容；请用 edit 工具做这处修改",
  );
  assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "const a = 1;\n", "恢复到快照内容");
  assert.equal(state.size, 0, "pending 已清");
});

test("bash 新建坏文件 ⇒ 回滚=删除；合法改动保留；删除不动", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "ok.ts"), "const ok = 1;\n", "utf8");
  writeFileSync(join(dir, "gone.ts"), "const gone = 1;\n", "utf8");
  const state: WriteGateState = new Map();
  rememberBashCall(state, { toolCallId: "b1", toolName: "bash", input: { command: "sh" } }, dir);
  writeFileSync(join(dir, "newbad.ts"), "function (\n", "utf8");
  writeFileSync(join(dir, "ok.ts"), "const ok = 2;\n", "utf8");
  unlinkSync(join(dir, "gone.ts"));
  const result = checkWriteResult(state, { toolCallId: "b1", toolName: "bash", isError: false });
  assert.ok(result);
  assert.equal(result.isError, true);
  assert.equal(
    result.content[0]!.text,
    "bash 调用把 newbad.ts 写成语法错误，已回滚该文件到调用前内容；请用 edit 工具做这处修改",
  );
  assert.equal(existsSync(join(dir, "newbad.ts")), false, "新建的坏文件删掉");
  assert.equal(readFileSync(join(dir, "ok.ts"), "utf8"), "const ok = 2;\n", "合法改动保留");
  assert.equal(existsSync(join(dir, "gone.ts")), false, "删除不动（不回滚）");
});

test("bash 写合法文件 / 只跑 ls 不动文件 ⇒ 不改写结果；未变化的预存坏文件不触发回滚", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "a.ts"), "const a = 1;\n", "utf8");
  writeFileSync(join(dir, "broken.ts"), "const preexisting = ;\n", "utf8");
  const state: WriteGateState = new Map();

  // 写合法新文件 + 合法修改：不动文件、不替换结果
  rememberBashCall(state, { toolCallId: "b1", toolName: "bash", input: {} }, dir);
  writeFileSync(join(dir, "b.ts"), "const b = 2;\n", "utf8");
  writeFileSync(join(dir, "a.ts"), "const a = 2;\n", "utf8");
  assert.equal(
    checkWriteResult(state, { toolCallId: "b1", toolName: "bash", isError: false }),
    undefined,
  );
  assert.equal(readFileSync(join(dir, "b.ts"), "utf8"), "const b = 2;\n");
  assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "const a = 2;\n");

  // ls 不动文件：快照无变化 ⇒ undefined；预存坏文件没变化，不 parse 也不触发改写
  rememberBashCall(state, { toolCallId: "b2", toolName: "bash", input: { command: "ls" } }, dir);
  assert.equal(
    checkWriteResult(state, { toolCallId: "b2", toolName: "bash", isError: false }),
    undefined,
  );
  assert.equal(readFileSync(join(dir, "broken.ts"), "utf8"), "const preexisting = ;\n");
});

test("bash 多个坏文件全回滚；失败结果（isError=true）不校验不回滚", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "a.ts"), "const a = 1;\n", "utf8");
  writeFileSync(join(dir, "b.ts"), "const b = 1;\n", "utf8");
  const state: WriteGateState = new Map();
  rememberBashCall(state, { toolCallId: "b1", toolName: "bash", input: {} }, dir);
  writeFileSync(join(dir, "a.ts"), "const a = ;\n", "utf8");
  writeFileSync(join(dir, "b.ts"), "const b = ;\n", "utf8");
  const result = checkWriteResult(state, { toolCallId: "b1", toolName: "bash", isError: false });
  assert.ok(result);
  assert.equal(
    result.content[0]!.text,
    "bash 调用把 a.ts 写成语法错误，已回滚该文件到调用前内容；请用 edit 工具做这处修改\n" +
      "bash 调用把 b.ts 写成语法错误，已回滚该文件到调用前内容；请用 edit 工具做这处修改",
    "多个坏文件逐条列出",
  );
  assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "const a = 1;\n");
  assert.equal(readFileSync(join(dir, "b.ts"), "utf8"), "const b = 1;\n");

  // 失败结果：不校验不回滚
  rememberBashCall(state, { toolCallId: "b2", toolName: "bash", input: {} }, dir);
  writeFileSync(join(dir, "a.ts"), "const a = ;\n", "utf8");
  assert.equal(
    checkWriteResult(state, { toolCallId: "b2", toolName: "bash", isError: true }),
    undefined,
  );
  assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "const a = ;\n", "失败结果不动");
});

test("bash 回滚失败也改写为错误并写明回滚失败（恢复/删除两条路都一样）", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "a.ts"), "const a = 1;\n", "utf8");
  const state: WriteGateState = new Map();
  rememberBashCall(state, { toolCallId: "restore", toolName: "bash", input: {} }, dir);
  writeFileSync(join(dir, "a.ts"), "const a = ;\n", "utf8");
  const restoreFail = checkWriteResult(
    state,
    { toolCallId: "restore", toolName: "bash", isError: false },
    {
      writeFile: () => {
        throw new Error("EACCES");
      },
    },
  );
  assert.ok(restoreFail);
  assert.equal(restoreFail.isError, true);
  assert.match(restoreFail.content[0]!.text, /回滚失败（EACCES）/);

  const state2: WriteGateState = new Map();
  rememberBashCall(state2, { toolCallId: "delete", toolName: "bash", input: {} }, dir);
  writeFileSync(join(dir, "fresh.ts"), "const fresh = ;\n", "utf8");
  const deleteFail = checkWriteResult(
    state2,
    { toolCallId: "delete", toolName: "bash", isError: false },
    {
      removeFile: () => {
        throw new Error("EPERM");
      },
    },
  );
  assert.ok(deleteFail);
  assert.equal(deleteFail.isError, true);
  assert.match(deleteFail.content[0]!.text, /回滚失败（EPERM）/);
});

test("bash 超单文件上限/文件数上限的文件不参与快照也不回滚（口径一致）", () => {
  // 大文件：快照时按上限跳过；结果重扫用同一套 limits，仍跳过 ⇒ 不报错不删
  const dir = tmpDir();
  writeFileSync(join(dir, "a.ts"), "const a = 1;\n", "utf8");
  const state: WriteGateState = new Map();
  rememberBashCall(state, { toolCallId: "size", toolName: "bash", input: {} }, dir, {
    maxFileBytes: 20,
  });
  writeFileSync(join(dir, "bigbad.ts"), "const big = ;\n".repeat(5), "utf8");
  assert.equal(
    checkWriteResult(state, { toolCallId: "size", toolName: "bash", isError: false }),
    undefined,
    "超大小上限的新文件不在快照里，也不被重扫",
  );
  assert.equal(existsSync(join(dir, "bigbad.ts")), true);
  // 文件数上限：快照只收了 a.ts/b.ts；c.ts 之后被跳过
  const many = tmpDir();
  for (const name of ["a.ts", "b.ts", "c.ts"]) {
    writeFileSync(join(many, name), "const x = 1;\n", "utf8");
  }
  const state2: WriteGateState = new Map();
  rememberBashCall(state2, { toolCallId: "count", toolName: "bash", input: {} }, many, {
    maxFiles: 2,
  });
  writeFileSync(join(many, "c.ts"), "const x = ;\n", "utf8");
  assert.equal(
    checkWriteResult(state2, { toolCallId: "count", toolName: "bash", isError: false }),
    undefined,
    "命中数上限后被跳过的文件不参与对比",
  );
  // 但在快照里的文件仍会被校验回滚
  const state3: WriteGateState = new Map();
  rememberBashCall(state3, { toolCallId: "count2", toolName: "bash", input: {} }, many, {
    maxFiles: 2,
  });
  writeFileSync(join(many, "a.ts"), "const a = ;\n", "utf8");
  const rollback = checkWriteResult(state3, {
    toolCallId: "count2",
    toolName: "bash",
    isError: false,
  });
  assert.ok(rollback);
  assert.equal(readFileSync(join(many, "a.ts"), "utf8"), "const x = 1;\n");
});

test("bash 事件形状：只认 bash 调用；缺/空 toolCallId 忽略；结果工具名对不上不动作", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "a.ts"), "const a = 1;\n", "utf8");
  const state: WriteGateState = new Map();
  rememberBashCall(state, { toolName: "bash", input: {} }, dir);
  rememberBashCall(state, { toolCallId: "", toolName: "bash", input: {} }, dir);
  for (const toolName of ["edit", "write", "read", "ast_edit"]) {
    rememberBashCall(state, { toolCallId: toolName, toolName, input: {} }, dir);
  }
  assert.equal(state.size, 0, "非 bash / 缺 id 不记");
  rememberBashCall(state, { toolCallId: "b1", toolName: "bash", input: {} }, dir);
  writeFileSync(join(dir, "a.ts"), "const a = ;\n", "utf8");
  assert.equal(
    checkWriteResult(state, { toolCallId: "b1", toolName: "edit", isError: false }),
    undefined,
    "结果工具名不是 bash ⇒ 不处理（但要清 pending）",
  );
  assert.equal(state.size, 0);
  assert.equal(readFileSync(join(dir, "a.ts"), "utf8"), "const a = ;\n");
});
