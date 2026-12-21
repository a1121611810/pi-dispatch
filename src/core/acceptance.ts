// 父方验收 + 返工：孩子成功终态后，父方自己跑 doneWhen 里带 verify 的命令（不花模型 token），
// 任一失败就带失败反馈自动起下一轮（最多 maxRounds 轮）。结果记进 TaskRecord.acceptance。
import { spawn } from "node:child_process";

import type { DoneWhenCheck } from "./task-types.ts";

export const DEFAULT_ACCEPTANCE_MAX_ROUNDS = 1;
export const VERIFY_OUTPUT_TAIL_CHARS = 2000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;

/** 一条 verify 命令的父方实跑结果。 */
export interface AcceptanceCheck {
  readonly criterion?: string;
  readonly command: string;
  /** 退出码；超时/起不来记 -1（配 timedOut/error 区分）。 */
  readonly exitCode: number;
  /** 输出尾部（≤ VERIFY_OUTPUT_TAIL_CHARS 字符）。 */
  readonly outputTail: string;
  readonly timedOut?: true;
  readonly error?: string;
}

/** 父方验收报告（进 TaskRecord / 通知 / 结果）。rounds = 用掉的返工轮数（0 = 首次就过）。 */
export interface AcceptanceReport {
  readonly passed: boolean;
  readonly rounds: number;
  readonly checks: AcceptanceCheck[];
}

export interface VerifyResult {
  readonly exitCode: number;
  readonly output: string;
  readonly timedOut?: boolean;
  readonly error?: string;
}

export type VerifyRunner = (
  command: string,
  options: { cwd: string; timeoutMs: number },
) => Promise<VerifyResult>;

/** doneWhen 里带 verify 命令的条目（验收只跑这些；无 verify 的只能人工看）。 */
export function verifyChecksOf(doneWhen: readonly DoneWhenCheck[] | undefined): DoneWhenCheck[] {
  if (doneWhen === undefined) return [];
  return doneWhen.filter((check) => typeof check.verify === "string" && check.verify.trim() !== "");
}

/** 输出截尾：只留最后 maxChars 字符（默认 2000）。 */
export function outputTailOf(output: string, maxChars: number = VERIFY_OUTPUT_TAIL_CHARS): string {
  return output.slice(Math.max(0, output.length - maxChars));
}

export function checkPassed(check: AcceptanceCheck): boolean {
  return check.exitCode === 0 && check.timedOut !== true;
}

/** VerifyRunner 的结果 → 记录里的 check（criterion 从 doneWhen 条目带过来）。 */
export function acceptanceCheckOf(check: DoneWhenCheck, result: VerifyResult): AcceptanceCheck {
  return {
    criterion: check.criterion,
    command: typeof check.verify === "string" ? check.verify : "",
    exitCode: result.exitCode,
    outputTail: outputTailOf(result.output),
    ...(result.timedOut ? { timedOut: true as const } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
  };
}

export function acceptanceReportOf(checks: AcceptanceCheck[], rounds: number): AcceptanceReport {
  return { passed: checks.every(checkPassed), rounds, checks };
}

/** 返工提示块正文：哪条命令失败（退出码/超时/起不来）+ 输出尾。 */
export function acceptanceFeedback(checks: readonly AcceptanceCheck[]): string {
  return checks
    .filter((check) => !checkPassed(check))
    .map((check) => {
      const reason = check.timedOut
        ? "超时"
        : check.error !== undefined
          ? `无法运行（${check.error}）`
          : `退出码 ${check.exitCode}`;
      const tail = check.outputTail.trim() === "" ? "（无输出）" : check.outputTail;
      return `- 命令 ${check.command} 失败：${reason}\n输出尾部：\n${tail}`;
    })
    .join("\n");
}

/** 真跑 verify：/bin/sh -c 在任务工作目录里跑，输出收尾，超时先 SIGTERM 再 SIGKILL。 */
export const defaultVerifyRunner: VerifyRunner = (command, options) =>
  new Promise((resolveRun) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let timedOut = false;
    const append = (chunk: string): void => {
      output = `${output}${chunk}`.slice(-VERIFY_OUTPUT_TAIL_CHARS * 4);
    };
    child.stdout.on("data", (chunk) => append(String(chunk)));
    child.stderr.on("data", (chunk) => append(String(chunk)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1000).unref();
    }, options.timeoutMs);
    timer.unref();
    const finish = (exitCode: number, error?: string): void => {
      clearTimeout(timer);
      resolveRun({
        exitCode: timedOut ? -1 : exitCode,
        output,
        ...(timedOut ? { timedOut: true } : {}),
        ...(error !== undefined ? { error } : {}),
      });
    };
    child.on("error", (error) => finish(-1, error.message));
    child.on("close", (code, signal) => {
      if (code !== null) finish(code);
      else finish(-1, signal !== null ? `signal ${signal}` : undefined);
    });
  });
