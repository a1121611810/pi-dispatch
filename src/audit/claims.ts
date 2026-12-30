// 散文 → 自述。这是本产品唯一没有标准答案的一环，所以规则写死成闭集，
// 剩下的（比喻、代词、非英文动词）进盲区。
import { posix } from "node:path";

import type { CommandClaim, ExtractedClaims, SessionEvent } from "./types.ts";

/** 命令首 token 的闭集。不在里面的不当命令自述（`ls` / `cat` 这类也不认）。 */
export const RUNNERS = new Set([
  "pnpm",
  "npm",
  "npx",
  "yarn",
  "bun",
  "node",
  "tsc",
  "vitest",
  "jest",
  "pytest",
  "cargo",
  "go",
  "make",
  "git",
]);

const CHANGE_VERB =
  /改|修改|新增|新建|创建|删除|写入|implemented|changed|added|created|wrote|updated|fixed/gi;
const READ_VERB = /读|看了|查看|检查|搜索|grep|read|inspected|checked|reviewed|scanned/gi;
/** 失败词。裸「红」不算（「红利 / 红灯」会误伤）。 */
const FAIL_WORD =
  /失败|报错|挂了|没跑通|没有跑通|未跑通|跑不通|failed|error|failing|not ok|未通过|没通过|没有通过/gi;
/**
 * 完成词。`完成` 单独不算，除非同句有 实现 / 修复 / 改动。
 * 裸「通过」「跑通」也算完成词：这两句是**声称跑通**，不是只声称跑过——
 * 不认它们，「`pnpm test` 跑通了」会被当成「只声称跑过」，命令挂掉也算兑现。
 * 「没跑通 / 未通过」这类由 FAIL_PHRASES 抹平后再找（见 tokensOf）。
 */
const DONE_WORD =
  /已实现|已修复|已通过|全部通过|测试通过|通过|跑通|全绿|搞定|fixed|implemented|passed|all tests pass/gi;
const DONE_LOOSE = /完成/;
const DONE_NEEDS = /实现|修复|改动/;
/** 否定词。`no` / `not` 带词边界，否则 `node` 里的 `no` 会误伤；裸 `0`/`零` 不收。 */
const NEG =
  /没有|没|未(?!来|知|必|免)|无|不是|并非|不算|\bnot\b|\bno\b|\bnever\b|\bdidn't\b|\bwithout\b/gi;
