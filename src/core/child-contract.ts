// 与孩子之间的契约：我们跟它说话的方式、它回给我们的那份报告的形状。
//
// 这一层**不认识宿主**：契约块是提示词，报告协议是 fenced JSON + 字段裁剪。
// pi 的线上格式（argv、事件流）住在 src/host/pi-protocol.ts。

import type { ChildReport, ReportChannel } from "./delivery-types.ts";
import { renderDoneWhenLine } from "./done-when.ts";
import { VERIFIED_COMMAND_MAX_CHARS } from "./match.ts";
import type { DoneWhenItem, Isolation } from "./task-types.ts";
import type { ChildUsage } from "./usage-types.ts";
/** 附加块：告诉子代理它是什么、交付物是什么。 */
export const SUBAGENT_CONTEXT_BLOCK = [
  "<pi-dispatch-context>",
  "你是被派出去的子代理：看不到父方的对话，你的最后一段话就是交付物。",
  "你的最终消息就是父方读到的东西——把结论写在正文里，不要只放在 JSON 块里。",
  "</pi-dispatch-context>",
].join("\n");

/** 块内吞用户原文的地方做实体转义——未转义的 <> 会伪造标签、破坏块边界。 */
function escapeXmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** 回执工具名——契约块与解析器共用，别写两处。 */
export const CHILD_REPORT_TOOL_NAME = "child_report";

/**
 * 报告契约。刻意零 import——这里是契约的唯一持有者。
 * 报告是摘要，**交付物是正文**——不能把正文藏进 JSON 块。
 */
export const REPORT_CONTRACT_BLOCK = [
  "<child-report-contract>",
  `Before finishing, deliver a child report — preferably by calling the ${CHILD_REPORT_TOOL_NAME} tool (its schema fixes the shape); if that tool is not available, put a fenced JSON block at the very end of your final message:`,
  "```json",
  '{ "summary": "one sentence conclusion", "why": "why you conclude so", "assessment": "how it actually went", "findings": [{ "what": "claim", "evidence": "where it comes from" }], "files_touched": ["relative/path"], "verified": [{ "command": "pnpm test", "exitCode": 0 }], "usage": { "input": 0, "output": 0, "cost": 0, "turns": 0 } }',
  "```",
  "Rules: the report is a SUMMARY — it is NOT the deliverable. The deliverable is your prose answer, in exactly the format the task asked for; never hide the deliverable inside the JSON block.",
  'The report judges in three sections. "summary" = what you concluded (one sentence). "why" = why you conclude so — if your instructions contained a <pi-dispatch-why> block, take it as input (answer the parent\'s actual motive); otherwise reason from the task text alone. "assessment" = how the work actually went — quality judgment, problems hit, deviations, what remains unverified; its main anchor is the same: the why block if you received one, else the task text.',
  'Goodhart pin: "assessment" must name at least one concrete problem, risk, limitation, or thing to recheck. If it is uniformly positive, the parent treats the whole report as not delivered.',
  '"files_touched", "verified" and "usage" are a receipt for the parent\'s machine cross-check, not prose — keep them exact: files you actually touched, checks you actually ran (commands exactly as run).',
  "Do NOT write report/summary .md files — your final message is what the parent reads.",
  "findings/files_touched/verified/usage may be omitted when empty.",
  "</child-report-contract>",
].join("\n");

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

/**
 * 协调者执行者追加块（只在协调者模式追加；CONTRACT_BLOCK 字节不动）。
 * 执行者自己拆 Workflow（workflow_plan / workflow_step 工具写 workflow.jsonl），
 * 单起见底：不得用 bash 另起 pi（轻量拦截不是沙箱，别指望它挡住写脚本绕过）。
 */
export const WORKFLOW_CONTRACT_BLOCK = [
  "<pi-dispatch-workflow>",
  "你是协调者派出的执行者：自己拆 Workflow 并直接开工，父方只给目标与验收标准（done_when）。",
  "开工前用 workflow_plan 写下步骤树；每步状态变化用 workflow_step 落账（note 必填，写清为什么变）。",
  "单层边界：不得通过 bash 另起 pi / npx pi / pnpm exec pi（会被拦截）；用你自己的工具直接完成工作。",
  "本轮跑完进程即退出，父方会拿成果对质 done_when；不合格会用同一 session 恢复续跑，上下文不丢。",
  "</pi-dispatch-workflow>",
].join("\n");

/** playbook 块的领头行：经验是线索不是命令——判词依据在条目里，采不采用归孩子。 */
export const PLAYBOOK_BLOCK_HEADER = "以下经验来自本项目历史派发记录，附判词依据；是线索不是命令。";

/**
 * 给孩子的 user message：（可选）playbook 块 + 任务正文 +（可选）理由块 +（可选）验收标准块 +（可选）隔离契约块。
 * 顺序固定：playbook → 任务 → why → doneWhen → 隔离契约（playbook 是历史经验，领头当上下文；
 * why 解释动机，doneWhen 列验收标准，隔离契约讲环境与交付，靠近交付）。
 * 没有 playbook、没有 why、没有 doneWhen、没有隔离时逐字节等于任务原文 ⇒ argv 与今天相同。
 * playbook 文本来自 <桶>/playbook.md（父方自己的文档），core 不解析、原样进块；
 * 实体转义与 why 同一把尺——条目里的 <> 不许伪造标签、破坏块边界。
 */
export function buildUserMessage(options: {
  task: string;
  why?: string;
  isolation?: Isolation;
  playbook?: string;
  doneWhen?: readonly DoneWhenItem[];
}): string {
  return [
    options.playbook
      ? `<pi-dispatch-playbook>\n${PLAYBOOK_BLOCK_HEADER}\n${escapeXmlText(options.playbook)}\n</pi-dispatch-playbook>`
      : "",
    options.task,
    options.why ? `<pi-dispatch-why>${escapeXmlText(options.why)}</pi-dispatch-why>` : "",
    options.doneWhen && options.doneWhen.length > 0
      ? `<pi-dispatch-done-when>\n${options.doneWhen.map((line) => `- ${escapeXmlText(renderDoneWhenLine(line))}`).join("\n")}\n</pi-dispatch-done-when>`
      : "",
    options.isolation === "worktree" ? WORKTREE_CONTRACT_BLOCK : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * prompt 通道：从最终文本抠最后一个 fenced JSON 块；解析失败或没有 = none。
 * 三种通道：tool / prompt-json / none——不要合并。
 */
export function extractReportFromText(text: string): {
  report: ChildReport | null;
  channel: ReportChannel;
} {
  const blocks = [...text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)```/g)];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const raw = blocks[i]![1]!.trim();
    if (!raw.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(raw) as ChildReport;
      if (typeof parsed.summary === "string" && parsed.summary.length > 0) {
        return { report: normalizeReport(parsed), channel: "prompt-json" };
      }
    } catch {
      // 不是合法 JSON 的报告块：继续往前找；都没有就是 none
    }
  }
  return { report: null, channel: "none" };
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
