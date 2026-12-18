// 纪律检查的夹具用例：给「约束写进检查」这条原则钉住。
//
// 规矩写在文档里没人看，规矩写成检查才会拦人——这里守的就是那个检查自己。
//
// 等价变异（变异器杀不掉，也不该杀）：
//   无——本文件断言的是纯函数输出与门禁退出码，没有可等价变异的分支。

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkDiscipline,
  type ChangeSet,
  type FileChange,
  type Normalizer,
} from "../scripts/discipline.ts";

const GATE = fileURLToPath(new URL("../scripts/discipline-gate.ts", import.meta.url));

/** 原样规范化：内容不同就是行为不同。 */
const passthrough: Normalizer = (_path, text) => ({ text, ok: true });

/** 只吃掉空白与缩进：只有排版差异的两次内容规范化后相同。 */
const spacingOnly: Normalizer = (_path, text) => ({
  text: text.replaceAll(/[ \t]+/g, ""),
  ok: true,
});

function change(path: string, before: string, after: string): FileChange {
  return { path, status: "modified", before, after };
}

const SRC_BEFORE = "export const a = 1;\n";
const SRC_AFTER = "export const a = 2;\n";
const SRC_AFTER2 = "export const a = 3;\n";
const BP_BEFORE = 'const CASES = [\n  {\n    feature: "旧的一条",\n  },\n];\n';
const BP_AFTER =
  'const CASES = [\n  {\n    feature: "旧的一条",\n  },\n  {\n    feature: "新的一条",\n  },\n];\n';
const TEST_BEFORE = 'test("旧的一条", () => {});\n';
const TEST_AFTER = 'test("旧的一条", () => {});\ntest("新的一条", () => {});\n';

function errorsOf(cs: ChangeSet, normalizer: Normalizer = passthrough) {
  return checkDiscipline(cs, { normalizer }).filter((v) => v.severity === "error");
}

test("纪律检查：src 行为变了 + 新增测试 + 新增破坏点 ⇒ 没有 error", () => {
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("scripts/breakpoints.ts", BP_BEFORE, BP_AFTER),
      change("test/x.test.ts", TEST_BEFORE, TEST_AFTER),
    ],
  };
  assert.deepEqual(errorsOf(cs), []);
});

test("纪律检查：src 行为变了 + 只加测试 ⇒ error（破坏点表没长）", () => {
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("test/x.test.ts", TEST_BEFORE, TEST_AFTER),
    ],
  };
  const errors = errorsOf(cs);
  assert.equal(errors.length, 1);
  assert.match(errors[0]?.message ?? "", /破坏点表没长/);
});

test("纪律检查：src 行为变了 + 只加破坏点 ⇒ error（测试没长）", () => {
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("scripts/breakpoints.ts", BP_BEFORE, BP_AFTER),
    ],
  };
  const errors = errorsOf(cs);
  assert.equal(errors.length, 1);
  assert.match(errors[0]?.message ?? "", /测试没长/);
});

test("纪律检查：移除型改动删了旧测试与旧破坏点但新增了 ⇒ 0 error", () => {
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change(
        "scripts/breakpoints.ts",
        'const CASES = [\n  {\n    feature: "旧一",\n  },\n  {\n    feature: "旧二",\n  },\n];\n',
        BP_AFTER,
      ),
      change("test/x.test.ts", 'test("旧一", () => {});\ntest("旧二", () => {});\n', TEST_AFTER),
    ],
  };
  assert.deepEqual(errorsOf(cs), []);
});

test("纪律检查：纯删测试与破坏点没有新增 ⇒ 仍判 error", () => {
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change(
        "scripts/breakpoints.ts",
        'const CASES = [\n  {\n    feature: "旧一",\n  },\n  {\n    feature: "旧二",\n  },\n];\n',
        'const CASES = [\n  {\n    feature: "旧一",\n  },\n];\n',
      ),
      change(
        "test/x.test.ts",
        'test("旧一", () => {});\ntest("旧二", () => {});\n',
        'test("旧一", () => {});\n',
      ),
    ],
  };
  const errors = errorsOf(cs);
  assert.equal(errors.length, 2);
  assert.match(errors[0]?.message ?? "", /破坏点表没长/);
  assert.match(errors[1]?.message ?? "", /测试没长/);
});

