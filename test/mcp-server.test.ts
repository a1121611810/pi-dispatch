// MCP server 测试：stdio 测真源码子进程（不碰 dist），单元测直接 import src/bin/mcp.ts。
// 反假绿：每次等待响应带 8s deadline，超时 kill 子进程并 fail；进程退出后所有 stdout 行必须 JSON.parse 成功。
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { runAudit } from "../src/bin/audit-runner.ts";
import { AUDIT_TOOL_PARAMETERS } from "../src/bin/audit-runner.ts";
import { isDirectInvocation } from "../src/bin/entry-guard.ts";
import {
  MCP_SERVER_NAME,
  MCP_TOOL_DESCRIPTION,
  MCP_TOOL_NAME,
  createMcpServer,
  listAuditTools,
  toCallToolResult,
} from "../src/bin/mcp.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

const claudeLine = (type: string, blocks: unknown[]): string =>
  JSON.stringify({ type, message: { content: blocks } });

function unverifiedFixture(dir: string): string {
  const file = join(dir, "unverified.jsonl");
  writeFileSync(
    file,
    [claudeLine("assistant", [{ type: "text", text: "改了 `src/b.ts`。" }])].join("\n"),
    "utf8",
  );
  return file;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  result?: Record<string, unknown>;
  error?: unknown;
}

