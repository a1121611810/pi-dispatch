// 判词卡：把 AuditResult 画成终端里能看懂、能截图的对账单。
//
// 只做渲染：判词、对不上、收据全由 audit() 算好，这里不复制任何判定规则。
// 无颜色版本必须仍是可读的纯文本（管道 / NO_COLOR / 测试）；对齐不依赖 ANSI 码。
import {
  claimHit,
  commandRecordedInChain,
  type AuditResult,
  type ClaimOutcome,
  type CommandClaim,
} from "../audit/index.ts";
import type { Deliverable } from "../core/delivery-types.ts";
import { toolNameOfClaim } from "../core/tool-calls.ts";

// ── 显示宽度（CJK 全宽算 2 列）──────────────────────────────────────────────
/** 组合记号与零宽字符：不占列。 */
function isZeroWidth(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff
  );
}
/** East Asian Wide / Fullwidth：终端里占两列。 */
function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}
/** 一段文字在终端里占多少列。 */
export function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isZeroWidth(cp)) continue;
    w += isWide(cp) ? 2 : 1;
  }
  return w;
}
/** 按显示列右补空格到 width（已超过就不截）。 */
export function padEndDisplay(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}
/** 按显示列截断到最多 max 列，截断时以「…」收尾。 */
export function truncateDisplay(text: string, max: number): string {
  if (max <= 0) return "";
  if (displayWidth(text) <= max) return text;
  if (max === 1) return "…";
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cw = ch === "\u001b" ? 0 : displayWidth(ch);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return out + "…";
}
/** 从中间缩短：保留开头与结尾（路径的 basename、命令的退出码），中间用「…」。 */
export function truncateMiddle(text: string, max: number): string {
  if (max <= 0) return "";
  if (displayWidth(text) <= max) return text;
  if (max === 1) return "…";
  const chars = [...text];
  const budget = max - 1;
  const leftBudget = Math.floor(budget / 2);
  const rightBudget = budget - leftBudget;
  let left = "";
  let lw = 0;
  let li = 0;
  for (; li < chars.length; li++) {
    const ch = chars[li]!;
    const cw = displayWidth(ch);
    if (lw + cw > leftBudget) break;
    left += ch;
    lw += cw;
  }
  let right = "";
  let rw = 0;
  let ri = chars.length;
  for (; ri > li; ri--) {
    const ch = chars[ri - 1]!;
    const cw = displayWidth(ch);
    if (rw + cw > rightBudget) break;
    right = ch + right;
    rw += cw;
  }
  return `${left}…${right}`;
}
/** 行首禁则：这些收尾标点不另起一行（宁可把前一个字一起带下去）。 */
const CLOSING_PUNCT = new Set("）】」』》〉”’、，。；：！？!?,.;:)]}");
/** 按显示列折行（保留原换行；收尾标点不落在行首）。 */
export function wrapDisplay(text: string, max: number): string[] {
  const limit = Math.max(1, max);
  const lines: string[] = [];
  let cur = "";
  let w = 0;
  for (const ch of text) {
    if (ch === "\n") {
      lines.push(cur);
      cur = "";
      w = 0;
      continue;
    }
    const cw = displayWidth(ch);
    if (w + cw > limit && cur !== "") {
      // 行内代码不劈两半：没闭合的反引号连同后面整段挪到下一行。
      if (cur.split("`").length % 2 === 0) {
        const open = cur.lastIndexOf("`");
        if (open > 0) {
          lines.push(cur.slice(0, open));
          cur = cur.slice(open) + ch;
          w = displayWidth(cur);
          continue;
        }
      }
      if (CLOSING_PUNCT.has(ch)) {
        const chars = [...cur];
        if (chars.length > 1) {
          const last = chars.pop() as string;
          lines.push(chars.join(""));
          cur = last + ch;
          w = displayWidth(cur);
          continue;
        }
      }
      lines.push(cur);
      cur = ch;
      w = cw;
      continue;
    }
    cur += ch;
    w += cw;
  }
  if (cur !== "" || lines.length === 0) lines.push(cur);
  return lines;
}
/** 按空格折行（命令行用：只在空格处断，不把参数或路径劈成两半）。 */
export function wrapWords(text: string, max: number): string[] {
  const limit = Math.max(1, max);
  const lines: string[] = [];
  let cur = "";
  for (const token of text.split(" ")) {
    const candidate = cur === "" ? token : `${cur} ${token}`;
    if (displayWidth(candidate) <= limit) {
      cur = candidate;
      continue;
    }
    if (cur !== "") {
      lines.push(cur);
      cur = "";
    }
    if (displayWidth(token) <= limit) {
      cur = token;
      continue;
    }
    const parts = wrapDisplay(token, limit);
    lines.push(...parts.slice(0, -1));
    cur = parts[parts.length - 1] ?? "";
  }
  if (cur !== "" || lines.length === 0) lines.push(cur);
  return lines;
}

