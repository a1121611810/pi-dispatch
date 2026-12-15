#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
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
// src/core/task-types.ts
/** 全部任务状态（恢复记录的结构闸用）：七个值，少一个都不许进账。 */
const TASK_STATUSES = [
	"queued",
	"running",
	"stopping",
	"awaiting_review",
	"paused",
	"succeeded",
	"failed",
	"canceled",
	"lost"
];
// src/core/storage/paths.ts
/** 桶名编码：`--` + 根路径去首斜杠 + / \ : → - + `--`。 */
function encodeBucket(projectRoot) {
	return `--${projectRoot.replaceAll(/^\//g, "").replaceAll(/[\\/:\s]+/g, "-")}--`;
}
/** 项目根：向上找 .git 或 .pi（不是裸 cwd）。 */
function findProjectRoot(start, hasMarker = (dir) => existsSync(join(dir, ".git")) || existsSync(join(dir, ".pi"))) {
	let dir = start;
	for (;;) {
		if (hasMarker(dir)) return dir;
		const parent = join(dir, "..");
		if (parent === dir) return start;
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
function isSafeTaskId(taskId) {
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
function isRestorableRecord(value) {
	if (!value || typeof value !== "object") return false;
	const record = value;
	if (typeof record.id !== "string" || !isSafeTaskId(record.id)) return false;
	if (typeof record.status !== "string") return false;
	if (!TASK_STATUSES.includes(record.status)) return false;
	if (typeof record.task !== "string") return false;
	for (const field of [
		"ownerPid",
		"ownerStartMs",
		"startedAt",
		"finishedAt",
		"exitCode",
		"round"
	]) {
		const number = record[field];
		if (number !== void 0 && !Number.isFinite(number)) return false;
	}
	if (record.dependsOn !== void 0) {
		if (!Array.isArray(record.dependsOn)) return false;
		if (!record.dependsOn.every((id) => typeof id === "string" && isSafeTaskId(id))) return false;
	}
	if (record.notes !== void 0) {
		if (!Array.isArray(record.notes)) return false;
		if (!record.notes.every((note) => typeof note === "string")) return false;
	}
	return true;
}
// src/playbook/format.ts
const DEFAULT_CAP = {
	maxEntries: 20,
	maxChars: 2e3
};
const EVIDENCE_MARK = "〔依据";
/** 条目的渲染行（文件里的一行，也是注入文本里的一行）。 */
function renderEntry(entry) {
	return `- [${entry.kind === "stats" && entry.verifiedAt !== void 0 ? `stats ${new Date(entry.verifiedAt).toISOString()}` : entry.kind}] ${entry.text}〔依据: ${entry.taskIds.join(", ")}〕`;
}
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
function parsePlaybook(markdown) {
	const entries = [];
	const errors = [];
	let section;
	const lines = markdown.split("\n");
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index];
		const lineNo = index + 1;
		if (line.trim() === "" || TITLE_RE.test(line) || COMMENT_RE.test(line)) continue;
		const sectionMatch = SECTION_RE.exec(line);
		if (sectionMatch) {
			const name = sectionMatch[1];
			if (name !== "manual" && name !== "stats") {
				errors.push({
					line: lineNo,
					message: `未知的节「## ${name}」（只有 ## manual / ## stats）`
				});
				section = void 0;
				continue;
			}
			section = name;
			continue;
		}
		if (line.startsWith("## ")) {
			errors.push({
				line: lineNo,
				message: `节标题格式不对（只认「## manual」/「## stats」）`
			});
			section = void 0;
			continue;
		}
		if (!line.startsWith("- ")) {
			errors.push({
				line: lineNo,
				message: "无法解析的行（条目以「- 」开头，或以「## 」分节）"
			});
			continue;
		}
		if (!section) {
			errors.push({
				line: lineNo,
				message: "条目不在任何节里（先写 ## manual 或 ## stats）"
			});
			continue;
		}
		const match = ENTRY_RE.exec(line);
		if (!match) {
			errors.push({
				line: lineNo,
				message: "条目格式不对（应为「- [manual] 正文〔依据: taskId, …〕」或「- [stats ISO时间] 正文〔依据: …〕」）"
			});
			continue;
		}
		const [, kind, tag, rawText, rawIds] = match;
		if (kind !== section) {
			errors.push({
				line: lineNo,
				message: `条目种类 [${kind}] 与所在节「## ${section}」不一致`
			});
			continue;
		}
		const text = rawText.trim();
		if (text === "") {
			errors.push({
				line: lineNo,
				message: "条目正文是空的"
			});
			continue;
		}
		if (text.includes(EVIDENCE_MARK)) {
			errors.push({
				line: lineNo,
				message: "正文里不许出现「〔依据」（会与依据标记混淆）"
			});
			continue;
		}
		const taskIds = rawIds.split(",").map((id) => id.trim()).filter((id) => id !== "");
		if (taskIds.length === 0) {
			errors.push({
				line: lineNo,
				message: "条目必须挂 taskId 依据（〔依据: …〕不能为空）"
			});
			continue;
		}
		const badId = taskIds.find((id) => !isSafeTaskId(id) || /\s/.test(id));
		if (badId !== void 0) {
			errors.push({
				line: lineNo,
				message: `依据里的 taskId 不合法：「${badId}」`
			});
			continue;
		}
		let verifiedAt;
		if (tag !== void 0) {
			verifiedAt = Date.parse(tag);
			if (!Number.isFinite(verifiedAt)) {
				errors.push({
					line: lineNo,
					message: `stats 条目的时间戳解析不了：「${tag}」`
				});
				continue;
			}
		}
		entries.push({
			kind,
			text,
			taskIds,
			...verifiedAt !== void 0 ? { verifiedAt } : {}
		});
	}
	if (errors.length > 0) return {
		ok: false,
		errors
	};
	return {
		ok: true,
		entries
	};
}
/**
* 渲染整份 playbook.md。
* stats 给了就在 stats 节头部写一行统计注释（记录数 / 组数）——
* 注释不进条目、不影响 round-trip；不放时间戳：同样的记录刷两次，文件逐字节相同
* （注入文本逐字节相同 ⇒ 孩子的前缀缓存才接得上）。
*/
function renderPlaybook(entries, stats) {
	const manual = entries.filter((entry) => entry.kind === "manual");
	const statsEntries = entries.filter((entry) => entry.kind === "stats");
	const statsComment = stats ? `<!-- 统计自 ${stats.totalRecords} 条派发记录 · ${stats.groups.length} 组 -->\n` : "";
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
		statsComment + statsEntries.map((entry) => `${renderEntry(entry)}\n`).join("")
	].join("\n");
}
/**
* 按上限选条目：手动条目优先（保持文件里的顺序），统计条目按最近 verified 时间
* 排（新的在前，没有 verified 时间的排最后）。
* 整条截断不腰斩：放不下的整条进 dropped，后面的条目继续按序尝试。
*/
function selectEntries(entries, cap = {}) {
	const maxEntries = cap.maxEntries ?? DEFAULT_CAP.maxEntries;
	const maxChars = cap.maxChars ?? DEFAULT_CAP.maxChars;
	const manual = entries.filter((entry) => entry.kind === "manual");
	const stats = entries.filter((entry) => entry.kind === "stats").sort((a, b) => (b.verifiedAt ?? 0) - (a.verifiedAt ?? 0));
	const selected = [];
	const dropped = [];
	let chars = 0;
	for (const entry of [...manual, ...stats]) {
		const lineChars = renderEntry(entry).length + 1;
		if (selected.length >= maxEntries || chars + lineChars > maxChars) {
			dropped.push(entry);
			continue;
		}
		selected.push(entry);
		chars += lineChars;
	}
	return {
		selected,
		dropped
	};
}
// src/core/storage.ts
/** 单条记录的文件上限：正常记录是几 KB 的 JSON，1 MiB 已是异常。 */
const MAX_RECORD_BYTES = 1048576;
/**
* 读一个 records 目录里的全部记录（纯函数，不碰 Storage 实例）。
* 一个坏文件不许拖垮整批——跳过它继续。恢复的记录要过结构闸：
* 编号安全、状态是七个合法值之一、任务是字符串、文件名与 id 一致。
*/
function readRecordsDir(recordsDir) {
	if (!existsSync(recordsDir)) return {
		records: [],
		skipped: 0
	};
	const records = [];
	let skipped = 0;
	for (const file of readdirSync(recordsDir)) {
		if (!file.endsWith(".json")) continue;
		try {
			const raw = readRegularFile(join(recordsDir, file), MAX_RECORD_BYTES);
			if (raw === void 0) {
				skipped += 1;
				continue;
			}
			const record = JSON.parse(raw.toString("utf8"));
			if (isRestorableRecord(record) && file === `${record.id}.json`) records.push(record);
			else skipped += 1;
		} catch {
			skipped += 1;
		}
	}
	return {
		records,
		skipped
	};
}
/**
* 只读普通文件；FIFO / 设备 / 符号链接 / 超大文件一律当「没有」。
* 裸 readFileSync 读 FIFO 会永久阻塞（同 UID 的孩子能造）⇒ 启动永远不落定。
*/
function readRegularFile(path, maxBytes) {
	try {
		const info = lstatSync(path);
		if (!info.isFile() || info.size > maxBytes) return void 0;
		return readFileSync(path);
	} catch {
		return;
	}
}
function groupKey(group) {
	return [
		group.model,
		group.category,
		group.deliverable
	].join("\0");
}
/**
* 聚合：按 model × category × deliverable 分桶计数，每组挂全部 taskId 作依据。
* 组序确定（count 降序，同数按 key 字典序）——同样的记录蒸两次，结果逐字节相同。
*/
function distillStats(records) {
	const groups = /* @__PURE__ */ new Map();
	for (const record of records) {
		const key = groupKey({
			model: record.model ?? "(未记录模型)",
			category: record.category ?? "(未标注类别)",
			deliverable: record.deliverable ?? "(无判词)"
		});
		let group = groups.get(key);
		if (!group) {
			group = {
				model: record.model ?? "(未记录模型)",
				category: record.category ?? "(未标注类别)",
				deliverable: record.deliverable ?? "(无判词)",
				count: 0,
				taskIds: []
			};
			groups.set(key, group);
		}
		group.count += 1;
		group.taskIds.push(record.id);
		if (record.deliverable === "verified" && record.finishedAt !== void 0 && (group.lastVerifiedAt === void 0 || record.finishedAt > group.lastVerifiedAt)) group.lastVerifiedAt = record.finishedAt;
	}
	const sorted = [...groups.values()].sort((a, b) => b.count - a.count || groupKey(a).localeCompare(groupKey(b)));
	return {
		totalRecords: records.length,
		groups: sorted
	};
}
// src/playbook/refresh.ts
/** 扩展与 CLI 共用的存储根（与 src/index.ts 的装配同一处：~/.pi/dispatch）。 */
function defaultRootDir(env = process.env) {
	return (env.HOME ?? "~") + "/.pi/dispatch";
}
/** 桶目录定位：纯函数（encodeBucket），不碰 Storage class。 */
function playbookPaths(rootDir, projectRoot) {
	const bucketDir = join(rootDir, encodeBucket(projectRoot));
	return {
		bucketDir,
		recordsDir: join(bucketDir, "records"),
		playbookPath: join(bucketDir, "playbook.md")
	};
}
/** 现有 playbook.md 解析失败时抛这个：错误带行号，文件不动（不覆盖人写的内容）。 */
var PlaybookFormatError = class extends Error {
	errors;
	constructor(errors) {
		super(`playbook.md 格式错误：\n${errors.map((e) => `  第 ${e.line} 行：${e.message}`).join("\n")}`);
		this.name = "PlaybookFormatError";
		this.errors = errors;
	}
};
/** 依据列表在条目里的展示上限：完整 taskId 列表在 DistillStats 里，条目只挂前几条。 */
const MAX_EVIDENCE_IDS = 5;
function statsText(group) {
	const base = `模型 ${group.model} · 类别 ${group.category} · 判词 ${group.deliverable} · 共 ${group.count} 单`;
	return group.lastVerifiedAt !== void 0 ? `${base}（最近 verified ${new Date(group.lastVerifiedAt).toISOString().slice(0, 10)}）` : base;
}
/** 统计组 → 统计条目。文本只陈述统计事实（组、数、最近 verified），不做归因。 */
function statsToEntries(stats) {
	return stats.groups.map((group) => ({
		kind: "stats",
		text: statsText(group),
		taskIds: group.taskIds.slice(0, MAX_EVIDENCE_IDS),
		...group.lastVerifiedAt !== void 0 ? { verifiedAt: group.lastVerifiedAt } : {}
	}));
}
/** 读现有文件里的手动条目。文件不在 = 没有；解析失败 = 抛 PlaybookFormatError（不写盘）。 */
function readManualEntries(playbookPath) {
	if (!existsSync(playbookPath)) return [];
	const parsed = parsePlaybook(readFileSync(playbookPath, "utf8"));
	if (!parsed.ok) throw new PlaybookFormatError(parsed.errors);
	return parsed.entries.filter((entry) => entry.kind === "manual");
}
/** 原子写：先写 .tmp 再 rename（照 persistRecord 的模式）——写一半崩了不留半个文件。 */
function writeAtomic(playbookPath, markdown) {
	mkdirSync(dirname(playbookPath), { recursive: true });
	writeFileSync(`${playbookPath}.tmp`, markdown, "utf8");
	renameSync(`${playbookPath}.tmp`, playbookPath);
}
/**
* 重刷 playbook.md：读 records → distill → 保留手动条目 + 重新生成统计条目 →
* selectEntries 裁到上限 → 原子写。同样的记录刷两次，文件逐字节相同。
*/
function refreshPlaybook(recordsDir, playbookPath, cap = {}) {
	const { records } = readRecordsDir(recordsDir);
	const stats = distillStats(records);
	const manual = readManualEntries(playbookPath);
	const { selected, dropped } = selectEntries([...manual, ...statsToEntries(stats)], cap);
	writeAtomic(playbookPath, renderPlaybook(selected, stats));
	return {
		path: playbookPath,
		totalRecords: stats.totalRecords,
		groups: stats.groups.length,
		manualKept: manual.length,
		selected: selected.length,
		dropped: dropped.length
	};
}
/**
* 重裁现有 playbook.md：不重新蒸馏（统计条目保持原样），只把文件按上限重选一遍。
* 人手动加条目加爆了，用它收回到 20 条 / 2000 字符以内。
*/
function prunePlaybook(recordsDir, playbookPath, cap = {}) {
	if (!existsSync(playbookPath)) throw new Error(`playbook.md 不存在：${playbookPath}`);
	const parsed = parsePlaybook(readFileSync(playbookPath, "utf8"));
	if (!parsed.ok) throw new PlaybookFormatError(parsed.errors);
	const { records } = readRecordsDir(recordsDir);
	const stats = distillStats(records);
	const { selected, dropped } = selectEntries(parsed.entries, cap);
	writeAtomic(playbookPath, renderPlaybook(selected, stats));
	return {
		path: playbookPath,
		kept: selected.length,
		dropped: dropped.length
	};
}
// src/bin/playbook.ts
const USAGE = `用法：playbook <refresh|read|prune|check> [--project <path>]

  refresh  从历史派发记录重刷统计条目（## manual 节原样保留），按上限裁好落盘
  read     打印当前 playbook.md
  prune    不重新统计，只把现有文件按 20 条 / 2000 字符上限重裁
  check    校验 playbook.md 格式；格式错误报行号

  --project  项目路径（默认当前目录；桶按项目根定位，与扩展同一个桶）`;