test("纪律检查：只有格式化差异 ⇒ 不算行为变更（pnpm fmt 不该逼人补测试）", () => {
  const cs: ChangeSet = {
    base: "HEAD",
    files: [change("src/core/x.ts", "const a = 1;\n", "const a=1;\n")],
  };
  assert.deepEqual(errorsOf(cs, spacingOnly), []);
});

test("纪律检查：只有注释差异 ⇒ 不算行为变更（改注释不该逼人补测试）", () => {
  // 走真 oxfmtNormalizer：行尾注释、独占一行的注释与空行差异都不算行为变更；
  // 字符串里的 https:// 不被误剥（真变了仍会在别的用例里判红）。
  const before = 'export const url = "https://example.com"; // 旧注释\n';
  const after = 'export const url = "https://example.com"; // 新注释\n// 新增说明\n/* 块注释 */\n';
  const cs: ChangeSet = {
    base: "HEAD",
    files: [change("src/core/x.ts", before, after)],
  };
  assert.deepEqual(checkDiscipline(cs), []);
});

test("纪律检查：AGENTS.md / GLOSSARY.md 里的规范措辞不判红（文档是参考，不是铁律）", () => {
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("AGENTS.md", "# 标题\n", "# 标题\n\n必须先跑门禁。\n"),
      change("GLOSSARY.md", "# 词\n", "# 词\n\n不许只写段落。\n"),
      change("docs/spec/core-spec.html", "<p>旧</p>\n", "<p>旧</p>\n<p>必须先跑门禁。</p>\n"),
    ],
  };
  assert.deepEqual(checkDiscipline(cs, { normalizer: passthrough }), []);
});

test("纪律检查：写不出单行破坏点的功能点命中豁免 ⇒ 免破坏点那一条，测试那条仍要", () => {
  // 豁免是数据：破坏点表里新增一条带 files: [...] 的条目，覆盖改动的 src 文件。
  const bpWithExemption =
    BP_BEFORE +
    '  {\n    feature: "写不出的那条",\n    reason: "结构缺席",\n    guard: "test/x.test.ts",\n    files: ["src/core/x.ts"],\n  },\n';
  const exempt: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("test/x.test.ts", TEST_BEFORE, TEST_AFTER),
      change("scripts/breakpoints.ts", BP_BEFORE, bpWithExemption),
    ],
  };
  assert.deepEqual(errorsOf(exempt), []);

  const noExemption: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("test/x.test.ts", TEST_BEFORE, TEST_AFTER),
    ],
  };
  const errors = errorsOf(noExemption);
  assert.equal(errors.length, 1);
  assert.match(errors[0]?.message ?? "", /破坏点表没长/);

  const noTest: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("scripts/breakpoints.ts", BP_BEFORE, bpWithExemption),
    ],
  };
  const stillNeedsTest = errorsOf(noTest);
  assert.equal(stillNeedsTest.length, 1);
  assert.match(stillNeedsTest[0]?.message ?? "", /测试没长/);
});

