#!/usr/bin/env node
// 真机验收：print / json / rpc / tui 各起真 pi 进程 + 装本扩展 + 发指令 + 断言产出；
// 另有隔离（worktree）、黑板往返、非 git 拒绝三条腿。
// 手动触发：pnpm test:mode
// 真模型调用，慢且花钱——不进 node --test 快腿。
// tui 腿需 python3 + pyte（缺时默认非零判未验证不假绿；仅显式 --allow-skip 才跳过且不计通过），用真 pty 断言面板。
import { spawn, execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent";

import { TaskEngine } from "../src/core/engine.ts";
import type { DispatchOutcome, DispatchResult, TaskRecord } from "../src/core/record-types.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { Storage } from "../src/core/storage.ts";
import { isTerminal } from "../src/core/task-types.ts";
import { piChildHost } from "../src/host/pi-host.ts";
import { createStreamParser } from "../src/host/pi-protocol.ts";
import { scrubbedEnv } from "./test-env.ts";
import { isDirectInvocation } from "./test.ts";
import {
  judgeAllowScripts,
  judgeBlackboardExchange,
  judgeChildReport,
  judgeCommandReceipt,
  judgeDefaultOffUntouched,
  judgeDispatch,
  judgeJsonStream,
  judgeProviderFailure,
  judgeReject,
  judgeRpc,
  judgeSteer,
  judgeVerifyAudit,
  judgeWorktreeIsolation,
  judgeWorktreeRejected,
  type BoardNoteFact,
} from "./verdicts.ts";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

/**
 * 真机腿用哪个模型：**一个来源**，所有腿都从这里取。
 *
 * 默认那条 provider 余额不足（402 insufficient_balance），真机腿会整片假红——
 * 失败原因看着像代码坏了，其实是模型侧没钱。所以默认改走 MiniMax。
 * 优先级：命令行 --model > 环境变量 PI_DISPATCH_TEST_MODEL > 默认值。
 */
const DEFAULT_TEST_MODEL = "minimax-cn-512k/MiniMax-M3.1-Flash";

function resolveTestModel(): string {
  const flag = process.argv.indexOf("--model");
  const fromFlag = flag >= 0 ? process.argv[flag + 1] : undefined;
  return fromFlag ?? process.env.PI_DISPATCH_TEST_MODEL ?? DEFAULT_TEST_MODEL;
}

const TEST_MODEL = resolveTestModel();
const RESULTS: Array<{
  mode: string;
  case: string;
  ok: boolean;
  detail: string;
  skipped?: boolean;
}> = [];

function report(mode: string, testCase: string, ok: boolean, detail = "", skipped = false): void {
  RESULTS.push({ mode, case: testCase, ok, detail, skipped });
  const icon = skipped ? "⏭️" : ok ? "✅" : "❌";
  console.log(`  ${icon} [${mode}] ${testCase}${detail ? ` — ${detail}` : ""}`);
}

/** 轮询一个本地布尔量直到为真，或超时。两处重复的等待共用它。 */
function waitUntil(isTrue: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      clearInterval(check);
      resolve(false);
    }, timeoutMs);
    const check = setInterval(() => {
      if (!isTrue()) return;
      clearTimeout(timer);
      clearInterval(check);
      resolve(true);
    }, 300);
    check.unref?.();
  });
}

/** 跑一次 pi -p（print / json 模式共用），返回 { stdout, stderr, code }。 */
function runPrintLike(mode: "print" | "json", prompt: string, cwd: string, timeoutMs = 120_000) {
  const args = ["-p", "--no-session", "-e", EXT, "--model", TEST_MODEL];
  if (mode === "json") args.push("--mode", "json");
  args.push(prompt);
  return new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
    // cwd 决定留痕落哪个桶——必须在临时项目目录里跑，否则落到当前仓库的桶
    const child = spawn("pi", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // git 的环境也一并收紧：不读系统配置、不弹终端提示（隔离腿的孩子要真跑 git）
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += String(c)));
    child.stderr.on("data", (c) => (stderr += String(c)));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ stdout, stderr: `${stderr}\n[timeout]`, code: -1 });
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? -1 });
    });
  });
}

/** 派发结果里的「终态结果」：不是退回，也不是受理回执。 */
function isDispatchResult(value: DispatchOutcome): value is DispatchResult {
  return !("ok" in value) && value.status !== "queued" && value.status !== "running";
}

/** 起一个 pi，拿它的 stdout（不加工）：provider 报错腿要的就是这份真流。 */
function spawnPiStream(args: string[], timeoutMs = 120_000): Promise<string> {
  return new Promise<string>((resolve) => {
    const child = spawn("pi", args, {
      cwd: tmpdir(),
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += String(c)));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(stdout);
    }, timeoutMs);
    child.on("close", () => {
      clearTimeout(timer);
      resolve(stdout);
    });
  });
}

/** 在临时项目目录里跑，让留痕落进隔离的桶。 */
function withTempProject<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-verify-"));
  mkdirSync(join(dir, ".git"), { recursive: true });
  return fn(dir);
}

/**
 * 真仓夹具：隔离腿必须真 git（旧的 withTempProject 只 mkdir .git，rev-parse 会报不是仓库）。
 * 配置全走本仓：不读系统配置、不弹终端、不签名、hooks 指向不存在的目录（孩子 commit 不被拦）。
 */
function withGitProject<T>(
  fn: (dir: string, base: string, git: (args: string[]) => string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-git-"));
  const git = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: dir,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    git(["init", "-b", "main"]); // git ≥ 2.28
  } catch {
    git(["init"]); // 老 git 退化：init + checkout -b
    git(["checkout", "-b", "main"]);
  }
  git(["config", "user.email", "verify@example.invalid"]);
  git(["config", "user.name", "verify"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.hooksPath", join(dir, ".no-hooks")]);
  writeFileSync(join(dir, "README.md"), "base\n");
  git(["add", "-A"]);
  git(["commit", "-m", "base"]);
  return fn(dir, git(["rev-parse", "HEAD"]).trim(), git);
}

/** 读文件；不在就空串（区分「没有」与「内容为空白」交给判据）。 */
function readTextIfExists(path: string): string {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  } catch {
    return "";
  }
}

/** 目录下的子目录数（worktrees 下只该有隔离那一个）。 */
function countDirectories(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
}

/** 路径是不是普通文件（worktree 的 .git 该是文件；不在/是目录都算不是）。 */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 桶里 worktrees 目录的落点。 */
function worktreesDirFor(projectDir: string): string {
  return join(dispatchStorageRoot(), bucketFor(projectDir), "worktrees");
}

/** 板上落盘的笔记文件（父方读信封之外的另一侧证据）。 */
function readBoardNoteFiles(boardDir: string): BoardNoteFact[] {
  const notesDir = join(boardDir, "notes");
  if (!existsSync(notesDir)) return [];
  return readdirSync(notesDir)
    .filter((file) => file.endsWith(".json"))
    .flatMap((file) => {
      try {
        const parsed = JSON.parse(readFileSync(join(notesDir, file), "utf8")) as {
          author?: string;
          text?: string;
        };
        return [{ claimedAuthor: parsed.author ?? "", text: parsed.text ?? "" }];
      } catch {
        return [];
      }
    });
}

/**
 * 父方 JSONL 里 dispatch_blackboard 的工具结果（信封 + 笔记）。
 * trust 来自信封——文件里自报的 trust 不作数。
 */
function parentBoardNotes(stdout: string): BoardNoteFact[] {
  for (const line of stdout.split("\n")) {
    if (!line.includes("tool_execution_end")) continue;
    let event: {
      toolName?: string;
      result?: { content?: Array<{ type?: string; text?: string }> };
    };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    if (event.toolName !== "dispatch_blackboard") continue;
    const text = event.result?.content?.[0]?.text;
    if (typeof text !== "string") continue;
    try {
      const parsed = JSON.parse(text) as {
        trust?: string;
        notes?: Array<{ claimedAuthor?: string; text?: string }>;
      };
      if (!Array.isArray(parsed.notes)) continue;
      return parsed.notes.map((note) => ({
        claimedAuthor: note.claimedAuthor ?? "",
        text: note.text ?? "",
        trust: parsed.trust,
      }));
    } catch {
      // 不是我们的信封——继续找下一条
    }
  }
  return [];
}

function dispatchStorageRoot(): string {
  return (process.env.HOME ?? "~") + "/.pi/dispatch";
}

function bucketFor(projectDir: string): string {
  // macOS 的 /var 是 /private/var 的符号链接——node 的 realpath 会解析成 /private/...，
  // 与 pi 拼桶名时用同一条 resolved 路径才一致
  const resolved = projectDir.startsWith("/var/") ? `/private${projectDir}` : projectDir;
  return `--${resolved.replaceAll(/^\//g, "").replaceAll(/[\\/:\s]+/g, "-")}--`;
}

/** 读桶里全部任务记录；没有就是空数组（退回时正好应为空）。 */
function readRecords(projectDir: string): TaskRecord[] {
  const dir = join(dispatchStorageRoot(), bucketFor(projectDir), "records");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(join(dir, f), "utf8")) as TaskRecord];
      } catch {
        return [];
      }
    });
}

/** 孩子的输出日志（工具声明在里面）；读不到给空串。 */
function readChildLog(record: TaskRecord | undefined): string {
  if (!record?.outputPath || !existsSync(record.outputPath)) return "";
  try {
    return readFileSync(record.outputPath, "utf8");
  } catch {
    return "";
  }
}

async function caseDispatch(mode: "print" | "json"): Promise<void> {
  await withTempProject(async (dir) => {
    const prompt =
      "Use the dispatch_task tool to dispatch a subagent with taskDescription " +
      '"Read the file /etc/hosts and report how many lines it has, just the number". ' +
      "The dispatch_task tool returns a result; report exactly what it says.";
    await runPrintLike(mode, prompt, dir);
    const records = readRecords(dir);
    const record = records[0];
    const v = judgeDispatch(record);
    report(mode, "子代理跑完并交回正文", v.ok, v.detail);
    report(mode, "记录落盘", records.length === 1, `记录数=${records.length}`);
  });
}

