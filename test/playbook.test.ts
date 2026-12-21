import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
// playbook（「学」模块）的探针：统计聚合、渲染↔解析 round-trip、行号报错、
// 上限截断、refresh 原子写、CLI 退出码、core 独立性。
// 全部用真文件真目录（临时目录），不起真 pi 进程、不花模型钱。
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveConfig } from "../src/core/config.ts";
import type { TaskRecord } from "../src/core/record-types.ts";
import {
  DEFAULT_CAP,
  parsePlaybook,
  renderEntry,
  renderPlaybook,
  selectEntries,
  type PlaybookEntry,
} from "../src/playbook/format.ts";
import {
  defaultRootDir,
  playbookPaths,
  PlaybookFormatError,
  prunePlaybook,
  refreshPlaybook,
  resolvePlaybookCap,
  statsToEntries,
} from "../src/playbook/refresh.ts";
import { distillStats, NO_CATEGORY, NO_DELIVERABLE, UNKNOWN_MODEL } from "../src/playbook/stats.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function entry(partial: Partial<PlaybookEntry> = {}): PlaybookEntry {
  return { kind: "manual", text: "经验", taskIds: ["t-1"], ...partial };
}

function record(id: string, partial: Partial<TaskRecord> = {}): TaskRecord {
  return { id, status: "succeeded", task: "t", ...partial };
}

// ── stats：聚合只产出可复核的统计事实 ────────────────────────────────────

test("统计：按 model × category × deliverable 分桶，每组挂 taskId 依据", () => {
  const stats = distillStats([
    record("a", { model: "m1", category: "重构", deliverable: "verified", finishedAt: 100 }),
    record("b", { model: "m1", category: "重构", deliverable: "verified", finishedAt: 300 }),
    record("c", { model: "m1", category: "重构", deliverable: "unverified", finishedAt: 200 }),
    record("d", { model: "m2", deliverable: "verified", finishedAt: 50 }),
  ]);
  assert.equal(stats.totalRecords, 4);
  assert.equal(stats.groups.length, 3);
  const top = stats.groups[0]!;
  assert.deepEqual(
    { model: top.model, category: top.category, deliverable: top.deliverable, count: top.count },
    { model: "m1", category: "重构", deliverable: "verified", count: 2 },
    "count 降序排第一",
  );
  assert.deepEqual(top.taskIds, ["a", "b"], "依据是组内全部 taskId");
  assert.equal(top.lastVerifiedAt, 300, "最近 verified 取组内最大 finishedAt");
  const notVerified = stats.groups.find((g) => g.deliverable === "unverified")!;
  assert.equal(notVerified.lastVerifiedAt, undefined, "没有 verified 就没有这个时间");
  const noCategory = stats.groups.find((g) => g.model === "m2")!;
  assert.equal(noCategory.category, NO_CATEGORY, "没标注的类别进「未标注」桶");
});

test("统计：缺模型 / 缺判词的记录进「未记录」桶，不丢", () => {
  const stats = distillStats([record("a")]);
  assert.equal(stats.groups.length, 1);
  assert.equal(stats.groups[0]!.model, UNKNOWN_MODEL);
  assert.equal(stats.groups[0]!.deliverable, NO_DELIVERABLE);
});

test("统计：同样的记录蒸两次，结果逐字节相同（refresh 产物可复现）", () => {
  const records = [
    record("a", { model: "m1", deliverable: "verified", finishedAt: 1 }),
    record("b", { model: "m2", deliverable: "unverified", finishedAt: 2 }),
    record("c", { model: "m1", deliverable: "verified", finishedAt: 3 }),
  ];
  assert.equal(JSON.stringify(distillStats(records)), JSON.stringify(distillStats(records)));
});

test("统计：条目文本只陈述事实，依据最多挂 5 个 taskId", () => {
  const stats = distillStats(
    Array.from({ length: 7 }, (_, i) =>
      record(`t-${i}`, { model: "m1", category: "调研", deliverable: "verified", finishedAt: i }),
    ),
  );
  const [first] = statsToEntries(stats);
  assert.equal(first!.kind, "stats");
  assert.match(first!.text, /模型 m1 · 类别 调研 · 判词 verified · 共 7 单/);
  assert.match(first!.text, /最近 verified \d{4}-\d{2}-\d{2}/);
  assert.equal(first!.taskIds.length, 5, "完整列表在 DistillStats 里，条目只挂前 5 个");
  assert.equal(first!.verifiedAt, 6);
});

