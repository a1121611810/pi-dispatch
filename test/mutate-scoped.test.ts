import assert from "node:assert/strict";
import { test } from "node:test";

import { parseBreakpointFilterArgs, selectBreakpointSubset } from "../scripts/breakpoints.ts";
import {
  DEFAULT_MUTATE_TIMEOUT_FACTOR,
  mapTestsForTarget,
  parseMutateScopedArgs,
  pickTargetFiles,
  runMutateScoped,
} from "../scripts/mutate-scoped.ts";
import type { MutateScopedDeps } from "../scripts/mutate-scoped.ts";
import type { AuditRunResult } from "../scripts/mutation-audit.ts";

test("窄变异默认超时系数对齐 mutator 官方 10（防子进程测试在 2s 地板值下假超时），显式值可覆盖", () => {
  const def = parseMutateScopedArgs([]);
  assert.ok(!("error" in def));
  if (!("error" in def)) {
    assert.equal(DEFAULT_MUTATE_TIMEOUT_FACTOR, 10);
    assert.equal(def.timeoutFactor, 10);
  }
  const custom = parseMutateScopedArgs(["--timeout-factor", "4"]);
  assert.ok(!("error" in custom) && custom.timeoutFactor === 4);
});
test("pickTargetFiles：位置参数校验去重排序；排除 .test.ts/.d.ts；不存在或 0 目标报错", () => {
  const existing = new Set(["src/b.ts", "src/a.ts", "src/a.test.ts", "src/c.d.ts"]);
  const deps = { exists: (p: string) => existing.has(p), listBase: () => [] };
  const ok = pickTargetFiles(
    { positionals: ["src/b.ts", "src/a.ts", "src/a.ts"], base: "origin/main", maxFiles: 8 },
    deps,
  );
  assert.deepEqual(ok, { files: ["src/a.ts", "src/b.ts"] });

  for (const bad of ["src/a.test.ts", "src/c.d.ts", "src/nope.ts", "package.json"]) {
    const r = pickTargetFiles({ positionals: [bad], base: "origin/main", maxFiles: 8 }, deps);
    assert.ok(r.error !== undefined, `应拒绝 ${bad}`);
  }
});

test("pickTargetFiles：listBase 分支、0 目标、超 maxFiles、--lines 多文件各报错", () => {
  const existing = new Set(["src/a.ts", "src/b.ts", "src/c.ts"]);
  const listBase = (base: string) =>
    base === "origin/main" ? ["src/b.ts", "src/a.ts", "README.md"] : [];
  const d = { exists: (p: string) => existing.has(p), listBase };
  assert.deepEqual(pickTargetFiles({ positionals: [], base: "origin/main", maxFiles: 8 }, d), {
    files: ["src/a.ts", "src/b.ts"],
  });
  assert.ok(
    pickTargetFiles({ positionals: [], base: "origin/other", maxFiles: 8 }, d).error !== undefined,
  );
  assert.match(
    pickTargetFiles({ positionals: [], base: "origin/main", maxFiles: 1 }, d).error ?? "",
    /--max-files|缩小文件/,
  );
  assert.ok(
    pickTargetFiles(
      { positionals: ["src/a.ts", "src/b.ts"], base: "x", maxFiles: 8, lines: "1,2" },
      d,
    ).error !== undefined,
  );
});

test("mapTestsForTarget：自动 import 映射排除 verify-invariants 重型验证测试，CASES/显式仍可用", () => {
  const target = "src/core/process-tree.ts";
  const texts = {
    "test/verify-invariants.test.ts": 'import "../src/core/process-tree.ts";',
    "test/normal.test.ts": 'import "../src/core/process-tree.ts";',
  };
  const files = Object.keys(texts);
  assert.deepEqual(mapTestsForTarget(target, [], texts, files), ["test/normal.test.ts"]);
  assert.deepEqual(
    mapTestsForTarget(
      target,
      [{ file: target, test: "test/verify-invariants.test.ts" }],
      texts,
      files,
    ),
    ["test/normal.test.ts", "test/verify-invariants.test.ts"],
  );
});

