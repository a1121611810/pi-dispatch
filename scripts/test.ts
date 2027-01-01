#!/usr/bin/env node
// 测试门禁的唯一入口：先擦掉继承来的测试上下文，再交给 `node --test`。
//
// 直接跑 `node --test` 会假绿：在测试进程或派发子代理里，它可能一条用例都不跑却退出 0。
// 口径见 scripts/test-env.ts。`pnpm mutate` 也走这条门禁（mutator 读 package.json 的 test）。
//
// 第二道假绿：glob / 文件路径写错 ⇒ `node --test` 0 命中 ⇒ 退出 0 ⇒ 门禁自己说「全绿」。
// 所以这里额外挂一个 TAP reporter 数 `# pass`：一条都没跑过就不许退出 0。
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { scrubbedEnv } from "./test-env.ts";
import { INTEGRATION_TESTS, partitionTestFiles, selectPureTargets } from "./test-tiers.ts";

/** 默认目标：整棵 test/。给了文件路径就只跑给的那些。 */
export const DEFAULT_TARGETS = ["test/**/*.test.ts"];

/** 参数分两拨：以 - 开头的是 node --test 的旗标，其余当文件；没给文件就整棵 test/。 */
export function plan(argv: string[]): string[] {
  const args = argv.filter((arg) => arg !== "--");
  const flags = args.filter((arg) => arg.startsWith("-"));
  const targets = args.filter((arg) => !arg.startsWith("-"));
  return ["--test", ...flags, ...(targets.length > 0 ? targets : DEFAULT_TARGETS)];
}

/** 摘出 --tier pure|integration（或 --tier=...）；不带 --tier 时 rest 原样返回。 */
export function extractTierOption(argv: string[]): {
  rest: string[];
  tier?: "pure" | "integration";
  error?: string;
} {
  const rest: string[] = [];
  let tier: "pure" | "integration" | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--tier" || arg.startsWith("--tier=")) {
      if (tier !== undefined) return { rest, error: "--tier 只能指定一次" };
      const value = arg === "--tier" ? argv[++i] : arg.slice("--tier=".length);
      if (value !== "pure" && value !== "integration") {
        return { rest, error: `--tier 只接受 pure 或 integration，收到 ${String(value)}` };
      }
      tier = value;
      continue;
    }
    rest.push(arg);
  }
  return tier === undefined ? { rest } : { rest, tier };
}

/**
 * 是不是直接跑的（而不是被人 import 来找 plan）。
 * 比 realpath 而不是字面路径：mutator 的 overlay 把 scripts/ 做成软链，
 * 字面比较会「不是直接跑的」⇒ 整个门禁静默空转退出 0（比假绿还坏：连 warn 都没有）。
 */
export function isDirectInvocation(argv1: string | undefined, self: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(self);
  } catch {
    return false;
  }
}

/**
 * 从 TAP 输出里取通过条数；取不到算坏值（宁可红，别假绿）。
 * TAP 写 `# pass N`，spec 写 `ℹ pass N`——两种都认。
 */
export function tapSummaryNumber(output: string, key: string): number | undefined {
  const re = new RegExp("(?:^|\\n)(?:#|ℹ)\\s*" + key + " (\\d+)\\b", "g");
  const all = [...output.matchAll(re)];
  const last = all[all.length - 1];
  return last ? Number(last[1]) : undefined;
}

export function passedCount(output: string): number | undefined {
  return tapSummaryNumber(output, "pass");
}

/** 离线判绿闸门：必须真跑到用例且 pass === tests，fail/cancelled 为 0，默认 skipped 也必须为 0。 */
export function evaluateTapGreen(
  output: string,
  opts: { allowSkipped?: boolean } = {},
): { ok: boolean; reason?: string } {
  const tests = tapSummaryNumber(output, "tests");
  const pass = tapSummaryNumber(output, "pass");
  const fail = tapSummaryNumber(output, "fail") ?? 0;
  const skipped = tapSummaryNumber(output, "skipped") ?? 0;
  const cancelled = tapSummaryNumber(output, "cancelled") ?? 0;
  if (pass === undefined || pass === 0 || tests === undefined) {
    return {
      ok: false,
      reason: `一条用例都没跑过或缺少 TAP 汇总（pass=${String(pass)} tests=${String(tests)}）`,
    };
  }
  const effectivePass = opts.allowSkipped ? pass + skipped : pass;
  if (effectivePass !== tests || fail !== 0) {
    return {
      ok: false,
      reason: `通过数与总用例数对不上（pass=${pass} skipped=${skipped} tests=${tests} fail=${fail}）`,
    };
  }
  if (cancelled !== 0) {
    return { ok: false, reason: `存在被取消用例（cancelled=${cancelled}）` };
  }
  if (!opts.allowSkipped && skipped !== 0) {
    return {
      ok: false,
      reason: `存在跳过用例（skipped=${skipped}，默认 0 跳过才算绿；按名调试传 --test-name-pattern）`,
    };
  }
  return { ok: true };
}

