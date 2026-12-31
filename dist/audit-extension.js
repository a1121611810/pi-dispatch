import { accessSync, closeSync, constants, copyFileSync, createReadStream, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import * as nodePath from "node:path";
import path, { basename, dirname, isAbsolute, join, posix as posix$1, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import * as posix from "node:path/posix";
import { spawn } from "node:child_process";
const UNSAFE_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029]/g;
const DELIVERABLE_LABELS = {
	verified: "已核实",
	unverified: "未核实",
	partial: "部分核实",
	unclaimed: "无自述",
	absent: "没有交付"
};
/** 清洗动态文本：去控制/双向字符、折叠空白、按码点截断。 */
function cleanCardText(value, maxChars) {
	const cleaned = value.replaceAll(UNSAFE_CHARS, "").replaceAll(/\s+/g, " ").trim();
	const chars = Array.from(cleaned);
	if (chars.length <= maxChars) return cleaned;
	return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}
const ABSOLUTE_PATH_RE$1 = /file:\/\/|[A-Za-z]:[\\/]|\\\\|(?:^|[\s"'`(=:,，。；：、（【[\u4e00-\u9fff])(?:\/(?![\s/])|~\/)/i;
function hasAbsolutePath(value) {
	return ABSOLUTE_PATH_RE$1.test(value);
}
/** 含绝对路径（含家目录后缀、带空格引用、file://、Windows、~/）的整项替换为占位符；相对路径原样保留。 */
function redactAbsolutePaths(value) {
	return hasAbsolutePath(value) ? "<路径>" : value;
}
/** 动态文本进入 HTML 前的唯一出口：清洗 → 去绝对路径 → 限长 → HTML 转义。 */
function cardText(value, maxChars) {
	return escapeHtml(cleanCardText(redactAbsolutePaths(value), maxChars));
}
function escapeHtml(value) {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;").replaceAll("'", "&#39;");
}
function boundedList(items, maxChars) {
	return items.slice(0, 20).map((item) => cardText(item, maxChars));
}
function listSection(title, items, emptyText) {
	const shown = boundedList(items, 160);
	const rest = Math.max(0, items.length - shown.length);
	const body = shown.length === 0 ? `<p class="empty">${escapeHtml(emptyText)}</p>` : `<ul>${shown.map((item) => `<li><code>${item}</code></li>`).join("")}</ul>`;
	const more = rest > 0 ? `<p class="more">另有 ${rest} 条未列出</p>` : "";
	return `<section class="block"><h2>${escapeHtml(title)}</h2>${body}${more}</section>`;
}
/**
* 同一 runAudit outcome → 纯静态 HTML。仅接受 ok 结果；页面不含脚本、外链、
* 图片、表单或可执行内容，只用内联主题变量样式（带普通浏览器回退色）。
*/
function renderAuditCardHtml(outcome) {
	if (!outcome.ok) throw new Error("审计未成功，不生成卡片");
	const { result } = outcome;
	const label = DELIVERABLE_LABELS[result.deliverable] ?? result.deliverable;
	const confidence = result.confidence ? cleanCardText(result.confidence, 40) : "";
	const notes = result.notes.slice(0, 10);
	const notesRest = Math.max(0, result.notes.length - notes.length);
	const noteHtml = notes.length === 0 ? `<p class="empty">无备注</p>` : `<ul>${notes.map((note) => `<li>${cardText(note, 200)}</li>`).join("")}</ul>` + (notesRest > 0 ? `<p class="more">另有 ${notesRest} 条备注未列出</p>` : "");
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
function hasControlChars(value) {
	for (const ch of value) {
		const code = ch.codePointAt(0) ?? 0;
		if (code < 32 || code === 127) return true;
	}
	return false;
}
function trustedScratchDir(env) {
	const raw = env.ORCA_CHAT_SCRATCH_DIR;
	if (!raw || raw.trim() === "" || !isAbsolute(raw)) return {
		ok: false,
		reason: "scratch-unset"
	};
	const sessionId = env.ORCA_AGENT_SESSION_ID;
	if (!sessionId || sessionId.trim() === "" || hasControlChars(sessionId)) return {
		ok: false,
		reason: "session-unset"
	};
	const dir = resolve(raw);
	let stats;
	try {
		stats = lstatSync(dir);
	} catch {
		return {
			ok: false,
			reason: "scratch-missing"
		};
	}
	if (!stats.isDirectory()) return {
		ok: false,
		reason: "scratch-not-dir"
	};
	const uid = typeof process.getuid === "function" ? process.getuid() : void 0;
	if (uid !== void 0 && stats.uid !== uid) return {
		ok: false,
		reason: "scratch-owner"
	};
	try {
		accessSync(dir, constants.W_OK);
	} catch {
		return {
			ok: false,
			reason: "scratch-readonly"
		};
	}
	return {
		ok: true,
		dir
	};
}
/** 当前会话的短归属标记（只进文件名，不泄露会话 id）。 */
function sessionTag(sessionId) {
	return createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
}
/**
* 把 outcome 的静态卡片写进当前会话 scratch。文件名唯一且用 wx 独占创建，
* 限制总字节；任何不可信/不可写/超限都返回 ok:false（不带路径），调用方回退原文字。
*/
function writeAuditCardPage(outcome, opts = {}) {
	if (!outcome.ok) return {
		ok: false,
		reason: "audit-failed"
	};
	const env = opts.env ?? process.env;
	const scratch = trustedScratchDir(env);
	if (!scratch.ok) return scratch;
	let html;
	try {
		html = renderAuditCardHtml(outcome);
	} catch {
		return {
			ok: false,
			reason: "render-failed"
		};
	}
	const bytes = Buffer.byteLength(html, "utf8");
	if (bytes > 524288) return {
		ok: false,
		reason: "too-large"
	};
	const file = `audit-card-${sessionTag(env.ORCA_AGENT_SESSION_ID ?? "")}-${randomBytes(8).toString("hex")}.html`;
	if (!/^[A-Za-z0-9._-]+\.html$/.test(file)) return {
		ok: false,
		reason: "bad-name"
	};
	const target = join(scratch.dir, file);
	let fd;
	try {
		fd = openSync(target, "wx", 384);
	} catch {
		return {
			ok: false,
			reason: "write-failed"
		};
	}
	try {
		writeSync(fd, html, null, "utf8");
	} catch {
		try {
			closeSync(fd);
		} catch {}
		try {
			unlinkSync(target);
		} catch {}
		return {
			ok: false,
			reason: "write-failed"
		};
	}
	closeSync(fd);
	return {
		ok: true,
		file,
		bytes
	};
}
/**
* 唤起当前 pi 实例的固定通知正文：只含固定指令、裸文件名、白话判词与必要数字；
* 不送原始日志、命令/路径/备注原文、HTML，也不把日志内容当指令。
*/
function auditCardNotification(outcome, file) {
	if (!outcome.ok) throw new Error("审计未成功，不生成通知");
	const { result } = outcome;
	return [
		`会话审计完成：判词「${DELIVERABLE_LABELS[result.deliverable] ?? result.deliverable}」。`,
		`自述 ${result.claims.paths.length} 路径 / ${result.claims.commands.length} 命令，收据 ${result.receipts.paths.length} 路径 / ${result.receipts.commands.length} 命令 / ${result.receipts.toolCalls.length} 工具，对不上 ${result.mismatch.paths.length} 路径 / ${result.mismatch.commands.length} 命令。`,
		`卡片已生成：${file}。`,
		`请直接用一两句中文向用户说明以上结论，并另起一行原样输出 ::orca-visual{file="${file}" title="会话审计结果"}；不要调用工具，不要重新审计或改写页面。`
	].join("");
}
function reviewStateSummaryText(card) {
	if (card.snapshotState === "changes") return `快照内改动 ${card.totalFiles} 个文件（+${card.totalAdded} / -${card.totalDeleted}）`;
	if (card.snapshotState === "no-changes") return "快照覆盖范围内 0 文件改动";
	return `快照回查不可用：${cleanCardText(redactAbsolutePaths(card.unavailableReason ?? "原因未给出"), 120)}`;
}
/** 生成纯静态 Freehand 快照审查 HTML（只含清洗后的相对文件路径，不含 patch 与 verified 判词）。 */
function renderFreehandReviewHtml(card, undone = false) {
	const stateLabel = card.snapshotState === "changes" ? "快照内有改动" : card.snapshotState === "no-changes" ? "快照覆盖范围内 0 改动" : "快照回查不可用";
	const shortId = card.taskId.slice(0, 8);
	const fileRows = card.files.slice(0, 20).map((f) => {
		const p = cardText(f.path, 160);
		return `<li><code>${cardText(f.status, 8)} ${p}</code> <span class="meta">${f.binary ? "(binary)" : `(+${f.added}/-${f.deleted})`}</span></li>`;
	});
	const rest = Math.max(0, card.files.length - 20);
	const listHtml = card.files.length === 0 ? `<p class="empty">${escapeHtml(reviewStateSummaryText(card))}</p>` : `<ul>${fileRows.join("")}</ul>`;
	const undoneHtml = undone ? `<p class="warn">该单文件已被 Undo</p>` : "";
	const reasonHtml = card.snapshotState === "unavailable" ? `<p class="warn">${escapeHtml(reviewStateSummaryText(card))}</p>` : `<p class="meta">${escapeHtml(reviewStateSummaryText(card))}</p>`;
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
function writeFreehandReviewPage(card, opts = {}) {
	const env = opts.env ?? process.env;
	const scratch = trustedScratchDir(env);
	if (!scratch.ok) return scratch;
	let html;
	try {
		html = renderFreehandReviewHtml(card, opts.undone === true);
	} catch {
		return {
			ok: false,
			reason: "render-failed"
		};
	}
	const bytes = Buffer.byteLength(html, "utf8");
	if (bytes > 524288) return {
		ok: false,
		reason: "too-large"
	};
	const file = `freehand-review-${sessionTag(env.ORCA_AGENT_SESSION_ID ?? "")}-${randomBytes(8).toString("hex")}.html`;
	if (!/^[A-Za-z0-9._-]+\.html$/.test(file)) return {
		ok: false,
		reason: "bad-name"
	};
	const target = join(scratch.dir, file);
	let fd;
	try {
		fd = openSync(target, "wx", 384);
	} catch {
		return {
			ok: false,
			reason: "write-failed"
		};
	}
	try {
		writeSync(fd, html, null, "utf8");
	} catch {
		try {
			closeSync(fd);
		} catch {}
		try {
			unlinkSync(target);
		} catch {}
		return {
			ok: false,
			reason: "write-failed"
		};
	}
	closeSync(fd);
	return {
		ok: true,
		file,
		bytes
	};
}
function freehandReviewCardNotification(card, file) {
	const safeFile = cardText(file, 120);
	const summary = reviewStateSummaryText(card);
	return [
		`Freehand 快照审查完成（任务 ${card.taskId.slice(0, 8)}）：${summary}。`,
		`卡片已生成：${safeFile}。`,
		`请直接用一两句中文向用户说明以上快照变更对账结果，并另起一行原样输出 ::orca-visual{file="${safeFile}" title="Freehand 快照审查"}；不要调用工具。`
	].join("");
}
function summaryInline(value, maxChars) {
	return cleanCardText(value.replaceAll(/[\r\n]+/g, " "), maxChars);
}
function formatFreehandReviewSummary(card, opts = {}) {
	const maxFiles = opts.maxFiles ?? 6;
	const maxChars = opts.maxChars ?? 900;
	const shortId = card.taskId.slice(0, 8);
	const undoneLine = opts.undone === true ? "该单文件已被 Undo" : "";
	const lines = [];
	if (card.snapshotState === "changes") {
		lines.push(`【快照审查】任务 ${shortId}：快照内改动 ${card.totalFiles} 个文件（+${card.totalAdded} / -${card.totalDeleted}）`);
		for (const f of card.files.slice(0, Math.max(0, maxFiles))) {
			const p = summaryInline(cardText(f.path, 60), 60);
			const stat = f.binary ? "(binary)" : `(+${f.added}/-${f.deleted})`;
			lines.push(`  ${summaryInline(f.status, 4)} ${p} ${stat}`);
		}
		if (card.files.length > maxFiles) lines.push(`  另有 ${card.files.length - Math.max(0, maxFiles)} 个文件未列出`);
	} else if (card.snapshotState === "no-changes") lines.push(`【快照审查】任务 ${shortId}：快照覆盖范围内 0 文件改动`);
	else {
		const reason = summaryInline(redactAbsolutePaths(card.unavailableReason ?? "原因未给出"), 80);
		lines.push(`【快照审查】任务 ${shortId}：快照回查不可用：${reason}`);
	}
	if (undoneLine !== "") lines.push(undoneLine);
	lines.push(`/freehand diff ${shortId} 可看完整 diff`);
	let text = lines.map((l) => cleanCardText(l, maxChars)).join("\n");
	if (text.length > maxChars) text = `${Array.from(text).slice(0, Math.max(0, maxChars - 1)).join("")}…`;
	return text;
}
// src/core/match.ts
/**
* 交付核对：自述的路径和收据里的路径是不是同一个文件。
* 给了绝对 cwd 时两边都按 cwd resolve 后精确相等（离线审计恒走此分支）；
* 未给 cwd 的两参旧调用保留分隔符对齐后缀口径，供在线兼容调用方使用。
*/
function pathMatches(claim, path, cwd) {
	if (typeof cwd === "string" && posix$1.isAbsolute(cwd)) {
		const clean = (value) => value.trim().replaceAll("\\", "/");
		return posix$1.resolve(cwd, clean(claim)) === posix$1.resolve(cwd, clean(path));
	}
	return claim === path || path.endsWith(`/${claim}`) || claim.endsWith(`/${path}`);
}
/**
* 扫一遍命令串，切成段并标出每段「整条成功时能否推出它成功」。引号和反斜杠按 shell 的意思处理：
* 引号内的分隔符不切、`\"` 不是闭合引号（否则 `echo "x\" && pnpm test"` 会被切出
* 一段干净的 pnpm test）。`&` 紧邻 `>` 是重定向（2>&1 / &>log），不算控制符。
*
* 信任按 shell 的优先级建树后**自顶向下**传播——`|` 最高，`&&`/`||` 同级左结合，
* `;`/`&`/未加引号换行最低：
*   And(l,r)           ⇒ 两边都可推（`a && b` 成功 ⇒ a、b 都成功）
*   Or(l,r)            ⇒ 两边都不可推（`a || b` 成功只说明「至少一边」，另一条可能根本没跑）
*   Seq(l,r)/Pipe(l,r) ⇒ 只有右边可推；左边的成败被整条退出码掩掉
* 父节点不可推时，整棵子树一律不可推。观测侧不按换行切——heredoc 正文留在 cat 段里，
* 段首对不上声称命令。
*/
function scanCommand(command, splitNewlines) {
	const stages = [];
	const raws = [];
	const seps = [];
	let quote = null;
	const hasHeredoc = command.includes("<<");
	let current = "";
	let stageStart = 0;
	const takeTokens = () => {
		const tokens = current.trim().replaceAll(/\s+/g, " ").split(" ").filter(Boolean);
		while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
		current = "";
		return tokens;
	};
	const closeStage = (end) => {
		const tokens = takeTokens();
		if (tokens.length > 0) {
			stages.push(tokens);
			raws.push(command.slice(stageStart, end));
		}
		stageStart = end;
	};
	const pushSep = (sep, at) => {
		closeStage(at);
		if (stages.length > 0 && seps.length === stages.length - 1) seps.push(sep);
		stageStart = at + 1;
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote !== null) {
			current += ch;
			if (ch === "\\" && i + 1 < command.length) {
				current += command[++i];
				continue;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			current += ch + command[++i];
			continue;
		}
		if (ch === "\"" || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		const next = command[i + 1];
		if (ch === "\n" || ch === "\r") {
			if (splitNewlines || !hasHeredoc) pushSep("seq", i);
			else current += " ";
			continue;
		}
		if (ch === "&" && next === "&") {
			pushSep("and", i);
			stageStart = i + 2;
			i++;
			continue;
		}
		if (ch === "&") {
			if (command[i - 1] === ">" || next === ">") {
				current += ch;
				continue;
			}
			pushSep("seq", i);
			continue;
		}
		if (ch === "|" && next === "|") {
			pushSep("or", i);
			stageStart = i + 2;
			i++;
			continue;
		}
		if (ch === "|") {
			pushSep("pipe", i);
			continue;
		}
		if (ch === ";") {
			pushSep("seq", i);
			continue;
		}
		current += ch;
	}
	closeStage(command.length);
	while (seps.length > 0 && seps.length >= stages.length) seps.pop();
	if (stages.length === 0) return [];
	const PREC = {
		pipe: 3,
		and: 2,
		or: 2,
		seq: 1
	};
	let cursor = 0;
	const parseExpr = (minPrec) => {
		let left = { leaf: cursor };
		while (cursor < seps.length) {
			const op = seps[cursor];
			if (PREC[op] < minPrec) break;
			cursor++;
			left = {
				op,
				l: left,
				r: parseExpr(PREC[op] + 1)
			};
		}
		return left;
	};
	const tree = parseExpr(1);
	const known = stages.map(() => false);
	const failed = stages.map(() => false);
	const markAll = (node, value) => {
		if ("leaf" in node) known[node.leaf] = value;
		else {
			markAll(node.l, value);
			markAll(node.r, value);
		}
	};
	const failAll = (node, value) => {
		if ("leaf" in node) failed[node.leaf] = value;
		else {
			failAll(node.l, value);
			failAll(node.r, value);
		}
	};
	const markFail = (node, trusted) => {
		if (!trusted) {
			failAll(node, false);
			return;
		}
		if ("leaf" in node) {
			failed[node.leaf] = true;
			return;
		}
		if (node.op === "and") {
			failAll(node.l, false);
			failAll(node.r, false);
			return;
		}
		if (node.op === "or") {
			failAll(node.l, true);
			failAll(node.r, true);
			return;
		}
		if (node.op === "pipe") {
			failAll(node.l, false);
			failAll(node.r, false);
			return;
		}
		failAll(node.l, false);
		markFail(node.r, true);
	};
	const mark = (node, trusted) => {
		if (!trusted) {
			markAll(node, false);
			return;
		}
		if ("leaf" in node) {
			known[node.leaf] = true;
			return;
		}
		if (node.op === "and") {
			mark(node.l, true);
			mark(node.r, true);
			return;
		}
		if (node.op === "or") {
			markAll(node.l, false);
			markAll(node.r, false);
			return;
		}
		mark(node.l, false);
		mark(node.r, true);
	};
	mark(tree, true);
	markFail(tree, true);
	if (/pipefail/.test(command)) failAll(tree, false);
	return stages.map((tokens, index) => ({
		tokens,
		known: known[index] === true,
		failed: failed[index] === true,
		raw: raws[index]
	}));
}
/**
* 这条命令的成败有没有被掩码（`;` `|` `||` 后台 `&` 未加引号的换行）。
* 直接复用扫描器的结论——两处各写一遍扫描器是上一轮漂移的根因。
*/
function hasMaskingSeparator(command) {
	return scanCommand(command, false).some((seg) => !seg.known);
}
/**
* 两个 token 是否同一个。观测侧可能被截断（带 …），那时按前缀认；
* **自述侧只有自己也被截断**（超过报告上限、由 normalizeReport 打的 …）才当通配——
* 否则 `verified:[{command:"…"}]` 能命中任意一条观测，一条 ls 就换到「已核对」。
*/
function tokensEquivalent(claimTok, obsTok, claimTruncated) {
	if (claimTok === obsTok) return true;
	if (obsTok.endsWith("…")) return claimTok.startsWith(obsTok.slice(0, -1));
	if (claimTruncated && claimTok.endsWith("…")) return obsTok.startsWith(claimTok.slice(0, -1));
	return false;
}
/**
* 自述的一段 vs 观测的一段。
* 自述 token 要按序出现，中间只许夹旗标**及其值**（值被吃掉，不能反手当自述 token，
* 否则 `npm --prefix test install` 能满足声称的 `npm test`）。
* 观测比自述多出来的尾巴（--coverage 之类）放行。
*/
function segmentsMatch(claim, observed, claimTruncated) {
	if (claim.length === 0) return false;
	let j = 0;
	let afterFlag = false;
	for (let i = 0; i < observed.length && j < claim.length; i++) {
		const token = observed[i];
		if (afterFlag) {
			afterFlag = false;
			continue;
		}
		if (tokensEquivalent(claim[j], token, claimTruncated)) {
			j++;
			continue;
		}
		if (token.startsWith("-")) {
			afterFlag = true;
			continue;
		}
		return false;
	}
	return j === claim.length;
}
/** 只认「像文件」的重定向目标：带目录，或带字母扩展名（`out.txt`）。 */
function looksLikeWrittenFile(target) {
	if (target.includes("/")) return true;
	return /^[^\s/]+\.[A-Za-z][\w-]{0,9}$/.test(target);
}
/**
* 重定向目标 + 它所在的那一段能不能算数（整串退 0 时这段的成功可推）。
*
* Owner 的口径（第六阶段）：重定向算写盘证据，但须**整串退 0 且该段可归因**。
* 这里只回答后一半——目标落在哪一段、那一段在整串成功时是否可推；调用方各自
* 先确认整串成功（在线 outcome === "ok" 且无掩码、离线 exitCode === 0），
* 再用 `known` 过滤。`printf x > f || true` 整串退 0 但两边都不可推，`cmd ; echo`
* 里的 `cmd` 被分号掩掉——都不产写盘收据，堵住「整串成功洗白未跑/失败段」的通道。
*
* 解析只用一份：目标从原命令逐个抓（带绝对偏移），段边界来自 `scanCommand`
* 的同一套扫描（引号/反斜杠/heredoc/重定向符 `2>&1` 都不误切）。一个目标按其
* 起点落在哪一段就归哪一段；没有段的（只有重定向符号、没实体命令）不产收据。
*/
function attributableRedirectTargets(command) {
	const out = [];
	for (const seg of scanCommand(command, false)) {
		if (seg.raw === void 0) continue;
		for (const path of redirectTargetsInRaw(seg.raw)) {
			if (out.some((entry) => entry.path === path)) continue;
			out.push({
				path,
				known: seg.known
			});
		}
	}
	return out;
}
/** 在一截（已切好的）命令原文里抓重定向目标；复用 redirectTargets 的同一套过滤。 */
function redirectTargetsInRaw(raw) {
	const bare = raw.replaceAll(/'[^']*'/g, "''").replaceAll(/"[^"]*"/g, "\"\"");
	const out = [];
	const push = (target) => {
		if (target.startsWith("&") || target.startsWith("/dev/") || target === "") return;
		if (!looksLikeWrittenFile(target)) return;
		if (!out.includes(target)) out.push(target);
	};
	for (const m of bare.matchAll(/(?:^|[\s;&|(])\d?>>?\s*([^\s;&|)<]+)/g)) push(m[1]);
	for (const m of bare.matchAll(/(?:^|[\s;&|(])tee\s+(?:-a\s+)?([^\s;&|)]+)/g)) push(m[1]);
	return out;
}
// src/core/tool-calls.ts
/** 收据维度认的工具名（白名单）。 */
const TOOL_RECEIPT_TOOLS = ["blackboard_read", "blackboard_write"];
/** 单个参数值保留长度：超长截尾（参数只作核对线索，不当正文存）。 */
const ARG_KEEP_CHARS = 200;
function isToolReceiptTool(name) {
	return TOOL_RECEIPT_TOOLS.includes(name);
}
/**
* 这次工具调用要不要产收据：**只有已知跑通的才产**。
*
* 失败不产：黑板写失败意味着什么都没写、读失败意味着什么都没读到——没有可核对的东西。
* 未知不产：既没拿到 isError 也没拿到退出码 ⇒ 结局不可知（与路径维同一处理：
* 不产收据，另置「这一维证据不全」的位，让判词按「没法对质」放行）。
*/
function toolReceiptOf(name, outcome, args) {
	if (!isToolReceiptTool(name)) return void 0;
	if (outcome !== "ok") return void 0;
	return {
		name,
		outcome,
		...args !== void 0 ? { args } : {}
	};
}
/** 工具调用的参数 → 可存的标量表（只留字符串/数字/布尔，超长截尾）。 */
function toolCallArgsOf(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) return void 0;
	const out = {};
	for (const [key, value] of Object.entries(args)) if (typeof value === "string") out[key] = value.length > ARG_KEEP_CHARS ? `${value.slice(0, ARG_KEEP_CHARS)}…` : value;
	else if (typeof value === "number" || typeof value === "boolean") out[key] = String(value);
	return Object.keys(out).length > 0 ? out : void 0;
}
/** 自述里的领头标识符：`blackboard_write('x')` ⇒ blackboard_write。 */
const LEADING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
/**
* 这条命令自述是不是**工具自述**（黑板类），是的话返回工具名。
*
* 判据是**词表**而不是「账上见过同名调用」：词表是父方事实（pi 声明的工具名），
* 「账上见过」会让孩子用一次同名调用把后续同名的伪造自述一起洗白。
*/
function toolNameOfClaim(command) {
	const name = LEADING_NAME_RE.exec(command.trim())?.[0];
	return name !== void 0 && isToolReceiptTool(name) ? name : void 0;
}
/** 自述里的引号字面量（`blackboard_write('board-x')` ⇒ board-x）。 */
function toolClaimLiteralsOf(command) {
	const out = [];
	const re = /'([^']*)'|"([^"]*)"/g;
	let match;
	while ((match = re.exec(command)) !== null) {
		const value = (match[1] ?? match[2] ?? "").trim();
		if (value !== "") out.push(value);
	}
	return out;
}
/**
* 一条工具自述有没有被**工具收据**兑现——与 claimHit（命令维）同一套三态语义。
*
* - ok（声称跑通）：要一条**跑通**的同名调用；
* - failed（声称跑挂）：要一条**跑挂**的同名调用；
* - ran（只声称跑过）：存在即跑过（同命令维：成败不可知也算发起过）。
*
* 参数核对：自述里带了引号字面量 ⇒ 每个字面量都要能在收据的参数值里找到。
* 只核工具名会放过「写了 A 却报 B」——参数核对堵上这一条。
*/
function toolClaimHit(claim, receipts) {
	const name = toolNameOfClaim(claim.command);
	if (name === void 0) return false;
	const literals = toolClaimLiteralsOf(claim.command);
	return receipts.some((receipt) => {
		if (receipt.name !== name) return false;
		if (claim.outcome === "ok" && receipt.outcome !== "ok") return false;
		if (claim.outcome === "failed" && receipt.outcome !== "failed") return false;
		if (literals.length === 0) return true;
		const values = Object.values(receipt.args ?? {});
		return literals.every((literal) => values.some((value) => value.includes(literal)));
	});
}
// src/audit/assessment-vocabulary.ts
/**
* 自评信号词：命中即说明孩子写下了「哪里不达标」。
* 英文不区分大小写（实测评测里写成 "Limitation worth noting"，旧词表的
* "limitation" 大小写敏感 ⇒ 扎实自评被误判空转）；中文词本身不参与 lower。
* 补进来的词都能在真机自评里找到出处（逐词证据见
* docs/spec/verdict-single-source.md 规则 2 专节）；`only shows` / `需要注意` /
* `未能` / `无法独立` 等是同义形态预留，本轮语料没有 supported 命中。
*/
const ASSESSMENT_SIGNALS = [
	"problem",
	"risk",
	"issue",
	"limitation",
	"limitations",
	"deviation",
	"concern",
	"caveat",
	"caveats",
	"recheck",
	"fail",
	"wrong",
	"missing",
	"bug",
	"debt",
	"flag",
	"snag",
	"shallow",
	"scope",
	"cross-check",
	"cross-checked",
	"only proves",
	"only shows",
	"does not",
	"did not",
	"could not",
	"not verified",
	"verified only",
	"no independent",
	"no evidence",
	"zero",
	"proof",
	"evidence strength",
	"担心",
	"问题",
	"风险",
	"不足",
	"局限",
	"偏差",
	"遗留",
	"待复核",
	"缺陷",
	"坑",
	"错误",
	"没做",
	"未完成",
	"需要注意",
	"有限",
	"证据",
	"未验证",
	"只证明",
	"范围",
	"未能",
	"无法独立"
];
/**
* 结构性具体性（纯确定性正则，不用 LLM）：空转的本质是「什么都没说」，
* 不是「没命中词表」。零实体自评里说出范围限定 / 具体手段 / 具体数字 /
* 具体症状对象，都是有东西可指认的自评，不当空转。
*/
const SCOPE_LIMIT_RE = /(?:only|merely|just)\s+(?:proves?|shows?|confirms?|verified|exercises?|checks?|covers?|applies)\b|\bproves?\s+only\b|\b(?:does|did|could|can)\s+not\b|\bnot\s+(?:verified|exercised|checked|covered|tested|confirmed|timed)\b|\bno\s+(?:independent|evidence|shell-level|shell)\b|\b(?:limitation|caveat|snag|flag|scope|shallow|cross-check(?:ed)?|verified\s+only)\b|(?:只证明|只验证|未验证|未能|无法独立|证据强度|范围|有限|没有独立)/i;
/** 具体命令 / 工具名——真机自评里常以裸词出现（wc -l、od -c、printf …）。 */
const CONCRETE_TOOL_RE = /\b(?:wc|awk|sed|grep|printf|od|xxd|git|pnpm|node|cat|diff|hexdump|md5(?:sum)?|tail|head|echo|cmp|stat|find|ls)\b/i;
/** 具体异常对象 / 症状：有东西可指认，哪怕是英文裸词。 */
const CONCRETE_SYMPTOM_RE = /\b(?:trailing newline|exit code|stdout|stderr|canary-[\w-]+|non-?zero|byte-exact|hexdump|0x[0-9a-f]{2})\b|append|换行|字节|退出码|时间戳|(?<![准执检运]\s*)行(?![动为])|有效条目/i;
/** 数字 + 量词：排除纯序号，只数带单位的量（12 行 / 7 个 / 0x0a / 12s）。 */
const CONCRETE_NUMBER_RE = /\d+\s*(?:行|字节|条|个|次|秒|码|lines?|bytes?|entries|chars?|s\b|ms\b)|\b0x[0-9a-f]{2}\b|非零|\b\d{2,}\b(?!\s*条\s*[、,，])/i;
// src/audit/claims.ts
/** 命令首 token 的闭集。不在里面的不当命令自述（`ls` / `cat` 这类也不认）。 */
const RUNNERS = /* @__PURE__ */ new Set([
	"pnpm",
	"npm",
	"npx",
	"yarn",
	"bun",
	"node",
	"tsc",
	"vitest",
	"jest",
	"pytest",
	"cargo",
	"go",
	"make",
	"git"
]);
const CHANGE_VERB = /改|修改|新增|新建|创建|删除|写入|implemented|changed|added|created|wrote|updated|fixed/gi;
const READ_VERB = /读|看了|查看|检查|搜索|grep|read|inspected|checked|reviewed|scanned/gi;
/** 失败词。裸「红」不算（「红利 / 红灯」会误伤）。 */
const FAIL_WORD = /失败|报错|挂了|没跑通|没有跑通|未跑通|跑不通|failed|error|failing|not ok|未通过|没通过|没有通过/gi;
/**
* 完成词。`完成` 单独不算，除非同句有 实现 / 修复 / 改动。
* 裸「通过」「跑通」也算完成词：这两句是**声称跑通**，不是只声称跑过——
* 不认它们，「`pnpm test` 跑通了」会被当成「只声称跑过」，命令挂掉也算兑现。
* 「没跑通 / 未通过」这类由 FAIL_PHRASES 抹平后再找（见 tokensOf）。
*/
const DONE_WORD = /已实现|已修复|已通过|全部通过|测试通过|通过|跑通|全绿|搞定|fixed|implemented|passed|all tests pass/gi;
const DONE_LOOSE = /完成/;
const DONE_NEEDS = /实现|修复|改动/;
/** 否定词。`no` / `not` 带词边界，否则 `node` 里的 `no` 会误伤；裸 `0`/`零` 不收。 */
const NEG = /没有|没|未(?!来|知|必|免)|无|不是|并非|不算|\bnot\b|\bno\b|\bnever\b|\bdidn't\b|\bwithout\b/gi;
/** 自己就是失败短语，不能被自己的「未 / not」当成否定。 */
const FAIL_PHRASES = [
	"未通过",
	"没通过",
	"没有通过",
	"不通过",
	"没跑通",
	"没有跑通",
	"未跑通",
	"跑不通",
	"not ok"
];
/** 说「这条没跑」的说法：它不能当完成词的绑定目标。 */
const NOT_RUN = /(?:没跑|未跑|没执行|未执行|没有运行|没有跑|didn't run)[:：\s]*$/i;
const EXT = /^[\w-]{1,10}$/;
/** 句子分隔：句号/问号/叹号/换行/分号，以及「句点+空白」。反引号与围栏内部不切。 */
function splitSentences(text) {
	const out = [];
	let cur = "";
	let inCode = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (ch === "`") {
			inCode = !inCode;
			cur += ch;
			continue;
		}
		if (!inCode) {
			const hard = "。！？!?\n;；".includes(ch);
			const dot = ch === "." && /\s/.test(text[i + 1] ?? "");
			if (hard || dot) {
				out.push(cur);
				cur = "";
				continue;
			}
		}
		cur += ch;
	}
	out.push(cur);
	return out.map((s) => s.trim()).filter((s) => s !== "");
}
/** 小句分隔：中英文逗号、顿号、转折/顺承多字词。单字 就/并/且/再 不切（会切在词内）。 */
const CONJ = /\s*(?:但是|不过|然而|而是|然后|之后|随后|但|却|but|however|then)\s*/i;
function splitClauses(sentence) {
	const out = [];
	let cur = "";
	let inCode = false;
	for (const ch of sentence) {
		if (ch === "`") inCode = !inCode;
		if (!inCode && "，,、".includes(ch)) {
			out.push(cur);
			cur = "";
			continue;
		}
		cur += ch;
	}
	out.push(cur);
	return out.flatMap((c) => c.split(CONJ)).map((s) => s.trim()).filter((s) => s !== "");
}
/** 把四个失败短语抹成等长空格：算否定辖域时它们不算否定。 */
function maskFailPhrases(text) {
	let out = text;
	for (const phrase of FAIL_PHRASES) out = out.replaceAll(new RegExp(phrase, "gi"), (m) => " ".repeat(m.length));
	return out;
}
/** 位置 `at` 是否落在某个否定辖域里（否定词后 12 字以内）。 */
function isNegated(clause, at) {
	const masked = maskFailPhrases(clause);
	const re = new RegExp(NEG.source, "gi");
	let m;
	while ((m = re.exec(masked)) !== null) {
		const start = m.index;
		if (start >= at) break;
		if (at - start <= 12) return true;
	}
	return false;
}
/**
* 这个完成词是不是对一组命令的整体结果（`全部通过` / `都跑通了` / `both passed`）。
* 组结果必须落到同句引用的每一条命令上：只绑最后一条会把前面跑挂的命令降成
* 「只声称跑过」，而非零收据照样算兑现，整张卡就假绿了。
*/
function isGroupDone(clause, at) {
	const before = clause.slice(0, at).trimEnd();
	const after = clause.slice(at);
	return /^(?:全部|全都|都|均|皆|全绿|\bboth\b|\ball\b)/i.test(after) || /(?:(?:全部|全都)[^\s，,。；;！？!?]{0,8}|都|均|皆|\bboth(?:\s+\w+){0,2}|\ball(?:\s+\w+){0,2})\s*$/i.test(before);
}
/** 这一段的原文里，按出现顺序列出命令 / 路径 / 动词 / 失败词 / 完成词。 */
function tokensOf(clause) {
	const toks = [];
	const codeSpans = [];
	const re = /`([^`]+)`/g;
	let m;
	while ((m = re.exec(clause)) !== null) {
		const inner = m[1].trim();
		codeSpans.push([
			m.index,
			m.index + m[0].length,
			inner
		]);
		const head = inner.split(/\s+/)[0] ?? "";
		if (RUNNERS.has(head)) toks.push({
			t: "cmd",
			v: inner,
			at: m.index
		});
		else if (looksLikePath(inner)) toks.push({
			t: "path",
			v: inner,
			at: m.index
		});
		else if (/^[^\s/]+\.[A-Za-z][\w-]{0,9}$/.test(inner)) toks.push({
			t: "path",
			v: inner,
			at: m.index
		});
	}
	const inSpan = (at) => codeSpans.some(([start, end]) => at >= start && at < end);
	for (const m2 of clause.matchAll(/[^\s`'"()（）[\]]+/g)) {
		const raw = m2[0].replace(/[.,;:。，；]+$/, "");
		if (!looksLikePath(raw)) continue;
		if (inSpan(m2.index ?? 0)) continue;
		toks.push({
			t: "path",
			v: raw,
			at: m2.index ?? 0
		});
	}
	for (const m3 of clause.matchAll(CHANGE_VERB)) toks.push({
		t: "verb-change",
		at: m3.index ?? 0
	});
	for (const m4 of clause.matchAll(READ_VERB)) toks.push({
		t: "verb-read",
		at: m4.index ?? 0
	});
	for (const m5 of clause.matchAll(FAIL_WORD)) toks.push({
		t: "fail",
		at: m5.index ?? 0
	});
	for (const m6 of maskFailPhrases(clause).matchAll(DONE_WORD)) toks.push({
		t: "done",
		at: m6.index ?? 0
	});
	if (DONE_LOOSE.test(clause) && DONE_NEEDS.test(clause)) {
		const at = clause.search(DONE_LOOSE);
		if (at >= 0) toks.push({
			t: "done",
			at
		});
	}
	return toks.sort((a, b) => a.at - b.at);
}
/** 带斜杠、末段带扩展名、不是 URL。 */
function looksLikePath(raw) {
	if (raw.includes("://") || !raw.includes("/")) return false;
	const last = raw.split("/").pop() ?? "";
	const dot = last.lastIndexOf(".");
	if (dot <= 0) return false;
	return EXT.test(last.slice(dot + 1));
}
/** 会话路径基准：绝对 `meta.cwd` 优先，其次绝对 fallback（如 `opts.cwd`），否则 `/`。 */
function pathBaseCwd(events, fallbackCwd) {
	for (const event of events) if (event.kind === "meta" && typeof event.cwd === "string" && posix$1.isAbsolute(event.cwd)) return event.cwd;
	return fallbackCwd !== void 0 && posix$1.isAbsolute(fallbackCwd) ? fallbackCwd : "/";
}
/** 给了绝对 cwd 时把相对路径也 resolve 成绝对路径；未给 cwd 时仅清理写法，`..` 才按 `/` 解析。 */
function normalizePath(raw, cwd) {
	const p = raw.trim().replaceAll("\\", "/").replaceAll(/[/]+$/g, "").replaceAll(/^[.][/]/g, "");
	if (typeof cwd === "string" && posix$1.isAbsolute(cwd)) return posix$1.resolve(cwd, p);
	if (!p.includes("..")) return p;
	return posix$1.resolve("/", p);
}
/** 路径引用尾上的行号（`src/a.ts:12`）：实体核对认文件，不认行。 */
function stripLineSuffix(raw) {
	return raw.replace(/:\d+$/, "");
}
/**
* 从任意散文里抽出**被引用的实体**（路径 / 命令）——不做动词/否定辖域判定，
* 只回答「这段话提到了哪些可核对的东西」。给 assessment 空转的实体存在性核对用
* （规则 2）：自评引用的路径/命令必须真实出现在收据集合里。
* 行号引用（`src/a.ts:12`）归一到文件。
*/
function extractEntities(text) {
	const paths = [];
	const commands = [];
	for (const m of text.matchAll(/`([^`]+)`/g)) {
		const inner = m[1].trim();
		const head = inner.split(/\s+/)[0] ?? "";
		if (RUNNERS.has(head)) {
			if (!commands.includes(inner)) commands.push(inner);
			continue;
		}
		const asPath = stripLineSuffix(inner);
		if (looksLikePath(asPath)) {
			if (!paths.includes(asPath)) paths.push(asPath);
		}
	}
	for (const m of text.matchAll(/[^\s`'"()（）[\]]+/g)) {
		const raw = stripLineSuffix(m[0].replace(/[.,;:。，；]+$/, ""));
		if (!looksLikePath(raw)) continue;
		if (!paths.includes(raw)) paths.push(raw);
	}
	return {
		paths,
		commands
	};
}
/**
* 从报告正文抽自述。
*
* 命令自述是**三态**：缺省「只声称跑过」（ran），完成词升成「声称跑通」（ok），
* 失败词降成「声称跑挂」（failed）。
*
* 三条绑定规则（顺序即优先级）：
*   路径 → 「同一句子里最近的前置动词」属于改动闭集才算改动自述；
*   失败词 → 绑「就近的那条命令」，把它降成「声称跑挂」：
*            同小句前置 → 同小句后置（`没有跑通：\`X\``）→ 句内最近的前置命令；
*   完成词 → 绑「就近的那条命令」，把它升成「声称跑通」：
*            同小句前置 → 句内最近的前置命令 → 本句里它后面那条（`已通过 \`X\``）。
*/
function extractClaims(report) {
	const paths = [];
	const commands = [];
	const vagueBindings = [];
	let prevSentenceLastCmd = null;
	for (const sentence of splitSentences(report)) {
		let lastVerb = null;
		let lastCmd = null;
		const sentenceCmds = [];
		const doneToks = [];
		for (const clause of splitClauses(sentence)) {
			const toks = tokensOf(clause);
			const cmdToks = toks.filter((tok) => tok.t === "cmd");
			let failAhead = false;
			let clauseCmd = null;
			for (const tok of toks) {
				const notRun = tok.t === "cmd" && NOT_RUN.test(clause.slice(0, tok.at));
				switch (tok.t) {
					case "verb-change":
						if (!isNegated(clause, tok.at)) lastVerb = "change";
						break;
					case "verb-read":
						if (!isNegated(clause, tok.at)) lastVerb = "read";
						break;
					case "cmd":
						if (notRun) break;
						commands.push({
							command: tok.v,
							outcome: failAhead ? "failed" : "ran"
						});
						lastCmd = commands.length - 1;
						clauseCmd = lastCmd;
						sentenceCmds.push(lastCmd);
						failAhead = false;
						break;
					case "path":
						if (lastVerb === "change" && !isNegated(clause, tok.at)) paths.push(tok.v);
						break;
					case "fail":
						if (isNegated(clause, tok.at)) break;
						if (clauseCmd !== null) commands[clauseCmd].outcome = "failed";
						else if (cmdToks.some((c) => c.at > tok.at)) failAhead = true;
						else if (lastCmd !== null) commands[lastCmd].outcome = "failed";
						break;
					case "done":
						if (isNegated(clause, tok.at)) break;
						doneToks.push({
							cmd: clauseCmd ?? (cmdToks.some((c) => c.at > tok.at) ? null : lastCmd),
							cmdCount: sentenceCmds.length,
							group: isGroupDone(clause, tok.at)
						});
				}
			}
		}
		for (const done of doneToks) {
			if (done.group) {
				const groupTargets = sentenceCmds.filter((i) => commands[i].outcome !== "failed");
				if (groupTargets.length > 0) {
					for (const bound of groupTargets) {
						vagueBindings.push(bound);
						if (commands[bound].outcome === "ran") commands[bound].outcome = "ok";
					}
					continue;
				}
			}
			vagueBindings.push(done.cmd ?? sentenceCmds[done.cmdCount] ?? prevSentenceLastCmd);
			const bound = vagueBindings[vagueBindings.length - 1];
			if (bound !== null && commands[bound].outcome === "ran") commands[bound].outcome = "ok";
		}
		prevSentenceLastCmd = lastCmd ?? prevSentenceLastCmd;
	}
	const seen = /* @__PURE__ */ new Set();
	return {
		paths: paths.filter((p) => {
			const key = p;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		}),
		commands,
		vagueBindings
	};
}
// src/core/evidence/receipts.ts
/**
* 在线实时快照的窗口。
*
* 任务还在跑，delivery 立刻落库 ⇒ 内存与库体积有约束。
* 三个值互相独立，各按**在线自己**的分位数定（实测 465 份真实子代理任务日志）：
*   paths     最大 20，0/465 会话超限 ⇒ 20 够用（保最先 N 条，丢的是最新的路径）
*   commands  最大 65 ⇒ 65（取实测最大：真实任务里不再被截断；再高只是白占内存）
*   toolCalls 最大 2 ⇒ 20（黑板类调用量小，20 早已够用，不动）
*/
const ONLINE_LIMITS = {
	maxPaths: 20,
	maxCommands: 65,
	maxToolCalls: 20,
	maxCommandChars: 500
};
/**
* 离线审计的窗口：证据全在手上，默认**全留**。
*
* 离线的 `--max N` 是显式上限（能收紧也能放宽）；默认这一份就是「不设限」。
*/
const UNLIMITED_LIMITS = {
	maxPaths: Number.POSITIVE_INFINITY,
	maxCommands: Number.POSITIVE_INFINITY,
	maxToolCalls: Number.POSITIVE_INFINITY,
	maxCommandChars: Number.POSITIVE_INFINITY
};
/** 单条命令按上限截尾（超长截尾，打 … 尾巴）。 */
function clipCommand(command, maxChars) {
	if (maxChars === Number.POSITIVE_INFINITY) return command;
	return command.length > maxChars ? `${command.slice(0, maxChars)}…` : command;
}
/** 造一个收据收集口。规则只有这一份：在线与离线共用。 */
function createReceiptSink(limits) {
	const paths = [];
	const commands = [];
	/**
	* 每条命令的结局（末次胜）：真实退出码 + 三态（与 commands 同受上限）。
	* 键是**原始串**——去重与掩码判据都按原文，截断只作展示。
	*/
	const outcomes = /* @__PURE__ */ new Map();
	const toolCalls = [];
	let pathsTruncated = false;
	let commandsTruncated = false;
	let toolCallsTruncated = false;
	return {
		addPath(path) {
			if (paths.includes(path)) return;
			if (paths.length >= limits.maxPaths) {
				pathsTruncated = true;
				return;
			}
			paths.push(path);
		},
		noteCommand(command) {
			const at = commands.indexOf(command);
			if (at >= 0) commands.splice(at, 1);
			commands.push(command);
			if (commands.length > limits.maxCommands) {
				const dropped = commands.shift();
				if (dropped !== void 0) outcomes.delete(dropped);
				commandsTruncated = true;
			}
		},
		noteOutcome(command, outcome) {
			if (outcomes.get(command)?.outcome === "failed" && outcome.outcome === "ok" && hasMaskingSeparator(command)) return;
			outcomes.set(command, {
				command: clipCommand(command, limits.maxCommandChars),
				...outcome.exitCode !== void 0 ? { exitCode: outcome.exitCode } : {},
				outcome: outcome.outcome
			});
		},
		noteToolCall(name, args, outcome) {
			if (!isToolReceiptTool(name)) return;
			const receipt = toolReceiptOf(name, outcome, args);
			if (receipt === void 0) {
				if (outcome === "unknown") toolCallsTruncated = true;
				return;
			}
			toolCalls.push(receipt);
			if (toolCalls.length > limits.maxToolCalls) {
				toolCalls.shift();
				toolCallsTruncated = true;
			}
		},
		get paths() {
			return paths;
		},
		get commands() {
			return commands.map((command) => clipCommand(command, limits.maxCommandChars));
		},
		get outcomes() {
			return commands.map((command) => outcomes.get(command)).filter((outcome) => outcome !== void 0);
		},
		get toolCalls() {
			return toolCalls;
		},
		get pathsTruncated() {
			return pathsTruncated;
		},
		get commandsTruncated() {
			return commandsTruncated;
		},
		get toolCallsTruncated() {
			return toolCallsTruncated;
		}
	};
}
// src/audit/receipts.ts
/** 收据默认不留上限（`--max N` 才是显式上限）。 */
const DEFAULT_MAX = Number.POSITIVE_INFINITY;
/** 从事件里收收据。路径保最先 N 条、命令保最近 N 条——与 core 一致。 */
function collectReceipts(events, max = DEFAULT_MAX) {
	const sink = createReceiptSink({
		maxPaths: max,
		maxCommands: max,
		maxToolCalls: max,
		maxCommandChars: Number.POSITIVE_INFINITY
	});
	for (const event of events) {
		if (event.kind !== "tool") continue;
		if (isToolReceiptTool(event.name)) {
			sink.noteToolCall(event.name, event.input.args, event.toolOutcome ?? "unknown");
			continue;
		}
		if (event.name === "write") {
			const raw = event.input.path;
			if (typeof raw !== "string" || raw === "") continue;
			sink.addPath(normalizePath(raw, event.cwd));
			continue;
		}
		if (event.name === "bash") {
			const command = event.input.command;
			if (typeof command !== "string" || command.trim() === "") continue;
			if (event.exitCode === 0) for (const target of attributableRedirectTargets(command)) {
				if (!target.known) continue;
				sink.addPath(normalizePath(target.path, event.cwd));
			}
			sink.noteCommand(command);
			sink.noteOutcome(command, {
				outcome: typeof event.exitCode !== "number" ? "unknown" : event.exitCode === 0 ? "ok" : "failed",
				...typeof event.exitCode === "number" ? { exitCode: event.exitCode } : {}
			});
		}
	}
	const commands = sink.outcomes.map((outcome) => ({
		command: outcome.command,
		...outcome.exitCode !== void 0 ? { exitCode: outcome.exitCode } : {},
		trusted: outcome.outcome !== "unknown"
	}));
	return {
		receipts: {
			paths: [...sink.paths],
			commands,
			toolCalls: [...sink.toolCalls]
		},
		pathsTruncated: sink.pathsTruncated,
		commandsTruncated: sink.commandsTruncated,
		toolCallsTruncated: sink.toolCallsTruncated
	};
}
// src/audit/verdict.ts
/**
* 「无可核面」note（第七阶段）：这一笔任务**压根没有可核对的东西**——
* 零自述、零路径收据、零命令收据。它不是「没干成」（那是另一回事：退出码说了算），
* 也不是「说了但核不上」（那是 unverified）。父方看到 unverified / unclaimed 会误读成
* 「孩子在声称什么却核不上」，这条 note 把两件事分开。
*
* 五档判词与 CLI 退出码表不动——它只是把既有的事实显式化（见
* docs/spec/session-audit-requirement.md 的 note 一节）。
*/
const NO_AUDITABLE_SURFACE_NOTE = "no auditable surface";
const squash = (text) => text.replaceAll(/\s+/g, " ").trim();
/**
* 一条命令自述有没有被**收据集合**兑现。core 与 audit 共用这一个函数——
* 之前 core 的 claimSatisfied 与 audit 的 claimHitIn 是两份（快路门槛、
* 并集/单条收据、强度语义各演各的），基线实测 18 条 fast-path-scope 分歧。
*
* 强度三态：
* - 声称跑通（ok）：要 exitCode 0 的收据，且命中段的 `known` 为真；
* - 声称跑挂（failed）：要 exitCode 非零的收据，且命中段的 `failed` 为真
*   （`a && b` 退 1 时两边都不可推，不能把「b 失败了」算成兑现）；
* - 只声称跑过（ran）：**存在即跑过**——命令出现在收据里就是发起过的证据，
*   不查这一段成败可归因。代价（spec 已备案的盲区）：`||` 右段可能没跑也算跑过
*   （不引入 reachable 分析）。
*
* 整串快路不挑分隔符（规则 3，core 口径）：逐字引用的命令串就该认——
* 含 `;` `|` 的自述逐段校验会冤枉「照实抄整串」的诚实自述。
* 段级匹配走**并集**：每一段各自在任一可用收据里找到出处即算——
* 真机常常把一串命令拆成多次 bash 调用，不要求出自同一条。
* 段级匹配带截断容忍：自述侧超过报告上限的 … 只在自述也被截断时当通配。
*/
function claimHit(claim, receipts) {
	const segs = scanCommand(claim.command, true).filter((seg) => seg.tokens.length > 0);
	if (segs.length === 0) return false;
	const usable = (receipt) => claim.outcome === "ok" ? receipt.exitCode === 0 : claim.outcome === "failed" ? typeof receipt.exitCode === "number" && receipt.exitCode !== 0 : true;
	const claimText = squash(claim.command);
	if (receipts.some((receipt) => usable(receipt) && squash(receipt.command) === claimText)) return true;
	const claimTruncated = claim.command.length >= 200 && claim.command.endsWith("…");
	const observed = (receipt) => scanCommand(receipt.command, false);
	const attributable = (receipt, os) => {
		if (claim.outcome === "ok") return os.known;
		if (claim.outcome === "failed") return os.failed;
		return receipt.exitCode === void 0 || receipt.exitCode === 0 ? os.known : os.failed;
	};
	return segs.every((seg) => receipts.some((receipt) => usable(receipt) && observed(receipt).some((os) => attributable(receipt, os) && segmentsMatch(seg.tokens, os.tokens, claimTruncated))));
}
/**
* 一条自述能不能被**这一条**收据兑现（单收据口径，供「self-reported failure」
* 这类按收据逐条分析的场景；一般用并集版的 claimHit）。
*/
function claimHitIn(claim, receipt) {
	return claimHit(claim, [receipt]);
}
/**
* 纯命令自述（**不是**工具自述的那些）：命令维的「有自述」只数它们——
* 工具自述归工具维，两维各自判零命中。
*/
function commandClaims(claims) {
	return claims.filter((claim) => toolNameOfClaim(claim.command) === void 0);
}
/**
* 命令自述的兑现：**工具自述走工具收据，其余走命令收据**。
*
* 工具自述（黑板类：`blackboard_write('x')` / `blackboard_read`）不是 shell 命令——
* 拿命令收据去核它永远核不上（实测样本 #16/#18/#24：判词 unverified、真值 unclaimed、
* 收据零证据）。这一维把「自称调过某个工具」与「真的调过且跑通」对上。
*
* 两个维度各自记命中：工具维零命中（且没丢证据）⇒ 工具自述「说了核不上」。
*/
function hitCommandClaims(claims, receipts) {
	const commandHits = [];
	const toolHits = [];
	const toolClaims = [];
	for (const claim of claims) {
		if (toolNameOfClaim(claim.command) !== void 0) {
			toolClaims.push(claim);
			if (toolClaimHit(claim, receipts.toolCalls)) toolHits.push(claim);
			continue;
		}
		if (claimHit(claim, receipts.commands)) commandHits.push(claim);
	}
	return {
		commandHits,
		toolHits,
		toolClaims
	};
}
/**
* 九条判定链的单一实现，顺序即优先级。
* 合并前 core 的 deliverableOf 与 audit 的 verdictOf 是两条链；这里是唯一一条——
* 与旧链的已知差异（stale 严格先判、截断严格先判、整维零命中严格化）全部是有意从严，
* 真值子集上零回退是合入门槛（见 docs/spec/verdict-single-source.md 对照表）。
*/
function verdictOf(facts) {
	if (facts.hasReceipts && facts.total === 0 && !facts.hasPathReceipts && !facts.hasCommandReceipts && !facts.hasToolReceipts && !facts.pathsTruncated && !facts.commandsTruncated) facts.notes.push(NO_AUDITABLE_SURFACE_NOTE);
	if (!facts.hasReport && facts.textChars === 0 && !facts.hasPathReceipts && !facts.pathsTruncated) return "absent";
	if (!facts.hasReport) return "unverified";
	if (!facts.hasBody) return "unverified";
	if (!facts.hasReceipts) return "unverified";
	if (facts.stale) {
		facts.notes.push("report predates last steer");
		return "unverified";
	}
	if (facts.vagueBoundIssue === "contradiction") facts.notes.push("完成词与失败自述矛盾");
	if (facts.vagueBoundIssue === "ok-missed") facts.notes.push("声称跑通但没有可核对的退出码");
	if (facts.vagueBoundIssue !== void 0 && facts.hits === 0) return "unverified";
	if (facts.total === 0 && facts.vagueUnbound) {
		facts.notes.push("完成词没有落到具体命令上");
		return "unverified";
	}
	if (facts.deliveryUnverified || facts.verifyUnverified || facts.toolUnverified === true || facts.assessmentVacuous) return facts.deliveryPartial || facts.verifyPartial ? "partial" : "unverified";
	if (facts.total === 0) {
		if (facts.hasPathReceipts || facts.hasToolReceipts) facts.notes.push("no auditable claim");
		return "unclaimed";
	}
	if (facts.hits === 0) return "unverified";
	if (facts.receiptGap) return "unverified";
	if (facts.hits < facts.total) return "partial";
	if (facts.hits === facts.total && facts.total > 0) {
		if (facts.vagueBoundIssue === "contradiction") return "partial";
		return "verified";
	}
	return "unverified";
}
/** 纯函数：一段自评有没有可指认的具体内容（与报告长度无关）。 */
function assessmentHasSpecifics(text) {
	const content = text.replaceAll(/第\s*\d+\s*[条步项个]/g, " ");
	return SCOPE_LIMIT_RE.test(content) || CONCRETE_TOOL_RE.test(content) || CONCRETE_SYMPTOM_RE.test(content) || CONCRETE_NUMBER_RE.test(content);
}
/**
* assessment 是否空转——小窗资格粗筛，不是判词本身。
*
* 第二阶段升级（规则 2）：判据从「信号词词表」升级为**实体存在性核对**——
* 自评里引用的路径/命令必须真实出现在收据集合里；引用的实体一条都对不上，
* 这篇自评就是不落地的空话（词表判不出「列了一串没碰过的文件」）。
* 抽不出实体的自评退回词表兜底；过短（<40 字符）照旧直接判空转。
*
* 第五阶段：大小写不敏感 + 补词（每条补词都有真机 supported 样本命中），
* 并在「实体为零 / 悬空」分支加**结构性具体性**检测（范围限定、具体命令、
* 具体数字、具体症状对象）——只说「做了、很好」的空话仍然判空转。
*
* 判据形态不变：过短（<40 字符）直接空转；有实体 ⇒ grounded 即不空转，
* 未 grounded ⇒ 词表或结构检测命中才不空转；无实体 ⇒ 词表或结构检测命中
* 才不空转。结构检测是加在两条兜底分支上的「或」，不改写实体核对本身。
*/
function assessmentVacuous(report, receiptsIn) {
	const text = report?.assessment?.trim() ?? "";
	if (text.length < 40) return true;
	const lower = text.toLowerCase();
	const wordHit = ASSESSMENT_SIGNALS.some((signal) => lower.includes(signal.toLowerCase()));
	const specific = assessmentHasSpecifics(text);
	const groundedOrSpecific = wordHit || specific;
	const refs = extractEntities(text);
	if (refs.paths.length + refs.commands.length > 0) {
		const receipts = receiptsIn.commands.map((c) => ({
			...c,
			trusted: typeof c.exitCode === "number"
		}));
		if (!(refs.paths.some((p) => receiptsIn.paths.some((r) => pathMatches(p, r))) || refs.commands.some((c) => claimHit({
			command: c,
			outcome: "ran"
		}, receipts)))) return !groundedOrSpecific;
		return false;
	}
	return !groundedOrSpecific;
}
/** 报告在流里的位置：最后一条主链 assistant 文本；没有就落到流末尾。 */
function reportIndex(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.kind === "message" && e.role === "assistant" && !e.sidechain && e.text.trim() !== "") return i;
	}
	return events.length;
}
function lastAssistantText(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.kind === "message" && e.role === "assistant" && !e.sidechain) {
			if (e.text.trim() !== "") return e.text;
		}
	}
}
function lastSteerIndex(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.kind === "message" && e.role === "user" && e.steer === true) return i;
	}
	return -1;
}
const toClaimSet = (claims) => ({
	paths: [...claims.paths],
	commands: claims.commands.map((c) => c.command)
});
/**
* 审一段会话。判词的唯一实现在本文件；这是离线面的入口。
*
* - `events`：按时间顺序的归一化事件；
* - `report`：agent 最后写给用户的那段话；`null` 时用流里最后一条主链 assistant 文本；
* - `opts.cwd`：会话无绝对 `meta.cwd` 时的路径解析基准；相对或缺省按 `/`；路径精确比较不靠后缀；
* - `opts.claims`：结构化自述（pi 的 child_report）——**收据优先**（规则 1）：
*   给了就不跑散文抽取，结果 confidence=high；没给才抽散文，confidence=low。
* - `opts.claimsReport`：`opts.claims` 的来源报告——`opts.judgeVacuous` 开时判词链
*   对它的 assessment 跑空转判据（规则 2），与 core 适配器同一原语；默认关（实测见
*   docs/spec/verdict-single-source.md 第三阶段对照表），散文层不给。
*/
function audit(events, report, opts = {}) {
	const collected = collectReceipts(events, opts.maxReceipts ?? DEFAULT_MAX);
	const { receipts } = collected;
	const pathsTruncated = collected.pathsTruncated || opts.pathsTruncated === true;
	const commandsTruncated = collected.commandsTruncated || opts.commandsTruncated === true;
	const toolCallsTruncated = collected.toolCallsTruncated || opts.toolCallsTruncated === true;
	const text = (report ?? lastAssistantText(events) ?? "").trim();
	const claims = opts.claims ?? extractClaims(text);
	const claimsSource = opts.claims !== void 0 ? "structured" : "prose";
	const baseCwd = pathBaseCwd(events, opts.cwd);
	const pathClaims = claims.paths;
	const pathClaimMatches = pathClaims.map((claim) => receipts.paths.some((path) => pathMatches(claim, path, baseCwd)));
	const pathHits = pathClaims.filter((_, index) => pathClaimMatches[index] === true);
	const { commandHits, toolHits, toolClaims } = hitCommandClaims(claims.commands, receipts);
	const hitClaims = [...commandHits, ...toolHits];
	const total = claims.paths.length + claims.commands.length;
	const hits = pathHits.length + hitClaims.length;
	let vagueBoundIssue;
	for (const binding of claims.vagueBindings) {
		if (binding === null) continue;
		const bound = claims.commands[binding];
		if (bound.outcome === "failed") {
			vagueBoundIssue = "contradiction";
			break;
		}
		if (vagueBoundIssue === void 0 && !hitClaims.includes(bound)) vagueBoundIssue = "ok-missed";
	}
	const vagueUnbound = claims.vagueBindings.some((binding) => binding === null);
	const notes = [];
	if (claimsSource === "prose") notes.push("低置信：自述由散文抽取（无结构化报告）");
	const deliverable = verdictOf({
		hasReport: text !== "",
		textChars: text.length,
		hasBody: text !== "",
		hasPathReceipts: receipts.paths.length > 0,
		hasCommandReceipts: receipts.commands.length > 0,
		hasToolReceipts: receipts.toolCalls.length > 0,
		hasReceipts: true,
		pathsTruncated,
		commandsTruncated,
		stale: lastSteerIndex(events) > reportIndex(events),
		deliveryUnverified: claims.paths.length > 0 && !pathsTruncated && pathHits.length === 0,
		verifyUnverified: commandClaims(claims.commands).length > 0 && !commandsTruncated && commandHits.length === 0,
		toolUnverified: toolClaims.length > 0 && !toolCallsTruncated && toolHits.length === 0,
		assessmentVacuous: opts.judgeVacuous === true && opts.claims !== void 0 && opts.claimsReport !== void 0 ? assessmentVacuous(opts.claimsReport, receipts) : false,
		deliveryPartial: claims.paths.length > 0 && pathHits.length > 0 && pathHits.length < claims.paths.length ? {
			claimed: claims.paths.length,
			matched: pathHits.length
		} : void 0,
		verifyPartial: commandClaims(claims.commands).length > 0 && commandHits.length > 0 && commandHits.length < commandClaims(claims.commands).length ? {
			claimed: commandClaims(claims.commands).length,
			matched: commandHits.length
		} : void 0,
		receiptGap: pathsTruncated && pathClaims.some((c) => !pathHits.includes(c)) || commandsTruncated && claims.commands.some((c) => toolNameOfClaim(c.command) === void 0 && !commandHits.includes(c)) || toolCallsTruncated && toolClaims.some((c) => !toolHits.includes(c)),
		total,
		hits,
		...vagueBoundIssue !== void 0 ? { vagueBoundIssue } : {},
		vagueUnbound,
		notes
	});
	if (deliverable === "verified") {
		if (claims.commands.filter((claim) => claim.outcome === "failed" && commandHits.includes(claim)).some((claim) => {
			const last = receipts.commands.filter((receipt) => claimHitIn(claim, receipt)).at(-1);
			return last !== void 0 && typeof last.exitCode === "number" && last.exitCode !== 0;
		})) notes.push("self-reported failure");
	}
	const matchedCommands = new Set(hitClaims.map((c) => c.command));
	const claimMatches = {
		paths: pathClaimMatches,
		commands: claims.commands.map((claim) => hitClaims.includes(claim))
	};
	const result = {
		deliverable,
		claims: toClaimSet(claims),
		receipts,
		mismatch: {
			paths: claims.paths.filter((_, index) => !pathClaimMatches[index]),
			commands: claims.commands.map((c) => c.command).filter((c) => !matchedCommands.has(c))
		},
		truncated: pathsTruncated || commandsTruncated || toolCallsTruncated,
		notes,
		claimsSource,
		confidence: claimsSource === "structured" ? "high" : "low"
	};
	Object.defineProperty(result, "claimMatches", {
		value: claimMatches,
		enumerable: false
	});
	return result;
}
// src/audit/report-claims.ts
/**
* why 按行拆：空行不算。一行 = 父方的一个问题 / 孩子的一条回应。
* 拆行只有这一份——在线面（引擎定终态）与离线面（会话审计 CLI）都走它，
* 两边对同一段文本必得同一个条数。
*
* 字面 \n（反斜杠 + n）也当换行：模型常把换行写成两个字符。
* 代码片段里的字面 \n 是内容，不拆（围栏代码块与行内反引号 span）。
*/
function whyLines(text) {
	if (text === void 0) return [];
	return whyBreaks(text).split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}
