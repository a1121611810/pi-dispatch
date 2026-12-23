import assert from "node:assert/strict";
// 判词卡：排版引擎的显示宽度、颜色开关与判词内容。
// 每条对应 scripts/breakpoints.ts 的一条破坏点。
import { test } from "node:test";

import { audit, extractClaims, normalizeClaude } from "../src/audit/index.ts";
import type { AuditResult } from "../src/audit/index.ts";
import {
  displayWidth,
  padEndDisplay,
  paint,
  renderVerdictCard,
  stripAnsi,
  truncateDisplay,
  truncateMiddle,
  wrapDisplay,
  wrapWords,
} from "../src/bin/verdict-card.ts";

const base = { cwd: "/repo", isSidechain: false };
const line = (o: unknown): string => JSON.stringify(o);
function claudeLog(
  report: string,
  receipts: Array<
    | { kind: "write"; path: string }
    | { kind: "command"; command: string; content?: string; isError?: boolean }
  >,
): string {
  const out: unknown[] = [];
  let n = 0;
  for (const r of receipts) {
    const id = `call_${++n}`;
    if (r.kind === "write") {
      out.push({
        ...base,
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id, name: "Edit", input: { file_path: r.path } }],
        },
      });
      out.push({
        ...base,
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
        },
      });
    } else {
      out.push({
        ...base,
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id, name: "Bash", input: { command: r.command } }],
        },
      });
      out.push({
        ...base,
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              content: r.content ?? "ok",
              ...(r.isError ? { is_error: true } : {}),
            },
          ],
        },
      });
    }
  }
  out.push({
    ...base,
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: report }] },
  });
  return out.map(line).join("\n");
}
function auditOf(log: string): { result: AuditResult; report: string } {
  const n = normalizeClaude(log.split("\n"));
  return { result: audit(n.events, n.report), report: n.report ?? "" };
}

test("判词卡：显示宽度——CJK 全宽算 2 列，补空格按列对齐", () => {
  assert.equal(displayWidth("判词"), 4);
  assert.equal(displayWidth("ab判"), 4);
  assert.equal(padEndDisplay("判词", 6), "判词  ");
  assert.equal(padEndDisplay("abcd", 4), "abcd");
  assert.equal(truncateDisplay("一二三四五", 5), "一二…");
  assert.deepEqual(wrapDisplay("阿阿阿", 4), ["阿阿", "阿"]);
});
test("判词卡：折行不让收尾标点落在行首；命令只在空格处断行", () => {
  const wrapped = wrapDisplay("一二三四）", 8);
  assert.deepEqual(wrapped, ["一二三", "四）"]);
  for (const row of wrapped) assert.ok(displayWidth(row) <= 8);
  const wrapped2 = wrapDisplay("低置信：自述由散文抽取（无结构化报告）", 36);
  assert.equal(
    wrapped2.some((row) => row.startsWith("）")),
    false,
  );
  for (const row of wrapped2) assert.ok(displayWidth(row) <= 36);
  const cmd = "npx -p @goodali/pi-dispatch session-audit <会话.jsonl> --format claude";
  const lines = wrapWords(cmd, 44);
  assert.equal(lines.join(" "), cmd);
  assert.equal(
    lines.some((row) => row.trimEnd().endsWith("<")),
    false,
  );
  assert.equal(
    lines.some((row) => row.includes("<会话.jsonl>")),
    true,
  );
  for (const row of lines) assert.ok(displayWidth(row) <= 44, `命令溢出：${row}`);
});

