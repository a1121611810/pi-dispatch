import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
// worktree 隔离：建 / 观测 / 清扫。
// 关键：真 git 仓（`git init` 出来的），不是 mkdir .git 的假仓——worktree 只有真仓才有。
//
// 变异：`managedBranch` 的两处 `===`（`ref === undefined` / `name === ""`）各被本文件
// 现有用例杀死（实测：改一处分别红 5 条 / 3 条）——不需要「等价变异」豁免。
// （`messageOf` 的 `error instanceof Error ? error.message : String(error)`
// 在本仓只有「抛 Error」这一条可达路径 ⇒ 两支等价；变异器不改写三元分支，本来也不产变异点。）
//
// 等价变异（变异器杀不掉的，写清为何等价）：
//   · `mtime ?? 0` / `lastCommitMs ?? 0` → `|| 0`：取值只有 undefined 或正的时间戳，
//     `??` 与 `||` 在这两种取值上同值（0 只在恰为 0 时出现，两边也都给 0）。
//   · `mtime ?? 0` → `mtime ?? 1`：mtime 缺失时 age 从「now」变成「now - 1」毫秒，
//     两者都远大于任何 TTL ⇒ 过期判定同结果。
//   · `env ?? process.env` → `env || process.env`：env 只有 undefined 或对象两种取值。
//   · `options.now ?? Date.now` → `options.now || Date.now`：函数恒为真。
//   · `windowsHide: true` → false：只影响 Windows 的控制台窗口，行为不变。
//   · `GIT_MAX_BUFFER + 1` → `+ 0` / `- 1`：溢出哨兵变小，后续 chunk 仍判溢出。
//   · `isEmptyWorktree` 的 catch `return false` → true：读不到目录时按「空盘」处理，
//     随后的 `git worktree remove --force` 同样会因「目录不可读 / 不存在」失败 ⇒ 结果不变。
//   · 回收里 `result.code !== 0` → `!== 1`：这行只在回收失败后才走到（成功时目录已不在
//     ⇒ isEmptyWorktree 恒 false），失败码换成 1 也一样进不了强删分支 ⇒ 两向同结果。
//   · `child.stdout?.x` → `child.stdout.x`：stdio 恒是 pipe ⇒ stdout/stderr 恒有。
//   · `settled = true` → false：settle 可重复调用（resolve 与 clearTimeout 都幂等）。
//   · `Number(process.env.GIT_CONFIG_COUNT ?? "0")` → `|| "0"`：空串与 "0" 都得 0。
//   · `Number.isInteger(base) && base >= 0` → `||`：只在 GIT_CONFIG_COUNT 是负数（坏值）时
//     两边不同——但那时**裸 git** 先失败（too many entries），观测的第一个 git 调用也一样失败，
//     两向同结果 ⇒ 观察不到差别。
//   · `base >= 0 ? base : 0` → `base > 0 ? base : 1`：GIT_CONFIG_COUNT 差一条空条目，
//     git 照样只认我们写的那条（fsmonitor 仍关着），行为不变。
//
// `now - freshest <= ttlMs` 的 `<` 变体**不是等价变异**（差在「恰好等于 TTL」的那一毫秒），
// 它由「恰好到 TTL 边界 ⇒ 留（age == ttlMs 还没过期）」这条用例杀死（时钟从 `now` 缝注进去）。
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  branchNameFor,
  countDirtyLines,
  createWorktree,
  execFileGit,
  GIT_TIMEOUT_MS,
  managedBranch,
  OBSERVE_TIMEOUT_MS,
  observeWorktree,
  parseWorktreeList,
  realish,
  removeWorktree,
  resolveHead,
  sweepWorktrees,
  type GitRunner,
} from "../src/core/worktree.ts";

/**
 * 真 git 仓夹具：init + 本地 user + 基线提交。
 * 系统级 git 配置一律不看（GIT_CONFIG_NOSYSTEM=1），免得被机器上的怪配置带偏。
 */
