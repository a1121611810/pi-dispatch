// 路径与编号的纯函数：桶名、项目根、任务编号、记录结构闸。
// 这里没有写盘副作用（只有 existsSync 的读）——不算名字与形状之外的东西。
// 桶名照抄 pi 的会话目录编码——自己发明编码的最大风险是跟 pi 的约定分叉。
// 编号会拼进路径——落盘前先查 / \ ..，拒绝。

import { existsSync } from "node:fs";
import { join } from "node:path";

import { hasC0 } from "../c0.ts";
import type { TaskRecord } from "../record-types.ts";
import { TASK_STATUSES } from "../task-types.ts";

/** 桶名编码：`--` + 根路径去首斜杠 + / \ : → - + `--`。 */
export function encodeBucket(projectRoot: string): string {
  return `--${projectRoot.replaceAll(/^\//g, "").replaceAll(/[\\/:\s]+/g, "-")}--`;
}

/** 项目根：向上找 .git 或 .pi（不是裸 cwd）。 */
export function findProjectRoot(
  start: string,
  // 判「这一层算不算项目根」。默认真实文件系统；测试注入 false 才能测到「到顶退回」
  // ——真实机器上 ~/.pi 一定存在，那条分支用真 existsSync 永远走不到。
  hasMarker: (dir: string) => boolean = (dir) =>
    existsSync(join(dir, ".git")) || existsSync(join(dir, ".pi")),
): string {
  let dir = start;
  for (;;) {
    if (hasMarker(dir)) return dir;
    const parent = join(dir, "..");
    if (parent === dir) return start; // 到顶了都没找到 ⇒ 退回 start
    dir = parent;
  }
}

/** 编号上限：UUID 是 36 字符，留一倍余量。超长的编号一律拒。 */
const MAX_TASK_ID_CHARS = 128;

/**
 * 编号会拼进路径——有 / \ .. 就拒绝。
 * 空串、`.`、`..`、C0 控制字符、超长一律拒：
 * 空编号会让 removeTrace 删掉 tasks 根目录（删光所有任务产出）。
 */
export function isSafeTaskId(taskId: string): boolean {
  if (typeof taskId !== "string") return false;
  if (taskId === "" || taskId === "." || taskId === "..") return false;
  if (taskId.length > MAX_TASK_ID_CHARS) return false;
  if (taskId.includes("/") || taskId.includes("\\") || taskId.includes("..")) return false;
  return !hasC0(taskId);
}

/**
 * 恢复记录的结构闸：形状不对的记录不进账。
 * 编号安全 + 状态是七个合法值之一 + 任务是字符串 + 时间戳是有限数。
 */
export function isRestorableRecord(value: unknown): value is TaskRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<TaskRecord>;
  if (typeof record.id !== "string" || !isSafeTaskId(record.id)) return false;
  if (typeof record.status !== "string") return false;
  if (!(TASK_STATUSES as readonly string[]).includes(record.status)) return false;
  if (typeof record.task !== "string") return false;
  for (const field of [
    "ownerPid",
    "ownerStartMs",
    "startedAt",
    "finishedAt",
    "exitCode",
  ] as const) {
    const number = record[field];
    if (number !== undefined && !Number.isFinite(number)) return false;
  }
  // 依赖声明：必须是数组、每项是安全编号——它会拼进拒单与取消消息，
  // 坏 id（空串 / .. / 超长）不许从恢复入口进来。
  if (record.dependsOn !== undefined) {
    if (!Array.isArray(record.dependsOn)) return false;
    if (!record.dependsOn.every((id) => typeof id === "string" && isSafeTaskId(id))) return false;
  }
  // notes 会在恢复 unknown dependsOn 时展开（engine.#restore）；非数组/非字符串成员
  // 会让展开抛 TypeError，而 ready 初始化无 catch ⇒ 启动即残。与 dependsOn 同口径挡在边界。
  if (record.notes !== undefined) {
    if (!Array.isArray(record.notes)) return false;
    if (!record.notes.every((note) => typeof note === "string")) return false;
  }
  if (record.backend !== undefined && record.backend !== "pi" && record.backend !== "freehand")
    return false;
  if (
    record.requestedBackend !== undefined &&
    record.requestedBackend !== "pi" &&
    record.requestedBackend !== "freehand"
  )
    return false;
  for (const field of ["fallbackReason", "workCwd", "freehandEffort", "tracePath"] as const) {
    if (record[field] !== undefined && typeof record[field] !== "string") return false;
  }
  for (const field of ["skippedParams", "diagnosticNotes"] as const) {
    if (record[field] !== undefined) {
      if (!Array.isArray(record[field]) || !record[field]!.every((s) => typeof s === "string"))
        return false;
    }
  }
  if (record.traceTruncated !== undefined && typeof record.traceTruncated !== "boolean")
    return false;
  if (
    record.projectInstructionsApplied !== undefined &&
    typeof record.projectInstructionsApplied !== "boolean"
  )
    return false;
  if (record.externalRef !== undefined) {
    if (
      !record.externalRef ||
      typeof record.externalRef.externalId !== "string" ||
      record.externalRef.externalId === ""
    )
      return false;
    if (record.externalRef.sessionDir !== undefined) {
      const dir = record.externalRef.sessionDir;
      if (typeof dir !== "string" || dir.length < 1 || dir.length > 4096) return false;
    }
  }
  if (record.freehandSnapshot !== undefined) {
    const snap = record.freehandSnapshot;
    if (!snap || typeof snap !== "object" || Array.isArray(snap)) return false;
    if (
      typeof snap.sessionDir !== "string" ||
      snap.sessionDir.length < 1 ||
      snap.sessionDir.length > 4096
    )
      return false;
    if (typeof snap.commit !== "string" || !/^[0-9a-f]{40}$/.test(snap.commit)) return false;
    if (typeof snap.end !== "string" || !/^[0-9a-f]{40}$/.test(snap.end)) return false;
    if (!Number.isInteger(snap.entryCount) || snap.entryCount < 1 || snap.entryCount > 100000)
      return false;
  }
  if (record.undone !== undefined) {
    const undone = record.undone;
    if (!undone || typeof undone !== "object" || Array.isArray(undone)) return false;
    if (typeof undone.at !== "number" || !Number.isFinite(undone.at)) return false;
    if (undone.source !== "human") return false;
    if (!Array.isArray(undone.files) || undone.files.length > 5000) return false;
    for (const item of undone.files) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      if (typeof item.path !== "string" || item.path.length < 1 || item.path.length > 1024)
        return false;
      if (typeof item.status !== "string" || item.status.length < 1 || item.status.length > 32)
        return false;
    }
  }
  if (record.ownedProcess !== undefined) {
    const owned = record.ownedProcess;
    if (
      !owned ||
      typeof owned !== "object" ||
      !Number.isInteger(owned.pid) ||
      owned.pid <= 0 ||
      !Number.isFinite(owned.processStartMs) ||
      owned.processStartMs <= 0 ||
      typeof owned.commandSignature !== "string" ||
      owned.commandSignature === ""
    )
      return false;
  }
  return true;
}
