// playbook 的格式层：条目 ↔ markdown 严格格式。
//
// 格式是给人直接编辑的，但机器解析是严格的：解析失败报行号，不猜、不 coerce。
// 条目必须挂 taskId 依据——没有依据的「经验」不许进手册。
//
// 本文件是纯函数：零 I/O、零 pi 依赖（只允许 import type 与 storage 的纯函数）。
import { isSafeTaskId } from "../core/storage/paths.ts";

/** 条目。统计条目由 refresh 生成（重刷覆盖）；手动条目由人写（refresh 保留）。 */
export interface PlaybookEntry {
  kind: "manual" | "stats";
  /** 一行正文（不含换行，不含「〔依据」标记）。 */
  text: string;
  /** 判词依据：taskId 列表。空列表是非法条目（parse 报行号错）。 */
  taskIds: string[];
  /** 统计条目的最近 verified 时刻（毫秒）。selectEntries 的排序键；手动条目没有。 */
  verifiedAt?: number;
}

/** 注入上限：20 条 / 2000 字符。整条截断，不腰斩。 */
export interface PlaybookCap {
  maxEntries: number;
  maxChars: number;
}

export const DEFAULT_CAP: PlaybookCap = { maxEntries: 20, maxChars: 2000 };

const EVIDENCE_MARK = "〔依据";

/** 条目的渲染行（文件里的一行，也是注入文本里的一行）。 */
export function renderEntry(entry: PlaybookEntry): string {
  const tag =
    entry.kind === "stats" && entry.verifiedAt !== undefined
      ? `stats ${new Date(entry.verifiedAt).toISOString()}`
      : entry.kind;
  return `- [${tag}] ${entry.text}〔依据: ${entry.taskIds.join(", ")}〕`;
}

/** 一份解析出的 playbook。 */
export type ParseResult =
  | { ok: true; entries: PlaybookEntry[] }
  | { ok: false; errors: Array<{ line: number; message: string }> };

const TITLE_RE = /^# /;
const SECTION_RE = /^## (\S+)\s*$/;
const COMMENT_RE = /^<!--.*-->\s*$/;
const ENTRY_RE = /^- \[(manual|stats)(?: (\S+))?\] (.*?)〔依据: ([^〕]+)〕\s*$/;

/**
 * 解析 playbook.md。严格格式：
 *   # 标题（可选，随便写）
 *   ## manual / ## stats 两节（别的节名报错）
 *   - [manual] 正文〔依据: id, id〕
 *   - [stats 2026-01-01T00:00:00.000Z] 正文〔依据: id, id〕（时间戳可省）
 * 空行与单行 <!-- 注释 --> 忽略。其余一律报错，错误带行号。
 * 错误攒齐一起报（人改文件时一次看清），不报第一个就停。
 */
export function parsePlaybook(markdown: string): ParseResult {
  const entries: PlaybookEntry[] = [];
  const errors: Array<{ line: number; message: string }> = [];
  let section: "manual" | "stats" | undefined;
  const lines = markdown.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const lineNo = index + 1;
    if (line.trim() === "" || TITLE_RE.test(line) || COMMENT_RE.test(line)) continue;
    const sectionMatch = SECTION_RE.exec(line);
    if (sectionMatch) {
      const name = sectionMatch[1]!;
      if (name !== "manual" && name !== "stats") {
        errors.push({
          line: lineNo,
          message: `未知的节「## ${name}」（只有 ## manual / ## stats）`,
        });
        section = undefined;
        continue;
      }
      section = name;
      continue;
    }
    if (line.startsWith("## ")) {
      errors.push({ line: lineNo, message: `节标题格式不对（只认「## manual」/「## stats」）` });
      section = undefined;
      continue;
    }
    if (!line.startsWith("- ")) {
      errors.push({ line: lineNo, message: "无法解析的行（条目以「- 」开头，或以「## 」分节）" });
      continue;
    }
    if (!section) {
      errors.push({ line: lineNo, message: "条目不在任何节里（先写 ## manual 或 ## stats）" });
      continue;
    }
    const match = ENTRY_RE.exec(line);
    if (!match) {
      errors.push({
        line: lineNo,
        message:
          "条目格式不对（应为「- [manual] 正文〔依据: taskId, …〕」或「- [stats ISO时间] 正文〔依据: …〕」）",
      });
      continue;
    }
    const [, kind, tag, rawText, rawIds] = match;
    if (kind !== section) {
      errors.push({ line: lineNo, message: `条目种类 [${kind}] 与所在节「## ${section}」不一致` });
      continue;
    }
    const text = rawText!.trim();
    if (text === "") {
      errors.push({ line: lineNo, message: "条目正文是空的" });
      continue;
    }
    if (text.includes(EVIDENCE_MARK)) {
      errors.push({ line: lineNo, message: "正文里不许出现「〔依据」（会与依据标记混淆）" });
      continue;
    }
    const taskIds = rawIds!
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id !== "");
    if (taskIds.length === 0) {
      errors.push({ line: lineNo, message: "条目必须挂 taskId 依据（〔依据: …〕不能为空）" });
      continue;
    }
    const badId = taskIds.find((id) => !isSafeTaskId(id) || /\s/.test(id));
    if (badId !== undefined) {
      errors.push({ line: lineNo, message: `依据里的 taskId 不合法：「${badId}」` });
      continue;
    }
    let verifiedAt: number | undefined;
    if (tag !== undefined) {
      verifiedAt = Date.parse(tag);
      if (!Number.isFinite(verifiedAt)) {
        errors.push({ line: lineNo, message: `stats 条目的时间戳解析不了：「${tag}」` });
        continue;
      }
    }
    entries.push({
      kind: kind as "manual" | "stats",
      text,
      taskIds,
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, entries };
}

