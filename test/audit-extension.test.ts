// pi 原生审计扩展测试：直接 import ../src/audit-extension.ts（源码，不碰 dist）。
// 只 import type 引 pi 类型，运行期不加载 pi 包、不碰宿主配置。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import auditExtensionEntry, {
  AUDIT_USAGE_LINE,
  auditOutcomeLines,
  parseAuditCommandArgs,
  registerAuditExtension,
  resolveToolInput,
  toToolResult,
} from "../src/audit-extension.ts";
import {
  AUDIT_TOOL_PARAMETERS,
  renderPlain,
  runAudit,
  summarizeAudit,
  type RunAuditOutcome,
} from "../src/bin/audit-runner.ts";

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

function piSessionFixture(dir: string): string {
  const file = join(dir, "pi-current.jsonl");
  writeFileSync(
    file,
    JSON.stringify({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "读完了。" }] },
    }),
    "utf8",
  );
  return file;
}

test("原生扩展 resolveToolInput：无 file 默认审当前会话且保留其余参数，显式参数不改道", () => {
  const cur = join(tmpdir(), "fake-current-session.jsonl");
  assert.deepEqual(resolveToolInput({}, cur), { file: cur, format: "pi-session" });
  assert.deepEqual(resolveToolInput({ format: "auto", strict: true, maxReceipts: 7 }, cur), {
    file: cur,
    format: "pi-session",
    strict: true,
    maxReceipts: 7,
  });
  assert.deepEqual(resolveToolInput({ format: "pi-session" }, cur), {
    file: cur,
    format: "pi-session",
  });
  // 未传当前会话文件：原样返回
  const empty: { format?: "auto" } = {};
  assert.equal(resolveToolInput(empty, undefined), empty);
  assert.equal(resolveToolInput(empty, ""), empty);
  // 显式 file 不覆盖
  const explicit = { file: "/tmp/other.jsonl", strict: true };
  assert.deepEqual(resolveToolInput(explicit, cur), explicit);
  // 显式其它 format 不覆盖
  for (const format of ["claude", "codex", "pi"] as const) {
    assert.deepEqual(resolveToolInput({ format }, cur), { format });
  }
});

