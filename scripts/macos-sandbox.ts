#!/usr/bin/env node
// macOS Seatbelt 沙箱包装器：默认把 `pnpm test` 放进一次性仓库副本里跑。
// 宿主仓库只读（profile 里拒读也拒写），所有写入都落在 <SB> 下，跑完清理。
// 非 macOS 或已在沙箱内（PD_SEATBELT_ACTIVE=1）时直接跑内层命令，不嵌套。
import { spawn, spawnSync } from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import { constants } from "node:fs";
import {
  accessSync,
  chmodSync,
  cpSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { darwinUserTempDir } from "./prepush-breakpoints.ts";
import { scrubbedEnv } from "./test-env.ts";
import { isDirectInvocation } from "./test.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const DEFAULT_TIMEOUT_MS = 300000;
const MODEL_AUTH_TIMEOUT_MS = 1200000;
const DEFAULT_MAX_DISK_MB = 4096;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const DAY_MS = 24 * 3600 * 1000;

const SCRIPTS_TEST_TS = fileURLToPath(new URL("./test.ts", import.meta.url));

export interface ParsedSandboxArgs {
  keep: boolean;
  allowNet: boolean;
  withModelAuth: boolean;
  timeoutMs: number;
  maxDiskMb: number;
  testMode: boolean;
  passthrough: string[];
  innerCmd: string[];
}

function positiveInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export function parseSandboxArgs(argv: string[]): ParsedSandboxArgs | { error: string } {
  if (argv.includes("--test") && argv.includes("--")) {
    return { error: "--test 与 -- 不能同时使用" };
  }
  let keep = false;
  let allowNet = false;
  let withModelAuth = false;
  let timeoutExplicit = false;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let maxDiskMb = DEFAULT_MAX_DISK_MB;
  let testMode = false;
  const passthrough: string[] = [];
  let innerAfterDash: string[] | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      innerAfterDash = argv.slice(i + 1);
      break;
    }
    if (arg === "--test") {
      testMode = true;
      continue;
    }
    if (arg === "--keep") {
      keep = true;
      continue;
    }
    if (arg === "--allow-net") {
      allowNet = true;
      continue;
    }
    if (arg === "--with-model-auth") {
      withModelAuth = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (flag === "--timeout-ms" || flag === "--max-disk-mb") {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      const n = positiveInt(value);
      if (n === undefined) return { error: `${flag} 需要正整数，收到 ${String(value)}` };
      if (flag === "--timeout-ms") {
        timeoutMs = n;
        timeoutExplicit = true;
      } else maxDiskMb = n;
      continue;
    }
    if (testMode) {
      passthrough.push(arg);
      continue;
    }
    return { error: `通用模式只接受 wrapper 旗标与 -- <内层命令>，多余参数：${arg}` };
  }

  if (withModelAuth && allowNet) {
    return {
      error: "--with-model-auth 与 --allow-net 不能同时使用（模型凭据沙箱只走本机 loopback）",
    };
  }
  if (withModelAuth && !timeoutExplicit) timeoutMs = MODEL_AUTH_TIMEOUT_MS;

  if (testMode) {
    return {
      keep,
      allowNet,
      withModelAuth,
      timeoutMs,
      maxDiskMb,
      testMode,
      passthrough,
      innerCmd: [process.execPath, SCRIPTS_TEST_TS, ...passthrough],
    };
  }
  const innerCmd =
    innerAfterDash !== undefined && innerAfterDash.length > 0
      ? innerAfterDash
      : [process.execPath, SCRIPTS_TEST_TS];
  return { keep, allowNet, withModelAuth, timeoutMs, maxDiskMb, testMode, passthrough, innerCmd };
}

export interface SeatbeltProfileInput {
  sbRoot: string;
  hostRepo: string;
  realHome: string;
  allowNetwork: boolean;
}

