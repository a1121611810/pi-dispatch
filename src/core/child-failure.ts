// 孩子「没能开工」与「干了活、但这一轮以错误收尾」的区分。
//
// pi 的 provider 报错时**进程仍以 0 退出**（实测 401/402：流里 stopReason=error，
// 退出码 0）。只看退出码 ⇒ 「孩子没跑起来」被记成「成功但什么都没交」，
// 父方分不出这两种完全不同的事。
//
// 这里只做一件事：把「宿主给的失败原因」与「孩子到底干了没有」拼成一个可查的事实。
// 判词链不读它（判词仍按证据算），它落在记录的死因与 note 上——父方看得见就够。

/** startup = 孩子没能开工；runtime = 干了活，但这一轮以错误收尾。 */
export type ChildFailureKind = "startup" | "runtime";

export interface ChildFailure {
  kind: ChildFailureKind;
  /** 宿主给的失败原因（provider 错误码与消息的第一行）。 */
  message: string;
}

/**
 * 孩子到底干过活没有：正文、报告、任一维收据——三者有一个就是干过。
 * 「什么都没留下」= 没能开工（provider 报错、鉴权失败、模型不存在……）。
 */
export function childDidWork(input: {
  textChars?: number;
  hasReport?: boolean;
  delivery?: {
    paths?: readonly unknown[];
    commands?: readonly unknown[];
    toolCalls?: readonly unknown[];
  };
}): boolean {
  if ((input.textChars ?? 0) > 0) return true;
  if (input.hasReport === true) return true;
  const delivery = input.delivery;
  if (!delivery) return false;
  return (
    (delivery.paths?.length ?? 0) > 0 ||
    (delivery.commands?.length ?? 0) > 0 ||
    (delivery.toolCalls?.length ?? 0) > 0
  );
}

/**
 * 宿主报了错 ⇒ 这孩子这一轮没跑成。干了活的是 runtime，没干的是 startup。
 * 宿主没报错（runError 空）⇒ 没有失败事实（返回 undefined）。
 */
export function childFailureOf(input: {
  runError?: string | undefined;
  didWork: boolean;
}): ChildFailure | undefined {
  const message = input.runError?.trim() ?? "";
  if (message === "") return undefined;
  return { kind: input.didWork ? "runtime" : "startup", message };
}

/**
 * 父方看得懂的一句。
 * 措辞只说事实：这说的是「没能开工」，不是「撒谎」——provider 报错不是孩子的错。
 */
export function failureNote(failure: ChildFailure): string {
  return failure.kind === "startup"
    ? `孩子没能开工：${failure.message}`
    : `孩子这一轮以错误收尾：${failure.message}`;
}
