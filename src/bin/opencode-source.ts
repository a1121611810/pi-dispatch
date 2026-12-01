// opencode 会话日志的读取层：把 SQLite 库（或 v1 的 JSON 树）摊成 JSONL 行。
//
// **为什么这个文件在 `src/bin/` 而不是 `src/audit/`**：
//   1. `package.json` 的 `exports["./audit"]` 把 `src/audit/` 暴露成公开 API，
//      `node:sqlite` 一旦链进去，任何 import 审计库的宿主进程都会在 Node 22 上
//      打 `ExperimentalWarning`。
//   2. `mutate:audit` 是 `--mutate-all src/audit`。reader 放进去，它的 I/O 分支
//      会进变异范围，而 `mutate:audit` 只跑那 5 个测试文件 ⇒ 会变成杀不掉的幸存点。
//
// 输出的行格式是**本仓内部约定**（`{table, data}`），由 `normalize-opencode.ts` 消费，
// 不进任何公开 API。两者之间的契约由 `test/session-audit-opencode.test.ts` 钉住。
//
// 存储形态（实测，2026-12-01）：
//   - v2（本机现行，`@opencode/cli` 2.x）：`~/.local/share/opencode/opencode.db`
//     表 `session_v2` / `session_message` / `session_part`
//     ⚠️ `session_part` 是迁移 `20261029002625_session_part` 才建的（2026-10-29），
//        **v2.0.x–v2.2.x 没有它** ⇒ 判家族时它必须是可选的，查询也要按表存在与否分流。
//   - v1-era（`opencode-ai` 1.19.x）：同一个库，表 `session` / `message` / `part`
//     （**没有 `session_part`**），键名是 legacy 那套（`tool` / `callID` / `filePath`）。
//   - v1 早期（1.0.x）：`<data>/storage/{session,message,part}/**/*.json` 文件树。
//
// 只读打开的三条路（实测）：
//   `readOnly: true`      → 造 `-shm`(32KB) + `-wal` 侧车，读得到 WAL
//   `?mode=ro`            → 同上
//   `?immutable=1`        → 不造侧车，但**完全忽略 WAL** ⇒ 读到旧快照或 `no such table`
//   ⇒ 必须「复制主库 + -wal + -shm 到临时目录，对副本用 ?mode=ro」。
//   直接只读打开原库会污染用户的 opencode 数据目录；只复制主库不复制 -wal 则与
//   immutable 同病 —— 读到的仍是过期快照，照样能报 `verified` 退出 0（假绿）。
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** reader 产出的行。`normalize-opencode.ts` 只认这两个字段。 */
export interface OpencodeLine {
  table: "session" | "message" | "part";
  data: Record<string, unknown>;
}

export interface OpencodeSourceResult {
  lines: string[];
  /** `--list` 时的人类可读候选表；正常审计时是 undefined。 */
  listText?: string;
}

/** 表的家族。决定归一化层用哪套键名。 */
type Family = "v2" | "v1";

const LINE = (table: OpencodeLine["table"], data: Record<string, unknown>): string =>
  JSON.stringify({ table, data });

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/**
 * 毫秒时间戳 → `YYYY-MM-DD HH:mm`（本地时区）。
 *
 * `--list` 的候选表要给人挑会话用，原始毫秒数（`1796038751743`）看不出先后与远近。
 * 只到分钟：秒级精度对一个「挑哪条会话」的列表没有意义，反而把行撑宽。
 */