export function buildSeatbeltProfile(input: SeatbeltProfileInput): string {
  const sb = JSON.stringify(input.sbRoot);
  const repo = JSON.stringify(input.hostRepo);
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* (subpath ${sb}) (literal "/dev/null") (literal "/dev/ptmx") (regex #"^/dev/tty"))`,
    "(deny network*)",
    '(allow network-inbound (local ip "localhost:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
    '(allow network-bind (local ip "localhost:*"))',
  ];
  if (input.allowNetwork) lines.push("(allow network-outbound)");
  lines.push(
    `(deny file-read* (subpath ${repo}))`,
    `(deny file-read* (subpath ${JSON.stringify(`${input.realHome}/.ssh`)}))`,
    `(deny file-read* (subpath ${JSON.stringify(`${input.realHome}/.aws`)}))`,
    `(deny file-read* (subpath ${JSON.stringify(`${input.realHome}/.gnupg`)}))`,
    `(deny file-read* (subpath ${JSON.stringify(`${input.realHome}/.pi`)}))`,
    `(deny file-read* (subpath ${JSON.stringify(`${input.realHome}/.config/alma`)}))`,
    `(deny file-read* (subpath ${JSON.stringify(`${input.realHome}/Library/Keychains`)}))`,
    '(allow process-exec (with no-sandbox) (literal "/bin/ps"))',
  );
  return lines.join("\n") + "\n";
}

export function filterCopyPaths(text: string): string[] {
  const out = new Set<string>();
  for (const entry of text.split("\0")) {
    if (entry === "" || entry.startsWith("/")) continue;
    const segments = entry.split("/");
    if (segments.includes("..")) continue;
    if (
      entry.startsWith("node_modules/") ||
      entry.startsWith("target/") ||
      entry.startsWith(".metrics/")
    ) {
      continue;
    }
    out.add(entry);
  }
  return [...out].sort();
}

export function sandboxEnv(
  base: NodeJS.ProcessEnv,
  sbRoot: string,
  realNodeBinDir: string,
): NodeJS.ProcessEnv {
  const env = scrubbedEnv(base);
  return {
    ...env,
    HOME: join(sbRoot, "home"),
    TMPDIR: join(sbRoot, "tmp"),
    PD_SEATBELT_ACTIVE: "1",
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
    PATH: `${realNodeBinDir}:${env.PATH ?? ""}`,
  };
}

export function evaluatePreflight(
  stdoutText: string,
  options: { allowNetwork: boolean },
): { ok: true } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdoutText.trim());
  } catch {
    return { ok: false, reason: "探针 stdout 不是合法 JSON" };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, reason: "探针 JSON 不是对象" };
  }
  const record = parsed as Record<string, unknown>;
  if (record.readHost !== false || record.writeHost !== false) {
    return {
      ok: false,
      reason: `宿主仓库未被隔离：readHost=${String(record.readHost)} writeHost=${String(record.writeHost)}`,
    };
  }
  if (!options.allowNetwork && record.netExternal !== false) {
    return { ok: false, reason: `外网未被隔离：netExternal=${String(record.netExternal)}` };
  }
  return { ok: true };
}

export function buildProbeJs(hostRepo: string): string {
  const hostJson = JSON.stringify(hostRepo);
  return [
    `const fs = require("node:fs");`,
    `const net = require("node:net");`,
    `const hostRepo = ${hostJson};`,
    `let readHost = false;`,
    `let writeHost = false;`,
    `try { fs.readFileSync(hostRepo + "/package.json", "utf8"); readHost = true; } catch {}`,
    `const probeFile = hostRepo + "/.sandbox-probe-" + process.pid;`,
    `try { fs.writeFileSync(probeFile, "x"); writeHost = true; try { fs.rmSync(probeFile); } catch {} } catch {}`,
    `let settled = false;`,
    `const sock = net.connect({ host: "1.1.1.1", port: 443 });`,
    `const finish = (netExternal) => {`,
    `  if (settled) return;`,
    `  settled = true;`,
    `  try { sock.destroy(); } catch {}`,
    `  console.log(JSON.stringify({ readHost, writeHost, netExternal }));`,
    `  process.exit(0);`,
    `};`,
    `sock.on("connect", () => finish(true));`,
    `sock.on("error", () => finish(false));`,
    `sock.setTimeout(1500, () => finish(false));`,
    `setTimeout(() => finish(false), 2500).unref();`,
  ].join("\n");
}

