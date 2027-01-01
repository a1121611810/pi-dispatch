#!/usr/bin/env node
// 4 条毫秒级静态规则（零基线白名单、零豁免清单）：
//   R1 freehand-preflight / process-tree 不得给预算或宽限定时器调 unref（3eb46c8 假绿根因）
//   R2 freehand-skip 纯函数文件禁止无界 while 循环（算术变异造死循环 → 超时伪装 KILLED）
//   R4 package.json 脚本禁裸调 mutator（防全量/无回执审计超时假杀）且窄变异入口必须套 Mac 沙箱包装
//   R3 package.json scripts 不得裸跑 node --test（子代理上下文里 0 用例退出 0 的假绿）
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { isDirectInvocation } from "./test.ts";

export interface StaticRuleViolation {
  rule: string;
  file: string;
  line: number;
  message: string;
}

export interface StaticRuleInput {
  packageJsonText: string;
  files: Record<string, string>;
}

const R1_FILES = ["src/core/freehand-preflight.ts", "src/core/process-tree.ts"] as const;
const R1_MESSAGE =
  "预算/宽限定时器被 unref 会让 Promise 在 settle 前随事件循环排空退出（见 3eb46c8）→ 去掉 unref 并在 finally clearTimeout";
const R2_FILE = "src/core/freehand-skip.ts";
const R2_MESSAGE =
  "该纯函数文件禁止无界 while 循环，算术变异会制造死循环 → 改用定长 for...of / map / reduce 固定迭代";
const R3_MESSAGE = "package.json 脚本不得裸跑 node --test（会假绿）→ 改用 node scripts/test.ts";
const R4_BARE_MESSAGE =
  "package.json 脚本不得直接裸调 mutator（无沙箱/无回执审计，易触发全量与超时假杀）→ 走 scripts/mutate-scoped.ts 或 check-mutations.ts 受控入口";
const R4_SANDBOX_MESSAGE =
  "调用 mutate-scoped.ts 的脚本必须经 scripts/macos-sandbox.ts 沙箱包装（禁止绕过沙箱在宿主跑变异）";

/** 抹掉代码里的 // 与 块注释、以及单双引号与反引号字符串内容；保留换行以维持行号准确。 */
function maskCommentsAndStrings(text: string): string {
  let out = "";
  let state: "code" | "line" | "block" | "single" | "double" | "template" = "code";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out += "  ";
        i++;
      } else if (ch === "/" && next === "*") {
        state = "block";
        out += "  ";
        i++;
      } else if (ch === "'") {
        state = "single";
        out += " ";
      } else if (ch === '"') {
        state = "double";
        out += " ";
      } else if (ch === "`") {
        state = "template";
        out += " ";
      } else {
        out += ch;
      }
      continue;
    }
    if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out += "\n";
      } else {
        out += " ";
      }
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        i++;
      } else {
        out += ch === "\n" ? "\n" : " ";
      }
      continue;
    }
    // 字符串态：转义对整体抹掉
    if (ch === "\\") {
      out += text[i + 1] === "\n" ? "\n" : " ";
      if (text[i + 1] !== undefined && text[i + 1] !== "\n") out += " ";
      i++;
      continue;
    }
    const close =
      (state === "single" && ch === "'") ||
      (state === "double" && ch === '"') ||
      (state === "template" && ch === "`");
    if (close) state = "code";
    out += ch === "\n" ? "\n" : " ";
  }
  return out;
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === "\n") line++;
  return line;
}

/** 纯函数：返回全部静态规则违规（合规时为 []）。 */
export function checkStaticRules(input: StaticRuleInput): StaticRuleViolation[] {
  const problems: StaticRuleViolation[] = [];

  for (const file of R1_FILES) {
    const text = input.files[file];
    if (text === undefined) continue;
    const lines = text.split("\n");
    lines.forEach((raw, idx) => {
      const code = raw.replace(/\/\/.*$/, "");
      if (code.includes(".unref(")) {
        problems.push({ rule: "R1", file, line: idx + 1, message: R1_MESSAGE });
      }
    });
  }

  const r2Text = input.files[R2_FILE];
  if (r2Text !== undefined) {
    const masked = maskCommentsAndStrings(r2Text);
    const re = /\bwhile\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(masked)) !== null) {
      problems.push({
        rule: "R2",
        file: R2_FILE,
        line: lineAt(masked, m.index),
        message: R2_MESSAGE,
      });
    }
  }

  let pkg: unknown;
  try {
    pkg = JSON.parse(input.packageJsonText);
  } catch (error) {
    problems.push({
      rule: "R3",
      file: "package.json",
      line: 1,
      message: `package.json JSON 解析失败：${(error as Error).message}`,
    });
    return problems;
  }
  const scripts =
    pkg !== null && typeof pkg === "object" ? (pkg as { scripts?: unknown }).scripts : undefined;
  if (scripts !== null && typeof scripts === "object" && !Array.isArray(scripts)) {
    for (const [name, value] of Object.entries(scripts as Record<string, unknown>)) {
      if (typeof value !== "string") continue;
      const keyIndex = input.packageJsonText.indexOf(JSON.stringify(name));
      const line = keyIndex >= 0 ? lineAt(input.packageJsonText, keyIndex) : 1;
      if (/\bnode\s+--test\b/.test(value)) {
        problems.push({
          rule: "R3",
          file: "package.json",
          line,
          message: `${R3_MESSAGE}（脚本 ${name}）`,
        });
      }
      if (/(?:^|[\s"'`;&|(])mutator\b/.test(value)) {
        problems.push({
          rule: "R4",
          file: "package.json",
          line,
          message: `${R4_BARE_MESSAGE}（脚本 ${name}）`,
        });
      }
      if (
        value.includes("scripts/mutate-scoped.ts") &&
        !value.includes("scripts/macos-sandbox.ts")
      ) {
        problems.push({
          rule: "R4",
          file: "package.json",
          line,
          message: `${R4_SANDBOX_MESSAGE}（脚本 ${name}）`,
        });
      }
    }
  }
  return problems;
}

export function runStaticRulesCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: { readFile?: (path: string) => string; err?: (s: string) => void } = {},
): number {
  const err = deps.err ?? ((s: string) => console.error(s));
  if (argv.length > 0) {
    err(`static-test-rules: 不接受的参数：${argv.join(" ")}`);
    return 2;
  }
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  let packageJsonText: string;
  try {
    packageJsonText = readFile("package.json");
    JSON.parse(packageJsonText);
  } catch (error) {
    err(`static-test-rules: package.json 读取或解析失败：${(error as Error).message}`);
    return 2;
  }
  const files: Record<string, string> = {};
  for (const f of [...R1_FILES, R2_FILE]) {
    try {
      files[f] = readFile(f);
    } catch (error) {
      err(`static-test-rules: 读取 ${f} 失败：${(error as Error).message}`);
      return 2;
    }
  }
  const violations = checkStaticRules({ packageJsonText, files });
  for (const v of violations) err(`${v.file}:${v.line} [${v.rule}] ${v.message}`);
  return violations.length === 0 ? 0 : 1;
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exitCode = runStaticRulesCli();
}
