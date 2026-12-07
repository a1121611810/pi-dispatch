import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// opencode 适配器的用例：归一化规则 + 读取层 + CLI 契约。
//
// 为什么单独一个文件：opencode 的来源不是「行流」，而是「一个 SQLite 库 + 一个会话选择」。
// 它的失败模式跟六家 JSONL 适配器不是一类东西 —— 布局嗅探、表家族、只读副本策略、
// 退出码契约，这些都需要自己的夹具。混进 `session-audit-normalize.test.ts` 会淹没重点。
//
// 全部样本都是**合成**的（不含真机路径 / UUID / 模型路由名）。真机形态见方案 §1，
// 真机数据不进仓库（`.db` 不在 `isBinaryFile` 白名单之前，105 MB 二进制会被隐私门禁当文本扫）。
//
// 等价变异（mutator 杀不掉、且在可达输入上等价）：
// - 转向识别里 `let sawAssistant = false` → `true`：转向条件要求 `userCount > 1`，
//   而首条 user 处理完 userCount 恰为 1 ⇒ 首条 user 恒不满足条件
//   ⇒ sawAssistant 的初值在任何可达输入上都不可观测 ⇒ 等价。
// - role 查表的 `rolesByMessage.get(messageId) ?? "assistant"` → `||`：表里只存
//   "user"/"assistant"，永远不是空串 ⇒ 两向同值 ⇒ 等价。
//
// 变异账（`pnpm mutate:audit` 的等价变异段在文件末尾）：
//   本文件覆盖 `src/audit/normalize-opencode.ts` 的全部分支；reader（`src/bin/`）不在
//   `mutate:audit` 范围（`--mutate-all src/audit`），它的分支靠这里的 CLI 用例守。
import { test } from "node:test";

import { audit, normalizeOpencode, nestedCallsIn, opencodeExitCode } from "../src/audit/index.ts";
import type { SessionEvent } from "../src/audit/types.ts";

const L = (o: unknown): string => JSON.stringify(o);

/** 一条 session 行（reader 的产出形状）。 */
const SESSION = (family: "v2" | "v1", cwd = "/home/dev/proj"): string =>
  L({ table: "session", data: { id: "ses_test", directory: cwd, version: "2.4.2", family } });

const MESSAGE = (
  id: string,
  type: string,
  seq: number,
  data: Record<string, unknown> = {},
): string => L({ table: "message", data: { id, type, seq, data } });

const PART = (data: Record<string, unknown>): string => L({ table: "part", data });

const tools = (events: SessionEvent[]): Extract<SessionEvent, { kind: "tool" }>[] =>
  events.filter((e): e is Extract<SessionEvent, { kind: "tool" }> => e.kind === "tool");

// ── 归一化：part 表布局（v2.4.x）──────────────────────────────────────

test("opencode：part 表布局抽出命令收据、路径收据与正文", () => {
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "user", 1, { text: "改一下 http 请求" }),
    MESSAGE("m2", "assistant", 2, { content: [] }),
    PART({
      type: "tool",
      name: "shell",
      state: {
        status: "completed",
        input: { command: "pnpm test" },
        metadata: { status: "completed", exit: 0 },
      },
    }),
    PART({
      type: "tool",
      name: "write",
      state: { status: "completed", input: { path: "/home/dev/proj/src/a.ts" } },
    }),
    PART({ type: "text", text: "已修复 src/a.ts，pnpm test 通过。", messageId: "m2", seq: 2 }),
  ];
  const result = normalizeOpencode(lines);
  const bash = tools(result.events).filter((e) => e.name === "bash");
  const write = tools(result.events).filter((e) => e.name === "write");
  assert.equal(bash.length, 1, "shell 要映射成 bash");
  assert.equal(bash[0]?.exitCode, 0, "退出码要在 state.metadata.exit");
  assert.equal(write.length, 1, "write 要映射成 write");
  assert.equal(write[0]?.input.path, "/home/dev/proj/src/a.ts");
  assert.match(result.report ?? "", /pnpm test 通过/, "报告取 assistant 正文");
  assert.equal(result.malformed, 0);

  const meta = result.events[0];
  assert.equal(meta?.kind, "meta", "meta 必须在流首（相对路径解析的基准）");
  assert.equal((meta as { cwd?: string }).cwd, "/home/dev/proj");
});

test("opencode：内联布局（content[]）与 part 表布局产出等价的事件", () => {
  // 2.0.6 / 2.3.2 的会话正文与工具都在 session_message.data.content[] 里，
  // reader 把它们摊成同样的 part 行 —— 归一化器不该看出差别。
  const inlinePart = (element: Record<string, unknown>, messageId: string, seq: number) =>
    L({ table: "part", data: { ...element, messageId, seq } });
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1),
    inlinePart(
      {
        type: "tool",
        name: "shell",
        state: {
          status: "completed",
          input: { command: "pnpm build" },
          metadata: { status: "completed", exit: 0 },
        },
      },
      "m1",
      1,
    ),
    inlinePart({ type: "text", text: "构建通过。" }, "m1", 1),
  ];
  const result = normalizeOpencode(lines);
  const bash = tools(result.events).filter((e) => e.name === "bash");
  assert.equal(bash.length, 1);
  assert.equal(bash[0]?.exitCode, 0);
  assert.equal(result.report, "构建通过。");
});

// ── 退出码：三道闸 ────────────────────────────────────────────────────