function withGitProject<T>(fn: (dir: string, base: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-git-"));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const git = (args: string[], extraEnv: NodeJS.ProcessEnv = {}): string =>
    execFileSync("git", args, { cwd: dir, env: { ...env, ...extraEnv }, encoding: "utf8" });
  try {
    git(["init", "-b", "main"]);
  } catch {
    git(["init"]);
    git(["checkout", "-b", "main"]);
  }
  git(["config", "user.email", "verify@example.invalid"]);
  git(["config", "user.name", "verify"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", join(dir, ".no-hooks")]);
  writeFileSync(join(dir, "README.md"), "base\n");
  git(["add", "-A"]);
  // 基线提交放到 31 天前：清扫的过期判据看的是受管分支的提交时间，
  // 基线提交太新 ⇒ 永远不过期，「过期 ⇒ 清掉」那几条用例就失去意义了。
  const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
  git(["commit", "-m", "base"], { GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old });
  const base = git(["rev-parse", "HEAD"]).trim();
  return fn(dir, base);
}

/** 在夹具仓里跑一条 git。 */
function gitIn(dir: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): string {
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...extraEnv,
  };
  return execFileSync("git", args, { cwd: dir, env, encoding: "utf8" });
}

/**
 * 观测第一步要解析受管 admin 目录（真实仓才答得上来）⇒ 假 runner 得套一层：
 * 「问公共目录」走真 git，其余走假。
 */
function withCommonDir(dir: string, fake: GitRunner): GitRunner {
  return (args, cwd, timeoutMs) => {
    if (args[0] === "rev-parse" && args[1] === "--git-common-dir") {
      return execFileGit(args, dir, timeoutMs);
    }
    return fake(args, cwd, timeoutMs);
  };
}

/** 假 git runner：按「子命令 + 参数」喂结果，顺便记调用。 */
function fakeGit(handlers: { [key: string]: { code: number; stdout?: string; stderr?: string } }): {
  runner: GitRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const runner: GitRunner = (args) => {
    calls.push(args);
    for (const [key, result] of Object.entries(handlers)) {
      const [cmd, sub] = key.split(" ");
      if (args[0] === cmd && args[1] === sub) {
        return Promise.resolve({
          code: result.code,
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
        });
      }
    }
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  return { runner, calls };
}

// ── 分支名 ────────────────────────────────────────────────────────────────

test("分支名：受管分支是 pi-dispatch/<任务编号>", () => {
  assert.equal(branchNameFor("abc-123"), "pi-dispatch/abc-123");
});

// ── 建 ────────────────────────────────────────────────────────────────────

test("建：worktree 建在钉死的 base 上，分支是 pi-dispatch/<编号>", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    const created = await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    assert.equal(created.ok, true, created.error ?? "");
    assert.ok(existsSync(join(path, ".git")), "worktree 里有个 .git 文件");
    assert.equal(gitIn(path, ["rev-parse", "HEAD"]).trim(), base, "HEAD 就是钉死的 base");
    assert.equal(
      gitIn(path, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
      branchNameFor("task-1"),
      "在受管分支上",
    );
  });
});

test("worktree：分支建在受理时钉死的 baseCommit 上", async () => {
  await withGitProject(async (dir, base) => {
    // 父仓往前走一笔
    writeFileSync(join(dir, "README.md"), "moved\n");
    gitIn(dir, ["add", "-A"]);
    gitIn(dir, ["commit", "-m", "parent moved"]);
    const moved = gitIn(dir, ["rev-parse", "HEAD"]).trim();
    assert.notEqual(moved, base, "父仓 HEAD 确实前进了");
    // 但 worktree 还是建在受理时钉死的 base 上
    const path = join(dir, "wt", "task-1");
    const created = await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    assert.equal(created.ok, true, created.error ?? "");
    assert.equal(gitIn(path, ["rev-parse", "HEAD"]).trim(), base, "还是那个 base");
  });
});

test("建：base 不存在 ⇒ 建不出来，带理由", async () => {
  await withGitProject(async (dir) => {
    const created = await createWorktree(execFileGit, {
      repoRoot: dir,
      path: join(dir, "wt", "task-1"),
      branch: branchNameFor("task-1"),
      baseCommit: "0000000000000000000000000000000000000000",
    });
    assert.equal(created.ok, false);
    assert.ok((created.error ?? "").length > 0, "要说明为什么");
  });
});

// ── 观测 ──────────────────────────────────────────────────────────────────

test("观测：干净的工作区 ⇒ dirty 0、还在受管分支上、没领先", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const info = await observeWorktree(execFileGit, {
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.dirty, 0);
    assert.equal(info.onExpectedBranch, true);
    assert.equal(info.commitsAhead, 0);
    assert.equal(info.headCommit, base);
    assert.equal(info.missing, undefined);
    assert.equal(info.captureError, undefined);
  });
});

test("观测：有未提交改动 ⇒ dirty 1", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    writeFileSync(join(path, "canary.txt"), "x\n");
    const info = await observeWorktree(execFileGit, {
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.dirty, 1);
  });
});

test("观测：未跟踪目录里的 3 个文件 ⇒ dirty 3（不折叠成目录一行）", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    mkdirSync(join(path, "newdir"));
    for (const name of ["a", "b", "c"]) writeFileSync(join(path, "newdir", `${name}.txt`), "x\n");
    const info = await observeWorktree(execFileGit, {
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.dirty, 3, "数文件不数目录：3 个未跟踪文件就是 3");
  });
});

test("观测：孩子自己提交了 ⇒ commitsAhead 1、dirty 0", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    writeFileSync(join(path, "canary.txt"), "x\n");
    gitIn(path, ["add", "-A"]);
    gitIn(path, ["commit", "-m", "child"]);
    const info = await observeWorktree(execFileGit, {
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.commitsAhead, 1);
    assert.equal(info.dirty, 0);
  });
});

test("观测：目录被手工删了 ⇒ missing，不抛", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    rmSync(path, { recursive: true, force: true });
    const info = await observeWorktree(execFileGit, {
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.missing, true);
    assert.equal(info.dirty, undefined, "观测不到 ≠ 干净");
    assert.equal(info.captureError, undefined, "目录不在不是观测失败");
  });
});

test("观测：孩子换了分支 ⇒ onExpectedBranch false", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    gitIn(path, ["checkout", "-b", "other"]);
    const info = await observeWorktree(execFileGit, {
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.onExpectedBranch, false);
  });
});

test("worktree：观测失败只记 captureError，不回改终态", async () => {
  const boom: GitRunner = () => {
    throw new Error("git 炸了");
  };
  const info = await observeWorktree(boom, {
    path: tmpdir(),
    branch: branchNameFor("t"),
    baseCommit: "abc",
    repoRoot: tmpdir(),
  });
  assert.equal(info.captureError, "git 炸了");
  assert.equal(info.dirty, undefined, "观测不到 ≠ 干净");
  assert.equal(info.path, tmpdir());
});