test("原生扩展 toToolResult：unverified 判词正常返回不 throw，text 与摘要一致且 details 完整", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-ext-unv-"));
  try {
    const file = unverifiedFixture(dir);
    const outcome = await runAudit({ file, format: "claude" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.equal(outcome.result.deliverable, "unverified");
    assert.ok(outcome.result.mismatch.paths.includes("src/b.ts"));
    assert.equal(outcome.exitCode, 1);

    const res = toToolResult(outcome);
    assert.equal(res.content.length, 1);
    assert.equal(res.content[0]?.type, "text");
    assert.deepEqual(JSON.parse(res.content[0]!.text), summarizeAudit(outcome));
    assert.equal(res.details.exitCode, 1);
    assert.equal(res.details.result?.deliverable, "unverified");
    assert.equal(res.details.source?.file, file);
    assert.equal(res.details.reason, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("原生扩展 toToolResult：exitCode 2 错误在 text 与 details 里给出 reason 与 hint 且不 throw", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-ext-err-"));
  try {
    const bad = join(dir, "empty.jsonl");
    writeFileSync(bad, "not json\nstill bad\n", "utf8");
    const outcome = await runAudit({ file: bad, format: "claude" });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.exitCode, 2);
    if (outcome.ok) return;
    const res = toToolResult(outcome);
    assert.ok(res.content[0]!.text.includes(outcome.reason), "text 直接含 reason 供模型阅读");
    assert.equal(res.details.exitCode, 2);
    assert.equal(res.details.reason, outcome.reason);
    assert.equal(res.details.result, undefined);
    // 带 hint 的错误分支（非法 format）
    const withHint = await runAudit({ format: "bogus" as never });
    assert.equal(withHint.exitCode, 2);
    const resHint = toToolResult(withHint);
    assert.ok(!withHint.ok && resHint.details.hint === withHint.hint);
    const parsedHint = JSON.parse(resHint.content[0]!.text) as { error: string };
    assert.ok(!withHint.ok && parsedHint.error === `${withHint.reason}\n${withHint.hint}`);

    // verified 正常结果
    const okOutcome: RunAuditOutcome = await runAudit({
      file: join(root, "test/fixtures/session-audit/codex-live.jsonl"),
      format: "codex",
    });
    assert.equal(okOutcome.exitCode, 0);
    assert.equal(toToolResult(okOutcome).details.exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("原生扩展 parseAuditCommandArgs 与 auditOutcomeLines：各参数分支与纯文本行", async () => {
  const cur = "/tmp/cur.jsonl";
  assert.deepEqual(parseAuditCommandArgs("  ", cur), {
    opts: { file: cur, format: "pi-session" },
  });
  assert.deepEqual(parseAuditCommandArgs("", undefined), { opts: {} });
  assert.deepEqual(parseAuditCommandArgs("clear"), { clear: true });
  assert.deepEqual(parseAuditCommandArgs("auto"), { opts: { format: "auto" } });
  assert.deepEqual(parseAuditCommandArgs("codex"), { opts: { format: "codex" } });
  assert.deepEqual(parseAuditCommandArgs("claude /tmp/a b.jsonl"), {
    opts: { format: "claude", file: "/tmp/a b.jsonl" },
  });
  assert.deepEqual(parseAuditCommandArgs("pi-session"), { opts: { format: "pi-session" } });
  assert.deepEqual(parseAuditCommandArgs("/tmp/直接 文件.jsonl"), {
    opts: { file: "/tmp/直接 文件.jsonl" },
  });
  for (const bad of ["--bad", "-x"]) {
    assert.deepEqual(parseAuditCommandArgs(bad), { usage: AUDIT_USAGE_LINE });
  }

  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-ext-lines-"));
  try {
    const out = await runAudit({ file: unverifiedFixture(dir), format: "claude" });
    assert.ok(out.ok);
    assert.deepEqual(auditOutcomeLines(out), renderPlain(out.result).split("\n"));
    assert.match(auditOutcomeLines(out).join("\n"), /判词 unverified/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface CapturedTool {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  execute: (
    id: string,
    args: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{
    content: Array<{ type: string; text: string }>;
    details: Record<string, unknown>;
  }>;
}

interface CapturedCommand {
  description?: string;
  handler: (args: string, ctx: unknown) => Promise<void>;
}

interface CapturedSend {
  message: { customType: string; content: string; display: boolean };
  options: { triggerTurn: boolean };
}

function fakePi(): {
  pi: ExtensionAPI;
  tools: CapturedTool[];
  commands: Map<string, CapturedCommand>;
  sent: CapturedSend[];
} {
  const tools: CapturedTool[] = [];
  const commands = new Map<string, CapturedCommand>();
  const sent: CapturedSend[] = [];
  const pi = {
    registerTool(def: CapturedTool) {
      tools.push(def);
    },
    registerCommand(name: string, def: CapturedCommand) {
      commands.set(name, def);
    },
    sendMessage(message: CapturedSend["message"], options: CapturedSend["options"]) {
      sent.push({ message, options });
    },
  } as unknown as ExtensionAPI;
  return { pi, tools, commands, sent };
}

function fakeCtx(opts: {
  hasUI: boolean;
  cwd: string;
  sessionFile?: string;
  mode?: string;
  widgets: Array<string[] | undefined>;
}) {
  return {
    hasUI: opts.hasUI,
    mode: opts.mode ?? "tui",
    cwd: opts.cwd,
    sessionManager: { getSessionFile: () => opts.sessionFile },
    ui: {
      setWidget: (_key: string, lines: string[] | undefined) => {
        assert.equal(_key, "session-audit");
        opts.widgets.push(lines);
      },
    },
  };
}

async function withOrcaEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.ORCA_STRUCTURED_SESSION;
  try {
    if (value === undefined) delete process.env.ORCA_STRUCTURED_SESSION;
    else process.env.ORCA_STRUCTURED_SESSION = value;
    await fn();
  } finally {
    if (prev === undefined) delete process.env.ORCA_STRUCTURED_SESSION;
    else process.env.ORCA_STRUCTURED_SESSION = prev;
  }
}

test("原生扩展注册 session_audit 与 /audit：工具默认审当前 pi 会话，description 防重复调用", async () => {
  const { pi, tools, commands } = fakePi();
  auditExtensionEntry(pi);
  assert.equal(tools.length, 1);
  assert.equal(commands.size, 1);
  const tool = tools[0]!;
  assert.equal(tool.name, "session_audit");
  assert.equal(tool.parameters, AUDIT_TOOL_PARAMETERS);
  assert.match(tool.description, /进程内直跑/);
  assert.match(tool.description, /优先用它/);
  assert.match(tool.description, /不要改用同名 MCP 工具/);

  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-ext-reg-"));
  try {
    const cur = piSessionFixture(dir);
    const widgets: Array<string[] | undefined> = [];
    const ctx = fakeCtx({ hasUI: true, cwd: dir, sessionFile: cur, widgets });
    const toolOut = await tool.execute("tc1", {}, undefined, undefined, ctx);
    assert.equal(toolOut.details.exitCode, 0);
    const src = toolOut.details.source as { format: string; file: string };
    assert.equal(src.format, "pi-session");
    assert.equal(src.file, cur);

    // 显式 format claude 时即使传了当前会话文件也不改道（claude 读 pi 日志退 2 是真实判词，不 throw）
    const explicitTool = await tool.execute(
      "tc2",
      { file: join(dir, "not-exist.jsonl"), format: "codex" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(explicitTool.details.exitCode, 2);

    // /audit 空参数审当前会话 → 纯文本判词行
    const cmd = commands.get("audit")!;
    await cmd.handler("", ctx);
    assert.equal(widgets.length, 1);
    assert.match(widgets[0]!.join("\n"), /判词 /);

    // /audit 指定文件 → 显示该文件判词行
    const claudeFile = unverifiedFixture(dir);
    await cmd.handler(`${claudeFile}`, ctx);
    assert.equal(widgets.length, 2);
    assert.match(widgets[1]!.join("\n"), /判词 unverified/);
    assert.match(widgets[1]!.join("\n"), /对不上\(路径\) src\/b\.ts/);

    // /audit <format> 自动发现：HOME 里放 codex 会话
    const home = join(dir, "home");
    const codexDir = join(home, ".codex", "sessions", "2026");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "c.jsonl"),
      JSON.stringify({
        type: "item.completed",
        item: { type: "file_change", changes: [{ path: "/repo/src/a.ts" }] },
      }) +
        "\n" +
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "改了 `src/a.ts`。" },
        }),
      "utf8",
    );
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      await cmd.handler("codex", ctx);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
    assert.match(widgets.at(-1)!.join("\n"), /判词 verified/);

    // /audit clear → setWidget(key, undefined) 清面
    await cmd.handler("clear", ctx);
    assert.equal(widgets.at(-1), undefined);

    // 解析不了（- 开头未知选项）→ 一行用法提示
    await cmd.handler("--nope", ctx);
    assert.deepEqual(widgets.at(-1), [AUDIT_USAGE_LINE]);

    // 错误路径（不存在文件）→ 面板显示原因不 throw
    await cmd.handler(join(dir, "missing-file.jsonl"), ctx);
    assert.match(widgets.at(-1)!.join("\n"), /读不了|未找到|一条事件都没认出来/);

    // !ctx.hasUI 直接早退（不跑 runAudit、不调 setWidget）
    const beforeCount = widgets.length;
    const noUi = fakeCtx({ hasUI: false, cwd: dir, sessionFile: cur, widgets });
    await cmd.handler("", noUi);
    await cmd.handler("clear", noUi);
    assert.equal(widgets.length, beforeCount);

    // registerAuditExtension 命名导出与默认导出等价
    const second = fakePi();
    registerAuditExtension(second.pi);
    assert.equal(second.tools.length, 1);
    assert.equal(second.commands.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/audit Orca 卡片模式：审日志结果走 sendMessage 代码块且不调 setWidget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-orca-card-"));
  try {
    const file = unverifiedFixture(dir);
    await withOrcaEnv("1", async () => {
      const { pi, commands, sent } = fakePi();
      auditExtensionEntry(pi);
      const widgets: Array<string[] | undefined> = [];
      const ctx = fakeCtx({ hasUI: true, mode: "rpc", cwd: dir, widgets });
      await commands.get("audit")!.handler(file, ctx);
      const first = sent[0];
      assert.deepEqual(
        {
          widgetsCount: widgets.length,
          msgCount: sent.length,
          customType: first?.message.customType,
          display: first?.message.display,
          triggerTurn: first?.options.triggerTurn,
          fenced:
            first?.message.content.startsWith("```text\n") &&
            first.message.content.endsWith("\n```"),
          hasVerdict: first?.message.content.includes("判词 unverified") ?? false,
        },
        {
          widgetsCount: 0,
          msgCount: 1,
          customType: "audit-output",
          display: true,
          triggerTurn: false,
          fenced: true,
          hasVerdict: true,
        },
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/audit Orca 卡片模式：非法参数用法提示走卡片", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-orca-usage-"));
  try {
    await withOrcaEnv("1", async () => {
      const { pi, commands, sent } = fakePi();
      auditExtensionEntry(pi);
      const widgets: Array<string[] | undefined> = [];
      const ctx = fakeCtx({ hasUI: true, mode: "rpc", cwd: dir, widgets });
      await commands.get("audit")!.handler("--nope", ctx);
      assert.deepEqual(widgets, []);
      assert.equal(sent.length, 1);
      assert.ok(sent[0]?.message.content.includes(AUDIT_USAGE_LINE), "卡片 content 含用法行");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/audit Orca 卡片模式：clear 不调用 setWidget 也不发消息", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-orca-clear-"));
  try {
    const file = unverifiedFixture(dir);
    await withOrcaEnv("1", async () => {
      const { pi, commands, sent } = fakePi();
      auditExtensionEntry(pi);
      const widgets: Array<string[] | undefined> = [];
      const ctx = fakeCtx({ hasUI: true, mode: "rpc", cwd: dir, widgets });
      const cmd = commands.get("audit")!;
      await cmd.handler(file, ctx);
      const beforeSends = sent.length;
      const beforeWidgets = widgets.length;
      await cmd.handler("clear", ctx);
      assert.deepEqual(
        { sendDelta: sent.length - beforeSends, widgetDelta: widgets.length - beforeWidgets },
        { sendDelta: 0, widgetDelta: 0 },
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/audit 非 Orca RPC：结果仍走 setWidget 不发消息卡", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-non-orca-"));
  try {
    const file = unverifiedFixture(dir);
    await withOrcaEnv(undefined, async () => {
      const { pi, commands, sent } = fakePi();
      auditExtensionEntry(pi);
      const widgets: Array<string[] | undefined> = [];
      const ctx = fakeCtx({ hasUI: true, mode: "rpc", cwd: dir, widgets });
      await commands.get("audit")!.handler(file, ctx);
      assert.deepEqual(
        {
          widgetCount: widgets.length,
          hasVerdict: widgets[0]?.join("\n").includes("判词 unverified"),
          sendCount: sent.length,
        },
        { widgetCount: 1, hasVerdict: true, sendCount: 0 },
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
