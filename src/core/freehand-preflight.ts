import { execFile as nodeExecFile } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { Socket } from "node:net";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";

export interface FreehandPreflightConfig {
  executable: string;
  envAllow: string[];
  freehandHome?: string;
  /** 相对路径 executable 与相对 PATH 条目以此为基准（会话钉死 cwd）。 */
  sessionCwd?: string;
}

export type PreflightResult =
  | { ok: true; executablePath: string; cached?: boolean }
  | { ok: false; reason: string };

export interface FreehandPreflightIo {
  resolveExecutable?: (
    executable: string,
    env: NodeJS.ProcessEnv,
    baseCwd?: string,
  ) => string | undefined;
  isExecutableFile?: (path: string) => boolean;
  execFile?: (
    file: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv; timeoutMs: number },
  ) => Promise<{ stdout: string; stderr?: string }>;
  readConfigText?: (path: string) => string | undefined;
  tcpConnect?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => number;
}

export interface FreehandPreflightOptions {
  totalBudgetMs?: number;
  p2TimeoutMs?: number;
  p4TimeoutMs?: number;
  p2SuccessTtlMs?: number;
  p2FailureTtlMs?: number;
  p4SuccessTtlMs?: number;
  p4FailureTtlMs?: number;
}

/** 严格解析本机 loopback HTTP api_base；非 loopback（远端/非 http）返回 undefined。 */
export function parseLoopbackApiBase(
  value: unknown,
): { host: "127.0.0.1" | "localhost"; port: number } | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:") return undefined;
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return undefined;
  if (url.username || url.password) return undefined;
  const port = url.port ? Number(url.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host: url.hostname, port };
}

/** P2 --help 旗标检查：-p 或 --print、--json、--effort。 */
export function hasRequiredFreehandFlags(helpText: string): boolean {
  const hasPrint = /(?:^|[\s,[(])-p(?:$|[\s,\])])/.test(helpText) || /--print\b/.test(helpText);
  return hasPrint && /--json\b/.test(helpText) && /--effort\b/.test(helpText);
}

export function hasVersionNumber(text: string): boolean {
  return /\d+\.\d+(?:\.\d+)?/.test(text);
}

/** P3 config.json 纯判定：文件不存在放行；存在须对象且 model 非空字符串（本次显式传 model 可豁免空 model）。 */
export function evaluateFreehandConfigText(
  text: string | undefined,
  explicitModel?: string,
): { ok: true; apiBase?: string } | { ok: false; reason: string } {
  if (text === undefined) return { ok: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      reason: `Freehand config.json 损坏：${(error as Error).message.slice(0, 80)}`,
    };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Freehand config.json 不是 JSON 对象" };
  }
  const obj = parsed as Record<string, unknown>;
  const hasExplicitModel = typeof explicitModel === "string" && explicitModel.trim() !== "";
  if (
    "model" in obj &&
    !hasExplicitModel &&
    (typeof obj.model !== "string" || obj.model.trim() === "")
  ) {
    return { ok: false, reason: "Freehand config.json 的 model 为空或不是字符串" };
  }
  return {
    ok: true,
    ...(typeof obj.api_base === "string" ? { apiBase: obj.api_base } : {}),
  };
}

/** 构造预检用的最小环境：PATH/HOME/TMPDIR/基础 locale + FREEHAND_HOME + envAllow 白名单变量。 */
export function preflightEnv(
  baseEnv: NodeJS.ProcessEnv,
  envAllow: readonly string[],
  freehandHome?: string,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const names = new Set([
    "PATH",
    "HOME",
    "USER",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "SYSTEMROOT",
    "FREEHAND_HOME",
    ...envAllow,
  ]);
  for (const name of names) {
    const value = baseEnv[name];
    if (value !== undefined) out[name] = value;
  }
  if (freehandHome !== undefined) out.FREEHAND_HOME = freehandHome;
  return out;
}

export function freehandConfigDir(
  baseEnv: NodeJS.ProcessEnv,
  homeDir = homedir(),
  explicitHome?: string,
): string {
  const home = explicitHome ?? baseEnv.FREEHAND_HOME;
  return home && home.trim() !== "" ? home : join(homeDir, ".freehand");
}

