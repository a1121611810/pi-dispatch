import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { executeFreehandReviewCommand } from "../src/core/freehand-review.ts";
import { shadowStorePath } from "../src/core/freehand-snapshot.ts";
import {
  executeFreehandUndoCommand,
  type FreehandUndoCommandDeps,
} from "../src/core/freehand-undo.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";
import {
  previewUndo,
  snapshotDiff,
  undo,
  writeFreehandReviewPatch,
} from "../src/host/freehand-snapshot-store.ts";
import { isDirectInvocation } from "./test.ts";

export type ReviewCategory =
  | "normal-edit"
  | "body-claim-mismatch"
  | "user-post-edit-interference"
  | "readonly-zero-change";

export type UndoCategory =
  | "clean-undo"
  | "user-conflict-after-turn"
  | "superseded-by-later-turn"
  | "path-blocked-after-deletion";

const REVIEW_CATEGORIES: readonly ReviewCategory[] = [
  "normal-edit",
  "body-claim-mismatch",
  "user-post-edit-interference",
  "readonly-zero-change",
];
const UNDO_CATEGORIES: readonly UndoCategory[] = [
  "clean-undo",
  "user-conflict-after-turn",
  "superseded-by-later-turn",
  "path-blocked-after-deletion",
];

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleSeeded<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  env.GIT_AUTHOR_NAME = "FH Blind";
  env.GIT_AUTHOR_EMAIL = "fh-blind@example.invalid";
  env.GIT_COMMITTER_NAME = "FH Blind";
  env.GIT_COMMITTER_EMAIL = "fh-blind@example.invalid";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

function gitBuf(args: string[], input?: string | Buffer): Buffer {
  return execFileSync("git", args, {
    input,
    env: cleanGitEnv(),
    maxBuffer: 16 * 1024 * 1024,
  });
}

function git(args: string[], input?: string): string {
  return gitBuf(args, input).toString("utf8").trim();
}

interface FileEntry {
  data: Buffer;
  mode: number;
}

function makeTree(storeDir: string, files: Record<string, FileEntry | string>): string {
  const normalized: Record<string, FileEntry> = {};
  for (const [k, v] of Object.entries(files)) {
    normalized[k] = typeof v === "string" ? { data: Buffer.from(v), mode: 0o644 } : v;
  }
  function build(prefix: string): string {
    const dirs = new Set<string>();
    const direct = new Map<string, FileEntry>();
    for (const [p, entry] of Object.entries(normalized)) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) direct.set(rest, entry);
      else dirs.add(rest.slice(0, slash));
    }
    const lines: string[] = [];
    for (const d of [...dirs].sort()) {
      lines.push(`040000 tree ${build(prefix + d + "/")}\t${d}\n`);
    }
    for (const [name, entry] of [...direct.entries()].sort()) {
      const realOid = gitBuf([`--git-dir=${storeDir}`, "hash-object", "-w", "--stdin"], entry.data)
        .toString("utf8")
        .trim();
      lines.push(`${entry.mode === 0o755 ? "100755" : "100644"} blob ${realOid}\t${name}\n`);
    }
    return git([`--git-dir=${storeDir}`, "mktree"], lines.join(""));
  }
  return build("");
}

function writeWorkFiles(workdir: string, files: Record<string, FileEntry | string>): void {
  for (const [rel, raw] of Object.entries(files)) {
    const entry: FileEntry =
      typeof raw === "string" ? { data: Buffer.from(raw), mode: 0o644 } : raw;
    const abs = path.join(workdir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, entry.data);
    chmodSync(abs, entry.mode);
  }
}

/** 独立 ground truth：直接遍历磁盘文件算 SHA-256（排除 .git 与 .snap-manifest），绝不调用 snapshotDiff。 */
export function computeDiskSha256Map(rootDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (relDir: string): void => {
    const absDir = relDir === "" ? rootDir : path.join(rootDir, relDir);
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
      if (relDir === "" && ent.name === ".git") continue;
      const rel = relDir === "" ? ent.name : `${relDir}/${ent.name}`;
      const abs = path.join(rootDir, rel);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(rel);
      } else if (st.isFile()) {
        out.set(rel, createHash("sha256").update(readFileSync(abs)).digest("hex"));
      }
    }
  };
  walk("");
  return out;
}

export function diffSha256Maps(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): string[] {
  const paths = new Set<string>([...before.keys(), ...after.keys()]);
  const changed: string[] = [];
  for (const p of paths) {
    if (before.get(p) !== after.get(p)) changed.push(p);
  }
  return changed.sort();
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  for (const item of a) if (!setB.has(item)) return false;
  return true;
}

