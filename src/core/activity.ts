// 卡住判定：判「孩子什么都没在做」——宿主自愈护栏的依据。
//
// 口径要窄，两条同时成立才算停滞：
//   ① 距上次有动静（stdout 有新字节）超过阈值
//   ② 没有在飞的工具调用（工具调用的 start/end 是宿主形态，由宿主解析器数）
//
// 为什么只有两条：模型回合在飞**不能**当豁免——等首 token 那段静默本来就不在豁免里；
// 而真把「回合在飞」算豁免，会给「生成到一半卡死」留一个永远收不掉的洞。
// 上下文压缩同理——压缩期间是静默的。
// ⇒ 误杀面只剩「provider 等首 token」与「一次压缩」这两段空档，
//   所以阈值必须大于它们的耗时（默认 5 分钟）。
//
// 抓不到的：工具循环（同一个命令反复调）——孩子一直在出声，不是停滞。

/** 停滞阈值默认 5 分钟 */
export const DEFAULT_STALL_MS = 5 * 60_000;

/** 护栏的检查间隔（秒级问一次就够——阈值本身是分钟量级） */
export const STALL_CHECK_INTERVAL_MS = 1_000;

export class ChildActivityTracker {
  #lastActivityAt: number;
  readonly #now: () => number;
  /** 在飞的工具调用数——宿主形态：由宿主解析器数，core 不认识工具事件的形状。 */
  readonly #openTools: () => number;

  constructor(now: () => number = Date.now, openTools: () => number = () => 0) {
    this.#now = now;
    this.#openTools = openTools;
    this.#lastActivityAt = now();
  }

  /** 喂一段 stdout 增量（有字节就是动静）。 */
  push(_chunk: string): void {
    this.#lastActivityAt = this.#now();
  }

  /** 两条都成立 ⇒ 孩子什么都没在做 */
  isStalled(now: number, thresholdMs: number): boolean {
    if (this.#openTools() > 0) return false;
    return now - this.#lastActivityAt >= thresholdMs;
  }

  /** 在飞的工具调用数——诊断用 */
  get openTools(): number {
    return this.#openTools();
  }
}
