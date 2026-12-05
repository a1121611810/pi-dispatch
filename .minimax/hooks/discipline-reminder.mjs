#!/usr/bin/env node
// MCode 项目级钩子：只提醒，不拦截。
//
// 规则不在这里——规则只有一份（scripts/discipline.ts）。这个脚本只做两件事：
//   1. 认出「刚才那次编辑改的是不是指令层文件（AGENTS.md / GLOSSARY.md）」；
//   2. 调仓库自己的门禁（scripts/discipline-gate.ts --json），把结果当上下文回给模型。
//
// 任何一步出问题都放行（fail open）：钩子不是执法点，CI 才是。

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const NORMATIVE = new Set(["AGENTS.md", "GLOSSARY.md"]);

function readInput() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

/** 跑仓库自己的纪律门禁。返回 { violations: [...] } 或 null（拿不到就放行）。 */
function runGate() {
  const run = () =>
    execFileSync("node", [join(ROOT, "scripts", "discipline-gate.ts"), "--json"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 12000,
    });
  try {
    return JSON.parse(run());
  } catch (error) {
    const out = error && typeof error.stdout === "string" ? error.stdout : "";
    if (out.trim() === "") return null;
    try {
      return JSON.parse(out);
    } catch {
      return null;
    }
  }
}

function editedPath(payload) {
  const input = payload.tool_input ?? payload.toolInput ?? {};
  return input.file_path ?? input.path ?? input.filePath ?? input.file ?? "";
}

const raw = readInput();
let payload = {};
try {
  payload = raw.trim() === "" ? {} : JSON.parse(raw);
} catch {
  payload = {};
}
const event = payload.hook_event_name ?? payload.hookEventName ?? payload.event ?? "";

const found = [];

if (event === "PostToolUse") {
  const name = editedPath(payload).split("/").pop();
  if (NORMATIVE.has(name)) {
    const result = runGate();
    for (const v of result?.violations ?? []) found.push(`[${v.rule}] ${v.message}`);
  }
} else if (event === "Stop") {
  const result = runGate();
  for (const v of result?.violations ?? []) {
    if (v.severity === "error") found.push(`[${v.rule}] ${v.message}`);
  }
}

if (found.length === 0) process.exit(0);

const text = `纪律检查（只提醒，不拦你；门禁在 scripts/discipline-gate.ts）：
${found.map((m) => "- " + m).join("\n")}`;

if (event === "Stop") {
  // Stop 只支持「请继续一次」——不否决任何东西。
  process.stdout.write(JSON.stringify({ decision: "block", reason: text }));
} else {
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }),
  );
}
