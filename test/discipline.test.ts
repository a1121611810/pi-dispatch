// 纪律检查的夹具用例：给「约束写进检查」这条原则钉住。
//
// 规矩写在文档里没人看，规矩写成检查才会拦人——这里守的就是那个检查自己。
//
// 等价变异（变异器杀不掉，也不该杀）：
//   由 scripts/t0-mutation-gate.ts 的逐位点等价清单与域证明逐条登记（不写散文豁免）。

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { UNCOVERABLE } from "../scripts/breakpoints.ts";
import {
  checkDiscipline,
  countBreakpointEntries,
  countTestCases,
  isValidUncoverable,
  oxfmtNormalizer,
  parseUncoverable,
  stripCodeComments,
  testTitlesOf,
  uncoveredGuardProblems,
  type ChangeSet,
  type FileChange,
  type Normalizer,
} from "../scripts/discipline.ts";
import { tempRoot } from "./helpers/temp-root.ts";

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
  // 删 1 旧、加 2 新（净增 +1）：净增量口径下也算「长出来」
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change(
        "scripts/breakpoints.ts",
        'const CASES = [\n  {\n    feature: "旧一",\n  },\n  {\n    feature: "旧二",\n  },\n];\n',
        'const CASES = [\n  {\n    feature: "旧二",\n  },\n  {\n    feature: "新的一条",\n  },\n  {\n    feature: "新二条",\n  },\n];\n',
      ),
      change(
        "test/x.test.ts",
        'test("旧一", () => {});\ntest("旧二", () => {});\n',
        'test("旧二", () => {});\ntest("新的一条", () => {});\ntest("新二条", () => {});\n',
      ),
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
  // 豁免是数据：破坏点表 UNCOVERABLE 数组里的有效条目带 files: [...]，覆盖改动的 src 文件。
  // CASES 条数保持 1 → 1（净增 0），确保是豁免在生效而不是条数增长掩盖了它。
  const bpWithExemption =
    BP_BEFORE +
    'export const UNCOVERABLE = [\n  {\n    feature: "写不出的那条",\n    reason: "结构缺席",\n    guard: "test/x.test.ts 的「旧的一条」",\n    files: ["src/core/x.ts"],\n  },\n];\n';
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
    BP_BEFORE +
    'export const UNCOVERABLE = [\n  {\n    feature: "写不出的多行",\n    reason: "结构缺席",\n    guard: "test/x.test.ts 的「旧的一条」",\n    files: [\n      "src/core/x.ts",\n      "src/core/y.ts",\n    ],\n  },\n];\n';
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
function gateEnv(t: TestContext, event?: unknown): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_EVENT_PATH: "" };
  if (event !== undefined) {
    const file = join(tempRoot(t, "discipline-event-"), "event.json");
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
function makeScenario(t: TestContext, prefix: string) {
  const dir = tempRoot(t, prefix);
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

test("纪律检查：门禁入口在临时仓里真判红（真跑 git，不信回传路径）", (t) => {
  const dir = tempRoot(t, "discipline-repo-");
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

test("纪律检查：--base 指向不存在的 ref ⇒ exit 2 判红", (t) => {
  const dir = tempRoot(t, "discipline-base-");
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

test("纪律检查：候选分支都认不出 ⇒ exit 2（不退化成 0 差异通过）", (t) => {
  const dir = tempRoot(t, "discipline-target-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_BEFORE);
  git(["init"]);
  git(["branch", "-m", "other"]); // 没有 main，也没有 origin/main ⇒ 候选全认不出
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "base"]);

  const r = runGate([], dir, gateEnv(t));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /共同祖先/);
});

test("纪律检查：不给 --base 时按 merge-base 自动取基线", (t) => {
  const dir = tempRoot(t, "discipline-mergebase-");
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

  const r = runGate([], dir, gateEnv(t));
  // 基线 = 共同祖先，不是 HEAD：共同祖先是 base 那个 commit，HEAD 是 feature 那个
  assert.ok(r.stdout.includes("base=" + baseSha), r.stdout);
  assert.ok(!r.stdout.includes("base=" + headSha), r.stdout);
  // 共同祖先到 HEAD 之间改了 src ⇒ D1 判红
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test("纪律检查：与目标分支没有共同祖先 ⇒ exit 2", (t) => {
  const dir = tempRoot(t, "discipline-nobase-");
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

  const r = runGate([], dir, gateEnv(t));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /共同祖先/);
});

test("纪律检查：push 到分支用事件里的 before 当基线", (t) => {
  const s = makeScenario(t, "discipline-push-");
  const r = runGate([], s.dir, gateEnv(t, { ref: "refs/heads/feature", before: s.mid }));
  // 基线是事件给的 before，不是候选分支的共同祖先（fork），也不是 HEAD
  assert.ok(r.stdout.includes("base=" + s.mid), r.stdout);
  assert.ok(!r.stdout.includes("base=" + s.fork), r.stdout);
  assert.ok(!r.stdout.includes("base=" + s.head), r.stdout);
  // 基线到 HEAD 之间改了 src ⇒ D1 判红
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test("纪律检查：PR 用事件里的 pull_request.base.sha 当基线", (t) => {
  const s = makeScenario(t, "discipline-pr-");
  const r = runGate([], s.dir, gateEnv(t, { pull_request: { base: { sha: s.mid } } }));
  assert.ok(r.stdout.includes("base=" + s.mid), r.stdout);
  assert.ok(!r.stdout.includes("base=" + s.fork), r.stdout);
});

test("纪律检查：push 到 tag 不用 before，走候选分支的共同祖先", (t) => {
  const s = makeScenario(t, "discipline-tag-");
  const r = runGate([], s.dir, gateEnv(t, { ref: "refs/tags/v1.0.0", before: s.mid }));
  assert.ok(r.stdout.includes("base=" + s.fork), r.stdout);
  assert.ok(!r.stdout.includes("base=" + s.mid), r.stdout);
});

test("纪律检查：事件给的基线认不出 ⇒ exit 2 判红", (t) => {
  const s = makeScenario(t, "discipline-badevent-");
  const r = runGate([], s.dir, gateEnv(t, { ref: "refs/heads/feature", before: "f".repeat(40) }));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /事件给的基线/);
});

test("纪律检查：事件在、却给不出基线 ⇒ exit 2（不许退回候选分支假绿）", (t) => {
  const s = makeScenario(t, "discipline-nobefore-");
  const r = runGate([], s.dir, gateEnv(t, { ref: "refs/heads/feature", before: "0".repeat(40) }));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /before/);
});

test("纪律检查：事件载荷读不出来 ⇒ exit 2 判红", (t) => {
  const s = makeScenario(t, "discipline-badfile-");
  const file = join(tempRoot(t, "discipline-badfile-"), "event.json");
  writeFileSync(file, "not json");
  const r = runGate([], s.dir, { ...process.env, GITHUB_EVENT_PATH: file });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /事件载荷读不出来/);
});

// ── D1 守门层负向自测（#31：剥注释、净增量、UNCOVERABLE 解析、src 过滤、guard 校验） ──

test("纪律检查：只改测试标题与 feature 名（净增 0）不算新增 ⇒ error", () => {
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change(
        "scripts/breakpoints.ts",
        BP_BEFORE,
        'const CASES = [\n  {\n    feature: "改名后的那条",\n  },\n];\n',
      ),
      change("test/x.test.ts", TEST_BEFORE, 'test("改了名的新标题", () => {});\n'),
    ],
  };
  const errors = errorsOf(cs);
  assert.equal(errors.length, 2, "只改标题净增 0，必须两条都报");
  assert.match(errors[0]?.message ?? "", /破坏点表没长/);
  assert.match(errors[1]?.message ?? "", /测试没长/);
});

test("纪律检查：注释里的 test( 与 feature: 与 files: 都不算新增或豁免 ⇒ error", () => {
  const clean = stripCodeComments(
    'const u = "https://a.example/x // y";\n// test("假", () => {})\nconst b = 1; /* it( */',
  );
  assert.ok(clean.includes('"https://a.example/x // y"'), "字符串里的 // 不能剥");
  assert.ok(!clean.includes("test("), "注释里的 test( 必须剥掉");

  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change(
        "scripts/breakpoints.ts",
        BP_BEFORE,
        BP_BEFORE +
          '/*\n feature: "块注释假破坏点",\n files: ["src/core/x.ts"],\n*/\n// feature: "行注释假破坏点"\n',
      ),
      change(
        "test/x.test.ts",
        TEST_BEFORE,
        TEST_BEFORE + '// test("假用例", () => {});\n/*\ntest("块注释假用例", () => {});\n*/\n',
      ),
    ],
  };
  const errors = errorsOf(cs);
  assert.equal(errors.length, 2);
  assert.match(errors[0]?.message ?? "", /破坏点表没长/);
  assert.match(errors[1]?.message ?? "", /测试没长/);
});

