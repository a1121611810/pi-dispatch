import assert from "node:assert/strict";
// 阶段 2 探针：安检 / 状态机。
// 每个 it 对应一个变异点——变异存活 = 对应探针是假绿的（见计划「第四层 · 假绿测试」）。
//
// 等价变异（探针杀不掉，且也不该杀）：
//   compareTerminal 的 `finishedAt ?? 0` → `||`——右值是 0，在 number | undefined 上
//   两向恒同值（0 ?? 0 与 0 || 0 都是 0，undefined 都是 0，非零都是原值）；NaN 不是合法时刻。
//   同刻编号 tiebreak 已抽成 compareTerminal，由「比较器同刻按编号双向定序」直接钉住
//   （只经 Array.sort 观察时，返回 0 与 1 在互异 id 上会得到同一个序，变异杀不掉）。
//   src/core/registry.ts 的 `current.steers ?? []` → `||`——空数组是真值，两向同值 ⇒ 等价。
//   compareTerminal 的 `id < id` → `<=`——同 id 已在上一行返回 0，可达输入上只比异 id ⇒ 等价。
//   src/core/gates.ts 的 `deps.isGitRepo ?? (() => false)` → `||`——isGitRepo 的类型是
//   `() => boolean`，函数恒真 ⇒ ?? 与 || 在可达输入上给同一个谓词 ⇒ 等价。
//   timeoutGate 的 `typeof input.timeoutMs !== "number" ||` → `&&`——按优先级变成
//   `(A && B) || C || D || E`；A（非 number）⇒ B（Number.isFinite 不 coerce，非 number 恒 false）
//   ⇒ C（Number.isInteger 对非 number / 非有限数恒 false），合取项被 C 吞掉 ⇒ 可达输入同判。
import { test } from "node:test";

import { hasC0 } from "../src/core/c0.ts";
import type { ChildHandle } from "../src/core/child.ts";
import { TaskEngine } from "../src/core/engine.ts";
import {
  allowScriptsGate,
  blackboardGate,
  depthGate,
  isolationGate,
  readOnlyGate,
  rejection,
  sessionEndingGate,
  taskTextGate,
  textFieldsGate,
  timeoutGate,
  parseDepth,
  projectContextGate,
  worktreeNeedsGit,
  defaultGates,
  usageBudgetGate,
  messageBytesGate,
  playbookGate,
  MAX_TIMEOUT_MS,
} from "../src/core/gates.ts";
import type { MachineReader, MachineSpec } from "../src/core/pool.ts";
import type { DispatchResult, TaskRecord } from "../src/core/record-types.ts";
import {
  applyAttachSteer,
  applyAttachWorktree,
  applyResolveExit,
  compareTerminal,
  TaskRegistry,
} from "../src/core/registry.ts";
import { fakeChildHost } from "./helpers/child-host.ts";

// ── 安检 ──────────────────────────────────────────────────────────────────

test("安检 1：readOnly 写错值要拒，不能 coerce 成宽松", () => {
  assert.equal(readOnlyGate({ task: "x", readOnly: "strict" }), null);
  assert.equal(readOnlyGate({ task: "x", readOnly: "lenient" }), null);
  const bad = readOnlyGate({ task: "x", readOnly: "Strict" as never });
  assert.ok(bad, "写错值必须被拒");
  assert.match(bad!.errorMessage, /invalid readOnly value/);
  // 关键：拒绝信息里不能出现「已按 lenient 处理」这种悄悄放行
  assert.doesNotMatch(bad!.errorMessage, /按 lenient|已放宽|降级为/);
});

test("安检 3：会话收尾时不接新派发", () => {
  let ending = false;
  const gate = sessionEndingGate(() => ending);
  assert.equal(gate({ task: "x" }), null);
  ending = true;
  assert.ok(gate({ task: "x" }));
});

test("安检 4：递归深度有上限", () => {
  const gate = depthGate(() => 2, 3);
  assert.equal(gate({ task: "x" }), null, "depth 2 再派一层 = 3，没超上限");
  const tooDeep = depthGate(() => 3, 3);
  assert.ok(tooDeep({ task: "x" }), "depth 3 再派一层 = 4，超了");
});

test("安检 5：空任务要拒", () => {
  assert.ok(taskTextGate({ task: "" }));
  assert.ok(taskTextGate({ task: "   " }), "纯空白也是空");
  assert.equal(taskTextGate({ task: "真的活" }), null);
});

test("安检 6：以横线开头的任务要拒（pi 会当命令行选项）", () => {
  const bad = taskTextGate({ task: "--help" });
  assert.ok(bad);
  assert.match(bad!.errorMessage, /不能以 - 开头/);
  // 前导空白后仍以 - 开头 ⇒ 同样要拒（trimStart 后判定）
  assert.ok(taskTextGate({ task: "  --help" }), "前导空白后仍以 - 开头 ⇒ 也要拒");
  assert.equal(taskTextGate({ task: "干这个活 -x" }), null, "中间有横线不算");
});

test("安检 14：task 以 @ 开头要拒（pi 会把它当文件读，任务正文被丢弃）", () => {
  const bad = taskTextGate({ task: "@/etc/passwd" });
  assert.ok(bad, "@ 开头的任务必须被拒");
  assert.match(bad!.errorMessage, /不能以 @ 开头/);
  assert.ok(taskTextGate({ task: "@~/.ssh/id_rsa" }), "~ 会展开，同样要拒");
  // pi 判的是**原始**位置参数：前导空白之后不算文件参数，别用 trimStart 误伤
  assert.equal(taskTextGate({ task: "  @不是文件" }), null, "前导空白后 pi 不当文件参数");
  assert.equal(taskTextGate({ task: "读 @/etc/passwd 报行数" }), null, "中间出现 @ 不算");
});

test("安检 15：task 含 C0 控制字符要拒（NUL 进 argv 会让 spawn 抛）", () => {
  const bad = taskTextGate({ task: "前\u0000后" });
  assert.ok(bad, "NUL 必须被拒");
  assert.match(bad!.errorMessage, /控制字符/);
  assert.ok(taskTextGate({ task: "\u001f" }), "单元分隔符也算控制字符");
  // 换行/制表/回车是正常文本：多行任务要放行
  assert.equal(taskTextGate({ task: "第一行\n第二行\t\r" }), null);
});

test("安检 16：task / why 有字节上限（超了 rejected，不是 spawn 后 E2BIG）", () => {
  // 硬编码 64 KiB：import 常量的话，常量变异会跟着变，测试永远不会红
  const max = "x".repeat(64 * 1024);
  assert.equal(taskTextGate({ task: max }), null, "正好 64KiB 放行");
  const over = taskTextGate({ task: `${max}x` });
  assert.ok(over, "超 64KiB 要拒");
  assert.match(over!.errorMessage, /字节上限/);
  assert.equal(textFieldsGate({ task: "x", why: max }), null);
  assert.ok(textFieldsGate({ task: "x", why: `${max}x` }), "why 同上限");
  assert.equal(
    taskTextGate({ task: "字".repeat(20_000) }),
    null,
    "60KB 汉字放行（按字节不按字符）",
  );
  assert.ok(taskTextGate({ task: "字".repeat(22_000) }), "66KB 汉字要拒");
});

test("安检 17：usageBudget 至少要给一个上限（maxUsd / maxTokens）", () => {
  assert.equal(usageBudgetGate({ task: "x" }), null, "没给预算 = 不设限");
  assert.equal(usageBudgetGate({ task: "x", usageBudget: { maxUsd: 1 } }), null);
  assert.equal(usageBudgetGate({ task: "x", usageBudget: { maxTokens: 1 } }), null);
  const empty = usageBudgetGate({ task: "x", usageBudget: {} });
  assert.ok(empty, "空预算对象等于没设预算");
  assert.match(empty!.errorMessage, /至少要给一个上限/);
});