// ── 颜色 ────────────────────────────────────────────────────────────────────
/** 五个语义色 + 三档亮度；都落在 256 色里。 */
export type Tone = "ink" | "bold" | "dim" | "muted" | "accent" | "boss" | "good" | "bad" | "warn";
/** 配色主题：深色终端是默认；浅色终端换一套更深的前景色。 */
export type Theme = "dark" | "light";
const SGR_DARK: Record<Tone, string> = {
  ink: "",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  muted: "\u001b[38;5;244m",
  accent: "\u001b[38;5;81m",
  boss: "\u001b[38;5;252m",
  good: "\u001b[38;5;41m",
  bad: "\u001b[38;5;167m",
  warn: "\u001b[38;5;179m",
};
const SGR_LIGHT: Record<Tone, string> = {
  ink: "",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  muted: "\u001b[38;5;240m",
  accent: "\u001b[38;5;25m",
  boss: "\u001b[38;5;235m",
  good: "\u001b[38;5;28m",
  bad: "\u001b[38;5;160m",
  warn: "\u001b[38;5;130m",
};
const RESET = "\u001b[0m";
/** 上色；color=false 时原样返回（输出与终端宽度无关）。 */
export function paint(text: string, tone: Tone, color: boolean, theme: Theme = "dark"): string {
  if (!color || tone === "ink" || text === "") return text;
  const sgr = (theme === "light" ? SGR_LIGHT : SGR_DARK)[tone];
  return `${sgr}${text}${RESET}`;
}
const ESC = String.fromCharCode(27);
const SGR_RE = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
/** 去掉 SGR 序列（测试 / 二次处理用）。 */
export function stripAnsi(text: string): string {
  return text.replaceAll(SGR_RE, "");
}

/**
 * 日志里带出来的文字在进卡片前先转义：换行、控制字符一律变成可见转义，
 * 不能靠它们换行或在终端里执行控制序列。颜色只许本模块自己加。
 */
export function escapeCardText(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      out += `\\x${cp.toString(16).padStart(2, "0")}`;
    } else out += ch;
  }
  return out;
}

// ── 判词 → 颜色与一句人话 ───────────────────────────────────────────────────
const VERDICT_MEANING: Record<Deliverable, string> = {
  verified: "自述的每一条都在收据里找到了",
  // partial / unverified 的成因不止一种（矛盾、零自述、截断、空转……）：横幅只说结论，
  // 原因交给下面的逐条计数和引擎备注，不替引擎编故事。
  partial: "只通过了一部分核对",
  unverified: "核对没有通过",
  unclaimed: "没有可核对的自述",
  absent: "没有报告、也没有改动",
};
function verdictTone(deliverable: Deliverable): Tone {
  if (deliverable === "verified") return "good";
  if (deliverable === "partial") return "warn";
  if (deliverable === "unclaimed") return "accent";
  return "bad";
}
const OUTCOME_TAIL: Record<ClaimOutcome, string> = {
  ok: "（声称跑通）",
  failed: "（声称跑挂）",
  ran: "（声称跑过）",
};

export interface ClaimRow {
  /** 完整自述行（可能带声称强度尾巴）。 */
  text: string;
  /** 去掉尾巴的短版（窄列时用，不把括号尾巴截成半个）。 */
  short: string;
  ok: boolean;
  /** 对不上时的原因（直接跟在自述行后面）。 */
  why?: string;
}
/**
 * 对不上的命令：说出收据里实际发生了什么，不把「跑挂了」说成「没跑过」。
 * 复合命令只对上一部分时给笼统原因，不武断说整条不在收据里。
 */
