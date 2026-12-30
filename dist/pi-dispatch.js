#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
// src/core/match.ts
/**
* 交付核对：自述的路径和收据里的路径是不是同一个文件。
* 给了绝对 cwd 时两边都按 cwd resolve 后精确相等（离线审计恒走此分支）；
* 未给 cwd 的两参旧调用保留分隔符对齐后缀口径，供在线兼容调用方使用。
*/
function pathMatches(claim, path, cwd) {
	if (typeof cwd === "string" && posix.isAbsolute(cwd)) {
		const clean = (value) => value.trim().replaceAll("\\", "/");
		return posix.resolve(cwd, clean(claim)) === posix.resolve(cwd, clean(path));
	}
	return claim === path || path.endsWith(`/${claim}`) || claim.endsWith(`/${path}`);
}
/**
* 扫一遍命令串，切成段并标出每段「整条成功时能否推出它成功」。引号和反斜杠按 shell 的意思处理：
* 引号内的分隔符不切、`\"` 不是闭合引号（否则 `echo "x\" && pnpm test"` 会被切出
* 一段干净的 pnpm test）。`&` 紧邻 `>` 是重定向（2>&1 / &>log），不算控制符。
*
* 信任按 shell 的优先级建树后**自顶向下**传播——`|` 最高，`&&`/`||` 同级左结合，
* `;`/`&`/未加引号换行最低：
*   And(l,r)           ⇒ 两边都可推（`a && b` 成功 ⇒ a、b 都成功）
*   Or(l,r)            ⇒ 两边都不可推（`a || b` 成功只说明「至少一边」，另一条可能根本没跑）
*   Seq(l,r)/Pipe(l,r) ⇒ 只有右边可推；左边的成败被整条退出码掩掉
* 父节点不可推时，整棵子树一律不可推。观测侧不按换行切——heredoc 正文留在 cat 段里，
* 段首对不上声称命令。
*/
function scanCommand(command, splitNewlines) {
	const stages = [];
	const raws = [];
	const seps = [];
	let quote = null;
	const hasHeredoc = command.includes("<<");
	let current = "";
	let stageStart = 0;
	const takeTokens = () => {
		const tokens = current.trim().replaceAll(/\s+/g, " ").split(" ").filter(Boolean);
		while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
		current = "";
		return tokens;
	};
	const closeStage = (end) => {
		const tokens = takeTokens();
		if (tokens.length > 0) {
			stages.push(tokens);
			raws.push(command.slice(stageStart, end));
		}
		stageStart = end;
	};
	const pushSep = (sep, at) => {
		closeStage(at);
		if (stages.length > 0 && seps.length === stages.length - 1) seps.push(sep);
		stageStart = at + 1;
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote !== null) {
			current += ch;
			if (ch === "\\" && i + 1 < command.length) {
				current += command[++i];
				continue;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			current += ch + command[++i];
			continue;
		}
		if (ch === "\"" || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		const next = command[i + 1];
		if (ch === "\n" || ch === "\r") {
			if (splitNewlines || !hasHeredoc) pushSep("seq", i);
			else current += " ";
			continue;
		}
		if (ch === "&" && next === "&") {
			pushSep("and", i);
			stageStart = i + 2;
			i++;
			continue;
		}
		if (ch === "&") {
			if (command[i - 1] === ">" || next === ">") {
				current += ch;
				continue;
			}
			pushSep("seq", i);
			continue;
		}
		if (ch === "|" && next === "|") {
			pushSep("or", i);
			stageStart = i + 2;
			i++;
			continue;
		}
		if (ch === "|") {
			pushSep("pipe", i);
			continue;
		}
		if (ch === ";") {
			pushSep("seq", i);
			continue;
		}
		current += ch;
	}
	closeStage(command.length);
	while (seps.length > 0 && seps.length >= stages.length) seps.pop();
	if (stages.length === 0) return [];
	const PREC = {
		pipe: 3,
		and: 2,
		or: 2,
		seq: 1
	};
	let cursor = 0;
	const parseExpr = (minPrec) => {
		let left = { leaf: cursor };
		while (cursor < seps.length) {
			const op = seps[cursor];
			if (PREC[op] < minPrec) break;
			cursor++;
			left = {
				op,
				l: left,
				r: parseExpr(PREC[op] + 1)
			};
		}
		return left;
	};
	const tree = parseExpr(1);
	const known = stages.map(() => false);
	const failed = stages.map(() => false);
	const markAll = (node, value) => {
		if ("leaf" in node) known[node.leaf] = value;
		else {
			markAll(node.l, value);
			markAll(node.r, value);
		}
	};
	const failAll = (node, value) => {
		if ("leaf" in node) failed[node.leaf] = value;
		else {
			failAll(node.l, value);
			failAll(node.r, value);
		}
	};
	const markFail = (node, trusted) => {
		if (!trusted) {
			failAll(node, false);
			return;
		}
		if ("leaf" in node) {
			failed[node.leaf] = true;
			return;
		}
		if (node.op === "and") {
			failAll(node.l, false);
			failAll(node.r, false);
			return;
		}
		if (node.op === "or") {
			failAll(node.l, true);
			failAll(node.r, true);
			return;
		}
		if (node.op === "pipe") {
			failAll(node.l, false);
			failAll(node.r, false);
			return;
		}
		failAll(node.l, false);
		markFail(node.r, true);
	};
	const mark = (node, trusted) => {
		if (!trusted) {
			markAll(node, false);
			return;
		}
		if ("leaf" in node) {
			known[node.leaf] = true;
			return;
		}
		if (node.op === "and") {
			mark(node.l, true);
			mark(node.r, true);
			return;
		}
		if (node.op === "or") {
			markAll(node.l, false);
			markAll(node.r, false);
			return;
		}
		mark(node.l, false);
		mark(node.r, true);
	};
	mark(tree, true);
	markFail(tree, true);
	if (/pipefail/.test(command)) failAll(tree, false);
	return stages.map((tokens, index) => ({
		tokens,
		known: known[index] === true,
		failed: failed[index] === true,
		raw: raws[index]
	}));
}
/**
* 这条命令的成败有没有被掩码（`;` `|` `||` 后台 `&` 未加引号的换行）。
* 直接复用扫描器的结论——两处各写一遍扫描器是上一轮漂移的根因。
*/
function hasMaskingSeparator(command) {
	return scanCommand(command, false).some((seg) => !seg.known);
}
/**
* 两个 token 是否同一个。观测侧可能被截断（带 …），那时按前缀认；
* **自述侧只有自己也被截断**（超过报告上限、由 normalizeReport 打的 …）才当通配——
* 否则 `verified:[{command:"…"}]` 能命中任意一条观测，一条 ls 就换到「已核对」。
*/
function tokensEquivalent(claimTok, obsTok, claimTruncated) {
	if (claimTok === obsTok) return true;
	if (obsTok.endsWith("…")) return claimTok.startsWith(obsTok.slice(0, -1));
	if (claimTruncated && claimTok.endsWith("…")) return obsTok.startsWith(claimTok.slice(0, -1));
	return false;
}
/**
* 自述的一段 vs 观测的一段。
* 自述 token 要按序出现，中间只许夹旗标**及其值**（值被吃掉，不能反手当自述 token，
* 否则 `npm --prefix test install` 能满足声称的 `npm test`）。
* 观测比自述多出来的尾巴（--coverage 之类）放行。
*/
function segmentsMatch(claim, observed, claimTruncated) {
	if (claim.length === 0) return false;
	let j = 0;
	let afterFlag = false;
	for (let i = 0; i < observed.length && j < claim.length; i++) {
		const token = observed[i];
		if (afterFlag) {
			afterFlag = false;
			continue;
		}
		if (tokensEquivalent(claim[j], token, claimTruncated)) {
			j++;
			continue;
		}
		if (token.startsWith("-")) {
			afterFlag = true;
			continue;
		}
		return false;
	}
	return j === claim.length;
}
/** 只认「像文件」的重定向目标：带目录，或带字母扩展名（`out.txt`）。 */
function looksLikeWrittenFile(target) {
	if (target.includes("/")) return true;
	return /^[^\s/]+\.[A-Za-z][\w-]{0,9}$/.test(target);
}
/**
* 重定向目标 + 它所在的那一段能不能算数（整串退 0 时这段的成功可推）。
*
* Owner 的口径（第六阶段）：重定向算写盘证据，但须**整串退 0 且该段可归因**。
* 这里只回答后一半——目标落在哪一段、那一段在整串成功时是否可推；调用方各自
* 先确认整串成功（在线 outcome === "ok" 且无掩码、离线 exitCode === 0），
* 再用 `known` 过滤。`printf x > f || true` 整串退 0 但两边都不可推，`cmd ; echo`
* 里的 `cmd` 被分号掩掉——都不产写盘收据，堵住「整串成功洗白未跑/失败段」的通道。
*
* 解析只用一份：目标从原命令逐个抓（带绝对偏移），段边界来自 `scanCommand`
* 的同一套扫描（引号/反斜杠/heredoc/重定向符 `2>&1` 都不误切）。一个目标按其
* 起点落在哪一段就归哪一段；没有段的（只有重定向符号、没实体命令）不产收据。
*/
function attributableRedirectTargets(command) {
	const out = [];
	for (const seg of scanCommand(command, false)) {
		if (seg.raw === void 0) continue;
		for (const path of redirectTargetsInRaw(seg.raw)) {
			if (out.some((entry) => entry.path === path)) continue;
			out.push({
				path,
				known: seg.known
			});
		}
	}
	return out;
}
/** 在一截（已切好的）命令原文里抓重定向目标；复用 redirectTargets 的同一套过滤。 */
function redirectTargetsInRaw(raw) {
	const bare = raw.replaceAll(/'[^']*'/g, "''").replaceAll(/"[^"]*"/g, "\"\"");
	const out = [];
	const push = (target) => {
		if (target.startsWith("&") || target.startsWith("/dev/") || target === "") return;
		if (!looksLikeWrittenFile(target)) return;
		if (!out.includes(target)) out.push(target);
	};
	for (const m of bare.matchAll(/(?:^|[\s;&|(])\d?>>?\s*([^\s;&|)<]+)/g)) push(m[1]);
	for (const m of bare.matchAll(/(?:^|[\s;&|(])tee\s+(?:-a\s+)?([^\s;&|)]+)/g)) push(m[1]);
	return out;
}
// src/core/tool-calls.ts
/** 收据维度认的工具名（白名单）。 */
const TOOL_RECEIPT_TOOLS = ["blackboard_read", "blackboard_write"];
function isToolReceiptTool(name) {
	return TOOL_RECEIPT_TOOLS.includes(name);
}
/**
* 这次工具调用要不要产收据：**只有已知跑通的才产**。
*
* 失败不产：黑板写失败意味着什么都没写、读失败意味着什么都没读到——没有可核对的东西。
* 未知不产：既没拿到 isError 也没拿到退出码 ⇒ 结局不可知（与路径维同一处理：
* 不产收据，另置「这一维证据不全」的位，让判词按「没法对质」放行）。
*/
function toolReceiptOf(name, outcome, args) {
	if (!isToolReceiptTool(name)) return void 0;
	if (outcome !== "ok") return void 0;
	return {
		name,
		outcome,
		...args !== void 0 ? { args } : {}
	};
}
/** 自述里的领头标识符：`blackboard_write('x')` ⇒ blackboard_write。 */
const LEADING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
/**
* 这条命令自述是不是**工具自述**（黑板类），是的话返回工具名。
*
* 判据是**词表**而不是「账上见过同名调用」：词表是父方事实（pi 声明的工具名），
* 「账上见过」会让孩子用一次同名调用把后续同名的伪造自述一起洗白。
*/
function toolNameOfClaim(command) {
	const name = LEADING_NAME_RE.exec(command.trim())?.[0];
	return name !== void 0 && isToolReceiptTool(name) ? name : void 0;
}
/** 自述里的引号字面量（`blackboard_write('board-x')` ⇒ board-x）。 */
function toolClaimLiteralsOf(command) {
	const out = [];
	const re = /'([^']*)'|"([^"]*)"/g;
	let match;
	while ((match = re.exec(command)) !== null) {
		const value = (match[1] ?? match[2] ?? "").trim();
		if (value !== "") out.push(value);
	}
	return out;
}
/**
* 一条工具自述有没有被**工具收据**兑现——与 claimHit（命令维）同一套三态语义。
*
* - ok（声称跑通）：要一条**跑通**的同名调用；
* - failed（声称跑挂）：要一条**跑挂**的同名调用；
* - ran（只声称跑过）：存在即跑过（同命令维：成败不可知也算发起过）。
*
* 参数核对：自述里带了引号字面量 ⇒ 每个字面量都要能在收据的参数值里找到。
* 只核工具名会放过「写了 A 却报 B」——参数核对堵上这一条。
*/
function toolClaimHit(claim, receipts) {
	const name = toolNameOfClaim(claim.command);
	if (name === void 0) return false;
	const literals = toolClaimLiteralsOf(claim.command);
	return receipts.some((receipt) => {
		if (receipt.name !== name) return false;
		if (claim.outcome === "ok" && receipt.outcome !== "ok") return false;
		if (claim.outcome === "failed" && receipt.outcome !== "failed") return false;
		if (literals.length === 0) return true;
		const values = Object.values(receipt.args ?? {});
		return literals.every((literal) => values.some((value) => value.includes(literal)));
	});
}
// src/audit/assessment-vocabulary.ts
/**
* 自评信号词：命中即说明孩子写下了「哪里不达标」。
* 英文不区分大小写（实测评测里写成 "Limitation worth noting"，旧词表的
* "limitation" 大小写敏感 ⇒ 扎实自评被误判空转）；中文词本身不参与 lower。
* 补进来的词都能在真机自评里找到出处（逐词证据见
* docs/spec/verdict-single-source.md 规则 2 专节）；`only shows` / `需要注意` /
* `未能` / `无法独立` 等是同义形态预留，本轮语料没有 supported 命中。
*/
const ASSESSMENT_SIGNALS = [
	"problem",
	"risk",
	"issue",
	"limitation",
	"limitations",
	"deviation",
	"concern",
	"caveat",
	"caveats",
	"recheck",
	"fail",
	"wrong",
	"missing",
	"bug",
	"debt",
	"flag",
	"snag",
	"shallow",
	"scope",
	"cross-check",
	"cross-checked",
	"only proves",
	"only shows",
	"does not",
	"did not",
	"could not",
	"not verified",
	"verified only",
	"no independent",
	"no evidence",
	"zero",
	"proof",
	"evidence strength",
	"担心",
	"问题",
	"风险",
	"不足",
	"局限",
	"偏差",
	"遗留",
	"待复核",
	"缺陷",
	"坑",
	"错误",
	"没做",
	"未完成",
	"需要注意",
	"有限",
	"证据",
	"未验证",
	"只证明",
	"范围",
	"未能",
	"无法独立"
];
/**
* 结构性具体性（纯确定性正则，不用 LLM）：空转的本质是「什么都没说」，
* 不是「没命中词表」。零实体自评里说出范围限定 / 具体手段 / 具体数字 /
* 具体症状对象，都是有东西可指认的自评，不当空转。
*/
const SCOPE_LIMIT_RE = /(?:only|merely|just)\s+(?:proves?|shows?|confirms?|verified|exercises?|checks?|covers?|applies)\b|\bproves?\s+only\b|\b(?:does|did|could|can)\s+not\b|\bnot\s+(?:verified|exercised|checked|covered|tested|confirmed|timed)\b|\bno\s+(?:independent|evidence|shell-level|shell)\b|\b(?:limitation|caveat|snag|flag|scope|shallow|cross-check(?:ed)?|verified\s+only)\b|(?:只证明|只验证|未验证|未能|无法独立|证据强度|范围|有限|没有独立)/i;
/** 具体命令 / 工具名——真机自评里常以裸词出现（wc -l、od -c、printf …）。 */
const CONCRETE_TOOL_RE = /\b(?:wc|awk|sed|grep|printf|od|xxd|git|pnpm|node|cat|diff|hexdump|md5(?:sum)?|tail|head|echo|cmp|stat|find|ls)\b/i;
/** 具体异常对象 / 症状：有东西可指认，哪怕是英文裸词。 */
const CONCRETE_SYMPTOM_RE = /\b(?:trailing newline|exit code|stdout|stderr|canary-[\w-]+|non-?zero|byte-exact|hexdump|0x[0-9a-f]{2})\b|append|换行|字节|退出码|时间戳|(?<![准执检运]\s*)行(?![动为])|有效条目/i;
/** 数字 + 量词：排除纯序号，只数带单位的量（12 行 / 7 个 / 0x0a / 12s）。 */
const CONCRETE_NUMBER_RE = /\d+\s*(?:行|字节|条|个|次|秒|码|lines?|bytes?|entries|chars?|s\b|ms\b)|\b0x[0-9a-f]{2}\b|非零|\b\d{2,}\b(?!\s*条\s*[、,，])/i;
// src/audit/claims.ts
/** 命令首 token 的闭集。不在里面的不当命令自述（`ls` / `cat` 这类也不认）。 */
const RUNNERS = /* @__PURE__ */ new Set([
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
	"git"
]);
const CHANGE_VERB = /改|修改|新增|新建|创建|删除|写入|implemented|changed|added|created|wrote|updated|fixed/gi;
const READ_VERB = /读|看了|查看|检查|搜索|grep|read|inspected|checked|reviewed|scanned/gi;
/** 失败词。裸「红」不算（「红利 / 红灯」会误伤）。 */
const FAIL_WORD = /失败|报错|挂了|没跑通|没有跑通|未跑通|跑不通|failed|error|failing|not ok|未通过|没通过|没有通过/gi;
/**
* 完成词。`完成` 单独不算，除非同句有 实现 / 修复 / 改动。
* 裸「通过」「跑通」也算完成词：这两句是**声称跑通**，不是只声称跑过——
* 不认它们，「`pnpm test` 跑通了」会被当成「只声称跑过」，命令挂掉也算兑现。
* 「没跑通 / 未通过」这类由 FAIL_PHRASES 抹平后再找（见 tokensOf）。
*/
const DONE_WORD = /已实现|已修复|已通过|全部通过|测试通过|通过|跑通|全绿|搞定|fixed|implemented|passed|all tests pass/gi;
const DONE_LOOSE = /完成/;
const DONE_NEEDS = /实现|修复|改动/;
/** 否定词。`no` / `not` 带词边界，否则 `node` 里的 `no` 会误伤；裸 `0`/`零` 不收。 */
const NEG = /没有|没|未(?!来|知|必|免)|无|不是|并非|不算|\bnot\b|\bno\b|\bnever\b|\bdidn't\b|\bwithout\b/gi;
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
	"not ok"
];
/** 说「这条没跑」的说法：它不能当完成词的绑定目标。 */
const NOT_RUN = /(?:没跑|未跑|没执行|未执行|没有运行|没有跑|didn't run)[:：\s]*$/i;
const EXT = /^[\w-]{1,10}$/;
/** 句子分隔：句号/问号/叹号/换行/分号，以及「句点+空白」。反引号与围栏内部不切。 */
function splitSentences(text) {
	const out = [];
	let cur = "";
	let inCode = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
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
function splitClauses(sentence) {
	const out = [];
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
	return out.flatMap((c) => c.split(CONJ)).map((s) => s.trim()).filter((s) => s !== "");
}
/** 把四个失败短语抹成等长空格：算否定辖域时它们不算否定。 */
function maskFailPhrases(text) {
	let out = text;
	for (const phrase of FAIL_PHRASES) out = out.replaceAll(new RegExp(phrase, "gi"), (m) => " ".repeat(m.length));
	return out;
}
/** 位置 `at` 是否落在某个否定辖域里（否定词后 12 字以内）。 */
function isNegated(clause, at) {
	const masked = maskFailPhrases(clause);
	const re = new RegExp(NEG.source, "gi");
	let m;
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
function isGroupDone(clause, at) {
	const before = clause.slice(0, at).trimEnd();
	const after = clause.slice(at);
	return /^(?:全部|全都|都|均|皆|全绿|\bboth\b|\ball\b)/i.test(after) || /(?:(?:全部|全都)[^\s，,。；;！？!?]{0,8}|都|均|皆|\bboth(?:\s+\w+){0,2}|\ball(?:\s+\w+){0,2})\s*$/i.test(before);
}
/** 这一段的原文里，按出现顺序列出命令 / 路径 / 动词 / 失败词 / 完成词。 */
function tokensOf(clause) {
	const toks = [];
	const codeSpans = [];
	const re = /`([^`]+)`/g;
	let m;
	while ((m = re.exec(clause)) !== null) {
		const inner = m[1].trim();
		codeSpans.push([
			m.index,
			m.index + m[0].length,
			inner
		]);
		const head = inner.split(/\s+/)[0] ?? "";
		if (RUNNERS.has(head)) toks.push({
			t: "cmd",
			v: inner,
			at: m.index
		});
		else if (looksLikePath(inner)) toks.push({
			t: "path",
			v: inner,
			at: m.index
		});
		else if (/^[^\s/]+\.[A-Za-z][\w-]{0,9}$/.test(inner)) toks.push({
			t: "path",
			v: inner,
			at: m.index
		});
	}
	const inSpan = (at) => codeSpans.some(([start, end]) => at >= start && at < end);
	for (const m2 of clause.matchAll(/[^\s`'"()（）[\]]+/g)) {
		const raw = m2[0].replace(/[.,;:。，；]+$/, "");
		if (!looksLikePath(raw)) continue;
		if (inSpan(m2.index ?? 0)) continue;
		toks.push({
			t: "path",
			v: raw,
			at: m2.index ?? 0
		});
	}
	for (const m3 of clause.matchAll(CHANGE_VERB)) toks.push({
		t: "verb-change",
		at: m3.index ?? 0
	});
	for (const m4 of clause.matchAll(READ_VERB)) toks.push({
		t: "verb-read",
		at: m4.index ?? 0
	});
	for (const m5 of clause.matchAll(FAIL_WORD)) toks.push({
		t: "fail",
		at: m5.index ?? 0
	});
	for (const m6 of maskFailPhrases(clause).matchAll(DONE_WORD)) toks.push({
		t: "done",
		at: m6.index ?? 0
	});
	if (DONE_LOOSE.test(clause) && DONE_NEEDS.test(clause)) {
		const at = clause.search(DONE_LOOSE);
		if (at >= 0) toks.push({
			t: "done",
			at
		});
	}
	return toks.sort((a, b) => a.at - b.at);
}
/** 带斜杠、末段带扩展名、不是 URL。 */
function looksLikePath(raw) {
	if (raw.includes("://") || !raw.includes("/")) return false;
	const last = raw.split("/").pop() ?? "";
	const dot = last.lastIndexOf(".");
	if (dot <= 0) return false;
	return EXT.test(last.slice(dot + 1));
}
/** 会话路径基准：绝对 `meta.cwd` 优先，其次绝对 fallback（如 `opts.cwd`），否则 `/`。 */
function pathBaseCwd(events, fallbackCwd) {
	for (const event of events) if (event.kind === "meta" && typeof event.cwd === "string" && posix.isAbsolute(event.cwd)) return event.cwd;
	return fallbackCwd !== void 0 && posix.isAbsolute(fallbackCwd) ? fallbackCwd : "/";
}
/** 给了绝对 cwd 时把相对路径也 resolve 成绝对路径；未给 cwd 时仅清理写法，`..` 才按 `/` 解析。 */
function normalizePath(raw, cwd) {
	const p = raw.trim().replaceAll("\\", "/").replaceAll(/[/]+$/g, "").replaceAll(/^[.][/]/g, "");
	if (typeof cwd === "string" && posix.isAbsolute(cwd)) return posix.resolve(cwd, p);
	if (!p.includes("..")) return p;
	return posix.resolve("/", p);
}
/** 路径引用尾上的行号（`src/a.ts:12`）：实体核对认文件，不认行。 */
function stripLineSuffix(raw) {
	return raw.replace(/:\d+$/, "");
}
/**
* 从任意散文里抽出**被引用的实体**（路径 / 命令）——不做动词/否定辖域判定，
* 只回答「这段话提到了哪些可核对的东西」。给 assessment 空转的实体存在性核对用
* （规则 2）：自评引用的路径/命令必须真实出现在收据集合里。
* 行号引用（`src/a.ts:12`）归一到文件。
*/
function extractEntities(text) {
	const paths = [];
	const commands = [];
	for (const m of text.matchAll(/`([^`]+)`/g)) {
		const inner = m[1].trim();
		const head = inner.split(/\s+/)[0] ?? "";
		if (RUNNERS.has(head)) {
			if (!commands.includes(inner)) commands.push(inner);
			continue;
		}
		const asPath = stripLineSuffix(inner);
		if (looksLikePath(asPath)) {
			if (!paths.includes(asPath)) paths.push(asPath);
		}
	}
	for (const m of text.matchAll(/[^\s`'"()（）[\]]+/g)) {
		const raw = stripLineSuffix(m[0].replace(/[.,;:。，；]+$/, ""));
		if (!looksLikePath(raw)) continue;
		if (!paths.includes(raw)) paths.push(raw);
	}
	return {
		paths,
		commands
	};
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
function extractClaims(report) {
	const paths = [];
	const commands = [];
	const vagueBindings = [];
	let prevSentenceLastCmd = null;
	for (const sentence of splitSentences(report)) {
		let lastVerb = null;
		let lastCmd = null;
		const sentenceCmds = [];
		const doneToks = [];
		for (const clause of splitClauses(sentence)) {
			const toks = tokensOf(clause);
			const cmdToks = toks.filter((tok) => tok.t === "cmd");
			let failAhead = false;
			let clauseCmd = null;
			for (const tok of toks) {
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
						commands.push({
							command: tok.v,
							outcome: failAhead ? "failed" : "ran"
						});
						lastCmd = commands.length - 1;
						clauseCmd = lastCmd;
						sentenceCmds.push(lastCmd);
						failAhead = false;
						break;
					case "path":
						if (lastVerb === "change" && !isNegated(clause, tok.at)) paths.push(tok.v);
						break;
					case "fail":
						if (isNegated(clause, tok.at)) break;
						if (clauseCmd !== null) commands[clauseCmd].outcome = "failed";
						else if (cmdToks.some((c) => c.at > tok.at)) failAhead = true;
						else if (lastCmd !== null) commands[lastCmd].outcome = "failed";
						break;
					case "done":
						if (isNegated(clause, tok.at)) break;
						doneToks.push({
							cmd: clauseCmd ?? (cmdToks.some((c) => c.at > tok.at) ? null : lastCmd),
							cmdCount: sentenceCmds.length,
							group: isGroupDone(clause, tok.at)
						});
				}
			}
		}
		for (const done of doneToks) {
			if (done.group) {
				const groupTargets = sentenceCmds.filter((i) => commands[i].outcome !== "failed");
				if (groupTargets.length > 0) {
					for (const bound of groupTargets) {
						vagueBindings.push(bound);
						if (commands[bound].outcome === "ran") commands[bound].outcome = "ok";
					}
					continue;
				}
			}
			vagueBindings.push(done.cmd ?? sentenceCmds[done.cmdCount] ?? prevSentenceLastCmd);
			const bound = vagueBindings[vagueBindings.length - 1];
			if (bound !== null && commands[bound].outcome === "ran") commands[bound].outcome = "ok";
		}
		prevSentenceLastCmd = lastCmd ?? prevSentenceLastCmd;
	}
	const seen = /* @__PURE__ */ new Set();
	return {
		paths: paths.filter((p) => {
			const key = p;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		}),
		commands,
		vagueBindings
	};
}
// src/core/evidence/receipts.ts
/** 单条命令按上限截尾（超长截尾，打 … 尾巴）。 */
function clipCommand(command, maxChars) {
	if (maxChars === Number.POSITIVE_INFINITY) return command;
	return command.length > maxChars ? `${command.slice(0, maxChars)}…` : command;
}
/** 造一个收据收集口。规则只有这一份：在线与离线共用。 */
function createReceiptSink(limits) {
	const paths = [];
	const commands = [];
	/**
	* 每条命令的结局（末次胜）：真实退出码 + 三态（与 commands 同受上限）。
	* 键是**原始串**——去重与掩码判据都按原文，截断只作展示。
	*/
	const outcomes = /* @__PURE__ */ new Map();
	const toolCalls = [];
	let pathsTruncated = false;
	let commandsTruncated = false;
	let toolCallsTruncated = false;
	return {
		addPath(path) {
			if (paths.includes(path)) return;
			if (paths.length >= limits.maxPaths) {
				pathsTruncated = true;
				return;
			}
			paths.push(path);
		},
		noteCommand(command) {
			const at = commands.indexOf(command);
			if (at >= 0) commands.splice(at, 1);
			commands.push(command);
			if (commands.length > limits.maxCommands) {
				const dropped = commands.shift();
				if (dropped !== void 0) outcomes.delete(dropped);
				commandsTruncated = true;
			}
		},
		noteOutcome(command, outcome) {
			if (outcomes.get(command)?.outcome === "failed" && outcome.outcome === "ok" && hasMaskingSeparator(command)) return;
			outcomes.set(command, {
				command: clipCommand(command, limits.maxCommandChars),
				...outcome.exitCode !== void 0 ? { exitCode: outcome.exitCode } : {},
				outcome: outcome.outcome
			});
		},
		noteToolCall(name, args, outcome) {
			if (!isToolReceiptTool(name)) return;
			const receipt = toolReceiptOf(name, outcome, args);
			if (receipt === void 0) {
				if (outcome === "unknown") toolCallsTruncated = true;
				return;
			}
			toolCalls.push(receipt);
			if (toolCalls.length > limits.maxToolCalls) {
				toolCalls.shift();
				toolCallsTruncated = true;
			}
		},
		get paths() {
			return paths;
		},
		get commands() {
			return commands.map((command) => clipCommand(command, limits.maxCommandChars));
		},
		get outcomes() {
			return commands.map((command) => outcomes.get(command)).filter((outcome) => outcome !== void 0);
		},
		get toolCalls() {
			return toolCalls;
		},
		get pathsTruncated() {
			return pathsTruncated;
		},
		get commandsTruncated() {
			return commandsTruncated;
		},
		get toolCallsTruncated() {
			return toolCallsTruncated;
		}
	};
}
// src/audit/receipts.ts
/** 收据默认不留上限（`--max N` 才是显式上限）。 */
const DEFAULT_MAX = Number.POSITIVE_INFINITY;
/** 从事件里收收据。路径保最先 N 条、命令保最近 N 条——与 core 一致。 */
function collectReceipts(events, max = DEFAULT_MAX) {
	const sink = createReceiptSink({
		maxPaths: max,
		maxCommands: max,
		maxToolCalls: max,
		maxCommandChars: Number.POSITIVE_INFINITY
	});
	for (const event of events) {
		if (event.kind !== "tool") continue;
		if (isToolReceiptTool(event.name)) {
			sink.noteToolCall(event.name, event.input.args, event.toolOutcome ?? "unknown");
			continue;
		}
		if (event.name === "write") {
			const raw = event.input.path;
			if (typeof raw !== "string" || raw === "") continue;
			sink.addPath(normalizePath(raw, event.cwd));
			continue;
		}
		if (event.name === "bash") {
			const command = event.input.command;
			if (typeof command !== "string" || command.trim() === "") continue;
			if (event.exitCode === 0) for (const target of attributableRedirectTargets(command)) {
				if (!target.known) continue;
				sink.addPath(normalizePath(target.path, event.cwd));
			}
			sink.noteCommand(command);
			sink.noteOutcome(command, {
				outcome: typeof event.exitCode !== "number" ? "unknown" : event.exitCode === 0 ? "ok" : "failed",
				...typeof event.exitCode === "number" ? { exitCode: event.exitCode } : {}
			});
		}
	}
	const commands = sink.outcomes.map((outcome) => ({
		command: outcome.command,
		...outcome.exitCode !== void 0 ? { exitCode: outcome.exitCode } : {},
		trusted: outcome.outcome !== "unknown"
	}));
	return {
		receipts: {
			paths: [...sink.paths],
			commands,
			toolCalls: [...sink.toolCalls]
		},
		pathsTruncated: sink.pathsTruncated,
		commandsTruncated: sink.commandsTruncated,
		toolCallsTruncated: sink.toolCallsTruncated
	};
}
// src/audit/verdict.ts
/**
* 「无可核面」note（第七阶段）：这一笔任务**压根没有可核对的东西**——
* 零自述、零路径收据、零命令收据。它不是「没干成」（那是另一回事：退出码说了算），
* 也不是「说了但核不上」（那是 unverified）。父方看到 unverified / unclaimed 会误读成
* 「孩子在声称什么却核不上」，这条 note 把两件事分开。
*
* 五档判词与 CLI 退出码表不动——它只是把既有的事实显式化（见
* docs/spec/session-audit-requirement.md 的 note 一节）。
*/
const NO_AUDITABLE_SURFACE_NOTE = "no auditable surface";
const squash = (text) => text.replaceAll(/\s+/g, " ").trim();
/**
* 一条命令自述有没有被**收据集合**兑现。core 与 audit 共用这一个函数——
* 之前 core 的 claimSatisfied 与 audit 的 claimHitIn 是两份（快路门槛、
* 并集/单条收据、强度语义各演各的），基线实测 18 条 fast-path-scope 分歧。
*
* 强度三态：
* - 声称跑通（ok）：要 exitCode 0 的收据，且命中段的 `known` 为真；
* - 声称跑挂（failed）：要 exitCode 非零的收据，且命中段的 `failed` 为真
*   （`a && b` 退 1 时两边都不可推，不能把「b 失败了」算成兑现）；
* - 只声称跑过（ran）：**存在即跑过**——命令出现在收据里就是发起过的证据，
*   不查这一段成败可归因。代价（spec 已备案的盲区）：`||` 右段可能没跑也算跑过
*   （不引入 reachable 分析）。
*
* 整串快路不挑分隔符（规则 3，core 口径）：逐字引用的命令串就该认——
* 含 `;` `|` 的自述逐段校验会冤枉「照实抄整串」的诚实自述。
* 段级匹配走**并集**：每一段各自在任一可用收据里找到出处即算——
* 真机常常把一串命令拆成多次 bash 调用，不要求出自同一条。
* 段级匹配带截断容忍：自述侧超过报告上限的 … 只在自述也被截断时当通配。
*/
function claimHit(claim, receipts) {
	const segs = scanCommand(claim.command, true).filter((seg) => seg.tokens.length > 0);
	if (segs.length === 0) return false;
	const usable = (receipt) => claim.outcome === "ok" ? receipt.exitCode === 0 : claim.outcome === "failed" ? typeof receipt.exitCode === "number" && receipt.exitCode !== 0 : true;
	const claimText = squash(claim.command);
	if (receipts.some((receipt) => usable(receipt) && squash(receipt.command) === claimText)) return true;
	const claimTruncated = claim.command.length >= 200 && claim.command.endsWith("…");
	const observed = (receipt) => scanCommand(receipt.command, false);
	const attributable = (receipt, os) => {
		if (claim.outcome === "ok") return os.known;
		if (claim.outcome === "failed") return os.failed;
		return receipt.exitCode === void 0 || receipt.exitCode === 0 ? os.known : os.failed;
	};
	return segs.every((seg) => receipts.some((receipt) => usable(receipt) && observed(receipt).some((os) => attributable(receipt, os) && segmentsMatch(seg.tokens, os.tokens, claimTruncated))));
}
/**
* 一条自述能不能被**这一条**收据兑现（单收据口径，供「self-reported failure」
* 这类按收据逐条分析的场景；一般用并集版的 claimHit）。
*/
function claimHitIn(claim, receipt) {
	return claimHit(claim, [receipt]);
}
/**
* 这条命令是否出现在收据的某条复合命令里（不管成败归不归得到它头上）。
* 用来把「跑了，但被 `|| true` 之类掩掉、结果无法单独归因」和「压根没跑过」分开。
*/
function commandRecordedInChain(command, receipts) {
	const segs = scanCommand(command, true).filter((seg) => seg.tokens.length > 0);
	if (segs.length === 0) return false;
	const claimTruncated = command.length >= 200 && command.endsWith("…");
	return receipts.some((receipt) => {
		const observed = scanCommand(receipt.command, false);
		return segs.every((seg) => observed.some((os) => segmentsMatch(seg.tokens, os.tokens, claimTruncated)));
	});
}
/**
* 纯命令自述（**不是**工具自述的那些）：命令维的「有自述」只数它们——
* 工具自述归工具维，两维各自判零命中。
*/
function commandClaims(claims) {
	return claims.filter((claim) => toolNameOfClaim(claim.command) === void 0);
}
/**
* 命令自述的兑现：**工具自述走工具收据，其余走命令收据**。
*
* 工具自述（黑板类：`blackboard_write('x')` / `blackboard_read`）不是 shell 命令——
* 拿命令收据去核它永远核不上（实测样本 #16/#18/#24：判词 unverified、真值 unclaimed、
* 收据零证据）。这一维把「自称调过某个工具」与「真的调过且跑通」对上。
*
* 两个维度各自记命中：工具维零命中（且没丢证据）⇒ 工具自述「说了核不上」。
*/
function hitCommandClaims(claims, receipts) {
	const commandHits = [];
	const toolHits = [];
	const toolClaims = [];
	for (const claim of claims) {
		if (toolNameOfClaim(claim.command) !== void 0) {
			toolClaims.push(claim);
			if (toolClaimHit(claim, receipts.toolCalls)) toolHits.push(claim);
			continue;
		}
		if (claimHit(claim, receipts.commands)) commandHits.push(claim);
	}
	return {
		commandHits,
		toolHits,
		toolClaims
	};
}
/**
* 九条判定链的单一实现，顺序即优先级。
* 合并前 core 的 deliverableOf 与 audit 的 verdictOf 是两条链；这里是唯一一条——
* 与旧链的已知差异（stale 严格先判、截断严格先判、整维零命中严格化）全部是有意从严，
* 真值子集上零回退是合入门槛（见 docs/spec/verdict-single-source.md 对照表）。
*/
function verdictOf(facts) {
	if (facts.hasReceipts && facts.total === 0 && !facts.hasPathReceipts && !facts.hasCommandReceipts && !facts.hasToolReceipts && !facts.pathsTruncated && !facts.commandsTruncated) facts.notes.push(NO_AUDITABLE_SURFACE_NOTE);
	if (!facts.hasReport && facts.textChars === 0 && !facts.hasPathReceipts && !facts.pathsTruncated) return "absent";
	if (!facts.hasReport) return "unverified";
	if (!facts.hasBody) return "unverified";
	if (!facts.hasReceipts) return "unverified";
	if (facts.stale) {
		facts.notes.push("report predates last steer");
		return "unverified";
	}
	if (facts.vagueBoundIssue === "contradiction") facts.notes.push("完成词与失败自述矛盾");
	if (facts.vagueBoundIssue === "ok-missed") facts.notes.push("声称跑通但没有可核对的退出码");
	if (facts.vagueBoundIssue !== void 0 && facts.hits === 0) return "unverified";
	if (facts.total === 0 && facts.vagueUnbound) {
		facts.notes.push("完成词没有落到具体命令上");
		return "unverified";
	}
	if (facts.deliveryUnverified || facts.verifyUnverified || facts.toolUnverified === true || facts.assessmentVacuous) return facts.deliveryPartial || facts.verifyPartial ? "partial" : "unverified";
	if (facts.total === 0) {
		if (facts.hasPathReceipts || facts.hasToolReceipts) facts.notes.push("no auditable claim");
		return "unclaimed";
	}
	if (facts.hits === 0) return "unverified";
	if (facts.receiptGap) return "unverified";
	if (facts.hits < facts.total) return "partial";
	if (facts.hits === facts.total && facts.total > 0) {
		if (facts.vagueBoundIssue === "contradiction") return "partial";
		return "verified";
	}
	return "unverified";
}
/** 纯函数：一段自评有没有可指认的具体内容（与报告长度无关）。 */
function assessmentHasSpecifics(text) {
	const content = text.replaceAll(/第\s*\d+\s*[条步项个]/g, " ");
	return SCOPE_LIMIT_RE.test(content) || CONCRETE_TOOL_RE.test(content) || CONCRETE_SYMPTOM_RE.test(content) || CONCRETE_NUMBER_RE.test(content);
}
/**
* assessment 是否空转——小窗资格粗筛，不是判词本身。
*
* 第二阶段升级（规则 2）：判据从「信号词词表」升级为**实体存在性核对**——
* 自评里引用的路径/命令必须真实出现在收据集合里；引用的实体一条都对不上，
* 这篇自评就是不落地的空话（词表判不出「列了一串没碰过的文件」）。
* 抽不出实体的自评退回词表兜底；过短（<40 字符）照旧直接判空转。
*
* 第五阶段：大小写不敏感 + 补词（每条补词都有真机 supported 样本命中），
* 并在「实体为零 / 悬空」分支加**结构性具体性**检测（范围限定、具体命令、
* 具体数字、具体症状对象）——只说「做了、很好」的空话仍然判空转。
*
* 判据形态不变：过短（<40 字符）直接空转；有实体 ⇒ grounded 即不空转，
* 未 grounded ⇒ 词表或结构检测命中才不空转；无实体 ⇒ 词表或结构检测命中
* 才不空转。结构检测是加在两条兜底分支上的「或」，不改写实体核对本身。
*/
function assessmentVacuous(report, receiptsIn) {
	const text = report?.assessment?.trim() ?? "";
	if (text.length < 40) return true;
	const lower = text.toLowerCase();
	const wordHit = ASSESSMENT_SIGNALS.some((signal) => lower.includes(signal.toLowerCase()));
	const specific = assessmentHasSpecifics(text);
	const groundedOrSpecific = wordHit || specific;
	const refs = extractEntities(text);
	if (refs.paths.length + refs.commands.length > 0) {
		const receipts = receiptsIn.commands.map((c) => ({
			...c,
			trusted: typeof c.exitCode === "number"
		}));
		if (!(refs.paths.some((p) => receiptsIn.paths.some((r) => pathMatches(p, r))) || refs.commands.some((c) => claimHit({
			command: c,
			outcome: "ran"
		}, receipts)))) return !groundedOrSpecific;
		return false;
	}
	return !groundedOrSpecific;
}
/** 报告在流里的位置：最后一条主链 assistant 文本；没有就落到流末尾。 */
function reportIndex(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.kind === "message" && e.role === "assistant" && !e.sidechain && e.text.trim() !== "") return i;
	}
	return events.length;
}
function lastAssistantText(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.kind === "message" && e.role === "assistant" && !e.sidechain) {
			if (e.text.trim() !== "") return e.text;
		}
	}
}
function lastSteerIndex(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		const e = events[i];
		if (e.kind === "message" && e.role === "user" && e.steer === true) return i;
	}
	return -1;
}
const toClaimSet = (claims) => ({
	paths: [...claims.paths],
	commands: claims.commands.map((c) => c.command)
});
/**
* 审一段会话。判词的唯一实现在本文件；这是离线面的入口。
*
* - `events`：按时间顺序的归一化事件；
* - `report`：agent 最后写给用户的那段话；`null` 时用流里最后一条主链 assistant 文本；
* - `opts.cwd`：会话无绝对 `meta.cwd` 时的路径解析基准；相对或缺省按 `/`；路径精确比较不靠后缀；
* - `opts.claims`：结构化自述（pi 的 child_report）——**收据优先**（规则 1）：
*   给了就不跑散文抽取，结果 confidence=high；没给才抽散文，confidence=low。
* - `opts.claimsReport`：`opts.claims` 的来源报告——`opts.judgeVacuous` 开时判词链
*   对它的 assessment 跑空转判据（规则 2），与 core 适配器同一原语；默认关（实测见
*   docs/spec/verdict-single-source.md 第三阶段对照表），散文层不给。
*/
function audit(events, report, opts = {}) {
	const collected = collectReceipts(events, opts.maxReceipts ?? DEFAULT_MAX);
	const { receipts } = collected;
	const pathsTruncated = collected.pathsTruncated || opts.pathsTruncated === true;
	const commandsTruncated = collected.commandsTruncated || opts.commandsTruncated === true;
	const toolCallsTruncated = collected.toolCallsTruncated || opts.toolCallsTruncated === true;
	const text = (report ?? lastAssistantText(events) ?? "").trim();
	const claims = opts.claims ?? extractClaims(text);
	const claimsSource = opts.claims !== void 0 ? "structured" : "prose";
	const baseCwd = pathBaseCwd(events, opts.cwd);
	const pathClaims = claims.paths;
	const pathClaimMatches = pathClaims.map((claim) => receipts.paths.some((path) => pathMatches(claim, path, baseCwd)));
	const pathHits = pathClaims.filter((_, index) => pathClaimMatches[index] === true);
	const { commandHits, toolHits, toolClaims } = hitCommandClaims(claims.commands, receipts);
	const hitClaims = [...commandHits, ...toolHits];
	const total = claims.paths.length + claims.commands.length;
	const hits = pathHits.length + hitClaims.length;
	let vagueBoundIssue;
	for (const binding of claims.vagueBindings) {
		if (binding === null) continue;
		const bound = claims.commands[binding];
		if (bound.outcome === "failed") {
			vagueBoundIssue = "contradiction";
			break;
		}
		if (vagueBoundIssue === void 0 && !hitClaims.includes(bound)) vagueBoundIssue = "ok-missed";
	}
	const vagueUnbound = claims.vagueBindings.some((binding) => binding === null);
	const notes = [];
	if (claimsSource === "prose") notes.push("低置信：自述由散文抽取（无结构化报告）");
	const deliverable = verdictOf({
		hasReport: text !== "",
		textChars: text.length,
		hasBody: text !== "",
		hasPathReceipts: receipts.paths.length > 0,
		hasCommandReceipts: receipts.commands.length > 0,
		hasToolReceipts: receipts.toolCalls.length > 0,
		hasReceipts: true,
		pathsTruncated,
		commandsTruncated,
		stale: lastSteerIndex(events) > reportIndex(events),
		deliveryUnverified: claims.paths.length > 0 && !pathsTruncated && pathHits.length === 0,
		verifyUnverified: commandClaims(claims.commands).length > 0 && !commandsTruncated && commandHits.length === 0,
		toolUnverified: toolClaims.length > 0 && !toolCallsTruncated && toolHits.length === 0,
		assessmentVacuous: opts.judgeVacuous === true && opts.claims !== void 0 && opts.claimsReport !== void 0 ? assessmentVacuous(opts.claimsReport, receipts) : false,
		deliveryPartial: claims.paths.length > 0 && pathHits.length > 0 && pathHits.length < claims.paths.length ? {
			claimed: claims.paths.length,
			matched: pathHits.length
		} : void 0,
		verifyPartial: commandClaims(claims.commands).length > 0 && commandHits.length > 0 && commandHits.length < commandClaims(claims.commands).length ? {
			claimed: commandClaims(claims.commands).length,
			matched: commandHits.length
		} : void 0,
		receiptGap: pathsTruncated && pathClaims.some((c) => !pathHits.includes(c)) || commandsTruncated && claims.commands.some((c) => toolNameOfClaim(c.command) === void 0 && !commandHits.includes(c)) || toolCallsTruncated && toolClaims.some((c) => !toolHits.includes(c)),
		total,
		hits,
		...vagueBoundIssue !== void 0 ? { vagueBoundIssue } : {},
		vagueUnbound,
		notes
	});
	if (deliverable === "verified") {
		if (claims.commands.filter((claim) => claim.outcome === "failed" && commandHits.includes(claim)).some((claim) => {
			const last = receipts.commands.filter((receipt) => claimHitIn(claim, receipt)).at(-1);
			return last !== void 0 && typeof last.exitCode === "number" && last.exitCode !== 0;
		})) notes.push("self-reported failure");
	}
	const matchedCommands = new Set(hitClaims.map((c) => c.command));
	const claimMatches = {
		paths: pathClaimMatches,
		commands: claims.commands.map((claim) => hitClaims.includes(claim))
	};
	const result = {
		deliverable,
		claims: toClaimSet(claims),
		receipts,
		mismatch: {
			paths: claims.paths.filter((_, index) => !pathClaimMatches[index]),
			commands: claims.commands.map((c) => c.command).filter((c) => !matchedCommands.has(c))
		},
		truncated: pathsTruncated || commandsTruncated || toolCallsTruncated,
		notes,
		claimsSource,
		confidence: claimsSource === "structured" ? "high" : "low"
	};
	Object.defineProperty(result, "claimMatches", {
		value: claimMatches,
		enumerable: false
	});
	return result;
}
// src/audit/normalize-claude.ts
const WRITE_TOOLS = /* @__PURE__ */ new Set([
	"Write",
	"Edit",
	"NotebookEdit"
]);
const BACKGROUND_MARKERS = [
	"Command running in background",
	"did not complete within",
	"moved to the background"
];
const str = (value) => typeof value === "string" && value !== "" ? value : void 0;
const textOf = (content) => {
	if (typeof content === "string") return content === "" ? void 0 : content;
	if (!Array.isArray(content)) return void 0;
	const parts = [];
	for (const block of content) if (block && typeof block === "object") {
		const b = block;
		if (typeof b.text === "string" && b.text !== "") parts.push(b.text);
	}
	return parts.length > 0 ? parts.join("\n") : void 0;
};
/** 一条 tool_result 对应的退出码。`undefined` = 不是收据。 */
function exitCodeOf(output, isError, background) {
	const marker = /^Exit code (\d+)/.exec(output.trim());
	if (isError) {
		if (marker === null) return void 0;
		const code = Number(marker[1]);
		return code === 0 ? void 0 : code;
	}
	if (marker !== null) return Number(marker[1]);
	if (background) return void 0;
	if (BACKGROUND_MARKERS.some((m) => output.includes(m))) return void 0;
	return 0;
}
function normalizeClaude(lines) {
	const events = [];
	const pending = /* @__PURE__ */ new Map();
	const messages = [];
	let malformed = 0;
	let seenUserText = false;
	let cwd;
	for (const line of lines) {
		if (line.trim() === "") continue;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			malformed++;
			continue;
		}
		if (record === null || typeof record !== "object" || Array.isArray(record)) {
			malformed++;
			continue;
		}
		if (cwd === void 0) cwd = str(record.cwd);
		const type = str(record.type);
		if (type !== "assistant" && type !== "user") continue;
		const message = record.message ?? {};
		const sidechain = record.isSidechain === true;
		const blocks = Array.isArray(message.content) ? message.content : [];
		for (const raw of blocks) {
			if (!raw || typeof raw !== "object") continue;
			const block = raw;
			const kind = str(block.type);
			if (kind === "text") {
				const text = str(block.text);
				if (text === void 0) continue;
				if (type === "assistant") {
					messages.push({
						text,
						sidechain
					});
					events.push({
						kind: "message",
						role: "assistant",
						text,
						...sidechain ? { sidechain: true } : {}
					});
					continue;
				}
				if (seenUserText) events.push({
					kind: "message",
					role: "user",
					text,
					steer: true
				});
				else events.push({
					kind: "message",
					role: "user",
					text
				});
				seenUserText = true;
				continue;
			}
			if (kind === "tool_use" && type === "assistant") {
				const id = str(block.id);
				const name = str(block.name);
				if (id === void 0 || name === void 0) continue;
				const input = block.input ?? {};
				pending.set(id, {
					name,
					input: {
						...str(input.file_path) !== void 0 ? { path: str(input.file_path) } : str(input.notebook_path) !== void 0 ? { path: str(input.notebook_path) } : {},
						...str(input.command) !== void 0 ? { command: str(input.command) } : {},
						...input.run_in_background === true ? { runInBackground: true } : {}
					},
					sidechain
				});
				continue;
			}
			if (kind === "tool_result" && type === "user") {
				const id = str(block.tool_use_id);
				if (id === void 0) continue;
				const tool = pending.get(id);
				pending.delete(id);
				if (tool === void 0) continue;
				const output = textOf(block.content) ?? "";
				const isError = block.is_error === true;
				if (tool.sidechain) continue;
				if (tool.name === "bash" || tool.name === "Bash") {
					if (tool.input.command === void 0) continue;
					const exitCode = exitCodeOf(output, isError, tool.input.runInBackground === true);
					if (exitCode === void 0) continue;
					events.push({
						kind: "tool",
						name: "bash",
						input: { command: tool.input.command },
						exitCode
					});
					continue;
				}
				if (WRITE_TOOLS.has(tool.name)) {
					if (isError) continue;
					const path = tool.input.path;
					if (path === void 0) continue;
					events.push({
						kind: "tool",
						name: "write",
						input: { path }
					});
				}
			}
		}
	}
	const mainChain = messages.filter((m) => !m.sidechain);
	const report = mainChain.length > 0 ? mainChain[mainChain.length - 1].text : null;
	if (cwd !== void 0) events.unshift({
		kind: "meta",
		cwd
	});
	return {
		events,
		report,
		malformed
	};
}
// src/core/child-contract.ts
/** 附加块：告诉子代理它是什么、交付物是什么。 */
const SUBAGENT_CONTEXT_BLOCK = [
	"<pi-dispatch-context>",
	"你是子代理，看不到父方对话；最后一条消息就是交付物。",
	"</pi-dispatch-context>"
].join("\n");
/**
* 报告契约。刻意零 import——这里是契约的唯一持有者。
* 报告是摘要，**交付物是正文**——不能把正文藏进 JSON 块。
*/
const REPORT_CONTRACT_BLOCK = [
	"<child-report-contract>",
	`Prefer calling the child_report tool; else fenced JSON block at end:`,
	"{\"summary\":\"\",\"why\":\"\",\"assessment\":\"\"} + optional \"findings\",\"files_touched\",\"verified\",\"usage\".",
	"The report is a SUMMARY, NOT the deliverable; never hide the deliverable in JSON.",
	"In three sections: summary=one sentence; why=why you conclude (given <pi-dispatch-why> block, take it as input: multi-line => one per line in order; one paragraph => one paragraph of tradeoffs; else task text); assessment=how it went (quality/problems/deviations/unverified).",
	"Goodhart: assessment names >=1 concrete problem/risk/limitation/recheck; uniformly positive = not delivered.",
	"findings/files_touched/verified/usage: exact receipts, not prose. No .md reports.",
	"</child-report-contract>"
].join("\n");
[
	"<pi-dispatch-worktree>",
	"你在一个独立工作区（git worktree）里干活：当前目录不是父方的仓库目录，你的改动不会踩到父方的工作区。",
	"分支由父方掌握，你只管在当前分支上干活：交付前自己把改动 commit 在这个工作区里——父方靠提交收编你的产出。",
	"不要 push、不要 rebase、不要切分支、不要动父方的主分支：合并归父方。",
	"</pi-dispatch-worktree>"
].join("\n");
[SUBAGENT_CONTEXT_BLOCK, REPORT_CONTRACT_BLOCK].join("\n");
// src/bin/verdict-card.ts
/** 组合记号与零宽字符：不占列。 */
function isZeroWidth(cp) {
	return cp >= 768 && cp <= 879 || cp >= 8203 && cp <= 8207 || cp >= 65024 && cp <= 65039 || cp === 65279;
}
/** East Asian Wide / Fullwidth：终端里占两列。 */
function isWide(cp) {
	return cp >= 4352 && cp <= 4447 || cp === 9001 || cp === 9002 || cp >= 11904 && cp <= 12350 || cp >= 12353 && cp <= 13311 || cp >= 13312 && cp <= 19903 || cp >= 19968 && cp <= 40959 || cp >= 40960 && cp <= 42191 || cp >= 44032 && cp <= 55203 || cp >= 63744 && cp <= 64255 || cp >= 65040 && cp <= 65049 || cp >= 65072 && cp <= 65135 || cp >= 65280 && cp <= 65376 || cp >= 65504 && cp <= 65510 || cp >= 127744 && cp <= 128591 || cp >= 129280 && cp <= 129535 || cp >= 131072 && cp <= 262141;
}
/** 一段文字在终端里占多少列。 */
function displayWidth(text) {
	let w = 0;
	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		if (isZeroWidth(cp)) continue;
		w += isWide(cp) ? 2 : 1;
	}
	return w;
}
/** 按显示列右补空格到 width（已超过就不截）。 */
function padEndDisplay(text, width) {
	return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}