// ── format：渲染 ↔ 解析 round-trip ───────────────────────────────────────

test("格式：render → parse 逐条还原（手动 / 统计 / 无时间戳统计）", () => {
  const entries: PlaybookEntry[] = [
    entry({ text: "手动经验", taskIds: ["t-1", "t-2"] }),
    entry({ kind: "stats", text: "统计经验", taskIds: ["t-3"], verifiedAt: 1767225600000 }),
    entry({ kind: "stats", text: "没时间戳的统计", taskIds: ["t-4"] }),
  ];
  const parsed = parsePlaybook(renderPlaybook(entries, { totalRecords: 9, groups: [1, 2] }));
  assert.ok(parsed.ok, "渲染产物必须能解析");
  assert.deepEqual(parsed.entries, entries);
});

test("格式：空手册（零条目）也能 round-trip", () => {
  const parsed = parsePlaybook(renderPlaybook([]));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.entries, []);
});

test("格式：解析失败报行号——缺依据、坏节、节外条目、种类与节不符", () => {
  const bad = [
    "# 手册",
    "",
    "## manual",
    "- [manual] 没有依据的条目",
    "- [stats] 种类与节不符〔依据: t-1〕",
    "## 别的节",
    "- [manual] 节外条目〔依据: t-1〕",
    "## stats",
    "- [stats 不是时间] 坏时间戳〔依据: t-1〕",
    "一行散文",
  ].join("\n");
  const parsed = parsePlaybook(bad);
  assert.ok(!parsed.ok);
  const byLine = new Map(parsed.errors.map((e) => [e.line, e.message]));
  assert.match(byLine.get(4)!, /依据/, "第 4 行缺依据");
  assert.match(byLine.get(5)!, /不一致/, "第 5 行种类与节不符");
  assert.match(byLine.get(6)!, /未知的节/, "第 6 行坏节名");
  assert.match(byLine.get(7)!, /不在任何节/, "第 7 行节外条目");
  assert.match(byLine.get(9)!, /时间戳/, "第 9 行坏时间戳");
  assert.match(byLine.get(10)!, /无法解析/, "第 10 行散文");
});

test("格式：正文里的「〔依据」与坏 taskId 都被拒（round-trip 不被骗）", () => {
  const sneaky = parsePlaybook("## manual\n- [manual] 正文带〔依据: t-9〕尾巴〔依据: t-1〕\n");
  assert.ok(!sneaky.ok, "正文里的依据标记要拒");
  const badId = parsePlaybook("## manual\n- [manual] 经验〔依据: ../evil〕\n");
  assert.ok(!badId.ok, "不安全的 taskId 要拒");
  const empty = parsePlaybook("## manual\n- [manual] 经验〔依据: , ,〕\n");
  assert.ok(!empty.ok, "空依据要拒");
  assert.match(empty.ok === false ? empty.errors[0]!.message : "", /依据/);
});

// ── selectEntries：上限与优先级 ──────────────────────────────────────────

test("选择：手动条目优先，统计按最近 verified 排（新的在前）", () => {
  const { selected } = selectEntries([
    entry({ kind: "stats", text: "旧统计", taskIds: ["t-1"], verifiedAt: 100 }),
    entry({ text: "手动一", taskIds: ["t-2"] }),
    entry({ kind: "stats", text: "新统计", taskIds: ["t-3"], verifiedAt: 200 }),
    entry({ kind: "stats", text: "没时间", taskIds: ["t-4"] }),
    entry({ text: "手动二", taskIds: ["t-5"] }),
  ]);
  assert.deepEqual(
    selected.map((e) => e.text),
    ["手动一", "手动二", "新统计", "旧统计", "没时间"],
  );
});

test("选择：20 条上限——整条截断不腰斩", () => {
  const entries = Array.from({ length: 25 }, (_, i) =>
    entry({ text: `经验 ${i}`, taskIds: ["t"] }),
  );
  const { selected, dropped } = selectEntries(entries);
  assert.equal(selected.length, 20);
  assert.equal(dropped.length, 5);
  assert.equal(selected[19]!.text, "经验 19", "第 20 条完整保留");
});