export function canonicalExecutablePath(path: string, baseCwd = process.cwd()): string {
  const absolute = isAbsolute(path) ? path : resolve(baseCwd, path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

export function defaultResolveExecutable(
  executable: string,
  env: NodeJS.ProcessEnv,
  baseCwd = process.cwd(),
): string | undefined {
  if (executable.includes("/")) {
    const candidate = isAbsolute(executable) ? executable : resolve(baseCwd, executable);
    try {
      accessSync(candidate, constants.X_OK);
      if (!statSync(candidate).isFile()) return undefined;
      return canonicalExecutablePath(candidate, baseCwd);
    } catch {
      return undefined;
    }
  }
  for (const dir of (env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const baseDir = isAbsolute(dir) ? dir : resolve(baseCwd, dir);
    const candidate = join(baseDir, executable);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return canonicalExecutablePath(candidate, baseCwd);
    } catch {
      // 继续找下一个 PATH 目录
    }
  }
  return undefined;
}

function defaultIsExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function defaultExecFile(
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ stdout: string; stderr?: string }> {
  return new Promise((resolvePromise, reject) => {
    nodeExecFile(
      file,
      args,
      {
        env: options.env,
        timeout: options.timeoutMs,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      },
      (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
        if (error) reject(error);
        else resolvePromise({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

function defaultReadConfigText(path: string): string | undefined {
  try {
    const info = statSync(path);
    if (!info.isFile()) throw new Error("config.json 不是普通文件");
    if (info.size > 1024 * 1024) throw new Error("config.json 超过 1MiB");
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function defaultTcpConnect(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = new Socket();
    socket.once("connect", () => {
      socket.destroy();
      resolvePromise(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolvePromise(false);
    });
    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      resolvePromise(false);
    });
    socket.connect(port, host);
  });
}

interface CacheEntry<T> {
  at: number;
  value: T;
}

/**
 * P1–P4 Freehand 本体预检器（带 TTL 缓存、singleflight 与 ≤4s 总预算）。
 * 完全不看任务参数是否兼容——参数跳过绝不进入预检失败判据。
 */
export function createFreehandPreflighter(
  config: FreehandPreflightConfig | (() => FreehandPreflightConfig),
  io: FreehandPreflightIo = {},
  opts: FreehandPreflightOptions = {},
): {
  preflight: (explicitModel?: string) => Promise<PreflightResult>;
  clearCache: () => void;
  lastResult: () => PreflightResult | undefined;
} {
  const env = io.env || process.env;
  const homeDir = io.homeDir || homedir();
  const now = io.now || Date.now;
  const resolveExecutable = io.resolveExecutable || defaultResolveExecutable;
  const isExecutableFile = io.isExecutableFile || defaultIsExecutableFile;
  const execFile = io.execFile || defaultExecFile;
  const readConfigText = io.readConfigText || defaultReadConfigText;
  const tcpConnect = io.tcpConnect || defaultTcpConnect;
  const budgetMs = Math.min(opts.totalBudgetMs ?? 4000, 4000);
  const p2TimeoutMs = Math.min(opts.p2TimeoutMs ?? 3000, 3000);
  const p4TimeoutMs = Math.min(opts.p4TimeoutMs ?? 500, 500);
  const p2OkTtl = opts.p2SuccessTtlMs ?? 60_000;
  const p2FailTtl = opts.p2FailureTtlMs ?? 10_000;
  const p4OkTtl = opts.p4SuccessTtlMs ?? 15_000;
  const p4FailTtl = opts.p4FailureTtlMs ?? 5_000;

  type P2Result = { ok: true } | { ok: false; reason: string };
  const p2Cache = new Map<string, CacheEntry<P2Result>>();
  const p4Cache = new Map<string, CacheEntry<boolean>>();
  const inflight = new Map<string, Promise<PreflightResult>>();
  let lastPreflightResult: PreflightResult | undefined;

  const runP2 = async (executablePath: string, probeEnv: NodeJS.ProcessEnv): Promise<P2Result> => {
    const key = `${executablePath}\n${Object.entries(probeEnv)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n")}`;
    const cached = p2Cache.get(key);
    const current = now();
    if (cached && current - cached.at < (cached.value.ok ? p2OkTtl : p2FailTtl)) {
      return cached.value;
    }
    const deadline = now() + p2TimeoutMs;
    try {
      const versionOut = await execFile(executablePath, ["--version"], {
        env: probeEnv,
        timeoutMs: Math.max(1, Math.min(p2TimeoutMs, deadline - now())),
      });
      if (!hasVersionNumber(versionOut.stdout)) {
        const fail = { ok: false, reason: "Freehand --version 无版本号或执行失败" };
        p2Cache.set(key, { at: now(), value: fail });
        return fail;
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        const fail = { ok: false, reason: "Freehand --version/--help 超时" };
        p2Cache.set(key, { at: now(), value: fail });
        return fail;
      }
      const helpOut = await execFile(executablePath, ["--help"], {
        env: probeEnv,
        timeoutMs: remaining,
      });
      if (!hasRequiredFreehandFlags(helpOut.stdout)) {
        const fail = {
          ok: false,
          reason: "Freehand --help 缺少 -p/--print、--json 或 --effort 旗标",
        };
        p2Cache.set(key, { at: now(), value: fail });
        return fail;
      }
      const ok = { ok: true } as const;
      p2Cache.set(key, { at: now(), value: ok });
      return ok;
    } catch (error) {
      const stderrRaw = (error as { stderr?: unknown } | null)?.stderr;
      const stderrText =
        typeof stderrRaw === "string"
          ? stderrRaw.trim().replaceAll(/\s+/g, " ").slice(0, 120)
          : stderrRaw !== undefined
            ? String(stderrRaw).trim().slice(0, 120)
            : "";
      const baseMsg = error instanceof Error ? error.message : String(error);
      const shortMsg = stderrText
        ? `${baseMsg.slice(0, 60)} stderr: ${stderrText}`.slice(0, 160)
        : baseMsg.slice(0, 120);
      const fail = {
        ok: false,
        reason: `Freehand --version/--help 异常：${shortMsg}`,
      };
      p2Cache.set(key, { at: now(), value: fail });
      return fail;
    }
  };

  const checkP4 = async (loopback: {
    host: "127.0.0.1" | "localhost";
    port: number;
  }): Promise<boolean> => {
    const key = `${loopback.host}:${loopback.port}`;
    const cached = p4Cache.get(key);
    if (cached && now() - cached.at < (cached.value ? p4OkTtl : p4FailTtl)) return cached.value;
    const ok = await tcpConnect(loopback.host, loopback.port, p4TimeoutMs).catch(() => false);
    p4Cache.set(key, { at: now(), value: ok });
    return ok;
  };

  const runInner = async (explicitModel?: string): Promise<PreflightResult> => {
    const cfg = typeof config === "function" ? config() : config;
    const probeEnv = preflightEnv(env, cfg.envAllow, cfg.freehandHome);
    const baseCwd = cfg.sessionCwd ?? process.cwd();
    const foundExecutable = resolveExecutable(cfg.executable, probeEnv, baseCwd);
    const executablePath = foundExecutable
      ? canonicalExecutablePath(foundExecutable, baseCwd)
      : undefined;
    if (!executablePath || !isExecutableFile(executablePath)) {
      return { ok: false, reason: `Freehand executable 不存在或不可执行：${cfg.executable}` };
    }
    const p2 = await runP2(executablePath, probeEnv);
    if (!p2.ok) return { ok: false, reason: p2.reason };

    let configText: string | undefined;
    try {
      configText = readConfigText(
        join(freehandConfigDir(env, homeDir, cfg.freehandHome), "config.json"),
      );
    } catch (error) {
      return { ok: false, reason: `读取 Freehand config.json 失败：${(error as Error).message}` };
    }
    const p3 = evaluateFreehandConfigText(configText, explicitModel);
    if (!p3.ok) return { ok: false, reason: p3.reason };

    const loopback = parseLoopbackApiBase(p3.apiBase);
    if (loopback) {
      const connected = await checkP4(loopback);
      if (!connected) {
        return {
          ok: false,
          reason: `Freehand 本机模型服务不可达（${loopback.host}:${loopback.port}）`,
        };
      }
    }
    return { ok: true, executablePath };
  };

  return {
    preflight(explicitModel?: string): Promise<PreflightResult> {
      const cfg = typeof config === "function" ? config() : config;
      const key = JSON.stringify([
        cfg.executable,
        cfg.freehandHome ?? env.FREEHAND_HOME ?? "",
        cfg.envAllow,
        explicitModel || "",
      ]);
      const existing = inflight.get(key);
      if (existing) return existing;
      let timer: NodeJS.Timeout | undefined;
      const work = new Promise<PreflightResult>((resolvePromise) => {
        timer = setTimeout(() => {
          resolvePromise({ ok: false, reason: `Freehand 预检超时（>${budgetMs}ms）` });
        }, budgetMs);
        timer.unref();
        runInner(explicitModel).then(resolvePromise, (error) =>
          resolvePromise({
            ok: false,
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
      }).finally(() => {
        if (timer) clearTimeout(timer);
      });
      inflight.set(key, work);
      void work.then((r) => {
        lastPreflightResult = r;
        if (inflight.get(key) === work) inflight.delete(key);
      });
      return work;
    },
    clearCache(): void {
      p2Cache.clear();
      p4Cache.clear();
    },
    lastResult(): PreflightResult | undefined {
      return lastPreflightResult;
    },
  };
}
