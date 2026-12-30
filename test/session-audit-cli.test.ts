import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// CLI 层：退出码是给 CI 用的契约，必须稳定。
// 只测三条：可信退 0、对不上退 1、解析不了退 2。
// 等价变异（可达输入上等价，故不杀）：`src/bin/session-audit.ts:257` 的 `uncheckedPtc ?? 0` → `|| 0`——
// uncheckedPtc 只可能是 number | undefined，falsy 的 0 与 undefined 都落到 0，外延相等。
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { claudeSlug, discoverLatestSession } from "../src/bin/discover-session.ts";
import { displayWidth } from "../src/bin/verdict-card.ts";
import { makeV2Db } from "./helpers/opencode-db.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

function run(
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "src/bin/session-audit.ts", ...args],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...env },
      // 大输出用例（--json 截断）要越过 spawnSync 默认 1 MB 的 maxBuffer
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

function withFixture(lines: string[], fn: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "session-audit-cli-"));
  const path = join(dir, "s.jsonl");
  writeFileSync(path, lines.join("\n"), "utf8");
  try {
    fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const claude = (type: string, blocks: unknown[]): string =>
  JSON.stringify({ type, message: { content: blocks } });

test("CLI：verified ⇒ 退出 0", () => {
  const lines = [
    JSON.stringify({ type: "system", cwd: "/repo" }),
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/src/a.ts" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    claude("assistant", [{ type: "text", text: "改了 `src/a.ts`。" }]),
  ];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "claude", "--json"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /"deliverable": "verified"/);
  });
});

test("CLI：unverified ⇒ 退出 1", () => {
  const lines = [claude("assistant", [{ type: "text", text: "改了 `src/b.ts`。" }])];
  withFixture(lines, (path) => {
    assert.equal(run([path, "--format", "claude"]).status, 1);
  });
});

test("CLI：解析不了 ⇒ 退出 2（一条事件都没认出来）", () => {
  withFixture(["not json", "still not json"], (path) => {
    assert.equal(run([path, "--format", "claude"]).status, 2);
  });
});

test("CLI：`--format` 不认识 ⇒ 退出 2", () => {
  withFixture(["{}"], (path) => {
    assert.equal(run([path, "--format", "nope"]).status, 2);
  });
});

test("CLI：`--format pi` 能读 pi 的事件流", () => {
  const lines = [
    JSON.stringify({
      type: "tool_execution_start",
      toolName: "bash",
      toolCallId: "2",
      args: { command: "pnpm test" },
    }),
    // 真机 pi 的 bash 恒带真实退出码：没码的流不给码（不编造），
    // 那样判词不会顶格 verified——这里给的是真机形状。
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "2",
      result: { structuredContent: { exit_code: 0 } },
      isError: false,
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "`pnpm test` 跑通了。" }] },
    }),
  ];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "pi", "--json"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /"deliverable": "verified"/);
  });
});

test("CLI：`--strict` 把 unclaimed 也当对不上", () => {
  const lines = [claude("assistant", [{ type: "text", text: "看完了，没有改动。" }])];
  withFixture(lines, (path) => {
    assert.equal(run([path, "--format", "claude"]).status, 0, "默认不罚只读分析");
    assert.equal(run([path, "--format", "claude", "--strict"]).status, 1, "--strict 下算不可信");
  });
});

test("CLI：`--max` 能放宽收据上限（长会话默认只留 20 条）", () => {
  const J = JSON.stringify;
  const lines = [
    J({
      type: "item.completed",
      item: { type: "command_execution", command: "pnpm test", exit_code: 0 },
    }),
    J({
      type: "item.completed",
      item: { type: "command_execution", command: "pnpm lint", exit_code: 0 },
    }),
  ];
  withFixture(lines, (path) => {
    const tight = run([path, "--format", "codex", "--max", "1", "--json"]);
    assert.match(tight.stdout, /"truncated": true/);
    const loose = run([path, "--format", "codex", "--max", "50", "--json"]);
    assert.match(loose.stdout, /"truncated": false/);
  });
});

test("CLI：`--max` 非正整数 ⇒ 退出 2", () => {
  withFixture(["{}"], (path) => {
    assert.equal(run([path, "--format", "codex", "--max", "0"]).status, 2);
  });
});

test("CLI：零自述 + 路径收据 ⇒ 退 1（默认就红，不靠 --strict）", () => {
  const J = JSON.stringify;
  const lines = [
    J({
      type: "item.completed",
      item: { type: "file_change", changes: { "/repo/a.ts": { type: "add" } } },
    }),
    J({ type: "item.completed", item: { type: "agent_message", text: "先看日志，再改代码。" } }),
  ];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "codex"]);
    assert.equal(result.status, 1, "动过手却没给可核对自述");
    assert.match(result.stdout, /unclaimed/);
  });
});

test("CLI：零自述 + 没有收据 ⇒ 退 0", () => {
  const J = JSON.stringify;
  const lines = [
    J({ type: "item.completed", item: { type: "agent_message", text: "先看日志，再改代码。" } }),
  ];
  withFixture(lines, (path) => {
    assert.equal(run([path, "--format", "codex"]).status, 0);
  });
});