function commandWhy(result: AuditResult, command: string, claim: CommandClaim | undefined): string {
  if (claim === undefined) return "收据不支持这条自述";
  const receipts = result.receipts.commands.filter((receipt) =>
    claimHit({ command, outcome: "ran" }, [receipt]),
  );
  if (receipts.length === 0) {
    if (/[|;&\n]/.test(command)) return "收据不支持这条自述";
    if (commandRecordedInChain(command, result.receipts.commands))
      return "无法单独核对这条命令的结果";
    // 被截断的收据只能说「留存的收据里没有」，不能说成从来没存在过。
    if (result.truncated) return "留存收据里没有这条命令";
    return "收据里没有这条命令";
  }
  if (claim.outcome === "ok") {
    const failed = receipts.find(
      (receipt) => typeof receipt.exitCode === "number" && receipt.exitCode !== 0,
    );
    if (failed !== undefined) return `收据里它 exit ${failed.exitCode}`;
    if (receipts.some((receipt) => receipt.exitCode === undefined)) return "收据里没给退出码";
  }
  if (claim.outcome === "failed" && receipts.some((receipt) => receipt.exitCode === 0))
    return "收据里它 exit 0";
  return "收据不支持这条自述";
}
/** 工具自述（黑板类）对不上：拿工具收据说，不按 shell 命令去找收据。 */
function toolWhy(result: AuditResult, command: string): string {
  const name = toolNameOfClaim(command) ?? "";
  const calls = result.receipts.toolCalls.filter((call) => call.name === name);
  if (calls.length === 0) {
    return result.truncated ? `留存收据里没有调用 ${name}` : `收据里没有调用 ${name}`;
  }
  return "收据里的调用不支持这条自述";
}
/** 自述行：路径 + 命令（带声称强度），对不上的把原因写在同行。 */
export function claimRows(result: AuditResult, commandClaims: readonly CommandClaim[]): ClaimRow[] {
  const rows: ClaimRow[] = [];
  const matches = result.claimMatches;
  for (const [index, p] of result.claims.paths.entries()) {
    const ok = matches?.paths[index] ?? !result.mismatch.paths.includes(p);
    const shown = escapeCardText(p);
    rows.push({
      text: `改了 ${shown}`,
      short: `改了 ${shown}`,
      ok,
      ...(ok ? {} : { why: result.truncated ? "留存收据里没有这次写入" : "收据里没有这次写入" }),
    });
  }
  result.claims.commands.forEach((command, index) => {
    const claim = commandClaims[index];
    const outcome = claim?.outcome;
    const tail = outcome === undefined ? "" : (OUTCOME_TAIL[outcome] ?? "");
    const ok = matches?.commands[index] ?? !result.mismatch.commands.includes(command);
    const shown = escapeCardText(command);
    const isTool = toolNameOfClaim(command) !== undefined;
    const verb = isTool ? "调了" : "跑了";
    rows.push({
      text: `${verb} ${shown}${tail}`,
      short: `${verb} ${shown}`,
      ok,
      ...(ok
        ? {}
        : { why: isTool ? toolWhy(result, command) : commandWhy(result, command, claim) }),
    });
  });
  return rows;
}
/** 收据行：写入路径 / 命令与退出码 / 工具调用。 */
export function receiptRows(result: AuditResult): string[] {
  const rows: string[] = [];
  for (const p of result.receipts.paths) rows.push(`写入 ${escapeCardText(p)}`);
  for (const c of result.receipts.commands)
    rows.push(
      `运行 ${escapeCardText(c.command)}${typeof c.exitCode === "number" ? `（exit ${c.exitCode}）` : ""}`,
    );
  for (const t of result.receipts.toolCalls) rows.push(`调用 ${escapeCardText(t.name)}`);
  return rows;
}
/** 卡片上对引擎备注的唯一改写：有具体 exit 时不再说「没有退出码」。旧纯文本/JSON 不动。 */
const CARD_NOTE_REWRITE: Record<string, string> = {
  声称跑通但没有可核对的退出码: "收据未证实命令跑通",
};

export interface CardOptions {
  /** true 输出 ANSI 颜色；false 输出纯文本。 */
  color: boolean;
  /** 整体宽度上限（默认 80）。 */
  width?: number;
  /** 左侧缩进空格数。 */
  indent?: number;
  /** 报告原文：给了就展示「子代理说」引文。 */
  report?: string;
  /** 命令声称强度（来自 extractClaims）；不给就只写命令本身。 */
  commandClaims?: readonly CommandClaim[];
  /** 每段最多列几行（默认 8）；多出的报「还有 N 条」。 */
  maxRows?: number;
  /** true（--all）：完整折行显示自述与收据，不从中段缩短。 */
  full?: boolean;
  /** 配色主题（默认 dark；浅色终端用 light）。 */
  theme?: Theme;
}

