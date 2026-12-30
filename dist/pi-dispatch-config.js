#!/usr/bin/env node
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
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
// src/core/gates.ts
/** 超时上限：Node 的定时器最大 2^31-1 毫秒，超了不是「很久」而是立刻溢出。 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
// src/core/config.ts
const MAX_CONFIG_BYTES = 65536;
const MAX_PLAYBOOK_CHARS = 2e4;
const MAX_READ_CHARS = 1e6;
const MAX_READ_CONTEXT_LINES = 1e3;
const MAX_AST_EDIT_FILES = 1e4;
const MAX_AST_EDIT_CHARS_PER_FILE = 2e6;
const NUMBER_RULES = {
	stallMs: {
		min: 0,
		integer: true
	},
	maxDepth: {
		min: 1,
		integer: true
	},
	terminalKeep: {
		min: 0,
		integer: true
	},
	archiveTtlDays: {
		min: 1,
		integer: true
	},
	timeoutMs: {
		min: 1,
		integer: true
	}
};
/** 有界的整数：取值范围由代码常量钉死，config 只能在区间里选。 */
const BOUNDED_RULES = {
	"playbook.maxEntries": {
		min: 1,
		max: 200
	},
	"playbook.maxChars": {
		min: 1,
		max: MAX_PLAYBOOK_CHARS
	},
	"read.maxChars": {
		min: 1,
		max: MAX_READ_CHARS
	},
	"read.contextLines": {
		min: 0,
		max: MAX_READ_CONTEXT_LINES
	},
	"astEdit.maxFiles": {
		min: 1,
		max: MAX_AST_EDIT_FILES
	},
	"astEdit.maxCharsPerFile": {
		min: 1,
		max: MAX_AST_EDIT_CHARS_PER_FILE
	},
	"acceptance.maxRounds": {
		min: 0,
		max: 3
	}
};
const PLAYBOOK_FIELDS = ["maxEntries", "maxChars"];
const READ_FIELDS = ["maxChars", "contextLines"];
const AST_EDIT_FIELDS = [
	"enabled",
	"maxFiles",
	"maxCharsPerFile"
];
const WRITE_GATE_FIELDS = ["enabled"];
const ACCEPTANCE_FIELDS = ["maxRounds"];
const FREEHAND_FIELDS = [
	"enabled",
	"executable",
	"maxConcurrent",
	"trustCostUsd",
	"requireTrustedProject",
	"envAllow"
];
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function normalizeScope(scope) {
	if (typeof scope === "boolean") return scope ? "project" : "global";
	return scope;
}
function validateFreehandSection(raw, errors, path, scope) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		errors.push({
			field: "freehand",
			message: `invalid config freehand: non-object; expected object; file ${describePath(path)}`
		});
		return;
	}
	const value = raw;
	validateObject(value, "freehand", scope === "project" ? ["enabled"] : FREEHAND_FIELDS, errors, path);
	for (const key of [
		"enabled",
		"trustCostUsd",
		"requireTrustedProject"
	]) if (value[key] !== void 0) {
		const error = checkBoolean(value[key], `freehand.${key}`, path);
		if (error !== void 0) errors.push({
			field: `freehand.${key}`,
			message: error
		});
	}
	if (value.executable !== void 0 && (typeof value.executable !== "string" || value.executable.trim() === "" || /[\0\r\n]/.test(value.executable))) errors.push({
		field: "freehand.executable",
		message: `invalid config freehand.executable: ${String(value.executable)}; expected non-empty string; file ${describePath(path)}`
	});
	if (value.maxConcurrent !== void 0) {
		if (typeof value.maxConcurrent !== "number" || !Number.isInteger(value.maxConcurrent) || value.maxConcurrent < 1 || value.maxConcurrent > 32) errors.push({
			field: "freehand.maxConcurrent",
			message: `invalid config freehand.maxConcurrent: ${String(value.maxConcurrent)}; expected integer 1..32; file ${describePath(path)}`
		});
	}
	if (value.envAllow !== void 0) {
		if (!Array.isArray(value.envAllow) || value.envAllow.some((name) => typeof name !== "string" || !ENV_NAME_RE.test(name))) errors.push({
			field: "freehand.envAllow",
			message: `invalid config freehand.envAllow: expected array of env variable names; file ${describePath(path)}`
		});
	}
}
function describePath(path) {
	return path.file;
}
function checkNumber(value, field, path) {
	const rule = NUMBER_RULES[field];
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return `invalid config ${field}: ${String(value)}; expected positive finite integer; file ${describePath(path)}`;
	if (value < rule.min) return `invalid config ${field}: ${String(value)}; expected >= ${rule.min}; file ${describePath(path)}`;
	if (field === "timeoutMs" && value > MAX_TIMEOUT_MS) return `invalid config ${field}: ${String(value)}; expected <= ${MAX_TIMEOUT_MS}; file ${describePath(path)}`;
}
function checkBounded(value, field, path) {
	const rule = BOUNDED_RULES[field];
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return `invalid config ${field}: ${String(value)}; expected integer; file ${describePath(path)}`;
	if (value < rule.min || value > rule.max) return `invalid config ${field}: ${String(value)}; expected ${rule.min}..${rule.max}; file ${describePath(path)}`;
}
function checkBoolean(value, field, path) {
	if (typeof value !== "boolean") return `invalid config ${field}: ${String(value)}; expected boolean; file ${describePath(path)}`;
}
function validateObject(raw, prefix, allowed, errors, path) {
	for (const key of Object.keys(raw)) if (!allowed.includes(key)) {
		const name = prefix === "" ? key : `${prefix}.${key}`;
		errors.push({
			field: name,
			message: `invalid config ${name}: unknown field; expected ${allowed.join(", ")}; file ${describePath(path)}`
		});
	}
}
/** 一个平铺的小节（playbook / read）：字段名固定，值都是有界的整数。 */
function validateBoundedSection(raw, section, names, errors, path) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		errors.push({
			field: section,
			message: `invalid config ${section}: non-object; expected object; file ${describePath(path)}`
		});
		return;
	}
	const value = raw;
	validateObject(value, section, names, errors, path);
	for (const name of names) {
		const observed = value[name];
		if (observed === void 0) continue;
		const error = checkBounded(observed, `${section}.${name}`, path);
		if (error !== void 0) errors.push({
			field: `${section}.${name}`,
			message: error
		});
	}
}
/** writeGate 小节：enabled 是布尔。 */
function validateWriteGateSection(raw, errors, path) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		errors.push({
			field: "writeGate",
			message: `invalid config writeGate: non-object; expected object; file ${describePath(path)}`
		});
		return;
	}
	const value = raw;
	validateObject(value, "writeGate", WRITE_GATE_FIELDS, errors, path);
	if (value.enabled !== void 0) {
		const error = checkBoolean(value.enabled, "writeGate.enabled", path);
		if (error !== void 0) errors.push({
			field: "writeGate.enabled",
			message: error
		});
	}
}
/** ast_edit 小节：enabled 是布尔，两个上限是有界整数。 */
function validateAstEditSection(raw, errors, path) {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		errors.push({
			field: "astEdit",
			message: `invalid config astEdit: non-object; expected object; file ${describePath(path)}`
		});
		return;
	}
	const value = raw;
	validateObject(value, "astEdit", AST_EDIT_FIELDS, errors, path);
	if (value.enabled !== void 0) {
		const error = checkBoolean(value.enabled, "astEdit.enabled", path);
		if (error !== void 0) errors.push({
			field: "astEdit.enabled",
			message: error
		});
	}
	for (const name of ["maxFiles", "maxCharsPerFile"]) {
		if (value[name] === void 0) continue;
		const error = checkBounded(value[name], `astEdit.${name}`, path);
		if (error !== void 0) errors.push({
			field: `astEdit.${name}`,
			message: error
		});
	}
}
function validateUsageBudget(raw, path) {
	const errors = [];
	const field = "defaults.usageBudget";
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [{
		field,
		message: `invalid config ${field}: ${String(raw)}; expected object; file ${describePath(path)}`
	}];
	const value = raw;
	validateObject(value, field, [
		"maxUsd",
		"maxTokens",
		"hardFactor",
		"hardGraceMs"
	], errors, path);
	if (value.maxUsd === void 0 && value.maxTokens === void 0) errors.push({
		field,
		message: `invalid config ${field}: at least one of maxUsd / maxTokens required; file ${describePath(path)}`
	});
	for (const key of ["maxUsd", "maxTokens"]) {
		const observed = value[key];
		if (observed !== void 0 && (typeof observed !== "number" || !Number.isFinite(observed) || observed <= 0)) errors.push({
			field: `${field}.${key}`,
			message: `invalid config ${field}.${key}: ${String(observed)}; expected positive finite number; file ${describePath(path)}`
		});
	}
	const hardFactor = value.hardFactor;
	if (hardFactor !== void 0 && (typeof hardFactor !== "number" || !Number.isFinite(hardFactor) || hardFactor < 1)) errors.push({
		field: `${field}.hardFactor`,
		message: `invalid config ${field}.hardFactor: ${String(hardFactor)}; expected finite >= 1; file ${describePath(path)}`
	});
	const hardGraceMs = value.hardGraceMs;
	if (hardGraceMs !== void 0 && (typeof hardGraceMs !== "number" || !Number.isFinite(hardGraceMs) || hardGraceMs <= 0 || hardGraceMs > MAX_TIMEOUT_MS)) errors.push({
		field: `${field}.hardGraceMs`,
		message: `invalid config ${field}.hardGraceMs: ${String(hardGraceMs)}; expected finite 1..${MAX_TIMEOUT_MS}; file ${describePath(path)}`
	});
	return errors;
}
function validate(raw, path, scope) {
	const errors = [];
	validateObject(raw, "", [
		"version",
		"engine",
		"defaults",
		"playbook",
		"read",
		"astEdit",
		"writeGate",
		"acceptance",
		"progressUpdates",
		"freehand"
	], errors, path);
	if (raw.progressUpdates !== void 0) {
		const error = checkBoolean(raw.progressUpdates, "progressUpdates", path);
		if (error !== void 0) errors.push({
			field: "progressUpdates",
			message: error
		});
	}
	if (raw.version !== 1) errors.push({
		field: "version",
		message: `invalid config version: ${String(raw.version)}; expected 1; file ${describePath(path)}`
	});
	const engine = raw.engine;
	if (engine !== void 0) {
		if (engine === null || typeof engine !== "object" || Array.isArray(engine)) errors.push({
			field: "engine",
			message: `invalid config engine: non-object; expected object; file ${describePath(path)}`
		});
		else {
			const value = engine;
			validateObject(value, "engine", [
				"stallMs",
				"maxDepth",
				"terminalKeep",
				"archiveTtlDays",
				"pool"
			], errors, path);
			for (const field of [
				"stallMs",
				"maxDepth",
				"terminalKeep",
				"archiveTtlDays"
			]) {
				if (value[field] === void 0) continue;
				const error = checkNumber(value[field], field, path);
				if (error !== void 0) errors.push({
					field,
					message: error
				});
			}
			const pool = value.pool;
			if (pool !== void 0) {
				if (pool === null || typeof pool !== "object" || Array.isArray(pool)) errors.push({
					field: "engine.pool",
					message: `invalid config engine.pool: non-object; expected object; file ${describePath(path)}`
				});
				else {
					const poolValue = pool;
					validateObject(poolValue, "engine.pool", [
						"reserveRatio",
						"perSeatMinBytes",
						"perSeatMaxRatio"
					], errors, path);
					for (const field of ["reserveRatio", "perSeatMaxRatio"]) {
						const observed = poolValue[field];
						if (observed !== void 0 && (typeof observed !== "number" || !Number.isFinite(observed) || observed <= 0 || observed > 1)) errors.push({
							field: `engine.pool.${field}`,
							message: `invalid config engine.pool.${field}: ${String(observed)}; expected number in (0, 1]; file ${describePath(path)}`
						});
					}
					const observed = poolValue.perSeatMinBytes;
					if (observed !== void 0 && (typeof observed !== "number" || !Number.isFinite(observed) || !Number.isInteger(observed) || observed < 1)) errors.push({
						field: "engine.pool.perSeatMinBytes",
						message: `invalid config engine.pool.perSeatMinBytes: ${String(observed)}; expected positive integer; file ${describePath(path)}`
					});
				}
			}
		}
	}
	const defaults = raw.defaults;
	if (defaults !== void 0) {
		if (defaults === null || typeof defaults !== "object" || Array.isArray(defaults)) errors.push({
			field: "defaults",
			message: `invalid config defaults: non-object; expected object; file ${describePath(path)}`
		});
		else {
			const value = defaults;
			validateObject(value, "defaults", [
				"readOnly",
				"projectContext",
				"allowScripts",
				"timeoutMs",
				"usageBudget"
			], errors, path);
			if (value.readOnly !== void 0 && value.readOnly !== "strict" && value.readOnly !== "lenient") errors.push({
				field: "defaults.readOnly",
				message: `invalid config defaults.readOnly: ${String(value.readOnly)}; expected strict / lenient; file ${describePath(path)}`
			});
			if (value.projectContext !== void 0 && value.projectContext !== "auto" && value.projectContext !== "none") errors.push({
				field: "defaults.projectContext",
				message: `invalid config defaults.projectContext: ${String(value.projectContext)}; expected auto / none; file ${describePath(path)}`
			});
			if (value.allowScripts !== void 0) {
				const error = checkBoolean(value.allowScripts, "defaults.allowScripts", path);
				if (error !== void 0) errors.push({
					field: "defaults.allowScripts",
					message: error
				});
			}
			if (value.timeoutMs !== void 0) {
				const error = checkNumber(value.timeoutMs, "timeoutMs", path);
				if (error !== void 0) errors.push({
					field: "timeoutMs",
					message: error
				});
			}
			if (value.usageBudget !== void 0) errors.push(...validateUsageBudget(value.usageBudget, path));
		}
	}
	if (raw.playbook !== void 0) validateBoundedSection(raw.playbook, "playbook", PLAYBOOK_FIELDS, errors, path);
	if (raw.read !== void 0) validateBoundedSection(raw.read, "read", READ_FIELDS, errors, path);
	if (raw.astEdit !== void 0) validateAstEditSection(raw.astEdit, errors, path);
	if (raw.writeGate !== void 0) validateWriteGateSection(raw.writeGate, errors, path);
	if (raw.acceptance !== void 0) validateBoundedSection(raw.acceptance, "acceptance", ACCEPTANCE_FIELDS, errors, path);
	if (raw.freehand !== void 0) validateFreehandSection(raw.freehand, errors, path, scope);
	return errors;
}
function mergeConfigs(globalConfig, projectConfig) {
	if (globalConfig === void 0) return projectConfig;
	if (projectConfig === void 0) return globalConfig;
	const globalEngine = globalConfig.engine;
	const projectEngine = projectConfig.engine;
	const engine = globalEngine !== void 0 || projectEngine !== void 0 ? {
		...globalEngine,
		...projectEngine,
		...globalEngine?.pool !== void 0 || projectEngine?.pool !== void 0 ? { pool: {
			...globalEngine?.pool,
			...projectEngine?.pool
		} } : {}
	} : void 0;
	const defaults = globalConfig.defaults !== void 0 || projectConfig.defaults !== void 0 ? {
		...globalConfig.defaults,
		...projectConfig.defaults
	} : void 0;
	const playbook = globalConfig.playbook !== void 0 || projectConfig.playbook !== void 0 ? {
		...globalConfig.playbook,
		...projectConfig.playbook
	} : void 0;
	const read = globalConfig.read !== void 0 || projectConfig.read !== void 0 ? {
		...globalConfig.read,
		...projectConfig.read
	} : void 0;
	const astEdit = globalConfig.astEdit !== void 0 || projectConfig.astEdit !== void 0 ? {
		...globalConfig.astEdit,
		...projectConfig.astEdit
	} : void 0;
	const writeGate = globalConfig.writeGate !== void 0 || projectConfig.writeGate !== void 0 ? {
		...globalConfig.writeGate,
		...projectConfig.writeGate
	} : void 0;
	const acceptance = globalConfig.acceptance !== void 0 || projectConfig.acceptance !== void 0 ? {
		...globalConfig.acceptance,
		...projectConfig.acceptance
	} : void 0;
	const progressUpdates = projectConfig.progressUpdates ?? globalConfig.progressUpdates;
	const freehand = globalConfig.freehand !== void 0 || projectConfig.freehand !== void 0 ? {
		...globalConfig.freehand,
		...projectConfig.freehand?.enabled !== void 0 ? { enabled: projectConfig.freehand.enabled } : {}
	} : void 0;
	return {
		version: 1,
		...engine !== void 0 ? { engine } : {},
		...defaults !== void 0 ? { defaults } : {},
		...playbook !== void 0 ? { playbook } : {},
		...read !== void 0 ? { read } : {},
		...astEdit !== void 0 ? { astEdit } : {},
		...writeGate !== void 0 ? { writeGate } : {},
		...acceptance !== void 0 ? { acceptance } : {},
		...progressUpdates !== void 0 ? { progressUpdates } : {},
		...freehand !== void 0 ? { freehand } : {}
	};
}
function parseConfig(text, fileName, scopeInput) {
	let raw;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return {
			ok: false,
			errors: [{
				field: "",
				message: `invalid config JSON: ${error.message}; file ${fileName}`
			}]
		};
	}
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {
		ok: false,
		errors: [{
			field: "",
			message: `invalid config JSON: not an object; file ${fileName}`
		}]
	};
	const errors = validate(raw, { file: fileName }, normalizeScope(scopeInput));
	return errors.length > 0 ? {
		ok: false,
		errors
	} : {
		ok: true,
		value: raw
	};
}
function loadConfig(path, scopeInput) {
	if (!existsSync(path)) return void 0;
	const info = lstatSync(path);
	if (!info.isFile()) return {
		ok: false,
		errors: [{
			field: "",
			message: `invalid config JSON: not a regular file; file ${path}`
		}]
	};
	if (info.size > 65536) return {
		ok: false,
		errors: [{
			field: "",
			message: `invalid config JSON: exceeds ${MAX_CONFIG_BYTES} bytes; file ${path}`
		}]
	};
	return parseConfig(readFileSync(path, "utf8"), path, normalizeScope(scopeInput));
}
function loadDispatchConfig(globalPath, projectPath) {
	const global = globalPath === void 0 ? void 0 : loadConfig(globalPath, "global");
	if (global && !global.ok) return global;
	const project = projectPath === void 0 ? void 0 : loadConfig(projectPath, "project");
	if (project && !project.ok) return project;
	const globalConfig = global?.ok ? global.value : void 0;
	const projectConfig = project?.ok ? project.value : void 0;
	return {
		ok: true,
		config: mergeConfigs(globalConfig, projectConfig),
		global: globalConfig,
		project: projectConfig
	};
}
/** 点路径读字段；路径上有非对象就当没读到。 */
function getConfigField(value, dotted) {
	let current = value;
	for (const part of dotted.split(".")) {
		if (current === null || typeof current !== "object" || Array.isArray(current)) return void 0;
		current = current[part];
	}
	return current;
}
/** 点路径设字段，返回新对象（不改入参）；version 恒钉在 1，中间层缺失时创建对象。 */
function setConfigField(raw, dotted, value) {
	const parts = dotted.split(".");
	const root = { ...raw };
	let cursor = root;
	for (let i = 0; i < parts.length - 1; i++) {
		const part = parts[i];
		const next = cursor[part];
		if (next === null || typeof next !== "object" || Array.isArray(next)) {
			const created = {};
			cursor[part] = created;
			cursor = created;
		} else {
			const cloned = { ...next };
			cursor[part] = cloned;
			cursor = cloned;
		}
	}
	cursor[parts[parts.length - 1]] = value;
	return {
		...root,
		version: 1
	};
}
/** 校验一个原始对象——复用 core 的 validate，CLI 不另开白名单。 */
function validateConfigObject(raw, fileName, scopeInput) {
	return validate(raw, { file: fileName }, normalizeScope(scopeInput));
}
/** 同目录 .tmp + rename 原子写（绝不原地覆盖目标）。 */
function atomicWriteJson(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = path + ".tmp";
	writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
	renameSync(tmp, path);
}
/** 写后读回的核对：字段要等于写入值。 */
function verifyWrittenValue(reread, dotted, expected, fileName) {
	if (reread === void 0) return [{
		field: dotted,
		message: "config write: 写后读不到文件 " + fileName
	}];
	if (!reread.ok) return reread.errors;
	const actual = getConfigField(reread.value, dotted);
	if (JSON.stringify(actual) !== JSON.stringify(expected)) return [{
		field: dotted,
		message: "config write: 写后读回不一致：" + fileName + " 的 " + dotted + " = " + JSON.stringify(actual) + "，期望 " + JSON.stringify(expected)
	}];
	return [];
}
/**
* 写配置：先合并另一层整体校验 → 备份 → 原子写 → 读回核对。
* targetPath 是目标文件，otherPath 是另一层（global / project 里的另一个），isProject 标目标是不是项目桶。
* 任何一步失败都不改目标；备份在写前完成，失败时保留。
*/
/** 同一 field+message 只保留首次出现（first index）。 */
function isFirstOccurrence(all, error, index) {
	return all.findIndex((other) => other.field === error.field && other.message === error.message) === index;
}
function writeConfigField(targetPath, otherPath, isProject, dotted, value) {
	if (dotted === "version" || dotted.startsWith("version.")) return {
		ok: false,
		errors: [{
			field: "version",
			message: "config: version 字段不能改"
		}]
	};
	const existing = loadConfig(targetPath, isProject ? "project" : "global");
	if (existing && !existing.ok) return {
		ok: false,
		errors: existing.errors
	};
	const other = otherPath === void 0 ? void 0 : loadConfig(otherPath);
	if (other && !other.ok) return {
		ok: false,
		errors: other.errors
	};
	const written = setConfigField(existing?.ok ? existing.value : { version: 1 }, dotted, value);
	const asConfig = written;
	const merged = mergeConfigs(isProject ? other?.ok ? other.value : void 0 : asConfig, isProject ? asConfig : other?.ok ? other.value : void 0);
	const errors = [...validateConfigObject(written, targetPath, isProject ? "project" : "global"), ...validateConfigObject(merged ?? {}, targetPath, "global")].filter((error, index, all) => isFirstOccurrence(all, error, index));
	if (errors.length > 0) return {
		ok: false,
		errors
	};
	if (existsSync(targetPath)) copyFileSync(targetPath, targetPath + ".bak");
	atomicWriteJson(targetPath, written);
	const checkErrors = verifyWrittenValue(loadConfig(targetPath, isProject ? "project" : "global"), dotted, value, targetPath);
	if (checkErrors.length > 0) return {
		ok: false,
		errors: checkErrors
	};
	return {
		ok: true,
		path: targetPath,
		written
	};
}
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
// src/bin/config.ts
const USAGE = `用法：pi-dispatch-config <get|set|validate> [参数]

  get [--scope global|project] [--project <path>]
    打印指定 scope 的原始 config；文件不存在返回提示，退出 0。
  set <dotted.field> <jsonValue> [--scope global|project] [--project <path>]
    按点路径改一个字段，值按 JSON 解析（engine.stallMs 300000 / defaults.allowScripts true）。
  validate [--scope global|project] [--project <path>]
    只校验不写，逐字段报 OK 或错误，退出 0/1。`;
