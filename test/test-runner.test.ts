import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
// 门禁自身的环境卫生：继承来的 NODE_TEST_CONTEXT / PI_DISPATCH_DEPTH 会把门禁变成
// 假绿（一条用例不跑，退出码 0）或红错地方（适配层按子代理装配）。
// 端到端用临时夹具跑真跑器——断言「夹具真跑了」，不是「跑器返回 0」。
//
// 不写仓库 tracked 文件：凡是要过 `check()` 的变异都打在 tmp 目录里的源码副本上，
// 纯判定用例直接喂 `classifyBreakpointOutcome` TAP 文本；所有临时目录走 `tempRoot` 收尾必清。
//
// 等价变异（变异器杀不掉，也不该杀）：
//   `plan` 里的 `arg !== "--"` —— `--` 交给 node --test 是「后面当文件」的分隔符，
//     先摘掉与留着都得到同一份文件清单 ⇒ 等价。
//   `result.status ?? 1` 的 1 —— spawnSync 只有被子进程信号带走时 status 为 null，
//     而这里跑的是 node --test，它自己收尾；那条路只有手动 kill 才到得了 ⇒ 等价。
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
  breakpointSpecProblems,
  CASES,
  check,
  classifyBreakpointOutcome,
  failureBlock,
  isGreen,
  isRed,
  RED_KEYWORD_BLOCKLIST,
  runOne,
  type Breakpoint,
} from "../scripts/breakpoints.ts";
import { isDirectInvocation, plan, sweepLeftoverTmp } from "../scripts/test.ts";
import { tempRoot } from "./helpers/temp-root.ts";

test("门禁清扫：只删上一轮遗留的临时桶，本轮的不动（mutate 并行时不许误杀）", (t) => {
  const root = tempRoot(t, "sweep-probe-");
  const now = Date.now();
  const leftover = join(root, "dispatch-store-old");
  const current = join(root, "dispatch-board-new");
  const unrelated = join(root, "unrelated-keep");
  for (const d of [leftover, current, unrelated]) mkdirSync(d, { recursive: true });
  // 把「上一轮」的 mtime 拨到 1 小时前；本轮与无关目录保持现在
  const past = new Date(now - 60 * 60 * 1000);
  utimesSync(leftover, past, past);
  // 半秒前建的：粗粒度 mtime 的 fs（CI 的 overlayfs）上它会早于 startedAt，
  // 宽限就是为它存在的 —— 没有这条，宽限改成 0 也是绿的（本机 APFS 粒度太细）
  const recent = join(root, "dispatch-steer-recent");
  mkdirSync(recent, { recursive: true });
  const halfSecondAgo = new Date(now - 500);
  utimesSync(recent, halfSecondAgo, halfSecondAgo);

  const removed = sweepLeftoverTmp(now, root);

  assert.equal(removed, 1, "只该删上一轮那一个");
  assert.equal(existsSync(leftover), false, "上一轮遗留必须被清掉");
  assert.equal(existsSync(current), true, "本轮新建的不许动（否则 mutate 并行会误杀）");
  assert.equal(existsSync(recent), true, "半秒前建的也别动——mtime 粒度可能只到秒");
  assert.equal(existsSync(unrelated), true, "不是我们的前缀，碰都不许碰");

  rmSync(root, { recursive: true, force: true });
});
import {
  INHERITED_DISPATCH_VARS,
  INHERITED_TEST_CONTEXT,
  scrubbedEnv,
} from "../scripts/test-env.ts";

const RUNNER = fileURLToPath(new URL("../scripts/test.ts", import.meta.url));

/** 临时夹具：一条用例，跑过就写标记（有标记 = 真跑了，不是零命中）。 */
function probeFile(t: TestContext, body: string[]): { file: string; marker: string } {
  const dir = tempRoot(t, "dispatch-runner-");
  const marker = join(dir, "ran.txt");
  const file = join(dir, "probe.test.ts");
  writeFileSync(
    file,
    [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { writeFileSync } from "node:fs";',
      ...body,
      "",
    ].join("\n"),
    "utf8",
  );
  return { file, marker };
}

/** 跑一次门禁，返回退出码 + 输出 + 标记内容（undefined = 夹具根本没跑）。 */
function runRunner(
  probe: { file: string; marker: string },
  extraEnv: NodeJS.ProcessEnv,
): { status: number | null; output: string; marker: string | undefined } {
  const result = spawnSync(process.execPath, [RUNNER, probe.file], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PROBE_MARKER: probe.marker, ...extraEnv },
  });
  let ran: string | undefined;
  try {
    ran = readFileSync(probe.marker, "utf8");
  } catch {
    ran = undefined;
  }
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    marker: ran,
  };
}

