import assert from "node:assert/strict";
import type { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  GROUP_A,
  auditCheckMutationsWrapper,
  parseCheckMutationsCli,
  runCheckMutations,
  shouldRunCheckMutationsInSandbox,
} from "../scripts/check-mutations.ts";
import type { CheckMutationsDeps } from "../scripts/check-mutations.ts";
import {
  DEFAULT_MUTATE_BUDGET_MIN,
  DEFAULT_MUTATE_MAX_FILES,
  DEFAULT_MUTATE_MAX_SITES,
  DEFAULT_PER_TARGET_MAX_MIN,
  parseMutateScopedArgs,
  pickTargetFiles,
  remainingTargetMinutes,
  runMutateScoped,
} from "../scripts/mutate-scoped.ts";
import type { MutateScopedDeps } from "../scripts/mutate-scoped.ts";

const pkgScripts = (
  JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }
).scripts;

function scanOutput(target: string, count: number): string {
  const lines = [`Scan: ${count} mutation sites in ${target}`];
  for (let i = 0; i < count; i++) lines.push(`  ${target}:${i + 1} a -> b  [defn/f]`);
  return lines.join("\n") + "\n";
}

test("窄变异默认预算：只测 HEAD 改动、有文件/位点/时间默认上限，且内层预算先到期于外层沙箱", () => {
  const p = parseMutateScopedArgs([]);
  assert.ok(!("error" in p));
  if ("error" in p) return;
  assert.equal(p.base, "HEAD");
  assert.equal(p.maxFiles, DEFAULT_MUTATE_MAX_FILES);
  assert.equal(p.maxFiles, 3);
  assert.equal(p.maxSites, DEFAULT_MUTATE_MAX_SITES);
  assert.equal(p.maxSites, 120);
  assert.equal(p.budgetMinutes, DEFAULT_MUTATE_BUDGET_MIN);
  assert.equal(p.maxMinutes, DEFAULT_PER_TARGET_MAX_MIN);

  assert.ok("error" in parseMutateScopedArgs(["--budget-minutes", "16"]), "预算分钟上限锁 15 分钟");
  const innerBudgetMs = (15 + DEFAULT_PER_TARGET_MAX_MIN) * 60_000;
  for (const name of ["mutate"]) {
    const cmd = pkgScripts[name] ?? "";
    assert.ok(cmd.includes("scripts/macos-sandbox.ts"), `${name} 必须经沙箱包装`);
    const idx = cmd.indexOf("--timeout-ms");
    const outerMs = Number(
      cmd
        .slice(idx + "--timeout-ms".length)
        .trim()
        .split(/\s+/)[0],
    );
    assert.ok(
      Number.isFinite(outerMs) && outerMs > innerBudgetMs,
      `${name} 外层超时须大于内层总预算+单目标上限`,
    );
  }
});

test("剩余预算分配纯函数：不足 30 秒拒开新目标，否则夹在单目标上限内", () => {
  assert.equal(remainingTargetMinutes(10_000, 3), undefined);
  assert.equal(remainingTargetMinutes(30_000, 3), 1);
  assert.equal(remainingTargetMinutes(300_000, 3), 3);
  assert.equal(remainingTargetMinutes(90_000, 3), 1);
});

test("位点总预算闸：超预算在启动任何 mutator 前退出 2 且 audit 调用为 0；放宽预算后才跑", () => {
  for (const [budget, expectCode, expectRuns] of [
    [15, 2, 0],
    [30, 0, 2],
  ] as const) {
    let auditCalls = 0;
    const errs: string[] = [];
    const deps: MutateScopedDeps = {
      exists: () => true,
      findMutator: () => "/fake/mutator",
      scan: (_bin, target) => ({ status: 0, stdout: scanOutput(target, 10), stderr: "" }),
      audit: () => {
        auditCalls++;
        return { ok: true, survived: 0, problems: [], detail: "ok" };
      },
      out: () => {},
      err: (s) => errs.push(s),
    };
    const code = runMutateScoped(
      ["src/a.ts", "src/b.ts", "--tests", "test/x.test.ts", "--max-sites", String(budget)],
      deps,
    );
    assert.equal(code, expectCode);
    assert.equal(auditCalls, expectRuns);
    if (expectCode === 2) assert.ok(errs.join("\n").includes("预算"));
  }
});