test("选择：2000 字符上限——放不下的整条进 dropped，后面小的照样进", () => {
  const big = entry({ text: "长".repeat(1900), taskIds: ["t-1"] });
  const bigger = entry({ text: "长".repeat(1900), taskIds: ["t-2"] });
  const small = entry({ text: "小", taskIds: ["t-3"] });
  const { selected, dropped } = selectEntries([big, bigger, small]);
  assert.deepEqual(
    selected.map((e) => e.taskIds[0]),
    ["t-1", "t-3"],
    "bigger 放不下整条跳过，small 照样进",
  );
  assert.deepEqual(
    dropped.map((e) => e.taskIds[0]),
    ["t-2"],
  );
  const chars = selected.reduce((sum, e) => sum + renderEntry(e).length + 1, 0);
  assert.ok(chars <= DEFAULT_CAP.maxChars, "入选条目的渲染行总字符数卡在上限内");
});

test("选择：默认上限是 20 条 / 2000 字符", () => {
  assert.deepEqual(DEFAULT_CAP, { maxEntries: 20, maxChars: 2000 });
});

// ── refresh：蒸馏落盘（真目录） ──────────────────────────────────────────

function freshBucket(): { root: string; recordsDir: string; playbookPath: string } {
  const root = mkdtempSync(join(tmpdir(), "dispatch-playbook-refresh-"));
  const recordsDir = join(root, "bucket", "records");
  mkdirSync(recordsDir, { recursive: true });
  return { root, recordsDir, playbookPath: join(root, "bucket", "playbook.md") };
}

function writeRecord(recordsDir: string, r: TaskRecord): void {
  writeFileSync(join(recordsDir, `${r.id}.json`), JSON.stringify(r), "utf8");
}

test("refresh：从记录蒸出手册——统计条目落盘，二次重刷逐字节相同", () => {
  const { recordsDir, playbookPath } = freshBucket();
  writeRecord(
    recordsDir,
    record("a", { model: "m1", category: "重构", deliverable: "verified", finishedAt: 100 }),
  );
  writeRecord(
    recordsDir,
    record("b", { model: "m1", category: "重构", deliverable: "unverified", finishedAt: 200 }),
  );
  const first = refreshPlaybook(recordsDir, playbookPath);
  assert.equal(first.totalRecords, 2);
  assert.equal(first.groups, 2);
  const text = readFileSync(playbookPath, "utf8");
  assert.ok(text.includes("## stats"), "统计节在");
  assert.match(text, /判词 verified · 共 1 单（最近 verified \d{4}-\d{2}-\d{2}）〔依据: a〕/);
  assert.match(text, /判词 unverified · 共 1 单〔依据: b〕/);
  refreshPlaybook(recordsDir, playbookPath);
  assert.equal(readFileSync(playbookPath, "utf8"), text, "同样的记录刷两次逐字节相同");
  assert.ok(!existsSync(`${playbookPath}.tmp`), "原子写不留 .tmp");
});

test("refresh：手动条目保留，统计条目重刷覆盖", () => {
  const { recordsDir, playbookPath } = freshBucket();
  writeRecord(recordsDir, record("a", { model: "m1", deliverable: "verified", finishedAt: 100 }));
  refreshPlaybook(recordsDir, playbookPath);
  const withManual = readFileSync(playbookPath, "utf8").replace(
    "## manual\n",
    "## manual\n\n- [manual] 人写的经验〔依据: a〕\n",
  );
  writeFileSync(playbookPath, withManual, "utf8");
  writeRecord(recordsDir, record("b", { model: "m2", deliverable: "unverified", finishedAt: 300 }));
  const result = refreshPlaybook(recordsDir, playbookPath);
  assert.equal(result.manualKept, 1, "手动条目保留");
  const text = readFileSync(playbookPath, "utf8");
  assert.ok(text.includes("人写的经验"), "手动条目还在");
  assert.ok(text.includes("共 1 单〔依据: b〕"), "统计条目按新记录重算");
});

test("refresh：现有文件格式坏 ⇒ 抛行号错，文件一个字节不动", () => {
  const { recordsDir, playbookPath } = freshBucket();
  writeRecord(recordsDir, record("a"));
  const broken = "## manual\n- [manual] 没有依据\n";
  writeFileSync(playbookPath, broken, "utf8");
  assert.throws(
    () => refreshPlaybook(recordsDir, playbookPath),
    (error: unknown) => {
      assert.ok(error instanceof PlaybookFormatError);
      assert.equal(error.errors[0]!.line, 2, "行号指到坏行");
      return true;
    },
  );
  assert.equal(readFileSync(playbookPath, "utf8"), broken, "坏文件不被覆盖");
});

