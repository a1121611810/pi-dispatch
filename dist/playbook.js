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
// src/core/pool.ts
const DEFAULT_POOL_OPTIONS = {
	reserveRatio: .1,
	perSeatMinBytes: 536870912,
	perSeatMaxRatio: .02
};
// src/core/config.ts
const MAX_CONFIG_BYTES = 65536;
const MAX_PLAYBOOK_CHARS = 2e4;
const MAX_READ_CHARS = 1e6;
const MAX_READ_CONTEXT_LINES = 1e3;
const MAX_AST_EDIT_FILES = 1e4;
const MAX_AST_EDIT_CHARS_PER_FILE = 2e6;
const CONFIG_DEFAULTS = { pool: DEFAULT_POOL_OPTIONS };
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
function resolveConfig(config) {
	if (config === void 0) return {};
	return {
		...config.engine?.stallMs !== void 0 ? { stallMs: config.engine.stallMs } : {},
		...config.engine?.maxDepth !== void 0 ? { maxDepth: config.engine.maxDepth } : {},
		...config.engine?.terminalKeep !== void 0 ? { terminalKeep: config.engine.terminalKeep } : {},
		...config.engine?.archiveTtlDays !== void 0 ? { archiveTtlDays: config.engine.archiveTtlDays } : {},
		...config.engine?.pool !== void 0 ? { poolOptions: {
			...CONFIG_DEFAULTS.pool,
			...config.engine.pool
		} } : {},
		...config.defaults?.readOnly !== void 0 ? { readOnly: config.defaults.readOnly } : {},
		...config.defaults?.projectContext !== void 0 ? { projectContext: config.defaults.projectContext } : {},
		...config.defaults?.allowScripts !== void 0 ? { allowScripts: config.defaults.allowScripts } : {},
		...config.defaults?.timeoutMs !== void 0 ? { timeoutMs: config.defaults.timeoutMs } : {},
		...config.defaults?.usageBudget !== void 0 ? { usageBudget: config.defaults.usageBudget } : {},
		...config.playbook?.maxEntries !== void 0 ? { playbookMaxEntries: config.playbook.maxEntries } : {},
		...config.playbook?.maxChars !== void 0 ? { playbookMaxChars: config.playbook.maxChars } : {},
		...config.read?.maxChars !== void 0 ? { readMaxChars: config.read.maxChars } : {},
		...config.read?.contextLines !== void 0 ? { readContextLines: config.read.contextLines } : {},
		...config.astEdit?.enabled !== void 0 ? { astEditEnabled: config.astEdit.enabled } : {},
		...config.astEdit?.maxFiles !== void 0 ? { astEditMaxFiles: config.astEdit.maxFiles } : {},
		...config.astEdit?.maxCharsPerFile !== void 0 ? { astEditMaxCharsPerFile: config.astEdit.maxCharsPerFile } : {},
		...config.writeGate?.enabled !== void 0 ? { writeGateEnabled: config.writeGate.enabled } : {},
		...config.acceptance?.maxRounds !== void 0 ? { acceptanceMaxRounds: config.acceptance.maxRounds } : {},
		...config.progressUpdates !== void 0 ? { progressUpdates: config.progressUpdates } : {},
		...config.freehand?.enabled !== void 0 ? { freehandEnabled: config.freehand.enabled } : {},
		...config.freehand?.executable !== void 0 ? { freehandExecutable: config.freehand.executable } : {},
		...config.freehand?.maxConcurrent !== void 0 ? { freehandMaxConcurrent: config.freehand.maxConcurrent } : {},
		...config.freehand?.trustCostUsd !== void 0 ? { freehandTrustCostUsd: config.freehand.trustCostUsd } : {},
		...config.freehand?.requireTrustedProject !== void 0 ? { freehandRequireTrustedProject: config.freehand.requireTrustedProject } : {},
		...config.freehand?.envAllow !== void 0 ? { freehandEnvAllow: [...config.freehand.envAllow] } : {}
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
// src/core/task-types.ts
/** 全部任务状态（恢复记录的结构闸用）：七个值，少一个都不许进账。 */
const TASK_STATUSES = [
	"queued",
	"running",
	"stopping",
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
		"exitCode"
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
	if (record.backend !== void 0 && record.backend !== "pi" && record.backend !== "freehand") return false;
	if (record.requestedBackend !== void 0 && record.requestedBackend !== "pi" && record.requestedBackend !== "freehand") return false;
	for (const field of [
		"fallbackReason",
		"workCwd",
		"freehandEffort",
		"tracePath"
	]) if (record[field] !== void 0 && typeof record[field] !== "string") return false;
	for (const field of ["skippedParams", "diagnosticNotes"]) if (record[field] !== void 0) {
		if (!Array.isArray(record[field]) || !record[field].every((s) => typeof s === "string")) return false;
	}
	if (record.traceTruncated !== void 0 && typeof record.traceTruncated !== "boolean") return false;
	if (record.projectInstructionsApplied !== void 0 && typeof record.projectInstructionsApplied !== "boolean") return false;
	if (record.externalRef !== void 0) {
		if (!record.externalRef || typeof record.externalRef.externalId !== "string" || record.externalRef.externalId === "") return false;
		if (record.externalRef.sessionDir !== void 0) {
			const dir = record.externalRef.sessionDir;
			if (typeof dir !== "string" || dir.length < 1 || dir.length > 4096) return false;
		}
	}
	if (record.freehandSnapshot !== void 0) {
		const snap = record.freehandSnapshot;
		if (!snap || typeof snap !== "object" || Array.isArray(snap)) return false;
		if (typeof snap.sessionDir !== "string" || snap.sessionDir.length < 1 || snap.sessionDir.length > 4096) return false;
		if (typeof snap.commit !== "string" || !/^[0-9a-f]{40}$/.test(snap.commit)) return false;
		if (typeof snap.end !== "string" || !/^[0-9a-f]{40}$/.test(snap.end)) return false;
		if (!Number.isInteger(snap.entryCount) || snap.entryCount < 1 || snap.entryCount > 1e5) return false;
	}
	if (record.undone !== void 0) {
		const undone = record.undone;
		if (!undone || typeof undone !== "object" || Array.isArray(undone)) return false;
		if (typeof undone.at !== "number" || !Number.isFinite(undone.at)) return false;
		if (undone.source !== "human") return false;
		if (!Array.isArray(undone.files) || undone.files.length > 5e3) return false;
		for (const item of undone.files) {
			if (!item || typeof item !== "object" || Array.isArray(item)) return false;
			if (typeof item.path !== "string" || item.path.length < 1 || item.path.length > 1024) return false;
			if (typeof item.status !== "string" || item.status.length < 1 || item.status.length > 32) return false;
		}
	}
	if (record.ownedProcess !== void 0) {
		const owned = record.ownedProcess;
		if (!owned || typeof owned !== "object" || !Number.isInteger(owned.pid) || owned.pid <= 0 || !Number.isFinite(owned.processStartMs) || owned.processStartMs <= 0 || typeof owned.commandSignature !== "string" || owned.commandSignature === "") return false;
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
* cap 的单一入口：config 覆盖代码默认（DEFAULT_CAP），没配就留空让 selectEntries 落回默认。
* 会话内的 dispatch_playbook 工具与 CLI 都走它——两处口径不许各写一套。
*/
function resolvePlaybookCap(config) {
	return {
		...config.playbookMaxEntries !== void 0 ? { maxEntries: config.playbookMaxEntries } : {},
		...config.playbookMaxChars !== void 0 ? { maxChars: config.playbookMaxChars } : {}
	};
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
  prune    不重新统计，只把现有文件按上限重裁（上限 = config 的 playbook 段，没配就是 20 条 / 2000 字符）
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
/**
* cap 的来源：读同一份 config（全局 <根>/config.json + 项目桶 <根>/<桶>/config.json），
* 走 core/config.ts 的同一个 resolver——CLI 与会话工具口径不许各写一套。
* 坏配置 ⇒ 退 1（不静默用默认值）。
*/
function loadCap(rootDir, paths) {
	const result = loadDispatchConfig(join(rootDir, "config.json"), join(paths.bucketDir, "config.json"));
	if (!result.ok) {
		console.error(result.errors.map((error) => error.message).join("\n"));
		process.exit(1);
	}
	return resolvePlaybookCap(resolveConfig(result.config));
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
	const rootDir = defaultRootDir();
	const paths = playbookPaths(rootDir, projectRoot);
	if (command === "refresh") {
		try {
			const result = refreshPlaybook(paths.recordsDir, paths.playbookPath, loadCap(rootDir, paths));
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
			const result = prunePlaybook(paths.recordsDir, paths.playbookPath, loadCap(rootDir, paths));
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
