import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";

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
  isValidSnapshotEntry,
  parseLeftOut,
  parseLsTreeZ,
  parseNameStatusZ,
  parseSnapshotIndex,
  retainSnapshotEntries,
  shadowStorePath,
  shouldOmitDiffFile,
  type OwnedFileState,
  type SnapshotEntry,
  type UndoPreconditions,
} from "../src/core/freehand-snapshot.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

function entry(commit: string, time: number, extra: Record<string, unknown> = {}): SnapshotEntry {
  return { commit, time, ...extra } as SnapshotEntry;
}

test("isHexSha1 只收 40 位十六进制字符串并拒绝非字符串对象包装", () => {
  assert.equal(isHexSha1(A), true);
  assert.equal(isHexSha1("A".repeat(40)), true);
  assert.equal(isHexSha1("a".repeat(39)), false);
  assert.equal(isHexSha1("a".repeat(41)), false);
  assert.equal(isHexSha1("g".repeat(40)), false);
  assert.equal(isHexSha1(123), false);
  assert.equal(isHexSha1(null), false);
  assert.equal(isHexSha1(undefined), false);
  assert.equal(isHexSha1(new String(A)), false);
  assert.equal(isHexSha1([A]), false);
});

test("isSafeRelativePath 拒绝空串、绝对路径、反斜杠、NUL、空段与点段并放行单字符", () => {
  assert.equal(isSafeRelativePath(""), false);
  assert.equal(isSafeRelativePath("a"), true);
  assert.equal(isSafeRelativePath("dir/sub file.txt"), true);
  assert.equal(isSafeRelativePath("/abs/path"), false);
  assert.equal(isSafeRelativePath("a\\b"), false);
  assert.equal(isSafeRelativePath("a\0b"), false);
  assert.equal(isSafeRelativePath("a//b"), false);
  assert.equal(isSafeRelativePath("a/"), false);
  assert.equal(isSafeRelativePath("../x"), false);
  assert.equal(isSafeRelativePath("a/../b"), false);
  assert.equal(isSafeRelativePath("./x"), false);
  assert.equal(isSafeRelativePath("a/./b"), false);
});

test("isValidSnapshotEntry 覆盖对象形态、commit、time 与全部可选字段的非法类型和 NaN", () => {
  const good = { commit: A, time: 10, end: B, end_time: 11, label: "l", owner: "o", bytes: 5 };
  assert.equal(isValidSnapshotEntry(good), true);
  assert.equal(isValidSnapshotEntry({ commit: A, time: 10 }), true);
  assert.equal(isValidSnapshotEntry(null), false);
  assert.equal(isValidSnapshotEntry(undefined), false);
  assert.equal(isValidSnapshotEntry(42), false);
  assert.equal(isValidSnapshotEntry("str"), false);
  assert.equal(isValidSnapshotEntry([good]), false);
  assert.equal(isValidSnapshotEntry({ ...good, commit: "bad" }), false);
  assert.equal(isValidSnapshotEntry({ ...good, commit: undefined }), false);
  assert.equal(isValidSnapshotEntry({ ...good, time: "10" }), false);
  assert.equal(isValidSnapshotEntry({ ...good, time: Number.NaN }), false);
  assert.equal(isValidSnapshotEntry({ ...good, time: Number.POSITIVE_INFINITY }), false);
  assert.equal(isValidSnapshotEntry({ ...good, end: 123 }), false);
  assert.equal(isValidSnapshotEntry({ ...good, end: null }), false);
  assert.equal(isValidSnapshotEntry({ ...good, end: "not-hex-but-string" }), true);
  assert.equal(isValidSnapshotEntry({ ...good, end_time: "11" }), false);
  assert.equal(isValidSnapshotEntry({ ...good, end_time: Number.NaN }), false);
  assert.equal(isValidSnapshotEntry({ ...good, end_time: undefined }), true);
  assert.equal(isValidSnapshotEntry({ ...good, label: 1 }), false);
  assert.equal(isValidSnapshotEntry({ ...good, owner: {} }), false);
  assert.equal(isValidSnapshotEntry({ ...good, bytes: "5" }), false);
  assert.equal(isValidSnapshotEntry({ ...good, bytes: Number.NaN }), false);
});

test("索引解析：文件不存在返回 no-checkpoint", () => {
  assert.deepEqual(parseSnapshotIndex({ exists: false, text: null }, 100), {
    status: "no-checkpoint",
  });
  assert.deepEqual(parseSnapshotIndex({ exists: false, text: "[]" }, 100), {
    status: "no-checkpoint",
  });
});

test("索引解析：非数组与坏 JSON 返回 invalid-index", () => {
  assert.deepEqual(parseSnapshotIndex({ exists: true, text: null }, 100), {
    status: "invalid-index",
    detail: "missing-text",
  });
  for (const text of ["{}", "{bad json", "null", "42", '"str"']) {
    const r = parseSnapshotIndex({ exists: true, text }, 100);
    assert.equal(r.status, "invalid-index", text);
  }
});

test("索引解析：坏元素返回 invalid-index", () => {
  const badInputs = [
    JSON.stringify([{ commit: "bad", time: 1 }]),
    JSON.stringify([{ commit: A, time: "x" }]),
    JSON.stringify([{ commit: A, time: 1, end: 99 }]),
    JSON.stringify([{ commit: A, time: 1, end_time: "x" }]),
    JSON.stringify([[]]),
    JSON.stringify([null]),
  ];
  for (const text of badInputs) {
    const r = parseSnapshotIndex({ exists: true, text }, 100);
    assert.equal(r.status, "invalid-index", text);
  }
});

test("索引解析：正常数组合法返回 rawText、entries 与 allEntries，保留规则内空数组也是 ok", () => {
  const raw = JSON.stringify([entry(A, 100, { end: B, end_time: 120 })]);
  const r = parseSnapshotIndex({ exists: true, text: raw }, 200);
  assert.equal(r.status, "ok");
  if (r.status === "ok") {
    assert.equal(r.rawText, raw);
    assert.equal(r.entries.length, 1);
    assert.equal(r.allEntries.length, 1);
    assert.equal(r.entries[0]?.end, B);
  }
  const empty = parseSnapshotIndex({ exists: true, text: "[]" }, 200);
  assert.equal(empty.status, "ok");
  if (empty.status === "ok") assert.deepEqual(empty.entries, []);
});

