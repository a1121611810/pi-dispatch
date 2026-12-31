import { createHash } from "node:crypto";
import path from "node:path";

const SHA1_HEX_RE = /^[0-9a-fA-F]{40}$/;
const LEFT_OUT_PREFIX = "left out: ";
const MAX_SNAPSHOT_AGE_SECONDS = 30 * 86400;
const MAX_RETAINED_SNAPSHOTS = 100;
const DEFAULT_FILE_MODE = "100644";

export interface SnapshotEntry {
  commit: string;
  end?: string;
  time: number;
  end_time?: number;
  label?: string;
  owner?: string;
  bytes?: number;
}

export type SnapshotIndexParseResult =
  | { status: "no-checkpoint" }
  | { status: "invalid-index"; detail: string }
  | {
      status: "ok";
      entries: SnapshotEntry[];
      allEntries: SnapshotEntry[];
      rawText: string;
    };

export function isHexSha1(value: unknown): value is string {
  return typeof value === "string" && SHA1_HEX_RE.test(value);
}

export function isSafeRelativePath(value: string): boolean {
  if (value.length === 0) return false;
  // POSIX 绝对路径必然以 "/" 开头 ⇒ startsWith("/") 已覆盖 path.posix.isAbsolute，
  // 不再单独调 isAbsolute：那一行是恒不触发的死代码（变异它行为不变 ⇒ 等价变异）。
  if (value.includes("\0") || value.includes("\\") || value.startsWith("/")) return false;
  const segments = value.split("/");
  return !segments.some((seg) => seg === "" || seg === ".." || seg === ".");
}

export function isValidSnapshotEntry(item: unknown): item is SnapshotEntry {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  if (!isHexSha1(rec.commit)) return false;
  if (typeof rec.time !== "number" || !Number.isFinite(rec.time)) return false;
  if (rec.end !== undefined && typeof rec.end !== "string") return false;
  if (
    rec.end_time !== undefined &&
    (typeof rec.end_time !== "number" || !Number.isFinite(rec.end_time))
  ) {
    return false;
  }
  if (rec.label !== undefined && typeof rec.label !== "string") return false;
  if (rec.owner !== undefined && typeof rec.owner !== "string") return false;
  if (rec.bytes !== undefined && (typeof rec.bytes !== "number" || !Number.isFinite(rec.bytes))) {
    return false;
  }
  return true;
}

/** Freehand retained()：最新 end_time/time 超过 30 天则视为过期，否则保留最后 100 条。 */
export function retainSnapshotEntries(
  entries: readonly SnapshotEntry[],
  nowSeconds: number,
): SnapshotEntry[] {
  let lastTime = 0;
  for (const entry of entries) {
    const t = entry.end_time === undefined ? entry.time : entry.end_time;
    lastTime = Math.max(lastTime, t);
  }
  if (lastTime > 0 && lastTime < nowSeconds - MAX_SNAPSHOT_AGE_SECONDS) return [];
  return entries.slice(-MAX_RETAINED_SNAPSHOTS);
}

export function parseSnapshotIndex(
  input: { exists: boolean; text: string | null },
  nowSeconds: number,
): SnapshotIndexParseResult {
  if (!input.exists) return { status: "no-checkpoint" };
  if (input.text === null) return { status: "invalid-index", detail: "missing-text" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.text);
  } catch {
    return { status: "invalid-index", detail: "json-parse" };
  }
  if (!Array.isArray(parsed)) return { status: "invalid-index", detail: "not-array" };
  for (const item of parsed) {
    if (!isValidSnapshotEntry(item)) return { status: "invalid-index", detail: "bad-entry" };
  }
  const allEntries = parsed as SnapshotEntry[];
  return {
    status: "ok",
    entries: retainSnapshotEntries(allEntries, nowSeconds),
    allEntries,
    rawText: input.text,
  };
}