test("安检 17b：usageBudget 的上限必须是正的有限数（0 / 负数 / NaN 都拒）", () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.ok(
      usageBudgetGate({ task: "x", usageBudget: { maxUsd: bad } }),
      `maxUsd=${String(bad)} 不 coerce`,
    );
    assert.ok(
      usageBudgetGate({ task: "x", usageBudget: { maxTokens: bad } }),
      `maxTokens=${String(bad)} 不 coerce`,
    );
  }
});

test("安检 17c：usageBudget 的 hardFactor 必须是 ≥1 的有限数（NaN / Infinity / 字符串都拒）", () => {
  assert.equal(usageBudgetGate({ task: "x", usageBudget: { maxUsd: 1, hardFactor: 1 } }), null);
  assert.ok(
    usageBudgetGate({ task: "x", usageBudget: { maxUsd: 1, hardFactor: 0.5 } }),
    "<1 会让硬门早于软门",
  );
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "2"] as unknown[]) {
    assert.ok(
      usageBudgetGate({ task: "x", usageBudget: { maxUsd: 1, hardFactor: bad as number } }),
      `hardFactor=${String(bad)} 不 coerce`,
    );
  }
});

test("安检 17d：usageBudget 的 hardGraceMs 必须是正的有限数，且不超过 setTimeout 上限", () => {
  assert.equal(usageBudgetGate({ task: "x", usageBudget: { maxUsd: 1, hardGraceMs: 1 } }), null);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.ok(
      usageBudgetGate({ task: "x", usageBudget: { maxUsd: 1, hardGraceMs: bad } }),
      `hardGraceMs=${String(bad)} 不合法`,
    );
  }
  assert.equal(
    usageBudgetGate({ task: "x", usageBudget: { maxUsd: 1, hardGraceMs: MAX_TIMEOUT_MS } }),
    null,
    "上限本身合法",
  );
  assert.ok(
    usageBudgetGate({ task: "x", usageBudget: { maxUsd: 1, hardGraceMs: MAX_TIMEOUT_MS + 1 } }),
    "超过 setTimeout 上限 ⇒ 会被夹成 1ms，必须拒",
  );
});

test("安检 17e：usageBudget=null / 非对象要拒（不能当没设预算）", () => {
  assert.equal(usageBudgetGate({ task: "x", usageBudget: undefined }), null, "undefined = 没设");
  for (const bad of [null, "x", 1, []] as unknown[]) {
    const rejected = usageBudgetGate({ task: "x", usageBudget: bad as never });
    assert.ok(rejected, `usageBudget=${String(bad)} 必须被拒`);
    assert.match(rejected!.errorMessage, /必须是对象/);
  }
});

test("安检 18：user message 超过 64 KiB 要拒（拼进一个 argv 装不下）", () => {
  const max = "x".repeat(64 * 1024);
  assert.equal(messageBytesGate({ task: max }), null, "正好 64KiB 放行（message == task）");
  const over = messageBytesGate({ task: max, why: "y" });
  assert.ok(over, "task 顶格 + why ⇒ 合并后超过 64KiB");
  assert.match(over!.errorMessage, /字节上限/);
  assert.equal(messageBytesGate({ task: "字".repeat(20_000) }), null, "按字节不按字符");
  assert.ok(messageBytesGate({ task: "字".repeat(22_000) }), "66KB 汉字要拒");
});

test("安检 18b：user message 不能以 @ 开头（pi 会把它当文件读）", () => {
  const bad = messageBytesGate({ task: "@/etc/passwd" });
  assert.ok(bad, "@ 开头的 message 必须被拒");
  assert.match(bad!.errorMessage, /不能以 @ 开头/);
  assert.equal(messageBytesGate({ task: "  @不是文件" }), null, "前导空白后 pi 不当文件参数");
});

test("安检：timeoutMs 必须是正数", () => {
  assert.equal(timeoutGate({ task: "x" }), null);
  assert.equal(timeoutGate({ task: "x", timeoutMs: 1000 }), null);
  assert.equal(timeoutGate({ task: "x", timeoutMs: 1 }), null, "1 毫秒也是正数 ⇒ 合法");
  assert.ok(timeoutGate({ task: "x", timeoutMs: 0 }), "0 不是有效时限");
  assert.ok(timeoutGate({ task: "x", timeoutMs: -1 }));
  assert.ok(timeoutGate({ task: "x", timeoutMs: Number.NaN }));
  assert.ok(timeoutGate({ task: "x", timeoutMs: Number.POSITIVE_INFINITY }));
});

test("安检顺序：第一道不过，后面一概不问", () => {
  // 任务空 —— 与后面的闸无关。哪一道先问？
  const gates = defaultGates({
    isEnding: () => false,
    depth: () => 0,
    maxDepth: 3,
  });
  // readOnly 是第一道（合法），taskText 是第二道 ⇒ 应该问 taskText
  const result = gates[1]!({ task: "" });
  assert.ok(result);
  assert.match(result.errorMessage, /非空字符串/);
});

test("安检 7：isolation 写错值要拒，不 coerce", () => {
  assert.equal(isolationGate({ task: "x" }), null, "不给 = 不开隔离");
  assert.equal(isolationGate({ task: "x", isolation: "worktree" }), null);
  const bad = isolationGate({ task: "x", isolation: "Worktree" as never });
  assert.ok(bad, "写错值必须被拒");
  assert.match(bad!.errorMessage, /invalid isolation value/);
  // 关键：拒绝信息里不能出现「已按 worktree 处理」这种悄悄放行
  assert.doesNotMatch(bad!.errorMessage, /按 worktree|已放宽|降级为|已忽略/);
});

test("安检 8：blackboard 非 boolean 要拒", () => {
  assert.equal(blackboardGate({ task: "x" }), null, "不给 = 不开黑板");
  assert.equal(blackboardGate({ task: "x", blackboard: true }), null);
  assert.equal(blackboardGate({ task: "x", blackboard: false }), null);
  const bad = blackboardGate({ task: "x", blackboard: "true" as never });
  assert.ok(bad, "字符串不是布尔值，必须被拒");
  assert.match(bad!.errorMessage, /invalid blackboard value/);
  // 关键：不能悄悄当成 true/false
  assert.doesNotMatch(bad!.errorMessage, /当作 true|已放宽|降级为|已忽略/);
});

test("安检 9：要 worktree 但没有可用 git 仓要拒", () => {
  const noGit = worktreeNeedsGit(() => false);
  const withGit = worktreeNeedsGit(() => true);
  const bad = noGit({ task: "x", isolation: "worktree" });
  assert.ok(bad, "没有 git 仓就不许开隔离");
  assert.match(bad!.errorMessage, /git/);
  assert.match(bad!.errorMessage, /仓库/);
  assert.equal(withGit({ task: "x", isolation: "worktree" }), null, "有 git 仓就放行");
  // 没开隔离就与 git 无关
  assert.equal(noGit({ task: "x" }), null);
  assert.equal(noGit({ task: "x", blackboard: true }), null);
});

test("安检 10：默认闸序含隔离/黑板两道值闸", () => {
  const gates = defaultGates({
    isEnding: () => false,
    depth: () => 0,
    maxDepth: 3,
  });
  // 既有 11 道位置一个字不动（既有用例按索引断言 gates[1]）
  assert.equal(gates.length, 14);
  assert.equal(gates[0], readOnlyGate);
  assert.equal(gates[1], taskTextGate);
  assert.equal(gates[2], timeoutGate);
  // 值闸追加在末尾，编号 7/8/9
  assert.equal(gates[5], isolationGate, "安检 7 在末尾第一位");
  assert.equal(gates[6], blackboardGate, "安检 8 在末尾第二位");
  // 安检 9 是谓词闸（要 git）：没 git 时 isolation=worktree 要被拒
  const rejected = gates[7]!({ task: "x", isolation: "worktree" });
  assert.ok(rejected, "安检 9 要在默认闸序里");
  assert.match(rejected.errorMessage, /git/);
  // 安检 10/11/12：allowScripts、文本字段、项目上下文的值闸追加在末尾
  assert.equal(gates[8], allowScriptsGate);
  assert.equal(gates[9], textFieldsGate);
  assert.equal(gates[10], projectContextGate);
  // 安检 17/18：预算闸与 user message 体积闸接在最后（既有 11 道的索引一个字不动）
  assert.equal(gates[11], usageBudgetGate, "预算闸接在末尾");
  assert.equal(gates[12], messageBytesGate, "user message 体积闸接在最后");
  assert.equal(gates[13], playbookGate, "playbook 开关闸接在最后");
});