test("opencode：退出码的三道闸各挡一类", () => {
  const completed = (metadata: Record<string, unknown>) => ({
    status: "completed",
    input: { command: "x" },
    metadata,
  });
  // ① 工具层没跑完
  assert.equal(
    opencodeExitCode({ status: "error", input: {}, metadata: { exit: 0 } }, "v2"),
    undefined,
  );
  assert.equal(opencodeExitCode({ status: "running", input: {}, metadata: {} }, "v2"), undefined);
  // ② 壳里还在跑（挪到后台）
  assert.equal(opencodeExitCode(completed({ status: "running", exit: 0 }), "v2"), undefined);
  // ③ 码必须是有限数字
  assert.equal(opencodeExitCode(completed({ status: "completed", exit: null }), "v2"), undefined);
  assert.equal(opencodeExitCode(completed({ status: "completed", exit: "0" }), "v2"), undefined);
  assert.equal(
    opencodeExitCode(completed({ status: "completed", exit: Number.POSITIVE_INFINITY }), "v2"),
    undefined,
    "Infinity 不是有限数",
  );
  // 正常路径：0 与非零都要产
  assert.equal(opencodeExitCode(completed({ status: "completed", exit: 0 }), "v2"), 0);
  assert.equal(opencodeExitCode(completed({ status: "completed", exit: 128 }), "v2"), 128);
  // v1 的码在 structured.exit（V2/core 链），legacy part 表在 metadata.exit
  assert.equal(
    opencodeExitCode({ status: "completed", input: {}, structured: { exit: 2 } }, "v1"),
    2,
  );
});

test("opencode：无退出码的 shell 不产收据（铁律一）", () => {
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1),
    PART({
      type: "tool",
      name: "shell",
      state: {
        status: "completed",
        input: { command: "sleep 100" },
        metadata: { status: "running" },
      },
    }),
  ];
  const bash = tools(normalizeOpencode(lines).events).filter((e) => e.name === "bash");
  assert.equal(bash.length, 1);
  assert.equal(bash[0]?.exitCode, undefined, "没有数字码就是没有，绝不兜底成 0");
});

test("opencode：失败的 write / edit 不产路径收据", () => {
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1),
    PART({ type: "tool", name: "write", state: { status: "error", input: { path: "/x/a.ts" } } }),
    PART({
      type: "tool",
      name: "edit",
      state: { status: "completed", input: { path: "/x/b.ts" } },
    }),
  ];
  const writes = tools(normalizeOpencode(lines).events).filter((e) => e.name === "write");
  assert.deepEqual(
    writes.map((e) => e.input.path),
    ["/x/b.ts"],
    "只有成功的那条产收据 —— 否则一次失败的写就能兑现「声称写了 X」",
  );
});

// ── 正文与消息类型 ────────────────────────────────────────────────────

test("opencode：synthetic / system / idle 不进正文", () => {
  // 真机里 synthetic 有一条装着整个项目的 AGENTS.md 全文；当 user 消息会造出「假转向」。
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "user", 1, { text: "真的用户话" }),
    MESSAGE("m2", "synthetic", 2, { text: "Instructions from: /repo/AGENTS.md\n# AGENTS.md 全文" }),
    MESSAGE("m3", "system", 3, { text: "系统提醒" }),
    MESSAGE("m4", "idle", 4, { text: "" }),
    MESSAGE("m5", "model-switched", 5, { text: "" }),
    MESSAGE("m6", "assistant", 6, { text: "答案" }),
  ];
  const messages = normalizeOpencode(lines).events.filter(
    (e): e is Extract<SessionEvent, { kind: "message" }> => e.kind === "message",
  );
  assert.deepEqual(
    messages.map((m) => m.text),
    ["真的用户话", "答案"],
    "只有 user / assistant 进正文",
  );
});

test("opencode：reasoning part 不进正文", () => {
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1),
    PART({ type: "reasoning", text: "让我想想……", messageId: "m1", seq: 1 }),
    PART({ type: "text", text: "结论是 A。", messageId: "m1", seq: 1 }),
  ];
  assert.equal(normalizeOpencode(lines).report, "结论是 A。");
});

test("opencode：报告取 seq 最大的 assistant，不是按插入顺序", () => {
  // session_part 的 PK 是 (message_id, ordinal)，排序键是随机的 message_id —— reader 必须
  // join session_message 按 seq 排。这里直接验归一化器按 seq 取报告。
  const lines = [
    SESSION("v2"),
    MESSAGE("m_late", "assistant", 9),
    MESSAGE("m_early", "assistant", 3),
    PART({ type: "text", text: "早先的回答", messageId: "m_early", seq: 3 }),
    PART({ type: "text", text: "最后的回答", messageId: "m_late", seq: 9 }),
  ];
  assert.equal(normalizeOpencode(lines).report, "最后的回答");
});

test("opencode：同一 message 的多个 text part 按顺序拼接", () => {
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1),
    PART({ type: "text", text: "第一段", messageId: "m1", seq: 1 }),
    PART({ type: "text", text: "第二段", messageId: "m1", seq: 1 }),
  ];
  assert.equal(normalizeOpencode(lines).report, "第一段\n第二段");
});

// ── v1 键名映射 ───────────────────────────────────────────────────────

test("opencode：v1 的键名是 tool / filePath，不是 name / path", () => {
  // 照 v2 实现 v1 分支 ⇒ v1 的写路径收据一条都产不出来。
  const lines = [
    SESSION("v1"),
    MESSAGE("m1", "assistant", 1),
    PART({
      type: "tool",
      tool: "write",
      state: { status: "completed", input: { filePath: "/home/dev/proj/v1.ts" }, output: "ok" },
    }),
    PART({
      type: "tool",
      tool: "shell",
      state: { status: "completed", input: { command: "pnpm test" }, metadata: { exit: 0 } },
    }),
  ];
  const result = normalizeOpencode(lines);
  const write = tools(result.events).find((e) => e.name === "write");
  assert.equal(write?.input.path, "/home/dev/proj/v1.ts", "v1 的写路径在 input.filePath");
  const bash = tools(result.events).find((e) => e.name === "bash");
  assert.equal(bash?.exitCode, 0);
});

test("opencode：v2 的 edit 兜底 metadata.files[].file", () => {
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1),
    PART({
      type: "tool",
      name: "edit",
      state: { status: "completed", input: {}, metadata: { files: [{ file: "/x/fallback.ts" }] } },
    }),
  ];
  const write = tools(normalizeOpencode(lines).events).find((e) => e.name === "write");
  assert.equal(write?.input.path, "/x/fallback.ts");
});

// ── 工具名映射表 ──────────────────────────────────────────────────────

