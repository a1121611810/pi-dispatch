// 起子代理：起进程、接住输出、管住内存。
// 「子代理的话不可信，子代理的动作可信」——这里只负责让它跑起来并把原始输出接住。
//
// 这一层**不认识宿主**：命令行怎么拼、stdout 怎么读，都在 src/host/pi-protocol.ts。
// core 只知道两件事的形状：给孩子一份命令行与一份环境；读它回吐的 stdout。

import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";

import type { ChildParserOptions, StreamParser } from "./child-stream-types.ts";
import type { DoneWhenCheck, Isolation } from "./task-types.ts";

// 匹配原语（scanCommand / segmentsMatch / pathMatches / redirectTargets）已下沉到
// ./match.ts——判词唯一实现（src/audit/verdict.ts）与在线链共用一份，这里只做再导出。
export {
  attributableRedirectTargets,
  hasMaskingSeparator,
  pathMatches,
  redirectTargets,
  scanCommand,
  segmentsMatch,
  VERIFIED_COMMAND_MAX_CHARS,
} from "./match.ts";
export type { CommandSegment } from "./match.ts";
const STDERR_KEEP_CHARS = 64 * 1024;

/** 孩子 stdout 的内存上限，超了砍头留尾（报告和用量在最末尾）。 */
export const STDOUT_KEEP_CHARS = 16 * 1024 * 1024;

export interface ChildHandle {
  pid: number;
  onOutput(callback: (chunk: string) => void): void;
  onExit(callback: (exitCode: number, stderr: string) => void): void;
  kill(signal: NodeJS.Signals): void;
}

/**
 * 子进程以用户身份跑（信任姿态与所有 pi 扩展一致，无 OS 沙箱）。
 * 三条硬规矩：
 *   ① 听 close 不听 exit —— exit 会比管道里的数据先来，一来就收工，丢掉最后的报告和用量。
 *   ② 起不来要报错，不能崩 —— spawn 失败只发 error，不许抛未捕获异常把主方带走。
 *   ③ 退出可能早于你订阅 —— 晚订阅要补发一次退出码，否则会永远等不到。
 */
export function spawnChild(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  options?: { cwd?: string; stdinText?: string },
): ChildHandle {
  const useStdinPipe = options?.stdinText !== undefined;
  const child = spawn(argv[0]!, argv.slice(1), {
    env,
    stdio: [useStdinPipe ? "pipe" : "ignore", "pipe", "pipe"],
    // 不给 cwd 时**连键都不出现**：省掉一个假键，父方「共享目录」这件事就不被伪装成「指定了目录」。
    ...(options?.cwd ? { cwd: options.cwd } : {}),
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr = (stderr + String(chunk)).slice(-STDERR_KEEP_CHARS);
  });
  if (useStdinPipe && child.stdin) {
    child.stdin.on("error", () => {});
    child.stdin.end(options!.stdinText!, "utf8");
  }
  // stdout 必须**无条件**排空：管道缓冲满了子进程会卡在写上面，永远不退出。
  // 订阅者只是「旁听」，没订阅时也不能让管道堵死（实测：不消费 stdout ⇒ close 事件不来）。
  const listeners: Array<(chunk: string) => void> = [];
  child.stdout?.on("data", (chunk) => {
    const text = String(chunk);
    for (const listener of listeners) listener(text);
  });
  let exitCode: number | null = null;
  let onExit: ((code: number, stderr: string) => void) | undefined;
  // close 对「被信号杀死」的进程给 (null, signal)：按 POSIX 记 128+signo（SIGKILL=137、SIGTERM=143）；
  // 起不来（spawn error，code=-1）或信号不明才记 -1。
  const settle = (code: number | null, signal: NodeJS.Signals | null = null): void => {
    if (exitCode !== null) return;
    const signo = signal ? osConstants.signals[signal] : undefined;
    exitCode = code ?? (signo !== undefined ? 128 + signo : -1);
    onExit?.(exitCode, stderr);
  };
  // spawn 失败（ENOENT 等）只发 error 不发 exit：不监听会以未捕获异常崩掉宿主
  child.on("error", (error) => {
    stderr = `${stderr}spawn error: ${error.message}\n`.slice(-STDERR_KEEP_CHARS);
    settle(-1);
  });
  // close 等 stdio 流关闭后才触发；exit 可能早于管道尾部数据（报告/usage 会丢尾）
  child.on("close", (code, signal) => settle(code, signal));
  return {
    pid: child.pid ?? 0,
    onOutput: (callback) => {
      listeners.push(callback);
    },
    onExit: (callback) => {
      onExit = callback;
      if (exitCode !== null) callback(exitCode, stderr); // 订阅晚于退出：补发
    },
    kill: (signal) => {
      child.kill(signal);
    },
  };
}