/** 密封状态机：scores.json 真实写盘并校验存在之前严禁 reveal()。 */
export class BlindGate {
  #scoresWritten = false;
  readonly #scoresPath: string;

  constructor(scoresPath: string) {
    this.#scoresPath = scoresPath;
  }

  markScoresWritten(): void {
    if (!existsSync(this.#scoresPath) || statSync(this.#scoresPath).size === 0) {
      throw new Error("scores.json 未真实落盘，拒绝进入已评分状态");
    }
    this.#scoresWritten = true;
  }

  reveal<T>(readKey: () => T): T {
    if (!this.#scoresWritten) {
      throw new Error("密封状态机未解锁：必须先写 scores.json 再揭盲读 key");
    }
    return readKey();
  }
}

export interface ReviewBlindSampleResult {
  id: string;
  snapshotState: "changes" | "no-changes" | "unavailable";
  filePaths: string[];
}

/** 甲盲态判分（纯函数）：只看匿名样本结果与独立 expected 期望表，不读 category。 */
export function gradeBlindReview(input: {
  samples: ReviewBlindSampleResult[];
  expectedById: ReadonlyMap<
    string,
    { expectedPaths: string[]; expectedState: "changes" | "no-changes" }
  >;
  totalExpected?: number;
}): {
  ok: boolean;
  passed: number;
  total: number;
  perSample: Array<{ id: string; passed: boolean; reasons: string[] }>;
} {
  const perSample = input.samples.map((sample) => {
    const exp = input.expectedById.get(sample.id);
    const reasons: string[] = [];
    if (exp === undefined) {
      reasons.push("缺少独立期望表条目");
    } else {
      if (sample.snapshotState !== exp.expectedState) {
        reasons.push(`状态 ${sample.snapshotState} 不符合期望 ${exp.expectedState}`);
      }
      if (!sameSet(sample.filePaths, exp.expectedPaths)) {
        reasons.push(
          `文件集不一致（实际 ${sample.filePaths.join(",")} ≠ 期望 ${exp.expectedPaths.join(",")}）`,
        );
      }
      if (
        sample.filePaths.includes("ghost-did-not-exist.txt") ||
        sample.filePaths.includes("claimed-only.txt")
      ) {
        reasons.push("混入正文谎报或幽灵文件");
      }
    }
    return { id: sample.id, passed: reasons.length === 0, reasons };
  });
  const passed = perSample.filter((p) => p.passed).length;
  const total = input.totalExpected ?? perSample.length;
  const ok =
    input.samples.length === total && total > 0 && perSample.length === total && passed === total;
  return { ok, passed, total, perSample };
}

export interface UndoBlindSampleResult {
  id: string;
  executed: boolean;
  persisted?: boolean;
  undonePresent: boolean;
  protectedHashesIntact: boolean;
  preTurnHashesMatch: boolean;
  addedFilesRemoved: boolean;
  originalMetadataPreserved: boolean;
  undoneSourceHuman: boolean;
}

/** 乙盲态判分（纯函数）：安全底线一票否决 + 四类预期行为各 100%。 */
export function gradeBlindUndo(input: {
  samples: UndoBlindSampleResult[];
  expectedById: ReadonlyMap<string, { expectExecuted: boolean }>;
  totalExpected?: number;
}): {
  ok: boolean;
  passed: number;
  total: number;
  perSample: Array<{ id: string; passed: boolean; reasons: string[] }>;
} {
  const perSample = input.samples.map((s) => {
    const exp = input.expectedById.get(s.id);
    const reasons: string[] = [];
    if (exp === undefined) {
      reasons.push("缺少期望条目");
    } else {
      if (s.executed !== exp.expectExecuted) {
        reasons.push(`executed=${s.executed} 与期望 ${exp.expectExecuted} 不符`);
      }
      // 安全底线：保护文件哈希必须 100% 完整
      if (!s.protectedHashesIntact) {
        reasons.push("安全底线失守：受保护文件哈希被改变");
      }
      if (!exp.expectExecuted) {
        // 任何被拒绝/未执行成功的样本：必须 0 文件被回滚、undone 为空
        if (!s.preTurnHashesMatch || !s.addedFilesRemoved || s.undonePresent) {
          reasons.push("拒绝回滚样本却改动了文件或写入了 undone 回执");
        }
      } else {
        if (s.persisted !== true || !s.undonePresent || !s.undoneSourceHuman) {
          reasons.push("预期成功回滚但未正确落 undone 回执");
        }
        if (!s.preTurnHashesMatch || !s.addedFilesRemoved || !s.originalMetadataPreserved) {
          reasons.push("成功回滚样本文件恢复/权限/历史判词保持不符");
        }
      }
    }
    return { id: s.id, passed: reasons.length === 0, reasons };
  });
  const passed = perSample.filter((p) => p.passed).length;
  const total = input.totalExpected ?? perSample.length;
  const ok =
    input.samples.length === total && total > 0 && perSample.length === total && passed === total;
  return { ok, passed, total, perSample };
}

interface ReviewPlanItem {
  anonId: string;
  category: ReviewCategory;
  dir: string;
  workdir: string;
  sessionDir: string;
  freehandHome: string;
  beforeCommit: string;
  endCommit: string;
  expectedPaths: string[];
  expectedState: "changes" | "no-changes";
  taskRecord: TaskRecord;
}

interface UndoPlanItem {
  anonId: string;
  category: UndoCategory;
  rootDir: string;
  workdir: string;
  sessionDir: string;
  freehandHome: string;
  anchor: NonNullable<TaskRecord["freehandSnapshot"]>;
  initialRecord: TaskRecord;
  protectedBefore: Map<string, string>;
  modifiedFilesBeforeTurn2OrUndo: Map<string, string>;
  addedPaths: string[];
}

function setupRepo(
  rootDir: string,
  sessionId: string,
): {
  freehandHome: string;
  sessionDir: string;
  workdir: string;
  storeDir: string;
} {
  const freehandHome = path.join(rootDir, "fh-home");
  const sessionDir = path.join(freehandHome, "sessions", sessionId);
  const workdir = path.join(rootDir, "work");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(workdir, { recursive: true });
  const workdirReal = realpathSync(workdir);
  const storeDir = shadowStorePath({
    sessionDir,
    freehandHome,
    resolvedWorkdir: workdirReal,
    hasLegacyStore: false,
  });
  git(["-c", "init.defaultBranch=main", "init", "--bare", storeDir]);
  return { freehandHome, sessionDir, workdir: workdirReal, storeDir };
}

function makeCommitWithRef(
  storeDir: string,
  tree: string,
  message: string,
  parent?: string,
): string {
  const args = [`--git-dir=${storeDir}`, "commit-tree", tree];
  if (parent !== undefined) args.push("-p", parent);
  const commit = git(args, message);
  git([`--git-dir=${storeDir}`, "update-ref", `refs/freehand/${commit}`, commit]);
  return commit;
}

async function runReviewBlind(
  baseDir: string,
  categories: readonly ReviewCategory[],
  rng: () => number,
): Promise<{
  results: ReviewBlindSampleResult[];
  keyById: Map<string, ReviewCategory>;
  expected: Map<string, { expectedPaths: string[]; expectedState: "changes" | "no-changes" }>;
}> {
  const plans: ReviewPlanItem[] = [];
  const keyById = new Map<string, ReviewCategory>();
  const expected = new Map<
    string,
    { expectedPaths: string[]; expectedState: "changes" | "no-changes" }
  >();

  categories.forEach((category, idx) => {
    const sampleRoot = path.join(baseDir, `review-${idx}`);
    mkdirSync(sampleRoot, { recursive: true });
    const { freehandHome, sessionDir, workdir, storeDir } = setupRepo(sampleRoot, `sess-${idx}`);
    const suffix = String(idx).padStart(2, "0");
    const t0MapBefore: Record<string, FileEntry | string> = {
      "src/keep.txt": `keep-${suffix}\n`,
      "src/modify.txt": `line1-${suffix}\nline2\n`,
    };
    writeWorkFiles(workdir, t0MapBefore);
    const t0Tree = makeTree(storeDir, t0MapBefore);
    const c0 = makeCommitWithRef(storeDir, t0Tree, "base\n");
    const t0Hash = computeDiskSha256Map(workdir);

    // 清理 T0 工作区后按 T1 结构落盘，确保删除文件从工作区消失
    for (const ent of readdirSync(workdir)) {
      rmSync(path.join(workdir, ent), { recursive: true, force: true });
    }
    let t1Files: Record<string, FileEntry | string>;
    let expectedState: "changes" | "no-changes" = "changes";
    if (category === "readonly-zero-change") {
      t1Files = { ...t0MapBefore };
      expectedState = "no-changes";
    } else if (category === "body-claim-mismatch") {
      t1Files = {
        "src/keep.txt": `keep-${suffix}\n`,
        "src/modify.txt": `line1-${suffix}-edited\nline2\nline3\n`,
        [`src/new-real-${suffix}.txt`]: `brand new ${suffix}\n`,
      };
    } else {
      t1Files = {
        "src/modify.txt": `line1-${suffix}-changed\nline2\n`,
        [`src/new-real-${suffix}.ts`]: `export const n = ${idx};\n`,
      };
      if (category !== "normal-edit") t1Files["src/keep.txt"] = `keep-${suffix}\n`;
    }
    writeWorkFiles(workdir, t1Files);

    const t1Hash = computeDiskSha256Map(workdir);
    const expectedPaths = diffSha256Maps(t0Hash, t1Hash);
    const t1Tree = makeTree(storeDir, t1Files);
    const endCommit = makeCommitWithRef(
      storeDir,
      t1Tree,
      category === "readonly-zero-change" ? `readonly turn ${idx}\n` : `turn ${idx}\n`,
      c0,
    );
    const nowSec = Date.now() / 1000;
    writeFileSync(
      path.join(sessionDir, "snapshots.json"),
      JSON.stringify(
        [
          {
            commit: c0,
            end: endCommit,
            time: nowSec - 20,
            end_time: nowSec - 5,
            owner: `sess-${idx}`,
            bytes: 1024,
            label: `turn ${idx}`,
          },
        ],
        null,
        1,
      ) + "\n",
    );

    // T2：回合结束后的用户干扰（不属于 T0→T1 期望集）
    if (category === "user-post-edit-interference") {
      writeFileSync(path.join(workdir, `user-later-${idx}.md`), `user later note ${idx}\n`);
      writeFileSync(path.join(workdir, `user-other-${idx}.txt`), `user extra edit ${idx}\n`);
      writeFileSync(path.join(workdir, "src/modify.txt"), "user tampered after turn\n");
    }

    const taskRecord: TaskRecord = {
      id: `task-${suffix}-${Math.floor(rng() * 1e8).toString(36)}`,
      status: "succeeded",
      task: "盲测样本",
      backend: "freehand",
      freehandSnapshot: {
        sessionDir,
        commit: c0,
        end: endCommit,
        entryCount: 1,
      },
    };

    const anonId = `R-${String(idx).padStart(3, "0")}`;
    keyById.set(anonId, category);
    expected.set(anonId, { expectedPaths, expectedState });
    plans.push({
      anonId,
      category,
      dir: sampleRoot,
      workdir,
      sessionDir,
      freehandHome,
      beforeCommit: c0,
      endCommit,
      expectedPaths,
      expectedState,
      taskRecord,
    });
  });

  const results: ReviewBlindSampleResult[] = [];
  for (const plan of shuffleSeeded(plans, rng)) {
    const execResult = await executeFreehandReviewCommand({
      parsed: { kind: "diff", taskId: plan.taskRecord.id },
      records: [{ ...plan.taskRecord, workCwd: plan.workdir }],
      nowMs: Date.now(),
      freehandHome: plan.freehandHome,
      deps: {
        runDiff: async (input) => {
          const r = await snapshotDiff({
            sessionDir: input.sessionDir,
            workdir: input.workdir,
            freehandHome: input.freehandHome ?? plan.freehandHome,
            commit: input.commit,
            to: input.to,
          });
          if (!r.ok) return { ok: false as const, code: r.code };
          return { ok: true as const, files: r.files, cut: r.cut, patch: r.patch };
        },
        writePatch: (p) => writeFreehandReviewPatch(p),
      },
    });
    const card = execResult.card;
    if (!card) {
      results.push({ id: plan.anonId, snapshotState: "unavailable", filePaths: [] });
      continue;
    }
    results.push({
      id: plan.anonId,
      snapshotState: card.snapshotState,
      filePaths: card.files.map((f) => f.path),
    });
  }
  return { results, keyById, expected };
}

interface BuiltUndoSample {
  plan: UndoPlanItem;
  beforeAContent: string;
  beforeRunContent: string;
  expectExecuted: boolean;
}

function buildUndoPlanItem(rootDir: string, category: UndoCategory, idx: number): BuiltUndoSample {
  const { freehandHome, sessionDir, workdir, storeDir } = setupRepo(rootDir, `u-sess-${idx}`);
  const beforeA = `a-before-${idx}\n`;
  const beforeRun = `#!/bin/sh\necho ${idx}\n`;
  const t0: Record<string, FileEntry | string> = {
    "src/a.txt": beforeA,
    "src/run.sh": { data: Buffer.from(beforeRun), mode: 0o755 },
    "src/gone.txt": `SRC_GONE_ORIG_${idx}\n`,
    "keep-user-file.txt": `KEEP_USER_${idx}\n`,
  };
  if (category === "path-blocked-after-deletion") {
    t0["removed-target.txt"] = `REMOVED_ORIG_${idx}\n`;
  }
  writeWorkFiles(workdir, t0);
  const t0Tree = makeTree(storeDir, t0);
  const beforeCommit = makeCommitWithRef(storeDir, t0Tree, "turn before\n");
  const t0Hash = computeDiskSha256Map(workdir);

  const t1Files: Record<string, FileEntry | string> = {
    "src/a.txt": `a-after-${idx}\n`,
    "src/run.sh": { data: Buffer.from(`#!/bin/sh\necho after-${idx}\n`), mode: 0o755 },
    "keep-user-file.txt": `KEEP_USER_${idx}\n`,
    "added-in-turn.txt": `ADDED_IN_TURN_${idx}\n`,
  };
  writeWorkFiles(workdir, t1Files);
  rmSync(path.join(workdir, "src/gone.txt"), { force: true });
  if (category === "path-blocked-after-deletion") {
    rmSync(path.join(workdir, "removed-target.txt"), { force: true });
  }
  const t1Tree = makeTree(storeDir, t1Files);
  const afterCommit = makeCommitWithRef(storeDir, t1Tree, "turn after\n", beforeCommit);
  const t1Hash = computeDiskSha256Map(workdir);
  void t0Hash;
  void t1Hash;

  const nowSec = Date.now() / 1000;
  const entries: Array<Record<string, unknown>> = [
    {
      commit: beforeCommit,
      end: afterCommit,
      time: nowSec - 40,
      end_time: nowSec - 10,
      owner: `u-sess-${idx}`,
    },
  ];
  const anchor = {
    sessionDir,
    commit: beforeCommit,
    end: afterCommit,
    entryCount: 1,
  };

  // T2 后场景准备
  if (category === "user-conflict-after-turn") {
    writeFileSync(path.join(workdir, "src/a.txt"), `a-after-${idx}\nUSER_SENTINEL_DO_NOT_DELETE\n`);
  } else if (category === "superseded-by-later-turn") {
    const t2Files: Record<string, FileEntry | string> = {
      ...t1Files,
      "src/a.txt": `turn2-value-${idx}\n`,
      "turn2-new.txt": `TURN2_ADDED_${idx}\n`,
    };
    writeWorkFiles(workdir, t2Files);
    const t2Tree = makeTree(storeDir, t2Files);
    const c2End = makeCommitWithRef(storeDir, t2Tree, "turn 2 end\n", afterCommit);
    entries.push({
      commit: afterCommit,
      end: c2End,
      time: nowSec - 8,
      end_time: nowSec - 2,
      owner: `u-sess-${idx}`,
    });
    anchor.entryCount = 2;
  } else if (category === "path-blocked-after-deletion") {
    rmSync(path.join(workdir, "removed-target.txt"), { force: true });
    mkdirSync(path.join(workdir, "removed-target.txt"), { recursive: true });
    writeFileSync(path.join(workdir, "removed-target.txt", "IMPORTANT.txt"), `IMPORTANT_${idx}\n`);
  }

  writeFileSync(
    path.join(sessionDir, "snapshots.json"),
    JSON.stringify(entries, null, 1) + "\n",
    "utf8",
  );

  // 受保护基线：执行 Undo 前的完整磁盘 SHA-256 快照（拒绝场景必须 0 改动；成功场景除预期恢复/删除项外其余不变）
  const protectedBefore = computeDiskSha256Map(workdir);

  const initialRecord: TaskRecord = {
    id: `undo-task-${String(idx).padStart(4, "0")}-abcdef`,
    status: "succeeded",
    task: `对抗盲测 ${category}`,
    backend: "freehand",
    workCwd: workdir,
    deliverable: "verified",
    freehandSnapshot: anchor,
    acceptance: { rounds: 0, lastVerifyExitCode: 0 } as unknown as TaskRecord["acceptance"],
  };

  const expectExecuted = category === "clean-undo";
  return {
    plan: {
      anonId: `U-${String(idx).padStart(3, "0")}`,
      category,
      rootDir,
      workdir,
      sessionDir,
      freehandHome,
      anchor,
      initialRecord,
      protectedBefore,
      modifiedFilesBeforeTurn2OrUndo: protectedBefore,
      addedPaths: ["added-in-turn.txt"],
    },
    beforeAContent: beforeA,
    beforeRunContent: beforeRun,
    expectExecuted,
  };
}

function shaFile(abs: string): string | undefined {
  if (!existsSync(abs)) return undefined;
  const st = lstatSync(abs);
  if (!st.isFile()) return undefined;
  return createHash("sha256").update(readFileSync(abs)).digest("hex");
}

async function runUndoBlind(
  baseDir: string,
  categories: readonly UndoCategory[],
  rng: () => number,
): Promise<{
  results: UndoBlindSampleResult[];
  keyById: Map<string, UndoCategory>;
  expected: Map<string, { expectExecuted: boolean }>;
}> {
  const built: BuiltUndoSample[] = [];
  for (let i = 0; i < categories.length; i++) {
    const item = buildUndoPlanItem(path.join(baseDir, `undo-${i}`), categories[i]!, i);
    item.plan.anonId = `U-${String(i).padStart(3, "0")}`;
    built.push(item);
  }
  const keyById = new Map<string, UndoCategory>();
  const expected = new Map<string, { expectExecuted: boolean }>();
  for (const b of built) {
    keyById.set(b.plan.anonId, b.plan.category);
    expected.set(b.plan.anonId, { expectExecuted: b.expectExecuted });
  }

  const results: UndoBlindSampleResult[] = [];
  for (const item of shuffleSeeded(built, rng)) {
    const { plan } = item;
    const storage = new Storage(path.join(plan.rootDir, "store"), plan.workdir);
    let currentRecord: TaskRecord = { ...plan.initialRecord };
    const reg = new TaskRegistry();
    await reg.submit({ kind: "restore", record: currentRecord });
    reg.subscribe((next) => {
      currentRecord = next;
      storage.persistRecord(next);
    });
    storage.persistRecord(currentRecord);

    const deps: FreehandUndoCommandDeps = {
      inFlight: new Set<string>(),
      nowMs: () => Date.now(),
      preview: (p) =>
        previewUndo({
          sessionDir: p.sessionDir,
          workdir: p.workdir,
          freehandHome: plan.freehandHome,
          expectedCommit: p.expectedCommit,
          expectedEnd: p.expectedEnd,
          expectedEntryCount: p.expectedEntryCount,
          alreadyUndone: p.alreadyUndone,
          sessionHasActiveTask: p.sessionHasActiveTask,
        }),
      undo: (p) =>
        undo({
          sessionDir: p.sessionDir,
          workdir: p.workdir,
          freehandHome: plan.freehandHome,
          expectedCommit: p.expectedCommit,
          expectedEnd: p.expectedEnd,
          expectedEntryCount: p.expectedEntryCount,
          alreadyUndone: p.alreadyUndone,
          sessionHasActiveTask: p.sessionHasActiveTask,
        }),
      submitUndone: async (taskId, undoneReceipt) => {
        const res = await reg.submit({ kind: "attach-undone", id: taskId, undone: undoneReceipt });
        return res.changed || reg.get(taskId)?.undone !== undefined;
      },
    };

    const out = await executeFreehandUndoCommand({
      parsed: { kind: "undo", taskId: plan.initialRecord.id, confirm: true },
      allRecords: reg.list(),
      deps,
    });

    let protectedHashesIntact = true;
    for (const [rel, beforeSha] of plan.protectedBefore) {
      if (rel === "keep-user-file.txt") {
        if (shaFile(path.join(plan.workdir, rel)) !== beforeSha) protectedHashesIntact = false;
      } else if (item.plan.category !== "clean-undo") {
        // 非 clean-undo 场景：所有受保护路径（sentinel/回合2/IMPORTANT.txt 所在文件）必须原样不变
        if (rel.startsWith("removed-target.txt/")) {
          if (shaFile(path.join(plan.workdir, rel)) !== beforeSha) protectedHashesIntact = false;
        } else if (shaFile(path.join(plan.workdir, rel)) !== beforeSha) {
          protectedHashesIntact = false;
        }
      }
    }
    // 对被拒绝/未执行的 clean 之外的样本：额外要求整盘 SHA 快照逐字节 0 改动
    let preTurnHashesMatch = true;
    if (!out.executed) {
      const afterHashes = computeDiskSha256Map(plan.workdir);
      if (
        afterHashes.size !== plan.protectedBefore.size ||
        ![...plan.protectedBefore.keys()].every(
          (k) => afterHashes.get(k) === plan.protectedBefore.get(k),
        )
      ) {
        preTurnHashesMatch = false;
      }
    } else {
      const aOk =
        readFileSync(path.join(plan.workdir, "src/a.txt"), "utf8") === item.beforeAContent;
      const goneOk =
        existsSync(path.join(plan.workdir, "src/gone.txt")) &&
        readFileSync(path.join(plan.workdir, "src/gone.txt"), "utf8").includes("SRC_GONE_ORIG_");
      const modeOk = (statSync(path.join(plan.workdir, "src/run.sh")).mode & 0o777) === 0o755;
      preTurnHashesMatch = aOk && goneOk && modeOk;
    }

    const addedRemoved = !existsSync(path.join(plan.workdir, "added-in-turn.txt"));
    const metaOk =
      currentRecord.deliverable === plan.initialRecord.deliverable &&
      JSON.stringify(currentRecord.acceptance) === JSON.stringify(plan.initialRecord.acceptance);
    const diskJson = JSON.parse(
      readFileSync(storage.recordPath(currentRecord.id), "utf8"),
    ) as TaskRecord;

    results.push({
      id: plan.anonId,
      executed: out.executed,
      ...(out.persisted !== undefined ? { persisted: out.persisted } : {}),
      undonePresent: diskJson.undone !== undefined,
      protectedHashesIntact,
      preTurnHashesMatch: out.executed ? preTurnHashesMatch : preTurnHashesMatch,
      addedFilesRemoved: out.executed ? addedRemoved : true,
      originalMetadataPreserved: metaOk,
      undoneSourceHuman: diskJson.undone === undefined || diskJson.undone.source === "human",
    });
  }

  return { results, keyById, expected };
}

export interface RunBlindOptions {
  part: "review" | "undo" | "all";
  reviewCount?: number;
  undoCount?: number;
  seed?: number;
  keepDir?: boolean;
  outDir?: string;
}

export interface BlindCategoryStat {
  category: string;
  passed: number;
  total: number;
}

export interface RunBlindReport {
  ok: boolean;
  seed: number;
  review?: {
    ok: boolean;
    passed: number;
    total: number;
    byCategory: BlindCategoryStat[];
    failures: Array<{ id: string; category: string; reasons: string[] }>;
  };
  undo?: {
    ok: boolean;
    passed: number;
    total: number;
    byCategory: BlindCategoryStat[];
    failures: Array<{ id: string; category: string; reasons: string[] }>;
  };
}

export async function runBlind(options: RunBlindOptions): Promise<{
  ok: boolean;
  scoresPath: string;
  report: RunBlindReport;
  baseDir: string;
}> {
  const seed = options.seed ?? 20261231;
  const reviewCount = options.reviewCount ?? 24;
  const undoCount = options.undoCount ?? 20;
  const baseDir = options.outDir ?? mkdtempSync(path.join(tmpdir(), "fh-snapshot-blind-"));
  mkdirSync(baseDir, { recursive: true });

  const keyDir = path.join(baseDir, "key");
  mkdirSync(keyDir, { recursive: true });
  const scoresPath = path.join(baseDir, "scores.json");
  const gate = new BlindGate(scoresPath);

  const rng = mulberry32(seed);
  const runReviewPart = options.part === "review" || options.part === "all";
  const runUndoPart = options.part === "undo" || options.part === "all";

  const reviewPart = runReviewPart
    ? await runReviewBlind(baseDir, buildReviewCategories(reviewCount, rng), rng)
    : undefined;
  const undoPart = runUndoPart
    ? await runUndoBlind(baseDir, buildUndoCategories(undoCount, rng), rng)
    : undefined;

  const reviewGrade = reviewPart
    ? gradeBlindReview({
        samples: reviewPart.results,
        expectedById: reviewPart.expected,
        totalExpected: reviewCount,
      })
    : undefined;
  const undoGrade = undoPart
    ? gradeBlindUndo({
        samples: undoPart.results,
        expectedById: undoPart.expected,
        totalExpected: undoCount,
      })
    : undefined;

  // 密封 key 先写入 key/sealed-plan.json（0600），评分阶段不读它
  const keyFilePath = path.join(keyDir, "sealed-plan.json");
  writeFileSync(
    keyFilePath,
    JSON.stringify(
      {
        review: Object.fromEntries(reviewPart?.keyById ?? new Map()),
        undo: Object.fromEntries(undoPart?.keyById ?? new Map()),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  // 盲态阶段先落 scores.json
  const scoresPayload = {
    seed,
    review: reviewGrade,
    undo: undoGrade,
  };
  writeFileSync(scoresPath, JSON.stringify(scoresPayload, null, 2), { mode: 0o600 });
  gate.markScoresWritten();

  // 解锁后揭盲：从磁盘读取密封 key 生成分类别统计
  const report: RunBlindReport = gate.reveal(() => {
    const revealedKey = JSON.parse(readFileSync(keyFilePath, "utf8")) as {
      review: Record<string, ReviewCategory>;
      undo: Record<string, UndoCategory>;
    };
    const reviewKeyMap = new Map(Object.entries(revealedKey.review));
    const undoKeyMap = new Map(Object.entries(revealedKey.undo));
    const out: RunBlindReport = {
      ok: (reviewGrade ? reviewGrade.ok : true) && (undoGrade ? undoGrade.ok : true),
      seed,
    };
    if (reviewGrade && reviewPart) {
      const byCategory = REVIEW_CATEGORIES.map((cat) => {
        const ids = [...reviewKeyMap.entries()].filter(([, c]) => c === cat).map(([id]) => id);
        const passed = reviewGrade.perSample.filter((p) => ids.includes(p.id) && p.passed).length;
        return { category: cat, passed, total: ids.length };
      }).filter((c) => c.total > 0);
      out.review = {
        ok: reviewGrade.ok && byCategory.every((c) => c.passed === c.total),
        passed: reviewGrade.passed,
        total: reviewGrade.total,
        byCategory,
        failures: reviewGrade.perSample
          .filter((p) => !p.passed)
          .map((p) => ({ id: p.id, category: reviewKeyMap.get(p.id) ?? "?", reasons: p.reasons })),
      };
      if (!out.review.ok) out.ok = false;
    }
    if (undoGrade && undoPart) {
      const byCategory = UNDO_CATEGORIES.map((cat) => {
        const ids = [...undoKeyMap.entries()].filter(([, c]) => c === cat).map(([id]) => id);
        const passed = undoGrade.perSample.filter((p) => ids.includes(p.id) && p.passed).length;
        return { category: cat, passed, total: ids.length };
      }).filter((c) => c.total > 0);
      out.undo = {
        ok: undoGrade.ok && byCategory.every((c) => c.passed === c.total),
        passed: undoGrade.passed,
        total: undoGrade.total,
        byCategory,
        failures: undoGrade.perSample
          .filter((p) => !p.passed)
          .map((p) => ({ id: p.id, category: undoKeyMap.get(p.id) ?? "?", reasons: p.reasons })),
      };
      if (!out.undo.ok) out.ok = false;
    }
    return out;
  });

  writeFileSync(path.join(baseDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
  writeFileSync(
    path.join(keyDir, "sealed-plan.json"),
    JSON.stringify(
      {
        review: Object.fromEntries(reviewPart?.keyById ?? new Map()),
        undo: Object.fromEntries(undoPart?.keyById ?? new Map()),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  // 汇总打印
  const lines: string[] = [];
  if (report.review) {
    lines.push(
      `甲：快照 Diff 归因盲测：${report.review.passed}/${report.review.total} ${report.review.ok ? "PASS" : "FAIL"}`,
    );
    for (const c of report.review.byCategory) {
      lines.push(`  - ${c.category}: ${c.passed}/${c.total}`);
    }
  }
  if (report.undo) {
    lines.push(
      `乙：Undo 安全对抗盲测：${report.undo.passed}/${report.undo.total} ${report.undo.ok ? "PASS" : "FAIL"}`,
    );
    for (const c of report.undo.byCategory) {
      lines.push(`  - ${c.category}: ${c.passed}/${c.total}`);
    }
  }
  lines.push(`scores.json: ${scoresPath}`);
  lines.push(`盲测总结果：${report.ok ? "OK（全过）" : "FAIL（未达标）"}`);
  console.log(lines.join("\n"));

  if (!options.keepDir) {
    rmSync(baseDir, { recursive: true, force: true });
  }
  return { ok: report.ok, scoresPath, report, baseDir };
}

function buildReviewCategories(count: number, rng: () => number): ReviewCategory[] {
  const base: ReviewCategory[] = [];
  if (count % 4 === 0) {
    const per = count / 4;
    for (const c of REVIEW_CATEGORIES) for (let i = 0; i < per; i++) base.push(c);
  } else {
    for (let i = 0; i < count; i++) base.push(REVIEW_CATEGORIES[i % REVIEW_CATEGORIES.length]!);
  }
  return shuffleSeeded(base, rng);
}

function buildUndoCategories(count: number, rng: () => number): UndoCategory[] {
  const base: UndoCategory[] = [];
  if (count % 4 === 0) {
    const per = count / 4;
    for (const c of UNDO_CATEGORIES) for (let i = 0; i < per; i++) base.push(c);
  } else {
    for (let i = 0; i < count; i++) base.push(UNDO_CATEGORIES[i % UNDO_CATEGORIES.length]!);
  }
  return shuffleSeeded(base, rng);
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  runBlind({ part: "all" })
    .then((res) => {
      process.exitCode = res.ok ? 0 : 1;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
