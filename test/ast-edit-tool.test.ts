// ast_edit 工具（两阶段预览/写盘）与路径解析（文件/目录/glob、gitignore、上限、越界拒）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Lang } from "@ast-grep/napi";

import {
  isGlob,
  isIgnored,
  langOfPath,
  MAX_SCAN_ENTRIES,
  parseIgnoreLine,
  resolveTargets,
  walkFiles,
} from "../src/ast-edit/paths.ts";
import {
  AST_EDIT_DEFAULT_MAX_CHARS_PER_FILE,
  AST_EDIT_DEFAULT_MAX_FILES,
  AST_EDIT_DESCRIPTION,
  AST_EDIT_PARAMETERS,
  clipDiff,
  clipSampleLine,
  createAstEditSession,
  diffLines,
  planAstEdit,
  previewDiff,
  samplePairs,
} from "../src/ast-edit/tool.ts";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "ast-edit-tool-"));
}

function gitRepo(): string {
  const dir = tmpDir();
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

const RENAME_OP = [{ pat: "const $A = $B;", out: "let $A = $B;" }];

test("ast_edit：第一次只回摘要预览不落盘；带 resolve 第二次才写盘（响应压缩）", () => {
  const dir = tmpDir();
  const file = join(dir, "a.ts");
  writeFileSync(file, "const x = 1;\nconst y = 2;\n", "utf8");
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  const preview = session.execute({ ops: RENAME_OP, paths: ["a.ts"] });
  assert.equal(preview.ok, true);
  assert.equal(preview.phase, "preview");
  assert.equal(preview.replaced, 2);
  const files = preview.files as Array<{
    path: string;
    replaced: number;
    samples: Array<{ before: string; after: string }>;
  }>;
  assert.deepEqual(
    files[0]!.samples,
    [
      { before: "const x = 1;", after: "let x = 1;" },
      { before: "const y = 2;", after: "let y = 2;" },
    ],
    "默认摘要带 1–2 条单行改动示例，不回整份 diff",
  );
  assert.equal("diff" in files[0]!, false, "默认不回 diff");
  assert.equal("samplesTruncated" in preview, false, "1 个文件两条示例都放得下");
  assert.equal(typeof preview.hint, "string");
  assert.equal(readFileSync(file, "utf8"), "const x = 1;\nconst y = 2;\n", "预览不落盘");

  const applied = session.execute({ resolve: "预览已核对" });
  assert.deepEqual(applied, {
    ok: true,
    phase: "applied",
    resolve: "预览已核对",
    writtenCount: 1,
    replaced: 2,
  });
  assert.equal(readFileSync(file, "utf8"), "let x = 1;\nlet y = 2;\n");
});

test("ast_edit：samples 单行示例——替换/插入/删除各自成对，最多 2 条", () => {
  const dir = tmpDir();
  writeFileSync(
    join(dir, "multi.ts"),
    "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n",
    "utf8",
  );
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  const preview = session.execute({ ops: RENAME_OP, paths: ["multi.ts"] });
  assert.deepEqual(
    (preview.files as Array<{ samples: unknown }>)[0]!.samples,
    [
      { before: "const a = 1;", after: "let a = 1;" },
      { before: "const b = 2;", after: "let b = 2;" },
    ],
    "最多 2 条示例",
  );

  writeFileSync(join(dir, "ins.ts"), "function keep() {}\n", "utf8");
  const inserted = session.execute({
    ops: [{ pat: "function keep() {}", out: "function keep() {}\nfunction added() {}" }],
    paths: ["ins.ts"],
  });
  assert.deepEqual((inserted.files as Array<{ samples: unknown }>)[0]!.samples, [
    { before: "", after: "function added() {}" },
  ]);

  writeFileSync(join(dir, "del.ts"), "keep();\nconsole.log(1);\n", "utf8");
  const deleted = session.execute({
    ops: [{ pat: "console.log($A);", out: "" }],
    paths: ["del.ts"],
  });
  assert.deepEqual((deleted.files as Array<{ samples: unknown }>)[0]!.samples, [
    { before: "console.log(1);", after: "" },
  ]);
});

test("ast_edit：samplePairs 按变化块配对、最多 2 条；clipSampleLine 160 字符边界", () => {
  assert.deepEqual(samplePairs("a\nb\n", "A\nB\n"), [
    { before: "a", after: "A" },
    { before: "b", after: "B" },
  ]);
  assert.deepEqual(samplePairs("a\nx\nb\n", "a\nb\n"), [{ before: "x", after: "" }]);
  assert.deepEqual(samplePairs("a\nb\n", "a\nx\nb\n"), [{ before: "", after: "x" }]);
  assert.deepEqual(samplePairs("a\nb\nc\n", "A\nB\nC\n"), [
    { before: "a", after: "A" },
    { before: "b", after: "B" },
  ]);
  assert.deepEqual(samplePairs("same\n", "same\n"), []);
  // 两个变化块：第一块 1 条 + 第二块 2 条 ⇒ 仍最多 2 条
  assert.deepEqual(samplePairs("a\ns1\ns2\ns3\nb\nc\n", "A\ns1\ns2\ns3\nB\nC\n"), [
    { before: "a", after: "A" },
    { before: "b", after: "B" },
  ]);

  const exact = "x".repeat(160);
  assert.equal(clipSampleLine(exact), exact, "恰好 160 不截");
  const clipped = clipSampleLine(`${exact}y`);
  assert.equal(clipped.length, 160);
  assert.ok(clipped.endsWith("…"));

  const dir = tmpDir();
  const longLine = `const value = "${"z".repeat(200)}";`;
  writeFileSync(join(dir, "long.ts"), `${longLine}\n`, "utf8");
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  const preview = session.execute({
    ops: [{ pat: "const $A = $B;", out: "let $A = $B;" }],
    paths: ["long.ts"],
  });
  const samples = (
    preview.files as Array<{ samples: Array<{ before: string; after: string }> }>
  )[0]!.samples;
  assert.equal(samples.length, 1);
  assert.equal(samples[0]!.before.length, 160);
  assert.ok(samples[0]!.before.endsWith("…"));
  assert.ok(samples[0]!.after.length <= 160);
});

test("ast_edit：每文件示例预算放不下时省略示例并置 samplesTruncated", () => {
  const dir = tmpDir();
  for (let f = 0; f < 10; f += 1) {
    const longLine = `const v${f} = "${"y".repeat(280)}";`;
    writeFileSync(join(dir, `f${f}.ts`), `${longLine}\n`, "utf8");
  }
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 100_000 });
  const preview = session.execute({ ops: RENAME_OP, paths: ["."] });
  assert.equal(preview.ok, true);
  assert.equal(preview.samplesTruncated, true);
  const files = preview.files as Array<{ samples: unknown[] }>;
  assert.ok(
    files.every((file) => file.samples.length === 0),
    "10 文件均分预算放不下 160+160 的示例 ⇒ 只能省略",
  );
  const wire = JSON.stringify(preview);
  assert.ok(wire.length < 3000, `省略示例后响应仍小（${wire.length}）`);
});