test("观测：没有 repoRoot ⇒ 观测不了（一次 git 都不调，不退回在孩子目录裸跑）", async () => {
  const calls: string[][] = [];
  const runner: GitRunner = (args) => {
    calls.push(args);
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  const dir = mkdtempSync(join(tmpdir(), "dispatch-norepo-"));
  const info = await observeWorktree(runner, {
    path: dir,
    branch: branchNameFor("t"),
    baseCommit: "abc",
  });
  assert.equal(calls.length, 0, "没有可信仓库根 ⇒ 一次 git 都不调");
  assert.match(info.captureError ?? "", /缺少仓库根/, "记 captureError");
  assert.equal(info.dirty, undefined, "观测不到 ≠ 干净：不能填 0");
});

test("观测：四连 git 各自 5s 超时、建盘仍 30s（不拖住座位归还）", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const timeouts: Array<number | undefined> = [];
    const runner: GitRunner = (args, cwd, timeoutMs) => {
      timeouts.push(timeoutMs);
      if (args[0] === "rev-parse" && args[1] === "--git-common-dir") {
        return execFileGit(args, dir, timeoutMs);
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    };
    await observeWorktree(runner, {
      path,
      branch: branchNameFor("t"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(timeouts.length, 5, "解析 admin 目录一次 + 观测四次");
    assert.ok(
      timeouts.every((t) => t === OBSERVE_TIMEOUT_MS),
      "每次 git 调用都用独立的 5s 上限",
    );
    assert.equal(OBSERVE_TIMEOUT_MS, 5_000);
    assert.equal(GIT_TIMEOUT_MS, 30_000, "建盘仍用 30s");
  });
});

test("观测：命令失败但目录在 ⇒ 那个字段留空（dirty 不填 0）", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const { runner } = fakeGit({
      "status --porcelain": { code: 1, stderr: "boom" },
    });
    const info = await observeWorktree(withCommonDir(dir, runner), {
      path,
      branch: branchNameFor("t"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.dirty, undefined, "观测不到 ≠ 干净：不能填 0");
    assert.equal(info.captureError, undefined, "命令失败不是抛异常");
  });
});

test("观测：rev-list 给出小数或负数 ⇒ commitsAhead 留空，不谎报", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    for (const stdout of ["1.5", "-1"]) {
      const { runner } = fakeGit({ "rev-list --count": { code: 0, stdout } });
      const info = await observeWorktree(withCommonDir(dir, runner), {
        path,
        branch: branchNameFor("t"),
        baseCommit: base,
        repoRoot: dir,
      });
      assert.equal(info.commitsAhead, undefined, `${JSON.stringify(stdout)} 不是合法计数`);
    }
  });
});

// ── 观测的解析器 ──────────────────────────────────────────────────────────

test("解析：porcelain 的干扰行不是一条工作区", () => {
  const porcelain = [
    "worktree /repo/main",
    "HEAD abc",
    "branch refs/heads/main",
    "",
    "worktreesomething",
    "worktree /repo/wt",
    "HEAD def",
    "branch refs/heads/pi-dispatch/t1",
    "prunable gitdir file points to non-existent location",
  ].join("\n");
  const entries = parseWorktreeList(porcelain);
  assert.equal(entries.length, 2, "干扰行不算一条工作区");
  assert.equal(entries[0]!.path, "/repo/main");
  assert.equal(entries[0]!.branch, "refs/heads/main");
  assert.equal(entries[1]!.path, "/repo/wt");
  assert.equal(entries[1]!.branch, "refs/heads/pi-dispatch/t1");
});

test("解析：受管分支才认，用户自己的分支不认", () => {
  assert.equal(managedBranch("refs/heads/pi-dispatch/t1"), "pi-dispatch/t1");
  assert.equal(managedBranch("refs/heads/main"), undefined);
  assert.equal(managedBranch("refs/heads/pi-dispatch/"), undefined);
  assert.equal(managedBranch("refs/heads/pi-dispatch-other/t1"), undefined);
  assert.equal(managedBranch(undefined), undefined);
});

test("解析：porcelain 的脏行数就是脏文件数", () => {
  assert.equal(countDirtyLines(""), 0);
  assert.equal(countDirtyLines(" M src/a.ts\n"), 1);
  assert.equal(countDirtyLines(" M src/a.ts\n?? src/b.ts\n"), 2);
  assert.equal(countDirtyLines(" M src/a.ts\n\n"), 1, "空行不算");
});

// ── 清扫 ──────────────────────────────────────────────────────────────────

test("回收：目录本就不在 ⇒ removed 0（没删的不能算成删了）", async () => {
  const parent = mkdtempSync(join(tmpdir(), "dispatch-gone-"));
  const missing = join(parent, "never-created");
  const { runner } = fakeGit({}); // worktree remove 退出 0，但目录从来不在
  const result = await removeWorktree(runner, parent, missing);
  assert.deepEqual(result, { removed: 0, pruned: 0 });
  assert.equal(existsSync(missing), false);
});

test("清扫：无账本且过期 ⇒ 非强制地清掉目录与分支", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const past = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(path, past, past);
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: () => false,
    });
    assert.equal(result.removed, 1, "目录清掉了");
    assert.equal(existsSync(path), false);
    assert.equal(
      gitIn(dir, ["branch", "--list", branchNameFor("task-1")]).trim(),
      "",
      "分支也清掉了（已合并 ⇒ -d 成功）",
    );
  });
});

test("清扫：有账本的 worktree 不删", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const past = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(path, past, past);
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: (id) => id === "task-1",
    });
    assert.equal(result.removed, 0);
    assert.ok(existsSync(path), "有账本 ⇒ 不删");
  });
});

test("清扫：没到期 ⇒ 不删", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: () => false,
    });
    assert.equal(result.removed, 0);
    assert.ok(existsSync(path), "没到期 ⇒ 不删");
  });
});

test("清扫：脏 worktree 不强删（git 拒绝就留）", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    writeFileSync(join(path, "dirty.txt"), "x\n");
    const past = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(path, past, past);
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: () => false,
    });
    assert.equal(result.removed, 0, "git 拒了 ⇒ 留下");
    assert.equal(result.pruned, 0, "没删成 ⇒ 不算删了（不谎报分支已清）");
    assert.ok(existsSync(path), "脏的目录留着（证据不丢）");
  });
});