test("prune：不重新统计，只按上限重裁现有文件", () => {
  const { recordsDir, playbookPath } = freshBucket();
  const entries = Array.from({ length: 25 }, (_, i) =>
    entry({ text: `经验 ${i}`, taskIds: ["t"] }),
  );
  writeFileSync(playbookPath, renderPlaybook(entries), "utf8");
  const result = prunePlaybook(recordsDir, playbookPath);
  assert.equal(result.kept, 20);
  assert.equal(result.dropped, 5);
  const parsed = parsePlaybook(readFileSync(playbookPath, "utf8"));
  assert.ok(parsed.ok);
  assert.equal(parsed.entries.length, 20);
});

test("prune：文件不存在 ⇒ 报错不造文件", () => {
  const { recordsDir, playbookPath } = freshBucket();
  assert.throws(() => prunePlaybook(recordsDir, playbookPath), /不存在/);
  assert.ok(!existsSync(playbookPath));
});

test("路径：playbookPaths 用 encodeBucket 定位，不碰 Storage class", () => {
  const paths = playbookPaths("/root", "/proj/dir");
  assert.equal(paths.bucketDir, "/root/--proj-dir--");
  assert.equal(paths.recordsDir, "/root/--proj-dir--/records");
  assert.equal(paths.playbookPath, "/root/--proj-dir--/playbook.md");
  assert.equal(defaultRootDir({ HOME: "/home/x" }), "/home/x/.pi/dispatch");
});

// ── CLI：退出码稳定 ──────────────────────────────────────────────────────