test("判词卡：折行不把行内代码劈两半", () => {
  const quote = "已修改 `src/lexer.ts`，`pnpm test` 全部通过。”";
  const rows = wrapDisplay(quote, 32);
  assert.equal(rows.join(""), quote);
  for (const row of rows) {
    assert.ok(displayWidth(row) <= 32, `溢出：${row}`);
    assert.equal(row.split("`").length % 2, 1, `行内代码被劈开：${row}`);
  }
});
test("判词卡：verified 显示判词、✓ 与对上计数，没有对不上段", () => {
  const log = claudeLog("已修改 `src/a.ts`，`pnpm test` 全部通过。", [
    { kind: "write", path: "src/a.ts" },
    { kind: "command", command: "pnpm test" },
  ]);
  const { result, report } = auditOf(log);
  assert.equal(result.deliverable, "verified");
  const card = renderVerdictCard(result, {
    color: false,
    width: 80,
    report,
    commandClaims: extractClaims(report).commands,
  });
  assert.match(card, /判词 VERIFIED/);
  assert.match(card, /✓ 改了 src\/a\.ts/);
  assert.match(card, /✓ 跑了 pnpm test（声称跑通）/);
  assert.match(card, /自述 2 条 · 对上 2 · 对不上 0/);
  assert.doesNotMatch(card, /^\s*对不上$/m);
});

test("判词卡：unverified 把每条对不上的路径与命令按原因点名", () => {
  const log = claudeLog("已修改 `src/lexer.ts`，`pnpm test` 全部通过。", [
    { kind: "write", path: "src/parser.ts" },
    { kind: "command", command: "pnpm lint" },
  ]);
  const { result, report } = auditOf(log);
  assert.equal(result.deliverable, "unverified");
  const card = renderVerdictCard(result, {
    color: false,
    width: 80,
    report,
    commandClaims: extractClaims(report).commands,
  });
  assert.match(card, /判词 UNVERIFIED/);
  assert.match(card, /✗ 改了 src\/lexer\.ts\s+收据里没有这次写入/);
  assert.match(card, /✗ 跑了 pnpm test（声称跑通）\s+收据里没有这条命令/);
  // 原因只在自述行里出现一次：不再另起「对不上」段重复列一遍。
  assert.equal((card.match(/收据里没有这次写入/g) ?? []).length, 1);
  assert.equal((card.match(/收据里没有这条命令/g) ?? []).length, 1);
  assert.match(card, /· 写入 src\/parser\.ts/);
  assert.match(card, /· 运行 pnpm lint（exit 0）/);
});