test("纪律检查：CASES 元素里的 files 字段不算豁免（只有 UNCOVERABLE 有效条目算）⇒ error", () => {
  const bpAfterCasesFiles =
    'const CASES = [\n  {\n    feature: "旧的一条",\n    reason: "伪造理由",\n    guard: "伪造守护",\n    files: ["src/core/x.ts"],\n  },\n];\n';
  assert.equal(countBreakpointEntries(bpAfterCasesFiles), 1);
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("scripts/breakpoints.ts", BP_BEFORE, bpAfterCasesFiles),
      change("test/x.test.ts", TEST_BEFORE, TEST_AFTER),
    ],
  };
  const errors = errorsOf(cs);
  assert.equal(errors.length, 1, "CASES 里的 files 不许给豁免");
  assert.match(errors[0]?.message ?? "", /破坏点表没长/);
});

test("纪律检查：往既有跨行 UNCOVERABLE 的 files 数组只插一行路径 ⇒ 不误报未豁免，但未列文件仍报", () => {
  const bpBefore =
    BP_BEFORE +
    'export const UNCOVERABLE = [\n  {\n    feature: "跨行豁免",\n    reason: "结构缺席",\n    guard: "test/x.test.ts 的「旧的一条」",\n    files: [\n      "src/core/y.ts",\n    ],\n  },\n];\n';
  const bpAfter = bpBefore.replace(
    '      "src/core/y.ts",\n',
    '      "src/core/y.ts",\n      "src/core/x.ts",\n',
  );
  assert.equal(countBreakpointEntries(bpAfter) - countBreakpointEntries(bpBefore), 0);

  const coveredBoth: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/y.ts", SRC_BEFORE, SRC_AFTER),
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("scripts/breakpoints.ts", bpBefore, bpAfter),
      change("test/x.test.ts", TEST_BEFORE, TEST_AFTER),
    ],
  };
  assert.deepEqual(errorsOf(coveredBoth), [], "插进多行 files 数组的路径必须生效，不许误报");

  const alsoUncovered: ChangeSet = {
    ...coveredBoth,
    files: [...coveredBoth.files, change("src/core/z.ts", SRC_BEFORE, SRC_AFTER)],
  };
  const errors = errorsOf(alsoUncovered);
  assert.equal(errors.length, 1, "没被豁免清单覆盖的 src 文件仍要报");
  assert.match(errors[0]?.message ?? "", /破坏点表没长/);
});