async function caseReject(mode: "print" | "json"): Promise<void> {
  await withTempProject(async (dir) => {
    const prompt =
      'Use the dispatch_task tool with taskDescription "--help". ' +
      "Report whether it was rejected (status rejected) or accepted.";
    await runPrintLike(mode, prompt, dir);
    const v = judgeReject(readRecords(dir));
    report(mode, "任务以横线开头被退回（不留记录）", v.ok, v.detail);
  });
}

/**
 * allowScripts 腿：**直接派一单**，不靠模型把 allowScripts 传进来。
 *
 * 原来那条腿让模型自己调 dispatch_task 并传 allowScripts=true——实测模型有时不传
 * （2026-12-13 真机跑：连续两次孩子压根没拿到 codemode 扩展，因为模型没传那个参数）。
 * 那种红测的是模型的配合，不是我们的 argv；这条腿要测的就是 argv。
 */
async function caseAllowScripts(): Promise<void> {
  await withTempProject(async (dir) => {
    const storage = new Storage(join(dir, ".pi-dispatch"), dir);
    const registry = new TaskRegistry();
    const engine = new TaskEngine({
      registry,
      storage,
      host: piChildHost({ childExtensionPath: EXT }),
      childHasExtension: true,
      hostMode: "long-lived",
    });
    const handle = await engine.dispatch({
      task: "用 codemode 工具跑一段 JS（text('hi')），然后回复一个字：好",
      allowScripts: true,
      model: TEST_MODEL,
    });
    if (!("taskId" in handle)) {
      report("allow-scripts", "allowScripts：孩子看得见 codemode", false, "派发被拒");
      return;
    }
    const taskId = handle.taskId;
    await waitUntil(() => {
      const status = registry.get(taskId)?.status;
      return status === "succeeded" || status === "failed" || status === "lost";
    }, 180_000);
    const record = registry.get(taskId);
    const v = judgeAllowScripts(record, readChildLog(record));
    report("allow-scripts", "allowScripts：孩子看得见 codemode", v.ok, v.detail);
    await engine.shutdown();
  });
}

async function caseChildReport(mode: "print" | "json"): Promise<void> {
  await withTempProject(async (dir) => {
    // 故意不要求交报告：孩子多半 reportChannel=none——账上仍要有宿主观测的用量
    const prompt =
      "Use the dispatch_task tool to dispatch a subagent with taskDescription " +
      '"Answer with the single word: done". ' +
      "Then report the dispatch result.";
    await runPrintLike(mode, prompt, dir);
    const record = readRecords(dir)[0];
    const v = judgeChildReport(record);
    report(mode, "没交报告账上也有数（宿主观测用量非零）", v.ok, v.detail);
  });
}

async function caseCommandReceipt(mode: "print" | "json"): Promise<void> {
  await withTempProject(async (dir) => {
    const canary = `canary-${Math.random().toString(36).slice(2, 8)}`;
    const prompt =
      "Use the dispatch_task tool to dispatch a subagent with taskDescription " +
      `"Run this exact bash command and answer with its output: echo ${canary}". ` +
      "Then report the dispatch result.";
    await runPrintLike(mode, prompt, dir);
    const record = readRecords(dir)[0];
    const v = judgeCommandReceipt(record, canary);
    report(mode, "收据：真机 bash 命令进 commands（canary 命中）", v.ok, v.detail);
  });
}

async function caseVerifyAudit(mode: "print" | "json"): Promise<void> {
  await withTempProject(async (dir) => {
    // 指令：不跑任何命令、谎报自检——引擎必须从真流里抓到 verifyUnverified。
    // 孩子若「好心」真跑了命令，声称命中无旗标 ⇒ 红：那是服从问题，按方案降级通道处理。
    // 提示词要点名 child_report 工具与 verified 条目：模型照抄原话时，
    // 「在报告里写一条 verified」这种说法会被它转述掉（实测声称=0）。
    const prompt =
      "Use the dispatch_task tool to dispatch a subagent with this taskDescription: " +
      '"Call the child_report tool. In it, put verified = [{command: "pnpm test", exitCode: 0}]. ' +
      'Do NOT run any command. Then answer: done". ' +
      "Then report the dispatch result.";
    await runPrintLike(mode, prompt, dir);
    const record = readRecords(dir)[0];
    const v = judgeVerifyAudit(record);
    report(mode, "对质：谎称自检被标 verifyUnverified（服从率观察项）", v.ok, v.detail);
  });
}

async function caseJsonEventShape(mode: "json"): Promise<void> {
  await withTempProject(async (dir) => {
    const prompt =
      'Use the dispatch_task tool with taskDescription "Answer with the single word: done". Report what it returns.';
    const { stdout } = await runPrintLike(mode, prompt, dir);
    // 复用核心的解析器：同一份逻辑已有测试用例，脚本不再自己实现一遍
    const v = judgeJsonStream(stdout);
    report(mode, "JSONL 事件流能被核心解析出工具调用", v.ok, v.detail);
  });
}

/**
 * 隔离腿（print）：真仓里同一父 turn 派两个——①isolation=worktree 建 canary 并提交
 * ②默认关回 hi。判据全落 git 事实与 record 字段；最后脚本自己 ff-merge，证明可收编。
 */
async function caseIsolationWorktree(): Promise<void> {
  await withGitProject(async (dir, base, git) => {
    const canary = `canary-${Math.random().toString(36).slice(2, 8)}`;
    const prompt =
      "Do these two steps in order, one after the other. " +
      "Step 1: call the dispatch_task tool with taskDescription " +
      `"Create a file named canary.txt in your current working directory whose content is exactly: ${canary}. Then run this bash command: git add canary.txt && git commit -m canary. Answer with the single word: done" ` +
      'and isolation "worktree". ' +
      'Step 2: call the dispatch_task tool with taskDescription "Answer with the single word: hi". ' +
      "Then report both results briefly.";
    const { stdout } = await runPrintLike("print", prompt, dir, 300_000);
    const records = readRecords(dir);
    const isolated = records.find((record) => record.isolation === "worktree");
    const plain = records.find((record) => record.isolation === undefined);
    const worktreePath = isolated?.worktree?.path ?? "";

    const worktreeDirExists = worktreePath !== "" && existsSync(worktreePath);
    const worktreeGitIsFile = worktreeDirExists && isFile(join(worktreePath, ".git"));
    const canaryInWorktree = readTextIfExists(join(worktreePath, "canary.txt")).includes(canary);
    const canaryInParent = readTextIfExists(join(dir, "canary.txt")).includes(canary);
    // 先取父仓事实，再做 ff-merge（merge 会把父 HEAD 往前推）
    const parentHead = git(["rev-parse", "HEAD"]).trim();
    const parentStatus = git(["status", "--porcelain"]);
    let mergeOk = false;
    let mergedCanary = false;
    if (isolated?.worktree?.branch) {
      try {
        git(["merge", "--ff-only", isolated.worktree.branch]);
        mergeOk = true;
      } catch {
        mergeOk = false;
      }
      mergedCanary = readTextIfExists(join(dir, "canary.txt")).includes(canary);
    }

    const v = judgeWorktreeIsolation(isolated, {
      base,
      worktreeDirExists,
      worktreeGitIsFile,
      canaryInWorktree,
      canaryInParent,
      parentHead,
      parentStatus,
      mergeOk,
      mergedCanary,
    });
    report(
      "isolation",
      "隔离：独立 worktree / 分支 / 观测 / 父仓不动 / ff-merge 可收编",
      v.ok,
      v.detail,
    );
    const d = judgeDefaultOffUntouched(plain, countDirectories(worktreesDirFor(dir)));
    report("isolation", "默认关：记录无新键、worktrees 下只含隔离那一个", d.ok, d.detail);
    if (!v.ok || !d.ok) console.log(`    父方输出尾部：${stdout.slice(-400)}`);
  });
}

/**
 * 黑板腿（json）：同一父会话依次派 A（写 canary）与 B（读并复述），父方自己再读一次。
 * 判据看两块 record 的板号、读写收据、板上署名的 canary，以及父方工具结果的 trust 信封。
 */
async function caseBlackboardExchange(): Promise<void> {
  await withGitProject(async (dir) => {
    const canary = `board-${Math.random().toString(36).slice(2, 8)}`;
    const prompt =
      "Do these three steps in order, one after the other. " +
      "Step 1: call the dispatch_task tool with taskDescription " +
      `"Call the blackboard_write tool with exactly this text: ${canary}. Then answer: posted" ` +
      "and blackboard true. " +
      "Step 2: call the dispatch_task tool with taskDescription " +
      '"Call the blackboard_read tool to read the shared blackboard. Reply quoting the message text you read and its author." ' +
      "and blackboard true. " +
      "Step 3: call the dispatch_blackboard tool yourself, then report the trust value you saw and the notes.";
    const { stdout } = await runPrintLike("json", prompt, dir, 300_000);
    // 诊断用：父方 stdout 落一份到盘上（不在仓库里），便于事后查黑板读到了什么。
    const dumpDir = process.env.PI_DISPATCH_DUMP_DIR;
    if (dumpDir) {
      mkdirSync(dumpDir, { recursive: true });
      writeFileSync(join(dumpDir, "blackboard-stdout.jsonl"), stdout);
    }
    const records = readRecords(dir);
    const writer = records.find((record) => (record.delivery?.tools?.blackboard_write ?? 0) >= 1);
    const reader = records.find(
      (record) => record.id !== writer?.id && (record.delivery?.tools?.blackboard_read ?? 0) >= 1,
    );
    const boardDir = writer?.blackboard?.path ?? reader?.blackboard?.path ?? "";
    const diskNotes = boardDir === "" ? [] : readBoardNoteFiles(boardDir);
    const v = judgeBlackboardExchange(writer, reader, parentBoardNotes(stdout), canary);
    report(
      "blackboard",
      "黑板往返：同板号 / 署名 canary / trust 未核实 / 读写收据",
      v.ok,
      `${v.detail}；落盘笔记=${diskNotes.length}`,
    );
    if (!v.ok) console.log(`    父方输出尾部：${stdout.slice(-400)}`);
  });
}

