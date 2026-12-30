import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

import type { UsageBudget } from "./budget-types.ts";
import { MAX_TIMEOUT_MS } from "./gates.ts";
import { DEFAULT_POOL_OPTIONS, type PoolOptions } from "./pool.ts";
import type { ProjectContext, ReadOnlyTier } from "./task-types.ts";

export const MAX_CONFIG_BYTES = 64 * 1024;

/** config 里能写的硬上限（代码常量，不许被 config 放宽）。 */
export const MAX_PLAYBOOK_ENTRIES = 200;
export const MAX_PLAYBOOK_CHARS = 20_000;
export const MAX_READ_CHARS = 1_000_000;
export const MAX_READ_CONTEXT_LINES = 1_000;
export const MAX_AST_EDIT_FILES = 10_000;
export const MAX_AST_EDIT_CHARS_PER_FILE = 2_000_000;
export const MAX_ACCEPTANCE_ROUNDS = 3;

export const CONFIG_DEFAULTS = {
  pool: DEFAULT_POOL_OPTIONS,
} as const;

export interface DispatchConfig {
  readonly version: 1;
  readonly engine?: {
    readonly stallMs?: number;
    readonly maxDepth?: number;
    readonly terminalKeep?: number;
    readonly archiveTtlDays?: number;
    readonly pool?: Partial<PoolOptions>;
  };
  readonly defaults?: {
    readonly readOnly?: ReadOnlyTier;
    readonly projectContext?: ProjectContext;
    readonly allowScripts?: boolean;
    readonly timeoutMs?: number;
    readonly usageBudget?: UsageBudget;
  };
  /** playbook 注入上限；没写就用代码默认（20 条 / 2000 字符）。 */
  readonly playbook?: {
    readonly maxEntries?: number;
    readonly maxChars?: number;
  };
  /** dispatch_read 的读取窗口默认值；显式参数仍覆盖。 */
  readonly read?: {
    readonly maxChars?: number;
    readonly contextLines?: number;
  };
  /** ast_edit（孩子侧 AST 结构化重写）：默认关，开了才给孩子注册这个工具。 */
  readonly astEdit?: {
    readonly enabled?: boolean;
    readonly maxFiles?: number;
    readonly maxCharsPerFile?: number;
  };
  /** 孩子侧写后语法校验门（edit/write 后 parse，出错回滚）：默认开。 */
  readonly writeGate?: {
    readonly enabled?: boolean;
  };
  /** 父方验收返工：孩子成功后父方跑 verify 命令；失败自动返工，最多重跑 maxRounds 轮（0..3，默认 1）。 */
  readonly acceptance?: {
    readonly maxRounds?: number;
  };
  /** 父 TUI 进展卡片：默认开，false 时父方不写 dispatch:progress（孩子工具照常可用）。 */
  readonly progressUpdates?: boolean;
  /** Freehand（beta）派发开关：enabled 可全局/项目；执行定义只允许全局配置。 */
  readonly freehand?: {
    readonly enabled?: boolean;
    readonly executable?: string;
    readonly maxConcurrent?: number;
    readonly trustCostUsd?: boolean;
    readonly requireTrustedProject?: boolean;
    readonly envAllow?: string[];
  };
}

export interface ResolvedConfig {
  readonly stallMs?: number;
  readonly maxDepth?: number;
  readonly terminalKeep?: number;
  readonly archiveTtlDays?: number;
  readonly poolOptions?: PoolOptions;
  readonly readOnly?: ReadOnlyTier;
  readonly projectContext?: ProjectContext;
  readonly allowScripts?: boolean;
  readonly timeoutMs?: number;
  readonly usageBudget?: UsageBudget;
  readonly playbookMaxEntries?: number;
  readonly playbookMaxChars?: number;
  readonly readMaxChars?: number;
  readonly readContextLines?: number;
  readonly astEditEnabled?: boolean;
  readonly astEditMaxFiles?: number;
  readonly astEditMaxCharsPerFile?: number;
  readonly writeGateEnabled?: boolean;
  readonly acceptanceMaxRounds?: number;
  readonly progressUpdates?: boolean;
  readonly freehandEnabled?: boolean;
  readonly freehandExecutable?: string;
  readonly freehandMaxConcurrent?: number;
  readonly freehandTrustCostUsd?: boolean;
  readonly freehandRequireTrustedProject?: boolean;
  readonly freehandEnvAllow?: string[];
}

export type ConfigError = {
  readonly field: string;
  readonly message: string;
};

type ConfigPath = { readonly file: string };

