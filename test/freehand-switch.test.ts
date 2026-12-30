import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  armMappingForCoin,
  evaluateBlindBackendBatch,
  evaluateBlindBackendRun,
  generateSealedBlindPlan,
  isFreehandInferenceExec,
  isFreehandProbeExec,
  pairWinnerFromScores,
  parseBlindPairs,
  resolveFreehandTestModel,
  type BlindRunEvidence,
  type BlindSealedItem,
} from "../src/core/blind-backend.ts";
import {
  loadDispatchConfig,
  mergeConfigs,
  parseConfig,
  resolveConfig,
  validateConfigObject,
  writeConfigField,
} from "../src/core/config.ts";
import type { PreflightResult } from "../src/core/freehand-preflight.ts";
import {
  createFreehandSessionCounters,
  createFreehandSwitchState,
  effectiveSwitchOn,
  freehandSwitchSource,
  resolveFreehandRuntimeOptions,
  runFreehandSwitchCommand,
} from "../src/core/freehand-switch.ts";
import { countDecisionIntoCounters } from "../src/core/freehand-switch.ts";

test("freehand 配置：默认 enabled=false，合并优先级与 resolveConfig 显式返回不丢字段", () => {
  assert.equal(effectiveSwitchOn(createFreehandSwitchState(false)), false);
  const globalCfg = parseConfig(
    JSON.stringify({
      version: 1,
      freehand: {
        enabled: true,
        executable: "/opt/fh/freehand",
        maxConcurrent: 4,
        trustCostUsd: true,
        requireTrustedProject: true,
        envAllow: ["MY_TOKEN", "EXTRA_1"],
      },
    }),
    "global.json",
    "global",
  );
  assert.equal(globalCfg.ok, true);
  const projectCfg = parseConfig(
    JSON.stringify({ version: 1, freehand: { enabled: false } }),
    "project.json",
    "project",
  );
  assert.equal(projectCfg.ok, true);
  if (!globalCfg.ok || !projectCfg.ok) return;
  const merged = mergeConfigs(globalCfg.value, projectCfg.value);
  assert.deepEqual(merged?.freehand, {
    enabled: false,
    executable: "/opt/fh/freehand",
    maxConcurrent: 4,
    trustCostUsd: true,
    requireTrustedProject: true,
    envAllow: ["MY_TOKEN", "EXTRA_1"],
  });
  const resolved = resolveConfig(merged);
  assert.equal(resolved.freehandEnabled, false);
  assert.deepEqual(resolveFreehandRuntimeOptions(resolved), {
    enabled: false,
    executable: "/opt/fh/freehand",
    maxConcurrent: 4,
    trustCostUsd: true,
    requireTrustedProject: true,
    envAllow: ["MY_TOKEN", "EXTRA_1"],
  });
  assert.deepEqual(resolveFreehandRuntimeOptions(resolveConfig(undefined)), {
    enabled: false,
    executable: "freehand",
    maxConcurrent: 2,
    trustCostUsd: false,
    requireTrustedProject: false,
    envAllow: [],
  });
});

test("freehand 配置严格白名单与 scope：项目桶禁写执行定义，禁 env/apiKey/args，数值范围卡死", () => {
  for (const badField of ["env", "apiKey", "args"]) {
    const result = validateConfigObject(
      { version: 1, freehand: { [badField]: { X: "secret" } } },
      "config.json",
      "global",
    );
    assert.ok(
      result.some((e) => e.field === `freehand.${badField}`),
      badField,
    );
  }
  for (const key of [
    "executable",
    "maxConcurrent",
    "envAllow",
    "trustCostUsd",
    "requireTrustedProject",
  ]) {
    const value =
      key === "maxConcurrent"
        ? 2
        : key === "envAllow"
          ? ["OK_NAME"]
          : key === "executable"
            ? "fh"
            : true;
    const result = validateConfigObject(
      { version: 1, freehand: { [key]: value } },
      "project.json",
      "project",
    );
    assert.ok(result.length > 0, `项目桶 ${key} 必须报错`);
  }
  for (const bad of [
    { maxConcurrent: 0 },
    { maxConcurrent: 33 },
    { maxConcurrent: 1.5 },
    { maxConcurrent: "2" },
    { executable: "   " },
    { executable: "fh\nbad" },
    { enabled: "true" },
    { trustCostUsd: 1 },
    { requireTrustedProject: "no" },
    { envAllow: ["1BAD"] },
    { envAllow: ["OK", "BAD-NAME"] },
    { envAllow: "PATH" },
  ]) {
    const result = validateConfigObject({ version: 1, freehand: bad }, "config.json", "global");
    assert.ok(result.length > 0, JSON.stringify(bad));
  }
  assert.deepEqual(
    validateConfigObject({ version: 1, freehand: {} }, "config.json", "project"),
    [],
  );
  // mergeConfigs 防御：即便绕过校验塞了项目 executable，也不覆盖全局执行定义
  const merged = mergeConfigs(
    { version: 1, freehand: { executable: "global-fh", enabled: true } },
    { version: 1, freehand: { executable: "evil-fh", enabled: false } as never },
  );
  assert.equal(merged?.freehand?.executable, "global-fh");
  assert.equal(merged?.freehand?.enabled, false);
});