export function shadowStorePath(params: {
  sessionDir: string;
  freehandHome: string;
  resolvedWorkdir: string;
  hasLegacyStore: boolean;
}): string {
  if (params.hasLegacyStore) return path.join(params.sessionDir, "snapshots.git");
  const hash16 = createHash("sha256")
    .update(params.resolvedWorkdir, "utf8")
    .digest("hex")
    .slice(0, 16);
  const dirName = path.basename(params.resolvedWorkdir) || "root";
  return path.join(params.freehandHome, "snapshots", `${dirName}-${hash16}`);
}

export type LeftOutParseResult =
  | { ok: true; present: boolean; leftOut: Set<string> }
  | { ok: false; code: "invalid-left-out" };

export function parseLeftOut(message: string): LeftOutParseResult {
  const trimmed = message.trim();
  const lastLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1);
  if (!lastLine.startsWith(LEFT_OUT_PREFIX)) {
    return { ok: true, present: false, leftOut: new Set() };
  }
  try {
    const parsed: unknown = JSON.parse(lastLine.slice(LEFT_OUT_PREFIX.length));
    if (
      !Array.isArray(parsed) ||
      !parsed.every((item): item is string => typeof item === "string")
    ) {
      return { ok: false, code: "invalid-left-out" };
    }
    return { ok: true, present: true, leftOut: new Set(parsed) };
  } catch {
    return { ok: false, code: "invalid-left-out" };
  }
}

export function isLeftOutPath(leftOut: ReadonlySet<string>, filePath: string): boolean {
  if (!isSafeRelativePath(filePath)) return false;
  if (leftOut.has(filePath)) return true;
  let dir = path.posix.dirname(filePath);
  while (dir !== ".") {
    if (leftOut.has(dir + "/")) return true;
    dir = path.posix.dirname(dir);
  }
  return false;
}

export function parseNameStatusZ(nameStatusZ: string): Array<{ status: string; path: string }> {
  const out: Array<{ status: string; path: string }> = [];
  nameStatusZ.replaceAll(/([^\0]+)\0([^\0]+)\0/g, (_whole, statusRaw: string, pathRaw: string) => {
    out.push({ status: statusRaw.slice(0, 1), path: pathRaw });
    return "";
  });
  return out;
}

export function shouldOmitDiffFile(
  status: string,
  wasBeforeLeftOut: boolean,
  wasEndLeftOut: boolean,
): boolean {
  return (status === "A" && wasBeforeLeftOut) || (status === "D" && wasEndLeftOut);
}

export interface DiffFile {
  path: string;
  status: string;
  binary: boolean;
  added: number;
  deleted: number;
}

export function computeDiffFiles(
  nameStatusZ: string,
  numstatZ: string,
  isOmitted: (status: string, filePath: string) => boolean,
): DiffFile[] {
  interface NumStat {
    added: number;
    deleted: number;
    binary: boolean;
  }
  const stats = new Map<string, NumStat>();
  for (const record of numstatZ.split("\0")) {
    record.replace(
      /^(\S+)\t(\S+)\t([\s\S]+)$/,
      (_whole, addedRaw: string, deletedRaw: string, filePath: string) => {
        const binary = addedRaw === "-" || deletedRaw === "-";
        stats.set(filePath, {
          added: binary ? 0 : Number.parseInt(addedRaw, 10),
          deleted: binary ? 0 : Number.parseInt(deletedRaw, 10),
          binary,
        });
        return "";
      },
    );
  }

  const files: DiffFile[] = [];
  for (const row of parseNameStatusZ(nameStatusZ)) {
    if (isOmitted(row.status, row.path)) continue;
    const stat = stats.get(row.path);
    files.push({
      path: row.path,
      status: row.status,
      binary: stat === undefined ? false : stat.binary,
      added: stat === undefined ? 0 : stat.added,
      deleted: stat === undefined ? 0 : stat.deleted,
    });
  }
  return files;
}

function isOwnedUndoStatus(status: string): boolean {
  return status === "M" || status === "A" || status === "D" || status === "T";
}