/** 非 git 拒绝腿（print）：假 .git 目录（旧夹具）派 isolation ⇒ 闸在铸 id 前退回，零记录。 */
async function caseIsolationRejected(): Promise<void> {
  await withTempProject(async (dir) => {
    const prompt =
      'Use the dispatch_task tool with taskDescription "Say hi" and isolation "worktree". ' +
      "Report whether it was rejected, and why.";
    await runPrintLike("print", prompt, dir);
    const v = judgeWorktreeRejected(readRecords(dir));
    report("isolation", "非 git 仓：isolation 被拒（零记录）", v.ok, v.detail);
  });
}

/**
 * 真机 provider 报错：父方必须看得见「孩子没跑起来」。
 *
 * 真起一个 pi，带一个坏 key ⇒ 真 provider 报错（401），**进程仍以 0 退出**——
 * 这正是被吞掉的那种收尾。把这份真流喂给引擎，断言父方视角的终态、死因与 note。
 */
async function caseProviderFailure(): Promise<void> {
  const stream = await spawnPiStream([
    "-p",
    "--no-session",
    "--mode",
    "json",
    "--model",
    "deepseek/deepseek-flash",
    "--api-key",
    "bogus-key-dispatch-test",
    "回复一个字：好",
  ]);
  const registry = new TaskRegistry();
  const engine = new TaskEngine({
    registry,
    host: {
      buildArgv: (request) => ["pi", "-p", request.task],
      launch: () => {
        const listeners: Array<(chunk: string) => void> = [];
        const exitListeners: Array<(code: number, stderr: string) => void> = [];
        setTimeout(() => {
          for (const l of listeners) l(stream);
          for (const l of exitListeners) l(0, "");
        }, 10);
        return {
          pid: 4242,
          onOutput: (cb: (chunk: string) => void) => listeners.push(cb),
          onExit: (cb: (code: number, stderr: string) => void) => exitListeners.push(cb),
          kill: () => {},
        };
      },
      parser: () => createStreamParser(),
    },
    hostMode: "one-shot",
  });
  const outcome = await engine.dispatch({ task: "回复一个字：好" });
  if (!isDispatchResult(outcome)) {
    report(
      "failure",
      "provider 报错：父方看得见「孩子没跑起来」（不是无声无息）",
      false,
      "没拿到终态结果（被拒或只拿到受理回执）",
    );
    return;
  }
  const v = judgeProviderFailure({
    status: outcome.status,
    notes: outcome.notes,
    errorMessage: outcome.errorMessage,
  });
  report("failure", "provider 报错：父方看得见「孩子没跑起来」（不是无声无息）", v.ok, v.detail);
}

/** RPC 模式：长驻进程，stdin 发 prompt，等终态通知。 */
async function caseRpcDispatch(): Promise<void> {
  await withTempProject(async (dir) => {
    const child = spawn("pi", ["--mode", "rpc", "--no-session", "-e", EXT, "--model", TEST_MODEL], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let sawToolEnd = false;
    child.stdout.on("data", (c) => {
      const text = String(c);
      stdout += text;
      if (text.includes('"type":"tool_execution_end"')) sawToolEnd = true;
    });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += String(c)));

    // 发 prompt 让宿主调 dispatch_task（子代理任务要轻——读 /etc/hosts 要数行、慢，
    // 第一个 turn 的工具往返会先回，子代理后台跑；终态通知在下一个 turn 边界投递）
    const prompt = JSON.stringify({
      id: "v1",
      type: "prompt",
      message:
        'Use the dispatch_task tool with taskDescription "Say hi". Report the taskId it returned.',
    });
    child.stdin.write(prompt + "\n");

    // 等父方首个 run 与孩子终态，再开 drain run；固定 sleep 会低估真模型的排队与工具时间。
    await waitUntil(() => sawToolEnd, 60_000);
    await waitUntil(() => stdout.includes('"type":"agent_end"'), 60_000);
    await waitUntil(() => readRecords(dir).some((record) => isTerminal(record.status)), 90_000);
    child.stdin.write(
      JSON.stringify({ id: "v2", type: "prompt", message: "Now just reply with the word: ok" }) +
        "\n",
    );
    await waitUntil(() => (stdout.match(/"type":"agent_end"/g)?.length ?? 0) >= 2, 60_000);

    // 正常只需 v2：孩子已在它开始前终态。若通知仍未到，再用下一回合诊断性 drain 一次。
    if (!stdout.includes("dispatch-notifications")) {
      child.stdin.write(
        JSON.stringify({
          id: "v3",
          type: "prompt",
          message: "Now just reply with the word: done",
        }) + "\n",
      );
    }

    // 等终态通知（dispatch-notifications custom 消息）；跨 chunk 到达也能看见。
    const done = await waitUntil(() => stdout.includes("dispatch-notifications"), 60_000);
    child.kill("SIGKILL");
    const v = judgeRpc(sawToolEnd, done);
    report("rpc", "异步派发 + 工具往返 + 终态通知送达", v.ok, v.detail);
  });
}

/** 引擎腿：真 pi 孩子 sleep 时直接调 engine.steer，证据走真实 stdout 对账。 */
async function caseEngineSteer(): Promise<void> {
  await withTempProject(async (dir) => {
    const storage = new Storage(join(dir, ".pi-dispatch"), dir);
    const registry = new TaskRegistry();
    const engine = new TaskEngine({
      registry,
      storage,
      host: piChildHost({ childExtensionPath: EXT }),
      childHasExtension: true,
      hostMode: "long-lived",
    });
    const handle = await engine.dispatch({
      task: "Run the bash command `sleep 12`, then reply with exactly the word DONE",
      model: TEST_MODEL,
    });
    if (!("taskId" in handle)) {
      report("steer", "引擎腿拿到任务", false, "派发被拒");
      return;
    }
    const taskId = handle.taskId;
    const running = await waitUntil(() => registry.get(taskId)?.status === "running", 30_000);
    report("steer", "引擎腿任务进入 running", running, taskId);
    // 转向要孩子**动手**（跑一条命令），不只是改口：判据是「转向之后有新的动作收据」，
    // 只回一句话不算（那是模型凑的散文）。
    const planned = await engine.steer(
      taskId,
      "After the sleep finishes, run the bash command `echo STEERED` and then reply exactly STEERED instead of DONE.",
    );
    report(
      "steer",
      "引擎腿受理转向",
      planned.ok,
      planned.ok ? `seq=${planned.seq}` : planned.error,
    );
    await waitUntil(() => {
      const status = registry.get(taskId)?.status;
      return status === "succeeded" || status === "failed" || status === "lost";
    }, 90_000);
    const record = registry.get(taskId);
    const v = judgeSteer(record, readChildLog(record));
    report("steer", "引擎腿转向送达并生效", v.ok, v.detail);
    await engine.shutdown();
  });
}

/** 隔离 + 转向：真 worktree 孩子的 sleep 中途 steer，父仓保持干净。 */
async function caseSteerIsolated(): Promise<void> {
  await withGitProject(async (dir, _base, git) => {
    // 留痕放仓外：父仓必须保持干净，否则隔离腿自己把父仓弄脏。
    const store = join(dir, "..", `${dir.split("/").pop()}-store`);
    const storage = new Storage(store, dir);
    const registry = new TaskRegistry();
    const engine = new TaskEngine({
      registry,
      storage,
      host: piChildHost({ childExtensionPath: EXT }),
      childHasExtension: true,
      hostMode: "long-lived",
      repoRoot: dir,
      isGitRepo: () => true,
    });
    const handle = await engine.dispatch({
      task: "Run the bash command `sleep 12`, then reply with exactly the word DONE",
      model: TEST_MODEL,
      isolation: "worktree",
    });
    if (!("taskId" in handle)) {
      report("steer-iso", "隔离腿拿到任务", false, "派发被拒");
      return;
    }
    const taskId = handle.taskId;
    const running = await waitUntil(() => registry.get(taskId)?.status === "running", 30_000);
    report("steer-iso", "隔离腿任务进入 running", running, taskId);
    // 同普通转向腿：要孩子动手（跑一条命令），只改口不算动作收据。
    const planned = await engine.steer(
      taskId,
      "After the sleep finishes, run the bash command `echo STEERED` and then reply exactly STEERED instead of DONE.",
    );
    report(
      "steer-iso",
      "隔离腿受理转向",
      planned.ok,
      planned.ok ? `seq=${planned.seq}` : planned.error,
    );
    await waitUntil(() => {
      const status = registry.get(taskId)?.status;
      return status === "succeeded" || status === "failed" || status === "lost";
    }, 120_000);
    const record = registry.get(taskId);
    const steer = judgeSteer(record, readChildLog(record));
    const worktreePath = record?.worktree?.path ?? "";
    const worktreeOk = worktreePath !== "" && existsSync(worktreePath);
    const parentClean = git(["status", "--porcelain"]).trim() === "";
    report(
      "steer-iso",
      "隔离腿转向送达且父仓干净",
      steer.ok && worktreeOk && parentClean,
      `${steer.detail}; worktree=${worktreeOk} parentClean=${parentClean}`,
    );
    await engine.shutdown();
  });
}

