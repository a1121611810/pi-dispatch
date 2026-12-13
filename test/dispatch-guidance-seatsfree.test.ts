// #11：座位读数的「没有读数」与「读数是 0」是两回事。
//
// 审阅项：countParallelism 把 fact.seatsFree === undefined 当成 0（Math.min 折叠），
// 于是一个「有工具调用、没派发」的回合（没有座位读数）把整会话 seatsFreeMin 拉到 0。
import assert from "node:assert/strict";
import { test } from "node:test";

import { countParallelism, type TurnDispatchFact } from "../src/dispatch-guidance.ts";

const fact = (over: Partial<TurnDispatchFact> = {}): TurnDispatchFact => ({
  seatsFree: 3,
  dependsOn: undefined,
  isolation: undefined,
  readOnly: undefined,
  othersActive: 0,
  ...over,
});

test("#11：没有座位读数 ⇒ seatsFreeMin 是 undefined（不是 0）", () => {
  assert.equal(countParallelism([]).seatsFreeMin, undefined, "本回合没派发 ⇒ 没有读数");
  assert.equal(
    countParallelism([fact({ seatsFree: undefined })]).seatsFreeMin,
    undefined,
    "一次性宿主没有座位提示 ⇒ 没有读数",
  );
});

test("#11：undefined 读数不参与取最小（不把整会话拉到 0）", () => {
  assert.equal(
    countParallelism([fact({ seatsFree: 3 }), fact({ seatsFree: undefined })]).seatsFreeMin,
    3,
    "有读数的回合给出 3；没读数的不参与折叠",
  );
  assert.equal(
    countParallelism([fact({ seatsFree: 3 }), fact({ seatsFree: 2 })]).seatsFreeMin,
    2,
    "两个读数取最小",
  );
});

test("#11：读数是 0 就是 0（与「没有读数」分开）", () => {
  assert.equal(countParallelism([fact({ seatsFree: 0 })]).seatsFreeMin, 0, "读到 0 个空座就是 0");
});
