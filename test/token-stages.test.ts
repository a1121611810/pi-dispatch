// 按环节分账的 token 量具的用例。
//
// 覆盖三件事：
//   1. 环节分类器（bash 只读 vs 非只读、工具名映射、无工具轮次）
//   2. 归因器（prompt 差值按字符比例分摊、tokenTurns 按存活轮数放大）
//   3. 端到端（临时目录里造父方会话 + 孩子会话 + 派发记录，跑入口函数出合计）
//
// 夹具全是合成数据：不把真机会话日志复制进仓库。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  attributeTurns,
  classifyTool,
  isReadOnlyBash,
  pickRecordUsage,
  parseSession,
  READ_ONLY_COMMANDS,
  renderMarkdown,
  scan,
  type StageStat,
} from "../scripts/token-stages.ts";

// ── 夹具：合成会话 ──────────────────────────────────────────────────────────

type SyntheticCall = { id: string; name: string; args?: Record<string, unknown> };

/** 一条 assistant 消息（带 usage ⇒ 算一轮）。 */
function assistantLine(
  input: number,
  output: number,
  calls: SyntheticCall[] = [],
  reasoning = 0,
): string {
  return JSON.stringify({
    type: "message",
    message: {
      role: "assistant",
      model: "test-model",
      usage: {
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning,
        totalTokens: input + output,
        cost: { total: 0 },
      },
      content: calls.map((call) => ({
        type: "toolCall",
        id: call.id,
        name: call.name,
        arguments: call.args ?? {},
      })),
    },
  });
}

/** 一条 toolResult 消息（文本长度就是归因里的「字符数」）。 */
function resultLine(id: string, toolName: string, text: string): string {
  return JSON.stringify({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName,
      content: [{ type: "text", text }],
    },
  });
}

function stageOf(stages: StageStat[], name: string): StageStat {
  const found = stages.find((stage) => stage.stage === name);
  assert.ok(found, `报告里要有环节 ${name}`);
  return found;
}

/** 工具级细分那张表的标题。 */
const TOOL_TABLE_HEADING = "工具级细分（同一口径，按工具名拆）：";

/**
 * 把 markdown 按会话节切开，每节里再分出「环节表」与「工具级表」两段。
 *
 * 分开查是必须的：环节名与工具名会撞（「其它」「改写」是环节名，
 * 「read」「dispatch_task」是工具名），混在一起查会互相误伤。
 */