// ── 宿主端口：core 只说「派这个孩子」，宿主决定怎么跑、怎么读它的输出 ──────────

/** 孩子要跑什么：宿主拼好的命令行 + 环境 + 可选工作目录。 */
export interface ChildSpec {
  /** 命令行（argv[0] 是可执行文件）。 */
  argv: string[];
  /** 环境变量。 */
  env: NodeJS.ProcessEnv;
  /** 工作目录（隔离任务才有）。 */
  cwd?: string;
  /** 非 argv 的 stdin 输入（Freehand -p - 读到 EOF）；缺省保持 stdin ignore。 */
  stdinText?: string;
}

/** 怎么跑：起进程、接 stdout、必要时杀掉它。 */
export interface ChildLauncher {
  launch(spec: ChildSpec): ChildHandle;
}

/**
 * 派发意图：core 知道这些语义（任务、理由、只读档位、隔离档位……），
 * 不认识它们怎么变成命令行——那是宿主形态。
 */
export interface ChildLaunchRequest {
  task: string;
  why?: string;
  playbook?: string;
  /** 验收标准（逐条判据 + 可选的验证命令）。进孩子提示词的验收标准块。 */
  doneWhen?: DoneWhenCheck[];
  model?: string;
  thinkingLevel?: string;
  /** 受理时解析并快照的绝对可执行文件路径（Freehand 预检 P1/P2 与实际 argv[0] 同源）。 */
  executable?: string;
  readOnly?: "strict" | "lenient";
  projectContext?: "auto" | "none";
  allowScripts?: boolean;
  isolation?: Isolation;
  blackboard?: boolean;
  /** 父方验收失败反馈（返工轮）：进孩子 user message 的反馈块。 */
  acceptanceFeedback?: string;
}

/**
 * 宿主适配器：造命令行、起进程、造 stdout 解析器。
 * 三件都是宿主形态——core 只给意图，不认识 pi 的旗标与事件流。
 */
export interface ChildHost extends ChildLauncher {
  /** 把派发意图变成命令行（argv[0] 是可执行文件）。 */
  buildArgv(request: ChildLaunchRequest): string[];
  /** 可选：走 stdin 的宿主提示词构造（pi 不填，正文由 argv 尾参携带）。 */
  buildPrompt?(request: ChildLaunchRequest): string;
  /** 停止时优先发给根进程的信号（Freehand = SIGINT；pi 缺省 SIGTERM）。 */
  stopSignal?: NodeJS.Signals;
  /** 造一个读这个孩子 stdout 的解析器（可选接进展回调与 workCwd）。 */
  parser(opts?: ChildParserOptions): StreamParser;
}

/** 缺省的起法：按 spec 起进程（协议无关——命令行是宿主拼好的）。 */
export const nodeChildLauncher: ChildLauncher = {
  launch: (spec) =>
    spawnChild(spec.argv, spec.env, {
      ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
      ...(spec.stdinText !== undefined ? { stdinText: spec.stdinText } : {}),
    }),
};

/**
 * 空的解析器：宿主没给解析器 ⇒ 这一单的轨迹按空账记。
 * 判词只会更保守（没有收据 ⇒ 自述对不上），不会凭空多出证据。
 */
export function emptyStreamParser(): StreamParser {
  return {
    push: () => {},
    finish: () => ({
      text: "",
      toolReport: null,
      observedUsage: null,
      observedUsageTotal: null,
      observedTurns: [],
      observedModel: null,
      observedProvider: null,
      delivery: { tools: {}, paths: [], commands: [], errors: 0, textChars: 0 },
      declaredTools: [],
      steerEvidence: { queued: [], delivered: [], seen: [] },
    }),
    snapshot: () => ({ usage: null, turns: 0 }),
    turns: [],
    openTools: () => 0,
  };
}

/**
 * 缺省宿主：core 不知道命令行怎么拼 ⇒ 给空命令行。
 * 派发会被显式拒绝（不是静默跑错东西）；真跑起来的事由宿主注入。
 */
export const defaultChildHost: ChildHost = {
  buildArgv: () => [],
  launch: nodeChildLauncher.launch,
  parser: emptyStreamParser,
};
