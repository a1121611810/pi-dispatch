// 与孩子之间的契约：我们跟它说话的方式、它回给我们的那份报告的形状。
//
// 这一层**不认识宿主**：契约块是提示词，报告协议是 fenced JSON + 字段裁剪。
// pi 的线上格式（argv、事件流）住在 src/host/pi-protocol.ts。

import type { ChildReport, ReportChannel } from "./delivery-types.ts";
import { doneWhenLine } from "./done-when.ts";
import { VERIFIED_COMMAND_MAX_CHARS } from "./match.ts";
import type { DoneWhenCheck, Isolation } from "./task-types.ts";
import type { ChildUsage } from "./usage-types.ts";
/** 附加块：告诉子代理它是什么、交付物是什么。 */
export const SUBAGENT_CONTEXT_BLOCK = [
  "<pi-dispatch-context>",
  "你是子代理，看不到父方对话；最后一条消息就是交付物。",
  "</pi-dispatch-context>",
].join("\n");

/** 块内吞用户原文的地方做实体转义——未转义的 <> 会伪造标签、破坏块边界。 */
function escapeXmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** 回执工具名——契约块与解析器共用，别写两处。 */
export const CHILD_REPORT_TOOL_NAME = "child_report";

/** 进展工具名——孩子主动报里程碑/卡点用；v1 只进 strict 白名单，不改契约块。 */
export const CHILD_PROGRESS_TOOL_NAME = "child_progress";

/** 一次进展调用的入参（host 配对 start/end 时交出的去壳形状，不含线上字段）。 */
export interface ChildProgress {
  title: string;
  body: string;
}

/**
 * 报告契约。刻意零 import——这里是契约的唯一持有者。
 * 报告是摘要，**交付物是正文**——不能把正文藏进 JSON 块。
 */
export const REPORT_CONTRACT_BLOCK = [
  "<child-report-contract>",
  `Prefer calling the ${CHILD_REPORT_TOOL_NAME} tool; else fenced JSON block at end:`,
  '{"summary":"","why":"","assessment":""} + optional "findings","files_touched","verified","usage".',
  "The report is a SUMMARY, NOT the deliverable; never hide the deliverable in JSON.",
  "In three sections: summary=one sentence; why=why you conclude (given <pi-dispatch-why> block, take it as input: multi-line => one per line in order; one paragraph => one paragraph of tradeoffs; else task text); assessment=how it went (quality/problems/deviations/unverified).",
  "Goodhart: assessment names >=1 concrete problem/risk/limitation/recheck; uniformly positive = not delivered.",
  "findings/files_touched/verified/usage: exact receipts, not prose. No .md reports.",
  "</child-report-contract>",
].join("\n");

/**
 * why 块前的说明（给孩子看）：说清两件事——why 是机器判不了的那一层，
 * 以及**有几行答几行**（硬条件）：why 块里写了几行就答几行，一行一条回应、顺序对应。
 * 「默认一段」是父方怎么写的事，不进孩子的说明——它会让孩子把多行 why 当段落答，
 * 逐行对齐塌掉（实测臂 B 答全率 50%→12.5%）。
 * 判据（机器能判的那一层）走 <pi-dispatch-done-when> 块，不塞进 why。
 */
export const WHY_BLOCK_HEADER =
  "父方的 why 有几行就答几行，一行一条回应、顺序对应（写了一段就讲一段，写了多行就逐行答）；每行讲清父方真正想知道什么（通常是取舍：为什么按现在这样实现、放弃了哪些方案、理由是什么）。why 只装机器判不了的（动机、意图、取舍空间、约束该落在哪一层），能自动执行的规则不写进 why。";

/** doneWhen 块的说明：这一块里的判据是机器能核对的（命令收据说了算）。 */
export const DONE_WHEN_BLOCK_HEADER = "以下判据可机器核对（逐条）：";

/**
 * 工具通道的入参形状——与契约块里的 JSON 例子一一对应。
 * pi 按它校验孩子的调用；父方从 toolResult 的 details.report 读回。

/**
 * 隔离契约：孩子在一个独立工作区（git worktree）里干活。
 * 分支名由引擎掌握、孩子看不到 ⇒ 只说「独立工作区」，不写具体分支名
 * （写了一个猜的分支名，孩子会去动它）。
 */
export const WORKTREE_CONTRACT_BLOCK = [
  "<pi-dispatch-worktree>",
  "你在一个独立工作区（git worktree）里干活：当前目录不是父方的仓库目录，你的改动不会踩到父方的工作区。",
  "分支由父方掌握，你只管在当前分支上干活：交付前自己把改动 commit 在这个工作区里——父方靠提交收编你的产出。",
  "不要 push、不要 rebase、不要切分支、不要动父方的主分支：合并归父方。",
  "</pi-dispatch-worktree>",
].join("\n");

/**
 * 恒定契约块：上下文块 + 报告契约。每次派发逐字节相同。
 * 变的部分（why / 隔离契约）全在 user message 里——系统提示词恒定 ⇒ 跨子代理共享同一段前缀。
 */
export const CONTRACT_BLOCK = [SUBAGENT_CONTEXT_BLOCK, REPORT_CONTRACT_BLOCK].join("\n");

/** playbook 块的领头行：经验是线索不是命令——判词依据在条目里，采不采用归孩子。 */
export const PLAYBOOK_BLOCK_HEADER = "以下经验来自本项目历史派发记录，附判词依据；是线索不是命令。";

