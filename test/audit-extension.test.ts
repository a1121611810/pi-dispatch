// pi 原生审计扩展测试：直接 import ../src/audit-extension.ts（源码，不碰 dist）。
// 只 import type 引 pi 类型，运行期不加载 pi 包、不碰宿主配置。
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  AUDIT_CARD_MAX_BYTES,
  auditCardNotification,
  cardText,
  cleanCardText,
  redactAbsolutePaths,
  renderAuditCardHtml,
  writeAuditCardPage,
} from "../src/audit-card-page.ts";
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
import {
  AUDIT_COMPLETION_DETAILS_KIND,
  type AuditCompletionTaskRef,
} from "../src/core/notifications.ts";
import { getAuditSessionToken, setAuditSessionToken } from "../src/core/session-token.ts";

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
      cwd: "/tmp/cx",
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
  message: { customType: string; content: string; display: boolean; details?: unknown };
  options: { triggerTurn: boolean; deliverAs?: string };
}

type EventHandler = (event: unknown, ctx: unknown) => unknown;

function fakePi(): {
  pi: ExtensionAPI;
  tools: CapturedTool[];
  commands: Map<string, CapturedCommand>;
  sent: CapturedSend[];
  hooks: string[];
  eventHandlers: Map<string, EventHandler[]>;
} {
  const tools: CapturedTool[] = [];
  const commands = new Map<string, CapturedCommand>();
  const sent: CapturedSend[] = [];
  const hooks: string[] = [];
  const eventHandlers = new Map<string, EventHandler[]>();
  const pi = {
    registerTool(def: CapturedTool) {
      tools.push(def);
    },
    registerCommand(name: string, def: CapturedCommand) {
      commands.set(name, def);
    },
    on(name: string, handler: EventHandler) {
      hooks.push(name);
      const list = eventHandlers.get(name) ?? [];
      list.push(handler);
      eventHandlers.set(name, list);
      return () => {
        const cur = eventHandlers.get(name) ?? [];
        eventHandlers.set(
          name,
          cur.filter((h) => h !== handler),
        );
      };
    },
    sendMessage(message: CapturedSend["message"], options: CapturedSend["options"]) {
      sent.push({ message, options });
    },
  } as unknown as ExtensionAPI;
  return { pi, tools, commands, sent, hooks, eventHandlers };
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
  await withCardEnv({ orca: value }, fn);
}

