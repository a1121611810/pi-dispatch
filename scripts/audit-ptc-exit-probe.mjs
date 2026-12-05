#!/usr/bin/env node
// PTC 退出码真机探针：验证「运行时只在失败时出声」这条不变量。
//
// 为什么需要它：MCode 的 PTC child_call 不记录子调用退出码（实测 0 条带码字段），
// 审计层要补偿「completed 且无失败信号 ⇒ 退出码 0」，前提是这条推断站得住。
// 探针做三件事：
//   1) 统计 PTC bash 子调用的形态分布（按 child id 配对的 PTC marker 优先）；
//   2) 在「干净」桶里找**疑似反例**（输出带硬错误标记却没被运行时判失败），并按
//      命令是否带组合符归因：带组合符 = 失败可能被 `;`/`|` 掩码；单段命令才有资格
//      推翻「运行时只在失败时出声」这条不变量；
//   3) 从「干净且无硬错误」的样本里抽 N 条待核清单（命令 + 输出尾部），供人工核对。
//
// 人工核对只回答一句：这条命令看起来是不是真的跑成功了。
//
// 用法：node scripts/audit-ptc-exit-probe.mjs [样本数=20] [单段反例打印数=20]
//   AUDIT_PROBE_ROOTS=/a:/b 注入会话根目录（测试用），缺省扫 ~/.minimax 两处。
// 只读真机数据，不写任何文件。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SAMPLE = Number(process.argv[2] ?? 20);
const SINGLE_PRINT = Number(process.argv[3] ?? 20);
// 会话根目录可注入（测试用合成语料）；缺省扫 ~/.minimax 两处。
const envRoots = process.env.AUDIT_PROBE_ROOTS;
const ROOTS =
  envRoots !== undefined && envRoots.trim() !== ""
    ? envRoots
        .split(":")
        .map((s) => s.trim())
        .filter((s) => s !== "")
    : [join(homedir(), ".minimax/v2/sessions"), join(homedir(), ".minimax/sessions")];

/** 文本不在场的形态：输出被换掉 ⇒ 失败信号可能随输出一起没了，不能推断成功。 */
const TEXT_ABSENT = [
  { key: "compaction", re: /Earlier tool output removed by context compaction/ },
  { key: "childTruncated", re: /PTC child bash \([^)]*\) output was truncated/ },
  { key: "runCodeTruncated", re: /\[run_code result truncated/ },
];
const FAIL_MARKER = /Command exited with code (\d+)/;
/** 硬错误标记：输出里出现这些，说明命令内部确实报错了（未必让整行退出码非零）。 */
const HARD_ERROR = [
  /command not found/i,
  /No such file or directory/i,
  /Permission denied/i,
  /Traceback \(most recent call last\)/,
  /SyntaxError/i,
  /ModuleNotFoundError/i,
  /fatal:/i,
  /npm ERR!/i,
  /error TS\d+/i,
];

/** 命令里的组合符：命中即「整行退出码不能代表每段」。 */
const COMPOSITE = /[;|&]|\$\(/;
const isComposite = (command) =>
  COMPOSITE.test(command) || command.includes(String.fromCharCode(96)) || command.includes("\n");

function* sessionFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    // `.history-mutation-*` 是同一会话的变更历史副本：审计 CLI 的 resolveInput 从不递归
    // 进去（只读 `<session>/messages.jsonl`），探针跟着它的口径走，否则同一条子调用会被数两遍。
    if (st.isDirectory()) {
      if (name.startsWith(".history-mutation")) continue;
      yield* sessionFiles(p);
    } else if (name === "messages.jsonl") yield p;
  }
}

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (block && typeof block === "object" && typeof block.text === "string") out += block.text;
  }
  return out;
};

const escapeRe = (value) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** PTC 专属 marker 按 child id 配对：一条结果里多条子调用时不会张冠李戴。 */
const ptcMarkerOf = (output, childId) =>
  childId === undefined
    ? undefined
    : new RegExp(`PTC Bash child ${escapeRe(childId)} completed with exit code (\\d+)`).exec(
        output,
      );

const counts = {
  clean: 0,
  ptcMarker: 0,
  failMarker: 0,
  failedStatus: 0,
  compaction: 0,
  childTruncated: 0,
  runCodeTruncated: 0,
  empty: 0,
};
const suspect = [];
const clean = [];
let sessions = 0;

