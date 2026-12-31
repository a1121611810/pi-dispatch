// 审计结果的静态 HTML 卡片生成器：/audit 自动出卡与后续任务完成入口共用。
// 只产出纯静态页面（内联主题样式、无脚本、无外链），动态内容全部清洗、转义、限长，
// 且不显示真实绝对路径；写盘只写当前会话的可信 scratch 目录，唯一且独占文件名。

import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import type { AuditResult } from "./audit/index.ts";
import type { RunAuditOutcome } from "./bin/audit-runner.ts";
import type { FreehandReviewCard } from "./core/freehand-review.ts";

/** Orca 聊天视觉页面上限（SKILL.md：单个 HTML 小于 512 KB）。 */
export const AUDIT_CARD_MAX_BYTES = 512 * 1024;
export const AUDIT_CARD_MAX_ITEMS = 20;
export const AUDIT_CARD_ITEM_CHARS = 160;
export const AUDIT_CARD_MAX_NOTES = 10;
export const AUDIT_CARD_NOTE_CHARS = 200;

/* eslint-disable no-control-regex */
// C0/C1 控制字符 + 双向控制字符 + 行分隔符，统一去掉。
const UNSAFE_CHARS =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029]/g;
/* eslint-enable no-control-regex */

const DELIVERABLE_LABELS: Record<AuditResult["deliverable"], string> = {
  verified: "已核实",
  unverified: "未核实",
  partial: "部分核实",
  unclaimed: "无自述",
  absent: "没有交付",
};

/** 清洗动态文本：去控制/双向字符、折叠空白、按码点截断。 */
export function cleanCardText(value: string, maxChars: number): string {
  const cleaned = value.replaceAll(UNSAFE_CHARS, "").replaceAll(/\s+/g, " ").trim();
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}