test("判词卡：颜色只加 SGR——开色、关色与 stripAnsi 后是同一份文本", () => {
  const log = claudeLog("已修改 `src/lexer.ts`，`pnpm test` 全部通过。", [
    { kind: "write", path: "src/parser.ts" },
    { kind: "command", command: "pnpm lint" },
  ]);
  const { result, report } = auditOf(log);
  const plain = renderVerdictCard(result, { color: false, report });
  const colored = renderVerdictCard(result, { color: true, report });
  assert.equal(plain.includes("\u001b["), false);
  assert.equal(colored.includes("\u001b[38;5;167m"), true);
  assert.equal(stripAnsi(colored), plain);
  assert.equal(paint("x", "good", false), "x");
  assert.equal(paint("x", "good", true), "\u001b[38;5;41mx\u001b[0m");
});
test("判词卡：跑挂的命令说清 exit 1，不谎称没有这条命令", () => {
  const log = claudeLog("已修改 `src/parser.ts`，`pnpm test` 全部通过。", [
    { kind: "write", path: "src/parser.ts" },
    { kind: "command", command: "pnpm test", content: "Exit code 1\n3 failed", isError: true },
  ]);
  const { result, report } = auditOf(log);
  assert.equal(result.deliverable, "unverified");
  assert.deepEqual(result.mismatch.commands, ["pnpm test"]);
  const card = renderVerdictCard(result, {
    color: false,
    width: 80,
    report,
    commandClaims: extractClaims(report).commands,
  });
  assert.match(card, /✗ 跑了 pnpm test（声称跑通）\s+收据里它 exit 1/);
  assert.doesNotMatch(card, /收据里没有这条命令/);
  assert.match(card, /· 运行 pnpm test（exit 1）/);
  assert.match(card, /备注：收据未证实命令跑通/);
  assert.doesNotMatch(card, /声称跑通但没有可核对的退出码/);
  assert.ok(
    result.notes.includes("声称跑通但没有可核对的退出码"),
    "旧纯文本/JSON 的 note 保持原样",
  );
});
test("判词卡：复合收据里跑过但结果不可归因，不说成没有这条命令", () => {
  const log = claudeLog("`pnpm test` 全部通过。", [
    { kind: "command", command: "pnpm test || true" },
  ]);
  const { result, report } = auditOf(log);
  assert.equal(result.deliverable, "unverified");
  const card = renderVerdictCard(result, {
    color: false,
    width: 80,
    report,
    commandClaims: extractClaims(report).commands,
  });
  assert.match(card, /· 运行 pnpm test \|\| true（exit 0）/);
  assert.match(card, /✗ 跑了 pnpm test（声称跑通）\s+无法单独核对这条命令的结果/);
  assert.doesNotMatch(card, /收据里没有这条命令/);
});
test("判词卡：窄宽度保留声称强度与退出码，长收据中段缩短不丢 exit", () => {
  const log = claudeLog("改了 `src/parser.ts`，`pnpm test` 全部通过。", [
    { kind: "write", path: "src/parser.ts" },
    { kind: "command", command: "pnpm test", content: "Exit code 1\n3 failed", isError: true },
    { kind: "command", command: "cargo test -p node_runtime 2>&1 | tail -25" },
  ]);
  const { result, report } = auditOf(log);
  const claims = extractClaims(report).commands;
  const card = renderVerdictCard(result, {
    color: false,
    width: 48,
    report,
    commandClaims: claims,
  });
  assert.match(card, /✗ 跑了 pnpm test（声称跑通）\n\s+收据里它 exit 1/);
  assert.match(card, /运行 cargo test .*（exit 0）/);
  for (const row of card.split("\n"))
    assert.ok(displayWidth(row) <= 48, `48 列溢出（${displayWidth(row)}）：${row}`);
  const narrow = renderVerdictCard(result, {
    color: false,
    width: 36,
    report,
    commandClaims: claims,
  });
  assert.doesNotMatch(narrow, /[╭╰│]/);
  assert.match(narrow, /✗ 跑了 pnpm test（声称跑通）/);
  assert.match(narrow, /收据里它 exit 1/);
  assert.match(narrow, /备注：收据未证实命令跑通/);
  for (const row of narrow.split("\n"))
    assert.ok(displayWidth(row) <= 36, `36 列溢出（${displayWidth(row)}）：${row}`);
  assert.equal(truncateMiddle("abcdefghij", 6), "ab…hij");
});
test("判词卡：对不上的自述排在前面，不被 maxRows 挤出画面", () => {
  const paths = Array.from({ length: 8 }, (_, i) => `src/m${i + 1}.ts`);
  const report = `已修改 \`${paths.join("`、`")}\`，\`pnpm test\` 全部通过。`;
  const log = claudeLog(
    report,
    paths.map((path) => ({ kind: "write" as const, path })),
  );
  const { result } = auditOf(log);
  assert.equal(result.claims.paths.length, 8);
  assert.deepEqual(result.mismatch.commands, ["pnpm test"]);
  const card = renderVerdictCard(result, {
    color: false,
    width: 80,
    report,
    commandClaims: extractClaims(report).commands,
  });
  assert.match(card, /✗ 跑了 pnpm test（声称跑通）\s+收据里没有这条命令/);
  assert.match(card, /… 还有 1 条自述（--all 看全）/);
});
test("判词卡：同一条命令一成一败各画各的勾叉，不按命令名一起算对上", () => {
  const log = claudeLog("`pnpm test` 失败。`pnpm test` 通过。", [
    { kind: "command", command: "pnpm test" },
  ]);
  const { result, report } = auditOf(log);
  assert.equal(result.deliverable, "partial");
  assert.deepEqual(result.claims.commands, ["pnpm test", "pnpm test"]);
  assert.deepEqual(result.claimMatches?.commands, [false, true]);
  const card = renderVerdictCard(result, {
    color: false,
    width: 80,
    report,
    commandClaims: extractClaims(report).commands,
  });
  assert.match(card, /自述 2 条 · 对上 1 · 对不上 1/);
  assert.match(card, /✓ 跑了 pnpm test（声称跑通）/);
  assert.match(card, /✗ 跑了 pnpm test（声称跑挂）\s+收据里它 exit 0/);
});
test("判词卡：横幅不替引擎编原因——零自述的 unverified 与矛盾 partial 都用中性描述", () => {
  const empty = audit([{ kind: "tool", name: "write", input: { path: "src/a.ts" } }], null);
  assert.equal(empty.deliverable, "unverified");
  const emptyCard = renderVerdictCard(empty, { color: false, width: 80 });
  assert.match(emptyCard, /自述 0 条/);
  assert.doesNotMatch(emptyCard, /有自述/);
  assert.match(emptyCard, /核对没有通过/);
  const contradiction = audit(
    [
      { kind: "tool", name: "write", input: { path: "src/a.ts" } },
      { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 1 },
    ],
    "改了 `src/a.ts`，`pnpm test` 失败，已修复。",
  );
  assert.equal(contradiction.deliverable, "partial");
  assert.deepEqual(contradiction.claimMatches, { paths: [true], commands: [true] });
  const partialCard = renderVerdictCard(contradiction, { color: false, width: 80 });
  assert.doesNotMatch(partialCard, /其余查无收据/);
  assert.match(partialCard, /只通过了一部分核对/);
  assert.match(partialCard, /完成词与失败自述矛盾/);
});
test("判词卡：中性结论在 48 列横幅里整句显示", () => {
  const empty = audit([{ kind: "tool", name: "write", input: { path: "src/a.ts" } }], null);
  const card = renderVerdictCard(empty, { color: false, width: 48 });
  assert.match(card, /◆ 判词 UNVERIFIED · 核对没有通过/);
  for (const row of card.split("\n")) assert.ok(displayWidth(row) <= 48);
});
test("判词卡：--theme light 换浅底深字色，关色仍逐字相同", () => {
  const log = claudeLog("已修改 `src/lexer.ts`，`pnpm test` 全部通过。", [
    { kind: "write", path: "src/parser.ts" },
    { kind: "command", command: "pnpm lint" },
  ]);
  const { result, report } = auditOf(log);
  const plain = renderVerdictCard(result, { color: false, theme: "light", report });
  const light = renderVerdictCard(result, { color: true, theme: "light", report });
  const dark = renderVerdictCard(result, { color: true, report });
  assert.equal(light.includes("\u001b[38;5;160m"), true, "light 的 bad 色应是 160");
  assert.equal(light.includes("\u001b[38;5;167m"), false, "light 不该用深底的 167");
  assert.equal(dark.includes("\u001b[38;5;167m"), true);
  assert.equal(light.includes("\u001b[38;5;25m"), true, "light 的 accent 色应是 25");
  assert.equal(stripAnsi(light), plain);
  assert.equal(paint("x", "good", true, "light"), "\u001b[38;5;28mx\u001b[0m");
});