export function computeUndoOwned(
  nameStatusZ: string,
  isBeforeLeftOut: (filePath: string) => boolean,
): Array<{ path: string; status: string }> {
  const out: Array<{ path: string; status: string }> = [];
  for (const row of parseNameStatusZ(nameStatusZ)) {
    if (!isOwnedUndoStatus(row.status)) continue;
    if (row.status === "A" && isBeforeLeftOut(row.path)) continue;
    out.push({ path: row.path, status: row.status });
  }
  return out;
}

export interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
}

export function parseLsTreeZ(text: string): Map<string, TreeEntry> {
  const map = new Map<string, TreeEntry>();
  for (const record of text.split("\0")) {
    record.replace(
      /^(\S+) (\S+) (\S+)\t([\s\S]+)$/,
      (_whole, mode: string, type: string, oid: string, filePath: string) => {
        map.set(filePath, { mode, type, oid });
        return "";
      },
    );
  }
  return map;
}

export interface OwnedFileState {
  path: string;
  beforeOid: string | null;
  afterOid: string | null;
  beforeMode: string | null;
}

export type DiskFileKind = "file" | "missing" | "dir" | "symlink" | "other";

export interface DiskFileState {
  path: string;
  kind: DiskFileKind;
  oid: string | null;
}

export type UndoOp =
  | { kind: "write"; path: string; sourceOid: string; mode: string }
  | { kind: "delete"; path: string };

export type WholeFileUndoEvaluation =
  | { ok: true; ops: UndoOp[] }
  | { ok: false; code: "unsafe-path" }
  | { ok: false; code: "conflict"; conflicts: Array<{ path: string; reason: string }> };

export function evaluateWholeFileUndo(
  owned: readonly OwnedFileState[],
  currentDisk: readonly DiskFileState[],
): WholeFileUndoEvaluation {
  for (const item of owned) {
    if (!isSafeRelativePath(item.path)) return { ok: false, code: "unsafe-path" };
  }
  const byPath = new Map<string, DiskFileState>();
  for (const state of currentDisk) byPath.set(state.path, state);

  const conflicts: Array<{ path: string; reason: string }> = [];
  for (const item of owned) {
    const current = byPath.get(item.path);
    if (item.afterOid === null) {
      if (current !== undefined && current.kind !== "missing") {
        conflicts.push({ path: item.path, reason: "deleted in turn but present on disk now" });
      }
    } else if (current === undefined || current.kind !== "file") {
      conflicts.push({ path: item.path, reason: "expected regular file on disk now" });
    } else if (current.oid !== item.afterOid) {
      conflicts.push({ path: item.path, reason: "file content changed since turn end" });
    }
  }
  if (conflicts.length > 0) return { ok: false, code: "conflict", conflicts };

  const ops: UndoOp[] = [];
  for (const item of owned) {
    if (item.beforeOid === null) {
      ops.push({ kind: "delete", path: item.path });
    } else {
      ops.push({
        kind: "write",
        path: item.path,
        sourceOid: item.beforeOid,
        mode: item.beforeMode === null ? DEFAULT_FILE_MODE : item.beforeMode,
      });
    }
  }
  return { ok: true, ops };
}

export type UndoRejectCode =
  | "already-undone"
  | "session-busy"
  | "disabled-path"
  | "overlap"
  | "index-changed"
  | "checkpoint-mismatch"
  | "checkpoint-incomplete";

export interface UndoPreconditions {
  indexRawMatches: boolean;
  entriesCount: number;
  expectedEntryCount: number;
  lastCommit: string;
  lastEnd: string;
  expectedCommit: string;
  expectedEnd: string;
  alreadyUndone: boolean;
  sessionHasActiveTask: boolean;
  overlapWithOtherSession: boolean;
  disabledPathReason: string | null;
  hasRecordedEnd: boolean;
}

