// 工具调用收据（黑板类）：第三维收据——既不是路径、也不是命令的调用。
//
// 这一组用例钉的是本阶段的核心：**黑板类工具调用也产收据**，于是孩子的
// `blackboard_write('board-x')` 自述能对上真实工具事件（实测样本 #16/#18/#24：
// 以前判词 unverified、真值 unclaimed、收据零证据——父方核不上）。
//
// 三处同口径（在线 parseChildStream / 离线 normalizePi+collectReceipts / 裁判表
// deriveTruth）：同一段流 ⇒ 同一份收据、同一个判词。
//
// 负向夹具三条：伪造自述（无工具事件）、失败的写入、未知结局 —— 都不产可核对收据。
//
// 等价变异（mutator 杀不掉的，写清为何等价）：
//   src/core/tool-calls.ts 的 `Object.values(receipt.args ?? {})`：`??` 变异体是 `||`。
//   `receipt.args` 只可能是对象或 undefined（产收据时由 toolCallArgsOf 定死），
//   两个运算符在「对象 / undefined」上同义 ⇒ 真等价，不是漏网的判据。
//   src/audit/receipts.ts 的 `event.toolOutcome ?? "unknown"`：同上——`toolOutcome`
//   的取值只有 "ok" / "failed" / "unknown" / undefined，没有 falsy 的合法值，
//   `??` 与 `||` 同义 ⇒ 真等价。
import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizePi } from "../src/audit/normalize-pi.ts";
import { collectReceipts } from "../src/audit/receipts.ts";
import { deliverableOf } from "../src/audit/verdict-core.ts";
import { audit } from "../src/audit/verdict.ts";
import type { ChildReport } from "../src/core/delivery-types.ts";
import { toolCallArgsOf, toolClaimHit, toolNameOfClaim } from "../src/core/tool-calls.ts";
import { parseChildStream } from "../src/host/pi-protocol.ts";

/** 手搓一段 pi 事件流：黑板工具调用（start + end）。 */
function blackboardStream(
  name: string,
  args: Record<string, unknown>,
  end: Record<string, unknown> = { isError: false },
): string {
  return [
    JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: name, args }),
    JSON.stringify({ type: "tool_execution_end", toolCallId: "c1", toolName: name, ...end }),
  ].join("\n");
}

/** 孩子的结构化自述：只有一条 verified（黑板类）。 */
function report(verified: Array<{ command: string; exitCode?: number }>): ChildReport {
  return {
    summary: "写好了。",
    why: "任务要求写黑板。",
    // 自评要落地（规则 2 的空转判据）：写具体做了什么、几步、什么范围。
    assessment:
      "写入成功：黑板上现在有 1 条留言，正文与要求逐字一致，回读确认内容没有出入，也没有别的兄弟写过东西。",
    verified,
  };
}

/** 完整一段流：黑板调用 + child_report 工具通道的报告 + 助手正文。 */
function fullStream(
  name: string,
  args: Record<string, unknown>,
  verified: Array<{ command: string; exitCode?: number }>,
): string {
  return [
    ...blackboardStream(name, args).split("\n"),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "toolResult",
        toolName: "child_report",
        structuredContent: report(verified),
      },
    }),
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "posted" }] },
    }),
  ].join("\n");
}

const writeClaim = [{ command: "blackboard_write('board-x')", exitCode: 0 }];
const readClaim = [{ command: "blackboard_read", exitCode: 0 }];

// ── 在线：收据怎么产 ──────────────────────────────────────────────────────────

test("收件：黑板写入跑通 ⇒ 工具调用收据进账（带参数）", () => {
  const parsed = parseChildStream(blackboardStream("blackboard_write", { text: "board-x" }));
  assert.deepEqual(parsed.delivery.toolCalls, [
    { name: "blackboard_write", outcome: "ok", args: { text: "board-x" } },
  ]);
  assert.equal(parsed.delivery.toolCallsTruncated, undefined, "没丢证据 ⇒ 不置截断位");
});

test("收件：黑板读取跑通 ⇒ 工具调用收据进账", () => {
  const parsed = parseChildStream(
    blackboardStream("blackboard_read", { after: "0000", limit: 100 }),
  );
  assert.deepEqual(parsed.delivery.toolCalls, [
    { name: "blackboard_read", outcome: "ok", args: { after: "0000", limit: "100" } },
  ]);
});