export interface SyncResultLike {
  status: number | null;
  stdout?: string | Buffer | undefined;
  stderr?: string | Buffer | undefined;
}

export type SpawnSyncLike = (
  command: string,
  args: string[],
  options?: Record<string, unknown>,
) => SyncResultLike;

export interface ChildLike {
  pid?: number | undefined;
  on(event: "close", listener: (code: number | null, signal: string | null) => void): unknown;
}

export type SpawnLike = (
  command: string,
  args: string[],
  options: Record<string, unknown>,
) => ChildLike;

export interface SandboxDeps {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  hostRepo?: string;
  tempParent?: string;
  spawn?: SpawnLike;
  spawnSync?: SpawnSyncLike;
  /** 可注入探测：/usr/bin/sandbox-exec 是否可执行（默认真实检查；仅测试隔离用，生产调用勿传）。 */
  hasSandboxExec?: () => boolean;
  realHome?: string;
}

const defaultSpawn: SpawnLike = (command, args, options) =>
  spawn(command, args, options as SpawnOptions);

const defaultSpawnSync: SpawnSyncLike = (command, args, options) => {
  const r = spawnSync(command, args, options as Parameters<typeof spawnSync>[2]);
  return { status: r.status, stdout: r.stdout ?? undefined, stderr: r.stderr ?? undefined };
};

function dirSizeBytes(root: string): number {
  let total = 0;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const full = join(root, name);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) total += st.size;
      else if (st.isDirectory()) total += dirSizeBytes(full);
      else if (st.isFile()) total += st.size;
    } catch {
      // 文件在扫描途中被删：跳过
    }
  }
  return total;
}

function sweepStaleSandboxes(parent: string): void {
  try {
    for (const name of readdirSync(parent)) {
      if (!name.startsWith("pd-macos-sb-")) continue;
      const full = join(parent, name);
      try {
        if (statSync(full).mtimeMs < Date.now() - DAY_MS) {
          rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // 清理失败不阻塞本次运行
      }
    }
  } catch {
    // 父目录读不了也不阻塞
  }
}

function removeSandbox(sbRoot: string): void {
  try {
    rmSync(sbRoot, { recursive: true, force: true });
  } catch {
    try {
      spawnSync("chmod", ["-R", "u+w", sbRoot], { stdio: "ignore" });
      rmSync(sbRoot, { recursive: true, force: true });
    } catch (err) {
      console.error(`沙箱清理失败（保留 ${sbRoot}）：${String(err)}`);
    }
  }
}

function salvageAuditLogs(sbRoot: string, parent: string): void {
  const tmpDir = join(sbRoot, "tmp");
  let names: string[];
  try {
    names = readdirSync(tmpDir).filter((name) => name.startsWith("pd-mut-audit-"));
  } catch {
    return;
  }
  if (names.length === 0) return;
  try {
    const salvageDir = mkdtempSync(join(parent, "pd-salvage-"));
    for (const name of names) {
      const from = join(tmpDir, name);
      const to = join(salvageDir, name);
      try {
        renameSync(from, to);
      } catch {
        cpSync(from, to, { recursive: true });
      }
    }
    console.error(`失败审计小票已导出到宿主目录：${salvageDir}`);
  } catch (err) {
    console.error(`导出失败审计小票失败（不影响原退出码）：${String(err)}`);
  }
}

function copyWithCloneFallback(src: string, dst: string, runSync: SpawnSyncLike): void {
  const cloned = runSync("cp", ["-c", "-R", src, dst]);
  if (cloned.status !== 0) runSync("cp", ["-R", src, dst]);
}

function copyWorkingTree(hostRepo: string, repoDir: string, runSync: SpawnSyncLike): void {
  copyWithCloneFallback(join(hostRepo, ".git"), join(repoDir, ".git"), runSync);
  copyWithCloneFallback(join(hostRepo, "node_modules"), join(repoDir, "node_modules"), runSync);
  const listed = runSync(
    "git",
    ["-C", hostRepo, "ls-files", "-z", "-c", "-o", "--exclude-standard"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const text = typeof listed.stdout === "string" ? listed.stdout : String(listed.stdout ?? "");
  for (const rel of filterCopyPaths(text)) {
    const src = join(hostRepo, rel);
    const dst = join(repoDir, rel);
    try {
      const st = lstatSync(src);
      if (st.isSymbolicLink()) {
        mkdirSync(dirname(dst), { recursive: true });
        symlinkSync(readlinkSync(src), dst);
      } else if (st.isDirectory()) {
        continue;
      } else if (st.isFile()) {
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(src, dst);
        chmodSync(dst, st.mode & 0o777);
      }
    } catch {
      // 列表后消失的源文件跳过
    }
  }
  // mutator 的 tree-sitter 语法缓存（含运行时锁目录）克隆进沙箱假 HOME，离线可扫且不写宿主缓存。
  const tsName = "tree-sitter-language-pack";
  const tsSrc = join(realpathSync(homedir()), "Library", "Caches", tsName);
  if (existsSync(tsSrc)) {
    const tsDstDir = join(dirname(repoDir), "home", "Library", "Caches");
    mkdirSync(tsDstDir, { recursive: true });
    copyWithCloneFallback(tsSrc, join(tsDstDir, tsName), runSync);
  }
}

export interface ModelAuthPlanInput {
  modelsJsonText: string | undefined;
  modelArg: string | undefined;
}

export type ModelAuthPlan =
  | {
      ok: true;
      provider: string;
      modelId: string;
      apiBase: string;
      providers: Record<string, Record<string, unknown>>;
    }
  | { ok: false; reason: string };

function isLoopbackBaseUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(value).hostname);
  } catch {
    return false;
  }
}