/**
 * 测试自己 mkdtemp 出来、从不清理的临时桶前缀。
 * 实测：freshStorage() 一次 pnpm test 建 38 个 17MB 目录（storage 测试要写 16MB 产出），
 * 不清就每次泄约 650MB。清单变长时改这里一处即可。
 */
export const TMP_LEFTOVER_PREFIXES = [
  "dispatch-init-",
  "dispatch-store-",
  "dispatch-board-",
  "dispatch-git-",
  "dispatch-verify-",
  "dispatch-steer-",
];

/**
 * 清掉**上一轮**遗留的临时桶，返回删掉的个数。
 *
 * 只删本进程启动之前创建的（mtime 早于 startedAt）：本轮自己建的不动，
 * 因为 `pnpm mutate` 会并行起多个测试进程，删活目录会误杀别人的用例。
 * 代价是最后一轮会留一批——下一次跑门禁时清掉。
 *
 * 删不掉不算失败：清扫是副产品，不影响测试结论。
 */

/**
 * 清扫的宽限。文件系统的 mtime 粒度可能只有 1 秒（CI 的 overlayfs 实测：12:00:00.900
 * 建的目录，mtime 落在 12:00:00.000），拿 ms 精度的时间戳直接比，会把「本轮刚建的」
 * 算成上一轮遗留——Ubuntu 上就是这么误杀并发兄弟用例的。上一轮遗留至少是几分钟前的，
 * 2 秒宽限漏不掉任何一个。
 */
export const SWEEP_SLACK_MS = 2000;

export function sweepLeftoverTmp(startedAt: number, root = tmpdir()): number {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!TMP_LEFTOVER_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const full = join(root, name);
    try {
      // 本轮或并发的别动。晚一步再判：粗粒度 mtime 的 fs 上，刚建的目录会早于 startedAt
      if (statSync(full).mtimeMs >= startedAt - SWEEP_SLACK_MS) continue;
      rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch {
      // 权限/占用：跳过，下一次再清
    }
  }
  return removed;
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  const startedAt = Date.now();
  const dir = mkdtempSync(join(tmpdir(), "pi-dispatch-count-"));
  const tapFile = join(dir, "tap.txt");
  const tierOpt = extractTierOption(process.argv.slice(2));
  if (tierOpt.error !== undefined) {
    console.error(`测试门禁：${tierOpt.error}`);
    process.exit(2);
  }
  let planInput = tierOpt.rest;
  if (tierOpt.tier !== undefined) {
    const allTestFiles = readdirSync("test")
      .filter((name) => name.endsWith(".test.ts"))
      .map((name) => `test/${name}`);
    const { pure, integration } = partitionTestFiles(allTestFiles, INTEGRATION_TESTS);
    const tierFiles = tierOpt.tier === "pure" ? pure : integration;
    const tierSet = new Set(tierFiles);
    const explicit = tierOpt.rest.filter((a) => a !== "--" && !a.startsWith("-"));
    const finalTargets =
      explicit.length > 0
        ? tierOpt.tier === "pure"
          ? selectPureTargets(explicit, pure)
          : explicit.filter((t) => tierSet.has(t))
        : tierFiles;
    const flags = tierOpt.rest.filter((a) => a === "--" || a.startsWith("-"));
    // finalTargets 为空时不传 DEFAULT_TARGETS 兜底：让 node 跑 0 条后由下方 pass===0 判红。
    planInput = [
      ...flags,
      ...(finalTargets.length > 0 ? finalTargets : ["test/__tier_empty__.ts"]),
    ];
  }
  const [head, ...rest] = plan(planInput);
  // reporter 必须排在位置参数之前（实测：放文件之后不生效，tap 文件不生成）
  const result = spawnSync(
    process.execPath,
    [
      head!,
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      "--test-reporter=tap",
      `--test-reporter-destination=${tapFile}`,
      ...rest,
    ],
    { stdio: "inherit", env: scrubbedEnv() },
  );
  const status = result.status ?? 1;
  let tapText = "";
  try {
    tapText = readFileSync(tapFile, "utf8");
  } catch {
    tapText = "";
  }
  rmSync(dir, { recursive: true, force: true });
  const swept = sweepLeftoverTmp(startedAt);
  if (swept > 0) console.error(`测试门禁：清掉上一轮遗留的临时桶 ${swept} 个`);
  if (status !== 0) process.exit(status);
  const allowSkipped = tierOpt.rest.some((a) => a.includes("--test-name-pattern"));
  const verdict = evaluateTapGreen(tapText, { allowSkipped });
  if (!verdict.ok) {
    console.error(`测试门禁：防假绿判红（${verdict.reason ?? "未知原因"}）`);
    process.exit(1);
  }
  process.exit(0);
}