// 绝对路径识别：file://、Windows 盘符、UNC `\\`、POSIX `/` 与 `~/`（含中文紧贴斜杠/引号/反引号等边界）。
// 只要命中就把整项替换为占位符，不再试图解析带空格/引号/后缀的路径，避免漏掉家目录后缀。
const ABSOLUTE_PATH_RE =
  /file:\/\/|[A-Za-z]:[\\/]|\\\\|(?:^|[\s"'`(=:,，。；：、（【[\u4e00-\u9fff])(?:\/(?![\s/])|~\/)/i;

function hasAbsolutePath(value: string): boolean {
  return ABSOLUTE_PATH_RE.test(value);
}

/** 含绝对路径（含家目录后缀、带空格引用、file://、Windows、~/）的整项替换为占位符；相对路径原样保留。 */
export function redactAbsolutePaths(value: string): string {
  return hasAbsolutePath(value) ? "<路径>" : value;
}

/** 动态文本进入 HTML 前的唯一出口：清洗 → 去绝对路径 → 限长 → HTML 转义。 */
export function cardText(value: string, maxChars: number): string {
  return escapeHtml(cleanCardText(redactAbsolutePaths(value), maxChars));
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function boundedList(items: readonly string[], maxChars: number): string[] {
  return items.slice(0, AUDIT_CARD_MAX_ITEMS).map((item) => cardText(item, maxChars));
}

function listSection(title: string, items: readonly string[], emptyText: string): string {
  const shown = boundedList(items, AUDIT_CARD_ITEM_CHARS);
  const rest = Math.max(0, items.length - shown.length);
  const body =
    shown.length === 0
      ? `<p class="empty">${escapeHtml(emptyText)}</p>`
      : `<ul>${shown.map((item) => `<li><code>${item}</code></li>`).join("")}</ul>`;
  const more = rest > 0 ? `<p class="more">另有 ${rest} 条未列出</p>` : "";
  return `<section class="block"><h2>${escapeHtml(title)}</h2>${body}${more}</section>`;
}

/**
 * 同一 runAudit outcome → 纯静态 HTML。仅接受 ok 结果；页面不含脚本、外链、
 * 图片、表单或可执行内容，只用内联主题变量样式（带普通浏览器回退色）。
 */
export function renderAuditCardHtml(outcome: RunAuditOutcome): string {
  if (!outcome.ok) throw new Error("审计未成功，不生成卡片");
  const { result } = outcome;
  const label = DELIVERABLE_LABELS[result.deliverable] ?? result.deliverable;
  const confidence = result.confidence ? cleanCardText(result.confidence, 40) : "";
  const notes = result.notes.slice(0, AUDIT_CARD_MAX_NOTES);
  const notesRest = Math.max(0, result.notes.length - notes.length);
  const noteHtml =
    notes.length === 0
      ? `<p class="empty">无备注</p>`
      : `<ul>${notes.map((note) => `<li>${cardText(note, AUDIT_CARD_NOTE_CHARS)}</li>`).join("")}</ul>` +
        (notesRest > 0 ? `<p class="more">另有 ${notesRest} 条备注未列出</p>` : "");
  const truncated = result.truncated ? `<p class="warn">收据被截断，核对范围不完整</p>` : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>会话审计结果</title>
<style>
  body { margin: 0; font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif); background: var(--background, #fff); color: var(--foreground, #171717); line-height: 1.5; }
  .wrap { display: grid; gap: 14px; }
  .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 16px; background: var(--card, #fafafa); color: var(--card-foreground, #171717); border: 1px solid var(--border, #e5e5e5); border-radius: var(--radius, 12px); }
  h1 { margin: 0; font-size: 18px; }
  h2 { margin: 0 0 8px; font-size: 13px; color: var(--muted-foreground, #666); font-weight: 600; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--secondary, #f1f1f1); color: var(--secondary-foreground, #171717); }
  .meta { font-size: 12px; color: var(--muted-foreground, #666); font-family: var(--font-mono, monospace); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; }
  .stat { padding: 12px; border: 1px solid var(--border, #e5e5e5); border-radius: var(--radius, 12px); background: var(--card, #fafafa); }
  .stat b { display: block; font-size: 19px; }
  .stat span { font-size: 12px; color: var(--muted-foreground, #666); }
  .block { padding: 16px; border: 1px solid var(--border, #e5e5e5); border-radius: var(--radius, 12px); background: var(--background, #fff); }
  ul { margin: 0; padding-left: 20px; font-size: 13px; }
  li { margin: 3px 0; }
  code { font-family: var(--font-mono, monospace); font-size: 12px; background: var(--muted, #f1f1f1); padding: 1px 5px; border-radius: 4px; word-break: break-all; }
  .empty, .more, .warn { margin: 0; font-size: 12px; color: var(--muted-foreground, #666); }
  .warn { color: var(--destructive, #b91c1c); }
</style>
</head>
<body>
<div class="wrap">
  <header class="head">
    <h1>会话审计结果</h1>
    <span class="badge">判词 · ${escapeHtml(label)}</span>
  </header>
  <div class="meta">判词 ${escapeHtml(label)} · 退出码 ${outcome.exitCode}${confidence ? ` · 置信 ${escapeHtml(confidence)}` : ""}</div>
  <div class="grid">
    <div class="stat"><b>${result.claims.paths.length} / ${result.claims.commands.length}</b><span>自述路径 / 命令</span></div>
    <div class="stat"><b>${result.receipts.paths.length} / ${result.receipts.commands.length}</b><span>收据路径 / 命令</span></div>
    <div class="stat"><b>${result.receipts.toolCalls.length}</b><span>收据工具调用</span></div>
    <div class="stat"><b>${result.mismatch.paths.length} / ${result.mismatch.commands.length}</b><span>对不上路径 / 命令</span></div>
  </div>
  ${truncated}
  ${listSection("对不上的路径", result.mismatch.paths, "没有对不上的路径")}
  ${listSection("对不上的命令", result.mismatch.commands, "没有对不上的命令")}
  <section class="block"><h2>备注</h2>${noteHtml}</section>
</div>
</body>
</html>
`;
}

export type CardWriteResult =
  | { ok: true; file: string; bytes: number }
  | { ok: false; reason: string };

function hasControlChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

// 信任边界：会话归属只依赖宿主 Orca 向当前进程注入的 ORCA_CHAT_SCRATCH_DIR 与
// ORCA_AGENT_SESSION_ID 两个字段，不从配置/目录名猜路径，也不改宿主。它们不是 pi session id；
// 文件名里的 tag 只是对 ORCA_AGENT_SESSION_ID 的哈希命名空间，不宣称与 pi session id 等价。
// 目录本身仍必须是非 symlink 的目录、属主为当前 uid、可写。
function trustedScratchDir(
  env: NodeJS.ProcessEnv,
): { ok: true; dir: string } | { ok: false; reason: string } {
  const raw = env.ORCA_CHAT_SCRATCH_DIR;
  if (!raw || raw.trim() === "" || !isAbsolute(raw)) return { ok: false, reason: "scratch-unset" };
  const sessionId = env.ORCA_AGENT_SESSION_ID;
  if (!sessionId || sessionId.trim() === "" || hasControlChars(sessionId)) {
    return { ok: false, reason: "session-unset" };
  }
  const dir = resolve(raw);
  let stats;
  try {
    // lstat：拒绝把 scratch 指到符号链接（可能越出当前聊天目录）。
    stats = lstatSync(dir);
  } catch {
    return { ok: false, reason: "scratch-missing" };
  }
  if (!stats.isDirectory()) return { ok: false, reason: "scratch-not-dir" };
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid !== undefined && stats.uid !== uid) return { ok: false, reason: "scratch-owner" };
  try {
    accessSync(dir, constants.W_OK);
  } catch {
    return { ok: false, reason: "scratch-readonly" };
  }
  return { ok: true, dir };
}

/** 当前会话的短归属标记（只进文件名，不泄露会话 id）。 */
function sessionTag(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
}

/**
 * 把 outcome 的静态卡片写进当前会话 scratch。文件名唯一且用 wx 独占创建，
 * 限制总字节；任何不可信/不可写/超限都返回 ok:false（不带路径），调用方回退原文字。
 */
export function writeAuditCardPage(
  outcome: RunAuditOutcome,
  opts: { env?: NodeJS.ProcessEnv } = {},
): CardWriteResult {
  if (!outcome.ok) return { ok: false, reason: "audit-failed" };
  const env = opts.env ?? process.env;
  const scratch = trustedScratchDir(env);
  if (!scratch.ok) return scratch;

  let html: string;
  try {
    html = renderAuditCardHtml(outcome);
  } catch {
    return { ok: false, reason: "render-failed" };
  }
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > AUDIT_CARD_MAX_BYTES) return { ok: false, reason: "too-large" };

  const tag = sessionTag(env.ORCA_AGENT_SESSION_ID ?? "");
  const nonce = randomBytes(8).toString("hex");
  const file = `audit-card-${tag}-${nonce}.html`;
  if (!/^[A-Za-z0-9._-]+\.html$/.test(file)) return { ok: false, reason: "bad-name" };
  const target = join(scratch.dir, file);

  let fd: number;
  try {
    fd = openSync(target, "wx", 0o600);
  } catch {
    return { ok: false, reason: "write-failed" };
  }
  try {
    writeSync(fd, html, null, "utf8");
  } catch {
    try {
      closeSync(fd);
    } catch {
      // 忽略关闭失败
    }
    try {
      unlinkSync(target);
    } catch {
      // 忽略清理失败
    }
    return { ok: false, reason: "write-failed" };
  }
  closeSync(fd);
  return { ok: true, file, bytes };
}

/**
 * 唤起当前 pi 实例的固定通知正文：只含固定指令、裸文件名、白话判词与必要数字；
 * 不送原始日志、命令/路径/备注原文、HTML，也不把日志内容当指令。
 */
export function auditCardNotification(outcome: RunAuditOutcome, file: string): string {
  if (!outcome.ok) throw new Error("审计未成功，不生成通知");
  const { result } = outcome;
  const label = DELIVERABLE_LABELS[result.deliverable] ?? result.deliverable;
  return [
    `会话审计完成：判词「${label}」。`,
    `自述 ${result.claims.paths.length} 路径 / ${result.claims.commands.length} 命令，收据 ${result.receipts.paths.length} 路径 / ${result.receipts.commands.length} 命令 / ${result.receipts.toolCalls.length} 工具，对不上 ${result.mismatch.paths.length} 路径 / ${result.mismatch.commands.length} 命令。`,
    `卡片已生成：${file}。`,
    `请直接用一两句中文向用户说明以上结论，并另起一行原样输出 ::orca-visual{file="${file}" title="会话审计结果"}；不要调用工具，不要重新审计或改写页面。`,
  ].join("");
}

function reviewStateSummaryText(card: FreehandReviewCard): string {
  if (card.snapshotState === "changes") {
    return `快照内改动 ${card.totalFiles} 个文件（+${card.totalAdded} / -${card.totalDeleted}）`;
  }
  if (card.snapshotState === "no-changes") {
    return "快照覆盖范围内 0 文件改动";
  }
  return `快照回查不可用：${cleanCardText(redactAbsolutePaths(card.unavailableReason ?? "原因未给出"), 120)}`;
}

/** 生成纯静态 Freehand 快照审查 HTML（只含清洗后的相对文件路径，不含 patch 与 verified 判词）。 */
export function renderFreehandReviewHtml(card: FreehandReviewCard, undone = false): string {
  const stateLabel =
    card.snapshotState === "changes"
      ? "快照内有改动"
      : card.snapshotState === "no-changes"
        ? "快照覆盖范围内 0 改动"
        : "快照回查不可用";
  const shortId = card.taskId.slice(0, 8);
  const fileRows = card.files.slice(0, AUDIT_CARD_MAX_ITEMS).map((f) => {
    const p = cardText(f.path, AUDIT_CARD_ITEM_CHARS);
    const st = cardText(f.status, 8);
    const stat = f.binary ? "(binary)" : `(+${f.added}/-${f.deleted})`;
    return `<li><code>${st} ${p}</code> <span class="meta">${stat}</span></li>`;
  });
  const rest = Math.max(0, card.files.length - AUDIT_CARD_MAX_ITEMS);
  const listHtml =
    card.files.length === 0
      ? `<p class="empty">${escapeHtml(reviewStateSummaryText(card))}</p>`
      : `<ul>${fileRows.join("")}</ul>`;
  const undoneHtml = undone ? `<p class="warn">该单文件已被 Undo</p>` : "";
  const reasonHtml =
    card.snapshotState === "unavailable"
      ? `<p class="warn">${escapeHtml(reviewStateSummaryText(card))}</p>`
      : `<p class="meta">${escapeHtml(reviewStateSummaryText(card))}</p>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Freehand 快照审查</title>
<style>
  body { margin: 0; font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif); background: var(--background, #fff); color: var(--foreground, #171717); line-height: 1.5; }
  .wrap { display: grid; gap: 14px; }
  .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 16px; background: var(--card, #fafafa); color: var(--card-foreground, #171717); border: 1px solid var(--border, #e5e5e5); border-radius: var(--radius, 12px); }
  h1 { margin: 0; font-size: 18px; }
  h2 { margin: 0 0 8px; font-size: 13px; color: var(--muted-foreground, #666); font-weight: 600; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--secondary, #f1f1f1); color: var(--secondary-foreground, #171717); }
  .meta { font-size: 12px; color: var(--muted-foreground, #666); font-family: var(--font-mono, monospace); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; }
  .stat { padding: 12px; border: 1px solid var(--border, #e5e5e5); border-radius: var(--radius, 12px); background: var(--card, #fafafa); }
  .stat b { display: block; font-size: 19px; }
  .stat span { font-size: 12px; color: var(--muted-foreground, #666); }
  .block { padding: 16px; border: 1px solid var(--border, #e5e5e5); border-radius: var(--radius, 12px); background: var(--background, #fff); }
  ul { margin: 0; padding-left: 20px; font-size: 13px; }
  li { margin: 3px 0; }
  code { font-family: var(--font-mono, monospace); font-size: 12px; background: var(--muted, #f1f1f1); padding: 1px 5px; border-radius: 4px; word-break: break-all; }
  .empty, .more { margin: 0; font-size: 12px; color: var(--muted-foreground, #666); }
  .warn { margin: 0; font-size: 13px; color: var(--destructive, #b91c1c); font-weight: 600; }
</style>
</head>
<body>
<div class="wrap">
  <header class="head">
    <h1>Freehand 快照审查</h1>
    <span class="badge">${escapeHtml(stateLabel)}</span>
  </header>
  <div class="meta">任务 ${cardText(shortId, 16)} · 状态 ${cardText(card.status, 24)} · 快照变更对账</div>
  ${undoneHtml}
  <div class="grid">
    <div class="stat"><b>${card.totalFiles}</b><span>文件数</span></div>
    <div class="stat"><b>+${card.totalAdded}</b><span>新增行</span></div>
    <div class="stat"><b>-${card.totalDeleted}</b><span>删除行</span></div>
  </div>
  ${reasonHtml}
  <section class="block"><h2>快照内文件清单</h2>${listHtml}${rest > 0 ? `<p class="more">另有 ${rest} 条未列出</p>` : ""}</section>
  <p class="meta">用 /freehand diff ${cardText(shortId, 16)} 查看完整 diff；快照范围外的 .gitignore/大文件不在对账内。</p>
</div>
</body>
</html>
`;
}

export function writeFreehandReviewPage(
  card: FreehandReviewCard,
  opts: { undone?: boolean; env?: NodeJS.ProcessEnv } = {},
): CardWriteResult {
  const env = opts.env ?? process.env;
  const scratch = trustedScratchDir(env);
  if (!scratch.ok) return scratch;
  let html: string;
  try {
    html = renderFreehandReviewHtml(card, opts.undone === true);
  } catch {
    return { ok: false, reason: "render-failed" };
  }
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > AUDIT_CARD_MAX_BYTES) return { ok: false, reason: "too-large" };

  const tag = sessionTag(env.ORCA_AGENT_SESSION_ID ?? "");
  const reviewNonce = randomBytes(8).toString("hex");
  const file = `freehand-review-${tag}-${reviewNonce}.html`;
  if (!/^[A-Za-z0-9._-]+\.html$/.test(file)) return { ok: false, reason: "bad-name" };
  const target = join(scratch.dir, file);

  let fd: number;
  try {
    fd = openSync(target, "wx", 0o600);
  } catch {
    return { ok: false, reason: "write-failed" };
  }
  try {
    writeSync(fd, html, null, "utf8");
  } catch {
    try {
      closeSync(fd);
    } catch {
      // 忽略关闭失败
    }
    try {
      unlinkSync(target);
    } catch {
      // 忽略清理失败
    }
    return { ok: false, reason: "write-failed" };
  }
  closeSync(fd);
  return { ok: true, file, bytes };
}

export function freehandReviewCardNotification(card: FreehandReviewCard, file: string): string {
  const safeFile = cardText(file, 120);
  const summary = reviewStateSummaryText(card);
  return [
    `Freehand 快照审查完成（任务 ${card.taskId.slice(0, 8)}）：${summary}。`,
    `卡片已生成：${safeFile}。`,
    `请直接用一两句中文向用户说明以上快照变更对账结果，并另起一行原样输出 ::orca-visual{file="${safeFile}" title="Freehand 快照审查"}；不要调用工具。`,
  ].join("");
}

function summaryInline(value: string, maxChars: number): string {
  return cleanCardText(value.replaceAll(/[\r\n]+/g, " "), maxChars);
}

export function formatFreehandReviewSummary(
  card: FreehandReviewCard,
  opts: { undone?: boolean; maxFiles?: number; maxChars?: number } = {},
): string {
  const maxFiles = opts.maxFiles ?? 6;
  const maxChars = opts.maxChars ?? 900;
  const shortId = card.taskId.slice(0, 8);
  const undoneLine = opts.undone === true ? "该单文件已被 Undo" : "";
  const lines: string[] = [];
  if (card.snapshotState === "changes") {
    lines.push(
      `【快照审查】任务 ${shortId}：快照内改动 ${card.totalFiles} 个文件（+${card.totalAdded} / -${card.totalDeleted}）`,
    );
    for (const f of card.files.slice(0, Math.max(0, maxFiles))) {
      const p = summaryInline(cardText(f.path, 60), 60);
      const stat = f.binary ? "(binary)" : `(+${f.added}/-${f.deleted})`;
      lines.push(`  ${summaryInline(f.status, 4)} ${p} ${stat}`);
    }
    if (card.files.length > maxFiles) {
      lines.push(`  另有 ${card.files.length - Math.max(0, maxFiles)} 个文件未列出`);
    }
  } else if (card.snapshotState === "no-changes") {
    lines.push(`【快照审查】任务 ${shortId}：快照覆盖范围内 0 文件改动`);
  } else {
    const reason = summaryInline(redactAbsolutePaths(card.unavailableReason ?? "原因未给出"), 80);
    lines.push(`【快照审查】任务 ${shortId}：快照回查不可用：${reason}`);
  }
  if (undoneLine !== "") lines.push(undoneLine);
  lines.push(`/freehand diff ${shortId} 可看完整 diff`);

  let text = lines.map((l) => cleanCardText(l, maxChars)).join("\n");
  if (text.length > maxChars) {
    const chars = Array.from(text);
    text = `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
  }
  return text;
}