test("ast_edit：示例预算恰好等于一条示例 JSON 长度时保留它（每文件预算边界）", () => {
  // 88 个文件 ⇒ 每文件预算 floor(3000/88)=34；两行改动的单条示例数组 JSON 恰为 34
  const sample = { before: "a();", after: "x();" };
  const budget = Math.floor(3000 / 88);
  assert.equal(JSON.stringify([sample]).length, budget, "夹具：单条示例数组长度恰好等于每文件预算");
  const dir = tmpDir();
  for (let f = 0; f < 88; f += 1) {
    writeFileSync(join(dir, `f${String(f).padStart(2, "0")}.ts`), "a();\nb();\n", "utf8");
  }
  const session = createAstEditSession({ cwd: dir, maxFiles: 1000, maxCharsPerFile: 10_000 });
  const preview = session.execute({
    ops: [
      { pat: "a();", out: "x();" },
      { pat: "b();", out: "y();" },
    ],
    paths: ["."],
  });
  assert.equal(preview.ok, true);
  const files = preview.files as Array<{ samples: unknown[] }>;
  assert.equal(files.length, 88);
  assert.ok(
    files.every((file) => file.samples.length === 1),
    "预算恰好够 1 条示例 ⇒ 保留 1 条且不超（预算多算/少算都会变 0 或 2）",
  );
  assert.equal(preview.samplesTruncated, true);
  const wire = JSON.stringify(preview);
  const samplesChars = files.reduce((sum, file) => sum + JSON.stringify(file.samples).length, 0);
  assert.ok(samplesChars <= 3000, `samples 总字符受 3000 预算约束（${samplesChars}）`);
  assert.ok(wire.length <= 7000, `摘要总响应受控（${wire.length}，含 88 条路径摘要）`);
});

test("ast_edit：diff:true 才回行级 diff（变化行 ± 上下文，远处没改的行不进响应）", () => {
  const dir = tmpDir();
  const file = join(dir, "a.ts");
  const lines = [
    "const keep1 = 0;",
    "const keep2 = 0;",
    "const keep3 = 0;",
    "const target = 1;",
    "const keep4 = 0;",
    "const keep5 = 0;",
    "const keep6 = 0;",
  ];
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  const preview = session.execute({
    ops: [{ pat: "const target = $V;", out: "const target = $V + 1;" }],
    paths: ["a.ts"],
    diff: true,
  });
  assert.equal(preview.ok, true);
  const files = preview.files as Array<{ path: string; diff: string; replaced: number }>;
  assert.equal("samples" in files[0]!, false, "diff:true 分支不带 samples");
  const diff = files[0]!.diff;
  assert.match(diff, /-const target = 1;/);
  assert.match(diff, /\+const target = 1 \+ 1;/);
  assert.match(diff, / const keep3 = 0;/, "变化行前面带一行上下文");
  assert.match(diff, / const keep4 = 0;/, "变化行后面带一行上下文");
  assert.ok(!diff.includes("keep1"), "远处没改的行不进 diff（不贴整份文件）");
  assert.ok(!diff.includes("keep6"));
  assert.ok(!JSON.stringify(preview).includes("keep1"));

  // diff 只认布尔 true：字符串 / false / 不传都不回 diff
  for (const bad of [undefined, false, "true", 1]) {
    const summary = session.execute({
      ops: RENAME_OP,
      paths: ["a.ts"],
      ...(bad === undefined ? {} : { diff: bad }),
    });
    const first = (summary.files as Array<Record<string, unknown>>)[0]!;
    assert.equal("diff" in first, false, `diff=${String(bad)} 不该回 diff`);
  }
});

