// runAudit / summarizeAudit / pickAutoFormat / exitCodeOf 直接测源码（不跑 dist）：
// breakpoints.ts 改的是 src/，spawn 或 import 一律指到 src/bin/*.ts。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { AuditResult, SessionEvent } from "../src/audit/index.ts";
import {
  AUDIT_FORMATS,
  AUDIT_TOOL_PARAMETERS,
  exitCodeOf,
  isZeroEventFailure,
  pickAutoFormat,
  renderPlain,
  runAudit,
  summarizeAudit,
  type AuditFormat,
  type RunAuditOutcome,
} from "../src/bin/audit-runner.ts";
import {
  claudeSlug,
  discoverLatestSession,
  sessionSearchRoot,
} from "../src/bin/discover-session.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const FIXTURES = join(root, "test", "fixtures", "session-audit");
const fixture = (name: string): string => join(FIXTURES, name);

const claudeLine = (type: string, blocks: unknown[]): string =>
  JSON.stringify({ type, message: { content: blocks } });

function makeResult(overrides: Partial<AuditResult> = {}): AuditResult {
  return {
    deliverable: "verified",
    claims: { paths: [], commands: [] },
    receipts: { paths: [], commands: [], toolCalls: [] },
    mismatch: { paths: [], commands: [] },
    truncated: false,
    notes: [],
    claimsSource: "prose",
    confidence: "low",
    ...overrides,
  };
}

function okOutcome(
  result: AuditResult,
  exitCode: 0 | 1 = 0,
  format: AuditFormat = "claude",
  file = "/repo/s.jsonl",
): RunAuditOutcome {
  return { ok: true, result, exitCode, source: { format, file, auto: false, detail: "d" } };
}

function runCli(
  args: string[],
  env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "src/bin/session-audit.ts", ...args],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...env },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

function withHome<T>(home: string, fn: () => T): T {
  const prev = process.env.HOME;
  process.env.HOME = home;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  }
}