export type LoadResult = { ok: true; value: DispatchConfig } | { ok: false; errors: ConfigError[] };

/** loadDispatchConfig 的产物：合并后的配置 + 两份原配置（来源判定要用）。 */
export type DispatchConfigLoad =
  | {
      ok: true;
      config: DispatchConfig | undefined;
      global: DispatchConfig | undefined;
      project: DispatchConfig | undefined;
    }
  | { ok: false; errors: ConfigError[] };

const NUMBER_RULES = {
  stallMs: { min: 0, integer: true },
  maxDepth: { min: 1, integer: true },
  terminalKeep: { min: 0, integer: true },
  archiveTtlDays: { min: 1, integer: true },
  timeoutMs: { min: 1, integer: true },
} as const;

type NumberField = keyof typeof NUMBER_RULES;

/** 有界的整数：取值范围由代码常量钉死，config 只能在区间里选。 */
const BOUNDED_RULES = {
  "playbook.maxEntries": { min: 1, max: MAX_PLAYBOOK_ENTRIES },
  "playbook.maxChars": { min: 1, max: MAX_PLAYBOOK_CHARS },
  "read.maxChars": { min: 1, max: MAX_READ_CHARS },
  "read.contextLines": { min: 0, max: MAX_READ_CONTEXT_LINES },
  "astEdit.maxFiles": { min: 1, max: MAX_AST_EDIT_FILES },
  "astEdit.maxCharsPerFile": { min: 1, max: MAX_AST_EDIT_CHARS_PER_FILE },
  "acceptance.maxRounds": { min: 0, max: MAX_ACCEPTANCE_ROUNDS },
} as const;

type BoundedField = keyof typeof BOUNDED_RULES;

const PLAYBOOK_FIELDS = ["maxEntries", "maxChars"] as const;
const READ_FIELDS = ["maxChars", "contextLines"] as const;
const AST_EDIT_FIELDS = ["enabled", "maxFiles", "maxCharsPerFile"] as const;
const WRITE_GATE_FIELDS = ["enabled"] as const;
const ACCEPTANCE_FIELDS = ["maxRounds"] as const;
const FREEHAND_FIELDS = [
  "enabled",
  "executable",
  "maxConcurrent",
  "trustCostUsd",
  "requireTrustedProject",
  "envAllow",
] as const;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

type ConfigScope = "global" | "project";

function normalizeScope(scope: ConfigScope | boolean | undefined): ConfigScope | undefined {
  if (typeof scope === "boolean") return scope ? "project" : "global";
  return scope;
}

function validateFreehandSection(
  raw: unknown,
  errors: ConfigError[],
  path: ConfigPath,
  scope?: ConfigScope,
): void {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push({
      field: "freehand",
      message: `invalid config freehand: non-object; expected object; file ${describePath(path)}`,
    });
    return;
  }
  const value = raw as Record<string, unknown>;
  const allowed = scope === "project" ? ["enabled"] : FREEHAND_FIELDS;
  validateObject(value, "freehand", allowed, errors, path);
  for (const key of ["enabled", "trustCostUsd", "requireTrustedProject"] as const) {
    if (value[key] !== undefined) {
      const error = checkBoolean(value[key], `freehand.${key}`, path);
      if (error !== undefined) errors.push({ field: `freehand.${key}`, message: error });
    }
  }
  if (
    value.executable !== undefined &&
    (typeof value.executable !== "string" ||
      value.executable.trim() === "" ||
      /[\0\r\n]/.test(value.executable))
  ) {
    errors.push({
      field: "freehand.executable",
      message: `invalid config freehand.executable: ${String(value.executable)}; expected non-empty string; file ${describePath(path)}`,
    });
  }
  if (value.maxConcurrent !== undefined) {
    if (
      typeof value.maxConcurrent !== "number" ||
      !Number.isInteger(value.maxConcurrent) ||
      value.maxConcurrent < 1 ||
      value.maxConcurrent > 32
    ) {
      errors.push({
        field: "freehand.maxConcurrent",
        message: `invalid config freehand.maxConcurrent: ${String(value.maxConcurrent)}; expected integer 1..32; file ${describePath(path)}`,
      });
    }
  }
  if (value.envAllow !== undefined) {
    if (
      !Array.isArray(value.envAllow) ||
      value.envAllow.some((name) => typeof name !== "string" || !ENV_NAME_RE.test(name))
    ) {
      errors.push({
        field: "freehand.envAllow",
        message: `invalid config freehand.envAllow: expected array of env variable names; file ${describePath(path)}`,
      });
    }
  }
}

function describePath(path: ConfigPath): string {
  return path.file;
}

