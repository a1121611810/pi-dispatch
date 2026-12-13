import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import type { WorktreeInfo } from "./worktree-types.ts";

// worktree 隔离：把子代理放进独立的 git 工作区。
//   建：git worktree add -b <branch> <path> <baseCommit>（base 在受理时钉死，排队期间不漂移）
//   观：孩子跑完后看它留下了什么（脏不脏、提交了几个、还在不在那个分支上）
//   扫：没有账本（没人认领）且过了 TTL ⇒ 非强制地清掉
//
// 四条硬规矩：
//   ① 观测永不抛——观测失败只记 captureError，不回改终态（孩子已经跑完，终态是既成事实）。
//   ② 清扫只用非强制（worktree remove / branch -d）——脏的、未合并的一律留下：
//      宁可留垃圾，不可删证据。空盘是例外：除 .git 外没有文件 ⇒ 没有证据可丢。
//   ③ 严禁 git worktree prune（全局清理）——那会动到用户自己的 worktree。
//      只按目录逐个清，且只清受管根下的。
//   ④ 观测只在受管仓里发生——git 一律带着受管 admin 目录跑，且**不在孩子目录里执行 git**。
//      孩子的工作区是它说了算的地方：在那里跑 git，观测链就被孩子的配置带偏了。

/** git 调用的超时（毫秒）：挂死的 git 不许拖住整个流程。 */
export const GIT_TIMEOUT_MS = 30_000;

/**
 * 观测调用的超时（毫秒）：观测只是收据，发生在终态写入前、座位还没归还。
 * 给四次 git 各 30s ⇒ 一个挂死的 git 能把座位（和一次性宿主）扣住两分钟；
 * 观测允许失败（captureError），所以收紧到 5s，建盘仍用 30s。
 */
export const OBSERVE_TIMEOUT_MS = 5_000;

/** git 输出的上限（字节）：worktree list 之类的输出很小，但保险。 */
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

/** 输出撞上限时的话：这次调用算失败，不返回「成功但被截断」。 */
const OVER_LIMIT = "git 输出超过 " + GIT_MAX_BUFFER + " 字节上限";

/** 超时的退出码：跟 timeout(1) 一个口径——「被杀掉」不是「git 退出 1」。 */
const GIT_TIMEOUT_EXIT_CODE = 124;

/** 受管分支的前缀（refs 形式，与 git worktree list --porcelain 的输出一致）。 */
const MANAGED_BRANCH_PREFIX = "refs/heads/pi-dispatch/";

/** 受管分支的短名前缀。 */
const MANAGED_BRANCH_NAME = "pi-dispatch/";

export interface GitResult {
  /** 退出码；0 = 成功。 */
  code: number;
  stdout: string;
  stderr: string;
  /** 这次调用是被超时杀掉的（不是 git 自己失败） */
  timedOut?: boolean;
  /** 原始错误码（超时 ETIMEDOUT；git 没装 ENOENT；被杀则是信号名） */
  errorCode?: string;
}

/**
 * 跑 git 的口子：参数数组、无 shell。测试注入假实现。
 * env 用来钉死受管 gitdir 与工作区（见 pinnedEnv）——不碰参数形状，
 * 假实现按 args[0]/args[1] 匹配的老用例不用改。
 */
export type GitRunner = (
  args: string[],
  cwd: string,
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv,
) => Promise<GitResult>;

/** 杀整组：detached 的子进程自成进程组，负 pid 杀的是组（git 拉起的 hook 一起走）。 */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * 真跑 git：spawn 参数数组（不经 shell ⇒ 路径里的空格、引号不作妖）。
 * 失败也返回结果（不抛）——调用方按 code 自己判。
 * detached ⇒ 子进程自成进程组；超时时整组杀，不给 git 拉起的 hook 留残余进程。
 */