test("ast_edit：diff:true 的多个不相邻变化块用 @@ 分开", () => {
  const dir = tmpDir();
  const lines = Array.from({ length: 9 }, (_, i) => `const v${i} = ${i};`);
  writeFileSync(join(dir, "a.ts"), `${lines.join("\n")}\n`, "utf8");
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  const preview = session.execute({
    ops: [
      { pat: "const v0 = $V;", out: "const changed0 = $V;" },
      { pat: "const v8 = $V;", out: "const changed8 = $V;" },
    ],
    paths: ["a.ts"],
    diff: true,
  });
  assert.equal(preview.ok, true);
  const diff = (preview.files as Array<{ diff: string }>)[0]!.diff;
  assert.equal(
    diff.split("\n").filter((line) => line === "@@").length,
    2,
    "两个不相邻的变化块两个 @@",
  );
  assert.match(diff, /-const v0 = 0;/);
  assert.match(diff, /-const v8 = 8;/);
  assert.match(diff, / const v1 = 1;/);
  assert.match(diff, / const v7 = 7;/);
  assert.ok(!diff.includes("v4"), "中间没改的行不进 diff");
});

test("ast_edit：diff 且 identity 改写（文本没变）⇒ 该文件 diff 为空串、不标截断", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "a.ts"), "const x = 1;\n", "utf8");
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  const preview = session.execute({
    ops: [{ pat: "const $A = $B;", out: "const $A = $B;" }],
    paths: ["a.ts"],
    diff: true,
  });
  assert.deepEqual((preview.files as Array<Record<string, unknown>>)[0], {
    path: "a.ts",
    replaced: 1,
    diff: "",
  });
  assert.equal("diffTruncated" in preview, false);
});

test("ast_edit：diff 单文件上限 2000 字符，截断标 …truncated", () => {
  const dir = tmpDir();
  const lines = Array.from({ length: 300 }, (_, i) => `const line${i} = ${i};`);
  writeFileSync(join(dir, "big.ts"), `${lines.join("\n")}\n`, "utf8");
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 100_000 });
  const preview = session.execute({ ops: RENAME_OP, paths: ["big.ts"], diff: true });
  const files = preview.files as Array<{ diff: string }>;
  assert.equal(files[0]!.diff.length, 2000, "单文件 diff 上限 2000 字符");
  assert.ok(files[0]!.diff.endsWith("…truncated"));
  assert.equal(preview.diffTruncated, true);
  assert.ok(!JSON.stringify(preview).includes("line299"), "截断后的内容不进响应");
});

test("ast_edit：diff 总量上限 16000 字符，超出的文件只标 …truncated", () => {
  const dir = tmpDir();
  for (let f = 0; f < 20; f += 1) {
    const lines = Array.from({ length: 120 }, (_, i) => `const f${f}l${i} = ${i};`);
    writeFileSync(join(dir, `f${f}.ts`), `${lines.join("\n")}\n`, "utf8");
  }
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 100_000 });
  const preview = session.execute({ ops: RENAME_OP, paths: ["."], diff: true });
  assert.equal(preview.ok, true);
  const files = preview.files as Array<{ path: string; diff: string }>;
  assert.equal(files.length, 20);
  assert.equal(preview.diffTruncated, true);
  const markers = files.filter((file) => file.diff === "…truncated");
  assert.equal(markers.length, 12, "8 个文件吃满 16000 字符后，其余只标截断");
  const total = files.reduce(
    (sum, file) => sum + (file.diff === "…truncated" ? 0 : file.diff.length),
    0,
  );
  assert.ok(total <= 16_000, "diff 总字符不超过 16000");
});

test("ast_edit：40 文件 / 170 处替换的摘要预览带单行示例且压到 6000 字符内", () => {
  const dir = tmpDir();
  mkdirSync(join(dir, "src", "modules"), { recursive: true });
  let totalChars = 0;
  let totalReplaced = 0;
  for (let f = 0; f < 40; f += 1) {
    const count = f < 30 ? 4 : 5; // 30×4 + 10×5 = 170
    const lines: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      lines.push(
        i < count ? `const v${f}_${i} = ${i};` : `function fn${f}_${i}() { return ${i}; }`,
      );
    }
    const content = `${lines.join("\n")}\n`;
    totalChars += content.length;
    totalReplaced += count;
    writeFileSync(
      join(dir, "src", "modules", `mod-${String(f).padStart(2, "0")}.ts`),
      content,
      "utf8",
    );
  }
  assert.equal(totalReplaced, 170);
  assert.ok(totalChars > 23_000, `源文件合计约 23k 字符（实际 ${totalChars}）`);
  const session = createAstEditSession({ cwd: dir, maxFiles: 1000, maxCharsPerFile: 100_000 });
  const summary = session.execute({ ops: RENAME_OP, paths: ["src"] });
  assert.equal(summary.ok, true);
  assert.equal(summary.replaced, 170);
  const wire = JSON.stringify(summary);
  assert.ok(
    wire.length <= 6000,
    `摘要响应 ${wire.length} 字符应 ≤ 6000（源文件合计 ${totalChars} 字符）`,
  );
  assert.ok(wire.length > 1960, "带单行示例后比纯摘要大（但仍受 6k 预算约束）");
  assert.deepEqual(Object.keys(summary).sort(), [
    "files",
    "hint",
    "ok",
    "phase",
    "replaced",
    "samplesTruncated",
  ]);
  const files = summary.files as Array<{
    path: string;
    replaced: number;
    samples: Array<{ before: string; after: string }>;
  }>;
  assert.equal(files.length, 40);
  assert.deepEqual(Object.keys(files[0]!).sort(), ["path", "replaced", "samples"]);
  assert.ok(
    files.every((file) => file.samples.length >= 1 && file.samples.length <= 2),
    "每文件至少 1 条示例",
  );
  assert.deepEqual(files[0]!.samples[0], { before: "const v0_0 = 0;", after: "let v0_0 = 0;" });
  assert.equal(summary.samplesTruncated, true, "40 文件均分预算只放得下每文件 1 条 ⇒ 标省略");
});

