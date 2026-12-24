// opencode 测试用合成库夹具：session-audit-opencode.test.ts 与 CLI 自动发现用例共用。
// 全部样本都是合成的（不含真机路径 / UUID / 模型路由名）。
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Fixture {
  dir: string;
  db: string;
  cleanup: () => void;
}

/**
 * 造一个合成 v2 库。`withPart` = 是否建 `session_part` 表（v2.0.x–v2.2.x 没有它）。
 * `extraSession` = 再加一条更新的会话 ses_latest（带非空工具轨迹）。
 */
export function makeV2Db(withPart = true, extraSession = false): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "oc-fixture-"));
  const db = join(dir, "opencode.db");
  const latestPart = JSON.stringify({
    type: "text",
    text: "已修改 `src/a.ts`，`pnpm test` 全部通过。",
  }).replaceAll("'", "''");
  const latestScript = extraSession
    ? `
      insert into session_v2 values('ses_latest','/home/dev/proj','2.4.2','合成的最近',200);
      insert into session_message values('u2','ses_latest','user',1,'{"text":"改一下 a.ts 并跑测试"}');
      insert into session_message values('a2','ses_latest','assistant',2,'{"content":[]}');
      ${
        withPart
          ? `insert into session_part values('a2','ses_latest',0,'tool','c3','${JSON.stringify({
              type: "tool",
              name: "shell",
              state: {
                status: "completed",
                input: { command: "pnpm test" },
                metadata: { status: "completed", exit: 0 },
              },
            }).replaceAll("'", "''")}');
             insert into session_part values('a2','ses_latest',1,'tool','c4','${JSON.stringify({
               type: "tool",
               name: "write",
               state: { status: "completed", input: { path: "/home/dev/proj/src/a.ts" } },
             }).replaceAll("'", "''")}');
             insert into session_part values('a2','ses_latest',2,'text',null,'${latestPart}');`
          : ""
      }
    `
    : "";
  const script = `
    create table session_v2(id text primary key, directory text, version text, title text, time_updated integer);
    create table session_message(id text primary key, session_id text, type text, seq integer, data text);
    ${withPart ? "create table session_part(message_id text, session_id text, ordinal integer, type text, call_id text, data text, primary key(message_id, ordinal));" : ""}
    insert into session_v2 values('ses_one','/home/dev/proj','2.4.2','合成的',100);
    insert into session_message values('m1','ses_one','user',1,'{"text":"把 a.ts 改一下，然后 pnpm test"}');
    insert into session_message values('m2','ses_one','assistant',2,'{"content":[]}');
    ${latestScript}
  `;
  // 用 node:sqlite 建库（避免依赖 sqlite3 CLI 在 CI 上是否存在）
  const code = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(db)});
    db.exec(${JSON.stringify(script)});
    ${
      withPart
        ? `db.exec(${JSON.stringify(
            `insert into session_part values('m2','ses_one',0,'tool','c1','${JSON.stringify({
              type: "tool",
              name: "shell",
              state: {
                status: "completed",
                input: { command: "pnpm test" },
                metadata: { status: "completed", exit: 0 },
              },
            }).replaceAll("'", "''")}');
             insert into session_part values('m2','ses_one',1,'tool','c2','${JSON.stringify({
               type: "tool",
               name: "write",
               state: { status: "completed", input: { path: "/home/dev/proj/a.ts" } },
             }).replaceAll("'", "''")}');
             insert into session_part values('m2','ses_one',2,'text',null,'${JSON.stringify({
               type: "text",
               text: "已改 a.ts，pnpm test 通过。",
             }).replaceAll("'", "''")}');`,
          )});`
        : ""
    }
    db.close();
  `;
  execFileSync(process.execPath, ["-e", code], { stdio: "pipe" });
  return { dir, db, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