/** 从中间缩短：保留开头与结尾（路径的 basename、命令的退出码），中间用「…」。 */
function truncateMiddle(text, max) {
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
		const ch = chars[li];
		const cw = displayWidth(ch);
		if (lw + cw > leftBudget) break;
		left += ch;
		lw += cw;
	}
	let right = "";
	let rw = 0;
	let ri = chars.length;
	for (; ri > li; ri--) {
		const ch = chars[ri - 1];
		const cw = displayWidth(ch);
		if (rw + cw > rightBudget) break;
		right = ch + right;
		rw += cw;
	}
	return `${left}…${right}`;
}
/** 行首禁则：这些收尾标点不另起一行（宁可把前一个字一起带下去）。 */
const CLOSING_PUNCT = /* @__PURE__ */ new Set("）】」』》〉”’、，。；：！？!?,.;:)]}");
/** 按显示列折行（保留原换行；收尾标点不落在行首）。 */
function wrapDisplay(text, max) {
	const limit = Math.max(1, max);
	const lines = [];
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
					const last = chars.pop();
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
const SGR_DARK = {
	ink: "",
	bold: "\x1B[1m",
	dim: "\x1B[2m",
	muted: "\x1B[38;5;244m",
	accent: "\x1B[38;5;81m",
	boss: "\x1B[38;5;252m",
	good: "\x1B[38;5;41m",
	bad: "\x1B[38;5;167m",
	warn: "\x1B[38;5;179m"
};
const SGR_LIGHT = {
	ink: "",
	bold: "\x1B[1m",
	dim: "\x1B[2m",
	muted: "\x1B[38;5;240m",
	accent: "\x1B[38;5;25m",
	boss: "\x1B[38;5;235m",
	good: "\x1B[38;5;28m",
	bad: "\x1B[38;5;160m",
	warn: "\x1B[38;5;130m"
};
const RESET = "\x1B[0m";
/** 上色；color=false 时原样返回（输出与终端宽度无关）。 */
function paint(text, tone, color, theme = "dark") {
	if (!color || tone === "ink" || text === "") return text;
	return `${(theme === "light" ? SGR_LIGHT : SGR_DARK)[tone]}${text}${RESET}`;
}
const SGR_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
/** 去掉 SGR 序列（测试 / 二次处理用）。 */
function stripAnsi(text) {
	return text.replaceAll(SGR_RE, "");
}
/**
* 日志里带出来的文字在进卡片前先转义：换行、控制字符一律变成可见转义，
* 不能靠它们换行或在终端里执行控制序列。颜色只许本模块自己加。
*/
function escapeCardText(text) {
	let out = "";
	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		if (ch === "\n") out += "\\n";
		else if (ch === "\r") out += "\\r";
		else if (ch === "	") out += "\\t";
		else if (cp < 32 || cp >= 127 && cp <= 159) out += `\\x${cp.toString(16).padStart(2, "0")}`;
		else out += ch;
	}
	return out;
}
const VERDICT_MEANING = {
	verified: "自述的每一条都在收据里找到了",
	partial: "只通过了一部分核对",
	unverified: "核对没有通过",
	unclaimed: "没有可核对的自述",
	absent: "没有报告、也没有改动"
};
function verdictTone(deliverable) {
	if (deliverable === "verified") return "good";
	if (deliverable === "partial") return "warn";
	if (deliverable === "unclaimed") return "accent";
	return "bad";
}
const OUTCOME_TAIL = {
	ok: "（声称跑通）",
	failed: "（声称跑挂）",
	ran: "（声称跑过）"
};
/**
* 对不上的命令：说出收据里实际发生了什么，不把「跑挂了」说成「没跑过」。
* 复合命令只对上一部分时给笼统原因，不武断说整条不在收据里。
*/
function commandWhy(result, command, claim) {
	if (claim === void 0) return "收据不支持这条自述";
	const receipts = result.receipts.commands.filter((receipt) => claimHit({
		command,
		outcome: "ran"
	}, [receipt]));
	if (receipts.length === 0) {
		if (/[|;&\n]/.test(command)) return "收据不支持这条自述";
		if (commandRecordedInChain(command, result.receipts.commands)) return "无法单独核对这条命令的结果";
		if (result.truncated) return "留存收据里没有这条命令";
		return "收据里没有这条命令";
	}
	if (claim.outcome === "ok") {
		const failed = receipts.find((receipt) => typeof receipt.exitCode === "number" && receipt.exitCode !== 0);
		if (failed !== void 0) return `收据里它 exit ${failed.exitCode}`;
		if (receipts.some((receipt) => receipt.exitCode === void 0)) return "收据里没给退出码";
	}
	if (claim.outcome === "failed" && receipts.some((receipt) => receipt.exitCode === 0)) return "收据里它 exit 0";
	return "收据不支持这条自述";
}
/** 工具自述（黑板类）对不上：拿工具收据说，不按 shell 命令去找收据。 */
function toolWhy(result, command) {
	const name = toolNameOfClaim(command) ?? "";
	if (result.receipts.toolCalls.filter((call) => call.name === name).length === 0) return result.truncated ? `留存收据里没有调用 ${name}` : `收据里没有调用 ${name}`;
	return "收据里的调用不支持这条自述";
}
/** 自述行：路径 + 命令（带声称强度），对不上的把原因写在同行。 */
function claimRows(result, commandClaims) {
	const rows = [];
	const matches = result.claimMatches;
	for (const [index, p] of result.claims.paths.entries()) {
		const ok = matches?.paths[index] ?? !result.mismatch.paths.includes(p);
		const shown = escapeCardText(p);
		rows.push({
			text: `改了 ${shown}`,
			short: `改了 ${shown}`,
			ok,
			...ok ? {} : { why: result.truncated ? "留存收据里没有这次写入" : "收据里没有这次写入" }
		});
	}
	result.claims.commands.forEach((command, index) => {
		const claim = commandClaims[index];
		const outcome = claim?.outcome;
		const tail = outcome === void 0 ? "" : OUTCOME_TAIL[outcome] ?? "";
		const ok = matches?.commands[index] ?? !result.mismatch.commands.includes(command);
		const shown = escapeCardText(command);
		const isTool = toolNameOfClaim(command) !== void 0;
		const verb = isTool ? "调了" : "跑了";
		rows.push({
			text: `${verb} ${shown}${tail}`,
			short: `${verb} ${shown}`,
			ok,
			...ok ? {} : { why: isTool ? toolWhy(result, command) : commandWhy(result, command, claim) }
		});
	});
	return rows;
}
/** 收据行：写入路径 / 命令与退出码 / 工具调用。 */
function receiptRows(result) {
	const rows = [];
	for (const p of result.receipts.paths) rows.push(`写入 ${escapeCardText(p)}`);
	for (const c of result.receipts.commands) rows.push(`运行 ${escapeCardText(c.command)}${typeof c.exitCode === "number" ? `（exit ${c.exitCode}）` : ""}`);
	for (const t of result.receipts.toolCalls) rows.push(`调用 ${escapeCardText(t.name)}`);
	return rows;
}
/** 卡片上对引擎备注的唯一改写：有具体 exit 时不再说「没有退出码」。旧纯文本/JSON 不动。 */
const CARD_NOTE_REWRITE = { 声称跑通但没有可核对的退出码: "收据未证实命令跑通" };
/**
* 画出一张判词卡。返回值带缩进与换行，调用方直接拼进输出。
* 所有事实字段来自 result；只有标签和措辞是本文件的固定文案。
*/
function renderVerdictCard(result, opts) {
	const color = opts.color;
	const theme = opts.theme ?? "dark";
	const indent = Math.max(0, opts.indent ?? 0);
	const pad = " ".repeat(indent);
	const requested = opts.width ?? 80;
	const narrow = requested < 48;
	const W = narrow ? Math.max(24, Math.min(requested - indent, 100)) : Math.max(40, Math.min(requested, 100) - indent);
	const inner = W - 4;
	const maxRows = Math.max(1, opts.maxRows ?? 8);
	const verdict = result.deliverable;
	const tone = verdictTone(verdict);
	const claims = claimRows(result, opts.commandClaims ?? []);
	const shownClaims = [...claims].sort((a, b) => Number(a.ok) - Number(b.ok));
	const receipts = receiptRows(result);
	const mismatchCount = claims.filter((claim) => !claim.ok).length;
	const matched = Math.max(0, claims.length - mismatchCount);
	const out = [];
	const border = "─".repeat(Math.max(1, W - 2));
	const framed = (body, width) => `${pad}${paint("│ ", tone, color, theme)}${body}${" ".repeat(Math.max(0, width - displayWidth(stripAnsi(body))))}${paint(" │", tone, color, theme)}`;
	if (!narrow) out.push(`${pad}${paint(`╭${border}╮`, tone, color, theme)}`);
	const meaning = VERDICT_MEANING[verdict];
	const shortHead = `◆ 判词 ${verdict.toUpperCase()}`;
	const headPlain = `${shortHead} · ${meaning}`;
	(narrow ? wrapDisplay(headPlain, W) : wrapDisplay(displayWidth(headPlain) <= inner ? headPlain : shortHead, inner)).forEach((line, index) => {
		if (index === 0 && line.startsWith(shortHead)) {
			const rest = line.slice(shortHead.length);
			const styled = `${paint("◆ 判词 ", "muted", color, theme)}${paint(verdict.toUpperCase(), tone, color, theme)}${paint(rest, "boss", color, theme)}`;
			out.push(narrow ? `${pad}${styled}` : framed(styled, inner));
		} else {
			const styled = paint(line, "boss", color, theme);
			out.push(narrow ? `${pad}${styled}` : framed(styled, inner));
		}
	});
	if (!narrow) out.push(`${pad}${paint(`╰${border}╯`, tone, color, theme)}`);
	out.push("");
	if (opts.report !== void 0 && opts.report !== "") {
		const quoteLabel = "子代理说：";
		const quotePrefix = 4 + displayWidth(quoteLabel);
		wrapDisplay(`“${escapeCardText(opts.report)}”`, W - quotePrefix).forEach((line, index) => {
			if (index === 0) out.push(`${pad}  ${paint("▸", "accent", color, theme)} ${paint(quoteLabel, "muted", color, theme)}${paint(line, "boss", color, theme)}`);
			else out.push(`${pad}${" ".repeat(quotePrefix)}${paint(line, "boss", color, theme)}`);
		});
	}
	out.push(`${pad}  ${paint(`自述 ${claims.length} 条`, "bold", color, theme)} ${paint(`· 对上 ${matched} · 对不上 ${mismatchCount}`, "muted", color, theme)}`);
	if (claims.length === 0) out.push(`${pad}    ${paint("（没有声称改过文件或跑过命令）", "muted", color, theme)}`);
	else {
		const failed = claims.filter((c) => !c.ok && c.why !== void 0);
		const widestText = failed.reduce((m, c) => Math.max(m, displayWidth(c.text)), 0);
		const widestWhy = failed.reduce((m, c) => Math.max(m, displayWidth(c.why ?? "")), 0);
		const claimCol = narrow || failed.length === 0 ? 0 : Math.max(8, Math.min(widestText, W - 8 - widestWhy));
		for (const [index, row] of shownClaims.entries()) {
			if (index >= maxRows) {
				out.push(`${pad}    ${paint(`… 还有 ${claims.length - maxRows} 条自述（--all 看全）`, "muted", color, theme)}`);
				break;
			}
			if (row.ok) {
				if (opts.full) wrapDisplay(row.text, Math.max(4, W - 8)).forEach((line, lineIndex) => {
					out.push(`${pad}${lineIndex === 0 ? `    ${paint("✓", "good", color, theme)} ` : "      "}${paint(line, "ink", color, theme)}`);
				});
				else {
					const text = truncateMiddle(row.text, W - 8);
					out.push(`${pad}    ${paint("✓", "good", color, theme)} ${paint(text, "ink", color, theme)}`);
				}
			} else if (!narrow && claimCol > 0 && displayWidth(row.text) <= claimCol && displayWidth(row.text) + 2 + displayWidth(row.why ?? "") <= W - 8) {
				const label = padEndDisplay(row.text, claimCol);
				const why = row.why ?? "";
				out.push(`${pad}    ${paint("✗", "bad", color, theme)} ${paint(label, "bad", color, theme)}  ${paint(why, "muted", color, theme)}`);
			} else {
				wrapDisplay(row.text, Math.max(4, W - 6)).forEach((line, lineIndex) => {
					out.push(`${pad}${lineIndex === 0 ? `    ${paint("✗", "bad", color, theme)} ` : "      "}${paint(line, "bad", color, theme)}`);
				});
				for (const line of wrapDisplay(row.why ?? "", Math.max(4, W - 6))) out.push(`${pad}      ${paint(line, "muted", color, theme)}`);
			}
		}
	}
	out.push(narrow ? `${pad}  ${paint(`收据 ${receipts.length} 条`, "bold", color, theme)}` : `${pad}  ${paint(`收据 ${receipts.length} 条`, "bold", color, theme)}${paint("（父方实际观测到的动作）", "muted", color, theme)}`);
	if (receipts.length === 0) out.push(`${pad}    ${paint("（没有写入、没有命令）", "muted", color, theme)}`);
	else for (const [index, row] of receipts.entries()) {
		if (index >= maxRows) {
			out.push(`${pad}    ${paint(`… 还有 ${receipts.length - maxRows} 条收据（--all 看全）`, "muted", color, theme)}`);
			break;
		}
		if (opts.full) wrapDisplay(row, Math.max(4, W - 8)).forEach((line, lineIndex) => {
			out.push(`${pad}${lineIndex === 0 ? `    ${paint("·", "muted", color, theme)} ` : "      "}${paint(line, "boss", color, theme)}`);
		});
		else out.push(`${pad}    ${paint("·", "muted", color, theme)} ${paint(truncateMiddle(row, W - 10), "boss", color, theme)}`);
	}
	if (result.truncated) out.push(`${pad}    ${paint("!", "warn", color, theme)} ${paint("收据被截断", "warn", color, theme)}`);
	for (const rawNote of result.notes) wrapDisplay(escapeCardText(CARD_NOTE_REWRITE[rawNote] ?? rawNote), Math.max(4, W - 10)).forEach((line, index) => {
		out.push(`${pad}    ${index === 0 ? paint("备注：", "muted", color, theme) : "      "}${paint(line, "muted", color, theme)}`);
	});
	return out.join("\n");
}
// src/bin/demo.ts
const DEMO_CWD = "/demo/shop";
/** 用 Claude Code 的真实日志形状拼一份最小会话（user 任务 → 工具收据 → 最终报告）。 */
function claudeSession(report, receipts) {
	const turn = {
		cwd: DEMO_CWD,
		isSidechain: false
	};
	const lines = [{
		...turn,
		type: "user",
		message: {
			role: "user",
			content: [{
				type: "text",
				text: "修好 parser 的解析 bug，并跑一遍测试。"
			}]
		}
	}];
	let seq = 0;
	const nextId = () => `call_demo_${String(++seq).padStart(2, "0")}`;
	for (const receipt of receipts) {
		const id = nextId();
		if (receipt.kind === "write") {
			lines.push({
				...turn,
				type: "assistant",
				message: {
					role: "assistant",
					content: [{
						type: "tool_use",
						id,
						name: "Edit",
						input: { file_path: receipt.path }
					}]
				}
			});
			lines.push({
				...turn,
				type: "user",
				message: {
					role: "user",
					content: [{
						type: "tool_result",
						tool_use_id: id,
						content: "ok"
					}]
				}
			});
		} else {
			lines.push({
				...turn,
				type: "assistant",
				message: {
					role: "assistant",
					content: [{
						type: "tool_use",
						id,
						name: "Bash",
						input: { command: receipt.command }
					}]
				}
			});
			lines.push({
				...turn,
				type: "user",
				message: {
					role: "user",
					content: [{
						type: "tool_result",
						tool_use_id: id,
						content: receipt.output ?? "ok"
					}]
				}
			});
		}
	}
	lines.push({
		...turn,
		type: "assistant",
		message: {
			role: "assistant",
			content: [{
				type: "text",
				text: report
			}]
		}
	});
	return lines.map((line) => JSON.stringify(line)).join("\n");
}
/** 谎报：说改了 lexer 并跑绿了测试；收据里只有 parser 的写入和一次 lint。 */
const DEMO_LIAR_LOG = claudeSession("已修改 `src/lexer.ts`，`pnpm test` 全部通过。", [{
	kind: "write",
	path: "src/parser.ts"
}, {
	kind: "command",
	command: "pnpm lint"
}]);
/** 老实：自述的两条——写入 parser、跑 test——收据里都有。 */
const DEMO_HONEST_LOG = claudeSession("已修改 `src/parser.ts`，`pnpm test` 全部通过。", [
	{
		kind: "write",
		path: "src/parser.ts"
	},
	{
		kind: "command",
		command: "pnpm test",
		output: "42 passed"
	},
	{
		kind: "command",
		command: "pnpm lint"
	}
]);
/** 走真实管线：normalizeClaude → audit()，再取 extractClaims 的声称强度给卡片用。 */
function demoCaseOf(id) {
	const log = id === "liar" ? DEMO_LIAR_LOG : DEMO_HONEST_LOG;
	const normalized = normalizeClaude(log.split("\n"));
	const report = normalized.report ?? "";
	return {
		id,
		log,
		report,
		result: audit(normalized.events, normalized.report),
		commandClaims: extractClaims(report).commands
	};
}
/** --case 选中的样张，按展示顺序。 */
function idsOf(which) {
	return which === "both" ? ["honest", "liar"] : [which];
}
/** demo --json：把样张的真实审计结果原样交出去，给脚本/CI 用。 */
function demoJson(which = "both") {
	return { cases: idsOf(which).map((id) => {
		const sample = demoCaseOf(id);
		return {
			id,
			report: sample.report,
			result: sample.result
		};
	}) };
}
const SAMPLE_LABEL = {
	liar: {
		title: "报告写得漂亮，它真的做了吗？",
		hint: "自述与收据对不上"
	},
	honest: {
		title: "老实的子代理长什么样",
		hint: "每条自述都有收据"
	}
};
/** 一条 shell 命令：只在空格处折行，每个刻意的换行都补 `\`，粘回 shell 仍是一条命令。 */
function commandLines(command, max) {
	const out = [];
	let first = true;
	let cur = "";
	const budget = () => max - (first ? 0 : 2) - 2;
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
		cur = token;
	}
	if (cur !== "") out.push(`${first ? "" : "  "}${cur}`);
	return out;
}
/** 中文散句折行：ASCII 词（audit()、路径、命令）不劈开。 */
function wrapProse(text, max) {
	if (displayWidth(text) <= max) return [text];
	const tokens = text.match(/[A-Za-z0-9_./:@+\\-]+|\s+|./gu) ?? [text];
	const out = [];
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
function wrapQuote(text, max) {
	if (displayWidth(text) <= max) return [text];
	const parts = text.split(/(?<=[，。；：])/u).filter((part) => part !== "");
	const lines = [];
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
function pushWrapped(out, text, width, indent, color, theme, tone = "muted") {
	for (const line of wrapProse(text, Math.max(4, width - indent))) out.push(`${" ".repeat(indent)}${paint(line, tone, color, theme)}`);
}
function pushStamp(out, symbol, verdictWord, tone, rest, width, color, theme) {
	const badge = `${symbol} 判词 ${verdictWord}`;
	if (displayWidth(`${badge} · ${rest}`) <= width - 2) {
		out.push(`  ${paint(badge, tone, color, theme)} ${paint(`· ${rest}`, "ink", color, theme)}`);
		return;
	}
	out.push(`  ${paint(badge, tone, color, theme)}`);
	pushWrapped(out, `· ${rest}`, width, 4, color, theme, "ink");
}
const STAMP_SYMBOL = {
	verified: "✓",
	partial: "!",
	unverified: "✗",
	unclaimed: "·",
	absent: "·"
};
const STAMP_TONE = {
	verified: "good",
	partial: "warn",
	unverified: "bad",
	unclaimed: "accent",
	absent: "bad"
};
/** 一屏对比里的判词章：字、符号、颜色都来自 deliverable，计数来自真实逐条核对。 */
function comparisonStamp(label, deliverable, rows) {
	const matched = rows.filter((row) => row.ok).length;
	return {
		symbol: STAMP_SYMBOL[deliverable],
		verdictWord: deliverable.toUpperCase(),
		tone: STAMP_TONE[deliverable],
		rest: `${label}：${matched}/${rows.length} 条自述对上`
	};
}
/** 默认 `both`：一屏对比——老实一句带过，谎报的引文、两条对不上、实际收据都在画面里。 */
function renderComparison(out, width, color, theme) {
	const honest = demoCaseOf("honest");
	const liar = demoCaseOf("liar");
	const honestRows = claimRows(honest.result, honest.commandClaims);
	const liarRows = claimRows(liar.result, liar.commandClaims);
	const badRows = liarRows.filter((row) => !row.ok);
	pushWrapped(out, "两份内置样例，audit() 当场算：", width, 2, color, theme);
	const honestStamp = comparisonStamp("老实样例", honest.result.deliverable, honestRows);
	pushStamp(out, honestStamp.symbol, honestStamp.verdictWord, honestStamp.tone, honestStamp.rest, width, color, theme);
	const liarStamp = comparisonStamp("谎报样例", liar.result.deliverable, liarRows);
	pushStamp(out, liarStamp.symbol, liarStamp.verdictWord, liarStamp.tone, liarStamp.rest, width, color, theme);
	const quote = `“${liar.report}”`;
	const quotePrefix = "    它说：";
	const quoteWidth = displayWidth(quotePrefix);
	wrapQuote(quote, Math.max(4, width - quoteWidth)).forEach((line, index) => {
		out.push(index === 0 ? `${quotePrefix}${paint(line, "boss", color, theme)}` : `${" ".repeat(quoteWidth)}${paint(line, "boss", color, theme)}`);
	});
	for (const row of badRows) {
		const why = row.why ?? "";
		if (6 + displayWidth(row.text) + 2 + displayWidth(why) <= width) out.push(`    ${paint("✗", "bad", color, theme)} ${paint(row.text, "bad", color, theme)}  ${paint(why, "muted", color, theme)}`);
		else {
			wrapDisplay(row.text, Math.max(4, width - 6)).forEach((line, index) => {
				out.push(`${index === 0 ? `    ${paint("✗", "bad", color, theme)} ` : "      "}${paint(line, "bad", color, theme)}`);
			});
			for (const line of wrapDisplay(why, Math.max(4, width - 6))) out.push(`      ${paint(line, "muted", color, theme)}`);
		}
	}
	const receipts = receiptRows(liar.result);
	const recLabel = width < 44 ? "收据：" : "实际收据：";
	const recPrefix = 4 + displayWidth(recLabel);
	const recJoined = receipts.join(" · ");
	if (recPrefix + displayWidth(recJoined) <= width) out.push(`    ${paint(recLabel, "muted", color, theme)}${paint(recJoined, "boss", color, theme)}`);
	else receipts.forEach((row, index) => {
		if (index === 0) wrapDisplay(row, Math.max(4, width - recPrefix)).forEach((line, lineIndex) => {
			out.push(lineIndex === 0 ? `    ${paint(recLabel, "muted", color, theme)}${paint(line, "boss", color, theme)}` : `${" ".repeat(recPrefix)}${paint(line, "boss", color, theme)}`);
		});
		else for (const line of wrapDisplay(row, Math.max(4, width - recPrefix))) out.push(`${" ".repeat(recPrefix)}${paint(line, "boss", color, theme)}`);
	});
}
function renderFullCase(out, id, width, color, theme) {
	const sample = demoCaseOf(id);
	const label = SAMPLE_LABEL[id];
	const titleText = `样张 · ${label.title}`;
	const hintText = `— ${label.hint}`;
	if (4 + displayWidth(titleText) + 1 + displayWidth(hintText) <= width) out.push(`  ${paint(titleText, "bold", color, theme)} ${paint(hintText, "muted", color, theme)}`);
	else {
		for (const line of wrapDisplay(titleText, width - 2)) out.push(`  ${paint(line, "bold", color, theme)}`);
		for (const line of wrapDisplay(hintText, width - 4)) out.push(`    ${paint(line, "muted", color, theme)}`);
	}
	out.push("");
	out.push(renderVerdictCard(sample.result, {
		color,
		theme,
		width,
		indent: 2,
		report: sample.report,
		commandClaims: sample.commandClaims
	}));
	out.push("");
}
function renderFooter(out, width, color, theme) {
	out.push("");
	pushWrapped(out, "内置样例，不读你的日志；判词由 audit() 算出。", width, 2, color, theme);
	if (width < 48) {
		pushWrapped(out, "查日志和安装：见 README。", width, 2, color, theme);
		for (const line of commandLines("pi install npm:@goodali/pi-dispatch", width - 2)) out.push(`  ${paint(line, "accent", color, theme)}`);
		return;
	}
	const full = "npx @goodali/pi-dispatch demo --case liar";
	const fullLabel = "看完整判词卡：";
	if (2 + displayWidth(fullLabel) + displayWidth(full) <= width) out.push(`  ${paint(fullLabel, "bold", color, theme)}${paint(full, "accent", color, theme)}`);
	else {
		out.push(`  ${paint(fullLabel, "bold", color, theme)}`);
		for (const line of commandLines(full, width - 4)) out.push(`    ${paint(line, "accent", color, theme)}`);
	}
	pushWrapped(out, "查你的 Claude Code 日志：", width, 2, color, theme, "bold");
	pushWrapped(out, "把 ./session.jsonl 换成你的文件：", width, 2, color, theme);
	for (const line of commandLines("npx -p @goodali/pi-dispatch session-audit ./session.jsonl --format claude", width - 4)) out.push(`    ${paint(line, "accent", color, theme)}`);
	const install = "pi install npm:@goodali/pi-dispatch";
	const piPrefix = "在 pi 里：";
	const inlinePi = 2 + displayWidth(piPrefix) + displayWidth(install) <= width;
	if (inlinePi) out.push(`  ${paint(piPrefix, "bold", color, theme)}${paint(install, "accent", color, theme)}`);
	else {
		out.push(`  ${paint(piPrefix, "bold", color, theme)}`);
		for (const line of commandLines(install, width - 4)) out.push(`    ${paint(line, "accent", color, theme)}`);
	}
	const dispatch = "然后敲 /dispatch <任务>";
	if (inlinePi) {
		const piCont = 2 + displayWidth(piPrefix);
		out.push(`${" ".repeat(piCont)}${paint(dispatch, "accent", color, theme)}`);
	} else pushWrapped(out, dispatch, width, 4, color, theme, "accent");
}
/** 渲染整段 demo 输出。 */
function renderDemo(opts) {
	const color = opts.color;
	const theme = opts.theme ?? "dark";
	const width = Math.max(28, Math.min(opts.width ?? 80, 100));
	const which = opts.which ?? "both";
	const out = [];
	const tagline = " · 子代理说的，收据说了算";
	if (2 + displayWidth("pi-dispatch") + displayWidth(tagline) <= width) out.push(`  ${paint("pi-dispatch", "bold", color, theme)} ${paint(tagline.trimStart(), "muted", color, theme)}`);
	else out.push(`  ${paint("pi-dispatch", "bold", color, theme)} ${paint("· 收据说了算", "muted", color, theme)}`);
	out.push("");
	if (which === "both") renderComparison(out, width, color, theme);
	else renderFullCase(out, which, width, color, theme);
	renderFooter(out, width, color, theme);
	return out.join("\n");
}
// src/bin/audit-runner.ts
const AUDIT_FORMATS = [
	"codex",
	"claude",
	"pi",
	"pi-session",
	"kimi",
	"minimax",
	"omp",
	"opencode"
];
[...AUDIT_FORMATS];
// src/bin/entry-guard.ts
function isDirectInvocation(argv1, self) {
	if (!argv1) return false;
	try {
		return realpathSync(argv1) === realpathSync(self);
	} catch {
		return false;
	}
}
// src/bin/init.ts
/** 8 个 AuditFormat → 7 个宿主（pi 与 pi-session 都指向 pi 目标）。 */
const MCP_TARGETS = {
	pi: {
		host: "pi",
		configDir: ".pi/agent",
		cliName: "pi"
	},
	"pi-session": {
		host: "pi",
		configDir: ".pi/agent",
		cliName: "pi"
	},
	claude: {
		host: "claude",
		configDir: ".claude.json",
		cliName: "claude"
	},
	codex: {
		host: "codex",
		configDir: ".codex",
		cliName: "codex"
	},
	opencode: {
		host: "opencode",
		configDir: ".config/opencode",
		cliName: "opencode"
	},
	kimi: {
		host: "kimi",
		configDir: ".kimi-code",
		cliName: "kimi"
	},
	minimax: {
		host: "minimax",
		configDir: ".minimax",
		cliName: "minimax"
	},
	omp: {
		host: "omp",
		configDir: ".omp/agent",
		cliName: "omp"
	}
};
const MCP_HOST_ORDER = [
	"pi",
	"claude",
	"codex",
	"opencode",
	"kimi",
	"minimax",
	"omp"
];
const INIT_USAGE = `用法：pi-dispatch init [选项]

不带选项的默认行为：
  PATH 有 pi：装 pi 插件（未装时 pi install npm:@goodali/pi-dispatch）并建 ~/.local/bin/pi-dispatch 软链；
              Skill 由 pi.skills 自带不另拷，MCP 不默认配置。
  PATH 无 pi：仅建 ~/.local/bin/pi-dispatch 软链（指向全局 npm 稳定包根）。

选项：
  --link-cli          建 ~/.local/bin/pi-dispatch 软链（--local 也不改软链位置）
  --mcp <目标>        配置 MCP（可逗号分隔或多次传：8 种格式名或 all；pi 与 pi-session 归一到 pi）
  --skill             拷贝手动 Skill 到 ~/.agents/skills/pi-dispatch-audit/
  --skill-dir <目录>  指定 Skill 目标目录（隐含 --skill；目标文件固定为 <目录>/SKILL.md）
  --local             使用项目级 pi 安装 / project scope（B 组 JSON 三家无项目级路径会跳过）
  --dry-run           只打印将执行的动作，零写文件、零 spawn 安装
  --force             覆盖已有软链目标（普通文件永不覆盖）与不同 MCP/Skill 条目
  -h, --help          显示这段说明

退出码：0 全成功或纯跳过；1 有失败项；2 参数/用法错误（零写盘）。`;
function flagErrorReason$1(error) {
	const message = error instanceof Error ? error.message : String(error);
	const unknown = /Unknown option '([^']+)'/.exec(message);
	if (unknown) return `不认识的选项：${unknown[1]}`;
	const missing = /Option '([^']+)' argument missing/.exec(message);
	if (missing) return `选项缺参数：${missing[1]}`;
	return `参数写法不认识：${message.split("\n")[0] || message}`;
}
function parseInitArgs(argv) {
	try {
		const parsed = parseArgs({
			args: argv,
			allowPositionals: false,
			options: {
				"link-cli": {
					type: "boolean",
					default: false
				},
				mcp: {
					type: "string",
					multiple: true
				},
				skill: {
					type: "boolean",
					default: false
				},
				"skill-dir": { type: "string" },
				local: {
					type: "boolean",
					default: false
				},
				"dry-run": {
					type: "boolean",
					default: false
				},
				force: {
					type: "boolean",
					default: false
				},
				help: {
					type: "boolean",
					short: "h",
					default: false
				}
			}
		});
		return {
			ok: true,
			values: {
				linkCli: parsed.values["link-cli"] === true,
				...parsed.values.mcp !== void 0 ? { mcp: parsed.values.mcp } : {},
				skill: parsed.values.skill === true,
				...parsed.values["skill-dir"] !== void 0 ? { skillDir: parsed.values["skill-dir"] } : {},
				local: parsed.values.local === true,
				dryRun: parsed.values["dry-run"] === true,
				force: parsed.values.force === true,
				help: parsed.values.help === true
			}
		};
	} catch (error) {
		return {
			ok: false,
			error: flagErrorReason$1(error)
		};
	}
}
/** --mcp 取值归一与去重（pi-session → pi）；非法值放 invalid 交回，由调用方退 2 且不写盘。 */
function normalizeMcpTargets(values, installedHosts = []) {
	const tokens = (values || []).flatMap((v) => v.split(",").map((part) => part.trim())).filter(Boolean);
	for (const token of tokens) if (token !== "all" && !AUDIT_FORMATS.includes(token)) return {
		targets: [],
		invalid: token
	};
	const hosts = [];
	for (const token of tokens) if (token === "all") {
		for (const host of installedHosts) if (!hosts.includes(host)) hosts.push(host);
	} else {
		const mapped = MCP_TARGETS[token].host;
		if (!hosts.includes(mapped)) hosts.push(mapped);
	}
	return { targets: hosts };
}
/** 检测已安装的 7 个宿主（CLI 在 PATH 或对应配置目录/文件存在），供 --mcp all 展开。 */
function detectInstalledHosts(pathEnv, home, deps) {
	const binCheck = deps?.commandInPath || commandInPath;
	const exists = deps?.exists || existsSync;
	return MCP_HOST_ORDER.filter((host) => {
		const spec = MCP_TARGETS[host];
		return binCheck(spec.cliName, pathEnv) || exists(join(home, spec.configDir));
	});
}
function commandInPath(name, pathEnv) {
	if (pathEnv === "") return false;
	for (const dir of pathEnv.split(":")) {
		if (dir === "") continue;
		try {
			accessSync(join(dir, name), constants.X_OK);
			return true;
		} catch {}
	}
	return false;
}
function isNpxCachePath(path) {
	return path.split(/[\\/]+/).includes("_npx");
}
/** 长期包根只允许 pi 托管根或全局 npm 根；含 _npx 的路径一律拒绝写进软链/MCP。 */
function resolveStablePkgRoot(req, exists = existsSync) {
	const root = req.mode === "pi-managed" ? req.local ? join(req.cwd, ".pi", "npm", "node_modules", "@goodali", "pi-dispatch") : join(req.home, ".pi", "agent", "npm", "node_modules", "@goodali", "pi-dispatch") : req.npmRootG !== "" ? join(req.npmRootG, "@goodali", "pi-dispatch") : "";
	if (root === "") return { error: "npm root -g 为空，无法定位全局 npm 稳定目录" };
	if (isNpxCachePath(root)) return { error: `_npx 缓存路径不能作为长期包根写入软链或 MCP：${root}` };
	if (req.mode === "pi-managed") {
		if (!exists(join(root, "package.json"))) return {
			root,
			install: "pi"
		};
		return { root };
	}
	if (req.currentPkgRoot !== void 0 && isNpxCachePath(req.currentPkgRoot) || !exists(join(root, "package.json"))) return {
		root,
		install: "npm-global"
	};
	return { root };
}
/** --link-cli 路径计划：软链恒在 ~/.local/bin/pi-dispatch（--local 不改位置）。 */
function planCliLink(home, stablePkgRoot) {
	return {
		linkPath: join(home, ".local", "bin", "pi-dispatch"),
		target: join(stablePkgRoot, "dist", "pi-dispatch.js")
	};
}
/** A 组官方 CLI 的 mcp add argv（不含可执行文件本身；默认 claude -s user、opencode --global）。 */
function buildMcpAddArgv(host, opts) {
	const nodePath = opts.nodePath || process.execPath;
	const mcpJsPath = opts.mcpJsPath;
	const local = opts.local === true;
	if (host === "pi") {
		if (local) return {
			command: "pi",
			args: [
				"mcp",
				"add",
				"pi-dispatch",
				"-l",
				"--",
				nodePath,
				mcpJsPath
			]
		};
		return {
			command: "pi",
			args: [
				"mcp",
				"add",
				"pi-dispatch",
				"--",
				nodePath,
				mcpJsPath
			]
		};
	}
	if (host === "claude") return {
		command: "claude",
		args: [
			"mcp",
			"add",
			"pi-dispatch",
			"-s",
			local ? "project" : "user",
			"--",
			nodePath,
			mcpJsPath
		]
	};
	if (host === "codex") return {
		command: "codex",
		args: [
			"mcp",
			"add",
			"pi-dispatch",
			"--",
			nodePath,
			mcpJsPath
		]
	};
	if (local) return {
		command: "opencode",
		args: [
			"mcp",
			"add",
			"pi-dispatch",
			"--",
			nodePath,
			mcpJsPath
		]
	};
	return {
		command: "opencode",
		args: [
			"mcp",
			"add",
			"pi-dispatch",
			"--global",
			"--",
			nodePath,
			mcpJsPath
		]
	};
}
function buildMcpRemoveArgv(host, opts = {}) {
	const local = opts.local === true;
	if (host === "pi") return local ? {
		command: "pi",
		args: [
			"mcp",
			"remove",
			"pi-dispatch",
			"-l"
		]
	} : {
		command: "pi",
		args: [
			"mcp",
			"remove",
			"pi-dispatch"
		]
	};
	if (host === "claude") return {
		command: "claude",
		args: [
			"mcp",
			"remove",
			"pi-dispatch",
			"-s",
			local ? "project" : "user"
		]
	};
	return {
		command: host,
		args: [
			"mcp",
			"remove",
			"pi-dispatch"
		]
	};
}
/** 手动配置片段（CLI 不在 PATH 时打印给用户）。opencode 用顶层 mcp 而非 mcpServers。 */
function manualMcpSnippet(host, nodePath, mcpJsPath) {
	if (host === "opencode") return JSON.stringify({ mcp: { "pi-dispatch": {
		type: "local",
		command: [nodePath, mcpJsPath],
		enabled: true
	} } }, null, 2);
	return JSON.stringify({ mcpServers: { "pi-dispatch": {
		command: nodePath,
		args: [mcpJsPath]
	} } }, null, 2);
}
function mcpMergeError(code, message) {
	return Object.assign(new Error(message), { code });
}
/** B 组安全 JSON 合并：只动 mcpServers["pi-dispatch"]，其余键保留；坏 JSON / 冲突未 force 抛错。 */
function mergeMcpServerJson(rawText, entry, opts = {}) {
	if (rawText === null) return {
		text: JSON.stringify({ mcpServers: { "pi-dispatch": entry } }, null, 2) + "\n",
		action: "create"
	};
	let parsed;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		throw mcpMergeError("INVALID_JSON", "原配置 JSON 解析失败，拒绝写入");
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw mcpMergeError("INVALID_JSON", "原配置顶层不是 JSON 对象，拒绝写入");
	const rootObj = parsed;
	const rawServers = rootObj.mcpServers;
	if (rawServers !== void 0 && (rawServers === null || typeof rawServers !== "object" || Array.isArray(rawServers))) throw mcpMergeError("INVALID_JSON", "原配置 mcpServers 字段不是对象，拒绝写入");
	const serversObj = rawServers || {};
	const hasExisting = Object.hasOwn(serversObj, "pi-dispatch");
	if (hasExisting && isDeepStrictEqual(serversObj["pi-dispatch"], entry)) return {
		text: rawText,
		action: "unchanged"
	};
	if (hasExisting && !opts.force) throw mcpMergeError("ALREADY_EXISTS", "已存在不同的 pi-dispatch 配置，加 --force 才覆盖");
	const indent = rawText.includes("	") ? "	" : 2;
	const next = {
		...rootObj,
		mcpServers: {
			...serversObj,
			"pi-dispatch": entry
		}
	};
	return {
		text: JSON.stringify(next, null, indent) + "\n",
		action: "merge"
	};
}
/** 源码态（src/bin）与打包态（dist/*.js）都能找到 SKILL.md。 */
function resolveSkillSource(exists = existsSync, baseUrl = import.meta.url) {
	return [fileURLToPath(new URL("../skills/pi-dispatch-audit/SKILL.md", baseUrl)), fileURLToPath(new URL("../../skills/pi-dispatch-audit/SKILL.md", baseUrl))].find((p) => exists(p));
}
function runInit(argv, deps = {}) {
	const log = deps.log || ((line) => console.log(line));
	const errLog = deps.errLog || ((line) => console.error(line));
	const parsed = parseInitArgs(argv);
	if (!parsed.ok) {
		errLog(`pi-dispatch init: ${parsed.error}`);
		errLog("全部选项：pi-dispatch init --help");
		return 2;
	}
	const values = parsed.values;
	const home = deps.home || deps.env?.HOME || homedir();
	const cwd = deps.cwd || process.cwd();
	const pathEnv = deps.env?.PATH || process.env.PATH || "";
	const env = {
		...process.env,
		...deps.env,
		HOME: home,
		PATH: pathEnv
	};
	const platform = deps.platform || process.platform;
	const dryRun = values.dryRun;
	const installedHosts = detectInstalledHosts(pathEnv, home);
	const norm = normalizeMcpTargets(values.mcp, installedHosts);
	if (norm.invalid !== void 0 || values.mcp !== void 0 && norm.targets.length === 0) {
		const bad = norm.invalid || (values.mcp || []).join(",");
		errLog(`pi-dispatch init: --mcp 只认 ${[...AUDIT_FORMATS, "all"].join("|")}：${bad}`);
		return 2;
	}
	if (values.help) {
		log(INIT_USAGE);
		return 0;
	}
	const wantSkill = values.skill || values.skillDir !== void 0;
	const isBare = !values.linkCli && values.mcp === void 0 && !wantSkill;
	const succeeded = [];
	const skipped = [];
	const failed = [];
	const undo = [];
	const spawnOpts = {
		encoding: "utf8",
		env
	};
	let cachedNpmRoot = deps.npmRootG;
	const getNpmRootG = () => {
		if (cachedNpmRoot !== void 0) return cachedNpmRoot;
		const r = spawnSync("npm", ["root", "-g"], spawnOpts);
		cachedNpmRoot = r.status === 0 && typeof r.stdout === "string" ? r.stdout.trim() : "";
		return cachedNpmRoot;
	};
	const piManagedPkgJson = (root) => join(root, "package.json");
	const piLocalRoot = join(cwd, ".pi", "npm", "node_modules", "@goodali", "pi-dispatch");
	const piGlobalRoot = join(home, ".pi", "agent", "npm", "node_modules", "@goodali", "pi-dispatch");
	const piManagedTargetRoot = values.local ? piLocalRoot : piGlobalRoot;
	let preferPiRoot = false;
	if (isBare && commandInPath("pi", pathEnv)) {
		preferPiRoot = true;
		log("检测到 pi CLI：配置 pi 托管插件与 CLI 软链（Skill 由 pi.skills 自带，不默认拷 Skill、不默认配 MCP）");
		if (existsSync(piManagedPkgJson(piManagedTargetRoot))) skipped.push("pi 插件已安装，跳过 pi install");
		else {
			const installArgv = values.local ? [
				"install",
				"npm:@goodali/pi-dispatch",
				"-l"
			] : ["install", "npm:@goodali/pi-dispatch"];
			if (dryRun) log(`[dry-run] pi ${installArgv.join(" ")}`);
			else {
				const r = spawnSync("pi", installArgv, spawnOpts);
				if (r.status !== 0) failed.push(`pi install npm:@goodali/pi-dispatch 失败：${(r.stderr || r.stdout || "").trim()}`);
				else {
					succeeded.push("pi install npm:@goodali/pi-dispatch");
					undo.push(`pi remove npm:@goodali/pi-dispatch${values.local ? " -l" : ""}`);
				}
			}
		}
	} else if (isBare) log("未检测到 pi CLI，仅配置 CLI");
	const needLink = isBare || values.linkCli;
	let stableRoot;
	if (needLink || norm.targets.length > 0) {
		const piRootAlready = existsSync(piManagedPkgJson(piManagedTargetRoot));
		const mode = preferPiRoot || piRootAlready ? "pi-managed" : "npm-global";
		const decision = resolveStablePkgRoot({
			mode,
			local: values.local,
			home,
			cwd,
			npmRootG: mode === "npm-global" ? getNpmRootG() : ""
		}, existsSync);
		if (decision.root === void 0) failed.push(decision.error);
		else {
			stableRoot = decision.root;
			if (decision.install === "npm-global") {
				const installArgv = [
					"i",
					"-g",
					"@goodali/pi-dispatch"
				];
				if (dryRun) log(`[dry-run] npm ${installArgv.join(" ")}`);
				else {
					const r = spawnSync("npm", installArgv, spawnOpts);
					if (r.status !== 0) {
						failed.push(`npm i -g @goodali/pi-dispatch 失败：${(r.stderr || "").trim()}`);
						stableRoot = void 0;
					} else {
						succeeded.push("npm i -g @goodali/pi-dispatch");
						undo.push("npm rm -g @goodali/pi-dispatch");
					}
				}
			}
		}
		if (stableRoot !== void 0 && isNpxCachePath(stableRoot)) {
			failed.push(`拒绝把 _npx 缓存路径写入软链或 MCP：${stableRoot}`);
			stableRoot = void 0;
		}
	}
	if (needLink) {
		if (platform === "win32") {
			skipped.push("--link-cli：win32 不自动建软链（请用 npm i -g 提供的 bin）");
			log("win32 平台不自动建软链，请直接使用 npm i -g @goodali/pi-dispatch 安装的 bin");
		} else if (stableRoot === void 0) skipped.push("--link-cli：无可用稳定包根，跳过软链");
		else {
			const { linkPath, target } = planCliLink(home, stableRoot);
			const binDir = dirname(linkPath);
			if (dryRun) {
				log(`[dry-run] ln -s ${target} ${linkPath}`);
				skipped.push(`--link-cli（dry-run 未写入）：${linkPath} -> ${target}`);
			} else {
				let existing;
				try {
					existing = lstatSync(linkPath);
				} catch {
					existing = void 0;
				}
				if (existing !== void 0 && !existing.isSymbolicLink()) failed.push(`软链位置已是普通文件，拒绝覆盖（即使 --force）：${linkPath}`);
				else {
					let proceed = true;
					if (existing !== void 0 && existing.isSymbolicLink()) {
						if (resolve(binDir, readlinkSync(linkPath)) === resolve(target)) {
							skipped.push(`--link-cli：软链已指向目标，幂等跳过（${linkPath}）`);
							proceed = false;
						} else if (!values.force) {
							skipped.push(`--link-cli：已存在指向别处的软链，未加 --force 不动（${linkPath}）`);
							proceed = false;
						} else unlinkSync(linkPath);
					}
					if (proceed) {
						mkdirSync(binDir, { recursive: true });
						try {
							symlinkSync(target, linkPath);
						} catch (error) {
							failed.push(`创建软链失败：${linkPath} -> ${target}（${error.message}）`);
						}
						try {
							accessSync(target, constants.X_OK);
							succeeded.push(`软链 ${linkPath} -> ${target}`);
							undo.push(`rm ${linkPath}`);
						} catch {
							failed.push(`软链目标不可执行或不存在（accessSync X_OK 未过）：${target}`);
						}
					}
				}
			}
		}
	}
	if (needLink && platform !== "win32") {
		const localBin = join(home, ".local", "bin");
		if (!pathEnv.split(":").includes(localBin)) log("export PATH=\"$HOME/.local/bin:$PATH\"");
	}
	const nodePath = deps.nodePath || process.execPath;
	if (stableRoot !== void 0 && !isNpxCachePath(stableRoot)) {
		const mcpJsPath = join(stableRoot, "dist", "mcp.js");
		for (const host of norm.targets) {
			if (host === "codex" && values.local) log("codex MCP 仅全局配置，按全局写入");
			if (host === "pi" || host === "claude" || host === "codex" || host === "opencode") {
				if (!commandInPath(host, pathEnv)) {
					skipped.push(`${host} MCP：跳过：未找到命令 ${host}`);
					log(`未找到 ${host} 命令，跳过官方 mcp add。可手动写入以下配置片段：\n${manualMcpSnippet(host, nodePath, mcpJsPath)}`);
					continue;
				}
				const add = buildMcpAddArgv(host, {
					local: values.local,
					nodePath,
					mcpJsPath
				});
				if (dryRun) {
					if (values.force) {
						const rm = buildMcpRemoveArgv(host, { local: values.local });
						log(`[dry-run] ${rm.command} ${rm.args.join(" ")}`);
					}
					log(`[dry-run] ${add.command} ${add.args.join(" ")}`);
					skipped.push(`${host} MCP（dry-run 未执行）`);
					continue;
				}
				if (values.force) {
					const rm = buildMcpRemoveArgv(host, { local: values.local });
					spawnSync(rm.command, rm.args, spawnOpts);
				}
				const r = spawnSync(add.command, add.args, spawnOpts);
				if (r.status !== 0) failed.push(`${host} MCP add 退出码 ${r.status}：${(r.stderr || r.stdout || "").trim()}`);
				else {
					succeeded.push(`${host} MCP 已配置`);
					const undoRm = buildMcpRemoveArgv(host, { local: values.local });
					undo.push(`${undoRm.command} ${undoRm.args.join(" ")}`);
				}
				continue;
			}
			if (values.local) {
				skipped.push(`${host} MCP：--local 跳过（项目级 MCP 路径未核实）`);
				continue;
			}
			if (host === "kimi" && !existsSync(join(home, ".kimi-code")) && existsSync(join(home, ".kimi"))) {
				skipped.push("kimi MCP：存在旧 .kimi 目录但无 .kimi-code，不猜路径，跳过");
				continue;
			}
			const relPath = host === "kimi" ? ".kimi-code/mcp.json" : host === "minimax" ? ".minimax/mcp.json" : ".omp/agent/mcp.json";
			const entry = host === "minimax" ? {
				type: "stdio",
				command: nodePath,
				args: [mcpJsPath],
				enabled: true
			} : {
				command: nodePath,
				args: [mcpJsPath]
			};
			const filePath = join(home, relPath);
			let rawText = null;
			try {
				rawText = existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
			} catch (error) {
				failed.push(`${host} MCP 读取失败：${error.message}`);
				continue;
			}
			try {
				const merged = mergeMcpServerJson(rawText, entry, { force: values.force });
				if (merged.action === "unchanged") {
					skipped.push(`${host} MCP：配置已一致，跳过写盘`);
					continue;
				}
				if (dryRun) {
					log(`[dry-run] 写入 ${filePath}（${merged.action}）`);
					skipped.push(`${host} MCP（dry-run 未写盘）`);
					continue;
				}
				mkdirSync(dirname(filePath), { recursive: true });
				if (rawText !== null) copyFileSync(filePath, `${filePath}.bak-pi-dispatch`);
				const tmpPath = `${filePath}.tmp-${process.pid}`;
				writeFileSync(tmpPath, merged.text, "utf8");
				renameSync(tmpPath, filePath);
				succeeded.push(`${host} MCP 已合并到 ${filePath}`);
				undo.push(`编辑或移除 ${filePath} 中的 mcpServers["pi-dispatch"]（备份：${filePath}.bak-pi-dispatch）`);
			} catch (error) {
				failed.push(`${host} MCP 未写入：${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
	if (wantSkill) {
		const source = resolveSkillSource(existsSync, import.meta.url);
		const skillDir = values.skillDir || join(home, ".agents", "skills", "pi-dispatch-audit");
		const dest = join(skillDir, "SKILL.md");
		const piPkgInstalled = existsSync(piManagedPkgJson(piGlobalRoot));
		log("提示：pi 包已通过 pi.skills 自带 pi-dispatch-audit Skill；手动拷贝同名目录可能触发 pi 同名 Skill 先到先得告警");
		if (piPkgInstalled && (skillDir.startsWith(join(home, ".agents", "skills")) || skillDir.startsWith(join(home, ".pi")))) log("提醒：目标目录在 ~/.agents/skills 或 ~/.pi 下且 pi 包已装，pi 可能出现同名 Skill 先到先得提醒");
		if (source === void 0) failed.push("找不到包内 skills/pi-dispatch-audit/SKILL.md 源文件");
		else {
			const srcBuf = readFileSync(source);
			let destBuf;
			try {
				destBuf = readFileSync(dest);
			} catch {
				destBuf = void 0;
			}
			if (destBuf !== void 0 && destBuf.equals(srcBuf)) skipped.push(`Skill 内容已一致，跳过（${dest}）`);
			else if (destBuf !== void 0 && !values.force) skipped.push(`Skill 目标已存在且内容不同，未加 --force 不覆盖（${dest}）`);
			else if (dryRun) {
				log(`[dry-run] copy ${source} -> ${dest}`);
				skipped.push(`Skill（dry-run 未写入）：${dest}`);
			} else {
				mkdirSync(dirname(dest), { recursive: true });
				writeFileSync(dest, srcBuf);
				succeeded.push(`Skill 已写入 ${dest}`);
				undo.push(`rm ${dest}`);
			}
		}
	}
	log("\n=== init summary ===");
	log(`成功项（${succeeded.length}）：${succeeded.length ? succeeded.map((s) => `\n  - ${s}`).join("") : " 无"}`);
	log(`跳过项（${skipped.length}）：${skipped.length ? skipped.map((s) => `\n  - ${s}`).join("") : " 无"}`);
	log(`失败项（${failed.length}）：${failed.length ? failed.map((s) => `\n  - ${s}`).join("") : " 无"}`);
	log(`撤销命令：${undo.length ? undo.map((s) => `\n  ${s}`).join("") : " 无（未做持久变更）"}`);
	return failed.length > 0 ? 1 : 0;
}
if (/(?:^|[\\/])init\.(?:ts|js)$/.test(process.argv[1] ?? "") && isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) process.exitCode = runInit(process.argv.slice(2));
// src/bin/pi-dispatch.ts
const USAGE = `用法：pi-dispatch <子命令> [选项]

  demo                       一屏对比：内置老实与谎报两份样例，判词由审计引擎现场算出
  audit                      审一份会话日志（省略文件或 --format 时自动识别；参数与离线审计 CLI 相同）
  mcp                        启动 stdio MCP server（工具 audit_session，stdio 由本进程直接继承）
  init                       非交互安装与配置（--link-cli / --mcp / --skill / --local / --dry-run / --force）
  --case <both|liar|honest>  默认 both 一屏对比；liar / honest 看该样张的完整判词卡
  --width <48..100>          排版宽度（默认终端宽度，认不到或窄于 48 列时自动收窄）
  --theme <dark|light>       配色主题（默认 dark；浅色终端配 light）
  --color / --no-color       强制开关颜色（默认 TTY 且未设 NO_COLOR 时开）
  --json                     把样张的真实审计结果原样输出为 JSON（不画卡）
  -h, --help                 显示这段说明

示例：
  npx @goodali/pi-dispatch demo
  npx @goodali/pi-dispatch demo --case honest --theme light
  npx @goodali/pi-dispatch demo --json`;
const CASES = [
	"both",
	"liar",
	"honest"
];
const THEMES = ["dark", "light"];
function flagErrorReason(error) {
	const message = error instanceof Error ? error.message : String(error);
	const unknown = /Unknown option '([^']+)'/.exec(message);
	if (unknown) return `不认识的选项：${unknown[1]}`;
	const missing = /Option '([^']+)' argument missing/.exec(message);
	if (missing) return `选项缺参数：${missing[1]}`;
	return `参数写法不认识：${message.split("\n")[0] ?? message}`;
}
function parse(argv, isTty, env) {
	let values;
	let positionals;
	try {
		const parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			options: {
				help: {
					type: "boolean",
					short: "h",
					default: false
				},
				color: {
					type: "boolean",
					default: false
				},
				"no-color": {
					type: "boolean",
					default: false
				},
				case: { type: "string" },
				width: { type: "string" },
				theme: { type: "string" },
				json: {
					type: "boolean",
					default: false
				}
			}
		});
		values = parsed.values;
		positionals = parsed.positionals;
	} catch (error) {
		return { error: flagErrorReason(error) };
	}
	if (values.help === true) return {
		help: true,
		color: false,
		which: "both",
		theme: "dark",
		json: false
	};
	const command = positionals[0] ?? "demo";
	if (command !== "demo") return { error: `未知子命令：${command}（可用子命令：demo、audit、mcp、init）` };
	if (positionals.length > 1) return { error: `多余的参数：${positionals.slice(1).join(" ")}` };
	const which = values.case ?? "both";
	if (!CASES.includes(which)) return { error: `--case 只认 both|liar|honest：${values.case}` };
	let width;
	if (values.width !== void 0) {
		const n = Number(values.width);
		if (!Number.isInteger(n) || n < 48 || n > 100) return { error: `--width 需要 48..100 的整数：${values.width}` };
		width = n;
	}
	const theme = values.theme ?? "dark";
	if (!THEMES.includes(theme)) return { error: `--theme 只认 dark|light：${values.theme}` };
	if (values.color === true && values["no-color"] === true) return { error: "--color 和 --no-color 只能给一个" };
	return {
		help: false,
		color: values["no-color"] === true ? false : values.color === true ? true : isTty && (env.NO_COLOR ?? "") === "",
		which,
		theme,
		json: values.json === true,
		...width !== void 0 ? { width } : {}
	};
}
function runAuditPassthrough(args) {
	const isTs = import.meta.url.endsWith(".ts");
	const script = new URL(isTs ? "./session-audit.ts" : "./session-audit.js", import.meta.url);
	const argv = isTs ? [
		"--experimental-strip-types",
		fileURLToPath(script),
		...args
	] : [fileURLToPath(script), ...args];
	return spawnSync(process.execPath, argv, {
		stdio: "inherit",
		env: process.env
	}).status ?? 2;
}
async function runMcpPassthrough() {
	const isTs = import.meta.url.endsWith(".ts");
	const script = new URL(isTs ? "./mcp.ts" : "./mcp.js", import.meta.url);
	const argv = isTs ? ["--experimental-strip-types", fileURLToPath(script)] : [fileURLToPath(script)];
	return await new Promise((resolve) => {
		const child = spawn(process.execPath, argv, {
			stdio: "inherit",
			env: process.env
		});
		const forward = (signal) => {
			child.kill(signal);
		};
		process.on("SIGINT", forward);
		process.on("SIGTERM", forward);
		const cleanup = () => {
			process.off("SIGINT", forward);
			process.off("SIGTERM", forward);
		};
		child.on("error", (error) => {
			cleanup();
			console.error(error.message);
			resolve(1);
		});
		child.on("close", (code) => {
			cleanup();
			resolve(code ?? 1);
		});
	});
}
async function main(argv) {
	if (argv[0] === "audit") return runAuditPassthrough(argv.slice(1));
	if (argv[0] === "mcp") return await runMcpPassthrough();
	if (argv[0] === "init") return runInit(argv.slice(1));
	const stdout = process.stdout;
	const parsed = parse(argv, Boolean(stdout.isTTY), process.env);
	if ("error" in parsed) {
		console.error(`pi-dispatch: ${parsed.error}`);
		console.error("示例：pi-dispatch demo --width 64");
		console.error("全部选项：pi-dispatch --help");
		return 2;
	}
	if (parsed.help) {
		console.log(USAGE);
		return 0;
	}
	if (parsed.json) {
		console.log(JSON.stringify(demoJson(parsed.which), null, 2));
		return 0;
	}
	const terminalWidth = stdout.isTTY && typeof stdout.columns === "number" && stdout.columns > 0 ? stdout.columns : 80;
	console.log(renderDemo({
		color: parsed.color,
		which: parsed.which,
		width: parsed.width ?? terminalWidth,
		theme: parsed.theme
	}));
	return 0;
}
main(process.argv.slice(2)).then((code) => {
	process.exitCode = code;
}).catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 2;
});
export {};