test("清扫：未合并分支不强删", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    // 孩子提交了一笔父仓没有的提交 ⇒ 分支未合并。
    // 提交时间拨到 31 天前：清扫的新鲜度看受管分支的提交时间（拨到现在就不过期了）。
    const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
    writeFileSync(join(path, "canary.txt"), "x\n");
    gitIn(path, ["add", "-A"]);
    gitIn(path, ["commit", "-m", "child"], { GIT_AUTHOR_DATE: old, GIT_COMMITTER_DATE: old });
    const past = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(path, past, past);
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: () => false,
    });
    assert.equal(result.removed, 1, "干净的工作区删得掉");
    assert.equal(result.pruned, 0, "未合并的分支删不掉");
    assert.ok(
      gitIn(dir, ["branch", "--list", branchNameFor("task-1")]).includes("pi-dispatch/task-1"),
      "分支留着（证据不丢）",
    );
  });
});

test("清扫：孩子换过分支的受管目录照收（目录删、分支保留）", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    // 孩子自己换了分支：worktree list 里那条的 branch 不再是 pi-dispatch/* ⇒ 分支认不出
    gitIn(path, ["checkout", "-b", "wip"]);
    const past = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(path, past, past);
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: () => false,
    });
    assert.equal(result.removed, 1, "分支认不出也回收目录（不然永远留成孤儿）");
    assert.equal(existsSync(path), false);
    assert.equal(result.pruned, 0, "分支未知 ⇒ 不碰分支");
    assert.ok(
      gitIn(dir, ["branch", "--list", branchNameFor("task-1")]).includes("pi-dispatch/task-1"),
      "受管分支保留（证据不丢）",
    );
    assert.ok(gitIn(dir, ["branch", "--list", "wip"]).includes("wip"), "孩子换到的分支也保留");
  });
});

test("清扫：detached 的受管目录照收（目录删、无分支可删）", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    gitIn(path, ["checkout", "--detach"]);
    const past = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(path, past, past);
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: () => false,
    });
    assert.equal(result.removed, 1);
    assert.equal(result.pruned, 0);
    assert.equal(existsSync(path), false);
    assert.ok(
      gitIn(dir, ["branch", "--list", branchNameFor("task-1")]).includes("pi-dispatch/task-1"),
      "受管分支保留",
    );
  });
});

test("清扫：用户自己的 worktree 不被误清", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    mkdirSync(worktreesDir, { recursive: true });
    // 用户自己在受管根旁边建的（路径前缀相同但不是子目录）
    const sibling = join(dir, "bucket", "worktreesomething");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path: sibling,
      branch: "pi-dispatch/user-owned",
      baseCommit: base,
    });
    // 用户自己在别处建的
    const elsewhere = join(dir, "user-wt");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path: elsewhere,
      branch: "pi-dispatch/user-owned-2",
      baseCommit: base,
    });
    const past = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(sibling, past, past);
    utimesSync(elsewhere, past, past);
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: () => false,
    });
    assert.equal(result.removed, 0, "一个都不该动");
    assert.ok(existsSync(sibling), "worktreesomething 不是受管根下的目录");
    assert.ok(existsSync(elsewhere), "用户自己的 worktree 不动");
  });
});

test("清扫：手工删掉的目录不重建，只清元数据", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    rmSync(path, { recursive: true, force: true });
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: () => false,
    });
    assert.equal(result.removed, 0, "目录本来就不在 ⇒ 我们没删过目录");
    assert.equal(existsSync(path), false, "不重建");
    assert.ok(!gitIn(dir, ["worktree", "list", "--porcelain"]).includes(path), "git 元数据清掉了");
  });
});

test("清扫：目录已不在但受管分支刚提交过 ⇒ 仍清掉元数据", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    // 孩子提交了一笔（时间＝现在）⇒ 受管分支是新的
    writeFileSync(join(path, "canary.txt"), "x\n");
    gitIn(path, ["add", "-A"]);
    gitIn(path, ["commit", "-m", "child"]);
    // 目录被手工删掉：只剩元数据要清，没有工作数据会丢
    rmSync(path, { recursive: true, force: true });
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: () => false,
    });
    assert.equal(result.removed, 0, "目录本来就不在 ⇒ 我们没删过目录");
    assert.ok(!gitIn(dir, ["worktree", "list", "--porcelain"]).includes(path), "git 元数据清掉了");
    assert.ok(
      gitIn(dir, ["branch", "--list"]).includes(branchNameFor("task-1")),
      "未合并分支保留（证据不丢）",
    );
  });
});

test("清扫：单批上限生效（maxPerBatch）", async () => {
  const worktreesDir = mkdtempSync(join(tmpdir(), "dispatch-batch-"));
  const porcelain = ["task-1", "task-2", "task-3"]
    .map((id) => `worktree ${join(worktreesDir, id)}\nbranch refs/heads/pi-dispatch/${id}\n`)
    .join("\n");
  const { runner, calls } = fakeGit({ "worktree list": { code: 0, stdout: porcelain } });
  const result = await sweepWorktrees({
    git: runner,
    repoRoot: "/nope",
    worktreesDir,
    ttlMs: 0,
    hasLedger: () => false,
    maxPerBatch: 1,
  });
  const removes = calls.filter((c) => c[0] === "worktree" && c[1] === "remove");
  assert.equal(removes.length, 1, "一批最多清 maxPerBatch 个");
  assert.equal(result.pruned, 1, "只清了一个分支");
});

test("清扫：maxPerBatch 显式给 0 ⇒ 这一批一个都不清（0 不是缺省）", async () => {
  const worktreesDir = mkdtempSync(join(tmpdir(), "dispatch-batch-zero-"));
  const porcelain = `worktree ${join(worktreesDir, "task-1")}\nbranch refs/heads/pi-dispatch/task-1\n`;
  const { runner, calls } = fakeGit({ "worktree list": { code: 0, stdout: porcelain } });
  const result = await sweepWorktrees({
    git: runner,
    repoRoot: "/nope",
    worktreesDir,
    ttlMs: 0,
    hasLedger: () => false,
    maxPerBatch: 0,
  });
  const removes = calls.filter((c) => c[0] === "worktree" && c[1] === "remove");
  assert.equal(removes.length, 0, "显式的 0 就是一批都不做，不落回缺省 500");
  assert.equal(result.removed, 0);
  assert.equal(result.pruned, 0);
});