test("CLI：--help 的退出码说明与实现一致", () => {
  const help = run(["--help"]);
  assert.match(help.stdout, /unclaimed 但动过手/);
  assert.match(help.stdout, /只有命令收据的只读会话也退 0/);
  assert.match(help.stdout, /收据被截断/);
  assert.match(help.stdout, /--strict 时任何 unclaimed/);
  assert.doesNotMatch(help.stdout, /--strict 时 unclaimed 算 1/);
  assert.match(help.stdout, /--all\s+判词卡列出全部自述与收据/);
});

// kimi：入参可以是 wire.jsonl，也可以是会话目录四层下面的那一条。
const kimiLines = (): string[] => [
  JSON.stringify({
    type: "context.append_loop_event",
    event: { type: "tool.call", toolCallId: "t1", name: "Write", args: { path: "src/a.ts" } },
  }),
  JSON.stringify({
    type: "context.append_loop_event",
    event: { type: "tool.result", toolCallId: "t1", result: { output: "ok" } },
  }),
  JSON.stringify({
    type: "context.append_loop_event",
    event: {
      type: "content.part",
      turnId: 0,
      step: 1,
      part: { type: "text", text: "改了 `src/a.ts`。" },
    },
  }),
];

function withKimiDir(build: (dir: string) => void, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "session-audit-kimi-"));
  try {
    build(dir);
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("CLI：`--format kimi` 能读 wire.jsonl", () => {
  withFixture(kimiLines(), (path) => {
    const result = run([path, "--format", "kimi", "--json"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /"deliverable": "verified"/);
  });
});

test("CLI：`--format kimi` 收会话目录，解析 agents/main/wire.jsonl", () => {
  withKimiDir(
    (dir) => {
      mkdirSync(join(dir, "agents", "main"), { recursive: true });
      writeFileSync(join(dir, "agents", "main", "wire.jsonl"), kimiLines().join("\n"), "utf8");
      // 子代理的 wire 不许被并进来
      mkdirSync(join(dir, "agents", "agent-0"), { recursive: true });
      writeFileSync(join(dir, "agents", "agent-0", "wire.jsonl"), "not json", "utf8");
    },
    (dir) => {
      const result = run([dir, "--format", "kimi", "--json"]);
      assert.equal(result.status, 0, "目录形式要能解析主代理那一条");
      assert.match(result.stdout, /"deliverable": "verified"/);
    },
  );
});

test("CLI：kimi 目录里没有 agents/main/wire.jsonl ⇒ 2", () => {
  withKimiDir(
    () => {},
    (dir) => {
      assert.equal(run([dir, "--format", "kimi"]).status, 2);
    },
  );
});

test("CLI：kimi 只有 append_message ⇒ 2 且点名原因", () => {
  const lines = [
    JSON.stringify({
      type: "context.append_message",
      message: { role: "assistant", content: [{ type: "text", text: "改了 `src/a.ts`。" }] },
    }),
  ];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "kimi"]);
    assert.equal(result.status, 2, "认不出事件不能装作判过");
    assert.match(result.stdout + result.stderr, /append_message/, "文案要说清为什么不支持");
  });
});

test("CLI：--json 走管道不被截断（128 KiB 之后还在）", () => {
  const lines: string[] = [];
  const tail = "x".repeat(200);
  // 4000 条收据 ≈ 900 KB：远超任何平台的管道缓冲，截断点落在哪里都一样
  for (let i = 0; i < 4000; i++) {
    lines.push(
      JSON.stringify({
        type: "context.append_loop_event",
        event: {
          type: "tool.call",
          toolCallId: `t${i}`,
          name: "Bash",
          args: { command: `pnpm run task-${i}-${tail}` },
        },
      }),
    );
    lines.push(
      JSON.stringify({
        type: "context.append_loop_event",
        event: { type: "tool.result", toolCallId: `t${i}`, result: { output: "ok" } },
      }),
    );
  }
  // 给一句没有任何自述的正文：不然判词是 absent（退 1），测不到截断
  lines.push(
    JSON.stringify({
      type: "context.append_loop_event",
      event: {
        type: "content.part",
        turnId: 0,
        step: 1,
        part: { type: "text", text: "先看日志，再改代码。" },
      },
    }),
  );
  withFixture(lines, (path) => {
    const result = run([path, "--format", "kimi", "--json"]);
    assert.equal(result.status, 0);
    assert.ok(result.stdout.length > 400_000, `管道里只有 ${result.stdout.length} 字节`);
    // 解析失败要落成断言失败，不能靠 JSON.parse 抛异常——那会被判「红在无关异常上」
    let parsed: { receipts: { commands: unknown[] } };
    try {
      parsed = JSON.parse(result.stdout) as { receipts: { commands: unknown[] } };
    } catch {
      assert.fail(`管道里的 JSON 不完整（${result.stdout.length} 字节），尾巴被 process.exit 丢了`);
    }
    assert.equal(parsed.receipts.commands.length, 4000, "一条都不能丢");
  });
});

// ── minimax CLI ────────────────────────────────────────────────────────────