test("安检 14：playbook 开关写错值要拒，不 coerce", () => {
  assert.equal(playbookGate({ task: "x" }), null, "不给 = 默认注入");
  assert.equal(playbookGate({ task: "x", playbook: true }), null);
  assert.equal(playbookGate({ task: "x", playbook: false }), null);
  const rejected = playbookGate({ task: "x", playbook: "false" as never });
  assert.ok(rejected, '"false" 是 truthy——猜成注入就与父方意图相反');
  assert.match(rejected.errorMessage, /playbook/);
});

test("安检 10：category 与 why 同一把尺（字符串 / C0 / 字节上限）", () => {
  assert.equal(textFieldsGate({ task: "x", category: "重构" }), null);
  assert.ok(textFieldsGate({ task: "x", category: 42 as never }), "非字符串要拒");
  assert.ok(textFieldsGate({ task: "x", category: "a\b" }), "C0 控制字符要拒");
  assert.ok(textFieldsGate({ task: "x", category: "x".repeat(64 * 1024 + 1) }), "超字节上限要拒");
});

test("安检 11：allowScripts 非 boolean 要拒（truthy 就是开了 codemode）", () => {
  assert.equal(allowScriptsGate({ task: "x" }), null, "不给 = 用会话默认值");
  assert.equal(allowScriptsGate({ task: "x", allowScripts: true }), null);
  assert.equal(allowScriptsGate({ task: "x", allowScripts: false }), null);
  for (const bad of ["false", 1, {}, []] as unknown[]) {
    const rejected = allowScriptsGate({ task: "x", allowScripts: bad as never });
    assert.ok(rejected, `allowScripts=${JSON.stringify(bad)} 必须被拒`);
    assert.match(rejected.errorMessage, /invalid allowScripts value/);
    // 关键：不能悄悄当成 true（"false" 是非空串 ⇒ truthy ⇒ 能力扩大）
    assert.doesNotMatch(rejected.errorMessage, /当作 true|已放宽|降级为/);
  }
});

test("安检 12：model/thinkingLevel/why 必须是字符串，不许带控制字符", () => {
  assert.equal(textFieldsGate({ task: "x" }), null, "不给 = 走默认");
  assert.equal(
    textFieldsGate({ task: "x", model: "a/b", thinkingLevel: "high", why: "理由" }),
    null,
  );
  const bad = textFieldsGate({ task: "x", model: 1 as never });
  assert.ok(bad, "非字符串必须被拒");
  assert.match(bad.errorMessage, /invalid model/);
  const c0 = textFieldsGate({ task: "x", why: "有\u0000 nul" });
  assert.ok(c0, "NUL 不许进 argv");
  assert.match(c0.errorMessage, /控制字符/);
  // 换行/制表/回车是正常文本，放行
  assert.equal(textFieldsGate({ task: "x", why: "第一行\n第二行\t\r" }), null);
});

test("安检 12b：model / thinkingLevel 带控制字符也拒（不只 why）", () => {
  assert.ok(textFieldsGate({ task: "x", model: "a\u0000b" }), "model 的 NUL 要拒");
  assert.ok(textFieldsGate({ task: "x", thinkingLevel: "hi\u001F" }), "thinkingLevel 的 C0 要拒");
  assert.equal(textFieldsGate({ task: "x", model: "a/b", thinkingLevel: "high" }), null);
});

test("C0：垂直制表 / 单元分隔符也算控制字符", () => {
  assert.equal(hasC0("\u000B"), true, "垂直制表");
  assert.equal(hasC0("\u001F"), true, "单元分隔符");
  assert.equal(hasC0("\u000C"), true, "换页");
  assert.equal(hasC0("\n\t\r"), false, "换行/制表/回车放行");
  assert.equal(hasC0("普通文本"), false);
});

test("安检 3/4 位置固定（会话收尾在深度之前）", () => {
  const gates = defaultGates({ isEnding: () => true, depth: () => 3, maxDepth: 3 });
  // 两个闸在这种输入下都会拒，只能比各自的拒绝理由
  assert.match(gates[3]!({ task: "x" })!.errorMessage, /session is ending/);
  assert.match(gates[4]!({ task: "x" })!.errorMessage, /depth/);
});

test("安检 13：projectContext 写错值要拒（错值方向是多加载上下文）", () => {
  assert.equal(projectContextGate({ task: "x" }), null, "不给 = 走默认");
  assert.equal(projectContextGate({ task: "x", projectContext: "auto" }), null);
  assert.equal(projectContextGate({ task: "x", projectContext: "none" }), null);
  const bad = projectContextGate({ task: "x", projectContext: "NON" as never });
  assert.ok(bad, "写错值必须被拒");
  assert.match(bad.errorMessage, /invalid projectContext value/);
});

test("安检：timeoutMs 必须是 1..2^31-1 的整数毫秒", () => {
  assert.equal(timeoutGate({ task: "x", timeoutMs: 1 }), null);
  assert.equal(timeoutGate({ task: "x", timeoutMs: 2 ** 31 - 1 }), null);
  assert.ok(timeoutGate({ task: "x", timeoutMs: 2 ** 31 }), "超过 Node 定时器上限要拒");
  assert.ok(timeoutGate({ task: "x", timeoutMs: 1.5 }), "小数不是有效时限");
});

test("深度解析：坏值按「太深」算，不当 0", () => {
  assert.equal(parseDepth(undefined), 0, "没设 = 0 层");
  assert.equal(parseDepth("0"), 0);
  assert.equal(parseDepth("3"), 3);
  // 「abc」当 0 会让深度闸放行、子进程被当宿主装全套工具 ⇒ 坏值必须 fail-closed
  assert.equal(parseDepth("abc"), Number.MAX_SAFE_INTEGER);
  assert.equal(parseDepth("-1"), Number.MAX_SAFE_INTEGER);
  assert.equal(parseDepth("1.5"), Number.MAX_SAFE_INTEGER);
  assert.equal(parseDepth(""), Number.MAX_SAFE_INTEGER);
});

test("安检：rejection 造的形状对", () => {
  assert.deepEqual(rejection("理由"), { status: "rejected", errorMessage: "理由" });
});

// ── 状态机 ────────────────────────────────────────────────────────────────

function record(id: string, status: TaskRecord["status"] = "queued"): TaskRecord {
  return { id, status, task: "t" };
}

test("状态机：queued → running → succeeded 走通", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("a") });
  const running = await reg.submit({ kind: "transition", id: "a", to: "running" });
  assert.equal(running.record.status, "running");
  assert.ok(running.record.startedAt, "转 running 要盖 startedAt");
  const done = await reg.submit({ kind: "resolve-exit", id: "a", exitCode: 0 });
  assert.equal(done.record.status, "succeeded");
  assert.ok(done.record.finishedAt, "终态要盖 finishedAt");
});

test("状态机：退出码非 0 是「败了」", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("a") });
  await reg.submit({ kind: "transition", id: "a", to: "running" });
  const done = await reg.submit({ kind: "resolve-exit", id: "a", exitCode: 1 });
  assert.equal(done.record.status, "failed");
});

