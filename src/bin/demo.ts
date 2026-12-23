// `pi-dispatch demo`：装完零配置就能看到的一刻。
//
// 两份 Claude Code 形状的会话日志嵌在代码里；判词由真正的 normalizer + audit()
// 现场算——不写死 verdict，不改判定规则。没有网络、没有模型调用、不读用户文件。
import { audit, extractClaims, normalizeClaude } from "../audit/index.ts";
import type { AuditResult, CommandClaim } from "../audit/index.ts";
import type { Deliverable } from "../core/delivery-types.ts";
import {
  claimRows,
  displayWidth,
  paint,
  receiptRows,
  renderVerdictCard,
  wrapDisplay,
  type ClaimRow,
  type Theme,
  type Tone,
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
  return which === "both" ? ["honest", "liar"] : [which];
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

/** 一条 shell 命令：只在空格处折行，每个刻意的换行都补 `\`，粘回 shell 仍是一条命令。 */
function commandLines(command: string, max: number): string[] {
  const out: string[] = [];
  let first = true;
  let cur = "";
  const budget = (): number => max - (first ? 0 : 2) - 2;
  for (const token of command.split(" ")) {
    const candidate = cur === "" ? token : `${cur} ${token}`;
    if (displayWidth(candidate) <= budget()) {
      cur = candidate;
      continue;
    }
    if (cur !== "") {
      out.push(`${first ? "" : "  "}${cur} \\`);
      first = false;
      cur = "";
    }
    // 参数再长也不劈开：放不下的那个词交给终端软折行，粘回 shell 仍是一个参数。
    cur = token;
  }
  if (cur !== "") out.push(`${first ? "" : "  "}${cur}`);
  return out;
}

/** 中文散句折行：ASCII 词（audit()、路径、命令）不劈开。 */
function wrapProse(text: string, max: number): string[] {
  if (displayWidth(text) <= max) return [text];
  const tokens = text.match(/[A-Za-z0-9_./:@+\\-]+|\s+|./gu) ?? [text];
  const out: string[] = [];
  let cur = "";
  for (const token of tokens) {
    if (displayWidth(cur + token) <= max) {
      cur += token;
      continue;
    }
    if (cur !== "") {
      out.push(cur.trimEnd());
      cur = "";
    }
    if (token.trim() === "") continue;
    if (displayWidth(token) <= max) {
      cur = token;
      continue;
    }
    const parts = wrapDisplay(token, max);
    out.push(...parts.slice(0, -1));
    cur = parts[parts.length - 1] ?? "";
  }
  if (cur !== "") out.push(cur.trimEnd());
  return out.length > 0 ? out : [text];
}

/** 引文优先在中文标点后折行，别把「全部通过」劈成两半；单段本身太长再退回首字符折行。 */
function wrapQuote(text: string, max: number): string[] {
  if (displayWidth(text) <= max) return [text];
  const parts = text.split(/(?<=[，。；：])/u).filter((part) => part !== "");
  const lines: string[] = [];
  let cur = "";
  for (const part of parts) {
    const candidate = `${cur}${part}`;
    if (displayWidth(candidate) <= max) {
      cur = candidate;
      continue;
    }
    if (cur !== "") {
      lines.push(cur);
      cur = "";
    }
    if (displayWidth(part) <= max) {
      cur = part;
      continue;
    }
    const wrapped = wrapDisplay(part, max);
    lines.push(...wrapped.slice(0, -1));
    cur = wrapped[wrapped.length - 1] ?? "";
  }
  if (cur !== "") lines.push(cur);
  return lines.length > 0 ? lines : [text];
}

function pushWrapped(
  out: string[],
  text: string,
  width: number,
  indent: number,
  color: boolean,
  theme: Theme,
  tone: Tone = "muted",
): void {
  for (const line of wrapProse(text, Math.max(4, width - indent)))
    out.push(`${" ".repeat(indent)}${paint(line, tone, color, theme)}`);
}

function pushStamp(
  out: string[],
  symbol: string,
  verdictWord: string,
  tone: Tone,
  rest: string,
  width: number,
  color: boolean,
  theme: Theme,
): void {
  const badge = `${symbol} 判词 ${verdictWord}`;
  const plain = `${badge} · ${rest}`;
  if (displayWidth(plain) <= width - 2) {
    out.push(`  ${paint(badge, tone, color, theme)} ${paint(`· ${rest}`, "ink", color, theme)}`);
    return;
  }
  out.push(`  ${paint(badge, tone, color, theme)}`);
  pushWrapped(out, `· ${rest}`, width, 4, color, theme, "ink");
}

export interface StampView {
  symbol: string;
  verdictWord: string;
  tone: Tone;
  rest: string;
}

const STAMP_SYMBOL: Record<Deliverable, string> = {
  verified: "✓",
  partial: "!",
  unverified: "✗",
  unclaimed: "·",
  absent: "·",
};
const STAMP_TONE: Record<Deliverable, Tone> = {
  verified: "good",
  partial: "warn",
  unverified: "bad",
  unclaimed: "accent",
  absent: "bad",
};

/** 一屏对比里的判词章：字、符号、颜色都来自 deliverable，计数来自真实逐条核对。 */
export function comparisonStamp(
  label: string,
  deliverable: Deliverable,
  rows: readonly ClaimRow[],
): StampView {
  const matched = rows.filter((row) => row.ok).length;
  return {
    symbol: STAMP_SYMBOL[deliverable],
    verdictWord: deliverable.toUpperCase(),
    tone: STAMP_TONE[deliverable],
    rest: `${label}：${matched}/${rows.length} 条自述对上`,
  };
}

/** 默认 `both`：一屏对比——老实一句带过，谎报的引文、两条对不上、实际收据都在画面里。 */
function renderComparison(out: string[], width: number, color: boolean, theme: Theme): void {
  const honest = demoCaseOf("honest");
  const liar = demoCaseOf("liar");
  const honestRows = claimRows(honest.result, honest.commandClaims);
  const liarRows = claimRows(liar.result, liar.commandClaims);
  const badRows = liarRows.filter((row) => !row.ok);
  pushWrapped(out, "两份内置样例，audit() 当场算：", width, 2, color, theme);
  const honestStamp = comparisonStamp("老实样例", honest.result.deliverable, honestRows);
  pushStamp(
    out,
    honestStamp.symbol,
    honestStamp.verdictWord,
    honestStamp.tone,
    honestStamp.rest,
    width,
    color,
    theme,
  );
  const liarStamp = comparisonStamp("谎报样例", liar.result.deliverable, liarRows);
  pushStamp(
    out,
    liarStamp.symbol,
    liarStamp.verdictWord,
    liarStamp.tone,
    liarStamp.rest,
    width,
    color,
    theme,
  );
  const quote = `“${liar.report}”`;
  const quotePrefix = "    它说：";
  const quoteWidth = displayWidth(quotePrefix);
  wrapQuote(quote, Math.max(4, width - quoteWidth)).forEach((line, index) => {
    out.push(
      index === 0
        ? `${quotePrefix}${paint(line, "boss", color, theme)}`
        : `${" ".repeat(quoteWidth)}${paint(line, "boss", color, theme)}`,
    );
  });
  for (const row of badRows) {
    const why = row.why ?? "";
    const inline = 6 + displayWidth(row.text) + 2 + displayWidth(why) <= width;
    if (inline) {
      out.push(
        `    ${paint("✗", "bad", color, theme)} ${paint(row.text, "bad", color, theme)}  ${paint(why, "muted", color, theme)}`,
      );
    } else {
      wrapDisplay(row.text, Math.max(4, width - 6)).forEach((line, index) => {
        out.push(
          `${index === 0 ? `    ${paint("✗", "bad", color, theme)} ` : "      "}${paint(line, "bad", color, theme)}`,
        );
      });
      for (const line of wrapDisplay(why, Math.max(4, width - 6)))
        out.push(`      ${paint(line, "muted", color, theme)}`);
    }
  }
  const receipts = receiptRows(liar.result);
  const recLabel = width < 44 ? "收据：" : "实际收据：";
  const recPrefix = 4 + displayWidth(recLabel);
  const recJoined = receipts.join(" · ");
  if (recPrefix + displayWidth(recJoined) <= width) {
    out.push(
      `    ${paint(recLabel, "muted", color, theme)}${paint(recJoined, "boss", color, theme)}`,
    );
  } else {
    receipts.forEach((row, index) => {
      if (index === 0) {
        wrapDisplay(row, Math.max(4, width - recPrefix)).forEach((line, lineIndex) => {
          out.push(
            lineIndex === 0
              ? `    ${paint(recLabel, "muted", color, theme)}${paint(line, "boss", color, theme)}`
              : `${" ".repeat(recPrefix)}${paint(line, "boss", color, theme)}`,
          );
        });
      } else {
        for (const line of wrapDisplay(row, Math.max(4, width - recPrefix)))
          out.push(`${" ".repeat(recPrefix)}${paint(line, "boss", color, theme)}`);
      }
    });
  }
}

function renderFullCase(
  out: string[],
  id: DemoId,
  width: number,
  color: boolean,
  theme: Theme,
): void {
  const sample = demoCaseOf(id);
  const label = SAMPLE_LABEL[id];
  const titleText = `样张 · ${label.title}`;
  const hintText = `— ${label.hint}`;
  if (4 + displayWidth(titleText) + 1 + displayWidth(hintText) <= width) {
    out.push(
      `  ${paint(titleText, "bold", color, theme)} ${paint(hintText, "muted", color, theme)}`,
    );
  } else {
    for (const line of wrapDisplay(titleText, width - 2))
      out.push(`  ${paint(line, "bold", color, theme)}`);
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

function renderFooter(out: string[], width: number, color: boolean, theme: Theme): void {
  out.push("");
  pushWrapped(out, "内置样例，不读你的日志；判词由 audit() 算出。", width, 2, color, theme);
  if (width < 48) {
    // 36×24 终端里输出一长就会被 shell 提示符顶掉两份判词：只留一句下一步。
    pushWrapped(out, "查日志和安装：见 README。", width, 2, color, theme);
    for (const line of commandLines("pi install npm:@goodali/pi-dispatch", width - 2))
      out.push(`  ${paint(line, "accent", color, theme)}`);
    return;
  }
  const full = "npx @goodali/pi-dispatch demo --case liar";
  const fullLabel = "看完整判词卡：";
  if (2 + displayWidth(fullLabel) + displayWidth(full) <= width) {
    out.push(`  ${paint(fullLabel, "bold", color, theme)}${paint(full, "accent", color, theme)}`);
  } else {
    out.push(`  ${paint(fullLabel, "bold", color, theme)}`);
    for (const line of commandLines(full, width - 4))
      out.push(`    ${paint(line, "accent", color, theme)}`);
  }
  pushWrapped(out, "查你的 Claude Code 日志：", width, 2, color, theme, "bold");
  pushWrapped(out, "把 ./session.jsonl 换成你的文件：", width, 2, color, theme);
  for (const line of commandLines(
    "npx -p @goodali/pi-dispatch session-audit ./session.jsonl --format claude",
    width - 4,
  ))
    out.push(`    ${paint(line, "accent", color, theme)}`);
  const install = "pi install npm:@goodali/pi-dispatch";
  const piPrefix = "在 pi 里：";
  const inlinePi = 2 + displayWidth(piPrefix) + displayWidth(install) <= width;
  if (inlinePi) {
    out.push(`  ${paint(piPrefix, "bold", color, theme)}${paint(install, "accent", color, theme)}`);
  } else {
    out.push(`  ${paint(piPrefix, "bold", color, theme)}`);
    for (const line of commandLines(install, width - 4))
      out.push(`    ${paint(line, "accent", color, theme)}`);
  }
  const dispatch = "然后敲 /dispatch <任务>";
  if (inlinePi) {
    const piCont = 2 + displayWidth(piPrefix);
    out.push(`${" ".repeat(piCont)}${paint(dispatch, "accent", color, theme)}`);
  } else {
    pushWrapped(out, dispatch, width, 4, color, theme, "accent");
  }
}

/** 渲染整段 demo 输出。 */
export function renderDemo(opts: DemoOptions): string {
  const color = opts.color;
  const theme = opts.theme ?? "dark";
  const width = Math.max(28, Math.min(opts.width ?? 80, 100));
  const which = opts.which ?? "both";
  const out: string[] = [];
  const tagline = " · 子代理说的，收据说了算";
  if (2 + displayWidth("pi-dispatch") + displayWidth(tagline) <= width) {
    out.push(
      `  ${paint("pi-dispatch", "bold", color, theme)} ${paint(tagline.trimStart(), "muted", color, theme)}`,
    );
  } else {
    out.push(
      `  ${paint("pi-dispatch", "bold", color, theme)} ${paint("· 收据说了算", "muted", color, theme)}`,
    );
  }
  out.push("");
  if (which === "both") {
    renderComparison(out, width, color, theme);
  } else {
    renderFullCase(out, which, width, color, theme);
  }
  renderFooter(out, width, color, theme);
  return out.join("\n");
}
