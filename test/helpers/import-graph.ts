// 依赖方向的静态扫描器：把 src 下的 import/export 语句读成一张有向图。
//
// 只认**值**依赖：`import type` / `export type` / 全是 `type` 修饰的绑定不算边。
// 类型依赖成环不产生运行时问题（类型擦除后没有加载顺序），值依赖成环才有。
//
// 注释先抹掉再扫：文档里写着「import playbook」「sections.tools」这类词，
// 那不是依赖，是散文——留着会把散文当代码判红。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export type EdgeKind = "value" | "type";

export interface ImportEdge {
  /** 依赖方（仓库相对路径）。 */
  from: string;
  /** 被依赖方（仓库相对路径）；解析不出来的相对路径会落在这里，值为 undefined 标记。 */
  to: string | undefined;
  /** 原始 import 说明符。 */
  specifier: string;
  kind: EdgeKind;
}

/** 把注释抹成等长空格（换行保留）。字符串内容不动：`"--no-session"` 这类字面量要能扫到。 */
export function blankComments(source: string): string {
  const out = source.split("");
  let index = 0;
  /** 上一个非空白字符：用来判断 `/` 是正则字面量还是除号。 */
  let previous = "";
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to && i < out.length; i++) {
      if (out[i] !== "\n") out[i] = " ";
    }
  };
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      blank(index, end < 0 ? source.length : end);
      index = end < 0 ? source.length : end;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      blank(index, end < 0 ? source.length : end + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    if (char === "/" && startsRegexLiteral(previous)) {
      // 正则字面量：里面的引号不是字符串的开始，跳到正则结束再继续。
      index = skipRegexLiteral(source, index);
      previous = "/";
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      const quote = char;
      index += 1;
      while (index < source.length) {
        const inner = source[index]!;
        if (inner === "\\") {
          index += 2;
          continue;
        }
        if (inner === quote) {
          index += 1;
          break;
        }
        index += 1;
      }
      previous = quote;
      continue;
    }
    if (!/\s/.test(char)) previous = char;
    index += 1;
  }
  return out.join("");
}

/**
 * `/` 前面是这些字符时，它开的是正则字面量而不是除号。
 *
 * 这条启发式不处理「除法后面跟正则」的怪写法（本仓没有），只保证常见写法
 * （`= /…/g`、`replaceAll(/…/g, …)`、`(/…)/`）里的引号不被当成字符串开始——
 * 否则 `/'[^']*'/g` 这种字面量会把后面的代码当成字符串吞掉。
 */
function startsRegexLiteral(previous: string): boolean {
  if (previous === "") return true;
  return "(,=:[!&|?{};+-*%<>~^".includes(previous);
}

/** 跳过一个正则字面量（处理转义与字符类），返回结束位置。 */
function skipRegexLiteral(source: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "[") {
      inClass = true;
      index += 1;
      continue;
    }
    if (char === "]") {
      inClass = false;
      index += 1;
      continue;
    }
    if (char === "/" && !inClass) {
      index += 1;
      // 跳过正则尾部的标志位（g / i / m / s / u / y）
      while (index < source.length && /[a-z]/.test(source[index]!)) index += 1;
      return index;
    }
    index += 1;
  }
  return index;
}

/** 绑定段是不是**只有**类型（`{ type A, type B }`）。混合段算值依赖。 */
function bindingsAreTypeOnly(clause: string): boolean {
  const braces = clause.match(/\{([\s\S]*)\}/);
  if (braces === null) return false;
  const bindings = braces[1]!
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (bindings.length === 0) return false;
  return bindings.every((binding) => binding.startsWith("type "));
}

/** 一条 import/export 说明符是值依赖还是类型依赖。 */
export function kindOfClause(clause: string): EdgeKind {
  const trimmed = clause.trim();
  if (trimmed.startsWith("type ")) return "type";
  if (trimmed.startsWith("{")) return bindingsAreTypeOnly(trimmed) ? "type" : "value";
  return "value";
}