function checkNumber(value: unknown, field: NumberField, path: ConfigPath): string | undefined {
  const rule = NUMBER_RULES[field];
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return `invalid config ${field}: ${String(value)}; expected positive finite integer; file ${describePath(path)}`;
  }
  if (value < rule.min) {
    return `invalid config ${field}: ${String(value)}; expected >= ${rule.min}; file ${describePath(path)}`;
  }
  if (field === "timeoutMs" && value > MAX_TIMEOUT_MS) {
    return `invalid config ${field}: ${String(value)}; expected <= ${MAX_TIMEOUT_MS}; file ${describePath(path)}`;
  }
  return undefined;
}

function checkBounded(value: unknown, field: BoundedField, path: ConfigPath): string | undefined {
  const rule = BOUNDED_RULES[field];
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return `invalid config ${field}: ${String(value)}; expected integer; file ${describePath(path)}`;
  }
  if (value < rule.min || value > rule.max) {
    return `invalid config ${field}: ${String(value)}; expected ${rule.min}..${rule.max}; file ${describePath(path)}`;
  }
  return undefined;
}

function checkBoolean(value: unknown, field: string, path: ConfigPath): string | undefined {
  if (typeof value !== "boolean") {
    return `invalid config ${field}: ${String(value)}; expected boolean; file ${describePath(path)}`;
  }
  return undefined;
}

function validateObject(
  raw: Record<string, unknown>,
  prefix: string,
  allowed: readonly string[],
  errors: ConfigError[],
  path: ConfigPath,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      const name = prefix === "" ? key : `${prefix}.${key}`;
      errors.push({
        field: name,
        message: `invalid config ${name}: unknown field; expected ${allowed.join(", ")}; file ${describePath(path)}`,
      });
    }
  }
}

/** 一个平铺的小节（playbook / read）：字段名固定，值都是有界的整数。 */
function validateBoundedSection(
  raw: unknown,
  section: string,
  names: readonly string[],
  errors: ConfigError[],
  path: ConfigPath,
): void {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push({
      field: section,
      message: `invalid config ${section}: non-object; expected object; file ${describePath(path)}`,
    });
    return;
  }
  const value = raw as Record<string, unknown>;
  validateObject(value, section, names, errors, path);
  for (const name of names) {
    const observed = value[name];
    if (observed === undefined) continue;
    const error = checkBounded(observed, `${section}.${name}` as BoundedField, path);
    if (error !== undefined) errors.push({ field: `${section}.${name}`, message: error });
  }
}

/** writeGate 小节：enabled 是布尔。 */
function validateWriteGateSection(raw: unknown, errors: ConfigError[], path: ConfigPath): void {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push({
      field: "writeGate",
      message: `invalid config writeGate: non-object; expected object; file ${describePath(path)}`,
    });
    return;
  }
  const value = raw as Record<string, unknown>;
  validateObject(value, "writeGate", WRITE_GATE_FIELDS, errors, path);
  if (value.enabled !== undefined) {
    const error = checkBoolean(value.enabled, "writeGate.enabled", path);
    if (error !== undefined) errors.push({ field: "writeGate.enabled", message: error });
  }
}

/** ast_edit 小节：enabled 是布尔，两个上限是有界整数。 */
function validateAstEditSection(raw: unknown, errors: ConfigError[], path: ConfigPath): void {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push({
      field: "astEdit",
      message: `invalid config astEdit: non-object; expected object; file ${describePath(path)}`,
    });
    return;
  }
  const value = raw as Record<string, unknown>;
  validateObject(value, "astEdit", AST_EDIT_FIELDS, errors, path);
  if (value.enabled !== undefined) {
    const error = checkBoolean(value.enabled, "astEdit.enabled", path);
    if (error !== undefined) errors.push({ field: "astEdit.enabled", message: error });
  }
  for (const name of ["maxFiles", "maxCharsPerFile"] as const) {
    if (value[name] === undefined) continue;
    const error = checkBounded(value[name], `astEdit.${name}`, path);
    if (error !== undefined) errors.push({ field: `astEdit.${name}`, message: error });
  }
}

