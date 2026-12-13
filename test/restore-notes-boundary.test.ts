// #5 恢复边界：notes 结构闸的专属测试（独占文件，不碰任务 A 的 test/storage.test.ts）。
// 审阅方案：isRestorableRecord 验 dependsOn 也应验 notes——非法 notes 一旦进恢复路径，
// engine.#restore 在恢复 unknown dependsOn 时展开 [...(record.notes ?? [])] 会 TypeError，
// 且 this.#ready = this.#restore() 无 catch ⇒ 启动即残、不可自愈。
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Storage } from "../src/core/storage.ts";
import { isRestorableRecord } from "../src/core/storage/paths.ts";

/** 每个测试一个独立临时桶，不碰真账。 */
function freshStorage(): Storage {
  const root = mkdtempSync(join(tmpdir(), "restore-notes-"));
  const project = join(root, "proj");
  mkdirSync(join(project, ".git"), { recursive: true });
  return new Storage(join(root, "dispatch"), project);
}

function base(id: string) {
  return { id, status: "succeeded" as const, task: "t" };
}

// ── 结构闸：直接对 isRestorableRecord 断言接受/拒绝形状 ──────────────────

test("notes 边界：合法 notes 形状全收（缺省 / 空数组 / 全字符串数组）", () => {
  assert.equal(isRestorableRecord(base("n0")), true, "notes 缺省合法");
  assert.equal(isRestorableRecord({ ...base("n1"), notes: [] }), true, "空数组合法");
  assert.equal(
    isRestorableRecord({ ...base("n2"), notes: ["a", "", "中文", "no auditable surface"] }),
    true,
    "全字符串数组合法（含空串与固定 note）",
  );
});

test("notes 边界：非法 notes 形状全拒（与 dependsOn 同口径）", () => {
  for (const notes of [
    123,
    "a string",
    { 0: "a", length: 1 },
    [1],
    ["ok", 2],
    [null],
    [undefined],
    [true],
    [["nested"]],
  ]) {
    assert.equal(
      isRestorableRecord({ ...base("bad"), notes }),
      false,
      `notes = ${JSON.stringify(notes)} 必须拒`,
    );
  }
});

// ── 启动路径：非法 notes 的记录在恢复时被跳过，不让引擎拿到 ──────────────

test("恢复：notes 非数组的坏记录被跳过，好记录照常进账", () => {
  const storage = freshStorage();
  const dir = storage.recordPath("placeholder").replace(/placeholder\.json$/, "");
  mkdirSync(dir, { recursive: true });
  // notes 是数字（不是数组）：旧版引擎恢复 unknown dependsOn 时会展开它 ⇒ TypeError。
  writeFileSync(
    join(dir, "badnotes.json"),
    JSON.stringify({ ...base("badnotes"), notes: 123 }),
    "utf8",
  );
  writeFileSync(join(dir, "good.json"), JSON.stringify({ ...base("good") }), "utf8");

  const restored = storage.restoreRecords();
  assert.deepEqual(
    restored.map((r) => r.id),
    ["good"],
    "只有合法记录进账，非法 notes 的记录被恢复闸跳过",
  );
  assert.equal(storage.skippedRecords, 1, "坏记录记进跳过条数");
});

test("恢复：notes 数组成员的坏记录被跳过（每项必须 string）", () => {
  const storage = freshStorage();
  const dir = storage.recordPath("placeholder").replace(/placeholder\.json$/, "");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "badmember.json"),
    JSON.stringify({ ...base("badmember"), notes: ["ok", 42] }),
    "utf8",
  );
  writeFileSync(join(dir, "good.json"), JSON.stringify({ ...base("good") }), "utf8");

  const restored = storage.restoreRecords();
  assert.deepEqual(
    restored.map((r) => r.id),
    ["good"],
  );
  assert.equal(storage.skippedRecords, 1);
});