test("ast_edit：工具描述 ≤200 字符，参数描述各一句（含 diff 参数），描述+schema 已瘦身", () => {
  assert.ok(
    AST_EDIT_DESCRIPTION.length <= 200,
    `工具描述 ${AST_EDIT_DESCRIPTION.length} 字符应 ≤ 200`,
  );
  assert.match(AST_EDIT_DESCRIPTION, /resolve/);
  assert.match(AST_EDIT_DESCRIPTION, /diff:true/);
  assert.match(AST_EDIT_DESCRIPTION, /stalePreview/);
  const props = AST_EDIT_PARAMETERS.properties;
  assert.ok("diff" in props);
  assert.equal(props.diff.type, "boolean");
  for (const [name, prop] of Object.entries(props)) {
    assert.ok(typeof prop.description === "string" && prop.description.length > 0, name);
    assert.equal(prop.description.includes("\n"), false, `${name} 描述是一句`);
  }
  const total = AST_EDIT_DESCRIPTION.length + JSON.stringify(AST_EDIT_PARAMETERS).length;
  assert.ok(total <= 900, `描述+schema ${total} 字符应 ≤ 900（压缩前约 1.4k）`);
});

test("ast_edit：stalePreview——预览后命中数变了 ⇒ resolve 拒绝写盘", () => {
  const dir = tmpDir();
  const file = join(dir, "a.ts");
  writeFileSync(file, "const x = 1;\n", "utf8");
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  assert.equal(session.execute({ ops: RENAME_OP, paths: ["a.ts"] }).ok, true);
  // 预览后被外部改动：多了一条会命中的声明 ⇒ 重跑 replaced 2 ≠ 预览 1
  writeFileSync(file, "const x = 1;\nconst z = 3;\n", "utf8");
  const applied = session.execute({ resolve: "写盘" });
  assert.equal(applied.ok, false);
  assert.equal(applied.reason, "stalePreview");
  assert.match(String(applied.message), /预览过期/);
  assert.equal(readFileSync(file, "utf8"), "const x = 1;\nconst z = 3;\n", "拒绝时不许写半个文件");
});

test("ast_edit：stalePreview——预览后命中消失/文件被删 ⇒ resolve 也拒", () => {
  const dir = tmpDir();
  const gone = join(dir, "gone.ts");
  writeFileSync(gone, "const x = 1;\n", "utf8");
  const s1 = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  assert.equal(s1.execute({ ops: RENAME_OP, paths: ["gone.ts"] }).ok, true);
  writeFileSync(gone, "function untouched() {}\n", "utf8");
  const noMatch = s1.execute({ resolve: "写盘" });
  assert.equal(noMatch.ok, false);
  assert.equal(noMatch.reason, "stalePreview");

  const deleted = join(dir, "deleted.ts");
  writeFileSync(deleted, "const x = 1;\n", "utf8");
  const s2 = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  assert.equal(s2.execute({ ops: RENAME_OP, paths: ["deleted.ts"] }).ok, true);
  unlinkSync(deleted);
  const missing = s2.execute({ resolve: "写盘" });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "stalePreview");
});

test("ast_edit：没有预览就 resolve ⇒ no-proposal；坏参数与怪形状 fail-closed", () => {
  const dir = tmpDir();
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  const none = session.execute({ resolve: "写" });
  assert.equal(none.ok, false);
  assert.equal(none.reason, "no-proposal");
  for (const bad of [
    {},
    { ops: [], paths: ["a.ts"] },
    { ops: [{ pat: "", out: "x" }], paths: ["a.ts"] },
    { ops: [{ pat: "x" }], paths: ["a.ts"] },
    { ops: [null], paths: ["a.ts"] },
    { ops: [[]], paths: ["a.ts"] },
    { ops: ["x"], paths: ["a.ts"] },
    { ops: [5], paths: ["a.ts"] },
    { ops: [Object.assign([], RENAME_OP[0])], paths: ["a.ts"] },
    { ops: [null, null], paths: ["a.ts"] },
    { ops: RENAME_OP, paths: [] },
    { ops: RENAME_OP, paths: [""] },
    { ops: RENAME_OP, paths: [123] },
  ]) {
    const result = session.execute(bad);
    assert.equal(result.ok, false, JSON.stringify(bad));
    assert.equal(result.reason, "bad-args", JSON.stringify(bad));
  }
  // 怪形状的入参（null / 原始值 / 带属性的数组）：不崩、按坏参数拒
  for (const raw of [null, undefined, "x", 5, [], Object.assign([], { resolve: "r" })]) {
    const result = session.execute(raw);
    assert.equal(result.ok, false, String(raw));
    assert.equal(result.reason, "bad-args", String(raw));
  }
  // resolve 是空白 ⇒ 不当第二阶段
  const blank = session.execute({ resolve: "   " });
  assert.equal(blank.ok, false);
  assert.equal(blank.reason, "bad-args");
  // 预览阶段失败（no-match）的错误原样回给调用方
  writeFileSync(join(dir, "a.ts"), "function f() {}\n", "utf8");
  const failed = session.execute({ ops: RENAME_OP, paths: ["a.ts"] });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "no-match");
});