export function planModelAuth(input: ModelAuthPlanInput): ModelAuthPlan {
  if (input.modelsJsonText === undefined) {
    return {
      ok: false,
      reason: "宿主缺少可读的 pi models.json，--with-model-auth 无法准备模型配置",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.modelsJsonText);
  } catch {
    return { ok: false, reason: "宿主 pi models.json 不是合法 JSON" };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, reason: "宿主 pi models.json 不是对象" };
  }
  const providers = (parsed as Record<string, unknown>).providers;
  if (typeof providers !== "object" || providers === null) {
    return { ok: false, reason: "宿主 pi models.json 缺少 providers" };
  }
  const modelArg = input.modelArg?.trim() ?? "";
  const slash = modelArg.indexOf("/");
  if (slash <= 0 || slash === modelArg.length - 1) {
    return { ok: false, reason: "--model 需要 <provider/model> 格式（含非空 provider 与模型名）" };
  }
  const provider = modelArg.slice(0, slash);
  const modelId = modelArg.slice(slash + 1);
  const loopbackProviders: Record<string, Record<string, unknown>> = {};
  for (const [name, entry] of Object.entries(providers as Record<string, unknown>)) {
    if (typeof entry === "object" && entry !== null) {
      const record = entry as Record<string, unknown>;
      if (isLoopbackBaseUrl(record.baseUrl)) {
        loopbackProviders[name] = { ...record, apiKey: "none" };
      }
    }
  }
  const target = loopbackProviders[provider];
  if (target === undefined) {
    return {
      ok: false,
      reason: `模型 provider ${provider} 不是本机 loopback 网关，--with-model-auth 拒绝使用外部凭据`,
    };
  }
  return {
    ok: true,
    provider,
    modelId,
    apiBase: String(target.baseUrl),
    providers: loopbackProviders,
  };
}

export function resolveModelAuthArg(
  innerCmd: readonly string[],
  env: NodeJS.ProcessEnv,
): string | undefined {
  for (let i = 0; i < innerCmd.length; i++) {
    const arg = innerCmd[i]!;
    if (arg === "--model") {
      const next = innerCmd[i + 1];
      if (next !== undefined && next.trim() !== "" && !next.startsWith("--")) return next;
    } else if (arg.startsWith("--model=")) {
      const value = arg.slice("--model=".length);
      if (value.trim() !== "") return value;
    }
  }
  const fromEnv = env.PI_DISPATCH_TEST_MODEL?.trim();
  return fromEnv ? fromEnv : undefined;
}