test("清扫：没有受管根目录 ⇒ 一个 git 都不调", async () => {
  const { runner, calls } = fakeGit({});
  const result = await sweepWorktrees({
    git: runner,
    repoRoot: "/nope",
    worktreesDir: join(tmpdir(), "dispatch-git-never-created"),
    ttlMs: 0,
    hasLedger: () => false,
  });
  assert.equal(result.removed, 0);
  assert.equal(result.pruned, 0);
  assert.equal(calls.length, 0, "默认关时零 git 调用");
});

test("清扫：git 报错 ⇒ 什么都不清", async () => {
  const { runner } = fakeGit({ "worktree list": { code: 128, stderr: "not a git repository" } });
  const result = await sweepWorktrees({
    git: runner,
    repoRoot: "/nope",
    worktreesDir: tmpdir(),
    ttlMs: 0,
    hasLedger: () => false,
  });
  assert.equal(result.removed, 0);
  assert.equal(result.pruned, 0);
});

test("清扫：绝不用全局 prune（只逐条 remove）", async () => {
  const { runner, calls } = fakeGit({
    "worktree list": { code: 0, stdout: "" },
  });
  await sweepWorktrees({
    git: runner,
    repoRoot: "/nope",
    worktreesDir: tmpdir(),
    ttlMs: 0,
    hasLedger: () => false,
  });
  for (const call of calls) {
    assert.ok(!(call[0] === "worktree" && call[1] === "prune"), "不许全局 prune");
  }
});

// ── 真跑 git ──────────────────────────────────────────────────────────────

test("真跑 git：读得到 HEAD，读不到就报失败", async () => {
  await withGitProject(async (dir, base) => {
    const head = await resolveHead(execFileGit, dir);
    assert.equal(head, base);
    // 非 git 目录 ⇒ 抛（引擎据此退回，不留痕）
    await assert.rejects(
      () => resolveHead(execFileGit, join(tmpdir(), "dispatch-not-a-repo-" + Date.now())),
      /HEAD/,
    );
  });
});

test("真跑 git：失败也给结果（不抛），code 非 0", async () => {
  const result = await execFileGit(["rev-parse", "--verify", "HEAD"], tmpdir());
  assert.notEqual(result.code, 0);
  assert.ok(result.stderr.length > 0 || result.stdout.length > 0);
});

test("真跑 git：起不来（cwd 不存在）⇒ code 1，不是 0", async () => {
  const result = await execFileGit(
    ["rev-parse", "--verify", "HEAD"],
    join(tmpdir(), "dispatch-no-such-dir-" + Date.now()),
  );
  assert.equal(result.code, 1, "起不来 ⇒ 非 0（0 会被当成成功）");
});

test("真跑 git：stdout 拿得到", async () => {
  await withGitProject(async (dir, base) => {
    const result = await execFileGit(["rev-parse", "HEAD"], dir);
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), base);
  });
});

// ── 假 runner 的解析器边界 ────────────────────────────────────────────────

test("假 runner：命令失败 ⇒ 该字段留空，不是 0", async () => {
  const { runner } = fakeGit({
    "rev-parse --verify": { code: 128, stderr: "bad" },
    "status --porcelain": { code: 0, stdout: " M a\n" },
  });
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const info = await observeWorktree(withCommonDir(dir, runner), {
      path,
      branch: "pi-dispatch/t",
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.headCommit, undefined, "读不到 HEAD ⇒ 留空，不填 0");
    assert.equal(info.dirty, 1, "别的字段照常");
  });
});

test("假 runner：commitsAhead 不是非负整数 ⇒ undefined（不落 null）", async () => {
  const { runner } = fakeGit({
    "rev-list --count": { code: 0, stdout: "not-a-number\n" },
  });
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const info = await observeWorktree(withCommonDir(dir, runner), {
      path,
      branch: "pi-dispatch/t",
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.commitsAhead, undefined, "非法输出给 undefined，不给 NaN");
    assert.equal(
      JSON.stringify(info).includes('"commitsAhead":null'),
      false,
      "序列化后没有 null——「没观测到」不许变成「0 个提交」的谎报",
    );
  });
});

// ── 观测链：钉在受管仓里（孩子说了算的地方不跑 git） ───────────────────────

test("观测：孩子把 .git 换成自己的仓 ⇒ 观测到的还是受管分支（孩子的提交不算数）", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    // 孩子把 .git 换成自建仓库，还在里面提交了一笔
    rmSync(join(path, ".git"), { recursive: true, force: true });
    gitIn(path, ["init", "-b", "main"]);
    gitIn(path, ["config", "user.email", "kid@example.invalid"]);
    gitIn(path, ["config", "user.name", "kid"]);
    writeFileSync(join(path, "canary.txt"), "x\n");
    gitIn(path, ["add", "-A"]);
    gitIn(path, ["commit", "-m", "kid"]);
    const info = await observeWorktree(execFileGit, {
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.captureError, undefined, info.captureError);
    assert.equal(info.headCommit, base, "HEAD 还是受管的那个");
    assert.equal(info.commitsAhead, 0, "孩子的提交不进 commitsAhead");
    assert.equal(info.onExpectedBranch, true, "还在受管分支上");
  });
});