export const execFileGit: GitRunner = (args, cwd, timeoutMs = GIT_TIMEOUT_MS, env) =>
  new Promise<GitResult>((resolveResult) => {
    const child = spawn("git", args, {
      cwd,
      env: env ?? process.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let outBytes = 0;
    let errBytes = 0;
    let overflow = false;
    // 撞上限 ⇒ 这次调用算失败（调用方据此把字段留空），不返回「成功但被截断」。
    const take = (
      chunk: string,
      current: string,
      bytes: number,
    ): { text: string; bytes: number } => {
      const size = Buffer.byteLength(chunk, "utf8");
      if (bytes + size > GIT_MAX_BUFFER) {
        overflow = true;
        return { text: "", bytes: GIT_MAX_BUFFER + 1 };
      }
      return { text: current + chunk, bytes: bytes + size };
    };
    // setEncoding：多字节字符跨 chunk 时不会拼出乱码（中文路径/分支名常见）。
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      const next = take(chunk, stdout, outBytes);
      stdout = next.text;
      outBytes = next.bytes;
    });
    child.stderr?.on("data", (chunk: string) => {
      const next = take(chunk, stderr, errBytes);
      stderr = next.text;
      errBytes = next.bytes;
    });
    let settled = false;
    const settle = (result: GitResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };
    const timer = setTimeout(() => {
      killGroup(child);
      // 管道与子进程句柄一起放开：逃出进程组的孙进程还攥着 stdout，
      // 不放开的话宿主进程退不出去（一次性宿主必须能退出）。
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      // 超时当场收工：不等 close——逃出进程组的孙进程会一直撑着管道，
      // close 永不来的话这次 git 调用就永远不返回（观测的 5s 上限形同虚设）。
      settle({
        code: GIT_TIMEOUT_EXIT_CODE,
        stdout,
        stderr,
        timedOut: true,
        errorCode: "ETIMEDOUT",
      });
    }, timeoutMs);
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      settle({
        code: 1,
        stdout,
        stderr: stderr || String(error),
        ...(code === undefined ? {} : { errorCode: code }),
      });
    });
    child.on("close", (code, signal) => {
      // 超时那条路已经在定时器里 settle 过了（当场收工，不等 close）⇒ 这里只管非超时。
      if (overflow) {
        settle({ code: 1, stdout: "", stderr: OVER_LIMIT });
        return;
      }
      settle({
        code: code ?? 1,
        stdout,
        stderr,
        ...(signal === null ? {} : { errorCode: signal }),
      });
    });
  });

/** 受管分支名：pi-dispatch/<taskId>。 */
export function branchNameFor(taskId: string): string {
  return `${MANAGED_BRANCH_NAME}${taskId}`;
}

/** 读仓库当前的 HEAD（受理时钉 base 用）。读不到就抛——引擎据此退回，不留痕。 */
export async function resolveHead(git: GitRunner, repoRoot: string): Promise<string> {
  const result = await git(["rev-parse", "--verify", "HEAD"], repoRoot);
  if (result.code !== 0) {
    const why = result.stderr.trim() || `code ${result.code}`;
    throw new Error(`git rev-parse --verify HEAD 失败：${why}`);
  }
  const head = result.stdout.trim();
  if (head === "") throw new Error("git rev-parse --verify HEAD 没有输出");
  return head;
}

/** 建 worktree 的结果。ok=false 时 error 说明为什么。 */
export interface CreateWorktreeResult {
  /** 建好了吗 */
  ok: boolean;
  /** 没建成的理由（建成了就没有） */
  error?: string;
}

/**
 * 建一个 worktree：git worktree add -b <branch> <path> <baseCommit>。
 * base 是受理时钉死的那个提交——排队期间父仓 HEAD 前进也不漂移。
 * 只建受管分支（pi-dispatch/ 前缀）：别的分支不是我们管的，出了事也没法回收。
 */
export async function createWorktree(
  git: GitRunner,
  o: { repoRoot: string; path: string; branch: string; baseCommit: string },
): Promise<CreateWorktreeResult> {
  const { repoRoot, path, branch, baseCommit } = o;
  if (!branch.startsWith(MANAGED_BRANCH_NAME)) {
    return {
      ok: false,
      error: "分支 " + branch + " 不是受管分支（须以 " + MANAGED_BRANCH_NAME + " 开头）",
    };
  }
  const args = ["worktree", "add", "-b", branch, path];
  args.push(baseCommit);
  const result = await git(args, repoRoot, GIT_TIMEOUT_MS, fsmonitorOffEnv());
  if (result.code === 0) return { ok: true };
  const why = result.stderr.trim() || `code ${result.code}`;
  return { ok: false, error: `git worktree add 失败：${why}` };
}

/** porcelain 里非空行数 = 脏文件数（改了的 + 没跟上的）。 */
export function countDirtyLines(porcelain: string): number {
  let count = 0;
  for (const line of porcelain.split("\n")) {
    if (line.trim() === "") continue;
    count++;
  }
  return count;
}