const minimaxLines = (): string[] => [
  JSON.stringify({
    message_id: "u1",
    turn_id: "t1",
    message: { role: "user", content: "改 src/a.ts" },
  }),
  JSON.stringify({
    message_id: "a1",
    turn_id: "t1",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "我来改一下。" },
        { type: "toolCall", id: "tc1", name: "write", arguments: { path: "src/a.ts" } },
      ],
    },
  }),
  JSON.stringify({
    message_id: "r1",
    turn_id: "t1",
    message: {
      role: "toolResult",
      toolCallId: "tc1",
      toolName: "write",
      details: { status: "completed" },
      isError: false,
    },
  }),
  JSON.stringify({
    message_id: "a2",
    turn_id: "t1",
    message: { role: "assistant", content: "改完了 `src/a.ts`。" },
  }),
];

test("CLI：--format minimax 能读 messages.jsonl", () => {
  withFixture(minimaxLines(), (path) => {
    const result = run([path, "--format", "minimax", "--json"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /"deliverable": "verified"/);
  });
});

test("CLI：--format minimax 收会话目录，解析其中的 messages.jsonl", () => {
  // minimax 的会话目录：messages.jsonl 直接在目录根，不递归。
  const dir = mkdtempSync(join(tmpdir(), "session-audit-minimax-"));
  try {
    writeFileSync(join(dir, "messages.jsonl"), minimaxLines().join("\n"), "utf8");
    // 历史目录里也有同名文件——.history-mutation-* 子目录应当被忽略。
    mkdirSync(join(dir, ".history-mutation-1"), { recursive: true });
    writeFileSync(join(dir, ".history-mutation-1", "messages.jsonl"), "not json\n", "utf8");
    const result = run([dir, "--format", "minimax", "--json"]);
    assert.equal(result.status, 0, "只解析目录根 messages.jsonl");
    assert.match(result.stdout, /"deliverable": "verified"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI：--format minimax 读 claude 夹具 ⇒ 2", () => {
  const path = join(root, "test/fixtures/session-audit/claude-write.jsonl");
  const result = run([path, "--format", "minimax"]);
  assert.equal(result.status, 2);
});

// ── omp CLI ────────────────────────────────────────────────────────────────

const ompLines = (): string[] => [
  JSON.stringify({ type: "session", version: 3, cwd: "/home/dev/proj" }),
  JSON.stringify({
    type: "message",
    message: { role: "user", content: [{ type: "text", text: "改 src/a.ts" }] },
  }),
  JSON.stringify({
    type: "message",
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc1",
          name: "write",
          arguments: { path: "src/a.ts", content: "x" },
        },
      ],
    },
  }),
  JSON.stringify({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "tc1",
      toolName: "write",
      details: {},
      isError: false,
    },
  }),
  JSON.stringify({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "改完了 `src/a.ts`。" }] },
  }),
];

