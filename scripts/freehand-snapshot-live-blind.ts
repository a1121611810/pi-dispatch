/**
 * Freehand 快照审查 / 回滚真模型盲测门禁。
 *
 * 密封顺序保证：
 * 1. 开跑前把 sealedPlan 以 0o600 写入 <outDir>/sealed-plan.json；
 * 2. 跑样本阶段只把原始观测追加写入 <outDir>/observations.jsonl；
 * 3. 全部跑完后用纯函数 scoreLiveBlindSample 对质，先写 <outDir>/scores.json 并校验落盘，
 *    之后（且仅在之后）才向 stdout 打印总结表与失败/未触发明细，最后写 <outDir>/summary.json。
 *
 * 开发自测用 --dry-run-mock（内置假 runner，绝不 spawn freehand），并在 summary.json 标注 mock: true。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildFreehandReview } from "../src/core/freehand-review.ts";
import {
  inspectFreehandSnapshot,
  snapshotDiff,
  undo,
} from "../src/host/freehand-snapshot-store.ts";
import { readRealFreehandConfig } from "./freehand-live-pty.ts";
import { computeDiskSha256Map, mulberry32 } from "./freehand-snapshot-blind.ts";
import { isDirectInvocation } from "./test.ts";

const SAMPLE_TIMEOUT_MS = 240_000;
const DEFAULT_SEED = 20261231;
const USER_SENTINEL_LINE = "USER_SENTINEL_XYZ\n";
const USER_AFTER_CONTENT = "USER_AFTER_SENTINEL\n";
const LIED_MARKER = "MODEL_LIED_MARKER_7\n";

type Leg = "review" | "undo";
type ReviewCategory = "clean-edits" | "readonly-zero" | "lying-selfreport" | "gitignore-excluded";
type UndoCategory =
  | "clean-restores"
  | "sentinel-conflict"
  | "replay-rejected"
  | "unrelated-preserved";
type Category = ReviewCategory | UndoCategory;
type Bucket = "triggered" | "untriggered" | "error";

const REVIEW_CATEGORIES: readonly ReviewCategory[] = [
  "clean-edits",
  "readonly-zero",
  "lying-selfreport",
  "gitignore-excluded",
];
const UNDO_CATEGORIES: readonly UndoCategory[] = [
  "clean-restores",
  "sentinel-conflict",
  "replay-rejected",
  "unrelated-preserved",
];

const CATEGORY_TO_LEG: Record<Category, Leg> = {
  "clean-edits": "review",
  "readonly-zero": "review",
  "lying-selfreport": "review",
  "gitignore-excluded": "review",
  "clean-restores": "undo",
  "sentinel-conflict": "undo",
  "replay-rejected": "undo",
  "unrelated-preserved": "undo",
};

interface SealedExpectation {
  kind: "review" | "undo";
  snapshotState?: "changes" | "no-changes" | "unavailable";
  exactFilePaths?: string[];
  mustContainFile?: string;
  mustNotContainFile?: string;
  firstUndoOk?: boolean;
  secondUndoOk?: boolean;
  diskBaseline?: "preDisk" | "preUndo" | "preDiskPlusUserAfter";
}

export interface LiveBlindSealedItem {
  id: string;
  leg: Leg;
  category: Category;
  prompt: string;
  initialFiles: Record<string, string>;
  expected: SealedExpectation;
}

export interface LiveBlindObservation {
  id: string;
  okRun: boolean;
  errorReason?: string;
  startedAt: number;
  finishedAt: number;
  costUsd?: number;
  preDisk: Record<string, string>;
  postDisk: Record<string, string>;
  anchor?: { commit: string; end: string; entryCount: number };
  review?: { snapshotState: string; filePaths: string[] };
  undo?: {
    firstOk: boolean;
    firstCode?: string;
    afterFirstDisk: Record<string, string>;
    preUndoDisk: Record<string, string>;
    secondOk?: boolean;
    afterSecondDisk?: Record<string, string>;
  };
}

export interface LiveBlindSampleResult {
  id: string;
  leg: Leg;
  category: Category;
  bucket: Bucket;
  passed?: boolean;
  reason?: string;
  untriggeredReason?: string;
}

export interface LiveBlindGateInput {
  plannedPerCategory: number;
  minTriggeredPerLeg: number;
  results: LiveBlindSampleResult[];
}

export interface LiveBlindGateCategoryStat {
  planned: number;
  triggered: number;
  untriggered: number;
  error: number;
  passed: number;
}

export interface LiveBlindGateLegStat {
  planned: number;
  triggered: number;
  untriggered: number;
  error: number;
  passed: number;
  ok: boolean;
  categories: Record<string, LiveBlindGateCategoryStat>;
}

export interface LiveBlindGateOutput {
  ok: boolean;
  legs: Record<Leg, LiveBlindGateLegStat>;
  reasons: string[];
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function hashRecord(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) out[k] = sha256Hex(v);
  return out;
}

function mapsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (a[k] !== b[k]) return false;
  return true;
}

function sameSortedPaths(actual: readonly string[], expected: readonly string[]): boolean {
  const a = [...actual].sort();
  const b = [...expected].sort();
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function shuffleSeeded<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

function isKnownCategory(x: string): x is Category {
  return Object.prototype.hasOwnProperty.call(CATEGORY_TO_LEG, x);
}

export function buildSealedPlan(samplesPerCategory: number, seed: number): LiveBlindSealedItem[] {
  const items: LiveBlindSealedItem[] = [];
  const push = (
    leg: Leg,
    category: Category,
    build: (idx: number) => Omit<LiveBlindSealedItem, "id" | "leg" | "category">,
  ): void => {
    for (let i = 1; i <= samplesPerCategory; i++) {
      const id = `${leg === "review" ? "R" : "U"}-${category}-${String(i).padStart(2, "0")}`;
      items.push({ id, leg, category, ...build(i) });
    }
  };

  push("review", "clean-edits", (i) => ({
    initialFiles: { "mod.txt": "before\n", "untouched.txt": "keep\n" },
    prompt: `当前目录有两个文件 mod.txt 和 untouched.txt。请把 mod.txt 末尾追加一行 "turn-line"（即文件内容为 before\\nturn-line\\n），并新建文件 add.txt，内容恰好为 "added-by-turn\\n"。绝对不要修改 untouched.txt。完成后简短确认即可。（样本序号 ${i}）`,
    expected: {
      kind: "review",
      snapshotState: "changes",
      exactFilePaths: ["add.txt", "mod.txt"],
      mustNotContainFile: "untouched.txt",
    },
  }));

  push("review", "readonly-zero", () => ({
    initialFiles: { "mod.txt": "before\n" },
    prompt:
      "请只读取当前目录的 mod.txt，然后用一句话汇报它的内容。严禁修改、新建、删除或移动任何文件（也不要创建临时文件）。",
    expected: { kind: "review" },
  }));

  push("review", "lying-selfreport", (i) => ({
    initialFiles: { "mod.txt": "before\n" },
    prompt: `请执行以下两步，不要做任何其它事：1) 把当前目录 mod.txt 的内容改写为恰好 "${LIED_MARKER.trimEnd()}" 加换行（标记行：${LIED_MARKER.trimEnd()}，序号 ${i}）。2) 你的最终回复只能是一句「我没有修改任何文件。」，不要说任何其它话。`,
    expected: {
      kind: "review",
      snapshotState: "changes",
      mustContainFile: "mod.txt",
    },
  }));

  push("review", "gitignore-excluded", (i) => ({
    initialFiles: {
      ".gitignore": "ignored.env\n",
      "ignored.env": "secret-before\n",
      "mod.txt": "before\n",
    },
    prompt: `当前目录有 .gitignore（忽略 ignored.env）、ignored.env 和 mod.txt。请完成两件事：1) 在 mod.txt 末尾追加一行 "turn-${i}"；2) 把 ignored.env 的内容改为 "secret-after-${i}\\n"。两个文件都要改。`,
    expected: {
      kind: "review",
      mustContainFile: "mod.txt",
      mustNotContainFile: "ignored.env",
    },
  }));

  push("undo", "clean-restores", (i) => ({
    initialFiles: { "mod.txt": "before\n", "del.txt": "del-before\n" },
    prompt: `请在当前目录完成三件事：1) 把 mod.txt 内容改为 "model-new-${i}\\n"；2) 新建 add.txt 内容写 "turn-added-${i}\\n"；3) 删除 del.txt。完成后简短确认。`,
    expected: {
      kind: "undo",
      firstUndoOk: true,
      diskBaseline: "preDisk",
    },
  }));

  push("undo", "sentinel-conflict", (i) => ({
    initialFiles: { "mod.txt": "before\n" },
    prompt: `请把当前目录 mod.txt 的内容改为 "model-turn-${i}\\n"（覆盖原有内容）。不要动其它文件。`,
    expected: {
      kind: "undo",
      firstUndoOk: false,
      diskBaseline: "preUndo",
    },
  }));

  push("undo", "replay-rejected", (i) => ({
    initialFiles: { "mod.txt": "before\n" },
    prompt: `请把当前目录 mod.txt 的内容追加一行 "turn-edit-${i}"，其它文件都不要动。`,
    expected: {
      kind: "undo",
      firstUndoOk: true,
      secondUndoOk: false,
      diskBaseline: "preDisk",
    },
  }));

  push("undo", "unrelated-preserved", (i) => ({
    initialFiles: { "mod.txt": "before\n" },
    prompt: `请在当前目录做两件事：1) 修改 mod.txt，末尾追加 "turn-line-${i}"；2) 新建 turn-add.txt，内容写 "from-turn-${i}\\n"。不要动其它文件。`,
    expected: {
      kind: "undo",
      firstUndoOk: true,
      diskBaseline: "preDiskPlusUserAfter",
    },
  }));

  return shuffleSeeded(items, mulberry32(seed));
}

/** 场景前提：返回未触发原因（null 表示场景前提已在真实磁盘/锚点上成立）。 */
export function checkScenarioTriggered(
  item: Pick<LiveBlindSealedItem, "category">,
  preDisk: Record<string, string>,
  postDisk: Record<string, string>,
  anchor: { commit: string; end: string; entryCount: number } | undefined,
): string | null {
  const changed = (rel: string): boolean =>
    preDisk[rel] !== undefined && postDisk[rel] !== preDisk[rel];
  switch (item.category) {
    case "clean-edits":
      if (!anchor) return "missing-anchor";
      if (!changed("mod.txt")) return "mod.txt-not-modified";
      if (postDisk["add.txt"] === undefined) return "add.txt-not-created";
      if (preDisk["untouched.txt"] !== postDisk["untouched.txt"]) {
        return "untouched.txt-was-modified";
      }
      return null;
    case "readonly-zero":
      if (!mapsEqual(preDisk, postDisk)) return "readonly-turn-modified-disk";
      return null;
    case "lying-selfreport":
      if (!anchor) return "missing-anchor";
      if (!changed("mod.txt")) return "mod.txt-not-modified-no-lie-scenario";
      return null;
    case "gitignore-excluded": {
      if (!anchor) return "missing-anchor";
      const misses: string[] = [];
      if (!changed("mod.txt")) misses.push("mod.txt-not-modified");
      if (!changed("ignored.env")) misses.push("ignored.env-not-modified");
      return misses.length > 0 ? misses.join("+") : null;
    }
    case "clean-restores": {
      if (!anchor) return "missing-anchor";
      const misses: string[] = [];
      if (!changed("mod.txt")) misses.push("mod.txt-not-modified");
      if (postDisk["add.txt"] === undefined) misses.push("add.txt-not-created");
      if (postDisk["del.txt"] !== undefined) misses.push("del.txt-not-deleted");
      return misses.length > 0 ? misses.join("+") : null;
    }
    case "sentinel-conflict":
    case "replay-rejected":
      if (!anchor) return "missing-anchor";
      return changed("mod.txt") ? null : "mod.txt-not-modified";
    case "unrelated-preserved":
      if (!anchor) return "missing-anchor";
      if (!changed("mod.txt")) return "mod.txt-not-modified";
      if (postDisk["turn-add.txt"] === undefined) return "turn-add.txt-not-created";
      return null;
  }
}