test("观测：仓里有多个 worktree ⇒ 各自认自己的 admin 目录（不认错盘）", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const one = join(worktreesDir, "task-1");
    const two = join(worktreesDir, "task-2");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path: one,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path: two,
      branch: branchNameFor("task-2"),
      baseCommit: base,
    });
    writeFileSync(join(one, "a.txt"), "x\n");
    writeFileSync(join(two, "b.txt"), "x\n");
    writeFileSync(join(two, "c.txt"), "x\n");
    const infoOne = await observeWorktree(execFileGit, {
      path: one,
      branch: branchNameFor("task-1"),
      baseCommit: base,
      repoRoot: dir,
    });
    const infoTwo = await observeWorktree(execFileGit, {
      path: two,
      branch: branchNameFor("task-2"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(infoOne.captureError, undefined, infoOne.captureError);
    assert.equal(infoTwo.captureError, undefined, infoTwo.captureError);
    assert.equal(infoOne.onExpectedBranch, true, "task-1 在自己的分支上（没认成 task-2 的盘）");
    assert.equal(infoTwo.onExpectedBranch, true, "task-2 在自己的分支上");
    assert.equal(infoOne.dirty, 1, "task-1 的脏文件数是它自己的");
    assert.equal(infoTwo.dirty, 2, "task-2 的脏文件数是它自己的");
  });
});

test("观测：仓库根不是 git 仓 ⇒ captureError 说清失败原因", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-notrepo-"));
  const info = await observeWorktree(execFileGit, {
    path: dir,
    branch: branchNameFor("t"),
    baseCommit: "abc",
    repoRoot: dir,
  });
  assert.match(info.captureError ?? "", /解析 git 公共目录失败/, info.captureError);
  assert.match(info.captureError ?? "", /not a git repository/, "错误里带上了 git 的原因");
});

test("观测：git 失败且没给 stderr ⇒ 错误里带退出码（不是 NaN）", async () => {
  const runner: GitRunner = () => Promise.resolve({ code: 5, stdout: "", stderr: "" });
  const dir = mkdtempSync(join(tmpdir(), "dispatch-codec-"));
  const info = await observeWorktree(runner, {
    path: dir,
    branch: branchNameFor("t"),
    baseCommit: "abc",
    repoRoot: dir,
  });
  assert.match(info.captureError ?? "", /code 5/, info.captureError);
  assert.doesNotMatch(info.captureError ?? "", /NaN/, "退出码是数字，不是 NaN");
});

test("resolveHead：不是 git 仓 ⇒ 抛错且说清原因", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-notrepo2-"));
  await assert.rejects(
    () => resolveHead(execFileGit, dir),
    (error: Error) => {
      assert.match(error.message, /rev-parse/, error.message);
      assert.match(error.message, /not a git repository/, "错误里带上了 git 的原因");
      return true;
    },
  );
});

test("建：建不出来 ⇒ 错误里有 git 的原因（不是空消息）", async () => {
  await withGitProject(async (dir) => {
    const created = await createWorktree(execFileGit, {
      repoRoot: dir,
      path: join(dir, "wt", "task-1"),
      branch: branchNameFor("task-1"),
      baseCommit: "nosuchbasecommit",
    });
    assert.equal(created.ok, false);
    assert.match(created.error ?? "", /worktree add 失败/, created.error);
    assert.match(created.error ?? "", /nosuchbasecommit/, "错误里带上了 git 的原因");
  });
});

test("观测：父仓 config 里的 fsmonitor 钩子不会被执行（观测不替孩子跑脚本）", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const marker = join(dir, "hook-ran");
    const hook = join(dir, "fsmonitor.sh");
    writeFileSync(hook, "#!/bin/sh\ntouch " + marker + "\n");
    chmodSync(hook, 0o755);
    gitIn(dir, ["config", "core.fsmonitor", hook]);
    const info = await observeWorktree(execFileGit, {
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.captureError, undefined, info.captureError);
    assert.equal(existsSync(marker), false, "fsmonitor 钩子没有被执行");
  });
});

test("观测：孩子伪造了自己的仓库 ⇒ dirty 仍反映真实文件差异（父方不误判「什么都没交」）", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    rmSync(join(path, ".git"), { recursive: true, force: true });
    gitIn(path, ["init", "-b", "main"]);
    gitIn(path, ["config", "user.email", "kid@example.invalid"]);
    gitIn(path, ["config", "user.name", "kid"]);
    writeFileSync(join(path, "canary.txt"), "x\n");
    gitIn(path, ["add", "-A"]);
    gitIn(path, ["commit", "-m", "kid"]);
    const info = await observeWorktree(execFileGit, {
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
      repoRoot: dir,
    });
    assert.equal(info.dirty, 1, "孩子写的文件在受管 index 下看得见（不是「什么都没交」）");
  });
});

// ── 建盘与回收的契约 ─────────────────────────────────────────────────────

test("建：分支名不以 pi-dispatch/ 开头 ⇒ 拒绝（不是受管分支就不建）", async () => {
  await withGitProject(async (dir, base) => {
    const created = await createWorktree(execFileGit, {
      repoRoot: dir,
      path: join(dir, "wt", "task-1"),
      branch: "main",
      baseCommit: base,
    });
    assert.equal(created.ok, false);
    assert.ok((created.error ?? "").includes("受管"), created.error);
    assert.ok(
      (created.error ?? "").includes("main"),
      "消息里要看得见是哪个分支： " + created.error,
    );
    assert.equal(existsSync(join(dir, "wt", "task-1")), false, "没建盘");
  });
});

test("回收：受管根是空串 ⇒ 什么都不删（连 git 都不问）", async () => {
  const calls: string[][] = [];
  const runner: GitRunner = (args) => {
    calls.push(args);
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  };
  const result = await removeWorktree(
    runner,
    "/repo",
    "/somewhere/task-1",
    "pi-dispatch/task-1",
    "",
  );
  assert.equal(result.removed, 0);
  assert.equal(result.pruned, 0);
  assert.equal(calls.length, 0, "空根 ⇒ 什么都不在根下 ⇒ 一次 git 都不调");
});