function fail(message, code) {
	console.error(message);
	process.exit(code);
}
/** 全局 = <根>/config.json；项目 = <根>/<桶>/config.json（与 playbook CLI 同一个桶定位）。 */
function configPaths(opts) {
	const rootDir = defaultRootDir();
	const globalPath = join(rootDir, "config.json");
	const projectRoot = findProjectRoot(resolve(opts.project ?? process.cwd()));
	const projectPath = join(playbookPaths(rootDir, projectRoot).bucketDir, "config.json");
	return opts.scope === "project" ? {
		target: projectPath,
		other: globalPath
	} : {
		target: globalPath,
		other: projectPath
	};
}
function main() {
	const args = (() => {
		try {
			return parseArgs({
				allowPositionals: true,
				options: {
					scope: {
						type: "string",
						default: "global"
					},
					project: { type: "string" }
				}
			});
		} catch (error) {
			fail(error.message + "\n\n" + USAGE, 2);
		}
	})();
	const [command, ...rest] = args.positionals;
	const scope = args.values.scope ?? "global";
	if (scope !== "global" && scope !== "project") fail("--scope 只能是 global 或 project\n\n" + USAGE, 2);
	const { target, other } = configPaths({
		scope,
		project: args.values.project
	});
	if (command === "get") {
		if (rest.length !== 0) fail(USAGE, 2);
		const loaded = loadConfig(target);
		if (loaded === void 0) {
			console.log("（没有配置文件：" + target + "）");
			return;
		}
		if (!loaded.ok) {
			for (const error of loaded.errors) console.error(error.message);
			process.exit(1);
		}
		process.stdout.write(readFileSync(target, "utf8"));
		return;
	}
	if (command === "set") {
		const [field, rawValue, ...extra] = rest;
		if (field === void 0 || rawValue === void 0 || extra.length !== 0) fail(USAGE, 2);
		let value;
		try {
			value = JSON.parse(rawValue);
		} catch (error) {
			fail("值不是合法 JSON：" + error.message, 2);
		}
		const result = writeConfigField(target, other, scope === "project", field, value);
		if (!result.ok) {
			for (const error of result.errors) console.error(error.message);
			process.exit(1);
		}
		console.log("已写 " + target + "：" + field + " = " + JSON.stringify(value));
		return;
	}
	if (command === "validate") {
		if (rest.length !== 0) fail(USAGE, 2);
		const loaded = loadConfig(target);
		if (loaded === void 0) {
			console.log("（没有配置文件：" + target + "）");
			return;
		}
		if (!loaded.ok) {
			for (const error of loaded.errors) console.error(error.message);
			process.exit(1);
		}
		const errors = validateConfigObject(loaded.value, target);
		if (errors.length > 0) {
			for (const error of errors) console.error(error.message);
			process.exit(1);
		}
		const both = loadDispatchConfig(scope === "project" ? other : target, scope === "project" ? target : other);
		if (!both.ok) {
			for (const error of both.errors) console.error(error.message);
			process.exit(1);
		}
		const raw = loaded.value;
		const leaves = [];
		const walk = (value, prefix) => {
			if (value === null || typeof value !== "object" || Array.isArray(value)) {
				if (prefix !== "") leaves.push([prefix, value]);
				return;
			}
			for (const [key, child] of Object.entries(value)) walk(child, prefix === "" ? key : prefix + "." + key);
		};
		walk(raw, "");
		for (const [field, value] of leaves) console.log(field + " OK = " + JSON.stringify(value));
		return;
	}
	fail(USAGE, 2);
}
main();
export {};