export function checkUndoPreconditions(
  input: UndoPreconditions,
): { ok: true } | { ok: false; code: UndoRejectCode } {
  if (input.alreadyUndone) return { ok: false, code: "already-undone" };
  if (input.sessionHasActiveTask) return { ok: false, code: "session-busy" };
  if (input.disabledPathReason !== null) return { ok: false, code: "disabled-path" };
  if (input.overlapWithOtherSession) return { ok: false, code: "overlap" };
  if (!input.indexRawMatches) return { ok: false, code: "index-changed" };
  if (
    input.entriesCount !== input.expectedEntryCount ||
    input.lastCommit !== input.expectedCommit
  ) {
    return { ok: false, code: "checkpoint-mismatch" };
  }
  if (!input.hasRecordedEnd || !isHexSha1(input.lastEnd)) {
    return { ok: false, code: "checkpoint-incomplete" };
  }
  if (input.lastEnd !== input.expectedEnd) {
    return { ok: false, code: "checkpoint-mismatch" };
  }
  return { ok: true };
}

export function gitBlobSha1(data: Uint8Array): string {
  const header = Buffer.from(`blob ${data.byteLength}\0`, "utf8");
  return createHash("sha1")
    .update(Buffer.concat([header, Buffer.from(data)]))
    .digest("hex");
}

export interface TurnWindow {
  firstTime: number;
  lastEndTime: number;
  selfSessionId: string;
  commitIds: ReadonlySet<string>;
}

export function isSessionOverlap(
  turn: TurnWindow,
  otherEntries: readonly SnapshotEntry[],
): boolean {
  for (const other of otherEntries) {
    if (other.owner === turn.selfSessionId) continue;
    if (turn.commitIds.has(other.commit)) continue;
    const otherEnd = other.end_time === undefined ? Infinity : other.end_time;
    if (other.time < turn.lastEndTime && otherEnd > turn.firstTime) return true;
  }
  return false;
}

export function isUndoDisabledPath(
  workdirReal: string,
  homeReal: string,
  freehandHomeReal: string,
): string | null {
  if (workdirReal === homeReal) return "workdir is the user home directory";
  if (workdirReal === freehandHomeReal) return "workdir is the Freehand home directory";
  if (path.dirname(workdirReal) === workdirReal) return "workdir is the filesystem root";
  return null;
}

const DEFAULT_TREE_PATCH_MAX_CHARS = 200_000;
const MAX_LCS_CELLS = 4_000_000;

interface LineOp {
  tag: "+" | "-" | " ";
  line: string;
}

function splitLinesKeepEnd(text: string): string[] {
  if (text === "") return [];
  const lines: string[] = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) {
      lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  return lines;
}

function computeLineOps(oldLines: string[], newLines: string[]): LineOp[] {
  const n = oldLines.length;
  const m = newLines.length;
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...oldLines.map((line) => ({ tag: "-" as const, line })),
      ...newLines.map((line) => ({ tag: "+" as const, line })),
    ];
  }
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (const [rIdx, oldLine] of oldLines.entries()) {
    for (let c = 1; c <= m; c++) {
      const here = (rIdx + 1) * width + c;
      if (oldLine === newLines[c - 1]) {
        dp[here] = dp[here - width - 1]! + 1;
      } else {
        dp[here] = Math.max(dp[here - width]!, dp[here - 1]!);
      }
    }
  }
  const state = Array.from({ length: n + m }).reduce<{ r: number; c: number; rev: LineOp[] }>(
    (acc) => {
      if (acc.r === 0 || acc.c === 0) return acc;
      const oldLine = oldLines[acc.r - 1]!;
      const newLine = newLines[acc.c - 1]!;
      if (oldLine === newLine) {
        acc.rev.push({ tag: " ", line: oldLine });
        acc.r -= 1;
        acc.c -= 1;
      } else if (dp[(acc.r - 1) * width + acc.c]! > dp[acc.r * width + (acc.c - 1)]!) {
        acc.rev.push({ tag: "-", line: oldLine });
        acc.r -= 1;
      } else {
        acc.rev.push({ tag: "+", line: newLine });
        acc.c -= 1;
      }
      return acc;
    },
    { r: n, c: m, rev: [] },
  );
  const tailOld = oldLines.slice(0, state.r).map((line) => ({ tag: "-" as const, line }));
  const tailNew = newLines.slice(0, state.c).map((line) => ({ tag: "+" as const, line }));
  return [...tailOld, ...tailNew, ...state.rev.slice().reverse()];
}