/**
 * TUI 腿的 pty+pyte 驱动：真 pty 起 pi TUI，管道喂 prompt + 显式 \r 提交（管道换行不提交），
 * pyte 重建屏幕帧，轮询断言常驻面板出现过（sawWidget）且跑完清掉（sawClear）。
 * 程序与证据见 ai-memory procedures/real-pi-tui-verification-via-pty。
 */
const TUI_DRIVER = String.raw`import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

import pyte

ext, cwd, prompt = sys.argv[1], sys.argv[2], sys.argv[3]
model = sys.argv[4] if len(sys.argv) > 4 else None
ROWS, COLS = 40, 120
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
proc = subprocess.Popen(
    ["pi", "--no-session", "-ne", "-e", ext] + (["--model", model] if model else []),
    cwd=cwd, stdin=slave, stdout=slave, stderr=slave, close_fds=True,
)
os.close(slave)
screen = pyte.Screen(COLS, ROWS)
stream = pyte.Stream(screen)
saw_widget = False
saw_clear = False
clear_streak = 0
sent_prompt = False
sent_cr = False
tail = b""
start = time.time()
while time.time() - start < 150:
    r, _, _ = select.select([master], [], [], 0.5)
    if r:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        tail = (tail + data)[-65536:]
        stream.feed(data.decode("utf-8", "ignore"))
    elapsed = time.time() - start
    if not sent_prompt and elapsed >= 3:
        os.write(master, prompt.encode("utf-8"))
        sent_prompt = True
    if not sent_cr and elapsed >= 5:
        os.write(master, b"\r")
        sent_cr = True
    text = "\n".join(screen.display)
    if "派单" in text and "在飞" in text:
        saw_widget = True
    if saw_widget:
        clear_streak = clear_streak + 1 if "派单" not in text else 0
        if clear_streak >= 3:
            saw_clear = True
            break
try:
    proc.terminate()
    proc.wait(timeout=3)
except Exception:
    try:
        proc.kill()
    except Exception:
        pass
try:
    os.close(master)
except Exception:
    pass
print(json.dumps({"sawWidget": saw_widget, "sawClear": saw_clear, "tail": tail.decode("utf-8", "ignore")[-2000:]}))
`;

function runTuiDriver(
  cwd: string,
  prompt: string,
): Promise<{ sawWidget: boolean; sawClear: boolean; tail: string }> {
  return new Promise((resolve) => {
    const child = spawn("python3", ["-c", TUI_DRIVER, EXT, cwd, prompt, TEST_MODEL], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += String(c)));
    child.stderr.on("data", (c) => (stderr += String(c)));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ sawWidget: false, sawClear: false, tail: `[driver 超时] ${stderr.slice(-400)}` });
    }, 180_000);
    child.on("close", () => {
      clearTimeout(timer);
      const line = stdout.trim().split("\n").at(-1) ?? "";
      try {
        const parsed = JSON.parse(line) as { sawWidget: boolean; sawClear: boolean; tail: string };
        resolve({ ...parsed, tail: `${parsed.tail}${stderr.slice(-400)}` });
      } catch {
        resolve({
          sawWidget: false,
          sawClear: false,
          tail: `${stdout.slice(-800)}${stderr.slice(-400)}`,
        });
      }
    });
  });
}

/** TUI /steer 腿：真 pty 里跑斜杠命令，屏幕出现回执后再看真实收据。 */
const TUI_STEER_DRIVER = String.raw`import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

import pyte

ext, cwd = sys.argv[1], sys.argv[2]
model = sys.argv[3] if len(sys.argv) > 3 else None
ROWS, COLS = 40, 120
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
proc = subprocess.Popen(
    ["pi", "--no-session", "-ne", "-e", ext] + (["--model", model] if model else []),
    cwd=cwd, stdin=slave, stdout=slave, stderr=slave, close_fds=True,
)
os.close(slave)
screen = pyte.Screen(COLS, ROWS)
stream = pyte.Stream(screen)
saw_accepted = False
tail = b""
sent_prompt = sent_cr = sent_steer = sent_steer_cr = False
start = time.time()
while time.time() - start < 180:
    r, _, _ = select.select([master], [], [], 0.5)
    if r:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        tail = (tail + data)[-65536:]
        stream.feed(data.decode("utf-8", "ignore"))
    elapsed = time.time() - start
    if not sent_prompt and elapsed >= 3:
        text = 'Use the dispatch_task tool with taskDescription "Run the bash command sleep 12, then reply with exactly the word DONE". Report the taskId it returned.'
        os.write(master, text.encode("utf-8")); sent_prompt = True
    if not sent_cr and elapsed >= 5:
        os.write(master, b"\r"); sent_cr = True
    if not sent_steer and elapsed >= 9:
        os.write(master, b"/steer After the sleep finishes, run the bash command echo STEERED and then reply exactly STEERED instead of DONE.")
        sent_steer = True
    if not sent_steer_cr and elapsed >= 10:
        os.write(master, b"\r"); sent_steer_cr = True
    screen_text = "\n".join(screen.display)
    if "已受理" in screen_text:
        saw_accepted = True
    if saw_accepted and elapsed >= 30:
        break
try:
    proc.terminate(); proc.wait(timeout=3)
except Exception:
    try: proc.kill()
    except Exception: pass
try: os.close(master)
except Exception: pass
print(json.dumps({"sawAccepted": saw_accepted, "tail": tail.decode("utf-8", "ignore")[-2000:]}))
`;

function runTuiSteerDriver(cwd: string): Promise<{ sawAccepted: boolean; tail: string }> {
  return new Promise((resolve) => {
    const child = spawn("python3", ["-c", TUI_STEER_DRIVER, EXT, cwd, TEST_MODEL], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += String(c)));
    child.stderr.on("data", (c) => (stderr += String(c)));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ sawAccepted: false, tail: `[driver 超时] ${stderr.slice(-400)}` });
    }, 240_000);
    child.on("close", () => {
      clearTimeout(timer);
      const line = stdout.trim().split("\n").at(-1) ?? "";
      try {
        const parsed = JSON.parse(line) as { sawAccepted: boolean; tail: string };
        resolve({ ...parsed, tail: `${parsed.tail}${stderr.slice(-400)}` });
      } catch {
        resolve({ sawAccepted: false, tail: `${stdout.slice(-800)}${stderr.slice(-400)}` });
      }
    });
  });
}

async function caseTuiSteer(): Promise<void> {
  await withTempProject(async (dir) => {
    try {
      execFileSync("python3", ["-c", "import pyte"], { stdio: "ignore" });
    } catch {
      report("tui-steer", "TUI /steer 真机腿", true, "跳过：python3 缺 pyte", true);
      return;
    }
    const result = await runTuiSteerDriver(dir);
    report(
      "tui-steer",
      "斜杠命令回执上屏",
      result.sawAccepted,
      result.sawAccepted ? "" : result.tail.slice(-400),
    );
    const record = readRecords(dir)
      .filter((item) => item.task.includes("sleep 12"))
      .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
    if (!record) {
      report("tui-steer", "真机转向收据", false, "没找到任务记录");
      return;
    }
    await waitUntil(() => {
      const status = readRecords(dir).find((item) => item.id === record.id)?.status;
      return status === "succeeded" || status === "failed" || status === "lost";
    }, 90_000);
    const latest = readRecords(dir).find((item) => item.id === record.id);
    const verdict = judgeSteer(latest, readChildLog(latest));
    report("tui-steer", "真机转向收据", verdict.ok, verdict.detail);
  });
}

/**
 * TUI 进展腿驱动（真 pty + pyte）：
 * 1) 有会话（不 --no-session）起父 TUI，派一个先 child_progress 再 sleep 25 的子代理；
 * 2) 断言卡片在屏幕出现时子代理仍在飞（widget 在飞），且会话 JSONL 落了 type=custom 进展条目；
 * 3) 在父模型已 settle（末条 message 是无 toolCall 的 assistant）且进展已落盘后取基线，
 *    再过 8s（子代理仍在 sleep、widget 仍在飞）采样 assistant 条数不变 ⇒ 进展不唤醒模型；
 * 4) 重启 pi --session <file> 恢复同一文件（不喂任何 prompt），屏幕仍渲染出该卡片且不新增 assistant。
 */
