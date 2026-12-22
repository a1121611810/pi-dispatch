import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
// `pi-dispatch demo`：装完第一眼。判词必须由真正的 audit() 算出，不是写死的文案。
// 每条对应 scripts/breakpoints.ts 的一条破坏点。
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { DEMO_HONEST_LOG, DEMO_LIAR_LOG, demoCaseOf, renderDemo } from "../src/bin/demo.ts";
import { displayWidth, stripAnsi } from "../src/bin/verdict-card.ts";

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

test("demo：默认输出两份样张、对不上明细与下一步命令，纯文本无 ANSI", () => {
  const out = run([]);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /判词 UNVERIFIED/);
  assert.match(out.stdout, /判词 VERIFIED/);
  assert.match(out.stdout, /✗ 改了 src\/lexer\.ts\s+收据里没有这次写入/);
  assert.match(out.stdout, /✗ 跑了 pnpm test（声称跑通）\s+收据里没有这条命令/);
  assert.match(out.stdout, /npx -p @goodali\/pi-dispatch session-audit/);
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
    assert.match(bad.stderr, /用法：/);
    assert.match(bad.stderr, /pi-dispatch: /);
  }
});

test("demo：窄宽度下每行都不超过宽度，样张标题与页脚会折行", () => {
  const text = renderDemo({ color: false, width: 48 });
  for (const row of text.split("\n")) {
    assert.ok(displayWidth(row) <= 48, `宽度 48 溢出（${displayWidth(row)} 列）：${row}`);
  }
  assert.match(text, /— 自述与收据对不上/);
  assert.match(
    text,
    /│ ◆ 判词 VERIFIED {2,}│/,
    "窄宽度下副标题放不下时横幅只留判词，不把词尾折到下一行",
  );
  assert.match(text, /本次 demo 全程由 audit\(\) 现场算出/);
  assert.equal(
    text.split("\n").some((line) => line.trimEnd().endsWith("<")),
    false,
  );
  assert.match(text, /<会话\.jsonl>/);
  const colored = renderDemo({ color: true, width: 48 });
  assert.equal(colored.includes("\u001b["), true);
  for (const row of colored.split("\n"))
    assert.ok(displayWidth(stripAnsi(row)) <= 48, `上色后溢出：${stripAnsi(row)}`);
});

test("demo：普通 24 行终端滚到底时，UNVERIFIED 判词和两条对不上仍在最后一屏", () => {
  const out = run(["--no-color"]);
  assert.equal(out.status, 0);
  const lines = out.stdout.split("\n");
  const tail = lines.slice(-24).join("\n");
  assert.match(tail, /判词 UNVERIFIED/);
  assert.match(tail, /✗ 改了 src\/lexer\.ts\s+收据里没有这次写入/);
  assert.match(tail, /✗ 跑了 pnpm test（声称跑通）\s+收据里没有这条命令/);
  assert.match(lines.slice(0, 24).join("\n"), /判词 VERIFIED/);
});