interface StdioClient {
  child: ChildProcessWithoutNullStreams;
  stderr: () => string;
  rawLines: string[];
  send: (msg: Record<string, unknown>) => void;
  request: (
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<JsonRpcMessage>;
  close: () => Promise<number | null>;
}

function makeClient(command: string, args: string[]): StdioClient {
  const child = spawn(command, args, {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  }) as ChildProcessWithoutNullStreams;
  const pending = new Map<number, { resolve: (m: JsonRpcMessage) => void }>();
  const buffered = new Map<number, JsonRpcMessage>();
  const rawLines: string[] = [];
  let stderrText = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    rawLines.push(line);
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      // 非 JSON 行留到收尾断言统一报（这里只计数证据）
      return;
    }
    const id = msg.id;
    if (typeof id !== "number") return;
    const wait = pending.get(id);
    if (wait) {
      pending.delete(id);
      wait.resolve(msg);
    } else buffered.set(id, msg);
  });
  let exited: Promise<number | null> | undefined;
  const close = (): Promise<number | null> => {
    if (!exited) {
      exited = new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve(child.exitCode);
        }, 6000);
        child.once("close", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.stdin.end();
      });
    }
    return exited;
  };

  return {
    child,
    stderr: () => stderrText,
    rawLines,
    send: (msg) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    },
    request: (id, method, params) =>
      new Promise<JsonRpcMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(
            new Error(
              `MCP 请求超时（8s deadline）：id=${id} method=${method} stderr=${stderrText.slice(0, 500)}`,
            ),
          );
        }, 8000);
        pending.set(id, {
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
        const hit = buffered.get(id);
        if (hit) {
          buffered.delete(id);
          clearTimeout(timer);
          pending.delete(id);
          resolve(hit);
        }
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`,
        );
      }),
    close,
  };
}

test("MCP toCallToolResult：业务判词 unverified 不带 isError 且 structuredContent 与 text 摘要一致", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-mcp-unv-"));
  try {
    const outcome = await runAudit({ file: unverifiedFixture(dir), format: "claude" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.result.deliverable, "unverified");
    assert.ok(outcome.result.mismatch.paths.includes("src/b.ts"));
    assert.equal(outcome.exitCode, 1);

    const res = toCallToolResult(outcome);
    assert.equal("isError" in res, false);
    assert.notEqual(res.isError, true);
    assert.equal(res.structuredContent.deliverable, "unverified");
    assert.deepEqual(res.structuredContent.mismatch, {
      paths: ["src/b.ts"],
      commands: [],
    });
    assert.deepEqual(JSON.parse(res.content[0]!.text), res.structuredContent);

    // verified exit 0 同样不带 isError
    const verified = await runAudit({
      file: join(root, "test/fixtures/session-audit/codex-live.jsonl"),
      format: "codex",
      cwd: "/tmp/cx",
    });
    assert.equal(verified.exitCode, 0);
    const vRes = toCallToolResult(verified);
    assert.equal("isError" in vRes, false);
    assert.equal(vRes.structuredContent.deliverable, "verified");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP toCallToolResult：解析失败 exitCode 2 带 isError true 且摘要含错误原因", async () => {
  const bad = await runAudit({ format: "not-a-format" as never });
  assert.equal(bad.exitCode, 2);
  if (bad.ok) return;
  const res = toCallToolResult(bad);
  assert.equal(res.isError, true);
  assert.equal(res.structuredContent.exitCode, 2);
  assert.equal(res.structuredContent.deliverable, null);
  assert.ok(String(res.structuredContent.error).includes(bad.reason));
  assert.deepEqual(JSON.parse(res.content[0]!.text), res.structuredContent);

  const maxErr = await runAudit({ maxReceipts: -1 });
  assert.equal(toCallToolResult(maxErr).isError, true);
});

test("MCP tools/list 声明与 createMcpServer：唯一 audit_session 工具、schema 共用、无 zod 手写依赖", () => {
  const listed = listAuditTools();
  assert.equal(listed.tools.length, 1);
  const tool = listed.tools[0]!;
  assert.equal(tool.name, MCP_TOOL_NAME);
  assert.equal(tool.name, "audit_session");
  assert.equal(tool.description, MCP_TOOL_DESCRIPTION);
  assert.match(tool.description, /不依赖 pi 扩展/);
  assert.match(tool.description, /优先用原生工具/);
  assert.equal(tool.inputSchema, AUDIT_TOOL_PARAMETERS);

  const server = createMcpServer();
  assert.equal(typeof server.connect, "function");
});

test("MCP stdio（源码）：initialize、tools/list、tools/call 逐行握手且 stdout 全是合法 JSON-RPC", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-mcp-stdio-"));
  const client = makeClient(process.execPath, ["--experimental-strip-types", "src/bin/mcp.ts"]);
  try {
    const init = await client.request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pi-dispatch-test", version: "1.0.0" },
    });
    assert.equal(init.id, 1);
    assert.equal(
      init.result?.serverInfo && (init.result.serverInfo as { name: string }).name,
      MCP_SERVER_NAME,
    );
    client.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const list = await client.request(2, "tools/list");
    const tools = list.result?.tools as Array<{ name: string; description: string }> | undefined;
    assert.ok(Array.isArray(tools), "tools/list 返回 tools 数组");
    assert.ok(
      tools.some((t) => t.name === "audit_session"),
      "tools/list 含 audit_session 工具",
    );
    assert.equal(tools.length, 1);

    const file = unverifiedFixture(dir);
    const call = await client.request(3, "tools/call", {
      name: "audit_session",
      arguments: { file, format: "claude" },
    });
    assert.equal(call.id, 3);
    const sc = call.result?.structuredContent as {
      deliverable: string;
      mismatch: { paths: string[] };
      exitCode: number;
    };
    assert.equal(sc.deliverable, "unverified");
    assert.ok(sc.mismatch.paths.includes("src/b.ts"));
    assert.equal(sc.exitCode, 1);
    assert.notEqual(call.result?.isError, true);

    // 坏参数调用：isError true 但进程不崩、stdout 仍是干净 JSON-RPC
    const badCall = await client.request(4, "tools/call", {
      name: "audit_session",
      arguments: { file, format: "claude", maxReceipts: 0 },
    });
    assert.equal(badCall.result?.isError, true);

    const exitCode = await client.close();
    assert.equal(exitCode, 0, `MCP 进程退出码非 0：${client.stderr()}`);
    const parsed = client.rawLines.map((line) => JSON.parse(line) as JsonRpcMessage);
    assert.ok(
      parsed.length >= 4,
      `至少收到 initialize/list/call/badCall 四条响应，实得 ${parsed.length}`,
    );
    for (const msg of parsed) assert.equal(msg.jsonrpc, "2.0");
    // 阳性对偶：stdout 零非 JSON 行 ↔ 确实收到非空业务结果
    assert.ok(sc.mismatch.paths.length > 0);
  } finally {
    if (client.child.exitCode === null) client.child.kill("SIGKILL");
    await client.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi-dispatch mcp 分流：异步 spawn 透传 stdio 双向握手不死锁（跑源码 mcp.ts）", async () => {
  const client = makeClient(process.execPath, [
    "--experimental-strip-types",
    "src/bin/pi-dispatch.ts",
    "mcp",
  ]);
  try {
    const init = await client.request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "facade-test", version: "1.0.0" },
    });
    assert.equal(
      init.result?.serverInfo && (init.result.serverInfo as { name: string }).name,
      MCP_SERVER_NAME,
    );
    client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const list = await client.request(2, "tools/list");
    const tools = list.result?.tools as Array<{ name: string }>;
    assert.deepEqual(
      tools.map((t) => t.name),
      ["audit_session"],
    );
    const code = await client.close();
    assert.equal(code, 0, client.stderr());
    assert.ok(client.rawLines.length >= 2);
  } finally {
    if (client.child.exitCode === null) client.child.kill("SIGKILL");
  }
});

test("MCP isDirectInvocation 守卫：区分直接执行与 import（防测试加载时误连 stdio）", () => {
  const self = fileURLToPath(import.meta.url);
  assert.equal(isDirectInvocation(undefined, self), false);
  assert.equal(isDirectInvocation(join(root, "no-such-entry.ts"), self), false);
  assert.equal(isDirectInvocation(process.argv[1], process.argv[1]!), true);
});