function validateUsageBudget(raw: unknown, path: ConfigPath): ConfigError[] {
  const errors: ConfigError[] = [];
  const field = "defaults.usageBudget";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return [
      {
        field,
        message: `invalid config ${field}: ${String(raw)}; expected object; file ${describePath(path)}`,
      },
    ];
  }
  const value = raw as Record<string, unknown>;
  validateObject(value, field, ["maxUsd", "maxTokens", "hardFactor", "hardGraceMs"], errors, path);
  if (value.maxUsd === undefined && value.maxTokens === undefined) {
    errors.push({
      field,
      message: `invalid config ${field}: at least one of maxUsd / maxTokens required; file ${describePath(path)}`,
    });
  }
  for (const key of ["maxUsd", "maxTokens"] as const) {
    const observed = value[key];
    if (
      observed !== undefined &&
      (typeof observed !== "number" || !Number.isFinite(observed) || observed <= 0)
    ) {
      errors.push({
        field: `${field}.${key}`,
        message: `invalid config ${field}.${key}: ${String(observed)}; expected positive finite number; file ${describePath(path)}`,
      });
    }
  }
  const hardFactor = value.hardFactor;
  if (
    hardFactor !== undefined &&
    (typeof hardFactor !== "number" || !Number.isFinite(hardFactor) || hardFactor < 1)
  ) {
    errors.push({
      field: `${field}.hardFactor`,
      message: `invalid config ${field}.hardFactor: ${String(hardFactor)}; expected finite >= 1; file ${describePath(path)}`,
    });
  }
  const hardGraceMs = value.hardGraceMs;
  if (
    hardGraceMs !== undefined &&
    (typeof hardGraceMs !== "number" ||
      !Number.isFinite(hardGraceMs) ||
      hardGraceMs <= 0 ||
      hardGraceMs > MAX_TIMEOUT_MS)
  ) {
    errors.push({
      field: `${field}.hardGraceMs`,
      message: `invalid config ${field}.hardGraceMs: ${String(hardGraceMs)}; expected finite 1..${MAX_TIMEOUT_MS}; file ${describePath(path)}`,
    });
  }
  return errors;
}

function validate(
  raw: Record<string, unknown>,
  path: ConfigPath,
  scope?: ConfigScope,
): ConfigError[] {
  const errors: ConfigError[] = [];
  validateObject(
    raw,
    "",
    [
      "version",
      "engine",
      "defaults",
      "playbook",
      "read",
      "astEdit",
      "writeGate",
      "acceptance",
      "progressUpdates",
      "freehand",
    ],
    errors,
    path,
  );
  if (raw.progressUpdates !== undefined) {
    const error = checkBoolean(raw.progressUpdates, "progressUpdates", path);
    if (error !== undefined) errors.push({ field: "progressUpdates", message: error });
  }
  if (raw.version !== 1) {
    errors.push({
      field: "version",
      message: `invalid config version: ${String(raw.version)}; expected 1; file ${describePath(path)}`,
    });
  }
  const engine = raw.engine;
  if (engine !== undefined) {
    if (engine === null || typeof engine !== "object" || Array.isArray(engine)) {
      errors.push({
        field: "engine",
        message: `invalid config engine: non-object; expected object; file ${describePath(path)}`,
      });
    } else {
      const value = engine as Record<string, unknown>;
      validateObject(
        value,
        "engine",
        ["stallMs", "maxDepth", "terminalKeep", "archiveTtlDays", "pool"],
        errors,
        path,
      );
      for (const field of ["stallMs", "maxDepth", "terminalKeep", "archiveTtlDays"] as const) {
        if (value[field] === undefined) continue;
        const error = checkNumber(value[field], field, path);
        if (error !== undefined) errors.push({ field, message: error });
      }
      const pool = value.pool;
      if (pool !== undefined) {
        if (pool === null || typeof pool !== "object" || Array.isArray(pool)) {
          errors.push({
            field: "engine.pool",
            message: `invalid config engine.pool: non-object; expected object; file ${describePath(path)}`,
          });
        } else {
          const poolValue = pool as Record<string, unknown>;
          validateObject(
            poolValue,
            "engine.pool",
            ["reserveRatio", "perSeatMinBytes", "perSeatMaxRatio"],
            errors,
            path,
          );
          for (const field of ["reserveRatio", "perSeatMaxRatio"] as const) {
            const observed = poolValue[field];
            if (
              observed !== undefined &&
              (typeof observed !== "number" ||
                !Number.isFinite(observed) ||
                observed <= 0 ||
                observed > 1)
            ) {
              errors.push({
                field: `engine.pool.${field}`,
                message: `invalid config engine.pool.${field}: ${String(observed)}; expected number in (0, 1]; file ${describePath(path)}`,
              });
            }
          }
          const observed = poolValue.perSeatMinBytes;
          if (
            observed !== undefined &&
            (typeof observed !== "number" ||
              !Number.isFinite(observed) ||
              !Number.isInteger(observed) ||
              observed < 1)
          ) {
            errors.push({
              field: "engine.pool.perSeatMinBytes",
              message: `invalid config engine.pool.perSeatMinBytes: ${String(observed)}; expected positive integer; file ${describePath(path)}`,
            });
          }
        }
      }
    }
  }
  const defaults = raw.defaults;
  if (defaults !== undefined) {
    if (defaults === null || typeof defaults !== "object" || Array.isArray(defaults)) {
      errors.push({
        field: "defaults",
        message: `invalid config defaults: non-object; expected object; file ${describePath(path)}`,
      });
    } else {
      const value = defaults as Record<string, unknown>;
      validateObject(
        value,
        "defaults",
        ["readOnly", "projectContext", "allowScripts", "timeoutMs", "usageBudget"],
        errors,
        path,
      );
      if (
        value.readOnly !== undefined &&
        value.readOnly !== "strict" &&
        value.readOnly !== "lenient"
      ) {
        errors.push({
          field: "defaults.readOnly",
          message: `invalid config defaults.readOnly: ${String(value.readOnly)}; expected strict / lenient; file ${describePath(path)}`,
        });
      }
      if (
        value.projectContext !== undefined &&
        value.projectContext !== "auto" &&
        value.projectContext !== "none"
      ) {
        errors.push({
          field: "defaults.projectContext",
          message: `invalid config defaults.projectContext: ${String(value.projectContext)}; expected auto / none; file ${describePath(path)}`,
        });
      }
      if (value.allowScripts !== undefined) {
        const error = checkBoolean(value.allowScripts, "defaults.allowScripts", path);
        if (error !== undefined) errors.push({ field: "defaults.allowScripts", message: error });
      }
      if (value.timeoutMs !== undefined) {
        const error = checkNumber(value.timeoutMs, "timeoutMs", path);
        if (error !== undefined) errors.push({ field: "timeoutMs", message: error });
      }
      if (value.usageBudget !== undefined) {
        errors.push(...validateUsageBudget(value.usageBudget, path));
      }
    }
  }
  if (raw.playbook !== undefined) {
    validateBoundedSection(raw.playbook, "playbook", PLAYBOOK_FIELDS, errors, path);
  }
  if (raw.read !== undefined) {
    validateBoundedSection(raw.read, "read", READ_FIELDS, errors, path);
  }
  if (raw.astEdit !== undefined) {
    validateAstEditSection(raw.astEdit, errors, path);
  }
  if (raw.writeGate !== undefined) {
    validateWriteGateSection(raw.writeGate, errors, path);
  }
  if (raw.acceptance !== undefined) {
    validateBoundedSection(raw.acceptance, "acceptance", ACCEPTANCE_FIELDS, errors, path);
  }
  if (raw.freehand !== undefined) {
    validateFreehandSection(raw.freehand, errors, path, scope);
  }
  return errors;
}