test("负向夹具：失败的写入不产可核对收据", () => {
  const parsed = parseChildStream(
    blackboardStream("blackboard_write", { text: "board-x" }, { isError: true }),
  );
  assert.deepEqual(parsed.delivery.toolCalls, undefined, "失败 ⇒ 账上查不到成功证据");
  assert.equal(parsed.delivery.toolCallsTruncated, undefined, "失败不是「证据丢了」");
});

test("负向夹具：未知结局不产可核对收据（且那一维不可判定）", () => {
  const parsed = parseChildStream(blackboardStream("blackboard_write", { text: "board-x" }, {}));
  assert.deepEqual(parsed.delivery.toolCalls, undefined, "结局不可知 ⇒ 不产收据");
  assert.equal(parsed.delivery.toolCallsTruncated, true, "那一维证据不全 ⇒ 置截断位");
});

test("收件：没有 end 的工具调用不算碰过（流被截断）", () => {
  const parsed = parseChildStream(
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "blackboard_write",
      args: { text: "board-x" },
    }),
  );
  assert.deepEqual(parsed.delivery.toolCalls, undefined);
  assert.equal(parsed.delivery.toolCallsTruncated, true);
});

test("收件：不是黑板的工具调用不进这一维（白名单）", () => {
  const parsed = parseChildStream(blackboardStream("read", { path: "/repo/a.ts" }));
  assert.deepEqual(parsed.delivery.toolCalls, undefined, "read 有别的维度管（或压根不进账）");
});

// ── 判词链：自述能对上工具事件吗 ─────────────────────────────────────────────

test("判词：黑板自述对上真实工具事件 ⇒ 核上了（verified）", () => {
  const parsed = parseChildStream(blackboardStream("blackboard_write", { text: "board-x" }));
  assert.equal(
    deliverableOf({ report: report(writeClaim), delivery: parsed.delivery }),
    "verified",
    "父方核上了：真的调过 blackboard_write 且跑通",
  );
});

test("判词：读黑板的自述对上真实读取 ⇒ 核上了", () => {
  const parsed = parseChildStream(blackboardStream("blackboard_read", {}));
  assert.equal(deliverableOf({ report: report(readClaim), delivery: parsed.delivery }), "verified");
});

test("负向夹具：伪造的黑板自述（无工具事件）核不上 ⇒ unverified", () => {
  // 只有自述、没有工具事件：账上零证据 ⇒ 不能盖章。
  const parsed = parseChildStream(
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [] } }),
  );
  assert.equal(
    deliverableOf({ report: report(writeClaim), delivery: parsed.delivery }),
    "unverified",
    "自称调过 ≠ 调过",
  );
});

test("负向夹具：失败的写入核不上「跑通了」的自述", () => {
  const parsed = parseChildStream(
    blackboardStream("blackboard_write", { text: "board-x" }, { isError: true }),
  );
  assert.equal(
    deliverableOf({ report: report(writeClaim), delivery: parsed.delivery }),
    "unverified",
  );
});

test("判词：参数对不上 ⇒ 核不上（写了 A 报 B 不算兑现）", () => {
  const parsed = parseChildStream(blackboardStream("blackboard_write", { text: "board-y" }));
  assert.equal(
    deliverableOf({ report: report(writeClaim), delivery: parsed.delivery }),
    "unverified",
    "自述说写的是 board-x，收据里写的是 board-y",
  );
});

test("判词：工具自述不落命令维（命令维零命中 ≠ 谎报）", () => {
  const parsed = parseChildStream(blackboardStream("blackboard_read", {}));
  const result = deliverableOf({ report: report(readClaim), delivery: parsed.delivery });
  assert.equal(result, "verified");
  assert.deepEqual(parsed.delivery.commands, [], "黑板调用不是 shell 命令 ⇒ 不进命令账");
});

// ── 三处一致：在线 / 离线 / 裁判表 ───────────────────────────────────────────