test("纪律检查：豁免条目的 files 写成多行也认（格式化器会折行，按行扫等于没豁免）", () => {
  // 破坏点表里那条「core 禁止 import src/playbook」的 files: [...] 是多行排的，
  // 格式化器还会把长数组折行——按行扫正则在这种写法上永远配不上，
  // 豁免因此一直没生效（实测：多行 → []，单行 → 五个文件）。
  // 这里改的是**已有**条目（条数不变），这样「破坏点没长」那一条不会被条数掩盖。
  const bpWithMultiline =
    'const CASES = [\n  {\n    feature: "旧的一条",\n    files: [\n      "src/core/x.ts",\n      "src/core/y.ts",\n    ],\n  },\n];\n';
  const exempt: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("test/x.test.ts", TEST_BEFORE, TEST_AFTER),
      change("scripts/breakpoints.ts", BP_BEFORE, bpWithMultiline),
    ],
  };
  assert.deepEqual(errorsOf(exempt), [], "多行 files: 的豁免该生效");

  // 豁免只覆盖它列出来的文件：换一个没列的文件，仍要判「破坏点没长」。
  const notCovered: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/z.ts", SRC_BEFORE, SRC_AFTER),
      change("test/x.test.ts", TEST_BEFORE, TEST_AFTER),
      change("scripts/breakpoints.ts", BP_BEFORE, bpWithMultiline),
    ],
  };
  const errors = errorsOf(notCovered);
  assert.equal(errors.length, 1);
  assert.match(errors[0]?.message ?? "", /破坏点表没长/);
});

/** 门禁子进程的环境：默认清掉事件载荷（CI 里 GITHUB_EVENT_PATH 是真事件）。 */
function gateEnv(event?: unknown): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_EVENT_PATH: "" };
  if (event !== undefined) {
    const file = join(mkdtempSync(join(tmpdir(), "discipline-event-")), "event.json");
    writeFileSync(file, JSON.stringify(event));
    env.GITHUB_EVENT_PATH = file;
  }
  return env;
}

/** 跑一次门禁。 */
function runGate(args: string[], dir: string, env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [GATE, ...args], { cwd: dir, encoding: "utf8", env });
}

/**
 * 隔离仓：main 停在 fork，特性分支上再两个提交（mid → head）。
 * fork ≠ mid 是关键：候选分支的共同祖先是 fork，事件基线是 mid，两者要能区分开。
 */
function makeScenario(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_BEFORE);
  git(["init"]);
  git(["branch", "-m", "main"]);
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "base"]);
  const fork = git(["rev-parse", "HEAD"]).trim();
  git(["checkout", "-b", "feature"]);
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_AFTER);
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "mid"]);
  const mid = git(["rev-parse", "HEAD"]).trim();
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_AFTER2);
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "tip"]);
  const head = git(["rev-parse", "HEAD"]).trim();
  return { dir, git, fork, mid, head };
}

test("纪律检查：门禁入口在临时仓里真判红（真跑 git，不信回传路径）", () => {
  const dir = mkdtempSync(join(tmpdir(), "discipline-repo-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_BEFORE);
  git(["init"]);
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "base"]);

  // 只改 src：破坏点与测试都没长 ⇒ 门禁判红
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_AFTER);
  const bad = spawnSync(process.execPath, [GATE, "--base", "HEAD"], { cwd: dir, encoding: "utf8" });
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);

  // 补上破坏点与测试 ⇒ 放行
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "scripts", "breakpoints.ts"), BP_AFTER);
  writeFileSync(join(dir, "test", "x.test.ts"), TEST_AFTER);
  git(["add", "."]);
  const good = spawnSync(process.execPath, [GATE, "--base", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(good.status, 0, good.stdout + good.stderr);
});

test("纪律检查：--base 指向不存在的 ref ⇒ exit 2 判红", () => {
  const dir = mkdtempSync(join(tmpdir(), "discipline-base-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_BEFORE);
  git(["init"]);
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "base"]);

  // 基线认不出 ⇒ 判红。退化成 HEAD 会变成「0 个文件有差异」的静默假绿。
  const r = spawnSync(process.execPath, [GATE, "--base", "nope-not-a-ref"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /base/);
});

test("纪律检查：候选分支都认不出 ⇒ exit 2（不退化成 0 差异通过）", () => {
  const dir = mkdtempSync(join(tmpdir(), "discipline-target-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_BEFORE);
  git(["init"]);
  git(["branch", "-m", "other"]); // 没有 main，也没有 origin/main ⇒ 候选全认不出
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "base"]);

  const r = runGate([], dir, gateEnv());
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /共同祖先/);
});