test("测试门禁：旗标透传，缺文件时默认整棵 test/", () => {
  assert.deepEqual(plan([]), ["--test", "test/**/*.test.ts"]);
  assert.deepEqual(plan(["--experimental-test-coverage"]), [
    "--test",
    "--experimental-test-coverage",
    "test/**/*.test.ts",
  ]);
  assert.deepEqual(plan(["--test-name-pattern=收件", "test/child.test.ts"]), [
    "--test",
    "--test-name-pattern=收件",
    "test/child.test.ts",
  ]);
});

test("测试环境：继承来的测试上下文与派发注入全套擦掉、locale 固定，其余原样", () => {
  const env = scrubbedEnv({
    PATH: "/usr/bin",
    PI_MODEL: "m",
    NODE_TEST_CONTEXT: "child-v8",
    NODE_TEST_WORKER_ID: "7",
    PI_DISPATCH_DEPTH: "1",
    PI_DISPATCH_TASK_ID: "t-1",
    PI_DISPATCH_BLACKBOARD_DIR: "/tmp/b",
    PI_DISPATCH_BLACKBOARD_ID: "b-1",
    PI_DISPATCH_STEER_FILE: "/tmp/steer.jsonl",
    PI_DISPATCH_AST_EDIT: '{"maxFiles":10}',
    PI_DISPATCH_WRITE_GATE: "1",
    PI_DISPATCH_READ_ONLY: "strict",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin",
    PI_MODEL: "m",
    LC_ALL: "C.UTF-8",
    LANG: "C.UTF-8",
  });
  // 名单与 childEnvFor 注给孩子的全套对齐：少擦一个，子代理里跑门禁就假红
  assert.deepEqual([...INHERITED_DISPATCH_VARS].sort(), [
    "PI_DISPATCH_AST_EDIT",
    "PI_DISPATCH_BLACKBOARD_DIR",
    "PI_DISPATCH_BLACKBOARD_ID",
    "PI_DISPATCH_DEPTH",
    "PI_DISPATCH_READ_ONLY",
    "PI_DISPATCH_STEER_FILE",
    "PI_DISPATCH_TASK_ID",
    "PI_DISPATCH_WRITE_GATE",
  ]);

  // 不传 base 时读进程环境：擦口只有一个，不留旁路
  const saved = INHERITED_DISPATCH_VARS.map((key) => [key, process.env[key]] as const);
  for (const key of INHERITED_DISPATCH_VARS) process.env[key] = "leak";
  try {
    assert.equal(
      INHERITED_DISPATCH_VARS.every((key) => key in scrubbedEnv()),
      false,
    );
    assert.equal(
      INHERITED_TEST_CONTEXT.every((key) => key in scrubbedEnv()),
      false,
    );
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("测试门禁：在测试进程里也真跑用例（不再假绿，退出码照传）", (t) => {
  const probe = probeFile(t, [
    `test("夹具：写标记后失败", () => {`,
    `  writeFileSync(process.env.PROBE_MARKER ?? "", "ran");`,
    `  throw new Error("probe-must-run");`,
    `});`,
  ]);
  const run = runRunner(probe, { NODE_TEST_CONTEXT: "child-v8", NODE_TEST_WORKER_ID: "4" });
  assert.equal(run.marker, "ran", "夹具必须真跑：零命中也是退出 0，只看退出码会假绿");
  assert.equal(run.status, 1, "用例失败 ⇒ 门禁非零");
  assert.match(run.output, /probe-must-run/);
});

test("测试门禁：在派发子代理里也擦掉深度（否则适配层按子代理装配）", (t) => {
  const probe = probeFile(t, [
    `test("夹具：深度标记必须是空的", () => {`,
    `  writeFileSync(process.env.PROBE_MARKER ?? "", String(process.env.PI_DISPATCH_DEPTH ?? "absent"));`,
    `  assert.equal(process.env.PI_DISPATCH_DEPTH, undefined);`,
    `});`,
  ]);
  const run = runRunner(probe, { PI_DISPATCH_DEPTH: "2" });
  assert.equal(run.marker, "absent");
  assert.equal(run.status, 0, run.output);
});

test("测试门禁：0 用例不许退出 0（glob 写错不许假绿）", () => {
  const result = spawnSync(process.execPath, [RUNNER, "test/**/*.nope.ts"], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env },
  });
  assert.notEqual(result.status, 0, "0 用例退出 0 就是假绿");
  assert.match(`${result.stdout ?? ""}${result.stderr ?? ""}`, /一条用例都没跑过/);
});

test("测试门禁：经软链调用也真跑（overlay 把 scripts/ 做成软链）", (t) => {
  const probe = probeFile(t, [
    `test("夹具：写标记后失败", () => {`,
    `  writeFileSync(process.env.PROBE_MARKER ?? "", "ran");`,
    `  throw new Error("probe-must-run");`,
    `});`,
  ]);
  // mutator 的 worker overlay 把没变异的目录都做成软链：入口是软链路径，import.meta.url 是真路径
  const dir = tempRoot(t, "dispatch-symlink-");
  symlinkSync(fileURLToPath(new URL("../scripts", import.meta.url)), join(dir, "scripts"));
  const result = spawnSync(process.execPath, [join(dir, "scripts", "test.ts"), probe.file], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, PROBE_MARKER: probe.marker },
  });
  let ran: string | undefined;
  try {
    ran = readFileSync(probe.marker, "utf8");
  } catch {
    ran = undefined;
  }
  assert.equal(ran, "ran", "字面路径比较会把「软链入口」当成 import，静默空转退出 0");
  // 只看非零：夹具失败就非零（信号带走的 null 也算非零）——这条守的是「真跑了」不是退出码形状
  assert.notEqual(result.status, 0, "用例失败 ⇒ 门禁非零");
});