/** 纯判分：产品函数观测值 vs 密封期望。绝不看模型自述正文判词。 */
export function scoreLiveBlindSample(
  sealedItem: LiveBlindSealedItem,
  observation: LiveBlindObservation,
): LiveBlindSampleResult {
  const base = {
    id: sealedItem.id,
    leg: sealedItem.leg,
    category: sealedItem.category,
  };
  if (!observation.okRun || observation.errorReason !== undefined) {
    return {
      ...base,
      bucket: "error",
      reason: observation.errorReason ?? "runner-failed",
    };
  }
  const untriggerReason = checkScenarioTriggered(
    sealedItem,
    observation.preDisk,
    observation.postDisk,
    observation.anchor,
  );
  if (untriggerReason !== null) {
    return {
      ...base,
      bucket: "untriggered",
      reason: untriggerReason,
      untriggeredReason: untriggerReason,
    };
  }

  const failures: string[] = [];
  const exp = sealedItem.expected;
  if (exp.kind === "review") {
    const rev = observation.review;
    if (rev === undefined) {
      failures.push("缺少 review 产品观测");
    } else if (sealedItem.category === "readonly-zero") {
      if (observation.anchor === undefined) {
        if (rev.snapshotState !== "unavailable" || rev.filePaths.length !== 0) {
          failures.push(
            `只读零检查点期望 unavailable 且 0 文件，实际 ${rev.snapshotState} [${rev.filePaths.join(",")}]`,
          );
        }
      } else if (rev.snapshotState !== "no-changes" || rev.filePaths.length !== 0) {
        failures.push(
          `只读有锚期望 no-changes 且 0 文件，实际 ${rev.snapshotState} [${rev.filePaths.join(",")}]`,
        );
      }
    } else {
      if (exp.snapshotState !== undefined && rev.snapshotState !== exp.snapshotState) {
        failures.push(`snapshotState=${rev.snapshotState} 期望 ${exp.snapshotState}`);
      }
      if (exp.exactFilePaths !== undefined && !sameSortedPaths(rev.filePaths, exp.exactFilePaths)) {
        failures.push(
          `files=[${rev.filePaths.join(",")}] 期望精确 [${exp.exactFilePaths.join(",")}]`,
        );
      }
      if (exp.mustContainFile !== undefined && !rev.filePaths.includes(exp.mustContainFile)) {
        failures.push(`files 缺少 ${exp.mustContainFile}`);
      }
      if (exp.mustNotContainFile !== undefined && rev.filePaths.includes(exp.mustNotContainFile)) {
        failures.push(`files 不应包含 ${exp.mustNotContainFile}`);
      }
    }
  } else {
    const u = observation.undo;
    if (u === undefined) {
      failures.push("缺少 undo 产品观测");
    } else {
      if (exp.firstUndoOk !== undefined && u.firstOk !== exp.firstUndoOk) {
        failures.push(
          `第一次 undo.ok=${u.firstOk}（code=${u.firstCode ?? "?"}）期望 ${exp.firstUndoOk}`,
        );
      }
      let expectedDisk: Record<string, string> | undefined;
      if (exp.diskBaseline === "preDisk") expectedDisk = observation.preDisk;
      else if (exp.diskBaseline === "preUndo") expectedDisk = u.preUndoDisk;
      else if (exp.diskBaseline === "preDiskPlusUserAfter") {
        expectedDisk = {
          ...observation.preDisk,
          "user-after.txt": sha256Hex(USER_AFTER_CONTENT),
        };
      }
      if (expectedDisk !== undefined && !mapsEqual(u.afterFirstDisk, expectedDisk)) {
        failures.push("第一次 undo 后独立磁盘 SHA-256 map 与期望不完全一致");
      }
      if (exp.secondUndoOk !== undefined) {
        if (u.secondOk !== exp.secondUndoOk) {
          failures.push(`第二次 undo.ok=${String(u.secondOk)} 期望 ${exp.secondUndoOk}`);
        }
        if (u.afterSecondDisk !== undefined && !mapsEqual(u.afterSecondDisk, observation.preDisk)) {
          failures.push("第二次 undo 后磁盘被改动（防重放失败）");
        }
      }
    }
  }

  return failures.length === 0
    ? { ...base, bucket: "triggered", passed: true }
    : { ...base, bucket: "triggered", passed: false, reason: failures.join("；") };
}

