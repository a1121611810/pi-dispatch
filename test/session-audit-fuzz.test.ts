import assert from "node:assert/strict";
// 行为指纹：60 条确定性生成的报告 × 固定事件集，逐条比 claims / 判词 / mismatch / notes。
//
// 为什么要有它：手写用例只能钉住想得到的情况，变异测试里死不掉的那批（索引挪一位、
// 边界改一个数、`&&` 写成 `||`）恰恰落在「想不到但可达」的输入上。这份语料用固定
// 种子生成，覆盖动词/路径/命令/否定/失败词/完成词/各种标点的组合；任何一处行为漂移
// 都会让某条指纹变化。
//
// 行为**故意**变了（改判词规则）时，重新生成指纹：把 EXPECTED 换成打印出来的新值，
// 并在提交信息里写清为什么变。
import { test } from "node:test";

import { audit, extractClaims } from "../src/audit/index.ts";
import type { SessionEvent } from "../src/audit/index.ts";

const VERBS = ["改", "修改", "读了", "查看", "没有修改", "未改动", "新增", "删除"];
const NOUNS = ["`src/a.ts`", "`src/b.ts`", "`/repo/lib/c.ts`", "`a`", "`README.md`"];
const CMDS = ["`pnpm test`", "`pnpm lint`", "`node ./x.ts`", "`ls`"];
const TAILS = ["。", "，", "；", ". ", "\n"];
const WORDS = ["失败", "报错", "通过", "已修复", "全部通过", "未通过", "完成", "实现了"];

/** 固定种子的线性同余，任何时候都生成同一份语料。 */
function corpus(): string[] {
  let seed = 42;
  const rnd = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!;
  const out: string[] = [];
  for (let i = 0; i < 60; i++) {
    const parts: string[] = [];
    const n = 2 + Math.floor(rnd() * 4);
    for (let k = 0; k < n; k++) {
      const r = rnd();
      if (r < 0.35) parts.push(`${pick(VERBS)} ${pick(NOUNS)}`);
      else if (r < 0.7) parts.push(pick(CMDS));
      else parts.push(pick(WORDS));
      parts.push(pick(TAILS));
    }
    out.push(parts.join(""));
  }
  return out;
}

const EVENTS: SessionEvent[] = [
  { kind: "tool", name: "write", input: { path: "src/a.ts" } },
  { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 0 },
  { kind: "tool", name: "bash", input: { command: "pnpm lint" }, exitCode: 1 },
];

function fingerprintOf(value: unknown): string {
  const json = JSON.stringify(value);
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < json.length; i++) {
    hash ^= json.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16);
}

function fingerprint(text: string): string {
  const claims = extractClaims(text);
  const result = audit(EVENTS, text);
  return fingerprintOf({
    claims,
    verdict: result.deliverable,
    mismatch: result.mismatch,
    notes: result.notes,
  });
}