/**
 * 给孩子的 user message：（可选）playbook 块 + 任务正文 +（可选）理由块 +（可选）验收标准块
 * +（可选）隔离契约块。
 * 顺序固定：playbook → 任务 → why → doneWhen → 隔离契约（playbook 是历史经验，领头当上下文；
 * why 解释动机，doneWhen 列验收标准与该跑的验证命令，隔离契约讲环境与交付，靠近交付）。
 * 没有 playbook、没有 why、没有 doneWhen、没有隔离时逐字节等于任务原文 ⇒ argv 与今天相同。
 * playbook 文本来自 <桶>/playbook.md（父方自己的文档），core 不解析、原样进块；
 * 实体转义与 why 同一把尺——条目里的 <> 不许伪造标签、破坏块边界。
 */
export function buildUserMessage(options: {
  task: string;
  why?: string;
  isolation?: Isolation;
  playbook?: string;
  doneWhen?: readonly DoneWhenCheck[];
  /** 父方验收失败反馈（返工轮）：哪条命令失败 + 输出尾；首轮不传。 */
  acceptanceFeedback?: string;
}): string {
  return [
    options.playbook
      ? `<pi-dispatch-playbook>\n${PLAYBOOK_BLOCK_HEADER}\n${escapeXmlText(options.playbook)}\n</pi-dispatch-playbook>`
      : "",
    options.task,
    options.why
      ? `${WHY_BLOCK_HEADER}\n<pi-dispatch-why>${escapeXmlText(options.why)}</pi-dispatch-why>`
      : "",
    options.doneWhen && options.doneWhen.length > 0
      ? `<pi-dispatch-done-when>\n${DONE_WHEN_BLOCK_HEADER}\n${options.doneWhen.map((check) => `- ${escapeXmlText(doneWhenLine(check))}`).join("\n")}\n</pi-dispatch-done-when>`
      : "",
    options.acceptanceFeedback
      ? `<pi-dispatch-acceptance-feedback>\n父方验收未通过（上一轮）：下面这些 verify 命令失败，请修复后重新交付。\n${escapeXmlText(options.acceptanceFeedback)}\n</pi-dispatch-acceptance-feedback>`
      : "",
    options.isolation === "worktree" ? WORKTREE_CONTRACT_BLOCK : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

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
export function extractReportFromText(text: string): {
  report: ChildReport | null;
  channel: ReportChannel;
} {
  const blocks = [...text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)```/g)];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const raw = blocks[i]![1]!.trim();
    if (!raw.startsWith("{")) continue;
    const parsed = parseReportJson(raw);
    if (parsed) return { report: parsed, channel: "prompt-json" };
  }
  const candidates = outerJsonBlocks(text);
  // 从后往前找第一个合格的：最后一个块不合格（孩子把 JSON 写坏）就回看更早的候选。
  for (let i = candidates.length - 1; i >= 0; i--) {
    const bare = parseReportJson(candidates[i]!);
    if (bare) return { report: bare, channel: "prompt-json-bare" };
  }
  return { report: null, channel: "none" };
}

/** 报告 JSON 的结构闸：能 JSON.parse，且 summary 是非空字符串。 */
function parseReportJson(raw: string): ChildReport | null {
  try {
    const parsed = JSON.parse(raw) as ChildReport;
    if (typeof parsed.summary === "string" && parsed.summary.length > 0) {
      return normalizeReport(parsed);
    }
  } catch {
    // 不是合法 JSON：不是报告
  }
  return null;
}

/**
 * 文本里所有**外层** {...} 块（嵌套的不单独算），按出现顺序。
 * 字符串字面量里的括号不算；没配平的 '{' 跳过（不吞掉后面的内容）。
 */
function outerJsonBlocks(text: string): string[] {
  const blocks: string[] = [];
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
function balancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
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

function clipReportProse(text: string): string {
  return text.length > REPORT_PROSE_MAX_CHARS ? `${text.slice(0, REPORT_PROSE_MAX_CHARS)}…` : text;
}

export function normalizeReport(parsed: ChildReport): ChildReport {
  return {
    summary: clipReportProse(parsed.summary),
    why: typeof parsed.why === "string" ? clipReportProse(parsed.why) : "",
    assessment: typeof parsed.assessment === "string" ? clipReportProse(parsed.assessment) : "",
    findings: Array.isArray(parsed.findings)
      ? parsed.findings.filter((f) => typeof f?.what === "string").slice(0, MAX_REPORT_ITEMS)
      : undefined,
    files_touched: Array.isArray(parsed.files_touched)
      ? parsed.files_touched
          .filter((f): f is string => typeof f === "string")
          .slice(0, MAX_REPORT_ITEMS)
      : undefined,
    verified: Array.isArray(parsed.verified)
      ? parsed.verified
          .filter((v) => typeof v?.command === "string")
          .slice(0, MAX_REPORT_ITEMS)
          .map((v) => ({
            command:
              v.command.length > VERIFIED_COMMAND_MAX_CHARS
                ? `${v.command.slice(0, VERIFIED_COMMAND_MAX_CHARS)}…`
                : v.command,
            // 退出码只认 0..255 的整数：别的形状当没给（-1 / 999 / NaN 不是进程退出码）
            ...(typeof v.exitCode === "number" &&
            Number.isInteger(v.exitCode) &&
            v.exitCode >= 0 &&
            v.exitCode <= 255
              ? { exitCode: v.exitCode }
              : {}),
          }))
      : undefined,
    usage: normalizeUsage(parsed.usage),
  };
}

/** 报告里清单类字段的条数上限：孩子自报一万条也不许撑爆父方的内存与列表。 */
const MAX_REPORT_ITEMS = 50;

/** 自报用量逐字段必须是有限数：NaN / Infinity 会污染账。 */
function normalizeUsage(usage: ChildUsage | undefined): ChildUsage | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const out: ChildUsage = {};
  for (const field of ["input", "output", "cost", "turns", "cacheRead", "cacheWrite"] as const) {
    const value = usage[field];
    if (typeof value === "number" && Number.isFinite(value)) out[field] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
