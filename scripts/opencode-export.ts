#!/usr/bin/env node
// 从 opencode 的库里导出一份**脱敏**的会话，落成 JSONL 夹具。
//
// 为什么需要它：合成库（测试里现造的那种）能测嗅探、布局分流、退出码契约，
// 但测不了「上游真实形状长什么样」——`session_message.data` 里到底有哪些键、
// `state.metadata` 是不是每次都有 status、`content[]` 的元素长什么样。
// 上游改一次 schema，合成样本会跟着一起失效而测试照样绿。真机样本是那条唯一的锚。
//
// 用法：
//   node scripts/opencode-export.ts <opencode.db> --session <id> [--out <file>]
//   node scripts/opencode-export.ts <opencode.db> --list
//
// 产物是 `{table, data}` 的 JSONL（reader 的内部行格式），脱敏走
// `scripts/sanitize-fixture.ts` 的同一套规则 —— 家目录、模型路由名、供应商、
// uuid、会话 id 全换成占位值。**导出后必须再过一遍 `pnpm check:privacy`。**
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { readOpencodeSource } from "../src/bin/opencode-source.ts";
import { sanitizeJsonl } from "./sanitize-fixture.ts";

/** 正文最长留多少字符。样本只用来钉「抽不抽得出自述」，不需要整段散文。 */
const TEXT_LIMIT = 200;

/**
 * 结构裁剪：只留归一化器与读取层真正读的字段。
 *
 * **不是脱敏**（脱敏走 `sanitizeJsonl`），是**去噪**：真机会话里
 * `message.data.metadata` 带 `comments`/`attachments`/`displayText`/`snapshot`/`tokens`
 * 等十几项，一份 70 行的会话能到 200 KB，其中九成与审计无关。
 *
 * 保留范围 = 归一化器读过的每一条路径：
 *   session：id / directory / version / family
 *   message：id / type / seq / data.{text,content,role}
 *   part：type / name / tool / messageId / seq / state.{status,input,metadata,structured,error}
 */
function slim(line: string): string {
  let record: { table?: unknown; data?: unknown };
  try {
    record = JSON.parse(line) as typeof record;
  } catch {
    return line;
  }
  const table = record.table;
  const data = (record.data ?? {}) as Record<string, unknown>;
  if (table === "session") {
    return JSON.stringify({
      table: "session",
      data: {
        id: data.id,
        directory: data.directory,
        version: data.version,
        family: data.family,
      },
    });
  }
  if (table === "message") {
    const inner = (data.data ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {
      id: data.id,
      type: data.type,
      seq: data.seq,
      data: {},
    };
    const kept: Record<string, unknown> = {};
    if (typeof inner.text === "string") kept.text = clip(inner.text);
    if (Array.isArray(inner.content)) kept.content = inner.content.map(slimElement);
    if (inner.role !== undefined) kept.role = inner.role;
    out.data = kept;
    return JSON.stringify({ table: "message", data: out });
  }
  if (table === "part") {
    const state = (data.state ?? {}) as Record<string, unknown>;
    const input = (state.input ?? {}) as Record<string, unknown>;
    const meta = (state.metadata ?? {}) as Record<string, unknown>;
    const slimState: Record<string, unknown> = { status: state.status };
    const slimInput: Record<string, unknown> = {};
    for (const key of ["command", "path", "filePath", "code"]) {
      if (typeof input[key] === "string") slimInput[key] = clip(input[key] as string);
    }
    if (Object.keys(slimInput).length > 0) slimState.input = slimInput;
    const slimMeta: Record<string, unknown> = {};
    for (const key of ["status", "exit"]) {
      if (meta[key] !== undefined) slimMeta[key] = meta[key];
    }
    if (Array.isArray(meta.files)) {
      slimMeta.files = (meta.files as unknown[]).map((f) => {
        const file = (f ?? {}) as Record<string, unknown>;
        return typeof file.file === "string" ? { file: file.file } : {};
      });
    }
    if (Object.keys(slimMeta).length > 0) slimState.metadata = slimMeta;
    if (state.structured !== undefined) slimState.structured = state.structured;
    if (state.error !== undefined) slimState.error = state.error;
    return JSON.stringify({
      table: "part",
      data: {
        type: data.type,
        name: data.name,
        tool: data.tool,
        messageId: data.messageId,
        seq: data.seq,
        // ⚠️ `text` part 的正文就在这个字段上 —— 漏了它，导出器会把所有
        // 正文丢掉，样本看起来「结构完整」但报告恒为 null（真机样本当场抓到过）。
        ...(typeof data.text === "string" ? { text: clip(data.text) } : {}),
        ...(Object.keys(slimState).length > 1 || slimState.status !== undefined
          ? { state: slimState }
          : {}),
      },
    });
  }
  return line;
}

/** 内联投影里的 content 元素：只留 type / name / text / state。 */
function slimElement(element: unknown): unknown {
  if (typeof element !== "object" || element === null) return element;
  const part = element as Record<string, unknown>;
  const out: Record<string, unknown> = { type: part.type };
  if (part.name !== undefined) out.name = part.name;
  if (part.text !== undefined && typeof part.text === "string") out.text = clip(part.text);
  if (part.state !== undefined) {
    const state = part.state as Record<string, unknown>;
    const slimState: Record<string, unknown> = { status: state.status };
    const input = (state.input ?? {}) as Record<string, unknown>;
    const kept: Record<string, unknown> = {};
    for (const key of ["command", "path", "filePath", "code"]) {
      if (typeof input[key] === "string") kept[key] = clip(input[key] as string);
    }
    if (Object.keys(kept).length > 0) slimState.input = kept;
    const meta = (state.metadata ?? {}) as Record<string, unknown>;
    const keptMeta: Record<string, unknown> = {};
    for (const key of ["status", "exit"]) {
      if (meta[key] !== undefined) keptMeta[key] = meta[key];
    }
    if (Object.keys(keptMeta).length > 0) slimState.metadata = keptMeta;
    out.state = slimState;
  }
  return out;
}

function clip(text: string): string {
  return text.length <= TEXT_LIMIT ? text : `${text.slice(0, TEXT_LIMIT)}…`;
}

const USAGE = `用法：opencode-export <opencode.db> --session <id> [--out FILE]
       opencode-export <opencode.db> --list`;

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        session: { type: "string" },
        list: { type: "boolean", default: false },
        out: { type: "string" },
      },
    });
  } catch {
    console.error(USAGE);
    return 2;
  }

  const file = parsed.positionals[0];
  if (file === undefined) {
    console.error(USAGE);
    return 2;
  }

  try {
    const source = await readOpencodeSource(file, {
      ...(parsed.values.session !== undefined ? { session: parsed.values.session } : {}),
      list: parsed.values.list === true,
    });
    if (source.listText !== undefined) {
      console.log(source.listText);
      return 0;
    }
    // 先裁剪（去噪、缩小体积），再脱敏（换掉路径与路由名）。
    // 顺序不能反：裁剪按字段白名单走，脱敏后的占位值不影响白名单判断。
    const slimmed = source.lines.map(slim).join("\n");
    const scrubbed = sanitizeJsonl(slimmed);
    const out = parsed.values.out;
    if (out === undefined) {
      console.log(scrubbed);
    } else {
      writeFileSync(out, scrubbed + "\n", "utf8");
      console.error(`已写 ${out}（${source.lines.length} 行）—— 入库前跑 pnpm check:privacy`);
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
