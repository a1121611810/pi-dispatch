// pi 原生审计扩展测试：直接 import ../src/audit-extension.ts（源码，不碰 dist）。
// 只 import type 引 pi 类型，运行期不加载 pi 包、不碰宿主配置。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  message: { customType: string; content: string; display: boolean; details?: unknown };
  options: { triggerTurn: boolean; deliverAs?: string };
}

function fakePi(): {
  pi: ExtensionAPI;
  tools: CapturedTool[];
  commands: Map<string, CapturedCommand>;
  sent: CapturedSend[];
  hooks: string[];
} {
  const tools: CapturedTool[] = [];
  const commands = new Map<string, CapturedCommand>();
  const sent: CapturedSend[] = [];
  const hooks: string[] = [];
  const pi = {
    registerTool(def: CapturedTool) {
      tools.push(def);
    },
    registerCommand(name: string, def: CapturedCommand) {
      commands.set(name, def);
    },
    on(name: string) {
      hooks.push(name);
    },
    sendMessage(message: CapturedSend["message"], options: CapturedSend["options"]) {
      sent.push({ message, options });
    },
  } as unknown as ExtensionAPI;
  return { pi, tools, commands, sent, hooks };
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
  opts: { orca?: string; scratch?: string; session?: string },
  fn: () => Promise<void>,
): Promise<void> {
  const keys = [
    "ORCA_STRUCTURED_SESSION",
    "ORCA_CHAT_SCRATCH_DIR",
    "ORCA_AGENT_SESSION_ID",
  ] as const;
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const set = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  try {
    set("ORCA_STRUCTURED_SESSION", opts.orca);
    set("ORCA_CHAT_SCRATCH_DIR", opts.scratch);
    set("ORCA_AGENT_SESSION_ID", opts.session);
    await fn();
  } finally {
    for (const key of keys) set(key, prev[key]);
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
        { widgets: widgets.length, sends: sent.length, hooks },
        { widgets: 0, sends: 1, hooks: [] },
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
  const { symlinkSync, chmodSync, readdirSync } = await import("node:fs");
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
            hooks: hooks.length,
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
        { sends: sent.length, hooks, widgetCount: widgets.length },
        { sends: 1, hooks: [], widgetCount: 0 },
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
  const { symlinkSync, readdirSync } = await import("node:fs");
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
