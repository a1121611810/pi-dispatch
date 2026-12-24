// 省略文件时，按格式在主目录里自动找最近一次会话。
//
// 只做定位：返回交给 session-audit 的原始输入（文件或会话目录），不解析内容。
// 失败一律返回 null，由 CLI 统一给退出码 2 和搜索根目录提示。
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export type DiscoverFormat =
  | "codex"
  | "claude"
  | "pi"
  | "pi-session"
  | "kimi"
  | "minimax"
  | "omp"
  | "opencode";

export type DiscoverOptions = { home: string; cwd: string };
export type DiscoveredSession = { target: string };

type Candidate = { target: string; mtime: number };

/**
 * Claude Code 的项目目录名：cwd 里每个非字母数字字符都换成一个横线。
 * 例：`/a/b/.config/c` → `-a-b--config-c`。
 */
export function claudeSlug(cwd: string): string {
  return cwd.replaceAll(/[^A-Za-z0-9]/g, "-");
}

function readDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
}

function newest(candidates: Candidate[]): DiscoveredSession | null {
  candidates.sort((a, b) => b.mtime - a.mtime);
  const best = candidates[0];
  return best === undefined ? null : { target: best.target };
}

function isClaudeMain(relativePath: string): boolean {
  const segments = relativePath.split("/");
  const base = segments[segments.length - 1] ?? "";
  return !segments.includes("subagents") && !base.startsWith("agent-");
}

/** 递归收集 `*.jsonl`，最多下钻 maxDepth 层（根目录算 0）。 */
function scan(
  root: string,
  maxDepth = Number.POSITIVE_INFINITY,
  accept?: (relativePath: string, name: string) => boolean,
): Candidate[] {
  const out: Candidate[] = [];
  const walk = (dir: string, relative: string, depth: number): void => {
    for (const name of readDir(dir)) {
      const full = join(dir, name);
      const relativePath = relative === "" ? name : `${relative}/${name}`;
      let info;
      try {
        info = statSync(full);
      } catch {
        continue;
      }
      if (info.isDirectory()) {
        if (depth < maxDepth) walk(full, relativePath, depth + 1);
      } else if (
        info.isFile() &&
        name.endsWith(".jsonl") &&
        (accept === undefined || accept(relativePath, name))
      ) {
        out.push({ target: full, mtime: info.mtimeMs });
      }
    }
  };
  walk(root, "", 0);
  return out;
}

function kimiSessions(home: string): Candidate[] {
  const out: Candidate[] = [];
  const roots = [join(home, ".kimi-code", "sessions"), join(home, ".kimi", "sessions")];
  for (const root of roots) {
    for (const bucket of readDir(root)) {
      const bucketDir = join(root, bucket);
      let bucketInfo;
      try {
        bucketInfo = statSync(bucketDir);
      } catch {
        continue;
      }
      if (!bucketInfo.isDirectory()) continue;
      for (const entry of readDir(bucketDir)) {
        if (!entry.startsWith("session_")) continue;
        const sessionDir = join(bucketDir, entry);
        out.push({ target: sessionDir, mtime: mtimeMs(sessionDir) });
      }
    }
  }
  return out;
}

function minimaxSessions(root: string): Candidate[] {
  const out: Candidate[] = [];
  const walk = (dir: string, depth: number): void => {
    for (const base of readDir(dir)) {
      const visible = !base.startsWith(".");
      if (!visible) continue;
      const full = join(dir, base);
      const nextDepth = depth + 1;
      if (nextDepth === 4) {
        out.push({ target: full, mtime: mtimeMs(full) });
      } else {
        walk(full, nextDepth);
      }
    }
  };
  walk(root, 0);
  return out;
}

/** 某格式在省略文件时搜索的根目录（或根目录说明文本）。 */
export function sessionSearchRoot(format: DiscoverFormat, home: string, cwd: string): string {
  if (format === "codex") return join(home, ".codex", "sessions");
  if (format === "claude") return join(home, ".claude", "projects", claudeSlug(cwd));
  if (format === "pi-session") return join(home, ".pi", "agent", "sessions", claudeSlug(cwd));
  if (format === "kimi")
    return [join(home, ".kimi-code", "sessions"), join(home, ".kimi", "sessions")].join(" 或 ");
  if (format === "minimax") return join(home, ".minimax", "v2", "sessions");
  if (format === "omp") return join(home, ".omp", "agent", "sessions");
  if (format === "opencode") return join(home, ".local", "share", "opencode", "opencode.db");
  return join(home, ".pi", "agent", "sessions");
}

export function discoverLatestSession(
  format: DiscoverFormat,
  opts: DiscoverOptions,
): DiscoveredSession | null {
  const { home, cwd } = opts;
  if (format === "codex") return newest(scan(sessionSearchRoot(format, home, cwd)));
  if (format === "claude") {
    // shortcut: 只按 claudeSlug(cwd) 精确找目录；cwd 含非 ASCII 字符时真实目录名
    // 可能与本机 slug 规则不同，这里直接返回 null（CLI 退 2 提示显式传文件），
    // 不做模糊匹配。等确认更多 harness 的 slug 变体或需要模糊回退时再升级。
    const root = sessionSearchRoot(format, home, cwd);
    return newest(scan(root, 2, (relativePath) => isClaudeMain(relativePath)));
  }
  if (format === "pi-session") {
    // 只扫当前 cwd 的分桶，绝不回退全局扫最新（否则会审到别的项目会话）。
    const bucket = sessionSearchRoot(format, home, cwd);
    if (!existsSync(bucket)) return null;
    return newest(scan(bucket));
  }
  if (format === "kimi") return newest(kimiSessions(home));
  if (format === "minimax")
    return newest(minimaxSessions(join(home, ".minimax", "v2", "sessions")));
  if (format === "omp") return newest(scan(join(home, ".omp", "agent", "sessions"), 2));
  if (format === "opencode")
    return { target: join(home, ".local", "share", "opencode", "opencode.db") };
  return null;
}
