// C0 控制字符检测（NUL 等）：不许进 argv / 附加块 / 信箱 / 编号。
//
// 它原本住在 core/types.ts，让那个「类型口袋」多了一份运行期导出——
// 现在它是独立的一个小模块，谁要用谁直接 import 它。

/**
 * C0 控制字符（NUL 等）不许进 argv / 附加块 / 信箱 / 编号。
 * \n \t \r 放行——它们是正常的文本换行与制表。
 */
// oxlint-disable-next-line no-control-regex -- 要匹配的正是控制字符本身
const C0_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

/** 文本里有 C0 控制字符吗（\n \t \r 不算）。 */
export function hasC0(text: string): boolean {
  return C0_RE.test(text);
}