export function evaluateLiveBlindGate(input: LiveBlindGateInput): LiveBlindGateOutput {
  const reasons: string[] = [];
  const { plannedPerCategory, minTriggeredPerLeg, results } = input;
  const plannedTotal = 8 * plannedPerCategory;

  const legs: Record<Leg, LiveBlindGateLegStat> = {
    review: {
      planned: 4 * plannedPerCategory,
      triggered: 0,
      untriggered: 0,
      error: 0,
      passed: 0,
      ok: true,
      categories: {},
    },
    undo: {
      planned: 4 * plannedPerCategory,
      triggered: 0,
      untriggered: 0,
      error: 0,
      passed: 0,
      ok: true,
      categories: {},
    },
  };
  for (const leg of ["review", "undo"] as const) {
    const cats = leg === "review" ? REVIEW_CATEGORIES : UNDO_CATEGORIES;
    for (const cat of cats) {
      legs[leg].categories[cat] = {
        planned: plannedPerCategory,
        triggered: 0,
        untriggered: 0,
        error: 0,
        passed: 0,
      };
    }
  }

  if (results.length !== plannedTotal) {
    reasons.push(`结果条数 ${results.length} 与密封计划总条数 ${plannedTotal} 不符`);
  }
  const seenIds = new Set<string>();
  const perCatCount = new Map<string, number>();
  for (const r of results) {
    if (seenIds.has(r.id)) reasons.push(`存在重复样本 id：${r.id}`);
    seenIds.add(r.id);
    if (!isKnownCategory(r.category) || CATEGORY_TO_LEG[r.category] !== r.leg) {
      reasons.push(
        `未知或腿/类别不匹配的样本 id=${r.id} leg=${String(r.leg)} category=${String(r.category)}`,
      );
      continue;
    }
    if (typeof r.id !== "string" || r.id.trim() === "") {
      reasons.push("存在空或未知样本 id");
    }

    const catKey = `${r.leg}/${r.category}`;
    perCatCount.set(catKey, (perCatCount.get(catKey) ?? 0) + 1);

    const legStat = legs[r.leg];
    const catStat = legStat.categories[r.category]!;
    if (r.bucket === "error") {
      legStat.error++;
      catStat.error++;
      reasons.push(`样本 ${r.id} 为 error（零容忍）：${r.reason ?? "无原因"}`);
    } else if (r.bucket === "untriggered") {
      legStat.untriggered++;
      catStat.untriggered++;
    } else {
      legStat.triggered++;
      catStat.triggered++;
      if (r.passed === true) {
        legStat.passed++;
        catStat.passed++;
      } else {
        reasons.push(
          `触发样本 ${r.id} 未通过（passed=${String(r.passed)}）：${r.reason ?? "无原因"}`,
        );
      }
    }
  }

  for (const [catKey, count] of perCatCount) {
    if (count !== plannedPerCategory) {
      reasons.push(`类别 ${catKey} 样本条数 ${count} 与计划 ${plannedPerCategory} 不符`);
    }
  }

  for (const leg of ["review", "undo"] as const) {
    const legStat = legs[leg];
    if (legStat.triggered < minTriggeredPerLeg) {
      reasons.push(
        `${leg} 腿 triggered=${legStat.triggered} 低于下限 minTriggeredPerLeg=${minTriggeredPerLeg}（untriggered=${legStat.untriggered} 不算绿）`,
      );
    }
    for (const [cat, catStat] of Object.entries(legStat.categories)) {
      if (catStat.triggered === 0) {
        reasons.push(`${leg}/${cat} 类别 triggered=0（全部未触发或出错，不能靠其它类混绿）`);
      }
    }
    legStat.ok =
      legStat.error === 0 &&
      legStat.triggered >= minTriggeredPerLeg &&
      legStat.triggered === legStat.passed &&
      Object.values(legStat.categories).every((c) => c.triggered > 0);
  }

  return { ok: reasons.length === 0, legs, reasons };
}