function fail(message, code) {
	console.error(message);
	process.exit(code);
}
function reportFormatError(error) {
	console.error(error.message);
	process.exit(1);
}
function main() {
	const args = (() => {
		try {
			return parseArgs({
				allowPositionals: true,
				options: { project: { type: "string" } }
			});
		} catch (error) {
			fail(`${error.message}\n\n${USAGE}`, 2);
		}
	})();
	const [command, ...extra] = args.positionals;
	if (!command || extra.length > 0 || ![
		"refresh",
		"read",
		"prune",
		"check"
	].includes(command)) fail(USAGE, 2);
	const projectRoot = findProjectRoot(resolve(args.values.project ?? process.cwd()));
	const paths = playbookPaths(defaultRootDir(), projectRoot);
	if (command === "refresh") {
		try {
			const result = refreshPlaybook(paths.recordsDir, paths.playbookPath);
			console.log(`已重刷 ${result.path}：记录 ${result.totalRecords} 条 · 统计组 ${result.groups} · 手动条目保留 ${result.manualKept} · 入选 ${result.selected} · 裁掉 ${result.dropped}`);
		} catch (error) {
			if (error instanceof PlaybookFormatError) reportFormatError(error);
			throw error;
		}
		return;
	}
	if (command === "read") {
		if (!existsSync(paths.playbookPath)) fail(`（还没有 playbook：${paths.playbookPath}——先跑 playbook refresh）`, 1);
		process.stdout.write(readFileSync(paths.playbookPath, "utf8"));
		return;
	}
	if (command === "prune") {
		if (!existsSync(paths.playbookPath)) fail(`（还没有 playbook：${paths.playbookPath}——先跑 playbook refresh）`, 1);
		try {
			const result = prunePlaybook(paths.recordsDir, paths.playbookPath);
			console.log(`已重裁 ${result.path}：保留 ${result.kept} 条 · 裁掉 ${result.dropped} 条`);
		} catch (error) {
			if (error instanceof PlaybookFormatError) reportFormatError(error);
			throw error;
		}
		return;
	}
	if (!existsSync(paths.playbookPath)) fail(`（还没有 playbook：${paths.playbookPath}——先跑 playbook refresh）`, 1);
	const parsed = parsePlaybook(readFileSync(paths.playbookPath, "utf8"));
	if (!parsed.ok) {
		for (const error of parsed.errors) console.error(`第 ${error.line} 行：${error.message}`);
		process.exit(1);
	}
	const manual = parsed.entries.filter((entry) => entry.kind === "manual").length;
	console.log(`格式 OK：${paths.playbookPath}（手动 ${manual} 条 · 统计 ${parsed.entries.length - manual} 条）`);
}
main();
export {};