test("retainSnapshotEntries：30 天边界精确、time=0 不过期、0.5 超期过期、负值不升级", () => {
  const cutoffNow = 40 * 86400;
  const exactBoundary = cutoffNow - 30 * 86400;
  assert.equal(retainSnapshotEntries([entry(A, exactBoundary)], cutoffNow).length, 1);
  assert.equal(retainSnapshotEntries([entry(A, exactBoundary - 1)], cutoffNow).length, 0);
  assert.equal(retainSnapshotEntries([entry(A, 0)], cutoffNow).length, 1);
  assert.equal(retainSnapshotEntries([entry(A, 0.5)], cutoffNow).length, 0);
  assert.equal(retainSnapshotEntries([entry(A, -5)], cutoffNow).length, 1);
  assert.equal(retainSnapshotEntries([entry(A, 10, { end_time: 0 })], cutoffNow).length, 1);
  assert.deepEqual(retainSnapshotEntries([], cutoffNow), []);
});

test("retainSnapshotEntries：取各项 end_time 优先求最大最新时间，超 100 条截到最后 100", () => {
  const now = 40 * 86400;
  const recent = now - 86400;
  const old = now - 40 * 86400;
  const lastByEndTime = retainSnapshotEntries(
    [entry(A, old, { end_time: recent }), entry(B, recent, { end_time: old })],
    now,
  );
  assert.equal(lastByEndTime.length, 2);
  const expiredByLast = retainSnapshotEntries(
    [entry(A, old, { end_time: recent }), entry(B, recent, { end_time: old })],
    now,
  );
  assert.equal(expiredByLast.length, 2);
  const allOld = retainSnapshotEntries([entry(A, old), entry(B, old + 1)], now);
  assert.deepEqual(allOld, []);

  const many = Array.from({ length: 105 }, (_, i) => entry(A, recent + i, { label: String(i) }));
  const kept = retainSnapshotEntries(many, now);
  assert.equal(kept.length, 100);
  assert.equal(kept[0]?.label, "5");
  assert.equal(kept[99]?.label, "104");
});

test("索引过期时 status 仍为 ok 且 entries 为空、allEntries 保留完整数组", () => {
  const raw = JSON.stringify([entry(A, 1)]);
  const r = parseSnapshotIndex({ exists: true, text: raw }, 50 * 86400);
  assert.equal(r.status, "ok");
  if (r.status === "ok") {
    assert.deepEqual(r.entries, []);
    assert.equal(r.allEntries.length, 1);
  }
});

test("shadowStorePath：legacy 优先、标准 sha256 前 16 位与根目录 root 目录名", () => {
  const sessionDir = "/tmp/fh/sessions/s1";
  const freehandHome = "/tmp/fh";
  assert.equal(
    shadowStorePath({
      sessionDir,
      freehandHome,
      resolvedWorkdir: "/tmp/work/proj",
      hasLegacyStore: true,
    }),
    "/tmp/fh/sessions/s1/snapshots.git",
  );
  const resolved = "/tmp/work/proj";
  const expectedHash = createHash("sha256").update(resolved, "utf8").digest("hex").slice(0, 16);
  assert.equal(
    shadowStorePath({
      sessionDir,
      freehandHome,
      resolvedWorkdir: resolved,
      hasLegacyStore: false,
    }),
    `${freehandHome}/snapshots/proj-${expectedHash}`,
  );
  const rootHash = createHash("sha256").update("/", "utf8").digest("hex").slice(0, 16);
  assert.equal(
    shadowStorePath({
      sessionDir,
      freehandHome,
      resolvedWorkdir: "/",
      hasLegacyStore: false,
    }),
    `${freehandHome}/snapshots/root-${rootHash}`,
  );
});

test("parseLeftOut：多行末行、trim、无前缀空集、目录尾斜杠与坏 JSON/非字符串数组", () => {
  assert.deepEqual(parseLeftOut("subject\n\nbody"), {
    ok: true,
    present: false,
    leftOut: new Set(),
  });
  assert.deepEqual(parseLeftOut('left out: ["a"]\nnot last'), {
    ok: true,
    present: false,
    leftOut: new Set(),
  });
  assert.deepEqual(parseLeftOut('left out:["a"]'), {
    ok: true,
    present: false,
    leftOut: new Set(),
  });
  const good = parseLeftOut('subject line\n\nleft out: ["dir/", "secret.env", "dir/"]  \n ');
  assert.deepEqual(good, {
    ok: true,
    present: true,
    leftOut: new Set(["dir/", "secret.env"]),
  });
  assert.deepEqual(parseLeftOut("left out: []"), {
    ok: true,
    present: true,
    leftOut: new Set(),
  });
  for (const bad of [
    "left out: [unclosed",
    "left out: {}",
    "left out: 42",
    "left out: null",
    'left out: "ab"',
    'left out: ["ok", 7]',
    "left out: [null]",
  ]) {
    assert.deepEqual(parseLeftOut(bad), { ok: false, code: "invalid-left-out" }, bad);
  }
});

test("isLeftOutPath：精确匹配、父目录匹配、嵌套父目录与兄弟前缀隔离、不安全路径拒绝", () => {
  const set = new Set(["dir/", "deep/nested/", "exact.env"]);
  assert.equal(isLeftOutPath(set, "exact.env"), true);
  assert.equal(isLeftOutPath(set, "dir/a.txt"), true);
  assert.equal(isLeftOutPath(set, "dir/sub/b.txt"), true);
  assert.equal(isLeftOutPath(set, "deep/nested/c.txt"), true);
  assert.equal(isLeftOutPath(set, "deep/other/c.txt"), false);
  assert.equal(isLeftOutPath(set, "dir2/a.txt"), false);
  assert.equal(isLeftOutPath(set, "exact.env.bak"), false);
  assert.equal(isLeftOutPath(new Set(["../x"]), "../x"), false);
  assert.equal(isLeftOutPath(new Set(["a\0b"]), "a\0b"), false);
});

