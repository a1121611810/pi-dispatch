import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 省略文件时按格式自动发现最近会话：夹具全在 mkdtempSync 的 HOME 下，mtime 用 utimesSync 钉死。
// 每条对应 scripts/breakpoints.ts 的一条破坏点。
//
// 等价变异（可达输入上等价，故不杀；白名单编号 M-ENTRY-1）：src/bin/discover-session.ts:55 的
// `segments[segments.length - 1] ?? ""` → `||` —— segments 来自 split("/")，至少有一个
// 字符串元素；元素为空串或非空时 ?? 与 || 结果相同。
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { claudeSlug, discoverLatestSession } from "../src/bin/discover-session.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const oldTime = new Date("2020-01-01T00:00:00.000Z");
const midTime = new Date("2021-01-01T00:00:00.000Z");
const newTime = new Date("2022-01-01T00:00:00.000Z");

function runCli(
  args: string[],
  env: Record<string, string>,
): { status: number | null; stdout: string; stderr: string } {
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "src/bin/session-audit.ts", ...args],
    { cwd: root, encoding: "utf8", env: { ...process.env, ...env } },
  );
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

test("自动发现 codex：选中 mtime 最新的 jsonl", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-session-"));
  try {
    const dir = join(home, ".codex", "sessions", "2026");
    mkdirSync(dir, { recursive: true });
    const older = join(dir, "older.jsonl");
    const newer = join(dir, "newer.jsonl");
    writeFileSync(older, "{}\n", "utf8");
    writeFileSync(newer, "{}\n", "utf8");
    utimesSync(older, oldTime, oldTime);
    utimesSync(newer, newTime, newTime);
    const got = discoverLatestSession("codex", { home, cwd: "/work" });
    assert.equal(got?.target ?? "", newer);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("自动发现 claude：只搜当前 cwd 的 slug 目录", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-session-"));
  try {
    const dirA = join(home, ".claude", "projects", "-work-alpha");
    const dirB = join(home, ".claude", "projects", "-work-beta");
    const nestedA = join(dirA, "x", "y");
    mkdirSync(join(nestedA, "z"), { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const fileA = join(nestedA, "a.jsonl");
    const deep = join(nestedA, "z", "deep.jsonl");
    const fileB = join(dirB, "b.jsonl");
    writeFileSync(fileA, "{}\n", "utf8");
    writeFileSync(deep, "{}\n", "utf8");
    writeFileSync(fileB, "{}\n", "utf8");
    utimesSync(fileA, oldTime, oldTime);
    utimesSync(deep, newTime, newTime);
    utimesSync(fileB, newTime, newTime);
    const got = discoverLatestSession("claude", { home, cwd: "/work/alpha" });
    assert.equal(got?.target ?? "", fileA);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("自动发现 claude：排除 subagents 与 agent- 前缀文件", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-session-"));
  try {
    const project = join(home, ".claude", "projects", "-work-alpha");
    mkdirSync(join(project, "subagents"), { recursive: true });
    const main = join(project, "main.jsonl");
    const sub = join(project, "subagents", "agent-x.jsonl");
    const subSide = join(project, "subagents", "side.jsonl");
    const topAgent = join(project, "agent-y.jsonl");
    writeFileSync(main, "{}\n", "utf8");
    writeFileSync(sub, "{}\n", "utf8");
    writeFileSync(subSide, "{}\n", "utf8");
    writeFileSync(topAgent, "{}\n", "utf8");
    utimesSync(main, oldTime, oldTime);
    utimesSync(sub, newTime, newTime);
    utimesSync(subSide, newTime, newTime);
    utimesSync(topAgent, newTime, newTime);
    const got = discoverLatestSession("claude", { home, cwd: "/work/alpha" });
    assert.equal(got?.target ?? "", main);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("claudeSlug：路径分隔符与点号都转成单横线", () => {
  assert.equal(claudeSlug("/a/b/.config/c"), "-a-b--config-c");
});

test("自动发现 kimi：选中最新 session_ 会话目录而非其它目录", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-session-"));
  try {
    const bucket = join(home, ".kimi-code", "sessions", "wd_a");
    const oldSession = join(bucket, "session_old");
    const newSession = join(bucket, "session_new");
    const other = join(bucket, "not_session");
    mkdirSync(oldSession, { recursive: true });
    mkdirSync(newSession, { recursive: true });
    mkdirSync(other, { recursive: true });
    utimesSync(oldSession, oldTime, oldTime);
    utimesSync(newSession, midTime, midTime);
    utimesSync(other, newTime, newTime);
    const got = discoverLatestSession("kimi", { home, cwd: "/work" });
    assert.equal(got?.target ?? "", newSession);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("自动发现 kimi：目录经 resolveInput 只取 agents/main", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-session-"));
  try {
    const session = join(home, ".kimi-code", "sessions", "wd_a", "session_x");
    const mainDir = join(session, "agents", "main");
    const agentDir = join(session, "agents", "agent-1");
    mkdirSync(mainDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const mainWire = join(mainDir, "wire.jsonl");
    const agentWire = join(agentDir, "wire.jsonl");
    writeFileSync(
      mainWire,
      readFileSync(new URL("./fixtures/session-audit/kimi-write.jsonl", import.meta.url), "utf8"),
      "utf8",
    );
    writeFileSync(
      agentWire,
      readFileSync(
        new URL("./fixtures/session-audit/kimi-readonly.jsonl", import.meta.url),
        "utf8",
      ),
      "utf8",
    );
    utimesSync(mainWire, oldTime, oldTime);
    utimesSync(agentWire, newTime, newTime);
    const result = runCli(["--format", "kimi", "--json"], { HOME: home });
    const parsed = JSON.parse(result.stdout) as { deliverable: string; notes: string[] };
    assert.equal(parsed.deliverable, "verified");
    assert.ok(parsed.notes.join("\n").includes(join("agents", "main", "wire.jsonl")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("自动发现 minimax：只取日期目录正下方一层，不选日期目录", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-session-"));
  try {
    const dateDir = join(home, ".minimax", "v2", "sessions", "2026", "01", "02");
    const sessionDir = join(dateDir, "session_x");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "messages.jsonl"), "{}\n", "utf8");
    utimesSync(sessionDir, oldTime, oldTime);
    utimesSync(dateDir, newTime, newTime);
    const got = discoverLatestSession("minimax", { home, cwd: "/work" });
    assert.equal(got?.target ?? "", sessionDir);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("自动发现 minimax：不选点开头的 history 目录", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-session-"));
  try {
    const dateDir = join(home, ".minimax", "v2", "sessions", "2026", "01", "02");
    const sessionDir = join(dateDir, "session_normal");
    const hiddenDir = join(dateDir, ".history-mutation-9");
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(hiddenDir, { recursive: true });
    utimesSync(sessionDir, oldTime, oldTime);
    utimesSync(hiddenDir, newTime, newTime);
    const got = discoverLatestSession("minimax", { home, cwd: "/work" });
    assert.equal(got?.target ?? "", sessionDir);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("自动发现 omp：选中桶下 mtime 最新的 jsonl", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-session-"));
  try {
    const rootDir = join(home, ".omp", "agent", "sessions");
    const bucketA = join(rootDir, "bucket_a");
    const bucketB = join(rootDir, "bucket_b");
    mkdirSync(bucketA, { recursive: true });
    mkdirSync(bucketB, { recursive: true });
    const older = join(bucketA, "a.jsonl");
    const newer = join(bucketB, "b.jsonl");
    writeFileSync(older, "{}\n", "utf8");
    writeFileSync(newer, "{}\n", "utf8");
    utimesSync(older, oldTime, oldTime);
    utimesSync(newer, newTime, newTime);
    const got = discoverLatestSession("omp", { home, cwd: "/work" });
    assert.equal(got?.target ?? "", newer);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("自动发现 pi-session：选中当前 cwd 分桶下 mtime 最新文件", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-session-"));
  try {
    const bucketA = join(home, ".pi", "agent", "sessions", claudeSlug("/work/a"));
    const bucketB = join(home, ".pi", "agent", "sessions", claudeSlug("/work/b"));
    mkdirSync(bucketA, { recursive: true });
    mkdirSync(bucketB, { recursive: true });
    const older = join(bucketA, "a.jsonl");
    const newer = join(bucketA, "b.jsonl");
    const other = join(bucketB, "other.jsonl");
    writeFileSync(older, "{}\n", "utf8");
    writeFileSync(newer, "{}\n", "utf8");
    writeFileSync(other, "{}\n", "utf8");
    utimesSync(older, oldTime, oldTime);
    utimesSync(newer, midTime, midTime);
    utimesSync(other, newTime, newTime);
    const got = discoverLatestSession("pi-session", { home, cwd: "/work/a" });
    assert.equal(got?.target ?? "", newer);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("自动发现：根目录不存在时返回 null 而不是抛错", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-session-"));
  try {
    const got = (["codex", "claude", "minimax"] as const).map((format) =>
      discoverLatestSession(format, { home, cwd: "/work" }),
    );
    assert.deepEqual(got, [null, null, null]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