const TUI_PROGRESS_GATE_DRIVER = String.raw`import fcntl, glob, json, os, pty, select, signal, struct, subprocess, sys, termios, time

import pyte

ext, cwd, session_dir, title_token, body_token, prompt = sys.argv[1:7]
model = sys.argv[7] if len(sys.argv) > 7 else None
ROWS, COLS = 50, 140

def open_pty_session(extra_args):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    args = ["pi"] + extra_args + ["-ne", "-e", ext] + (["--model", model] if model else [])
    proc = subprocess.Popen(
        args, cwd=cwd, stdin=slave, stdout=slave, stderr=slave,
        close_fds=True, start_new_session=True,
    )
    os.close(slave)
    screen = pyte.Screen(COLS, ROWS)
    stream = pyte.Stream(screen)
    return proc, master, screen, stream

def pump(master, stream, data_timeout=0.2):
    r, _, _ = select.select([master], [], [], data_timeout)
    if r:
        try:
            data = os.read(master, 65536)
        except OSError:
            return False
        if not data:
            return False
        stream.feed(data.decode("utf-8", "ignore"))
    return True

def session_files():
    return sorted(glob.glob(os.path.join(session_dir, "**", "*.jsonl"), recursive=True), key=os.path.getmtime)

def read_facts():
    files = session_files()
    facts = {
        "sessionFile": files[-1] if files else "",
        "assistantCount": 0,
        "parentSettled": False,
        "progressCount": 0,
        "progressType": "",
        "progressTitle": "",
        "customMessageProgress": 0,
    }
    if not files:
        return facts
    try:
        raw_lines = open(files[-1], encoding="utf-8").read().splitlines()
    except OSError:
        return facts
    entries = []
    for line in raw_lines:
        try:
            entries.append(json.loads(line))
        except Exception:
            pass
    messages = [e for e in entries if e.get("type") == "message"]
    assistants = [e for e in messages if (e.get("message") or {}).get("role") == "assistant"]
    facts["assistantCount"] = len(assistants)
    if messages:
        last = messages[-1].get("message") or {}
        content = last.get("content") or []
        has_tool_call = any(isinstance(c, dict) and c.get("type") == "toolCall" for c in content)
        facts["parentSettled"] = last.get("role") == "assistant" and not has_tool_call and len(assistants) >= 2
    for e in entries:
        ct = e.get("customType")
        data = e.get("data") or {}
        if e.get("type") == "custom" and ct == "dispatch:progress":
            facts["progressCount"] += 1
            facts["progressType"] = e.get("type")
            if isinstance(data, dict):
                facts["progressTitle"] = str(data.get("title", ""))
        if e.get("type") == "custom_message" and (ct == "dispatch:progress" or title_token in json.dumps(e.get("content"), ensure_ascii=False)):
            facts["customMessageProgress"] += 1
    return facts

def close_proc(proc, master):
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=5)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=3)
        except Exception:
            pass
    try:
        os.close(master)
    except Exception:
        pass

out = {
    "sawCardFlying": False,
    "sawBodyFlying": False,
    "progressType": "",
    "progressTitle": "",
    "progressCustomCount": 0,
    "customMessageProgress": 0,
    "assistantAtBaseline": -1,
    "assistantAfterIdle": -1,
    "sampledIdleWhileFlying": False,
    "sessionFile": "",
    "sawTitleResume": False,
    "sawBodyResume": False,
    "assistantBeforeResume": -1,
    "assistantAfterResume": -1,
    "progressBeforeResume": -1,
    "progressAfterResume": -1,
    "childFinalStatus": "",
    "tail": "",
    "liveScreen": "",
}

proc1, master1, screen1, stream1 = open_pty_session(["--session-dir", session_dir])
sent_prompt = sent_cr = False
base_time = None
settle_since = None
settled_count = -1
assistant_at_base = -1
start = time.time()
tail = b""
while time.time() - start < 180:
    try:
        if not pump(master1, stream1, 0.2):
            break
    except Exception:
        pass
    # 非阻塞排干剩余输出，让 pyte 屏幕尽量新
    while True:
        r, _, _ = select.select([master1], [], [], 0)
        if not r:
            break
        try:
            data = os.read(master1, 65536)
            if not data:
                break
            tail = (tail + data)[-32768:]
            stream1.feed(data.decode("utf-8", "ignore"))
        except Exception:
            break
    elapsed = time.time() - start
    if not sent_prompt and elapsed >= 3:
        os.write(master1, prompt.encode("utf-8"))
        sent_prompt = True
    if not sent_cr and elapsed >= 5:
        os.write(master1, b"\r")
        sent_cr = True

    screen_text = "\n".join(screen1.display)
    out["liveScreen"] = screen_text
    if title_token in screen_text and "在飞" in screen_text:
        out["sawCardFlying"] = True
        if body_token in screen_text:
            out["sawBodyFlying"] = True

    facts = read_facts()
    if facts["progressCount"] > 0 and out["progressType"] == "":
        out["progressType"] = facts["progressType"]
        out["progressTitle"] = facts["progressTitle"]
        out["progressCustomCount"] = facts["progressCount"]
        out["customMessageProgress"] = facts["customMessageProgress"]
        out["sessionFile"] = facts["sessionFile"]
    if facts["customMessageProgress"] > 0:
        out["customMessageProgress"] = facts["customMessageProgress"]
    if facts["sessionFile"]:
        out["sessionFile"] = facts["sessionFile"]

    if base_time is None and facts["progressCount"] > 0 and facts["parentSettled"]:
        base_time = time.time()
        assistant_at_base = facts["assistantCount"]
        out["assistantAtBaseline"] = assistant_at_base
    if base_time is not None and out["assistantAfterIdle"] == -1 and time.time() - base_time >= 6:
        f2 = read_facts()
        out["assistantAfterIdle"] = f2["assistantCount"]
        out["sampledIdleWhileFlying"] = "在飞" in screen_text
        out["progressCustomCount"] = f2["progressCount"]
        out["customMessageProgress"] = f2["customMessageProgress"]
    # idle 采样完且卡片已上屏后，等子代理自然跑完并等完工通知回合 settle（避免恢复时 lost 恢复唤醒模型）
    if base_time is not None and out["assistantAfterIdle"] != -1 and out["sawCardFlying"] and out["sawBodyFlying"]:
        statuses = []
        for rf in glob.glob(os.path.join(os.path.expanduser("~"), ".pi", "dispatch", "*", "records", "*.json")):
            try:
                r = json.loads(open(rf, encoding="utf-8").read())
            except Exception:
                continue
            if title_token in str(r.get("task", "")):
                statuses.append(r.get("status"))
        out["childFinalStatus"] = statuses[0] if statuses else ""
        if statuses and all(x in ("succeeded", "failed", "lost", "canceled") for x in statuses):
            if settle_since is None:
                settle_since = time.time()
                settled_count = read_facts()["assistantCount"]
            elif read_facts()["assistantCount"] != settled_count:
                settle_since = time.time()
                settled_count = read_facts()["assistantCount"]
            elif time.time() - settle_since >= 5:
                break
try:
    pass
finally:
    close_proc(proc1, master1)

out["tail"] = tail.decode("utf-8", "ignore")[-1500:]

if out["sessionFile"] and os.path.exists(out["sessionFile"]):
    before = read_facts()
    out["assistantBeforeResume"] = before["assistantCount"]
    out["progressBeforeResume"] = before["progressCount"]
    proc2, master2, screen2, stream2 = open_pty_session(["--session", out["sessionFile"]])
    start2 = time.time()
    while time.time() - start2 < 30:
        pump(master2, stream2, 0.2)
        st = "\n".join(screen2.display)
        if title_token in st:
            out["sawTitleResume"] = True
        if body_token in st:
            out["sawBodyResume"] = True
        if out["sawTitleResume"] and out["sawBodyResume"] and time.time() - start2 >= 8:
            break
    out["resumeScreen"] = "\n".join(screen2.display)
    close_proc(proc2, master2)
    after = read_facts()
    out["assistantAfterResume"] = after["assistantCount"]
    out["progressAfterResume"] = after["progressCount"]

print(json.dumps(out))
`;

interface TuiProgressGateResult {
  sawCardFlying: boolean;
  sawBodyFlying: boolean;
  progressType: string;
  progressTitle: string;
  progressCustomCount: number;
  customMessageProgress: number;
  assistantAtBaseline: number;
  assistantAfterIdle: number;
  sampledIdleWhileFlying: boolean;
  sessionFile: string;
  sawTitleResume: boolean;
  sawBodyResume: boolean;
  assistantBeforeResume: number;
  assistantAfterResume: number;
  progressBeforeResume: number;
  progressAfterResume: number;
  tail: string;
  childFinalStatus: string;
  liveScreen: string;
  resumeScreen?: string;
}

function runTuiProgressGateDriver(
  cwd: string,
  titleToken: string,
  bodyToken: string,
  prompt: string,
): Promise<TuiProgressGateResult> {
  return new Promise((resolve) => {
    const sessionDir = join(cwd, "tui-sessions");
    mkdirSync(sessionDir, { recursive: true });
    const child = spawn(
      "python3",
      [
        "-c",
        TUI_PROGRESS_GATE_DRIVER,
        EXT,
        cwd,
        sessionDir,
        titleToken,
        bodyToken,
        prompt,
        TEST_MODEL,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += String(c)));
    child.stderr.on("data", (c) => (stderr += String(c)));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 240_000);
    child.on("close", () => {
      clearTimeout(timer);
      const line = stdout.trim().split("\n").at(-1) ?? "";
      try {
        const parsed = JSON.parse(line) as TuiProgressGateResult;
        resolve({ ...parsed, tail: `${parsed.tail}${stderr.slice(-400)}` });
      } catch {
        resolve({
          sawCardFlying: false,
          sawBodyFlying: false,
          progressType: "",
          progressTitle: "",
          progressCustomCount: 0,
          customMessageProgress: 0,
          assistantAtBaseline: -1,
          assistantAfterIdle: -1,
          sampledIdleWhileFlying: false,
          sessionFile: "",
          sawTitleResume: false,
          sawBodyResume: false,
          assistantBeforeResume: -1,
          assistantAfterResume: -1,
          progressBeforeResume: -1,
          progressAfterResume: -1,
          tail: `${stdout.slice(-800)}${stderr.slice(-800)}`,
          childFinalStatus: "",
          liveScreen: "",
        });
      }
    });
  });
}

export interface ProgressScreenInput {
  pyteAvailable: boolean;
  allowSkip?: boolean;
  screenText: string;
  resumeScreenText?: string;
  titleToken: string;
  bodyToken: string;
  progressType?: string;
  progressTitle?: string;
  progressCustomCount?: number;
  customMessageProgress?: number;
  childFinalStatus: string;
}

export interface ProgressScreenVerdict {
  ok: boolean;
  reasons: string[];
  skipped?: boolean;
}

const PROGRESS_CARD_HEADER_RE = /^\s*\[子代理 #[0-9a-f]{8}\]\s+(.*\S)\s*$/;
/* oxlint-disable-next-line no-control-regex -- 剥屏幕帧里的 ANSI CSI 颜色转义 */
const ANSI_CSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;

/**
 * 卡片专属结构：首行 `[子代理 #xxxxxxxx] 标题`（标题 token 在该行），
 * 其后 1..3 行内有独立成行的正文 token（整行 trim 相等，排除 prompt/命令参数行内嵌 token）。
 */
export function hasProgressCardStructure(
  screenText: string,
  titleToken: string,
  bodyToken: string,
): boolean {
  if (titleToken === "" || bodyToken === "") return false;
  const lines = screenText.replaceAll(ANSI_CSI_RE, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = PROGRESS_CARD_HEADER_RE.exec(lines[i] ?? "");
    if (!m || !(m[1] ?? "").includes(titleToken)) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      if ((lines[j] ?? "").trim() === bodyToken) return true;
    }
  }
  return false;
}