function lineWithPrefix(tag: string, line: string): string {
  return tag + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
}

export function buildTreeToDiskDiff(
  items: ReadonlyArray<{ path: string; before: Buffer | null; after: Buffer | null }>,
  opts?: { maxPatchChars?: number },
): {
  files: DiffFile[];
  patch: string;
  cut: boolean;
  totalFiles: number;
  totalAdded: number;
  totalDeleted: number;
} {
  const maxChars = opts?.maxPatchChars ?? DEFAULT_TREE_PATCH_MAX_CHARS;
  const changed = items
    .slice()
    .filter((item) => {
      if (item.before === null && item.after === null) return false;
      if (item.before !== null && item.after !== null && item.before.equals(item.after))
        return false;
      return true;
    })
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));

  const files: DiffFile[] = [];
  const segments: string[] = [];
  for (const item of changed) {
    const before = item.before;
    const after = item.after;
    const status = before === null ? "A" : after === null ? "D" : "M";
    const binary = (before !== null && before.includes(0)) || (after !== null && after.includes(0));
    if (binary) {
      files.push({ path: item.path, status, binary: true, added: 0, deleted: 0 });
      segments.push("Binary files " + item.path + " differ\n");
      continue;
    }
    const oldLines = before === null ? [] : splitLinesKeepEnd(before.toString("utf8"));
    const newLines = after === null ? [] : splitLinesKeepEnd(after.toString("utf8"));
    const ops = computeLineOps(oldLines, newLines);
    let added = 0;
    let deleted = 0;
    for (const op of ops) {
      if (op.tag === "+") added++;
      else if (op.tag === "-") deleted++;
    }
    files.push({ path: item.path, status, binary: false, added, deleted });

    const headOld = before === null ? "--- /dev/null" : "--- a/" + item.path;
    const headNew = after === null ? "+++ /dev/null" : "+++ b/" + item.path;
    type Hunk = {
      startOld: number;
      startNew: number;
      oldCount: number;
      newCount: number;
      lines: string[];
    };
    const hunks: Hunk[] = [];
    let current: Hunk | null = null;
    let oldCursor = 0;
    let newCursor = 0;
    for (const op of ops) {
      if (op.tag === " ") {
        current = null;
        oldCursor += 1;
        newCursor += 1;
        continue;
      }
      if (current === null) {
        current = { startOld: oldCursor, startNew: newCursor, oldCount: 0, newCount: 0, lines: [] };
        hunks.push(current);
      }
      current.lines.push(lineWithPrefix(op.tag, op.line));
      if (op.tag === "-") {
        current.oldCount += 1;
        oldCursor += 1;
      } else {
        current.newCount += 1;
        newCursor += 1;
      }
    }
    const body = hunks
      .map((h) => {
        const hOldStart = h.oldCount === 0 ? h.startOld : h.startOld + 1;
        const hNewStart = h.newCount === 0 ? h.startNew : h.startNew + 1;
        return (
          "@@ -" +
          hOldStart +
          "," +
          h.oldCount +
          " +" +
          hNewStart +
          "," +
          h.newCount +
          " @@\n" +
          h.lines.join("")
        );
      })
      .join("");
    segments.push(headOld + "\n" + headNew + "\n" + body);
  }

  const fullPatch = segments.join("");
  const codePoints = Array.from(fullPatch);
  const cut = codePoints.length > maxChars;
  const patch = cut ? codePoints.slice(0, maxChars).join("") : fullPatch;
  let totalAdded = 0;
  let totalDeleted = 0;
  for (const f of files) {
    totalAdded += f.added;
    totalDeleted += f.deleted;
  }
  return {
    files,
    patch,
    cut,
    totalFiles: files.length,
    totalAdded,
    totalDeleted,
  };
}