/** 解析 git 输出里的非负整数；非法输出给 undefined（NaN 序列化成 null 就成了谎报）。 */
function parseCount(out: string): number | undefined {
  const value = Number(out.trim());
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** path 在 root 底下吗（归一后比前缀；同前缀的兄弟目录不算）。 */
function isUnder(root: string, path: string): boolean {
  if (root === "") return false;
  return realish(path).startsWith(realish(root) + sep);
}

/** 目录里除 .git 外没有别的文件吗（建了一半的空盘）。 */
function isEmptyWorktree(path: string): boolean {
  try {
    return readdirSync(path).every((name) => name === ".git");
  } catch {
    return false;
  }
}

/**
 * 观测的环境：钉死受管的 gitdir 与工作区，并显式关掉 fsmonitor 钩子。
 * core.fsmonitor 用**空值**关（写成 /dev/null 会报 cannot exec）。
 * 父仓 config 里要是被孩子写了 fsmonitor，钉死 gitdir 也照样会执行它。
 */
function fsmonitorOffEnv(): NodeJS.ProcessEnv {
  // 追加一条而不是覆盖：用户环境里已有的 GIT_CONFIG_* 条目不能被我们挤掉。
  const base = Number(process.env.GIT_CONFIG_COUNT ?? "0");
  const count = Number.isInteger(base) && base >= 0 ? base : 0;
  return {
    ...process.env,
    GIT_CONFIG_COUNT: String(count + 1),
    ["GIT_CONFIG_KEY_" + count]: "core.fsmonitor",
    ["GIT_CONFIG_VALUE_" + count]: "",
  };
}

function pinnedEnv(adminDir: string, workTree: string): NodeJS.ProcessEnv {
  return {
    ...fsmonitorOffEnv(),
    GIT_DIR: adminDir,
    GIT_WORK_TREE: workTree,
  };
}

/**
 * 定位受管 worktree 的 admin 目录（<common>/worktrees/<name>）。
 * 全程在**可信的 repoRoot** 里解析：公共目录用 git 问，孩子目录只被读文件、不被执行 git。
 * 找法是 admin 目录里的 gitdir 反向指针（指向 <worktree>/.git）——
 * 名字会撞（git 用 wt/wt1 递增），不能靠目录名猜。
 */
async function resolveAdminDir(
  git: GitRunner,
  repoRoot: string,
  worktreePath: string,
): Promise<{ adminDir: string } | { error: string }> {
  const common = await git(["rev-parse", "--git-common-dir"], repoRoot, OBSERVE_TIMEOUT_MS);
  if (common.code !== 0) {
    return { error: "解析 git 公共目录失败：" + (common.stderr.trim() || "code " + common.code) };
  }
  const raw = common.stdout.trim();
  if (raw === "") return { error: "git 公共目录为空" };
  const commonDir = resolve(repoRoot, raw);
  const worktreesRoot = join(commonDir, "worktrees");
  let names: string[];
  try {
    names = readdirSync(worktreesRoot);
  } catch {
    return { error: "找不到受管 worktree 的 admin 目录" };
  }
  const wanted = realish(join(worktreePath, ".git"));
  for (const name of names) {
    const adminDir = join(worktreesRoot, name);
    let pointer: string;
    try {
      pointer = readFileSync(join(adminDir, "gitdir"), "utf8").trim();
    } catch {
      continue;
    }
    if (pointer === "" || realish(pointer) !== wanted) continue;
    // 校验 commondir 回到同一个公共目录：被改过就说明这个 admin 目录不可信。
    let commondir: string;
    try {
      commondir = readFileSync(join(adminDir, "commondir"), "utf8").trim();
    } catch {
      return { error: "受管 admin 目录没有 commondir" };
    }
    if (realish(resolve(adminDir, commondir)) !== realish(commonDir)) {
      return { error: "受管 admin 目录的 commondir 与公共目录对不上" };
    }
    return { adminDir };
  }
  return { error: "找不到受管 worktree 的 admin 目录" };
}

/**
 * 观测一个 worktree：孩子跑完后留下了什么。
 * 永不抛——观测失败只记 captureError（终态是既成事实，不能被观测改掉）。
 * 观测不到的字段留 undefined：不填 0、不填 false（填了就成了「干净」的谎报）。
 * `--untracked-files=all`：未跟踪目录按文件逐个报，不然 3 个文件折叠成 1 行 = 谎报 1。
 *
 * **不在孩子目录里跑 git**：命令一律带受管 admin 目录（GIT_DIR）与受管工作区
 * （GIT_WORK_TREE）跑，cwd 是可信的 repoRoot。孩子的自建仓库因此不可见，
 * 但孩子工作区里的真实改动照旧看得见（父方不会误判「什么都没交」）。
 * 没有 repoRoot ⇒ 观测不了（captureError），**不退回在孩子目录裸跑**。
 */
export async function observeWorktree(
  git: GitRunner,
  o: { path: string; branch: string; baseCommit: string; repoRoot?: string },
): Promise<WorktreeInfo> {
  const fallback: WorktreeInfo = { path: o.path, branch: o.branch, baseCommit: o.baseCommit };
  try {
    if (!existsSync(o.path)) return { ...fallback, missing: true };
    if (o.repoRoot === undefined || o.repoRoot === "") {
      return { ...fallback, captureError: "缺少仓库根，无法安全观测（不在孩子目录裸跑 git）" };
    }
    const located = await resolveAdminDir(git, o.repoRoot, o.path);
    if ("error" in located) return { ...fallback, captureError: located.error };
    const env = pinnedEnv(located.adminDir, o.path);
    const head = await git(["rev-parse", "--verify", "HEAD"], o.repoRoot, OBSERVE_TIMEOUT_MS, env);
    const branchName = await git(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      o.repoRoot,
      OBSERVE_TIMEOUT_MS,
      env,
    );
    const status = await git(
      ["status", "--porcelain", "--untracked-files=all"],
      o.repoRoot,
      OBSERVE_TIMEOUT_MS,
      env,
    );
    const ahead = await git(
      ["rev-list", "--count", `${o.baseCommit}..HEAD`],
      o.repoRoot,
      OBSERVE_TIMEOUT_MS,
      env,
    );
    return {
      ...fallback,
      headCommit: head.code === 0 ? head.stdout.trim() : undefined,
      onExpectedBranch: branchName.code === 0 ? branchName.stdout.trim() === o.branch : undefined,
      dirty: status.code === 0 ? countDirtyLines(status.stdout) : undefined,
      commitsAhead: ahead.code === 0 ? parseCount(ahead.stdout) : undefined,
    };
  } catch (error) {
    return { ...fallback, captureError: messageOf(error) };
  }
}

/** git worktree list --porcelain 的一条。 */
export interface WorktreeEntry {
  /** 工作区绝对路径 */
  path: string;
  /** refs/heads/<name> */
  branch?: string;
}

/**
 * 解析 `git worktree list --porcelain`。
 * 只认 "worktree " 开头的行——别的行（HEAD / branch / prunable）是修饰。
 * 前缀要带空格：worktreesomething 这种行不是一条工作区。
 */
export function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | undefined;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length).trim() };
      entries.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim();
    }
  }
  return entries;
}