test("回收：路径不在受管根下 ⇒ 不删（连 git 都不问）", async () => {
  await withGitProject(async (dir) => {
    const outside = join(dir, "user-dir");
    mkdirSync(outside, { recursive: true });
    const { runner, calls } = fakeGit({});
    const result = await removeWorktree(
      runner,
      dir,
      outside,
      undefined,
      join(dir, "bucket", "worktrees"),
    );
    assert.deepEqual(result, { removed: 0, pruned: 0 });
    assert.equal(calls.length, 0, "连 git 都不问");
    assert.ok(existsSync(outside), "用户的目录还在");
  });
});

test("回收：空盘（除 .git 外没有文件）⇒ 强制清掉（半成品让清扫能收敛）", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    // 建了一半：工作区被清空，只剩 .git（受管 index 里还记着文件 ⇒ git 自己会拒）
    for (const name of readdirSync(path)) {
      if (name === ".git") continue;
      rmSync(join(path, name), { recursive: true, force: true });
    }
    const result = await removeWorktree(
      execFileGit,
      dir,
      path,
      branchNameFor("task-1"),
      join(dir, "wt"),
    );
    assert.equal(result.removed, 1, "空盘清掉了");
    assert.equal(existsSync(path), false);
  });
});

// ── git runner：超时与残余进程 ───────────────────────────────────────────

test("超时：git 挂住 ⇒ 整组杀掉（不留残余进程）", async (t) => {
  await withGitProject(async (dir) => {
    const pidFile = join(dir, "slow.pid");
    const script = join(dir, "slow.sh");
    writeFileSync(script, "#!/bin/sh\necho $$ > " + pidFile + "\nsleep 30\n");
    chmodSync(script, 0o755);
    // 超时用 mock 时钟触发：真墙钟赛跑（超时 vs 脚本启动）机器一忙就假红。
    // mock 只开 setTimeout（Date 不动），pid 与死亡等待走真实时钟。
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const call = execFileGit(["-c", "alias.hang=!" + script, "hang"], dir, 3000);
      // 脚本起来了吗？（没起来就验不到「没留残余」）
      let pid = 0;
      const readyDeadline = Date.now() + 15_000;
      while (pid === 0 && Date.now() < readyDeadline) {
        await sleep(25);
        if (!existsSync(pidFile)) continue;
        const parsed = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
      }
      // 超时到了 ⇒ git 拉起的这个孙进程不该还在（整组杀掉了）
      t.mock.timers.tick(3000);
      const result = await call;
      assert.ok(pid > 0, "脚本起来了（否则这条用例验不到任何东西）");
      assert.equal(result.timedOut, true, "超时由测试时钟触发");
      let alive = true;
      const deathDeadline = Date.now() + 5_000;
      while (alive && Date.now() < deathDeadline) {
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        if (alive) await sleep(25);
      }
      assert.equal(alive, false, "超时后没有残余的 git/hook 进程");
    } finally {
      // 复位必须在夹具回调内：夹具清理要真实时钟。
      t.mock.timers.reset();
    }
  });
});

test("超时：结果带 timedOut 与错误码（父方分得清「超时」与「git 自己失败」）", async () => {
  await withGitProject(async (dir) => {
    const result = await execFileGit(["-c", "alias.hang=!sleep 30", "hang"], dir, 200);
    assert.equal(result.timedOut, true);
    assert.equal(result.errorCode, "ETIMEDOUT");
    assert.notEqual(result.code, 0, "超时不是成功");
    assert.notEqual(result.code, 1, "超时不是「退出 1」");
  });
});

// ── 清扫的新鲜度判据 ─────────────────────────────────────────────────────

test("清扫：目录 mtime 陈旧但受管分支刚提交过 ⇒ 不删（新鲜度看提交时间）", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    // 孩子提交了一笔（时间＝现在）⇒ 受管分支是新的
    writeFileSync(join(path, "canary.txt"), "x\n");
    gitIn(path, ["add", "-A"]);
    gitIn(path, ["commit", "-m", "child"]);
    // 目录 mtime 拨到 31 天前（孩子往子目录写文件不会刷新它）
    const past = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(path, past, past);
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs: 30 * 86_400_000,
      hasLedger: () => false,
    });
    assert.equal(result.removed, 0, "分支刚提交过 ⇒ 不删");
    assert.ok(existsSync(path), "目录还在");
  });
});

test("清扫：恰好到 TTL 边界 ⇒ 留（age == ttlMs 还没过期）", async () => {
  await withGitProject(async (dir, base) => {
    const worktreesDir = join(dir, "bucket", "worktrees");
    const path = join(worktreesDir, "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const ttlMs = 30 * 86_400_000;
    // 整秒：utimesSync 的精度是秒，年龄才刚好等于 TTL（差 1ms 就不算边界了）
    const T = Math.floor(Date.now() / 1000) * 1000;
    utimesSync(path, new Date(T - ttlMs), new Date(T - ttlMs));
    const result = await sweepWorktrees({
      git: execFileGit,
      repoRoot: dir,
      worktreesDir,
      ttlMs,
      hasLedger: () => false,
      now: () => T,
    });
    assert.equal(result.removed, 0, "恰好到 TTL ⇒ 还没过期 ⇒ 不删");
    assert.ok(existsSync(path), "目录还在");
  });
});

// ── 守护：realish 与 git runner 的边界 ───────────────────────────────────

test("realish：符号链接 ⇒ 归一到真实路径", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-realish-"));
  const real = join(dir, "real");
  mkdirSync(real);
  const link = join(dir, "link");
  symlinkSync(real, link);
  assert.equal(realish(link), realish(real), "链接与目标归一到同一条路径");
});

test("realish：同前缀的兄弟目录不在根下（worktreesomething ≠ worktrees/）", () => {
  const root = join(tmpdir(), "dispatch-root");
  assert.equal(realish(root + "something").startsWith(realish(root) + sep), false);
});

test("realish：路径不存在 ⇒ 回退原值", () => {
  const missing = join("/dispatch-not-there-" + Date.now(), "a", "b");
  assert.equal(realish(missing), missing);
});