export function mergeConfigs(
  globalConfig: DispatchConfig | undefined,
  projectConfig: DispatchConfig | undefined,
): DispatchConfig | undefined {
  if (globalConfig === undefined) return projectConfig;
  if (projectConfig === undefined) return globalConfig;
  const globalEngine = globalConfig.engine;
  const projectEngine = projectConfig.engine;
  const engine =
    globalEngine !== undefined || projectEngine !== undefined
      ? {
          ...globalEngine,
          ...projectEngine,
          ...(globalEngine?.pool !== undefined || projectEngine?.pool !== undefined
            ? { pool: { ...globalEngine?.pool, ...projectEngine?.pool } }
            : {}),
        }
      : undefined;
  const defaults =
    globalConfig.defaults !== undefined || projectConfig.defaults !== undefined
      ? { ...globalConfig.defaults, ...projectConfig.defaults }
      : undefined;
  const playbook =
    globalConfig.playbook !== undefined || projectConfig.playbook !== undefined
      ? { ...globalConfig.playbook, ...projectConfig.playbook }
      : undefined;
  const read =
    globalConfig.read !== undefined || projectConfig.read !== undefined
      ? { ...globalConfig.read, ...projectConfig.read }
      : undefined;
  const astEdit =
    globalConfig.astEdit !== undefined || projectConfig.astEdit !== undefined
      ? { ...globalConfig.astEdit, ...projectConfig.astEdit }
      : undefined;
  const writeGate =
    globalConfig.writeGate !== undefined || projectConfig.writeGate !== undefined
      ? { ...globalConfig.writeGate, ...projectConfig.writeGate }
      : undefined;
  const acceptance =
    globalConfig.acceptance !== undefined || projectConfig.acceptance !== undefined
      ? { ...globalConfig.acceptance, ...projectConfig.acceptance }
      : undefined;
  const progressUpdates = projectConfig.progressUpdates ?? globalConfig.progressUpdates;
  const freehand =
    globalConfig.freehand !== undefined || projectConfig.freehand !== undefined
      ? {
          ...globalConfig.freehand,
          ...(projectConfig.freehand?.enabled !== undefined
            ? { enabled: projectConfig.freehand.enabled }
            : {}),
        }
      : undefined;
  return {
    version: 1,
    ...(engine !== undefined ? { engine } : {}),
    ...(defaults !== undefined ? { defaults } : {}),
    ...(playbook !== undefined ? { playbook } : {}),
    ...(read !== undefined ? { read } : {}),
    ...(astEdit !== undefined ? { astEdit } : {}),
    ...(writeGate !== undefined ? { writeGate } : {}),
    ...(acceptance !== undefined ? { acceptance } : {}),
    ...(progressUpdates !== undefined ? { progressUpdates } : {}),
    ...(freehand !== undefined ? { freehand } : {}),
  };
}