function writeModelAuthFiles(sbHome: string, plan: Extract<ModelAuthPlan, { ok: true }>): void {
  const agentDir = join(sbHome, ".pi", "agent");
  const fhDir = join(sbHome, ".freehand");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(fhDir, { recursive: true });
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: plan.providers }, null, 2),
    { mode: 0o600 },
  );
  writeFileSync(join(agentDir, "auth.json"), "{}\n", { mode: 0o600 });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      enableInstallTelemetry: false,
      defaultProvider: plan.provider,
      defaultModel: plan.modelId,
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(fhDir, "config.json"),
    JSON.stringify({
      provider: "openai-chat",
      api_base: plan.apiBase,
      model: plan.modelId,
      auth: "none",
    }),
    { mode: 0o600 },
  );
}

export async function runMacosSandbox(argv: string[], deps: SandboxDeps = {}): Promise<number> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const runSync = deps.spawnSync ?? defaultSpawnSync;
  const runSpawn = deps.spawn ?? defaultSpawn;
  const hostRepo = deps.hostRepo ?? realpathSync(fileURLToPath(new URL("..", import.meta.url)));

  const parsed = parseSandboxArgs(argv);
  if ("error" in parsed) {
    console.error(`参数错误：${parsed.error}`);
    return 2;
  }
  const opts = parsed;

  if (opts.withModelAuth && (platform !== "darwin" || env.PD_SEATBELT_ACTIVE === "1")) {
    console.error("--with-model-auth 需要在外层 macOS Seatbelt 沙箱中运行，拒绝透传绕过沙箱");
    return 2;
  }

  if (platform !== "darwin" || env.PD_SEATBELT_ACTIVE === "1") {
    const result = runSync(opts.innerCmd[0]!, opts.innerCmd.slice(1), {
      cwd: hostRepo,
      env: scrubbedEnv(env),
      stdio: "inherit",
    });
    return result.status ?? 1;
  }

  const execOk =
    deps.hasSandboxExec !== undefined
      ? deps.hasSandboxExec()
      : (() => {
          try {
            accessSync(SANDBOX_EXEC, constants.X_OK);
            return true;
          } catch {
            return false;
          }
        })();
  if (!execOk) {
    console.error(`找不到可执行的 ${SANDBOX_EXEC}，拒绝无沙箱运行`);
    return 2;
  }
  if (!existsSync(join(hostRepo, "node_modules"))) {
    console.error(`找不到 ${join(hostRepo, "node_modules")}，拒绝启动沙箱`);
    return 2;
  }

  const parent = realpathSync(deps.tempParent ?? darwinUserTempDir() ?? tmpdir());
  sweepStaleSandboxes(parent);
  const sbRoot = realpathSync(mkdtempSync(join(parent, "pd-macos-sb-")));
  const repoDir = join(sbRoot, "repo");

  let childPid: number | undefined;
  const killGroup = (): void => {
    if (childPid === undefined) return;
    try {
      process.kill(-childPid, "SIGKILL");
    } catch {
      // 进程组已退出
    }
  };

  try {
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(join(sbRoot, "tmp"), { recursive: true });
    mkdirSync(join(sbRoot, "home"), { recursive: true });

    copyWorkingTree(hostRepo, repoDir, runSync);

    const innerCmd = opts.innerCmd.map((arg) => {
      if (arg === SCRIPTS_TEST_TS) return join(repoDir, "scripts", "test.ts");
      if (arg.startsWith(`${hostRepo}/`)) return join(repoDir, arg.slice(hostRepo.length + 1));
      return arg;
    });
    const realHome = deps.realHome ?? realpathSync(homedir());
    let stagedEnv: NodeJS.ProcessEnv = {};
    let piDirMtimeBefore: number | undefined;
    if (opts.withModelAuth) {
      const modelArg = resolveModelAuthArg(opts.innerCmd, env);
      if (modelArg === undefined) {
        console.error(
          "--with-model-auth 需要内层显式传 --model <provider/model>（或设 PI_DISPATCH_TEST_MODEL）",
        );
        return 2;
      }
      let modelsJsonText: string | undefined;
      try {
        modelsJsonText = readFileSync(join(realHome, ".pi", "agent", "models.json"), "utf8");
      } catch {
        modelsJsonText = undefined;
      }
      const plan = planModelAuth({ modelsJsonText, modelArg });
      if (!plan.ok) {
        console.error(plan.reason);
        return 2;
      }
      const sbHome = join(sbRoot, "home");
      writeModelAuthFiles(sbHome, plan);
      piDirMtimeBefore = statSync(join(realHome, ".pi")).mtimeMs;
      stagedEnv = {
        PI_CODING_AGENT_DIR: join(sbHome, ".pi", "agent"),
        FREEHAND_HOME: join(sbHome, ".freehand"),
      };
      const siteRun = runSync("python3", ["-c", "import site; print(site.getusersitepackages())"], {
        encoding: "utf8",
        timeout: 5000,
      });
      const userSite = siteRun.status === 0 ? String(siteRun.stdout ?? "").trim() : "";
      if (userSite !== "") stagedEnv.PYTHONPATH = userSite;
    }
    const profilePath = join(sbRoot, "sandbox.sb");
    writeFileSync(
      profilePath,
      buildSeatbeltProfile({
        sbRoot,
        hostRepo,
        realHome,
        allowNetwork: opts.allowNet,
      }),
    );
    const sbEnv = {
      ...sandboxEnv(env, sbRoot, realpathSync(dirname(process.execPath))),
      ...stagedEnv,
    };

    const preflight = runSync(
      SANDBOX_EXEC,
      ["-f", profilePath, process.execPath, "-e", buildProbeJs(hostRepo)],
      { cwd: repoDir, env: sbEnv, encoding: "utf8", timeout: 15000 },
    );
    const stdout = String(preflight.stdout ?? "");
    const verdict =
      preflight.status === 0
        ? evaluatePreflight(stdout, { allowNetwork: opts.allowNet })
        : { ok: false as const, reason: `探针退出码 ${String(preflight.status)}` };
    if (!verdict.ok) {
      const stderr = String(preflight.stderr ?? "");
      console.error(`沙箱预检失败：${verdict.reason}`);
      console.error(`探针 stdout 尾部：${stdout.slice(-500)}`);
      console.error(`探针 stderr 尾部：${stderr.slice(-500)}`);
      return 1;
    }

    const maxBytes = opts.maxDiskMb * 1024 * 1024;
    const code = await new Promise<number>((resolve) => {
      let aborted = false;
      let settled = false;
      let signalHit = false;
      const child = runSpawn(SANDBOX_EXEC, ["-f", profilePath, ...innerCmd], {
        cwd: repoDir,
        env: sbEnv,
        stdio: "inherit",
        detached: true,
      });
      childPid = child.pid;
      const onSignal = (): void => {
        signalHit = true;
        aborted = true;
        killGroup();
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      const timer = setTimeout(() => {
        aborted = true;
        killGroup();
      }, opts.timeoutMs);
      const interval = setInterval(() => {
        if (dirSizeBytes(sbRoot) > maxBytes) {
          aborted = true;
          killGroup();
        }
      }, 1000);

      const finish = (value: number): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(interval);
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
        resolve(value);
      };
      child.on("close", (status) => {
        finish(aborted || signalHit || status === null ? 1 : status);
      });
    });
    if (code !== 0 && !opts.keep) salvageAuditLogs(sbRoot, parent);
    if (opts.withModelAuth && piDirMtimeBefore !== undefined) {
      const afterMtime = statSync(join(realHome, ".pi")).mtimeMs;
      if (afterMtime !== piDirMtimeBefore) {
        console.error(
          `沙箱运行期间宿主 ~/.pi mtime 发生变化（${piDirMtimeBefore} → ${afterMtime}）`,
        );
        return 1;
      }
    }
    return code;
  } finally {
    if (opts.keep) {
      console.error(`--keep：保留沙箱目录 ${sbRoot}`);
    } else {
      removeSandbox(sbRoot);
    }
  }
}

function main(): Promise<number> {
  return runMacosSandbox(process.argv.slice(2));
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