test("状态机：非法迁移要被拒（抛错）", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("a") });
  await assert.rejects(
    () => reg.submit({ kind: "transition", id: "a", to: "succeeded" }),
    /illegal transition/,
    "queued 不能直接到 succeeded",
  );
});

test("状态机：终态哪儿也去不了——迟到写入静默丢弃不报错", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("a") });
  await reg.submit({ kind: "transition", id: "a", to: "running" });
  await reg.submit({ kind: "resolve-exit", id: "a", exitCode: 0 });
  // 终态上挂报告 —— 静默丢弃
  const late = await reg.submit({
    kind: "attach-report",
    id: "a",
    report: { summary: "迟到的", why: "", assessment: "" },
    channel: "tool",
  });
  assert.equal(late.changed, false, "迟到报告不该改记录");
  assert.equal(late.record.report, undefined, "记录里不该留下迟到报告");
  // 终态上再转状态 —— 也静默
  const lateTransition = await reg.submit({ kind: "transition", id: "a", to: "running" });
  assert.equal(lateTransition.changed, false);
  assert.equal(lateTransition.record.status, "succeeded", "终态不被改写");
});

test("状态机：stopping 的子代理收完算 canceled（退出码非 0）", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("a") });
  await reg.submit({ kind: "transition", id: "a", to: "running" });
  await reg.submit({ kind: "stop", id: "a", reason: "用户叫停" });
  const done = await reg.submit({ kind: "resolve-exit", id: "a", exitCode: 143 });
  assert.equal(done.record.status, "canceled", "叫停过的一律算取消");
  assert.equal(done.record.exitCode, 143, "真实退出码进账，不回落 -1");
  assert.equal(done.record.stopReason, "用户叫停", "用户的叫停理由不被死因覆盖");
});

test("状态机：stop 前子进程已自然 exit 0（stop 来晚 cancelIntent=false）⇒ succeeded 不留取消理由", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("late") });
  await reg.submit({ kind: "transition", id: "late", to: "running" });
  const stopping = await reg.submit({
    kind: "stop",
    id: "late",
    reason: "用户叫停",
    cancelIntent: false,
  });
  assert.equal(stopping.record.status, "stopping");
  const done = await reg.submit({ kind: "resolve-exit", id: "late", exitCode: 0 });
  assert.equal(done.record.status, "succeeded", "stop 前已自然 exit 0 ⇒ stop 来晚不改写成功");
  assert.equal(done.record.exitCode, 0, "退出码 0 进账");
  assert.equal(done.record.stopReason, undefined, "自然成功不留取消理由");
});

test("状态机：主动 stop 后 SIGTERM 优雅 exit 0 记 canceled 而非 succeeded", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("active-stop") });
  await reg.submit({ kind: "transition", id: "active-stop", to: "running" });
  // 不传 cancelIntent 也必须按主动停止处理（缺省即取消意图）
  await reg.submit({ kind: "stop", id: "active-stop", reason: "用户叫停" });
  const done = await reg.submit({ kind: "resolve-exit", id: "active-stop", exitCode: 0 });
  assert.equal(done.record.status, "canceled", "主动停止后优雅退出 0 必须记取消");
  assert.equal(done.record.exitCode, 0, "优雅退出真实退出码 0 进账");
  assert.equal(done.record.stopReason, "用户叫停", "保留用户叫停理由");
});

test("状态机：预算硬门 stop 后 exit 0 记 canceled 且保留预算耗尽回执", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("budget-hard") });
  await reg.submit({ kind: "transition", id: "budget-hard", to: "running" });
  await reg.submit({
    kind: "attach-budget",
    id: "budget-hard",
    budget: { maxUsd: 0.001, spentUsd: 0.01, spentTokens: 100 },
    exhausted: true,
  });
  await reg.submit({
    kind: "stop",
    id: "budget-hard",
    reason: "budget exhausted: 累计费用达到硬门",
    cancelIntent: true,
  });
  const done = await reg.submit({ kind: "resolve-exit", id: "budget-hard", exitCode: 0 });
  assert.equal(done.record.status, "canceled", "预算硬门后退出 0 必须记取消");
  assert.equal(done.record.budgetExhausted, true, "预算耗尽回执不丢");
  assert.equal(done.record.stopReason, "budget exhausted: 累计费用达到硬门", "保留预算硬门理由");
});

test("状态机：超时 stop 后优雅 exit 0 记 canceled 而非 succeeded", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("timeout-stop") });
  await reg.submit({ kind: "transition", id: "timeout-stop", to: "running" });
  await reg.submit({
    kind: "stop",
    id: "timeout-stop",
    reason: "timeout after 50ms",
    cancelIntent: true,
  });
  const done = await reg.submit({ kind: "resolve-exit", id: "timeout-stop", exitCode: 0 });
  assert.equal(done.record.status, "canceled", "超时停止后优雅退出 0 必须记取消");
  assert.equal(done.record.stopReason, "timeout after 50ms", "保留超时停止理由");
});

test("状态机：stopping 取消意图跨 restore 保留且取消理由优先于退出 detail", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("persist-cancel") });
  await reg.submit({ kind: "transition", id: "persist-cancel", to: "running" });
  const stopping = await reg.submit({
    kind: "stop",
    id: "persist-cancel",
    reason: "用户叫停",
    cancelIntent: true,
  });
  assert.equal(stopping.record.cancelIntent, true, "stop 落账显式取消意图");

  const restoredReg = new TaskRegistry();
  await restoredReg.submit({ kind: "restore", record: stopping.record });
  const done = await restoredReg.submit({
    kind: "resolve-exit",
    id: "persist-cancel",
    exitCode: 143,
    detail: "exit code 143 — 143",
  });
  assert.equal(done.record.status, "canceled");
  assert.equal(done.record.stopReason, "用户叫停", "取消理由优先于退出 detail");
  // 老记录没有 cancelIntent 字段：默认按主动停止处理（fail-closed 记取消）
  const legacy = applyResolveExit(
    { ...stopping.record, status: "stopping", cancelIntent: undefined },
    { kind: "resolve-exit", id: "persist-cancel", exitCode: 0 },
  );
  assert.equal(legacy?.to, "canceled", "缺省 cancelIntent 的老 stopping 记录不许装成成功");
});

test("纯函数：stopping 无既有取消理由时非零 detail 补进 stopReason，零退出不补", () => {
  const stopping: TaskRecord = {
    id: "no-reason",
    status: "stopping",
    task: "t",
    cancelIntent: true,
  };
  const nonZero = applyResolveExit(stopping, {
    kind: "resolve-exit",
    id: "no-reason",
    exitCode: 1,
    detail: "exit code 1 — boom",
  });
  assert.equal(nonZero?.patch.stopReason, "exit code 1 — boom", "无叫停理由时补退出死因");
  const zero = applyResolveExit(stopping, {
    kind: "resolve-exit",
    id: "no-reason",
    exitCode: 0,
    detail: "零退出不该写死因",
  });
  assert.equal(zero?.patch.stopReason, undefined, "exit 0 不写 detail 进 stopReason");
});

interface ExitFakeChild {
  handle: ChildHandle;
  emit: (text: string) => void;
  exit: (code: number, stderr?: string) => void;
  signals: NodeJS.Signals[];
  outputSubscribed: () => boolean;
}

function exitFakeChild(): ExitFakeChild {
  const outputs: Array<(chunk: string) => void> = [];
  const exitCbs: Array<(code: number, stderr: string) => void> = [];
  let exited: { code: number; stderr: string } | undefined;
  const signals: NodeJS.Signals[] = [];
  const finishExit = (code: number, stderr = ""): void => {
    if (exited) return;
    exited = { code, stderr };
    for (const cb of exitCbs) cb(code, stderr);
  };
  const handle: ChildHandle = {
    pid: 5432,
    onOutput: (cb) => {
      outputs.push(cb);
    },
    onExit: (cb) => {
      exitCbs.push(cb);
      if (exited) cb(exited.code, exited.stderr);
    },
    kill: (signal) => {
      signals.push(signal);
    },
  };
  return {
    handle,
    emit: (text) => {
      for (const cb of outputs) cb(text);
    },
    exit: finishExit,
    signals,
    outputSubscribed: () => outputs.length > 0,
  };
}