test("shouldOmitDiffFile 仅排除 A-before-left-out 与 D-end-left-out 组合", () => {
  assert.equal(shouldOmitDiffFile("A", true, false), true);
  assert.equal(shouldOmitDiffFile("A", false, false), false);
  assert.equal(shouldOmitDiffFile("A", true, true), true);
  assert.equal(shouldOmitDiffFile("A", false, true), false);
  assert.equal(shouldOmitDiffFile("D", false, true), true);
  assert.equal(shouldOmitDiffFile("D", true, false), false);
  assert.equal(shouldOmitDiffFile("D", false, false), false);
  assert.equal(shouldOmitDiffFile("D", true, true), true);
  assert.equal(shouldOmitDiffFile("M", true, true), false);
});

test("parseNameStatusZ 按 NUL 成对解析并截取状态首字母", () => {
  assert.deepEqual(parseNameStatusZ("M\0a.txt\0A\0dir/b.txt\0D\0c\0"), [
    { status: "M", path: "a.txt" },
    { status: "A", path: "dir/b.txt" },
    { status: "D", path: "c" },
  ]);
  assert.deepEqual(parseNameStatusZ(""), []);
  assert.deepEqual(parseNameStatusZ("T\0only-mode\0"), [{ status: "T", path: "only-mode" }]);
});

test("computeDiffFiles 解析 numstat 普通、二进制、路径含 tab、缺 numstat 与坏记录", () => {
  const nameStatus =
    "M\0f.txt\0A\0bin1.dat\0D\0bin2.dat\0A\0a\tb.txt\0M\0missing-stat\0A\0bad1\0A\0bad2\0";
  const numstat = [
    "12\t3\tf.txt\0",
    "-\t-\tbin1.dat\0",
    "7\t-\tbin2.dat\0",
    "1\t2\ta\tb.txt\0",
    "malformed-no-tab\0",
    "4\t-no-second-tab\0",
    "",
  ].join("");
  const files = computeDiffFiles(nameStatus, numstat, () => false);
  assert.deepEqual(files, [
    { path: "f.txt", status: "M", binary: false, added: 12, deleted: 3 },
    { path: "bin1.dat", status: "A", binary: true, added: 0, deleted: 0 },
    { path: "bin2.dat", status: "D", binary: true, added: 0, deleted: 0 },
    { path: "a\tb.txt", status: "A", binary: false, added: 1, deleted: 2 },
    { path: "missing-stat", status: "M", binary: false, added: 0, deleted: 0 },
    { path: "bad1", status: "A", binary: false, added: 0, deleted: 0 },
    { path: "bad2", status: "A", binary: false, added: 0, deleted: 0 },
  ]);
  const leftDash = computeDiffFiles("A\0x\0", " -\t5\tx\0".trimStart(), () => false);
  assert.deepEqual(leftDash, [{ path: "x", status: "A", binary: true, added: 0, deleted: 0 }]);
  const omitted = computeDiffFiles(
    "A\0skip.txt\0M\0keep.txt\0",
    "1\t0\tskip.txt\0" + "2\t3\tkeep.txt\0",
    (status, p) => status === "A" && p === "skip.txt",
  );
  assert.deepEqual(omitted, [
    { path: "keep.txt", status: "M", binary: false, added: 2, deleted: 3 },
  ]);
});

test("computeUndoOwned 保留 M/A/D/T、剔除其它状态并跳过回合前已 left-out 的 A", () => {
  const input = [
    "M\0m.txt\0",
    "A\0a-kept.txt\0",
    "A\0a-skip.txt\0",
    "D\0d.txt\0",
    "T\0t.txt\0",
    "R\0r.txt\0",
    "C\0c.txt\0",
    "U\0u.txt\0",
  ].join("");
  const out = computeUndoOwned(input, (p) => p === "a-skip.txt" || p === "m.txt");
  assert.deepEqual(out, [
    { path: "m.txt", status: "M" },
    { path: "a-kept.txt", status: "A" },
    { path: "d.txt", status: "D" },
    { path: "t.txt", status: "T" },
  ]);
});

test("parseLsTreeZ 解析 mode/type/oid/path 并跳过畸形或空 path 记录", () => {
  const oid1 = A;
  const oid2 = B;
  const text =
    `100644 blob ${oid1}\tplain.txt\0` +
    `100755 blob ${oid2}\tsub/dir with space/run.sh\0` +
    "bad-no-space\0" +
    "100644 no-second-space\0" +
    `100644 blob ${oid1} no-tab-here\0` +
    `100644 blob ${oid1}\t\0` +
    "";
  const map = parseLsTreeZ(text);
  assert.equal(map.size, 2);
  assert.deepEqual(map.get("plain.txt"), { mode: "100644", type: "blob", oid: oid1 });
  assert.deepEqual(map.get("sub/dir with space/run.sh"), {
    mode: "100755",
    type: "blob",
    oid: oid2,
  });
});

function owned(
  path: string,
  beforeOid: string | null,
  afterOid: string | null,
  beforeMode: string | null = "100644",
): OwnedFileState {
  return { path, beforeOid, afterOid, beforeMode };
}

test("evaluateWholeFileUndo 全匹配时正确区分 delete/write、默认 mode 与空计划", () => {
  assert.deepEqual(evaluateWholeFileUndo([], []), { ok: true, ops: [] });
  const result = evaluateWholeFileUndo(
    [
      owned("new.txt", null, "after1", null),
      owned("mod.txt", "before1", "after2", "100755"),
      owned("del.txt", "before2", null, null),
      owned("default-mode.txt", "before3", "after3", null),
    ],
    [
      { path: "new.txt", kind: "file", oid: "after1" },
      { path: "mod.txt", kind: "file", oid: "after2" },
      { path: "del.txt", kind: "missing", oid: null },
      { path: "default-mode.txt", kind: "file", oid: "after3" },
    ],
  );
  assert.deepEqual(result, {
    ok: true,
    ops: [
      { kind: "delete", path: "new.txt" },
      { kind: "write", path: "mod.txt", sourceOid: "before1", mode: "100755" },
      { kind: "write", path: "del.txt", sourceOid: "before2", mode: "100644" },
      { kind: "write", path: "default-mode.txt", sourceOid: "before3", mode: "100644" },
    ],
  });
  assert.deepEqual(evaluateWholeFileUndo([owned("absent-missing.txt", "b-oid", null, null)], []), {
    ok: true,
    ops: [{ kind: "write", path: "absent-missing.txt", sourceOid: "b-oid", mode: "100644" }],
  });
});