function tableRegions(markdown: string): Array<{ stageTable: string; toolTable: string }> {
  return markdown
    .split(/^## /m)
    .filter((section) => section.includes("| 环节 |"))
    .map((section) => {
      const at = section.indexOf(TOOL_TABLE_HEADING);
      return {
        stageTable: section.slice(0, at < 0 ? section.length : at),
        toolTable: at < 0 ? "" : section.slice(at),
      };
    });
}

// ── 1. 环节分类器 ───────────────────────────────────────────────────────────

test("环节分类：bash 只读命令 → 读码检索，非只读 → 执行命令", () => {
  assert.equal(classifyTool("bash", { command: "cat package.json" }), "读码检索");
  assert.equal(classifyTool("bash", { command: "rg -n usage src/" }), "读码检索");
  assert.equal(classifyTool("bash", { command: "git status --short" }), "读码检索");
  assert.equal(classifyTool("bash", { command: "git log --oneline -5" }), "读码检索");
  assert.equal(classifyTool("bash", { command: "ls -la && wc -l src/index.ts" }), "读码检索");

  assert.equal(classifyTool("bash", { command: "pnpm test" }), "执行命令");
  assert.equal(classifyTool("bash", { command: "git push origin main" }), "执行命令");
  assert.equal(classifyTool("bash", { command: "cat package.json > out.json" }), "执行命令");
  assert.equal(classifyTool("bash", { command: "cat a && rm -rf b" }), "执行命令");
  assert.equal(classifyTool("bash", { command: "" }), "执行命令");
});

test("环节分类：只读命令表是数据，cat 在表里、rm 不在", () => {
  assert.ok(READ_ONLY_COMMANDS.includes("cat"), "只读命令表要有 cat");
  assert.ok(READ_ONLY_COMMANDS.includes("rg"), "只读命令表要有 rg");
  assert.ok(!READ_ONLY_COMMANDS.includes("rm"), "只读命令表不该有 rm");
  assert.ok(!READ_ONLY_COMMANDS.includes("pnpm"), "只读命令表不该有 pnpm");
  assert.equal(isReadOnlyBash("head -n 20 file"), true);
  assert.equal(isReadOnlyBash("npm run build"), false);
});

test("环节分类：工具名映射到固定环节", () => {
  assert.equal(classifyTool("read", { path: "a.ts" }), "读码检索");
  assert.equal(classifyTool("ctx_search", {}), "读码检索");
  assert.equal(classifyTool("ctx_execute", {}), "读码检索");
  assert.equal(classifyTool("ctx_resume", {}), "读码检索");
  assert.equal(classifyTool("mcp__memory__memory_search", {}), "读码检索");
  assert.equal(classifyTool("edit", {}), "改写");
  assert.equal(classifyTool("write", {}), "改写");
  assert.equal(classifyTool("dispatch_task", {}), "派单");
  assert.equal(classifyTool("dispatch_list", {}), "观察验收");
  assert.equal(classifyTool("dispatch_read", {}), "观察验收");
  assert.equal(classifyTool("dispatch_review", {}), "观察验收");
  assert.equal(classifyTool("dispatch_status", {}), "观察验收");
  assert.equal(classifyTool("workflow_step", {}), "其它");
});

// ── 2. 归因器 ───────────────────────────────────────────────────────────────

test("归因：prompt 差值按字符比例分摊、tokenTurns 按存活轮数放大", () => {
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "synthetic" }),
    assistantLine(1000, 10, [
      { id: "t1", name: "read" },
      { id: "t2", name: "edit" },
    ]),
    resultLine("t1", "read", "r".repeat(100)),
    resultLine("t2", "edit", "e".repeat(300)),
    assistantLine(2000, 20, [{ id: "t3", name: "bash", args: { command: "pnpm test" } }]),
    resultLine("t3", "bash", "b".repeat(50)),
    assistantLine(2500, 30),
  ];
  const parsed = parseSession(lines.join("\n"));
  assert.equal(parsed.turns.length, 3, "三轮：两条带工具调用，一条纯文本");

  const attribution = attributeTurns(parsed.turns);
  assert.equal(attribution.turns, 3);
  assert.equal(attribution.promptTokens, 5500);

  // 第 1 轮：prompt 差 1000，字符比 100:400 ⇒ 分摊 250 / 750；存活轮数 = 3-1-0 = 2。
  const read = stageOf(attribution.stages, "读码检索");
  assert.equal(read.contextTokens, 250);
  assert.equal(read.tokenTurns, 500);

  const edit = stageOf(attribution.stages, "改写");
  assert.equal(edit.contextTokens, 750);
  assert.equal(edit.tokenTurns, 1500);

  // 第 2 轮：prompt 差 500，存活轮数 = 3-1-1 = 1。
  const exec = stageOf(attribution.stages, "执行命令");
  assert.equal(exec.contextTokens, 500);
  assert.equal(exec.tokenTurns, 500);

  assert.equal(attribution.tokenTurns, 2500);
  assert.equal(Math.round(edit.share * 100), 60);
  assert.equal(Math.round(read.share * 100), 20);
});

test("归因：没有工具调用的轮次归 纯文本输出，不分走任何上下文 token", () => {
  const lines = [
    assistantLine(1000, 10),
    assistantLine(1500, 20, [{ id: "t1", name: "read" }]),
    resultLine("t1", "read", "r".repeat(10)),
    assistantLine(2000, 30),
  ];
  const attribution = attributeTurns(parseSession(lines.join("\n")).turns);
  const plain = stageOf(attribution.stages, "纯文本输出");
  assert.equal(plain.turns, 2, "两条轮次没有工具调用");
  assert.equal(plain.contextTokens, 0);
  assert.equal(plain.tokenTurns, 0);
  assert.equal(plain.output, 40);
  // 有工具的那一轮独占全部上下文 token。
  assert.equal(stageOf(attribution.stages, "读码检索").contextTokens, 500);
});