export function resolveConfig(config: DispatchConfig | undefined): ResolvedConfig {
  if (config === undefined) return {};
  return {
    ...(config.engine?.stallMs !== undefined ? { stallMs: config.engine.stallMs } : {}),
    ...(config.engine?.maxDepth !== undefined ? { maxDepth: config.engine.maxDepth } : {}),
    ...(config.engine?.terminalKeep !== undefined
      ? { terminalKeep: config.engine.terminalKeep }
      : {}),
    ...(config.engine?.archiveTtlDays !== undefined
      ? { archiveTtlDays: config.engine.archiveTtlDays }
      : {}),
    ...(config.engine?.pool !== undefined
      ? { poolOptions: { ...CONFIG_DEFAULTS.pool, ...config.engine.pool } }
      : {}),
    ...(config.defaults?.readOnly !== undefined ? { readOnly: config.defaults.readOnly } : {}),
    ...(config.defaults?.projectContext !== undefined
      ? { projectContext: config.defaults.projectContext }
      : {}),
    ...(config.defaults?.allowScripts !== undefined
      ? { allowScripts: config.defaults.allowScripts }
      : {}),
    ...(config.defaults?.timeoutMs !== undefined ? { timeoutMs: config.defaults.timeoutMs } : {}),
    ...(config.defaults?.usageBudget !== undefined
      ? { usageBudget: config.defaults.usageBudget }
      : {}),
    ...(config.playbook?.maxEntries !== undefined
      ? { playbookMaxEntries: config.playbook.maxEntries }
      : {}),
    ...(config.playbook?.maxChars !== undefined
      ? { playbookMaxChars: config.playbook.maxChars }
      : {}),
    ...(config.read?.maxChars !== undefined ? { readMaxChars: config.read.maxChars } : {}),
    ...(config.read?.contextLines !== undefined
      ? { readContextLines: config.read.contextLines }
      : {}),
    ...(config.astEdit?.enabled !== undefined ? { astEditEnabled: config.astEdit.enabled } : {}),
    ...(config.astEdit?.maxFiles !== undefined ? { astEditMaxFiles: config.astEdit.maxFiles } : {}),
    ...(config.astEdit?.maxCharsPerFile !== undefined
      ? { astEditMaxCharsPerFile: config.astEdit.maxCharsPerFile }
      : {}),
    ...(config.writeGate?.enabled !== undefined
      ? { writeGateEnabled: config.writeGate.enabled }
      : {}),
    ...(config.acceptance?.maxRounds !== undefined
      ? { acceptanceMaxRounds: config.acceptance.maxRounds }
      : {}),
    ...(config.progressUpdates !== undefined ? { progressUpdates: config.progressUpdates } : {}),
    ...(config.freehand?.enabled !== undefined ? { freehandEnabled: config.freehand.enabled } : {}),
    ...(config.freehand?.executable !== undefined
      ? { freehandExecutable: config.freehand.executable }
      : {}),
    ...(config.freehand?.maxConcurrent !== undefined
      ? { freehandMaxConcurrent: config.freehand.maxConcurrent }
      : {}),
    ...(config.freehand?.trustCostUsd !== undefined
      ? { freehandTrustCostUsd: config.freehand.trustCostUsd }
      : {}),
    ...(config.freehand?.requireTrustedProject !== undefined
      ? { freehandRequireTrustedProject: config.freehand.requireTrustedProject }
      : {}),
    ...(config.freehand?.envAllow !== undefined
      ? { freehandEnvAllow: [...config.freehand.envAllow] }
      : {}),
  };
}

