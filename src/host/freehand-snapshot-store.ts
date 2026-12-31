import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type Dirent,
  closeSync,
  constants as fsConstants,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import {
  buildTreeToDiskDiff,
  checkUndoPreconditions,
  computeDiffFiles,
  computeUndoOwned,
  evaluateWholeFileUndo,
  gitBlobSha1,
  isHexSha1,
  isLeftOutPath,
  isSafeRelativePath,
  isSessionOverlap,
  isUndoDisabledPath,
  parseLeftOut,
  parseLsTreeZ,
  parseSnapshotIndex,
  shadowStorePath,
  shouldOmitDiffFile,
  type DiffFile,
  type DiskFileState,
  type LeftOutParseResult,
  type OwnedFileState,
  type SnapshotEntry,
  type TreeEntry,
  type UndoOp,
} from "../core/freehand-snapshot.ts";
import type { TaskRecord } from "../core/record-types.ts";

const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_PATCH_CHARS = 200_000;
const MAX_PATCH_CHARS_LIMIT = 500_000;
const STALE_LOCK_WITHOUT_PID_MS = 60_000;

export interface GitRunOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  input?: Uint8Array;
}

/** 执行 git 的完整 argv（含固定前缀）。注入替换仅供测试录制/故障注入。 */
export type ShadowGitRunner = (
  fullArgv: readonly string[],
  options?: GitRunOptions,
) => Promise<Buffer>;

/** 去掉所有 GIT_* 环境变量，避免调用方仓库污染影子仓。 */
function hasErrCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === code;
}

export function cleanGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

/** 只读 git 执行器：超时/超 stdout 上限/非零退出码一律 reject；stdout 保留原始 Buffer。 */
export const runGitShadow: ShadowGitRunner = (fullArgv, options = {}) =>
  new Promise<Buffer>((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? MAX_STDOUT_BYTES;
    let child;
    try {
      child = spawn("git", [...fullArgv], {
        env: cleanGitEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error("git-spawn-failed"));
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let tooLarge = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref();

    const finish = (err: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err !== null) reject(err);
      else resolve(Buffer.concat(stdout));
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        tooLarge = true;
        child.kill("SIGKILL");
        return;
      }
      stdout.push(Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= MAX_STDERR_BYTES) stderr.push(Buffer.from(chunk));
    });
    child.on("error", () => {
      finish(new Error("git-spawn-error"));
    });
    child.on("close", (code) => {
      if (timedOut) finish(new Error("git-timeout"));
      else if (tooLarge) finish(new Error("git-output-too-large"));
      else if (code !== 0) finish(new Error(`git-exit-${String(code)}`));
      else finish(null);
    });

    child.stdin.on("error", () => {});
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });

let cachedHooksDir: string | undefined;

function emptyHooksDir(): string {
  if (cachedHooksDir === undefined) {
    cachedHooksDir = mkdtempSync(path.join(tmpdir(), "pi-dispatch-fh-hooks-"));
  }
  return cachedHooksDir;
}

