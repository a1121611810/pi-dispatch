// 路径解析：文件 / 目录 / glob → 支持重写的文件清单。
//
// 规矩：
//   - cwd 之外的路径（绝对路径或 ../ 逃逸）一律拒绝；
//   - git 仓库走 `git ls-files --exclude-standard`（天然 gitignore 感知）；非 git 目录回落手走，
//     自己读 .gitignore（常见通配符 + 取反规则）；glob 匹配用 node 内建的 path.matchesGlob；
//   - 扫描有上限（目录条目数 / 文件数），超了报错，不静默截断。
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, matchesGlob, relative, resolve, sep } from "node:path";

import { Lang } from "@ast-grep/napi";

const EXT_LANGS: Record<string, Lang> = {
  ".ts": Lang.TypeScript,
  ".mts": Lang.TypeScript,
  ".cts": Lang.TypeScript,
  ".tsx": Lang.Tsx,
  ".js": Lang.JavaScript,
  ".mjs": Lang.JavaScript,
  ".cjs": Lang.JavaScript,
  ".jsx": Lang.JavaScript,
  ".css": Lang.Css,
  ".html": Lang.Html,
  ".htm": Lang.Html,
};

/** 扩展名 → ast-grep 语言；不认识的返回 undefined。 */
export function langOfPath(path: string): Lang | undefined {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return undefined;
  return EXT_LANGS[path.slice(dot).toLowerCase()];
}

const GLOB_META = /[*?{}[\]]/;

/** 这段路径像不像 glob（带通配符）。 */
export function isGlob(pattern: string): boolean {
  return GLOB_META.test(pattern);
}

interface IgnoreRule {
  readonly base: string;
  readonly negate: boolean;
  readonly dirOnly: boolean;
  readonly pattern: string;
}

/** 一行 .gitignore → 规则；注释与空行返回 undefined。 */
export function parseIgnoreLine(line: string, base: string): IgnoreRule | undefined {
  let text = line.replace(/\r$/, "").trim();
  if (text === "" || text.startsWith("#")) return undefined;
  let negate = false;
  if (text.startsWith("!")) {
    negate = true;
    text = text.slice(1);
  }
  let dirOnly = false;
  if (text.endsWith("/")) {
    dirOnly = true;
    text = text.slice(0, -1);
  }
  let anchored = false;
  if (text.startsWith("/")) {
    anchored = true;
    text = text.slice(1);
  } else if (text.includes("/")) {
    anchored = true;
  }
  if (text === "") return undefined;
  const pattern = anchored ? text : `**/${text}`;
  return { base, negate, dirOnly, pattern };
}

/** 读一个目录的 .gitignore 并追加规则。 */
function loadIgnoreFile(dirAbs: string, base: string, rules: IgnoreRule[]): void {
  const file = resolve(dirAbs, ".gitignore");
  if (!existsSync(file)) return;
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    const rule = parseIgnoreLine(line, base);
    if (rule) rules.push(rule);
  }
}

/** 路径（相对 cwd，posix）在现有规则下是否被忽略；后匹配的规则覆盖先匹配的（取反生效）。 */
export function isIgnored(relPath: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.base !== "") {
      if (!relPath.startsWith(`${rule.base}/`)) continue;
    }
    const local = rule.base === "" ? relPath : relPath.slice(rule.base.length + 1);
    if (matchesRule(local, isDir, rule)) ignored = !rule.negate;
  }
  return ignored;
}

function matchesRule(local: string, isDir: boolean, rule: IgnoreRule): boolean {
  if (rule.dirOnly) {
    // 目录规则：路径本身是目录命中，或它的任一层祖先目录命中
    const parts = local.split("/");
    const limit = isDir ? parts.length : parts.length - 1;
    return parts
      .slice(0, limit)
      .some((_, index) => matchesGlob(parts.slice(0, index + 1).join("/"), rule.pattern));
  }
  return matchesGlob(local, rule.pattern);
}

export const MAX_SCAN_ENTRIES = 100_000;

interface WalkOk {
  readonly ok: true;
  readonly files: string[];
}
interface WalkErr {
  readonly ok: false;
  readonly message: string;
}

