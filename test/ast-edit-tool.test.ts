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
  createAstEditSession,
  planAstEdit,
  previewDiff,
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

test("ast_edit：第一次只回预览 diff 不落盘；带 resolve 第二次才写盘", () => {
  const dir = tmpDir();
  const file = join(dir, "a.ts");
  writeFileSync(file, "const x = 1;\nconst y = 2;\n", "utf8");
  const session = createAstEditSession({ cwd: dir, maxFiles: 100, maxCharsPerFile: 10_000 });
  const preview = session.execute({ ops: RENAME_OP, paths: ["a.ts"] });
  assert.equal(preview.ok, true);
  assert.equal(preview.phase, "preview");
  assert.equal(preview.replaced, 2);
  const files = preview.files as Array<{ path: string; replaced: number; diff: string }>;
  assert.equal(files.length, 1);
  assert.equal(files[0]!.path, "a.ts");
  assert.equal(files[0]!.replaced, 2);
  assert.match(files[0]!.diff, /-const x = 1;/);
  assert.match(files[0]!.diff, /\+let x = 1;/);
  assert.equal(readFileSync(file, "utf8"), "const x = 1;\nconst y = 2;\n", "预览不落盘");

  const applied = session.execute({ resolve: "预览已核对" });
  assert.equal(applied.ok, true);
  assert.equal(applied.phase, "applied");
  assert.deepEqual(applied.written, ["a.ts"]);
  assert.equal(applied.replaced, 2);
  assert.equal(readFileSync(file, "utf8"), "let x = 1;\nlet y = 2;\n");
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

test("ast_edit：previewDiff 相同内容为空，200 行边界与截断", () => {
  assert.equal(previewDiff("a.ts", "x", "x"), "");
  const diff = previewDiff("a.ts", "a\nb\n", "a\nc\n");
  assert.match(diff, /-b/);
  assert.match(diff, /\+c/);
  // 恰好 200 行 body 不截断（100 删 + 100 增）
  const before200 = Array.from({ length: 100 }, (_, i) => `b${i}`).join("\n");
  const after200 = Array.from({ length: 100 }, (_, i) => `a${i}`).join("\n");
  const exact = previewDiff("a.ts", before200, after200);
  assert.ok(!exact.includes("省略"), "body 恰好 200 行不截断");
  // 202 行截断：只留头 100 行 + 尾 100 行，中间 2 行省略
  const before201 = Array.from({ length: 101 }, (_, i) => `b${i}`).join("\n");
  const after201 = Array.from({ length: 101 }, (_, i) => `a${i}`).join("\n");
  const truncated = previewDiff("a.ts", before201, after201);
  assert.match(truncated, /省略 2 行/);
  assert.equal(truncated.split("\n").filter((line) => line === "-b0").length, 1, "头尾不重复");
  assert.ok(truncated.includes("+a100"), "尾部保留最后一行");
  assert.ok(!truncated.includes("-b100"), "被省略的行不出现在头尾");
  assert.ok(!truncated.includes("+a0\n"), "被省略的行不出现在头尾");
  assert.equal(truncated.split("\n").length, 203, "头 100 + 省略行 + 尾 100 + 两个文件头");
  assert.equal(AST_EDIT_DEFAULT_MAX_FILES, 1000);
  assert.equal(AST_EDIT_DEFAULT_MAX_CHARS_PER_FILE, 200_000);
  assert.ok(MAX_SCAN_ENTRIES >= 1000);
});