test("mapTestsForTarget：合并 CASES 与相对 import（扩展名/js/index 解析），去重排序", () => {
  const target = "src/core/foo.ts";
  const casePairs = [
    { file: target, test: "test/from-case.test.ts" },
    { file: target, test: "test/not-exist.test.ts" },
    { file: "src/core/bar.ts", test: "test/bar.test.ts" },
  ];
  const testFiles = [
    "test/from-case.test.ts",
    "test/direct.test.ts",
    "test/ext.test.ts",
    "test/index-import.test.ts",
    "test/unrelated.test.ts",
  ];
  const texts: Record<string, string> = {
    "test/from-case.test.ts": "import '../src/core/foo.ts';",
    "test/direct.test.ts": 'import { x } from "../src/core/foo";',
    "test/ext.test.ts": 'export * from "../src/core/foo.js";',
    "test/index-import.test.ts":
      'const m = await import("../src/core/foo/index.ts"); require("../src/core/foo");',
    "test/unrelated.test.ts": 'import x from "../src/core/bar.ts";',
  };
  assert.deepEqual(mapTestsForTarget(target, casePairs, texts, testFiles), [
    "test/direct.test.ts",
    "test/ext.test.ts",
    "test/from-case.test.ts",
    "test/index-import.test.ts",
  ]);
  assert.deepEqual(mapTestsForTarget("src/core/never.ts", [], texts, testFiles), []);
});

function makeDeps(over: Partial<MutateScopedDeps> = {}) {
  const existing = new Set(["src/core/a.ts", "src/core/b.ts", "test/a.test.ts", "test/b.test.ts"]);
  const files: Record<string, string> = {
    "src/core/a.ts": "export const a = 1;\n",
    "src/core/b.ts": "export const b = 2;\n",
    "test/a.test.ts": 'import { a } from "../src/core/a.ts";\n',
    "test/b.test.ts": 'import { b } from "../src/core/b";\n',
  };
  const errs: string[] = [];
  const outs: string[] = [];
  const deps: MutateScopedDeps = {
    exists: (p) => existing.has(p),
    listBase: () => ["src/core/a.ts", "src/core/b.ts"],
    readText: (p) => files[p] ?? "",
    listTsFiles: () => Object.keys(files),
    casePairs: [],
    findMutator: () => "/fake/mutator",
    scan: (_bin, target) => ({
      status: 0,
      stdout: `  ${target}:2 1 -> 2  [defn/fn]\n  ${target}:3 1 -> 2  [defn/fn]\n`,
    }),
    out: (s) => outs.push(s),
    err: (s) => errs.push(s),
    ...over,
  };
  return { deps, errs, outs };
}

function auditOk(survived = 0): AuditRunResult {
  return {
    ok: true,
    survived,
    problems: [],
    detail: "sites=2 killed=2 survived=0",
    killed: 2 - survived,
    survivors: survived > 0 ? [{ file: "src/core/a.ts", line: 3, mutation: "1 -> 2" }] : [],
  };
}

test("runMutateScoped：参数/未知旗标/--base 与位置参数同传/--tests 非法或不存在均退 2 且未起跑", () => {
  const auditCalls: unknown[] = [];
  const audit = (o: Parameters<NonNullable<MutateScopedDeps["audit"]>>[0]) => {
    auditCalls.push(o);
    return auditOk();
  };
  const cases: string[][] = [
    ["--unknown-flag", "src/core/a.ts"],
    ["src/core/a.ts", "--base", "origin/main"],
    ["src/missing.ts"],
    ["src/core/a.test.ts"],
    ["src/core/a.ts", "src/core/b.ts", "--lines", "2"],
    ["src/core/a.ts", "--tests", "test/missing.test.ts"],
    ["src/core/a.ts", "--tests", "src/core/a.ts"],
    ["src/core/a.ts", "--tests", "test/a.test.ts,test/b.test.ts extra"],
    ["src/core/a.ts", "--max-files", "0"],
  ];
  for (const argv of cases) {
    const { deps } = makeDeps({ audit });
    assert.equal(runMutateScoped(argv, deps), 2, `argv=${argv.join(" ")}`);
  }
  assert.equal(auditCalls.length, 0);

  // --tests 指向存在的 .test.ts 可以显式覆盖映射
  const explicit = makeDeps({ audit });
  assert.equal(runMutateScoped(["src/core/a.ts", "--tests", "test/b.test.ts"], explicit.deps), 0);
  assert.equal(auditCalls.length, 1);
});