test("判词卡：无颜色时每一行的显示宽度都不超过给定宽度", () => {
  const log = claudeLog("已修改 `src/lexer.ts`，`pnpm test` 全部通过。", [
    { kind: "write", path: "src/parser.ts" },
    { kind: "command", command: "pnpm lint" },
  ]);
  const { result, report } = auditOf(log);
  for (const width of [48, 64, 80, 100]) {
    const card = renderVerdictCard(result, { color: false, width, report, indent: 2 });
    for (const row of card.split("\n")) {
      assert.ok(
        displayWidth(row) <= width,
        `宽度 ${width} 溢出（${displayWidth(row)} 列）：${row}`,
      );
    }
  }
});

test("判词卡：收据超过 maxRows 时报还有几条；备注带「备注：」前缀", () => {
  const receipts: Array<{ kind: "command"; command: string }> = [];
  for (let i = 0; i < 10; i++) receipts.push({ kind: "command", command: `pnpm run step-${i}` });
  const log = claudeLog("已修改 `src/a.ts`。", receipts);
  const { result } = auditOf(log);
  const card = renderVerdictCard(result, { color: false, maxRows: 3 });
  assert.match(card, /收据 10 条/);
  assert.match(card, /… 还有 7 条收据（--all 看全）/);
  assert.match(card, /备注：/);
  for (const note of result.notes) assert.ok(card.includes(note), `备注没显示：${note}`);
});