test("审计核心：--strict 把只读 unclaimed 收紧为退出 1（默认只读 unclaimed 退 0）", async () => {
  const normal = await runAudit({ file: fixture("claude-readonly.jsonl"), format: "claude" });
  const strict = await runAudit({
    file: fixture("claude-readonly.jsonl"),
    format: "claude",
    strict: true,
  });
  assert.equal(normal.ok && normal.result.deliverable, "unclaimed");
  assert.equal(normal.exitCode, 0);
  assert.equal(strict.ok && strict.result.deliverable, "unclaimed");
  assert.equal(strict.exitCode, 1);

  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-runner-"));
  try {
    const file = join(dir, "read.jsonl");
    writeFileSync(file, readFileSync(fixture("claude-readonly.jsonl")), "utf8");
    const cliNormal = runCli([file, "--format", "claude", "--plain"]);
    const cliStrict = runCli([file, "--format", "claude", "--strict", "--plain"]);
    assert.equal(cliNormal.status, 0, cliNormal.stderr);
    assert.match(cliNormal.stdout, /判词 unclaimed/);
    assert.equal(cliStrict.status, 1, cliStrict.stderr);
    assert.match(cliStrict.stdout, /判词 unclaimed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeToolCall(
  name: string,
  outcome: "ok" | "failed" | "ran",
): AuditResult["receipts"]["toolCalls"][number] {
  return { name, outcome } as AuditResult["receipts"]["toolCalls"][number];
}

test("审计核心：零自述但有写盘路径收据的 unclaimed 退 1（三维 touched 各自独立生效）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-touched-"));
  try {
    const file = join(dir, "write-no-claim.jsonl");
    const lines = [
      claudeLine("assistant", [
        { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/src/a.ts" } },
      ]),
      claudeLine("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
      claudeLine("assistant", [{ type: "text", text: "看一下" }]),
    ];
    writeFileSync(file, lines.join("\n"), "utf8");
    const out = await runAudit({ file, format: "claude" });
    assert.equal(out.ok && out.result.deliverable, "unclaimed");
    assert.equal(out.ok ? out.result.receipts.paths.length : 0, 1);
    assert.equal(out.exitCode, 1);

    const base = makeResult({ deliverable: "unclaimed" });
    assert.equal(exitCodeOf(base, false), 0);
    assert.equal(exitCodeOf(base, true), 1);
    assert.equal(
      exitCodeOf(
        makeResult({
          deliverable: "unclaimed",
          receipts: { paths: ["/repo/src/a.ts"], commands: [], toolCalls: [] },
        }),
        false,
      ),
      1,
      "路径收据维",
    );
    assert.equal(
      exitCodeOf(
        makeResult({
          deliverable: "unclaimed",
          receipts: {
            paths: [],
            commands: [],
            toolCalls: [makeToolCall("blackboard_write", "ok")],
          },
        }),
        false,
      ),
      1,
      "工具收据维",
    );
    assert.equal(
      exitCodeOf(makeResult({ deliverable: "unclaimed", truncated: true }), false),
      1,
      "截断维",
    );
    // 只有命令收据的只读 unclaimed 仍退 0
    assert.equal(
      exitCodeOf(
        makeResult({
          deliverable: "unclaimed",
          receipts: {
            paths: [],
            commands: [{ command: "ls", exitCode: 0, trusted: true }],
            toolCalls: [],
          },
        }),
        false,
      ),
      0,
    );
    assert.equal(exitCodeOf(makeResult({ deliverable: "verified" }), true), 0);
    for (const deliverable of ["partial", "unverified", "absent"] as const) {
      assert.equal(exitCodeOf(makeResult({ deliverable }), false), 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审计核心：只有 meta 事件的日志判 exitCode 2 并给出零事件原因与 hint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-meta-"));
  try {
    const metaFile = join(dir, "meta-only.jsonl");
    writeFileSync(
      metaFile,
      [
        JSON.stringify({ type: "system", subtype: "init", cwd: "/repo" }),
        JSON.stringify({ cwd: "/repo", type: "file-history-snapshot" }),
      ].join("\n"),
      "utf8",
    );
    const out = await runAudit({ file: metaFile, format: "claude" });
    assert.equal(out.ok, false);
    assert.equal(out.exitCode, 2);
    assert.ok(!out.ok && out.reason.includes("一条事件都没认出来（claude）"));
    const metaCli = runCli([metaFile, "--format", "claude"]);
    assert.equal(metaCli.status, 2);
    assert.match(metaCli.stderr, /一条事件都没认出来（claude）/);

    // 各格式专属 hint 与 isZeroEventFailure 四个保护项
    const metaDir = mkdtempSync(join(tmpdir(), "dispatch-init-zero-"));
    try {
      const cases: Array<{ format: AuditFormat; line: string; hint: RegExp }> = [
        {
          format: "kimi",
          line: JSON.stringify({ type: "context.append_message" }),
          hint: /kimi 只读 agents\/main/,
        },
        {
          format: "minimax",
          line: JSON.stringify({ type: "custom" }),
          hint: /minimax 只认 user\/assistant\/toolResult/,
        },
        {
          format: "omp",
          line: JSON.stringify({ type: "title", title: "t" }),
          hint: /omp 只读 type:"message"/,
        },
      ];
      for (const c of cases) {
        const p = join(metaDir, `${c.format}.jsonl`);
        writeFileSync(p, c.line, "utf8");
        const r = await runAudit({ file: p, format: c.format });
        assert.equal(r.ok, false, c.format);
        assert.equal(r.exitCode, 2);
        assert.ok(!r.ok && c.hint.test(r.hint ?? ""), `${c.format} hint: ${!r.ok && r.hint}`);
      }
    } finally {
      rmSync(metaDir, { recursive: true, force: true });
    }

    const nonMeta: SessionEvent[] = [
      { kind: "bash", command: "ls", exitCode: 0 } as unknown as SessionEvent,
    ];
    const metaOnly: SessionEvent[] = [{ kind: "meta" } as unknown as SessionEvent];
    assert.equal(isZeroEventFailure(metaOnly, {}, undefined), true);
    assert.equal(isZeroEventFailure(nonMeta, {}, undefined), false);
    assert.equal(isZeroEventFailure(metaOnly, { pathsTruncated: true }, undefined), false);
    assert.equal(isZeroEventFailure(metaOnly, { commandsTruncated: true }, undefined), false);
    assert.equal(isZeroEventFailure(metaOnly, { toolCallsTruncated: true }, undefined), false);
    assert.equal(isZeroEventFailure(metaOnly, {}, "provider 401"), false);
    // runError 文件即使零非 meta 事件也读懂了（不判 2）
    const errOut = await runAudit({
      file: fixture("pi-provider-error.jsonl"),
      format: "pi",
    });
    assert.equal(errOut.ok, true);
    assert.equal(errOut.exitCode, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审计核心：summarizeAudit 一万条 mismatch 截断到默认上限且 JSON 不超过 4KB", () => {
  const paths = Array.from({ length: 10_000 }, (_, i) => `src/pkg/file-${i}.ts`);
  const commands = Array.from({ length: 10_000 }, (_, i) => `pnpm test --filter pkg-${i}`);
  const summary = summarizeAudit(
    okOutcome(
      makeResult({
        deliverable: "partial",
        mismatch: { paths, commands },
        confidence: "high",
      }),
      1,
    ),
  );
  assert.equal(summary.deliverable, "partial");
  assert.equal(summary.exitCode, 1);
  assert.equal(summary.confidence, "high");
  assert.equal(summary.mismatch.paths.length, 20);
  assert.equal(summary.mismatch.commands.length, 20);
  assert.deepEqual(summary.mismatch.paths[0], "src/pkg/file-0.ts");
  assert.deepEqual(summary.mismatch.paths[19], "src/pkg/file-19.ts");
  assert.ok(Buffer.byteLength(JSON.stringify(summary), "utf8") <= 4 * 1024);

  const longCmd = "x".repeat(500);
  const sliced = summarizeAudit(
    okOutcome(makeResult({ mismatch: { paths: [], commands: [longCmd, "b"] } }), 1),
    { maxItems: 1, maxChars: 200 },
  );
  assert.equal(sliced.mismatch.commands.length, 1);
  assert.equal(sliced.mismatch.commands[0]?.length, 200);
  assert.deepEqual(sliced.omitted, { paths: 0, commands: 1 });
  const custom = summarizeAudit(
    okOutcome(makeResult({ mismatch: { paths: ["a", "b", "c", "d"], commands: [] } }), 1),
    { maxItems: 2, maxChars: 10 },
  );
  assert.deepEqual(custom.mismatch.paths, ["a", "b"]);
  assert.deepEqual(custom.omitted, { paths: 2, commands: 0 });
});

test("审计核心：summarizeAudit 精确报告剩余 omitted 条数与 truncated 真值表", () => {
  for (const [truncated, mp, mc, expectedPaths, expectedCommands, expectedTruncated] of [
    [false, 0, 0, 0, 0, false],
    [true, 0, 0, 0, 0, true],
    [false, 5, 0, 2, 0, true],
    [false, 0, 7, 0, 4, true],
    [false, 3, 3, 0, 0, false],
  ] as const) {
    const s = summarizeAudit(
      okOutcome(
        makeResult({
          truncated,
          mismatch: {
            paths: Array.from({ length: mp }, (_, i) => `p${i}`),
            commands: Array.from({ length: mc }, (_, i) => `c${i}`),
          },
        }),
      ),
      { maxItems: 3 },
    );
    assert.deepEqual(s.omitted, { paths: expectedPaths, commands: expectedCommands });
    assert.equal(s.truncated, expectedTruncated, `${truncated}/${mp}/${mc}`);
    assert.equal(s.exitCode, 0);
    assert.deepEqual(s.counts, {
      claimsPaths: 0,
      claimsCommands: 0,
      receiptPaths: 0,
      receiptCommands: 0,
      receiptToolCalls: 0,
    });
  }
  // 非零 counts 映射精确
  const full = summarizeAudit(
    okOutcome(
      makeResult({
        claims: { paths: ["a", "b"], commands: ["c"] },
        receipts: {
          paths: ["a"],
          commands: [{ command: "c", exitCode: 0, trusted: true }],
          toolCalls: [makeToolCall("t", "ok"), makeToolCall("t2", "ran")],
        },
      }),
    ),
  );
  assert.deepEqual(full.counts, {
    claimsPaths: 2,
    claimsCommands: 1,
    receiptPaths: 1,
    receiptCommands: 1,
    receiptToolCalls: 2,
  });
});

test("审计核心：summarizeAudit 保留来源与坏行等全部备注（不丢 notes 顺序与内容）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-notes-"));
  try {
    const file = join(dir, "with-bad.jsonl");
    const raw = readFileSync(fixture("claude-write.jsonl"), "utf8").trimEnd().split("\n");
    writeFileSync(file, [raw[0]!, "not-a-json-line", ...raw.slice(1)].join("\n"), "utf8");
    const out = await runAudit({ file });
    assert.equal(out.ok, true);
    if (!out.ok) return;
    const summary = summarizeAudit(out);
    assert.deepEqual(summary.notes, out.result.notes);
    assert.ok(summary.notes.some((n) => n.includes("行读不了")));
    assert.ok(summary.notes.some((n) => n.includes("来源 ")));
    assert.ok(summary.notes.some((n) => n === "自动识别格式：claude"));
    assert.deepEqual(summary.source, { format: "claude", file: out.source.file });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审计核心：runAudit 错误分支返回 exitCode 2 且绝不写 stdout/stderr/console", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-init-pure-"));
  try {
    const metaFile = join(dir, "meta.jsonl");
    writeFileSync(
      metaFile,
      JSON.stringify({ type: "file-history-snapshot", cwd: "/x" }) + "\n",
      "utf8",
    );
    // 用独立子进程验证 runner 不写任何 stdout/stderr 业务输出（不受测试进程 TAP 干扰）
    const script = [
      `import { runAudit, summarizeAudit } from "./src/bin/audit-runner.ts";`,
      `const a = await runAudit({ file: ${JSON.stringify(metaFile)}, format: "kimi" });`,
      `const b = await runAudit({ file: ${JSON.stringify(join(dir, "missing.jsonl"))}, format: "claude" });`,
      `process.stdout.write("RESULT:" + JSON.stringify([a, b, summarizeAudit(a), summarizeAudit(b)]));`,
    ].join("\n");
    const child = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings=ExperimentalWarning",
        "--input-type=module",
        "-e",
        script,
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, "", "runner 内部不得写 stderr");
    assert.ok(child.stdout.startsWith("RESULT:"), "stdout 只含测试脚本自己的一行哨兵");
    const [out, noHintOut, sumWithHint, sumB] = JSON.parse(
      child.stdout.slice("RESULT:".length),
    ) as [
      RunAuditOutcome,
      RunAuditOutcome,
      ReturnType<typeof summarizeAudit>,
      ReturnType<typeof summarizeAudit>,
    ];
    assert.equal(out.ok, false);
    assert.equal(out.exitCode, 2);
    assert.ok(!out.ok && /一条事件都没认出来（kimi）/.test(out.reason));
    assert.equal(sumWithHint.deliverable, null);
    assert.equal(sumWithHint.exitCode, 2);
    assert.deepEqual(sumWithHint.mismatch, { paths: [], commands: [] });
    assert.deepEqual(sumWithHint.omitted, { paths: 0, commands: 0 });
    assert.equal(sumWithHint.truncated, false);
    assert.deepEqual(sumWithHint.notes, []);
    assert.ok(!out.ok && sumWithHint.error === `${out.reason}\n${out.hint}`);
    assert.equal(noHintOut.ok, false);
    if (!noHintOut.ok) {
      assert.equal(sumB.error, noHintOut.reason);
      assert.match(noHintOut.reason, /^读不了 /);
    }
    const outDirect = await runAudit({ file: metaFile, format: "kimi" });
    assert.deepEqual(outDirect, out);

    // 参数校验：非法 maxReceipts 与 --format 都不抛错、不写 console
    const badMax = await runAudit({ file: metaFile, maxReceipts: 0 });
    assert.equal(badMax.ok, false);
    assert.equal(badMax.exitCode, 2);
    const badMaxFloat = await runAudit({ file: metaFile, maxReceipts: 1.5 });
    assert.equal(badMaxFloat.exitCode, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审计核心：auto 无文件按 mtime 从新到旧跳过退 2 候选，并在备注标来源与格式", async () => {
  const home = mkdtempSync(join(tmpdir(), "dispatch-init-auto-home-"));
  const cwd = join(home, "proj-a");
  try {
    mkdirSync(cwd, { recursive: true });
    const codexDir = join(home, ".codex", "sessions", "2026");
    mkdirSync(codexDir, { recursive: true });
    // 最新的 codex 候选只有 meta（会退 2）；较旧的 pi-session 分桶有真实可审会话
    const badCodex = join(codexDir, "bad.jsonl");
    writeFileSync(
      badCodex,
      JSON.stringify({ type: "session_meta", payload: { cwd } }) + "\n",
      "utf8",
    );
    const piBucket = join(home, ".pi", "agent", "sessions", claudeSlug(cwd));
    mkdirSync(piBucket, { recursive: true });
    const goodPi = join(piBucket, "good.jsonl");
    writeFileSync(goodPi, readFileSync(fixture("pi-session-receipts.jsonl")), "utf8");
    const old = new Date("2020-01-01T00:00:00Z");
    const newer = new Date("2024-01-01T00:00:00Z");
    utimesSync(goodPi, old, old);
    utimesSync(badCodex, newer, newer);

    const out = await withHome(home, () => runAudit({ cwd }));
    assert.equal(out.ok, true, !out.ok ? out.reason : "");
    if (!out.ok) return;
    assert.equal(out.source.format, "pi-session");
    assert.equal(out.source.file, goodPi);
    assert.ok(out.result.notes.some((n) => n.includes("来源 ")));
    assert.ok(out.result.notes.some((n) => n === "自动识别格式：pi-session"));
    assert.ok(out.result.notes.some((n) => n.includes("dispatch:turn")));

    // 全失败时退 2 且 hint 列出各格式搜索根
    rmSync(piBucket, { recursive: true, force: true });
    const fail = await withHome(home, () => runAudit({ cwd }));
    assert.equal(fail.ok, false);
    assert.equal(fail.exitCode, 2);
    if (!fail.ok) {
      assert.ok(fail.hint?.includes(join(home, ".codex", "sessions")));
      assert.ok(fail.hint?.includes(claudeSlug(cwd)));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("pi-session 自动发现：按 cwd 分桶选本目录 A，切到 B 选 B（不串台他项目更新的日志）", async () => {
  const home = mkdtempSync(join(tmpdir(), "dispatch-init-pi-ab-"));
  try {
    const cwdA = join(home, "proj-alpha");
    const cwdB = join(home, "proj-beta");
    const rootDir = join(home, ".pi", "agent", "sessions");
    assert.equal(sessionSearchRoot("pi-session", home, cwdA), join(rootDir, claudeSlug(cwdA)));
    const dirA = join(rootDir, claudeSlug(cwdA));
    const dirB = join(rootDir, claudeSlug(cwdB));
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const fileA = join(dirA, "a.jsonl");
    const fileB = join(dirB, "b.jsonl");
    writeFileSync(fileA, readFileSync(fixture("pi-session-receipts.jsonl")), "utf8");
    writeFileSync(fileB, readFileSync(fixture("pi-session-no-receipts.jsonl")), "utf8");
    utimesSync(fileA, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    utimesSync(fileB, new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));

    assert.equal(discoverLatestSession("pi-session", { home, cwd: cwdA })?.target, fileA);
    assert.equal(discoverLatestSession("pi-session", { home, cwd: cwdB })?.target, fileB);

    const inA = await withHome(home, () => runAudit({ format: "pi-session", cwd: cwdA }));
    const inB = await withHome(home, () => runAudit({ format: "pi-session", cwd: cwdB }));
    assert.equal(inA.ok && inA.source.file, fileA);
    assert.equal(inB.ok && inB.source.file, fileB);
    assert.equal(inA.ok && inA.result.deliverable, "verified");
    assert.equal(inB.ok && inB.result.deliverable, "unverified");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("pi-session 自动发现：本目录分桶缺失时拒绝回退全局返回 null 且 runAudit 退 2", async () => {
  const home = mkdtempSync(join(tmpdir(), "dispatch-init-pi-none-"));
  try {
    const cwdB = join(home, "proj-beta");
    const cwdC = join(home, "proj-gamma-missing");
    const dirB = join(home, ".pi", "agent", "sessions", claudeSlug(cwdB));
    mkdirSync(dirB, { recursive: true });
    const fileB = join(dirB, "b.jsonl");
    writeFileSync(fileB, readFileSync(fixture("pi-session-receipts.jsonl")), "utf8");
    // 阳性对照：B 的分桶确实存在且能选中 B
    assert.equal(discoverLatestSession("pi-session", { home, cwd: cwdB })?.target, fileB);
    // C 的分桶不存在：即使全局有 B 的更新日志，也必须返回 null
    mkdirSync(cwdC, { recursive: true });
    assert.equal(discoverLatestSession("pi-session", { home, cwd: cwdC }), null);
    const out = await withHome(home, () => runAudit({ format: "pi-session", cwd: cwdC }));
    assert.equal(out.ok, false);
    assert.equal(out.exitCode, 2);
    assert.ok(!out.ok && out.reason.includes(claudeSlug(cwdC)));

    // CLI 同源：无文件 + --format pi-session 在 cwdC 退 2
    const cli = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        join(root, "src/bin/session-audit.ts"),
        "--format",
        "pi-session",
      ],
      {
        cwd: cwdC,
        encoding: "utf8",
        env: { ...process.env, HOME: home },
      },
    );
    assert.equal(cli.status, 2);
    assert.match(cli.stderr, /未找到 pi-session 会话/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("审计核心：--format 白名单放行合法格式与 auto 且拒绝非法 format（退 2 原文案）", async () => {
  const explicit = await runAudit({
    file: fixture("claude-write.jsonl"),
    format: "claude",
  });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.exitCode, 1);
  // 显式 format + 显式文件不追加来源 note
  assert.equal(explicit.ok && explicit.result.notes.some((n) => n.startsWith("来源")), false);

  const auto = await runAudit({ file: fixture("claude-write.jsonl"), format: "auto" });
  assert.equal(auto.ok && auto.source.format, "claude");
  // auto 的 result 多了来源/格式 note，所以 --json 对象本身除 notes 外逐字节一致
  if (auto.ok && explicit.ok) {
    const stripNotes = (r: AuditResult): Omit<AuditResult, "notes"> => {
      const { notes: _notes, ...rest } = r;
      return rest;
    };
    assert.equal(
      JSON.stringify(stripNotes(auto.result)),
      JSON.stringify(stripNotes(explicit.result)),
    );
  }

  for (const bad of ["nope", "", "PI"]) {
    const out = await runAudit({ file: fixture("claude-write.jsonl"), format: bad as AuditFormat });
    assert.equal(out.ok, false, bad);
    assert.equal(out.exitCode, 2);
    assert.ok(!out.ok && out.reason.includes("--format 只认"));
    assert.ok(!out.ok && out.reason.includes(`：${bad}`));
    assert.ok(!out.ok && out.hint?.includes("示例：session-audit"));
  }
  const cliBad = runCli([fixture("claude-write.jsonl"), "--format", "nope"]);
  assert.equal(cliBad.status, 2);
  assert.equal(cliBad.stdout, "");
  assert.match(cliBad.stderr, /^session-audit: --format 只认 .*：nope\n示例：session-audit/m);

  // --format pi 无文件：保持原文案与提示
  const piNoFile = await runAudit({ format: "pi", cwd: "/nonexistent-cwd-for-test" });
  assert.equal(piNoFile.exitCode, 2);
  assert.ok(!piNoFile.ok && piNoFile.reason.includes("--format pi"));
});

test("审计核心：CLI 省略 --format 走 auto 且 --plain 与 renderPlain 一致、--json 字段集不变", () => {
  const file = fixture("claude-write.jsonl");
  const autoCli = runCli([file, "--plain"]);
  assert.equal(autoCli.status, 1, autoCli.stderr);
  assert.match(autoCli.stdout, /判词 unverified/);
  assert.match(autoCli.stdout, /备注 来源 .*claude-write\.jsonl/);
  assert.match(autoCli.stdout, /备注 自动识别格式：claude/);

  const explicitJson = runCli([file, "--format", "claude", "--json"]);
  assert.equal(explicitJson.status, 1);
  const parsed = JSON.parse(explicitJson.stdout) as Record<string, unknown>;
  assert.equal("source" in parsed, false);
  assert.equal("exitCode" in parsed, false);
  assert.ok(Array.isArray(parsed.notes));
  const explicitPlain = runCli([file, "--format", "claude", "--plain"]);
  assert.match(explicitPlain.stdout, /^判词 unverified\n自述 \d+ 路径 \/ \d+ 命令\n收据 /);
});

test("审计核心：pi-dispatch audit 透传支持省略 --format 的 auto", () => {
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "src/bin/pi-dispatch.ts",
      "audit",
      fixture("claude-write.jsonl"),
      "--plain",
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stdout, /判词 unverified/);
  assert.match(child.stdout, /自动识别格式：claude/);
});

test("审计核心：auto 显式文件遇到多格式形状歧义返回 candidates 供显式指定", async () => {
  const out = await runAudit({ file: fixture("omp-async.jsonl") });
  assert.equal(out.ok, false);
  assert.equal(out.exitCode, 2);
  if (!out.ok) {
    assert.ok(out.reason.includes("多种格式解析"));
    assert.deepEqual(
      out.candidates?.map((c) => c.format),
      ["pi-session", "omp"],
    );
    assert.ok(out.candidates?.every((c) => c.file.length > 0));
  }

  // .db 文件不存在时也不抛错，返回 exitCode 2
  const missingDb = await runAudit({ file: join(tmpdir(), "dispatch-init-no-such.db") });
  assert.equal(missingDb.exitCode, 2);
});

test("审计核心：pickAutoFormat 纯决策覆盖空集、失败项、零事件、同形与异形状歧义", () => {
  assert.deepEqual(pickAutoFormat([]), { format: undefined, candidates: [] });
  assert.deepEqual(
    pickAutoFormat([
      { format: "claude", nonMetaEvents: 5, failed: true, shape: "a" },
      { format: "codex", nonMetaEvents: 0, failed: false, shape: "a" },
    ]),
    { format: undefined, candidates: [] },
  );
  assert.deepEqual(
    pickAutoFormat([{ format: "codex", nonMetaEvents: 1, failed: false, shape: "s" }]),
    { format: "codex", candidates: [] },
  );
  // 同形多候选：按传入顺序取第一个，不算歧义
  assert.deepEqual(
    pickAutoFormat([
      { format: "kimi", nonMetaEvents: 1, failed: false, shape: "same" },
      { format: "minimax", nonMetaEvents: 2, failed: false, shape: "same" },
    ]),
    { format: "kimi", candidates: [] },
  );
  // 异形状多候选：实质歧义，交回全部可解析候选
  assert.deepEqual(
    pickAutoFormat([
      { format: "kimi", nonMetaEvents: 1, failed: false, shape: "s1" },
      { format: "omp", nonMetaEvents: 3, failed: true, shape: "s2" },
      { format: "pi-session", nonMetaEvents: 2, failed: false, shape: "s2" },
    ]),
    { format: undefined, candidates: ["kimi", "pi-session"] },
  );
});

test("审计核心：sessionSearchRoot 与 renderPlain 与共享参数 schema 精确契约", () => {
  const home = join(tmpdir(), "fake-home-x");
  const cwd = join(home, "work", "my.proj");
  const slug = claudeSlug(cwd);
  assert.equal(sessionSearchRoot("codex", home, cwd), join(home, ".codex", "sessions"));
  assert.equal(sessionSearchRoot("claude", home, cwd), join(home, ".claude", "projects", slug));
  assert.equal(
    sessionSearchRoot("pi-session", home, cwd),
    join(home, ".pi", "agent", "sessions", slug),
  );
  assert.equal(
    sessionSearchRoot("kimi", home, cwd),
    `${join(home, ".kimi-code", "sessions")} 或 ${join(home, ".kimi", "sessions")}`,
  );
  assert.equal(sessionSearchRoot("minimax", home, cwd), join(home, ".minimax", "v2", "sessions"));
  assert.equal(sessionSearchRoot("omp", home, cwd), join(home, ".omp", "agent", "sessions"));
  assert.equal(
    sessionSearchRoot("opencode", home, cwd),
    join(home, ".local", "share", "opencode", "opencode.db"),
  );
  assert.equal(sessionSearchRoot("pi", home, cwd), join(home, ".pi", "agent", "sessions"));

  const result = makeResult({
    deliverable: "partial",
    claims: { paths: ["a", "b"], commands: ["pnpm test"] },
    receipts: {
      paths: ["a"],
      commands: [
        { command: "pnpm test", exitCode: 1, trusted: true },
        { command: "ls", trusted: false },
      ],
      toolCalls: [makeToolCall("bb", "ok")],
    },
    mismatch: { paths: ["b"], commands: ["pnpm test"] },
    truncated: true,
    notes: ["n1"],
  });
  assert.equal(
    renderPlain(result),
    [
      "判词 partial",
      "自述 2 路径 / 1 命令",
      "收据 1 路径 / 2 命令 / 1 工具",
      "对不上(路径) b",
      "对不上(命令) pnpm test",
      "收据样例 pnpm test (exit 1) | ls (no exit)",
      "收据样例(工具) bb (ok)",
      "收据被截断",
      "备注 n1",
    ].join("\n"),
  );

  assert.deepEqual(
    [...AUDIT_FORMATS],
    ["codex", "claude", "pi", "pi-session", "kimi", "minimax", "omp", "opencode"],
  );
  const schema = AUDIT_TOOL_PARAMETERS as unknown as {
    properties: Record<string, { enum?: string[] }>;
    required?: string[];
  };
  assert.deepEqual(schema.properties.format?.enum, [...AUDIT_FORMATS, "auto"]);
  assert.deepEqual(Object.keys(schema.properties), [
    "file",
    "format",
    "cwd",
    "session",
    "maxReceipts",
    "strict",
  ]);
  assert.equal(schema.required, undefined);
});

test("审计核心：--max 非正整数与非法值经 CLI 原文报错，auto 目录规则兼容 kimi 目录", async () => {
  const cliMax = runCli([fixture("claude-write.jsonl"), "--max", "abc"]);
  assert.equal(cliMax.status, 2);
  assert.equal(cliMax.stderr.trim(), "--max 需要正整数：abc");
  const cliMaxZero = runCli([fixture("claude-write.jsonl"), "--format", "auto", "--max", "0"]);
  assert.equal(cliMaxZero.status, 2);
  assert.equal(cliMaxZero.stderr.trim(), "--max 需要正整数：0");

  // auto 无文件找 kimi 会话目录并走 resolveInput（agents/main/wire.jsonl）
  const home = mkdtempSync(join(tmpdir(), "dispatch-init-kimi-home-"));
  try {
    const sessionDir = join(home, ".kimi-code", "sessions", "wd_a", "session_k1");
    mkdirSync(join(sessionDir, "agents", "main"), { recursive: true });
    const wire = join(sessionDir, "agents", "main", "wire.jsonl");
    writeFileSync(wire, readFileSync(fixture("kimi-write.jsonl")), "utf8");
    const found = discoverLatestSession("kimi", { home, cwd: "/anything" });
    assert.equal(found?.target, sessionDir);
    const out = await withHome(home, () => runAudit({ cwd: "/work/any", format: "kimi" }));
    assert.equal(out.ok && out.source.format, "kimi");
    assert.equal(out.ok && out.result.deliverable, "verified");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
