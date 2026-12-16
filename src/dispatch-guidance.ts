// F1 并发意愿引导（提示词层）+ turn_end 计数器的纯判据（验证层）。
// 这里只放文本与无副作用的纯函数：收据三态/去重在 audit/session-receipts.ts，
// 排队在 core/engine.ts；本文件不碰两边那套规则。
//
// 硬要求不是「一律并行」，而是「独立工作不得无声串行，每一处串行要么有 dependsOn
// 声明、要么有明确理由」。无差别最大并发会撞同一文件写、依赖链和 provider 限流。

/** dispatch_task 的描述：正面判据 + 否定式清单 + 等待方式（方案 F1a）。 */
export const DISPATCH_TASK_DESCRIPTION =
  "派一个子代理出去干活。立刻返回编号（长驻宿主）或等它跑完返回结果（一次性宿主）。" +
  "互不依赖的活一次多派几条、并行跑：判据是互不共享待改文件、没有先后、不需要彼此的结果。" +
  "反过来，有依赖先后、要改同一个文件或同一 worktree、需要先看上一条结果再决定的，不要并行——" +
  "用 dependsOn 声明依赖让引擎排队，或自己串行并写明理由。" +
  "派完结束回合等终态通知下一回合到，不要轮询；写任务并行时各给 isolation:worktree（只读任务可给 readOnly:strict）。" +
  "长驻宿主（rpc/tui）默认开协调者模式：验收标准用 doneWhen 传，孩子进 awaiting_review 后用 dispatch_review 判 pass 或 redo（redo 原 session 续跑）闭环。" +
  "doneWhen 每项可写字符串，或 { id, text, verify?: { command, expectExit? } }（expectExit 默认 0）；verify 只在确实会用对应命令验证时写，不写 verify 就不必填，旧字符串写法继续可用。";

/** dependsOn 参数的说明（方案 H2：未知 id 拒单，失败则下游取消）。 */
export const DEPENDS_ON_DESCRIPTION =
  "等这些任务成功后再起（填任务编号）。只声明真实的数据或文件依赖：未知 id 拒单；" +
  "依赖失败、取消或丢失时本任务转 canceled 并写明原因。没有依赖就别填——独立任务应当并行派。";

/** 空座提示：座位 >=2 才提醒一次，座位紧张时不打扰（方案 F1b）。 */
export function seatHint(seatsFree: number): { seatsFree: number; hint: string } | undefined {
  if (!Number.isFinite(seatsFree) || seatsFree < 2) return undefined;
  return {
    seatsFree,
    hint:
      "当前还有 " +
      seatsFree +
      " 个空座，互不依赖的活可以一次多派几条并行跑（有依赖的用 dependsOn 排队）。",
  };
}

/** turn 内一次派发的读数——由适配层在 dispatch_task 执行时记下。 */
export interface TurnDispatchFact {
  /**
   * 派发后 engine.seatsFree() 的值；一次性宿主（print/json）没有座位提示，记 undefined。
   * **别用 0 顶替 undefined**：0 是「读到了、此刻没有空座」，与「没读到」不是一回事。
   */
  seatsFree: number | undefined;
  dependsOn: readonly string[] | undefined;
  isolation: string | undefined;
  readOnly: string | undefined;
  /** 本次派发之前本会话仍在跑或排队的任务数（不含本回合刚派的）。 */
  othersActive: number;
}

/** 与冻结接口 parallelism 同形；normalize-pi-session.ts 按这四个键读。 */
export interface TurnParallelism {
  dispatches: number;
  soloWhileIdle: number;
  riskyParallel: number;
  /** 本回合读到的最小空座数；**没有读数是 undefined**（不是 0——0 是「读到了，没座位」）。 */
  seatsFreeMin: number | undefined;
}

/**
 * H1/H3 的机器判据。坐着不动的纯函数：输入是这一回合的派发读数，输出就是写进
 * dispatch:turn 的 parallelism 四元组，不给第二套口径。
 */
export function countParallelism(facts: readonly TurnDispatchFact[]): TurnParallelism {
  const only = facts.length === 1 ? facts[0] : undefined;
  const soloWhileIdle =
    only !== undefined &&
    (only.seatsFree ?? 0) >= 2 &&
    (only.dependsOn?.length ?? 0) === 0 &&
    only.othersActive === 0
      ? 1
      : 0;
  const riskyParallel =
    facts.length >= 2 &&
    facts.some((fact) => fact.isolation !== "worktree" && fact.readOnly !== "strict")
      ? 1
      : 0;
  // 没有读数的回合不参与折叠：把 undefined 当 0 会让「没派发/一次性宿主」的回合
  // 把整会话的空座读数拉成 0（「读到了 0 个座位」与「没读到」是两回事）。
  let seatsFreeMin: number | undefined;
  for (const fact of facts) {
    if (fact.seatsFree === undefined) continue;
    seatsFreeMin =
      seatsFreeMin === undefined ? fact.seatsFree : Math.min(seatsFreeMin, fact.seatsFree);
  }
  return {
    dispatches: facts.length,
    soloWhileIdle,
    riskyParallel,
    seatsFreeMin,
  };
}