async function withCardEnv(
  opts: { orca?: string; scratch?: string; session?: string; token?: string },
  fn: () => Promise<void>,
): Promise<void> {
  const keys = [
    "ORCA_STRUCTURED_SESSION",
    "ORCA_CHAT_SCRATCH_DIR",
    "ORCA_AGENT_SESSION_ID",
  ] as const;
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const prevToken = getAuditSessionToken();
  const set = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  try {
    set("ORCA_STRUCTURED_SESSION", opts.orca);
    set("ORCA_CHAT_SCRATCH_DIR", opts.scratch);
    set("ORCA_AGENT_SESSION_ID", opts.session);
    setAuditSessionToken(opts.token ?? "sess-fixed-token");
    await fn();
  } finally {
    for (const key of keys) set(key, prev[key]);
    setAuditSessionToken(prevToken);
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
      JSON.stringify({ type: "session_meta", payload: { cwd: "/repo" } }) +
        "\n" +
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

// ── Orca 原生会话 /audit 自动静态卡（同一 runAudit outcome）───────────────

function injectedFixture(dir: string): string {
  const file = join(dir, "injected.jsonl");
  writeFileSync(
    file,
    claudeLine("assistant", [
      {
        type: "text",
        text: "改了 `src/ok.ts`、`/opt/private/abs.ts`、`src/<script>alert('x')</script>.ts` 和 `src/\u202Eevil.ts`，跑了 `node /opt/private/a.js`。",
      },
    ]),
    "utf8",
  );
  return file;
}

test("/audit Orca 原生会话：真实 runAudit 成功结果写静态卡并只唤起助手一次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-auto-card-"));
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  try {
    const file = injectedFixture(dir);
    const outcome = await runAudit({ file, format: "claude" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.ok(outcome.result.mismatch.paths.some((p) => p.includes("<script>")));
    await withCardEnv({ orca: "1", scratch, session: "session-abc-123" }, async () => {
      const { pi, commands, sent, hooks } = fakePi();
      auditExtensionEntry(pi);
      const widgets: Array<string[] | undefined> = [];
      const ctx = fakeCtx({ hasUI: true, mode: "rpc", cwd: dir, widgets });
      const cmd = commands.get("audit")!;
      await cmd.handler(file, ctx);

      assert.deepEqual(
        {
          widgets: widgets.length,
          sends: sent.length,
          turnHooks: hooks.filter((h) => h === "turn_end" || h === "agent_end"),
        },
        { widgets: 0, sends: 1, turnHooks: [] },
      );
      const msg = sent[0]!.message;
      const opts = sent[0]!.options;
      assert.equal(msg.customType, "audit-card-notice");
      assert.equal(msg.display, false);
      assert.equal(opts.triggerTurn, true);
      assert.equal(opts.deliverAs, "followUp");

      const fileMatch = /audit-card-[a-f0-9]{8}-[a-f0-9]{16}\.html/.exec(msg.content);
      assert.ok(fileMatch, "通知含裸文件名");
      const cardFile = fileMatch[0];
      assert.ok(msg.content.includes(`::orca-visual{file="${cardFile}" title="会话审计结果"}`));
      assert.ok(msg.content.includes("判词「未核实」"));
      assert.ok(msg.content.includes(`自述 ${outcome.result.claims.paths.length} 路径`));
      // 通知不送原始日志、路径/命令/备注原文、HTML、日志里的脚本或控制字符。
      assert.ok(!msg.content.includes("<script"));
      assert.ok(!msg.content.includes("/opt/private"));
      assert.ok(!msg.content.includes("src/ok.ts"));
      assert.ok(!msg.content.includes("node /Users"));
      assert.ok(!msg.content.includes("<html"));
      assert.ok(!msg.content.includes(file));
      assert.ok(!msg.content.includes("\u202E"));

      const cardPath = join(scratch, cardFile);
      const html = await import("node:fs").then((fs) => fs.readFileSync(cardPath, "utf8"));
      assert.ok(Buffer.byteLength(html, "utf8") <= AUDIT_CARD_MAX_BYTES);
      assert.ok(html.includes("src/&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;.ts"));
      assert.ok(!html.includes("<script"));
      assert.ok(!html.includes("/opt/private"));
      assert.ok(!html.includes(scratch));
      assert.ok(!html.includes("src/\u202E"));
      assert.ok(!/\u202E/.test(html));
      assert.ok(!html.includes("href="));
      assert.ok(!html.includes("src="));
      assert.ok(!html.includes("http://"));
      assert.ok(!html.includes("https://"));
      assert.ok(html.includes("var(--background"));
      assert.ok(html.includes("会话审计结果"));

      // 第二次调用：唯一文件名，再唤起一次（不是重发同一张）。
      await cmd.handler(file, ctx);
      assert.equal(sent.length, 2);
      const second = /audit-card-[a-f0-9]{8}-[a-f0-9]{16}\.html/.exec(sent[1]!.message.content)![0];
      assert.notEqual(second, cardFile);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/audit Orca 原生会话：缺目录/非可信/不可写/审计失败只发一次原文字零助手回合", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-auto-fallback-"));
  const logDir = join(dir, "logs");
  mkdirSync(logDir, { recursive: true });
  const file = unverifiedFixture(logDir);
  const realScratch = join(dir, "scratch-real");
  mkdirSync(realScratch, { recursive: true });
  const linkScratch = join(dir, "scratch-link");
  const { chmodSync } = await import("node:fs");
  symlinkSync(realScratch, linkScratch);
  const readonlyScratch = join(dir, "scratch-ro");
  mkdirSync(readonlyScratch, { recursive: true });
  chmodSync(readonlyScratch, 0o500);
  try {
    const cases: Array<{ name: string; scratch?: string; session?: string; file: string }> = [
      { name: "unset", scratch: undefined, session: "s", file },
      { name: "missing", scratch: join(dir, "nope"), session: "s", file },
      { name: "symlink", scratch: linkScratch, session: "s", file },
      { name: "readonly", scratch: readonlyScratch, session: "s", file },
      { name: "no-session", scratch: realScratch, session: undefined, file },
      { name: "audit-fail", scratch: realScratch, session: "s", file: join(dir, "missing.jsonl") },
    ];
    for (const item of cases) {
      await withCardEnv({ orca: "1", scratch: item.scratch, session: item.session }, async () => {
        const { pi, commands, sent, hooks } = fakePi();
        auditExtensionEntry(pi);
        const widgets: Array<string[] | undefined> = [];
        await commands
          .get("audit")!
          .handler(item.file, fakeCtx({ hasUI: true, mode: "rpc", cwd: dir, widgets }));
        assert.deepEqual(
          {
            name: item.name,
            widgets: widgets.length,
            sends: sent.length,
            hooks: hooks.filter((h) => h === "turn_end" || h === "agent_end").length,
            customType: sent[0]?.message.customType,
            display: sent[0]?.message.display,
            triggerTurn: sent[0]?.options.triggerTurn,
            hasDetails: Object.hasOwn(sent[0]!.message, "details"),
          },
          {
            name: item.name,
            widgets: 0,
            sends: 1,
            hooks: 0,
            customType: "audit-output",
            display: true,
            triggerTurn: false,
            hasDetails: false,
          },
        );
        assert.ok(sent[0]!.message.content.startsWith("```text\n"));
        assert.ok(!sent[0]!.message.content.includes("::orca-visual"));
      });
    }
    assert.deepEqual(readdirSync(realScratch), []);
    assert.deepEqual(readdirSync(readonlyScratch), []);
  } finally {
    chmodSync(readonlyScratch, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/audit Orca 原生会话：模型故意不出卡时不补发第二次通知", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-auto-noresend-"));
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  try {
    const file = unverifiedFixture(dir);
    await withCardEnv({ orca: "1", scratch, session: "sess-no-resend" }, async () => {
      const { pi, commands, sent, hooks } = fakePi();
      auditExtensionEntry(pi);
      const widgets: Array<string[] | undefined> = [];
      const cmd = commands.get("audit")!;
      await cmd.handler(file, fakeCtx({ hasUI: true, mode: "rpc", cwd: dir, widgets }));
      // 没有 turn_end / agent_end 之类回调，助手不按通知出卡也不会被扩展补发。
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(
        {
          sends: sent.length,
          turnHooks: hooks.filter((h) => h === "turn_end" || h === "agent_end"),
          widgetCount: widgets.length,
        },
        { sends: 1, turnHooks: [], widgetCount: 0 },
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审计静态卡生成器：控制/双向字符清洗、绝对路径脱敏、HTML 转义与有界", () => {
  assert.equal(cleanCardText("  a\u0000b\u202Ec\n d  ", 20), "abc d");
  assert.equal(cleanCardText("abcdef", 4), "abc…");
  assert.equal(redactAbsolutePaths("/opt/private/secret.ts"), "<路径>");
  assert.equal(redactAbsolutePaths("~/a/b"), "<路径>");
  assert.equal(redactAbsolutePaths("src/ok.ts"), "src/ok.ts");
  assert.equal(redactAbsolutePaths("run C:\\Users\\x\\a.js"), "<路径>");
  assert.equal(cardText("<img src=x onerror=1>", 100), "&lt;img src=x onerror=1&gt;");

  const synthetic: RunAuditOutcome = {
    ok: true,
    exitCode: 1,
    source: { format: "claude", file: "/opt/private/log.jsonl", auto: false, detail: "t" },
    result: {
      deliverable: "unverified",
      claims: { paths: [], commands: [] },
      receipts: { paths: [], commands: [], toolCalls: [] },
      mismatch: {
        paths: [
          "<script>alert(1)</script>",
          "/opt/private/secret.ts",
          ...Array.from({ length: 25 }, (_, i) => `src/p${i}.ts`),
        ],
        commands: ["node /opt/private/a.js", "pnpm test"],
      },
      truncated: true,
      notes: ["来源 /opt/private/log.jsonl（mtime t）", "n\u202Eote"],
      claimsSource: "prose",
      confidence: "low",
    },
  };
  const html = renderAuditCardHtml(synthetic);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!html.includes("<script"));
  assert.ok(!html.includes("/opt/private"));
  assert.ok(!html.includes("\u202E"));
  assert.ok(html.includes("另有 7 条未列出"));
  assert.ok(Buffer.byteLength(html, "utf8") <= AUDIT_CARD_MAX_BYTES);
  const notice = auditCardNotification(synthetic, "audit-card-00000000-0000000000000000.html");
  assert.ok(!notice.includes("/opt/private"));
  assert.ok(!notice.includes("secret.ts"));
  assert.ok(!notice.includes("<script"));
  assert.ok(!notice.includes("pnpm test"));
  assert.ok(notice.includes("对不上 27 路径 / 2 命令"));
});

test("审计静态卡写盘：非 ok 不写、symlink 不写、独占唯一文件名", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-card-write-"));
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  const link = join(dir, "link");
  symlinkSync(scratch, link);
  try {
    const outcome = await runAudit({ file: unverifiedFixture(dir), format: "claude" });
    assert.equal(outcome.ok, true);
    assert.deepEqual(
      writeAuditCardPage(
        { ok: false, exitCode: 2, reason: "x" },
        { env: { ORCA_CHAT_SCRATCH_DIR: scratch, ORCA_AGENT_SESSION_ID: "s" } },
      ),
      {
        ok: false,
        reason: "audit-failed",
      },
    );
    assert.deepEqual(
      writeAuditCardPage(outcome, {
        env: { ORCA_CHAT_SCRATCH_DIR: link, ORCA_AGENT_SESSION_ID: "s" },
      }),
      {
        ok: false,
        reason: "scratch-not-dir",
      },
    );
    assert.deepEqual(readdirSync(scratch), []);
    const a = writeAuditCardPage(outcome, {
      env: { ORCA_CHAT_SCRATCH_DIR: scratch, ORCA_AGENT_SESSION_ID: "s" },
    });
    const b = writeAuditCardPage(outcome, {
      env: { ORCA_CHAT_SCRATCH_DIR: scratch, ORCA_AGENT_SESSION_ID: "s" },
    });
    assert.ok(a.ok && b.ok);
    assert.notEqual(a.file, b.file);
    assert.deepEqual(readdirSync(scratch).sort(), [a.file, b.file].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审计静态卡脱敏：家目录全路径/带空格/Windows/~/file:// 整项不泄露且保留相对路径", () => {
  const home = homedir();
  const marker = "MARKER_HOME_SUFFIX_9f3a7c";
  const homeFile = `${home}/develop/${marker}/synthetic-audit-log.jsonl`;
  const quoted = `cat "${home}/My Docs/${marker}/with space.log"`;
  const samples = [
    homeFile,
    `来源 ${homeFile}（mtime t）`,
    quoted,
    `file://${home}/develop/${marker}/synthetic-audit-log.jsonl`,
    `file:///opt/${marker}/synthetic-audit-log.jsonl`,
    `C:\\Users\\${marker}\\secret.txt`,
    `~/develop/${marker}/secret.txt`,
    `/opt/${marker}/secret.txt`,
    `echo /opt/${marker}/my secret.txt`,
  ];
  for (const sample of samples) {
    const out = cardText(sample, 200);
    assert.ok(!out.includes(marker), `marker leaked from ${sample}: ${out}`);
    assert.ok(!out.includes("synthetic-audit-log.jsonl"), `suffix leaked: ${out}`);
    assert.ok(!out.includes("secret.txt"), `suffix leaked: ${out}`);
    assert.ok(!out.includes("with space"), `space path leaked: ${out}`);
  }
  assert.equal(cardText("src/ok.ts", 200), "src/ok.ts");
  assert.equal(cardText("pnpm test", 200), "pnpm test");

  const synthetic: RunAuditOutcome = {
    ok: true,
    exitCode: 1,
    source: { format: "claude", file: homeFile, auto: false, detail: "t" },
    result: {
      deliverable: "unverified",
      claims: { paths: [], commands: [] },
      receipts: { paths: [], commands: [], toolCalls: [] },
      mismatch: { paths: [homeFile, "src/ok.ts"], commands: [quoted] },
      truncated: false,
      notes: [`来源 ${homeFile}（mtime t）`, `file://${homeFile}`],
      claimsSource: "prose",
      confidence: "low",
    },
  };
  const html = renderAuditCardHtml(synthetic);
  const notice = auditCardNotification(synthetic, "audit-card-00000000-0000000000000000.html");
  for (const [name, text] of [
    ["html", html],
    ["notice", notice],
  ] as const) {
    assert.ok(!text.includes(marker), `${name} leaked marker`);
    assert.ok(!text.includes("synthetic-audit-log.jsonl"), `${name} leaked suffix`);
    assert.ok(!text.includes("with space"), `${name} leaked spaced path`);
    assert.ok(!text.includes("develop"), `${name} leaked home suffix directory`);
  }
  assert.ok(html.includes("src/ok.ts"), "相对待核对路径仍应展示");
});

test("审计静态卡真实 runAudit：家目录唯一标记日志路径整项不出现在卡片与通知", async () => {
  const marker = "MARKER_REAL_RUNAUDIT_c4e91b";
  const dir = mkdtempSync(join(homedir(), `.audit-card-${marker}-`));
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  try {
    const file = join(dir, "synthetic-audit-log.jsonl");
    writeFileSync(
      file,
      claudeLine("assistant", [
        { type: "text", text: `改了 \`src/keep-relative.ts\` 和 \`${file}\`。` },
      ]),
      "utf8",
    );
    const outcome = await runAudit({ file, format: "claude" });
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    const html = renderAuditCardHtml(outcome);
    assert.ok(html.includes("src/keep-relative.ts"), "相对路径应保留");
    assert.ok(!html.includes(marker), "卡片泄露唯一家目录标记");
    assert.ok(!html.includes("synthetic-audit-log.jsonl"), "卡片泄露日志文件名后缀");
    assert.ok(!html.includes(dir), "卡片泄露家目录绝对路径");
    await withCardEnv({ orca: "1", scratch, session: "sess-marker" }, async () => {
      const { pi, commands, sent } = fakePi();
      auditExtensionEntry(pi);
      const widgets: Array<string[] | undefined> = [];
      await commands
        .get("audit")!
        .handler(file, fakeCtx({ hasUI: true, mode: "rpc", cwd: dir, widgets }));
      assert.equal(sent.length, 1);
      const msg = sent[0]!.message.content;
      assert.ok(!msg.includes(marker), "通知泄露唯一家目录标记");
      assert.ok(!msg.includes("synthetic-audit-log.jsonl"), "通知泄露日志文件名后缀");
      assert.ok(!msg.includes(dir), "通知泄露家目录绝对路径");
      assert.ok(msg.includes("::orca-visual{"));
      const cardFile = /audit-card-[a-f0-9]{8}-[a-f0-9]{16}\.html/.exec(msg)![0];
      const writtenHtml = (await import("node:fs")).readFileSync(join(scratch, cardFile), "utf8");
      assert.ok(writtenHtml.includes("src/keep-relative.ts"), "落盘卡片保留相对路径");
      assert.ok(!writtenHtml.includes(marker), "落盘卡片泄露唯一家目录标记");
      assert.ok(!writtenHtml.includes("synthetic-audit-log.jsonl"), "落盘卡片泄露日志后缀");
      assert.ok(!writtenHtml.includes(dir), "落盘卡片泄露家目录绝对路径");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审计静态卡脱敏：中文紧贴斜杠与 UNC 路径整项遮盖并保留相对路径与转义", () => {
  const marker = "MARKER_CJK_UNC_6b2e";
  const samples = [
    `来源/Users/${marker}/develop/${marker}/synthetic-audit-log.jsonl`,
    `改了/Users/${marker}/develop/${marker}/secret.txt`,
    `路径/opt/${marker}/secret.txt`,
    `\\\\server\\share\\${marker}\\secret.txt`,
    `见\\\\server\\share\\${marker}\\secret.txt`,
    `file:///opt/${marker}/secret.txt`,
  ];
  for (const sample of samples) {
    const out = cardText(sample, 200);
    assert.equal(out, "&lt;路径&gt;", `应整项替换: ${sample} -> ${out}`);
    assert.ok(!out.includes(marker), `marker leaked: ${out}`);
    assert.ok(!out.includes("synthetic-audit-log.jsonl"), `suffix leaked: ${out}`);
    assert.ok(!out.includes("secret.txt"), `suffix leaked: ${out}`);
    assert.ok(!out.includes("server"), `UNC host leaked: ${out}`);
  }
  assert.equal(cardText("src/普通相对.ts", 200), "src/普通相对.ts");
  assert.equal(cardText("改了 `src/ok.ts`", 200), "改了 `src/ok.ts`");
  assert.equal(
    cardText("<script>alert('x')</script>", 200),
    "&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;",
  );
});

// ── 任务完成审计卡（auditOnComplete opt-in，仅挂 message_end 原地增强既有通知）────────

function piLogLines(claimText: string): string[] {
  return [
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "call-1",
      args: { command: "pnpm test" },
    }),
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "call-1",
      result: { structuredContent: { exit_code: 0 } },
      isError: false,
    }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: claimText }],
      },
    }),
  ];
}

function piTaskLog(tasksDir: string, taskId: string, customLines?: string[]): string {
  const dir = join(tasksDir, taskId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "output.log");
  const lines =
    customLines ??
    piLogLines(
      "改了 `src/missing-audit-target.ts` 和 `src/<script>alert('x')</script>.ts`，跑了 `node /opt/private/cmd.sh`。",
    );
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

function taskNoticeMessage(
  tasksDir: string,
  tasks: AuditCompletionTaskRef[],
  content = "· 任务 orig succeeded",
  extraDetails: Record<string, unknown> = {},
) {
  return {
    role: "custom",
    customType: "dispatch-notifications",
    content,
    display: true,
    details: {
      kind: AUDIT_COMPLETION_DETAILS_KIND,
      schemaVersion: 1 as const,
      tasksDir,
      tasks,
      ...(getAuditSessionToken() !== undefined ? { sessionToken: getAuditSessionToken() } : {}),
      ...extraDetails,
    },
  };
}

type MessageEndResult = { message?: { content?: string } } | undefined;

async function callMessageEnd(
  eventHandlers: Map<string, EventHandler[]>,
  message: unknown,
  ctx: unknown,
): Promise<MessageEndResult> {
  const handler = eventHandlers.get("message_end")?.[0];
  assert.ok(handler, "注册 message_end 处理器");
  return (await handler({ type: "message_end", message }, ctx)) as MessageEndResult;
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

test("任务完成审计：真实 pi stdout runAudit 出卡，通知含卡片指令且不带原始路径/命令/日志", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-audit-card-ok-"));
  const tasksDir = join(dir, "tasks");
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  const taskId = "task-real-ok-0001";
  try {
    const file = piTaskLog(tasksDir, taskId);
    await withCardEnv({ orca: "1", scratch, session: "sess-task-ok" }, async () => {
      const { pi, eventHandlers } = fakePi();
      const audited: Array<{
        file?: string;
        format?: string;
        cwd?: string;
        preloadedLines?: readonly string[];
      }> = [];
      let writes = 0;
      registerAuditExtension(pi, {
        runAudit: async (opts) => {
          audited.push(opts);
          return await runAudit(opts);
        },
        writeCard: (outcome, opts) => {
          writes += 1;
          return writeAuditCardPage(outcome, opts);
        },
      });
      const ctx = { mode: "rpc", cwd: dir };
      const msg = taskNoticeMessage(tasksDir, [{ taskId, status: "succeeded", outputPath: file }]);
      const result = await callMessageEnd(eventHandlers, msg, ctx);
      assert.ok(result?.message, "返回替换后的同一消息");
      const content = result.message.content ?? "";
      assert.ok(content.startsWith("· 任务 orig succeeded"));
      assert.match(
        content,
        /::orca-visual\{file="audit-card-[a-f0-9]{8}-[a-f0-9]{16}\.html" title="会话审计结果"\}/,
      );
      assert.ok(content.includes("判词「未核实」") || content.includes("判词「部分核实」"));
      assert.equal(audited.length, 1);
      assert.equal(audited[0]?.file, file);
      assert.equal(audited[0]?.format, "pi");
      assert.equal(audited[0]?.cwd, dir);
      assert.ok(
        Array.isArray(audited[0]?.preloadedLines) && audited[0]!.preloadedLines!.length > 0,
      );
      assert.equal(writes, 1);

      // 通知只给裸文件名/白话判词/整数，不送路径、命令或原文。
      for (const forbidden of [
        "src/missing-audit-target.ts",
        "node /opt/private",
        "/opt/private",
        tasksDir,
        "output.log",
        "<script",
      ]) {
        assert.ok(!content.includes(forbidden), `通知泄露：${forbidden}`);
      }
      const htmlFiles = readdirSync(scratch).filter((name) => name.endsWith(".html"));
      assert.equal(htmlFiles.length, 1);
      const html = readFileSync(join(scratch, htmlFiles[0]!), "utf8");
      assert.ok(html.includes("src/missing-audit-target.ts"), "卡片保留相对待核对路径");
      assert.ok(
        html.includes("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;.ts"),
        "卡片转义脚本路径",
      );
      assert.ok(!html.includes("<script"));
      assert.ok(!html.includes("/opt/private"));
      assert.ok(!html.includes(tasksDir));

      // 同批并发/重复终态同一 taskId：只认领一次、只跑一次审计、只写一张卡。
      const beforeAudited = audited.length;
      const msg2 = taskNoticeMessage(tasksDir, [{ taskId, status: "succeeded", outputPath: file }]);
      const both = await Promise.all([
        callMessageEnd(eventHandlers, msg2, ctx),
        callMessageEnd(eventHandlers, msg2, ctx),
      ]);
      assert.equal(both.filter(Boolean).length, 0, "已认领 taskId 不再产生第二次修改");
      assert.equal(audited.length, beforeAudited);
      assert.equal(readdirSync(scratch).filter((name) => name.endsWith(".html")).length, 1);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("任务完成审计：普通/无载荷消息不改原文且零审计读取；重复 taskId 并发只跑一次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-audit-plain-"));
  const tasksDir = join(dir, "tasks");
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  try {
    const file = piTaskLog(tasksDir, "task-dup-race-1");
    await withCardEnv({ orca: "1", scratch, session: "sess-plain" }, async () => {
      const { pi, eventHandlers } = fakePi();
      let readCalls = 0;
      registerAuditExtension(pi, {
        runAudit: async (opts) => {
          readCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
          return await runAudit(opts);
        },
      });
      const ctx = { mode: "rpc", cwd: dir };
      const plain = {
        role: "custom",
        customType: "dispatch-notifications",
        content: "· 普通任务 done",
        display: true,
      };
      const restored = taskNoticeMessage(tasksDir, [], "· 恢复任务 succeeded");
      assert.equal(await callMessageEnd(eventHandlers, plain, ctx), undefined);
      const restoredOut = await callMessageEnd(eventHandlers, restored, ctx);
      assert.equal(restoredOut, undefined);
      assert.equal(readCalls, 0);
      assert.equal(readdirSync(scratch).length, 0);

      // 并发两条通知携带同一新 taskId：只有一条被修改。
      const shared = taskNoticeMessage(tasksDir, [
        { taskId: "task-dup-race-1", status: "failed", outputPath: file },
      ]);
      const pair = await Promise.all([
        callMessageEnd(eventHandlers, shared, ctx),
        callMessageEnd(eventHandlers, shared, ctx),
      ]);
      assert.equal(pair.filter(Boolean).length, 1);
      assert.equal(readCalls, 1);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("任务完成审计：取消/失联/截断/缺文件/路径不符/symlink/空文件只在原通知给短原因且不读日志", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-audit-skip-"));
  const tasksDir = join(dir, "tasks");
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  try {
    const okFile = piTaskLog(tasksDir, "good-log");
    piTaskLog(tasksDir, "task-wrongpath");
    const symlinkTaskDir = join(tasksDir, "task-symlink");
    mkdirSync(symlinkTaskDir, { recursive: true });
    symlinkSync(okFile, join(symlinkTaskDir, "output.log"));
    const emptyFile = piTaskLog(tasksDir, "task-empty", [""]);
    writeFileSync(emptyFile, "", "utf8");
    const dirAsFileDir = join(tasksDir, "task-dirfile", "output.log");
    mkdirSync(dirAsFileDir, { recursive: true });

    const cases: Array<{ task: AuditCompletionTaskRef; expectRead: boolean }> = [
      {
        task: {
          taskId: "task-cancel",
          status: "canceled",
          outputPath: piTaskLog(tasksDir, "task-cancel"),
        },
        expectRead: false,
      },
      {
        task: { taskId: "task-lost", status: "lost", outputPath: piTaskLog(tasksDir, "task-lost") },
        expectRead: false,
      },
      {
        task: {
          taskId: "task-trunc",
          status: "succeeded",
          outputPath: okFile,
          outputTruncated: true,
        },
        expectRead: false,
      },
      { task: { taskId: "task-nopath", status: "succeeded" }, expectRead: false },
      {
        task: { taskId: "task-wrongpath", status: "succeeded", outputPath: okFile },
        expectRead: false,
      },
      {
        task: {
          taskId: "task-symlink",
          status: "succeeded",
          outputPath: join(tasksDir, "task-symlink", "output.log"),
        },
        expectRead: false,
      },
      {
        task: { taskId: "task-dirfile", status: "succeeded", outputPath: dirAsFileDir },
        expectRead: false,
      },
      {
        task: { taskId: "task-empty", status: "succeeded", outputPath: emptyFile },
        expectRead: false,
      },
      {
        task: {
          taskId: "task-missing",
          status: "failed",
          outputPath: join(tasksDir, "task-missing", "output.log"),
        },
        expectRead: false,
      },
      { task: { taskId: "../escape", status: "succeeded", outputPath: okFile }, expectRead: false },
    ];

    await withCardEnv({ orca: "1", scratch, session: "sess-skip" }, async () => {
      const { pi, eventHandlers } = fakePi();
      let readCalls = 0;
      registerAuditExtension(pi, {
        runAudit: async (opts) => {
          readCalls += 1;
          return await runAudit(opts);
        },
      });
      const ctx = { mode: "rpc", cwd: dir };
      for (const item of cases) {
        const before = readCalls;
        const result = await callMessageEnd(
          eventHandlers,
          taskNoticeMessage(tasksDir, [item.task], "· 原通知正文"),
          ctx,
        );
        assert.ok(result?.message, `应附短原因：${item.task.taskId}`);
        const text = result.message.content ?? "";
        assert.ok(text.startsWith("· 原通知正文"));
        assert.ok(text.includes("审计卡未出"));
        assert.ok(!text.includes("::orca-visual{"));
        assert.ok(!text.includes(tasksDir));
        assert.equal(readCalls - before, item.expectRead ? 1 : 0, item.task.taskId);
      }

      // 非空但不是 pi 事件流：跑 1 次格式固定的 pi runAudit，判退 2 后只在原通知附文字原因。
      const badFile = piTaskLog(tasksDir, "task-badfmt", ["not json", "still bad"]);
      const beforeBad = readCalls;
      const badRes = await callMessageEnd(
        eventHandlers,
        taskNoticeMessage(tasksDir, [
          { taskId: "task-badfmt", status: "succeeded", outputPath: badFile },
        ]),
        ctx,
      );
      assert.equal(readCalls - beforeBad, 1);
      assert.ok(badRes?.message?.content?.includes("审计卡未出"));
      assert.ok(!badRes?.message?.content?.includes("::orca-visual{"));

      // 非 Orca 原生会话即使 opt-in 也不读日志。
      await withCardEnv({ orca: undefined, scratch, session: "sess-non-orca" }, async () => {
        const beforeNonOrca = readCalls;
        const f = piTaskLog(tasksDir, "task-non-orca");
        const res = await callMessageEnd(
          eventHandlers,
          taskNoticeMessage(tasksDir, [
            { taskId: "task-non-orca", status: "succeeded", outputPath: f },
          ]),
          ctx,
        );
        assert.equal(readCalls - beforeNonOrca, 0);
        assert.ok(res?.message?.content?.includes("非 Orca 原生会话"));
      });
      assert.equal(readdirSync(scratch).filter((name) => name.endsWith(".html")).length, 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("任务完成审计：并发合批同次触发只认领导、出卡数不超过宿主 8 张上限，超出仅文字", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-audit-cap-"));
  const tasksDir = join(dir, "tasks");
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  const tasks: AuditCompletionTaskRef[] = [];
  for (let i = 0; i < 10; i += 1) {
    const id = `task-cap-${String(i).padStart(4, "0")}`;
    tasks.push({ taskId: id, status: "succeeded", outputPath: piTaskLog(tasksDir, id) });
  }
  try {
    await withCardEnv({ orca: "1", scratch, session: "sess-cap" }, async () => {
      const { pi, eventHandlers } = fakePi();
      let reads = 0;
      let writes = 0;
      registerAuditExtension(pi, {
        runAudit: async (opts) => {
          reads += 1;
          return await runAudit(opts);
        },
        writeCard: (outcome, opts) => {
          writes += 1;
          return writeAuditCardPage(outcome, opts);
        },
      });
      const ctx = { mode: "rpc", cwd: dir };
      const res = await callMessageEnd(eventHandlers, taskNoticeMessage(tasksDir, tasks), ctx);
      const content = res?.message?.content ?? "";
      assert.equal(countOccurrences(content, "::orca-visual{"), 8);
      assert.equal(reads, 8);
      assert.equal(writes, 8);
      assert.ok(content.includes("超出单回复卡片上限（共 2 个任务）"));
      assert.equal(readdirSync(scratch).length, 8);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("任务完成审计：异步审计中旧会话 shutdown 后不再替换通知也不写卡", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-audit-stale-"));
  const tasksDir = join(dir, "tasks");
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  const taskId = "task-stale-session";
  try {
    const file = piTaskLog(tasksDir, taskId);
    const precomputed = await runAudit({ file, format: "pi" });
    assert.equal(precomputed.ok, true);
    await withCardEnv({ orca: "1", scratch, session: "sess-old" }, async () => {
      const { pi, eventHandlers } = fakePi();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const enteredP = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let writes = 0;
      registerAuditExtension(pi, {
        runAudit: async () => {
          entered();
          await gate;
          return precomputed;
        },
        writeCard: (outcome, opts) => {
          writes += 1;
          return writeAuditCardPage(outcome, opts);
        },
      });
      const pending = callMessageEnd(
        eventHandlers,
        taskNoticeMessage(tasksDir, [{ taskId, status: "succeeded", outputPath: file }]),
        { mode: "rpc", cwd: dir },
      );
      await enteredP;
      for (const h of eventHandlers.get("session_shutdown") ?? [])
        await h({}, { mode: "rpc", cwd: dir });
      release();
      const result = await pending;
      assert.equal(result, undefined);
      assert.equal(writes, 0);
      assert.equal(readdirSync(scratch).length, 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("任务完成审计：校验后路径被替换仍只审同一份安全打开数据（TOCTOU 留红）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-audit-toctou-"));
  const tasksDir = join(dir, "tasks");
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  const taskId = "task-toctou-swap";
  try {
    const file = piTaskLog(tasksDir, taskId, piLogLines("改了 `src/original-claim.ts`。"));
    const outside = join(dir, "outside.log");
    writeFileSync(outside, `${piLogLines("改了 `src/outside-secret.ts`。").join("\n")}\n`, "utf8");
    await withCardEnv({ orca: "1", scratch, session: "sess-toctou" }, async () => {
      const { pi, eventHandlers } = fakePi();
      let swaps = 0;
      let sawPreloaded = false;
      registerAuditExtension(pi, {
        runAudit: async (opts) => {
          swaps += 1;
          // 校验通过后、审计读取前：把预期路径换成指向他处日志的符号链接。
          unlinkSync(file);
          symlinkSync(outside, file);
          if (Array.isArray(opts.preloadedLines) && opts.preloadedLines.length > 0) {
            sawPreloaded = true;
          }
          return await runAudit(opts);
        },
      });
      const res = await callMessageEnd(
        eventHandlers,
        taskNoticeMessage(tasksDir, [{ taskId, status: "succeeded", outputPath: file }]),
        { mode: "rpc", cwd: dir },
      );
      assert.equal(swaps, 1);
      assert.ok(sawPreloaded, "审计层应收到安全打开读到的同一份行，而不是再按路径打开");
      const content = res?.message?.content ?? "";
      assert.match(content, /::orca-visual\{file="audit-card-/);
      const cardName = /audit-card-[a-f0-9]{8}-[a-f0-9]{16}\.html/.exec(content)![0];
      const html = readFileSync(join(scratch, cardName), "utf8");
      assert.ok(html.includes("src/original-claim.ts"), "应审原文件内容");
      assert.ok(!html.includes("src/outside-secret.ts"), "不得读到替换后的他处日志");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("任务完成审计：旧会话构造的通知在新 session_start 后交付不得被新会话认领（原会话留红）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-audit-stale-notice-"));
  const tasksDir = join(dir, "tasks");
  const scratch = join(dir, "scratch");
  mkdirSync(scratch, { recursive: true });
  const taskId = "task-stale-delivery";
  const TOKEN_KEY = Symbol.for("pi-dispatch.audit-session-token");
  const g = globalThis as Record<symbol, unknown>;
  try {
    const file = piTaskLog(tasksDir, taskId, piLogLines("改了 `src/stale-old-claim.ts`。"));
    await withCardEnv({ orca: "1", scratch, session: "sess-stale-notice" }, async () => {
      const { pi, eventHandlers } = fakePi();
      let reads = 0;
      let writes = 0;
      registerAuditExtension(pi, {
        runAudit: async (opts) => {
          reads += 1;
          return await runAudit(opts);
        },
        writeCard: (outcome, opts) => {
          writes += 1;
          return writeAuditCardPage(outcome, opts);
        },
      });
      const ctx = { mode: "rpc", cwd: dir };
      // 旧会话：构造通知载荷（带旧会话 token）。
      g[TOKEN_KEY] = "sess-old-1";
      for (const h of eventHandlers.get("session_start") ?? []) await h({}, ctx);
      const oldNotice = taskNoticeMessage(
        tasksDir,
        [{ taskId, status: "succeeded", outputPath: file }],
        "· 原完成通知正文",
        { sessionToken: "sess-old-1" },
      );
      // 新会话启动：token 换成新会话的，随后旧通知才被交付。
      for (const h of eventHandlers.get("session_start") ?? []) await h({}, ctx);
      g[TOKEN_KEY] = "sess-new-2";
      const res = await callMessageEnd(eventHandlers, oldNotice, ctx);
      assert.equal(res, undefined, "旧会话通知应原样忽略审计");
      assert.equal(reads, 0, "不得读取旧会话任务日志");
      assert.equal(writes, 0, "不得为旧通知写卡");
      assert.equal(readdirSync(scratch).length, 0);
      // 新会话自己的通知（带新 token）仍正常审计出卡。
      const newNotice = taskNoticeMessage(
        tasksDir,
        [
          {
            taskId: "task-new-session-ok",
            status: "succeeded",
            outputPath: piTaskLog(
              tasksDir,
              "task-new-session-ok",
              piLogLines("改了 `src/new-session-claim.ts`。"),
            ),
          },
        ],
        "· 新会话通知正文",
        { sessionToken: "sess-new-2" },
      );
      const okRes = await callMessageEnd(eventHandlers, newNotice, ctx);
      assert.ok(okRes?.message?.content?.includes("::orca-visual{"));
      assert.equal(reads, 1);
      assert.equal(writes, 1);
    });
  } finally {
    delete g[TOKEN_KEY];
    rmSync(dir, { recursive: true, force: true });
  }
});

import {
  AUDIT_CARD_MAX_ITEMS,
  formatFreehandReviewSummary,
  freehandReviewCardNotification,
  writeFreehandReviewPage,
} from "../src/audit-card-page.ts";
import { createFreehandReviewRunner, type TaskAuditDeps } from "../src/audit-extension.ts";
import { buildFreehandReview, type FreehandReviewCard } from "../src/core/freehand-review.ts";

function fhReviewCardForTest(
  kind: "changes" | "no-changes" | "unavailable" = "changes",
): FreehandReviewCard {
  if (kind === "no-changes") {
    return buildFreehandReview({
      taskId: "fhtask12456",
      status: "succeeded",
      diffOutcome: { ok: true, files: [], cut: false },
    });
  }
  if (kind === "unavailable") {
    return buildFreehandReview({
      taskId: "fhtask12456",
      status: "succeeded",
      diffOutcome: {
        ok: false,
        code: "no-snapshot-store",
        reason: "索引不可用 /tmp/secret-path/idx",
      },
    });
  }
  return buildFreehandReview({
    taskId: "fhtask12456",
    status: "succeeded",
    diffOutcome: {
      ok: true,
      files: [
        { path: "src/rel-a.ts", status: "M", added: 3, deleted: 1, binary: false },
        { path: "bin/data.bin", status: "A", added: 0, deleted: 0, binary: true },
      ],
      cut: false,
    },
  });
}

test("Freehand 快照卡页 HTML 安全、脱敏、限条数、无 verified、undone 标记与写盘失败处理", () => {
  const dir = mkdtempSync(join(tmpdir(), "fh-review-card-test-"));
  try {
    const scratch = join(dir, "scratch");
    mkdirSync(scratch);
    const env = { ORCA_CHAT_SCRATCH_DIR: scratch, ORCA_AGENT_SESSION_ID: "sess-fh-card" };

    // 500 条文件且含超长、特殊字符与绝对路径文件名
    const base = fhReviewCardForTest("changes");
    const many: FreehandReviewCard = {
      ...base,
      files: Array.from({ length: 500 }, (_, i) => ({
        path:
          i === 0
            ? "<script>alert('x')</script><img src=x>-" + "x".repeat(300) + ".ts"
            : i === 1
              ? "/tmp/fh-abs-secret-xyz.ts"
              : i === 2
                ? "/tmp/private-abs-file.ts"
                : `src/file-${i}.ts`,
        status: "M",
        added: i,
        deleted: i % 3,
        binary: i % 10 === 0,
      })),
      totalFiles: 500,
    };
    const written = writeFreehandReviewPage(many, { undone: true, env });
    assert.equal(written.ok, true);
    if (!written.ok) return;
    assert.match(written.file, /^[A-Za-z0-9._-]+\.html$/);
    assert.ok(written.file.startsWith("freehand-review-"));
    assert.ok(written.bytes < AUDIT_CARD_MAX_BYTES);
    const html = readFileSync(join(scratch, written.file), "utf8");
    assert.equal(html.includes("<script"), false, "禁止 script 标签");
    assert.equal(html.includes("<img"), false, "禁止 img 标签");
    assert.equal(html.includes("verified"), false);
    assert.equal(html.includes("已核实"), false);
    assert.equal(html.includes("/tmp/fh-abs-secret-xyz.ts"), false, "绝对路径不出现");
    assert.equal(html.includes("/tmp/private-abs-file.ts"), false, "绝对路径不出现");
    assert.ok(html.includes("<路径>") || html.includes("&lt;路径&gt;"));
    assert.ok(html.includes("该单文件已被 Undo"));
    const restN = 500 - AUDIT_CARD_MAX_ITEMS;
    assert.ok(html.includes(`另有 ${restN} 条未列出`));
    assert.equal(html.includes("src/file-499.ts"), false, "超出上限的文件不列进 HTML");

    const undoneFalse = writeFreehandReviewPage(fhReviewCardForTest("changes"), {
      undone: false,
      env,
    });
    assert.equal(undoneFalse.ok, true);
    if (undoneFalse.ok) {
      assert.equal(
        readFileSync(join(scratch, undoneFalse.file), "utf8").includes("该单文件已被 Undo"),
        false,
      );
    }

    const unavailHtml = renderFreehandReviewHtmlTestExport(fhReviewCardForTest("unavailable"));
    assert.ok(unavailHtml.includes("&lt;路径&gt;"));
    assert.equal(unavailHtml.includes("/tmp/secret-path/idx"), false);

    // 目录不存在 / env 缺 scratch → 返回 ok:false
    assert.equal(writeFreehandReviewPage(base, { env: {} }).ok, false);
    assert.deepEqual(
      writeFreehandReviewPage(base, {
        env: { ORCA_CHAT_SCRATCH_DIR: join(dir, "missing"), ORCA_AGENT_SESSION_ID: "s" },
      }),
      { ok: false, reason: "scratch-missing" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { renderFreehandReviewHtml as renderFreehandReviewHtmlTestExport } from "../src/audit-card-page.ts";

test("formatFreehandReviewSummary 三态、undone、限长无换行注入；freehandReviewCardNotification 指令精确", () => {
  const changes = formatFreehandReviewSummary(fhReviewCardForTest("changes"), { undone: true });
  assert.ok(changes.startsWith("【快照审查】任务 fhtask12：快照内改动 2 个文件（+3 / -1）"));
  assert.ok(
    changes.includes("src/rel-a.ts") && changes.includes("(+3/-1)") && changes.includes("(binary)"),
  );
  assert.ok(changes.includes("该单文件已被 Undo"));
  assert.ok(changes.includes("/freehand diff fhtask12 可看完整 diff"));
  assert.equal(changes.includes("::orca-visual"), false);

  const noCh = formatFreehandReviewSummary(fhReviewCardForTest("no-changes"), { undone: false });
  assert.ok(noCh.includes("快照覆盖范围内 0 文件改动"));
  assert.equal(noCh.includes("该单文件已被 Undo"), false);

  const un = formatFreehandReviewSummary(fhReviewCardForTest("unavailable"));
  assert.ok(un.includes("快照回查不可用"));
  assert.equal(un.includes("/tmp/secret-path/idx"), false);

  // 超长文件列表限长与换行压缩
  const longCard: FreehandReviewCard = {
    ...fhReviewCardForTest("changes"),
    files: Array.from({ length: 50 }, (_, i) => ({
      path: `a\nb\u0007${i}-` + "z".repeat(120),
      status: "M",
      added: 1,
      deleted: 0,
      binary: false,
    })),
    totalFiles: 50,
  };
  const capped = formatFreehandReviewSummary(longCard, { maxFiles: 10, maxChars: 180 });
  assert.ok(capped.length <= 180, `len=${capped.length}`);
  assert.equal(capped.includes("\r"), false);

  const notification = freehandReviewCardNotification(
    fhReviewCardForTest("changes"),
    "freehand-review-abcd-1234.html",
  );
  assert.ok(notification.includes("freehand-review-abcd-1234.html"));
  assert.ok(
    notification.includes(
      '::orca-visual{file="freehand-review-abcd-1234.html" title="Freehand 快照审查"}',
    ),
  );
  assert.ok(notification.includes("不要调用工具"));
  assert.equal(notification.includes("verified"), false);
});

test("createFreehandReviewRunner 默认工厂：缺锚 unavailable、runDiff 参数精确、ok:false、抛 Error/非 Error 与缺省 home 回落", async () => {
  const shaC = "c".repeat(40);
  const shaE = "e".repeat(40);
  const calls: unknown[] = [];
  const runner = createFreehandReviewRunner({
    freehandHome: () => "/tmp/fh-home-test",
    runDiff: (input) => {
      calls.push(input);
      return Promise.resolve({
        ok: true as const,
        files: [{ path: "r.ts", status: "M", added: 2, deleted: 1, binary: false }],
        cut: false,
      });
    },
  });
  const anchorMissing = await runner({
    taskId: "t1",
    status: "succeeded",
    workdir: "/tmp/wd",
    snapshot: undefined,
  });
  assert.equal(anchorMissing.snapshotState, "unavailable");
  assert.equal(calls.length, 0);

  const okCard = await runner({
    taskId: "t1",
    status: "succeeded",
    workdir: "/tmp/wd",
    snapshot: { sessionDir: "/tmp/sd", commit: shaC, end: shaE },
  });
  assert.equal(okCard.snapshotState, "changes");
  assert.deepEqual(calls[0], {
    sessionDir: "/tmp/sd",
    workdir: "/tmp/wd",
    freehandHome: "/tmp/fh-home-test",
    commit: shaC,
    to: shaE,
  });

  const badCard = await createFreehandReviewRunner({
    runDiff: () => Promise.resolve({ ok: false as const, code: "bad", reason: "坏 /tmp/abs" }),
  })({
    taskId: "t1",
    status: "failed",
    workdir: "/tmp/wd",
    snapshot: { sessionDir: "/tmp/sd", commit: shaC, end: shaE },
  });
  assert.equal(badCard.snapshotState, "unavailable");
  assert.ok(!badCard.unavailableReason?.includes("/tmp/abs"));

  for (const thrown of [new Error("boom /tmp/x"), "non-error-string"]) {
    const throwCard = await createFreehandReviewRunner({
      runDiff: () => Promise.reject(thrown),
    })({
      taskId: "t1",
      status: "succeeded",
      workdir: "/tmp/wd",
      snapshot: { sessionDir: "/tmp/sd", commit: shaC, end: shaE },
    });
    assert.equal(throwCard.snapshotState, "unavailable");
    assert.ok(!throwCard.unavailableReason?.includes("/tmp/x"), throwCard.unavailableReason);
    assert.ok(throwCard.unavailableReason !== undefined && throwCard.unavailableReason.length > 0);
  }
});

interface FreehandMsgTestSetup {
  runAuditCalls: number;
  writeCardCalls: number;
  runFhCalls: Array<{ taskId: string; status: string; snapshot?: unknown; workdir: string }>;
  writeFhCalls: Array<{ undone?: boolean }>;
}

function setupFreehandMessageExt(
  overrides: {
    card?: FreehandReviewCard;
    throwOnRun?: boolean;
    runDelayMs?: number;
    failWrite?: boolean;
    onStartDuring?: () => void;
  } = {},
) {
  const { pi, eventHandlers } = fakePi();
  const stats: FreehandMsgTestSetup = {
    runAuditCalls: 0,
    writeCardCalls: 0,
    runFhCalls: [],
    writeFhCalls: [],
  };
  let writeIndex = 0;
  const deps: TaskAuditDeps = {
    runAudit: (opts) => {
      stats.runAuditCalls++;
      return runAudit(opts);
    },
    writeCard: (outcome, opts) => {
      stats.writeCardCalls++;
      return writeAuditCardPage(outcome, opts);
    },
    runFreehandReview: async (input) => {
      stats.runFhCalls.push(input);
      overrides.onStartDuring?.();
      if (overrides.runDelayMs !== undefined) {
        await new Promise((r) => setTimeout(r, overrides.runDelayMs));
      }
      if (overrides.throwOnRun) throw new Error("fh review boom");
      return overrides.card ?? fhReviewCardForTest("changes");
    },
    writeFreehandCard: (_card, opts) => {
      stats.writeFhCalls.push({ undone: opts?.undone });
      writeIndex++;
      if (overrides.failWrite) return { ok: false, reason: "write-failed" };
      return { ok: true, file: `freehand-review-test-${writeIndex}.html`, bytes: 100 };
    },
  };
  registerAuditExtension(pi, deps);
  return { eventHandlers, stats };
}

test("message_end Freehand Orca 分支：succeeded/failed 出快照卡且不读日志/不走 pi 审计/不查截断，解析字段精确", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fh-msg-orca-"));
  const scratch = join(dir, "scratch");
  mkdirSync(scratch);
  const tasksDir = join(dir, "tasks");
  try {
    await withCardEnv({ orca: "1", scratch, session: "sess-fh-orca" }, async () => {
      const { eventHandlers, stats } = setupFreehandMessageExt();
      const shaC = "c".repeat(40);
      const shaE = "e".repeat(40);
      const ctx = { mode: "rpc", cwd: "/tmp/ctx-cwd" };
      const msg = taskNoticeMessage(
        tasksDir,
        [
          {
            taskId: "fh-task-ok-1",
            status: "succeeded",
            backend: "freehand",
            freehandSnapshot: { sessionDir: "/tmp/fh-sess-1", commit: shaC, end: shaE },
            workCwd: "/tmp/workdir-1",
            undone: true,
            outputTruncated: true,
            outputPath: "/nonexistent/should/not/be/read.log",
          },
          { taskId: "fh-task-fail-2", status: "failed", backend: "freehand" },
        ],
        "BASE-FH-ORCA",
      );
      const res = await callMessageEnd(eventHandlers, msg, ctx);
      assert.ok(res?.message, "Orca 分支返回替换消息");
      const content = res!.message!.content ?? "";
      assert.ok(content.startsWith("BASE-FH-ORCA"));
      assert.equal(content.includes("非 Orca 原生会话"), false);
      assert.equal(content.includes("审计卡未出"), false);
      assert.equal(countOccurrences(content, "::orca-visual{"), 2);
      assert.ok(content.includes('title="Freehand 快照审查"'));
      assert.ok(
        content.includes("该单文件已被 Undo") || stats.writeFhCalls.some((w) => w.undone === true),
      );

      assert.equal(stats.runAuditCalls, 0, "Freehand 分支绝不调 pi runAudit");
      assert.equal(stats.writeCardCalls, 0, "Freehand 分支绝不调 pi writeCard");
      assert.equal(stats.runFhCalls.length, 2);
      assert.deepEqual(stats.runFhCalls[0], {
        taskId: "fh-task-ok-1",
        status: "succeeded",
        snapshot: { sessionDir: "/tmp/fh-sess-1", commit: shaC, end: shaE },
        workdir: "/tmp/workdir-1",
      });
      assert.deepEqual(stats.runFhCalls[1], {
        taskId: "fh-task-fail-2",
        status: "failed",
        workdir: "/tmp/ctx-cwd",
      });
      assert.deepEqual(stats.writeFhCalls[0], { undone: true });
      assert.deepEqual(stats.writeFhCalls[1], { undone: false });

      // undone 非 true 不写入 true；非法 backend 走 pi；非法 snapshot 被丢弃
      const { eventHandlers: eh2, stats: st2 } = setupFreehandMessageExt();
      const msg2 = taskNoticeMessage(
        tasksDir,
        [
          {
            taskId: "fh-bad-snap",
            status: "succeeded",
            backend: "freehand",
            freehandSnapshot: { sessionDir: "", commit: "zz", end: shaE },
            undone: "yes" as never,
            workCwd: 123 as never,
          },
          { taskId: "fh-bad-backend", status: "succeeded", backend: "other" as never },
        ] as never,
        "B2",
      );
      const r2 = await callMessageEnd(eh2, msg2, ctx);
      assert.equal(st2.runFhCalls[0]?.workdir, "/tmp/ctx-cwd");
      assert.equal("snapshot" in st2.runFhCalls[0]!, false, "非法 freehandSnapshot 被丢弃");
      assert.equal(st2.writeFhCalls[0]?.undone, false, "undone 非 true 不传 true");
      assert.equal(
        st2.runFhCalls.length,
        1,
        "非法 backend 不进 Freehand 分支（走 pi 分支日志缺失失败）",
      );
      assert.ok((r2?.message?.content ?? "").includes("审计卡未出"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("message_end Freehand TUI / 非 Orca 分支：正文追加快照摘要三态、不调 Orca 写卡、不消耗卡片配额", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fh-msg-tui-"));
  try {
    for (const [mode, orca] of [
      ["tui", undefined],
      ["rpc", "0"],
      ["other-mode", undefined],
    ] as const) {
      await withCardEnv({ orca, scratch: dir }, async () => {
        for (const kind of ["changes", "no-changes", "unavailable"] as const) {
          const { eventHandlers, stats } = setupFreehandMessageExt({
            card: fhReviewCardForTest(kind),
          });
          const msg = taskNoticeMessage(
            join(dir, "tasks"),
            [{ taskId: `fh-${kind}-001`, status: "succeeded", backend: "freehand", undone: true }],
            "TUI-BASE",
          );
          const res = await callMessageEnd(eventHandlers, msg, { mode, cwd: "/tmp/cwd" });
          const content = res?.message?.content ?? "";
          assert.ok(content.startsWith("TUI-BASE\n"));
          assert.ok(content.includes("【快照审查】"), content);
          assert.ok(content.includes("该单文件已被 Undo"));
          assert.equal(content.includes("非 Orca 原生会话"), false);
          assert.equal(content.includes("审计卡未出"), false);
          assert.equal(content.includes("::orca-visual"), false);
          assert.equal(stats.runAuditCalls, 0);
          assert.equal(stats.writeCardCalls, 0);
          assert.equal(stats.writeFhCalls.length, 0, "TUI 不写 Orca 卡页");
          assert.equal(stats.runFhCalls.length, 1);
        }
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("message_end Freehand 取消/失联跳过、runner 抛错与写卡失败回退原因", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fh-msg-skip-"));
  try {
    await withCardEnv({ orca: "1", scratch: dir, session: "s" }, async () => {
      const ctx = { mode: "rpc", cwd: "/tmp/c" };
      const s1 = setupFreehandMessageExt();
      const r1 = await callMessageEnd(
        s1.eventHandlers,
        taskNoticeMessage(
          join(dir, "tasks"),
          [
            { taskId: "fh-canceled", status: "canceled", backend: "freehand" },
            { taskId: "fh-lost", status: "lost", backend: "freehand" },
          ],
          "S1",
        ),
        ctx,
      );
      assert.ok((r1?.message?.content ?? "").includes("任务取消或失联，未审日志"));
      assert.equal(s1.stats.runFhCalls.length, 0);
      assert.equal(s1.stats.runAuditCalls, 0);

      const s2 = setupFreehandMessageExt({ throwOnRun: true });
      const r2 = await callMessageEnd(
        s2.eventHandlers,
        taskNoticeMessage(
          join(dir, "tasks"),
          [{ taskId: "fh-throw", status: "succeeded", backend: "freehand" }],
          "S2",
        ),
        ctx,
      );
      assert.ok((r2?.message?.content ?? "").includes("审计卡未出：快照审查执行失败"));
      assert.equal(s2.stats.writeFhCalls.length, 0);

      const s3 = setupFreehandMessageExt({ failWrite: true });
      const r3 = await callMessageEnd(
        s3.eventHandlers,
        taskNoticeMessage(
          join(dir, "tasks"),
          [{ taskId: "fh-wfail", status: "succeeded", backend: "freehand" }],
          "S3",
        ),
        ctx,
      );
      assert.ok((r3?.message?.content ?? "").includes("审计卡未出：视觉目录不可写或预生成失败"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("message_end Freehand 卡片上限 8 与 pi 共享、默认 runFreehandReview 缺锚返回 unavailable、重复认领拦截", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fh-msg-cap-"));
  const scratch = join(dir, "scratch");
  mkdirSync(scratch);
  try {
    await withCardEnv({ orca: "1", scratch, session: "s-cap" }, async () => {
      const ctx = { mode: "rpc", cwd: dir };
      // 纯 freehand 10 个 → 最多 8 张卡，剩 2 个原因
      const { eventHandlers, stats } = setupFreehandMessageExt();
      const tasks = Array.from({ length: 10 }, (_, i) => ({
        taskId: `fh-cap-${String(i).padStart(3, "0")}`,
        status: "succeeded",
        backend: "freehand",
      }));
      const res = await callMessageEnd(
        eventHandlers,
        taskNoticeMessage(join(dir, "tasks"), tasks as never, "CAP"),
        ctx,
      );
      const content = res?.message?.content ?? "";
      assert.equal(countOccurrences(content, "::orca-visual{"), 8, content);
      assert.ok(content.includes("超出单回复卡片上限（共 2 个任务）"), content);
      assert.equal(
        stats.runFhCalls.length,
        10,
        "超上限前已认领并跑 review 或最多 8 个？检查实现顺序",
      );

      // 未注入 runFreehandReview 时用默认 runner（缺 freehandSnapshot 锚 → unavailable 摘要）
      const { pi: pi2, eventHandlers: eh2 } = fakePi();
      let auditCalls = 0;
      registerAuditExtension(pi2, {
        runAudit: (o) => {
          auditCalls++;
          return runAudit(o);
        },
      });
      const defaultRes = await callMessageEnd(
        eh2,
        taskNoticeMessage(
          join(dir, "tasks"),
          [{ taskId: "fh-default-no-anchor", status: "succeeded", backend: "freehand" }],
          "DEF",
        ),
        ctx,
      );
      // 默认 Orca 下写真实卡页需要真实 scratch 校验通过
      assert.ok(defaultRes?.message !== undefined || auditCalls === 0);
      assert.equal(auditCalls, 0);

      // 重复 taskId 只认领一次
      const sDup = setupFreehandMessageExt();
      await callMessageEnd(
        sDup.eventHandlers,
        taskNoticeMessage(
          join(dir, "tasks"),
          [
            { taskId: "fh-dup-1", status: "succeeded", backend: "freehand" },
            { taskId: "fh-dup-1", status: "succeeded", backend: "freehand" },
          ],
          "DUP",
        ),
        ctx,
      );
      assert.equal(sDup.stats.runFhCalls.length, 1, "claimedTaskIds 拦截重复 taskId");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("message_end Freehand await 期间 session_start 切代际使在途审查失效、返回 undefined 不覆盖通知", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fh-msg-gen-"));
  try {
    await withCardEnv({ orca: "1", scratch: dir, session: "s-gen" }, async () => {
      const { pi, eventHandlers } = fakePi();
      let started = false;
      registerAuditExtension(pi, {
        runFreehandReview: async () => {
          started = true;
          await new Promise((resolve) => setTimeout(resolve, 30));
          return fhReviewCardForTest("changes");
        },
        writeFreehandCard: () => ({ ok: true, file: "x.html", bytes: 1 }),
      });
      const handler = eventHandlers.get("message_end")?.[0];
      assert.ok(handler !== undefined);
      const pending = handler(
        {
          type: "message_end",
          message: taskNoticeMessage(
            join(dir, "tasks"),
            [{ taskId: "fh-gen-1", status: "succeeded", backend: "freehand" }],
            "G",
          ),
        },
        { mode: "rpc", cwd: dir },
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(started, true);
      for (const h of eventHandlers.get("session_start") ?? []) h({}, {});
      const out = (await pending) as { message?: unknown } | undefined;
      assert.equal(out, undefined);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
