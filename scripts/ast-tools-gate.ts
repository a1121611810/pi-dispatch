// ast 工具的静态门禁：判事实，不判措辞。
//
// 两条事实：
//   ① WRITE_TOOLS 里声明的每个写类工具，都必须在路径收据的落点表（PATH_ARGS_OF）里有一个入口——
//      声明了却收不到收据（或删了收据落点忘了删声明）都会被点出来；
//   ② config schema 里 astEdit 小节声明的每个字段，都必须在 CONFIG_CODE_DEFAULTS 有代码默认——
//      否则 dispatch_config 诊断报不出「代码默认」这一档，字段来源对不上。
//
// 纯函数收源码文本，测试喂真仓文件与夹具；报错点名文件、行号与动作。
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface GateViolation {
  readonly file: string;
  readonly line?: number;
  readonly message: string;
  readonly action: string;
}

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

/** 从 pi-protocol 源码里抠出 WRITE_TOOLS 声明的工具名。 */
export function writeToolsOf(source: string): string[] {
  const match = /WRITE_TOOLS[^=]*=\s*\[([^\]]*)\]/.exec(source);
  if (!match) return [];
  const group = match[1] ?? "";
  const names: string[] = [];
  for (const quoted of group.matchAll(/"([^"]+)"/g)) {
    if (quoted[1]) names.push(quoted[1]);
  }
  return names;
}

/** ① WRITE_TOOLS 的每个工具在 PATH_ARGS_OF 都有路径参数落点。 */
export function checkWriteToolsLanding(protocolFile: string, source: string): GateViolation[] {
  const violations: GateViolation[] = [];
  const tools = writeToolsOf(source);
  if (tools.length === 0) {
    return [
      {
        file: protocolFile,
        message: "解析不出 WRITE_TOOLS 的工具名单",
        action: "检查 src/host/pi-protocol.ts 的 WRITE_TOOLS 声明形状（字符串数组）",
      },
    ];
  }
  const blockStart = source.indexOf("const PATH_ARGS_OF");
  if (blockStart < 0) {
    return [
      {
        file: protocolFile,
        message: "找不到 PATH_ARGS_OF 落点表：写类工具的路径收据没有落点",
        action: "在 src/host/pi-protocol.ts 恢复 PATH_ARGS_OF（写类工具 → 路径参数形状）",
      },
    ];
  }
  const blockEnd = source.indexOf("\n};", blockStart);
  const block = blockEnd < 0 ? source.slice(blockStart) : source.slice(blockStart, blockEnd + 1);
  for (const tool of tools) {
    const entry = new RegExp(`^\\s*${tool}\\s*:`, "m");
    if (!entry.test(block)) {
      violations.push({
        file: protocolFile,
        line: lineOf(source, blockStart),
        message: `WRITE_TOOLS 声明的写类工具 "${tool}" 在 PATH_ARGS_OF 没有路径收据落点`,
        action: `在 PATH_ARGS_OF 加 "${tool}" 的路径参数提取（或把它从 WRITE_TOOLS 移除）`,
      });
    }
  }
  return violations;
}

/** 从 config.ts 源码里抠出 astEdit 小节声明的字段名与行号。 */
export function astEditFieldsOf(configSource: string): Array<{ field: string; line: number }> {
  const start = configSource.indexOf("readonly astEdit?: {");
  if (start < 0) return [];
  const open = configSource.indexOf("{", start);
  const end = configSource.indexOf("};", open + 1);
  const block = end < 0 ? configSource.slice(open + 1) : configSource.slice(open + 1, end);
  const fields: Array<{ field: string; line: number }> = [];
  for (const match of block.matchAll(/readonly\s+([A-Za-z_][A-Za-z0-9_]*)\s*\??\s*:/g)) {
    const field = match[1];
    if (field) {
      fields.push({ field, line: lineOf(configSource, open + 1 + (match.index ?? 0)) });
    }
  }
  return fields;
}

/** 从 index.ts 源码里抠出 CONFIG_CODE_DEFAULTS 的键集合。 */
export function codeDefaultsOf(indexSource: string): Set<string> {
  const start = indexSource.indexOf("const CONFIG_CODE_DEFAULTS");
  if (start < 0) return new Set();
  const end = indexSource.indexOf("\n};", start);
  const block = end < 0 ? indexSource.slice(start) : indexSource.slice(start, end);
  const keys = new Set<string>();
  for (const match of block.matchAll(/"([A-Za-z0-9_.]+)"/g)) {
    if (match[1]) keys.add(match[1]);
  }
  return keys;
}

/** ② config schema 里 astEdit 声明的每个字段都在 CONFIG_CODE_DEFAULTS 有落点。 */
export function checkAstEditDefaults(
  configFile: string,
  configSource: string,
  indexFile: string,
  indexSource: string,
): GateViolation[] {
  const fields = astEditFieldsOf(configSource);
  if (fields.length === 0) return [];
  const defaults = codeDefaultsOf(indexSource);
  const violations: GateViolation[] = [];
  for (const { field, line } of fields) {
    const key = `astEdit.${field}`;
    if (!defaults.has(key)) {
      violations.push({
        file: configFile,
        line,
        message: `config schema 的 astEdit.${field} 在 CONFIG_CODE_DEFAULTS 没有代码默认落点`,
        action: `在 ${indexFile} 的 CONFIG_CODE_DEFAULTS 加 "${key}" 的默认值`,
      });
    }
  }
  return violations;
}

/** 真仓门禁入口：读三份源码，跑两条事实检查。 */
export function runAstToolsGate(repoRoot: string): GateViolation[] {
  const protocolFile = "src/host/pi-protocol.ts";
  const configFile = "src/core/config.ts";
  const indexFile = "src/index.ts";
  const protocolSource = readFileSync(join(repoRoot, protocolFile), "utf8");
  const configSource = readFileSync(join(repoRoot, configFile), "utf8");
  const indexSource = readFileSync(join(repoRoot, indexFile), "utf8");
  return [
    ...checkWriteToolsLanding(protocolFile, protocolSource),
    ...checkAstEditDefaults(configFile, configSource, indexFile, indexSource),
  ];
}