test("evaluateWholeFileUndo 冲突矩阵：内容漂移、dir/symlink/other、missing、回合删除后重现", () => {
  for (const kind of ["dir", "symlink", "other"] as const) {
    const r = evaluateWholeFileUndo(
      [owned("x.txt", "b", "a", null)],
      [{ path: "x.txt", kind, oid: null }],
    );
    assert.equal(r.ok, false, kind);
    if (!r.ok && r.code === "conflict") {
      assert.equal(r.conflicts.length, 1);
      assert.equal(r.conflicts[0]?.path, "x.txt");
      assert.ok(typeof r.conflicts[0]?.reason === "string" && r.conflicts[0].reason.length > 0);
    } else assert.fail("expected conflict");
  }
  for (const current of [
    undefined,
    { path: "x.txt", kind: "missing" as const, oid: null },
    { path: "x.txt", kind: "file" as const, oid: "different" },
  ]) {
    const r = evaluateWholeFileUndo(
      [owned("x.txt", "b", "a", null)],
      current === undefined ? [] : [current],
    );
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "conflict");
  }
  const deletedButPresent = evaluateWholeFileUndo(
    [owned("gone.txt", "b", null, null)],
    [{ path: "gone.txt", kind: "file", oid: "b" }],
  );
  assert.equal(deletedButPresent.ok, false);
  if (!deletedButPresent.ok) assert.equal(deletedButPresent.code, "conflict");
});

test("evaluateWholeFileUndo 单文件冲突返回不含 ops 且一次收齐全部冲突、unsafe-path 优先", () => {
  const oneConflict = evaluateWholeFileUndo(
    [
      owned("ok.txt", "b0", "a0", null),
      owned("bad.txt", "b1", "a1", null),
      owned("also-bad.txt", null, "a2", null),
    ],
    [
      { path: "ok.txt", kind: "file", oid: "a0" },
      { path: "bad.txt", kind: "file", oid: "user-edit" },
      { path: "also-bad.txt", kind: "dir", oid: null },
    ],
  );
  assert.equal(oneConflict.ok, false);
  if (!oneConflict.ok && oneConflict.code === "conflict") {
    assert.equal(oneConflict.conflicts.length, 2);
    assert.deepEqual(
      oneConflict.conflicts.map((c) => c.path),
      ["bad.txt", "also-bad.txt"],
    );
    assert.equal("ops" in oneConflict, false);
  } else assert.fail("expected multi conflict");

  const unsafe = evaluateWholeFileUndo(
    [owned("ok.txt", "b", "a", null), owned("../escape.txt", "b2", "a2", null)],
    [{ path: "ok.txt", kind: "file", oid: "WRONG" }],
  );
  assert.deepEqual(unsafe, { ok: false, code: "unsafe-path" });
  for (const bad of ["/abs", "a//b", "a\\b", "a\0b"]) {
    assert.deepEqual(evaluateWholeFileUndo([owned(bad, null, "a", null)], []), {
      ok: false,
      code: "unsafe-path",
    });
  }
});

function basePreconditions(): UndoPreconditions {
  return {
    indexRawMatches: true,
    entriesCount: 3,
    expectedEntryCount: 3,
    lastCommit: A,
    lastEnd: B,
    expectedCommit: A,
    expectedEnd: B,
    alreadyUndone: false,
    sessionHasActiveTask: false,
    overlapWithOtherSession: false,
    disabledPathReason: null,
    hasRecordedEnd: true,
  };
}

test("checkUndoPreconditions 基线通过，每个原因码用只改一个字段的基线独立触发", () => {
  assert.deepEqual(checkUndoPreconditions(basePreconditions()), { ok: true });
  const cases: Array<[Partial<UndoPreconditions>, string]> = [
    [{ alreadyUndone: true }, "already-undone"],
    [{ sessionHasActiveTask: true }, "session-busy"],
    [{ disabledPathReason: "disabled" }, "disabled-path"],
    [{ overlapWithOtherSession: true }, "overlap"],
    [{ indexRawMatches: false }, "index-changed"],
    [{ expectedEntryCount: 2 }, "checkpoint-mismatch"],
    [{ lastCommit: C }, "checkpoint-mismatch"],
    [{ hasRecordedEnd: false }, "checkpoint-incomplete"],
    [{ lastEnd: B, expectedEnd: C }, "checkpoint-mismatch"],
  ];
  for (const [patch, code] of cases) {
    assert.deepEqual(checkUndoPreconditions({ ...basePreconditions(), ...patch }), {
      ok: false,
      code,
    });
  }
  // lastEnd 非 40 hex 且 expectedEnd 同值（排除 lastEnd !== expectedEnd 干扰）仍判 checkpoint-incomplete
  assert.deepEqual(
    checkUndoPreconditions({
      ...basePreconditions(),
      lastEnd: "short",
      expectedEnd: "short",
    }),
    { ok: false, code: "checkpoint-incomplete" },
  );
});

test("checkUndoPreconditions 优先级固定且 checkpoint-mismatch 各子条件独立可杀", () => {
  assert.deepEqual(
    checkUndoPreconditions({
      ...basePreconditions(),
      alreadyUndone: true,
      sessionHasActiveTask: true,
      indexRawMatches: false,
    }),
    { ok: false, code: "already-undone" },
  );
  assert.deepEqual(
    checkUndoPreconditions({
      ...basePreconditions(),
      disabledPathReason: "x",
      overlapWithOtherSession: true,
    }),
    { ok: false, code: "disabled-path" },
  );
  assert.deepEqual(
    checkUndoPreconditions({
      ...basePreconditions(),
      hasRecordedEnd: false,
      lastEnd: "bad",
      expectedEnd: "bad",
    }),
    { ok: false, code: "checkpoint-incomplete" },
  );
  assert.deepEqual(
    checkUndoPreconditions({
      ...basePreconditions(),
      lastEnd: "bad",
      expectedEnd: B,
    }),
    { ok: false, code: "checkpoint-incomplete" },
  );
});