// ── 3. 派发记录的用量口径 ───────────────────────────────────────────────────
//
// 口径与 src/core/engine.ts 写记录那一行（`usage: record.usage ?? record.report?.usage`）一致：
// 顶层 usage = 引擎从事件流逐轮累加的真实用量；report.usage = 孩子自报。
// 顶层优先，自报兜底——同一件事只有一个事实源。

test("记录用量：只有顶层 usage（引擎观察值）时取它", () => {
  const picked = pickRecordUsage({
    usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 0, cost: 0.5 },
  });
  assert.equal(picked.source, "observed");
  assert.equal(picked.usage.input, 100);
  assert.equal(picked.usage.output, 20);
  assert.equal(picked.usage.cacheRead, 300);
  assert.equal(picked.usage.cost, 0.5);
});

test("记录用量：只有 report.usage（孩子自报）时取它", () => {
  const picked = pickRecordUsage({
    report: { usage: { input: 7, output: 8, cacheRead: 9, cacheWrite: 0, cost: 0 } },
  });
  assert.equal(picked.source, "self-reported");
  assert.equal(picked.usage.input, 7);
  assert.equal(picked.usage.output, 8);
  assert.equal(picked.usage.cacheRead, 9);
});

test("记录用量：两处都有且不同时以引擎观察值为准", () => {
  const picked = pickRecordUsage({
    usage: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, cost: 1 },
    report: { usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0, cost: 0 } },
  });
  assert.equal(picked.source, "observed");
  assert.equal(picked.usage.input, 1000);
  assert.equal(picked.usage.output, 200);
  assert.equal(picked.usage.cacheRead, 3000);
  assert.equal(picked.usage.cost, 1);
});

test("记录用量：两处都没有时这一单没用量", () => {
  const none = pickRecordUsage({ id: "x", status: "succeeded" });
  assert.equal(none.source, "none");
  assert.equal(none.usage.input, 0);
  assert.equal(none.usage.output, 0);
  assert.equal(none.usage.cacheRead, 0);

  // 两处都在但全零 ⇒ 同样当没用量。
  const zero = pickRecordUsage({
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    report: { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } },
  });
  assert.equal(zero.source, "none");
  assert.equal(zero.usage.input, 0);
});

// ── 4. 端到端 ───────────────────────────────────────────────────────────────