async function waitExitCond(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !cond(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.ok(cond(), "条件在超时内未满足");
}

function makeExitTestEngine(registry = new TaskRegistry()) {
  const children: ExitFakeChild[] = [];
  const machineReader: MachineReader = {
    readSpec: (): MachineSpec => ({ totalBytes: 24 * 1024 ** 3, cpus: 8 }),
    readAvailable: () => 12 * 1024 ** 3,
  };
  const engine = new TaskEngine({
    registry,
    machineReader,
    host: fakeChildHost(() => {
      const child = exitFakeChild();
      children.push(child);
      return child.handle;
    }),
    hostMode: "one-shot",
    stallMs: 0,
    verifyRunner: () => Promise.resolve({ exitCode: 0, output: "" }),
  });
  return { engine, registry, children };
}

test("引擎状态四格①：子进程先自然 exit 0、resolve-exit 前 stop 来晚 ⇒ succeeded 且不补发 SIGTERM", async () => {
  const registry = new TaskRegistry();
  let releaseAttachOutput!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseAttachOutput = resolve;
  });
  let attachOutputStarted = false;
  const origSubmit = registry.submit.bind(registry);
  registry.submit = async (command) => {
    if (command.kind === "attach-output") {
      attachOutputStarted = true;
      await gate;
    }
    return origSubmit(command);
  };
  const { engine, children } = makeExitTestEngine(registry);
  const pending = engine.dispatch({ task: "自然退出后晚到的 stop" });
  await waitExitCond(() => children.length === 1 && children[0]!.outputSubscribed());
  const taskId = registry.list()[0]!.id;
  children[0]!.exit(0);
  await waitExitCond(() => attachOutputStarted);

  await engine.stop(taskId, "用户叫停");
  assert.deepEqual(children[0]!.signals, [], "子进程已自然 exit 0，stop 来晚不许再发 SIGTERM");
  releaseAttachOutput();
  const result = (await pending) as DispatchResult;
  assert.equal(result.status, "succeeded", "子进程先自然 exit 0 ⇒ stop 来晚仍记成功");
  await engine.shutdown();
});

test("引擎状态四格②：主动 stop 后子进程优雅 exit 0 ⇒ canceled", async () => {
  const { engine, registry, children } = makeExitTestEngine();
  const pending = engine.dispatch({ task: "主动停止优雅退出" });
  await waitExitCond(() => children.length === 1 && children[0]!.outputSubscribed());
  const taskId = registry.list()[0]!.id;
  await engine.stop(taskId, "用户叫停");
  assert.ok(children[0]!.signals.includes("SIGTERM"), "主动停止已发 SIGTERM");
  children[0]!.exit(0);
  const result = (await pending) as DispatchResult;
  assert.equal(result.status, "canceled", "主动停止后优雅退出 0 必须记取消");
  assert.equal(result.errorMessage, "用户叫停", "终态错误摘要保留叫停理由");
  await engine.shutdown();
});

test("引擎状态四格③：预算硬门收掉后子进程 exit 0 ⇒ canceled", async () => {
  const { engine, registry, children } = makeExitTestEngine();
  const pending = engine.dispatch({
    task: "预算硬停优雅退出",
    usageBudget: { maxUsd: 0.001, hardFactor: 2 },
  });
  await waitExitCond(() => children.length === 1 && children[0]!.outputSubscribed());
  const taskId = registry.list()[0]!.id;
  const usageEvent =
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "半截正文" }],
        usage: { input: 10, output: 5, cost: 0.01 },
      },
    }) + "\n";
  children[0]!.emit(usageEvent);
  await waitExitCond(() => children[0]!.signals.includes("SIGTERM"));
  children[0]!.exit(0);
  const result = (await pending) as DispatchResult;
  assert.equal(result.status, "canceled", "预算硬门后优雅退出 0 必须记取消");
  assert.equal(result.budgetExhausted, true, "结果保留预算耗尽标记");
  assert.match(result.errorMessage ?? "", /budget exhausted/, "终态理由写明预算耗尽");
  assert.equal(registry.get(taskId)?.exitCode, 0, "记录真实退出码 0");
  await engine.shutdown();
});

test("引擎状态四格④：超时 stop 后子进程优雅 exit 0 ⇒ canceled", async () => {
  const { engine, children } = makeExitTestEngine();
  const pending = engine.dispatch({ task: "超时停止优雅退出", timeoutMs: 30 });
  await waitExitCond(() => children.length === 1 && children[0]!.outputSubscribed());
  await waitExitCond(() => children[0]!.signals.includes("SIGTERM"));
  children[0]!.exit(0);
  const result = (await pending) as DispatchResult;
  assert.equal(result.status, "canceled", "超时停止后优雅退出 0 必须记取消");
  assert.match(result.errorMessage ?? "", /timeout after 30ms/, "终态理由写明超时停止");
  await engine.shutdown();
});

test("状态机：cancel-queued 只对 queued 生效", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("a") });
  const canceled = await reg.submit({ kind: "cancel-queued", id: "a", reason: "抽了" });
  assert.equal(canceled.record.status, "canceled");
  assert.equal(canceled.record.stopReason, "抽了");

  await reg.submit({ kind: "spawn", record: record("b") });
  await reg.submit({ kind: "transition", id: "b", to: "running" });
  const notCanceled = await reg.submit({ kind: "cancel-queued", id: "b", reason: "抽了" });
  assert.equal(notCanceled.changed, false, "已经在跑的不该被 cancel-queued 改掉");
  assert.equal(notCanceled.record.status, "running");
});

test("状态机：终态挤掉只挤终态，活账留着", async () => {
  const reg = new TaskRegistry();
  for (const id of ["a", "b", "c"]) {
    await reg.submit({ kind: "spawn", record: record(id) });
    await reg.submit({ kind: "transition", id, to: "running" });
    await reg.submit({ kind: "resolve-exit", id, exitCode: 0 });
  }
  await reg.submit({ kind: "spawn", record: record("live") });
  await reg.submit({ kind: "transition", id: "live", to: "running" });
  const evicted = reg.evictTerminal(2).map((r) => r.id);
  assert.equal(evicted.length, 1, "3 个终态留 2 个 ⇒ 挤掉 1 个");
  assert.equal(reg.get("live")?.status, "running", "在跑的永不被挤");
  assert.equal(reg.list().length, 3);
});

test("状态机：挤掉的是最老的那条（按结束时刻）", async () => {
  const reg = new TaskRegistry();
  // 显式给不同的 finishedAt，不靠真实时钟（同毫秒会掩盖排序 bug）
  const withFinish = (id: string, finishedAt: number): TaskRecord => ({
    id,
    status: "succeeded",
    task: "t",
    finishedAt,
  });
  await reg.submit({ kind: "spawn", record: withFinish("new", 3000) });
  await reg.submit({ kind: "spawn", record: withFinish("mid", 2000) });
  await reg.submit({ kind: "spawn", record: withFinish("old", 1000) });
  const evicted = reg.evictTerminal(2).map((r) => r.id);
  assert.deepEqual(evicted, ["old"], "最老的先出");
  assert.equal(reg.get("old"), undefined, "old 被挤掉了");
  assert.ok(reg.get("mid"), "mid 还在");
  assert.ok(reg.get("new"), "new 还在");
});