function formatStamp(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fail(message: string): never {
  const error = new Error(message) as Error & { exitCode?: number };
  error.exitCode = 2;
  throw error;
}

/**
 * 把主库连同 `-wal` / `-shm` 一起复制到临时目录。
 * 只复制主库会漏掉还没 checkpoint 的那段会话（→ 审过期快照，假绿）。
 */
function copyForRead(dbPath: string): { dir: string; copy: string } {
  const dir = mkdtempSync(join(tmpdir(), "pi-dispatch-opencode-"));
  const copy = join(dir, "opencode.db");
  copyFileSync(dbPath, copy);
  for (const suffix of ["-wal", "-shm"]) {
    const side = `${dbPath}${suffix}`;
    if (existsSync(side)) copyFileSync(side, `${copy}${suffix}`);
  }
  return { dir, copy };
}

/**
 * 动态 import `node:sqlite`，并吞掉 Node 22 的 `ExperimentalWarning`。
 *
 * 静态 import 会让 `--format codex` 的调用也去加载 sqlite 模块（ESM 在启动时求值）。
 * 用动态 import + 定向过滤，只压掉这一条警告，其余照常打。
 */
async function loadSqlite(): Promise<typeof import("node:sqlite")> {
  const original = process.emitWarning;
  const patched = (warning: string | Error, ...rest: unknown[]) => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (text.includes("SQLite is an experimental feature")) return;
    return (original as (...args: unknown[]) => void).call(process, warning, ...rest);
  };
  process.emitWarning = patched as typeof process.emitWarning;
  try {
    return await import("node:sqlite");
  } finally {
    process.emitWarning = original;
  }
}

interface SqliteLike {
  prepare(sql: string): {
    all(...params: unknown[]): Record<string, unknown>[];
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}

/** 库里的表名集合。判家族与「要不要查 session_part」都靠它。 */
function tableNames(db: SqliteLike): Set<string> {
  const rows = db.prepare("select name from sqlite_master where type='table'").all();
  return new Set(rows.map((row) => String(row.name)));
}

function detectFamily(tables: Set<string>, dbPath: string): Family {
  // session_v2 是 v2 的锚；session_part 只是可选（v2.0.x–v2.2.x 还没有那张表）。
  if (tables.has("session_v2") && tables.has("session_message")) return "v2";
  if (tables.has("session") && tables.has("message") && tables.has("part")) return "v1";
  fail(`${dbPath} 不是 opencode 的库（表里没有 session_v2 / session_message / session）`);
}

interface SessionRow {
  id: string;
  directory?: string;
  version?: string;
  title?: string;
  updated?: number;
}

function listSessions(db: SqliteLike, family: Family, limit: number): SessionRow[] {
  const sql =
    family === "v2"
      ? "select id, directory, version, title, time_updated as updated from session_v2 order by time_updated desc"
      : "select id, directory, version, title, time_updated as updated from session order by time_updated desc";
  return db.prepare(sql).all().slice(0, limit) as unknown as SessionRow[];
}

function oneSession(db: SqliteLike, family: Family, id: string): SessionRow | undefined {
  const table = family === "v2" ? "session_v2" : "session";
  return db.prepare(`select * from ${table} where id = ?`).get(id) as SessionRow | undefined;
}

/**
 * 会话级的布局嗅探：这个会话的 part 在 `session_part` 表里（v2.4.x），
 * 还是内联在 `session_message.data.content[]` 里（v2.0.6 / v2.3.2）？
 *
 * **按会话判，不按库判** —— 实测同一个库里两种布局并存，但同一会话只属于一种
 * （「同会话既有 part 行又有内联 tool」= 0）。两个都非零时不许猜，直接拒。
 */
function sniffLayout(db: SqliteLike, sessionId: string, hasPartTable: boolean): "part" | "inline" {
  const inlineMsgs = Number(
    db
      .prepare(
        `select count(*) as c from session_message
          where session_id = ? and type = 'assistant'
            and json_array_length(data, '$.content') > 0`,
      )
      .get(sessionId)?.c ?? 0,
  );
  // 表不在就一定是内联（SQLite 对不存在的表抛异常，不是返回 NULL —— 不能无条件查）。
  const partRows = hasPartTable
    ? Number(
        db.prepare("select count(*) as c from session_part where session_id = ?").get(sessionId)
          ?.c ?? 0,
      )
    : 0;
  if (partRows > 0 && inlineMsgs > 0) {
    fail(`这个会话两种布局都有（part ${partRows} / 内联 ${inlineMsgs}），形态不认识，不猜`);
  }
  return partRows > 0 ? "part" : "inline";
}

function readV2(db: SqliteLike, session: SessionRow, hasPartTable: boolean): OpencodeLine[] {
  const out: OpencodeLine[] = [
    {
      table: "session",
      data: {
        id: session.id,
        directory: session.directory,
        version: session.version,
        family: "v2",
      },
    },
  ];
  const layout = sniffLayout(db, session.id, hasPartTable);

  const messages = db
    .prepare("select id, type, seq, data from session_message where session_id = ? order by seq")
    .all(session.id);

  for (const message of messages) {
    const id = String(message.id);
    const type = String(message.type);
    const seq = Number(message.seq);
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(String(message.data)) as Record<string, unknown>;
    } catch {
      // 坏 JSON 的 message 不产正文；part 侧仍可能独立存在，所以不整个放弃
    }
    out.push({ table: "message", data: { id, type, seq, data: parsed } });

    if (layout !== "inline") continue;
    const content = Array.isArray(parsed.content) ? parsed.content : [];
    for (const element of content) {
      if (typeof element !== "object" || element === null) continue;
      const part = element as Record<string, unknown>;
      // 内联投影里正文的载体是 text 元素；把 role/seq 带下去，归一化层才知道归属
      out.push({
        table: "part",
        data: {
          ...part,
          messageId: id,
          seq,
          ...(typeof part.type === "string" && part.type === "text" && type === "user"
            ? { role: "user" }
            : {}),
        },
      });
    }
  }