test("纪律检查：已豁免 src 有行为变更 + 另一 src 只改注释 ⇒ 不误报破坏点没长", () => {
  const bpWithExemption =
    BP_BEFORE +
    'export const UNCOVERABLE = [\n  {\n    feature: "只豁免 x",\n    reason: "结构缺席",\n    guard: "test/x.test.ts 的「旧的一条」",\n    files: ["src/core/x.ts"],\n  },\n];\n';
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("src/core/y.ts", "export const y = 1; // 旧注释\n", "export const y = 1; // 新注释\n"),
      change("scripts/breakpoints.ts", bpWithExemption, bpWithExemption),
      change("test/x.test.ts", TEST_BEFORE, TEST_AFTER),
    ],
  };
  // 走真 oxfmtNormalizer：y.ts 注释剥掉后规范化文本不变 ⇒ 不进 changedSrcFiles
  assert.deepEqual(checkDiscipline(cs), []);
});

test("纪律检查：UNCOVERABLE 的 reason 或 guard 为空时不算有效豁免 ⇒ error", () => {
  for (const field of ['reason: ""', 'guard: ""']) {
    const bp =
      BP_BEFORE +
      `export const UNCOVERABLE = [\n  {\n    feature: "空理由",\n    ${field === 'reason: ""' ? field : 'reason: "有理由"'},\n    ${field === 'guard: ""' ? field : 'guard: "test/x.test.ts 的「旧的一条」"'},\n    files: ["src/core/x.ts"],\n  },\n];\n`;
    const cs: ChangeSet = {
      base: "HEAD",
      files: [
        change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
        change("scripts/breakpoints.ts", BP_BEFORE, bp),
        change("test/x.test.ts", TEST_BEFORE, TEST_AFTER),
      ],
    };
    const errors = errorsOf(cs);
    assert.equal(errors.length, 1, `${field} 为空不该豁免`);
    assert.match(errors[0]?.message ?? "", /破坏点表没长/);
  }
});

