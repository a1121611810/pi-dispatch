import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// `pi-dispatch demo`：装完第一眼。判词必须由真正的 audit() 算出，不是写死的文案。
// 每条对应 scripts/breakpoints.ts 的一条破坏点。
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEMO_HONEST_LOG,
  DEMO_LIAR_LOG,
  comparisonStamp,
  demoCaseOf,
  renderDemo,
} from "../src/bin/demo.ts";
import { claimRows, displayWidth, stripAnsi } from "../src/bin/verdict-card.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "src/bin/pi-dispatch.ts", ...args],
    { cwd: root, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } },
  );
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

test("demo：样张走真实审计——谎报是 unverified 且两条都点名为对不上，老实是 verified", () => {
  const liar = demoCaseOf("liar");
  assert.equal(liar.result.deliverable, "unverified");
  assert.deepEqual(liar.result.mismatch.paths, ["src/lexer.ts"]);
  assert.deepEqual(liar.result.mismatch.commands, ["pnpm test"]);
  assert.deepEqual(liar.result.receipts.paths, ["src/parser.ts"]);
  assert.equal(liar.result.claimsSource, "prose");
  const honest = demoCaseOf("honest");
  assert.equal(honest.result.deliverable, "verified");
  assert.deepEqual(honest.result.mismatch.paths, []);
  assert.deepEqual(honest.result.mismatch.commands, []);
  // 两份内嵌日志都能被真正的 Claude 归一化器读出报告；不是只有演示壳。
  assert.match(DEMO_LIAR_LOG, /src\/lexer\.ts/);
  assert.match(DEMO_HONEST_LOG, /src\/parser\.ts/);
});

test("demo：一屏对比的判词章来自审计结果，计数来自真实逐条核对", () => {
  const honest = demoCaseOf("honest");
  const liar = demoCaseOf("liar");
  assert.deepEqual(
    comparisonStamp("老实样例", "verified", claimRows(honest.result, honest.commandClaims)),
    {
      symbol: "✓",
      verdictWord: "VERIFIED",
      tone: "good",
      rest: "老实样例：2/2 条自述对上",
    },
  );
  // 同一个样例只换 deliverable：章必须跟着变，不能写死 VERIFIED。
  assert.deepEqual(
    comparisonStamp("老实样例", "partial", claimRows(honest.result, honest.commandClaims)),
    {
      symbol: "!",
      verdictWord: "PARTIAL",
      tone: "warn",
      rest: "老实样例：2/2 条自述对上",
    },
  );
  assert.deepEqual(
    comparisonStamp("谎报样例", "unverified", claimRows(liar.result, liar.commandClaims)),
    {
      symbol: "✗",
      verdictWord: "UNVERIFIED",
      tone: "bad",
      rest: "谎报样例：0/2 条自述对上",
    },
  );
  assert.equal(
    comparisonStamp("老实样例", "partial", [
      { text: "a", short: "a", ok: true },
      { text: "b", short: "b", ok: false, why: "收据里没有" },
    ]).rest,
    "老实样例：1/2 条自述对上",
  );
});

test("demo：默认输出两份样张、对不上明细与下一步命令，纯文本无 ANSI", () => {
  const out = run([]);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /判词 UNVERIFIED/);
  assert.match(out.stdout, /判词 VERIFIED/);
  assert.match(out.stdout, /✓ 判词 VERIFIED · 老实样例：2\/2 条自述对上/);
  assert.match(out.stdout, /✗ 判词 UNVERIFIED · 谎报样例：0\/2 条自述对上/);
  assert.match(out.stdout, /✗ 改了 src\/lexer\.ts\s+收据里没有这次写入/);
  assert.match(out.stdout, /✗ 跑了 pnpm test（声称跑通）\s+收据里没有这条命令/);
  assert.match(out.stdout, /实际收据：写入 src\/parser\.ts/);
  assert.match(out.stdout, /运行 pnpm lint（exit 0）/);
  assert.match(out.stdout, /npx -p @goodali\/pi-dispatch session-audit/);
  assert.match(out.stdout, /\.\/session\.jsonl/);
  assert.match(out.stdout, /查你的 Claude Code 日志/);
  assert.match(out.stdout, /把 \.\/session\.jsonl 换成你的文件/);
  assert.match(out.stdout, /内置样例/);
  assert.match(out.stdout, /不读你的日志/);
  assert.doesNotMatch(out.stdout, /只用你自己的日志|<会话\.jsonl>/);
  assert.match(out.stdout, /\/dispatch/);
  assert.equal(out.stdout.includes("\u001b["), false);
});