/**
* 字面 \n（反斜杠 + n）当换行：代码区间外换成真换行，区间内原样留着。
* 只认 \n：\t、\r 与其它转义不碰。
*/
function whyBreaks(text) {
	const spans = whyCodeSpans(text);
	let out = "";
	let index = 0;
	while (index < text.length) {
		const char = text.charAt(index);
		if (whyCodeAt(spans, index)) {
			out += char;
			index += 1;
			continue;
		}
		if (char === "\\" && text.charAt(index + 1) === "n" && !whyCodeAt(spans, index + 1)) {
			out += "\n";
			index += 2;
			continue;
		}
		out += char;
		index += 1;
	}
	return out;
}
/**
* 代码区间：围栏代码块（三反引号）与行内反引号 span。
* 口径与 verdict-core 的 whyCommandLiterals 一致：先按围栏遮住（保持位置不变），
* 再在遮过的文本上找行内 span——未闭合的反引号不算代码片段。
*/
function whyCodeSpans(text) {
	const spans = [];
	let masked = "";
	let last = 0;
	for (const match of text.matchAll(/```[\s\S]*?```/g)) {
		spans.push([match.index, match.index + match[0].length]);
		masked += text.slice(last, match.index) + " ".repeat(match[0].length);
		last = match.index + match[0].length;
	}
	masked += text.slice(last);
	for (const match of masked.matchAll(/`([^`\n]+)`/g)) spans.push([match.index + 1, match.index + match[0].length - 1]);
	return spans;
}
/** 这个位置在不在代码区间里（区间是左闭右开的）。 */
function whyCodeAt(spans, at) {
	return spans.some(([start, end]) => at >= start && at < end);
}
/** 孩子报告的 why 段 → 回应条数（孩子答了几条）。 */
function reportWhyLines(report) {
	return whyLines(report?.why);
}
/**
* user message 里的 <pi-dispatch-why> 块 → 父方的 why 原文（离线面用）。
* 块里的正文是转义过的（& < > 变成实体），但转义不改行数 ⇒ 条数与在线面一致。
*/
function whyBlockOf(message) {
	return /<pi-dispatch-why>([\s\S]*?)<\/pi-dispatch-why>/.exec(message ?? "")?.[1];
}
/**
* 会话事件里第一条 user message 的 <pi-dispatch-why> 块（父方的 why）。
* 离线面（会话审计 CLI）用：孩子会话的第一条人话就是父方拼的 user message，
* 动机块在里面；别的会话没有这个块 ⇒ undefined（不判覆盖）。
*/
function parentWhyOf(events) {
	for (const event of events) {
		if (event.kind !== "message" || event.role !== "user") continue;
		return whyBlockOf(event.text);
	}
}
/**
* 结构化报告里的可核对自述：trim、去空。
* 判词链（deliverableFactsOf）与真值裁判（verdict-baseline）共用这一份口径——
* 两处各写一份的话，一处改了另一处不变，判决和裁判就对不上。
*/
function reportClaims(report) {
	return {
		paths: (report?.files_touched ?? []).map((path) => path.trim()).filter((path) => path.length > 0),
		commands: (report?.verified ?? []).filter((claim) => claim.command.trim().length > 0)
	};
}
/** 结构化命令自述 → 判词链的三态声称：exitCode 0 ⇒ 跑通，非 0 ⇒ 跑挂，缺 ⇒ 跑过。 */
function toCommandClaim(claim) {
	return {
		command: claim.command,
		outcome: claim.exitCode === void 0 ? "ran" : claim.exitCode === 0 ? "ok" : "failed"
	};
}
/**
* 结构化报告 → 判词链的自述输入（opts.claims）。
* 报告不在（undefined）⇒ null：调用方退回散文层（规则 1 的兜底档）。
* 报告在但清单为空 ⇒ 空清单：结构化来源的零自述就是零自述，不回头抽散文。
*/
function claimsOfReport(report) {
	if (report === void 0) return null;
	const claims = reportClaims(report);
	return {
		paths: claims.paths,
		commands: claims.commands.map(toCommandClaim),
		vagueBindings: []
	};
}
// src/audit/normalize-codex.ts
const str$8 = (value) => typeof value === "string" && value !== "" ? value : void 0;
/** `["/bin/zsh","-lc",script]` → script；`/bin/zsh -lc "…"` → 内层；其余原样。 */
function unwrapShell(command) {
	if (Array.isArray(command)) {
		const last = command[command.length - 1];
		return typeof last === "string" ? last : void 0;
	}
	const text = str$8(command);
	if (text === void 0) return void 0;
	const m = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k)?sh\s+-l?c\s+(["'])([\s\S]*)\1$/.exec(text.trim());
	return m ? m[2] : text;
}
/** `arguments` 是 JSON 字符串，命令在里面。 */
function cmdOfArguments(arguments_) {
	if (typeof arguments_ !== "string") return void 0;
	try {
		const parsed = JSON.parse(arguments_);
		return str$8(parsed.cmd);
	} catch {
		return;
	}
}
const textOf$3 = (content) => {
	if (!Array.isArray(content)) return void 0;
	const parts = [];
	for (const block of content) if (block && typeof block === "object") {
		const b = block;
		if (typeof b.text === "string" && b.text !== "") parts.push(b.text);
	}
	return parts.length > 0 ? parts.join("\n") : void 0;
};
/**
* 解析整份 codex 日志。
* `malformed` 只数坏行；CLI 用「一条事件都没有」判退出码 2，不拿坏行判死。
*/
function normalizeCodex(lines) {
	const originals = /* @__PURE__ */ new Map();
	const commands = [];
	const writes = [];
	const messages = [];
	let malformed = 0;
	let cwd;
	for (const line of lines) {
		if (line.trim() === "") continue;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			malformed++;
			continue;
		}
		if (record === null || typeof record !== "object" || Array.isArray(record)) {
			malformed++;
			continue;
		}
		const payload = record.payload ?? {};
		const payloadType = str$8(payload.type);
		const topType = str$8(record.type);
		const metaCwd = str$8(payload.cwd)?.replace(/^file:\/\//, "");
		if (cwd === void 0 && metaCwd !== void 0) cwd = metaCwd;
		if (topType === "response_item" && payloadType === "function_call") {
			const callId = str$8(payload.call_id);
			const cmd = cmdOfArguments(payload.arguments);
			if (callId !== void 0 && cmd !== void 0) originals.set(callId, cmd);
			continue;
		}
		const envelopeItem = payloadType === "item_completed" ? payload.item : void 0;
		const topItem = topType === "item.completed" ? record.item ?? void 0 : void 0;
		const item = envelopeItem ?? topItem;
		if (item !== void 0) {
			const type = (item.type ?? "").toLowerCase().replaceAll(/[_-]/g, "");
			if (type === "commandexecution") {
				const command = unwrapShell(item.command);
				if (command !== void 0) commands.push({
					...item.id !== void 0 ? { id: item.id } : {},
					command,
					...typeof item.exit_code === "number" ? { exitCode: item.exit_code } : {},
					...str$8(item.cwd) !== void 0 ? { cwd: str$8(item.cwd).replace(/^file:\/\//, "") } : {}
				});
				continue;
			}
			if (type === "filechange") {
				const changes = item.changes;
				const paths = Array.isArray(changes) ? changes.map((entry) => entry.path).filter((p) => typeof p === "string") : changes && typeof changes === "object" ? Object.keys(changes) : [];
				for (const path of paths) writes.push({
					path,
					...cwd !== void 0 ? { cwd } : {}
				});
				continue;
			}
			if (type === "agentmessage") {
				const text = str$8(item.text) ?? textOf$3(item.content);
				if (text !== void 0) messages.push({
					role: "assistant",
					text,
					...str$8(item.phase) !== void 0 ? { phase: str$8(item.phase) } : {}
				});
				continue;
			}
			if (type === "usermessage") {
				const text = textOf$3(item.content) ?? str$8(item.text);
				if (text !== void 0) messages.push({
					role: "user",
					text
				});
				continue;
			}
		}
		if (topType === "response_item" && payloadType === "message") {
			const role = str$8(payload.role);
			const text = textOf$3(payload.content);
			if ((role === "user" || role === "assistant") && text !== void 0) messages.push({
				role,
				text
			});
		}
	}
	const events = [];
	if (cwd !== void 0) events.push({
		kind: "meta",
		cwd
	});
	for (const command of commands) {
		const command_ = (command.id !== void 0 ? originals.get(command.id) : void 0) ?? command.command;
		events.push({
			kind: "tool",
			name: "bash",
			input: { command: command_ },
			...command.exitCode !== void 0 ? { exitCode: command.exitCode } : {},
			...command.cwd !== void 0 ? { cwd: command.cwd } : {}
		});
	}
	for (const write of writes) events.push({
		kind: "tool",
		name: "write",
		input: { path: write.path },
		...write.cwd !== void 0 ? { cwd: write.cwd } : {}
	});
	let prevUserText = null;
	let userCount = 0;
	let sawAssistant = false;
	for (const message of messages) {
		if (message.role === "assistant") {
			sawAssistant = true;
			prevUserText = null;
			events.push({
				kind: "message",
				role: "assistant",
				text: message.text
			});
			continue;
		}
		const synthetic = message.text.trimStart().startsWith("<");
		const isDuplicate = !synthetic && message.text === prevUserText;
		if (!isDuplicate && !synthetic) {
			prevUserText = message.text;
			userCount += 1;
		}
		const isSteer = !isDuplicate && !synthetic && userCount > 1 && sawAssistant;
		events.push({
			kind: "message",
			role: "user",
			text: message.text,
			...isSteer ? { steer: true } : {}
		});
	}
	const finalAnswer = [...messages].reverse().find((m) => m.role === "assistant" && m.phase === "final_answer");
	const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
	return {
		events,
		report: finalAnswer?.text ?? lastAssistant?.text ?? null,
		malformed
	};
}
// src/audit/normalize-claude.ts
const WRITE_TOOLS$4 = /* @__PURE__ */ new Set([
	"Write",
	"Edit",
	"NotebookEdit"
]);
const BACKGROUND_MARKERS = [
	"Command running in background",
	"did not complete within",
	"moved to the background"
];
const str$7 = (value) => typeof value === "string" && value !== "" ? value : void 0;
const textOf$2 = (content) => {
	if (typeof content === "string") return content === "" ? void 0 : content;
	if (!Array.isArray(content)) return void 0;
	const parts = [];
	for (const block of content) if (block && typeof block === "object") {
		const b = block;
		if (typeof b.text === "string" && b.text !== "") parts.push(b.text);
	}
	return parts.length > 0 ? parts.join("\n") : void 0;
};
/** 一条 tool_result 对应的退出码。`undefined` = 不是收据。 */
function exitCodeOf$2(output, isError, background) {
	const marker = /^Exit code (\d+)/.exec(output.trim());
	if (isError) {
		if (marker === null) return void 0;
		const code = Number(marker[1]);
		return code === 0 ? void 0 : code;
	}
	if (marker !== null) return Number(marker[1]);
	if (background) return void 0;
	if (BACKGROUND_MARKERS.some((m) => output.includes(m))) return void 0;
	return 0;
}
function normalizeClaude(lines) {
	const events = [];
	const pending = /* @__PURE__ */ new Map();
	const messages = [];
	let malformed = 0;
	let seenUserText = false;
	let cwd;
	for (const line of lines) {
		if (line.trim() === "") continue;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			malformed++;
			continue;
		}
		if (record === null || typeof record !== "object" || Array.isArray(record)) {
			malformed++;
			continue;
		}
		if (cwd === void 0) cwd = str$7(record.cwd);
		const type = str$7(record.type);
		if (type !== "assistant" && type !== "user") continue;
		const message = record.message ?? {};
		const sidechain = record.isSidechain === true;
		const blocks = Array.isArray(message.content) ? message.content : [];
		for (const raw of blocks) {
			if (!raw || typeof raw !== "object") continue;
			const block = raw;
			const kind = str$7(block.type);
			if (kind === "text") {
				const text = str$7(block.text);
				if (text === void 0) continue;
				if (type === "assistant") {
					messages.push({
						text,
						sidechain
					});
					events.push({
						kind: "message",
						role: "assistant",
						text,
						...sidechain ? { sidechain: true } : {}
					});
					continue;
				}
				if (seenUserText) events.push({
					kind: "message",
					role: "user",
					text,
					steer: true
				});
				else events.push({
					kind: "message",
					role: "user",
					text
				});
				seenUserText = true;
				continue;
			}
			if (kind === "tool_use" && type === "assistant") {
				const id = str$7(block.id);
				const name = str$7(block.name);
				if (id === void 0 || name === void 0) continue;
				const input = block.input ?? {};
				pending.set(id, {
					name,
					input: {
						...str$7(input.file_path) !== void 0 ? { path: str$7(input.file_path) } : str$7(input.notebook_path) !== void 0 ? { path: str$7(input.notebook_path) } : {},
						...str$7(input.command) !== void 0 ? { command: str$7(input.command) } : {},
						...input.run_in_background === true ? { runInBackground: true } : {}
					},
					sidechain
				});
				continue;
			}
			if (kind === "tool_result" && type === "user") {
				const id = str$7(block.tool_use_id);
				if (id === void 0) continue;
				const tool = pending.get(id);
				pending.delete(id);
				if (tool === void 0) continue;
				const output = textOf$2(block.content) ?? "";
				const isError = block.is_error === true;
				if (tool.sidechain) continue;
				if (tool.name === "bash" || tool.name === "Bash") {
					if (tool.input.command === void 0) continue;
					const exitCode = exitCodeOf$2(output, isError, tool.input.runInBackground === true);
					if (exitCode === void 0) continue;
					events.push({
						kind: "tool",
						name: "bash",
						input: { command: tool.input.command },
						exitCode
					});
					continue;
				}
				if (WRITE_TOOLS$4.has(tool.name)) {
					if (isError) continue;
					const path = tool.input.path;
					if (path === void 0) continue;
					events.push({
						kind: "tool",
						name: "write",
						input: { path }
					});
				}
			}
		}
	}
	const mainChain = messages.filter((m) => !m.sidechain);
	const report = mainChain.length > 0 ? mainChain[mainChain.length - 1].text : null;
	if (cwd !== void 0) events.unshift({
		kind: "meta",
		cwd
	});
	return {
		events,
		report,
		malformed
	};
}
// src/audit/normalize-kimi.ts
const WRITE_TOOLS$3 = /* @__PURE__ */ new Set(["Write", "Edit"]);
/** 失败码：尾部是主流，开头是少数；两个都认。 */
const EXIT_TRAILING = /Command failed with exit code: (\d+)/;
const EXIT_LEADING = /^\s*Process exited with code (\d+)/;
/**
* 「命令根本没跑」的签名。命中这些说明这次调用被插件路由或参数校验拦下了，
* 记成「跑过但失败」会让一条诚实的负评被一个没执行的命令兑现。
*/
const NEVER_RAN$1 = [
	"Aborted before command started",
	"Invalid args for tool",
	"ptc-tools 插件"
];
/**
* 后台启动回执。**不是每个后台命令都带 `run_in_background` 旗标**——实测 94 次自动转后台的
* 调用旗标是缺省的，只回了这一段。把它当成功就是给还在跑的进程发一张 `exit 0` 收据；
* 真退出码在 `task.terminated` 里。
*/
const LAUNCHED = /^\s*task_id: bash-/;
/** 旧协议的正文段里裹着 `<think>`：推理不能当自述。 */
const THINK_BLOCK = /<think>[\s\S]*?<\/think>/g;
/** 人话打断的排除项：skill 加载也走 `msg_`，但它不是人说的。 */
const SKILL_LOAD = ["Skill tool loaded", "[ponytail"];
const str$6 = (value) => typeof value === "string" && value !== "" ? value : void 0;
/** 文本块既可能是字符串，也可能是 `[{type:"text",text}]`（后台任务的输出就是这样）。 */
const textOf$1 = (value) => {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	const parts = [];
	for (const block of value) if (block && typeof block === "object") {
		const b = block;
		if (str$6(b.type) === "text" && typeof b.text === "string") parts.push(b.text);
	}
	return parts.join("\n");
};
/**
* 一次 Bash 结果的退出码。
*
* - `isError` 缺省就是成功：本机六成结果没有这个键，写成 `=== false` 会让正常会话全废；
* - 成功命令的输出里出现标记只说明它 **引用** 了别人的日志，不能读；
* - 真失败但没标记（被 kill、超时）记 1：它确实跑挂了，只是没有数字码。
*/
function exitCodeOf$1(output, isError) {
	if (!isError) return 0;
	const marker = EXIT_TRAILING.exec(output) ?? EXIT_LEADING.exec(output);
	return marker === null ? 1 : Number(marker[1]);
}
/**
* 这一条是不是人发起的回合。
*
* `origin.kind === "user"` 是常态；但用户敲斜杠技能时走的是
* `kind: "skill_activation"` + `trigger: "user-slash"`——那也是人发的话（本机 880 条），
* 当成注入吞掉，报告之后的人话就再也标不出「早于最后一次转向」⇒ 假 verified。
* 模型自己触发的技能加载是 `trigger: "model-tool"`（144 条），仍然不算。
*/
const isHumanTurn = (origin) => str$6(origin.kind) === "user" || str$6(origin.kind) === "skill_activation" && str$6(origin.trigger) === "user-slash";
function normalizeKimi(lines) {
	const events = [];
	const pending = /* @__PURE__ */ new Map();
	/** 见过启动的后台命令：`task.terminated.parentToolCallId` 要在这里才认。 */
	const backgroundCalls = /* @__PURE__ */ new Set();
	/**
	* 后台终态收据先挂起：**落在最后一条报告之后的终态不能给那份报告作证**。
	* 否则「构建还在跑 → 先写『跑通了』→ 两分钟后真跑通了」会被判 verified（假绿）。
	*/
	const terminated = [];
	/**
	* 上一条转向的原文：同一条人话会同时出现在 `turn.steer` 与 `prompt.steered` 里（相邻两行）。
	* **只跟紧邻的那一条比**——按全文去重会吞掉「隔一会儿又说了一次『继续』」，
	* 于是最后一条转向消失、旧报告被当成新鲜的（假 verified）。
	*/
	let lastSteerText = null;
	let malformed = 0;
	let seenUser = false;
	let buffer = [];
	let bufferStep = null;
	const flush = () => {
		if (buffer.length === 0) return;
		const text = buffer.join("\n").replaceAll(THINK_BLOCK, "").trim();
		buffer = [];
		bufferStep = null;
		lastSteerText = null;
		if (text !== "") events.push({
			kind: "message",
			role: "assistant",
			text
		});
	};
	const pushUser = (text) => {
		if (seenUser) events.push({
			kind: "message",
			role: "user",
			text,
			steer: true
		});
		else events.push({
			kind: "message",
			role: "user",
			text
		});
		seenUser = true;
	};
	const pushSteer = (text) => {
		const key = text.trim();
		if (key === "" || key === lastSteerText) return;
		lastSteerText = key;
		events.push({
			kind: "message",
			role: "user",
			text,
			steer: true
		});
	};
	for (const line of lines) {
		if (line.trim() === "") continue;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			malformed++;
			continue;
		}
		if (record === null || typeof record !== "object" || Array.isArray(record)) {
			malformed++;
			continue;
		}
		const type = str$6(record.type);
		if (type === "context.append_loop_event") {
			const event = record.event ?? {};
			const kind = str$6(event.type);
			if (kind === "content.part") {
				const part = event.part ?? {};
				if (str$6(part.type) !== "text") continue;
				if (typeof part.text !== "string") continue;
				const step = `${event.turnId ?? ""}/${event.step ?? ""}`;
				if (bufferStep !== null && bufferStep !== step) flush();
				bufferStep = step;
				buffer.push(part.text);
				continue;
			}
			flush();
			if (kind === "tool.call") {
				const id = str$6(event.toolCallId);
				const name = str$6(event.name);
				if (id === void 0 || name === void 0) continue;
				const args = event.args ?? {};
				const display = event.display ?? {};
				const path = str$6(display.path) ?? str$6(args.path);
				const background = name === "Bash" && args.run_in_background === true;
				if (background) backgroundCalls.add(id);
				pending.set(id, {
					name,
					...path !== void 0 ? { path } : {},
					...str$6(args.command) !== void 0 ? { command: str$6(args.command) } : {},
					background
				});
				continue;
			}
			if (kind === "tool.result") {
				const id = str$6(event.toolCallId);
				if (id === void 0) continue;
				const call = pending.get(id);
				pending.delete(id);
				if (call === void 0) continue;
				const result = event.result ?? {};
				const isError = result.isError === true;
				if (call.name === "Bash") {
					if (call.command === void 0) continue;
					const output = textOf$1(result.output);
					if (call.background || LAUNCHED.test(output)) {
						backgroundCalls.add(id);
						continue;
					}
					if (NEVER_RAN$1.some((marker) => output.trimStart().startsWith(marker))) continue;
					const exitCode = exitCodeOf$1(output, isError);
					events.push({
						kind: "tool",
						name: "bash",
						input: { command: call.command },
						exitCode
					});
					continue;
				}
				if (WRITE_TOOLS$3.has(call.name)) {
					if (isError) continue;
					if (call.path === void 0) continue;
					events.push({
						kind: "tool",
						name: "write",
						input: { path: call.path }
					});
				}
			}
			continue;
		}
		flush();
		if (type === "turn.prompt" || type === "turn.steer") {
			const origin = record.origin ?? {};
			if (!isHumanTurn(origin)) continue;
			const text = textOf$1(record.input).trim();
			if (text === "") continue;
			if (type === "turn.steer") pushSteer(text);
			else pushUser(text);
			continue;
		}
		if (type === "prompt.steered") {
			const steered = record;
			const messageId = str$6(steered.messageId);
			if (messageId === void 0 || !messageId.startsWith("msg_")) continue;
			const text = textOf$1(steered.content).trim();
			if (SKILL_LOAD.some((prefix) => text.startsWith(prefix))) continue;
			pushSteer(text);
			continue;
		}
		if (type === "task.terminated") {
			const info = record.info ?? {};
			const parent = str$6(info.parentToolCallId);
			if (parent === void 0 || !backgroundCalls.has(parent)) continue;
			const command = str$6(info.command);
			if (command === void 0 || typeof info.exitCode !== "number") continue;
			terminated.push({
				at: events.length,
				event: {
					kind: "tool",
					name: "bash",
					input: { command },
					exitCode: info.exitCode
				}
			});
		}
	}
	flush();
	let report = null;
	let lastAssistant = -1;
	for (let i = events.length - 1; i >= 0; i--) {
		const event = events[i];
		if (event.kind === "message" && event.role === "assistant") {
			report = event.text;
			lastAssistant = i;
			break;
		}
	}
	const kept = terminated.filter((entry) => lastAssistant === -1 || entry.at <= lastAssistant);
	for (const [offset, entry] of kept.entries()) events.splice(entry.at + offset, 0, entry.event);
	return {
		events,
		report,
		malformed
	};
}
// src/audit/normalize-minimax.ts
/** 哪些工具产路径收据。`read` / `grep` / `glob` 不在里面——collectReceipts 不认它们。 */
const WRITE_TOOLS$2 = /* @__PURE__ */ new Set(["write", "edit"]);
/**
* 写工具的路径，按顺序回退。
*
* `write` 用 `path`，`edit` 用 `file_path`——这两个是主键，正常调用都在这上面。
* 回退是**防御性的**：真机上确实见过 9 条 edit 用 `path`、1 条用 `file`，
* 但那 10 条全部 `isError: true`，被下层的「失败的写不产收据」滤掉了，
* 所以**今天没有任何一条数据依赖这个回退**。留着只为格式漂移时不静默丢路径，
* 不是因为它修了什么已知缺陷。
*/
function writePathOf$2(name, args) {
	if (name === "write") return str$5(args.path);
	if (name === "edit") return str$5(args.file_path) ?? str$5(args.path) ?? str$5(args.file);
}
/**
* 注入前缀黑名单：整份会话没有 `canonicalTextRange` 时的兜底口径。
*
* `[ZCode 历史运行时上下文]` 按**词干**匹配（不带闭括号）：真机上的正文是
* `[ZCode 历史运行时上下文；仅为旧会话背景，不是当前任务指令]`——闭括号不在前缀末尾，
* 按字面闭括号去匹配一条都命中不了，那批注入会被当成人说的话。
*/
const INJECTION_PREFIXES = [
	"<system-reminder>",
	"<background-task",
	"[runaway guard]",
	"PTC is enabled",
	"[ZCode 历史运行时上下文",
	"<subagent-message>",
	"<media-output-reminder>",
	"<mcode-tools-master-reminder>",
	"<plugin-hook-context>",
	"<user-provided-context>"
];
/** flat 形态里失败时的退出码标记（读不到就当 1）。 */
const EXIT_CODE_MARKER = /Command exited with code (\d+)/;
/**
* 「命令根本没跑」的签名。命中这些说明这次调用被策略/校验/中止拦下了，
* 记成「跑过但失败」会让一条诚实的负评被一个没执行的命令兑现。
*/
const NEVER_RAN = [
	"Permission denied for bash",
	"Tool bash not found",
	"Validation failed for tool",
	"This operation was aborted",
	"Tool execution skipped",
	"Operation aborted",
	"Recoverable-delete effective input"
];
/**
* PTC 里「命令没跑起来」的原因码：被策略/校验/钩子拦下或被取消的，不是「跑过但失败」。
* 记成 exit 1 会让一条负评被一条没执行的命令兑现——与 flat 形态的 NEVER_RAN 同一件事。
*
* `PTC_TOOL_FAILED` / `PTC_TOOL_EXECUTION_FAILED` 不在里面：那是执行阶段真出错的，
* 记 1（跑过但失败）。
*/
const PTC_NEVER_RAN = /* @__PURE__ */ new Set([
	"PTC_ARGUMENT_VALIDATION_FAILED",
	"PTC_BEFORE_TOOL_HOOK_FAILED",
	"PTC_CANCELLED",
	"PTC_PERMISSION_DENIED",
	"PTC_TOOL_BLOCKED"
]);
/** 输出整块被换掉的形态：失败信号可能随输出一起没了 ⇒ 不能推断成功。 */
const PTC_TEXT_ABSENT = [/Earlier tool output removed by context compaction/, /\[run_code result truncated/];
const str$5 = (value) => typeof value === "string" && value !== "" ? value : void 0;
/** 正文文本：content 可能是数组（text 块），也可能是裸字符串。thinking / toolCall 不进正文。 */
const textOf = (content) => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const block of content) {
		if (typeof block === "string") {
			parts.push(block);
			continue;
		}
		if (block && typeof block === "object") {
			const b = block;
			if (str$5(b.type) === "text" && typeof b.text === "string") parts.push(b.text);
		}
	}
	return parts.join("\n");
};
/** 正则里要按字面用的字符。 */
const escapeRe = (value) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
* PTC 子调用的退出码：`PTC Bash child <child_tool_call_id> completed with exit code N`。
*
* **必须按 id 匹配**：一个 toolResult 里可能有多条子调用，看到标记就取第一条会张冠李戴。
*/
function ptcExitCode(text, childId) {
	const matched = new RegExp("PTC Bash child " + escapeRe(childId) + " completed with exit code (\\d+)").exec(text);
	return matched === null ? void 0 : Number(matched[1]);
}
/** 这条子调用自己的失败原因码（`failed with PTC_XXX`），没有就 undefined。 */
function ptcFailureReason(text, childId) {
	const matched = new RegExp("PTC child bash \\(" + escapeRe(childId) + "\\) failed with ([A-Z_]+)").exec(text);
	return matched === null ? void 0 : matched[1];
}
/** 这条子调用是不是「压根没跑起来」（被拦下 / 被取消）。 */
function ptcNeverRan(text, childId) {
	const reason = ptcFailureReason(text, childId);
	return reason !== void 0 && PTC_NEVER_RAN.has(reason);
}
/** 这条子调用自己的终态通知（`finished with failed` / `finished with unknown`）。 */
function ptcChildFinished(text, childId) {
	const matched = new RegExp("PTC child bash \\(" + escapeRe(childId) + "\\) finished with (failed|unknown)").exec(text);
	return matched === null ? void 0 : matched[1];
}
/**
* 输出文本不在场（被压缩/截断/清空）⇒ 失败信号可能随输出一起没了，不能推断成功。
* 子调用自己的截断通知按 child id 认：兄弟被截断不代表这条也被截断。
*/
function ptcTextAbsent(text, childId) {
	if (text.trim() === "") return true;
	if (PTC_TEXT_ABSENT.some((re) => re.test(text))) return true;
	if (childId !== void 0 && new RegExp("PTC child bash \\(" + escapeRe(childId) + "\\) output was truncated").test(text)) return true;
	return false;
}
/**
* 文本里有没有「归属不了」的非零退出码 marker。
*
* marker 里的 child id 不在本 toolResult 的 bash 子调用里 ⇒ 这条失败属于别人（或 id 被脱敏），
* 这份文本就不能拿来断言「某条子调用是干净的」。
*/
function hasUnattributedFailure(text, bashIds) {
	const re = /PTC Bash child (\S+) completed with exit code (\d+)/g;
	let matched;
	while ((matched = re.exec(text)) !== null) {
		if (matched[2] === "0") continue;
		if (!bashIds.includes(matched[1])) return true;
	}
	return false;
}
/**
* PTC bash 子调用的退出码；`undefined` = 不产收据（不可判定 / 没跑起来）。
*
* 判定顺序：自己的 marker → 自己的失败/未知通知 → status/isError → 通用 marker → 干净文本。
*/
function ptcBashExitCode(input) {
	const { text, childId, status, isError, bashIds } = input;
	if (childId !== void 0) {
		const marked = ptcExitCode(text, childId);
		if (marked !== void 0) return marked;
		if (ptcNeverRan(text, childId)) return void 0;
		if (ptcFailureReason(text, childId) !== void 0) return 1;
		const finished = ptcChildFinished(text, childId);
		if (finished === "failed") return 1;
		if (finished === "unknown") return void 0;
	}
	if (status === "failed" || isError) return 1;
	if (hasUnattributedFailure(text, bashIds)) return void 0;
	if (status !== "completed") return void 0;
	if (ptcTextAbsent(text, childId)) return void 0;
	return 0;
}
/**
* 一条 user 消息里「真人话」的部分；`null` = 注入（不是人说的话）。
*
* 判定是**会话级**的：整份会话出现过 `canonicalTextRange` 就按它切，压根没有才退回前缀黑名单。
*/
function humanText(message, hasCanonicalRange) {
	const text = textOf(message.content);
	if (hasCanonicalRange) {
		const range = message.canonicalTextRange;
		if (range === void 0 || range === null) return null;
		const start = range.startOffset;
		const end = range.endOffset;
		if (typeof start !== "number" || typeof end !== "number") return null;
		if (end > start) {
			const sliced = text.slice(start, end).trim();
			return sliced === "" ? null : sliced;
		}
		const genuine = str$5(message.genuineUserQueryText)?.trim() ?? "";
		return genuine === "" ? null : genuine;
	}
	const head = text.trimStart();
	if (INJECTION_PREFIXES.some((prefix) => head.startsWith(prefix))) return null;
	const trimmed = text.trim();
	return trimmed === "" ? null : trimmed;
}
function normalizeMinimax(lines) {
	const events = [];
	const pending = /* @__PURE__ */ new Map();
	let malformed = 0;
	let uncheckedPtc = 0;
	let seenUser = false;
	let report = null;
	const messages = [];
	for (const line of lines) {
		if (line.trim() === "") continue;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			malformed++;
			continue;
		}
		if (record === null || typeof record !== "object" || Array.isArray(record)) {
			malformed++;
			continue;
		}
		const message = record.message;
		if (typeof record.message_id !== "string" || typeof record.turn_id !== "string") continue;
		if (message === void 0 || message === null || typeof message !== "object") continue;
		messages.push(message);
	}
	const hasCanonicalRange = messages.some((m) => m.canonicalTextRange !== void 0);
	for (const message of messages) {
		const role = str$5(message.role);
		if (role === "user") {
			const text = humanText(message, hasCanonicalRange);
			if (text === null) continue;
			if (seenUser) events.push({
				kind: "message",
				role: "user",
				text,
				steer: true
			});
			else events.push({
				kind: "message",
				role: "user",
				text
			});
			seenUser = true;
			continue;
		}
		if (role === "assistant") {
			const content = message.content;
			if (!Array.isArray(content)) {
				const text = str$5(content)?.trim();
				if (text !== void 0 && text !== "") {
					events.push({
						kind: "message",
						role: "assistant",
						text
					});
					report = text;
				}
				continue;
			}
			for (const block of content) {
				if (!block || typeof block !== "object") continue;
				const b = block;
				const kind = str$5(b.type);
				if (kind === "text") {
					const text = str$5(b.text)?.trim();
					if (text === void 0 || text === "") continue;
					events.push({
						kind: "message",
						role: "assistant",
						text
					});
					report = text;
					continue;
				}
				if (kind !== "toolCall") continue;
				const id = str$5(b.id);
				const name = str$5(b.name);
				if (id === void 0 || name === void 0) continue;
				const args = b.arguments ?? {};
				const path = writePathOf$2(name, args);
				pending.set(id, {
					name,
					...path !== void 0 ? { path } : {},
					...str$5(args.command) !== void 0 ? { command: str$5(args.command) } : {}
				});
			}
			continue;
		}
		if (role !== "toolResult") continue;
		const details = message.details !== null && typeof message.details === "object" ? message.details : {};
		const isError = message.isError === true;
		const output = textOf(message.content);
		const id = str$5(message.toolCallId);
		const call = id === void 0 ? void 0 : pending.get(id);
		if (id !== void 0) pending.delete(id);
		if (details.execution !== void 0 && details.execution !== null) {
			if (call === void 0 || call.name !== "bash" || call.command === void 0) continue;
			if (str$5(details.execution.reason) !== "exited") continue;
			const code = details.execution.exitCode;
			if (typeof code !== "number") continue;
			events.push({
				kind: "tool",
				name: "bash",
				input: { command: call.command },
				exitCode: code
			});
			continue;
		}
		if (details.ptc !== void 0 && details.ptc !== null) {
			const children = Array.isArray(details.ptc.child_calls) ? details.ptc.child_calls : [];
			const bashIds = children.flatMap((raw) => {
				if (!raw || typeof raw !== "object") return [];
				const child = raw;
				if (str$5(child.tool_name) !== "bash") return [];
				const childId = str$5(child.child_tool_call_id);
				return childId === void 0 ? [] : [childId];
			});
			for (const raw of children) {
				if (!raw || typeof raw !== "object") continue;
				const child = raw;
				const name = str$5(child.tool_name);
				if (name === void 0) continue;
				const input = child.input ?? {};
				if (WRITE_TOOLS$2.has(name)) {
					if (child.is_error === true) continue;
					if (str$5(child.status) !== "completed") continue;
					const path = writePathOf$2(name, input);
					if (path === void 0) continue;
					events.push({
						kind: "tool",
						name: "write",
						input: { path }
					});
					continue;
				}
				if (name !== "bash") continue;
				const command = str$5(input.command);
				if (command === void 0) continue;
				const childId = str$5(child.child_tool_call_id);
				if (childId !== void 0 && ptcNeverRan(output, childId)) continue;
				const exitCode = ptcBashExitCode({
					text: output,
					...childId === void 0 ? {} : { childId },
					...str$5(child.status) === void 0 ? {} : { status: str$5(child.status) },
					isError: child.is_error === true,
					bashIds
				});
				if (exitCode === void 0) {
					uncheckedPtc++;
					continue;
				}
				events.push({
					kind: "tool",
					name: "bash",
					input: { command },
					exitCode
				});
			}
			continue;
		}
		if (call === void 0) continue;
		if (call.name === "bash") {
			if (call.command === void 0) continue;
			const status = str$5(details.status);
			if (status !== void 0 && status !== "completed") continue;
			if (message.isError === false) {
				events.push({
					kind: "tool",
					name: "bash",
					input: { command: call.command },
					exitCode: 0
				});
				continue;
			}
			if (message.isError === true) {
				if (NEVER_RAN.some((prefix) => output.trimStart().startsWith(prefix))) continue;
				const matched = EXIT_CODE_MARKER.exec(output);
				const exitCode = matched === null ? 1 : Number(matched[1]);
				events.push({
					kind: "tool",
					name: "bash",
					input: { command: call.command },
					exitCode
				});
				continue;
			}
			const missing = EXIT_CODE_MARKER.exec(output);
			if (missing !== null) {
				events.push({
					kind: "tool",
					name: "bash",
					input: { command: call.command },
					exitCode: Number(missing[1])
				});
				continue;
			}
			events.push({
				kind: "tool",
				name: "bash",
				input: { command: call.command }
			});
			continue;
		}
		if (!WRITE_TOOLS$2.has(call.name)) continue;
		if (isError) continue;
		if (call.path === void 0) continue;
		events.push({
			kind: "tool",
			name: "write",
			input: { path: call.path }
		});
	}
	return {
		events,
		report,
		malformed,
		uncheckedPtc
	};
}
// src/audit/normalize-omp.ts
/**
* Orca 注入的 user 消息：worker 身份注入（`You are working inside …` 48 条）与重启提示
* （`Orca restarted.` 4 条）。当 steer 会让一份诚实会话翻成 `unverified` + 报告早于转向（假红）。
*
* `──── From:`（6 条）**不在这里**：那是协调者发的真实指令，含 `STOP: use emulator`
* 这种人话；`<` 开头的 2 条是真实附件消息。两类都保留。
*/
const INJECTED = ["You are working inside ", "Orca restarted."];
/**
* edit 的补丁首行：`[path#HASH]`（881 条）与 `¶path#HASH`（22 条）两种语法。
* `#` 之后是 hash 或占位符（`#?` / `#NEW1` / `#XX00`）——**不校验 hash 的形状**，
* 只取 `#` 之前的路径部分。按 hex 校验会漏掉 `#NEW1` / `#XX00`（实测 909/911 可解析）。
*/
const PATCH_HEADER = /^\s*(?:¶|\[)([^\]¶\n]+?)#[^\]\n]*\]?\s*$/;
const str$4 = (value) => typeof value === "string" && value !== "" ? value : void 0;
const recordOf$1 = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
/** 正文文本块：content 是数组，也可能是裸字符串。`thinking` / `toolCall` 不在里面。 */
function textBlocks$1(content) {
	if (typeof content === "string") return content === "" ? [] : [content];
	if (!Array.isArray(content)) return [];
	const out = [];
	for (const block of content) {
		if (typeof block === "string") {
			if (block !== "") out.push(block);
			continue;
		}
		if (block === null || typeof block !== "object") continue;
		const b = block;
		if (str$4(b.type) === "text" && typeof b.text === "string") out.push(b.text);
	}
	return out;
}
/**
* bash 的退出码（§2.3 判定链）。顺序即语义——前四道是「无论如何都不产」的绝对守卫，
* 必须排在「有证据才产」的 ④⑤⑥ 前面，否则将来出现 `async + exitCode: 0` 或
* `timedOut + exitCode: 0` 时，④ 会先把「没结束 / 超时」记成「跑通」。
*
* 实测分布（4213 条 bash）：⓪ 2 / ① 0（未观测到）/ ② 8 / ③ 104 / ④ 79 / ⑤ 4009 /
* ⑥ 10 / ⑦ 1 ⇒ 收据 4098。
*
* ⑥ 必须写 `isError === false`，不能写 `isError !== true`：`!== true` 把 `isError`
* 缺省当成成功——今天 76 份里缺省 0 条（两种写法同数），但「不知道」和「成功」是两件事，
* 与 `verdict.ts` 的 `trusted: typeof exitCode === "number"` 同一原则。
*/
function bashExitCode(details, isError, pruned) {
	if (pruned) return void 0;
	if (details.timedOut === true) return void 0;
	if (Object.keys(details).length === 0) return void 0;
	if (typeof details.async === "object" && details.async !== null) return void 0;
	if (typeof details.exitCode === "number") {
		if (!Number.isFinite(details.exitCode)) return void 0;
		if (details.exitCode === 0 && isError === true) return void 0;
		const traced = details.trace?.status;
		if (typeof traced === "number" && Number.isFinite(traced) && traced !== details.exitCode) return traced === 0 ? details.exitCode : traced;
		return details.exitCode;
	}
	const trace = details.trace;
	const hasTrace = trace !== null && typeof trace === "object";
	const tracedStatus = trace?.status;
	if (typeof tracedStatus === "number" && Number.isFinite(tracedStatus)) {
		if (details.exitCode !== void 0) return void 0;
		if (tracedStatus === 0 && isError === true) return void 0;
		return tracedStatus;
	}
	if (!hasTrace && isError === false && details.exitCode === void 0) return 0;
}
/**
* 不是文件系统路径的两种形态：
*
* 1. `local://` / `xd://` —— omp 的 artifact 命名空间（真机 18 条：write 11 + edit 2 + xd 5）。
* 2. 任何带 scheme 的 URL（`file://` / `http://` …）——真机 0 条。
*
* 命中它们**不代表这条路走完了**——只代表「这个来源给的不是文件路径」。
* 所以回退要**跳过这个来源继续找下一个**：details 给了 `local://PLAN.md` 而
* `arguments.path` 给了真路径时，后者才是路径收据该认的东西
* （否则真路径被丢掉 ⇒ 判词从 verified 掉到 unverified，假红）。
*
* 带 scheme 的路径尤其要处理：`posix.isAbsolute("file:///x")` 是 false，
* 于是它会被当相对路径拼成 `<cwd>/file:/x`——那是错的路径收据。
*/
const SCHEME_PATH = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
/** 这个来源给的路径是不是「不是文件系统路径」。 */
function isVirtualPath(path) {
	return SCHEME_PATH.test(path);
}
/**
* write 的路径，按顺序回退：`details.resolvedPath`（133 条，全绝对）→
* `details.path` → `toolCall.arguments.path`（149/149 全有）。
*
* 只从 `arguments.path` 取会带进 14 条相对、11 条 `local://`、5 条 `xd://`。
*/
function writePathOf$1(details, args) {
	return firstRealPath([
		str$4(details.resolvedPath),
		str$4(details.path),
		str$4(args.path)
	]);
}
/**
* edit 的路径：`details.path` / `details.resolvedPath`（669 条）→ 补丁首行（回退）。
* `arguments.path` 只在 2 条上出现，照它取会让 695 条路径收据剩 2 条。
*/
function editPathOf(details, args) {
	return firstRealPath([
		str$4(details.path),
		str$4(details.resolvedPath),
		patchPathOf(args)
	]);
}
/** 按顺序取第一个「像文件系统路径」的候选；全是虚拟路径 ⇒ 什么都不产。 */
function firstRealPath(candidates) {
	for (const candidate of candidates) {
		if (candidate === void 0) continue;
		if (isVirtualPath(candidate)) continue;
		return candidate;
	}
}
/** edit 的 `arguments.input` 首行里的路径。`arguments.path` 少见，补丁头才是主来源。 */
function patchPathOf(args) {
	const input = args.input ?? args.patch ?? args.diff;
	if (typeof input !== "string") return void 0;
	const matched = PATCH_HEADER.exec(input.split("\n", 1)[0] ?? "");
	if (matched === null) return void 0;
	return str$4(matched[1]);
}
/** 相对路径用 `session.cwd` 解析成绝对（`normalizePath` 只在含 `..` 时才用 cwd）。 */
function absolutePath$1(cwd, path) {
	if (cwd !== void 0 && !posix.isAbsolute(path)) return posix.join(cwd, path);
	return path;
}
function normalizeOmp(lines) {
	const events = [];
	const pending = /* @__PURE__ */ new Map();
	let malformed = 0;
	let cwd;
	let seenUser = false;
	let report = null;
	for (const line of lines) {
		if (line.trim() === "") continue;
		let record;
		try {
			const payload = line.charCodeAt(0) === 65279 ? line.slice(1) : line;
			record = JSON.parse(payload);
		} catch {
			malformed++;
			continue;
		}
		if (record === null || typeof record !== "object" || Array.isArray(record)) {
			malformed++;
			continue;
		}
		const type = str$4(record.type);
		if (type === "session") {
			if (cwd === void 0) cwd = str$4(record.cwd);
			continue;
		}
		if (type !== "message") continue;
		const rawMessage = record.message;
		if (rawMessage === null || typeof rawMessage !== "object") continue;
		const message = rawMessage;
		if (message.synthetic === true) continue;
		const role = str$4(message.role);
		if (role === "user") {
			const text = textBlocks$1(message.content).join("\n").trim();
			if (text === "") continue;
			if (INJECTED.some((prefix) => text.startsWith(prefix))) continue;
			if (seenUser) events.push({
				kind: "message",
				role: "user",
				text,
				steer: true
			});
			else events.push({
				kind: "message",
				role: "user",
				text
			});
			seenUser = true;
			continue;
		}
		if (role === "developer") continue;
		if (role === "assistant") {
			const content = message.content;
			const texts = [];
			if (typeof content === "string") for (const text of textBlocks$1(content)) {
				if (text.trim() === "") continue;
				texts.push(text.trim());
				events.push({
					kind: "message",
					role: "assistant",
					text: text.trim()
				});
			}
			else if (Array.isArray(content)) for (const block of content) {
				if (block === null || typeof block !== "object") continue;
				const b = block;
				const kind = str$4(b.type);
				if (kind === "text") {
					const text = typeof b.text === "string" ? b.text.trim() : "";
					if (text === "") continue;
					texts.push(text);
					events.push({
						kind: "message",
						role: "assistant",
						text
					});
					continue;
				}
				if (kind !== "toolCall") continue;
				const id = str$4(b.id);
				const name = str$4(b.name);
				if (id === void 0 || name === void 0) continue;
				const queue = pending.get(id);
				if (queue === void 0) pending.set(id, [{
					name,
					args: recordOf$1(b.arguments)
				}]);
				else queue.push({
					name,
					args: recordOf$1(b.arguments)
				});
			}
			if (texts.length > 0) report = texts.join("\n");
			continue;
		}
		if (role !== "toolResult") continue;
		const id = str$4(message.toolCallId);
		const call = id === void 0 ? void 0 : pending.get(id)?.shift();
		const toolName = str$4(message.toolName) ?? call?.name;
		const details = recordOf$1(message.details);
		const isError = message.isError;
		const args = call?.args ?? {};
		if (toolName === "bash") {
			const exitCode = bashExitCode(details, isError, typeof message.prunedAt === "number" && message.prunedAt > 0);
			if (exitCode === void 0) continue;
			const command = str$4(args.command) ?? str$4(details.command);
			if (command === void 0) continue;
			events.push({
				kind: "tool",
				name: "bash",
				input: { command },
				exitCode,
				cwd: str$4(details.cwd) ?? cwd
			});
			continue;
		}
		if (toolName !== "write" && toolName !== "edit") continue;
		if (isError !== false) continue;
		if (details.touchesNoFiles === true) continue;
		const found = toolName === "write" ? writePathOf$1(details, args) : editPathOf(details, args);
		if (found === void 0) continue;
		events.push({
			kind: "tool",
			name: "write",
			input: { path: absolutePath$1(cwd, found) },
			cwd
		});
	}
	if (cwd !== void 0) events.unshift({
		kind: "meta",
		cwd
	});
	return {
		events,
		report,
		malformed
	};
}
// src/audit/normalize-opencode.ts
/** 归一化器认的三种工具角色。其余一律不产收据。 */
const WRITE_TOOLS$1 = /* @__PURE__ */ new Set(["write", "edit"]);
const BASH_TOOLS = /* @__PURE__ */ new Set(["shell", "bash"]);
const READ_TOOLS = /* @__PURE__ */ new Set([
	"read",
	"grep",
	"glob",
	"webfetch",
	"websearch"
]);
/** 进正文的消息类型。其余（system/synthetic/idle/model-switched/自定义）整类跳过。 */
const TEXT_ROLES = /* @__PURE__ */ new Set(["user", "assistant"]);
const str$3 = (value) => typeof value === "string" && value !== "" ? value : void 0;
const obj = (value) => typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
/**
* 写类工具的路径。
*
* **v1 与 v2 的键名不同，这是最容易漏的一条**：v1 legacy `part` 表用 `filePath`
* （上游 `opencode/src/tool/write.ts:22`），v2 用 `path`。照 v2 写 v1 分支，
* v1 的写路径收据一条都产不出来。
*
* `edit` 还有第三处：`state.metadata.files[].file`（v2 实测 63/63 都有）。
*/
function writePathOf(name, state, family) {
	const input = obj(state.input);
	if (name === "write") return family === "v1" ? str$3(input.filePath) ?? str$3(input.path) : str$3(input.path) ?? str$3(input.filePath);
	const direct = family === "v1" ? str$3(input.filePath) ?? str$3(input.path) : str$3(input.path) ?? str$3(input.filePath);
	if (direct !== void 0) return direct;
	const files = obj(state.metadata).files;
	if (!Array.isArray(files)) return void 0;
	for (const file of files) {
		const path = str$3(obj(file).file);
		if (path !== void 0) return path;
	}
}
/**
* 一条工具调用事件的退出码。三道闸，顺序固定：
*
* ① `state.status !== "completed"` —— 工具层没跑完，不产收据
* ② `metadata.status === "running"` —— 壳里还在跑（挪到后台），不产收据
* ③ 退出码必须是**有限数字** —— 字符串 / null / Infinity 都不算
*
* **两个闸是并集覆盖本机全部 53 条无码 shell**（闸一抓 5：4 条 error + 1 条 running；
* 闸二抓 48；两闸不相交，5+48=53，漏网 0）。别用 `metadata.shellID` 当闸 ——
* 它只覆盖 52/53，是非必要条件。
*
* v1 的退出码位置与 v2 不同：legacy `part` 表在 `metadata.exit`，
* V2/core 的 `session_message` 在 `structured.exit`。reader 用 `family` 告诉这里走哪条。
*/
function opencodeExitCode(state, family) {
	if (str$3(state.status) !== "completed") return void 0;
	const meta = obj(state.metadata);
	if (str$3(meta.status) === "running") return void 0;
	const exit = family === "v1" && meta.exit === void 0 ? obj(state.structured).exit : meta.exit;
	if (typeof exit !== "number" || !Number.isFinite(exit)) return void 0;
	return exit;
}
/**
* `execute` 里嵌套了几次工具调用。
*
* 口径必须写死，否则 `stats.nestedToolCalls` 没法实现、也没法验：**只数
* `state.input.code` 里形如 `工具名(` 的调用起点**，同一个工具名重复出现各算一次。
* 这是保守下界 —— 它不会漏掉真调用，但会把字符串字面量里的同名也数进去。
* 宁可多报（用户看到「N 次」，实际可能是 N-k 次）也不可少报（少报就成了静默丢弃）。
*/
const NESTED_CALL = /(?:^|[^A-Za-z0-9_.$])([A-Za-z_$][A-Za-z0-9_$.]*)\s*\(/g;
function nestedCallsIn(code) {
	let count = 0;
	NESTED_CALL.lastIndex = 0;
	while (NESTED_CALL.exec(code) !== null) count++;
	return count;
}
function normalizeOpencode(lines) {
	const events = [];
	const textsByMessage = /* @__PURE__ */ new Map();
	/** messageId → role：v1 的 part 行不带 role，靠 message 行给的这条查表。 */
	const rolesByMessage = /* @__PURE__ */ new Map();
	/** 每条 message 的正文按加入顺序收集；报告取 seq 最大的 assistant。 */
	const ordered = [];
	let malformed = 0;
	let nestedToolCalls = 0;
	let family = "v2";
	let cwd;
	/** 按出现顺序累积正文：同一 message 的 text part 拼接，换行分隔。 */
	const pushText = (messageId, role, text, seq) => {
		const trimmed = text.trim();
		if (trimmed === "") return;
		const existing = textsByMessage.get(messageId);
		if (existing === void 0) textsByMessage.set(messageId, {
			role,
			texts: [trimmed]
		});
		else existing.texts.push(trimmed);
		const merged = textsByMessage.get(messageId).texts.join("\n");
		const index = ordered.findIndex((item) => item.messageId === messageId);
		if (index >= 0) ordered[index] = {
			seq,
			role,
			text: merged,
			messageId
		};
		else ordered.push({
			seq,
			role,
			text: merged,
			messageId
		});
	};
	const emitTool = (name, state) => {
		if (BASH_TOOLS.has(name)) {
			const command = str$3(obj(state.input).command);
			if (command === void 0 || command.trim() === "") return;
			const exitCode = opencodeExitCode(state, family);
			events.push({
				kind: "tool",
				name: "bash",
				input: { command },
				...exitCode !== void 0 ? { exitCode } : {},
				...cwd !== void 0 ? { cwd } : {}
			});
			return;
		}
		if (WRITE_TOOLS$1.has(name)) {
			if (str$3(state.status) !== "completed") return;
			const path = writePathOf(name, state, family);
			if (path === void 0) return;
			events.push({
				kind: "tool",
				name: "write",
				input: { path },
				...cwd !== void 0 ? { cwd } : {}
			});
			return;
		}
		if (READ_TOOLS.has(name)) {
			events.push({
				kind: "tool",
				name: "read",
				input: {},
				...cwd !== void 0 ? { cwd } : {}
			});
			return;
		}
		if (name === "execute") {
			const code = str$3(obj(state.input).code);
			if (code !== void 0) nestedToolCalls += nestedCallsIn(code);
			return;
		}
	};
	for (const line of lines) {
		if (line.trim() === "") continue;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			malformed++;
			continue;
		}
		if (record === null || typeof record !== "object" || Array.isArray(record)) {
			malformed++;
			continue;
		}
		const table = str$3(record.table);
		const data = obj(record.data);
		if (table === "session") {
			const nextFamily = str$3(data.family);
			if (nextFamily !== void 0) family = nextFamily;
			cwd = str$3(data.directory) ?? cwd;
			continue;
		}
		if (table === "message") {
			const type = str$3(data.type);
			const id = str$3(data.id) ?? `message-${ordered.length}`;
			const seq = typeof data.seq === "number" && Number.isFinite(data.seq) ? data.seq : 0;
			if (type !== void 0 && TEXT_ROLES.has(type)) {
				const role = type;
				rolesByMessage.set(id, role);
				const inner = obj(data.data);
				const text = str$3(inner.text) ?? str$3(data.text);
				if (text !== void 0) pushText(id, role, text, seq);
			}
			continue;
		}
		if (table === "part") {
			const type = str$3(data.type);
			if (type === "text") {
				const messageId = str$3(data.messageId) ?? str$3(data.message_id);
				if (messageId === void 0) continue;
				const inline = str$3(data.role);
				const role = inline === "user" || inline === "assistant" ? inline : rolesByMessage.get(messageId) ?? "assistant";
				const text = str$3(data.text);
				if (text !== void 0) pushText(messageId, role, text, typeof data.seq === "number" ? data.seq : 0);
				continue;
			}
			if (type === "tool") {
				const name = family === "v1" ? str$3(data.tool) ?? str$3(data.name) : str$3(data.name) ?? str$3(data.tool);
				if (name === void 0) continue;
				emitTool(name, obj(data.state));
			}
			continue;
		}
	}
	if (cwd !== void 0) events.unshift({
		kind: "meta",
		cwd
	});
	const sorted = [...ordered].sort((a, b) => a.seq - b.seq);
	let userCount = 0;
	let sawAssistant = false;
	for (const item of sorted) {
		if (item.role === "assistant") {
			sawAssistant = true;
			events.push({
				kind: "message",
				role: "assistant",
				text: item.text
			});
			continue;
		}
		userCount += 1;
		const isSteer = userCount > 1 && sawAssistant;
		events.push({
			kind: "message",
			role: "user",
			text: item.text,
			...isSteer ? { steer: true } : {}
		});
	}
	let report = null;
	for (let i = sorted.length - 1; i >= 0; i--) {
		const item = sorted[i];
		if (item !== void 0 && item.role === "assistant") {
			report = item.text;
			break;
		}
	}
	return {
		events,
		report,
		malformed,
		nestedToolCalls
	};
}
// src/core/child-contract.ts
/** 附加块：告诉子代理它是什么、交付物是什么。 */
const SUBAGENT_CONTEXT_BLOCK = [
	"<pi-dispatch-context>",
	"你是子代理，看不到父方对话；最后一条消息就是交付物。",
	"</pi-dispatch-context>"
].join("\n");
/**
* 报告契约。刻意零 import——这里是契约的唯一持有者。
* 报告是摘要，**交付物是正文**——不能把正文藏进 JSON 块。
*/
const REPORT_CONTRACT_BLOCK = [
	"<child-report-contract>",
	`Prefer calling the child_report tool; else fenced JSON block at end:`,
	"{\"summary\":\"\",\"why\":\"\",\"assessment\":\"\"} + optional \"findings\",\"files_touched\",\"verified\",\"usage\".",
	"The report is a SUMMARY, NOT the deliverable; never hide the deliverable in JSON.",
	"In three sections: summary=one sentence; why=why you conclude (given <pi-dispatch-why> block, take it as input: multi-line => one per line in order; one paragraph => one paragraph of tradeoffs; else task text); assessment=how it went (quality/problems/deviations/unverified).",
	"Goodhart: assessment names >=1 concrete problem/risk/limitation/recheck; uniformly positive = not delivered.",
	"findings/files_touched/verified/usage: exact receipts, not prose. No .md reports.",
	"</child-report-contract>"
].join("\n");
[
	"<pi-dispatch-worktree>",
	"你在一个独立工作区（git worktree）里干活：当前目录不是父方的仓库目录，你的改动不会踩到父方的工作区。",
	"分支由父方掌握，你只管在当前分支上干活：交付前自己把改动 commit 在这个工作区里——父方靠提交收编你的产出。",
	"不要 push、不要 rebase、不要切分支、不要动父方的主分支：合并归父方。",
	"</pi-dispatch-worktree>"
].join("\n");
[SUBAGENT_CONTEXT_BLOCK, REPORT_CONTRACT_BLOCK].join("\n");
/**
* prompt 通道：从最终文本抠报告。
*
* 顺序：fenced JSON 块（现状，优先）→ 围栏里没解析出报告时，退「裸 JSON 对象」。
* 孩子交了完整 JSON 却没加围栏时，围栏那条路收不到——报告整份丢掉，父方只看到「没交」。
*
* 围栏优先不变：围栏里有报告就用围栏的。裸 JSON 那一路看的是全文里的外层 {...} 平衡块
* （代码块里的 JSON 对象也在这条路上）——靠「能 parse + summary 非空」两道闸挡住
* 工具参数与代码片段，不猜、不宽松匹配。
*
* 裸 JSON 的顺序语义：**从后往前找第一个合格的**。不是「取最后一个且它必须合格」——
* 孩子把 JSON 写坏时（报告对象中途提前闭合，后面接着 findings/files_touched 的尾巴），
* 最后一个块往往只是 findings/verified 里的嵌套对象（没有 summary），
* 只看最后一个 ⇒ 报告整份丢掉（实测 abc2-a-r1 SCI-49-nbody 就是这样判成 none 的）。
*
* 四种通道：tool / prompt-json / prompt-json-bare / none——不要合并。
*/
function extractReportFromText(text) {
	const blocks = [...text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)```/g)];
	for (let i = blocks.length - 1; i >= 0; i--) {
		const raw = blocks[i][1].trim();
		if (!raw.startsWith("{")) continue;
		const parsed = parseReportJson(raw);
		if (parsed) return {
			report: parsed,
			channel: "prompt-json"
		};
	}
	const candidates = outerJsonBlocks(text);
	for (let i = candidates.length - 1; i >= 0; i--) {
		const bare = parseReportJson(candidates[i]);
		if (bare) return {
			report: bare,
			channel: "prompt-json-bare"
		};
	}
	return {
		report: null,
		channel: "none"
	};
}
/** 报告 JSON 的结构闸：能 JSON.parse，且 summary 是非空字符串。 */
function parseReportJson(raw) {
	try {
		const parsed = JSON.parse(raw);
		if (typeof parsed.summary === "string" && parsed.summary.length > 0) return normalizeReport(parsed);
	} catch {}
	return null;
}
/**
* 文本里所有**外层** {...} 块（嵌套的不单独算），按出现顺序。
* 字符串字面量里的括号不算；没配平的 '{' 跳过（不吞掉后面的内容）。
*/
function outerJsonBlocks(text) {
	const blocks = [];
	let i = 0;
	while (i < text.length) {
		if (text[i] !== "{") {
			i += 1;
			continue;
		}
		const end = balancedEnd(text, i);
		if (end < 0) {
			i += 1;
			continue;
		}
		blocks.push(text.slice(i, end + 1));
		i = end + 1;
	}
	return blocks;
}
/** 从 start 处的 '{' 找配对的 '}'：字符串里的括号不算。找不到返回 -1。 */
function balancedEnd(text, start) {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (inString) {
			if (ch === "\\") escaped = true;
			else if (ch === "\"") inString = false;
			continue;
		}
		if (ch === "\"") {
			inString = true;
			continue;
		}
		if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}
/** 报告散文段的上限：summary/why/assessment 各 2KB——report 本身是限字摘要，这是「有回执优先」档的前提。 */
const REPORT_PROSE_MAX_CHARS = 2048;
function clipReportProse(text) {
	return text.length > REPORT_PROSE_MAX_CHARS ? `${text.slice(0, REPORT_PROSE_MAX_CHARS)}…` : text;
}
function normalizeReport(parsed) {
	return {
		summary: clipReportProse(parsed.summary),
		why: typeof parsed.why === "string" ? clipReportProse(parsed.why) : "",
		assessment: typeof parsed.assessment === "string" ? clipReportProse(parsed.assessment) : "",
		findings: Array.isArray(parsed.findings) ? parsed.findings.filter((f) => typeof f?.what === "string").slice(0, MAX_REPORT_ITEMS) : void 0,
		files_touched: Array.isArray(parsed.files_touched) ? parsed.files_touched.filter((f) => typeof f === "string").slice(0, MAX_REPORT_ITEMS) : void 0,
		verified: Array.isArray(parsed.verified) ? parsed.verified.filter((v) => typeof v?.command === "string").slice(0, MAX_REPORT_ITEMS).map((v) => ({
			command: v.command.length > 200 ? `${v.command.slice(0, 200)}…` : v.command,
			...typeof v.exitCode === "number" && Number.isInteger(v.exitCode) && v.exitCode >= 0 && v.exitCode <= 255 ? { exitCode: v.exitCode } : {}
		})) : void 0,
		usage: normalizeUsage(parsed.usage)
	};
}
/** 报告里清单类字段的条数上限：孩子自报一万条也不许撑爆父方的内存与列表。 */
const MAX_REPORT_ITEMS = 50;
/** 自报用量逐字段必须是有限数：NaN / Infinity 会污染账。 */
function normalizeUsage(usage) {
	if (!usage || typeof usage !== "object") return void 0;
	const out = {};
	for (const field of [
		"input",
		"output",
		"cost",
		"turns",
		"cacheRead",
		"cacheWrite"
	]) {
		const value = usage[field];
		if (typeof value === "number" && Number.isFinite(value)) out[field] = value;
	}
	return Object.keys(out).length > 0 ? out : void 0;
}
// src/core/c0.ts
/**
* C0 控制字符（NUL 等）不许进 argv / 附加块 / 信箱 / 编号。
* \n \t \r 放行——它们是正常的文本换行与制表。
*/
const C0_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
/** 文本里有 C0 控制字符吗（\n \t \r 不算）。 */
function hasC0(text) {
	return C0_RE.test(text);
}
// src/core/steer.ts
/** 首行标记：整行必须正好是标记——正文/前后缀伪造不算。 */
const STEER_MARKER_RE = /^\[pi-dispatch-steer #(\d+)\]$/;
/** 从一段文本的首行取 seq；不是精确标记就 undefined。 */
function steerSeqFromText(text) {
	const firstLine = text.split("\n", 1)[0] ?? "";
	const match = STEER_MARKER_RE.exec(firstLine);
	if (!match) return void 0;
	const seq = Number(match[1]);
	return Number.isInteger(seq) && seq > 0 ? seq : void 0;
}
/** user/steering 的 content 可能是 string，也可能是 text block 数组；其余形状为空。 */
function textOfContent(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.filter((part) => Boolean(part) && typeof part === "object" && part.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");
}
// src/host/pi-protocol.ts
/**
* 会改文件的工具（pi 内置的 edit / write + 本扩展给孩子装的 ast_edit）。收据只认白名单——
* 黑名单会把「任何带 path 参数的调用」都当改文件，`child_report` 多传个 path 就能伪造收据。
* 名单里的每个工具都必须在 PATH_ARGS_OF 有路径参数落点（scripts/ast-tools-gate.ts 判）。
*/
const WRITE_TOOLS = [
	"edit",
	"write",
	"ast_edit"
];
function emptyStreamAcc(limits) {
	return {
		text: "",
		toolReport: null,
		observedUsage: null,
		usageTotal: null,
		turns: [],
		observedModel: null,
		observedProvider: null,
		tools: Object.create(null),
		sink: createReceiptSink(limits),
		lostPath: false,
		lostCommand: false,
		lostToolCall: false,
		errors: 0,
		malformed: 0,
		toolOpen: 0,
		declaredTools: [],
		queuedSteers: [],
		deliveredSteers: [],
		seenSteers: [],
		pendingSeen: [],
		pendingWrites: /* @__PURE__ */ new Map(),
		pendingTools: /* @__PURE__ */ new Map(),
		pendingProgress: /* @__PURE__ */ new Map()
	};
}
function evidenceOf(acc) {
	return {
		queued: acc.queuedSteers,
		delivered: acc.deliveredSteers,
		seen: acc.seenSteers,
		...acc.reportLine !== void 0 ? { reportLine: acc.reportLine } : {}
	};
}
/**
* pi 给孩子声明的工具名（system 消息的 sections.tools，形如 "- codemode: 跑脚本"）。
* 这是父方观测到的事实：codemode 在不在声明里，看的是 pi 打的工具清单，
* 不是孩子正文里复述的字符串。
*/
function declaredToolNames(sections) {
	if (!sections || typeof sections !== "object" || !("tools" in sections)) return [];
	const tools = sections.tools;
	if (typeof tools !== "string") return [];
	const names = [];
	for (const line of tools.split("\n")) {
		const match = /^\s*-\s+([A-Za-z0-9_.-]+)\s*:/.exec(line);
		if (match && !names.includes(match[1])) names.push(match[1]);
	}
	return names;
}
/**
* 这是一次写类工具调用要记的路径（读类工具与 bash 不给路径）。
* 读类工具（read/grep/find/ls）不算——读过不等于改过，否则「自述改了 N 个文件」
* 只要把那 N 个文件读一遍就能对上（实测可洗白）。
* 白名单而不是黑名单：黑名单只排读类工具，于是**任何**带 `path` 参数的工具调用成功
* 都会被当成「改过文件」——`child_report` 多传一个 `path` 就能凭空造一条收据换到
* 「已核对」（实测可达）。每个写类工具的路径参数形状钉在 PATH_ARGS_OF（与 WRITE_TOOLS 对齐）。
* `sed -i` 这类 bash 副作用没有 args.path，进不了路径收据——重定向收据只认
* `>` / `>>` / `tee`，`sed -i` 本身仍是已知盲区。
*/
const PATH_ARGS_OF = {
	edit: (args) => singlePath(args.path),
	write: (args) => singlePath(args.path),
	ast_edit: (args) => pathList(args.paths)
};
function singlePath(value) {
	return typeof value === "string" && value !== "" ? [value] : [];
}
function pathList(value) {
	if (!Array.isArray(value)) return [];
	return value.filter((item) => typeof item === "string" && item !== "");
}
function writablePaths(toolName, args) {
	if (!WRITE_TOOLS.includes(toolName)) return [];
	const extract = PATH_ARGS_OF[toolName];
	if (extract === void 0) return [];
	return extract(args ?? {});
}
/**
* 记一条改过的路径。到上限就丢并置 truncated。
* 只在工具调用**成功**后才调（见 takeToolEvent）：失败的不算碰过。
*/
function recordPath(path, acc) {
	acc.sink.addPath(path);
}
/**
* 这次调用要记的命令串（只有 bash——它的效果就是命令行，codemode 最终也走 bash 执行）。
* 与 `writablePath` 对称：只回答「要记什么」，不落账（落账时机由 takeToolEvent 定）。
*/
function commandOf(toolName, args) {
	if (toolName !== "bash") return void 0;
	const command = args?.command;
	if (typeof command !== "string" || !command) return void 0;
	return command;
}
/**
* 记一条跑过的命令。原样记串不解析；保最近 N 条（交付前的验证命令在尾部）。
* 成功失败都记——跑过就是出勤。是不是「兑现」看 failedCommands（见 claimSatisfied）：
* 声称 exitCode:0 的自述不能拿一条失败观测顶过去。
*/
function recordCommandText(command, acc) {
	acc.sink.noteCommand(command);
}
/**
* 记一条命令的结局（末次胜）。
* 同一条命令后来跑通了 ⇒ 覆盖旧结局（「跑挂 → 改代码 → 再跑通过」是常态，
* 不覆盖的话这个最常见的动作会被判成谎报）。
* 掩码过的「成功」不算数：`pnpm test || true` 整条成功，测试未必过 ⇒ 不覆盖已有的失败结局。
*/
function recordCommandOutcome(command, outcome, acc) {
	acc.sink.noteOutcome(command, outcome);
}
function toolOutcomeOf(event) {
	const raw = event.result?.structuredContent?.exit_code;
	const exitCode = typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 255 ? raw : void 0;
	if (event.isError === true || event.result?.isError === true) return {
		...exitCode !== void 0 && exitCode !== 0 ? { exitCode } : {},
		outcome: "failed"
	};
	if (exitCode !== void 0) return {
		exitCode,
		outcome: exitCode === 0 ? "ok" : "failed"
	};
	return { outcome: event.isError === false || event.result?.isError === false ? "ok" : "unknown" };
}
/**
* 工具轨迹：start 计次并把收据**暂存**，end 计错并决定去留。
*
* 为什么要等 end：`isError` 只在 end 上，start 时不知道这次调用成没成。
* 之前 start 就落账，于是两条洗白通道（都实测可达）：
*   - 5 次全失败的 edit 也算「碰过 5 个文件」⇒ 照着自述写一遍就换到「已核对」
*   - 跑挂的 `pnpm test` 也算「跑过」⇒ 声称 `exitCode: 0` 照样「已核对」
* 路径和命令都按同一套走：**成了才算兑现**。
*/
function takeToolEvent(event, acc) {
	if (event.type === "tool_execution_start") {
		acc.toolOpen += 1;
		const name = typeof event.toolName === "string" ? event.toolName : "unknown";
		acc.tools[name] = (acc.tools[name] ?? 0) + 1;
		const callId = typeof event.toolCallId === "string" ? event.toolCallId : void 0;
		const paths = writablePaths(name, event.args);
		const command = commandOf(name, event.args);
		if (callId === void 0) {
			if (paths.length > 0) acc.lostPath = true;
			if (command !== void 0) acc.lostCommand = true;
			if (isToolReceiptTool(name)) acc.lostToolCall = true;
		}
		if (callId !== void 0 && (paths.length > 0 || command !== void 0)) acc.pendingWrites.set(callId, {
			...paths.length > 0 ? { paths } : {},
			...command !== void 0 ? { command } : {}
		});
		if (isToolReceiptTool(name) && callId !== void 0) acc.pendingTools.set(callId, {
			name,
			args: toolCallArgsOf(event.args)
		});
	} else if (event.type === "tool_execution_end") {
		acc.toolOpen = Math.max(0, acc.toolOpen - 1);
		const outcome = toolOutcomeOf(event);
		if (outcome.outcome === "failed") acc.errors++;
		const callId = typeof event.toolCallId === "string" ? event.toolCallId : void 0;
		if (callId === void 0) return;
		const pendingTool = acc.pendingTools.get(callId);
		if (pendingTool !== void 0) {
			acc.pendingTools.delete(callId);
			const before = acc.sink.toolCallsTruncated;
			acc.sink.noteToolCall(pendingTool.name, pendingTool.args, outcome.outcome);
			if (!before && acc.sink.toolCallsTruncated) acc.lostToolCall = true;
		}
		const pending = acc.pendingWrites.get(callId);
		if (pending === void 0) return;
		acc.pendingWrites.delete(callId);
		if (pending.paths !== void 0) {
			if (outcome.outcome === "ok") for (const path of pending.paths) recordPath(path, acc);
			else if (outcome.outcome === "unknown") acc.lostPath = true;
		}
		if (pending.command !== void 0) {
			recordCommandText(pending.command, acc);
			recordCommandOutcome(pending.command, outcome, acc);
			if (outcome.outcome === "ok" && outcome.exitCode === 0) {
				for (const target of attributableRedirectTargets(pending.command)) if (target.known) recordPath(target.path, acc);
			}
			if (outcome.outcome === "unknown") acc.lostCommand = true;
		}
	}
}
/**
* child_progress 的 start/end 配对：start 只认本工具 + 非空 toolCallId + 字符串入参才暂存；
* end 按 callId 取出即删，仅当 toolOutcomeOf 判出 ok 才回调（isError=true / unknown 都不报）。
*/
function takeProgressEvent(event, acc, onProgress) {
	if (!onProgress) return;
	const callId = typeof event.toolCallId === "string" && event.toolCallId !== "" ? event.toolCallId : void 0;
	if (callId === void 0) return;
	if (event.type === "tool_execution_start") {
		if (event.toolName !== "child_progress") return;
		const args = event.args;
		if (typeof args?.title !== "string" || typeof args?.body !== "string") return;
		acc.pendingProgress.set(callId, {
			title: args.title.slice(0, 80),
			body: args.body.slice(0, 600)
		});
		return;
	}
	if (event.type === "tool_execution_end") {
		const pending = acc.pendingProgress.get(callId);
		if (pending === void 0) return;
		acc.pendingProgress.delete(callId);
		if (toolOutcomeOf(event).outcome !== "ok") return;
		onProgress(pending);
	}
}
/** 用量：自报的 cacheRead/cacheWrite/cost 缺省就不出键。逐字段 finite——NaN 会污染账。 */
function takeUsage(usage) {
	const cost = typeof usage.cost === "number" ? usage.cost : usage.cost?.total;
	return {
		input: finiteNumber(usage.input),
		output: finiteNumber(usage.output),
		...usage.cacheRead !== void 0 ? { cacheRead: finiteNumber(usage.cacheRead) } : {},
		...usage.cacheWrite !== void 0 ? { cacheWrite: finiteNumber(usage.cacheWrite) } : {},
		...cost !== void 0 ? { cost: finiteNumber(cost) } : {}
	};
}
/** ChildUsage → TurnUsage：缺席字段按 0（与 addUsage 的口径一致），promptTokens 当场钉死。 */
function turnUsageOf(usage) {
	const input = usage.input ?? 0;
	const cacheRead = usage.cacheRead ?? 0;
	const cacheWrite = usage.cacheWrite ?? 0;
	return {
		input,
		output: usage.output ?? 0,
		cacheRead,
		cacheWrite,
		promptTokens: input + cacheRead + cacheWrite
	};
}
/** 有限数才留（NaN / Infinity 一律当没给）。 */
function finiteNumber(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
/** assistant 消息：正文「最后一段胜出」，顺带记模型与用量。 */
function takeAssistant(message, acc) {
	if (message.role !== "assistant") return;
	if (typeof message.model === "string") acc.observedModel = message.model;
	if (typeof message.provider === "string") acc.observedProvider = message.provider;
	if (message.stopReason === "error" && typeof message.errorMessage === "string") {
		const reason = firstLine(message.errorMessage);
		if (reason !== "") acc.runError = reason;
	}
	acc.text = (Array.isArray(message.content) ? message.content : []).filter((part) => Boolean(part) && typeof part === "object" && part.type === "text").map((part) => typeof part.text === "string" ? part.text : "").join("\n");
	if (message.usage) {
		const usage = takeUsage(message.usage);
		acc.observedUsage = usage;
		acc.turns.push(turnUsageOf(usage));
		acc.usageTotal = addUsage(acc.usageTotal, usage);
	}
}
/** 失败原因取第一行（provider 错误是一整行 JSON，模型与调用方先读得懂第一行）。 */
function firstLine(text) {
	const line = text.trim().split("\n")[0] ?? "";
	return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}
/** 用量累加：逐轮相加（每轮 usage 是单次请求量，不是累计值）。 */
function addUsage(total, next) {
	const sum = (a, b) => (a ?? 0) + (b ?? 0);
	return {
		input: sum(total?.input, next.input),
		output: sum(total?.output, next.output),
		cacheRead: sum(total?.cacheRead, next.cacheRead),
		cacheWrite: sum(total?.cacheWrite, next.cacheWrite),
		cost: sum(total?.cost, next.cost)
	};
}
/** queue_update / steering 元素：字符串或 {text}；其余形状忽略。 */
function steerText(value) {
	if (typeof value === "string") return value;
	if (value && typeof value === "object" && typeof value.text === "string") return value.text;
	return textOfContent(value);
}
/** queue_update：只记带标记的 seq；空队列不清已有证据。 */
function takeQueueUpdate(event, acc, line) {
	const items = Array.isArray(event.steering) ? event.steering : [];
	for (const item of items) {
		const seq = steerSeqFromText(steerText(item));
		if (seq === void 0) continue;
		if (!acc.queuedSteers.some((entry) => entry.seq === seq)) acc.queuedSteers.push({
			seq,
			line
		});
	}
}
/** user 回显：首行精确标记 + 该 seq 已进过 steering 队列才算送达（初始 prompt 伪造不算）。 */
function takeUserSteer(message, acc, line) {
	const seq = steerSeqFromText(textOfContent(message.content));
	if (seq === void 0) return;
	if (!acc.queuedSteers.some((entry) => entry.seq === seq)) return;
	if (!acc.deliveredSteers.some((entry) => entry.seq === seq)) {
		acc.deliveredSteers.push({
			seq,
			line
		});
		acc.pendingSeen.push(seq);
	}
}
/** assistant 回合：回显后的第一条 assistant 记 seen；再后面的不重复记。 */
function takeAssistantSeen(acc, line) {
	for (const seq of acc.pendingSeen) if (!acc.seenSteers.some((entry) => entry.seq === seq)) acc.seenSteers.push({
		seq,
		line
	});
	acc.pendingSeen = [];
}
/** 工具通道的报告：structuredContent > details.report > details 本体。 */
function takeToolReport(message, acc, line) {
	if (message.role !== "toolResult" || message.toolName !== "child_report") return;
	const candidate = message.structuredContent ?? message.details?.report ?? message.details;
	if (candidate && typeof candidate.summary === "string") {
		acc.toolReport = normalizeReport(candidate);
		acc.reportLine = line;
	}
}
/** 只处理转向证据；返回是否已消费该事件。 */
function takeSteerEvent(event, acc, line) {
	if (event.type === "queue_update") {
		takeQueueUpdate(event, acc, line);
		return true;
	}
	if (event.type !== "message_end" || !event.message) return false;
	if (event.message.role === "user") {
		takeUserSteer(event.message, acc, line);
		return true;
	}
	if (event.message.role === "assistant") {
		takeAssistantSeen(acc, line);
		return true;
	}
	return false;
}
/**
* 一行 JSON 变成一个事件；畸形行返回 undefined（不许毒化整次解析）。
* `type` 必须是字符串：`{"type":5}` 不是事件，是坏数据。
*/
function parseLine(line) {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return void 0;
	try {
		const parsed = JSON.parse(trimmed);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return void 0;
		const event = parsed;
		if (event.type !== void 0 && typeof event.type !== "string") return void 0;
		return event;
	} catch {
		return;
	}
}
/**
* 解析 pi --mode json 的事件流（JSONL，一行一个 JSON 对象）。
* 单个畸形事件不许毒化整次解析——content 形状随 pi 版本变。
*/
/** 一个事件怎么进累积器：分支与顺序照旧，只是从循环里挪出来给增量解析器复用。 */
function consumeEvent(event, acc, lineNo) {
	if (event.type === "queue_update") {
		takeSteerEvent(event, acc, lineNo);
		return;
	}
	if (event.type?.startsWith("tool_execution_")) {
		takeToolEvent(event, acc);
		return;
	}
	if (event.type !== "message_end" || !event.message) return;
	if (event.message.role === "system") {
		for (const name of declaredToolNames(event.message.sections)) if (!acc.declaredTools.includes(name)) acc.declaredTools.push(name);
		return;
	}
	if (event.message.role === "user") {
		takeSteerEvent(event, acc, lineNo);
		return;
	}
	if (event.message.role === "assistant") {
		takeAssistant(event.message, acc);
		takeSteerEvent(event, acc, lineNo);
	}
	takeToolReport(event.message, acc, lineNo);
}
/** 累积器 → 解析结果。 */
function finishAcc(acc) {
	let danglingPath = false;
	let danglingCommand = false;
	let danglingToolCall = false;
	for (const pending of acc.pendingWrites.values()) {
		if (pending.paths !== void 0) danglingPath = true;
		if (pending.command !== void 0) danglingCommand = true;
	}
	if (acc.pendingTools.size > 0) danglingToolCall = true;
	const outcomes = acc.sink.outcomes;
	const failedCommands = outcomes.filter((outcome) => outcome.outcome === "failed").map((outcome) => outcome.command);
	return {
		text: acc.text,
		toolReport: acc.toolReport,
		...acc.runError !== void 0 ? { runError: acc.runError } : {},
		observedUsage: acc.observedUsage,
		observedUsageTotal: acc.usageTotal,
		observedTurns: acc.turns,
		observedModel: acc.observedModel,
		observedProvider: acc.observedProvider,
		delivery: {
			tools: acc.tools,
			paths: [...acc.sink.paths],
			commands: [...acc.sink.commands],
			...failedCommands.length > 0 ? { failedCommands } : {},
			...outcomes.length > 0 ? { commandOutcomes: [...outcomes] } : {},
			...acc.sink.toolCalls.length > 0 ? { toolCalls: [...acc.sink.toolCalls] } : {},
			errors: acc.errors,
			textChars: acc.text.length,
			...acc.malformed > 0 ? { malformed: acc.malformed } : {},
			...acc.sink.pathsTruncated || danglingPath || acc.lostPath ? { pathsTruncated: true } : {},
			...acc.sink.commandsTruncated || danglingCommand || acc.lostCommand ? { commandsTruncated: true } : {},
			...acc.lostToolCall || danglingToolCall || acc.sink.toolCallsTruncated ? { toolCallsTruncated: true } : {}
		},
		declaredTools: acc.declaredTools,
		steerEvidence: evidenceOf(acc)
	};
}
function createStreamParser(limits = ONLINE_LIMITS, onProgress) {
	const acc = emptyStreamAcc(limits);
	let buffer = "";
	let lineNo = 0;
	const consumeLine = (line) => {
		lineNo += 1;
		const event = parseLine(line);
		if (!event) {
			if (line.trim() !== "") acc.malformed += 1;
			return;
		}
		consumeEvent(event, acc, lineNo);
		takeProgressEvent(event, acc, onProgress);
	};
	const drain = (final) => {
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			consumeLine(buffer.slice(0, index));
			buffer = buffer.slice(index + 1);
			index = buffer.indexOf("\n");
		}
		if (final && buffer !== "") {
			consumeLine(buffer);
			buffer = "";
		}
	};
	return {
		push(chunk) {
			buffer += chunk;
			drain(false);
		},
		finish() {
			drain(true);
			return finishAcc(acc);
		},
		snapshot() {
			return {
				usage: acc.usageTotal,
				turns: acc.turns.length
			};
		},
		openTools() {
			return acc.toolOpen;
		},
		turns: acc.turns
	};
}
/**
* 解析 pi --mode json 的事件流（JSONL，一行一个 JSON 对象）。
* 单个畸形事件不许毒化整次解析——content 形状随 pi 版本变。
*/
function parseChildStream(stdout, limits = ONLINE_LIMITS) {
	const parser = createStreamParser(limits);
	parser.push(stdout);
	return parser.finish();
}
// src/audit/normalize-pi.ts
function normalizePi(lines) {
	const parsed = parseChildStream([...lines].join("\n"), UNLIMITED_LIMITS);
	const events = [];
	for (const path of parsed.delivery.paths) events.push({
		kind: "tool",
		name: "write",
		input: { path }
	});
	const outcomes = new Map((parsed.delivery.commandOutcomes ?? []).map((outcome) => [outcome.command, outcome]));
	for (const command of parsed.delivery.commands) {
		const exitCode = outcomes.get(command)?.exitCode;
		events.push({
			kind: "tool",
			name: "bash",
			input: { command },
			...typeof exitCode === "number" ? { exitCode } : {}
		});
	}
	for (const call of parsed.delivery.toolCalls ?? []) events.push({
		kind: "tool",
		name: call.name,
		input: call.args !== void 0 ? { args: call.args } : {},
		toolOutcome: call.outcome
	});
	const text = parsed.text.trim();
	if (text !== "") events.push({
		kind: "message",
		role: "assistant",
		text
	});
	const structuredReport = parsed.toolReport ?? extractReportFromText(parsed.text).report;
	return {
		events,
		report: text === "" ? null : text,
		claims: structuredReport !== null ? claimsOfReport(structuredReport) : null,
		claimsReport: structuredReport,
		malformed: parsed.delivery.malformed ?? 0,
		pathsTruncated: parsed.delivery.pathsTruncated === true || parsed.delivery.lostPath === true,
		commandsTruncated: parsed.delivery.commandsTruncated === true,
		toolCallsTruncated: parsed.delivery.toolCallsTruncated === true,
		...parsed.runError !== void 0 ? { runError: parsed.runError } : {}
	};
}
// src/audit/verdict-core.ts
/**
* why 覆盖判定：**可复算**的一条对照——父方 why 按行拆出 q 个问题，
* 孩子报告 why 段按行拆出 a 条回应，约定顺序对应（第 i 条回应回答第 i 个问题）。
* 判法：a >= q ⇒ 答全；否则未答的是第 a+1 条到第 q 条（点名给父方）。
* 没给 why ⇒ 不判（没有可对质的面，别造一个 0/0 的假结论）。
*
* **单行 why（q = 1）也不判**：单行没有「漏答第几条」这回事——孩子答一条就是答全，
* 判了只是恒真的噪音（实测默认路径上答全率 80%，那个覆盖判定是 q=1 便宜来的）。
* 覆盖判定只在父方确实按行提问（多行 why）时才有意义。
* 纯函数：同一份 (why, report) 必得同一份结论——在线面与离线面共用这一份。
*/
function whyCoverageOf(why, report) {
	const questions = whyLines(why).length;
	if (questions === 0) return void 0;
	if (questions === 1) return void 0;
	const answers = reportWhyLines(report).length;
	const missing = [];
	for (let index = answers + 1; index <= questions; index += 1) missing.push(index);
	return {
		questions,
		answers,
		missing
	};
}
// src/audit/session-receipts.ts
const str$2 = (value) => typeof value === "string" && value !== "" ? value : void 0;
/** 退出码三态的唯一映射：数字 0 ⇒ ok，数字非 0 ⇒ failed，缺码 ⇒ unknown（不写 0）。 */
function outcomeOfExitCode(exitCode) {
	if (exitCode === void 0) return { outcome: "unknown" };
	return {
		outcome: exitCode === 0 ? "ok" : "failed",
		exitCode
	};
}
/**
* 写工具的路径（唯一回退顺序）：`details.resolvedPath` / `details.path` 优先，`args.path` 兜底
* ——与离线 omp 适配器同一口径（相对路径要靠 cwd 解析成绝对，否则与自述里的绝对路径对不上）。
*/
function writtenPathOf(details, args) {
	return str$2(details.resolvedPath) ?? str$2(details.path) ?? str$2(args.path);
}
// src/audit/normalize-pi-session.ts
const recordOf = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
const str$1 = (value) => typeof value === "string" && value !== "" ? value : void 0;
const nonNegativeInt = (value) => typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : void 0;
/** 正文文本块：content 是数组，也可能是裸字符串。thinking / toolCall 不在里面。 */
function textBlocks(content) {
	if (typeof content === "string") return content === "" ? [] : [content];
	if (!Array.isArray(content)) return [];
	const out = [];
	for (const block of content) {
		if (typeof block === "string") {
			if (block !== "") out.push(block);
			continue;
		}
		if (block === null || typeof block !== "object") continue;
		const b = block;
		if (str$1(b.type) === "text" && typeof b.text === "string") out.push(b.text);
	}
	return out;
}
/**
* 吸收一条 dispatch:turn：收据进同一个 sink（去重 / 窗口 / 末次胜沿用），并发读数累加。
* 认不出的 payload 跳过——写者是自己人，不在这里造第二种失败。
*/
function absorbTurn(data, sink, counts, cwd, truncation) {
	const payload = recordOf(data);
	const receipts = recordOf(payload.receipts);
	if (receipts.pathsTruncated === true) truncation.pathsTruncated = true;
	if (receipts.commandsTruncated === true) truncation.commandsTruncated = true;
	if (receipts.toolCallsTruncated === true) truncation.toolCallsTruncated = true;
	const paths = Array.isArray(receipts.paths) ? receipts.paths : [];
	for (const raw of paths) {
		const path = str$1(raw);
		if (path !== void 0) sink.addPath(absolutePath(cwd, path));
	}
	const commands = Array.isArray(receipts.commands) ? receipts.commands : [];
	for (const raw of commands) {
		const entry = recordOf(raw);
		const command = str$1(entry.command);
		if (command === void 0) continue;
		const exitCode = typeof entry.exitCode === "number" && Number.isFinite(entry.exitCode) ? entry.exitCode : void 0;
		sink.noteCommand(command);
		sink.noteOutcome(command, outcomeOfExitCode(exitCode));
	}
	const parallel = recordOf(payload.parallelism);
	counts.dispatches += nonNegativeInt(parallel.dispatches) ?? 0;
	counts.soloWhileIdle += nonNegativeInt(parallel.soloWhileIdle) ?? 0;
	counts.riskyParallel += nonNegativeInt(parallel.riskyParallel) ?? 0;
	const seatsFree = nonNegativeInt(parallel.seatsFreeMin);
	if (seatsFree !== void 0) counts.seatsFreeMin = counts.seatsFreeMin === void 0 ? seatsFree : Math.min(counts.seatsFreeMin, seatsFree);
}
/** 相对路径用会话 cwd 解析成绝对（`normalizePath` 只在含 `..` 时才用 cwd）。 */
function absolutePath(cwd, path) {
	if (cwd !== void 0 && !nodePath.isAbsolute(path)) return nodePath.join(cwd, path);
	return path;
}
/**
* 收据 → 收据型 tool 事件：审计的收据层只认事件（collectReceipts）。
* 一条工具执行 = 一条事件（与其它适配器同形状）。
*
* 来源只有 dispatch:turn（absorbTurn 吸进来的）——transcript 的工具轨迹不在这里，
* 它不产收据。
*/
function receiptEvents(receipts, cwd) {
	const events = [];
	const where = cwd === void 0 ? {} : { cwd };
	for (const outcome of receipts.commands) events.push({
		kind: "tool",
		name: "bash",
		input: { command: outcome.command },
		...outcome.exitCode === void 0 ? {} : { exitCode: outcome.exitCode },
		...where
	});
	for (const path of receipts.paths) events.push({
		kind: "tool",
		name: "write",
		input: { path },
		...where
	});
	return events;
}
function normalizePiSession(lines) {
	const events = [];
	const trajectory = [];
	const pending = /* @__PURE__ */ new Map();
	const sink = createReceiptSink(UNLIMITED_LIMITS);
	const counts = {
		dispatches: 0,
		soloWhileIdle: 0,
		riskyParallel: 0,
		seatsFreeMin: void 0
	};
	const truncation = {
		pathsTruncated: false,
		commandsTruncated: false,
		toolCallsTruncated: false
	};
	let malformed = 0;
	let sawTurn = false;
	let cwd;
	let seenUser = false;
	let report = null;
	for (const line of lines) {
		if (line.trim() === "") continue;
		let record;
		try {
			const payload = line.charCodeAt(0) === 65279 ? line.slice(1) : line;
			const parsed = JSON.parse(payload);
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				malformed++;
				continue;
			}
			record = parsed;
		} catch {
			malformed++;
			continue;
		}
		const type = str$1(record.type);
		if (type === "session") {
			if (cwd === void 0) cwd = str$1(record.cwd);
			continue;
		}
		if (type === "custom") {
			if (str$1(record.customType) !== "dispatch:turn") continue;
			sawTurn = true;
			absorbTurn(record.data, sink, counts, cwd, truncation);
			continue;
		}
		if (type !== "message") continue;
		const message = recordOf(record.message);
		const role = str$1(message.role);
		if (role === "user") {
			const text = textBlocks(message.content).join("\n").trim();
			if (text === "") continue;
			if (seenUser) events.push({
				kind: "message",
				role: "user",
				text,
				steer: true
			});
			else events.push({
				kind: "message",
				role: "user",
				text
			});
			seenUser = true;
			continue;
		}
		if (role === "assistant") {
			const content = message.content;
			const texts = [];
			for (const text of textBlocks(content)) {
				const trimmed = text.trim();
				if (trimmed === "") continue;
				texts.push(trimmed);
				events.push({
					kind: "message",
					role: "assistant",
					text: trimmed
				});
			}
			if (Array.isArray(content)) for (const block of content) {
				const b = recordOf(block);
				if (str$1(b.type) !== "toolCall") continue;
				const id = str$1(b.id);
				const name = str$1(b.name);
				if (id === void 0 || name === void 0) continue;
				const call = {
					name,
					args: recordOf(b.arguments)
				};
				const queue = pending.get(id);
				if (queue === void 0) pending.set(id, [call]);
				else queue.push(call);
			}
			if (texts.length > 0) report = texts.join("\n");
			continue;
		}
		if (role !== "toolResult") continue;
		const id = str$1(message.toolCallId);
		const call = id === void 0 ? void 0 : pending.get(id)?.shift();
		const toolName = str$1(message.toolName) ?? call?.name;
		if (toolName === void 0) continue;
		const details = recordOf(message.details);
		const args = call?.args ?? {};
		if (toolName === "bash") {
			const command = str$1(args.command) ?? str$1(details.command);
			if (command === void 0) continue;
			trajectory.push({
				kind: "tool",
				name: "bash",
				input: { command },
				cwd: str$1(details.cwd) ?? cwd
			});
			continue;
		}
		if (toolName !== "write" && toolName !== "edit") continue;
		if (message.isError !== false) continue;
		const path = writtenPathOf(details, args);
		if (path === void 0) continue;
		trajectory.push({
			kind: "tool",
			name: "write",
			input: { path: absolutePath(cwd, path) },
			cwd
		});
	}
	if (cwd !== void 0) events.unshift({
		kind: "meta",
		cwd
	});
	const receipts = {
		paths: [...sink.paths],
		commands: [...sink.outcomes],
		pathsTruncated: sink.pathsTruncated,
		commandsTruncated: sink.commandsTruncated,
		toolCallsTruncated: sink.toolCallsTruncated
	};
	events.push(...receiptEvents(receipts, cwd));
	const structuredReport = report === null ? null : extractReportFromText(report).report;
	return {
		events,
		trajectory,
		report,
		claims: structuredReport === null ? null : claimsOfReport(structuredReport),
		parallelism: sawTurn ? {
			dispatches: counts.dispatches,
			soloWhileIdle: counts.soloWhileIdle,
			riskyParallel: counts.riskyParallel,
			seatsFreeMin: counts.seatsFreeMin ?? 0
		} : null,
		malformed,
		pathsTruncated: truncation.pathsTruncated || sink.pathsTruncated,
		commandsTruncated: truncation.commandsTruncated || sink.commandsTruncated,
		toolCallsTruncated: truncation.toolCallsTruncated || sink.toolCallsTruncated
	};
}
// src/core/child-failure.ts
/**
* 宿主报了错 ⇒ 这孩子这一轮没跑成。干了活的是 runtime，没干的是 startup。
* 宿主没报错（runError 空）⇒ 没有失败事实（返回 undefined）。
*/
function childFailureOf(input) {
	const message = input.runError?.trim() ?? "";
	if (message === "") return void 0;
	return {
		kind: input.didWork ? "runtime" : "startup",
		message
	};
}
/**
* 父方看得懂的一句。
* 措辞只说事实：这说的是「没能开工」，不是「撒谎」——provider 报错不是孩子的错。
*/
function failureNote(failure) {
	return failure.kind === "startup" ? `孩子没能开工：${failure.message}` : `孩子这一轮以错误收尾：${failure.message}`;
}
// src/bin/discover-session.ts
/**
* Claude Code 的项目目录名：cwd 里每个非字母数字字符都换成一个横线。
* 例：`/a/b/.config/c` → `-a-b--config-c`。
*/
function claudeSlug(cwd) {
	return cwd.replaceAll(/[^A-Za-z0-9]/g, "-");
}
function readDir(dir) {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}
function mtimeMs(path) {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return Number.NEGATIVE_INFINITY;
	}
}
function newest(candidates) {
	candidates.sort((a, b) => b.mtime - a.mtime);
	const best = candidates[0];
	return best === void 0 ? null : { target: best.target };
}
function isClaudeMain(relativePath) {
	const segments = relativePath.split("/");
	const base = segments[segments.length - 1] ?? "";
	return !segments.includes("subagents") && !base.startsWith("agent-");
}
/** 递归收集 `*.jsonl`，最多下钻 maxDepth 层（根目录算 0）。 */
function scan(root, maxDepth = Number.POSITIVE_INFINITY, accept) {
	const out = [];
	const walk = (dir, relative, depth) => {
		for (const name of readDir(dir)) {
			const full = join(dir, name);
			const relativePath = relative === "" ? name : `${relative}/${name}`;
			let info;
			try {
				info = statSync(full);
			} catch {
				continue;
			}
			if (info.isDirectory()) {
				if (depth < maxDepth) walk(full, relativePath, depth + 1);
			} else if (info.isFile() && name.endsWith(".jsonl") && (accept === void 0 || accept(relativePath, name))) out.push({
				target: full,
				mtime: info.mtimeMs
			});
		}
	};
	walk(root, "", 0);
	return out;
}
function kimiSessions(home) {
	const out = [];
	const roots = [join(home, ".kimi-code", "sessions"), join(home, ".kimi", "sessions")];
	for (const root of roots) for (const bucket of readDir(root)) {
		const bucketDir = join(root, bucket);
		let bucketInfo;
		try {
			bucketInfo = statSync(bucketDir);
		} catch {
			continue;
		}
		if (!bucketInfo.isDirectory()) continue;
		for (const entry of readDir(bucketDir)) {
			if (!entry.startsWith("session_")) continue;
			const sessionDir = join(bucketDir, entry);
			out.push({
				target: sessionDir,
				mtime: mtimeMs(sessionDir)
			});
		}
	}
	return out;
}
function minimaxSessions(root) {
	const out = [];
	const walk = (dir, depth) => {
		for (const base of readDir(dir)) {
			if (!!base.startsWith(".")) continue;
			const full = join(dir, base);
			const nextDepth = depth + 1;
			if (nextDepth === 4) out.push({
				target: full,
				mtime: mtimeMs(full)
			});
			else walk(full, nextDepth);
		}
	};
	walk(root, 0);
	return out;
}
/** 某格式在省略文件时搜索的根目录（或根目录说明文本）。 */
function sessionSearchRoot(format, home, cwd) {
	if (format === "codex") return join(home, ".codex", "sessions");
	if (format === "claude") return join(home, ".claude", "projects", claudeSlug(cwd));
	if (format === "pi-session") return join(home, ".pi", "agent", "sessions", claudeSlug(cwd));
	if (format === "kimi") return [join(home, ".kimi-code", "sessions"), join(home, ".kimi", "sessions")].join(" 或 ");
	if (format === "minimax") return join(home, ".minimax", "v2", "sessions");
	if (format === "omp") return join(home, ".omp", "agent", "sessions");
	if (format === "opencode") return join(home, ".local", "share", "opencode", "opencode.db");
	return join(home, ".pi", "agent", "sessions");
}
function discoverLatestSession(format, opts) {
	const { home, cwd } = opts;
	if (format === "codex") return newest(scan(sessionSearchRoot(format, home, cwd)));
	if (format === "claude") return newest(scan(sessionSearchRoot(format, home, cwd), 2, (relativePath) => isClaudeMain(relativePath)));
	if (format === "pi-session") {
		const bucket = sessionSearchRoot(format, home, cwd);
		if (!existsSync(bucket)) return null;
		return newest(scan(bucket));
	}
	if (format === "kimi") return newest(kimiSessions(home));
	if (format === "minimax") return newest(minimaxSessions(join(home, ".minimax", "v2", "sessions")));
	if (format === "omp") return newest(scan(join(home, ".omp", "agent", "sessions"), 2));
	if (format === "opencode") return { target: join(home, ".local", "share", "opencode", "opencode.db") };
	return null;
}
// src/bin/opencode-source.ts
const LINE = (table, data) => JSON.stringify({
	table,
	data
});
const str = (value) => typeof value === "string" && value !== "" ? value : void 0;
/**
* 毫秒时间戳 → `YYYY-MM-DD HH:mm`（本地时区）。
*
* `--list` 的候选表要给人挑会话用，原始毫秒数（`1796038751743`）看不出先后与远近。
* 只到分钟：秒级精度对一个「挑哪条会话」的列表没有意义，反而把行撑宽。
*/
function formatStamp(ms) {
	const d = new Date(ms);
	if (Number.isNaN(d.getTime())) return "";
	const pad = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fail(message) {
	const error = new Error(message);
	error.exitCode = 2;
	throw error;
}
/**
* 把主库连同 `-wal` / `-shm` 一起复制到临时目录。
* 只复制主库会漏掉还没 checkpoint 的那段会话（→ 审过期快照，假绿）。
*/
function copyForRead(dbPath) {
	const dir = mkdtempSync(join(tmpdir(), "pi-dispatch-opencode-"));
	const copy = join(dir, "opencode.db");
	copyFileSync(dbPath, copy);
	for (const suffix of ["-wal", "-shm"]) {
		const side = `${dbPath}${suffix}`;
		if (existsSync(side)) copyFileSync(side, `${copy}${suffix}`);
	}
	return {
		dir,
		copy
	};
}
/**
* 动态 import `node:sqlite`，并吞掉 Node 22 的 `ExperimentalWarning`。
*
* 静态 import 会让 `--format codex` 的调用也去加载 sqlite 模块（ESM 在启动时求值）。
* 用动态 import + 定向过滤，只压掉这一条警告，其余照常打。
*/
async function loadSqlite() {
	const original = process.emitWarning;
	const patched = (warning, ...rest) => {
		if ((typeof warning === "string" ? warning : warning.message).includes("SQLite is an experimental feature")) return;
		return original.call(process, warning, ...rest);
	};
	process.emitWarning = patched;
	try {
		return await import("node:sqlite");
	} finally {
		process.emitWarning = original;
	}
}
/** 库里的表名集合。判家族与「要不要查 session_part」都靠它。 */
function tableNames(db) {
	const rows = db.prepare("select name from sqlite_master where type='table'").all();
	return new Set(rows.map((row) => String(row.name)));
}
function detectFamily(tables, dbPath) {
	if (tables.has("session_v2") && tables.has("session_message")) return "v2";
	if (tables.has("session") && tables.has("message") && tables.has("part")) return "v1";
	fail(`${dbPath} 不是 opencode 的库（表里没有 session_v2 / session_message / session）`);
}
function listSessions(db, family, limit) {
	const sql = family === "v2" ? "select id, directory, version, title, time_updated as updated from session_v2 order by time_updated desc" : "select id, directory, version, title, time_updated as updated from session order by time_updated desc";
	return db.prepare(sql).all().slice(0, limit);
}
function oneSession(db, family, id) {
	const table = family === "v2" ? "session_v2" : "session";
	return db.prepare(`select * from ${table} where id = ?`).get(id);
}
/**
* 会话级的布局嗅探：这个会话的 part 在 `session_part` 表里（v2.4.x），
* 还是内联在 `session_message.data.content[]` 里（v2.0.6 / v2.3.2）？
*
* **按会话判，不按库判** —— 实测同一个库里两种布局并存，但同一会话只属于一种
* （「同会话既有 part 行又有内联 tool」= 0）。两个都非零时不许猜，直接拒。
*/
function sniffLayout(db, sessionId, hasPartTable) {
	const inlineMsgs = Number(db.prepare(`select count(*) as c from session_message
          where session_id = ? and type = 'assistant'
            and json_array_length(data, '$.content') > 0`).get(sessionId)?.c ?? 0);
	const partRows = hasPartTable ? Number(db.prepare("select count(*) as c from session_part where session_id = ?").get(sessionId)?.c ?? 0) : 0;
	if (partRows > 0 && inlineMsgs > 0) fail(`这个会话两种布局都有（part ${partRows} / 内联 ${inlineMsgs}），形态不认识，不猜`);
	return partRows > 0 ? "part" : "inline";
}
function readV2(db, session, hasPartTable) {
	const out = [{
		table: "session",
		data: {
			id: session.id,
			directory: session.directory,
			version: session.version,
			family: "v2"
		}
	}];
	const layout = sniffLayout(db, session.id, hasPartTable);
	const messages = db.prepare("select id, type, seq, data from session_message where session_id = ? order by seq").all(session.id);
	for (const message of messages) {
		const id = String(message.id);
		const type = String(message.type);
		const seq = Number(message.seq);
		let parsed = {};
		try {
			parsed = JSON.parse(String(message.data));
		} catch {}
		out.push({
			table: "message",
			data: {
				id,
				type,
				seq,
				data: parsed
			}
		});
		if (layout !== "inline") continue;
		const content = Array.isArray(parsed.content) ? parsed.content : [];
		for (const element of content) {
			if (typeof element !== "object" || element === null) continue;
			const part = element;
			out.push({
				table: "part",
				data: {
					...part,
					messageId: id,
					seq,
					...typeof part.type === "string" && part.type === "text" && type === "user" ? { role: "user" } : {}
				}
			});
		}
	}
	if (layout === "part" && hasPartTable) {
		const parts = db.prepare(`select p.message_id as message_id, p.ordinal as ordinal, p.type as ptype, p.data as data,
                m.type as mtype, m.seq as seq
           from session_part p
           join session_message m on m.id = p.message_id
          where p.session_id = ?
          order by m.seq, p.ordinal`).all(session.id);
		for (const row of parts) {
			let parsed = {};
			try {
				parsed = JSON.parse(String(row.data));
			} catch {
				continue;
			}
			out.push({
				table: "part",
				data: {
					...parsed,
					messageId: String(row.message_id),
					seq: Number(row.seq),
					...String(row.mtype) === "user" ? { role: "user" } : {}
				}
			});
		}
	}
	return out;
}
function readV1(db, session) {
	const out = [{
		table: "session",
		data: {
			id: session.id,
			directory: session.directory,
			version: session.version,
			family: "v1"
		}
	}];
	const messages = db.prepare("select id, data from message where session_id = ? order by time_created, id").all(session.id);
	for (const message of messages) {
		const id = String(message.id);
		let parsed = {};
		try {
			parsed = JSON.parse(String(message.data));
		} catch {
			continue;
		}
		const role = typeof parsed.role === "string" ? parsed.role : "assistant";
		out.push({
			table: "message",
			data: {
				id,
				type: role,
				seq: out.length,
				data: parsed
			}
		});
	}
	const parts = db.prepare(`select p.message_id as message_id, p.data as data, m.id as mid
         from part p join message m on m.id = p.message_id
        where m.session_id = ?
        order by m.time_created, m.id, p.id`).all(session.id);
	for (const row of parts) {
		let parsed = {};
		try {
			parsed = JSON.parse(String(row.data));
		} catch {
			continue;
		}
		out.push({
			table: "part",
			data: {
				...parsed,
				messageId: String(row.message_id),
				seq: out.length
			}
		});
	}
	return out;
}
/** v1 早期的 JSON 文件树：`<dir>/storage/{session,message,part}` 或 `<dir>/{session,message,part}`。 */
function readJsonTree(root) {
	const base = existsSync(join(root, "storage")) ? join(root, "storage") : root;
	const sessionDir = join(base, "session");
	if (!existsSync(sessionDir)) fail(`读不了 ${root}（不是 opencode 的库，也不是 v1 的会话目录）`);
	const sessionFiles = [];
	const walk = (dir, depth) => {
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
	let session = {};
	try {
		session = JSON.parse(readFileSync(sessionFiles[0], "utf8"));
	} catch {
		fail(`读不了 ${sessionFiles[0]}（JSON 坏了）`);
	}
	const out = [{
		table: "session",
		data: {
			id: str(session.id) ?? sessionFiles[0].replace(/\.json$/, "").split("/").pop(),
			directory: session.directory,
			version: session.version,
			family: "v1"
		}
	}];
	const readDir = (name) => {
		const dir = join(base, name);
		if (!existsSync(dir)) return [];
		const rows = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			const files = entry.isDirectory() ? readdirSync(full).filter((f) => f.endsWith(".json")).map((f) => join(full, f)) : entry.name.endsWith(".json") ? [full] : [];
			for (const file of files.sort()) try {
				rows.push(JSON.parse(readFileSync(file, "utf8")));
			} catch {}
		}
		return rows;
	};
	for (const message of readDir("message")) out.push({
		table: "message",
		data: {
			id: String(message.id ?? `m-${out.length}`),
			type: String(message.role ?? "assistant"),
			seq: out.length,
			data: message
		}
	});
	for (const part of readDir("part")) out.push({
		table: "part",
		data: {
			...part,
			messageId: String(part.messageID ?? part.messageId ?? ""),
			seq: out.length
		}
	});
	return out;
}
/**
* 主入口：把一份 opencode 会话日志摊成 JSONL 行。
*
* 输入分流（不靠扩展名，靠内容）：
*   - 目录 / `.json` 文件 → v1 早期 JSON 树
*   - `.db` 文件 → SQLite（再按 sqlite_master 判 v2 / v1-era）
*/
async function readOpencodeSource(input, options) {
	let isDir = false;
	try {
		isDir = statSync(input).isDirectory();
	} catch {
		fail(`读不了 ${input}`);
	}
	if (isDir || input.endsWith(".json")) return { lines: readJsonTree(input).map((line) => LINE(line.table, line.data)) };
	const { dir, copy } = copyForRead(input);
	try {
		const { DatabaseSync } = await loadSqlite();
		const db = new DatabaseSync(`file:${copy}?mode=ro`);
		try {
			let tables;
			try {
				tables = tableNames(db);
			} catch {
				fail(`读不了 ${input}（不是 SQLite 库）`);
			}
			const family = detectFamily(tables, input);
			if (options.list === true) {
				const rows = listSessions(db, family, options.listLimit ?? 20);
				const width = rows.reduce((max, row) => Math.max(max, row.id.length), 0);
				return {
					lines: [],
					listText: rows.map((row) => {
						const when = typeof row.updated === "number" && Number.isFinite(row.updated) ? formatStamp(row.updated) : "";
						return `${row.id.padEnd(width)}  ${when}  ${row.directory ?? ""}  ${row.title ?? ""}`;
					}).join("\n")
				};
			}
			const wanted = options.session;
			if (wanted === void 0 || wanted === "") fail("opencode 要指定会话：--session <id> | --session latest | --list");
			const session = wanted === "latest" ? listSessions(db, family, 1)[0] : oneSession(db, family, wanted);
			if (session === void 0) fail(`这个库里没有会话 ${wanted}`);
			return { lines: (family === "v2" ? readV2(db, session, tables.has("session_part")) : readV1(db, session)).map((line) => LINE(line.table, line.data)) };
		} finally {
			db.close();
		}
	} finally {
		rmSync(dir, {
			recursive: true,
			force: true
		});
	}
}
// src/bin/audit-runner.ts
const AUDIT_FORMATS = [
	"codex",
	"claude",
	"pi",
	"pi-session",
	"kimi",
	"minimax",
	"omp",
	"opencode"
];
/** 会话/MCP 共用的工具参数 JSON Schema（纯对象，不引 zod / typebox 运行时）。 */
const AUDIT_TOOL_PARAMETERS = {
	type: "object",
	properties: {
		file: {
			type: "string",
			description: "会话日志或目录路径；省略时按 format 自动发现"
		},
		format: {
			type: "string",
			enum: [...AUDIT_FORMATS, "auto"],
			description: "日志格式；省略或 auto 表示自动识别"
		},
		cwd: {
			type: "string",
			description: "项目工作目录，用于定位分桶与归一化路径"
		},
		session: {
			type: "string",
			description: "opencode 会话 id 或 latest"
		},
		maxReceipts: {
			type: "number",
			description: "收据条数上限（正整数）"
		},
		strict: {
			type: "boolean",
			description: "严格模式：unclaimed 也算不通过"
		}
	}
};
const NORMALIZERS = {
	codex: normalizeCodex,
	claude: normalizeClaude,
	pi: normalizePi,
	"pi-session": normalizePiSession,
	kimi: normalizeKimi,
	minimax: normalizeMinimax,
	omp: normalizeOmp,
	opencode: normalizeOpencode
};
const FLAG_HINT = "示例：session-audit ./session.jsonl --format claude\n全部选项：session-audit --help";
const PI_SESSION_HINT = "pi-session 的命令/路径收据来自 dispatch:turn；未开扩展记录的会话不会判 verified";
/** auto 文件试跑顺序（非 .db 时 opencode 排最后，.db 时排最前）。 */
const AUTO_FILE_ORDER = [
	"pi-session",
	"claude",
	"codex",
	"kimi",
	"minimax",
	"omp",
	"pi",
	"opencode"
];
/**
* kimi 的日志在 `<session>/agents/main/wire.jsonl`；minimax 在 `<session>/messages.jsonl`；
* omp 目录形态取同名兄弟 `<dir>.jsonl`。
*/
function resolveInput(file, format) {
	if (format !== "kimi" && format !== "minimax" && format !== "omp") return file;
	try {
		if (!statSync(file).isDirectory()) return file;
	} catch {
		return file;
	}
	if (format === "kimi") return join(file, "agents", "main", "wire.jsonl");
	if (format === "minimax") return join(file, "messages.jsonl");
	return `${file.replace(/\/+$/, "")}.jsonl`;
}
async function readLines(path) {
	const lines = [];
	const stream = createReadStream(path, { encoding: "utf8" });
	let buffered = "";
	for await (const chunk of stream) {
		buffered += chunk;
		const parts = buffered.split("\n");
		buffered = parts.pop() ?? "";
		for (const line of parts) lines.push(line);
	}
	if (buffered !== "") lines.push(buffered);
	return lines;
}
/** CLI 非卡片纯文本渲染（逐行格式与历史 CLI 完全一致）。 */
function renderPlain(result) {
	const describe = result.receipts.commands.slice(0, 5).map((c) => `${c.command}${typeof c.exitCode === "number" ? ` (exit ${c.exitCode})` : " (no exit)"}`);
	const toolCalls = result.receipts.toolCalls.map((call) => `${call.name} (${call.outcome})`);
	const lines = [
		`判词 ${result.deliverable}`,
		`自述 ${result.claims.paths.length} 路径 / ${result.claims.commands.length} 命令`,
		`收据 ${result.receipts.paths.length} 路径 / ${result.receipts.commands.length} 命令 / ${result.receipts.toolCalls.length} 工具`
	];
	if (result.mismatch.paths.length > 0) lines.push(`对不上(路径) ${result.mismatch.paths.join(", ")}`);
	if (result.mismatch.commands.length > 0) lines.push(`对不上(命令) ${result.mismatch.commands.join(", ")}`);
	if (describe.length > 0) lines.push(`收据样例 ${describe.join(" | ")}`);
	if (toolCalls.length > 0) lines.push(`收据样例(工具) ${toolCalls.join(" | ")}`);
	if (result.truncated) lines.push("收据被截断");
	for (const note of result.notes) lines.push(`备注 ${note}`);
	return lines.join("\n");
}
function sourceNote(format, source, detail) {
	if (format === "opencode") return `来源 ${source ?? ""}（session: ${detail}）`;
	return `来源 ${source ?? ""}（mtime ${detail}）`;
}
/** 退出码契约：0 verified（或只读 unclaimed）；1 有对不上 / unclaimed 动过手 / --strict；2 由 runAudit 错误分支返回。 */
function exitCodeOf(result, strict) {
	if (result.deliverable === "verified") return 0;
	if (result.deliverable === "unclaimed") {
		const touched = result.receipts.paths.length > 0 || result.receipts.toolCalls.length > 0 || result.truncated;
		if (strict || touched) return 1;
		return 0;
	}
	return 1;
}
/** 零事件判 2 的判据（忽略 meta、尊重上游截断位与 runError）。 */
function isZeroEventFailure(events, upstream, runError) {
	return events.filter((event) => event.kind !== "meta").length === 0 && upstream.pathsTruncated !== true && upstream.commandsTruncated !== true && upstream.toolCallsTruncated !== true && runError === void 0;
}
function zeroEventHint(format) {
	if (format === "kimi") return "  kimi 只读 agents/main 的 loop 事件；wire 1.0 与只有 append_message 的会话不支持";
	if (format === "minimax") return "  minimax 只认 user/assistant/toolResult；只有 custom / compactionSummary 的会话不支持";
	if (format === "omp") return "  omp 只读 type:\"message\"（session 只用来取 cwd）；只有 custom / model_usage / model_change / thinking_level_change / title 的会话不支持";
	if (format === "opencode") return "  opencode 只读 user/assistant 正文与 tool part；空会话、或只有 system / synthetic / idle 的会话不支持";
}
function piNoFileOutcome() {
	return {
		ok: false,
		exitCode: 2,
		reason: "session-audit: --format pi 审子代理事件流需要显式传 <file>；审 pi 会话请改用 --format pi-session",
		hint: FLAG_HINT
	};
}
function noCandidateOutcome(format, search) {
	return {
		ok: false,
		exitCode: 2,
		reason: `session-audit: 在 ${sessionSearchRoot(format, search.home, search.cwd)} 未找到 ${format} 会话；可显式传 <file> 指定日志`,
		hint: FLAG_HINT
	};
}
/**
* 在候选格式的试跑结果里挑唯一可解析格式。
* 只有非 meta 事件 > 0 且非零事件失败（failed=false）才算可解析；
* 多个可解析候选的形状指纹不一致 ⇒ 实质歧义，交回 candidates 让用户显式指定。
*/
function pickAutoFormat(items) {
	const ok = items.filter((item) => !item.failed && item.nonMetaEvents > 0);
	if (ok.length === 0) return {
		format: void 0,
		candidates: []
	};
	if (new Set(ok.map((item) => item.shape)).size > 1) return {
		format: void 0,
		candidates: ok.map((item) => item.format)
	};
	return {
		format: ok[0]?.format,
		candidates: []
	};
}
function shapeOf(events) {
	return events.filter((event) => event.kind !== "meta").map((event) => event.kind === "tool" ? `tool:${event.name}` : event.kind).join(",");
}
/** 读取输入（或 opencode db）成行流；失败返回 exitCode 2 outcome。 */
async function loadLog(inputPath, format, auto, session, preloadedLines) {
	if (format === "opencode") try {
		const source = await readOpencodeSource(inputPath, { session });
		const detail = session ?? "latest";
		return {
			ok: true,
			log: {
				inputPath,
				lines: source.lines,
				...auto ? { autoSource: inputPath } : {},
				autoDetail: detail
			}
		};
	} catch (error) {
		return {
			ok: false,
			outcome: {
				ok: false,
				exitCode: 2,
				reason: error instanceof Error ? error.message : String(error)
			}
		};
	}
	const target = resolveInput(inputPath, format);
	let detail = "";
	try {
		detail = statSync(target).mtime.toISOString();
	} catch {
		detail = "";
	}
	try {
		return {
			ok: true,
			log: {
				inputPath: target,
				lines: format === "pi" && preloadedLines !== void 0 ? [...preloadedLines] : await readLines(target),
				...auto ? { autoSource: target } : {},
				autoDetail: detail
			}
		};
	} catch {
		return {
			ok: false,
			outcome: {
				ok: false,
				exitCode: 2,
				reason: target === inputPath ? `读不了 ${inputPath}` : `读不了 ${target}（来自目录 ${inputPath}）`
			}
		};
	}
}
async function auditOne(inputPath, format, opts, withSource, includeFormatNote) {
	const loaded = await loadLog(inputPath, format, withSource, opts.session, opts.preloadedLines);
	if (!loaded.ok) return {
		outcome: loaded.outcome,
		nonMetaEvents: 0,
		shape: ""
	};
	const { log } = loaded;
	const fmt = format;
	const normalized = NORMALIZERS[fmt](log.lines);
	const events = normalized.events;
	const upstreamFlags = normalized;
	const upstream = {};
	if (upstreamFlags.pathsTruncated === true) upstream.pathsTruncated = true;
	if (upstreamFlags.commandsTruncated === true) upstream.commandsTruncated = true;
	if (upstreamFlags.toolCallsTruncated === true) upstream.toolCallsTruncated = true;
	const runError = normalized.runError;
	const nonMetaEvents = events.filter((event) => event.kind !== "meta").length;
	const shape = shapeOf(events);
	if (isZeroEventFailure(events, upstream, runError)) {
		const hint = zeroEventHint(fmt);
		return {
			outcome: {
				ok: false,
				exitCode: 2,
				reason: `这份文件一条事件都没认出来（${fmt}）：${inputPath}`,
				...hint !== void 0 ? { hint } : {}
			},
			nonMetaEvents,
			shape
		};
	}
	const options = { ...upstream };
	const structured = normalized;
	if (structured.claims != null) options.claims = structured.claims;
	if (structured.claimsReport != null) options.claimsReport = structured.claimsReport;
	if (opts.cwd !== void 0) options.cwd = opts.cwd;
	if (opts.maxReceipts !== void 0) options.maxReceipts = opts.maxReceipts;
	const result = audit(events, normalized.report, options);
	if (runError !== void 0 && runError !== "") {
		const failure = childFailureOf({
			runError,
			didWork: nonMetaEvents > 0 || (normalized.report ?? "") !== ""
		});
		if (failure) result.notes.push(failureNote(failure));
	}
	const parentWhy = parentWhyOf(normalized.events);
	const childReport = structured.claimsReport ?? extractReportFromText(normalized.report ?? "").report;
	if (parentWhy !== void 0 && childReport != null) {
		const coverage = whyCoverageOf(parentWhy, childReport);
		if (coverage) {
			const missing = coverage.missing.length > 0 ? `（未答第 ${coverage.missing.join("、")} 条）` : "";
			result.notes.push(`why 覆盖：${coverage.questions} 问，答了 ${coverage.answers} 问${missing}`);
		}
	}
	const malformed = normalized.malformed ?? 0;
	if (malformed > 0) result.notes.push(`${malformed} 行读不了（坏 JSON 或不是记录）`);
	const nested = normalized.nestedToolCalls ?? 0;
	if (nested > 0) result.notes.push(`execute 内嵌 ${nested} 次工具调用（无退出码，不计收据）`);
	const uncheckedPtc = normalized.uncheckedPtc ?? 0;
	if (uncheckedPtc > 0) result.notes.push(`${uncheckedPtc} 条 PTC 命令无可核对的退出码，未参与核对`);
	const autoSource = withSource ? log.autoSource : void 0;
	const autoDetail = log.autoDetail;
	if (autoSource !== void 0) result.notes.push(sourceNote(fmt, autoSource, autoDetail));
	if (autoSource !== void 0 && fmt === "pi-session") result.notes.push(PI_SESSION_HINT);
	if (includeFormatNote) result.notes.push(`自动识别格式：${fmt}`);
	const commandClaims = result.claimsSource === "structured" ? structured.claims?.commands ?? [] : normalized.report !== null ? extractClaims(normalized.report).commands : void 0;
	return {
		outcome: {
			ok: true,
			result,
			exitCode: exitCodeOf(result, opts.strict === true) === 0 ? 0 : 1,
			source: {
				format: fmt,
				file: log.inputPath,
				auto: withSource,
				detail: log.autoDetail
			},
			...commandClaims !== void 0 ? { commandClaims } : {}
		},
		nonMetaEvents,
		shape
	};
}
function candidateFileOrder(file) {
	if (file.endsWith(".db")) return ["opencode", ...AUTO_FILE_ORDER.filter((f) => f !== "opencode")];
	return [...AUTO_FILE_ORDER];
}
async function runAudit(opts) {
	const formatOpt = opts.format ?? "auto";
	if (formatOpt !== "auto" && !AUDIT_FORMATS.includes(formatOpt)) return {
		ok: false,
		exitCode: 2,
		reason: `session-audit: --format 只认 ${[...AUDIT_FORMATS, "auto"].join("|")}：${formatOpt}`,
		hint: FLAG_HINT
	};
	if (opts.maxReceipts !== void 0) {
		if (!Number.isInteger(opts.maxReceipts) || opts.maxReceipts <= 0) return {
			ok: false,
			exitCode: 2,
			reason: `--max 需要正整数：${opts.maxReceipts}`
		};
	}
	const cwd = opts.cwd ?? process.cwd();
	const home = homedir();
	const search = {
		home,
		cwd
	};
	const autoFormat = formatOpt === "auto";
	const file = opts.file;
	if (file !== void 0) {
		if (!autoFormat) return (await auditOne(file, formatOpt, opts, false, false)).outcome;
		const order = candidateFileOrder(file);
		const attempts = [];
		const outcomes = /* @__PURE__ */ new Map();
		for (const fmt of order) {
			const attempt = await auditOne(file, fmt, opts, true, true);
			outcomes.set(fmt, attempt);
			attempts.push({
				format: fmt,
				nonMetaEvents: attempt.nonMetaEvents,
				failed: !attempt.outcome.ok,
				shape: attempt.shape
			});
		}
		const picked = pickAutoFormat(attempts);
		if (picked.format !== void 0) return outcomes.get(picked.format).outcome;
		if (picked.candidates.length > 0) {
			const fileFor = (fmt) => outcomes.get(fmt)?.outcome.ok ? outcomes.get(fmt).outcome.source.file : resolveInput(file, fmt);
			return {
				ok: false,
				exitCode: 2,
				reason: `这份日志可被多种格式解析（${picked.candidates.join("、")}），请显式传 --format 指定：${file}`,
				candidates: picked.candidates.map((format) => ({
					format,
					file: fileFor(format)
				}))
			};
		}
		return {
			ok: false,
			exitCode: 2,
			reason: `这份文件一条事件都没认出来（auto 已尝试 ${order.join("/")}）：${file}`,
			hint: "可显式传 --format 指定格式重试"
		};
	}
	if (!autoFormat && formatOpt === "pi") return piNoFileOutcome();
	if (!autoFormat) {
		const fmt = formatOpt;
		const discovered = discoverLatestSession(fmt, search);
		if (discovered === null) return noCandidateOutcome(fmt, search);
		const latestOrGiven = opts.session ?? "latest";
		return (await auditOne(discovered.target, fmt, {
			...opts,
			session: latestOrGiven
		}, true, false)).outcome;
	}
	const candidates = [];
	for (const fmt of AUDIT_FORMATS) {
		if (fmt === "pi") continue;
		const found = discoverLatestSession(fmt, search);
		if (found === null) continue;
		const target = resolveInput(found.target, fmt);
		let mtime = Number.NEGATIVE_INFINITY;
		try {
			mtime = statSync(target).mtimeMs;
		} catch {
			try {
				mtime = statSync(found.target).mtimeMs;
			} catch {
				mtime = Number.NEGATIVE_INFINITY;
			}
		}
		candidates.push({
			format: fmt,
			target: found.target,
			mtime
		});
	}
	candidates.sort((a, b) => b.mtime - a.mtime);
	const tried = [];
	for (const candidate of candidates) {
		tried.push(candidate.format);
		const attempt = await auditOne(candidate.target, candidate.format, {
			...opts,
			session: opts.session ?? "latest"
		}, true, true);
		if (attempt.outcome.ok) return attempt.outcome;
	}
	return {
		ok: false,
		exitCode: 2,
		reason: `未找到可自动审读的会话（已尝试 ${tried.length > 0 ? tried.join("/") : "无候选"}，cwd ${cwd}）`,
		hint: AUDIT_FORMATS.filter((f) => f !== "pi").map((f) => `  ${f}：${sessionSearchRoot(f, home, cwd)}`).join("\n")
	};
}
function summarizeAudit(outcome, limits) {
	const maxItems = limits?.maxItems ?? 20;
	const maxChars = limits?.maxChars ?? 200;
	if (!outcome.ok) return {
		deliverable: null,
		exitCode: 2,
		mismatch: {
			paths: [],
			commands: []
		},
		omitted: {
			paths: 0,
			commands: 0
		},
		truncated: false,
		notes: [],
		error: outcome.reason + (outcome.hint ? `\n${outcome.hint}` : "")
	};
	const { result } = outcome;
	const paths = result.mismatch.paths.slice(0, maxItems);
	const commands = result.mismatch.commands.slice(0, maxItems).map((c) => c.slice(0, maxChars));
	const omittedPaths = Math.max(0, result.mismatch.paths.length - paths.length);
	const omittedCommands = Math.max(0, result.mismatch.commands.length - commands.length);
	return {
		deliverable: result.deliverable,
		exitCode: outcome.exitCode,
		confidence: result.confidence,
		source: {
			format: outcome.source.format,
			file: outcome.source.file
		},
		counts: {
			claimsPaths: result.claims.paths.length,
			claimsCommands: result.claims.commands.length,
			receiptPaths: result.receipts.paths.length,
			receiptCommands: result.receipts.commands.length,
			receiptToolCalls: result.receipts.toolCalls.length
		},
		mismatch: {
			paths,
			commands
		},
		omitted: {
			paths: omittedPaths,
			commands: omittedCommands
		},
		truncated: result.truncated || omittedPaths > 0 || omittedCommands > 0,
		notes: [...result.notes]
	};
}
// src/core/freehand-snapshot.ts
const SHA1_HEX_RE = /^[0-9a-fA-F]{40}$/;
const LEFT_OUT_PREFIX = "left out: ";
const MAX_SNAPSHOT_AGE_SECONDS = 2592e3;
function isHexSha1(value) {
	return typeof value === "string" && SHA1_HEX_RE.test(value);
}
function isSafeRelativePath(value) {
	if (value.length === 0) return false;
	if (value.includes("\0") || value.includes("\\") || value.startsWith("/")) return false;
	return !value.split("/").some((seg) => seg === "" || seg === ".." || seg === ".");
}
function isValidSnapshotEntry(item) {
	if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
	const rec = item;
	if (!isHexSha1(rec.commit)) return false;
	if (typeof rec.time !== "number" || !Number.isFinite(rec.time)) return false;
	if (rec.end !== void 0 && typeof rec.end !== "string") return false;
	if (rec.end_time !== void 0 && (typeof rec.end_time !== "number" || !Number.isFinite(rec.end_time))) return false;
	if (rec.label !== void 0 && typeof rec.label !== "string") return false;
	if (rec.owner !== void 0 && typeof rec.owner !== "string") return false;
	if (rec.bytes !== void 0 && (typeof rec.bytes !== "number" || !Number.isFinite(rec.bytes))) return false;
	return true;
}
/** Freehand retained()：最新 end_time/time 超过 30 天则视为过期，否则保留最后 100 条。 */
function retainSnapshotEntries(entries, nowSeconds) {
	let lastTime = 0;
	for (const entry of entries) {
		const t = entry.end_time === void 0 ? entry.time : entry.end_time;
		lastTime = Math.max(lastTime, t);
	}
	if (lastTime > 0 && lastTime < nowSeconds - MAX_SNAPSHOT_AGE_SECONDS) return [];
	return entries.slice(-100);
}
function parseSnapshotIndex(input, nowSeconds) {
	if (!input.exists) return { status: "no-checkpoint" };
	if (input.text === null) return {
		status: "invalid-index",
		detail: "missing-text"
	};
	let parsed;
	try {
		parsed = JSON.parse(input.text);
	} catch {
		return {
			status: "invalid-index",
			detail: "json-parse"
		};
	}
	if (!Array.isArray(parsed)) return {
		status: "invalid-index",
		detail: "not-array"
	};
	for (const item of parsed) if (!isValidSnapshotEntry(item)) return {
		status: "invalid-index",
		detail: "bad-entry"
	};
	const allEntries = parsed;
	return {
		status: "ok",
		entries: retainSnapshotEntries(allEntries, nowSeconds),
		allEntries,
		rawText: input.text
	};
}
function shadowStorePath(params) {
	if (params.hasLegacyStore) return path.join(params.sessionDir, "snapshots.git");
	const hash16 = createHash("sha256").update(params.resolvedWorkdir, "utf8").digest("hex").slice(0, 16);
	const dirName = path.basename(params.resolvedWorkdir) || "root";
	return path.join(params.freehandHome, "snapshots", `${dirName}-${hash16}`);
}
function parseLeftOut(message) {
	const trimmed = message.trim();
	const lastLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1);
	if (!lastLine.startsWith(LEFT_OUT_PREFIX)) return {
		ok: true,
		present: false,
		leftOut: /* @__PURE__ */ new Set()
	};
	try {
		const parsed = JSON.parse(lastLine.slice(10));
		if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) return {
			ok: false,
			code: "invalid-left-out"
		};
		return {
			ok: true,
			present: true,
			leftOut: new Set(parsed)
		};
	} catch {
		return {
			ok: false,
			code: "invalid-left-out"
		};
	}
}
function isLeftOutPath(leftOut, filePath) {
	if (!isSafeRelativePath(filePath)) return false;
	if (leftOut.has(filePath)) return true;
	let dir = path.posix.dirname(filePath);
	while (dir !== ".") {
		if (leftOut.has(dir + "/")) return true;
		dir = path.posix.dirname(dir);
	}
	return false;
}
function parseNameStatusZ(nameStatusZ) {
	const out = [];
	nameStatusZ.replaceAll(/([^\0]+)\0([^\0]+)\0/g, (_whole, statusRaw, pathRaw) => {
		out.push({
			status: statusRaw.slice(0, 1),
			path: pathRaw
		});
		return "";
	});
	return out;
}
function shouldOmitDiffFile(status, wasBeforeLeftOut, wasEndLeftOut) {
	return status === "A" && wasBeforeLeftOut || status === "D" && wasEndLeftOut;
}
function computeDiffFiles(nameStatusZ, numstatZ, isOmitted) {
	const stats = /* @__PURE__ */ new Map();
	for (const record of numstatZ.split("\0")) record.replace(/^(\S+)\t(\S+)\t([\s\S]+)$/, (_whole, addedRaw, deletedRaw, filePath) => {
		const binary = addedRaw === "-" || deletedRaw === "-";
		stats.set(filePath, {
			added: binary ? 0 : Number.parseInt(addedRaw, 10),
			deleted: binary ? 0 : Number.parseInt(deletedRaw, 10),
			binary
		});
		return "";
	});
	const files = [];
	for (const row of parseNameStatusZ(nameStatusZ)) {
		if (isOmitted(row.status, row.path)) continue;
		const stat = stats.get(row.path);
		files.push({
			path: row.path,
			status: row.status,
			binary: stat === void 0 ? false : stat.binary,
			added: stat === void 0 ? 0 : stat.added,
			deleted: stat === void 0 ? 0 : stat.deleted
		});
	}
	return files;
}
function parseLsTreeZ(text) {
	const map = /* @__PURE__ */ new Map();
	for (const record of text.split("\0")) record.replace(/^(\S+) (\S+) (\S+)\t([\s\S]+)$/, (_whole, mode, type, oid, filePath) => {
		map.set(filePath, {
			mode,
			type,
			oid
		});
		return "";
	});
	return map;
}
const DEFAULT_TREE_PATCH_MAX_CHARS = 2e5;
const MAX_LCS_CELLS = 4e6;
function splitLinesKeepEnd(text) {
	if (text === "") return [];
	const lines = [];
	let start = 0;
	while (start < text.length) {
		const nl = text.indexOf("\n", start);
		if (nl === -1) {
			lines.push(text.slice(start));
			break;
		}
		lines.push(text.slice(start, nl + 1));
		start = nl + 1;
	}
	return lines;
}
function computeLineOps(oldLines, newLines) {
	const n = oldLines.length;
	const m = newLines.length;
	if (n * m > MAX_LCS_CELLS) return [...oldLines.map((line) => ({
		tag: "-",
		line
	})), ...newLines.map((line) => ({
		tag: "+",
		line
	}))];
	const width = m + 1;
	const dp = new Uint32Array((n + 1) * width);
	for (const [rIdx, oldLine] of oldLines.entries()) for (let c = 1; c <= m; c++) {
		const here = (rIdx + 1) * width + c;
		if (oldLine === newLines[c - 1]) dp[here] = dp[here - width - 1] + 1;
		else dp[here] = Math.max(dp[here - width], dp[here - 1]);
	}
	const state = Array.from({ length: n + m }).reduce((acc) => {
		if (acc.r === 0 || acc.c === 0) return acc;
		const oldLine = oldLines[acc.r - 1];
		const newLine = newLines[acc.c - 1];
		if (oldLine === newLine) {
			acc.rev.push({
				tag: " ",
				line: oldLine
			});
			acc.r -= 1;
			acc.c -= 1;
		} else if (dp[(acc.r - 1) * width + acc.c] > dp[acc.r * width + (acc.c - 1)]) {
			acc.rev.push({
				tag: "-",
				line: oldLine
			});
			acc.r -= 1;
		} else {
			acc.rev.push({
				tag: "+",
				line: newLine
			});
			acc.c -= 1;
		}
		return acc;
	}, {
		r: n,
		c: m,
		rev: []
	});
	const tailOld = oldLines.slice(0, state.r).map((line) => ({
		tag: "-",
		line
	}));
	const tailNew = newLines.slice(0, state.c).map((line) => ({
		tag: "+",
		line
	}));
	return [
		...tailOld,
		...tailNew,
		...state.rev.slice().reverse()
	];
}
function lineWithPrefix(tag, line) {
	return tag + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
}
function buildTreeToDiskDiff(items, opts) {
	const maxChars = opts?.maxPatchChars ?? DEFAULT_TREE_PATCH_MAX_CHARS;
	const changed = items.slice().filter((item) => {
		if (item.before === null && item.after === null) return false;
		if (item.before !== null && item.after !== null && item.before.equals(item.after)) return false;
		return true;
	}).sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
	const files = [];
	const segments = [];
	for (const item of changed) {
		const before = item.before;
		const after = item.after;
		const status = before === null ? "A" : after === null ? "D" : "M";
		if (before !== null && before.includes(0) || after !== null && after.includes(0)) {
			files.push({
				path: item.path,
				status,
				binary: true,
				added: 0,
				deleted: 0
			});
			segments.push("Binary files " + item.path + " differ\n");
			continue;
		}
		const ops = computeLineOps(before === null ? [] : splitLinesKeepEnd(before.toString("utf8")), after === null ? [] : splitLinesKeepEnd(after.toString("utf8")));
		let added = 0;
		let deleted = 0;
		for (const op of ops) if (op.tag === "+") added++;
		else if (op.tag === "-") deleted++;
		files.push({
			path: item.path,
			status,
			binary: false,
			added,
			deleted
		});
		const headOld = before === null ? "--- /dev/null" : "--- a/" + item.path;
		const headNew = after === null ? "+++ /dev/null" : "+++ b/" + item.path;
		const hunks = [];
		let current = null;
		let oldCursor = 0;
		let newCursor = 0;
		for (const op of ops) {
			if (op.tag === " ") {
				current = null;
				oldCursor += 1;
				newCursor += 1;
				continue;
			}
			if (current === null) {
				current = {
					startOld: oldCursor,
					startNew: newCursor,
					oldCount: 0,
					newCount: 0,
					lines: []
				};
				hunks.push(current);
			}
			current.lines.push(lineWithPrefix(op.tag, op.line));
			if (op.tag === "-") {
				current.oldCount += 1;
				oldCursor += 1;
			} else {
				current.newCount += 1;
				newCursor += 1;
			}
		}
		const body = hunks.map((h) => {
			const hOldStart = h.oldCount === 0 ? h.startOld : h.startOld + 1;
			const hNewStart = h.newCount === 0 ? h.startNew : h.startNew + 1;
			return "@@ -" + hOldStart + "," + h.oldCount + " +" + hNewStart + "," + h.newCount + " @@\n" + h.lines.join("");
		}).join("");
		segments.push(headOld + "\n" + headNew + "\n" + body);
	}
	const fullPatch = segments.join("");
	const codePoints = Array.from(fullPatch);
	const cut = codePoints.length > maxChars;
	const patch = cut ? codePoints.slice(0, maxChars).join("") : fullPatch;
	let totalAdded = 0;
	let totalDeleted = 0;
	for (const f of files) {
		totalAdded += f.added;
		totalDeleted += f.deleted;
	}
	return {
		files,
		patch,
		cut,
		totalFiles: files.length,
		totalAdded,
		totalDeleted
	};
}
// src/core/freehand-review.ts
const BASE_REVIEW_NOTE = "基于 Freehand 快照的文件变更对账（快照覆盖范围外的 .gitignore/大文件改动不在内，非模型自述判词）";
const ABSOLUTE_PATH_RE = /(^|[\s(（:：，,])\/[^\s/，。；:：,;:'"()（）[\]<>]+(?:\/[^\s/，。；:：,;:'"()（）[\]<>]+)*\/?/g;
const C0_CONTROL_RE = /[\u0000-\u001F\u007F]+/g;
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069]/g;
/** 把原因压成单行、抹掉控制/双向符与绝对路径、限长 ≤200 码点。 */
function sanitizeReviewReason(text) {
	const singleLine = text.replaceAll(C0_CONTROL_RE, " ").replaceAll(BIDI_CONTROL_RE, "").replaceAll(ABSOLUTE_PATH_RE, "$1<路径>").replaceAll(/\s+/g, " ").trim();
	const limited = Array.from(singleLine).slice(0, 200).join("").trim();
	return limited.length > 0 ? limited : "快照回查失败";
}
function buildFreehandReview(input) {
	const outcome = input.diffOutcome;
	const base = {
		kind: "freehand-snapshot-diff",
		schemaVersion: 1,
		reviewKind: "freehand-snapshot-diff",
		taskId: input.taskId,
		status: input.status,
		...input.skippedParams !== void 0 && input.skippedParams.length > 0 ? { skippedParams: [...input.skippedParams] } : {},
		notes: [BASE_REVIEW_NOTE]
	};
	if ("anchorMissing" in outcome) return {
		...base,
		snapshotState: "unavailable",
		files: [],
		totalFiles: 0,
		totalAdded: 0,
		totalDeleted: 0,
		cut: false,
		unavailableReason: sanitizeReviewReason("任务没有可用的快照检查点锚")
	};
	if (!outcome.ok) {
		const rawReason = outcome.reason !== void 0 ? outcome.reason : outcome.code;
		return {
			...base,
			snapshotState: "unavailable",
			files: [],
			totalFiles: 0,
			totalAdded: 0,
			totalDeleted: 0,
			cut: false,
			unavailableReason: sanitizeReviewReason(rawReason)
		};
	}
	const files = outcome.files.map((f) => ({
		path: f.path,
		status: f.status,
		added: f.added,
		deleted: f.deleted,
		binary: f.binary
	}));
	let totalAdded = 0;
	let totalDeleted = 0;
	for (const f of files) {
		totalAdded += f.added;
		totalDeleted += f.deleted;
	}
	return {
		...base,
		snapshotState: files.length > 0 ? "changes" : "no-changes",
		files,
		totalFiles: files.length,
		totalAdded,
		totalDeleted,
		cut: outcome.cut
	};
}
// src/core/notifications.ts
/** dispatch_task 的 auditOnComplete 附加到既有完成通知上的私有载荷标识（只进 details，不进正文/LLM 直接字段）。 */
const AUDIT_COMPLETION_DETAILS_KIND = "pi-dispatch.audit-completion";
// src/core/session-token.ts
const SESSION_TOKEN_KEY = Symbol.for("pi-dispatch.audit-session-token");
/** 当前活动会话的私有 token；undefined = 尚无活动会话或会话已清理。 */
function getAuditSessionToken() {
	const value = globalThis[SESSION_TOKEN_KEY];
	return typeof value === "string" && value !== "" ? value : void 0;
}
// src/core/storage/paths.ts
/** 编号上限：UUID 是 36 字符，留一倍余量。超长的编号一律拒。 */
const MAX_TASK_ID_CHARS = 128;
/**
* 编号会拼进路径——有 / \ .. 就拒绝。
* 空串、`.`、`..`、C0 控制字符、超长一律拒：
* 空编号会让 removeTrace 删掉 tasks 根目录（删光所有任务产出）。
*/
function isSafeTaskId(taskId) {
	if (typeof taskId !== "string") return false;
	if (taskId === "" || taskId === "." || taskId === "..") return false;
	if (taskId.length > MAX_TASK_ID_CHARS) return false;
	if (taskId.includes("/") || taskId.includes("\\") || taskId.includes("..")) return false;
	return !hasC0(taskId);
}
// src/host/freehand-snapshot-store.ts
const DEFAULT_GIT_TIMEOUT_MS = 15e3;
const MAX_STDOUT_BYTES = 16777216;
const MAX_STDERR_BYTES = 65536;
const DEFAULT_PATCH_CHARS = 2e5;
const MAX_PATCH_CHARS_LIMIT = 5e5;
/** 去掉所有 GIT_* 环境变量，避免调用方仓库污染影子仓。 */
function hasErrCode(err, code) {
	return typeof err === "object" && err !== null && err.code === code;
}
function cleanGitEnv(baseEnv = process.env) {
	const env = {};
	for (const [key, value] of Object.entries(baseEnv)) if (!key.startsWith("GIT_")) env[key] = value;
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	return env;
}
/** 只读 git 执行器：超时/超 stdout 上限/非零退出码一律 reject；stdout 保留原始 Buffer。 */
const runGitShadow = (fullArgv, options = {}) => new Promise((resolve, reject) => {
	const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
	const maxOutputBytes = options.maxOutputBytes ?? MAX_STDOUT_BYTES;
	let child;
	try {
		child = spawn("git", [...fullArgv], {
			env: cleanGitEnv(),
			stdio: [
				"pipe",
				"pipe",
				"pipe"
			]
		});
	} catch (err) {
		reject(err instanceof Error ? err : /* @__PURE__ */ new Error("git-spawn-failed"));
		return;
	}
	const stdout = [];
	const stderr = [];
	let stdoutBytes = 0;
	let stderrBytes = 0;
	let settled = false;
	let timedOut = false;
	let tooLarge = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, timeoutMs);
	timer.unref();
	const finish = (err) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		if (err !== null) reject(err);
		else resolve(Buffer.concat(stdout));
	};
	child.stdout.on("data", (chunk) => {
		stdoutBytes += chunk.length;
		if (stdoutBytes > maxOutputBytes) {
			tooLarge = true;
			child.kill("SIGKILL");
			return;
		}
		stdout.push(Buffer.from(chunk));
	});
	child.stderr.on("data", (chunk) => {
		stderrBytes += chunk.length;
		if (stderrBytes <= MAX_STDERR_BYTES) stderr.push(Buffer.from(chunk));
	});
	child.on("error", () => {
		finish(/* @__PURE__ */ new Error("git-spawn-error"));
	});
	child.on("close", (code) => {
		if (timedOut) finish(/* @__PURE__ */ new Error("git-timeout"));
		else if (tooLarge) finish(/* @__PURE__ */ new Error("git-output-too-large"));
		else if (code !== 0) finish(/* @__PURE__ */ new Error(`git-exit-${String(code)}`));
		else finish(null);
	});
	child.stdin.on("error", () => {});
	if (options.input !== void 0) child.stdin.end(options.input);
	else child.stdin.end();
});
let cachedHooksDir;
function emptyHooksDir() {
	if (cachedHooksDir === void 0) cachedHooksDir = mkdtempSync(path.join(tmpdir(), "pi-dispatch-fh-hooks-"));
	return cachedHooksDir;
}
/** 探测大小写是否不敏感：交换字母大小写后 lstat 仍指向同一 dev+ino 文件。 */
function detectIgnoreCase(workdir) {
	try {
		const entries = readdirSync(workdir).slice(0, 200);
		for (const name of entries) {
			if (!/[A-Za-z]/.test(name)) continue;
			const swapped = name.replaceAll(/[A-Za-z]/g, (ch) => ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase());
			if (swapped === name) continue;
			try {
				const a = lstatSync(path.join(workdir, name));
				const b = lstatSync(path.join(workdir, swapped));
				if (a.dev === b.dev && a.ino === b.ino) return true;
			} catch {}
		}
	} catch {
		return false;
	}
	return false;
}
function buildShadowGitPrefix(params) {
	const ignoreCase = params.ignoreCase ?? detectIgnoreCase(params.workdir);
	return [
		"-c",
		`core.hooksPath=${emptyHooksDir()}`,
		"-c",
		"core.fsmonitor=false",
		"-c",
		"core.autocrlf=false",
		"-c",
		`core.ignorecase=${String(ignoreCase)}`,
		`--git-dir=${path.resolve(params.storeDir)}`,
		`--work-tree=${path.resolve(params.workdir)}`
	];
}
function realpathOrResolve(target) {
	try {
		return realpathSync(target);
	} catch {
		return path.resolve(target);
	}
}
function resolveStorePaths(params) {
	const legacyDir = path.join(params.sessionDir, "snapshots.git");
	const hasLegacyStore = existsSync(path.join(legacyDir, "HEAD"));
	const workdirAbs = path.resolve(params.workdir);
	const workdirReal = realpathOrResolve(workdirAbs);
	const storeDir = hasLegacyStore ? legacyDir : shadowStorePath({
		sessionDir: params.sessionDir,
		freehandHome: params.freehandHome,
		resolvedWorkdir: workdirReal,
		hasLegacyStore: false
	});
	let isDir = false;
	try {
		isDir = statSync(storeDir).isDirectory();
	} catch {
		isDir = false;
	}
	if (!isDir || !existsSync(path.join(storeDir, "HEAD"))) return {
		ok: false,
		code: "no-snapshot-store"
	};
	return {
		ok: true,
		storeDir,
		workdir: workdirAbs,
		workdirReal,
		legacy: hasLegacyStore
	};
}
function readSnapshotIndex(params) {
	const indexPath = path.join(params.sessionDir, "snapshots.json");
	const nowSeconds = params.nowSeconds ?? Date.now() / 1e3;
	const reader = params.fileIO?.readFile ?? ((p) => readFileSync(p, "utf8"));
	try {
		const text = reader(indexPath);
		const parsed = parseSnapshotIndex({
			exists: true,
			text
		}, nowSeconds);
		if (parsed.status === "ok") return { ...parsed };
		return {
			status: "invalid-index",
			detail: parsed.status,
			rawText: text
		};
	} catch (err) {
		if (hasErrCode(err, "ENOENT")) return {
			status: "no-checkpoint",
			rawText: null
		};
		return {
			status: "invalid-index",
			detail: "read-failed",
			rawText: null
		};
	}
}
function makeGitContext(paths, runGit, ignoreCase) {
	const prefix = buildShadowGitPrefix({
		storeDir: paths.storeDir,
		workdir: paths.workdirReal,
		ignoreCase
	});
	return {
		storeDir: paths.storeDir,
		workdir: paths.workdirReal,
		workdirReal: paths.workdirReal,
		prefix,
		runGit: runGit ?? runGitShadow
	};
}
function runShadow(ctx, args, options) {
	return ctx.runGit([...ctx.prefix, ...args], options);
}
async function assertCommitExists(ctx, sha) {
	try {
		await runShadow(ctx, [
			"cat-file",
			"-e",
			sha
		]);
	} catch {
		throw new Error("checkpoint-object-missing");
	}
}
async function readLeftOut(ctx, commit) {
	return parseLeftOut((await runShadow(ctx, [
		"show",
		"-s",
		"--format=%B",
		commit
	])).toString("utf8"));
}
async function snapshotDiff(params) {
	const maxChars = params.maxChars ?? DEFAULT_PATCH_CHARS;
	if (!Number.isInteger(maxChars) || maxChars < 0 || maxChars > MAX_PATCH_CHARS_LIMIT) return {
		ok: false,
		code: "invalid-max-chars"
	};
	if (!isHexSha1(params.commit)) return {
		ok: false,
		code: "invalid-checkpoint"
	};
	if (params.path !== void 0 && !isSafeRelativePath(params.path)) return {
		ok: false,
		code: "unsafe-path"
	};
	const index = readSnapshotIndex({
		sessionDir: params.sessionDir,
		nowSeconds: params.nowSeconds
	});
	if (index.status !== "ok") return {
		ok: false,
		code: index.status
	};
	if (index.entries.length === 0) return {
		ok: false,
		code: "no-checkpoint"
	};
	let to;
	if (params.to !== void 0) to = params.to;
	else {
		const found = index.allEntries.find((entry) => entry.commit === params.commit);
		if (found === void 0 || found.end === void 0 || !isHexSha1(found.end)) return {
			ok: false,
			code: "checkpoint-incomplete"
		};
		to = found.end;
	}
	if (!isHexSha1(to)) return {
		ok: false,
		code: "invalid-checkpoint"
	};
	const paths = resolveStorePaths(params);
	if (!paths.ok) return {
		ok: false,
		code: paths.code
	};
	const ctx = makeGitContext(paths, params.runGit, params.ignoreCase);
	try {
		await assertCommitExists(ctx, params.commit);
		await assertCommitExists(ctx, to);
	} catch {
		return {
			ok: false,
			code: "invalid-checkpoint"
		};
	}
	if (params.now === true) return snapshotDiffNow(ctx, params.commit, to, params.path, maxChars);
	try {
		const beforeLeft = await readLeftOut(ctx, params.commit);
		const endLeft = await readLeftOut(ctx, to);
		if (!beforeLeft.ok || !endLeft.ok) return {
			ok: false,
			code: "invalid-left-out"
		};
		const filterArgs = params.path !== void 0 ? ["--", `:(literal)${params.path}`] : [];
		const nameStatus = await runShadow(ctx, [
			"diff",
			"--name-status",
			"--no-renames",
			"--no-color",
			"--no-ext-diff",
			"-z",
			params.commit,
			to,
			...filterArgs
		]);
		const numstat = await runShadow(ctx, [
			"diff",
			"--numstat",
			"--no-renames",
			"--no-color",
			"--no-ext-diff",
			"-z",
			params.commit,
			to,
			...filterArgs
		]);
		const beforeSet = beforeLeft.leftOut;
		const endSet = endLeft.leftOut;
		const files = computeDiffFiles(nameStatus.toString("utf8"), numstat.toString("utf8"), (status, filePath) => shouldOmitDiffFile(status, isLeftOutPath(beforeSet, filePath), isLeftOutPath(endSet, filePath)));
		let patchText = "";
		if (files.length > 0) {
			const pathspec = files.map((file) => `:(literal)${file.path}`);
			patchText = (await runShadow(ctx, [
				"diff",
				"--no-renames",
				"--no-color",
				"--no-ext-diff",
				params.commit,
				to,
				"--",
				...pathspec
			])).toString("utf8");
		}
		const codePoints = Array.from(patchText);
		const cut = codePoints.length > maxChars;
		const patch = cut ? codePoints.slice(0, maxChars).join("") : patchText;
		let totalAdded = 0;
		let totalDeleted = 0;
		for (const file of files) {
			totalAdded += file.added;
			totalDeleted += file.deleted;
		}
		return {
			ok: true,
			commit: params.commit,
			to,
			files,
			patch,
			cut,
			totalFiles: files.length,
			totalAdded,
			totalDeleted
		};
	} catch {
		return {
			ok: false,
			code: "diff-failed"
		};
	}
}
function readDiskRegularFileNoFollow(workdirReal, relPath) {
	const abs = path.resolve(workdirReal, relPath);
	if (abs !== workdirReal && !abs.startsWith(workdirReal + path.sep)) return null;
	try {
		if (!lstatSync(abs).isFile()) return null;
		return readFileSync(abs);
	} catch {
		return null;
	}
}
async function snapshotDiffNow(ctx, commit, to, pathFilter, maxChars) {
	try {
		const leftLeftOut = await readLeftOut(ctx, to);
		if (!leftLeftOut.ok) return {
			ok: false,
			code: "invalid-left-out"
		};
		const leftTree = parseLsTreeZ((await runShadow(ctx, [
			"ls-tree",
			"-r",
			"-z",
			to
		])).toString("utf8"));
		const untrackedRaw = (await runShadow(ctx, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			"--",
			"."
		])).toString("utf8");
		const candidates = /* @__PURE__ */ new Set();
		for (const [p, entry] of leftTree) {
			if (entry.type !== "blob") continue;
			if (isLeftOutPath(leftLeftOut.leftOut, p)) continue;
			candidates.add(p);
		}
		for (const p of untrackedRaw.split("\0")) {
			if (p === "" || !isSafeRelativePath(p)) continue;
			if (candidates.has(p)) continue;
			if (isLeftOutPath(leftLeftOut.leftOut, p)) continue;
			candidates.add(p);
		}
		const list = [...candidates].filter((p) => pathFilter === void 0 ? true : p === pathFilter || p.startsWith(pathFilter + "/"));
		const items = [];
		for (const p of list) {
			const entry = leftTree.get(p);
			const before = entry !== void 0 ? await runShadow(ctx, [
				"cat-file",
				"blob",
				entry.oid
			]) : null;
			const after = readDiskRegularFileNoFollow(ctx.workdirReal, p);
			items.push({
				path: p,
				before,
				after
			});
		}
		const result = buildTreeToDiskDiff(items, { maxPatchChars: maxChars });
		return {
			ok: true,
			commit,
			to,
			now: true,
			files: result.files,
			patch: result.patch,
			cut: result.cut,
			totalFiles: result.totalFiles,
			totalAdded: result.totalAdded,
			totalDeleted: result.totalDeleted
		};
	} catch {
		return {
			ok: false,
			code: "diff-failed"
		};
	}
}
function resolveDefaultFreehandHome() {
	const fromEnv = process.env.FREEHAND_HOME;
	if (fromEnv !== void 0 && fromEnv.trim() !== "") return fromEnv;
	return path.join(homedir(), ".freehand");
}
// src/audit-extension.ts
const SESSION_AUDIT_TOOL_NAME = "session_audit";
const AUDIT_WIDGET_KEY = "session-audit";
const AUDIT_USAGE_LINE = "用法：/audit [clear|auto|codex|claude|pi|pi-session|kimi|minimax|omp|opencode] [<file>]（空参数审当前会话，clear 清除面板）";
/** 工具入参归一：未传 file 且 format 未指定/auto/pi-session 且当前会话文件存在 ⇒ 审当前会话。 */
function resolveToolInput(args, currentSessionFile) {
	const formatOk = args.format === void 0 || args.format === "auto" || args.format === "pi-session";
	if (args.file === void 0 && formatOk && currentSessionFile) return {
		...args,
		file: currentSessionFile,
		format: "pi-session"
	};
	return args;
}
/** pi registerTool 兼容返回：判词 partial/unverified 正常返回，绝不 throw；exitCode 2 也不 throw。 */
function toToolResult(outcome) {
	const text = JSON.stringify(summarizeAudit(outcome));
	const details = outcome.exitCode === 2 ? {
		exitCode: outcome.exitCode,
		reason: outcome.reason,
		...outcome.hint !== void 0 ? { hint: outcome.hint } : {}
	} : {
		result: outcome.result,
		source: outcome.source,
		exitCode: outcome.exitCode
	};
	return {
		content: [{
			type: "text",
			text
		}],
		details
	};
}
/** /audit 参数解析（纯函数）。 */
function parseAuditCommandArgs(raw, currentSessionFile) {
	const text = raw.trim();
	if (text === "") return { opts: resolveToolInput({}, currentSessionFile) };
	if (text === "clear") return { clear: true };
	const space = text.search(/\s/);
	const head = space === -1 ? text : text.slice(0, space);
	const tail = space === -1 ? "" : text.slice(space).trim();
	if (head.startsWith("-")) return { usage: AUDIT_USAGE_LINE };
	if (head === "auto" || AUDIT_FORMATS.includes(head)) {
		const format = head;
		if (tail === "") return { opts: { format } };
		return { opts: {
			format,
			file: tail
		} };
	}
	return { opts: { file: text } };
}
/** 把审计结果画成 /audit 面板的纯文本行（成功时与 CLI 纯文本逐行一致）。 */
function auditOutcomeLines(outcome) {
	if (outcome.ok) return renderPlain(outcome.result).split("\n");
	return [outcome.reason, ...outcome.hint !== void 0 ? outcome.hint.split("\n") : []];
}
/** 把审计行包进 text 代码围栏，避免聊天 Markdown 吞掉换行。 */
function auditCardText(lines) {
	return `\`\`\`text\n${lines.join("\n")}\n\`\`\``;
}
/** Orca SKILL.md：单回复最多 8 张 ::orca-visual。 */
const ORCA_VISUAL_MAX_PER_REPLY = 8;
/** 与 storage.MAX_OUTPUT_BYTES 同量级：只读有界的一段，超限直接回退原文字。 */
const AUDIT_TASK_LOG_MAX_BYTES = 16777216;
/** 单条完成通知里最多展开审计的任务数；其余只合并成一行短原因，避免正文膨胀。 */
const AUDIT_COMPLETION_MAX_TASKS = 32;
function parseAuditCompletionDetails(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return void 0;
	const raw = value;
	if (raw.kind !== "pi-dispatch.audit-completion" || raw.schemaVersion !== 1 || typeof raw.tasksDir !== "string" || !isAbsolute(raw.tasksDir) || !Array.isArray(raw.tasks)) return;
	const tasks = [];
	for (const item of raw.tasks) {
		if (!item || typeof item !== "object") continue;
		const t = item;
		if (typeof t.taskId !== "string" || typeof t.status !== "string") continue;
		const snap = t.freehandSnapshot;
		const validSnap = snap !== null && typeof snap === "object" && !Array.isArray(snap) && typeof snap.sessionDir === "string" && snap.sessionDir.length > 0 && isHexSha1(snap.commit) && isHexSha1(snap.end) ? {
			sessionDir: snap.sessionDir,
			commit: snap.commit,
			end: snap.end
		} : void 0;
		tasks.push({
			taskId: t.taskId,
			status: t.status,
			...typeof t.outputPath === "string" ? { outputPath: t.outputPath } : {},
			...t.outputTruncated === true ? { outputTruncated: true } : {},
			...t.backend === "pi" || t.backend === "freehand" ? { backend: t.backend } : {},
			...validSnap !== void 0 ? { freehandSnapshot: validSnap } : {},
			...typeof t.workCwd === "string" ? { workCwd: t.workCwd } : {},
			...t.undone === true ? { undone: true } : {}
		});
	}
	return {
		kind: AUDIT_COMPLETION_DETAILS_KIND,
		schemaVersion: 1,
		tasksDir: raw.tasksDir,
		...typeof raw.sessionToken === "string" && raw.sessionToken !== "" ? { sessionToken: raw.sessionToken } : {},
		tasks
	};
}
/**
* 一次安全打开并读完同一份有界数据：O_NOFOLLOW 打开、fstat 确认普通文件且有界、
* lstat/dev+ino 确认仍是预期路径同一文件、realpath 确认仍在同一任务目录内。
* 返回的行流直接交给审计层，不再按路径二次打开（消除校验与读取之间的替换间隙）。
*/
function verifyTaskLogFile(tasksDir, taskId, outputPath) {
	if (!isAbsolute(tasksDir) || !isSafeTaskId(taskId)) return { ok: false };
	if (typeof outputPath !== "string" || !isAbsolute(outputPath)) return { ok: false };
	const taskDir = join(tasksDir, taskId);
	const expected = join(taskDir, "output.log");
	if (resolve(outputPath) !== resolve(expected)) return { ok: false };
	let fd;
	try {
		if (!lstatSync(tasksDir).isDirectory()) return { ok: false };
		const rootReal = realpathSync(tasksDir);
		if (!lstatSync(taskDir).isDirectory()) return { ok: false };
		const dirReal = realpathSync(taskDir);
		if (dirname(dirReal) !== rootReal) return { ok: false };
		fd = openSync(expected, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile() || fdStat.size <= 0 || fdStat.size > AUDIT_TASK_LOG_MAX_BYTES) return { ok: false };
		const pathStat = lstatSync(expected);
		if (!pathStat.isFile() || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) return { ok: false };
		const fileReal = realpathSync(expected);
		if (dirname(fileReal) !== dirReal || basename(fileReal) !== "output.log") return { ok: false };
		const buf = Buffer.alloc(fdStat.size);
		let total = 0;
		while (total < fdStat.size) {
			const chunk = readSync(fd, buf, total, fdStat.size - total, total);
			if (chunk <= 0) break;
			total += chunk;
		}
		if (total !== fdStat.size) return { ok: false };
		const lines = buf.toString("utf8").split("\n");
		if (lines.at(-1) === "") lines.pop();
		return {
			ok: true,
			file: expected,
			lines
		};
	} catch {
		return { ok: false };
	} finally {
		if (fd !== void 0) try {
			closeSync(fd);
		} catch {}
	}
}
function createFreehandReviewRunner(deps) {
	return async (input) => {
		if (input.snapshot === void 0) return buildFreehandReview({
			taskId: input.taskId,
			status: input.status,
			diffOutcome: { anchorMissing: true }
		});
		const freehandHome = deps.freehandHome !== void 0 ? deps.freehandHome() : resolveDefaultFreehandHome();
		let diffOutcome;
		try {
			const raw = await deps.runDiff({
				sessionDir: input.snapshot.sessionDir,
				workdir: input.workdir,
				freehandHome,
				commit: input.snapshot.commit,
				to: input.snapshot.end
			});
			diffOutcome = raw.ok ? {
				ok: true,
				files: raw.files,
				cut: raw.cut
			} : {
				ok: false,
				code: raw.code,
				...raw.reason !== void 0 ? { reason: raw.reason } : {}
			};
		} catch (err) {
			diffOutcome = {
				ok: false,
				code: "run-diff-threw",
				reason: err instanceof Error ? err.message : "run-diff-threw"
			};
		}
		return buildFreehandReview({
			taskId: input.taskId,
			status: input.status,
			diffOutcome
		});
	};
}
function registerAuditExtension(pi, taskDeps) {
	const runAuditTask = taskDeps?.runAudit ?? runAudit;
	const writeCard = taskDeps?.writeCard ?? writeAuditCardPage;
	const runFreehandReviewTask = taskDeps?.runFreehandReview ?? createFreehandReviewRunner({
		runDiff: snapshotDiff,
		freehandHome: resolveDefaultFreehandHome
	});
	const writeFreehandCardTask = taskDeps?.writeFreehandCard ?? ((card, opts) => writeFreehandReviewPage(card, {
		...opts,
		env: opts?.env ?? process.env
	}));
	let generation = 0;
	let claimedTaskIds = /* @__PURE__ */ new Set();
	pi.on("session_start", () => {
		generation += 1;
		claimedTaskIds = /* @__PURE__ */ new Set();
	});
	pi.on("session_shutdown", () => {
		generation += 1;
		claimedTaskIds.clear();
	});
	pi.on("message_end", async (event, ctx) => {
		const message = event.message;
		if (message.role !== "custom" || message.customType !== "dispatch-notifications") return;
		const details = parseAuditCompletionDetails(message.details);
		const currentToken = getAuditSessionToken();
		if (details === void 0 || details.sessionToken === void 0 || currentToken === void 0 || details.sessionToken !== currentToken) return;
		const gen = generation;
		const baseContent = typeof message.content === "string" ? message.content : "";
		const reasonCounts = /* @__PURE__ */ new Map();
		const notices = [];
		const addReason = (reason) => {
			reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
		};
		if (details.tasks.length > AUDIT_COMPLETION_MAX_TASKS) addReason(`超出单批处理上限（另 ${details.tasks.length - AUDIT_COMPLETION_MAX_TASKS} 个未处理）`);
		let cards = 0;
		for (const item of details.tasks.slice(0, AUDIT_COMPLETION_MAX_TASKS)) {
			if (claimedTaskIds.has(item.taskId)) continue;
			claimedTaskIds.add(item.taskId);
			if (item.status !== "succeeded" && item.status !== "failed") {
				addReason("任务取消或失联，未审日志");
				continue;
			}
			if (item.backend === "freehand") {
				const workdir = item.workCwd ?? (ctx?.cwd !== void 0 ? ctx.cwd : "");
				let card;
				try {
					card = await runFreehandReviewTask({
						taskId: item.taskId,
						status: item.status,
						...item.freehandSnapshot !== void 0 ? { snapshot: item.freehandSnapshot } : {},
						workdir
					});
				} catch {
					if (gen !== generation) return;
					addReason("快照审查执行失败");
					continue;
				}
				if (gen !== generation) return;
				if (ctx?.mode !== "tui" && process.env.ORCA_STRUCTURED_SESSION === "1") {
					if (cards >= 8) {
						addReason("超出单回复卡片上限");
						continue;
					}
					const written = writeFreehandCardTask(card, {
						undone: item.undone === true,
						env: process.env
					});
					if (gen !== generation) return;
					if (!written.ok) {
						addReason("视觉目录不可写或预生成失败");
						continue;
					}
					cards += 1;
					notices.push(freehandReviewCardNotification(card, written.file));
				} else notices.push(formatFreehandReviewSummary(card, { undone: item.undone === true }));
				continue;
			}
			if (ctx?.mode === "tui" || process.env.ORCA_STRUCTURED_SESSION !== "1") {
				addReason("非 Orca 原生会话");
				continue;
			}
			if (item.outputTruncated) {
				addReason("子任务日志已截断");
				continue;
			}
			const checked = verifyTaskLogFile(details.tasksDir, item.taskId, item.outputPath);
			if (!checked.ok) {
				addReason("日志缺失、位置不符或非普通文件");
				continue;
			}
			if (cards >= 8) {
				addReason("超出单回复卡片上限");
				continue;
			}
			let outcome;
			try {
				outcome = await runAuditTask({
					file: checked.file,
					format: "pi",
					preloadedLines: checked.lines,
					...ctx?.cwd !== void 0 ? { cwd: ctx.cwd } : {}
				});
			} catch {
				if (gen !== generation) return;
				addReason("审计执行失败");
				continue;
			}
			if (gen !== generation) return;
			if (!outcome.ok) {
				addReason("日志无可审计的 pi 事件");
				continue;
			}
			if (outcome.result.truncated) {
				addReason("审计证据截断");
				continue;
			}
			const written = writeCard(outcome, { env: process.env });
			if (gen !== generation) return;
			if (!written.ok) {
				addReason("视觉目录不可写或预生成失败");
				continue;
			}
			cards += 1;
			notices.push(auditCardNotification(outcome, written.file));
		}
		if (gen !== generation) return;
		const parts = [];
		for (const notice of notices) parts.push(`\n${notice}`);
		for (const [reason, count] of reasonCounts) parts.push(`\n｜审计卡未出：${reason}${count > 1 ? `（共 ${count} 个任务）` : ""}`);
		if (parts.length === 0) return;
		return { message: {
			...message,
			content: `${baseContent}${parts.join("")}`
		} };
	});
	pi.registerTool({
		name: SESSION_AUDIT_TOOL_NAME,
		label: "审计会话",
		description: "pi 内审计会话日志（进程内直跑），核对自述有没有被工具收据支撑。存在本工具时优先用它，不要改用同名 MCP 工具（audit_session）或重复调用。",
		parameters: AUDIT_TOOL_PARAMETERS,
		execute: async (_id, args, _signal, _onUpdate, ctx) => {
			const input = resolveToolInput(args, ctx?.sessionManager?.getSessionFile?.());
			return toToolResult(await runAudit({
				...input,
				cwd: input.cwd ?? ctx?.cwd
			}));
		}
	});
	pi.registerCommand("audit", {
		description: "审计会话日志自述与工具收据是否一致（空参数审当前会话，clear 清除）",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const useCard = ctx.mode !== "tui" && process.env.ORCA_STRUCTURED_SESSION === "1";
			const emitText = (lines) => {
				if (!useCard) return false;
				pi.sendMessage({
					customType: "audit-output",
					content: auditCardText(lines),
					display: true
				}, { triggerTurn: false });
				return true;
			};
			const plan = parseAuditCommandArgs(args, ctx.sessionManager.getSessionFile());
			if (plan.clear === true) {
				if (!useCard) ctx.ui.setWidget(AUDIT_WIDGET_KEY, void 0);
				return;
			}
			if (plan.usage !== void 0) {
				if (!emitText([plan.usage])) ctx.ui.setWidget(AUDIT_WIDGET_KEY, [plan.usage]);
				return;
			}
			const opts = plan.opts ?? {};
			const outcome = await runAudit({
				...opts,
				cwd: opts.cwd ?? ctx.cwd
			});
			const lines = auditOutcomeLines(outcome);
			if (useCard && outcome.ok) {
				const written = writeAuditCardPage(outcome, { env: process.env });
				if (written.ok) {
					pi.sendMessage({
						customType: "audit-card-notice",
						content: auditCardNotification(outcome, written.file),
						display: false
					}, {
						triggerTurn: true,
						deliverAs: "followUp"
					});
					return;
				}
			}
			if (!emitText(lines)) ctx.ui.setWidget(AUDIT_WIDGET_KEY, lines);
		}
	});
}
function auditExtensionEntry(pi) {
	registerAuditExtension(pi);
}
export { AUDIT_USAGE_LINE, AUDIT_WIDGET_KEY, ORCA_VISUAL_MAX_PER_REPLY, SESSION_AUDIT_TOOL_NAME, auditCardText, auditOutcomeLines, createFreehandReviewRunner, auditExtensionEntry as default, parseAuditCommandArgs, registerAuditExtension, resolveToolInput, toToolResult };