/** 我们管的分支（refs/heads/pi-dispatch/<taskId>）⇒ 短名；别的（用户自己的）不碰。 */
export function managedBranch(ref: string | undefined): string | undefined {
  if (ref === undefined) return undefined;
  if (!ref.startsWith(MANAGED_BRANCH_PREFIX)) return undefined;
  const name = ref.slice(MANAGED_BRANCH_PREFIX.length);
  if (name === "") return undefined;
  return `${MANAGED_BRANCH_NAME}${name}`;
}

/** 路径归一：把已存在祖先的 realpath 拼回去（macOS 上 /tmp → /private/tmp）。 */
export function realish(path: string): string {
  let current = path;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(current), ...tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/** 目录的 mtime（毫秒）；目录不在了 ⇒ undefined（没有 mtime 可判）。 */
function mtimeOf(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/** 受管分支最后一次提交的时间（毫秒）；分支不存在 ⇒ undefined。 */
async function branchLastCommitMs(
  git: GitRunner,
  repoRoot: string,
  ref: string | undefined,
): Promise<number | undefined> {
  if (ref === undefined) return undefined;
  const result = await git(["log", "-1", "--format=%ct", ref], repoRoot);
  if (result.code !== 0) return undefined;
  const seconds = Number(result.stdout.trim());
  return Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

/**
 * 清一个工作区：非强制 remove → 非强制删分支。
 * branch 未知（孩子换过分支 / detached）⇒ 目录照样回收，只跳过删分支。
 * 也供引擎回收「建好但没来得及 spawn」的盘用——非强制，脏了就留给清扫。
 * managedRoot 给了就只清它底下的（受管根之外的目录不碰）。
 */
export async function removeWorktree(
  git: GitRunner,
  repoRoot: string,
  path: string,
  branch?: string,
  managedRoot?: string,
): Promise<{ removed: number; pruned: number }> {
  // 目录本来在不在：我们只把自己删掉的算进 removed（手工删过的不算）
  const existed = existsSync(path);
  // 受管根之外的目录不碰：清错地方就是把用户的仓库删了。
  if (managedRoot !== undefined && !isUnder(managedRoot, path)) return { removed: 0, pruned: 0 };
  // 非强制 remove：脏的工作区 git 自己会拒（退出 128）⇒ 留下，不强删
  let result = await git(["worktree", "remove", path], repoRoot, GIT_TIMEOUT_MS, fsmonitorOffEnv());
  if (result.code !== 0 && isEmptyWorktree(path)) {
    // 空盘（除 .git 外没有文件）没有证据可丢 ⇒ 允许强制清理，让清扫能收敛。
    result = await git(
      ["worktree", "remove", "--force", path],
      repoRoot,
      GIT_TIMEOUT_MS,
      fsmonitorOffEnv(),
    );
  }
  if (result.code !== 0) return { removed: 0, pruned: 0 };
  if (branch === undefined) return { removed: existed ? 1 : 0, pruned: 0 };
  // 非强制删分支：未合并的 git 会拒（退出 1）⇒ 分支留下（证据不丢）
  const branchResult = await git(["branch", "-d", branch], repoRoot);
  return { removed: existed ? 1 : 0, pruned: branchResult.code === 0 ? 1 : 0 };
}

export interface SweepOptions {
  /** 跑 git */
  git: GitRunner;
  /** git 仓库根（worktree remove / branch -d 都要在仓里跑） */
  repoRoot: string;
  /** 受管工作区的根目录 */
  worktreesDir: string;
  /** 过期阈值（毫秒） */
  ttlMs: number;
  /** 有账本吗（热记录或归档）——有就保护，不看 mtime */
  hasLedger: (taskId: string) => boolean;
  /** 单批上限 */
  maxPerBatch?: number;
  /** 现在几点（毫秒）：缺省用真实时钟；注进去是为了把「恰好到 TTL」这个边界钉死 */
  now?: () => number;
}

export interface SweepResult {
  /** 我们删掉的工作区目录数 */
  removed: number;
  /** 我们删掉的分支数 */
  pruned: number;
}

/**
 * 清扫受管工作区：
 *   有账本（热记录或归档）⇒ 保护，不看时间；
 *   无账本且过期 ⇒ 非强制地清（worktree remove → branch -d）；
 *   分支认不出（孩子换过分支 / detached）⇒ 目录照样回收，只跳过删分支；
 *   单条失败跳过，下轮再收；只碰受管根下的，用户自己的 worktree 不动。
 * 严禁 git worktree prune（全局清理）——那会动到用户自己的 worktree。
 *
 * 过期判据 = 受管分支最后一次提交时间 + 目录 mtime，取大者（目录在的时候）。
 * 只看目录 mtime 会误删：mtime 只在根目录自身增删条目时更新，
 * 孩子往子目录写文件、提交都不刷新它。
 * 目录已经不在了 ⇒ 当过期：没有工作数据会丢，只剩元数据要清（分支再新也不保它）。
 */
export async function sweepWorktrees(options: SweepOptions): Promise<SweepResult> {
  const { git, repoRoot, worktreesDir, ttlMs, hasLedger } = options;
  const now = (options.now ?? Date.now)();
  const maxPerBatch = options.maxPerBatch ?? 500;
  let removed = 0;
  let pruned = 0;
  let handled = 0;
  // 没有受管根目录 ⇒ 从来没用过隔离 ⇒ 连 git 都不必问（默认关时零调用）
  if (!existsSync(worktreesDir)) return { removed, pruned };
  const listed = await git(["worktree", "list", "--porcelain"], repoRoot);
  if (listed.code !== 0) return { removed, pruned };
  const root = realish(worktreesDir);
  for (const entry of parseWorktreeList(listed.stdout)) {
    // 只碰受管根下的工作区：用户自己建的 worktree 不该被误清
    if (!realish(entry.path).startsWith(root + sep)) continue;
    const taskId = basename(entry.path);
    // 有账本（热记录或归档）⇒ 保护，不看时间
    if (hasLedger(taskId)) continue;
    // 分支认不出 ⇒ undefined：目录照收，只是不碰分支（别让换过分支的目录永远留成孤儿）
    const branch = managedBranch(entry.branch);
    const mtime = mtimeOf(entry.path);
    const lastCommitMs = await branchLastCommitMs(git, repoRoot, entry.branch);
    const freshest = Math.max(mtime ?? 0, lastCommitMs ?? 0);
    // 没到期 ⇒ 留。目录不在了 ⇒ 当过期：没有工作数据会丢，只剩元数据要清
    // （分支提交再新也不保它，否则「目录已被手工删掉 + 分支刚提交过」的元数据永远清不掉）。
    if (mtime !== undefined && now - freshest <= ttlMs) continue;
    if (handled >= maxPerBatch) break;
    handled++;
    const outcome = await removeWorktree(git, repoRoot, entry.path, branch, worktreesDir);
    removed += outcome.removed;
    pruned += outcome.pruned;
  }
  return { removed, pruned };
}

/** 异常消息（只抛 Error 时就是 message）。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