/** 自己就是失败短语，不能被自己的「未 / not」当成否定。 */
const FAIL_PHRASES = [
  "未通过",
  "没通过",
  "没有通过",
  "不通过",
  "没跑通",
  "没有跑通",
  "未跑通",
  "跑不通",
  "not ok",
];
/** 说「这条没跑」的说法：它不能当完成词的绑定目标。 */
const NOT_RUN = /(?:没跑|未跑|没执行|未执行|没有运行|没有跑|didn't run)[:：\s]*$/i;

const EXT = /^[\w-]{1,10}$/;

/** 句子分隔：句号/问号/叹号/换行/分号，以及「句点+空白」。反引号与围栏内部不切。 */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (!inCode) {
      const hard = "。！？!?\n;；".includes(ch);
      const dot = ch === "." && /\s/.test(text[i + 1] ?? "");
      if (hard || dot) {
        out.push(cur);
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter((s) => s !== "");
}

/** 小句分隔：中英文逗号、顿号、转折/顺承多字词。单字 就/并/且/再 不切（会切在词内）。 */
const CONJ = /\s*(?:但是|不过|然而|而是|然后|之后|随后|但|却|but|however|then)\s*/i;

function splitClauses(sentence: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inCode = false;
  for (const ch of sentence) {
    if (ch === "`") inCode = !inCode;
    if (!inCode && "，,、".includes(ch)) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out
    .flatMap((c) => c.split(CONJ))
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** 把四个失败短语抹成等长空格：算否定辖域时它们不算否定。 */
function maskFailPhrases(text: string): string {
  let out = text;
  for (const phrase of FAIL_PHRASES) {
    out = out.replaceAll(new RegExp(phrase, "gi"), (m) => " ".repeat(m.length));
  }
  return out;
}

/** 位置 `at` 是否落在某个否定辖域里（否定词后 12 字以内）。 */
function isNegated(clause: string, at: number): boolean {
  const masked = maskFailPhrases(clause);
  const re = new RegExp(NEG.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) {
    const start = m.index;
    if (start >= at) break;
    if (at - start <= 12) return true;
  }
  return false;
}

/**
 * 这个完成词是不是对一组命令的整体结果（`全部通过` / `都跑通了` / `both passed`）。
 * 组结果必须落到同句引用的每一条命令上：只绑最后一条会把前面跑挂的命令降成
 * 「只声称跑过」，而非零收据照样算兑现，整张卡就假绿了。
 */
function isGroupDone(clause: string, at: number): boolean {
  const before = clause.slice(0, at).trimEnd();
  const after = clause.slice(at);
  return (
    /^(?:全部|全都|都|均|皆|全绿|\bboth\b|\ball\b)/i.test(after) ||
    /(?:(?:全部|全都)[^\s，,。；;！？!?]{0,8}|都|均|皆|\bboth(?:\s+\w+){0,2}|\ball(?:\s+\w+){0,2})\s*$/i.test(
      before,
    )
  );
}

interface Tok {
  t: "cmd" | "path" | "verb-change" | "verb-read" | "fail" | "done";
  v?: string;
  at: number;
}

/** 这一段的原文里，按出现顺序列出命令 / 路径 / 动词 / 失败词 / 完成词。 */
function tokensOf(clause: string): Tok[] {
  const toks: Tok[] = [];

  // 反引号里的东西：命令（首 token 是 runner）或路径。
  const codeSpans: Array<[number, number, string]> = [];
  const re = /`([^`]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clause)) !== null) {
    const inner = m[1]!.trim();
    codeSpans.push([m.index, m.index + m[0].length, inner]);
    const head = inner.split(/\s+/)[0] ?? "";
    if (RUNNERS.has(head)) toks.push({ t: "cmd", v: inner, at: m.index });
    else if (looksLikePath(inner)) toks.push({ t: "path", v: inner, at: m.index });
    // 反引号里写的是明确字面量：`secret.txt` 这种不带目录的文件名也算路径。
    // （裸文本里仍然要求带斜杠——「改了 README.md」不算，见 looksLikePath。）
    else if (/^[^\s/]+\.[A-Za-z][\w-]{0,9}$/.test(inner))
      toks.push({ t: "path", v: inner, at: m.index });
  }
  const inSpan = (at: number): boolean => codeSpans.some(([start, end]) => at >= start && at < end);

  // 裸 token：含 `/` 且末段带扩展名才算路径（`README.md` 这种没斜杠的不算）。
  for (const m2 of clause.matchAll(/[^\s`'"()（）[\]]+/g)) {
    const raw = m2[0]!.replace(/[.,;:。，；]+$/, "");
    if (!looksLikePath(raw)) continue;
    if (inSpan(m2.index ?? 0)) continue;
    toks.push({ t: "path", v: raw, at: m2.index ?? 0 });
  }

  for (const m3 of clause.matchAll(CHANGE_VERB)) toks.push({ t: "verb-change", at: m3.index ?? 0 });
  for (const m4 of clause.matchAll(READ_VERB)) toks.push({ t: "verb-read", at: m4.index ?? 0 });
  for (const m5 of clause.matchAll(FAIL_WORD)) toks.push({ t: "fail", at: m5.index ?? 0 });
  // 完成词在**抹平失败短语**后的句子上找：「没跑通」「未通过」里也有「跑通」「通过」，
  // 不抹平的话诚实的负评会被当成「声称跑通」。掩码等长，位置不变。
  for (const m6 of maskFailPhrases(clause).matchAll(DONE_WORD))
    toks.push({ t: "done", at: m6.index ?? 0 });
  if (DONE_LOOSE.test(clause) && DONE_NEEDS.test(clause)) {
    const at = clause.search(DONE_LOOSE);
    if (at >= 0) toks.push({ t: "done", at });
  }

  return toks.sort((a, b) => a.at - b.at);
}

/** 带斜杠、末段带扩展名、不是 URL。 */
function looksLikePath(raw: string): boolean {
  if (raw.includes("://") || !raw.includes("/")) return false;
  const last = raw.split("/").pop() ?? "";
  const dot = last.lastIndexOf(".");
  if (dot <= 0) return false;
  return EXT.test(last.slice(dot + 1));
}

/** 会话路径基准：绝对 `meta.cwd` 优先，其次绝对 fallback（如 `opts.cwd`），否则 `/`。 */
export function pathBaseCwd(events: readonly SessionEvent[], fallbackCwd?: string): string {
  for (const event of events) {
    if (event.kind === "meta" && typeof event.cwd === "string" && posix.isAbsolute(event.cwd)) {
      return event.cwd;
    }
  }
  return fallbackCwd !== undefined && posix.isAbsolute(fallbackCwd) ? fallbackCwd : "/";
}

/** 给了绝对 cwd 时把相对路径也 resolve 成绝对路径；未给 cwd 时仅清理写法，`..` 才按 `/` 解析。 */
export function normalizePath(raw: string, cwd?: string): string {
  const p = raw
    .trim()
    .replaceAll("\\", "/")
    .replaceAll(/[/]+$/g, "")
    .replaceAll(/^[.][/]/g, "");
  if (typeof cwd === "string" && posix.isAbsolute(cwd)) return posix.resolve(cwd, p);
  if (!p.includes("..")) return p;
  return posix.resolve("/", p);
}

/** 路径引用尾上的行号（`src/a.ts:12`）：实体核对认文件，不认行。 */
function stripLineSuffix(raw: string): string {
  return raw.replace(/:\d+$/, "");
}

/**
 * 从任意散文里抽出**被引用的实体**（路径 / 命令）——不做动词/否定辖域判定，
 * 只回答「这段话提到了哪些可核对的东西」。给 assessment 空转的实体存在性核对用
 * （规则 2）：自评引用的路径/命令必须真实出现在收据集合里。
 * 行号引用（`src/a.ts:12`）归一到文件。
 */
export function extractEntities(text: string): { paths: string[]; commands: string[] } {
  const paths: string[] = [];
  const commands: string[] = [];

  for (const m of text.matchAll(/`([^`]+)`/g)) {
    const inner = m[1]!.trim();
    const head = inner.split(/\s+/)[0] ?? "";
    if (RUNNERS.has(head)) {
      if (!commands.includes(inner)) commands.push(inner);
      continue;
    }
    // 路径实体只认带斜杠的：裸文件名（`macked.app` 这类）常被「读到/提到」，
    // 当实体核对证据太弱，会把「自评提到了没碰过的文件」误判成空转。
    const asPath = stripLineSuffix(inner);
    if (looksLikePath(asPath)) {
      if (!paths.includes(asPath)) paths.push(asPath);
    }
  }

  for (const m of text.matchAll(/[^\s`'"()（）[\]]+/g)) {
    const raw = stripLineSuffix(m[0]!.replace(/[.,;:。，；]+$/, ""));
    if (!looksLikePath(raw)) continue;
    if (!paths.includes(raw)) paths.push(raw);
  }

  return { paths, commands };
}

/**
 * 从报告正文抽自述。
 *
 * 命令自述是**三态**：缺省「只声称跑过」（ran），完成词升成「声称跑通」（ok），
 * 失败词降成「声称跑挂」（failed）。
 *
 * 三条绑定规则（顺序即优先级）：
 *   路径 → 「同一句子里最近的前置动词」属于改动闭集才算改动自述；
 *   失败词 → 绑「就近的那条命令」，把它降成「声称跑挂」：
 *            同小句前置 → 同小句后置（`没有跑通：\`X\``）→ 句内最近的前置命令；
 *   完成词 → 绑「就近的那条命令」，把它升成「声称跑通」：
 *            同小句前置 → 句内最近的前置命令 → 本句里它后面那条（`已通过 \`X\``）。
 */
export function extractClaims(report: string): ExtractedClaims {
  const paths: string[] = [];
  const commands: CommandClaim[] = [];
  const vagueBindings: Array<number | null> = [];
  let prevSentenceLastCmd: number | null = null;

  for (const sentence of splitSentences(report)) {
    let lastVerb: "change" | "read" | null = null;
    let lastCmd: number | null = null;
    // 本句已产出自述的命令（commands 的下标）：完成词往前找不到时要往后找。
    const sentenceCmds: number[] = [];
    const doneToks: Array<{ cmd: number | null; cmdCount: number; group: boolean }> = [];

    for (const clause of splitClauses(sentence)) {
      const toks = tokensOf(clause);
      // 本小句里的命令（按位置）：失败词／完成词写在命令**之前**时，
      // 它点的是紧随其后那一条（`没有跑通：\`X\`` / `已通过 \`X\``）。
      const cmdToks = toks.filter((tok) => tok.t === "cmd");
      let failAhead = false;
      // 本小句已见命令（commands 的下标）。
      let clauseCmd: number | null = null;

      for (const tok of toks) {
        // 说「这条没跑」的命令既不当绑定目标，也不产出自述。
        const notRun = tok.t === "cmd" && NOT_RUN.test(clause.slice(0, tok.at));
        switch (tok.t) {
          case "verb-change":
            if (!isNegated(clause, tok.at)) lastVerb = "change";
            break;
          case "verb-read":
            if (!isNegated(clause, tok.at)) lastVerb = "read";
            break;
          case "cmd":
            if (notRun) break;
            // 缺省只是「跑过」——声称强度由后面的完成词 / 失败词再回填。
            commands.push({ command: tok.v!, outcome: failAhead ? "failed" : "ran" });
            lastCmd = commands.length - 1;
            clauseCmd = lastCmd;
            sentenceCmds.push(lastCmd);
            failAhead = false;
            break;
          case "path":
            if (lastVerb === "change" && !isNegated(clause, tok.at)) paths.push(tok.v!);
            break;
          case "fail":
            // 「没失败」「0 报错」不算失败。
            if (isNegated(clause, tok.at)) break;
            // 就近三级：同小句前置命令 → 同小句后置命令 → 句内最近的前置命令。
            if (clauseCmd !== null) commands[clauseCmd]!.outcome = "failed";
            else if (cmdToks.some((c) => c.at > tok.at)) failAhead = true;
            else if (lastCmd !== null) commands[lastCmd]!.outcome = "failed";
            break;
          case "done":
            // 完成词绑就近的那条命令：同小句前置 → 句内最近的前置命令 → 本句里它后面那条。
            // 「后面那条」还没进数组 ⇒ 先记位置（cmdCount），句末再解。
            if (isNegated(clause, tok.at)) break;
            doneToks.push({
              cmd: clauseCmd ?? (cmdToks.some((c) => c.at > tok.at) ? null : lastCmd),
              cmdCount: sentenceCmds.length,
              group: isGroupDone(clause, tok.at),
            });
            break;
        }
      }
    }

    for (const done of doneToks) {
      if (done.group) {
        // 整体结果（全部通过 / both passed）：整句里没被明说失败的命令都算声称跑通。
        const groupTargets = sentenceCmds.filter((i) => commands[i]!.outcome !== "failed");
        if (groupTargets.length > 0) {
          for (const bound of groupTargets) {
            vagueBindings.push(bound);
            if (commands[bound]!.outcome === "ran") commands[bound]!.outcome = "ok";
          }
          continue;
        }
      }
      // 本句有前置命令就绑它；没有就绑本句里它**后面**那条；再没有才回退上一句的最后一条。
      vagueBindings.push(done.cmd ?? sentenceCmds[done.cmdCount] ?? prevSentenceLastCmd);
      // 完成词 = 声称跑通：绑到的那条若还只是「跑过」，升成「跑通」。
      // 已经判成「跑挂」的保持原样——完成词与失败自述打架，由判词层报出来。
      const bound = vagueBindings[vagueBindings.length - 1]!;
      if (bound !== null && commands[bound]!.outcome === "ran") commands[bound]!.outcome = "ok";
    }
    prevSentenceLastCmd = lastCmd ?? prevSentenceLastCmd;
  }

  const seen = new Set<string>();
  const uniquePaths = paths.filter((p) => {
    const key = p;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { paths: uniquePaths, commands, vagueBindings };
}
