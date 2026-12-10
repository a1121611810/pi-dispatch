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

// 指纹 2026-12-10 第七阶段重生成（行为**故意**变了才重生成，理由见下）：
//   #7 「无可核面」note（no auditable surface）：零自述 + 零路径收据 + 零命令收据
//      + 两维都没截断 ⇒ 这一笔压根没有可核对的东西。只**多一条 note**，判词一档没动。
//   变的方向：只在 notes 里多一条 note；100 条里 4 条变（无收据那一组里零自述的
//      报告：#1 / #7 / #11 / #15），其余 96 条逐字节不变。
//
// 指纹 2026-12-11 第八阶段重生成（工具调用收据那一维，行为**故意**变了才重生成）：
//   #8 收据多一维「工具调用」（黑板类）：AuditResult.receipts 多出 toolCalls 字段，
//      场景指纹算的是整个结果对象 ⇒ **100 条逐条都变**（不是行为漂移，是形状多一维）。
//      判词、mismatch、notes 在这 100 条里逐条不变（这五组场景没有工具调用）。
const EXPECTED_SCENARIOS: string[] = [
  "1c62f9a1",
  "e9aa82cd",
  "22df1979",
  "3f9b017d",
  "4e464f85",
  "cd4de3a3",
  "1c62f9a1",
  "65e7bb3d",
  "f23afee9",
  "fbb3ec61",
  "3175c223",
  "fe4d2b9d",
  "3f9b017d",
  "2fd149ed",
  "1c62f9a1",
  "e7ea823d",
  "fe4d2b9d",
  "65e7bb3d",
  "4e464f85",
  "f23afee9",
  "765ae8e4",
  "5f933ca6",
  "8a98dcce",
  "f47d8229",
  "1a142b4a",
  "2c1f1e40",
  "765ae8e4",
  "2f11a5c9",
  "faf84285",
  "e2334083",
  "6116c520",
  "85e50f42",
  "f47d8229",
  "ab3c0b3a",
  "765ae8e4",
  "7cb04713",
  "85e50f42",
  "2f11a5c9",
  "1a142b4a",
  "faf84285",
  "c8705778",
  "8339c60e",
  "ba023af4",
  "7032fb61",
  "c212a2e5",
  "7f43f285",
  "c8705778",
  "8726b81d",
  "c3afa2c7",
  "64f1756f",
  "b7500288",
  "a78d81f4",
  "7032fb61",
  "77713968",
  "c8705778",
  "4f6bd7ad",
  "a78d81f4",
  "8726b81d",
  "c212a2e5",
  "c3afa2c7",
  "5afadd51",
  "5592077a",
  "c8c8c1de",
  "8851a9cc",
  "d0bea832",
  "bb4a6cf3",
  "5afadd51",
  "62c8a14c",
  "70837bcc",
  "8220ece4",
  "26b69285",
  "6cf6bd08",
  "8851a9cc",
  "f0521738",
  "5afadd51",
  "e5fe1384",
  "6cf6bd08",
  "62c8a14c",
  "d0bea832",
  "70837bcc",
  "9ee7e2de",
  "d88dd491",
  "99c496eb",
  "bbc61521",
  "94430ca9",
  "1dc87bd3",
  "9ee7e2de",
  "9c3801d3",
  "cc1d66cd",
  "54d8c993",
  "e9cef2f4",
  "3021f95a",
  "bbc61521",
  "e7a458e1",
  "9ee7e2de",
  "7a357533",
  "3021f95a",
  "9c3801d3",
  "94430ca9",
  "cc1d66cd",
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
  "aee6f1c6",
  "e7c97439",
  "77488f85",
  "6f55c163",
  "640daa1",
  "49b96823",
  "aee6f1c6",
  "1f628567",
  "f18a4f1b",
  "212e2e97",
  "1db46bf9",
  "14d136d8",
  "6f55c163",
  "faddc3fc",
  "aee6f1c6",
  "e6436cd9",
  "cfb89675",
  "1f628567",
  "640daa1",
  "f18a4f1b",
  "4a14f704",
  "3b926b78",
  "6f55c163",
  "1bccba5c",
  "1db46bf9",
  "aee6f1c6",
  "776bb302",
  "c9ee2333",
  "6689067b",
  "33601c6d",
  "14d136d8",
  "81ae9e22",
  "12d91aee",
  "1f628567",
  "8c806610",
  "20808e6",
  "6f55c163",
  "67db0f11",
  "6689067b",
  "f6b9510f",
  "212e2e97",
  "1db46bf9",
  "aee6f1c6",
  "212e2e97",
  "aee6f1c6",
  "1db46bf9",
  "aee6f1c6",
  "d7d080e6",
  "1db46bf9",
  "1f628567",
  "b55ba19b",
  "12d91aee",
  "90370c6a",
  "5a852007",
  "64de1f",
  "cfb89675",
  "26f83655",
  "fc288845",
  "aee6f1c6",
  "45a59277",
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

// 指纹 2026-12-10 判词单源重生成（行为**故意**变了才重生成，理由见下）：
//   #5 判词合并为单一实现（src/audit/verdict.ts）：stale 严格先判、截断严格先判、
//      整维零命中按维从严（audit 不再给全局并集 partial）、整串快路不挑分隔符
//      （core 口径，真值子集实测：挑门槛两腿各丢 12 条）、ran 自述查段归因（spec 对抗 2）。
//   #6 散文自述一律带「低置信」note，结果带 claimsSource/confidence 字段。
//   变的方向与幅度（与 HEAD 逐条比对 160 条）：多数条目仅 notes 多一条低置信说明；
//      整维零命中的条目从 partial 收严为 unverified；快路口径变化见 #5。