test("整轮时间预算耗尽：不再启动后续目标，未运行部分返回非零而不是报绿，且单目标时长按剩余预算收缩", () => {
  let clock = 100_000;
  const auditMins: number[] = [];
  const errs: string[] = [];
  const deps: MutateScopedDeps = {
    exists: () => true,
    now: () => clock,
    findMutator: () => "/fake/mutator",
    scan: (_bin, target) => ({ status: 0, stdout: scanOutput(target, 5), stderr: "" }),
    audit: (opts) => {
      auditMins.push(opts.plan.maxMinutes);
      clock += 61_000;
      return { ok: true, survived: 0, problems: [], detail: "ok" };
    },
    out: () => {},
    err: (s) => errs.push(s),
  };
  const code = runMutateScoped(
    [
      "src/a.ts",
      "src/b.ts",
      "--tests",
      "test/x.test.ts",
      "--budget-minutes",
      "1",
      "--max-sites",
      "50",
    ],
    deps,
  );
  assert.equal(code, 1, "时间预算耗尽剩余目标未跑必须非零");
  assert.equal(auditMins.length, 1, "第二个目标绝不能被启动");
  assert.equal(auditMins[0], 1, "剩余预算只有 1 分钟时单目标 maxMinutes 应收缩到 1");
  assert.ok(errs.join("\n").includes("未验证"));
});

test("--dir 只挑指定 src 子目录下的变更文件，且不允许与位置参数或 --base 混用", () => {
  const picked = pickTargetFiles(
    { positionals: [], base: "HEAD", maxFiles: 5, dir: "src/audit" },
    { exists: () => true, listBase: () => ["src/audit/x.ts", "src/core/y.ts"] },
  );
  assert.deepEqual(picked.files, ["src/audit/x.ts"]);
  const bad = parseMutateScopedArgs(["src/a.ts", "--dir", "src/audit"]);
  assert.ok("error" in bad);
});

test("check:mutations CLI 规划：默认拒绝全跑四组、--group 与 --full 放行并带默认位点预算", () => {
  const none = parseCheckMutationsCli([]);
  assert.ok("error" in none);
  const g = parseCheckMutationsCli(["--group", "b"]);
  assert.ok(!("error" in g));
  if (!("error" in g)) {
    assert.equal(g.group, "b");
    assert.equal(g.maxSites, 600);
  }
  assert.deepEqual(parseCheckMutationsCli(["--full"]), { full: true, maxSites: 600 });
  assert.ok("error" in parseCheckMutationsCli(["--max-sites", "0"]));
  assert.equal(shouldRunCheckMutationsInSandbox("darwin", undefined), true);
  assert.equal(shouldRunCheckMutationsInSandbox("darwin", "1"), false);
  assert.equal(shouldRunCheckMutationsInSandbox("linux", undefined), false);
});

function jsonlLog(items: Array<{ missingEnd?: boolean; selfTimeout?: boolean }>): string {
  const lines: string[] = [];
  items.forEach((item, i) => {
    const id = `run-${i}`;
    lines.push(JSON.stringify({ type: "start", id, startedAt: 1000 + i }));
    if (!item.missingEnd) {
      lines.push(
        JSON.stringify({
          type: "end",
          id,
          status: 0,
          pass: 20,
          fail: 0,
          selfTimedOut: item.selfTimeout === true,
          testTimeout: false,
        }),
      );
    }
  });
  return lines.join("\n") + "\n";
}

test("check:mutations 的 T0 回执审计修复死闸：超时掐死/自超时/次数不足都会判红（即使 mutator 表面报全杀）", () => {
  assert.deepEqual(auditCheckMutationsWrapper(jsonlLog([{}, {}, {}]), 2), {
    ok: true,
    problems: [],
  });
  const unclosed = auditCheckMutationsWrapper(
    jsonlLog([{}, { missingEnd: true }, { missingEnd: true }]),
    2,
  );
  assert.equal(unclosed.ok, false);
  const selfT = auditCheckMutationsWrapper(jsonlLog([{ selfTimeout: true }, {}, {}]), 2);
  assert.equal(selfT.ok, false);
  const fewer = auditCheckMutationsWrapper(jsonlLog([{}, {}]), 2);
  assert.equal(fewer.ok, false);
});

test("check:mutations 的 --max-sites 预算闸在扫描后、mutator 正式跑之前拦截（退出 2，零 --mutate-all 调用）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "pd-cm-budget-test-"));
  let mutateAllCalls = 0;
  try {
    const fakeSpawn = ((cmd: string, args: string[]) => {
      if (args.includes("--scan"))
        return {
          status: 0,
          stdout: GROUP_A.files.map((f) => scanOutput(f, 250)).join("\n"),
          stderr: "",
        };
      if (args.includes("--mutate-all")) {
        mutateAllCalls++;
        return { status: 0, stdout: "Total 400 0 0 400 100%\n", stderr: "" };
      }
      void cmd;
      return { status: 0, stdout: "# pass 500\n", stderr: "" };
    }) as unknown as typeof spawnSync;
    mkdirSync(join(tmp, "logs"), { recursive: true });
    const deps: CheckMutationsDeps = {
      spawn: fakeSpawn,
      exists: () => true,
      isExecutable: () => true,
      pathEnv: "/fake-bin",
      homeDir: tmp,
      logDir: join(tmp, "logs"),
      maxSitesBudget: 100,
      out: () => {},
      err: () => {},
    };
    const code = runCheckMutations(["--group", "a"], deps);
    assert.equal(code, 2);
    assert.equal(mutateAllCalls, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
