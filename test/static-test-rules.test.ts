// 等价变异说明（mutator 对 scripts/static-test-rules.ts 内 maskComments 循环行 i < text.length 改 <=）：
// 多跑最后一次 i === text.length 时 ch 为 undefined，各分支只会往末尾追加空格或字面 "undefined"，
// 不会新增 .unref( 或 while( 匹配，也不引入换行改变行号，因此对 checkStaticRules 输出无影响。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { checkStaticRules, runStaticRulesCli } from "../scripts/static-test-rules.ts";

const R1_PREFLIGHT = "src/core/freehand-preflight.ts";
const R1_TREE = "src/core/process-tree.ts";
const R2_FILE = "src/core/freehand-skip.ts";
const CLEAN_PKG = JSON.stringify({
  scripts: { test: "node scripts/test.ts", fast: "node scripts/test.ts --tier pure" },
});

function run(files: Record<string, string> = {}, packageJsonText = CLEAN_PKG) {
  return checkStaticRules({ packageJsonText, files });
}

test("R1：合规（无 unref 或只在行注释里出现）0 违规；限定两个文件之外不查", () => {
  assert.equal(
    run({
      [R1_PREFLIGHT]: "const t = setTimeout(f, 10);\n// t.unref()\n",
      [R1_TREE]: "t.clear();\n",
    }).length,
    0,
  );
  assert.equal(run({ "src/core/other.ts": "t.unref();\n" }).length, 0);
});

test("R1：违规报出正确规则、文件与行号，message 写明根因与修法", () => {
  const v = run({
    [R1_PREFLIGHT]: "const t = 1;\nt.unref();\n",
    [R1_TREE]: "// ok\na.unref(); // 预算\n",
  });
  assert.equal(v.length, 2);
  assert.deepEqual(
    v.map((x) => [x.rule, x.file, x.line]),
    [
      ["R1", R1_PREFLIGHT, 2],
      ["R1", R1_TREE, 2],
    ],
  );
  assert.match(v[0]!.message, /Promise 在 settle 前随事件循环排空退出/);
  assert.match(v[0]!.message, /去掉 unref 并在 finally clearTimeout/);
});

test("R2：代码级 while 循环被报出且行号准确（含跨行 while\\s*( 与多行块注释后行号）", () => {
  const src = [
    "/* 头部",
    "   注释 while (true) 不算 */",
    "export function f(xs: number[]) {",
    "  while",
    "  (xs.length > 0) break;",
    "  while (false) {}",
    "}",
  ].join("\n");
  const v = run({ [R2_FILE]: src }).filter((x) => x.rule === "R2");
  assert.deepEqual(
    v.map((x) => x.line),
    [4, 6],
  );
  assert.ok(v.every((x) => x.file === R2_FILE && x.message.includes("定长 for...of")));
});

test("R2：注释与双引号/单引号/反引号字符串里的 while( 不误报", () => {
  const src = [
    "// while (x) {}",
    "/* while (y) {} */",
    "const a = \"while(\"; const b = 'while ('; const c = `while (`;",
    "const swallow = 1;",
  ].join("\n");
  assert.deepEqual(run({ [R2_FILE]: src }), []);
});

test("R1/R2 注释掩蔽边界：代码除号 / 不得被当块注释开头吞掉后续 while（杀 line 43 &&->||）", () => {
  const src = "const half = total / 2;\nwhile (half > 0) break;\n";
  const v = run({ [R2_FILE]: src }).filter((x) => x.rule === "R2");
  assert.deepEqual(
    v.map((x) => x.line),
    [2],
  );
  // 双保险：R1 文件里的除号后 .unref() 也绝不能被除号吞进注释漏报
  const r1 = run({ [R1_PREFLIGHT]: "const r = a / b;\nt.unref();\n" });
  assert.deepEqual(
    r1.map((x) => [x.rule, x.line]),
    [["R1", 2]],
  );
});

test("块注释正文含内部斜杠路径（a/b）不得提前退出块注释误报正文 while（杀 line 71 &&->||）", () => {
  const src = "/* 详见 docs/a/b 示例：while (假) 不算 */\nexport const ok = 1;\n";
  assert.deepEqual(run({ [R2_FILE]: src }), []);
});

test("R3：package.json scripts 裸 node --test 报出（含多空格），合规脚本与 nodetest 字样不报", () => {
  const bad = JSON.stringify(
    {
      scripts: {
        ok: "node scripts/test.ts",
        bad1: "node --test",
        bad2: "node   --test test/a.test.ts",
        alsoBad: "pnpm exec node --test",
      },
    },
    null,
    2,
  );
  const v = run({}, bad).filter((x) => x.rule === "R3");
  assert.equal(v.length, 3);
  assert.ok(
    v.every(
      (x) => x.file === "package.json" && x.line >= 3 && x.message.includes("node scripts/test.ts"),
    ),
  );
  const notMatch = JSON.stringify({ scripts: { x: "nodetest --test", y: "echo node-test" } });
  assert.deepEqual(run({}, notMatch), []);
});

test("R4：package.json 禁裸调 mutator、窄变异脚本必须经 Mac 沙箱包装，不误伤 mutation-audit 字样", () => {
  const badPkg = JSON.stringify({
    scripts: {
      full: "mutator --no-coverage src",
      sneaky: "cd src && mutator --lines 1",
      noSandbox: "node scripts/mutate-scoped.ts src/a.ts",
      ok1: "node scripts/macos-sandbox.ts -- node scripts/mutate-scoped.ts",
      ok2: "node scripts/mutation-audit.ts",
      ok3: "node scripts/test.ts",
    },
  });
  const v = run({}, badPkg).filter((x) => x.rule === "R4");
  assert.deepEqual(
    v.map((x) => x.message.slice(x.message.lastIndexOf("（"))),
    ["（脚本 full）", "（脚本 sneaky）", "（脚本 noSandbox）"],
  );
  const realViolations = run({}, readFileSync("package.json", "utf8")).filter(
    (x) => x.rule === "R4",
  );
  assert.deepEqual(realViolations, []);
});

test("package.json 非法 JSON 报 R3 配置错误；CLI 参数非法/JSON 坏退 2，违规退 1，合规退 0", () => {
  const v = run({}, "{ not json").filter((x) => x.rule === "R3");
  assert.equal(v.length, 1);
  assert.match(v[0]!.message, /JSON 解析失败/);

  assert.equal(runStaticRulesCli(["--bogus"], { err: () => {} }), 2);
  const map: Record<string, string> = {
    "package.json": "{",
    [R1_PREFLIGHT]: "",
    [R1_TREE]: "",
    [R2_FILE]: "",
  };
  assert.equal(runStaticRulesCli([], { readFile: (p) => map[p] ?? "", err: () => {} }), 2);

  const realFiles: Record<string, string> = {
    "package.json": readFileSync("package.json", "utf8"),
  };
  for (const f of [R1_PREFLIGHT, R1_TREE, R2_FILE]) realFiles[f] = readFileSync(f, "utf8");
  assert.equal(runStaticRulesCli([], { readFile: (p) => realFiles[p]!, err: () => {} }), 0);
  realFiles[R2_FILE] = "while (true) {}\n";
  const lines: string[] = [];
  assert.equal(
    runStaticRulesCli([], { readFile: (p) => realFiles[p]!, err: (s) => lines.push(s) }),
    1,
  );
  assert.ok(lines.some((l) => l.includes("[R2]")));
});