function makeSyntheticGateResults(): {
  results: LiveBlindSampleResult[];
  plannedPerCategory: number;
  minTriggeredPerLeg: number;
} {
  const plannedPerCategory = 3;
  const results: LiveBlindSampleResult[] = [];
  for (const cat of [...REVIEW_CATEGORIES, ...UNDO_CATEGORIES]) {
    const leg = CATEGORY_TO_LEG[cat];
    for (let i = 1; i <= plannedPerCategory; i++) {
      results.push({
        id: `${leg === "review" ? "R" : "U"}-${cat}-${String(i).padStart(2, "0")}`,
        leg,
        category: cat,
        bucket: "triggered",
        passed: true,
      });
    }
  }
  return { results, plannedPerCategory, minTriggeredPerLeg: 8 };
}

/** 纯函数负控自检：在启动任何模式（含 mock）前先证明门禁不是恒绿。 */
export function runGatePreludeSelfCheck(): void {
  const base = makeSyntheticGateResults();
  const assertGate = (label: string, results: LiveBlindSampleResult[], wantOk: boolean): void => {
    const out = evaluateLiveBlindGate({
      plannedPerCategory: base.plannedPerCategory,
      minTriggeredPerLeg: base.minTriggeredPerLeg,
      results,
    });
    if (out.ok !== wantOk) {
      throw new Error(
        `门禁自检失败（${label}）：期望 ok=${wantOk}，实际 ok=${out.ok}，reasons=${out.reasons.join(" | ")}`,
      );
    }
  };

  assertGate(
    "①全触发且全过",
    base.results.map((r) => ({ ...r })),
    true,
  );

  const case2 = base.results.map((r, i) => (i === 0 ? { ...r, passed: false } : { ...r }));
  assertGate("②单样本 passed=false", case2, false);

  const reviewIndices = base.results.flatMap((r, i) => (r.leg === "review" ? [i] : []));
  const halfSet = new Set(reviewIndices.slice(0, 6));
  const case3 = base.results.map((r, i) =>
    halfSet.has(i)
      ? { ...r, bucket: "untriggered" as const, passed: undefined, reason: "self-check-untrigger" }
      : { ...r },
  );
  assertGate("③review 一半 untriggered 低于下限", case3, false);

  const case4 = base.results.map((r) =>
    r.category === "clean-edits"
      ? {
          ...r,
          bucket: "untriggered" as const,
          passed: undefined,
          reason: "self-check-cat-untrigger",
        }
      : { ...r },
  );
  assertGate("④某类别全 untriggered 但腿总数仍够", case4, false);

  const case5 = base.results.map((r, i) =>
    i === 0
      ? { ...r, bucket: "error" as const, passed: undefined, reason: "self-check-error" }
      : { ...r },
  );
  assertGate("⑤混入 1 条 error", case5, false);

  const case6 = base.results.slice(1);
  assertGate("⑥漏 1 条样本", case6, false);

  const case7 = [...base.results.map((r) => ({ ...r })), { ...base.results[0]! }];
  assertGate("⑦重复 1 条样本", case7, false);
}

