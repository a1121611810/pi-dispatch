// 模型解析序：调用给的 → 会话当前模型。
//
// 抽成一处是因为拼命令行与引擎查模型目录都要它。core 知道「模型」这个概念，
// 不知道它长什么样、怎么传给宿主——那是 src/host/pi-protocol.ts 的事。

/** 空串是坏值（会变成 `--model ""`），当没给处理。 */
export function nonEmpty(value: string | undefined): string | undefined {
  return value && value.trim() !== "" ? value : undefined;
}
/**
 * 模型解析序：调用给的 → 会话当前模型。空串是坏值，当没给处理。
 * 抽成一处是因为 buildPiArgv 与引擎都要它（引擎要用它查模型目录）。
 */
export function effectiveModel(options: {
  model?: string;
  sessionModel?: string;
}): string | undefined {
  const model = nonEmpty(options.model) ?? nonEmpty(options.sessionModel);
  return model;
}