/**
 * 渲染整份 playbook.md。
 * stats 给了就在 stats 节头部写一行统计注释（记录数 / 组数）——
 * 注释不进条目、不影响 round-trip；不放时间戳：同样的记录刷两次，文件逐字节相同
 * （注入文本逐字节相同 ⇒ 孩子的前缀缓存才接得上）。
 */
export function renderPlaybook(
  entries: readonly PlaybookEntry[],
  stats?: { totalRecords: number; groups: readonly unknown[] },
): string {
  const manual = entries.filter((entry) => entry.kind === "manual");
  const statsEntries = entries.filter((entry) => entry.kind === "stats");
  const statsComment = stats
    ? `<!-- 统计自 ${stats.totalRecords} 条派发记录 · ${stats.groups.length} 组 -->\n`
    : "";
  return [
    "# pi-dispatch playbook",
    "",
    "<!-- 本文件由 playbook refresh 生成与重刷：## stats 节每次重刷覆盖；## manual 节由人维护，refresh 原样保留。 -->",
    "<!-- 条目格式：- [manual] 正文〔依据: taskId, …〕；- [stats ISO时间] 正文〔依据: …〕。每条必须挂 taskId 依据。 -->",
    "",
    "## manual",
    "",
    ...manual.map((entry) => `${renderEntry(entry)}\n`),
    "## stats",
    "",
    statsComment + statsEntries.map((entry) => `${renderEntry(entry)}\n`).join(""),
  ].join("\n");
}

/**
 * 按上限选条目：手动条目优先（保持文件里的顺序），统计条目按最近 verified 时间
 * 排（新的在前，没有 verified 时间的排最后）。
 * 整条截断不腰斩：放不下的整条进 dropped，后面的条目继续按序尝试。
 */
export function selectEntries(
  entries: readonly PlaybookEntry[],
  cap: Partial<PlaybookCap> = {},
): { selected: PlaybookEntry[]; dropped: PlaybookEntry[] } {
  const maxEntries = cap.maxEntries ?? DEFAULT_CAP.maxEntries;
  const maxChars = cap.maxChars ?? DEFAULT_CAP.maxChars;
  const manual = entries.filter((entry) => entry.kind === "manual");
  const stats = entries
    .filter((entry) => entry.kind === "stats")
    .sort((a, b) => (b.verifiedAt ?? 0) - (a.verifiedAt ?? 0));
  const selected: PlaybookEntry[] = [];
  const dropped: PlaybookEntry[] = [];
  let chars = 0;
  for (const entry of [...manual, ...stats]) {
    const lineChars = renderEntry(entry).length + 1; // +1：条目间的换行
    if (selected.length >= maxEntries || chars + lineChars > maxChars) {
      dropped.push(entry);
      continue;
    }
    selected.push(entry);
    chars += lineChars;
  }
  return { selected, dropped };
}