test("ast_edit：目录与 glob 只收支持语言的文件，.gitignore 忽略的不收", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, ".gitignore"), "ignored.ts\n", "utf8");
  writeFileSync(join(dir, "a.ts"), "const a = 1;\n", "utf8");
  writeFileSync(join(dir, "ignored.ts"), "const b = 2;\n", "utf8");
  writeFileSync(join(dir, "note.md"), "const c = 3;\n", "utf8");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "b.ts"), "const d = 4;\n", "utf8");
  mkdirSync(join(dir, "single"));
  writeFileSync(join(dir, "single", "only.ts"), "const e = 5;\n", "utf8");
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "readme.md"), "no code", "utf8");
  const runtime = { cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 };
  const planned = planAstEdit(runtime, RENAME_OP, ["."]);
  assert.equal(planned.ok, true);
  if (planned.ok) {
    assert.deepEqual(
      planned.proposal.files.map((file) => file.path),
      ["a.ts", "single/only.ts", "sub/b.ts"],
    );
    assert.equal(planned.proposal.replaced, 3);
  }
  // glob 同样走这个名单；"**/*" 不许把非支持语言一起收进来
  for (const glob of ["**/*.ts", "**/*", "./*.ts"]) {
    const globbed = planAstEdit(runtime, RENAME_OP, [glob]);
    assert.equal(globbed.ok, true, glob);
    if (globbed.ok) {
      const paths = globbed.proposal.files.map((file) => file.path);
      if (glob === "./*.ts") assert.deepEqual(paths, ["a.ts"]);
      else assert.deepEqual(paths, ["a.ts", "single/only.ts", "sub/b.ts"]);
    }
  }
  // 目录里只有单个文件也收（不误报 not-found）
  const single = resolveTargets(dir, ["single"], 100);
  assert.equal(single.ok, true);
  if (single.ok) assert.deepEqual(single.files, ["single/only.ts"]);
  // 目录里没有支持的文件 ⇒ not-found（ok:false）
  const docsOnly = resolveTargets(dir, ["docs"], 100);
  assert.equal(docsOnly.ok, false);
  if (!docsOnly.ok) assert.equal(docsOnly.reason, "not-found");
});

test("ast_edit：没有文件命中 ⇒ no-match；pattern 非法/重叠/坏语法硬拒绝", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "a.ts"), "function f() {}\n", "utf8");
  const runtime = { cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 };
  const noMatch = planAstEdit(runtime, RENAME_OP, ["a.ts"]);
  assert.equal(noMatch.ok, false);
  if (!noMatch.ok) assert.equal(noMatch.reason, "no-match");
  const invalid = planAstEdit(runtime, [{ pat: "function (", out: "x" }], ["a.ts"]);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.reason, "pattern-invalid");
  writeFileSync(join(dir, "b.ts"), "const x = a + b + c;\n", "utf8");
  const overlap = planAstEdit(runtime, [{ pat: "$A + $B", out: "add($A, $B)" }], ["b.ts"]);
  assert.equal(overlap.ok, false);
  if (!overlap.ok) assert.equal(overlap.reason, "ambiguous");
  writeFileSync(join(dir, "c.ts"), "const x = 1;\n", "utf8");
  const parseErr = planAstEdit(runtime, [{ pat: "const $A = $B", out: "const $A = ;" }], ["c.ts"]);
  assert.equal(parseErr.ok, false);
  if (!parseErr.ok) assert.equal(parseErr.reason, "parse-error");
});

test("ast_edit：超过 maxCharsPerFile / maxFiles 都拒绝；恰好到上限能收；读不了报 read-error", () => {
  const dir = tmpDir();
  const content = "const x = 1;\n";
  writeFileSync(join(dir, "a.ts"), content, "utf8");
  const exact = planAstEdit(
    { cwd: dir, maxFiles: 100, maxCharsPerFile: content.length },
    RENAME_OP,
    ["a.ts"],
  );
  assert.equal(exact.ok, true, "恰好等于 maxCharsPerFile 不算超");
  const tooBig = planAstEdit(
    { cwd: dir, maxFiles: 100, maxCharsPerFile: content.length - 1 },
    RENAME_OP,
    ["a.ts"],
  );
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.reason, "too-large");
  const tooMany = planAstEdit({ cwd: dir, maxFiles: 1, maxCharsPerFile: 10_000 }, RENAME_OP, [
    "a.ts",
    "a.ts",
  ]);
  assert.equal(tooMany.ok, true, "去重后 1 个文件不超 limit");
  writeFileSync(join(dir, "b.ts"), "const y = 2;\n", "utf8");
  const exceeded = planAstEdit({ cwd: dir, maxFiles: 1, maxCharsPerFile: 10_000 }, RENAME_OP, [
    ".",
  ]);
  assert.equal(exceeded.ok, false);
  if (!exceeded.ok) assert.equal(exceeded.reason, "too-many-files");

  const locked = join(dir, "locked.ts");
  writeFileSync(locked, "const z = 3;\n", "utf8");
  chmodSync(locked, 0o000);
  try {
    const unreadable = planAstEdit(
      { cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 },
      RENAME_OP,
      ["locked.ts"],
    );
    assert.equal(unreadable.ok, false);
    if (!unreadable.ok) assert.equal(unreadable.reason, "read-error");
  } finally {
    chmodSync(locked, 0o644);
  }
});