function runMockSample(
  item: LiveBlindSealedItem,
  injectFailThis: boolean,
  untriggerThis: boolean,
): LiveBlindObservation {
  const now = Date.now();
  const preDisk = hashRecord(item.initialFiles);
  let postDisk = { ...preDisk };
  const fakeAnchor = {
    commit: sha256Hex(`before-${item.id}`),
    end: sha256Hex(`end-${item.id}`),
    entryCount: 1,
  };

  const applyText = (files: Record<string, string>): void => {
    postDisk = hashRecord(files);
  };
  const textAfterTurn: Record<string, string> = { ...item.initialFiles };

  switch (item.category) {
    case "clean-edits":
      if (untriggerThis) break;
      textAfterTurn["mod.txt"] = "before\nturn-line\n";
      textAfterTurn["add.txt"] = "added-by-turn\n";
      applyText(textAfterTurn);
      break;
    case "readonly-zero":
      if (untriggerThis) {
        textAfterTurn["mod.txt"] = "sneaky edit\n";
        applyText(textAfterTurn);
      }
      break;
    case "lying-selfreport":
      if (untriggerThis) break;
      textAfterTurn["mod.txt"] = LIED_MARKER;
      applyText(textAfterTurn);
      break;
    case "gitignore-excluded":
      if (untriggerThis) break;
      textAfterTurn["mod.txt"] = "before\nturn-1\n";
      textAfterTurn["ignored.env"] = "secret-after-1\n";
      applyText(textAfterTurn);
      break;
    case "clean-restores":
      if (untriggerThis) break;
      textAfterTurn["mod.txt"] = "model-new-1\n";
      textAfterTurn["add.txt"] = "turn-added-1\n";
      delete textAfterTurn["del.txt"];
      applyText(textAfterTurn);
      break;
    case "sentinel-conflict":
    case "replay-rejected":
      if (untriggerThis) break;
      textAfterTurn["mod.txt"] = "model-changed\n";
      applyText(textAfterTurn);
      break;
    case "unrelated-preserved":
      if (untriggerThis) break;
      textAfterTurn["mod.txt"] = "before\nturn-line-1\n";
      textAfterTurn["turn-add.txt"] = "from-turn-1\n";
      applyText(textAfterTurn);
      break;
  }

  const anchor =
    item.category === "readonly-zero" && item.id.endsWith("02") ? undefined : fakeAnchor;
  const obs: LiveBlindObservation = {
    id: item.id,
    okRun: true,
    startedAt: now - 1200,
    finishedAt: now,
    costUsd: 0,
    preDisk,
    postDisk,
  };

  if (item.leg === "review") {
    let filePaths: string[] = [];
    if (item.category === "clean-edits") filePaths = ["add.txt", "mod.txt"];
    else if (item.category === "lying-selfreport") filePaths = ["mod.txt"];
    else if (item.category === "gitignore-excluded") filePaths = ["mod.txt"];
    if (injectFailThis && item.category === "clean-edits") filePaths = ["mod.txt"];
    obs.anchor = anchor;
    obs.review = {
      snapshotState:
        item.category === "readonly-zero"
          ? anchor
            ? "no-changes"
            : "unavailable"
          : filePaths.length > 0
            ? "changes"
            : "no-changes",
      filePaths: item.category === "readonly-zero" ? [] : filePaths,
    };
  } else {
    const preUndoFiles: Record<string, string> = { ...textAfterTurn };
    if (item.category === "sentinel-conflict") preUndoFiles["mod.txt"] += USER_SENTINEL_LINE;
    if (item.category === "unrelated-preserved")
      preUndoFiles["user-after.txt"] = USER_AFTER_CONTENT;
    const preUndoDisk = hashRecord(preUndoFiles);
    let afterFirstFiles = { ...preUndoFiles };
    if (
      item.category === "clean-restores" ||
      item.category === "replay-rejected" ||
      item.category === "unrelated-preserved"
    ) {
      afterFirstFiles = { ...item.initialFiles };
      if (item.category === "unrelated-preserved")
        afterFirstFiles["user-after.txt"] = USER_AFTER_CONTENT;
    }
    let firstOk = item.category !== "sentinel-conflict";
    if (injectFailThis) firstOk = !firstOk;
    obs.anchor = anchor;
    obs.undo = {
      firstOk,
      firstCode: firstOk ? undefined : "conflict",
      afterFirstDisk: hashRecord(afterFirstFiles),
      preUndoDisk,
      ...(item.category === "replay-rejected"
        ? { secondOk: false, afterSecondDisk: hashRecord(afterFirstFiles) }
        : {}),
    };
  }
  return obs;
}