/** 手走目录：应用 .gitignore，跳过 .git 与符号链接；条目数撞上限就报错。 */
export function walkFiles(root: string, maxEntries: number = MAX_SCAN_ENTRIES): WalkOk | WalkErr {
  const files: string[] = [];
  const rules: IgnoreRule[] = [];
  let visited = 0;
  const walk = (dirAbs: string, base: string): boolean => {
    loadIgnoreFile(dirAbs, base, rules);
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > maxEntries) return false;
      if (entry.name === ".git") continue;
      if (entry.isSymbolicLink()) continue;
      const rel = base === "" ? entry.name : `${base}/${entry.name}`;
      if (entry.isDirectory()) {
        if (isIgnored(rel, true, rules)) continue;
        if (!walk(resolve(dirAbs, entry.name), rel)) return false;
      } else if (entry.isFile()) {
        if (isIgnored(rel, false, rules)) continue;
        files.push(rel);
      }
    }
    return true;
  };
  if (!walk(root, "")) {
    return { ok: false, message: `目录扫描超过上限 ${maxEntries} 个条目` };
  }
  return { ok: true, files: files.sort() };
}

/** git 仓库里的文件清单（gitignore 感知由 git 自己判）；不是 git 仓库返回 undefined。 */
function gitFiles(root: string): string[] | undefined {
  let out = "";
  try {
    out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: Number.MAX_SAFE_INTEGER,
    });
  } catch {
    return undefined;
  }
  return out.split("\0").filter((name) => name !== "");
}

export type ResolveFailure =
  | "outside-cwd"
  | "not-found"
  | "unsupported"
  | "too-many-files"
  | "scan-limit";

export type ResolveResult =
  | { readonly ok: true; readonly files: string[] }
  | { readonly ok: false; readonly reason: ResolveFailure; readonly message: string };

/**
 * 把 paths 参数解析成去重排序的文件清单（cwd 相对、posix 分隔）。
 * 文件直给按原样收；目录与 glob 展开时只收支持的语言文件（gitignore 忽略掉的不算）。
 */
export function resolveTargets(
  cwd: string,
  patterns: readonly string[],
  maxFiles: number,
  maxScanEntries: number = MAX_SCAN_ENTRIES,
): ResolveResult {
  const root = resolve(cwd);
  const seen = new Set<string>();
  let universe: string[] | undefined;
  let universeError: string | undefined;
  const listUniverse = (): string[] => {
    if (universe !== undefined) return universe;
    const git = gitFiles(root);
    if (git !== undefined) {
      if (git.length > maxScanEntries) {
        universeError = `目录扫描超过上限 ${maxScanEntries} 个条目`;
        universe = [];
        return universe;
      }
      universe = git.filter((rel) => {
        try {
          return lstatSync(resolve(root, rel)).isFile();
        } catch {
          return false;
        }
      });
      return universe;
    }
    const walked = walkFiles(root, maxScanEntries);
    if (!walked.ok) {
      universeError = walked.message;
      universe = [];
      return universe;
    }
    universe = walked.files;
    return universe;
  };

  for (const raw of patterns) {
    const pattern = raw.trim();
    if (pattern === "") {
      return { ok: false, reason: "not-found", message: "空路径" };
    }
    const abs = resolve(root, pattern);
    const rel = relative(root, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return { ok: false, reason: "outside-cwd", message: `路径在 cwd 之外：${raw}` };
    }
    const relPosix = rel.split(sep).join("/");
    if (isGlob(pattern)) {
      const all = listUniverse();
      if (universeError !== undefined) {
        return { ok: false, reason: "scan-limit", message: universeError };
      }
      const matched = all.filter(
        (file) => matchesGlob(file, relPosix) && langOfPath(file) !== undefined,
      );
      if (matched.length === 0) {
        return { ok: false, reason: "not-found", message: `glob 没有命中支持的文件：${raw}` };
      }
      for (const file of matched) seen.add(file);
      continue;
    }
    if (!existsSync(abs)) {
      return { ok: false, reason: "not-found", message: `路径不存在：${raw}` };
    }
    const info = statSync(abs);
    if (info.isDirectory()) {
      const all = listUniverse();
      if (universeError !== undefined) {
        return { ok: false, reason: "scan-limit", message: universeError };
      }
      const prefix = relPosix === "" ? "" : `${relPosix}/`;
      const matched = all.filter(
        (file) => file.startsWith(prefix) && langOfPath(file) !== undefined,
      );
      if (matched.length === 0) {
        return { ok: false, reason: "not-found", message: `目录里没有支持的文件：${raw}` };
      }
      for (const file of matched) seen.add(file);
      continue;
    }
    if (langOfPath(relPosix) === undefined) {
      return { ok: false, reason: "unsupported", message: `不支持的文件类型：${raw}` };
    }
    if (!info.isFile()) {
      return { ok: false, reason: "unsupported", message: `不是普通文件或目录：${raw}` };
    }
    seen.add(relPosix);
  }

  const files = [...seen].sort();
  if (files.length > maxFiles) {
    return {
      ok: false,
      reason: "too-many-files",
      message: `目标文件 ${files.length} 个，超过 maxFiles=${maxFiles}`,
    };
  }
  return { ok: true, files };
}