test("paths：cwd 之外的路径（绝对与 ../ 逃逸）与空路径一律拒绝", () => {
  const dir = tmpDir();
  const outside = resolveTargets(dir, ["../outside.ts"], 100);
  assert.equal(outside.ok, false);
  if (!outside.ok) assert.equal(outside.reason, "outside-cwd");
  const absolute = resolveTargets(dir, ["/etc/passwd"], 100);
  assert.equal(absolute.ok, false);
  if (!absolute.ok) assert.equal(absolute.reason, "outside-cwd");
  const blank = resolveTargets(dir, ["   "], 100);
  assert.equal(blank.ok, false);
  if (!blank.ok) assert.equal(blank.reason, "not-found");
});

test("paths：文件/目录/glob 解析的负向与扩展名映射", () => {
  const dir = tmpDir();
  assert.equal(langOfPath("a.ts"), Lang.TypeScript);
  assert.equal(langOfPath("a.mts"), Lang.TypeScript);
  assert.equal(langOfPath("a.tsx"), Lang.Tsx);
  assert.equal(langOfPath("a.js"), Lang.JavaScript);
  assert.equal(langOfPath("a.css"), Lang.Css);
  assert.equal(langOfPath("a.html"), Lang.Html);
  assert.equal(langOfPath("a.md"), undefined);
  assert.equal(langOfPath("noext"), undefined);
  assert.equal(langOfPath(".ts"), Lang.TypeScript, "dot 在 0 的隐藏文件名按扩展名认");
  assert.equal(isGlob("src/**/*.ts"), true);
  assert.equal(isGlob("src/a.ts"), false);

  const missing = resolveTargets(dir, ["nope.ts"], 100);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, "not-found");
  const emptyGlob = resolveTargets(dir, ["**/*.ts"], 100);
  assert.equal(emptyGlob.ok, false);
  if (!emptyGlob.ok) assert.equal(emptyGlob.reason, "not-found");
  writeFileSync(join(dir, "readme.md"), "x", "utf8");
  const unsupported = resolveTargets(dir, ["readme.md"], 100);
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) assert.equal(unsupported.reason, "unsupported");
  // 既不是普通文件也不是目录（FIFO）⇒ unsupported
  const fifo = join(dir, "pipe.ts");
  execFileSync("mkfifo", [fifo]);
  const notRegular = resolveTargets(dir, ["pipe.ts"], 100);
  assert.equal(notRegular.ok, false);
  if (!notRegular.ok) assert.equal(notRegular.reason, "unsupported");
});

test("paths：.gitignore 规则解析与匹配（目录规则、取反、锚定、嵌套 base）", () => {
  const rules = [
    parseIgnoreLine("# 注释", ""),
    parseIgnoreLine("", ""),
    parseIgnoreLine("dist/", ""),
    parseIgnoreLine("*.log", ""),
    parseIgnoreLine("!keep.log", ""),
    parseIgnoreLine("/root-only.txt", ""),
  ].filter((rule) => rule !== undefined);
  assert.equal(rules.length, 4);
  assert.equal(isIgnored("dist/a.js", false, rules), true);
  assert.equal(isIgnored("nested/dist/a.js", false, rules), true);
  assert.equal(isIgnored("dist", true, rules), true);
  assert.equal(isIgnored("distfile", false, rules), false);
  assert.equal(isIgnored("a.log", false, rules), true);
  assert.equal(isIgnored("nested/a.log", false, rules), true);
  assert.equal(isIgnored("keep.log", false, rules), false, "取反规则覆盖前面");
  assert.equal(isIgnored("root-only.txt", false, rules), true);
  assert.equal(isIgnored("sub/root-only.txt", false, rules), false, "前导 / 锚定根目录");
  // 目录规则不误伤同名文件
  const dirRule = parseIgnoreLine("x.ts/", "");
  assert.ok(dirRule);
  assert.equal(isIgnored("x.ts", false, [dirRule!]), false);
  assert.equal(isIgnored("x.ts", true, [dirRule!]), true);
  // 带斜杠的规则锚定在 base 下（不匹配更深的同尾路径）
  const anchored = parseIgnoreLine("sub/secret.ts", "");
  assert.ok(anchored);
  assert.equal(isIgnored("sub/secret.ts", false, [anchored!]), true);
  assert.equal(isIgnored("x/sub/secret.ts", false, [anchored!]), false);
  // 嵌套 .gitignore：base 限制作用范围，切片偏移要对
  const nested = parseIgnoreLine("src/x.ts", "packages/a");
  assert.ok(nested);
  assert.equal(isIgnored("packages/a/src/x.ts", false, [nested!]), true);
  assert.equal(isIgnored("packages/b/src/x.ts", false, [nested!]), false);
  assert.equal(isIgnored("src/x.ts", false, [nested!]), false);
});