/** 字段来源：全局文件、项目文件、或代码默认。 */
export type ConfigSource = "global" | "project" | "default";

/** 一个配置字段的 resolved 事实。 */
export interface ConfigFieldReport {
  /** 配置文件里的路径（点号链），如 `engine.pool.reserveRatio`。 */
  readonly field: string;
  readonly value: unknown;
  readonly source: ConfigSource;
}

/** 配置对象的叶子（标量）路径。 */
function leafPaths(value: unknown, prefix: string, out: Map<string, unknown>): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    if (prefix !== "") out.set(prefix, value);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    leafPaths(child, prefix === "" ? key : `${prefix}.${key}`, out);
  }
}

/** 这个字段的值从哪来：项目桶覆盖全局，两边都没写就是代码默认。 */
function sourceOf(
  field: string,
  globalLeaves: Map<string, unknown>,
  projectLeaves: Map<string, unknown>,
): ConfigSource {
  if (projectLeaves.has(field)) return "project";
  if (globalLeaves.has(field)) return "global";
  return "default";
}

/**
 * 每个字段的 resolved 值 + 来源（global / project / 代码默认）。
 *
 * codeDefaults 是「代码默认」的取值表（键 = 字段路径）：没被任何配置文件写到的字段
 * 按它报来源 default。默认值各家住在自己家（pool 在 core，playbook 在 src/playbook），
 * 所以这张表由调用方给。
 */
export function describeConfig(
  globalConfig: DispatchConfig | undefined,
  projectConfig: DispatchConfig | undefined,
  codeDefaults: Readonly<Record<string, unknown>> = {},
): ConfigFieldReport[] {
  const merged = mergeConfigs(globalConfig, projectConfig);
  const mergedLeaves = new Map<string, unknown>();
  if (merged !== undefined) leafPaths(merged, "", mergedLeaves);
  const globalLeaves = new Map<string, unknown>();
  if (globalConfig !== undefined) leafPaths(globalConfig, "", globalLeaves);
  const projectLeaves = new Map<string, unknown>();
  if (projectConfig !== undefined) leafPaths(projectConfig, "", projectLeaves);
  const report: ConfigFieldReport[] = [];
  for (const [field, value] of mergedLeaves) {
    report.push({ field, value, source: sourceOf(field, globalLeaves, projectLeaves) });
  }
  for (const [field, value] of Object.entries(codeDefaults)) {
    if (mergedLeaves.has(field)) continue;
    report.push({ field, value, source: "default" });
  }
  return report;
}

export function parseConfig(
  text: string,
  fileName: string,
  scopeInput?: ConfigScope | boolean,
): LoadResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      errors: [
        {
          field: "",
          message: `invalid config JSON: ${(error as Error).message}; file ${fileName}`,
        },
      ],
    };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      errors: [{ field: "", message: `invalid config JSON: not an object; file ${fileName}` }],
    };
  }
  const errors = validate(
    raw as Record<string, unknown>,
    { file: fileName },
    normalizeScope(scopeInput),
  );
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: raw as DispatchConfig };
}

export function loadConfig(
  path: string,
  scopeInput?: ConfigScope | boolean,
): LoadResult | undefined {
  if (!existsSync(path)) return undefined;
  const info = lstatSync(path);
  if (!info.isFile()) {
    return {
      ok: false,
      errors: [{ field: "", message: `invalid config JSON: not a regular file; file ${path}` }],
    };
  }
  if (info.size > MAX_CONFIG_BYTES) {
    return {
      ok: false,
      errors: [
        {
          field: "",
          message: `invalid config JSON: exceeds ${MAX_CONFIG_BYTES} bytes; file ${path}`,
        },
      ],
    };
  }
  return parseConfig(readFileSync(path, "utf8"), path, normalizeScope(scopeInput));
}

export function loadDispatchConfig(
  globalPath: string | undefined,
  projectPath: string | undefined,
): DispatchConfigLoad {
  const global = globalPath === undefined ? undefined : loadConfig(globalPath, "global");
  if (global && !global.ok) return global;
  const project = projectPath === undefined ? undefined : loadConfig(projectPath, "project");
  if (project && !project.ok) return project;
  const globalConfig = global?.ok ? global.value : undefined;
  const projectConfig = project?.ok ? project.value : undefined;
  return {
    ok: true,
    config: mergeConfigs(globalConfig, projectConfig),
    global: globalConfig,
    project: projectConfig,
  };
}