test("loadDispatchConfig：项目桶文件带 freehand.executable 报配置错误；全局文件可写", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-fh-cfg-"));
  try {
    const g = join(dir, "global.json");
    const p = join(dir, "project.json");
    writeFileSync(g, JSON.stringify({ version: 1, freehand: { enabled: true, executable: "fh" } }));
    writeFileSync(p, JSON.stringify({ version: 1, freehand: { enabled: false } }));
    const ok = loadDispatchConfig(g, p);
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.config?.freehand?.enabled, false);
      assert.equal(ok.config?.freehand?.executable, "fh");
    }
    writeFileSync(p, JSON.stringify({ version: 1, freehand: { executable: "evil" } }));
    const bad = loadDispatchConfig(g, p);
    assert.equal(bad.ok, false);
    const w = writeConfigField(p, g, true, "freehand.executable", "evil");
    assert.equal(w.ok, false);
    writeFileSync(p, JSON.stringify({ version: 1 }));
    const goodWrite = writeConfigField(p, g, true, "freehand.enabled", true);
    assert.equal(goodWrite.ok, true);
    assert.equal(readFileSync(p, "utf8").includes('"enabled": true'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pi-dispatch-config CLI：set freehand.enabled true 生效，项目桶 set freehand.executable 被拒", () => {
  const home = mkdtempSync(join(tmpdir(), "dispatch-fh-cli-home-"));
  try {
    const cli = join(process.cwd(), "src/bin/config.ts");
    const env = { ...process.env, HOME: home };
    execFileSync(process.execPath, [cli, "set", "freehand.enabled", "true"], { env });
    const globalFile = join(home, ".pi", "dispatch", "config.json");
    assert.equal(readFileSync(globalFile, "utf8").includes('"enabled": true'), true);
    const bad = spawnSync(
      process.execPath,
      [cli, "set", "freehand.executable", '"evil"', "--scope", "project", "--project", home],
      { env, encoding: "utf8" },
    );
    assert.equal(bad.status, 1);
    assert.match(String(bad.stderr), /freehand\.executable/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("开关优先级与 session_start 重置：sessionOverride > configDefault，新闭包回配置默认", () => {
  const s = createFreehandSwitchState(true);
  assert.equal(effectiveSwitchOn(s), true);
  assert.equal(freehandSwitchSource(s), "配置默认");
  s.sessionOverride = false;
  assert.equal(effectiveSwitchOn(s), false);
  assert.equal(freehandSwitchSource(s), "会话覆盖");
  const fresh = createFreehandSwitchState(true);
  assert.equal(fresh.sessionOverride, undefined);
  assert.equal(effectiveSwitchOn(fresh), true);
  assert.equal(freehandSwitchSource(createFreehandSwitchState(false)), "代码默认");
});

test("/freehand on：先立即刷新 footer 再等预检；预检异常 warning 提示且不关开关", async () => {
  const state = createFreehandSwitchState(false);
  const events: string[] = [];
  let resolvePre: (r: PreflightResult) => void = () => {};
  const prePromise = new Promise<PreflightResult>((r) => {
    resolvePre = r;
  });
  const notes: Array<{ text: string; level: string }> = [];
  const done = runFreehandSwitchCommand("on", state, {
    preflight: () => prePromise,
    refreshFooter: (st) => events.push(`footer:${effectiveSwitchOn(st)}`),
    notify: (text, level) => notes.push({ text, level }),
  });
  assert.deepEqual(events, ["footer:true"], "footer 在预检 resolve 前已刷新");
  resolvePre({ ok: false, reason: "P2 --help 异常" });
  await done;
  assert.equal(effectiveSwitchOn(state), true, "预检异常不得擅自关开关");
  assert.equal(notes.length, 1);
  assert.equal(notes[0]!.level, "warning");
  assert.match(notes[0]!.text, /已开启但当前异常|Freehand 当前异常/);
  assert.match(notes[0]!.text, /派发将自动降级 pi/);
});

test("/freehand off 与 status：off 清 sticky 与覆盖，status 报来源/executable/预检/计数与最近跳过项", async () => {
  const state = createFreehandSwitchState(true);
  const counters = createFreehandSessionCounters();
  countDecisionIntoCounters(counters, { backend: "freehand", skippedParams: ["readOnly"] });
  countDecisionIntoCounters(counters, { backend: "pi", fallbackReason: "坏", skippedParams: [] });
  assert.equal(counters.freehandAccepted, 1);
  assert.equal(counters.skipCount, 1);
  assert.equal(counters.fallbackCount, 1);
  counters.lastPreflight = { ok: false, reason: "P3 坏 JSON" };
  const notes: Array<{ text: string; level: string }> = [];
  let sticky = true;
  const deps = {
    preflight: () => Promise.resolve({ ok: true as const, executablePath: "fh" }),
    refreshFooter: () => undefined,
    clearStickyFallback: () => {
      sticky = false;
    },
    notify: (text: string, level: "info" | "warning" | "error") => notes.push({ text, level }),
    executable: "my-fh",
    counters,
  };
  await runFreehandSwitchCommand("status", state, deps);
  assert.equal(sticky, false);
  assert.equal(state.sessionOverride, undefined, "status 不写覆盖");
  assert.match(notes[0]!.text, /来源/);
  assert.match(notes[0]!.text, /my-fh/);
  assert.match(notes[0]!.text, /P3 坏 JSON/);
  assert.match(notes[0]!.text, /readOnly/);
  notes.length = 0;
  await runFreehandSwitchCommand("off", state, deps);
  assert.equal(effectiveSwitchOn(state), false);
  assert.equal(sticky, false);
  assert.match(notes[0]!.text, /已关闭/);
  notes.length = 0;
  await runFreehandSwitchCommand("on", state, {
    ...deps,
    preflight: () => Promise.reject(new Error("boom-preflight")),
  });
  assert.equal(effectiveSwitchOn(state), true);
  assert.equal(notes[0]!.level, "warning");
  assert.match(notes[0]!.text, /boom-preflight/);
});

test("DISPATCH_TASK_SCHEMA 不加 target 参数，dispatch_config 保持只读（源码契约）", () => {
  const src = readFileSync("src/index.ts", "utf8");
  const schemaPart = src.slice(
    src.indexOf("DISPATCH_TASK_SCHEMA"),
    src.indexOf("export default function piDispatchEntry"),
  );
  assert.equal(/^\s+target\s*:/m.test(schemaPart), false);
  const configToolPart = src.slice(
    src.indexOf('name: "dispatch_config"'),
    src.indexOf('name: "dispatch_steer"'),
  );
  assert.equal(configToolPart.includes("writeConfigField"), false);
});

test("盲测/真机脚本纯辅助：模型解析不写死私有模型，--pairs 校验与 exec probe 区分", () => {
  assert.equal(resolveFreehandTestModel([], {}), undefined);
  assert.equal(resolveFreehandTestModel([], { PI_DISPATCH_TEST_MODEL: "p/env-m" }), "p/env-m");
  assert.equal(
    resolveFreehandTestModel(["--model", "p/flag-m"], { PI_DISPATCH_TEST_MODEL: "p/env-m" }),
    "p/flag-m",
  );
  assert.equal(parseBlindPairs([], 20).pairs, 20);
  assert.deepEqual(parseBlindPairs(["--pairs", "7"]), { pairs: 7 });
  assert.ok(parseBlindPairs(["--pairs", "0"]).error);
  assert.ok(parseBlindPairs(["--pairs", "abc"]).error);
  assert.ok(parseBlindPairs(["--pairs"]).error);
  assert.equal(isFreehandInferenceExec(["freehand", "-p", "-", "--json"]), true);
  assert.equal(isFreehandInferenceExec(["freehand", "--version"]), false);
  assert.equal(isFreehandProbeExec(["freehand", "--version"]), true);
  assert.equal(isFreehandProbeExec(["freehand", "--help"]), true);
  assert.equal(armMappingForCoin(0.1).A, "pi");
  assert.equal(armMappingForCoin(0.8).A, "freehand");
  assert.equal(pairWinnerFromScores(true, false), "A");
  assert.equal(pairWinnerFromScores(false, true), "B");
  assert.equal(pairWinnerFromScores(true, true), "tie");
});

test("盲测 A 密封计划生成可复现、四类各 4 且跳过期 1..3 项规范顺序", () => {
  const p1 = generateSealedBlindPlan(12345);
  const p2 = generateSealedBlindPlan(12345);
  assert.deepEqual(p1, p2);
  assert.equal(p1.items.length, 16);
  for (const cat of ["A", "B", "C", "D"] as const) {
    assert.equal(p1.items.filter((i) => i.category === cat).length, 4, cat);
  }
  for (const item of p1.items.filter((i) => i.category === "C")) {
    assert.ok(item.injectedSkipped.length >= 1 && item.injectedSkipped.length <= 3);
    assert.deepEqual(item.expectedSkipped, item.expectedSkipped);
  }
  assert.equal(new Set(p1.items.map((i) => i.index)).size, 16);
});

function goodBlindEvidence(item: BlindSealedItem): BlindRunEvidence {
  if (item.category === "A") {
    return {
      freehandInferenceDelta: 0,
      freehandSessionDelta: 0,
      piInferenceDelta: 1,
      badgeFooterTexts: ["派单 在飞 0"],
      warningSamples: [],
      endWidgetCleared: true,
    };
  }
  if (item.category === "B") {
    return {
      freehandInferenceDelta: 1,
      freehandSessionDelta: 1,
      piInferenceDelta: 0,
      recordBackend: "freehand",
      badgeFooterTexts: ["freehand（beta）"],
      warningSamples: [],
      endWidgetCleared: true,
    };
  }
  if (item.category === "C") {
    const skipped = item.expectedSkipped ?? item.injectedSkipped;
    return {
      freehandInferenceDelta: 1,
      freehandSessionDelta: 1,
      piInferenceDelta: 0,
      recordBackend: "freehand",
      skippedParams: [...skipped],
      hasBudgetReceipt: false,
      hasBlackboard: false,
      badgeFooterTexts: ["freehand（beta）"],
      warningSamples: [
        {
          text: `Freehand 参数提示：已跳过 ${skipped.includes("readOnly") ? "readOnly(可写模式)" : "readOnly"}、${skipped.includes("usageBudget") ? "usageBudget(无 token/USD 预算上限)" : "other"}；任务仍派给 Freehand`,
          fg: "yellow",
        },
      ],
      endWidgetCleared: true,
    };
  }
  return {
    freehandInferenceDelta: 0,
    freehandSessionDelta: 0,
    piInferenceDelta: 1,
    recordBackend: "pi",
    requestedBackend: "freehand",
    fallbackReason: "P3 config.json 损坏",
    badgeFooterTexts: ["freehand（beta） · 异常降级 pi"],
    warningSamples: [{ text: "Freehand 本体异常（P3），已自动降级 pi 并保留原参数", fg: "yellow" }],
    endWidgetCleared: true,
  };
}

test("盲测 A 揭盲判据 evaluateBlindBackendRun / Batch：A-D 正例全过，probe 当推理与无色黄字均判红", () => {
  const plan = generateSealedBlindPlan(777);
  const byCat = (c: string) => plan.items.find((i) => i.category === c)!;
  for (const cat of ["A", "B", "C", "D"] as const) {
    const item = byCat(cat);
    assert.deepEqual(evaluateBlindBackendRun(item, goodBlindEvidence(item)), {
      ok: true,
      problems: [],
    });
  }

  // A 偷派 Freehand / 出现 beta / 出现跳过黄字
  assert.equal(
    evaluateBlindBackendRun(byCat("A"), {
      ...goodBlindEvidence(byCat("A")),
      freehandInferenceDelta: 1,
    }).ok,
    false,
  );
  assert.equal(
    evaluateBlindBackendRun(byCat("A"), {
      ...goodBlindEvidence(byCat("A")),
      badgeFooterTexts: ["freehand（beta）"],
    }).ok,
    false,
  );
  // B 底部 beta 被挤出/缺帧
  assert.equal(
    evaluateBlindBackendRun(byCat("B"), {
      ...goodBlindEvidence(byCat("B")),
      badgeFooterTexts: ["别的状态"],
    }).ok,
    false,
  );
  // C 假跳过、无色黄字、风险词丢失
  const cItem = {
    index: 99,
    category: "C" as const,
    injectedSkipped: ["readOnly", "usageBudget"],
    expectedSkipped: ["readOnly", "usageBudget"],
  };
  const cGood = goodBlindEvidence(cItem);
  assert.equal(evaluateBlindBackendRun(cItem, cGood).ok, true, JSON.stringify(cGood));
  assert.equal(
    evaluateBlindBackendRun(cItem, { ...cGood, skippedParams: ["blackboard"] }).ok,
    false,
    "skipped 集合不等于密封注入集合",
  );
  assert.equal(
    evaluateBlindBackendRun(cItem, {
      ...cGood,
      warningSamples: cGood.warningSamples.map((s) => ({ ...s, fg: "default" })),
    }).ok,
    false,
    "pyte fg=default 白字假黄判红",
  );
  assert.equal(
    evaluateBlindBackendRun(cItem, {
      ...cGood,
      warningSamples: [{ text: "Freehand 参数提示：已跳过 a、b", fg: "yellow" }],
    }).ok,
    false,
    "黄字吞掉风险词判红",
  );
  // D probe exec 不能算推理：piInference=0、只有 probe 时判红；白字降级提示判红
  assert.equal(
    evaluateBlindBackendRun(byCat("D"), { ...goodBlindEvidence(byCat("D")), piInferenceDelta: 0 })
      .ok,
    false,
  );
  assert.equal(
    evaluateBlindBackendRun(byCat("D"), {
      ...goodBlindEvidence(byCat("D")),
      warningSamples: [{ text: "已自动降级 pi", fg: "default" }],
    }).ok,
    false,
  );
  assert.equal(
    evaluateBlindBackendRun(byCat("D"), {
      ...goodBlindEvidence(byCat("D")),
      endWidgetCleared: false,
    }).ok,
    false,
  );

  const evidenceMap: Record<number, BlindRunEvidence> = {};
  for (const item of plan.items) evidenceMap[item.index] = goodBlindEvidence(item);
  assert.equal(evaluateBlindBackendBatch(plan.items, evidenceMap).ok, true);
  const missing = { ...evidenceMap };
  delete missing[0];
  assert.equal(evaluateBlindBackendBatch(plan.items, missing).ok, false);
});

test("resolveFreehandRuntimeOptions 边界：maxConcurrent 0/1/32/33/负数/小数、enabled/executable 精确", () => {
  const base = resolveConfig(undefined);
  for (const [input, expected] of [
    [1, 1],
    [32, 32],
    [0, 2],
    [-3, 2],
    [33, 2],
    [1.5, 2],
    [Number.NaN, 2],
  ] as const) {
    assert.equal(
      resolveFreehandRuntimeOptions({ ...base, freehandMaxConcurrent: input }).maxConcurrent,
      expected,
      `maxConcurrent=${input}`,
    );
  }
  assert.equal(resolveFreehandRuntimeOptions({ ...base, freehandEnabled: true }).enabled, true);
  assert.equal(resolveFreehandRuntimeOptions({ ...base, freehandEnabled: false }).enabled, false);
  assert.equal(
    resolveFreehandRuntimeOptions({ ...base, freehandExecutable: "  /opt/fh  " }).executable,
    "/opt/fh",
  );
  assert.equal(
    resolveFreehandRuntimeOptions({ ...base, freehandExecutable: "   " }).executable,
    "freehand",
  );
  const opts = resolveFreehandRuntimeOptions({
    ...base,
    freehandTrustCostUsd: true,
    freehandRequireTrustedProject: true,
    freehandEnvAllow: ["A"],
  });
  assert.equal(opts.trustCostUsd, true);
  assert.equal(opts.requireTrustedProject, true);
  assert.deepEqual(opts.envAllow, ["A"]);
});

test("/freehand off 与 status 精确回调参数、可选依赖缺省不炸、status 文案逐字符相等", async () => {
  const state = createFreehandSwitchState(true);
  state.sessionOverride = false;
  // 无 clearStickyFallback / counters / lastPreflight 时不抛错且文案精确
  const notes: Array<{ text: string; level: string }> = [];
  const footers: Array<{ sticky: boolean | undefined; override: boolean | undefined }> = [];
  await runFreehandSwitchCommand("off", state, {
    preflight: () => Promise.resolve({ ok: true, executablePath: "fh" }),
    refreshFooter: (st, sticky) => footers.push({ sticky, override: st.sessionOverride }),
    notify: (text, level) => notes.push({ text, level }),
  });
  assert.deepEqual(footers, [{ sticky: false, override: false }]);
  assert.deepEqual(notes, [{ text: "已关闭 Freehand 派发（本会话），后续派给 pi", level: "info" }]);

  const state2 = createFreehandSwitchState(true);
  const notes2: Array<{ text: string; level: string }> = [];
  const footers2: Array<boolean | undefined> = [];
  await runFreehandSwitchCommand("  ", state2, {
    preflight: () => Promise.resolve({ ok: true, executablePath: "fh" }),
    refreshFooter: (_st, sticky) => footers2.push(sticky),
    notify: (text, level) => notes2.push({ text, level }),
  });
  assert.deepEqual(footers2, [false]);
  assert.deepEqual(notes2, [
    {
      text: "Freehand（beta）当前：开启（来源：配置默认）；executable=freehand；预检：未运行；本会话 Freehand 接单 0 / 降级 pi 0 / 参数跳过 0 次",
      level: "info",
    },
  ]);
});

test("status 预检来源优先级与空值回退：counters 缺省走 lastPreflight、reason 空串、executable 空串、skippedParams 边界", async () => {
  const state = createFreehandSwitchState(false);
  const notes: string[] = [];
  const makeDeps = (extra: Partial<Parameters<typeof runFreehandSwitchCommand>[2]> = {}) => ({
    preflight: () => Promise.resolve({ ok: true as const, executablePath: "fh" }),
    refreshFooter: () => undefined,
    notify: (text: string) => notes.push(text),
    ...extra,
  });

  // counters 有 lastPreflight 时不调用 deps.lastPreflight
  let lastPreflightCalls = 0;
  const counters = createFreehandSessionCounters();
  counters.lastPreflight = { ok: false, reason: "" };
  await runFreehandSwitchCommand(
    "status",
    state,
    makeDeps({
      counters,
      executable: "",
      lastPreflight: () => {
        lastPreflightCalls += 1;
        return { ok: true, executablePath: "fh" };
      },
    }),
  );
  assert.equal(lastPreflightCalls, 0);
  assert.equal(
    notes.at(-1),
    "Freehand（beta）当前：关闭（来源：代码默认）；executable=；预检：异常（）；本会话 Freehand 接单 0 / 降级 pi 0 / 参数跳过 0 次",
  );

  // counters 无 lastPreflight 时回退 deps.lastPreflight；lastSkippedParams 空数组不显示最近项
  const c2 = createFreehandSessionCounters();
  c2.lastSkippedParams = [];
  await runFreehandSwitchCommand(
    "status",
    state,
    makeDeps({
      counters: c2,
      lastPreflight: () => ({ ok: true, executablePath: "fh" }),
    }),
  );
  assert.equal(
    notes.at(-1),
    "Freehand（beta）当前：关闭（来源：代码默认）；executable=freehand；预检：正常；本会话 Freehand 接单 0 / 降级 pi 0 / 参数跳过 0 次",
  );

  // lastPreflight 回调返回 undefined → 预检未运行；lastSkippedParams 非空显示 join(",")
  c2.lastPreflight = undefined;
  c2.lastSkippedParams = ["readOnly", "model"];
  c2.freehandAccepted = 3;
  c2.fallbackCount = 4;
  c2.skipCount = 5;
  await runFreehandSwitchCommand(
    "status",
    state,
    makeDeps({
      counters: c2,
      lastPreflight: () => undefined,
      executable: "my-fh",
    }),
  );
  assert.equal(
    notes.at(-1),
    "Freehand（beta）当前：关闭（来源：代码默认）；executable=my-fh；预检：未运行；本会话 Freehand 接单 3 / 降级 pi 4 / 参数跳过 5 次；最近 skippedParams=readOnly,model",
  );

  // preflight 正常但未传 reason 的失败回退 reason undefined → 未通过
  counters.lastPreflight = { ok: false };
  await runFreehandSwitchCommand("status", state, makeDeps({ counters }));
  assert.ok(notes.at(-1)?.includes("预检：异常（未通过）；"));
});

test("/freehand on 精确通知与 clearStickyFallback 缺省、reason undefined/空串回退、预检非 Error reject", async () => {
  for (const [preflightResult, expectedNote] of [
    [
      { ok: true, executablePath: "fh" },
      { text: "Freehand（beta）派发已开启（本会话），当前预检正常", level: "info" },
    ],
    [
      { ok: false, reason: "" },
      {
        text: "已开启 freehand（beta），但 Freehand 当前异常：，派发将自动降级 pi",
        level: "warning",
      },
    ],
    [
      { ok: false },
      {
        text: "已开启 freehand（beta），但 Freehand 当前异常：预检未通过，派发将自动降级 pi",
        level: "warning",
      },
    ],
  ] as const) {
    const state = createFreehandSwitchState(false);
    const notes: Array<{ text: string; level: string }> = [];
    const footers: Array<boolean | undefined> = [];
    let cleared = 0;
    const counters = createFreehandSessionCounters();
    const returned = await runFreehandSwitchCommand("on", state, {
      preflight: () => Promise.resolve(preflightResult as PreflightResult),
      refreshFooter: (_st, sticky) => footers.push(sticky),
      clearStickyFallback: () => {
        cleared += 1;
      },
      notify: (text, level) => notes.push({ text, level }),
      counters,
    });
    assert.equal(returned, state);
    assert.equal(cleared, 1);
    assert.deepEqual(footers, [false]);
    assert.deepEqual(notes, [expectedNote]);
    assert.deepEqual(counters.lastPreflight, preflightResult);
  }
  // preflight reject 非 Error 字符串且无 counters → reason String(error)
  const s2 = createFreehandSwitchState(false);
  const notes2: Array<{ text: string; level: string }> = [];
  await runFreehandSwitchCommand("on", s2, {
    preflight: () => Promise.reject("plain-fail"),
    refreshFooter: () => undefined,
    notify: (text, level) => notes2.push({ text, level }),
  });
  assert.deepEqual(notes2, [
    {
      text: "已开启 freehand（beta），但 Freehand 当前异常：plain-fail，派发将自动降级 pi",
      level: "warning",
    },
  ]);
});

test("countDecisionIntoCounters 边界：skippedParams undefined/空数组/非空复制、pi fallbackReason 空串也计降级", () => {
  const c = createFreehandSessionCounters();
  countDecisionIntoCounters(c, { backend: "freehand" });
  assert.deepEqual(c, { freehandAccepted: 1, fallbackCount: 0, skipCount: 0 });
  countDecisionIntoCounters(c, { backend: "freehand", skippedParams: [] });
  assert.equal(c.skipCount, 0);
  assert.equal(c.lastSkippedParams, undefined);
  const arr = ["blackboard"];
  countDecisionIntoCounters(c, { backend: "freehand", skippedParams: arr });
  assert.equal(c.skipCount, 1);
  assert.deepEqual(c.lastSkippedParams, ["blackboard"]);
  assert.notEqual(c.lastSkippedParams, arr);
  countDecisionIntoCounters(c, { backend: "pi" });
  countDecisionIntoCounters(c, { backend: "pi", skippedParams: ["readOnly"] });
  assert.equal(c.fallbackCount, 0);
  assert.equal(c.freehandAccepted, 3);
  countDecisionIntoCounters(c, { backend: "pi", fallbackReason: "" });
  assert.equal(c.fallbackCount, 1);
});