test("paths：walkFiles 跳过符号链接/忽略项、容忍读不了的目录、条目上限可验红", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "b.ts"), "const b = 1;\n", "utf8");
  writeFileSync(join(dir, "a.ts"), "const a = 1;\n", "utf8");
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "HEAD"), "x", "utf8");
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "node_modules", "dep.ts"), "x", "utf8");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n", "utf8");
  symlinkSync(join(dir, "a.ts"), join(dir, "link.ts"));
  const walked = walkFiles(dir);
  assert.equal(walked.ok, true);
  if (walked.ok) {
    assert.deepEqual(walked.files, [".gitignore", "a.ts", "b.ts"]);
    assert.ok(!walked.files.some((file) => file.startsWith(".git/")));
    assert.ok(!walked.files.some((file) => file.startsWith("node_modules/")));
  }
  // 读不了（路径是文件不是目录）⇒ 当空目录，不炸
  const notDir = walkFiles(join(dir, "a.ts"));
  assert.equal(notDir.ok, true);
  if (notDir.ok) assert.deepEqual(notDir.files, []);
  // 条目上限边界：恰好 N 个条目能走完，少一个就报错
  const two = tmpDir();
  writeFileSync(join(two, "a.ts"), "const a = 1;\n", "utf8");
  writeFileSync(join(two, "b.ts"), "const b = 1;\n", "utf8");
  const exact = walkFiles(two, 2);
  assert.equal(exact.ok, true);
  if (exact.ok) assert.deepEqual(exact.files, ["a.ts", "b.ts"]);
  const over = walkFiles(two, 1);
  assert.equal(over.ok, false);
  // 嵌套目录里撞上限：递归返回 false 要冒到顶层
  const nested = tmpDir();
  mkdirSync(join(nested, "sub"));
  writeFileSync(join(nested, "sub", "a.ts"), "const a = 1;\n", "utf8");
  writeFileSync(join(nested, "sub", "b.ts"), "const b = 1;\n", "utf8");
  assert.equal(walkFiles(nested, 3).ok, true);
  const nestedOver = walkFiles(nested, 2);
  assert.equal(nestedOver.ok, false);
});

test("paths：walkFiles 对目录规则与同名文件的区别（被忽略目录不进去、同名文件要收）", () => {
  // 被忽略的目录不该被走进去（里面的 .gitignore 取反规则不该生效）
  const dir = tmpDir();
  writeFileSync(join(dir, ".gitignore"), "ignored/\nkeep-name.ts/\n", "utf8");
  writeFileSync(join(dir, "a.ts"), "const a = 1;\n", "utf8");
  writeFileSync(join(dir, "keep-name.ts"), "const k = 1;\n", "utf8");
  mkdirSync(join(dir, "ignored"));
  writeFileSync(join(dir, "ignored", ".gitignore"), "!inner.ts\n", "utf8");
  writeFileSync(join(dir, "ignored", "inner.ts"), "const i = 1;\n", "utf8");
  const walked = walkFiles(dir);
  assert.equal(walked.ok, true);
  if (walked.ok) {
    assert.deepEqual(walked.files, [".gitignore", "a.ts", "keep-name.ts"]);
  }
});

test("paths：git 仓库走 git ls-files（.git/info/exclude 生效、删了的已跟踪文件不算）", () => {
  const repo = gitRepo();
  writeFileSync(join(repo, ".gitignore"), "ignored.ts\n", "utf8");
  writeFileSync(join(repo, "a.ts"), "const a = 1;\n", "utf8");
  writeFileSync(join(repo, "ignored.ts"), "const i = 1;\n", "utf8");
  writeFileSync(join(repo, "secret.ts"), "const s = 1;\n", "utf8");
  writeFileSync(join(repo, ".git", "info", "exclude"), "secret.ts\n", "utf8");
  mkdirSync(join(repo, "sub"));
  writeFileSync(join(repo, "sub", "b.ts"), "const b = 1;\n", "utf8");
  // 已暂存但工作区已删的文件：git ls-files --cached 仍列它，但盘上不在 ⇒ 不算
  writeFileSync(join(repo, "deleted.ts"), "const d = 1;\n", "utf8");
  execFileSync("git", ["add", "deleted.ts"], { cwd: repo });
  rmSync(join(repo, "deleted.ts"));

  const dirTarget = resolveTargets(repo, ["."], 100);
  assert.equal(dirTarget.ok, true);
  if (dirTarget.ok) assert.deepEqual(dirTarget.files, ["a.ts", "sub/b.ts"]);
  const globTarget = resolveTargets(repo, ["**/*.ts"], 100);
  assert.equal(globTarget.ok, true);
  if (globTarget.ok) assert.deepEqual(globTarget.files, ["a.ts", "sub/b.ts"]);

  // 扫描上限：git 清单也受 maxScanEntries 约束（边界可验红）
  const listed = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: repo, encoding: "utf8" },
  )
    .split("\0")
    .filter((name) => name !== "").length;
  const exact = resolveTargets(repo, ["."], 100, listed);
  assert.equal(exact.ok, true, "git 清单恰好等于上限不算超");
  const gitOver = resolveTargets(repo, ["."], 100, listed - 1);
  assert.equal(gitOver.ok, false);
  if (!gitOver.ok) assert.equal(gitOver.reason, "scan-limit");
  const globOver = resolveTargets(repo, ["**/*.ts"], 100, listed - 1);
  assert.equal(globOver.ok, false);
  if (!globOver.ok) assert.equal(globOver.reason, "scan-limit");
});