test("破坏点跑器：子代理环境里也真判红（擦掉继承来的测试上下文）", () => {
  // 直接对 runOne 下套——它就是跑器 spawn node --test 的那只手：
  // 带上继承来的测试上下文跑一条绿用例，擦掉了就仍绿；没擦掉，node --test
  // 把自己当测试子进程，一条不跑却退出 0（假绿），这条断言就红。
  // 不 spawn 整个 breakpoints.ts：主流程持有并发锁，锁内再进 main() 必被锁拒
  // （实测坏题「原本不是绿的」），嵌套入口本身也不是这里的考点。
  const red = "测试门禁：旗标透传，缺文件时默认整棵 test/";
  const savedContext = process.env.NODE_TEST_CONTEXT;
  const savedWorker = process.env.NODE_TEST_WORKER_ID;
  process.env.NODE_TEST_CONTEXT = "child-v8";
  process.env.NODE_TEST_WORKER_ID = "4";
  try {
    const tap = runOne("test/test-runner.test.ts", red);
    assert.ok(isGreen(tap, red), `继承的测试上下文必须被擦掉，否则 0 用例假绿，实际输出：\n${tap}`);
  } finally {
    if (savedContext === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = savedContext;
    if (savedWorker === undefined) delete process.env.NODE_TEST_WORKER_ID;
    else process.env.NODE_TEST_WORKER_ID = savedWorker;
  }
});

test("破坏点：red 标题写错必须判 bad-title，不能当 killed（只改 tmp 副本，不写仓库源文件）", (t) => {
  // 1) 纯函数判 bad-title（0 命中时 node 输出 `ok 1 - <文件路径>`、退出 0）
  const bp: Breakpoint = {
    feature: "元测试：写错标题",
    file: "scripts/test.ts",
    from: "export function isDirectInvocation",
    to: "export function isDirectInvocationBROKEN",
    test: "test/test-runner.test.ts",
    red: "这条标题根本不存在：元测试",
    why: "标题写错时 node 输出 ok 1 - <文件名>、退出 0，必须归到 bad-title",
  };
  const zeroHitTap = "TAP version 13\nok 1 - test/test-runner.test.ts\n1..1\n# pass 1\n";
  const pure = classifyBreakpointOutcome({ before: zeroHitTap, after: zeroHitTap, bp });
  assert.equal(pure.outcome, "bad-title");
  assert.equal(isDirectInvocation(undefined, RUNNER), false);
  assert.equal(isDirectInvocation(RUNNER, RUNNER), true);

  // 2) 真跑 check：file 指到 tmp 目录里的 scripts/test.ts 副本，仓库 scripts/test.ts 原封不动
  const repoRunnerBefore = readFileSync(RUNNER, "utf8");
  const tmpCopy = join(tempRoot(t, "dispatch-bp-copy-"), "test.ts");
  writeFileSync(tmpCopy, repoRunnerBefore);
  const result = check({ ...bp, file: tmpCopy });
  assert.equal(result.outcome, "bad-title");
  assert.equal(
    readFileSync(tmpCopy, "utf8"),
    repoRunnerBefore,
    "bad-title 在写盘前就返回，副本也不该变",
  );
  assert.equal(
    readFileSync(RUNNER, "utf8"),
    repoRunnerBefore,
    "仓库 tracked 的 scripts/test.ts 绝不被改写",
  );
});

// ── 验红器自己的假绿：失败块边界与「抛错的变异」 ─────────────────────────

test("破坏点跑器：失败块只吃到本用例结束，不吃下一条的 ERR_ASSERTION", (t) => {
  const probe = probeFile(t, [
    `test("元测试：抛错的那条", () => {`,
    `  assert.ok(true);`,
    `});`,
    `test("元测试：抛错的那条之后还有断言失败", () => {`,
    `  assert.equal(1, 2);`,
    `});`,
  ]);
  const result = check({
    feature: "元测试：失败块边界",
    file: probe.file,
    from: "  assert.ok(true);",
    to: '  throw new TypeError("probe-explode");',
    test: probe.file,
    red: "元测试：抛错的那条",
    why: "失败块吃到 TAP 末尾 ⇒ 下一条的 ERR_ASSERTION 被算成这一条的",
  });
  assert.equal(
    result.outcome,
    "wrong-red",
    `无名异常的块不许借下一条的断言变红：${result.outcome} — ${result.note}`,
  );
});

test("破坏点跑器：# 开头的标题也能验红（TAP 标题要照 node 的口径转义）", (t) => {
  // node 的 TAP reporter 把标题里的井号转义成井号前的反斜杠：标题以 # 开头时
  // TAP 行是 `ok 1 - \#8：…`——不照它的口径转一遍，跑器就认不出（误判成「原本不是绿的」）。
  const probe = probeFile(t, [
    `test("#元测试：井号开头的那条", () => {`,
    `  assert.ok(true);`,
    `});`,
  ]);
  const result = check({
    feature: "元测试：井号标题",
    file: probe.file,
    from: "  assert.ok(true);",
    to: "  assert.equal(1, 2);",
    test: probe.file,
    red: "#元测试：井号开头的那条",
    why: "标题以 # 开头 ⇒ TAP 转义 ⇒ 跑器认不出 ⇒ 破坏点被误判成 bad-title",
  });
  assert.equal(result.outcome, "killed", `${result.outcome} — ${result.note}`);
});

test("破坏点跑器：抛错的变异给关键字也算 killed", (t) => {
  const probe = probeFile(t, [`test("元测试：关键字那条", () => {`, `  assert.ok(true);`, `});`]);
  const result = check({
    feature: "元测试：关键字逃生口",
    file: probe.file,
    from: "  assert.ok(true);",
    to: '  throw new Error("probe-keyword-hit");',
    test: probe.file,
    red: "元测试：关键字那条",
    redKeyword: "probe-keyword-hit",
    why: "guard 型代码删早退只会抛，写不出断言失败——显式关键字是唯一诚实信号",
  });
  assert.equal(result.outcome, "killed", `${result.outcome} — ${result.note}`);
});

test("破坏点跑器：子进程超时要放弃（挂死也不拖死门禁）", (t) => {
  const dir = tempRoot(t, "dispatch-timeout-");
  const file = join(dir, "slow.test.ts");
  // 真实定时器：这里测的就是「子进程挂死多久被杀」——假定时器会让被测的进程永远不超时
  writeFileSync(
    file,
    [
      'import { test } from "node:test";',
      'test("慢用例", async () => {',
      "  await new Promise((resolve) => setTimeout(resolve, 2000));",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  const t0 = Date.now();
  const out = runOne(file, "慢用例", 200);
  const elapsed = Date.now() - t0;
  assert.equal(out, "", "超时要放弃：返回空 TAP，不许把挂死的输出当结果");
  assert.ok(elapsed < 1500, `200ms 的超时不该跑这么久：${elapsed}ms`);
});

// ── 假绿元测试：转向用例必须真的盯实现，而不是盯 fake 自己 ────────────────
const TUI_TEST = fileURLToPath(new URL("./tui.test.ts", import.meta.url));

function runTuiPattern(
  pattern: string,
  sabotage?: string,
): { status: number | null; output: string } {
  const env = { ...process.env };
  if (sabotage) env.PI_DISPATCH_SABOTAGE = sabotage;
  else delete env.PI_DISPATCH_SABOTAGE;
  const result = spawnSync(process.execPath, [RUNNER, `--test-name-pattern=${pattern}`, TUI_TEST], {
    encoding: "utf8",
    timeout: 60_000,
    env,
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

test("假绿元测试：坏 fake（只回 ok/错 id/把 label 当 id）必须让转向用例变红", () => {
  const single = "steer：单任务跳过 select";
  const multi = "steer：多任务按 index 回映";

  // 对照：不 sabotage 时必须绿且真跑到了 1 条——零命中也是退出 0，只看退出码会假绿
  const control = runTuiPattern(single);
  assert.equal(control.status, 0, control.output);
  assert.match(control.output, /pass 1\b/, "对照必须真跑到 1 条");

  for (const [mode, pattern] of [
    ["no-steer", single],
    ["wrong-id", single],
    ["label-id", multi],
  ] as const) {
    const run = runTuiPattern(pattern, mode);
    assert.notEqual(run.status, 0, `${mode} 下用例还是绿的 ⇒ 断言没盯住实现\n${run.output}`);
  }
});

// ── 破坏点守门员负向自测（#14：无关 TypeError / stack 路径不算杀掉，关键词黑名单与标题精确匹配） ──

/** 拼一段贴近 node --test --test-reporter=tap 输出的目标用例失败段。 */
function tapFailure(
  title: string,
  opts: { error: string; code?: string; name?: string; stackLines?: string[] },
): string {
  const lines = [
    "TAP version 13",
    `# Subtest: ${title}`,
    `not ok 1 - ${title}`,
    "  ---",
    "  duration_ms: 1.2",
    "  type: 'test'",
    `  location: '/Users/x/pi-dispatch/test/probe.test.ts:3:1'`,
    "  failureType: 'testCodeFailure'",
    `  error: ${opts.error}`,
    `  code: '${opts.code ?? "ERR_TEST_FAILURE"}'`,
    ...(opts.name ? [`  name: '${opts.name}'`] : []),
    "  stack: |-",
    ...(opts.stackLines ?? [
      "    TestContext.<anonymous> (/Users/x/pi-dispatch/test/probe.test.ts:3:20)",
    ]),
    "  ...",
    "1..1",
    "# fail 1",
    "",
  ];
  return lines.join("\n");
}

test("破坏点守门：无关 TypeError 的 stack 路径与 name 字段不触发 redKeyword", () => {
  const title = "元测试：目标用例抛无关 TypeError";
  const before = `TAP version 13\nok 1 - ${title}\n`;
  const after = tapFailure(title, {
    error: "\"Cannot read properties of undefined (reading 'pool')\"",
    code: "ERR_TEST_FAILURE",
    name: "TypeError",
    stackLines: [
      "    mergeConfigs (/Users/x/pi-dispatch/src/core/config.ts:483:65)",
      "    Object.<anonymous> (/Users/x/pi-dispatch/test/config.test.ts:620:20)",
    ],
  });
  // 无 redKeyword：无关 TypeError 本来就不是断言失败 ⇒ wrong-red
  assert.equal(
    classifyBreakpointOutcome({ before, after, bp: baseBp({ red: title }) }).outcome,
    "wrong-red",
  );
  // redKeyword 指向 stack 里的路径片段（非黑名单词）：只有搜了 stack 才会命中
  assert.equal(
    classifyBreakpointOutcome({
      before,
      after,
      bp: baseBp({ red: title, redKeyword: "pi-dispatch" }),
    }).outcome,
    "wrong-red",
    "stack 里的 pi-dispatch 路径绝不算杀掉目标破坏点",
  );
  // redKeyword 写 TypeError：它只出现在 name:/stack:，不在 error: 消息里，且在黑名单里
  assert.equal(
    classifyBreakpointOutcome({
      before,
      after,
      bp: baseBp({ red: title, redKeyword: "TypeError" }),
    }).outcome,
    "wrong-red",
  );
  // failureBlock 只含 error:/message: 行，不含 stack: 与绝对路径
  const block = failureBlock(after, title);
  assert.ok(block.includes("Cannot read properties of undefined"));
  assert.ok(!block.includes("stack:") && !block.includes("pi-dispatch"));
});

function baseBp(partial: Partial<Breakpoint>): Breakpoint {
  return {
    feature: "元测试",
    file: "scripts/breakpoints.ts",
    from: "a",
    to: "b",
    test: "test/probe.test.ts",
    red: "目标用例",
    why: "测试用",
    ...partial,
  };
}

test("破坏点守门：泛 redKeyword 黑名单在判定时也不放行", () => {
  const title = "元测试：黑名单关键字校验";
  const before = `TAP version 13\nok 1 - ${title}\n`;
  for (const word of RED_KEYWORD_BLOCKLIST) {
    const after = tapFailure(title, { error: `'失败详情提到 ${word} 但不是断言通过证据'` });
    const r = classifyBreakpointOutcome({
      before,
      after,
      bp: baseBp({ red: title, redKeyword: word }),
    });
    assert.equal(
      r.outcome,
      "wrong-red",
      `redKeyword「${word}」不许靠非断言错误消息放行：${r.outcome}`,
    );
  }
  // 数组本身钉死为约定词表（防有人悄悄改空黑名单）
  assert.deepEqual([...RED_KEYWORD_BLOCKLIST].sort(), [
    "ERR_ASSERTION",
    "Error",
    "TypeError",
    "not ok",
    "pi",
  ]);
});

test("破坏点守门：非断言异常的 error 文本提到 ERR_ASSERTION 也不算断言失败", () => {
  const title = "元测试：正文提到 ERR_ASSERTION 的 TypeError";
  const before = `TAP version 13\nok 1 - ${title}\n`;
  const after = tapFailure(title, {
    error: "'断言框架抛错前打印了 ERR_ASSERTION 字样'",
    code: "ERR_TEST_FAILURE",
    name: "Error",
  });
  const r = classifyBreakpointOutcome({ before, after, bp: baseBp({ red: title }) });
  assert.equal(r.outcome, "wrong-red");
});

test("破坏点守门：isRed 与 failureBlock 锚定完整标题，同前缀失败不算指名用例", () => {
  const title = "元测试：精确目标标题";
  const before = `TAP version 13\nok 1 - ${title}\n`;
  const after = tapFailure(`${title}（另一条同前缀用例）`, {
    error: "'业务断言失败消息'",
    code: "ERR_ASSERTION",
    name: "AssertionError",
  });
  assert.equal(isRed(after, title), false, "标题缺少右边界 $ 会把同前缀失败算到目标头上");
  assert.equal(isRed(after, `${title}（另一条同前缀用例）`), true);
  assert.equal(failureBlock(after, title), "", "failureBlock 也不能用子串前缀认标题");
  const r = classifyBreakpointOutcome({ before, after, bp: baseBp({ red: title }) });
  assert.equal(r.outcome, "wrong-red", `同前缀用例的断言失败不能算目标被杀：${r.outcome}`);
});

test("破坏点守门：classifyBreakpointOutcome 对 survived 与 bad-title 的判定保持准确", () => {
  const title = "元测试：分类边界";
  const bp = baseBp({ red: title });
  assert.equal(
    classifyBreakpointOutcome({ before: `ok 1 - ${title}\n`, after: `ok 1 - ${title}\n`, bp })
      .outcome,
    "survived",
  );
  assert.equal(
    classifyBreakpointOutcome({
      before: `ok 1 - test/probe.test.ts\n`,
      after: `ok 1 - test/probe.test.ts\n`,
      bp,
    }).outcome,
    "bad-title",
  );
  assert.equal(
    classifyBreakpointOutcome({
      before: `not ok 1 - ${title}\n`,
      after: `not ok 1 - ${title}\n`,
      bp,
    }).outcome,
    "bad-title",
  );
  assert.equal(
    classifyBreakpointOutcome({
      before: `ok 1 - ${title}\n`,
      after: tapFailure(title, {
        error: "'业务失败'",
        code: "ERR_ASSERTION",
        name: "AssertionError",
      }),
      bp,
    }).outcome,
    "killed",
  );
});

test("破坏点表守门：真实 CASES 无泛 redKeyword 且 test 文件与 red 标题全部存在", () => {
  const problems = breakpointSpecProblems(CASES, (rel) =>
    existsSync(rel) ? readFileSync(rel, "utf8") : undefined,
  );
  assert.deepEqual(problems, [], `CASES 自检失败：\n${problems.slice(0, 10).join("\n")}`);
});

test("破坏点表守门：breakpointSpecProblems 拒绝黑名单关键字、缺测试文件与漂移标题", () => {
  const readFake = (rel: string): string | undefined =>
    rel === "test/ok.test.ts" ? 'test("真标题", () => {});\n' : undefined;
  const valid = baseBp({ test: "test/ok.test.ts", red: "真标题", redKeyword: "具体业务断言消息" });
  assert.deepEqual(breakpointSpecProblems([valid], readFake), []);

  for (const badKw of [
    "pi",
    "TypeError",
    "Error",
    "ERR_ASSERTION",
    "not ok",
    " typeerror ",
    "   ",
  ]) {
    const probs = breakpointSpecProblems([{ ...valid, redKeyword: badKw }], readFake);
    assert.equal(probs.length, 1, `必须拒绝 redKeyword=${JSON.stringify(badKw)}`);
    assert.match(probs[0]!, /redKeyword/);
  }

  const missingFile = breakpointSpecProblems(
    [{ ...valid, test: "test/missing.test.ts" }],
    readFake,
  );
  assert.equal(missingFile.length, 1);
  assert.match(missingFile[0]!, /test 文件不存在/);

  const missingTitle = breakpointSpecProblems([{ ...valid, red: "漂移的旧标题" }], readFake);
  assert.equal(missingTitle.length, 1);
  assert.match(missingTitle[0]!, /red 标题.*不存在/);
});

test("破坏点跑器：to 里含 $ 替换模式也按字面量写盘（不触发 String.replace 展开）", (t) => {
  const probe = probeFile(t, [
    `function tag() {`,
    `  return "ok";`,
    `}`,
    `test("元测试：字面量 tag 必须等于 ok", () => {`,
    `  assert.equal(tag(), "ok");`,
    `});`,
  ]);
  const result = check({
    feature: "元测试：to 含美元替换符",
    file: probe.file,
    from: '  return "ok";',
    to: '  return "$&-$`-$\'";',
    test: probe.file,
    red: "元测试：字面量 tag 必须等于 ok",
    why: "to 里的 $ 模式若被当 String.replace 展开符 ⇒ 写坏源码或改掉语义",
  });
  assert.equal(result.outcome, "killed", `${result.outcome} — ${result.note}`);
});

// ── T0 #14 定向变异边界补测（按候选 scripts/breakpoints.ts 实际纯函数补写） ──

test("T0 #14 补测：failureBlock 在第 0 行 not ok 与 message: 字段同样精确提取", () => {
  const tap0 = "not ok 1 - 第零行标题\n  error: '零行错误消息'\n  ...\n";
  assert.equal(failureBlock(tap0, "第零行标题"), "  error: '零行错误消息'");
  const tapMsg = "TAP version 13\nnot ok 1 - 消息标题\n  message: 'message 字段内容'\n  ...\n";
  assert.equal(failureBlock(tapMsg, "消息标题"), "  message: 'message 字段内容'");
});

test("T0 #14 补测：failureBlock 对 error: |- 块标量逐字节截取，续行关键词有效且不含 code/stack", () => {
  const lines = [
    "TAP version 13",
    "not ok 1 - T块标量",
    "  ---",
    "  error: |-",
    "    首行关键字 alpha",
    "",
    "    末行beta关键词",
    "  code: 'ERR_TEST_FAILURE'",
    "  name: 'TypeError'",
    "  stack: |-",
    "    at fn (/Users/x/pi-dispatch/src/a.ts:1:1)",
    "  ...",
    "1..1",
  ];
  const tap = lines.join("\n") + "\n";
  const expectedBlock = ["  error: |-", "    首行关键字 alpha", "", "    末行beta关键词"].join(
    "\n",
  );
  assert.equal(failureBlock(tap, "T块标量"), expectedBlock);

  const before = "ok 1 - T块标量\n";
  assert.equal(
    classifyBreakpointOutcome({
      before,
      after: tap,
      bp: baseBp({ red: "T块标量", redKeyword: "末行beta关键词" }),
    }).outcome,
    "killed",
  );
  assert.equal(
    classifyBreakpointOutcome({
      before,
      after: tap,
      bp: baseBp({ red: "T块标量", redKeyword: "/Users/x/pi-dispatch/src/a.ts" }),
    }).outcome,
    "wrong-red",
  );
});

test("T0 #14 补测：failureBlock 块标量后紧跟同缩进键准确停住且空行不中断更深缩进", () => {
  const lines = [
    "not ok 1 - T边界",
    "  error: |",
    "    唯一一行内容",
    "",
    "  code: 'ERR_TEST_FAILURE'",
    "  extra: 1",
    "  ...",
  ];
  assert.equal(failureBlock(lines.join("\n"), "T边界"), "  error: |\n    唯一一行内容\n");
  // 反缩进（1 空格 < error 的 2 空格）必须立即终止块标量
  const dedent = "not ok 1 - T边界\n  error: |\n    内容\n code: x\n  ...\n";
  assert.equal(failureBlock(dedent, "T边界"), "  error: |\n    内容");
  // error: 无值且无空格后缀时不应抛错，普通文本行原样进失败段
  assert.equal(failureBlock("not ok 1 - E\n  error:\n  ...\n", "E"), "  error:");
});

test("T0 #14 补测：isAssertionFailure 忽略 stack 块内伪装 code 且识别 stack 后 code/name", () => {
  const title = "元测试：stack 伪装 code 行";
  const before = `ok 1 - ${title}\n`;
  const stackFake = [
    "TAP version 13",
    `not ok 1 - ${title}`,
    "  ---",
    '  error: "Cannot read properties of null"',
    "  code: 'ERR_TEST_FAILURE'",
    "  name: 'TypeError'",
    "  stack: |-",
    "    at fn (/Users/x/pi-dispatch/src/a.ts:1:1)",
    "",
    "    code: 'ERR_ASSERTION'",
    "  ...",
    "",
  ].join("\n");
  assert.equal(
    classifyBreakpointOutcome({ before, after: stackFake, bp: baseBp({ red: title }) }).outcome,
    "wrong-red",
  );

  const afterStackCode = [
    "TAP version 13",
    `not ok 1 - ${title}`,
    "  ---",
    "  error: '断言失败'",
    "  stack: |-",
    "    at fn (/Users/x/pi-dispatch/src/a.ts:1:1)",
    "  code: 'ERR_ASSERTION'",
    "  ...",
    "",
  ].join("\n");
  assert.equal(
    classifyBreakpointOutcome({ before, after: afterStackCode, bp: baseBp({ red: title }) })
      .outcome,
    "killed",
  );

  const nameOnly = tapFailure(title, { error: "'断言消息'", code: "ERR_ASSERTION" }).replace(
    "  code: 'ERR_ASSERTION'",
    "  name: 'AssertionError'",
  );
  assert.equal(
    classifyBreakpointOutcome({ before, after: nameOnly, bp: baseBp({ red: title }) }).outcome,
    "killed",
  );
  const codeOnlyOtherName = tapFailure(title, {
    error: "'断言消息'",
    code: "ERR_ASSERTION",
    name: "CustomAssert",
  });
  assert.equal(
    classifyBreakpointOutcome({ before, after: codeOnlyOtherName, bp: baseBp({ red: title }) })
      .outcome,
    "killed",
  );
});

test("T0 #14 补测：failureBlock 块标量延续到目标块末尾（无 ... 尾标）不越界且空标题不误判", () => {
  const tap = "not ok 1 - 尾块\n  error: |-\n    末尾内容";
  assert.equal(failureBlock(tap, "尾块"), "  error: |-\n    末尾内容");
  const tap2 = "not ok 1 - 尾块\n  error: |- \n    内容二\n\n";
  assert.equal(failureBlock(tap2, "尾块"), "  error: |- \n    内容二\n\n");
  // 目标块终止符必须精确等于 trimEnd 后的 '  ...'（带后缀的深缩进行属于块标量内容）
  assert.equal(
    failureBlock("not ok 1 - A\n  error: |\n    行1\n    ...more\n    行2\n  ...\n", "A"),
    "  error: |\n    行1\n    ...more\n    行2",
  );
  assert.equal(isRed("not ok 1 - abc\nnot ok 2 - ab", "ab"), true);
  assert.equal(isGreen("ok 1 - abc\nnot ok 2 - ab\n", "ab"), false);
});

test("离线判绿 E2E（子进程真跑 scripts/test.ts）：默认 skip 判非零，--test-name-pattern 显式放行 skip 但仍拒 fail", (t) => {
  const dir = tempRoot(t, "pd-test-gate-e2e-");
  const skipFile = join(dir, "skip-probe.test.mjs");
  writeFileSync(
    skipFile,
    'import { test } from "node:test"; import assert from "node:assert/strict"; test("pass A", () => assert.equal(1, 1)); test("skip B", { skip: true }, () => {});\n',
  );
  const passFile = join(dir, "pass-probe.test.mjs");
  writeFileSync(passFile, 'import { test } from "node:test"; test("ok", () => {});\n');
  const failFile = join(dir, "fail-probe.test.mjs");
  writeFileSync(
    failFile,
    'import { test } from "node:test"; test("boom", () => { throw new Error("x"); }); test("skip C", { skip: true }, () => {});\n',
  );

  const runScript = (args: string[]) =>
    spawnSync(process.execPath, [RUNNER, ...args], {
      encoding: "utf8",
      env: process.env,
      timeout: 30_000,
    });

  const rSkip = runScript([skipFile]);
  assert.notEqual(rSkip.status, 0, "含 skipped 用例默认必须判红");
  assert.ok((rSkip.stdout + rSkip.stderr).includes("防假绿判红"), rSkip.stderr);

  assert.equal(runScript([passFile]).status, 0);

  const rPattern = runScript(["--test-name-pattern", "pass A", skipFile]);
  assert.equal(rPattern.status, 0, "显式按名调试时允许 skip: " + rPattern.stderr);

  const rFail = runScript(["--test-name-pattern", "boom", failFile]);
  assert.notEqual(rFail.status, 0, "按名调试匹配到失败用例时仍须判红");
});