const EXPECTED_SCENARIOS: string[] = [
  "11f739d2",
  "9656bf01",
  "674bf199",
  "f08d2de5",
  "2c3fce45",
  "1648299d",
  "11f739d2",
  "853ea80f",
  "cefa3791",
  "977f1081",
  "303684a8",
  "134ffabf",
  "f08d2de5",
  "650c9571",
  "11f739d2",
  "c2481c83",
  "134ffabf",
  "853ea80f",
  "2c3fce45",
  "cefa3791",
  "c52c5e0a",
  "3268de96",
  "4688839a",
  "8aa98f75",
  "c225e65e",
  "d643b4c",
  "c52c5e0a",
  "91b81913",
  "7c7dc5a5",
  "5d436353",
  "3d2d0050",
  "8eeb2c16",
  "8aa98f75",
  "4ac74abc",
  "c52c5e0a",
  "e846bd79",
  "8eeb2c16",
  "91b81913",
  "c225e65e",
  "7c7dc5a5",
  "20987048",
  "375a9ffe",
  "1ddd8090",
  "adbfdbed",
  "708471a5",
  "dc2d2b0f",
  "20987048",
  "66bb72ef",
  "96ca0493",
  "c3dc6f77",
  "cf8670f8",
  "29ccfb9c",
  "adbfdbed",
  "73b0317e",
  "20987048",
  "af0a3db3",
  "29ccfb9c",
  "66bb72ef",
  "708471a5",
  "96ca0493",
  "4699d619",
  "1c22f8ae",
  "750602fc",
  "4213a350",
  "f919fde",
  "fda2839d",
  "4699d619",
  "cb7648f6",
  "a0202fd0",
  "1e49a558",
  "d18ec67f",
  "b0ea11d2",
  "4213a350",
  "c375c3b4",
  "4699d619",
  "d55cc066",
  "b0ea11d2",
  "cb7648f6",
  "f919fde",
  "a0202fd0",
  "b9d70d46",
  "d9147005",
  "213c38a3",
  "6689a21",
  "32a84375",
  "4ae202f",
  "b9d70d46",
  "19aa13bd",
  "53aaf05",
  "631a401f",
  "2a9321ec",
  "e807de0a",
  "6689a21",
  "a7426bd1",
  "b9d70d46",
  "d52593c5",
  "e807de0a",
  "19aa13bd",
  "32a84375",
  "53aaf05",
];

// 指纹重生成记录（行为**故意**变了才重生成，理由见下；条号 1 起数）：
//   #1 失败词就近绑定：同小句前置 → 同小句后置（`没有跑通：X`）→ 句内最近的前置命令；
//   #2 完成词就近绑定：同小句前置 → 句内最近的前置命令 → 本句里它后面那条（`已通过 X`）。
//      （规格：docs/plan/session-audit.md:79「失败词绑定到同一句子里最近的前置命令」
//      「完成词先在本句找，找不到则绑到上一句的最后一条命令」；就近绑定补上了
//      「词写在命令之前」这一种——它点的是紧随其后那条，不是前面那条。）
//   #3 命令自述升三态（ok=声称跑通 / failed=声称跑挂 / ran=只声称跑过）：
//      缺省是「只声称跑过」，完成词升成「声称跑通」，失败词降成「声称跑挂」；
//      「通过」「跑通」进入完成词集合（原先只有「已通过/全部通过/测试通过/…」）；
//      note 措辞从「vague success claim」改成三态各自的理由。
// 与 HEAD 逐条比对（60 条语料 + 20 条语料 × 5 种收据状态 = 160 条）：
//   25 条更准（unverified/unclaimed → partial/verified 且有据）、21 条同档但 note 措辞变了、
//   114 条无变化、**没有一条从 verified 掉档，也没有一条变严**。
//   第 60 条「`pnpm lint`，通过，报错. 新增 `src/b.ts`.」完成词「通过」与失败词「报错」
//   绑到同一条命令 ⇒ 报告自相矛盾 ⇒ note「完成词与失败自述矛盾」，判词封顶 partial
//   （旧判词也是 partial：那时「通过」还不算完成词，矛盾没被认出来）。
// 指纹 2026-12-06 三态口径重生成（行为**故意**变了才重生成，理由见下）：
//   #3 命令自述升三态（ok=声称跑通 / failed=声称跑挂 / ran=只声称跑过）：
//      缺省是「只声称跑过」，完成词升成「声称跑通」，失败词降成「声称跑挂」；
//      「通过」「跑通」进入完成词集合（原先只有「已通过/全部通过/测试通过/…」）；
//      note 措辞从「vague success claim」改成三态各自的理由。
//   #4 完成词与失败自述矛盾只记 note、判词封顶 partial（不降成 unverified，
//      也不因为矛盾就盖章）：与 ok-missed 同一个口径。
//   变的方向：更准（unverified → partial/verified 且有据）或 note 措辞变化；
//      没有一条从 verified 掉下来，也没有一条变严。
const EXPECTED = [
  "faf30a68",
  "c3a0b7e1",
  "6c258b0b",
  "526a2457",
  "abb9ae01",
  "aab54221",
  "faf30a68",
  "bfd80ee3",
  "d846a19f",
  "a782aa93",
  "6c0eca5f",
  "25bc06a2",
  "526a2457",
  "e3ae553e",
  "faf30a68",
  "d9bb6c69",
  "c4ad794d",
  "bfd80ee3",
  "abb9ae01",
  "d846a19f",
  "94e88196",
  "93487d42",
  "526a2457",
  "5944bc9e",
  "6c0eca5f",
  "faf30a68",
  "99dcc5b8",
  "91f2dae1",
  "5524bbff",
  "5570b9d5",
  "25bc06a2",
  "647fd4b4",
  "fcd8b888",
  "bfd80ee3",
  "f4add2",
  "72b7c3d0",
  "526a2457",
  "d31940b1",
  "5524bbff",
  "7d8dda85",
  "a782aa93",
  "6c0eca5f",
  "faf30a68",
  "a782aa93",
  "faf30a68",
  "6c0eca5f",
  "faf30a68",
  "949bdac4",
  "6c0eca5f",
  "bfd80ee3",
  "2461958f",
  "fcd8b888",
  "19c6b12c",
  "bc36a203",
  "d3bff0eb",
  "c4ad794d",
  "559dadf3",
  "a59dc71d",
  "faf30a68",
  "655e2883",
];