test("opencode：17 种工具名各归各位", () => {
  const mk = (name: string) =>
    PART({
      type: "tool",
      name,
      state: {
        status: "completed",
        input: { command: "echo hi", path: "/x/f.ts" },
        metadata: { exit: 0 },
      },
    });
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1),
    mk("shell"),
    mk("bash"),
    mk("write"),
    mk("edit"),
    mk("read"),
    mk("grep"),
    mk("glob"),
    mk("webfetch"),
    mk("websearch"),
    mk("execute"),
    mk("compress"),
    mk("skill"),
    mk("subagent"),
    mk("suppress"),
    mk("acp_status"),
    mk("question"),
    mk("codegraph.codegraph_explore"),
  ];
  const events = tools(normalizeOpencode(lines).events);
  assert.equal(events.filter((e) => e.name === "bash").length, 2, "shell + bash");
  assert.equal(events.filter((e) => e.name === "write").length, 2, "write + edit");
  assert.equal(
    events.filter((e) => e.name === "read").length,
    5,
    "read / grep / glob / webfetch / websearch",
  );
  assert.equal(
    events.length,
    9,
    "execute / compress / skill / subagent / suppress / acp_status / question / codegraph.* 一律不产收据",
  );
});

// ── execute 的嵌套调用计数 ────────────────────────────────────────────

test("opencode：execute 的嵌套调用要计数报出去，不能静默丢", () => {
  const code = "const a = await tools.fetch({url});\nconst b = await tools.codegraph('x');";
  assert.equal(nestedCallsIn(code), 2);
  assert.equal(nestedCallsIn("const x = 1;"), 0);
  assert.equal(nestedCallsIn("obj.method()"), 1, "同一个表达式里的调用各算一次");

  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1),
    PART({
      type: "tool",
      name: "execute",
      state: { status: "completed", input: { code }, metadata: {} },
    }),
  ];
  const result = normalizeOpencode(lines);
  assert.equal(result.nestedToolCalls, 2);
  assert.equal(
    tools(result.events).length,
    0,
    "嵌套调用没有退出码，不产收据 —— 但计数已经报出去了",
  );
});

// ── 畸形输入 ──────────────────────────────────────────────────────────

test("opencode：坏 JSON 行计入 malformed 且不中断", () => {
  const result = normalizeOpencode([
    SESSION("v2"),
    "{这不是 JSON",
    MESSAGE("m1", "assistant", 1, { text: "还是能读到" }),
  ]);
  assert.equal(result.malformed, 1);
  assert.equal(result.report, "还是能读到", "一条坏行不该让整份会话哑掉");
});

test("opencode：未知 table / 未知 part 类型被忽略，不抛错", () => {
  const result = normalizeOpencode([
    SESSION("v2"),
    L({ table: "unknown", data: { x: 1 } }),
    MESSAGE("m1", "assistant", 1),
    PART({ type: "unknown-part", text: "忽略我" }),
    PART({ type: "text", text: "留下我", messageId: "m1", seq: 1 }),
  ]);
  assert.equal(result.malformed, 0);
  assert.equal(result.report, "留下我");
});

// ── 读取层 + CLI 契约（合成库）────────────────────────────────────────

interface Fixture {
  dir: string;
  db: string;
  cleanup: () => void;
}