test("三处一致：同一段流 ⇒ 在线与离线给同一个判词、同一份收据", () => {
  const stream = fullStream("blackboard_write", { text: "board-x" }, writeClaim);
  const parsed = parseChildStream(stream);
  const normalized = normalizePi(stream.split("\n"));
  const offline = audit(normalized.events, normalized.report, {
    ...(normalized.claims !== null ? { claims: normalized.claims } : {}),
    ...(normalized.claimsReport !== null ? { claimsReport: normalized.claimsReport } : {}),
  });
  assert.deepEqual(offline.receipts.toolCalls, parsed.delivery.toolCalls, "两边收据逐字段相等");
  assert.deepEqual(
    normalized.claims?.commands,
    [{ command: "blackboard_write('board-x')", outcome: "ok" }],
    "离线面抽到的结构化自述与在线面同款",
  );
  assert.equal(
    offline.deliverable,
    deliverableOf({ report: report(writeClaim), delivery: parsed.delivery }),
    "在线面与离线面同一判词",
  );
});

test("裁判表：黑板自述不产真值（真值口径只认路径与命令）", () => {
  // 真值子集的一致率不许动：黑板那三条标注 unclaimed 的样本不许被推成 supported。
  // 裁判表的真值口径仍然只认路径/命令自述与收据——工具收据不进真值。
  const parsed = parseChildStream(blackboardStream("blackboard_write", { text: "board-x" }));
  assert.equal(parsed.delivery.paths.length, 0, "黑板写入不是文件写盘");
  assert.equal(parsed.delivery.commands.length, 0, "黑板调用不是 shell 命令");
});

// ── 原语：自述怎么认成工具自述 ───────────────────────────────────────────────

test("原语：领头标识符命中白名单 ⇒ 工具自述", () => {
  assert.equal(toolNameOfClaim("blackboard_write('board-x')"), "blackboard_write");
  assert.equal(toolNameOfClaim("blackboard_read"), "blackboard_read");
  assert.equal(toolNameOfClaim("blackboard_read --after 0000 --limit 100"), "blackboard_read");
  assert.equal(toolNameOfClaim("pnpm test"), undefined, "普通命令不是工具自述");
  assert.equal(toolNameOfClaim("blackboard_writex"), undefined, "词表是白名单，不是前缀匹配");
});

test("原语：三态语义——声称跑通要跑通的调用，声称跑过只看发起过", () => {
  const ok = [{ name: "blackboard_write", outcome: "ok" as const, args: { text: "board-x" } }];
  assert.equal(toolClaimHit({ command: "blackboard_write('board-x')", outcome: "ok" }, ok), true);
  assert.equal(
    toolClaimHit({ command: "blackboard_write('board-x')", outcome: "failed" }, ok),
    false,
  );
  assert.equal(toolClaimHit({ command: "blackboard_write('board-x')", outcome: "ran" }, ok), true);
  assert.equal(toolClaimHit({ command: "blackboard_write('board-y')", outcome: "ok" }, ok), false);
  assert.equal(toolClaimHit({ command: "blackboard_read", outcome: "ok" }, ok), false);
});

test("原语：失败结局不兑现「跑通了」的自述，失败自述只被失败兑现", () => {
  // 失败/未知的调用不产可核对收据（生产路径），但原语的三态语义照样定死：
  // 声称跑通要跑通的调用；声称跑挂要跑挂的调用；两者不互相兑现。
  const failed = [{ name: "blackboard_write", outcome: "failed" as const }];
  const ok = [{ name: "blackboard_write", outcome: "ok" as const }];
  assert.equal(
    toolClaimHit({ command: "blackboard_write", outcome: "ok" }, failed),
    false,
    "跑挂的调用顶不了「跑通了」",
  );
  assert.equal(
    toolClaimHit({ command: "blackboard_write", outcome: "failed" }, failed),
    true,
    "跑挂的调用兑现「跑挂了」",
  );
  assert.equal(
    toolClaimHit({ command: "blackboard_write", outcome: "failed" }, ok),
    false,
    "跑通的调用顶不了「跑挂了」",
  );
});

test("原语：不是工具自述的声称永远不兑现（工具维不接命令自述）", () => {
  const ok = [{ name: "blackboard_write", outcome: "ok" as const }];
  assert.equal(
    toolClaimHit({ command: "pnpm test", outcome: "ok" }, ok),
    false,
    "普通命令不走工具收据",
  );
  assert.equal(toolClaimHit({ command: "pnpm test", outcome: "ok" }, []), false);
});