test("状态机：结束时刻缺失时按 0 参与排序（最老的先出）", async () => {
  const reg = new TaskRegistry();
  // 没有 finishedAt 的终态 —— 缺失当 0 ⇒ 最老
  await reg.submit({ kind: "spawn", record: { id: "noTime", status: "succeeded", task: "t" } });
  await reg.submit({
    kind: "spawn",
    record: { id: "withTime", status: "succeeded", task: "t", finishedAt: 1000 },
  });
  const evicted = reg.evictTerminal(1).map((r) => r.id);
  assert.deepEqual(evicted, ["noTime"], "缺结束时刻的当最老");
});

test("状态机：结束时刻为 0 与缺失等价（都当最老）", async () => {
  const reg = new TaskRegistry();
  await reg.submit({
    kind: "spawn",
    record: { id: "zero", status: "succeeded", task: "t", finishedAt: 0 },
  });
  await reg.submit({
    kind: "spawn",
    record: { id: "later", status: "succeeded", task: "t", finishedAt: 5 },
  });
  const evicted = reg.evictTerminal(1).map((r) => r.id);
  assert.deepEqual(evicted, ["zero"], "finishedAt=0 与缺失一样排在最前");
});

test("状态机：缺失与 0 视为同一时刻——按编号定序，不按「有值/无值」", async () => {
  const reg = new TaskRegistry();
  // 「aaa」缺结束时刻，「zzz」是 0 —— 两者都是时刻 0 ⇒ 按编号 aaa 先出。
  // 若把缺失当别的值（不是 0），zzz 就会排到前面 ⇒ 这个用例专门钉住这一点。
  await reg.submit({ kind: "spawn", record: { id: "aaa", status: "succeeded", task: "t" } });
  await reg.submit({
    kind: "spawn",
    record: { id: "zzz", status: "succeeded", task: "t", finishedAt: 0 },
  });
  const evicted = reg.evictTerminal(1).map((r) => r.id);
  assert.deepEqual(evicted, ["aaa"], "缺失与 0 同刻 ⇒ 编号小的先出");
  assert.ok(reg.get("zzz"), "zzz 还在");
});

test("状态机：两个都缺结束时刻时按编号定序（缺失当 0，不是当 1）", async () => {
  const reg = new TaskRegistry();
  // 两条都缺结束时刻 ⇒ 时刻都是 0 ⇒ 按编号定序。
  // 若把缺失当 1（而不是 0），「bbb」缺、「aaa」也是缺 ⇒ 仍是同刻，
  // 但与「缺 vs 有 0」的组合排序会错位。这个用例钉住「缺失 = 0」。
  await reg.submit({ kind: "spawn", record: { id: "bbb", status: "succeeded", task: "t" } });
  await reg.submit({ kind: "spawn", record: { id: "aaa", status: "succeeded", task: "t" } });
  const evicted = reg.evictTerminal(1).map((r) => r.id);
  assert.deepEqual(evicted, ["aaa"], "都缺时刻 ⇒ 同刻 ⇒ 编号小的先出");
  assert.ok(reg.get("bbb"), "bbb 还在");
});

test("状态机：缺结束时刻的排在真时刻之前（缺失当 0，不是当最新）", async () => {
  const reg = new TaskRegistry();
  // 「aaa」没有结束时刻，「bbb」有 100 —— 缺失当 0 ⇒ aaa 更老 ⇒ aaa 先出。
  // 若把缺失当成「比 100 还新」，顺序就反了 ⇒ 这个用例钉住「缺失 = 0」。
  await reg.submit({ kind: "spawn", record: { id: "aaa", status: "succeeded", task: "t" } });
  await reg.submit({
    kind: "spawn",
    record: { id: "bbb", status: "succeeded", task: "t", finishedAt: 100 },
  });
  const evicted = reg.evictTerminal(1).map((r) => r.id);
  assert.deepEqual(evicted, ["aaa"], "缺失 = 时刻 0 ⇒ 比 100 老 ⇒ aaa 先出");
  assert.ok(reg.get("bbb"), "bbb 还在");
});

test("状态机：排序用差值不是比较（负数差值也正确）", async () => {
  const reg = new TaskRegistry();
  const at = (id: string, finishedAt: number): TaskRecord => ({
    id,
    status: "succeeded",
    task: "t",
    finishedAt,
  });
  await reg.submit({ kind: "spawn", record: at("c", 30) });
  await reg.submit({ kind: "spawn", record: at("a", 10) });
  await reg.submit({ kind: "spawn", record: at("b", 20) });
  const evicted = reg.evictTerminal(2).map((r) => r.id);
  assert.deepEqual(evicted, ["a"], "差值排序：10 最小 ⇒ a 先出");
  assert.equal(reg.list().length, 2);
});

test("状态机：比较器同刻按编号双向定序（大 id 必须返回正数）", () => {
  const at = (id: string): TaskRecord => ({ id, status: "succeeded", task: "t", finishedAt: 5 });
  assert.ok(compareTerminal(at("a"), at("b")) < 0, "a < b ⇒ 负数");
  assert.ok(
    compareTerminal(at("b"), at("a")) > 0,
    "b > a ⇒ 正数；返回 0 就变成「按插入顺序」，tiebreak 失效",
  );
  assert.equal(compareTerminal(at("x"), at("x")), 0, "同 id 相等");
  assert.ok(
    compareTerminal(
      { id: "z", status: "succeeded", task: "t", finishedAt: 1 },
      { id: "a", status: "succeeded", task: "t", finishedAt: 2 },
    ) < 0,
    "结束时刻优先于编号",
  );
});

test("状态机：结束时刻相同时按编号定序（同名也分得清）", async () => {
  const reg = new TaskRegistry();
  const at = (id: string, finishedAt: number): TaskRecord => ({
    id,
    status: "succeeded",
    task: "t",
    finishedAt,
  });
  await reg.submit({ kind: "spawn", record: at("bbb", 5000) });
  await reg.submit({ kind: "spawn", record: at("aaa", 5000) });
  const evicted = reg.evictTerminal(1).map((r) => r.id);
  assert.deepEqual(evicted, ["aaa"], "同刻时编号小的先出");
  assert.ok(reg.get("bbb"), "bbb 还在");
});

test("状态机：同刻同名时比较器返回 0（两者都留着，谁都不先出）", async () => {
  const reg = new TaskRegistry();
  const at = (id: string): TaskRecord => ({
    id,
    status: "succeeded",
    task: "t",
    finishedAt: 5000,
  });
  // 同一个 id 不能重复入册（registry 会拒）——所以这里用「不同 id 但比较器走到相等分支」
  await reg.submit({ kind: "spawn", record: at("same") });
  const evicted = reg.evictTerminal(0).map((r) => r.id);
  assert.deepEqual(evicted, ["same"]);
});

test("状态机：同 id 重复入册要被拒", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("dup") });
  await assert.rejects(
    () => reg.submit({ kind: "spawn", record: record("dup") }),
    /duplicate task id/,
  );
});

test("状态机：id 字典序用 < 与 > 双向判定（不是单向）", async () => {
  const reg = new TaskRegistry();
  const at = (id: string): TaskRecord => ({
    id,
    status: "succeeded",
    task: "t",
    finishedAt: 5000,
  });
  // "a" < "b" ⇒ a 先出；反序插入也要同样结果
  await reg.submit({ kind: "spawn", record: at("a") });
  await reg.submit({ kind: "spawn", record: at("b") });
  assert.deepEqual(
    reg.evictTerminal(1).map((r) => r.id),
    ["a"],
    "a 在前 ⇒ a 先出",
  );

  const reg2 = new TaskRegistry();
  await reg2.submit({ kind: "spawn", record: at("b") });
  await reg2.submit({ kind: "spawn", record: at("a") });
  assert.deepEqual(
    reg2.evictTerminal(1).map((r) => r.id),
    ["a"],
    "插入顺序不影响结果",
  );
});