test("端到端：父方会话 + 孩子会话 + 派发记录跑出合计行与环节名", () => {
  const root = mkdtempSync(join(tmpdir(), "pd-token-stages-"));
  try {
    const sessionsDir = join(root, "agent", "sessions", "bucket");
    const dispatchDir = join(root, "dispatch", "bucket");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(join(dispatchDir, "sessions", "task-a"), { recursive: true });
    mkdirSync(join(dispatchDir, "records"), { recursive: true });

    writeFileSync(
      join(sessionsDir, "parent.jsonl"),
      [
        assistantLine(1000, 10, [{ id: "p1", name: "read" }]),
        resultLine("p1", "read", "r".repeat(400)),
        assistantLine(2000, 20, [{ id: "p2", name: "dispatch_task" }]),
        resultLine("p2", "dispatch_task", "d".repeat(200)),
        assistantLine(2500, 30),
      ].join("\n"),
    );

    writeFileSync(
      join(dispatchDir, "sessions", "task-a", "child.jsonl"),
      [
        assistantLine(500, 8, [{ id: "c1", name: "read" }]),
        resultLine("c1", "read", "r".repeat(100)),
        assistantLine(900, 12),
      ].join("\n"),
    );

    writeFileSync(
      join(dispatchDir, "records", "task-a.json"),
      JSON.stringify({
        id: "task-a",
        status: "succeeded",
        model: "test-model",
        report: { usage: { input: 500, output: 8, cacheRead: 0, cacheWrite: 0, cost: 0 } },
        delivery: { tools: { read: 1 } },
      }),
    );
    // 只有顶层 usage 的记录：引擎观察值，不是孩子自报。
    writeFileSync(
      join(dispatchDir, "records", "task-b.json"),
      JSON.stringify({
        id: "task-b",
        status: "succeeded",
        model: "test-model",
        usage: { input: 600, output: 9, cacheRead: 0, cacheWrite: 0, cost: 0 },
        delivery: { tools: { read: 1 } },
      }),
    );

    const result = scan({ sessionsDir, dispatchDir });
    assert.equal(result.sessions.length, 2, "父方 + 孩子各一个会话");
    const parent = result.sessions.find((session) => session.role === "parent");
    const child = result.sessions.find((session) => session.role === "child");
    assert.ok(parent && child, "父方与孩子都要在");
    assert.equal(parent.attribution.turns, 3);
    assert.equal(child.attribution.turns, 2);

    // 派发记录里的孩子账与孩子会话对得上；用量来源按「顶层优先、自报兜底」判。
    assert.equal(result.records.length, 2);
    assert.equal(result.records[0]!.taskId, "task-a");
    assert.equal(result.records[0]!.status, "succeeded");
    assert.equal(result.records[0]!.usage.output, 8);
    assert.equal(result.records[0]!.usageSource, "self-reported");
    assert.equal(result.records[1]!.taskId, "task-b");
    assert.equal(result.records[1]!.usage.input, 600);
    assert.equal(result.records[1]!.usageSource, "observed");
    assert.equal(child.attribution.outputTokens, 20);

    const markdown = renderMarkdown(result, {
      sessionsDir: "sessions",
      dispatchDir: "dispatch",
      since: "（不限）",
    });
    assert.match(markdown, /父方合计/);
    assert.match(markdown, /孩子合计/);
    assert.match(markdown, /总计/);
    assert.match(markdown, /读码检索/);
    assert.match(markdown, /派单/);
    assert.match(markdown, /## 合计/);

    // 零值环节不渲染：合成夹具里父方只有「读码检索」「派单」「纯文本输出」有轮次，
    // 「改写」「执行命令」「观察验收」「其它」是零值环节，表格里不该出现它们的行。
    // 只查**环节表**的行首——工具级表里出现工具名是另一回事，不能混在一起查。
    const regions = tableRegions(markdown);
    assert.ok(regions.length >= 2, "父方与孩子各一节");
    for (const { stageTable } of regions) {
      for (const zeroStage of ["改写", "执行命令", "观察验收", "其它"]) {
        assert.doesNotMatch(
          stageTable,
          new RegExp(`^\\| ${zeroStage} \\|`, "m"),
          `零值环节「${zeroStage}」不该被渲染`,
        );
      }
      // 有轮次的环节要渲染（「纯文本输出」tokenTurns 是 0 但有轮次，该出现）。
      assert.match(stageTable, /^\| 读码检索 \|/m);
      assert.match(stageTable, /^\| 纯文本输出 \|/m);
    }

    // 工具级细分表在：标题在，父方用过的两个工具（read / dispatch_task）都在。
    assert.match(markdown, /工具级细分/);
    const parentRegion = regions[0]!;
    assert.match(parentRegion.toolTable, /^\| read \|/m, "父方工具表要有 read");
    assert.match(parentRegion.toolTable, /^\| dispatch_task \|/m, "父方工具表要有 dispatch_task");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("端到端：路径不存在时优雅跳过，只在备注里说明", () => {
  const root = mkdtempSync(join(tmpdir(), "pd-token-stages-missing-"));
  try {
    const result = scan({
      sessionsDir: join(root, "没有这个目录"),
      dispatchDir: join(root, "也没有这个目录"),
    });
    assert.equal(result.sessions.length, 0);
    assert.equal(result.records.length, 0);
    assert.ok(result.notes.length >= 2, "两个缺失目录都要写进备注");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