test("gitBlobSha1 与真实 git hash-object --stdin 交叉一致", () => {
  const samples: Uint8Array[] = [
    new TextEncoder().encode(""),
    new TextEncoder().encode("hello world\n"),
    Uint8Array.from([0, 255, 1, 10, 13, 0, 128, 7, 0, 254]),
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  for (const data of samples) {
    const out = execFileSync("git", ["hash-object", "--stdin"], {
      input: data,
      encoding: "utf8",
      env,
    }).trim();
    assert.equal(gitBlobSha1(data), out);
  }
  assert.equal(gitBlobSha1(new Uint8Array(0)), gitBlobSha1(new TextEncoder().encode("")));
});

test("isSessionOverlap 端点相等不重叠、Infinity 缺省与 0 值、owner/commit 豁免", () => {
  const turn = {
    firstTime: 100,
    lastEndTime: 200,
    selfSessionId: "self",
    commitIds: new Set(["shared-commit"]),
  };
  assert.equal(isSessionOverlap(turn, [entry(C, 120, { end_time: 150 })]), true);
  assert.equal(isSessionOverlap(turn, [entry(C, 199.5, { end_time: 200 })]), true);
  assert.equal(isSessionOverlap(turn, [entry(C, 200, { end_time: 300 })]), false);
  assert.equal(isSessionOverlap(turn, [entry(C, 150, { end_time: 100 })]), false);
  assert.equal(isSessionOverlap(turn, [entry(C, 150, { end_time: 100.01 })]), true);
  assert.equal(isSessionOverlap(turn, [entry(C, 150, {})]), true);
  assert.equal(isSessionOverlap(turn, [entry(C, 50, { end_time: 0 })]), false);
  assert.equal(isSessionOverlap(turn, [entry(C, 150, { owner: "self" })]), false);
  assert.equal(isSessionOverlap(turn, [entry("shared-commit", 150)]), false);
  assert.equal(isSessionOverlap(turn, [entry(C, 150, { owner: "other" })]), true);
  assert.equal(isSessionOverlap(turn, []), false);
});

test("isUndoDisabledPath 对 HOME、freehandHome、文件系统根禁用并放行普通子目录", () => {
  const home = "/home/test";
  const fh = "/tmp/custom-freehand";
  const rHome = isUndoDisabledPath(home, home, fh);
  assert.equal(typeof rHome, "string");
  assert.ok(rHome !== null && rHome.length > 0);
  const rFh = isUndoDisabledPath(fh, home, fh);
  assert.ok(rFh !== null && rFh.length > 0);
  const rRoot = isUndoDisabledPath("/", home, fh);
  assert.ok(rRoot !== null && rRoot.length > 0);
  assert.equal(isUndoDisabledPath("/home/test/project", home, fh), null);
  assert.equal(isUndoDisabledPath("/tmp/custom-freehand/sub", home, fh), null);
});

test("retainSnapshotEntries 显式 end_time=0 优先于非零 time 而不退回 time", () => {
  const now = 40 * 86400;
  // time 很新但 end_time=0：lastTime 仍为 0（不触发过期），若错误退回 time 也不会过期但 lastTime 语义不同；
  // 再用 end_time 为 31 天前、time 为现在：必须按 end_time 判过期。
  assert.equal(
    retainSnapshotEntries([entry(A, now, { end_time: now - 31 * 86400 })], now).length,
    0,
  );
  assert.equal(
    retainSnapshotEntries([entry(A, now - 31 * 86400, { end_time: now })], now).length,
    1,
  );
  assert.equal(retainSnapshotEntries([entry(A, 0, { end_time: 0 })], now).length, 1);
});

test("parseLeftOut 兼容 CRLF 末行与正文里同名前缀只在末行生效", () => {
  const r = parseLeftOut('left out: ["not-last"]\r\nbody\r\nleft out: ["dir/", "x"]\r\n');
  assert.deepEqual(r, { ok: true, present: true, leftOut: new Set(["dir/", "x"]) });
});

test("checkUndoPreconditions 相邻优先级链逐对验证返回顺序不被交换", () => {
  const ordered: Array<
    [keyof UndoPreconditions, UndoPreconditions[keyof UndoPreconditions], string]
  > = [
    ["alreadyUndone", true, "already-undone"],
    ["sessionHasActiveTask", true, "session-busy"],
    ["disabledPathReason", "d", "disabled-path"],
    ["overlapWithOtherSession", true, "overlap"],
    ["indexRawMatches", false, "index-changed"],
    ["expectedEntryCount", 99, "checkpoint-mismatch"],
    ["hasRecordedEnd", false, "checkpoint-incomplete"],
  ];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      const a = ordered[i]!;
      const b = ordered[j]!;
      const input = { ...basePreconditions(), [a[0]]: a[1], [b[0]]: b[1] };
      assert.deepEqual(checkUndoPreconditions(input), { ok: false, code: a[2] });
    }
  }
});

test("evaluateWholeFileUndo 忽略未列入 owned 的额外磁盘文件", () => {
  const r = evaluateWholeFileUndo(
    [owned("a.txt", "b", "c", "100644")],
    [
      { path: "a.txt", kind: "file", oid: "c" },
      { path: "untracked-extra.txt", kind: "file", oid: "u" },
      { path: "weird-dir", kind: "dir", oid: null },
    ],
  );
  assert.deepEqual(r, {
    ok: true,
    ops: [{ kind: "write", path: "a.txt", sourceOid: "b", mode: "100644" }],
  });
});

test("computeDiffFiles 多位数字 numstat 统计与 omitted 回调收到的状态首字母精确", () => {
  const seen: Array<[string, string]> = [];
  const files = computeDiffFiles(
    "M\0p.txt\0D\0q.txt\0",
    "123\t456\tp.txt\0" + "7\t89\tq.txt\0",
    (status, p) => {
      seen.push([status, p]);
      return status === "D";
    },
  );
  assert.deepEqual(seen, [
    ["M", "p.txt"],
    ["D", "q.txt"],
  ]);
  assert.deepEqual(files, [
    { path: "p.txt", status: "M", binary: false, added: 123, deleted: 456 },
  ]);
});