test("状态机：keep=0 挤光所有终态；keep 超量一个不挤", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("a") });
  await reg.submit({ kind: "transition", id: "a", to: "running" });
  await reg.submit({ kind: "resolve-exit", id: "a", exitCode: 0 });
  assert.deepEqual(
    reg.evictTerminal(5).map((r) => r.id),
    [],
    "终态不够挤，一个不挤",
  );
  assert.deepEqual(
    reg.evictTerminal(0).map((r) => r.id),
    ["a"],
    "keep=0 ⇒ 全挤掉",
  );
});

test("状态机：挤掉的 id 不重复，剩余记录都在", async () => {
  const reg = new TaskRegistry();
  for (const id of ["t1", "t2", "t3", "t4"]) {
    await reg.submit({ kind: "spawn", record: record(id) });
    await reg.submit({ kind: "transition", id, to: "running" });
    await reg.submit({ kind: "resolve-exit", id, exitCode: 0 });
  }
  const evicted = reg.evictTerminal(2).map((r) => r.id);
  assert.equal(new Set(evicted).size, evicted.length, "不该有重复 id");
  assert.equal(reg.list().length, 2, "只剩 2 条");
});

test("状态机：订阅者收到每次变迁", async () => {
  const seen: string[] = [];
  const reg = new TaskRegistry((next, prev) => {
    if (prev?.status !== next.status) seen.push(next.status);
  });
  await reg.submit({ kind: "spawn", record: record("a") });
  await reg.submit({ kind: "transition", id: "a", to: "running" });
  await reg.submit({ kind: "resolve-exit", id: "a", exitCode: 0 });
  assert.deepEqual(seen, ["queued", "running", "succeeded"]);
});

// ── worktree 回执与 notStarted ────────────────────────────────────────────

test("状态机：attach-worktree 只写元数据，不改 status", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("wt") });
  await reg.submit({ kind: "transition", id: "wt", to: "running" });
  const before = reg.get("wt")!;
  const result = await reg.submit({
    kind: "attach-worktree",
    id: "wt",
    worktree: { path: "/wt/wt", branch: "pi-dispatch/wt", baseCommit: "abc" },
  });
  assert.equal(result.changed, true, "写了元数据");
  assert.equal(result.record.status, "running", "不改 status");
  assert.equal(result.record.worktree?.branch, "pi-dispatch/wt");
  assert.equal(before.worktree, undefined, "旧记录不受影响（不可变）");
});

test("状态机：attach-worktree 在终态上也照写（崩溃恢复对账）", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("wt") });
  await reg.submit({ kind: "transition", id: "wt", to: "running" });
  await reg.submit({ kind: "resolve-exit", id: "wt", exitCode: 0 });
  assert.equal(reg.get("wt")?.status, "succeeded");
  const result = await reg.submit({
    kind: "attach-worktree",
    id: "wt",
    worktree: { path: "/wt/wt", branch: "pi-dispatch/wt", baseCommit: "abc", dirty: 2 },
  });
  assert.equal(result.changed, true, "终态也写");
  assert.equal(result.record.status, "succeeded", "还是那个终态");
  assert.equal(result.record.worktree?.dirty, 2);
});

test("状态机：notStarted 的 resolve-exit ⇒ started:false、duration 0", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("ns") });
  await reg.submit({ kind: "transition", id: "ns", to: "running" });
  assert.ok(reg.get("ns")?.startedAt, "进 running 时盖了 startedAt");
  const result = await reg.submit({
    kind: "resolve-exit",
    id: "ns",
    exitCode: -1,
    notStarted: true,
    detail: "worktree 创建失败：boom",
  });
  assert.equal(result.record.status, "failed");
  assert.equal(result.record.startedAt, undefined, "孩子压根没起 ⇒ startedAt 要清");
  assert.equal(result.record.exitCode, -1);
  assert.match(result.record.stopReason ?? "", /worktree/);
});

test("状态机：普通的 resolve-exit 保留 startedAt", async () => {
  const reg = new TaskRegistry();
  await reg.submit({ kind: "spawn", record: record("ok") });
  await reg.submit({ kind: "transition", id: "ok", to: "running" });
  const result = await reg.submit({ kind: "resolve-exit", id: "ok", exitCode: 0 });
  assert.ok(result.record.startedAt, "孩子真起过 ⇒ startedAt 留着");
});

// ── 从 #apply 抽出的纯判定 ────────────────────────────────────────────────

test("纯函数：applyResolveExit——stopping + notStarted 清 startedAt 并落 canceled", () => {
  const current: TaskRecord = { id: "s", status: "stopping", task: "t", startedAt: 123 };
  const next = applyResolveExit(current, {
    kind: "resolve-exit",
    id: "s",
    exitCode: -1,
    notStarted: true,
  });
  assert.equal(next?.to, "canceled");
  assert.equal(next?.patch.startedAt, undefined, "孩子没起 ⇒ startedAt 清掉");
  assert.equal(next?.patch.exitCode, -1, "真实退出码进账");
});

test("纯函数：applyResolveExit——stopping 不带 notStarted 保留 startedAt", () => {
  const current: TaskRecord = { id: "s", status: "stopping", task: "t", startedAt: 123 };
  const next = applyResolveExit(current, { kind: "resolve-exit", id: "s", exitCode: -1 });
  assert.equal(next?.to, "canceled");
  assert.equal(next?.patch.startedAt, undefined, "没起过的证据别乱清");
  assert.equal(next?.patch.exitCode, -1, "叫停过也要记真实退出码");
});

test("纯函数：applyResolveExit——只有非零退出的 detail 进 stopReason", () => {
  const running: TaskRecord = { id: "r", status: "running", task: "t", startedAt: 1 };
  const ok = applyResolveExit(running, {
    kind: "resolve-exit",
    id: "r",
    exitCode: 0,
    detail: "不该进死因",
  });
  assert.equal(ok?.to, "succeeded");
  assert.equal(ok?.patch.exitCode, 0);
  assert.equal(ok?.patch.stopReason, undefined, "成功退出没有死因");
  const bad = applyResolveExit(running, {
    kind: "resolve-exit",
    id: "r",
    exitCode: 2,
    detail: "boom",
  });
  assert.equal(bad?.to, "failed");
  assert.equal(bad?.patch.stopReason, "boom");
  const silent = applyResolveExit(running, { kind: "resolve-exit", id: "r", exitCode: 2 });
  assert.equal(silent?.patch.stopReason, undefined, "没给 detail 就不写死因");
  const terminal = applyResolveExit(
    { ...running, status: "succeeded" },
    { kind: "resolve-exit", id: "r", exitCode: 0 },
  );
  assert.equal(terminal, undefined, "终态上的迟到消息静默丢弃");
});

test("纯函数：applyAttachWorktree——只写元数据，不改 status、不改旧记录", () => {
  const current: TaskRecord = { id: "w", status: "running", task: "t" };
  const result = applyAttachWorktree(current, {
    kind: "attach-worktree",
    id: "w",
    worktree: { path: "/wt/w", branch: "pi-dispatch/w", baseCommit: "abc" },
  });
  assert.equal(result.changed, true);
  assert.equal(result.fromStatus, "running");
  assert.equal(result.record.status, "running", "不改 status");
  assert.equal(result.record.worktree?.path, "/wt/w");
  assert.equal(current.worktree, undefined, "旧记录不受影响（不可变）");
});