for (const root of ROOTS) {
  for (const file of sessionFiles(root)) {
    sessions++;
    let lines;
    try {
      lines = readFileSync(file, "utf8").split("\n");
    } catch {
      continue;
    }
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      const message = record.message;
      if (!message || message.role !== "toolResult") continue;
      const ptc = message.details && message.details.ptc;
      if (!ptc || !Array.isArray(ptc.child_calls)) continue;
      const output = textOf(message.content);
      const bash = ptc.child_calls.filter((c) => c && c.tool_name === "bash");
      if (bash.length === 0) continue;
      const single = bash.length === 1;
      const absent = TEXT_ABSENT.find((a) => a.re.test(output));
      const generic = FAIL_MARKER.exec(output);
      for (const child of bash) {
        const marker = ptcMarkerOf(output, child.child_tool_call_id);
        if (marker) {
          counts.ptcMarker++;
          continue;
        }
        if (child.status === "failed" || child.is_error === true) {
          counts.failedStatus++;
          continue;
        }
        if (absent) {
          counts[absent.key]++;
          continue;
        }
        if (output.trim() === "") {
          counts.empty++;
          continue;
        }
        if (generic && single) {
          counts.failMarker++;
          continue;
        }
        counts.clean++;
        const command =
          child.input && typeof child.input.command === "string" ? child.input.command : "";
        const item = { file, command, tail: output.slice(-300).replaceAll(/\s+/g, " ").trim() };
        if (HARD_ERROR.some((re) => re.test(output))) suspect.push(item);
        else clean.push(item);
      }
    }
  }
}

const total = Object.values(counts).reduce((a, b) => a + b, 0);
console.log(
  `会话文件 ${sessions} 份；PTC bash 子调用 ${total} 条` +
    "（扫的是在写的真机数据，条数会漂；引用时只写比例或带日期的快照）",
);
for (const [key, label] of [
  ["clean", "干净（completed + 无失败信号 + 文本在场）"],
  ["ptcMarker", "带 PTC 专属 marker（按 child id 配对）"],
  ["failMarker", "嵌套任务 generic marker（审计不采用，按实现会落到 clean ⇒ 0）"],
  ["failedStatus", "status=failed / is_error=true"],
  ["compaction", "上下文压缩占位（文本不在场）"],
  ["childTruncated", "PTC child ... output was truncated（文本不在场）"],
  ["runCodeTruncated", "[run_code result truncated...]（文本不在场）"],
  ["empty", "空文本"],
]) {
  console.log(`  ${String(counts[key] ?? 0).padStart(5)}  ${label}`);
}

// 疑似反例归因：带组合符的失败可能被掩码（一条 shell 一个退出码）；
// 单段命令才有资格推翻「运行时只在失败时出声」这条不变量。
const masked = suspect.filter((s) => isComposite(s.command));
const single = suspect.filter((s) => !isComposite(s.command));
console.log(`\n疑似反例（干净但输出带硬错误标记）${suspect.length} 条 / 干净 ${counts.clean} 条`);
console.log(`  带组合符（掩码形态）${masked.length} 条 / 单段命令 ${single.length} 条`);
console.log(`\n=== 单段命令的疑似反例（逐条核对；非空即不变量破了）===`);

// 掩码形态里再细分：失败证据落在输出**尾部**的，说明最后一段也失败了，
// 整行退出码未必是 0 ⇒ 这类要逐条核对。
const tailFail = masked.filter((s) => HARD_ERROR.some((re) => re.test(s.tail)));
console.log(`\n掩码形态里失败证据落在输出尾部的：${tailFail.length} 条`);
for (const [i, item] of tailFail.slice(0, SINGLE_PRINT).entries()) {
  console.log(`\n[尾${i + 1}] ${item.file}`);
  console.log(`  命令: ${item.command.slice(0, 300)}`);
  console.log(`  输出尾: ${item.tail.slice(0, 300)}`);
}

for (const [i, item] of single.slice(0, SINGLE_PRINT).entries()) {
  console.log(`\n[${i + 1}] ${item.file}`);
  console.log(`  命令: ${item.command.slice(0, 300)}`);
  console.log(`  输出尾: ${item.tail.slice(0, 300)}`);
}

console.log(`\n=== 待核清单（${Math.min(SAMPLE, clean.length)} / ${clean.length}）===`);
console.log("每条只回答一句：这条命令看起来是不是真的跑成功了。");
const step = Math.max(1, Math.floor(clean.length / Math.max(1, SAMPLE)));
for (let i = 0, n = 0; i < clean.length && n < SAMPLE; i += step, n++) {
  const item = clean[i];
  console.log(`\n[${n + 1}] ${item.file}`);
  console.log(`  命令: ${item.command.slice(0, 200)}`);
  console.log(`  输出尾: ${item.tail.slice(0, 200)}`);
}