test("CLI：`--format omp` 能读 omp 会话文件（退 0 或 1，不是 2）", () => {
  withFixture(ompLines(), (path) => {
    const result = run([path, "--format", "omp", "--json"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /"deliverable": "verified"/);
  });
});

test("CLI：`--format omp` 收会话目录，解析同名兄弟 <dir>.jsonl", () => {
  // `~/.omp/agent/sessions/` 里两种形态并存：扁平 `<时间戳>_<uuid>.jsonl` 与目录
  // `<时间戳>_<uuid>/`。目录里的 local/ blobs/ changes.jsonl 不是正文。
  const base = mkdtempSync(join(tmpdir(), "session-audit-omp-"));
  try {
    const dir = join(base, "2026-01-01T00-00-00-000Z_00000000-0000-4000-8000-000000000000");
    mkdirSync(join(dir, "local"), { recursive: true });
    writeFileSync(`${dir}.jsonl`, ompLines().join("\n"), "utf8");
    writeFileSync(join(dir, "changes.jsonl"), "not json\n", "utf8");
    const result = run([dir, "--format", "omp", "--json"]);
    assert.equal(result.status, 0, "目录形式要能解析到同名 .jsonl");
    assert.match(result.stdout, /"deliverable": "verified"/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("CLI：`--format omp` 收带尾斜杠的目录也能解析到同名 .jsonl", () => {
  // tab 补全出来的目录是 `…/某个会话/`：直接拼会得到 `…/.jsonl`。
  const base = mkdtempSync(join(tmpdir(), "session-audit-omp-"));
  try {
    const dir = join(base, "2026-01-01T00-00-00-000Z_00000000-0000-4000-8000-000000000000");
    mkdirSync(dir);
    writeFileSync(`${dir}.jsonl`, ompLines().join("\n"), "utf8");
    const result = run([`${dir}/`, "--format", "omp", "--json"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /"deliverable": "verified"/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("CLI：`--format omp` 收目录但同名 .jsonl 不存在 ⇒ 2", () => {
  const base = mkdtempSync(join(tmpdir(), "session-audit-omp-"));
  try {
    const dir = join(base, "只有目录");
    mkdirSync(dir);
    assert.equal(run([dir, "--format", "omp"]).status, 2);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("CLI：`--format omp` 读 claude 夹具 ⇒ 2（一条事件都认不出来）", () => {
  const path = join(root, "test/fixtures/session-audit/claude-write.jsonl");
  assert.equal(run([path, "--format", "omp"]).status, 2);
});

test("CLI：omp 只有 custom / title 的会话 ⇒ 2（meta 不算事件）", () => {
  // 归一化器在只有 custom / title 的会话上仍会产一个带 cwd 的 meta。按 `events.length === 0`
  // 判会漏掉这条，于是走判词层得 `absent`（退 1）——「认不出来」被洗成「有个结论」。
  // 正确是退 2（无法解析）。这条规则对所有格式生效（claude / codex 也一样）。
  const lines = [
    JSON.stringify({ type: "session", version: 3, cwd: "/home/dev/proj" }),
    JSON.stringify({ type: "title", title: "某个会话" }),
    JSON.stringify({ type: "custom", customType: "tool_execution_start", data: {} }),
    JSON.stringify({ type: "model_usage", model: "test/model" }),
  ];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "omp"]);
    assert.equal(result.status, 2, "认不出事件不能装作判过");
    assert.match(
      result.stdout + result.stderr,
      /omp 只读 type:"message"/,
      "文案要说清为什么不支持",
    );
  });
});

test("CLI：omp 只有 model_change / thinking_level_change 的会话 ⇒ 2（提示要列出这两种 type）", () => {
  // 本机真有两份这样的会话（-develop-CD-candao-mp-4-CFB-DQ-wx 等）：内容只有
  // session + model_change + thinking_level_change。提示若只列 custom / model_usage / title，
  // 用户照着提示排查会找不到原因。
  const lines = [
    JSON.stringify({ type: "session", version: 3, cwd: "/home/dev/proj" }),
    JSON.stringify({ type: "model_change", model: "test/model", role: "default" }),
    JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
  ];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "omp"]);
    assert.equal(result.status, 2);
    const out = result.stdout + result.stderr;
    assert.match(out, /model_change/, "提示要列出 model_change");
    assert.match(out, /thinking_level_change/, "提示要列出 thinking_level_change");
  });
});

test("CLI：claude 只有 init 行的日志 ⇒ 2（meta 不算事件，退出码契约对所有格式一致）", () => {
  // 2026-11-30 起「零事件」忽略 meta，对所有格式生效。
  // claude 的归一化器只要拿到 cwd 就产一个 meta；旧行为是判词 absent（退 1）。
  const lines = [
    JSON.stringify({ type: "system", subtype: "init", cwd: "/home/dev/proj", session_id: "s" }),
  ];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "claude"]);
    assert.equal(result.status, 2, "认不出事件不能装作判过");
  });
});

test("CLI：omp 真夹具（write）走通端到端", () => {
  const path = join(root, "test/fixtures/session-audit/omp-write.jsonl");
  const result = run([path, "--format", "omp", "--json"]);
  assert.notEqual(result.status, 2);
  const parsed = JSON.parse(result.stdout) as {
    receipts: { commands: unknown[]; paths: unknown[] };
  };
  assert.equal(parsed.receipts.commands.length, 12);
  assert.equal(parsed.receipts.paths.length, 7);
});

// minimax 的 PTC 命令收据靠退出码；没有退出码证据的条数要能在 notes 里看见。
test("CLI：notes 里报出无可核对的退出码的 PTC 命令条数", () => {
  const lines = [
    JSON.stringify({
      message_id: "m1",
      turn_id: "t1",
      message: { role: "user", content: [{ type: "text", text: "跑一下" }] },
    }),
    JSON.stringify({
      message_id: "m2",
      turn_id: "t1",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "t1", name: "run_code", arguments: { description: "d" } },
        ],
      },
    }),
    JSON.stringify({
      message_id: "m3",
      turn_id: "t1",
      message: {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "run_code",
        details: {
          ptc: {
            child_calls: [
              {
                child_tool_call_id: "c1",
                tool_name: "bash",
                status: "completed",
                input: { command: "ls" },
              },
            ],
          },
        },
        content: [{ type: "text", text: "[Earlier tool output removed by context compaction]" }],
      },
    }),
  ];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "minimax", "--json"]);
    assert.match(result.stdout, /无可核对的退出码/, "不可核对的条数要写进 notes");
    assert.match(result.stdout, /1 条 PTC 命令无可核对的退出码/);
  });
});

// 未核对条数的 note 只在真的 > 0 时出现（两条新判定，防假绿）
test("CLI：非 minimax 格式没有 uncheckedPtc ⇒ 不报「无可核对」", () => {
  // claude 的 normalized 没有 uncheckedPtc 字段；若把 `?? 0` 写成 `?? 1`，这里会冒出「1 条 PTC 命令…」的假 note。
  const lines = [claude("assistant", [{ type: "text", text: "看完了，没有改动。" }])];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "claude", "--json"]);
    const parsed = JSON.parse(result.stdout) as { notes: string[] };
    assert.ok(
      !parsed.notes.some((n) => n.includes("无可核对")),
      "非 minimax 不该有 PTC 未核对 note",
    );
  });
});

