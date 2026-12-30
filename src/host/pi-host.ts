// pi 的宿主适配器：core 与 pi 之间的唯一接口。
//
// core 只认 ChildHost——造命令行、起进程、造 stdout 解析器。
// 这三件事的 pi 形态（旗标、版本门、事件流）全在这一层，core 一行都不知道。

import { execFileSync } from "node:child_process";

import { spawnChild, type ChildHost, type ChildLaunchRequest } from "../core/child.ts";
import { buildPiArgv, createStreamParser } from "./pi-protocol.ts";

export interface PiHostOptions {
  /** pi 版本（宿主给的；探测不到运行时版本时的兜底）。 */
  piVersion?: string;
  /** pi 可执行文件。默认走 PATH 里的 pi。 */
  piPath?: string;
  /** 孩子自己的扩展文件路径（-e 装进孩子，回执工具才在）。 */
  childExtensionPath?: string;
}

/** 已探测过的版本：路径 → 版本串（探测不到 ⇒ undefined）。 */
const probedVersions = new Map<string, string | undefined>();

/**
 * **跑起来的那份** pi 的版本。
 *
 * 为什么不用 @earendil-works/pi-coding-agent 的 VERSION：那是**本仓库装的那份**
 * （本机 1.5.2），而跑着的 pi 可能是另一个版本（本机 1.8.0）。
 * 旗标能不能发，取决于真正被 spawn 的那个二进制——问它本人。
 */
export function piBinaryVersion(piPath = "pi"): string | undefined {
  const cached = probedVersions.get(piPath);
  if (cached !== undefined || probedVersions.has(piPath)) return cached;
  let version: string | undefined;
  try {
    const out = execFileSync(piPath, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    version = /\d+\.\d+\.\d+/.exec(out)?.[0];
  } catch {
    version = undefined;
  }
  probedVersions.set(piPath, version);
  return version;
}

/** 造一份 pi 的宿主适配器。 */
export function piChildHost(options: PiHostOptions = {}): ChildHost {
  return {
    buildArgv: (request: ChildLaunchRequest) =>
      buildPiArgv({
        task: request.task,
        why: request.why,
        playbook: request.playbook,
        doneWhen: request.doneWhen,
        acceptanceFeedback: request.acceptanceFeedback,
        model: request.model,
        thinkingLevel: request.thinkingLevel,
        readOnly: request.readOnly,
        projectContext: request.projectContext,
        allowScripts: request.allowScripts,
        isolation: request.isolation,
        blackboard: request.blackboard,
        // 版本门按**跑着的那个二进制**判；探不到就退回宿主给的版本（旧行为）。
        piVersion: piBinaryVersion(options.piPath) ?? options.piVersion,
        piPath: options.piPath,
        childExtensionPath: options.childExtensionPath,
      }),
    launch: (spec) =>
      spawnChild(spec.argv, spec.env, {
        ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
        ...(spec.stdinText !== undefined ? { stdinText: spec.stdinText } : {}),
      }),
    parser: (opts) => createStreamParser(undefined, opts?.onProgress),
  };
}