/** 探测大小写是否不敏感：交换字母大小写后 lstat 仍指向同一 dev+ino 文件。 */
export function detectIgnoreCase(workdir: string): boolean {
  try {
    const entries = readdirSync(workdir).slice(0, 200);
    for (const name of entries) {
      if (!/[A-Za-z]/.test(name)) continue;
      const swapped = name.replaceAll(/[A-Za-z]/g, (ch) =>
        ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
      );
      if (swapped === name) continue;
      try {
        const a = lstatSync(path.join(workdir, name));
        const b = lstatSync(path.join(workdir, swapped));
        if (a.dev === b.dev && a.ino === b.ino) return true;
      } catch {
        // 交换名不存在：继续看其它条目
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function buildShadowGitPrefix(params: {
  storeDir: string;
  workdir: string;
  ignoreCase?: boolean;
}): string[] {
  const ignoreCase = params.ignoreCase ?? detectIgnoreCase(params.workdir);
  return [
    "-c",
    `core.hooksPath=${emptyHooksDir()}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.autocrlf=false",
    "-c",
    `core.ignorecase=${String(ignoreCase)}`,
    `--git-dir=${path.resolve(params.storeDir)}`,
    `--work-tree=${path.resolve(params.workdir)}`,
  ];
}

function realpathOrResolve(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export interface ResolvedStorePaths {
  ok: true;
  storeDir: string;
  workdir: string;
  workdirReal: string;
  legacy: boolean;
}

export function resolveStorePaths(params: {
  sessionDir: string;
  workdir: string;
  freehandHome: string;
}): ResolvedStorePaths | { ok: false; code: "no-snapshot-store" } {
  const legacyDir = path.join(params.sessionDir, "snapshots.git");
  const hasLegacyStore = existsSync(path.join(legacyDir, "HEAD"));
  const workdirAbs = path.resolve(params.workdir);
  const workdirReal = realpathOrResolve(workdirAbs);
  const storeDir = hasLegacyStore
    ? legacyDir
    : shadowStorePath({
        sessionDir: params.sessionDir,
        freehandHome: params.freehandHome,
        resolvedWorkdir: workdirReal,
        hasLegacyStore: false,
      });
  let isDir = false;
  try {
    isDir = statSync(storeDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir || !existsSync(path.join(storeDir, "HEAD"))) {
    return { ok: false, code: "no-snapshot-store" };
  }
  return { ok: true, storeDir, workdir: workdirAbs, workdirReal, legacy: hasLegacyStore };
}

export type HostIndexResult =
  | { status: "no-checkpoint"; rawText: null }
  | { status: "invalid-index"; detail: string; rawText: string | null }
  | {
      status: "ok";
      entries: SnapshotEntry[];
      allEntries: SnapshotEntry[];
      rawText: string;
    };

export function readSnapshotIndex(params: {
  sessionDir: string;
  freehandHome?: string;
  nowSeconds?: number;
  fileIO?: { readFile?: (filePath: string) => string };
}): HostIndexResult {
  const indexPath = path.join(params.sessionDir, "snapshots.json");
  const nowSeconds = params.nowSeconds ?? Date.now() / 1000;
  const reader = params.fileIO?.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  try {
    const text = reader(indexPath);
    const parsed = parseSnapshotIndex({ exists: true, text }, nowSeconds);
    if (parsed.status === "ok") return { ...parsed };
    return { status: "invalid-index", detail: parsed.status, rawText: text };
  } catch (err) {
    if (hasErrCode(err, "ENOENT")) {
      return { status: "no-checkpoint", rawText: null };
    }
    return { status: "invalid-index", detail: "read-failed", rawText: null };
  }
}

interface GitContext {
  storeDir: string;
  workdir: string;
  workdirReal: string;
  prefix: string[];
  runGit: ShadowGitRunner;
}

function makeGitContext(
  paths: ResolvedStorePaths,
  runGit: ShadowGitRunner | undefined,
  ignoreCase: boolean | undefined,
): GitContext {
  const prefix = buildShadowGitPrefix({
    storeDir: paths.storeDir,
    workdir: paths.workdirReal,
    ignoreCase,
  });
  return {
    storeDir: paths.storeDir,
    workdir: paths.workdirReal,
    workdirReal: paths.workdirReal,
    prefix,
    runGit: runGit ?? runGitShadow,
  };
}

function runShadow(ctx: GitContext, args: string[], options?: GitRunOptions): Promise<Buffer> {
  return ctx.runGit([...ctx.prefix, ...args], options);
}

async function assertCommitExists(ctx: GitContext, sha: string): Promise<void> {
  try {
    await runShadow(ctx, ["cat-file", "-e", sha]);
  } catch {
    throw new Error("checkpoint-object-missing");
  }
}

async function readLeftOut(ctx: GitContext, commit: string): Promise<LeftOutParseResult> {
  const out = await runShadow(ctx, ["show", "-s", "--format=%B", commit]);
  return parseLeftOut(out.toString("utf8"));
}

export type SnapshotDiffResult =
  | {
      ok: true;
      commit: string;
      to: string;
      now?: boolean;
      files: DiffFile[];
      patch: string;
      cut: boolean;
      totalFiles: number;
      totalAdded: number;
      totalDeleted: number;
    }
  | { ok: false; code: string };

export async function snapshotDiff(params: {
  sessionDir: string;
  workdir: string;
  freehandHome: string;
  commit: string;
  to?: string;
  path?: string;
  maxChars?: number;
  now?: boolean;
  nowSeconds?: number;
  ignoreCase?: boolean;
  runGit?: ShadowGitRunner;
}): Promise<SnapshotDiffResult> {
  const maxChars = params.maxChars ?? DEFAULT_PATCH_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < 0 || maxChars > MAX_PATCH_CHARS_LIMIT) {
    return { ok: false, code: "invalid-max-chars" };
  }
  if (!isHexSha1(params.commit)) return { ok: false, code: "invalid-checkpoint" };
  if (params.path !== undefined && !isSafeRelativePath(params.path)) {
    return { ok: false, code: "unsafe-path" };
  }

  const index = readSnapshotIndex({
    sessionDir: params.sessionDir,
    nowSeconds: params.nowSeconds,
  });
  if (index.status !== "ok") return { ok: false, code: index.status };
  if (index.entries.length === 0) return { ok: false, code: "no-checkpoint" };

  let to: string;
  if (params.to !== undefined) {
    to = params.to;
  } else {
    const found = index.allEntries.find((entry) => entry.commit === params.commit);
    if (found === undefined || found.end === undefined || !isHexSha1(found.end)) {
      return { ok: false, code: "checkpoint-incomplete" };
    }
    to = found.end;
  }
  if (!isHexSha1(to)) return { ok: false, code: "invalid-checkpoint" };

  const paths = resolveStorePaths(params);
  if (!paths.ok) return { ok: false, code: paths.code };
  const ctx = makeGitContext(paths, params.runGit, params.ignoreCase);

  try {
    await assertCommitExists(ctx, params.commit);
    await assertCommitExists(ctx, to);
  } catch {
    return { ok: false, code: "invalid-checkpoint" };
  }

  if (params.now === true) {
    return snapshotDiffNow(ctx, params.commit, to, params.path, maxChars);
  }

  try {
    const beforeLeft = await readLeftOut(ctx, params.commit);
    const endLeft = await readLeftOut(ctx, to);
    if (!beforeLeft.ok || !endLeft.ok) return { ok: false, code: "invalid-left-out" };

    const filterArgs = params.path !== undefined ? ["--", `:(literal)${params.path}`] : [];
    const nameStatus = await runShadow(ctx, [
      "diff",
      "--name-status",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "-z",
      params.commit,
      to,
      ...filterArgs,
    ]);
    const numstat = await runShadow(ctx, [
      "diff",
      "--numstat",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "-z",
      params.commit,
      to,
      ...filterArgs,
    ]);
    const beforeSet = beforeLeft.leftOut;
    const endSet = endLeft.leftOut;
    const files = computeDiffFiles(
      nameStatus.toString("utf8"),
      numstat.toString("utf8"),
      (status, filePath) =>
        shouldOmitDiffFile(
          status,
          isLeftOutPath(beforeSet, filePath),
          isLeftOutPath(endSet, filePath),
        ),
    );

    let patchText = "";
    if (files.length > 0) {
      const pathspec = files.map((file) => `:(literal)${file.path}`);
      const patchBuf = await runShadow(ctx, [
        "diff",
        "--no-renames",
        "--no-color",
        "--no-ext-diff",
        params.commit,
        to,
        "--",
        ...pathspec,
      ]);
      patchText = patchBuf.toString("utf8");
    }

    const codePoints = Array.from(patchText);
    const cut = codePoints.length > maxChars;
    const patch = cut ? codePoints.slice(0, maxChars).join("") : patchText;
    let totalAdded = 0;
    let totalDeleted = 0;
    for (const file of files) {
      totalAdded += file.added;
      totalDeleted += file.deleted;
    }
    return {
      ok: true,
      commit: params.commit,
      to,
      files,
      patch,
      cut,
      totalFiles: files.length,
      totalAdded,
      totalDeleted,
    };
  } catch {
    return { ok: false, code: "diff-failed" };
  }
}

function diskStatesForPaths(workdirReal: string, filePaths: string[]): DiskFileState[] {
  const out: DiskFileState[] = [];
  for (const filePath of filePaths) {
    const abs = path.resolve(workdirReal, filePath);
    if (!abs.startsWith(workdirReal + path.sep)) {
      out.push({ path: filePath, kind: "other", oid: null });
      continue;
    }
    let st;
    try {
      st = lstatSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        out.push({ path: filePath, kind: "missing", oid: null });
      } else {
        out.push({ path: filePath, kind: "other", oid: null });
      }
      continue;
    }
    if (st.isSymbolicLink()) out.push({ path: filePath, kind: "symlink", oid: null });
    else if (st.isDirectory()) out.push({ path: filePath, kind: "dir", oid: null });
    else if (st.isFile()) {
      out.push({ path: filePath, kind: "file", oid: gitBlobSha1(readFileSync(abs)) });
    } else out.push({ path: filePath, kind: "other", oid: null });
  }
  return out;
}

type PreparedUndo =
  | { ok: true; ops: UndoOp[]; commit: string; end: string }
  | { ok: false; code: string; conflicts?: Array<{ path: string; reason: string }> };

async function prepareUndoPlan(
  ctx: GitContext,
  commit: string,
  end: string,
): Promise<PreparedUndo> {
  try {
    await assertCommitExists(ctx, commit);
    await assertCommitExists(ctx, end);
  } catch {
    return { ok: false, code: "invalid-checkpoint" };
  }
  try {
    const beforeTreeOut = await runShadow(ctx, ["ls-tree", "-r", "-z", commit]);
    const afterTreeOut = await runShadow(ctx, ["ls-tree", "-r", "-z", end]);
    const beforeTree = parseLsTreeZ(beforeTreeOut.toString("utf8"));
    const afterTree = parseLsTreeZ(afterTreeOut.toString("utf8"));
    const leftOutResult = await readLeftOut(ctx, commit);
    if (!leftOutResult.ok) return { ok: false, code: "invalid-left-out" };
    const leftOutSet = leftOutResult.leftOut;

    const diffZ = await runShadow(ctx, [
      "diff",
      "--name-status",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "-z",
      commit,
      end,
    ]);
    const ownedRows = computeUndoOwned(diffZ.toString("utf8"), (filePath) =>
      isLeftOutPath(leftOutSet, filePath),
    );

    const ownedStates: OwnedFileState[] = ownedRows.map((row) => {
      const before: TreeEntry | undefined = beforeTree.get(row.path);
      const after: TreeEntry | undefined = afterTree.get(row.path);
      return {
        path: row.path,
        beforeOid: before === undefined ? null : before.oid,
        afterOid: after === undefined ? null : after.oid,
        beforeMode: before === undefined ? null : before.mode,
      };
    });
    const diskStates = diskStatesForPaths(
      ctx.workdirReal,
      ownedStates.map((s) => s.path),
    );
    const evaluation = evaluateWholeFileUndo(ownedStates, diskStates);
    if (!evaluation.ok) {
      if (evaluation.code === "conflict") {
        return { ok: false, code: "conflict", conflicts: evaluation.conflicts };
      }
      return { ok: false, code: evaluation.code };
    }
    return { ok: true, ops: evaluation.ops, commit, end };
  } catch {
    return { ok: false, code: "undo-prepare-failed" };
  }
}

function readSessionConfigWorkdir(dir: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(dir, "config.json"), "utf8"));
    if (typeof parsed === "object" && parsed !== null) {
      const wd = (parsed as Record<string, unknown>).workdir;
      if (typeof wd === "string") return wd;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function checkSessionSafety(params: {
  sessionDir: string;
  workdirReal: string;
  freehandHome: string;
  nowSeconds: number;
  lastEntry: SnapshotEntry;
  allEntries: SnapshotEntry[];
}): { disabledPathReason: string | null; overlapWithOtherSession: boolean } {
  const homeReal = realpathOrResolve(homedir());
  const freehandHomeReal = realpathOrResolve(params.freehandHome);
  const disabledPathReason = isUndoDisabledPath(params.workdirReal, homeReal, freehandHomeReal);

  const sessionsRoot = path.dirname(path.resolve(params.sessionDir));
  const selfDir = path.resolve(params.sessionDir);
  const selfSessionId = path.basename(selfDir);
  const otherEntries: SnapshotEntry[] = [];
  let dirs: Dirent[];
  try {
    dirs = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    dirs = [];
  }
  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue;
    const childDir = path.join(sessionsRoot, dirent.name);
    if (path.resolve(childDir) === selfDir) continue;
    const cfgWorkdir = readSessionConfigWorkdir(childDir);
    if (cfgWorkdir !== undefined && realpathOrResolve(cfgWorkdir) !== params.workdirReal) {
      continue;
    }
    const idx = readSnapshotIndex({ sessionDir: childDir, nowSeconds: params.nowSeconds });
    if (idx.status === "ok") otherEntries.push(...idx.allEntries);
  }
  const commitIds = new Set<string>();
  for (const e of params.allEntries) {
    commitIds.add(e.commit);
    if (e.end !== undefined) commitIds.add(e.end);
  }
  const overlapWithOtherSession = isSessionOverlap(
    {
      firstTime: params.lastEntry.time,
      lastEndTime:
        params.lastEntry.end_time === undefined ? params.lastEntry.time : params.lastEntry.end_time,
      selfSessionId,
      commitIds,
    },
    otherEntries,
  );
  return { disabledPathReason, overlapWithOtherSession };
}

export function undoLockPath(storeDir: string): string {
  const hash16 = createHash("sha256")
    .update(path.resolve(storeDir), "utf8")
    .digest("hex")
    .slice(0, 16);
  return path.join(tmpdir(), `pi-dispatch-fh-snap-${hash16}.lock`);
}

function acquireUndoLock(storeDir: string): { ok: true; release: () => void } | { ok: false } {
  const lockDir = undoLockPath(storeDir);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lockDir);
      writeFileSync(
        path.join(lockDir, "owner"),
        JSON.stringify({ pid: process.pid, at: Date.now() }),
        "utf8",
      );
      return {
        ok: true,
        release: () => {
          rmSync(lockDir, { recursive: true, force: true });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return { ok: false };
      let pid: number | undefined;
      let lockMtimeMs = 0;
      try {
        const raw = JSON.parse(readFileSync(path.join(lockDir, "owner"), "utf8")) as {
          pid?: unknown;
        };
        if (raw !== null && typeof raw === "object" && typeof raw.pid === "number") {
          pid = raw.pid;
        }
        lockMtimeMs = lstatSync(lockDir).mtimeMs;
      } catch {
        return { ok: false };
      }
      if (pid === undefined) {
        if (Date.now() - lockMtimeMs < STALE_LOCK_WITHOUT_PID_MS) return { ok: false };
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (killErr) {
        if ((killErr as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      }
      if (!alive) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      return { ok: false };
    }
  }
  return { ok: false };
}

function safeDetail(err: unknown): string {
  if (err instanceof Error) {
    const msg = err.message;
    if (msg.length > 0 && msg.length <= 120 && !msg.includes("/")) return msg;
    return err.name;
  }
  return "Error";
}

export interface UndoHooks {
  onBeforeWriteFile?: (index: number, filePath: string) => void;
  onBeforeIndexCommit?: () => void;
}

export interface UndoParams {
  sessionDir: string;
  workdir: string;
  freehandHome: string;
  expectedCommit: string;
  expectedEnd: string;
  expectedEntryCount: number;
  alreadyUndone?: boolean;
  sessionHasActiveTask?: boolean;
  nowSeconds?: number;
  ignoreCase?: boolean;
  runGit?: ShadowGitRunner;
  hooks?: UndoHooks;
}

export type UndoResult =
  | {
      ok: true;
      files: Array<{ path: string; action: "write" | "delete" }>;
      removedCheckpoint: { commit: string; end: string };
    }
  | {
      ok: false;
      code: string;
      conflicts?: Array<{ path: string; reason: string }>;
      detail?: string;
      backupDir?: string;
    };

export type PreviewUndoResult =
  | { ok: true; commit: string; end: string; files: string[]; ops: UndoOp[] }
  | {
      ok: false;
      code: string;
      conflicts?: Array<{ path: string; reason: string }>;
    };

function readDiskRegularFileNoFollow(workdirReal: string, relPath: string): Buffer | null {
  const abs = path.resolve(workdirReal, relPath);
  if (abs !== workdirReal && !abs.startsWith(workdirReal + path.sep)) return null;
  try {
    const st = lstatSync(abs);
    if (!st.isFile()) return null;
    return readFileSync(abs);
  } catch {
    return null;
  }
}

async function snapshotDiffNow(
  ctx: GitContext,
  commit: string,
  to: string,
  pathFilter: string | undefined,
  maxChars: number,
): Promise<SnapshotDiffResult> {
  try {
    const leftLeftOut = await readLeftOut(ctx, to);
    if (!leftLeftOut.ok) return { ok: false, code: "invalid-left-out" };
    const leftTree = parseLsTreeZ(
      (await runShadow(ctx, ["ls-tree", "-r", "-z", to])).toString("utf8"),
    );
    const untrackedRaw = (
      await runShadow(ctx, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."])
    ).toString("utf8");
    const candidates = new Set<string>();
    for (const [p, entry] of leftTree) {
      if (entry.type !== "blob") continue;
      if (isLeftOutPath(leftLeftOut.leftOut, p)) continue;
      candidates.add(p);
    }
    for (const p of untrackedRaw.split("\0")) {
      if (p === "" || !isSafeRelativePath(p)) continue;
      if (candidates.has(p)) continue;
      if (isLeftOutPath(leftLeftOut.leftOut, p)) continue;
      candidates.add(p);
    }
    const list = [...candidates].filter((p) =>
      pathFilter === undefined ? true : p === pathFilter || p.startsWith(pathFilter + "/"),
    );
    const items: Array<{ path: string; before: Buffer | null; after: Buffer | null }> = [];
    for (const p of list) {
      const entry = leftTree.get(p);
      const before =
        entry !== undefined ? await runShadow(ctx, ["cat-file", "blob", entry.oid]) : null;
      const after = readDiskRegularFileNoFollow(ctx.workdirReal, p);
      items.push({ path: p, before, after });
    }
    const result = buildTreeToDiskDiff(items, { maxPatchChars: maxChars });
    return {
      ok: true,
      commit,
      to,
      now: true,
      files: result.files,
      patch: result.patch,
      cut: result.cut,
      totalFiles: result.totalFiles,
      totalAdded: result.totalAdded,
      totalDeleted: result.totalDeleted,
    };
  } catch {
    return { ok: false, code: "diff-failed" };
  }
}

export async function previewUndo(params: {
  sessionDir: string;
  workdir: string;
  freehandHome: string;
  expectedCommit?: string;
  expectedEnd?: string;
  expectedEntryCount?: number;
  alreadyUndone?: boolean;
  sessionHasActiveTask?: boolean;
  nowSeconds?: number;
  ignoreCase?: boolean;
  runGit?: ShadowGitRunner;
}): Promise<PreviewUndoResult> {
  const nowSeconds = params.nowSeconds ?? Date.now() / 1000;
  const index = readSnapshotIndex({ sessionDir: params.sessionDir, nowSeconds });
  if (index.status !== "ok") return { ok: false, code: index.status };
  const entries = index.entries;
  const last = entries[entries.length - 1];
  if (last === undefined || entries.length === 0) {
    return { ok: false, code: "no-checkpoint" };
  }
  const paths = resolveStorePaths(params);
  if (!paths.ok) return { ok: false, code: paths.code };

  const safety = checkSessionSafety({
    sessionDir: params.sessionDir,
    workdirReal: paths.workdirReal,
    freehandHome: params.freehandHome,
    nowSeconds,
    lastEntry: last,
    allEntries: entries,
  });
  const lastEnd = typeof last.end === "string" ? last.end : "";
  const pre = checkUndoPreconditions({
    indexRawMatches: true,
    entriesCount: entries.length,
    expectedEntryCount: params.expectedEntryCount ?? entries.length,
    lastCommit: last.commit,
    lastEnd,
    expectedCommit: params.expectedCommit ?? last.commit,
    expectedEnd: params.expectedEnd ?? lastEnd,
    alreadyUndone: params.alreadyUndone ?? false,
    sessionHasActiveTask: params.sessionHasActiveTask ?? false,
    overlapWithOtherSession: safety.overlapWithOtherSession,
    disabledPathReason: safety.disabledPathReason,
    hasRecordedEnd: typeof last.end === "string" && last.end !== "",
  });
  if (!pre.ok) return { ok: false, code: pre.code };
  if (params.expectedCommit !== undefined && !isHexSha1(params.expectedCommit)) {
    return { ok: false, code: "checkpoint-mismatch" };
  }
  if (!isHexSha1(last.commit) || !isHexSha1(lastEnd)) {
    return { ok: false, code: "checkpoint-incomplete" };
  }

  const ctx = makeGitContext(paths, params.runGit, params.ignoreCase);
  const prepared = await prepareUndoPlan(ctx, last.commit, lastEnd);
  if (!prepared.ok) {
    return {
      ok: false,
      code: prepared.code,
      ...(prepared.conflicts !== undefined ? { conflicts: prepared.conflicts } : {}),
    };
  }
  return {
    ok: true,
    commit: prepared.commit,
    end: prepared.end,
    files: prepared.ops.map((op) => op.path),
    ops: prepared.ops,
  };
}

interface BackupItem {
  absPath: string;
  backupFile: string | null;
  existed: boolean;
  originalOid: string | null;
  mode: number;
}

export async function undo(params: UndoParams): Promise<UndoResult> {
  const earlyDisabled = isUndoDisabledPath(
    realpathOrResolve(params.workdir),
    realpathOrResolve(homedir()),
    realpathOrResolve(params.freehandHome),
  );
  if (earlyDisabled !== null) return { ok: false, code: "disabled-path" };
  const paths = resolveStorePaths(params);
  if (!paths.ok) return { ok: false, code: paths.code };
  const lock = acquireUndoLock(paths.storeDir);
  if (!lock.ok) return { ok: false, code: "locked" };

  try {
    const nowSeconds = params.nowSeconds ?? Date.now() / 1000;
    const indexPath = path.join(params.sessionDir, "snapshots.json");
    const index = readSnapshotIndex({ sessionDir: params.sessionDir, nowSeconds });
    if (index.status !== "ok") return { ok: false, code: index.status };
    const indexRawAtStart = index.rawText;
    const entries = index.entries;
    const last = entries[entries.length - 1];
    if (last === undefined || index.entries.length === 0) {
      return { ok: false, code: "no-checkpoint" };
    }

    const safety = checkSessionSafety({
      sessionDir: params.sessionDir,
      workdirReal: paths.workdirReal,
      freehandHome: params.freehandHome,
      nowSeconds,
      lastEntry: last,
      allEntries: entries,
    });
    const lastEnd = typeof last.end === "string" ? last.end : "";
    const pre = checkUndoPreconditions({
      indexRawMatches: true,
      entriesCount: entries.length,
      expectedEntryCount: params.expectedEntryCount,
      lastCommit: last.commit,
      lastEnd,
      expectedCommit: params.expectedCommit,
      expectedEnd: params.expectedEnd,
      alreadyUndone: params.alreadyUndone ?? false,
      sessionHasActiveTask: params.sessionHasActiveTask ?? false,
      overlapWithOtherSession: safety.overlapWithOtherSession,
      disabledPathReason: safety.disabledPathReason,
      hasRecordedEnd: typeof last.end === "string" && last.end !== "",
    });
    if (!pre.ok) return { ok: false, code: pre.code };
    if (!isHexSha1(last.commit) || !isHexSha1(lastEnd)) {
      return { ok: false, code: "checkpoint-incomplete" };
    }

    const ctx = makeGitContext(paths, params.runGit, params.ignoreCase);
    let prepared: PreparedUndo;
    try {
      prepared = await prepareUndoPlan(ctx, last.commit, lastEnd);
    } catch (err) {
      return { ok: false, code: "undo-prepare-failed", detail: safeDetail(err) };
    }
    if (!prepared.ok) {
      return {
        ok: false,
        code: prepared.code,
        ...(prepared.conflicts !== undefined ? { conflicts: prepared.conflicts } : {}),
      };
    }
    const ops = prepared.ops;

    const backupDir = mkdtempSync(path.join(tmpdir(), "fh-undo-bak-"));
    let keepBackupDir = false;
    const manifest: BackupItem[] = [];
    const workdirReal = ctx.workdirReal;

    try {
      chmodSync(backupDir, 0o700);
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        const absPath = path.join(workdirReal, op.path);
        const backupFile = path.join(backupDir, `item-${i}.bin`);
        let existed = false;
        let originalOid: string | null = null;
        let mode = 0o644;
        try {
          const st = lstatSync(absPath);
          if (st.isFile()) {
            existed = true;
            mode = st.mode & 0o777;
            copyFileSync(absPath, backupFile);
            chmodSync(backupFile, mode);
            originalOid = gitBlobSha1(readFileSync(absPath));
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        manifest.push({
          absPath,
          backupFile: existed ? backupFile : null,
          existed,
          originalOid,
          mode,
        });
      }
      writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2));

      for (let i = 0; i < ops.length; i++) {
        const op = ops[i]!;
        params.hooks?.onBeforeWriteFile?.(i, op.path);
        const absPath = path.join(workdirReal, op.path);
        if (op.kind === "write") {
          const dir = path.dirname(absPath);
          mkdirSync(dir, { recursive: true });
          const realDir = realpathSync(dir);
          if (realDir !== workdirReal && !realDir.startsWith(workdirReal + path.sep)) {
            throw new Error("path-outside-workdir");
          }
          const blob = await runShadow(ctx, ["cat-file", "blob", op.sourceOid]);
          const tmpPath = `${absPath}.${process.pid}.tmp`;
          writeFileSync(tmpPath, blob);
          chmodSync(tmpPath, parseInt(op.mode.slice(-4), 8));
          renameSync(tmpPath, absPath);
        } else {
          unlinkSync(absPath);
        }
      }

      for (const op of ops) {
        const absPath = path.join(workdirReal, op.path);
        if (op.kind === "write") {
          if (gitBlobSha1(readFileSync(absPath)) !== op.sourceOid) {
            throw new Error("post-write-hash-mismatch");
          }
        } else if (existsSync(absPath)) {
          throw new Error("post-delete-still-present");
        }
      }

      if (readFileSync(indexPath, "utf8") !== indexRawAtStart) {
        throw new Error("index-cas-changed");
      }
      params.hooks?.onBeforeIndexCommit?.();
      if (readFileSync(indexPath, "utf8") !== indexRawAtStart) {
        throw new Error("index-cas-changed");
      }

      const tmpIndex = `${indexPath}.${process.pid}.tmp`;
      const nextIndexText = JSON.stringify(entries.slice(0, -1), null, 1) + "\n";
      writeFileSync(tmpIndex, nextIndexText, "utf8");
      renameSync(tmpIndex, indexPath);

      rmSync(backupDir, { recursive: true, force: true });
      return {
        ok: true,
        files: ops.map((op) => ({ path: op.path, action: op.kind })),
        removedCheckpoint: { commit: prepared.commit, end: prepared.end },
      };
    } catch (applyErr) {
      let compensationOk = true;
      try {
        if (readFileSync(indexPath, "utf8") !== indexRawAtStart) {
          const tmpIndex = `${indexPath}.${process.pid}.tmp`;
          writeFileSync(tmpIndex, indexRawAtStart, "utf8");
          renameSync(tmpIndex, indexPath);
        }
        for (let i = manifest.length - 1; i >= 0; i--) {
          const item = manifest[i]!;
          const tmpTarget = `${item.absPath}.${process.pid}.tmp`;
          if (existsSync(tmpTarget)) unlinkSync(tmpTarget);
          if (item.existed) {
            if (item.backupFile === null)
              throw new Error("missing-backup-file", { cause: applyErr });
            const dir = path.dirname(item.absPath);
            mkdirSync(dir, { recursive: true });
            writeFileSync(tmpTarget, readFileSync(item.backupFile));
            chmodSync(tmpTarget, item.mode);
            renameSync(tmpTarget, item.absPath);
          } else if (existsSync(item.absPath)) {
            unlinkSync(item.absPath);
          }
        }
        for (const item of manifest) {
          if (item.existed) {
            if (!existsSync(item.absPath)) compensationOk = false;
            else if (gitBlobSha1(readFileSync(item.absPath)) !== item.originalOid) {
              compensationOk = false;
            }
          } else if (existsSync(item.absPath)) {
            compensationOk = false;
          }
        }
        if (readFileSync(indexPath, "utf8") !== indexRawAtStart) compensationOk = false;
      } catch {
        compensationOk = false;
      }

      if (compensationOk) {
        rmSync(backupDir, { recursive: true, force: true });
        return { ok: false, code: "apply-rolled-back", detail: safeDetail(applyErr) };
      }
      keepBackupDir = true;
      return { ok: false, code: "CRITICAL_PARTIAL_UNDO", backupDir };
    } finally {
      if (!keepBackupDir && existsSync(backupDir)) {
        rmSync(backupDir, { recursive: true, force: true });
      }
    }
  } finally {
    lock.release();
  }
}

export function resolveDefaultFreehandHome(): string {
  const fromEnv = process.env.FREEHAND_HOME;
  if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv;
  return path.join(homedir(), ".freehand");
}

export function inspectFreehandSnapshot(params: {
  sessionDir: string;
  workdir?: string;
  startedAt: number;
  finishedAt: number;
  freehandHome?: string;
  nowSeconds?: number;
}): Promise<TaskRecord["freehandSnapshot"] | undefined> {
  try {
    const freehandHome = params.freehandHome ?? resolveDefaultFreehandHome();
    const index = readSnapshotIndex({
      sessionDir: params.sessionDir,
      freehandHome,
      nowSeconds: params.nowSeconds ?? Date.now() / 1000,
    });
    if (index.status !== "ok") return Promise.resolve(undefined);
    const entries = index.entries;
    const minTime = params.startedAt / 1000 - 15;
    const maxTime = params.finishedAt / 1000 + 15;
    let chosen: SnapshotEntry | undefined;
    for (const entry of entries) {
      if (entry.end === undefined || !isHexSha1(entry.end)) continue;
      const t = entry.end_time === undefined ? entry.time : entry.end_time;
      if (t >= minTime && t <= maxTime) chosen = entry;
    }
    if (chosen === undefined || chosen.end === undefined) return Promise.resolve(undefined);
    return Promise.resolve({
      sessionDir: params.sessionDir,
      commit: chosen.commit,
      end: chosen.end,
      entryCount: entries.length,
    });
  } catch {
    return Promise.resolve(undefined);
  }
}

export function writeFreehandReviewPatch(params: {
  taskId: string;
  patch: string;
}): Promise<{ ok: true; path: string } | { ok: false }> {
  return new Promise((resolve) => {
    let dir: string | undefined;
    let fd: number | undefined;
    let done = false;
    try {
      dir = mkdtempSync(path.join(tmpdir(), "pi-fh-review-"));
      chmodSync(dir, 0o700);
      const safeId = params.taskId.replaceAll(/[^A-Za-z0-9_-]/g, "_") || "task";
      const filePath = path.join(dir, "snapshot-" + safeId + ".patch");
      const flags =
        fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0);
      fd = openSync(filePath, flags, 0o600);
      writeFileSync(fd, params.patch, "utf8");
      closeSync(fd);
      fd = undefined;
      const realPath = realpathSync(filePath);
      done = true;
      resolve({ ok: true, path: realPath });
    } catch {
      resolve({ ok: false });
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
      if (!done && dir !== undefined) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // ignore cleanup error
        }
      }
    }
  });
}