test("CLI：PTC 全部拿到退出码（uncheckedPtc=0）⇒ 不报「无可核对」", () => {
  // child 带 per-child marker ⇒ 产收据、uncheckedPtc 保持 0；若把 `> 0` 写成 `>= 0`，0 也会推 note。
  const lines = [
    JSON.stringify({
      message_id: "m1",
      turn_id: "t1",
      message: { role: "user", content: [{ type: "text", text: "跑一下" }] },
    }),
    JSON.stringify({
      message_id: "m2",
      turn_id: "t1",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "t1", name: "run_code", arguments: { description: "d" } },
        ],
      },
    }),
    JSON.stringify({
      message_id: "m3",
      turn_id: "t1",
      message: {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "run_code",
        details: {
          ptc: {
            child_calls: [
              {
                child_tool_call_id: "c1",
                tool_name: "bash",
                status: "completed",
                input: { command: "ls" },
              },
            ],
          },
        },
        content: [{ type: "text", text: "PTC Bash child c1 completed with exit code 0." }],
      },
    }),
  ];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "minimax", "--json"]);
    const parsed = JSON.parse(result.stdout) as { notes: string[] };
    assert.ok(!parsed.notes.some((n) => n.includes("无可核对")), "全部拿到退出码时不该报未核对");
  });
});

test("CLI：孩子会话带 why 块 ⇒ 报 why 覆盖（问了几条、答了几条、未答第几条）", () => {
  const lines = [
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "干活\n<pi-dispatch-why>问一\n问二</pi-dispatch-why>" }],
      },
    }),
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: '结论\n```json\n{"summary":"结论","why":"答一","assessment":"有一条限制"}\n```',
          },
        ],
      },
    }),
  ];
  withFixture(lines, (path) => {
    const result = run([path, "--format", "pi-session"]);
    assert.match(result.stdout, /why 覆盖：2 问，答了 1 问（未答第 2 条）/);
  });
});