test("buildTreeToDiskDiff 新增/删除/修改/相等跳过/双 null 跳过与排序、统一 hunk 与计数", () => {
  const res = buildTreeToDiskDiff([
    { path: "z-del.txt", before: Buffer.from("one\ntwo\n"), after: null },
    { path: "a-new.txt", before: null, after: Buffer.from("n1\nn2\nn3\n") },
    {
      path: "m-mod.txt",
      before: Buffer.from("same\nold\ntail\n"),
      after: Buffer.from("same\nnew\ntail\n"),
    },
    { path: "same.txt", before: Buffer.from("identical\n"), after: Buffer.from("identical\n") },
    { path: "both-null.txt", before: null, after: null },
  ]);
  assert.deepEqual(res.files, [
    { path: "a-new.txt", status: "A", binary: false, added: 3, deleted: 0 },
    { path: "m-mod.txt", status: "M", binary: false, added: 1, deleted: 1 },
    { path: "z-del.txt", status: "D", binary: false, added: 0, deleted: 2 },
  ]);
  assert.equal(res.totalFiles, 3);
  assert.equal(res.totalAdded, 4);
  assert.equal(res.totalDeleted, 3);
  assert.equal(res.cut, false);
  assert.ok(res.patch.includes("--- /dev/null\n+++ b/a-new.txt\n@@ -0,0 +1,3 @@\n+n1\n+n2\n+n3\n"));
  assert.ok(res.patch.includes("--- a/m-mod.txt\n+++ b/m-mod.txt\n@@ -2,1 +2,1 @@\n-old\n+new\n"));
  assert.ok(res.patch.includes("--- a/z-del.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two\n"));
  assert.ok(!res.patch.includes("same.txt") && !res.patch.includes("both-null.txt"));

  const reversed = buildTreeToDiskDiff([
    { path: "z-del.txt", before: Buffer.from("one\ntwo\n"), after: null },
    {
      path: "m-mod.txt",
      before: Buffer.from("same\nold\ntail\n"),
      after: Buffer.from("same\nnew\ntail\n"),
    },
    { path: "a-new.txt", before: null, after: Buffer.from("n1\nn2\nn3\n") },
  ]);
  assert.deepEqual(reversed, res);
});

test("buildTreeToDiskDiff 多 hunk 偏移行号精确、无尾换行处理与二进制 NUL 处理", () => {
  const before = Buffer.from("l1\nl2\nl3\nl4\nl5\nl6\n");
  const after = Buffer.from("l1\nX2\nl3\nl4\nX5\nl6\n");
  const multi = buildTreeToDiskDiff([{ path: "multi.txt", before, after }]);
  assert.equal(multi.files[0]?.added, 2);
  assert.equal(multi.files[0]?.deleted, 2);
  assert.ok(multi.patch.includes("@@ -2,1 +2,1 @@\n-l2\n+X2\n"), multi.patch);
  assert.ok(multi.patch.includes("@@ -5,1 +5,1 @@\n-l5\n+X5\n"), multi.patch);

  const noNl = buildTreeToDiskDiff([
    { path: "nl.txt", before: Buffer.from("abc"), after: Buffer.from("abd") },
  ]);
  assert.equal(noNl.files[0]?.added, 1);
  assert.equal(noNl.files[0]?.deleted, 1);
  assert.ok(
    noNl.patch.includes("-abc\n\\ No newline at end of file\n+abd\n\\ No newline at end of file\n"),
    JSON.stringify(noNl.patch),
  );

  const bin1 = buildTreeToDiskDiff([
    { path: "bin.dat", before: Buffer.from([0, 1, 2]), after: Buffer.from([3, 4]) },
  ]);
  assert.deepEqual(bin1.files, [
    { path: "bin.dat", status: "M", binary: true, added: 0, deleted: 0 },
  ]);
  assert.ok(bin1.patch.includes("Binary files bin.dat differ\n"));
  assert.ok(!bin1.patch.includes("@@"));

  const binNew = buildTreeToDiskDiff([
    { path: "b2.dat", before: null, after: Buffer.from([65, 0]) },
  ]);
  assert.equal(binNew.files[0]?.binary, true);
  const binDel = buildTreeToDiskDiff([{ path: "b3.dat", before: Buffer.from([0]), after: null }]);
  assert.equal(binDel.files[0]?.binary, true);
  assert.equal(binDel.files[0]?.status, "D");
});

test("buildTreeToDiskDiff 大输入退化整文件替换两侧阈值边界与 maxPatchChars 码点截断", () => {
  const bigOld = "x\n".repeat(2001);
  const bigNew = "y\n".repeat(2001);
  const bigRes = buildTreeToDiskDiff([
    { path: "big.txt", before: Buffer.from(bigOld), after: Buffer.from(bigNew) },
  ]);
  assert.equal(bigRes.files[0]?.added, 2001);
  assert.equal(bigRes.files[0]?.deleted, 2001);
  assert.ok(bigRes.patch.includes("@@ -1,2001 +1,2001 @@\n"));

  const smallOld = "x\n".repeat(1999);
  const smallNew = "y\n".repeat(1999);
  const smallRes = buildTreeToDiskDiff([
    { path: "small.txt", before: Buffer.from(smallOld), after: Buffer.from(smallNew) },
  ]);
  assert.equal(smallRes.files[0]?.added, 1999);
  assert.equal(smallRes.files[0]?.deleted, 1999);
  assert.ok(smallRes.patch.includes("@@ -1,1999 +1,1999 @@\n"));

  const ins = buildTreeToDiskDiff([
    { path: "ins.txt", before: Buffer.from("a\nb\n"), after: Buffer.from("a\nINS\nb\n") },
  ]);
  assert.equal(ins.files[0]?.added, 1);
  assert.equal(ins.files[0]?.deleted, 0);
  assert.ok(ins.patch.includes("@@ -1,0 +2,1 @@\n+INS\n"), ins.patch);

  const emojiItem = [{ path: "e.txt", before: null, after: Buffer.from("😀中文\n") }];
  const fullEmoji = buildTreeToDiskDiff(emojiItem);
  const totalCp = Array.from(fullEmoji.patch).length;
  const exact = buildTreeToDiskDiff(emojiItem, { maxPatchChars: totalCp });
  assert.equal(exact.cut, false);
  assert.equal(exact.patch, fullEmoji.patch);

  const minusOne = buildTreeToDiskDiff(emojiItem, { maxPatchChars: totalCp - 1 });
  assert.equal(minusOne.cut, true);
  assert.equal(Array.from(minusOne.patch).length, totalCp - 1);
  assert.equal(Buffer.from(minusOne.patch, "utf8").toString("utf8"), minusOne.patch);
  assert.ok(!minusOne.patch.includes("\uFFFD"));

  const largeText = buildTreeToDiskDiff([
    { path: "big-default.txt", before: null, after: Buffer.from("l\n".repeat(40000)) },
  ]);
  assert.equal(largeText.cut, false);
});