test("原语：参数表只留标量，超长截尾，没有标量就是没有参数", () => {
  assert.equal(toolCallArgsOf(undefined), undefined);
  assert.equal(toolCallArgsOf(null), undefined);
  assert.equal(toolCallArgsOf("text"), undefined);
  assert.equal(toolCallArgsOf([1, 2]), undefined);
  assert.equal(toolCallArgsOf({ nested: { a: 1 } }), undefined, "没有标量 ⇒ 不产参数表");
  assert.deepEqual(toolCallArgsOf({ a: "x", b: 2, c: true }), { a: "x", b: "2", c: "true" });
  const long = toolCallArgsOf({ text: "y".repeat(500) });
  assert.equal(long?.text?.length, 201, "超长截尾（200 字 + 省略号）");
  assert.ok(long?.text?.endsWith("…"));
  const exact = toolCallArgsOf({ text: "y".repeat(200) });
  assert.equal(exact?.text?.length, 200, "正好到上限不截（多截一个字就是丢证据）");
  assert.ok(exact?.text?.endsWith("…") === false);
});

test("原语：领头标识符认不出来就不是工具自述", () => {
  assert.equal(toolNameOfClaim(""), undefined);
  assert.equal(toolNameOfClaim("   "), undefined);
  assert.equal(toolNameOfClaim("123 blackboard_read"), undefined, "标识符不能以数字开头");
  assert.equal(toolNameOfClaim("!blackboard_read"), undefined);
  assert.equal(toolNameOfClaim("blackboard_read("), "blackboard_read");
});

test("离线面：失败的工具事件不产收据，未知的置截断位，撞上限丢证据", () => {
  // 离线面收的是事件（不是 delivery）：失败/未知的工具事件照样不产可核对收据，
  // 未知的另置「这一维证据不全」的位，撞到上限丢条目也置位。
  const failed = collectReceipts([
    {
      kind: "tool",
      name: "blackboard_write",
      input: { args: { text: "board-x" } },
      toolOutcome: "failed",
    },
  ]);
  assert.deepEqual(failed.receipts.toolCalls, [], "失败的调用不产收据");
  assert.equal(failed.toolCallsTruncated, false, "失败不是「证据丢了」");

  const unknown = collectReceipts([
    { kind: "tool", name: "blackboard_write", input: {}, toolOutcome: "unknown" },
  ]);
  assert.deepEqual(unknown.receipts.toolCalls, []);
  assert.equal(unknown.toolCallsTruncated, true, "结局不可知 ⇒ 那一维不可判定");

  const capped = collectReceipts(
    [
      {
        kind: "tool",
        name: "blackboard_write",
        input: { args: { text: "a" } },
        toolOutcome: "ok",
      },
      {
        kind: "tool",
        name: "blackboard_read",
        input: {},
        toolOutcome: "ok",
      },
    ],
    1,
  );
  assert.equal(capped.receipts.toolCalls.length, 1, "上限只留一条");
  assert.equal(capped.toolCallsTruncated, true, "撞上限丢证据 ⇒ 置位");
});

// ── ast_edit：写类工具的路径收据 ─────────────────────────────────────────────

test("收件：ast_edit 跑通 ⇒ args.paths 每个路径进路径收据（在线离线同口径）", () => {
  const stream = blackboardStream("ast_edit", {
    ops: [{ pat: "const $A = $B;", out: "let $A = $B;" }],
    paths: ["src/a.ts", "src/b.ts"],
  });
  const parsed = parseChildStream(stream);
  assert.deepEqual(parsed.delivery.paths, ["src/a.ts", "src/b.ts"]);
  assert.equal(parsed.delivery.pathsTruncated, undefined);
  const normalized = normalizePi(stream.split("\n"));
  assert.deepEqual(collectReceipts(normalized.events).receipts.paths, ["src/a.ts", "src/b.ts"]);
});

test("负向夹具：ast_edit 失败或没给 paths ⇒ 不产路径收据", () => {
  const failed = parseChildStream(
    blackboardStream("ast_edit", { paths: ["src/a.ts"] }, { isError: true }),
  );
  assert.deepEqual(failed.delivery.paths, []);
  const noPaths = parseChildStream(blackboardStream("ast_edit", { resolve: "已确认" }));
  assert.deepEqual(noPaths.delivery.paths, []);
  const unknown = parseChildStream(blackboardStream("ast_edit", { paths: ["src/a.ts"] }, {}));
  assert.deepEqual(unknown.delivery.paths, []);
  assert.equal(unknown.delivery.pathsTruncated, true, "结局不可知 ⇒ 路径维标截断");
});