test("纪律检查：guard 校验拒绝假标题、散文 guard、缺 reason/files 与不存在的测试文件", () => {
  const readFake = (rel: string): string | undefined =>
    rel === "test/a.test.ts" ? 'test("真标题", () => {});\n' : undefined;
  const baseEntry = {
    feature: "f",
    reason: "r",
    guard: "test/a.test.ts 的「真标题」",
    files: ["src/a.ts"],
  };
  assert.deepEqual(uncoveredGuardProblems([baseEntry], readFake), []);

  const badTitle = uncoveredGuardProblems(
    [{ ...baseEntry, guard: "test/a.test.ts 的「假标题」" }],
    readFake,
  );
  assert.equal(badTitle.length, 1);
  assert.match(badTitle[0]!, /测试标题不存在/);

  assert.match(
    uncoveredGuardProblems([{ ...baseEntry, guard: "test/a.test.ts 的收件用例" }], readFake)[0]!,
    /必须写明/,
  );
  assert.match(uncoveredGuardProblems([{ ...baseEntry, reason: "" }], readFake)[0]!, /缺 reason/);
  assert.match(uncoveredGuardProblems([{ ...baseEntry, files: [] }], readFake)[0]!, /files 为空/);
  assert.match(
    uncoveredGuardProblems(
      [{ ...baseEntry, guard: "test/nope.test.ts 的「真标题」" }],
      readFake,
    )[0]!,
    /测试文件不存在/,
  );
});

test("纪律检查：仓库真实 UNCOVERABLE 的 guard 全部指向真实测试标题（防漂移）", () => {
  const readDisk = (rel: string): string | undefined =>
    existsSync(rel) ? readFileSync(rel, "utf8") : undefined;
  assert.deepEqual(uncoveredGuardProblems(UNCOVERABLE, readDisk), []);
  const parsed = parseUncoverable(readFileSync("scripts/breakpoints.ts", "utf8"));
  assert.equal(parsed.length, UNCOVERABLE.length, "parseUncoverable 必须读到真实 UNCOVERABLE 全量");
  assert.equal(countTestCases(TEST_AFTER) - countTestCases(TEST_BEFORE), 1);
});