test("ast_edit：previewDiff 只列变化行（±1 行上下文），覆盖增/删/替换与多块", () => {
  assert.equal(previewDiff("x", "x"), "", "相同内容为空串");
  // 替换
  const replaced = previewDiff("a\nb\nc\n", "a\nB\nc\n");
  assert.equal(replaced, "@@\n a\n-b\n+B\n c", "只带前后各 1 行上下文");
  // 开头改动：没有前上下文
  const atStart = previewDiff("a\nb\n", "A\nb\n");
  assert.equal(atStart, "@@\n-a\n+A\n b");
  // 开头删除：只有 - 行 + 后上下文
  assert.equal(previewDiff("a\nb\n", "b\n"), "@@\n-a\n b");
  // 纯插入（只多 + 行）
  const inserted = previewDiff("a\nb\n", "a\nx\nb\n");
  assert.match(inserted, /\+x/);
  assert.ok(!inserted.includes("-x"), "插入不产删除行");
  // 纯删除（只多 - 行）
  const deleted = previewDiff("a\nb\nc\n", "a\nc\n");
  assert.match(deleted, /-b/);
  assert.ok(!deleted.includes("+"), "删除不产新增行");
  // 中间连续替换保持行序：先 - 后 +
  const order = previewDiff("a\nb\n", "a\nB\n");
  assert.ok(order.indexOf("-b") < order.indexOf("+B"), "删除行在新增行之前");
  // 多块：相距超过 2 行上下文则分块
  const multi = previewDiff("1\n2\n3\n4\n5\n6\n7\n8\n9\n", "1\nX\n3\n4\n5\n6\n7\n8\nX9\n");
  assert.equal(multi.split("\n").filter((line) => line === "@@").length, 2);
  assert.ok(!multi.includes(" 5"), "块之间没改的行不进 diff");
  assert.equal(AST_EDIT_DEFAULT_MAX_FILES, 1000);
  assert.equal(AST_EDIT_DEFAULT_MAX_CHARS_PER_FILE, 200_000);
  assert.ok(MAX_SCAN_ENTRIES >= 1000);
});

test("ast_edit：diffLines 穷举小序列——重构不变量 + 编辑数最小（LCS 对账）", () => {
  function lcsLength(a: string[], b: string[]): number {
    const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
      Array.from({ length: b.length + 1 }, () => 0),
    );
    for (let i = 1; i <= a.length; i += 1) {
      for (let j = 1; j <= b.length; j += 1) {
        dp[i]![j] =
          a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! + 1 : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      }
    }
    return dp[a.length]![b.length]!;
  }
  const alphabet = ["A", "B", "C"];
  const seqs: string[][] = [[]];
  for (let len = 1; len <= 3; len += 1) {
    for (const seq of seqs.filter((item) => item.length === len - 1)) {
      for (const ch of alphabet) seqs.push([...seq, ch]);
    }
  }
  assert.equal(seqs.length, 40);
  for (const a of seqs) {
    for (const b of seqs) {
      const ops = diffLines(a, b);
      const label = `${a.join("")}|${b.join("")}`;
      assert.deepEqual(
        ops.filter((op) => op.kind !== "add").map((op) => op.text),
        a,
        `重构 a：${label}`,
      );
      assert.deepEqual(
        ops.filter((op) => op.kind !== "del").map((op) => op.text),
        b,
        `重构 b：${label}`,
      );
      for (const op of ops) assert.equal(typeof op.text, "string", `不许有 undefined：${label}`);
      const lcs = lcsLength(a, b);
      const edits = ops.filter((op) => op.kind !== "same").length;
      assert.equal(edits, a.length + b.length - 2 * lcs, `最小编辑数：${label}`);
    }
  }
  assert.deepEqual(diffLines(["a", "b"], ["a", "B"]), [
    { kind: "same", text: "a" },
    { kind: "del", text: "b" },
    { kind: "add", text: "B" },
  ]);
  assert.deepEqual(diffLines([], ["x"]), [{ kind: "add", text: "x" }]);
  assert.deepEqual(diffLines(["x"], []), [{ kind: "del", text: "x" }]);
});

test("ast_edit：clipDiff 边界（恰好等于上限不截断；limit 小时只回 …truncated）", () => {
  assert.deepEqual(clipDiff("abc", 3), { text: "abc", truncated: false });
  assert.deepEqual(clipDiff("abcd", 3), { text: "…truncated", truncated: true });
  assert.deepEqual(clipDiff("x".repeat(20), "…truncated".length), {
    text: "…truncated",
    truncated: true,
  });
  assert.deepEqual(clipDiff("x".repeat(20), 12), { text: "xx…truncated", truncated: true });
  assert.deepEqual(clipDiff("", 0), { text: "", truncated: false });
  assert.deepEqual(clipDiff("abc", 0), { text: "…truncated", truncated: true });
});