test("buildTreeToDiskDiff LCS 单元阈值恰等 4M 走 DP 而乘积超阈值退化为整文件替换", () => {
  const exactRes = buildTreeToDiskDiff([
    {
      path: "eq.txt",
      before: Buffer.from("x\n".repeat(2000)),
      after: Buffer.from("y\n" + "x\n".repeat(1999)),
    },
  ]);
  assert.deepEqual(exactRes, {
    files: [{ path: "eq.txt", status: "M", binary: false, added: 1, deleted: 1 }],
    patch: "--- a/eq.txt\n+++ b/eq.txt\n@@ -1,1 +1,1 @@\n-x\n+y\n",
    cut: false,
    totalFiles: 1,
    totalAdded: 1,
    totalDeleted: 1,
  });

  const overRes = buildTreeToDiskDiff([
    {
      path: "deg.txt",
      before: Buffer.from("x\n".repeat(2000)),
      after: Buffer.from("y\n" + "x\n".repeat(2000)),
    },
  ]);
  assert.deepEqual(overRes, {
    files: [{ path: "deg.txt", status: "M", binary: false, added: 2001, deleted: 2000 }],
    patch:
      "--- a/deg.txt\n+++ b/deg.txt\n@@ -1,2000 +1,2001 @@\n" +
      "-x\n".repeat(2000) +
      "+y\n" +
      "+x\n".repeat(2000),
    cut: false,
    totalFiles: 1,
    totalAdded: 2001,
    totalDeleted: 2000,
  });
});

test("buildTreeToDiskDiff 非对称交错序列与 DP 平局回溯的完整 patch 精确", () => {
  const asym1 = buildTreeToDiskDiff([
    {
      path: "asym1.txt",
      before: Buffer.from("a\nb\nc\nd\n"),
      after: Buffer.from("x\nb\nc\ny\nd\n"),
    },
  ]);
  assert.deepEqual(asym1, {
    files: [{ path: "asym1.txt", status: "M", binary: false, added: 2, deleted: 1 }],
    patch: "--- a/asym1.txt\n+++ b/asym1.txt\n@@ -1,1 +1,1 @@\n-a\n+x\n@@ -3,0 +4,1 @@\n+y\n",
    cut: false,
    totalFiles: 1,
    totalAdded: 2,
    totalDeleted: 1,
  });

  const asym2 = buildTreeToDiskDiff([
    {
      path: "asym2.txt",
      before: Buffer.from("x\nb\nc\ny\nd\n"),
      after: Buffer.from("a\nb\nc\nd\n"),
    },
  ]);
  assert.deepEqual(asym2, {
    files: [{ path: "asym2.txt", status: "M", binary: false, added: 1, deleted: 2 }],
    patch: "--- a/asym2.txt\n+++ b/asym2.txt\n@@ -1,1 +1,1 @@\n-x\n+a\n@@ -4,1 +3,0 @@\n-y\n",
    cut: false,
    totalFiles: 1,
    totalAdded: 1,
    totalDeleted: 2,
  });

  const tie4 = buildTreeToDiskDiff([
    { path: "tie.txt", before: Buffer.from("a\nb\nc\nd\n"), after: Buffer.from("b\na\nd\nc\n") },
  ]);
  assert.deepEqual(tie4, {
    files: [{ path: "tie.txt", status: "M", binary: false, added: 2, deleted: 2 }],
    patch:
      "--- a/tie.txt\n+++ b/tie.txt\n" +
      "@@ -1,1 +0,0 @@\n-a\n" +
      "@@ -3,1 +2,1 @@\n-c\n+a\n" +
      "@@ -4,0 +4,1 @@\n+c\n",
    cut: false,
    totalFiles: 1,
    totalAdded: 2,
    totalDeleted: 2,
  });

  const tie2 = buildTreeToDiskDiff([
    { path: "ab.txt", before: Buffer.from("a\nb\n"), after: Buffer.from("b\na\n") },
  ]);
  assert.deepEqual(tie2, {
    files: [{ path: "ab.txt", status: "M", binary: false, added: 1, deleted: 1 }],
    patch: "--- a/ab.txt\n+++ b/ab.txt\n@@ -1,1 +0,0 @@\n-a\n@@ -2,0 +2,1 @@\n+a\n",
    cut: false,
    totalFiles: 1,
    totalAdded: 1,
    totalDeleted: 1,
  });
});

test("buildTreeToDiskDiff 回溯尾段纯删除剩余行全部按序进入 patch 与计数", () => {
  const res = buildTreeToDiskDiff([
    {
      path: "taildel.txt",
      before: Buffer.from("a\nb\nt1\nt2\nt3\n"),
      after: Buffer.from("a\nb\n"),
    },
  ]);
  assert.deepEqual(res, {
    files: [{ path: "taildel.txt", status: "M", binary: false, added: 0, deleted: 3 }],
    patch: "--- a/taildel.txt\n+++ b/taildel.txt\n@@ -3,3 +2,0 @@\n-t1\n-t2\n-t3\n",
    cut: false,
    totalFiles: 1,
    totalAdded: 0,
    totalDeleted: 3,
  });
});