function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [join(repoRoot, "src/bin/playbook.ts"), ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

/** CLI 夹具：HOME 指到临时根，项目目录带 .git 标记。 */
function cliFixture(): { home: string; project: string } {
  const home = mkdtempSync(join(tmpdir(), "dispatch-playbook-cli-"));
  const project = join(home, "proj");
  mkdirSync(join(project, ".git"), { recursive: true });
  return { home, project };
}

test("CLI：refresh → check → read 全通；没手册时 read/check 退 1", () => {
  const { home, project } = cliFixture();
  const missing = runCli(["read", "--project", project], { HOME: home });
  assert.equal(missing.code, 1, "没有手册时 read 退 1");
  const refresh = runCli(["refresh", "--project", project], { HOME: home });
  assert.equal(refresh.code, 0, refresh.stderr);
  const check = runCli(["check", "--project", project], { HOME: home });
  assert.equal(check.code, 0, check.stderr);
  assert.match(check.stdout, /格式 OK/);
  const read = runCli(["read", "--project", project], { HOME: home });
  assert.equal(read.code, 0);
  assert.ok(read.stdout.includes("# pi-dispatch playbook"));
});

test("CLI：check 撞坏格式退 1 并报行号；不认识的子命令退 2", () => {
  const { home, project } = cliFixture();
  const paths = playbookPaths(join(home, ".pi", "dispatch"), project);
  mkdirSync(dirname(paths.playbookPath), { recursive: true });
  writeFileSync(paths.playbookPath, "## manual\n- [manual] 没有依据\n", "utf8");
  const check = runCli(["check", "--project", project], { HOME: home });
  assert.equal(check.code, 1);
  assert.match(check.stderr, /第 2 行/);
  const bad = runCli([" frobnicate "], { HOME: home });
  assert.equal(bad.code, 2, "不认识的子命令退 2");
  const refresh = runCli(["refresh", "--project", project], { HOME: home });
  assert.equal(refresh.code, 1, "refresh 撞坏文件也退 1（不覆盖人写的内容）");
});

test("playbook：cap 走 config——refresh / prune 按 config 的上限裁", () => {
  const { recordsDir, playbookPath } = freshBucket();
  writeRecord(
    recordsDir,
    record("a", { model: "m1", category: "重构", deliverable: "verified", finishedAt: 100 }),
  );
  writeRecord(
    recordsDir,
    record("b", { model: "m2", category: "调研", deliverable: "unverified", finishedAt: 200 }),
  );
  const cap = resolvePlaybookCap(resolveConfig({ version: 1, playbook: { maxEntries: 1 } }));
  assert.deepEqual(cap, { maxEntries: 1 }, "config 的 cap 进 resolver");
  const refreshed = refreshPlaybook(recordsDir, playbookPath, cap);
  assert.equal(refreshed.selected, 1, "refresh 按 config 的 maxEntries 裁");
  const parsed = parsePlaybook(readFileSync(playbookPath, "utf8"));
  assert.ok(parsed.ok);
  assert.equal(parsed.entries.length, 1, "手册里只剩一条");
  const entries = Array.from({ length: 3 }, (_, i) =>
    entry({ text: `经验 ${i}`, taskIds: ["t-1"] }),
  );
  writeFileSync(playbookPath, renderPlaybook(entries), "utf8");
  const pruned = prunePlaybook(recordsDir, playbookPath, cap);
  assert.equal(pruned.kept, 1, "prune 按同一个 cap 裁");
});

test("CLI：playbook cap 走 config——refresh 与 prune 按同一个上限裁", () => {
  const { home, project } = cliFixture();
  const paths = playbookPaths(join(home, ".pi", "dispatch"), project);
  mkdirSync(paths.recordsDir, { recursive: true });
  writeFileSync(
    join(paths.recordsDir, "a.json"),
    JSON.stringify(
      record("a", { model: "m1", category: "重构", deliverable: "verified", finishedAt: 100 }),
    ),
    "utf8",
  );
  writeFileSync(
    join(paths.recordsDir, "b.json"),
    JSON.stringify(
      record("b", { model: "m2", category: "调研", deliverable: "unverified", finishedAt: 200 }),
    ),
    "utf8",
  );
  writeFileSync(
    join(paths.bucketDir, "config.json"),
    JSON.stringify({ version: 1, playbook: { maxEntries: 1 } }),
    "utf8",
  );
  const refresh = runCli(["refresh", "--project", project], { HOME: home });
  assert.equal(refresh.code, 0, refresh.stderr);
  const parsed = parsePlaybook(readFileSync(paths.playbookPath, "utf8"));
  assert.ok(parsed.ok);
  assert.equal(parsed.entries.length, 1, "CLI refresh 按 config 的 maxEntries 裁");
  writeFileSync(
    paths.playbookPath,
    renderPlaybook([
      entry({ text: "经验一", taskIds: ["t-1"] }),
      entry({ text: "经验二", taskIds: ["t-1"] }),
      entry({ text: "经验三", taskIds: ["t-1"] }),
    ]),
    "utf8",
  );
  const prune = runCli(["prune", "--project", project], { HOME: home });
  assert.equal(prune.code, 0, prune.stderr);
  assert.match(prune.stdout, /保留 1 条/, "CLI prune 按同一个 cap 裁");
});

// ── 独立性：core 对 playbook 的全部认知 = 一个可选文本文件 ───────────────

test("独立性：core 里提到 playbook 的文件只有已知那几个（类型拆开后多几个）", () => {
  const coreDir = join(repoRoot, "src", "core");
  const hitters = readdirSync(coreDir)
    .filter((file) => file.endsWith(".ts"))
    .filter((file) => /playbook/i.test(readFileSync(join(coreDir, file), "utf8")))
    .sort();
  assert.deepEqual(hitters, [
    "child-contract.ts",
    "child.ts",
    // config.ts 只是提到 cap 的字段名（playbook 段），不 import playbook 模块。
    "config.ts",
    "engine.ts",
    "gates.ts",
    "record-types.ts",
    "storage.ts",
    "task-types.ts",
    "worktree-types.ts",
  ]);
});

test("独立性：core 不许出 core（只留判词那两个委托口）", () => {
  const coreDir = join(repoRoot, "src", "core");
  // 判词合并（第二阶段）后，core → audit/verdict 是**有意的**依赖：判词唯一实现
  // 在 src/audit/verdict.ts，core 侧 deliverableOf 委托给它（其余 audit 模块仍不许碰）。
  const ALLOWED_OUT_OF_CORE = new Set(["../audit/verdict.ts", "../audit/verdict-core.ts"]);
  for (const file of readdirSync(coreDir)) {
    if (!file.endsWith(".ts")) continue;
    const text = readFileSync(join(coreDir, file), "utf8");
    const specifiers = [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]!);
    for (const specifier of specifiers) {
      assert.ok(
        specifier.startsWith("./") ||
          specifier.startsWith("node:") ||
          ALLOWED_OUT_OF_CORE.has(specifier),
        `${file} 的 import「${specifier}」出了 core——依赖方向只能是 playbook → core（判词唯一实现的两个委托口除外）`,
      );
    }
    assert.ok(!specifiers.some((s) => s.includes("playbook")), `${file} 不许 import playbook 模块`);
  }
});