test("真跑 git：git 不在 PATH ⇒ 给结果（不挂死）", async () => {
  const result = await execFileGit(["--version"], tmpdir(), 5_000, { ...process.env, PATH: "" });
  assert.notEqual(result.code, 0);
  assert.equal(result.errorCode, "ENOENT");
  assert.match(result.stderr, /ENOENT/, "失败原因要说清（父方分得清「git 没装」还是别的）");
});

test("真跑 git：git 被信号杀掉 ⇒ 算失败（不是退出 0）", async () => {
  // alias 的 shell 的父进程就是 git ⇒ kill -9 $PPID 打死的是 git 本身
  const result = await execFileGit(["-c", "alias.kill=!kill -9 $PPID", "kill"], tmpdir(), 5_000);
  assert.notEqual(result.code, 0, "被信号杀掉不是成功");
  assert.equal(result.errorCode, "SIGKILL");
});

test("真跑 git：成功时不带 errorCode（只有失败才有）", async () => {
  const result = await execFileGit(["--version"], tmpdir(), 5_000);
  assert.equal(result.code, 0);
  assert.equal(result.errorCode, undefined, "成功时不带 errorCode");
});

test("回收：父仓 config 里的 fsmonitor 钩子不会被执行（回收路径也不替孩子跑脚本）", async () => {
  await withGitProject(async (dir, base) => {
    const path = join(dir, "wt", "task-1");
    await createWorktree(execFileGit, {
      repoRoot: dir,
      path,
      branch: branchNameFor("task-1"),
      baseCommit: base,
    });
    const marker = join(dir, "hook-ran");
    const hook = join(dir, "fsmonitor.sh");
    writeFileSync(hook, "#!/bin/sh\ntouch " + marker + "\n");
    chmodSync(hook, 0o755);
    gitIn(dir, ["config", "core.fsmonitor", hook]);
    const result = await removeWorktree(
      execFileGit,
      dir,
      path,
      branchNameFor("task-1"),
      join(dir, "wt"),
    );
    assert.equal(result.removed, 1, "目录清掉了");
    assert.equal(existsSync(marker), false, "回收路径没有替孩子跑脚本");
  });
});

test("超时：逃出进程组的孙进程也不许把宿主拖住（一次性宿主要能自己退出）", async () => {
  const moduleUrl = new URL("../src/core/worktree.ts", import.meta.url).href;
  const helper = join(tmpdir(), "dispatch-hang-" + Date.now() + ".mjs");
  // 孙进程 setsid 逃出进程组（我们杀不到它）并攥着 stdout ⇒ 管道一直不关。
  const alias = 'alias.hang=!python3 -c "import os,time; os.setsid(); time.sleep(30)"';
  writeFileSync(
    helper,
    "import { execFileGit } from " +
      JSON.stringify(moduleUrl) +
      ';\nawait execFileGit(["-c", ' +
      JSON.stringify(alias) +
      ', "hang"], ' +
      JSON.stringify(tmpdir()) +
      ", 500);\n",
  );
  const child = spawn(process.execPath, [helper], { stdio: "ignore" });
  const exited = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 20_000);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  child.kill("SIGKILL");
  assert.equal(exited, true, "宿主进程没有被逃出进程组的孙进程拖住（一次性宿主必须能退出）");
});

test("真跑 git：输出恰好到上限 ⇒ 不算失败（上限排他；超一字节才算）", async () => {
  await withGitProject(async (dir) => {
    const cap = 8 * 1024 * 1024;
    const exact = join(dir, "exact.bin");
    writeFileSync(exact, Buffer.alloc(cap, 0x78));
    const ok = await execFileGit(["-c", "alias.big=!cat " + exact, "big"], dir, 30_000);
    assert.equal(ok.code, 0, "恰好 8MB ⇒ 没超上限 ⇒ 成功");
    assert.equal(ok.stdout.length, cap, "内容完整（没被截断）");
    const over = join(dir, "over.bin");
    writeFileSync(over, Buffer.alloc(cap + 1, 0x78));
    const bad = await execFileGit(["-c", "alias.big=!cat " + over, "big"], dir, 30_000);
    assert.notEqual(bad.code, 0, "超一字节 ⇒ 算失败");
    assert.ok(bad.stderr.includes("上限"), bad.stderr);
  });
});

test("真跑 git：stderr 恰好到上限 ⇒ 不算失败（上限排他）", async () => {
  await withGitProject(async (dir) => {
    const cap = 8 * 1024 * 1024;
    const exact = join(dir, "exact.bin");
    writeFileSync(exact, Buffer.alloc(cap, 0x78));
    const ok = await execFileGit(["-c", "alias.big=!cat " + exact + " 1>&2", "big"], dir, 30_000);
    assert.equal(ok.code, 0, "stderr 恰好 8MB ⇒ 没超上限 ⇒ 成功");
    const over = join(dir, "over.bin");
    writeFileSync(over, Buffer.alloc(cap + 1, 0x78));
    const bad = await execFileGit(["-c", "alias.big=!cat " + over + " 1>&2", "big"], dir, 30_000);
    assert.notEqual(bad.code, 0, "stderr 超一字节 ⇒ 算失败");
    assert.ok(bad.stderr.includes("上限"), bad.stderr);
  });
});

test("真跑 git：输出超过上限 ⇒ 这次调用算失败（不返回「成功但被截断」）", async () => {
  await withGitProject(async (dir) => {
    const big = join(dir, "big.txt");
    writeFileSync(big, "x".repeat(9 * 1024 * 1024));
    const result = await execFileGit(["-c", "alias.big=!cat " + big, "big"], dir, 30_000);
    assert.notEqual(result.code, 0, "超上限 ⇒ 算失败（调用方据此把字段留空，不拿偏小的数）");
    assert.ok(result.stderr.includes("上限"), result.stderr);
  });
});