  if (layout === "part" && hasPartTable) {
    // ⚠️ 排序键不是 message_id（随机串），是 message 的 seq。必须 join 才能取对顺序，
    // 否则「最后一条 assistant 正文」会取错。
    const parts = db
      .prepare(
        `select p.message_id as message_id, p.ordinal as ordinal, p.type as ptype, p.data as data,
                m.type as mtype, m.seq as seq
           from session_part p
           join session_message m on m.id = p.message_id
          where p.session_id = ?
          order by m.seq, p.ordinal`,
      )
      .all(session.id);
    for (const row of parts) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(String(row.data)) as Record<string, unknown>;
      } catch {
        continue;
      }
      out.push({
        table: "part",
        data: {
          ...parsed,
          messageId: String(row.message_id),
          seq: Number(row.seq),
          ...(String(row.mtype) === "user" ? { role: "user" } : {}),
        },
      });
    }
  }

  return out;
}

function readV1(db: SqliteLike, session: SessionRow): OpencodeLine[] {
  const out: OpencodeLine[] = [
    {
      table: "session",
      data: {
        id: session.id,
        directory: session.directory,
        version: session.version,
        family: "v1",
      },
    },
  ];
  const messages = db
    .prepare("select id, data from message where session_id = ? order by time_created, id")
    .all(session.id);
  for (const message of messages) {
    const id = String(message.id);
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(String(message.data)) as Record<string, unknown>;
    } catch {
      continue;
    }
    const role = typeof parsed.role === "string" ? parsed.role : "assistant";
    out.push({ table: "message", data: { id, type: role, seq: out.length, data: parsed } });
  }
  const parts = db
    .prepare(
      `select p.message_id as message_id, p.data as data, m.id as mid
         from part p join message m on m.id = p.message_id
        where m.session_id = ?
        order by m.time_created, m.id, p.id`,
    )
    .all(session.id);
  for (const row of parts) {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(String(row.data)) as Record<string, unknown>;
    } catch {
      continue;
    }
    out.push({
      table: "part",
      data: { ...parsed, messageId: String(row.message_id), seq: out.length },
    });
  }
  return out;
}