test("runMutateScoped：测试映射为空的来源拒绝全量兜底退 2；mutator 找不到退 1", () => {
  const auditCalls: unknown[] = [];
  const audit = (o: Parameters<NonNullable<MutateScopedDeps["audit"]>>[0]) => {
    auditCalls.push(o);
    return auditOk();
  };
  // 目标文件不在 CASES 也没有任何测试 import ⇒ 映射为空
  const noMapTarget = makeDeps({
    audit,
    exists: () => true,
    listBase: () => ["src/orphan.ts"],
    listTsFiles: () => ["src/orphan.ts", "test/a.test.ts"],
    readText: (p) => (p === "test/a.test.ts" ? 'import "../src/other.ts";' : ""),
  });
  assert.equal(runMutateScoped([], noMapTarget.deps), 2);
  assert.ok(noMapTarget.errs.some((l) => l.includes("--tests")));
  assert.equal(auditCalls.length, 0);

  const noMut = makeDeps({ findMutator: () => undefined, audit });
  assert.equal(runMutateScoped(["src/core/a.ts"], noMut.deps), 1);
  assert.equal(auditCalls.length, 0);
});

test("runMutateScoped：先扫完全部位点再跑 mutator——0 位点退 2、扫描失败退 1，且 audit 一次都没跑", () => {
  const auditCalls: unknown[] = [];
  const audit = (o: Parameters<NonNullable<MutateScopedDeps["audit"]>>[0]) => {
    auditCalls.push(o);
    return auditOk();
  };
  const zeroSecond = makeDeps({
    audit,
    scan: (_b, target) => ({
      status: 0,
      stdout: target === "src/core/a.ts" ? "  src/core/a.ts:2 1 -> 2  [defn/fn]\n" : "",
    }),
  });
  assert.equal(runMutateScoped(["src/core/a.ts", "src/core/b.ts"], zeroSecond.deps), 2);
  assert.equal(auditCalls.length, 0);

  const failScan = makeDeps({
    audit,
    scan: (_b, target) => ({
      status: target === "src/core/b.ts" ? 1 : 0,
      stdout: target === "src/core/b.ts" ? "" : "  src/core/a.ts:2 1 -> 2  [defn/fn]\n",
    }),
  });
  assert.equal(runMutateScoped(["src/core/a.ts", "src/core/b.ts"], failScan.deps), 1);
  assert.equal(auditCalls.length, 0);

  // --lines 过滤后 0 位点也退 2
  const lineMiss = makeDeps({
    audit,
    scan: () => ({ status: 0, stdout: "  src/core/a.ts:2 1 -> 2  [defn/fn]\n" }),
  });
  assert.equal(runMutateScoped(["src/core/a.ts", "--lines", "999"], lineMiss.deps), 2);
  assert.equal(auditCalls.length, 0);
});

test("runMutateScoped：全杀退 0；有幸存退 3 并打印 file:line mutation；某目标审计失败立即停后续目标退 1", () => {
  const a0 = makeDeps();
  const calls0: string[] = [];
  assert.equal(
    runMutateScoped(["src/core/a.ts"], {
      ...a0.deps,
      audit: (o) => {
        calls0.push(o.target);
        return auditOk(0);
      },
    }),
    0,
  );
  assert.deepEqual(calls0, ["src/core/a.ts"]);

  const s3 = makeDeps();
  const r3 = runMutateScoped(["src/core/a.ts"], { ...s3.deps, audit: () => auditOk(1) });
  assert.equal(r3, 3);
  assert.ok(s3.outs.some((l) => l.includes("src/core/a.ts:3 1 -> 2")));

  const f1 = makeDeps();
  const calls1: string[] = [];
  const r1 = runMutateScoped(["src/core/a.ts", "src/core/b.ts"], {
    ...f1.deps,
    audit: (o) => {
      calls1.push(o.target);
      return o.target === "src/core/a.ts"
        ? {
            ok: false,
            survived: 0,
            problems: ["超时假杀"],
            detail: "tail",
            logDir: "/tmp/keep-log",
          }
        : auditOk(0);
    },
  });
  assert.equal(r1, 1);
  assert.deepEqual(calls1, ["src/core/a.ts"]);
  assert.ok(f1.errs.some((l) => l.includes("超时假杀")));
  assert.ok(f1.errs.some((l) => l.includes("/tmp/keep-log")));
});