test("纪律检查：门禁入口对漂移的 UNCOVERABLE guard 判红（exit 1），修好 guard 后放行", (t) => {
  const dir = tempRoot(t, "discipline-guard-gate-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  mkdirSync(join(dir, "src", "core"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_BEFORE);
  writeFileSync(join(dir, "test", "x.test.ts"), TEST_BEFORE);

  const bpWithGuard = (guard: string) =>
    BP_BEFORE +
    `export const UNCOVERABLE = [\n  {\n    feature: "豁免 x",\n    reason: "结构缺席",\n    guard: ${JSON.stringify(guard)},\n    files: ["src/core/x.ts"],\n  },\n];\n`;
  writeFileSync(
    join(dir, "scripts", "breakpoints.ts"),
    bpWithGuard("test/x.test.ts 的「旧的一条」"),
  );
  git(["init"]);
  git(["add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-m", "base"]);

  // src 有行为变更 + 新增测试 + 靠 UNCOVERABLE 豁免破坏点；guard 写成不存在的测试标题 ⇒ 必红
  writeFileSync(join(dir, "src", "core", "x.ts"), SRC_AFTER);
  writeFileSync(join(dir, "test", "x.test.ts"), TEST_AFTER);
  writeFileSync(
    join(dir, "scripts", "breakpoints.ts"),
    bpWithGuard("test/x.test.ts 的「已经改名消失的标题」"),
  );
  const bad = spawnSync(process.execPath, [GATE, "--base", "HEAD"], { cwd: dir, encoding: "utf8" });
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout + bad.stderr, /测试标题不存在/);

  // 改成 TEST_AFTER 里真实新增的测试标题 ⇒ 放行
  writeFileSync(
    join(dir, "scripts", "breakpoints.ts"),
    bpWithGuard("test/x.test.ts 的「新的一条」"),
  );
  const good = spawnSync(process.execPath, [GATE, "--base", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(good.status, 0, good.stdout + good.stderr);
});

// ── T0 #31 定向变异边界补测（按候选 discipline.ts 实际分支补写） ──

test("T0 #31 补测：stripCodeComments 块注释、转义、三类引号串与 EOF 边界精确输出", () => {
  assert.equal(stripCodeComments("const a = 1;"), "const a = 1;");

  const b1 = stripCodeComments("/* 块内 // 斜杠 / * 星 */\nlet x = 1;");
  assert.ok(b1.includes("\n"), "块注释内换行必须保留为换行");
  assert.equal(b1.trim(), "let x = 1;");
  assert.ok(!b1.includes("块内"));
  const b2 = stripCodeComments("/* 第一行\n第二行 */a");
  assert.equal(b2.split("\n").length, 2);
  assert.equal(b2.trim(), "a");
  assert.equal(b2.endsWith("a"), true);

  const d1 = String.raw`const s = "a\"//保留"; const y = 2;`;
  assert.equal(stripCodeComments(d1), d1);
  const dEnd = 'const t = "abc\\';
  assert.equal(stripCodeComments(dEnd), dEnd, "串尾反斜杠紧邻 EOF 时不得越界读出 undefined");

  const mixed =
    "const a = 'it\\'s //ok'; const b = \"he said 'hi'\"; const c = `tick \"q\" and 's'`";
  assert.equal(stripCodeComments(mixed + " // 尾注释").trimEnd(), mixed);
  const lineOnly = "// 只有行注释";
  assert.equal(stripCodeComments(lineOnly), " ".repeat(lineOnly.length), "行注释到 EOF 全变空白");
  assert.equal(stripCodeComments("/* x\ny */z"), "    \n    z");
  assert.equal(stripCodeComments("a/*x*/b//y\nc"), "a     b   \nc");
});

test("T0 #31 补测：CASES/UNCOVERABLE 扫描不受字符串内方括号、花括号与转义干扰", () => {
  const bpText = [
    "const CASES: B[] = [",
    "  { feature: '一', from: 'x\"]y', to: \"q['[z\" },",
    "  { feature: `二?`, to: `模板 ] 内 [ 文本` },",
    "];",
    'const OUTSIDE = "feature: \\"外\\"";',
    "",
  ].join("\n");
  assert.equal(countBreakpointEntries(bpText), 2);

  const uncText = [
    "export const UNCOVERABLE = [",
    "  {",
    '    feature: "嵌套与引号",',
    '    reason: "含 { 左 } 右 \\"双引\\" \'单引\' \\\\ 斜杠",',
    '    guard: "test/x.test.ts 的「标题甲」",',
    '    meta: { inner: "}", deep: { v: 1 } },',
    '    files: ["src/a\\u0041.ts", "src/b\\x42.ts"],',
    "  },",
    "];",
  ].join("\n");
  const parsed = parseUncoverable(uncText);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.reason, "含 { 左 } 右 \"双引\" '单引' \\ 斜杠");
  assert.deepEqual(parsed[0]!.files, ["src/aA.ts", "src/bB.ts"]);
  assert.equal(parsed[0]!.guard, "test/x.test.ts 的「标题甲」");
});

test("T0 #31 补测：testTitlesOf 解码 \\n \\r \\t \\u \\x 与引号反斜杠转义", () => {
  const src = [
    'test("甲\\n乙\\r丙\\t丁", () => {});',
    'test("Unicode\\u4e2d\\x21", () => {});',
    'it("引号\\"反斜\\\\杠", () => {});',
    "test('单引\\'题', () => {});",
  ].join("\n");
  const titles = testTitlesOf(src);
  assert.deepEqual([...titles], ["甲\n乙\r丙\t丁", "Unicode中!", '引号"反斜\\杠', "单引'题"]);
});

test("T0 #31 补测：isValidUncoverable 逐条件非空边界", () => {
  const ok = { feature: "f", reason: "理由", guard: "guard文本", files: ["src/a.ts"] };
  assert.equal(isValidUncoverable(ok), true);
  assert.equal(isValidUncoverable({ ...ok, files: [] }), false);
  assert.equal(isValidUncoverable({ ...ok, reason: "   " }), false);
  assert.equal(isValidUncoverable({ ...ok, guard: "  \n " }), false);
});

test("T0 #31 补测：uncoveredGuardProblems 带真实 feature 标签、空 feature 兜底与多 guard 对", () => {
  const problems = uncoveredGuardProblems(
    [
      { feature: "具体功能甲", reason: "", guard: "散文guard", files: [] },
      { feature: "", reason: "", guard: "散文guard", files: [] },
      {
        feature: "双guard",
        reason: "r",
        guard: "test/a.test.ts 的「好一」与 test/b.test.ts 的「坏二」",
        files: ["src/a.ts"],
      },
    ],
    (path) => (path === "test/a.test.ts" ? 'test("好一", () => {});' : undefined),
  );
  assert.ok(problems.some((p) => p.includes("UNCOVERABLE「具体功能甲」")));
  assert.ok(problems.some((p) => p.includes("UNCOVERABLE「<无 feature>」")));
  assert.ok(problems.some((p) => p.includes("test/b.test.ts") && p.includes("不存在")));
  assert.ok(!problems.some((p) => p.includes("「好一」") && p.includes("不存在")));
});

test("T0 #31 补测：规范化失败回落口径（单侧失败告警、sameLines 只忽略空行与缩进）", () => {
  const failNormalizer: Normalizer = (_p, text) => ({ text, ok: false });
  const srcFailBoth = (before: string, after: string): ChangeSet => ({
    base: "HEAD",
    files: [
      change("src/core/x.ts", before, after),
      change("scripts/breakpoints.ts", BP_BEFORE, BP_BEFORE),
      change("test/x.test.ts", TEST_BEFORE, TEST_BEFORE),
    ],
  });

  const halfFail: Normalizer = (_p, text) => ({ text, ok: text !== SRC_BEFORE });
  const vHalf = checkDiscipline(
    { base: "HEAD", files: [change("src/core/x.ts", SRC_BEFORE, SRC_AFTER)] },
    { normalizer: halfFail },
  );
  assert.ok(vHalf.some((v) => v.severity === "warning" && v.message.includes("oxfmt 规范化失败")));

  const blankOnly = checkDiscipline(srcFailBoth("const a = 1;\n", "const a = 1;\n\n  \n"), {
    normalizer: failNormalizer,
  });
  assert.ok(blankOnly.some((v) => v.severity === "warning"));
  assert.equal(blankOnly.filter((v) => v.severity === "error").length, 0);

  const realDiff = checkDiscipline(srcFailBoth("const a = 1;\n", "const a = 2;\n"), {
    normalizer: failNormalizer,
  });
  assert.ok(realDiff.some((v) => v.severity === "error" && v.message.includes("测试没长")));
});

test("T0 #31 补测：新增测试只统计 test/ 下 .test.ts，且路径后缀精确", () => {
  const cs: ChangeSet = {
    base: "HEAD",
    files: [
      change("src/core/x.ts", SRC_BEFORE, SRC_AFTER),
      change("test/helper.ts", "export const a = 1;\n", 'test("假", () => {});\n'),
      change("scripts/also.test.ts", "", 'test("也不在该目录", () => {});\n'),
      change("test/not-a-test.ts.bak", "", 'test("后缀假", () => {});\n'),
    ],
  };
  assert.ok(errorsOf(cs).some((e) => e.message.includes("测试没长")));
});

test("T0 #31 补测：模板串内注释符不剥，字符串内括号/异类引号不截断对象", () => {
  const tpl = "const t = `模板内 // 斜杠 /* 块 */ 结尾`;";
  assert.equal(stripCodeComments(tpl + " // 真注释").trimEnd(), tpl);

  const unc = [
    "const UNCOVERABLE = [{",
    '  feature: "抗截断",',
    '  reason: "双引内单引 \' 与右括号 } } 左 {",',
    "  extraTpl: `模板里 \" 双引与 } 右括号 { 与 ' 单引`,",
    '  guard: "test/a.test.ts 的「标\'题 }」",',
    '  files: ["src/final.ts"],',
    "}];",
  ].join("\n");
  const r = parseUncoverable(unc);
  assert.equal(r.length, 1);
  assert.deepEqual(r[0]!.files, ["src/final.ts"]);
  assert.equal(r[0]!.feature, "抗截断");
  assert.equal(r[0]!.guard, "test/a.test.ts 的「标'题 }」");

  assert.deepEqual(
    parseUncoverable(
      'const UNCOVERABLE = [{ note: \'单引内 } 右括号 与 " 双引\', files: ["src/one.ts"] }];',
    )[0]!.files,
    ["src/one.ts"],
  );
  const noComma = parseUncoverable(
    'const UNCOVERABLE = [{ files: ["src/a.ts"], guard: "g尾引号"}];',
  );
  assert.equal(noComma[0]!.guard, "g尾引号");
});

test("T0 #31 补测：oxfmtNormalizer 语法错误返回 ok:false", () => {
  const r = oxfmtNormalizer("x.ts", "const = ((({\n");
  assert.equal(r.ok, false);
  assert.equal(r.text, "const = ((({\n");
});

test("T0 #31 补测：缺 oxfmt 二进制时 default oxfmtNormalizer 早退与 D1 逐行回退（隔离子进程 + 限定 PATH）", (t) => {
  // oxfmtNormalizer 的 OXFMT_BIN 按模块所在目录解析到 ../node_modules/.bin/oxfmt，
  // 因此把真实 scripts/discipline.ts 复制到临时目录 scripts/ 下（不建 node_modules），
  // 在子进程里用绝对 process.execPath + 仅含空目录的 PATH 运行，不改父进程/全局环境。
  const root = tempRoot(t, "pi-dispatch-oxfmt-missing-");
  const emptyBin = join(root, "empty-bin");
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(emptyBin, { recursive: true });
  const realDiscipline = fileURLToPath(new URL("../scripts/discipline.ts", import.meta.url));
  writeFileSync(join(root, "scripts", "discipline.ts"), readFileSync(realDiscipline, "utf8"));
  assert.equal(existsSync(join(root, "node_modules", ".bin", "oxfmt")), false);

  const moduleUrl = pathToFileURL(join(root, "scripts", "discipline.ts")).href;
  const driver = [
    'import assert from "node:assert/strict";',
    `import { oxfmtNormalizer, checkDiscipline } from ${JSON.stringify(moduleUrl)};`,
    'const input = "export const a = 1;\\n";',
    'const r = oxfmtNormalizer("src/a.ts", input);',
    'assert.equal(r.ok, false, "缺二进制必须返回 ok:false");',
    'assert.equal(r.text, input, "缺二进制必须原样返回输入 text");',
    'const vWs = checkDiscipline({ base: "HEAD", files: [{ path: "src/a.ts", status: "modified", before: input, after: "export const a = 1;\\n\\n   \\n" }] });',
    'assert.ok(vWs.some((v) => v.rule === "D1" && v.severity === "warning" && v.message.includes("oxfmt 规范化失败")), "默认 normalizer 链必须给出 oxfmt 失败 warning");',
    'assert.equal(vWs.filter((v) => v.severity === "error").length, 0, "逐行回退下纯空白差异不应产生 D1 error");',
    'const vDiff = checkDiscipline({ base: "HEAD", files: [{ path: "src/a.ts", status: "modified", before: input, after: "export const a = 2;\\n" }] });',
    'assert.ok(vDiff.some((v) => v.severity === "warning" && v.message.includes("oxfmt 规范化失败")), "真实差异回退同样给出 warning");',
    'assert.ok(vDiff.some((v) => v.severity === "error" && v.message.includes("破坏点表没长")), "逐行回退识别行为变更后仍要求破坏点增长");',
    'assert.ok(vDiff.some((v) => v.severity === "error" && v.message.includes("测试没长")), "逐行回退识别行为变更后仍要求测试增长");',
    'console.log("MISSING_OXFMT_ASSERTIONS_OK");',
  ].join("\n");

  const child = spawnSync(process.execPath, ["--input-type=module", "-e", driver], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      PATH: emptyBin,
      HOME: process.env.HOME || root,
      TMPDIR: process.env.TMPDIR || root,
      NO_COLOR: "1",
    },
  });
  assert.equal(child.status, 0, `子进程失败：${child.stdout}\n${child.stderr}`);
  assert.ok(child.stdout.includes("MISSING_OXFMT_ASSERTIONS_OK"));
});

test("T0 #31 补测：oxfmtNormalizer 处理超 64KB 输入仍 ok:true（钉住 maxBuffer 容量）", () => {
  const src = `${Array.from({ length: 6000 }, (_, i) => `export const value${i} = ${i};`).join("\n")}\n`;
  assert.ok(Buffer.byteLength(src) > 65536, "输入须大于 64KB 以区分 64KB/64B 错误 maxBuffer");
  const r = oxfmtNormalizer("big.ts", src);
  assert.equal(r.ok, true);
  assert.ok(r.text.includes("export const value5999"));
});
