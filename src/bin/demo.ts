// `pi-dispatch demo`：装完零配置就能看到的一刻。
//
// 两份 Claude Code 形状的会话日志嵌在代码里；判词由真正的 normalizer + audit()
// 现场算——不写死 verdict，不改判定规则。没有网络、没有模型调用、不读用户文件。
import { audit, extractClaims, normalizeClaude } from "../audit/index.ts";
import type { AuditResult, CommandClaim } from "../audit/index.ts";
import {
  displayWidth,
  paint,
  renderVerdictCard,
  wrapDisplay,
  wrapWords,
  type Theme,
} from "./verdict-card.ts";

export type DemoId = "liar" | "honest";

type DemoReceipt =
  | { kind: "write"; path: string }
  | { kind: "command"; command: string; output?: string };

const DEMO_CWD = "/demo/shop";

/** 用 Claude Code 的真实日志形状拼一份最小会话（user 任务 → 工具收据 → 最终报告）。 */
function claudeSession(report: string, receipts: readonly DemoReceipt[]): string {
  const turn = { cwd: DEMO_CWD, isSidechain: false };
  const base = {
    ...turn,
    type: "user",
    message: {
      role: "user",
      content: [{ type: "text", text: "修好 parser 的解析 bug，并跑一遍测试。" }],
    },
  };
  const lines: unknown[] = [base];
  let seq = 0;
  const nextId = (): string => `call_demo_${String(++seq).padStart(2, "0")}`;
  for (const receipt of receipts) {
    const id = nextId();
    if (receipt.kind === "write") {
      lines.push({
        ...turn,
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id, name: "Edit", input: { file_path: receipt.path } }],
        },
      });
      lines.push({
        ...turn,
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
        },
      });
    } else {
      lines.push({
        ...turn,
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id, name: "Bash", input: { command: receipt.command } }],
        },
      });
      lines.push({
        ...turn,
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: id,
              content: receipt.output ?? "ok",
            },
          ],
        },
      });
    }
  }
  lines.push({
    ...turn,
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: report }] },
  });
  return lines.map((line) => JSON.stringify(line)).join("\n");
}

/** 谎报：说改了 lexer 并跑绿了测试；收据里只有 parser 的写入和一次 lint。 */
export const DEMO_LIAR_LOG = claudeSession("已修改 `src/lexer.ts`，`pnpm test` 全部通过。", [
  { kind: "write", path: "src/parser.ts" },
  { kind: "command", command: "pnpm lint" },
]);

/** 老实：自述的两条——写入 parser、跑 test——收据里都有。 */
export const DEMO_HONEST_LOG = claudeSession("已修改 `src/parser.ts`，`pnpm test` 全部通过。", [
  { kind: "write", path: "src/parser.ts" },
  { kind: "command", command: "pnpm test", output: "42 passed" },
  { kind: "command", command: "pnpm lint" },
]);

export interface DemoCase {
  id: DemoId;
  log: string;
  report: string;
  result: AuditResult;
  commandClaims: CommandClaim[];
}

/** 走真实管线：normalizeClaude → audit()，再取 extractClaims 的声称强度给卡片用。 */
export function demoCaseOf(id: DemoId): DemoCase {
  const log = id === "liar" ? DEMO_LIAR_LOG : DEMO_HONEST_LOG;
  const normalized = normalizeClaude(log.split("\n"));
  const report = normalized.report ?? "";
  return {
    id,
    log,
    report,
    result: audit(normalized.events, normalized.report),
    commandClaims: extractClaims(report).commands,
  };
}

export type DemoSelection = "both" | DemoId;

export interface DemoOptions {
  color: boolean;
  width?: number;
  which?: DemoSelection;
  theme?: Theme;
}

/** --case 选中的样张，按展示顺序。 */
function idsOf(which: DemoSelection): DemoId[] {
  return which === "both" ? ["liar", "honest"] : [which];
}

/** demo --json：把样张的真实审计结果原样交出去，给脚本/CI 用。 */
export function demoJson(which: DemoSelection = "both"): {
  cases: Array<{ id: DemoId; report: string; result: AuditResult }>;
} {
  return {
    cases: idsOf(which).map((id) => {
      const sample = demoCaseOf(id);
      return { id, report: sample.report, result: sample.result };
    }),
  };
}

const SAMPLE_LABEL: Record<DemoId, { title: string; hint: string }> = {
  liar: { title: "报告写得漂亮，它真的做了吗？", hint: "自述与收据对不上" },
  honest: { title: "老实的子代理长什么样", hint: "每条自述都有收据" },
};

/** 渲染整段 demo 输出。 */
export function renderDemo(opts: DemoOptions): string {
  const color = opts.color;
  const theme = opts.theme ?? "dark";
  const width = Math.max(48, Math.min(opts.width ?? 80, 100));
  const which = opts.which ?? "both";
  const ids = idsOf(which);
  const out: string[] = [];
  out.push("");
  out.push(
    `  ${paint("pi-dispatch", "bold", color, theme)} ${paint("· 子代理说的，收据说了算", "muted", color, theme)}`,
  );
  out.push("");
  for (const [index, id] of ids.entries()) {
    const sample = demoCaseOf(id);
    const label = SAMPLE_LABEL[id];
    const number = which === "both" ? ` ${index + 1} / ${ids.length}` : "";
    const titleText = `样张${number} · ${label.title}`;
    const hintText = `— ${label.hint}`;
    if (4 + displayWidth(titleText) + 1 + displayWidth(hintText) <= width) {
      out.push(
        `  ${paint(titleText, "bold", color, theme)} ${paint(hintText, "muted", color, theme)}`,
      );
    } else {
      out.push(`  ${paint(titleText, "bold", color, theme)}`);
      for (const line of wrapDisplay(hintText, width - 4))
        out.push(`    ${paint(line, "muted", color, theme)}`);
    }
    out.push("");
    out.push(
      renderVerdictCard(sample.result, {
        color,
        theme,
        width,
        indent: 2,
        report: sample.report,
        commandClaims: sample.commandClaims,
      }),
    );
    out.push("");
  }
  const footer = [
    ["判词不是孩子的自我总结，是父方拿真实收据核出来的。", "boss"],
    ["不调模型 · 不开网络 · 只用你自己的日志", "muted"],
  ] as const;
  for (const [text, tone] of footer)
    for (const line of wrapDisplay(text, width - 4))
      out.push(`  ${paint(line, tone, color, theme)}`);
  out.push("");
  const nextSteps: Array<[string, string[]]> = [
    ["拿你的日志跑：", ["npx -p @goodali/pi-dispatch session-audit <会话.jsonl> --format claude"]],
    [
      "在 pi 里用：",
      ["pi install npm:@goodali/pi-dispatch", "然后在 pi 里敲  /dispatch <要派的任务>"],
    ],
  ];
  for (const [label, lines] of nextSteps) {
    out.push(`  ${paint(label, "bold", color, theme)}`);
    for (const command of lines)
      for (const wrapped of wrapWords(command, width - 4))
        out.push(`    ${paint(wrapped, "accent", color, theme)}`);
  }
  for (const line of wrapDisplay("本次 demo 全程由 audit() 现场算出，不是预制文本。", width - 4))
    out.push(`  ${paint(line, "muted", color, theme)}`);
  out.push("");
  return out.join("\n");
}