test("demo：--case liar 只跑一份；--color 带 ANSI，--no-color 不带", () => {
  const liarOnly = run(["demo", "--case", "liar"]);
  assert.equal(liarOnly.status, 0);
  assert.match(liarOnly.stdout, /判词 UNVERIFIED/);
  assert.doesNotMatch(liarOnly.stdout, /判词 VERIFIED/);
  assert.doesNotMatch(liarOnly.stdout, /样张 2/);
  const colored = run(["demo", "--color", "--case", "liar"]);
  assert.equal(colored.stdout.includes("\u001b[38;5;167m"), true);
  const plain = run(["demo", "--no-color", "--case", "liar"]);
  assert.equal(plain.stdout.includes("\u001b["), false);
});

test("demo：--theme light 换浅底色，深色仍是默认", () => {
  const light = run(["demo", "--color", "--theme", "light", "--case", "liar"]);
  assert.equal(light.status, 0);
  assert.equal(light.stdout.includes("\u001b[38;5;160m"), true);
  assert.equal(light.stdout.includes("\u001b[38;5;167m"), false);
  const dark = run(["demo", "--color", "--case", "liar"]);
  assert.equal(dark.stdout.includes("\u001b[38;5;167m"), true);
});
test("demo：--json 输出真实审计结果（走真实 audit）", () => {
  const out = run(["demo", "--json"]);
  assert.equal(out.status, 0);
  assert.equal(out.stdout.includes("\u001b["), false);
  assert.match(out.stdout, /^\{/, "--json 应输出 JSON 对象而不是判词卡");
  const parsed = JSON.parse(out.stdout) as {
    cases: Array<{
      id: string;
      report: string;
      result: { deliverable: string; mismatch: { paths: string[]; commands: string[] } };
    }>;
  };
  assert.deepEqual(
    parsed.cases.map((c) => c.id),
    ["honest", "liar"],
  );
  assert.equal(parsed.cases[0]?.result.deliverable, "verified");
  assert.equal(parsed.cases[1]?.result.deliverable, "unverified");
  assert.deepEqual(parsed.cases[1]?.result.mismatch.commands, ["pnpm test"]);
  assert.match(parsed.cases[1]?.report ?? "", /src\/lexer\.ts/);
  const honestOnly = JSON.parse(run(["demo", "--json", "--case", "honest"]).stdout) as {
    cases: unknown[];
  };
  assert.equal(honestOnly.cases.length, 1);
});
test("demo：--help 退 0；未知子命令/坏参数退 2 并在 stderr 给出用法", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /pi-dispatch demo/);
  assert.match(help.stdout, /示例/);
  for (const args of [
    ["nope"],
    ["demo", "--case", "nope"],
    ["demo", "--width", "10"],
    ["demo", "--theme", "sepia"],
    ["demo", "--json", "--case", "nope"],
    ["demo", "--color", "--no-color"],
  ]) {
    const bad = run(args);
    assert.equal(bad.status, 2, `${args.join(" ")} 应退 2`);
    assert.match(bad.stderr, /^pi-dispatch: .+/m);
    assert.match(bad.stderr, /示例：pi-dispatch demo --width 64/);
    assert.match(bad.stderr, /--help/);
    assert.doesNotMatch(bad.stderr, /^用法：/m, "先点名错在哪，不先甩一整页用法");
  }
  const typo = run(["demo", "--widht", "64"]);
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /^pi-dispatch: 不认识的选项：--widht/m);
});

test("demo：窄宽度下每行都不超过宽度，样张标题与页脚会折行", () => {
  for (const which of ["both", "liar", "honest"] as const) {
    const text = renderDemo({ color: false, width: 48, which });
    for (const row of text.split("\n")) {
      assert.ok(displayWidth(row) <= 48, `宽度 48 溢出（${displayWidth(row)} 列）：${row}`);
    }
    const colored = renderDemo({ color: true, width: 48, which });
    assert.equal(colored.includes("\u001b["), true);
    for (const row of colored.split("\n"))
      assert.ok(displayWidth(stripAnsi(row)) <= 48, `上色后溢出：${stripAnsi(row)}`);
  }
  const liar = renderDemo({ color: false, width: 48, which: "liar" });
  assert.match(liar, /— 自述与收据对不上/);
  const honest = renderDemo({ color: false, width: 48, which: "honest" });
  assert.match(
    honest,
    /│ ◆ 判词 VERIFIED {2,}│/,
    "窄宽度下副标题放不下时横幅只留判词，不把词尾折到下一行",
  );
  const both = renderDemo({ color: false, width: 48 });
  assert.match(both, /查你的 Claude Code 日志/);
  assert.match(both, /把 \.\/session\.jsonl 换成你的文件/);
  const cmd = both
    .split("\n")
    .filter(
      (line) =>
        line.includes("npx -p @goodali/pi-dispatch session-audit") ||
        line.includes("./session.jsonl --format claude"),
    );
  assert.equal(cmd.length, 2, "48 列下查日志命令刻意折成两行");
  assert.ok(cmd[0]!.trimEnd().endsWith("\\"), "刻意折行要带 shell 续行符");
  assert.match(both, /内置样例，不读你的日志；判词由 audit\(\) 算出/);
});

