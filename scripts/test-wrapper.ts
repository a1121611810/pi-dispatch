#!/usr/bin/env node
// 测试子进程包装器（`node scripts/test-wrapper.ts`）：为每次测试执行写 start/end JSONL 回执，并对回执日志做审计。
// 专责：捕获测试超时、包装器自身超时与外部 SIGKILL（只留下 start 没有 end），避免超时被误算成 KILLED。

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { scrubbedEnv } from "./test-env.ts";
import { isDirectInvocation, passedCount } from "./test.ts";

export const TEST_WRAPPER_PATH = fileURLToPath(new URL("./test-wrapper.ts", import.meta.url));

export interface WrapperAudit {
  starts: number;
  ends: number;
  unterminated: number;
  selfTimeouts: number;
  testTimeouts: number;
  baselineOk: boolean;
  firstPass: number;
  firstFail: number;
}

export function auditWrapperLog(
  text: string,
  opts: { expectFirstBaseline?: boolean; minPass?: number } = {},
): WrapperAudit {
  const starts = new Map<string, { startedAt: number }>();
  const ends = new Map<string, Record<string, unknown>>();
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const r = JSON.parse(line) as Record<string, unknown>;
      if (r.type === "start" && typeof r.id === "string")
        starts.set(r.id, { startedAt: Number(r.startedAt) });
      else if (r.type === "end" && typeof r.id === "string") ends.set(r.id, r);
      else malformed++;
    } catch {
      malformed++;
    }
  }
  let unterminated = malformed;
  for (const id of starts.keys()) if (!ends.has(id)) unterminated++;
  for (const id of ends.keys()) if (!starts.has(id)) unterminated++;
  let selfTimeouts = 0;
  let testTimeouts = 0;
  for (const e of ends.values()) {
    if (e.selfTimedOut === true) selfTimeouts++;
    if (e.testTimeout === true) testTimeouts++;
  }
  const firstId = [...starts.entries()].sort((a, b) => a[1].startedAt - b[1].startedAt)[0]?.[0];
  const first = firstId !== undefined ? ends.get(firstId) : undefined;
  const firstPass = first && typeof first.pass === "number" ? first.pass : 0;
  const firstFail = first && typeof first.fail === "number" ? first.fail : 0;
  const baselineOk =
    !opts.expectFirstBaseline ||
    (first !== undefined &&
      first.status === 0 &&
      firstFail === 0 &&
      first.selfTimedOut === false &&
      first.testTimeout === false &&
      firstPass >= (opts.minPass ?? 1));
  return {
    starts: starts.size,
    ends: ends.size,
    unterminated,
    selfTimeouts,
    testTimeouts,
    baselineOk,
    firstPass,
    firstFail,
  };
}

export function summaryCount(output: string, word: string): number {
  const m = new RegExp(`(?:#|ℹ)\\s*${word} (\\d+)`).exec(output);
  return m ? Number(m[1]) : 0;
}

/** 测试命令包装器 CLI：写 start/end 回执、透传 node --test-timeout 并保留子进程真实退出码。 */
export function runTestWrapperCli(argv: string[]): number {
  let logPath = "";
  let timeoutMs = 45_000;
  let testTimeoutMs = 30_000;
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--log" && argv[i + 1]) logPath = argv[++i]!;
    else if (a === "--timeout-ms" && argv[i + 1]) timeoutMs = Number(argv[++i]);
    else if (a === "--test-timeout-ms" && argv[i + 1]) testTimeoutMs = Number(argv[++i]);
    else if (a === "--") {
      i++;
      break;
    } else {
      console.error(`test-wrapper 不认识的参数：${a}`);
      return 2;
    }
  }
  const testFiles = argv.slice(i);
  if (!logPath || testFiles.length === 0 || !(timeoutMs > 0) || !(testTimeoutMs > 0)) {
    console.error("test-wrapper 需要 --log、正数超时与至少一个测试文件");
    return 2;
  }
  mkdirSync(dirname(logPath), { recursive: true });
  const id = randomUUID();
  const startedAt = Date.now();
  appendFileSync(
    logPath,
    JSON.stringify({ type: "start", id, startedAt, cwd: process.cwd(), testFiles }) + "\n",
  );
  const child = spawnSync(
    process.execPath,
    ["scripts/test.ts", `--test-timeout=${testTimeoutMs}`, ...testFiles],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 128 * 1024 * 1024,
      env: scrubbedEnv({ ...process.env }),
    },
  );
  const durationMs = Date.now() - startedAt;
  const stdout = child.stdout || "";
  const stderr = child.stderr || "";
  const combined = `${stdout}\n${stderr}`;
  const errCode = (child.error as (Error & { code?: string }) | undefined)?.code;
  const selfTimedOut =
    errCode === "ETIMEDOUT" || (child.signal === "SIGKILL" && durationMs >= timeoutMs * 0.9);
  const testTimeout =
    /testTimeoutFailure|test timed out after/i.test(combined) ||
    summaryCount(combined, "cancelled") > 0;
  appendFileSync(
    logPath,
    JSON.stringify({
      type: "end",
      id,
      status: child.status,
      signal: child.signal,
      durationMs,
      selfTimedOut,
      testTimeout,
      pass: passedCount(combined) ?? 0,
      fail: summaryCount(combined, "fail"),
      cancelled: summaryCount(combined, "cancelled"),
    }) + "\n",
  );
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  return child.status ?? 1;
}

if (isDirectInvocation(process.argv[1], TEST_WRAPPER_PATH)) {
  const raw = process.argv.slice(2);
  const argv = raw[0] === "--test-wrapper" ? raw.slice(1) : raw;
  process.exitCode = runTestWrapperCli(argv);
}