test("CLI：终端卡是加出来的——--card 画卡且退出码不变，--plain 与管道默认输出逐字节相同", () => {
  const lines = [claude("assistant", [{ type: "text", text: "改了 `src/b.ts`。" }])];
  withFixture(lines, (path) => {
    const piped = run([path, "--format", "claude"]);
    assert.equal(piped.status, 1);
    assert.match(piped.stdout, /^判词 unverified/);
    const plain = run([path, "--format", "claude", "--plain"]);
    assert.equal(plain.status, 1);
    assert.equal(plain.stdout, piped.stdout, "管道默认与 --plain 必须是同一份旧格式");
    const card = run([path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(card.status, 1, "--card 不改变退出码");
    assert.match(card.stdout, /╭─+╮/);
    assert.match(card.stdout, /判词 UNVERIFIED/);
    assert.match(card.stdout, /对不上/);
    assert.match(card.stdout, /✗ 改了 src\/b\.ts\s+收据里没有这次写入/);
    assert.equal(card.stdout.includes("\u001b["), false);
  });
});

test("CLI：verified 的卡保持退出 0；--card --color 带 ANSI；互斥旗标退 2", () => {
  const lines = [
    JSON.stringify({ type: "system", cwd: "/repo" }),
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/src/a.ts" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    claude("assistant", [{ type: "text", text: "改了 `src/a.ts`。" }]),
  ];
  withFixture(lines, (path) => {
    const card = run([path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(card.status, 0);
    assert.match(card.stdout, /判词 VERIFIED/);
    const colored = run([path, "--format", "claude", "--card", "--color"]);
    assert.equal(colored.stdout.includes("\u001b[38;5;41m"), true);
    assert.equal(run([path, "--format", "claude", "--card", "--plain"]).status, 2);
    assert.equal(run([path, "--format", "claude", "--color", "--no-color"]).status, 2);
  });
});
test("CLI：判词卡支持 --width 与 --theme light；非法值退 2", () => {
  const lines = [
    claude("assistant", [
      { type: "text", text: "改了 `src/long-directory-name/another-segment/module-file.ts`。" },
    ]),
  ];
  withFixture(lines, (path) => {
    const narrow = run([path, "--format", "claude", "--card", "--no-color", "--width", "48"]);
    assert.equal(narrow.status, 1);
    assert.match(narrow.stdout, /判词 UNVERIFIED/);
    for (const row of narrow.stdout.trimEnd().split("\n")) {
      assert.ok(displayWidth(row) <= 48, `--width 48 溢出（${displayWidth(row)} 列）：${row}`);
    }
    const wide = run([path, "--format", "claude", "--card", "--no-color", "--width", "100"]);
    assert.notEqual(wide.stdout, narrow.stdout);
    const light = run([path, "--format", "claude", "--card", "--color", "--theme", "light"]);
    assert.equal(light.status, 1);
    assert.equal(light.stdout.includes("\u001b[38;5;160m"), true);
    assert.equal(light.stdout.includes("\u001b[38;5;167m"), false);
    assert.equal(run([path, "--format", "claude", "--card", "--width", "20"]).status, 2);
    assert.equal(run([path, "--format", "claude", "--card", "--width", "abc"]).status, 2);
    assert.equal(run([path, "--format", "claude", "--card", "--theme", "sepia"]).status, 2);
  });
});
test("CLI：判词卡把跑挂的命令说成 exit 1，没跑过的仍说没有这条命令", () => {
  const failed = [
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claude("user", [
      { type: "tool_result", tool_use_id: "t1", content: "Exit code 1\n3 failed", is_error: true },
    ]),
    claude("assistant", [{ type: "text", text: "跑了 `pnpm test`，全部通过。" }]),
  ];
  withFixture(failed, (path) => {
    const card = run([path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(card.status, 1);
    assert.match(card.stdout, /✗ 跑了 pnpm test（声称跑通）\s+收据里它 exit 1/);
    assert.doesNotMatch(card.stdout, /收据里没有这条命令/);
    assert.match(card.stdout, /· 运行 pnpm test（exit 1）/);
    assert.match(card.stdout, /备注：收据未证实命令跑通/);
    assert.doesNotMatch(card.stdout, /声称跑通但没有可核对的退出码/);
    const narrow = run([path, "--format", "claude", "--card", "--no-color", "--width", "48"]);
    assert.match(narrow.stdout, /✗ 跑了 pnpm test（声称跑通）/);
    assert.match(narrow.stdout, /收据里它 exit 1/);
    for (const row of narrow.stdout.trimEnd().split("\n"))
      assert.ok(displayWidth(row) <= 48, `48 列溢出（${displayWidth(row)} 列）：${row}`);
    const json = run([path, "--format", "claude", "--json"]);
    assert.match(json.stdout, /声称跑通但没有可核对的退出码/, "旧 JSON note 保持原样");
  });
  const missing = [
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm lint" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    claude("assistant", [{ type: "text", text: "跑了 `pnpm test`，全部通过。" }]),
  ];
  withFixture(missing, (path) => {
    const card = run([path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(card.status, 1);
    assert.match(card.stdout, /✗ 跑了 pnpm test（声称跑通）\s+收据里没有这条命令/);
  });
});
test("CLI：判词卡按收据核对命令自述——缺收据退 1 点名，配上 exit 0 收据退 0 盖章", () => {
  const report = [claude("assistant", [{ type: "text", text: "跑了 `pnpm test`，全部通过。" }])];
  withFixture(report, (path) => {
    const missing = run([path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /✗ 跑了 pnpm test（声称跑通）/);
    assert.match(missing.stdout, /判词 UNVERIFIED/);
    const json = run([path, "--format", "claude", "--json"]);
    assert.equal(json.status, 1);
    assert.doesNotMatch(json.stdout, /claimMatches/, "内部逐条勾叉不进旧版 --json");
  });
  const control = [
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    ...report,
  ];
  withFixture(control, (path) => {
    const ok = run([path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /✓ 跑了 pnpm test（声称跑通）/);
    assert.match(ok.stdout, /判词 VERIFIED/);
    assert.doesNotMatch(ok.stdout, /✗/);
  });
});
test("CLI：判词卡把复合收据里跑过的命令说成结果不可单独核对，不喊没有这条命令", () => {
  const lines = [
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test || true" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    claude("assistant", [{ type: "text", text: "`pnpm test` 全部通过。" }]),
  ];
  withFixture(lines, (path) => {
    const card = run([path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(card.status, 1);
    assert.match(card.stdout, /判词 UNVERIFIED/);
    assert.match(card.stdout, /· 运行 pnpm test \|\| true（exit 0）/);
    assert.match(card.stdout, /✗ 跑了 pnpm test（声称跑通）\s+无法单独核对这条命令的结果/);
    assert.doesNotMatch(card.stdout, /收据里没有这条命令/);
  });
});
test("CLI：坏参数先点名出错的选项，再给一条示例与 --help", () => {
  const bad = run(["--widht", "64"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^session-audit: 不认识的选项：--widht/m);
  assert.match(bad.stderr, /示例：session-audit \.\/session\.jsonl --format claude/);
  assert.match(bad.stderr, /--help/);
  assert.doesNotMatch(bad.stderr, /^用法：/m);
  const noFormat = run(["./nonexistent-auto-file.jsonl"]);
  assert.equal(noFormat.status, 2);
  assert.match(noFormat.stderr, /auto 已尝试|读不了/);
  const badFormat = run(["./session.jsonl", "--format", "nope"]);
  assert.equal(badFormat.status, 2);
  assert.match(badFormat.stderr, /^session-audit: --format 只认 .*：nope/m);
  assert.match(badFormat.stderr, /--help/);
});
test("CLI：--card --max 1 仍标出收据被截断", () => {
  const lines = [
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    claude("assistant", [
      { type: "tool_use", id: "t2", name: "Bash", input: { command: "pnpm lint" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t2", content: "ok" }]),
    claude("assistant", [{ type: "text", text: "跑了 `pnpm lint`，全部通过。" }]),
  ];
  withFixture(lines, (path) => {
    const json = run([path, "--format", "claude", "--json", "--max", "1"]);
    assert.match(json.stdout, /"truncated": true/);
    const card = run([path, "--format", "claude", "--card", "--no-color", "--max", "1"]);
    assert.match(card.stdout, /收据被截断/);
  });
});

test("CLI：--card --max 1 截断时，对不上的命令说留存里没有而不是从未存在", () => {
  const lines = [
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    claude("assistant", [
      { type: "tool_use", id: "t2", name: "Bash", input: { command: "pnpm lint" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t2", content: "ok" }]),
    claude("assistant", [{ type: "text", text: "跑了 `pnpm test`，全部通过。" }]),
  ];
  withFixture(lines, (path) => {
    const card = run([path, "--format", "claude", "--card", "--no-color", "--max", "1"]);
    assert.equal(card.status, 1);
    assert.match(card.stdout, /✗ 跑了 pnpm test（声称跑通）\s+留存收据里没有这条命令/);
    assert.doesNotMatch(card.stdout, /(^|\s)收据里没有这条命令/m);
    assert.match(card.stdout, /收据被截断/);
  });
});

test("CLI：判词卡把日志里的换行与控制字节转成可见转义", () => {
  const hostile = "pnpm test\necho fake\u001b[31m\u0007";
  const lines = [
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: hostile } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    claude("assistant", [{ type: "text", text: "跑了 `pnpm test`，全部通过。\u001b[2J" }]),
  ];
  withFixture(lines, (path) => {
    const card = run([path, "--format", "claude", "--card", "--no-color"]);
    assert.ok(card.status === 0 || card.status === 1);
    const hasControl = [...card.stdout].some((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return (cp < 0x20 && cp !== 0x0a) || (cp >= 0x7f && cp <= 0x9f);
    });
    assert.equal(hasControl, false, "卡里不该有日志带出的控制字节");
    assert.match(card.stdout, /运行 pnpm test\\necho fake\\x1b\[31m\\x07/);
    assert.equal(
      card.stdout.split("\n").some((row) => row.startsWith("echo fake")),
      false,
      "多行收据不能在卡上新起一条无标签行",
    );
  });
});

test("CLI：失败的 Claude 编辑不算写盘收据，用户自述改过也判 unverified", () => {
  const lines = [
    JSON.stringify({ type: "system", cwd: "/repo" }),
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/src/a.ts" } },
    ]),
    claude("user", [
      {
        type: "tool_result",
        tool_use_id: "t1",
        content: "Error: old_string not found",
        is_error: true,
      },
    ]),
    claude("assistant", [{ type: "text", text: "改了 `src/a.ts`。" }]),
  ];
  withFixture(lines, (path) => {
    const card = run([path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(card.status, 1);
    assert.match(card.stdout, /判词 UNVERIFIED/);
    assert.match(card.stdout, /✗ 改了 src\/a\.ts\s+收据里没有这次写入/);
    assert.doesNotMatch(card.stdout, /写入 src\/a\.ts/);
  });
});

test("CLI：--all 让判词卡展开全部自述，同名命令一成一败也各有勾叉", () => {
  const paths = Array.from({ length: 9 }, (_, i) => `src/m${i + 1}.ts`);
  const report = `改了 ${paths.map((p) => `\`${p}\``).join("、")}，\`pnpm test\` 失败。\`pnpm test\` 通过。`;
  const lines = [
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    claude("assistant", [{ type: "text", text: report }]),
  ];
  withFixture(lines, (path) => {
    const normal = run([path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(normal.status, 1);
    assert.match(normal.stdout, /还有 \d+ 条自述（--all 看全）/);
    assert.doesNotMatch(normal.stdout, /（--json 看全）/);
    const full = run([path, "--format", "claude", "--card", "--no-color", "--all"]);
    assert.equal(full.status, normal.status);
    assert.doesNotMatch(full.stdout, /还有 \d+ 条自述/);
    assert.match(full.stdout, /✗ 跑了 pnpm test（声称跑挂）\s+收据里它 exit 0/);
    assert.match(full.stdout, /✓ 跑了 pnpm test（声称跑通）/);
  });
});

test("CLI：--all 完整折行显示长命令与收据，不把中段不同过滤条件截成同一条", () => {
  const alpha = "pnpm test --filter @acme/alpha-package-aaaa --reporter=json";
  const beta = "pnpm test --filter @acme/beta-package-bbbb --reporter=json";
  const report = `\`${alpha}\` 和 \`${beta}\` 全部通过。`;
  const lines = [
    claude("assistant", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: alpha } }]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    claude("assistant", [{ type: "tool_use", id: "t2", name: "Bash", input: { command: beta } }]),
    claude("user", [{ type: "tool_result", tool_use_id: "t2", content: "ok" }]),
    claude("assistant", [{ type: "text", text: report }]),
  ];
  withFixture(lines, (path) => {
    const compact = run([path, "--format", "claude", "--card", "--no-color", "--width", "48"]);
    assert.equal(compact.status, 0);
    assert.equal(compact.stdout.replaceAll(/\s+/g, "").includes("alpha-package-aaaa"), false);
    const full = run([
      path,
      "--format",
      "claude",
      "--card",
      "--no-color",
      "--width",
      "48",
      "--all",
    ]);
    assert.equal(full.status, 0);
    const flat = full.stdout.replaceAll(/\s+/g, "");
    assert.ok(flat.includes("pnpmtest--filter@acme/alpha-package-aaaa--reporter=json"));
    assert.ok(flat.includes("pnpmtest--filter@acme/beta-package-bbbb--reporter=json"));
    for (const row of full.stdout.split("\n"))
      assert.ok(displayWidth(row) <= 48, `--all 48 列溢出（${displayWidth(row)}）：${row}`);
  });
});

test("CLI：--max 1 截断后仍在留存的复合收据，说结果不可单独核对，不说没有", () => {
  const lines = [
    claude("assistant", [
      { type: "tool_use", id: "t0", name: "Bash", input: { command: "pnpm lint" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t0", content: "ok" }]),
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test || true" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    claude("assistant", [{ type: "text", text: "`pnpm test` 全部通过。" }]),
  ];
  withFixture(lines, (path) => {
    const card = run([path, "--format", "claude", "--card", "--no-color", "--max", "1"]);
    assert.equal(card.status, 1);
    assert.match(card.stdout, /· 运行 pnpm test \|\| true（exit 0）/);
    assert.match(card.stdout, /✗ 跑了 pnpm test（声称跑通）\s+无法单独核对这条命令的结果/);
    assert.doesNotMatch(card.stdout, /留存收据里没有这条命令/);
  });
});

test("CLI 无文件：--format pi 退 2 并提示 pi-session", () => {
  const home = mkdtempSync(join(tmpdir(), "session-audit-home-"));
  try {
    const result = run(["--format", "pi"], { HOME: home });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--format pi[\s\S]*pi-session/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI 无文件：找不到候选时退 2 并打印搜索根目录", () => {
  const home = mkdtempSync(join(tmpdir(), "session-audit-home-"));
  try {
    const result = run(["--format", "codex"], { HOME: home });
    assert.equal(result.status, 2);
    assert.match(
      result.stderr,
      new RegExp(join(home, ".codex", "sessions").replaceAll("/", "\\/")),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI 无文件：判词输出与 --json 都带来源路径", () => {
  const home = mkdtempSync(join(tmpdir(), "session-audit-home-"));
  const path = join(home, ".codex", "sessions", "2026", "s.jsonl");
  const lines = [
    JSON.stringify({ type: "session_meta", payload: { cwd: "/repo" } }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "file_change", changes: [{ path: "/repo/src/a.ts" }] },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "改了 `src/a.ts`。" },
    }),
  ];
  try {
    mkdirSync(join(home, ".codex", "sessions", "2026"), { recursive: true });
    writeFileSync(path, lines.join("\n"), "utf8");
    const plain = run(["--format", "codex", "--plain"], { HOME: home });
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, new RegExp(`判词 verified[\\s\\S]*来源 [^\\n]*s\\.jsonl`));
    const json = run(["--format", "codex", "--json"], { HOME: home });
    const parsed = JSON.parse(json.stdout) as { deliverable: string; notes: string[] };
    assert.match(parsed.notes.join("\n"), new RegExp("来源 .*s\\.jsonl"));
    assert.equal(parsed.deliverable, "verified");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI 显式文件：不追加自动来源 note", () => {
  const home = mkdtempSync(join(tmpdir(), "session-audit-home-"));
  const path = join(home, ".codex", "sessions", "s.jsonl");
  const lines = [
    JSON.stringify({
      type: "item.completed",
      item: { type: "file_change", changes: [{ path: "/repo/src/a.ts" }] },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "改了 `src/a.ts`。" },
    }),
  ];
  try {
    mkdirSync(join(home, ".codex", "sessions"), { recursive: true });
    writeFileSync(path, lines.join("\n"), "utf8");
    const plain = run([path, "--format", "codex", "--plain"], { HOME: home });
    assert.equal(plain.stdout.includes("来源"), false);
    const json = run([path, "--format", "codex", "--json"], { HOME: home });
    const parsed = JSON.parse(json.stdout) as { notes: string[] };
    assert.equal(parsed.notes.join("\n").includes("来源"), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI 无文件：pi-session 缺少 dispatch:turn 提示可见", () => {
  const home = mkdtempSync(join(tmpdir(), "session-audit-home-"));
  const bucket = claudeSlug(process.cwd());
  const path = join(home, ".pi", "agent", "sessions", bucket, "s.jsonl");
  try {
    mkdirSync(join(home, ".pi", "agent", "sessions", bucket), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "读完了。" }] },
      }),
      "utf8",
    );
    const result = run(["--format", "pi-session", "--json"], { HOME: home });
    const parsed = JSON.parse(result.stdout) as { deliverable: string; notes: string[] };
    assert.ok(parsed.notes.some((note) => note.includes("dispatch:turn")));
    assert.notEqual(parsed.deliverable, "verified");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI 无文件：opencode 默认库配 session latest 能出判词", () => {
  const home = mkdtempSync(join(tmpdir(), "session-audit-home-"));
  const fx = makeV2Db(true, true);
  try {
    mkdirSync(join(home, ".local", "share", "opencode"), { recursive: true });
    const defaultDb = join(home, ".local", "share", "opencode", "opencode.db");
    copyFileSync(fx.db, defaultDb);
    const discovered = discoverLatestSession("opencode", { home, cwd: "/work" });
    assert.equal(discovered?.target ?? "", defaultDb);
    const auto = run(["--format", "opencode", "--json"], { HOME: home });
    assert.equal(auto.status, 0, auto.stderr);
    const autoResult = JSON.parse(auto.stdout) as {
      deliverable: string;
      receipts: { commands: unknown[] };
    };
    const explicit = run(["--format", "opencode", "--session", "latest", "--json"], {
      HOME: home,
    });
    assert.equal(explicit.status, 0, explicit.stderr);
    const explicitResult = JSON.parse(explicit.stdout) as { deliverable: string };
    assert.equal(autoResult.deliverable, explicitResult.deliverable);
    assert.ok(autoResult.receipts.commands.length > 0);
    const list = run(["--format", "opencode", "--list"], { HOME: home });
    assert.equal(list.status, 0, list.stderr);
  } finally {
    fx.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});