/** 点路径读字段；路径上有非对象就当没读到。 */
export function getConfigField(value: unknown, dotted: string): unknown {
  let current: unknown = value;
  for (const part of dotted.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** 点路径设字段，返回新对象（不改入参）；version 恒钉在 1，中间层缺失时创建对象。 */
export function setConfigField(
  raw: unknown,
  dotted: string,
  value: unknown,
): Record<string, unknown> {
  const parts = dotted.split(".");
  const root: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    const next = cursor[part];
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
      const created: Record<string, unknown> = {};
      cursor[part] = created;
      cursor = created;
    } else {
      const cloned = { ...(next as Record<string, unknown>) };
      cursor[part] = cloned;
      cursor = cloned;
    }
  }
  cursor[parts[parts.length - 1]!] = value;
  return { ...root, version: 1 };
}

/** 校验一个原始对象——复用 core 的 validate，CLI 不另开白名单。 */
export function validateConfigObject(
  raw: unknown,
  fileName: string,
  scopeInput?: ConfigScope | boolean,
): ConfigError[] {
  return validate(raw as Record<string, unknown>, { file: fileName }, normalizeScope(scopeInput));
}

/** 同目录 .tmp + rename 原子写（绝不原地覆盖目标）。 */
export function atomicWriteJson(path: string, value: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

/** 写后读回的核对：字段要等于写入值。 */
export function verifyWrittenValue(
  reread: LoadResult | undefined,
  dotted: string,
  expected: unknown,
  fileName: string,
): ConfigError[] {
  if (reread === undefined) {
    return [{ field: dotted, message: "config write: 写后读不到文件 " + fileName }];
  }
  if (!reread.ok) return reread.errors;
  const actual = getConfigField(reread.value, dotted);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    return [
      {
        field: dotted,
        message:
          "config write: 写后读回不一致：" +
          fileName +
          " 的 " +
          dotted +
          " = " +
          JSON.stringify(actual) +
          "，期望 " +
          JSON.stringify(expected),
      },
    ];
  }
  return [];
}

export type WriteConfigResult =
  | { ok: true; path: string; written: Record<string, unknown> }
  | { ok: false; errors: ConfigError[] };

/**
 * 写配置：先合并另一层整体校验 → 备份 → 原子写 → 读回核对。
 * targetPath 是目标文件，otherPath 是另一层（global / project 里的另一个），isProject 标目标是不是项目桶。
 * 任何一步失败都不改目标；备份在写前完成，失败时保留。
 */
/** 同一 field+message 只保留首次出现（first index）。 */
export function isFirstOccurrence(
  all: readonly ConfigError[],
  error: ConfigError,
  index: number,
): boolean {
  return (
    all.findIndex((other) => other.field === error.field && other.message === error.message) ===
    index
  );
}

export function writeConfigField(
  targetPath: string,
  otherPath: string | undefined,
  isProject: boolean,
  dotted: string,
  value: unknown,
): WriteConfigResult {
  if (dotted === "version" || dotted.startsWith("version.")) {
    return { ok: false, errors: [{ field: "version", message: "config: version 字段不能改" }] };
  }
  const existing = loadConfig(targetPath, isProject ? "project" : "global");
  if (existing && !existing.ok) return { ok: false, errors: existing.errors };
  const other = otherPath === undefined ? undefined : loadConfig(otherPath);
  if (other && !other.ok) return { ok: false, errors: other.errors };

  const written = setConfigField(existing?.ok ? existing.value : { version: 1 }, dotted, value);
  const asConfig = written as unknown as DispatchConfig;
  const global = isProject ? (other?.ok ? other.value : undefined) : asConfig;
  const project = isProject ? asConfig : other?.ok ? other.value : undefined;
  const merged = mergeConfigs(global, project);
  // 目标文件本身 + 合并结果都要过校验：单文件拦未知字段，合并拦跨层冲突。
  const errors = [
    ...validateConfigObject(written, targetPath, isProject ? "project" : "global"),
    ...validateConfigObject((merged ?? {}) as Record<string, unknown>, targetPath, "global"),
  ].filter(
    // global scope 下 written 与 merged 是同一对象：不按 field+message 去重会打印两遍。
    (error, index, all) => isFirstOccurrence(all, error, index),
  );
  if (errors.length > 0) return { ok: false, errors };

  if (existsSync(targetPath)) copyFileSync(targetPath, targetPath + ".bak");

  atomicWriteJson(targetPath, written);

  const reread = loadConfig(targetPath, isProject ? "project" : "global");
  const checkErrors = verifyWrittenValue(reread, dotted, value, targetPath);
  if (checkErrors.length > 0) return { ok: false, errors: checkErrors };
  return { ok: true, path: targetPath, written };
}