test("纪律检查：不给 --base 时按 merge-base 自动取基线", () => {
  const dir = mkdtempSync(join(tmpdir(), "discipline-mergebase-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_BEFORE);
  git(["init"]);
  git(["branch", "-m", "main"]);
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "base"]);
  const baseSha = git(["rev-parse", "HEAD"]).trim();
  // 特性分支上改了 src（没补测试/破坏点 ⇒ 该判红）
  git(["checkout", "-b", "feature"]);
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_AFTER);
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "feature"]);
  const headSha = git(["rev-parse", "HEAD"]).trim();

  const r = runGate([], dir, gateEnv());
  // 基线 = 共同祖先，不是 HEAD：共同祖先是 base 那个 commit，HEAD 是 feature 那个
  assert.ok(r.stdout.includes("base=" + baseSha), r.stdout);
  assert.ok(!r.stdout.includes("base=" + headSha), r.stdout);
  // 共同祖先到 HEAD 之间改了 src ⇒ D1 判红
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test("纪律检查：与目标分支没有共同祖先 ⇒ exit 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "discipline-nobase-"));
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_BEFORE);
  git(["init"]);
  git(["branch", "-m", "main"]);
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "base"]);
  git(["checkout", "--orphan", "unrelated"]);
  git([
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "commit",
    "--allow-empty",
    "-m",
    "orphan",
  ]);

  const r = runGate([], dir, gateEnv());
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /共同祖先/);
});

test("纪律检查：push 到分支用事件里的 before 当基线", () => {
  const s = makeScenario("discipline-push-");
  const r = runGate([], s.dir, gateEnv({ ref: "refs/heads/feature", before: s.mid }));
  // 基线是事件给的 before，不是候选分支的共同祖先（fork），也不是 HEAD
  assert.ok(r.stdout.includes("base=" + s.mid), r.stdout);
  assert.ok(!r.stdout.includes("base=" + s.fork), r.stdout);
  assert.ok(!r.stdout.includes("base=" + s.head), r.stdout);
  // 基线到 HEAD 之间改了 src ⇒ D1 判红
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test("纪律检查：PR 用事件里的 pull_request.base.sha 当基线", () => {
  const s = makeScenario("discipline-pr-");
  const r = runGate([], s.dir, gateEnv({ pull_request: { base: { sha: s.mid } } }));
  assert.ok(r.stdout.includes("base=" + s.mid), r.stdout);
  assert.ok(!r.stdout.includes("base=" + s.fork), r.stdout);
});

test("纪律检查：push 到 tag 不用 before，走候选分支的共同祖先", () => {
  const s = makeScenario("discipline-tag-");
  const r = runGate([], s.dir, gateEnv({ ref: "refs/tags/v1.0.0", before: s.mid }));
  assert.ok(r.stdout.includes("base=" + s.fork), r.stdout);
  assert.ok(!r.stdout.includes("base=" + s.mid), r.stdout);
});

test("纪律检查：事件给的基线认不出 ⇒ exit 2 判红", () => {
  const s = makeScenario("discipline-badevent-");
  const r = runGate([], s.dir, gateEnv({ ref: "refs/heads/feature", before: "f".repeat(40) }));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /事件给的基线/);
});

test("纪律检查：事件在、却给不出基线 ⇒ exit 2（不许退回候选分支假绿）", () => {
  const s = makeScenario("discipline-nobefore-");
  const r = runGate([], s.dir, gateEnv({ ref: "refs/heads/feature", before: "0".repeat(40) }));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /before/);
});

test("纪律检查：事件载荷读不出来 ⇒ exit 2 判红", () => {
  const s = makeScenario("discipline-badfile-");
  const file = join(mkdtempSync(join(tmpdir(), "discipline-badfile-")), "event.json");
  writeFileSync(file, "not json");
  const r = runGate([], s.dir, { ...process.env, GITHUB_EVENT_PATH: file });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /事件载荷读不出来/);
});