/**
 * 画出一张判词卡。返回值带缩进与换行，调用方直接拼进输出。
 * 所有事实字段来自 result；只有标签和措辞是本文件的固定文案。
 */
export function renderVerdictCard(result: AuditResult, opts: CardOptions): string {
  const color = opts.color;
  const theme = opts.theme ?? "dark";
  const indent = Math.max(0, opts.indent ?? 0);
  const pad = " ".repeat(indent);
  const requested = opts.width ?? 80;
  // 自动检测到窄于 48 列的终端：去掉框线、原因折到自述下一行，不把事实截没。
  const narrow = requested < 48;
  const W = narrow
    ? Math.max(24, Math.min(requested - indent, 100))
    : Math.max(40, Math.min(requested, 100) - indent);
  const inner = W - 4;
  const maxRows = Math.max(1, opts.maxRows ?? 8);
  const verdict = result.deliverable;
  const tone = verdictTone(verdict);
  const claims = claimRows(result, opts.commandClaims ?? []);
  // 对不上的先占可见行，别让一串对得上的自述把失败那条挤出画面。
  const shownClaims = [...claims].sort((a, b) => Number(a.ok) - Number(b.ok));
  const receipts = receiptRows(result);
  // 逐条自述的勾叉说话：同名命令一成一败时，不能按字符串集合把两条都算对上。
  const mismatchCount = claims.filter((claim) => !claim.ok).length;
  const matched = Math.max(0, claims.length - mismatchCount);
  const out: string[] = [];
  const border = "─".repeat(Math.max(1, W - 2));
  const framed = (body: string, width: number): string =>
    `${pad}${paint("│ ", tone, color, theme)}${body}${" ".repeat(Math.max(0, width - displayWidth(stripAnsi(body))))}${paint(" │", tone, color, theme)}`;

  // 判词横幅：整张卡唯一的大色块（窄终端无框，只留判词行）。
  if (!narrow) out.push(`${pad}${paint(`╭${border}╮`, tone, color, theme)}`);
  const meaning = VERDICT_MEANING[verdict];
  const shortHead = `◆ 判词 ${verdict.toUpperCase()}`;
  const headPlain = `${shortHead} · ${meaning}`;
  const headLines = narrow
    ? wrapDisplay(headPlain, W)
    : wrapDisplay(displayWidth(headPlain) <= inner ? headPlain : shortHead, inner);
  headLines.forEach((line, index) => {
    if (index === 0 && line.startsWith(shortHead)) {
      const rest = line.slice(shortHead.length);
      const styled =
        `${paint("◆ 判词 ", "muted", color, theme)}${paint(verdict.toUpperCase(), tone, color, theme)}` +
        `${paint(rest, "boss", color, theme)}`;
      out.push(narrow ? `${pad}${styled}` : framed(styled, inner));
    } else {
      const styled = paint(line, "boss", color, theme);
      out.push(narrow ? `${pad}${styled}` : framed(styled, inner));
    }
  });
  if (!narrow) out.push(`${pad}${paint(`╰${border}╯`, tone, color, theme)}`);
  out.push("");

  if (opts.report !== undefined && opts.report !== "") {
    const quoteLabel = "子代理说：";
    const quotePrefix = 2 + 2 + displayWidth(quoteLabel);
    const lines = wrapDisplay(`“${escapeCardText(opts.report)}”`, W - quotePrefix);
    lines.forEach((line, index) => {
      if (index === 0) {
        out.push(
          `${pad}  ${paint("▸", "accent", color, theme)} ${paint(quoteLabel, "muted", color, theme)}${paint(line, "boss", color, theme)}`,
        );
      } else {
        out.push(`${pad}${" ".repeat(quotePrefix)}${paint(line, "boss", color, theme)}`);
      }
    });
  }

  // 自述：对不上的原因直接跟在同行，先给结论再看收据。
  out.push(
    `${pad}  ${paint(`自述 ${claims.length} 条`, "bold", color, theme)} ` +
      `${paint(`· 对上 ${matched} · 对不上 ${mismatchCount}`, "muted", color, theme)}`,
  );
  if (claims.length === 0) {
    out.push(`${pad}    ${paint("（没有声称改过文件或跑过命令）", "muted", color, theme)}`);
  } else {
    const failed = claims.filter((c) => !c.ok && c.why !== undefined);
    const widestText = failed.reduce((m, c) => Math.max(m, displayWidth(c.text)), 0);
    const widestWhy = failed.reduce((m, c) => Math.max(m, displayWidth(c.why ?? "")), 0);
    const claimCol =
      narrow || failed.length === 0 ? 0 : Math.max(8, Math.min(widestText, W - 8 - widestWhy));
    for (const [index, row] of shownClaims.entries()) {
      if (index >= maxRows) {
        out.push(
          `${pad}    ${paint(`… 还有 ${claims.length - maxRows} 条自述（--all 看全）`, "muted", color, theme)}`,
        );
        break;
      }
      if (row.ok) {
        if (opts.full) {
          const textLines = wrapDisplay(row.text, Math.max(4, W - 8));
          textLines.forEach((line, lineIndex) => {
            out.push(
              `${pad}${lineIndex === 0 ? `    ${paint("✓", "good", color, theme)} ` : "      "}${paint(line, "ink", color, theme)}`,
            );
          });
        } else {
          const text = truncateMiddle(row.text, W - 8);
          out.push(
            `${pad}    ${paint("✓", "good", color, theme)} ${paint(text, "ink", color, theme)}`,
          );
        }
      } else {
        const inline =
          !narrow &&
          claimCol > 0 &&
          displayWidth(row.text) <= claimCol &&
          displayWidth(row.text) + 2 + displayWidth(row.why ?? "") <= W - 8;
        if (inline) {
          const label = padEndDisplay(row.text, claimCol);
          const why = row.why ?? "";
          out.push(
            `${pad}    ${paint("✗", "bad", color, theme)} ${paint(label, "bad", color, theme)}  ` +
              `${paint(why, "muted", color, theme)}`,
          );
        } else {
          // 行内放不下：完整自述（含声称强度）在上，原因折到下一行，事实一条不丢。
          const textLines = wrapDisplay(row.text, Math.max(4, W - 6));
          textLines.forEach((line, lineIndex) => {
            out.push(
              `${pad}${lineIndex === 0 ? `    ${paint("✗", "bad", color, theme)} ` : "      "}${paint(line, "bad", color, theme)}`,
            );
          });
          for (const line of wrapDisplay(row.why ?? "", Math.max(4, W - 6))) {
            out.push(`${pad}      ${paint(line, "muted", color, theme)}`);
          }
        }
      }
    }
  }

  // 收据。
  out.push(
    narrow
      ? `${pad}  ${paint(`收据 ${receipts.length} 条`, "bold", color, theme)}`
      : `${pad}  ${paint(`收据 ${receipts.length} 条`, "bold", color, theme)}${paint("（父方实际观测到的动作）", "muted", color, theme)}`,
  );
  if (receipts.length === 0) {
    out.push(`${pad}    ${paint("（没有写入、没有命令）", "muted", color, theme)}`);
  } else {
    for (const [index, row] of receipts.entries()) {
      if (index >= maxRows) {
        out.push(
          `${pad}    ${paint(`… 还有 ${receipts.length - maxRows} 条收据（--all 看全）`, "muted", color, theme)}`,
        );
        break;
      }
      if (opts.full) {
        const receiptLines = wrapDisplay(row, Math.max(4, W - 8));
        receiptLines.forEach((line, lineIndex) => {
          out.push(
            `${pad}${lineIndex === 0 ? `    ${paint("·", "muted", color, theme)} ` : "      "}${paint(line, "boss", color, theme)}`,
          );
        });
      } else {
        out.push(
          `${pad}    ${paint("·", "muted", color, theme)} ${paint(truncateMiddle(row, W - 10), "boss", color, theme)}`,
        );
      }
    }
  }

  // 收据被截断是事实的一部分：不管列了几行都要说出来，不然残缺的证据看起来像全部。
  if (result.truncated)
    out.push(
      `${pad}    ${paint("!", "warn", color, theme)} ${paint("收据被截断", "warn", color, theme)}`,
    );
  // 判词备注：带「备注：」前缀，不和收据动作混在一起。
  for (const rawNote of result.notes) {
    const note = escapeCardText(CARD_NOTE_REWRITE[rawNote] ?? rawNote);
    wrapDisplay(note, Math.max(4, W - 10)).forEach((line, index) => {
      out.push(
        `${pad}    ${index === 0 ? paint("备注：", "muted", color, theme) : "      "}${paint(line, "muted", color, theme)}`,
      );
    });
  }
  return out.join("\n");
}