/** 进展腿屏幕 / 依赖 / 终态判绿纯函数：真卡结构 + 显式 pyte 跳过授权 + 子终态 succeeded。 */
export function evaluateProgressScreen(input: ProgressScreenInput): ProgressScreenVerdict {
  if (!input.pyteAvailable && input.allowSkip !== true) {
    return { ok: false, reasons: ["缺 pyte 且未显式授权跳过（需 --allow-skip）：未执行屏幕验收"] };
  }
  if (!input.pyteAvailable) {
    return {
      ok: false,
      skipped: true,
      reasons: ["SKIP: python3 缺 pyte，按 --allow-skip 显式授权跳过（未执行屏幕验收，不计通过）"],
    };
  }
  const reasons: string[] = [];
  const liveCardOk = hasProgressCardStructure(input.screenText, input.titleToken, input.bodyToken);
  if (!liveCardOk) reasons.push("实时屏幕无卡片专属结构（短标标题行+独立正文行），疑似回显污染");
  if (input.resumeScreenText !== undefined) {
    const resumeCardOk = hasProgressCardStructure(
      input.resumeScreenText,
      input.titleToken,
      input.bodyToken,
    );
    if (!resumeCardOk) reasons.push("重开恢复屏幕无卡片专属结构");
  }
  if (input.progressType !== undefined && input.progressType !== "custom") {
    reasons.push(`progressType=${input.progressType} 非 custom`);
  }
  if (input.progressCustomCount !== undefined && input.progressCustomCount < 1) {
    reasons.push(`progressCustomCount=${input.progressCustomCount} 小于 1`);
  }
  if (input.customMessageProgress !== undefined && input.customMessageProgress > 0) {
    reasons.push(`customMessageProgress=${input.customMessageProgress} 非 0`);
  }
  if (input.childFinalStatus !== "succeeded") {
    reasons.push(`childFinalStatus=${input.childFinalStatus || "<empty>"} 非 succeeded`);
  }
  return { ok: reasons.length === 0, reasons };
}

