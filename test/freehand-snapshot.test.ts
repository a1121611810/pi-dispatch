import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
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