test("breakpoints --changed / --shard 参数解析与子集选择纯函数", () => {
  assert.deepEqual(parseBreakpointFilterArgs([]), { filters: [], changed: false });
  assert.deepEqual(parseBreakpointFilterArgs(["超时", "--changed", "--shard", "2/4"]), {
    filters: ["超时"],
    changed: true,
    shard: { i: 2, n: 4 },
  });
  assert.deepEqual(parseBreakpointFilterArgs(["--shard=1/2"]), {
    filters: [],
    changed: false,
    shard: { i: 1, n: 2 },
  });
  for (const bad of [
    ["--changed", "--changed"],
    ["--shard", "0/3"],
    ["--shard", "4/3"],
    ["--shard=x"],
    ["--shard=1/2", "--shard", "2/4"],
    ["--wat"],
  ]) {
    assert.ok("error" in parseBreakpointFilterArgs(bad), `应报错：${bad.join(" ")}`);
  }

  const cases = [
    { file: "a", id: 1 },
    { file: "b", id: 2 },
    { file: "a", id: 3 },
    { file: "c", id: 4 },
    { file: "a", id: 5 },
  ];
  const onlyA = selectBreakpointSubset(cases, { changedFiles: ["a"] });
  assert.deepEqual(
    onlyA.map((c) => c.id),
    [1, 3, 5],
  );
  // 先 changed 过滤得到 [1,3,5]，再按过滤后下标取模 i=2,n=2 → idx=1 → id=3
  assert.deepEqual(
    selectBreakpointSubset(cases, { changedFiles: ["a"], shard: { i: 2, n: 2 } }).map((c) => c.id),
    [3],
  );
  assert.deepEqual(
    selectBreakpointSubset(cases, {}).map((c) => c.id),
    [1, 2, 3, 4, 5],
  );
});

test("--suite 预设：复用分组文件与测试表，受总时间预算约束且与位置参数互斥", async () => {
  const mod = await import("../scripts/mutate-scoped.ts");
  const cm = await import("../scripts/check-mutations.ts");
  const { parseMutateScopedArgs: parse, runMutateScoped: run } = mod;
  assert.ok("error" in parse(["--suite", "bad"]));
  assert.ok("error" in parse(["--suite", "b", "src/a.ts"]));
  const p = parse(["--suite", "b"]);
  assert.ok(!("error" in p) && p.suite === "b");

  const seen: Array<{ target: string; tests: string[] }> = [];
  let nowMs = 0;
  const code = run(["--suite", "b", "--budget-minutes", "1"], {
    exists: () => true,
    now: () => nowMs,
    findMutator: () => "/fake-bin/tool",
    scan: (_bin: string, target: string) => ({
      status: 0,
      stdout: "  " + target + ":1 a -> b  [defn/f]\n",
    }),
    audit: (opts: { target: string; tests: readonly string[] }) => {
      seen.push({ target: opts.target, tests: [...opts.tests] });
      nowMs += 61_000;
      return { ok: true, survived: 0, problems: [], detail: "ok" };
    },
    out: () => {},
    err: () => {},
  });
  assert.equal(code, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.target, cm.GROUP_B.files[0]);
  assert.ok(seen[0]!.tests.includes("test/init-cli.test.ts"));
});

test("--suite t0-discipline / t0-breakpoint：按 T0 目标函数归属生成 lines 位点切片并传给执行器", async () => {
  const cm = await import("../scripts/mutation-analysis.ts");
  const { runMutateScoped: run, parseMutateScopedArgs: parse } =
    await import("../scripts/mutate-scoped.ts");
  assert.ok(!("error" in parse(["--suite", "t0-discipline"])));
  assert.ok(!("error" in parse(["--suite", "t0-breakpoint"])));

  const g = cm.T0_MUTATION_GROUPS[0]!;
  const goodFn = g.targetFunctions[0]!;
  const calls: Array<{ lines?: string; expectedSites: number; tests: readonly string[] }> = [];
  const linesOut =
    [
      "  scripts/discipline.ts:10 a -> b  [defn/" + goodFn + "]",
      "  scripts/discipline.ts:12 a -> b  [defn/" + goodFn + "]",
      "  scripts/discipline.ts:99 a -> b  [defn/notInT0Target]",
    ].join("\n") + "\n";
  const code = run(["--suite", "t0-discipline"], {
    exists: () => true,
    findMutator: () => "/fake-mutator",
    scan: () => ({ status: 0, stdout: linesOut }),
    audit: (opts: {
      target: string;
      tests: readonly string[];
      expectedSites: number;
      plan: { lines?: string };
    }) => {
      calls.push({ lines: opts.plan.lines, expectedSites: opts.expectedSites, tests: opts.tests });
      return { ok: true, killed: opts.expectedSites, survived: 0, problems: [], detail: "ok" };
    },
    out: () => {},
    err: () => {},
  });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.expectedSites, 2);
  assert.equal(calls[0]!.lines, "10,12");
  assert.deepEqual([...calls[0]!.tests], [...g.testFiles]);
});