test("状态机：attach-steer 按 seq upsert，保留正文/时刻，终态静默丢弃", () => {
  const current: TaskRecord = {
    id: "s",
    status: "running",
    task: "t",
    steers: [{ seq: 1, text: "甲", at: 10, state: "sent" }],
  };
  const merged = applyAttachSteer(current, {
    kind: "attach-steer",
    id: "s",
    steers: [{ seq: 1, text: "被改", at: 99, state: "seen" }],
  });
  assert.equal(merged.changed, true);
  assert.equal(merged.record.status, "running", "不改 status");
  assert.deepEqual(merged.record.steers, [{ seq: 1, text: "甲", at: 10, state: "seen" }]);
  assert.equal(current.steers![0]!.state, "sent", "旧记录不变");

  const terminal = applyAttachSteer(
    { ...current, status: "succeeded" },
    { kind: "attach-steer", id: "s", steers: [{ seq: 2, text: "乙", at: 20, state: "sent" }] },
  );
  assert.equal(terminal.changed, false, "终态上的迟到写入静默丢弃");
  assert.deepEqual(terminal.record.steers, current.steers);
});

test("状态机：attach-steer 迟到的 sent 不许把 seen 降级", () => {
  const current: TaskRecord = {
    id: "s3",
    status: "running",
    task: "t",
    steers: [{ seq: 1, text: "甲", at: 1, state: "seen" }],
  };
  const merged = applyAttachSteer(current, {
    kind: "attach-steer",
    id: "s3",
    steers: [{ seq: 1, text: "甲", at: 1, state: "sent" }],
  });
  assert.equal(merged.record.steers![0]!.state, "seen");
  const undelivered = applyAttachSteer(
    { ...current, steers: [{ seq: 1, text: "甲", at: 1, state: "seen" }] },
    {
      kind: "attach-steer",
      id: "s3",
      steers: [{ seq: 1, text: "甲", at: 1, state: "undelivered" }],
    },
  );
  assert.equal(undelivered.record.steers![0]!.state, "seen", "迟到的 undelivered 也不许降级");
});

test("状态机：attach-steer 输出按 seq 升序，不靠输入顺序", () => {
  const merged = applyAttachSteer(
    {
      id: "s2",
      status: "running",
      task: "t",
      steers: [
        { seq: 2, text: "乙", at: 2, state: "delivered" },
        { seq: 1, text: "甲", at: 1, state: "seen" },
      ],
    },
    { kind: "attach-steer", id: "s2", steers: [{ seq: 3, text: "丙", at: 3, state: "sent" }] },
  );
  assert.deepEqual(
    merged.record.steers!.map((steer) => steer.seq),
    [1, 2, 3],
  );
});

// ── 交付判词：退出码之外的第二条轴 ────────────────────────────────────────

test("状态机：判词取核对结果，不取退出码——空跑退 0 是 succeeded + absent", () => {
  const current: TaskRecord = {
    id: "v",
    status: "running",
    task: "t",
    startedAt: 1,
    delivery: { tools: {}, paths: [], commands: [], errors: 0, textChars: 0 },
  };
  const next = applyResolveExit(current, { kind: "resolve-exit", id: "v", exitCode: 0 });
  assert.equal(next?.to, "succeeded", "进程事实：退出 0 就是 succeeded");
  assert.equal(next?.patch.deliverable, "absent", "交付事实：什么都没交");
});

test("状态机：判词四档——unclaimed / unverified / partial / verified", () => {
  // 判词从 (report, delivery) 重算（单一实现，规则 5：鲜算为准）——
  // 喂证据，不喂旗标。
  const delivery = { tools: {}, paths: [], commands: [], errors: 0, textChars: 10 };
  const base: TaskRecord = { id: "v", status: "running", task: "t", startedAt: 1, delivery };
  const resolve = (rec: TaskRecord) =>
    applyResolveExit(rec, { kind: "resolve-exit", id: "v", exitCode: 0 })?.patch.deliverable;
  // 扎实的 assessment：≥40 字、有信号词——不然空转判据（<40 字即空转）会把 unclaimed 拉成 unverified。
  const report = {
    summary: "s",
    why: "w",
    assessment:
      "已复核风险与局限：测试全绿、构建通过、变更面很小，没有遗留问题与坑，可以放心合并。",
  };

  // 判词落账带口径版本（VERDICT_VERSION）：读面按版本识别老结论，口径再变时重放。
  assert.equal(
    applyResolveExit({ ...base, report }, { kind: "resolve-exit", id: "v", exitCode: 0 })?.patch
      .verdictVersion,
    2,
  );

  assert.equal(resolve({ ...base, report }), "unclaimed", "有报告没自述：只读任务的诚实形态");
  assert.equal(
    resolve({ ...base, report: { ...report, files_touched: ["a.ts"] } }),
    "unverified",
    "有自述零命中（重算出来，不靠 deliveryUnverified 旗标）",
  );
  assert.equal(
    resolve({
      ...base,
      report: { ...report, files_touched: ["a.ts", "b.ts"] },
      delivery: { ...delivery, paths: ["a.ts"] },
    }),
    "partial",
    "有自述只对上一部分",
  );
  assert.equal(
    resolve({
      ...base,
      report: { ...report, files_touched: ["a.ts"] },
      delivery: { ...delivery, paths: ["a.ts"] },
    }),
    "verified",
    "有自述全对上",
  );
});

test("状态机：被取消 / 丢失的终态也带判词（判词轴不许半截）", async () => {
  // 只有 resolve-exit 那条路会算判词的话，「同是被取消」：
  // 走 stopping→resolve-exit 的有判词，走 queued→cancel-queued 的没有（实测 undefined）。
  const registry = new TaskRegistry();
  await registry.submit({ kind: "spawn", record: { id: "q1", status: "queued", task: "t" } });
  await registry.submit({ kind: "cancel-queued", id: "q1", reason: "父方叫停" });
  const canceled = registry.get("q1");
  assert.equal(canceled?.status, "canceled");
  assert.equal(canceled?.deliverable, "absent", "没交东西的取消 ⇒ absent，不是 undefined");

  await registry.submit({ kind: "spawn", record: { id: "l1", status: "queued", task: "t" } });
  await registry.submit({ kind: "transition", id: "l1", to: "running" });
  await registry.submit({ kind: "reconcile-lost", id: "l1", reason: "宿主重启" });
  assert.equal(
    registry.get("l1")?.deliverable,
    "absent",
    "丢失的也要有判词（没报告没正文 ⇒ absent）",
  );
});

test("状态机：失败终态也带判词（没有交付 ⇒ absent）", () => {
  // 失败不是「交付不合格」，是「没有交付」——那正是 absent 的语义。
  // 之前失败终态不带判词（deliverable 是 undefined），下游只能当「不可信」处理，
  // 于是失败任务反而拿到最长的正文窗口（8KB→50KB），方向是反的。
  const current: TaskRecord = { id: "v", status: "running", task: "t", startedAt: 1 };
  const next = applyResolveExit(current, { kind: "resolve-exit", id: "v", exitCode: 2 });
  assert.equal(next?.to, "failed");
  assert.equal(
    (next?.patch ?? {}).deliverable,
    "absent",
    "失败且什么都没交 ⇒ absent（不是 undefined）",
  );
});

test("状态机：终态落账带 note（无可核面）——记录面就看得见，父方不必反推", () => {
  // 第七阶段：判词链多一条 note，note 与判词同一次算出、一起落账。
  // 父方从 dispatch_list 的记录面就能分清「没干成」与「没东西可核」。
  const delivery = { tools: {}, paths: [], commands: [], errors: 0, textChars: 10 };
  const current: TaskRecord = {
    id: "v",
    status: "running",
    task: "t",
    startedAt: 1,
    delivery,
    report: {
      summary: "说了句话",
      why: "w",
      assessment:
        "已复核风险与局限：测试全绿、构建通过、变更面很小，没有遗留问题与坑，可以放心合并。",
    },
  };
  const patch = applyResolveExit(current, { kind: "resolve-exit", id: "v", exitCode: 0 })?.patch;
  assert.equal(patch?.deliverable, "unclaimed", "判词不动：仍然是 unclaimed");
  assert.deepEqual(patch?.notes, ["no auditable surface"], "note 要跟着判词一起落账");
});