/** v1 早期的 JSON 文件树：`<dir>/storage/{session,message,part}` 或 `<dir>/{session,message,part}`。 */
function readJsonTree(root: string): OpencodeLine[] {
  const base = existsSync(join(root, "storage")) ? join(root, "storage") : root;
  const sessionDir = join(base, "session");
  if (!existsSync(sessionDir)) fail(`读不了 ${root}（不是 opencode 的库，也不是 v1 的会话目录）`);

  // session 目录可能有两种布局：`<sessionDir>/<id>.json` 或 `<sessionDir>/<project>/<id>.json`
  // （上游 migration 1 会把后者搬成前者，但老树还在时两种都要认）。
  const sessionFiles: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.endsWith(".json")) sessionFiles.push(full);
    }
  };
  walk(sessionDir, 0);
  sessionFiles.sort();
  if (sessionFiles.length === 0) fail(`读不了 ${root}（会话目录里没有 .json）`);
  let session: Record<string, unknown> = {};
  try {
    session = JSON.parse(readFileSync(sessionFiles[0]!, "utf8")) as Record<string, unknown>;
  } catch {
    fail(`读不了 ${sessionFiles[0]}（JSON 坏了）`);
  }
  const sessionId =
    str(session.id) ??
    sessionFiles[0]!
      .replace(/\.json$/, "")
      .split("/")
      .pop()!;
  const out: OpencodeLine[] = [
    {
      table: "session",
      data: { id: sessionId, directory: session.directory, version: session.version, family: "v1" },
    },
  ];

  const readDir = (name: string): Array<Record<string, unknown>> => {
    const dir = join(base, name);
    if (!existsSync(dir)) return [];
    const rows: Array<Record<string, unknown>> = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const files = entry.isDirectory()
        ? readdirSync(full)
            .filter((f) => f.endsWith(".json"))
            .map((f) => join(full, f))
        : entry.name.endsWith(".json")
          ? [full]
          : [];
      for (const file of files.sort()) {
        try {
          rows.push(JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>);
        } catch {
          // 坏文件跳过；归一化层会在 malformed 里体现不了，但 reader 不制造假数据
        }
      }
    }
    return rows;
  };

  for (const message of readDir("message")) {
    out.push({
      table: "message",
      data: {
        id: String(message.id ?? `m-${out.length}`),
        type: String(message.role ?? "assistant"),
        seq: out.length,
        data: message,
      },
    });
  }
  for (const part of readDir("part")) {
    out.push({
      table: "part",
      data: {
        ...part,
        messageId: String(part.messageID ?? part.messageId ?? ""),
        seq: out.length,
      },
    });
  }
  return out;
}

/**
 * 主入口：把一份 opencode 会话日志摊成 JSONL 行。
 *
 * 输入分流（不靠扩展名，靠内容）：
 *   - 目录 / `.json` 文件 → v1 早期 JSON 树
 *   - `.db` 文件 → SQLite（再按 sqlite_master 判 v2 / v1-era）
 */
export async function readOpencodeSource(
  input: string,
  options: { session?: string; list?: boolean; listLimit?: number },
): Promise<OpencodeSourceResult> {
  let isDir = false;
  try {
    isDir = statSync(input).isDirectory();
  } catch {
    fail(`读不了 ${input}`);
  }
  if (isDir || input.endsWith(".json")) {
    return { lines: readJsonTree(input).map((line) => LINE(line.table, line.data)) };
  }

  const { dir, copy } = copyForRead(input);
  try {
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(`file:${copy}?mode=ro`) as unknown as SqliteLike;
    try {
      // SQLite 是**惰性**打开的：`new DatabaseSync` 对普通文件不报错，
      // 第一次查询才抛 `file is not a database`。所以「是不是库」只能在这里判。
      // 别让这句英文原文冒到 CLI —— 同一份代码里其它错误都是中文。
      let tables: Set<string>;
      try {
        tables = tableNames(db);
      } catch {
        fail(`读不了 ${input}（不是 SQLite 库）`);
      }
      const family = detectFamily(tables, input);

      if (options.list === true) {
        const rows = listSessions(db, family, options.listLimit ?? 20);
        const width = rows.reduce((max, row) => Math.max(max, row.id.length), 0);
        // 时间列给人看：上游存的是毫秒时间戳（`1796038751743`），
        // 候选表有 20 条、用户要在这里挑「哪个是最近的」，原始数字帮不上忙。
        const listText = rows
          .map((row) => {
            const when =
              typeof row.updated === "number" && Number.isFinite(row.updated)
                ? formatStamp(row.updated)
                : "";
            return `${row.id.padEnd(width)}  ${when}  ${row.directory ?? ""}  ${row.title ?? ""}`;
          })
          .join("\n");
        return { lines: [], listText };
      }

      const wanted = options.session;
      if (wanted === undefined || wanted === "") {
        fail("opencode 要指定会话：--session <id> | --session latest | --list");
      }
      const session =
        wanted === "latest" ? listSessions(db, family, 1)[0] : oneSession(db, family, wanted);
      if (session === undefined) fail(`这个库里没有会话 ${wanted}`);

      const lines =
        family === "v2" ? readV2(db, session, tables.has("session_part")) : readV1(db, session);
      return { lines: lines.map((line) => LINE(line.table, line.data)) };
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
