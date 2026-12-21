// AST 结构化重写：纯函数，碰不到盘。
//
// ast-grep 的 JS API 不自动替换替换文本里的元变量（ast-grep#1172）——`node.replace(out)`
// 原样写入 out 字符串；元变量要自己用 node.getMatch("X")?.text() 拼进去。
// 写回后重新 parse 一遍：结果有 ERROR 节点就拒绝（验红闸），不许把坏语法落盘。
import { Lang, parse, type Edit, type SgNode } from "@ast-grep/napi";

export interface RewriteOp {
  /** ast-grep 模式（`$X` 元变量）。 */
  readonly pat: string;
  /** 替换文本；`$X` 用命中节点的文本代入；空串 = 删除节点。 */
  readonly out: string;
}

export type RewriteFailure = "no-match" | "pattern-invalid" | "ambiguous" | "parse-error";

export type RewriteResult =
  | { readonly ok: true; readonly text: string; readonly replaced: number }
  | { readonly ok: false; readonly reason: RewriteFailure; readonly detail: string };

/** 子树里有没有 tree-sitter 的 ERROR 节点（解析失败的事实，不看措辞）。 */
function hasError(root: SgNode): boolean {
  return root.findAll({ rule: { kind: "ERROR" } }).length > 0;
}

/**
 * pattern 能不能编译成 ast-grep 模式。
 *
 * napi 对非法 pattern 不抛错——findAll 静默返回 0 命中，跟「合法但没匹配」长得一样。
 * 所以自己判：把元变量换成合法标识符（ast-grep 内部也是这么干的），单独 parse 一遍，
 * 出 ERROR 就是编不出来。
 */
export function patternIsValid(lang: Lang, pattern: string): boolean {
  if (pattern.trim() === "") return false;
  const placeholder = pattern.replaceAll(
    /\$\$\$|\$\$|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_m, name?: string) => (name ? `µ${name}` : "µ"),
  );
  try {
    const root = parse(lang, placeholder).root();
    return root.text().trim() !== "" && !hasError(root);
  } catch {
    return false;
  }
}

function matchText(node: SgNode, name: string): string {
  const matched = node.getMatch(name);
  if (matched === null) return "";
  return matched.text();
}

/** 把 out 里的 $NAME 换成命中节点该元变量的文本；截不到的当空串（验红闸会兜住坏语法）。 */
export function fillMetavars(node: SgNode, out: string): string {
  return out.replaceAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => matchText(node, name));
}

/**
 * 对一段文本执行一批重写。
 *
 * 语义：
 *   - pattern 编不出来 ⇒ pattern-invalid；
 *   - 所有 op 加起来零命中 ⇒ no-match；
 *   - 两个编辑区间相交 ⇒ ambiguous（拒绝猜谁的优先级）；
 *   - 写回后重新 parse 出 ERROR ⇒ parse-error（校验闸）；
 *   - identity rewrite（out 拼出来跟原节点一字不差）也计入 replaced——不静默跳过。
 */
export function rewriteText(lang: Lang, text: string, ops: readonly RewriteOp[]): RewriteResult {
  if (ops.length === 0) {
    return { ok: false, reason: "no-match", detail: "没有给出 ops" };
  }
  for (const op of ops) {
    if (!patternIsValid(lang, op.pat)) {
      return { ok: false, reason: "pattern-invalid", detail: `pattern 编译失败：${op.pat}` };
    }
  }
  const root = parse(lang, text).root();
  const edits: Edit[] = [];
  let replaced = 0;
  for (const op of ops) {
    for (const node of root.findAll(op.pat)) {
      edits.push(node.replace(fillMetavars(node, op.out)));
      replaced += 1;
    }
  }
  if (replaced === 0) {
    return { ok: false, reason: "no-match", detail: "pattern 没有命中任何节点" };
  }
  const overlapping = edits.some((edit, index) =>
    edits
      .slice(index + 1)
      .some((other) => edit.startPos < other.endPos && other.startPos < edit.endPos),
  );
  if (overlapping) {
    return { ok: false, reason: "ambiguous", detail: "两个编辑区间相交" };
  }
  const nextText = root.commitEdits(edits);
  const nextRoot = parse(lang, nextText).root();
  if (hasError(nextRoot)) {
    return { ok: false, reason: "parse-error", detail: "重写结果解析出 ERROR 节点" };
  }
  return { ok: true, text: nextText, replaced };
}