test("demo：48 与 80 列的最后一屏都同时有两份判词和两条对不上", () => {
  for (const width of [48, 80]) {
    const out = run(["demo", "--no-color", "--width", String(width)]);
    assert.equal(out.status, 0);
    const lines = out.stdout.split("\n");
    for (const row of lines) {
      assert.ok(displayWidth(row) <= width, `${width} 列溢出（${displayWidth(row)}）：${row}`);
    }
    const tail = lines.slice(-23).join("\n");
    assert.match(tail, /判词 VERIFIED/);
    assert.match(tail, /判词 UNVERIFIED/);
    assert.match(tail, /老实样例/);
    assert.match(tail, /✗ 改了 src\/lexer\.ts\s+收据里没有这次写入/);
    assert.match(tail, /✗ 跑了 pnpm test（声称跑通）\s+收据里没有这条命令/);
    assert.match(tail, /实际收据：写入 src\/parser\.ts/);
    assert.match(tail, /运行 pnpm lint（exit 0）/);
  }
});

test("demo：自动窄于 48 列时去框折行，36 列每行仍不超宽", () => {
  const both = renderDemo({ color: false, width: 36 });
  for (const row of both.split("\n"))
    assert.ok(displayWidth(row) <= 36, `36 列溢出（${displayWidth(row)}）：${row}`);
  assert.match(both, /✗ 改了 src\/lexer\.ts/);
  assert.match(both, /收据里没有这次写入/);
  assert.match(both, /✗ 跑了 pnpm test（声称跑通）/);
  assert.match(both, /收据里没有这条命令/);
  assert.match(both, /audit\(\)/);
  const liar = renderDemo({ color: false, width: 36, which: "liar" });
  assert.doesNotMatch(liar, /[╭╰│]/);
  assert.match(liar, /✗ 跑了 pnpm test（声称跑通）/);
  assert.match(liar, /收据里没有这条命令/);
  for (const row of liar.split("\n"))
    assert.ok(displayWidth(row) <= 36, `36 列溢出（${displayWidth(row)}）：${row}`);
});

test("demo：36×24 终端里 shell 提示符顶掉一行后，两份判词和证据仍同屏", () => {
  const rows = renderDemo({ color: false, width: 36 }).trimEnd().split("\n");
  assert.ok(rows.length <= 23, `36 列输出 ${rows.length} 行，24 行终端加提示符会滚走判词`);
  const screen = rows.slice(-23).join("\n");
  assert.match(screen, /✗ 改了 src\/lexer\.ts/);
  assert.match(screen, /收据里没有这次写入/);
  assert.match(screen, /✗ 跑了 pnpm test（声称跑通）/);
  assert.match(screen, /收据里没有这条命令/);
  assert.match(screen, /查日志和安装：见 README。/);
  assert.doesNotMatch(screen, /npx @goodali\/pi-dispatch/);
});

test("demo：30 列也不把包名劈成两个参数，放不下就交给终端软折行", () => {
  for (const width of [28, 30, 31]) {
    const text = renderDemo({ color: false, width });
    for (const row of text.split("\n"))
      assert.ok(displayWidth(row) <= width, `${width} 列溢出（${displayWidth(row)}）：${row}`);
    assert.ok(
      text.split("\n").some((row) => row.includes("npm:@goodali/pi-dispatch")),
      `${width} 列要找得到完整的包名`,
    );
  }
  for (const width of [28, 30, 31]) {
    const text = renderDemo({ color: false, width });
    assert.equal(text.includes("npm:@goodali/pi- \\"), false, `${width} 列包名不能带续行符劈开`);
    assert.equal(text.includes("npm:@goodali/pi-"), true);
  }
});

test("pi-dispatch audit：参数原样透传给 session-audit", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-dispatch-audit-"));
  const path = join(dir, "s.jsonl");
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
    writeFileSync(path, lines.join("\n"), "utf8");
    const out = run(["audit", path, "--format", "codex", "--json"]);
    assert.equal(out.status, 0, out.stderr);
    const parsed = JSON.parse(out.stdout) as { deliverable: string };
    assert.equal(parsed.deliverable, "verified");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi-dispatch --help：同时说明 demo 与 audit", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^ {2}demo\s+/m);
  assert.match(help.stdout, /^ {2}audit\s+/m);
});
