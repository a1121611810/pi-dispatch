// 测试用的宿主适配器：把「派发意图」变成一行假命令行，把 stdout 交给真的 pi 解析器。
//
// 引擎不再认识 pi：它只跟 ChildHost 打交道。测试要造引擎，就给一份宿主。
import type { ChildHandle, ChildHost, ChildLaunchRequest } from "../../src/core/child.ts";
import { buildPiArgv, createStreamParser } from "../../src/host/pi-protocol.ts";

/** 假的起法：拿到命令行、环境与（隔离时）工作目录，吐一个可控的孩子。 */
export type FakeSpawn = (
  argv: string[],
  env: NodeJS.ProcessEnv,
  options?: { cwd?: string },
) => ChildHandle;

/**
 * 造一份宿主。
 *
 * `buildArgv` 默认给一行假命令行（引擎测试大多不关心 argv）；
 * 要断言 argv 内容（旗标、契约块、档位后缀）的用例把真的 buildPiArgv 传进来。
 */
export function fakeChildHost(
  spawn: FakeSpawn,
  buildArgv: (request: ChildLaunchRequest) => string[] = (request) =>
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
    }),
): ChildHost {
  return {
    buildArgv,
    // 没有 cwd 时第三参连键都不出现（默认关时不许伪装成「指定了目录」）。
    launch: (spec) =>
      spec.cwd === undefined
        ? spawn(spec.argv, spec.env)
        : spawn(spec.argv, spec.env, { cwd: spec.cwd }),
    parser: (opts) => createStreamParser(undefined, opts?.onProgress),
  };
}
