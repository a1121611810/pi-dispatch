// 纪律门禁入口（scripts/discipline-gate.ts）的夹具用例：守基线解析与退出码。
//
// 这些用例都在临时 git 仓里真跑（git init + commit + checkout），因此慢：
// 窄变异只跑纯逻辑那一份（test/discipline.test.ts），本文件只在全量测试时跑。

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { tempRoot } from "./helpers/temp-root.ts";

const GATE = fileURLToPath(new URL("../scripts/discipline-gate.ts", import.meta.url));

const SRC_BEFORE = "export const a = 1;\n";
const SRC_AFTER = "export const a = 2;\n";
const SRC_AFTER2 = "export const a = 3;\n";

const BP_BEFORE =
  'const CASES = [\n  {\n    feature: "旧的一条",\n    file: "src/core/x.ts",\n  },\n];\n';
const BP_AFTER =
  'const CASES = [\n  {\n    feature: "旧的一条",\n    file: "src/core/x.ts",\n  },\n  {\n    feature: "新的一条",\n    file: "src/core/x.ts",\n  },\n];\n';
const TEST_BEFORE = 'test("旧的一条", () => {});\n';
const TEST_AFTER = 'test("旧的一条", () => {});\ntest("新的一条", () => {});\n';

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