/** 把相对说明符解析成仓库相对路径；解析不出来（路径不存在）返回 undefined。 */
function resolveSpecifier(
  repoRoot: string,
  fromFile: string,
  specifier: string,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const absolute = resolve(dirname(join(repoRoot, fromFile)), specifier);
  const rel = relative(repoRoot, absolute);
  if (rel.startsWith("..")) return undefined;
  try {
    if (!statSync(join(repoRoot, rel)).isFile()) return undefined;
  } catch {
    return undefined;
  }
  return rel.split("\\").join("/");
}

/** 一个文件里的全部 import/export 依赖边。 */
export function parseImports(repoRoot: string, fromFile: string, source: string): ImportEdge[] {
  const text = blankComments(source);
  const edges: ImportEdge[] = [];
  const push = (clause: string, specifier: string): void => {
    edges.push({
      from: fromFile,
      to: resolveSpecifier(repoRoot, fromFile, specifier),
      specifier,
      kind: kindOfClause(clause),
    });
  };
  const withFrom = /(?:^|\n)\s*(import|export)\s+([\s\S]*?)\bfrom\s*["']([^"']+)["']/g;
  for (const match of text.matchAll(withFrom)) {
    push(match[2] ?? "", match[3] ?? "");
  }
  // 副作用 import（`import "./x.ts";`）没有 from 子句，也是值依赖。
  const bare = /(?:^|\n)\s*import\s*["']([^"']+)["']/g;
  for (const match of text.matchAll(bare)) {
    push("", match[1] ?? "");
  }
  // 动态 import（`import("./x.ts")`）也是值依赖。
  const dynamic = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of text.matchAll(dynamic)) {
    push("", match[1] ?? "");
  }
  return edges;
}

/** src 下的全部 .ts 文件（仓库相对路径，排序）。 */
export function listSrcFiles(repoRoot: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith(".ts")) continue;
      found.push(relative(repoRoot, full).split("\\").join("/"));
    }
  };
  walk(join(repoRoot, "src"));
  return found.sort();
}

export interface Graph {
  files: string[];
  edges: ImportEdge[];
}

/** 整棵 src 的依赖图。 */
export function buildGraph(repoRoot: string): Graph {
  const files = listSrcFiles(repoRoot);
  const edges: ImportEdge[] = [];
  for (const file of files) {
    edges.push(...parseImports(repoRoot, file, readFileSync(join(repoRoot, file), "utf8")));
  }
  return { files, edges };
}

/**
 * 依赖环（每个环列出一圈文件；找不到环返回空数组）。
 *
 * `kinds` 决定看哪类边：只看 `value` 是运行期环；带上 `type` 就是**完整图**的环
 * （类型边也算——类型环不会在运行时出事，但它说明依赖方向拧着，
 * 改动会互相牵扯，也是同一类病根）。
 */
export function findCycles(graph: Graph, kinds: readonly EdgeKind[] = ["value"]): string[][] {
  const adjacency = new Map<string, string[]>();
  for (const file of graph.files) adjacency.set(file, []);
  for (const edge of graph.edges) {
    if (!kinds.includes(edge.kind) || edge.to === undefined) continue;
    adjacency.get(edge.from)?.push(edge.to);
  }
  const cycles: string[][] = [];
  const state = new Map<string, number>();
  const stack: string[] = [];
  const visit = (node: string): void => {
    state.set(node, 1);
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) {
      const mark = state.get(next);
      if (mark === 1) {
        cycles.push([...stack.slice(stack.indexOf(next)), next]);
        continue;
      }
      if (mark === undefined) visit(next);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const file of graph.files) {
    if (state.get(file) === undefined) visit(file);
  }
  return cycles;
}

/** 依赖了某个模块的文件（任意类型的边），排序。 */
export function importersOf(graph: Graph, target: string): string[] {
  return [
    ...new Set(graph.edges.filter((edge) => edge.to === target).map((edge) => edge.from)),
  ].sort();
}