/** 造一个合成 v2 库。`withPart` = 是否建 `session_part` 表（v2.0.x–v2.2.x 没有它）。 */
function makeV2Db(withPart = true): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "oc-fixture-"));
  const db = join(dir, "opencode.db");
  const script = `
    create table session_v2(id text primary key, directory text, version text, title text, time_updated integer);
    create table session_message(id text primary key, session_id text, type text, seq integer, data text);
    ${withPart ? "create table session_part(message_id text, session_id text, ordinal integer, type text, call_id text, data text, primary key(message_id, ordinal));" : ""}
    insert into session_v2 values('ses_one','/home/dev/proj','2.4.2','合成的',100);
    insert into session_message values('m1','ses_one','user',1,'{"text":"把 a.ts 改一下，然后 pnpm test"}');
    insert into session_message values('m2','ses_one','assistant',2,'{"content":[]}');
  `;
  // 用 node:sqlite 建库（避免依赖 sqlite3 CLI 在 CI 上是否存在）
  const code = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(db)});
    db.exec(${JSON.stringify(script)});
    ${
      withPart
        ? `db.exec(${JSON.stringify(
            `insert into session_part values('m2','ses_one',0,'tool','c1','${JSON.stringify({
              type: "tool",
              name: "shell",
              state: {
                status: "completed",
                input: { command: "pnpm test" },
                metadata: { status: "completed", exit: 0 },
              },
            }).replaceAll("'", "''")}');
             insert into session_part values('m2','ses_one',1,'tool','c2','${JSON.stringify({
               type: "tool",
               name: "write",
               state: { status: "completed", input: { path: "/home/dev/proj/a.ts" } },
             }).replaceAll("'", "''")}');
             insert into session_part values('m2','ses_one',2,'text',null,'${JSON.stringify({
               type: "text",
               text: "已改 a.ts，pnpm test 通过。",
             }).replaceAll("'", "''")}');`,
          )});`
        : ""
    }
    db.close();
  `;
  execFileSync(process.execPath, ["-e", code], { stdio: "pipe" });
  return { dir, db, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// **跑源码，不跑 dist**：破坏点跑器改的是 `src/bin/opencode-source.ts`，
// 而 CLI 测试如果打 dist 产物，改源码后测试照样绿（4 条破坏点全部 survived —— 实测踩过）。
// `--experimental-strip-types` 在 Node 22.19 起可用；Node 24 已默认开启，重复传是空操作。
const CLI = new URL("../src/bin/session-audit.ts", import.meta.url).pathname;
const EXPORTER = new URL("../scripts/opencode-export.ts", import.meta.url).pathname;

function runCli(args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, ["--experimental-strip-types", CLI, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

test("opencode CLI：--list 列出会话并以 0 退出", () => {
  const fx = makeV2Db();
  try {
    const out = runCli([fx.db, "--format", "opencode", "--list"]);
    assert.equal(out.code, 0);
    assert.match(out.stdout, /ses_one/, "候选表要含会话 id");
    assert.match(out.stdout, /\/home\/dev\/proj/, "候选表要含目录");
  } finally {
    fx.cleanup();
  }
});

test("opencode CLI：--session <id> 审出真收据", () => {
  const fx = makeV2Db();
  try {
    const out = runCli([fx.db, "--format", "opencode", "--session", "ses_one", "--json"]);
    // 合成样本的正文没有结构化自述（判词 unclaimed），但**动过手**（有路径收据）⇒ 退 1。
    // 这是仓库既定语义（"写完文件说 Done" 不给出口），不是 opencode 的问题。
    assert.equal(out.code, 1, `unclaimed 但有路径收据 ⇒ 退 1（stderr: ${out.stderr}）`);
    const result = JSON.parse(out.stdout) as {
      receipts: { paths: string[]; commands: Array<{ command: string; exitCode?: number }> };
    };
    assert.ok(
      result.receipts.commands.some((c) => c.command === "pnpm test" && c.exitCode === 0),
      "命令收据要带退出码",
    );
    assert.ok(result.receipts.paths.includes("/home/dev/proj/a.ts"), "路径收据要归一成绝对路径");
  } finally {
    fx.cleanup();
  }
});

test("opencode CLI：--session latest 取最近更新的会话", () => {
  const fx = makeV2Db();
  try {
    const out = runCli([fx.db, "--format", "opencode", "--session", "latest", "--json"]);
    assert.notEqual(out.code, 2, `latest 要能选中会话（stderr: ${out.stderr}）`);
    const result = JSON.parse(out.stdout) as { receipts: { commands: unknown[] } };
    assert.ok(result.receipts.commands.length > 0, "latest 选中的会话要有收据");
  } finally {
    fx.cleanup();
  }
});

test("opencode CLI：没给 --session 也没有 --list ⇒ 退 2，绝不默认挑一条", () => {
  // 默认挑「最近一条」= 用户忘了指定就审了另一条会话（静默错账），比报错糟得多。
  const fx = makeV2Db();
  try {
    const out = runCli([fx.db, "--format", "opencode"]);
    assert.equal(out.code, 2);
    assert.match(out.stderr, /要指定会话/);
  } finally {
    fx.cleanup();
  }
});

test("opencode CLI：会话不存在 ⇒ 退 2", () => {
  const fx = makeV2Db();
  try {
    const out = runCli([fx.db, "--format", "opencode", "--session", "ses_nope"]);
    assert.equal(out.code, 2);
    assert.match(out.stderr, /没有会话 ses_nope/);
  } finally {
    fx.cleanup();
  }
});

test("opencode CLI：不是 opencode 的库 ⇒ 退 2 且报错文案含 session_message", () => {
  // 旧版 prompt 文案写「表里没有 session_v2 / session / message」—— 那句在 v2 库上是
  // 字面为假的（v2 家族根本没有 message 表）。必须是 session_v2 / session_message / session。
  const dir = mkdtempSync(join(tmpdir(), "oc-bad-"));
  const db = join(dir, "plain.db");
  execFileSync(
    process.execPath,
    [
      "-e",
      `const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(${JSON.stringify(db)});d.exec("create table unrelated(x)");d.close();`,
    ],
    { stdio: "pipe" },
  );
  try {
    const out = runCli([db, "--format", "opencode", "--session", "x"]);
    assert.equal(out.code, 2);
    assert.match(out.stderr, /session_message/, "文案要列 v2 家族真实存在的表名");
    assert.doesNotMatch(out.stderr, /session \/ message/, "别列 v2 家族不存在的表名");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode CLI：缺 session_part 表的库（v2.0.x–v2.2.x）走内联分支，不崩", () => {
  // SQLite 对不存在的表抛 no such table，不是返回 NULL —— 无条件查会把嗅探那一步炸掉。
  const fx = makeV2Db(false);
  try {
    const out = runCli([fx.db, "--format", "opencode", "--session", "ses_one", "--json"]);
    assert.notEqual(out.code, 2, `缺 session_part 的库不应当崩（stderr: ${out.stderr}）`);
    const result = JSON.parse(out.stdout) as { notes: string[] };
    assert.ok(Array.isArray(result.notes));
  } finally {
    fx.cleanup();
  }
});

test("opencode CLI：v1-era 的库（session / message / part）也能审", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-v1-"));
  const db = join(dir, "opencode.db");
  const part = (o: Record<string, unknown>) => JSON.stringify(o).replaceAll("'", "''");
  const script = `
    create table session(id text primary key, directory text, version text, title text, time_updated integer);
    create table message(id text primary key, session_id text, time_created integer, data text);
    create table part(id text primary key, message_id text, session_id text, data text);
    insert into session values('ses_v1','/home/dev/old','1.19.6','旧的',100);
    insert into message values('m1','ses_v1',1,'{"role":"user","text":"跑一下测试"}');
    insert into message values('m2','ses_v1',2,'{"role":"assistant","text":"跑完了"}');
    insert into part values('p1','m2','ses_v1','${part({
      type: "tool",
      tool: "shell",
      callID: "c1",
      state: { status: "completed", input: { command: "pnpm test" }, metadata: { exit: 0 } },
    })}');
  `;
  execFileSync(
    process.execPath,
    [
      "-e",
      `const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(${JSON.stringify(db)});d.exec(${JSON.stringify(script)});d.close();`,
    ],
    { stdio: "pipe" },
  );
  try {
    const out = runCli([db, "--format", "opencode", "--session", "ses_v1", "--json"]);
    assert.equal(out.code, 0, `v1-era 库要能审（stderr: ${out.stderr}）`);
    const result = JSON.parse(out.stdout) as { receipts: { commands: Array<{ command: string }> } };
    assert.ok(
      result.receipts.commands.some((c) => c.command === "pnpm test"),
      "v1 的 shell 也要产命令收据",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode CLI：v1 早期的 JSON 树也能审", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-tree-"));
  const write = (rel: string, data: unknown) => {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, JSON.stringify(data), "utf8");
  };
  write("storage/session/proj1/ses_tree.json", { id: "ses_tree", directory: "/home/dev/tree" });
  write("storage/message/ses_tree/m2.json", { role: "assistant", text: "改好了" });
  write("storage/part/m2/p1.json", {
    type: "tool",
    tool: "shell",
    state: { status: "completed", input: { command: "pnpm build" }, metadata: { exit: 0 } },
  });
  try {
    const out = runCli([dir, "--format", "opencode", "--session", "ses_tree", "--json"]);
    assert.notEqual(out.code, 2, `JSON 树要能审（stderr: ${out.stderr}）`);
    const result = JSON.parse(out.stdout) as { receipts: { commands: Array<{ command: string }> } };
    assert.ok(result.receipts.commands.some((c) => c.command === "pnpm build"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode CLI：--format 没有 opencode 时不会静默落到 normalizePi", () => {
  // FORMATS 里漏了 opencode 的话，`parseArgs` 会按「未知格式」退 2 —— 但更危险的是
  // 如果 NORMALIZERS 漏键，TypeScript 的 Record<Format, …> 会在 pnpm check 就报。
  // 这条用「已知格式能跑、未知格式退 2」把两边的边界都钉住。
  const fx = makeV2Db();
  try {
    const known = runCli([fx.db, "--format", "opencode", "--list"]);
    assert.equal(known.code, 0);
    const unknown = runCli([fx.db, "--format", "opencoder"]);
    assert.equal(unknown.code, 2, "拼错的格式名要退 2，不能猜");
  } finally {
    fx.cleanup();
  }
});

// ── 等价变异（`pnpm mutate:audit` 实跑后逐条证死）─────────────────────
//
// 2026-12-01 实跑：`normalize-opencode.ts` 首轮 32 个幸存，补 6 条用例后降到 24。
// 剩下 24 条全在下面五类里，每条都写明「为什么在可达输入上等价」——
// 不是「杀不掉就算了」，是「这个变异改的那件事在当前输入下不存在」。
//
// 一、`str()` 系列的 `?? -> ||`（79 / 80 / 85 / 86 / 238 / 244 / 249 / 258）
//     `str` 只返回**非空字符串**或 `undefined`（空串被它自己映射成 `undefined`），
//     所以 `a ?? b` 与 `a || b` 外延完全相等。与 `normalize-omp` 的等价类 4 同源。
//
// 二、`family === "v1"` 的 `=== -> !==`（78 / 84 / 268）与 `nextFamily !== undefined`
//     的 `!== -> ===`（237）
//     两边取键名时用 `??` **互为回退**：v2 分支是 `str(input.path) ?? str(input.filePath)`，
//     v1 分支反过来。选错分支照样能取到值 —— 只有「同一个工具同时写了 path 与 filePath
//     且值不同」才会分岔，而上游不会同时写这两个键。
//
// 三、`cwd !== undefined` 的 `!== -> ===`（187 / 200 / 210）
//     opencode 的写路径实测 **100% 绝对**（write 61/61、edit 63/63），
//     `normalizePath` 只在路径是相对时才用 `cwd`。本机没有任何一条输入会走进这条依赖。
//     （这不是「逻辑上等价」，是「可达输入上等价」—— 与 normalize-omp 的等价类 6 同类。）
//
// 四、`seq` 归一化的三条（245 的 `&& -> ||` / `0 -> 1`，263 的 `0 -> 1`）
//     - `&& -> ||`：分岔只在「是 number 但非有限」（NaN）时，而 `JSON.parse` 产出不了
//       NaN（`1e400` 才是 Infinity，且它过 `typeof === "number"` 后会被 `isFinite` 拦住）。
//     - `0 -> 1`：默认值只在「seq 字段缺失」时生效；缺 seq 意味着上游没给序号，
//       这类消息的相对先后本来就是未定义的。有 seq 的路径由
//       「seq 不是数字时当 0」与「seq 为 0 与 1 时按数字大小排序」两条用例守着。
//
// 五、倒序扫描的两条（286 的 `- -> +` / `1 -> 0`）
//     `sorted.length ± 1` 只是让循环多走一次越界迭代：`sorted[length]` 是 `undefined`，
//     被 288 行的 `item !== undefined` 挡掉，报告的取值路径不变。
//     288 行自己的 `&& -> ||` 同理 —— `sorted` 来自 `[...ordered].sort()`，元素全是对象，
//     不存在 `undefined`，`item.role` 不会在 undefined 上求值。

// ── 三条破坏点的专属夹具 ──────────────────────────────────────────────
//
// 为什么单独造：上面那些 CLI 用例的合成库「WAL 是空的」「只有一种布局」，
// 破坏点改坏了源码它们照样绿（实测 3 条 survived）。这三条把边界单独钉住。

test("opencode CLI：WAL 里有未 checkpoint 的新数据时也要读得到", () => {
  // `?immutable=1` 完全忽略 WAL ⇒ 读到旧快照或 no such table（审过期账，假绿）。
  // 必须在 WAL 真有钱的时候测 —— 空 WAL 的库两种打开方式都一样。
  const dir = mkdtempSync(join(tmpdir(), "oc-wal-"));
  const db = join(dir, "opencode.db");
  const tool = JSON.stringify({
    type: "tool",
    name: "shell",
    state: {
      status: "completed",
      input: { command: "pnpm test" },
      metadata: { status: "completed", exit: 0 },
    },
  });
  // 关键：`process.exit(0)` 跳过 close ⇒ 不 checkpoint ⇒ WAL 里留着未落盘的数据。
  const code = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(db)});
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA wal_autocheckpoint=0");
    db.exec("create table session_v2(id text primary key, directory text, version text, title text, time_updated integer)");
    db.exec("create table session_message(id text primary key, session_id text, type text, seq integer, data text)");
    db.exec("create table session_part(message_id text, session_id text, ordinal integer, type text, call_id text, data text, primary key(message_id, ordinal))");
    db.prepare("insert into session_v2 values(?,?,?,?,?)").run("ses_wal", "/home/dev/wal", "2.4.2", "w", 100);
    db.prepare("insert into session_message values(?,?,?,?,?)").run("m1", "ses_wal", "assistant", 1, '{"content":[]}');
    db.prepare("insert into session_part values(?,?,?,?,?,?)").run("m1", "ses_wal", 0, "tool", "c1", ${JSON.stringify(tool)});
    process.exit(0);
  `;
  execFileSync(process.execPath, ["-e", code], { stdio: "pipe" });
  try {
    const wal = `${db}-wal`;
    assert.ok(statSync(wal).size > 0, "夹具前提：WAL 里必须有未 checkpoint 的数据");
    const out = runCli([db, "--format", "opencode", "--session", "ses_wal", "--json"]);
    assert.notEqual(out.code, 2, `WAL 里的数据要读得到（stderr: ${out.stderr}）`);
    const result = JSON.parse(out.stdout) as { receipts: { commands: Array<{ command: string }> } };
    assert.ok(
      result.receipts.commands.some((c) => c.command === "pnpm test"),
      "只存在于 WAL 里的那条命令也要被读到",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode CLI：同一会话两种布局都有 ⇒ 退 2，不许猜", () => {
  // 实测本机 0 条（按会话互斥），但形态漂移后如果出现，猜错就是审错数据。
  const dir = mkdtempSync(join(tmpdir(), "oc-both-"));
  const db = join(dir, "opencode.db");
  const messageData = JSON.stringify({
    content: [
      {
        type: "tool",
        name: "shell",
        state: { status: "completed", input: { command: "pnpm a" }, metadata: { exit: 0 } },
      },
    ],
  });
  const part = JSON.stringify({
    type: "tool",
    name: "shell",
    state: { status: "completed", input: { command: "pnpm b" }, metadata: { exit: 0 } },
  });
  const code = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(db)});
    db.exec("create table session_v2(id text primary key, directory text, version text, title text, time_updated integer)");
    db.exec("create table session_message(id text primary key, session_id text, type text, seq integer, data text)");
    db.exec("create table session_part(message_id text, session_id text, ordinal integer, type text, call_id text, data text, primary key(message_id, ordinal))");
    db.prepare("insert into session_v2 values(?,?,?,?,?)").run("ses_both", "/home/dev/both", "9.9.9", "b", 100);
    db.prepare("insert into session_message values(?,?,?,?,?)").run("m1", "ses_both", "assistant", 1, ${JSON.stringify(messageData)});
    db.prepare("insert into session_part values(?,?,?,?,?,?)").run("m1", "ses_both", 0, "tool", "c1", ${JSON.stringify(part)});
    db.close();
  `;
  execFileSync(process.execPath, ["-e", code], { stdio: "pipe" });
  try {
    const out = runCli([db, "--format", "opencode", "--session", "ses_both"]);
    assert.equal(out.code, 2, "两种布局都有时不许猜，要退 2");
    assert.match(out.stderr, /两种布局都有/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode CLI：内联布局的 assistant content 里也有工具收据", () => {
  // 2.0.6 / 2.3.2 的会话：工具全在 content[] 里，part 表一行都没有。
  // 只读 part 表会丢掉 24% 的工具调用（本机 1834 / 7554）。
  const dir = mkdtempSync(join(tmpdir(), "oc-inline-"));
  const db = join(dir, "opencode.db");
  const inline = JSON.stringify({
    content: [
      {
        type: "tool",
        name: "shell",
        state: {
          status: "completed",
          input: { command: "pnpm test" },
          metadata: { status: "completed", exit: 0 },
        },
      },
      {
        type: "tool",
        name: "write",
        state: { status: "completed", input: { path: "/home/dev/inline/a.ts" } },
      },
      { type: "text", text: "改好了" },
    ],
  });
  const code = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(db)});
    db.exec("create table session_v2(id text primary key, directory text, version text, title text, time_updated integer)");
    db.exec("create table session_message(id text primary key, session_id text, type text, seq integer, data text)");
    db.prepare("insert into session_v2 values(?,?,?,?,?)").run("ses_inline", "/home/dev/inline", "2.0.6", "i", 100);
    db.prepare("insert into session_message values(?,?,?,?,?)").run("m1", "ses_inline", "assistant", 1, ${JSON.stringify(inline)});
    db.close();
  `;
  execFileSync(process.execPath, ["-e", code], { stdio: "pipe" });
  try {
    const out = runCli([db, "--format", "opencode", "--session", "ses_inline", "--json"]);
    assert.notEqual(out.code, 2, `内联布局要能审（stderr: ${out.stderr}）`);
    const result = JSON.parse(out.stdout) as {
      receipts: { paths: string[]; commands: Array<{ command: string; exitCode?: number }> };
    };
    assert.ok(
      result.receipts.commands.some((c) => c.command === "pnpm test" && c.exitCode === 0),
      "内联 content[] 里的 shell 要产命令收据",
    );
    assert.ok(
      result.receipts.paths.includes("/home/dev/inline/a.ts"),
      "内联 content[] 里的 write 要产路径收据",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 变异幸存点的补杀用例 ────────────────────────────────────────────
//
// 这些是 `pnpm mutate:audit` 首轮在 `normalize-opencode.ts` 抓到的真幸存点，
// 不是等价变异 —— 它们各自对应一个可达输入，只是原先没有用例喂进去。

test("opencode：空串的 directory 不产 cwd（str 只认非空字符串）", () => {
  // `str("")` 必须返回 undefined；返回 "" 会让 meta 事件带一个空 cwd，
  // 后续相对路径会被拼成 `/x` 这种莫名其妙的位置。
  const result = normalizeOpencode([
    SESSION("v2", ""),
    MESSAGE("m1", "assistant", 1, { text: "x" }),
  ]);
  const meta = result.events.find((e) => e.kind === "meta") as { cwd?: string } | undefined;
  assert.equal(meta, undefined, "空串目录不该产 meta");
});

test("opencode：shell 没有 command 时不产事件（不能拿 undefined 去 trim）", () => {
  // `command === undefined || command.trim() === ""` 的 `||` 换 `&&` 会在
  // `command === undefined` 时去求 `command.trim()` —— 直接 TypeError。
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1),
    PART({
      type: "tool",
      name: "shell",
      state: { status: "completed", input: {}, metadata: { exit: 0 } },
    }),
  ];
  assert.doesNotThrow(() => normalizeOpencode(lines));
  assert.equal(tools(normalizeOpencode(lines).events).length, 0, "没有命令就没有 bash 收据");
});

test("opencode：seq 不是数字时当 0，排序不炸", () => {
  // `typeof data.seq === "number" && Number.isFinite(...)` 三条变异都会让字符串 seq
  // 漏进来：`"10" - 2` 是 8（正数 ⇒ 顺序反过来），`0 -> 1` 把默认值改成 1。
  // 正文走 **message 行**（不是 part 行）才碰得到这段。
  const lines = [
    SESSION("v2"),
    MESSAGE("msg_a", "assistant", "10" as unknown as number, { text: "A" }),
    MESSAGE("msg_b", "assistant", 2, { text: "B" }),
  ];
  const result = normalizeOpencode(lines);
  assert.equal(result.report, "B", "非数字 seq 当 0，B(2) 排在 A(0) 之后");
});

test("opencode：seq 为 0 与 1 时按数字大小排序（不把默认值改成 1）", () => {
  // `: 0` 的 `0 -> 1` 只在「有 seq=0 与 seq=1 并存」时暴露：都当 1 的话顺序由
  // 插入序决定，而插入序与 seq 序可以相反。
  const lines = [
    SESSION("v2"),
    MESSAGE("m_zero", "assistant", 0, { text: "零号" }),
    MESSAGE("m_one", "assistant", 1, { text: "一号" }),
  ];
  assert.equal(normalizeOpencode(lines).report, "一号", "seq 1 在 seq 0 之后");
});

test("opencode：同一 message 的多个 part 只产一条 message 事件", () => {
  // `index >= 0` 的 `>=` 换 `>` 时，ordered[0] 会被重复 push，
  // 结果正文虽然一样（merged 拼好的），但事件流里会冒出两条一模一样的 message。
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1),
    PART({ type: "text", text: "第一段", messageId: "m1", seq: 1 }),
    PART({ type: "text", text: "第二段", messageId: "m1", seq: 1 }),
  ];
  const messages = normalizeOpencode(lines).events.filter(
    (e): e is Extract<SessionEvent, { kind: "message" }> => e.kind === "message",
  );
  assert.equal(messages.length, 1, "同一个 message 只能产一条事件");
  assert.equal(messages[0]?.text, "第一段\n第二段");
});

test("opencode：三个 assistant 时报告按 seq 取最后一条", () => {
  // `a.seq - b.seq` 的 `-` 换 `+` 在两个元素时等价（稳定排序），三个元素才暴露。
  const lines = [
    SESSION("v2"),
    MESSAGE("m_a", "assistant", 1),
    MESSAGE("m_b", "assistant", 5),
    MESSAGE("m_c", "assistant", 3),
    PART({ type: "text", text: "A", messageId: "m_a", seq: 1 }),
    PART({ type: "text", text: "B", messageId: "m_b", seq: 5 }),
    PART({ type: "text", text: "C", messageId: "m_c", seq: 3 }),
  ];
  assert.equal(normalizeOpencode(lines).report, "B", "seq 5 是最大的");
});

// ── review 轮抓到的两条（F1 / F3）──────────────────────────────────────

test("opencode CLI：--list 的时间列是人类可读时间，不是原始毫秒数", () => {
  // 候选表是给人挑会话用的：`1796038751743` 看不出先后与远近。
  const fx = makeV2Db();
  try {
    const out = runCli([fx.db, "--format", "opencode", "--list"]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, "--list 要输出 YYYY-MM-DD HH:mm");
    assert.doesNotMatch(out.stdout, /\b1796\d{9}\b/, "别把毫秒时间戳原样打出来");
  } finally {
    fx.cleanup();
  }
});

test("opencode CLI：不是 SQLite 的文件给中文提示，不是 SQLite 原文", () => {
  // 同一份代码里其它错误（读不到 / 不是 opencode 的库 / 会话不存在）都是中文，
  // 只有这里会把 `file is not a database` 直接甩给用户。
  const dir = mkdtempSync(join(tmpdir(), "oc-notdb-"));
  const file = join(dir, "not-a-db.txt");
  writeFileSync(file, "hello\n", "utf8");
  try {
    const out = runCli([file, "--format", "opencode", "--session", "x"]);
    assert.equal(out.code, 2);
    assert.match(out.stderr, /读不了 .*（不是 SQLite 库）/, "要给中文提示");
    assert.doesNotMatch(out.stderr, /file is not a database/, "不要把 SQLite 原文甩出去");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 真机样本（F2）：钉住上游真实形态 ────────────────────────────────────
//
// 合成库测的是「我以为上游长什么样」，这两份是 `scripts/opencode-export.ts`
// 从真机导出的脱敏样本，钉的是「上游**实际**长什么样」。
// 上游改 schema 时，合成样本会跟着一起失效而测试照样绿 —— 这条锚不会。

const REAL_INLINE = new URL("./fixtures/session-audit/opencode-inline.jsonl", import.meta.url);
const REAL_PART = new URL("./fixtures/session-audit/opencode-part.jsonl", import.meta.url);

function realLines(url: URL): string[] {
  return readFileSync(url, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
}

test("opencode 真机样本：part 表布局（2.4.x）能抽出命令与路径收据", () => {
  const lines = realLines(REAL_PART);
  const result = normalizeOpencode(lines);
  assert.ok(lines.length > 50, "样本要有一份会话的量");
  assert.equal(result.malformed, 0, "真机样本不该有坏行");
  const bash = tools(result.events).filter((e) => e.name === "bash");
  assert.ok(bash.length > 0, "part 表布局要抽出命令收据");
  assert.ok(
    bash.some((e) => typeof e.exitCode === "number"),
    "至少有一条带数字退出码（退出码在 state.metadata.exit）",
  );
  assert.ok(result.report !== null && result.report !== "", "报告非空");
});

test("opencode 真机样本：内联布局（2.0.6）也能抽出工具收据", () => {
  // 这份的正文与工具都在 session_message.data.content[] 里，源库里 session_part 是空的。
  // 只读 part 表会把它判成「零事件」。
  const lines = realLines(REAL_INLINE);
  const result = normalizeOpencode(lines);
  assert.equal(result.malformed, 0);
  assert.ok(
    tools(result.events).length > 0,
    "内联布局要抽出工具收据（这是只读 part 表会丢掉的那部分）",
  );
  assert.ok(result.report !== null && result.report !== "");
});

test("opencode 真机样本：session 行带 family 与 directory", () => {
  for (const url of [REAL_INLINE, REAL_PART]) {
    const first = JSON.parse(realLines(url)[0]!) as {
      table: string;
      data: { family?: string; directory?: string; version?: string };
    };
    assert.equal(first.table, "session", "第一行必须是 session");
    assert.match(first.data.family ?? "", /^(v1|v2)$/, "family 决定归一化层取哪套键名");
    assert.ok((first.data.directory ?? "").length > 0, "directory 是 cwd 的来源");
  }
});

test("opencode 导出器：导出的样本能被归一化器吃出报告（slim 别把 text 丢掉）", () => {
  // 这条是给导出器自己的：真机样本抓到过一次真 bug —— slim 的字段白名单漏了
  // `data.text`，导出的 part 行看着结构完整，但报告恒为 null（正文全丢）。
  // 一份样本能不能用，只有「拿它跑一遍归一化」才知道。
  const fx = makeV2Db();
  const out = join(fx.dir, "exported.jsonl");
  try {
    execFileSync(
      process.execPath,
      ["--experimental-strip-types", EXPORTER, fx.db, "--session", "ses_one", "--out", out],
      { stdio: "pipe" },
    );
    const lines = readFileSync(out, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
    assert.ok(lines.length > 3, "导出要有一份会话的量");
    const result = normalizeOpencode(lines);
    assert.equal(result.malformed, 0, "导出的每行都得能被解析");
    assert.ok(result.report !== null, "导出的样本必须还能抽出报告（slim 丢掉 text 就会是 null）");
    assert.ok(tools(result.events).length > 0, "导出的样本必须还带工具收据");
  } finally {
    fx.cleanup();
  }
});

test("opencode：agent 开过口之后的第一条 user 消息不算转向", () => {
  // 续跑/恢复的会话里 assistant 先落，随后那条 user 是任务本身，不是转向。
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "assistant", 1, { content: [] }),
    PART({ type: "text", text: "我在。", messageId: "m1", seq: 1 }),
    MESSAGE("m2", "user", 2, { text: "跑一下测试" }),
  ];
  const result = normalizeOpencode(lines);
  const users = result.events.filter(
    (e): e is Extract<SessionEvent, { kind: "message" }> =>
      e.kind === "message" && e.role === "user",
  );
  assert.equal(users.length, 1);
  assert.equal(users[0]!.steer, undefined, "首条 user 消息不是转向");
});

test("opencode：转向在报告之后 ⇒ unverified + notes", () => {
  // 转向识别：agent 开过口之后的 user 消息才算转向（第一条 user 是任务）。
  const lines = [
    SESSION("v2"),
    MESSAGE("m1", "user", 1, { text: "跑一下测试" }),
    MESSAGE("m2", "assistant", 2, { content: [] }),
    PART({ type: "text", text: "`pnpm test` 跑通了。", messageId: "m2", seq: 2 }),
    MESSAGE("m3", "user", 3, { text: "等一下，先别写报告" }),
  ];
  const result = normalizeOpencode(lines);
  const msgs = result.events.filter((e) => e.kind === "message");
  const reportAt = msgs.findIndex((e) => e.kind === "message" && e.role === "assistant");
  const steerAt = msgs.findIndex(
    (e) => e.kind === "message" && e.role === "user" && e.steer === true,
  );
  assert.ok(steerAt > reportAt, "转向必须排在报告之后");
  const verdict = audit(result.events, result.report);
  assert.equal(verdict.deliverable, "unverified");
  assert.ok(verdict.notes.includes("report predates last steer"));
});

// ── 归一化：role 查表（v1 的 part 行不带 role） ───────────────────────────

test("opencode：v1 的 part 行没有 role ⇒ 查 message 行记的表（用户那条是 user）", () => {
  const lines = [
    SESSION("v1"),
    MESSAGE("m1", "user", 1, {}),
    MESSAGE("m2", "assistant", 2, {}),
    PART({ type: "text", text: "改一下 http 请求", messageId: "m1", seq: 1 }),
    PART({ type: "text", text: "已修复。", messageId: "m2", seq: 2 }),
  ];
  const result = normalizeOpencode(lines);
  const msgs = result.events.filter(
    (e): e is Extract<SessionEvent, { kind: "message" }> => e.kind === "message",
  );
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]?.role, "user", "用户那条是 user（不是默认的 assistant）");
  assert.equal(msgs[1]?.role, "assistant");
  assert.equal(result.report, "已修复。", "报告取 assistant 那句");
});

test("opencode：part 行的 messageId 查不到 ⇒ 默认 assistant（不当成用户的话）", () => {
  const lines = [
    SESSION("v1"),
    MESSAGE("m1", "user", 1, {}),
    PART({ type: "text", text: "用户的话", messageId: "m1", seq: 1 }),
    PART({ type: "text", text: "查不到来源的话", messageId: "m-unknown", seq: 2 }),
  ];
  const result = normalizeOpencode(lines);
  const msgs = result.events.filter(
    (e): e is Extract<SessionEvent, { kind: "message" }> => e.kind === "message",
  );
  const unknown = msgs.find((m) => m.text === "查不到来源的话");
  assert.equal(unknown?.role, "assistant", "查不到来源 ⇒ 默认 assistant（报告不取用户的话）");
});

test("opencode：用户最后发言不改变报告（报告只取 assistant 那句）", () => {
  const lines = [
    SESSION("v1"),
    MESSAGE("m1", "user", 1, {}),
    MESSAGE("m2", "assistant", 2, {}),
    MESSAGE("m3", "user", 3, {}),
    PART({ type: "text", text: "干活", messageId: "m1", seq: 1 }),
    PART({ type: "text", text: "干完了", messageId: "m2", seq: 2 }),
    PART({ type: "text", text: "继续", messageId: "m3", seq: 3 }),
  ];
  const result = normalizeOpencode(lines);
  assert.equal(result.report, "干完了", "报告是最后一条 assistant，不是用户那句");
});