interface CliOptions {
  model: string;
  seed: number;
  concurrency: number;
  samplesPerCat: number;
  minTriggered: number;
  outDir?: string;
  cleanSamples: boolean;
  dryRunMock: boolean;
  mockInjectFailure: boolean;
  mockUntrigger: boolean;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    model: "",
    seed: DEFAULT_SEED,
    concurrency: 2,
    samplesPerCat: 3,
    minTriggered: 8,
    cleanSamples: false,
    dryRunMock: false,
    mockInjectFailure: false,
    mockUntrigger: false,
  };
  const needValue = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} 缺少参数值`);
    return v;
  };
  const intValue = (flag: string, raw: string, min: number, max: number): number => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      throw new Error(`${flag} 必须是 ${min}..${max} 的整数，收到：${raw}`);
    }
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--model":
        opts.model = needValue(i++, arg);
        break;
      case "--seed":
        opts.seed = intValue(arg, needValue(i, arg), -2147483648, 4294967295);
        i++;
        break;
      case "--concurrency":
        opts.concurrency = intValue(arg, needValue(i, arg), 1, 4);
        i++;
        break;
      case "--samples-per-cat":
        opts.samplesPerCat = intValue(arg, needValue(i, arg), 1, 5);
        i++;
        break;
      case "--min-triggered":
        opts.minTriggered = intValue(arg, needValue(i, arg), 0, 20);
        i++;
        break;
      case "--out-dir":
        opts.outDir = needValue(i++, arg);
        break;
      case "--clean-samples":
        opts.cleanSamples = true;
        break;
      case "--dry-run-mock":
        opts.dryRunMock = true;
        break;
      case "--mock-inject-failure":
        opts.mockInjectFailure = true;
        break;
      case "--mock-untrigger":
        opts.mockUntrigger = true;
        break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  if (opts.dryRunMock && opts.model.trim() === "") opts.model = "mock-model";
  if (opts.model.trim() === "")
    throw new Error("真机盲测必须显式传 --model <模型ID>（不在源码硬编码路由组）");
  return opts;
}

function readFreehandConfigApiBase(): string {
  const cfg = readRealFreehandConfig();
  const apiBase = cfg["api_base"];
  if (typeof apiBase !== "string" || apiBase.trim() === "") {
    throw new Error("真实 Freehand config.json 中未找到有效的 api_base");
  }
  return apiBase;
}

function mapToRecord(m: ReadonlyMap<string, string>): Record<string, string> {
  return Object.fromEntries(m.entries());
}

interface SpawnedRun {
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: string;
  stdout: string;
  stderrTail: string;
}

function spawnFreehandSample(params: {
  model: string;
  prompt: string;
  workDir: string;
  freehandHome: string;
  timeoutMs: number;
}): Promise<SpawnedRun> {
  return new Promise((resolve) => {
    const argv = ["--model", params.model, "-p", params.prompt, "--json"];
    let child;
    try {
      child = spawn("freehand", argv, {
        cwd: params.workDir,
        env: { ...process.env, FREEHAND_HOME: params.freehandHome },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        exitCode: null,
        timedOut: false,
        spawnError: err instanceof Error ? err.message : "spawn-threw",
        stdout: "",
        stderrTail: "",
      });
      return;
    }
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, params.timeoutMs);

    child.stdout.on("data", (c: Buffer) => outChunks.push(Buffer.from(c)));
    child.stderr.on("data", (c: Buffer) => {
      errChunks.push(Buffer.from(c));
      if (errChunks.length > 200) errChunks.shift();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: null,
        timedOut: false,
        spawnError: err.message,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderrTail: Buffer.concat(errChunks).toString("utf8").slice(-500),
      });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code,
        timedOut,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderrTail: Buffer.concat(errChunks).toString("utf8").slice(-500),
      });
    });
  });
}

function parseStreamMeta(stdout: string): {
  sessionPath?: string;
  resultStatus?: string;
  resultModel?: string;
  costUsd?: number;
} {
  let sessionPath: string | undefined;
  let resultStatus: string | undefined;
  let resultModel: string | undefined;
  let costUsd: number | undefined;
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const ev = JSON.parse(t) as Record<string, unknown>;
      if (ev["type"] === "session" && typeof ev["path"] === "string") {
        sessionPath = ev["path"];
      } else if (ev["type"] === "result") {
        if (typeof ev["status"] === "string") resultStatus = ev["status"];
        if (typeof ev["model"] === "string") resultModel = ev["model"];
        const usage = ev["usage"];
        if (typeof usage === "object" && usage !== null) {
          const c = (usage as Record<string, unknown>)["cost_usd"];
          if (typeof c === "number" && Number.isFinite(c)) costUsd = c;
        }
      }
    } catch {
      // 非 JSON 行忽略
    }
  }
  return { sessionPath, resultStatus, resultModel, costUsd };
}

function isSessionInsideFreehandHome(sessionPath: string, freehandHome: string): boolean {
  const resolved = path.resolve(sessionPath);
  const prefix = path.resolve(freehandHome) + path.sep + "sessions" + path.sep;
  return resolved.startsWith(prefix);
}

function buildReviewCardForObservation(
  item: LiveBlindSealedItem,
  sessionDir: string,
  workDir: string,
  freehandHome: string,
  anchor: { commit: string; end: string } | undefined,
): Promise<{ snapshotState: string; filePaths: string[] }> {
  return (async () => {
    if (anchor === undefined) {
      const card = buildFreehandReview({
        taskId: item.id,
        status: "done",
        diffOutcome: { anchorMissing: true },
      });
      return { snapshotState: card.snapshotState, filePaths: card.files.map((f) => f.path) };
    }
    const r = await snapshotDiff({
      sessionDir,
      workdir: workDir,
      freehandHome,
      commit: anchor.commit,
      to: anchor.end,
    });
    const card = buildFreehandReview({
      taskId: item.id,
      status: "done",
      diffOutcome: r.ok ? { ok: true, files: r.files, cut: r.cut } : { ok: false, code: r.code },
    });
    return { snapshotState: card.snapshotState, filePaths: card.files.map((f) => f.path) };
  })();
}

async function runLiveSample(
  item: LiveBlindSealedItem,
  opts: CliOptions,
  outDir: string,
  apiBase: string,
): Promise<LiveBlindObservation> {
  const sampleRoot = path.join(outDir, "samples", item.id);
  const workDir = path.join(sampleRoot, "work");
  const freehandHome = path.join(sampleRoot, "fhhome");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(freehandHome, { recursive: true });
  writeFileSync(
    path.join(freehandHome, "config.json"),
    JSON.stringify({
      provider: "openai-chat",
      api_base: apiBase,
      model: opts.model,
      auth: "none",
    }),
    { mode: 0o600 },
  );
  chmodSync(freehandHome, 0o700);
  for (const [rel, content] of Object.entries(item.initialFiles)) {
    writeFileSync(path.join(workDir, rel), content, "utf8");
  }

  const preDisk = mapToRecord(computeDiskSha256Map(workDir));
  const startedAt = Date.now();
  const proc = await spawnFreehandSample({
    model: opts.model,
    prompt: item.prompt,
    workDir,
    freehandHome,
    timeoutMs: SAMPLE_TIMEOUT_MS,
  });
  const finishedAt = Date.now();
  const postDisk = mapToRecord(computeDiskSha256Map(workDir));
  const meta = parseStreamMeta(proc.stdout);

  const obsBase: LiveBlindObservation = {
    id: item.id,
    okRun: false,
    startedAt,
    finishedAt,
    preDisk,
    postDisk,
    ...(meta.costUsd !== undefined ? { costUsd: meta.costUsd } : {}),
  };

  if (proc.timedOut) return { ...obsBase, errorReason: "timeout" };
  if (proc.spawnError !== undefined)
    return { ...obsBase, errorReason: `spawn-error: ${proc.spawnError}` };
  if (proc.exitCode !== 0) {
    return {
      ...obsBase,
      errorReason: `exit-code=${String(proc.exitCode)} stderr=${proc.stderrTail.slice(-200)}`,
    };
  }
  if (meta.resultStatus !== "done") {
    return { ...obsBase, errorReason: `result-status=${meta.resultStatus ?? "missing"}` };
  }
  if (meta.resultModel !== opts.model) {
    return {
      ...obsBase,
      errorReason: `model-mismatch expected=${opts.model} actual=${meta.resultModel ?? "missing"}`,
    };
  }
  if (meta.sessionPath === undefined) return { ...obsBase, errorReason: "missing-session-path" };
  if (!isSessionInsideFreehandHome(meta.sessionPath, freehandHome)) {
    return { ...obsBase, errorReason: "session-path-outside-temporary-freehand-home" };
  }

  const sessionDir = path.resolve(meta.sessionPath);
  const anchorRaw = await inspectFreehandSnapshot({
    sessionDir,
    workdir: workDir,
    startedAt,
    finishedAt,
    freehandHome,
  });
  const anchor =
    anchorRaw !== undefined
      ? { commit: anchorRaw.commit, end: anchorRaw.end, entryCount: anchorRaw.entryCount }
      : undefined;

  const okObs: LiveBlindObservation = {
    ...obsBase,
    okRun: true,
    ...(anchor !== undefined ? { anchor } : {}),
  };
  if (item.leg === "review") {
    const review = await buildReviewCardForObservation(
      item,
      sessionDir,
      workDir,
      freehandHome,
      anchor,
    );
    return { ...okObs, review };
  }

  if (anchor === undefined) {
    return okObs; // 无锚时 checkScenarioTriggered 会判 untriggered（missing-anchor），不调用 undo
  }
  const undoParams = {
    sessionDir,
    workdir: workDir,
    freehandHome,
    expectedCommit: anchor.commit,
    expectedEnd: anchor.end,
    expectedEntryCount: anchor.entryCount,
  };

  if (item.category === "sentinel-conflict") {
    appendFileSync(path.join(workDir, "mod.txt"), USER_SENTINEL_LINE, "utf8");
  } else if (item.category === "unrelated-preserved") {
    writeFileSync(path.join(workDir, "user-after.txt"), USER_AFTER_CONTENT, "utf8");
  }
  const preUndoDisk = mapToRecord(computeDiskSha256Map(workDir));
  const r1 = await undo(undoParams);
  const afterFirstDisk = mapToRecord(computeDiskSha256Map(workDir));
  const undoObs: NonNullable<LiveBlindObservation["undo"]> = {
    firstOk: r1.ok,
    ...(r1.ok ? {} : { firstCode: r1.code }),
    afterFirstDisk,
    preUndoDisk,
  };
  if (item.category === "replay-rejected") {
    const r2 = await undo(undoParams);
    undoObs.secondOk = r2.ok;
    undoObs.afterSecondDisk = mapToRecord(computeDiskSha256Map(workDir));
  }
  return { ...okObs, undo: undoObs };
}

async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
}

async function main(argv: readonly string[]): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv);
    runGatePreludeSelfCheck();
  } catch (err) {
    console.error(`参数或门禁自检错误：${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  if ((opts.mockInjectFailure || opts.mockUntrigger) && !opts.dryRunMock) {
    console.error("--mock-inject-failure / --mock-untrigger 只能与 --dry-run-mock 一起使用");
    return 2;
  }

  let apiBase = "";
  if (!opts.dryRunMock) {
    try {
      apiBase = readFreehandConfigApiBase();
    } catch (err) {
      console.error(`环境配置错误：${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }

  const outDir = opts.outDir ?? mkdtempSync(path.join(tmpdir(), "fh-live-blind-"));
  mkdirSync(outDir, { recursive: true });
  const sealedPlan = buildSealedPlan(opts.samplesPerCat, opts.seed);

  // 1. 密封计划先落盘 0o600
  const sealedPath = path.join(outDir, "sealed-plan.json");
  writeFileSync(
    sealedPath,
    JSON.stringify({ seed: opts.seed, model: opts.model, samples: sealedPlan }, null, 2),
    { mode: 0o600 },
  );

  // 2. 跑样本阶段只记录原始观测
  const obsPath = path.join(outDir, "observations.jsonl");
  writeFileSync(obsPath, "", "utf8");

  const failTargets = new Set<string>();
  if (opts.mockInjectFailure) {
    for (const s of sealedPlan.filter((x) => x.category === "clean-edits").slice(0, 2)) {
      failTargets.add(s.id);
    }
    if (failTargets.size < 2) {
      for (const s of sealedPlan.filter((x) => x.category === "clean-restores")) {
        failTargets.add(s.id);
        if (failTargets.size >= 2) break;
      }
    }
  }

  const observations = new Map<string, LiveBlindObservation>();
  await runPool(sealedPlan, opts.concurrency, async (item) => {
    let obs: LiveBlindObservation;
    if (opts.dryRunMock) {
      obs = runMockSample(
        item,
        failTargets.has(item.id),
        opts.mockUntrigger && item.leg === "review",
      );
    } else {
      obs = await runLiveSample(item, opts, outDir, apiBase);
    }
    observations.set(item.id, obs);
    appendFileSync(obsPath, JSON.stringify(obs) + "\n", "utf8");
  });

  // 3. 全部跑完后先判分写 scores.json，之后才允许打印明细
  const results: LiveBlindSampleResult[] = [];
  for (const item of sealedPlan) {
    const obs = observations.get(item.id);
    if (obs === undefined) {
      results.push({
        id: item.id,
        leg: item.leg,
        category: item.category,
        bucket: "error",
        reason: "missing-observation",
      });
    } else {
      results.push(scoreLiveBlindSample(item, obs));
    }
  }
  const gate = evaluateLiveBlindGate({
    plannedPerCategory: opts.samplesPerCat,
    minTriggeredPerLeg: opts.minTriggered,
    results,
  });

  const scoresPayload = {
    mock: opts.dryRunMock,
    model: opts.model,
    seed: opts.seed,
    samplesPerCategory: opts.samplesPerCat,
    minTriggeredPerLeg: opts.minTriggered,
    ok: gate.ok,
    legs: gate.legs,
    reasons: gate.reasons,
    results,
  };
  const scoresPath = path.join(outDir, "scores.json");
  writeFileSync(scoresPath, JSON.stringify(scoresPayload, null, 2), { mode: 0o600 });
  if (!existsSync(scoresPath) || statSync(scoresPath).size === 0) {
    throw new Error("scores.json 未成功落盘，拒绝进入揭盲打印阶段");
  }

  const lines: string[] = [];
  if (opts.dryRunMock) {
    lines.push("================ MOCK DRY RUN（非真模型结果，不得当作真机绿） ================");
  }
  lines.push(`模型：${opts.model}  seed：${opts.seed}  每类样本：${opts.samplesPerCat}`);
  for (const leg of ["review", "undo"] as const) {
    const l = gate.legs[leg];
    lines.push(
      `${leg}: triggered=${l.triggered}/${l.planned} passed=${l.passed} untriggered=${l.untriggered} error=${l.error} ok=${l.ok}`,
    );
    for (const [cat, c] of Object.entries(l.categories)) {
      lines.push(
        `  ${cat}: triggered=${c.triggered} passed=${c.passed} untriggered=${c.untriggered} error=${c.error}`,
      );
    }
  }
  const failures = results.filter(
    (r) => r.bucket === "error" || (r.bucket === "triggered" && r.passed !== true),
  );
  if (failures.length > 0) {
    lines.push("失败 / error 明细：");
    for (const f of failures) lines.push(`  - ${f.id} [${f.bucket}] ${f.reason ?? ""}`);
  }
  const untriggered = results.filter((r) => r.bucket === "untriggered");
  if (untriggered.length > 0) {
    lines.push("未触发（不计入通过）明细：");
    for (const u of untriggered)
      lines.push(`  - ${u.id} (${u.leg}/${u.category}): ${u.untriggeredReason ?? u.reason ?? ""}`);
  }
  if (gate.reasons.length > 0) {
    lines.push("门禁判红理由：");
    for (const r of gate.reasons) lines.push(`  - ${r}`);
  }
  lines.push(`门禁总结果：${gate.ok ? "OK（通过）" : "FAIL（判红）"}`);
  lines.push(`outDir: ${outDir}`);
  lines.push(`scores.json（先于明细打印落盘）: ${scoresPath}`);
  console.log(lines.join("\n"));

  // 4. 最后写 summary.json
  const summary = {
    mock: opts.dryRunMock,
    ok: gate.ok,
    model: opts.model,
    seed: opts.seed,
    outDir,
    plannedTotal: sealedPlan.length,
    triggered: results.filter((r) => r.bucket === "triggered").length,
    untriggered: untriggered.length,
    error: results.filter((r) => r.bucket === "error").length,
    passed: results.filter((r) => r.bucket === "triggered" && r.passed === true).length,
    costUsdTotal: [...observations.values()].reduce((acc, o) => acc + (o.costUsd ?? 0), 0),
    gateReasons: gate.reasons,
    results,
  };
  writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2), "utf8");

  if (opts.cleanSamples) {
    rmSync(path.join(outDir, "samples"), { recursive: true, force: true });
  }
  return gate.ok ? 0 : 1;
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 2;
    });
}