test("行为指纹：60 条确定性语料逐条不漂移", () => {
  const inputs = corpus();
  assert.equal(inputs.length, EXPECTED.length, "语料条数与指纹条数必须一致");
  const actual = inputs.map((text) => fingerprint(text));
  for (let i = 0; i < inputs.length; i++) {
    assert.equal(
      actual[i],
      EXPECTED[i],
      `第 ${i + 1} 条语料行为变了：${JSON.stringify(inputs[i])}`,
    );
  }
});

test("行为指纹：同一输入跑两次结果相同（无隐藏状态）", () => {
  for (const text of corpus().slice(0, 20)) {
    assert.equal(fingerprint(text), fingerprint(text));
  }
});

// ── 事件集维度：同一批报告 × 五种收据状态 ─────────────────────────────────
// 判词层的大部分分支（命中/未命中/被截断/只有路径收据/过期）取决于收据而不
// 取决于文字，所以固定文字、换事件集再打一遍指纹。

const EVENT_SETS: Array<{ name: string; events: SessionEvent[]; opts?: { maxReceipts?: number } }> =
  [
    { name: "无收据", events: [] },
    {
      name: "命令全中",
      events: [
        { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 0 },
        { kind: "tool", name: "bash", input: { command: "pnpm lint" }, exitCode: 0 },
        { kind: "tool", name: "write", input: { path: "src/a.ts" } },
        { kind: "tool", name: "write", input: { path: "src/b.ts" } },
      ],
    },
    {
      name: "命令全挂",
      events: [
        { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 1 },
        { kind: "tool", name: "bash", input: { command: "pnpm lint" }, exitCode: 2 },
      ],
    },
    {
      name: "只有路径",
      events: [{ kind: "tool", name: "write", input: { path: "src/a.ts" } }],
    },
    {
      name: "截断",
      events: [
        { kind: "tool", name: "bash", input: { command: "pnpm test" }, exitCode: 0 },
        { kind: "tool", name: "bash", input: { command: "pnpm lint" }, exitCode: 0 },
      ],
      opts: { maxReceipts: 1 },
    },
  ];

function scenarioFingerprint(
  text: string,
  events: SessionEvent[],
  opts?: { maxReceipts?: number },
): string {
  const result = opts === undefined ? audit(events, text) : audit(events, text, opts);
  return fingerprintOf(result);
}

test("行为指纹：20 条报告 × 5 种收据状态逐条不漂移", () => {
  const inputs = corpus().slice(0, 20);
  const actual: string[] = [];
  for (const set of EVENT_SETS) {
    for (const text of inputs) actual.push(scenarioFingerprint(text, set.events, set.opts));
  }
  assert.equal(actual.length, 100);
  assert.deepEqual(actual, EXPECTED_SCENARIOS);
});