test("buildTreeToDiskDiff 相等行后多段 hunk 起点与纯新增纯删除块头精确", () => {
  const multi = buildTreeToDiskDiff([
    {
      path: "hunk.txt",
      before: Buffer.from("c1\nc2\nc3\nold1\nm1\nm2\nold2\nc4\n"),
      after: Buffer.from("c1\nc2\nc3\nnew1\nm1\nm2\nc4\n"),
    },
  ]);
  assert.deepEqual(multi, {
    files: [{ path: "hunk.txt", status: "M", binary: false, added: 1, deleted: 2 }],
    patch:
      "--- a/hunk.txt\n+++ b/hunk.txt\n" +
      "@@ -4,1 +4,1 @@\n-old1\n+new1\n" +
      "@@ -7,1 +6,0 @@\n-old2\n",
    cut: false,
    totalFiles: 1,
    totalAdded: 1,
    totalDeleted: 2,
  });

  const pureIns = buildTreeToDiskDiff([
    {
      path: "ins.txt",
      before: Buffer.from("k1\nk2\nk3\nk4\n"),
      after: Buffer.from("k1\nk2\nINS\nk3\nk4\n"),
    },
  ]);
  assert.deepEqual(pureIns, {
    files: [{ path: "ins.txt", status: "M", binary: false, added: 1, deleted: 0 }],
    patch: "--- a/ins.txt\n+++ b/ins.txt\n@@ -2,0 +3,1 @@\n+INS\n",
    cut: false,
    totalFiles: 1,
    totalAdded: 1,
    totalDeleted: 0,
  });
});

test("buildTreeToDiskDiff maxPatchChars 为 0 时非空变更 cut 且 patch 为空而空变更不 cut", () => {
  const cutRes = buildTreeToDiskDiff(
    [{ path: "z.txt", before: Buffer.from("a\n"), after: Buffer.from("b\n") }],
    { maxPatchChars: 0 },
  );
  assert.deepEqual(cutRes, {
    files: [{ path: "z.txt", status: "M", binary: false, added: 1, deleted: 1 }],
    patch: "",
    cut: true,
    totalFiles: 1,
    totalAdded: 1,
    totalDeleted: 1,
  });

  const emptyRes = buildTreeToDiskDiff([], { maxPatchChars: 0 });
  assert.deepEqual(emptyRes, {
    files: [],
    patch: "",
    cut: false,
    totalFiles: 0,
    totalAdded: 0,
    totalDeleted: 0,
  });
});

function replayTreePatchForTest(oldSeq: readonly string[], patch: string): string {
  if (patch === "") return oldSeq.join("");
  const out: string[] = [];
  let oi = 0;
  const parts = patch
    .split("\n")
    .filter((l) => l !== "" && !l.startsWith("---") && !l.startsWith("+++"));
  for (const part of parts) {
    if (part.startsWith("@@")) {
      const m = /^@@ -(\d+),(\d+) \+\d+,\d+ @@$/.exec(part);
      if (!m) return "<bad-hunk-header>";
      const target = Number(m[2]) === 0 ? Number(m[1]) : Number(m[1]) - 1;
      while (oi < target && oi < oldSeq.length) {
        out.push(oldSeq[oi]!);
        oi += 1;
      }
      continue;
    }
    if (part.startsWith("-")) {
      oi += 1;
    } else if (part.startsWith("+")) {
      out.push(`${part.slice(1)}\n`);
    } else {
      out.push(oldSeq[oi] ?? "<oob>");
      oi += 1;
    }
  }
  while (oi < oldSeq.length) {
    out.push(oldSeq[oi]!);
    oi += 1;
  }
  return out.join("");
}

test("buildTreeToDiskDiff 全枚举小序列 LCS 长度与补丁回放真值核对", () => {
  const seqs: string[][] = [[]];
  let layer: string[][] = [[]];
  for (let len = 1; len <= 5; len++) {
    const next: string[][] = [];
    for (const s of layer) {
      for (const tok of ["a\n", "b\n"]) next.push([...s, tok]);
    }
    seqs.push(...next);
    layer = next;
  }
  assert.equal(seqs.length, 63);

  const lcsLength = (a: readonly string[], b: readonly string[]): number => {
    const table: number[][] = Array.from({ length: a.length + 1 }, () =>
      Array.from({ length: b.length + 1 }, () => 0),
    );
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        table[i]![j] =
          a[i - 1] === b[j - 1]
            ? table[i - 1]![j - 1]! + 1
            : Math.max(table[i - 1]![j]!, table[i]![j - 1]!);
      }
    }
    return table[a.length]![b.length]!;
  };

  let checked = 0;
  for (const a of seqs) {
    for (const b of seqs) {
      const r = buildTreeToDiskDiff([
        { path: "e.txt", before: Buffer.from(a.join("")), after: Buffer.from(b.join("")) },
      ]);
      const common = lcsLength(a, b);
      const expectedDeleted = a.length - common;
      const expectedAdded = b.length - common;
      assert.equal(
        r.totalDeleted,
        expectedDeleted,
        `deleted mismatch a=${a.join("")} b=${b.join("")}`,
      );
      assert.equal(r.totalAdded, expectedAdded, `added mismatch a=${a.join("")} b=${b.join("")}`);
      assert.equal(replayTreePatchForTest(a, r.patch), b.join(""), `patch replay mismatch`);
      if (expectedDeleted === 0 && expectedAdded === 0) {
        assert.equal(r.files.length, 0);
      } else {
        assert.equal(r.files.length, 1);
        assert.equal(r.files[0]!.added, expectedAdded);
        assert.equal(r.files[0]!.deleted, expectedDeleted);
      }
      checked += 1;
    }
  }
  assert.equal(checked, 3969);
});

test("buildTreeToDiskDiff 非平局 LCS 对齐固定先删后加的精确 hunk", () => {
  const r = buildTreeToDiskDiff([
    { path: "pin.txt", before: Buffer.from("a\nb\n"), after: Buffer.from("a\na\n") },
  ]);
  assert.deepEqual(r, {
    files: [{ path: "pin.txt", status: "M", binary: false, added: 1, deleted: 1 }],
    patch: "--- a/pin.txt\n+++ b/pin.txt\n@@ -2,1 +2,1 @@\n-b\n+a\n",
    cut: false,
    totalFiles: 1,
    totalAdded: 1,
    totalDeleted: 1,
  });
});