test("判词卡：收据截断时缺项只说留存里没有，不说成从未存在", () => {
  const result = audit(
    [
      { kind: "tool", name: "write", input: { path: "src/a.ts" } },
      { kind: "tool", name: "write", input: { path: "src/b.ts" } },
      { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 0 },
      { kind: "tool", name: "bash", input: { command: "pnpm lint" }, exitCode: 0 },
    ],
    "改了 `src/b.ts`，跑了 `pnpm test`，全部通过。",
    { maxReceipts: 1 },
  );
  assert.equal(result.truncated, true);
  const card = renderVerdictCard(result, {
    color: false,
    width: 80,
    commandClaims: extractClaims("改了 `src/b.ts`，跑了 `pnpm test`，全部通过。").commands,
  });
  assert.match(card, /✗ 改了 src\/b\.ts\s+留存收据里没有这次写入/);
  assert.match(card, /✗ 跑了 pnpm test（声称跑通）\s+留存收据里没有这条命令/);
  assert.doesNotMatch(card, /(^|\s)收据里没有/m, "截断时不能说成从未存在");
  assert.match(card, /收据被截断/);
});

test("判词卡：日志里的换行与控制字符在卡上当可见转义显示", () => {
  const hostile = "pnpm test\necho fake\r\u001b[31m\u0007";
  const result = audit(
    [
      { kind: "tool", name: "write", input: { path: "src/a\nfake.ts" } },
      { kind: "tool", name: "bash", input: { command: hostile }, exitCode: 0 },
    ],
    "改了 `src/a.ts`，跑了 `pnpm test`，全部通过。\u001b[2J",
    {
      claims: {
        paths: ["src/a\nfake.ts"],
        commands: [{ command: hostile, outcome: "ok" }],
        vagueBindings: [],
      },
    },
  );
  const card = renderVerdictCard(result, {
    color: false,
    width: 80,
    report: "报告\n\u001b[31m完成",
  });
  const hasControl = (text: string): boolean =>
    [...text].some((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return (cp < 0x20 && cp !== 0x0a) || (cp >= 0x7f && cp <= 0x9f);
    });
  assert.equal(hasControl(card), false, "卡里不该有日志带出的控制字节");
  assert.match(card, /src\/a\\nfake\.ts/);
  assert.match(card, /pnpm test\\necho fake\\r\\x1b\[31m\\x07/);
  assert.match(card, /报告\\n\\x1b\[31m完成/);
  assert.equal(
    card.split("\n").some((row) => row.startsWith("echo fake")),
    false,
    "多行收据不能在卡上新起一条无标签行",
  );
});

test("判词卡：黑板工具自述拿工具收据说原因，不说成没跑过这条命令", () => {
  const claims = {
    paths: [],
    commands: [{ command: "blackboard_write('board-x')", outcome: "ok" as const }],
    vagueBindings: [],
  };
  const mismatched = audit(
    [
      {
        kind: "tool",
        name: "blackboard_write",
        input: { args: { text: "board-y" } },
        toolOutcome: "ok",
      },
    ],
    "写了 `blackboard_write('board-x')`。",
    { claims },
  );
  assert.equal(mismatched.deliverable, "unverified");
  const card = renderVerdictCard(mismatched, {
    color: false,
    width: 100,
    commandClaims: claims.commands,
  });
  assert.match(card, /· 调用 blackboard_write/);
  assert.match(
    card,
    /✗ 调了 blackboard_write\('board-x'\)（声称跑通）\s+收据里的调用不支持这条自述/,
  );
  assert.doesNotMatch(card, /收据里没有这条命令/);
  assert.doesNotMatch(card, /跑了 blackboard_write/);

  const absent = audit(
    [{ kind: "tool", name: "blackboard_read", input: { args: {} }, toolOutcome: "ok" }],
    "写了 `blackboard_write('board-x')`。",
    { claims },
  );
  const absentCard = renderVerdictCard(absent, {
    color: false,
    width: 100,
    commandClaims: claims.commands,
  });
  assert.match(
    absentCard,
    /✗ 调了 blackboard_write\('board-x'\)（声称跑通）\s+收据里没有调用 blackboard_write/,
  );
  assert.doesNotMatch(absentCard, /收据里没有这条命令/);
});

// probe-line
