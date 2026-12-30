import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  lstatSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createGunzip, gunzipSync, gzipSync } from "node:zlib";

import type { TaskRecord } from "./record-types.ts";
import { encodeBucket, isRestorableRecord, isSafeTaskId } from "./storage/paths.ts";

// 留痕：账本落在一个全局目录、按项目分桶。
//   <rootDir>/<桶>/
//     ├── records/<id>.json         ← 记录，一次任务一个文件
//     ├── records/<id>.json.tmp     ← 写入中的临时文件
//     ├── tasks/<id>/output.log     ← 子代理的完整输出
//     └── archive/<id>.json.gz + <id>.output.gz  ← 挤掉的记录搬来这里
//
// 桶名怎么编码、编号怎么算安全：住在 ./storage/paths.ts（纯函数，不碰盘）。

/** 项目桶下的目录布局。 */
export interface StoragePaths {
  recordsDir: string;
  tasksDir: string;
  archiveDir: string;
  /** 受管 worktree 的根目录。默认不建（隔离没开就不该有这个目录）。 */
  worktreesDir: string;
  /** 受管黑板的根目录。默认不建（黑板没开就不该有这个目录）。 */
  blackboardsDir: string;
}

/** 只读文件最后一个字节，判断是否以换行结尾（不整文件读进内存）。 */
function endsWithNewline(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const last = Buffer.alloc(1);
    const read = readSync(fd, last, 0, 1, statSync(path).size - 1);
    return read === 1 && last[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** 信箱读取上限：16 条 × 4KB 正文 + JSON 外壳，留足余量；防孩子写坏文件撑爆父方内存。 */
export const MAX_STEER_INBOX_BYTES = 256 * 1024;

/** 产出读取上限：16MB——与孩子 stdout 的内存上限（child.ts 的 STDOUT_KEEP_CHARS）同量级。 */
export const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** 超限时的截断标记——读到的不是完整产出，父方必须知道。 */
export const OUTPUT_TRUNCATED_MARK = "…【产出超过 16MB，已截断】";

/** 单条记录的文件上限：正常记录是几 KB 的 JSON，1 MiB 已是异常。 */
export const MAX_RECORD_BYTES = 1024 * 1024;

/**
 * playbook 注入文本的防御性上限：4 KB。
 * 蒸馏时早就裁到 2000 字符（src/playbook/），这里只是兜底——core 不解析内容，
 * 一个被手改成几 MB 的 playbook.md 不许整份进 argv。
 */
export const MAX_PLAYBOOK_BYTES = 4 * 1024;

/**
 * 读一个 records 目录里的全部记录（纯函数，不碰 Storage 实例）。
 * 一个坏文件不许拖垮整批——跳过它继续。恢复的记录要过结构闸：
 * 编号安全、状态是七个合法值之一、任务是字符串、文件名与 id 一致。
 */
export function readRecordsDir(recordsDir: string): { records: TaskRecord[]; skipped: number } {
  if (!existsSync(recordsDir)) return { records: [], skipped: 0 };
  const records: TaskRecord[] = [];
  let skipped = 0;
  for (const file of readdirSync(recordsDir)) {
    if (!file.endsWith(".json")) continue;
    try {
      // 只读普通文件：FIFO / 超大文件跳过（裸读 FIFO 会永久阻塞 ⇒ 启动永不落定）
      const raw = readRegularFile(join(recordsDir, file), MAX_RECORD_BYTES);
      if (raw === undefined) {
        skipped += 1;
        continue;
      }
      const record = JSON.parse(raw.toString("utf8")) as unknown;
      // 文件名必须是 <id>.json：evil.json 里写 {"id":"other"} 不许装成别人的记录进账
      if (isRestorableRecord(record) && file === `${record.id}.json`) records.push(record);
      else skipped += 1;
    } catch {
      // 单条坏记录不拖垮整批
      skipped += 1;
    }
  }
  return { records, skipped };
}

/** 归档文件上限：归档前的产出已被 MAX_OUTPUT_BYTES 截断，压缩后不会再大。 */
export const MAX_ARCHIVE_BYTES = MAX_OUTPUT_BYTES + 64 * 1024;

/**
 * 只读普通文件；FIFO / 设备 / 符号链接 / 超大文件一律当「没有」。
 * 裸 readFileSync 读 FIFO 会永久阻塞（同 UID 的孩子能造）⇒ 启动永远不落定。
 */
function readRegularFile(path: string, maxBytes: number): Buffer | undefined {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > maxBytes) return undefined;
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

/**
 * 解压并卡上限：最多交出 limit 字节，超出部分丢掉（truncated=true）。
 *
 * 为什么不用 gunzipSync：它只有「整份解出来」或「抛错」两种结局——
 * 超限时整份丢掉，父方只拿到 undefined（会被报成「还没落盘」，其实文件在）；
 * 几百 KB 的压缩炸弹还能直接撑爆父方内存。
 * createGunzip 按块解、读到上限就收手：内存有界，前 limit 字节也保住。
 */
async function gunzipCapped(
  raw: Buffer,
  limit: number,
): Promise<{ buf: Buffer; truncated: boolean }> {
  const gunzip = createGunzip();
  // 无人接的 'error' 是未捕获异常（崩宿主）。真正的错误由读取侧抛出，这里只是别让它变成进程级异常。
  gunzip.on("error", () => {});
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  gunzip.end(raw);
  try {
    for await (const chunk of gunzip) {
      const buf = chunk as Buffer;
      chunks.push(buf);
      total += buf.length;
      if (total > limit) {
        truncated = true;
        break;
      }
    }
  } finally {
    // 收手：不让它把剩下的炸弹继续解完（实测 3GB 炸弹只涨 17MB 内存）。
    gunzip.destroy();
  }
  return { buf: Buffer.concat(chunks), truncated };
}

export class Storage {
  readonly #bucket: string;
  readonly #base: string;
  #paths: StoragePaths;
  /** 这次恢复里被结构闸挡下的记录数。 */
  #skippedRecords = 0;

  constructor(rootDir: string, projectRoot: string) {
    this.#bucket = encodeBucket(projectRoot);
    const base = join(rootDir, this.#bucket);
    this.#base = base;
    this.#paths = {
      recordsDir: join(base, "records"),
      tasksDir: join(base, "tasks"),
      archiveDir: join(base, "archive"),
      worktreesDir: join(base, "worktrees"),
      blackboardsDir: join(base, "blackboards"),
    };
  }

  get bucket(): string {
    return this.#bucket;
  }

  /** 受管 worktree 的根目录。 */
  get worktreesDir(): string {
    return this.#paths.worktreesDir;
  }

  /** 受管 worktree 的落点：<桶>/worktrees/<taskId>。目录默认不建（用时由 git 建）。 */
  worktreePath(taskId: string): string {
    if (!isSafeTaskId(taskId)) throw new Error(`invalid task id: ${taskId}`);
    return join(this.#paths.worktreesDir, taskId);
  }

  /** 受管黑板的根目录（板们都在这儿底下）。默认不建。 */
  get blackboardsDir(): string {
    return this.#paths.blackboardsDir;
  }

  /** 受管黑板的落点：<桶>/blackboards/<boardId>。目录默认不建（用时由黑板自己建）。 */
  blackboardDir(boardId: string): string {
    return join(this.#paths.blackboardsDir, boardId);
  }

  /** playbook 的落点：<桶>/playbook.md（与 records/ 同级）。 */
  playbookPath(): string {
    return join(this.#base, "playbook.md");
  }

  /** config 的落点：<桶>/config.json（只给路径，不读内容）。 */
  configPath(): string {
    return join(this.#base, "config.json");
  }

  /**
   * 读 playbook 文本。core 对 playbook 的全部认知就是这个文件：
   * 只读文本、不解析内容（封顶 / 筛选 / 格式校验全在蒸馏侧 src/playbook/）。
   * 不存在 / 不是普通文件 / 全空白 ⇒ undefined（= 不注入）；
   * 超 MAX_PLAYBOOK_BYTES ⇒ 防御性截断并置 clipped（截口的多字节字符抹掉，不喂半个字）。
   */
  readPlaybook(): { text: string; clipped: boolean } | undefined {
    const path = this.playbookPath();
    try {
      const info = lstatSync(path);
      if (!info.isFile()) return undefined;
      if (info.size <= MAX_PLAYBOOK_BYTES) {
        const text = readFileSync(path, "utf8");
        return text.trim() === "" ? undefined : { text, clipped: false };
      }
      const fd = openSync(path, "r");
      try {
        const buf = Buffer.alloc(MAX_PLAYBOOK_BYTES);
        const read = readSync(fd, buf, 0, MAX_PLAYBOOK_BYTES, 0);
        const text = buf
          .subarray(0, read)
          .toString("utf8")
          .replace(/\uFFFD$/, "");
        return text.trim() === "" ? undefined : { text, clipped: true };
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  }

  #ensureDirs(): void {
    mkdirSync(this.#paths.recordsDir, { recursive: true });
    mkdirSync(this.#paths.tasksDir, { recursive: true });
  }

  recordPath(id: string): string {
    if (!isSafeTaskId(id)) throw new Error(`invalid task id: ${id}`);
    return join(this.#paths.recordsDir, `${id}.json`);
  }

  /**
   * 记录变了 → 原子写。
   * 先写 .tmp 再 rename——写到一半崩了，磁盘上最多留一个没用的 .tmp，不会留半个 .json。
   * 写盘失败不阻塞任务流——记录还在内存，磁盘这轮缺了下轮补。
   */
  persistRecord(record: TaskRecord): void {
    if (!isSafeTaskId(record.id)) throw new Error(`invalid task id: ${record.id}`);
    try {
      this.#ensureDirs();
      const path = this.recordPath(record.id);
      writeFileSync(`${path}.tmp`, JSON.stringify(record, null, 2), "utf8");
      renameSync(`${path}.tmp`, path);
    } catch {
      // 落盘失败不阻塞任务流——记进日志即可，别 throw
    }
  }

  /** 子代理的产出。写一次整份。 */
  traceFilePath(taskId: string): string {
    if (!isSafeTaskId(taskId)) throw new Error(`invalid task id: ${taskId}`);
    return join(this.#paths.tasksDir, taskId, "trace.jsonl");
  }

  /** Freehand 原始 trace（已脱敏、≤16MiB）落盘。 */
  persistTrace(taskId: string, text: string): string {
    if (!isSafeTaskId(taskId)) throw new Error(`invalid task id: ${taskId}`);
    this.#ensureDirs();
    mkdirSync(join(this.#paths.tasksDir, taskId), { recursive: true });
    const path = this.traceFilePath(taskId);
    writeFileSync(path, text, "utf8");
    return path;
  }

  persistOutput(taskId: string, text: string): string {
    if (!isSafeTaskId(taskId)) throw new Error(`invalid task id: ${taskId}`);
    this.#ensureDirs();
    const dir = join(this.#paths.tasksDir, taskId);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "output.log");
    writeFileSync(path, text, "utf8");
    return path;
  }

  readOutput(taskId: string): string | undefined {
    if (!isSafeTaskId(taskId)) return undefined;
    const path = join(this.#paths.tasksDir, taskId, "output.log");
    if (!existsSync(path)) return undefined;
    try {
      // lstat：不跟符号链接，也看得出 FIFO/设备文件——readFileSync 读 FIFO 会永久阻塞。
      const info = lstatSync(path);
      if (!info.isFile()) return undefined;
      if (info.size <= MAX_OUTPUT_BYTES) return readFileSync(path, "utf8");
      const fd = openSync(path, "r");
      try {
        const buf = Buffer.alloc(MAX_OUTPUT_BYTES);
        const read = readSync(fd, buf, 0, MAX_OUTPUT_BYTES, 0);
        return `${buf.subarray(0, read).toString("utf8")}\n${OUTPUT_TRUNCATED_MARK}`;
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  }

  /** 转向信箱：<桶>/tasks/<id>/steer.jsonl。目录默认不建（写第一条时才建）。 */
  steerPath(taskId: string): string {
    if (!isSafeTaskId(taskId)) throw new Error(`invalid task id: ${taskId}`);
    return join(this.#paths.tasksDir, taskId, "steer.jsonl");
  }

  /** 追加一条转向。同步写：父方要在孩子下一个 turn_end 前看到它。 */
  appendSteer(taskId: string, line: string): string {
    if (!isSafeTaskId(taskId)) throw new Error(`invalid task id: ${taskId}`);
    this.#ensureDirs();
    const path = this.steerPath(taskId);
    mkdirSync(join(this.#paths.tasksDir, taskId), { recursive: true });
    // 父方崩溃可能留下半行；先补换行，别把新 JSON 粘进坏行里一起丢掉。
    const needsNewline = existsSync(path) && statSync(path).size > 0 && !endsWithNewline(path);
    appendFileSync(path, `${needsNewline ? "\n" : ""}${line}\n`, "utf8");
    return path;
  }

  readSteer(taskId: string): string {
    if (!isSafeTaskId(taskId)) return "";
    const path = this.steerPath(taskId);
    if (!existsSync(path)) return "";
    // 信箱由父方写，但文件落在孩子可写的任务目录里：读前限长，坏文件不拖垮整个任务。
    // lstat：符号链接不跟——孩子能建链接把任意文件塞进父方上下文（链接本身不是普通文件）。
    const info = lstatSync(path);
    if (!info.isFile()) throw new Error("steering inbox is not a regular file");
    if (info.size > MAX_STEER_INBOX_BYTES) {
      throw new Error(`steering inbox exceeds ${MAX_STEER_INBOX_BYTES} bytes`);
    }
    return readFileSync(path, "utf8");
  }

  /**
   * 读 records/*.json 装回内存。一个坏文件不许拖垮启动——跳过它继续。
   * 恢复的记录要过结构闸：编号安全、状态是七个合法值之一、任务是字符串。
   * 只认 id 是 string 的话，假 succeeded / 假 task / 非法编号都能进账。
   */
  restoreRecords(): TaskRecord[] {
    const { records, skipped } = readRecordsDir(this.#paths.recordsDir);
    this.#skippedRecords = skipped;
    return records;
  }

  /** 这次恢复里被结构闸挡下的记录数（坏 JSON + 形状不对）。 */
  get skippedRecords(): number {
    return this.#skippedRecords;
  }

  /** 删除一个任务的留痕（挤掉时）。编号不安全 ⇒ 什么都不删（空编号会删掉整个 tasks 根）。 */
  removeTrace(taskId: string): void {
    if (!isSafeTaskId(taskId)) return;
    try {
      rmSync(this.recordPath(taskId));
    } catch {
      // 记录文件本就不在（如只写了产出/trace）也要继续删任务目录
    }
    try {
      rmSync(join(this.#paths.tasksDir, taskId), { recursive: true, force: true });
    } catch {
      // 单条删失败不拖垮整批；残留文件下轮 restore 同机制收
    }
  }

  /**
   * 异步归档：gzip 后落位（.gz.tmp → rename），再删热文件。
   * 中途死掉最多留双份，restore 时容忍重复。
   * 归档失败 → 热文件留着不动（只允许「多留一份」，不允许「没归档就删了」）。
   */
  archiveOne(record: TaskRecord): void {
    if (!isSafeTaskId(record.id)) return;
    const id = record.id;
    try {
      mkdirSync(this.#paths.archiveDir, { recursive: true });
      const recordGz = gzipSync(Buffer.from(JSON.stringify({ ...record, archivedAt: Date.now() })));
      const recordGzTmp = join(this.#paths.archiveDir, `${id}.json.gz.tmp`);
      writeFileSync(recordGzTmp, recordGz);
      renameSync(recordGzTmp, join(this.#paths.archiveDir, `${id}.json.gz`));
      const outputPath = join(this.#paths.tasksDir, id, "output.log");
      // 只读普通文件：FIFO / 超过 16MB 的产出让归档跳过它（记录照常归档），不整份读进内存
      const output = readRegularFile(outputPath, MAX_OUTPUT_BYTES);
      if (output) {
        const outputGz = gzipSync(output);
        const outputGzTmp = join(this.#paths.archiveDir, `${id}.output.gz.tmp`);
        writeFileSync(outputGzTmp, outputGz);
        renameSync(outputGzTmp, join(this.#paths.archiveDir, `${id}.output.gz`));
      }
      const tracePath = join(this.#paths.tasksDir, id, "trace.jsonl");
      const trace = readRegularFile(tracePath, MAX_OUTPUT_BYTES);
      if (trace) {
        const traceGzTmp = join(this.#paths.archiveDir, `${id}.trace.gz.tmp`);
        writeFileSync(traceGzTmp, gzipSync(trace));
        renameSync(traceGzTmp, join(this.#paths.archiveDir, `${id}.trace.gz`));
      }
      this.removeTrace(id);
    } catch {
      // 归档失败：热文件留着，下轮 boot 直删路径收尸
    }
  }

  /** 从压缩归档拉回一条记录（决策 29 的冷存读者）；miss = undefined。 */
  readArchivedRecord(taskId: string): (TaskRecord & { archived: true }) | undefined {
    if (!isSafeTaskId(taskId)) return undefined;
    const file = join(this.#paths.archiveDir, `${taskId}.json.gz`);
    const raw = readRegularFile(file, MAX_ARCHIVE_BYTES);
    if (raw === undefined) return undefined;
    try {
      // 解压也卡上限（与热记录同一把尺）：压缩炸弹不许在恢复时撑爆父方内存。
      const parsed = JSON.parse(
        gunzipSync(raw, { maxOutputLength: MAX_RECORD_BYTES }).toString("utf8"),
      ) as TaskRecord;
      return { ...parsed, archived: true };
    } catch {
      return undefined;
    }
  }

  /**
   * 从压缩归档拉回产出正文（冷路径）；miss = undefined。
   *
   * 解压按块流式做并卡 16MB 上限：压缩炸弹（几百 KB 压出几百 MB）撑不爆父方内存。
   * 超限只截断（前 16MB + 标记）；只有 gzip 坏了才 undefined——
   * undefined 会被报成「还没落盘：任务未结束或编号不存在」，而文件其实在。
   */
  async readArchivedOutput(taskId: string): Promise<string | undefined> {
    if (!isSafeTaskId(taskId)) return undefined;
    const file = join(this.#paths.archiveDir, `${taskId}.output.gz`);
    const raw = readRegularFile(file, MAX_ARCHIVE_BYTES);
    if (raw === undefined) return undefined;
    let decoded: { buf: Buffer; truncated: boolean };
    try {
      decoded = await gunzipCapped(raw, MAX_OUTPUT_BYTES);
    } catch {
      return undefined;
    }
    if (!decoded.truncated) return decoded.buf.toString("utf8");
    // 上限是**字节**：按字符判（text.length 是 UTF-16 码元数）会以为没超，整份放出来。
    // 切片按字节：切在多字节字符中间会切出半个字（U+FFFD），抹掉它再拼截断标记。
    const cut = decoded.buf
      .subarray(0, MAX_OUTPUT_BYTES)
      .toString("utf8")
      .replace(/\uFFFD$/, "");
    return `${cut}\n${OUTPUT_TRUNCATED_MARK}`;
  }

  /** 归档里有这个编号吗（清扫时当「有账本」——归档也是账）。 */
  hasArchivedRecord(taskId: string): boolean {
    if (!isSafeTaskId(taskId)) return false;
    return existsSync(join(this.#paths.archiveDir, `${taskId}.json.gz`));
  }

  /** 归档 TTL 清理：归档文件写成就不改写，mtime 即归档时刻。
   * 过期在启动时清，单批上限 500——别拖住启动。
   */
  purgeExpiredArchive(ttlDays: number, maxPerBatch = 500): number {
    if (!existsSync(this.#paths.archiveDir)) return 0;
    const ttlMs = ttlDays * 86_400_000;
    const now = Date.now();
    let purged = 0;
    for (const file of readdirSync(this.#paths.archiveDir)) {
      if (purged >= maxPerBatch) break;
      if (!file.endsWith(".gz")) continue;
      try {
        if (now - statSync(join(this.#paths.archiveDir, file)).mtimeMs > ttlMs) {
          rmSync(join(this.#paths.archiveDir, file));
          purged++;
        }
      } catch {
        // 单条失败跳过，下轮再收
      }
    }
    return purged;
  }
}