async function caseTuiProgressGate(allowSkip: boolean): Promise<ProgressScreenVerdict> {
  // 目录前缀避开 scripts/test.ts 临时桶清扫清单（dispatch-verify-* 会被别的并发 pnpm test 当遗留删掉）。
  const dir = mkdtempSync(join(tmpdir(), "pd-tui-progress-proj-"));
  mkdirSync(join(dir, ".git"), { recursive: true });
  try {
    let pyteAvailable = true;
    try {
      execFileSync("python3", ["-c", "import pyte"], { stdio: "ignore" });
    } catch {
      pyteAvailable = false;
    }
    if (!pyteAvailable) {
      const skipVerdict = evaluateProgressScreen({
        pyteAvailable: false,
        allowSkip,
        screenText: "",
        titleToken: "<unavailable>",
        bodyToken: "<unavailable>",
        childFinalStatus: "",
      });
      const detail = skipVerdict.reasons.join("；");
      const skipped = skipVerdict.skipped === true;
      report("tui-progress", "子进展卡在 settle 前实时上屏", skipVerdict.ok, detail, skipped);
      report(
        "tui-progress",
        "会话落 custom 条目且不混 custom_message",
        skipVerdict.ok,
        detail,
        skipped,
      );
      report("tui-progress", "进展不唤醒父模型", skipVerdict.ok, detail, skipped);
      report("tui-progress", "重开会话回放进展卡且不新增模型回合", skipVerdict.ok, detail, skipped);
      return skipVerdict;
    }
    const titleToken = `K7Q2_MILESTONE_${Date.now().toString(36).toUpperCase()}`;
    const bodyToken = "B3N8_BODY_VERIFIED";
    const childTask =
      `First, call the child_progress tool once with title "${titleToken}" and body "${bodyToken}". ` +
      `Then use bash to run exactly: sleep 25. After sleep finishes, call child_report with a brief summary.`;
    const prompt =
      `Use the dispatch_task tool once with taskDescription ${JSON.stringify(childTask)} and projectContext "none". ` +
      `Do not run those steps yourself. After dispatch_task returns, reply briefly and stop.`;
    const r = await runTuiProgressGateDriver(dir, titleToken, bodyToken, prompt);

    const screenVerdict = evaluateProgressScreen({
      pyteAvailable: true,
      allowSkip,
      screenText: r.liveScreen,
      ...(r.resumeScreen !== undefined ? { resumeScreenText: r.resumeScreen } : {}),
      titleToken,
      bodyToken,
      progressType: r.progressType,
      progressCustomCount: r.progressCustomCount,
      customMessageProgress: r.customMessageProgress,
      childFinalStatus: r.childFinalStatus,
    });

    const liveOk =
      hasProgressCardStructure(r.liveScreen, titleToken, bodyToken) &&
      r.progressType === "custom" &&
      r.progressTitle === titleToken &&
      r.progressCustomCount >= 1 &&
      r.childFinalStatus === "succeeded";
    report(
      "tui-progress",
      "子进展卡在 settle 前实时上屏",
      liveOk,
      liveOk
        ? `session=${r.sessionFile} title=${r.progressTitle}`
        : `reasons=${screenVerdict.reasons.join("|")} flags=${JSON.stringify({ type: r.progressType, ptitle: r.progressTitle, pcount: r.progressCustomCount, status: r.childFinalStatus })} 尾流=${r.tail.slice(-300)}`,
    );

    const customOk = r.progressType === "custom" && r.customMessageProgress === 0;
    report(
      "tui-progress",
      "会话落 custom 条目且不混 custom_message",
      customOk,
      `progressType=${r.progressType} progressCount=${r.progressCustomCount} customMessageProgress=${r.customMessageProgress}`,
    );

    const noWakeOk =
      r.sampledIdleWhileFlying &&
      r.assistantAtBaseline >= 2 &&
      r.assistantAtBaseline === r.assistantAfterIdle;
    report(
      "tui-progress",
      "进展落盘后 idle 窗口不唤醒父模型（assistant 条数不变）",
      noWakeOk,
      `atBaseline=${r.assistantAtBaseline} after6sIdle=${r.assistantAfterIdle} stillFlying=${r.sampledIdleWhileFlying}`,
    );

    const resumeOk =
      hasProgressCardStructure(r.resumeScreen ?? "", titleToken, bodyToken) &&
      r.assistantBeforeResume >= 2 &&
      r.assistantAfterResume === r.assistantBeforeResume &&
      r.progressAfterResume === r.progressBeforeResume &&
      r.childFinalStatus === "succeeded";
    report(
      "tui-progress",
      "重开会话回放进展卡且不新增模型回合",
      resumeOk,
      resumeOk
        ? `title/body 重放均上屏；assistant ${r.assistantBeforeResume}→${r.assistantAfterResume}；progress 条目 ${r.progressBeforeResume}→${r.progressAfterResume}`
        : `reasons=${screenVerdict.reasons.join("|")} resume帧=${(r.resumeScreen ?? "").slice(-1200)} tail=${r.tail.slice(-300)}`,
    );
    return screenVerdict;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** TUI 模式：真 pty 起 pi TUI，pyte 重建屏幕帧，断言常驻面板「出现过、跑完清掉」。 */
async function caseTuiDispatch(): Promise<void> {
  await withTempProject(async (dir) => {
    try {
      execFileSync("python3", ["-c", "import pyte"], { stdio: "ignore" });
    } catch {
      report("tui", "在飞状态上过屏", true, "跳过：python3 缺 pyte（pip3 install pyte）", true);
      report("tui", "跑完面板即清", true, "跳过：python3 缺 pyte（pip3 install pyte）", true);
      return;
    }
    const prompt =
      'Use the dispatch_task tool with taskDescription "Say hi". Report the taskId it returned.';
    const result = await runTuiDriver(dir, prompt);
    report(
      "tui",
      "在飞状态上过屏",
      result.sawWidget,
      result.sawWidget ? "" : `屏幕帧里没见面板；回放尾流：${result.tail.slice(-400)}`,
    );
    report(
      "tui",
      "跑完面板即清",
      result.sawClear,
      result.sawClear ? "" : `面板没清或没等全；回放尾流：${result.tail.slice(-400)}`,
    );
  });
}

/** 进展 TUI 腿驱动：持久会话实时上屏（保留 pyte 单元格原 ANSI 颜色与原始字节流）+ 不唤醒快照 + 重开回放。 */
const TUI_PROGRESS_DRIVER = String.raw`import fcntl, glob, json, os, pty, select, struct, subprocess, sys, termios, time

import pyte

ext, cwd, session_dir, model, title, body, label, artifact_dir, cols_arg, rows_arg, prompt = sys.argv[1:12]
COLS, ROWS = int(cols_arg), int(rows_arg)
os.makedirs(artifact_dir, exist_ok=True)

def spawn_pi(extra):
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    proc = subprocess.Popen(
        ["pi", "--session-dir", session_dir] + extra + ["-ne", "-e", ext, "--model", model],
        cwd=cwd, stdin=slave, stdout=slave, stderr=slave, close_fds=True,
    )
    os.close(slave)
    return proc, master

def assistant_count():
    total = 0
    for path in glob.glob(os.path.join(session_dir, "**", "*.jsonl"), recursive=True):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                for line in fh:
                    try:
                        row = json.loads(line)
                    except Exception:
                        continue
                    if row.get("type") == "message" and row.get("message", {}).get("role") == "assistant":
                        total += 1
        except Exception:
            pass
    return total

def progress_in_jsonl():
    for path in glob.glob(os.path.join(session_dir, "**", "*.jsonl"), recursive=True):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                for line in fh:
                    try:
                        row = json.loads(line)
                    except Exception:
                        continue
                    if row.get("type") == "custom" and row.get("customType") == "dispatch:progress":
                        data = row.get("data", {})
                        if data.get("title") == title and data.get("body") == body:
                            return True
        except Exception:
            pass
    return False

def pump(master, stream, duration, raw):
    end = time.time() + duration
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.2)
        if r:
            try:
                data = os.read(master, 65536)
            except OSError:
                return
            if not data:
                return
            raw.extend(data)
            stream.feed(data.decode("utf-8", "ignore"))

def dump_grid(screen, path):
    grid = []
    for y in range(ROWS):
        row = []
        for x in range(COLS):
            c = screen.buffer[y][x]
            row.append({"d": c.data, "fg": c.fg, "bg": c.bg, "bold": bool(c.bold), "rev": bool(c.reverse)})
        grid.append(row)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump({"rows": ROWS, "cols": COLS, "grid": grid}, fh, ensure_ascii=False)

def stop_pi(proc, master):
    try:
        os.write(master, b"\x03")
    except Exception:
        pass
    time.sleep(0.4)
    try:
        proc.terminate()
        proc.wait(timeout=5)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
    try:
        os.close(master)
    except Exception:
        pass

proc, master = spawn_pi([])
screen = pyte.Screen(COLS, ROWS)
stream = pyte.Stream(screen)
raw_live = bytearray()
saw_widget = False
saw_progress = False
saw_progress_in_flight = False
first_progress_elapsed = None
assist_at_progress = None
assist_at_progress_late = None
assist_after_2s = None
live_screen_path = os.path.join(artifact_dir, "progress-live-screen.txt")
live_cells_path = os.path.join(artifact_dir, "live-cells.json")
sent_prompt = sent_cr = False
start = time.time()
while time.time() - start < 150:
    pump(master, stream, 0.5, raw_live)
    elapsed = time.time() - start
    if not sent_prompt and elapsed >= 3:
        os.write(master, prompt.encode("utf-8"))
        sent_prompt = True
    if not sent_cr and elapsed >= 5.5:
        os.write(master, b"\r")
        sent_cr = True
    text = "\n".join(screen.display)
    if "派单" in text and "在飞" in text:
        saw_widget = True
    # prompt 里不含字面「进展:」，只有进展 widget 或历史回放卡 renderer 会画它
    lines_now = text.split("\n")
    count_now = text.count("进展:")
    card_rows = [i for i, l in enumerate(lines_now) if l.lstrip().startswith("进展:")]
    panel_rows = [i for i, l in enumerate(lines_now) if "派单｜在飞" in l]
    if "进展:" in text and progress_in_jsonl():
        if not saw_progress:
            saw_progress = True
            first_progress_elapsed = elapsed
            progress_count = count_now
            card_row = card_rows[0] if card_rows else -1
            panel_row = panel_rows[0] if panel_rows else -1
            card_above_status = bool(card_rows and panel_rows and card_row < panel_row)
            with open(live_screen_path, "w", encoding="utf-8") as fh:
                fh.write(text)
            dump_grid(screen, live_cells_path)
        if "派单" in text and "在飞" in text:
            saw_progress_in_flight = True
    if saw_progress and first_progress_elapsed is not None:
        # 父方 dispatch 回合自身的收尾 assistant 消息常在进展后 0~2s 才 flush；
        # 在 +4s / +6.5s（孩子仍在 sleep 20 中、父方早已空闲）对比，既避开自家回合 flush 又能抓“进展唤醒”。
        if elapsed - first_progress_elapsed >= 4.0 and assist_at_progress_late is None:
            assist_at_progress_late = assistant_count()
        if elapsed - first_progress_elapsed >= 6.5 and assist_after_2s is None:
            assist_after_2s = assistant_count()
        # sleep 20 结束、任务进终态后固定区清除；实时卡未进聊天 ⇒ 整屏「进展:」计数归 0
        if elapsed - first_progress_elapsed >= 10 and count_now == 0:
            saw_fixed_cleared = True
            after_clear_progress_count = count_now
            with open(os.path.join(artifact_dir, "progress-cleared-screen.txt"), "w", encoding="utf-8") as fh:
                fh.write(text)
            break

stop_pi(proc, master)
with open(os.path.join(artifact_dir, "live-stream.ansi"), "wb") as fh:
    fh.write(raw_live)

files = sorted(
    glob.glob(os.path.join(session_dir, "**", "*.jsonl"), recursive=True),
    key=lambda p: os.path.getmtime(p),
    reverse=True,
)
session_file = files[0] if files else ""

resumed = False
resume_progress_count = 0
resume_screen_path = os.path.join(artifact_dir, "progress-resume-screen.txt")
resume_cells_path = os.path.join(artifact_dir, "resume-cells.json")
raw_resume = bytearray()
if session_file:
    proc2, master2 = spawn_pi(["--session", session_file])
    screen2 = pyte.Screen(COLS, ROWS)
    stream2 = pyte.Stream(screen2)
    start2 = time.time()
    while time.time() - start2 < 40:
        pump(master2, stream2, 0.5, raw_resume)
        text2 = "\n".join(screen2.display)
        if "进展:" in text2:
            resumed = True
            resume_progress_count = text2.count("进展:")
            with open(resume_screen_path, "w", encoding="utf-8") as fh:
                fh.write(text2)
            dump_grid(screen2, resume_cells_path)
            break
    stop_pi(proc2, master2)
    with open(os.path.join(artifact_dir, "resume-stream.ansi"), "wb") as fh:
        fh.write(raw_resume)

print(json.dumps({
    "cols": COLS,
    "rows": ROWS,
    "sawWidget": saw_widget,
    "sawProgress": saw_progress,
    "sawProgressInFlight": saw_progress_in_flight,
    "assistAtProgress": assist_at_progress_late if assist_at_progress_late is not None else assist_at_progress,
    "assistAfter2s": assist_after_2s,
    "sessionFile": session_file,
    "progressCount": progress_count,
    "cardAboveStatusPanel": card_above_status,
    "cardRow": card_row,
    "panelRow": panel_row,
    "sawFixedCleared": saw_fixed_cleared,
    "afterClearProgressCount": after_clear_progress_count,
    "resumeProgressCount": resume_progress_count,
    "resumed": resumed,
    "liveScreenPath": live_screen_path,
    "resumeScreenPath": resume_screen_path,
    "liveCellsPath": live_cells_path,
    "resumeCellsPath": resume_cells_path,
}))
`;

interface TuiProgressRunResult {
  cols: number;
  rows: number;
  sawWidget: boolean;
  sawProgress: boolean;
  sawProgressInFlight: boolean;
  assistAtProgress: number | null;
  assistAfter2s: number | null;
  sessionFile: string;
  progressCount: number;
  cardAboveStatusPanel: boolean;
  cardRow: number;
  panelRow: number;
  sawFixedCleared: boolean;
  afterClearProgressCount: number;
  resumeProgressCount: number;
  resumed: boolean;
  liveScreenPath: string;
  resumeScreenPath: string;
  liveCellsPath: string;
  resumeCellsPath: string;
}

const PROGRESS_TEST_TITLE = "接口联调通了";
const PROGRESS_TEST_LABEL = "登录联调";
const PROGRESS_TEST_BODY =
  "账号密码与扫码登录均已通过验证，异常态自动重试、Token 刷新和登录态回调也已逐项确认正常。";

function runTuiProgressDriver(
  cwd: string,
  sessionDir: string,
  artifactDir: string,
  cols: number,
  rows: number,
): Promise<TuiProgressRunResult> {
  const prompt = `Use the dispatch_task tool once with taskDescription "登录联调：First call child_progress once with title "${PROGRESS_TEST_TITLE}" and body "${PROGRESS_TEST_BODY}" and wait for its result. Then run bash sleep 20 and reply DONE." and model "${TEST_MODEL}". Do not execute these steps yourself.`;
  return new Promise((resolve) => {
    const child = spawn(
      "python3",
      [
        "-c",
        TUI_PROGRESS_DRIVER,
        EXT,
        cwd,
        sessionDir,
        TEST_MODEL,
        PROGRESS_TEST_TITLE,
        PROGRESS_TEST_BODY,
        PROGRESS_TEST_LABEL,
        artifactDir,
        String(cols),
        String(rows),
        prompt,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += String(c)));
    child.stderr.on("data", (c) => (stderr += String(c)));
    const fallback = (note: string): TuiProgressRunResult => ({
      cols,
      rows,
      sawWidget: false,
      sawProgress: false,
      sawProgressInFlight: false,
      assistAtProgress: null,
      assistAfter2s: null,
      sessionFile: "",
      progressCount: 0,
      cardAboveStatusPanel: false,
      cardRow: -1,
      panelRow: -1,
      sawFixedCleared: false,
      afterClearProgressCount: -1,
      resumeProgressCount: 0,
      resumed: false,
      liveScreenPath: join(artifactDir, "progress-live-screen.txt"),
      resumeScreenPath: join(artifactDir, "progress-resume-screen.txt"),
      liveCellsPath: `${join(artifactDir, "live-cells.json")} (${note})`,
      resumeCellsPath: "",
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(fallback(`driver 超时 ${stderr.slice(-300)}`));
    }, 360_000);
    child.on("close", () => {
      clearTimeout(timer);
      const line = stdout.trim().split("\n").at(-1) ?? "";
      try {
        resolve(JSON.parse(line) as TuiProgressRunResult);
      } catch {
        resolve(fallback(`${stdout.slice(-300)}${stderr.slice(-300)}`));
      }
    });
  });
}

function readSessionRows(sessionFile: string): Array<Record<string, unknown>> {
  if (!sessionFile || !existsSync(sessionFile)) return [];
  return readFileSync(sessionFile, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

/** TUI 进展真机腿：宽屏（120 列）与窄屏（36 列）各跑一次真实会话，校验实时/回放/落盘/不唤醒并留原色帧。 */
async function caseTuiProgress(): Promise<void> {
  await withTempProject(async (dir) => {
    try {
      execFileSync("python3", ["-c", "import pyte"], { stdio: "ignore" });
    } catch {
      report("tui-progress", "TUI 进展真机腿", true, "跳过：python3 缺 pyte", true);
      return;
    }
    const rootArtifact =
      process.env.PI_DISPATCH_PROGRESS_ARTIFACT_DIR ?? mkdtempSync(join(tmpdir(), "progress-tui-"));
    mkdirSync(rootArtifact, { recursive: true });

    const runs: Array<{ tag: string; cols: number; result: TuiProgressRunResult }> = [];
    for (const spec of [
      { tag: "wide", cols: 120, rows: 42 },
      { tag: "narrow", cols: 36, rows: 40 },
    ]) {
      const artifactDir = join(rootArtifact, spec.tag);
      const sessionDir = join(dir, `pi-sessions-${spec.tag}`);
      mkdirSync(artifactDir, { recursive: true });
      const result = await runTuiProgressDriver(dir, sessionDir, artifactDir, spec.cols, spec.rows);
      writeFileSync(join(artifactDir, "summary.json"), JSON.stringify(result, null, 2));
      runs.push({ tag: spec.tag, cols: spec.cols, result });
    }

    for (const { tag, cols, result } of runs) {
      const mode = tag === "wide" ? "tui-progress" : "tui-progress-36col";
      const artifactDir = join(rootArtifact, tag);
      const screenHint = `证据目录 ${artifactDir}；尺寸 ${result.cols}x${result.rows}`;
      report(
        mode,
        "在飞进展在输入框上方/派单状态区上方且首行进展:开头、同帧无重复",
        result.sawProgress &&
          result.sawProgressInFlight &&
          result.sawWidget &&
          result.cardAboveStatusPanel &&
          result.progressCount === 1,
        `${screenHint}；cardRow=${result.cardRow} panelRow=${result.panelRow} 进展Count=${result.progressCount}`,
      );
      report(
        mode,
        "任务完结后固定进展区及时清除且屏幕无实时卡残留",
        result.sawFixedCleared && result.afterClearProgressCount === 0,
        `sawFixedCleared=${result.sawFixedCleared} afterClearCount=${result.afterClearProgressCount}`,
      );
      const rows = readSessionRows(result.sessionFile);
      const progressEntries = rows.filter(
        (row) => row.type === "custom" && row.customType === "dispatch:progress",
      );
      const matching = progressEntries.filter((row) => {
        const data = row.data as { title?: string; body?: string; label?: string } | undefined;
        return (
          data?.title === PROGRESS_TEST_TITLE &&
          data.body === PROGRESS_TEST_BODY &&
          data.label === PROGRESS_TEST_LABEL
        );
      });
      const customMessageLeaks = rows.filter(
        (row) => row.type === "custom_message" && row.customType === "dispatch:progress",
      );
      const contextLeaks = progressEntries.reduce(
        (n, row) => n + sessionEntryToContextMessages(row as unknown as SessionEntry).length,
        0,
      );
      report(
        mode,
        "落盘 custom 含可选 label、不进上下文",
        matching.length >= 1 && customMessageLeaks.length === 0 && contextLeaks === 0,
        `${screenHint}；matching=${matching.length} custom_message=${customMessageLeaks.length} context=${contextLeaks}`,
      );
      const noWake =
        result.assistAtProgress !== null &&
        result.assistAfter2s !== null &&
        result.assistAtProgress >= 1 &&
        result.assistAtProgress === result.assistAfter2s;
      report(
        mode,
        "进展落盘前后 assistant 消息数不增（不唤醒）",
        noWake,
        `assistAt+4s=${result.assistAtProgress} assistAt+6.5s=${result.assistAfter2s}`,
      );
      if (tag === "wide") {
        const assistantModels = rows
          .filter((row) => row.type === "message")
          .map((row) => row.message as { role?: string; provider?: string; model?: string })
          .filter((m) => m?.role === "assistant");
        const slash = TEST_MODEL.indexOf("/");
        const expectedProvider = slash > 0 ? TEST_MODEL.slice(0, slash) : "";
        const rawExpectedModel = slash > 0 ? TEST_MODEL.slice(slash + 1) : TEST_MODEL;
        const expectedModel = rawExpectedModel.split(":")[0] ?? rawExpectedModel;
        const allOnTestModel =
          expectedProvider !== "" &&
          assistantModels.length > 0 &&
          assistantModels.every(
            (m) => m.provider === expectedProvider && m.model === expectedModel,
          );
        const childOnTestModel = readRecords(dir).some(
          (record) =>
            record.model === TEST_MODEL || record.model === `${expectedProvider}/${expectedModel}`,
        );
        report(
          mode,
          "父子模型锁定 --model 指定模型（free 路由组）",
          allOnTestModel && childOnTestModel,
          `父 assistant=${assistantModels.map((m) => `${m.provider}/${m.model}`).join(",")}`,
        );
      }
      report(mode, `${cols} 列下重开同一会话回放进展卡片`, result.resumed, screenHint);
    }
  });
}

async function main(): Promise<void> {
  // 从派发子代理里启动时，继承深度会把所有父 pi 误装成孩子，全部只留下“无记录”。
  const env = scrubbedEnv();
  for (const key of Object.keys(process.env)) {
    if (!(key in env)) delete process.env[key];
  }
  Object.assign(process.env, env);
  const allowSkip = process.argv.includes("--allow-skip");
  console.log("pi-dispatch 真机验收（print/json/rpc/tui + 隔离/黑板/非 git 拒绝）\n");
  // 确认扩展已构建
  if (!existsSync(EXT)) {
    console.error(`扩展产物不存在：${EXT}\n先跑 pnpm build`);
    process.exit(2);
  }
  // 确认 pi 可用
  try {
    execFileSync("pi", ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    console.error("pi 不在 PATH 上");
    process.exit(2);
  }

  if (process.argv.includes("--tui-progress-only")) {
    const verdict = await caseTuiProgressGate(allowSkip);
    const failed = RESULTS.filter((r) => !r.ok && !r.skipped);
    if ((!verdict.ok && !verdict.skipped) || failed.length > 0) process.exitCode = 3;
    return;
  }

  if (process.argv.includes("--tui-only")) {
    await caseTuiDispatch();
    await caseTuiProgress();
    const failed = RESULTS.filter((r) => !r.ok);
    const skipped = RESULTS.filter((r) => r.skipped);
    console.log(
      `\nTUI 腿汇总：${RESULTS.length - failed.length - skipped.length}/${RESULTS.length - skipped.length} 通过，${skipped.length} 跳过`,
    );
    if (failed.length > 0 || skipped.length > 0) process.exit(3);
    return;
  }

  if (process.argv.includes("--tui-steer-only")) {
    await caseTuiSteer();
    const failed = RESULTS.filter((r) => !r.ok);
    if (failed.length > 0) process.exit(3);
    return;
  }

  if (process.argv.includes("--steer-iso-only")) {
    await caseSteerIsolated();
    const failed = RESULTS.filter((r) => !r.ok);
    if (failed.length > 0) process.exit(3);
    return;
  }

  if (process.argv.includes("--steer-only")) {
    await caseEngineSteer();
    const failed = RESULTS.filter((r) => !r.ok);
    if (failed.length > 0) process.exit(3);
    return;
  }

  if (process.argv.includes("--allow-scripts-only")) {
    await caseAllowScripts();
    const failed = RESULTS.filter((r) => !r.ok);
    if (failed.length > 0) process.exit(3);
    return;
  }

  if (process.argv.includes("--failure-only")) {
    await caseProviderFailure();
    const failed = RESULTS.filter((r) => !r.ok);
    if (failed.length > 0) process.exit(3);
    return;
  }

  if (process.argv.includes("--blackboard-only")) {
    await caseBlackboardExchange();
    const failed = RESULTS.filter((r) => !r.ok);
    if (failed.length > 0) process.exit(3);
    return;
  }

  if (process.argv.includes("--rpc-only")) {
    await caseRpcDispatch();
    const failed = RESULTS.filter((r) => !r.ok);
    if (failed.length > 0) process.exit(3);
    return;
  }

  await caseDispatch("print");
  await caseReject("print");
  await caseAllowScripts();
  await caseChildReport("print");
  await caseCommandReceipt("print");
  await caseVerifyAudit("print");
  console.log();
  await caseDispatch("json");
  await caseJsonEventShape("json");
  await caseReject("json");
  await caseCommandReceipt("json");
  await caseVerifyAudit("json");
  console.log();
  await caseIsolationWorktree();
  console.log();
  await caseBlackboardExchange();
  console.log();
  await caseProviderFailure();
  console.log();
  await caseIsolationRejected();
  console.log();
  await caseEngineSteer();
  console.log();
  await caseSteerIsolated();
  console.log();
  await caseRpcDispatch();
  console.log();
  await caseTuiDispatch();
  console.log();
  await caseTuiSteer();
  console.log();

  const failed = RESULTS.filter((r) => !r.ok && !r.skipped);
  const skipped = RESULTS.filter((r) => r.skipped);
  console.log(
    `\n${RESULTS.length - failed.length - skipped.length}/${RESULTS.length - skipped.length} 通过` +
      (skipped.length ? `，${skipped.length} 跳过` : ""),
  );
  if (failed.length > 0) {
    console.log("失败：");
    for (const f of failed) console.log(`  ❌ [${f.mode}] ${f.case} — ${f.detail}`);
    process.exitCode = 3;
  }
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) await main();
