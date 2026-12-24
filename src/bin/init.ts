// `pi-dispatch init`：非交互、可脚本化的四入口安装接线。
// 纪律：用法错退 2 且零写盘；写盘前全部校验先过；--dry-run 零写文件、零 spawn 安装；
// 软链/MCP 配置只允许指向 pi 托管根或全局 npm 根，绝不指向 _npx 缓存目录。

import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isDeepStrictEqual } from "node:util";

import { AUDIT_FORMATS, type AuditFormat } from "./audit-runner.ts";
import { isDirectInvocation } from "./entry-guard.ts";

export type CliMcpHost = "pi" | "claude" | "codex" | "opencode";
export type McpHost = CliMcpHost | "kimi" | "minimax" | "omp";

export interface McpTargetSpec {
  host: McpHost;
  configDir: string;
  cliName: string;
}

/** 8 个 AuditFormat → 7 个宿主（pi 与 pi-session 都指向 pi 目标）。 */
export const MCP_TARGETS: Record<AuditFormat, McpTargetSpec> = {
  pi: { host: "pi", configDir: ".pi/agent", cliName: "pi" },
  "pi-session": { host: "pi", configDir: ".pi/agent", cliName: "pi" },
  claude: { host: "claude", configDir: ".claude.json", cliName: "claude" },
  codex: { host: "codex", configDir: ".codex", cliName: "codex" },
  opencode: { host: "opencode", configDir: ".config/opencode", cliName: "opencode" },
  kimi: { host: "kimi", configDir: ".kimi-code", cliName: "kimi" },
  minimax: { host: "minimax", configDir: ".minimax", cliName: "minimax" },
  omp: { host: "omp", configDir: ".omp/agent", cliName: "omp" },
};

const MCP_HOST_ORDER: readonly McpHost[] = [
  "pi",
  "claude",
  "codex",
  "opencode",
  "kimi",
  "minimax",
  "omp",
];

const INIT_USAGE = `用法：pi-dispatch init [选项]

不带选项的默认行为：
  PATH 有 pi：装 pi 插件（未装时 pi install npm:@goodali/pi-dispatch）并建 ~/.local/bin/pi-dispatch 软链；
              Skill 由 pi.skills 自带不另拷，MCP 不默认配置。
  PATH 无 pi：仅建 ~/.local/bin/pi-dispatch 软链（指向全局 npm 稳定包根）。

选项：
  --link-cli          建 ~/.local/bin/pi-dispatch 软链（--local 也不改软链位置）
  --mcp <目标>        配置 MCP（可逗号分隔或多次传：8 种格式名或 all；pi 与 pi-session 归一到 pi）
  --skill             拷贝手动 Skill 到 ~/.agents/skills/pi-dispatch-audit/
  --skill-dir <目录>  指定 Skill 目标目录（隐含 --skill；目标文件固定为 <目录>/SKILL.md）
  --local             使用项目级 pi 安装 / project scope（B 组 JSON 三家无项目级路径会跳过）
  --dry-run           只打印将执行的动作，零写文件、零 spawn 安装
  --force             覆盖已有软链目标（普通文件永不覆盖）与不同 MCP/Skill 条目
  -h, --help          显示这段说明

退出码：0 全成功或纯跳过；1 有失败项；2 参数/用法错误（零写盘）。`;

export function flagErrorReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const unknown = /Unknown option '([^']+)'/.exec(message);
  if (unknown) return `不认识的选项：${unknown[1]}`;
  const missing = /Option '([^']+)' argument missing/.exec(message);
  if (missing) return `选项缺参数：${missing[1]}`;
  return `参数写法不认识：${message.split("\n")[0] || message}`;
}

export interface InitParsed {
  linkCli: boolean;
  mcp?: string[];
  skill: boolean;
  skillDir?: string;
  local: boolean;
  dryRun: boolean;
  force: boolean;
  help: boolean;
}

export function parseInitArgs(
  argv: string[],
): { ok: true; values: InitParsed } | { ok: false; error: string } {
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        "link-cli": { type: "boolean", default: false },
        mcp: { type: "string", multiple: true },
        skill: { type: "boolean", default: false },
        "skill-dir": { type: "string" },
        local: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    return {
      ok: true,
      values: {
        linkCli: parsed.values["link-cli"] === true,
        ...(parsed.values.mcp !== undefined ? { mcp: parsed.values.mcp } : {}),
        skill: parsed.values.skill === true,
        ...(parsed.values["skill-dir"] !== undefined
          ? { skillDir: parsed.values["skill-dir"] }
          : {}),
        local: parsed.values.local === true,
        dryRun: parsed.values["dry-run"] === true,
        force: parsed.values.force === true,
        help: parsed.values.help === true,
      },
    };
  } catch (error) {
    return { ok: false, error: flagErrorReason(error) };
  }
}

/** --mcp 取值归一与去重（pi-session → pi）；非法值放 invalid 交回，由调用方退 2 且不写盘。 */
export function normalizeMcpTargets(
  values: string[] | undefined,
  installedHosts: readonly McpHost[] = [],
): { targets: McpHost[]; invalid?: string } {
  const tokens = (values || [])
    .flatMap((v) => v.split(",").map((part) => part.trim()))
    .filter(Boolean);
  for (const token of tokens) {
    if (token !== "all" && !(AUDIT_FORMATS as readonly string[]).includes(token)) {
      return { targets: [], invalid: token };
    }
  }
  const hosts: McpHost[] = [];
  for (const token of tokens) {
    if (token === "all") {
      for (const host of installedHosts) {
        if (!hosts.includes(host)) hosts.push(host);
      }
    } else {
      const mapped = MCP_TARGETS[token as AuditFormat].host;
      if (!hosts.includes(mapped)) hosts.push(mapped);
    }
  }
  return { targets: hosts };
}

/** 检测已安装的 7 个宿主（CLI 在 PATH 或对应配置目录/文件存在），供 --mcp all 展开。 */
export function detectInstalledHosts(
  pathEnv: string,
  home: string,
  deps?: {
    commandInPath?: (name: string, pathEnv: string) => boolean;
    exists?: (p: string) => boolean;
  },
): McpHost[] {
  const binCheck = deps?.commandInPath || commandInPath;
  const exists = deps?.exists || existsSync;
  return MCP_HOST_ORDER.filter((host) => {
    const spec = MCP_TARGETS[host];
    return binCheck(spec.cliName, pathEnv) || exists(join(home, spec.configDir));
  });
}

function commandInPath(name: string, pathEnv: string): boolean {
  if (pathEnv === "") return false;
  for (const dir of pathEnv.split(":")) {
    if (dir === "") continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      // 继续找下一个 PATH 目录
    }
  }
  return false;
}

export function isNpxCachePath(path: string): boolean {
  return path.split(/[\\/]+/).includes("_npx");
}

export interface StablePkgRequest {
  mode: "pi-managed" | "npm-global";
  local?: boolean;
  home: string;
  cwd: string;
  npmRootG: string;
  currentPkgRoot?: string;
}

/** 长期包根只允许 pi 托管根或全局 npm 根；含 _npx 的路径一律拒绝写进软链/MCP。 */
export function resolveStablePkgRoot(
  req: StablePkgRequest,
  exists: (p: string) => boolean = existsSync,
):
  | { root: string; install?: "pi" | "npm-global"; error?: undefined }
  | { root?: undefined; install?: undefined; error: string } {
  const root =
    req.mode === "pi-managed"
      ? req.local
        ? join(req.cwd, ".pi", "npm", "node_modules", "@goodali", "pi-dispatch")
        : join(req.home, ".pi", "agent", "npm", "node_modules", "@goodali", "pi-dispatch")
      : req.npmRootG !== ""
        ? join(req.npmRootG, "@goodali", "pi-dispatch")
        : "";
  if (root === "") return { error: "npm root -g 为空，无法定位全局 npm 稳定目录" };
  if (isNpxCachePath(root)) {
    return { error: `_npx 缓存路径不能作为长期包根写入软链或 MCP：${root}` };
  }
  if (req.mode === "pi-managed") {
    if (!exists(join(root, "package.json"))) return { root, install: "pi" };
    return { root };
  }
  const currentUnstable = req.currentPkgRoot !== undefined && isNpxCachePath(req.currentPkgRoot);
  if (currentUnstable || !exists(join(root, "package.json")))
    return { root, install: "npm-global" };
  return { root };
}

/** --link-cli 路径计划：软链恒在 ~/.local/bin/pi-dispatch（--local 不改位置）。 */
export function planCliLink(
  home: string,
  stablePkgRoot: string,
): { linkPath: string; target: string } {
  return {
    linkPath: join(home, ".local", "bin", "pi-dispatch"),
    target: join(stablePkgRoot, "dist", "pi-dispatch.js"),
  };
}

/** A 组官方 CLI 的 mcp add argv（不含可执行文件本身；默认 claude -s user、opencode --global）。 */
export function buildMcpAddArgv(
  host: CliMcpHost,
  opts: { local?: boolean; nodePath?: string; mcpJsPath: string },
): { command: string; args: string[] } {
  const nodePath = opts.nodePath || process.execPath;
  const mcpJsPath = opts.mcpJsPath;
  const local = opts.local === true;
  if (host === "pi") {
    if (local)
      return {
        command: "pi",
        args: ["mcp", "add", "pi-dispatch", "-l", "--", nodePath, mcpJsPath],
      };
    return { command: "pi", args: ["mcp", "add", "pi-dispatch", "--", nodePath, mcpJsPath] };
  }
  if (host === "claude") {
    const scope = local ? "project" : "user";
    return {
      command: "claude",
      args: ["mcp", "add", "pi-dispatch", "-s", scope, "--", nodePath, mcpJsPath],
    };
  }
  if (host === "codex") {
    return { command: "codex", args: ["mcp", "add", "pi-dispatch", "--", nodePath, mcpJsPath] };
  }
  if (local)
    return { command: "opencode", args: ["mcp", "add", "pi-dispatch", "--", nodePath, mcpJsPath] };
  return {
    command: "opencode",
    args: ["mcp", "add", "pi-dispatch", "--global", "--", nodePath, mcpJsPath],
  };
}

export function buildMcpRemoveArgv(
  host: CliMcpHost,
  opts: { local?: boolean } = {},
): { command: string; args: string[] } {
  const local = opts.local === true;
  if (host === "pi") {
    return local
      ? { command: "pi", args: ["mcp", "remove", "pi-dispatch", "-l"] }
      : { command: "pi", args: ["mcp", "remove", "pi-dispatch"] };
  }
  if (host === "claude")
    return {
      command: "claude",
      args: ["mcp", "remove", "pi-dispatch", "-s", local ? "project" : "user"],
    };
  return { command: host, args: ["mcp", "remove", "pi-dispatch"] };
}

/** 手动配置片段（CLI 不在 PATH 时打印给用户）。opencode 用顶层 mcp 而非 mcpServers。 */
export function manualMcpSnippet(host: McpHost, nodePath: string, mcpJsPath: string): string {
  if (host === "opencode") {
    return JSON.stringify(
      { mcp: { "pi-dispatch": { type: "local", command: [nodePath, mcpJsPath], enabled: true } } },
      null,
      2,
    );
  }
  return JSON.stringify(
    { mcpServers: { "pi-dispatch": { command: nodePath, args: [mcpJsPath] } } },
    null,
    2,
  );
}

function mcpMergeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** B 组安全 JSON 合并：只动 mcpServers["pi-dispatch"]，其余键保留；坏 JSON / 冲突未 force 抛错。 */
export function mergeMcpServerJson(
  rawText: string | null,
  entry: Record<string, unknown>,
  opts: { force?: boolean } = {},
): { text: string; action: "create" | "merge" | "unchanged" } {
  if (rawText === null) {
    return {
      text: JSON.stringify({ mcpServers: { "pi-dispatch": entry } }, null, 2) + "\n",
      action: "create",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw mcpMergeError("INVALID_JSON", "原配置 JSON 解析失败，拒绝写入");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw mcpMergeError("INVALID_JSON", "原配置顶层不是 JSON 对象，拒绝写入");
  }
  const rootObj = parsed as Record<string, unknown>;
  const rawServers = rootObj.mcpServers;
  if (
    rawServers !== undefined &&
    (rawServers === null || typeof rawServers !== "object" || Array.isArray(rawServers))
  ) {
    throw mcpMergeError("INVALID_JSON", "原配置 mcpServers 字段不是对象，拒绝写入");
  }
  const serversObj = (rawServers || {}) as Record<string, unknown>;
  const hasExisting = Object.hasOwn(serversObj, "pi-dispatch");
  const same = hasExisting && isDeepStrictEqual(serversObj["pi-dispatch"], entry);
  if (same) return { text: rawText, action: "unchanged" };
  if (hasExisting && !opts.force) {
    throw mcpMergeError("ALREADY_EXISTS", "已存在不同的 pi-dispatch 配置，加 --force 才覆盖");
  }
  const indent = rawText.includes("\t") ? "\t" : 2;
  const next = { ...rootObj, mcpServers: { ...serversObj, "pi-dispatch": entry } };
  return { text: JSON.stringify(next, null, indent) + "\n", action: "merge" };
}

/** 源码态（src/bin）与打包态（dist/*.js）都能找到 SKILL.md。 */
export function resolveSkillSource(
  exists: (p: string) => boolean = existsSync,
  baseUrl: string = import.meta.url,
): string | undefined {
  const candidates = [
    fileURLToPath(new URL("../skills/pi-dispatch-audit/SKILL.md", baseUrl)),
    fileURLToPath(new URL("../../skills/pi-dispatch-audit/SKILL.md", baseUrl)),
  ];
  return candidates.find((p) => exists(p));
}

export interface InitDeps {
  home?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  npmRootG?: string;
  currentPkgRoot?: string;
  nodePath?: string;
  log?: (line: string) => void;
  errLog?: (line: string) => void;
}

export function runInit(argv: string[], deps: InitDeps = {}): number {
  const log = deps.log || ((line: string) => console.log(line));
  const errLog = deps.errLog || ((line: string) => console.error(line));
  const parsed = parseInitArgs(argv);
  if (!parsed.ok) {
    errLog(`pi-dispatch init: ${parsed.error}`);
    errLog("全部选项：pi-dispatch init --help");
    return 2;
  }
  const values = parsed.values;

  const home = deps.home || deps.env?.HOME || homedir();
  const cwd = deps.cwd || process.cwd();
  const pathEnv = deps.env?.PATH || process.env.PATH || "";
  const env: NodeJS.ProcessEnv = { ...process.env, ...deps.env, HOME: home, PATH: pathEnv };
  const platform = deps.platform || process.platform;
  const dryRun = values.dryRun;

  // 先算全部 --mcp 目标（含非法值校验与 all 展开）：非法直接退 2，绝不做任何写操作。
  const installedHosts = detectInstalledHosts(pathEnv, home);
  const norm = normalizeMcpTargets(values.mcp, installedHosts);
  if (norm.invalid !== undefined || (values.mcp !== undefined && norm.targets.length === 0)) {
    const bad = norm.invalid || (values.mcp || []).join(",");
    errLog(`pi-dispatch init: --mcp 只认 ${[...AUDIT_FORMATS, "all"].join("|")}：${bad}`);
    return 2;
  }

  if (values.help) {
    log(INIT_USAGE);
    return 0;
  }

  const wantSkill = values.skill || values.skillDir !== undefined;
  const isBare = !values.linkCli && values.mcp === undefined && !wantSkill;

  const succeeded: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  const undo: string[] = [];

  const spawnOpts = { encoding: "utf8" as const, env };

  // 缓存 npm root -g 结果
  let cachedNpmRoot: string | undefined = deps.npmRootG;
  const getNpmRootG = (): string => {
    if (cachedNpmRoot !== undefined) return cachedNpmRoot;
    const r = spawnSync("npm", ["root", "-g"], spawnOpts);
    cachedNpmRoot = r.status === 0 && typeof r.stdout === "string" ? r.stdout.trim() : "";
    return cachedNpmRoot;
  };

  const piManagedPkgJson = (root: string): string => join(root, "package.json");
  const piLocalRoot = join(cwd, ".pi", "npm", "node_modules", "@goodali", "pi-dispatch");
  const piGlobalRoot = join(home, ".pi", "agent", "npm", "node_modules", "@goodali", "pi-dispatch");
  const piManagedTargetRoot = values.local ? piLocalRoot : piGlobalRoot;

  // 裸 init 且 PATH 有 pi：先装/跳过 pi 插件，随后建软链；不默认拷 skill、不默认配 MCP。
  let preferPiRoot = false;
  if (isBare && commandInPath("pi", pathEnv)) {
    preferPiRoot = true;
    log(
      "检测到 pi CLI：配置 pi 托管插件与 CLI 软链（Skill 由 pi.skills 自带，不默认拷 Skill、不默认配 MCP）",
    );
    if (existsSync(piManagedPkgJson(piManagedTargetRoot))) {
      skipped.push("pi 插件已安装，跳过 pi install");
    } else {
      const installArgv = values.local
        ? ["install", "npm:@goodali/pi-dispatch", "-l"]
        : ["install", "npm:@goodali/pi-dispatch"];
      if (dryRun) {
        log(`[dry-run] pi ${installArgv.join(" ")}`);
      } else {
        const r = spawnSync("pi", installArgv, spawnOpts);
        if (r.status !== 0) {
          failed.push(
            `pi install npm:@goodali/pi-dispatch 失败：${(r.stderr || r.stdout || "").trim()}`,
          );
        } else {
          succeeded.push("pi install npm:@goodali/pi-dispatch");
          undo.push(`pi remove npm:@goodali/pi-dispatch${values.local ? " -l" : ""}`);
        }
      }
    }
  } else if (isBare) {
    log("未检测到 pi CLI，仅配置 CLI");
  }

  const needLink = isBare || values.linkCli;

  let stableRoot: string | undefined;
  if (needLink || norm.targets.length > 0) {
    const piRootAlready = existsSync(piManagedPkgJson(piManagedTargetRoot));
    const mode: "pi-managed" | "npm-global" =
      preferPiRoot || piRootAlready ? "pi-managed" : "npm-global";
    const decision = resolveStablePkgRoot(
      {
        mode,
        local: values.local,
        home,
        cwd,
        npmRootG: mode === "npm-global" ? getNpmRootG() : "",
      },
      existsSync,
    );
    if (decision.root === undefined) {
      failed.push(decision.error);
    } else {
      stableRoot = decision.root;
      if (decision.install === "npm-global") {
        const installArgv = ["i", "-g", "@goodali/pi-dispatch"];
        if (dryRun) {
          log(`[dry-run] npm ${installArgv.join(" ")}`);
        } else {
          const r = spawnSync("npm", installArgv, spawnOpts);
          if (r.status !== 0) {
            failed.push(`npm i -g @goodali/pi-dispatch 失败：${(r.stderr || "").trim()}`);
            stableRoot = undefined;
          } else {
            succeeded.push("npm i -g @goodali/pi-dispatch");
            undo.push("npm rm -g @goodali/pi-dispatch");
          }
        }
      }
    }
    if (stableRoot !== undefined && isNpxCachePath(stableRoot)) {
      failed.push(`拒绝把 _npx 缓存路径写入软链或 MCP：${stableRoot}`);
      stableRoot = undefined;
    }
  }

  // ── --link-cli ──
  if (needLink) {
    if (platform === "win32") {
      // shortcut: win32 未做 .cmd shim，Windows 用户用 npm i -g 的 bin
      skipped.push("--link-cli：win32 不自动建软链（请用 npm i -g 提供的 bin）");
      log("win32 平台不自动建软链，请直接使用 npm i -g @goodali/pi-dispatch 安装的 bin");
    } else if (stableRoot === undefined) {
      skipped.push("--link-cli：无可用稳定包根，跳过软链");
    } else {
      const { linkPath, target } = planCliLink(home, stableRoot);
      const binDir = dirname(linkPath);
      if (dryRun) {
        log(`[dry-run] ln -s ${target} ${linkPath}`);
        skipped.push(`--link-cli（dry-run 未写入）：${linkPath} -> ${target}`);
      } else {
        let existing: ReturnType<typeof lstatSync> | undefined;
        try {
          existing = lstatSync(linkPath);
        } catch {
          existing = undefined;
        }
        if (existing !== undefined && !existing.isSymbolicLink()) {
          failed.push(`软链位置已是普通文件，拒绝覆盖（即使 --force）：${linkPath}`);
        } else {
          let proceed = true;
          if (existing !== undefined && existing.isSymbolicLink()) {
            const curTarget = resolve(binDir, readlinkSync(linkPath));
            if (curTarget === resolve(target)) {
              skipped.push(`--link-cli：软链已指向目标，幂等跳过（${linkPath}）`);
              proceed = false;
            } else if (!values.force) {
              skipped.push(`--link-cli：已存在指向别处的软链，未加 --force 不动（${linkPath}）`);
              proceed = false;
            } else {
              unlinkSync(linkPath);
            }
          }
          if (proceed) {
            mkdirSync(binDir, { recursive: true });
            try {
              symlinkSync(target, linkPath);
            } catch (error) {
              failed.push(`创建软链失败：${linkPath} -> ${target}（${(error as Error).message}）`);
            }
            try {
              accessSync(target, constants.X_OK);
              succeeded.push(`软链 ${linkPath} -> ${target}`);
              undo.push(`rm ${linkPath}`);
            } catch {
              failed.push(`软链目标不可执行或不存在（accessSync X_OK 未过）：${target}`);
            }
          }
        }
      }
    }
  }

  // 检查 ~/.local/bin 是否在 PATH（不在则给 export 提示，绝不改 shell rc）
  if (needLink && platform !== "win32") {
    const localBin = join(home, ".local", "bin");
    if (!pathEnv.split(":").includes(localBin)) {
      log('export PATH="$HOME/.local/bin:$PATH"');
    }
  }

  // ── --mcp ──
  const nodePath = deps.nodePath || process.execPath;
  if (stableRoot !== undefined && !isNpxCachePath(stableRoot)) {
    const mcpJsPath = join(stableRoot, "dist", "mcp.js");
    for (const host of norm.targets) {
      if (host === "codex" && values.local) log("codex MCP 仅全局配置，按全局写入");
      if (host === "pi" || host === "claude" || host === "codex" || host === "opencode") {
        if (!commandInPath(host, pathEnv)) {
          skipped.push(`${host} MCP：跳过：未找到命令 ${host}`);
          log(
            `未找到 ${host} 命令，跳过官方 mcp add。可手动写入以下配置片段：\n${manualMcpSnippet(host, nodePath, mcpJsPath)}`,
          );
          continue;
        }
        const add = buildMcpAddArgv(host, { local: values.local, nodePath, mcpJsPath });
        if (dryRun) {
          if (values.force) {
            const rm = buildMcpRemoveArgv(host, { local: values.local });
            log(`[dry-run] ${rm.command} ${rm.args.join(" ")}`);
          }
          log(`[dry-run] ${add.command} ${add.args.join(" ")}`);
          skipped.push(`${host} MCP（dry-run 未执行）`);
          continue;
        }
        if (values.force) {
          const rm = buildMcpRemoveArgv(host, { local: values.local });
          // remove 不存在 server 的非 0 报错忽略，继续 add（不先删后加除非显式 --force）
          spawnSync(rm.command, rm.args, spawnOpts);
        }
        const r = spawnSync(add.command, add.args, spawnOpts);
        if (r.status !== 0) {
          failed.push(`${host} MCP add 退出码 ${r.status}：${(r.stderr || r.stdout || "").trim()}`);
        } else {
          succeeded.push(`${host} MCP 已配置`);
          const undoRm = buildMcpRemoveArgv(host, { local: values.local });
          undo.push(`${undoRm.command} ${undoRm.args.join(" ")}`);
        }
        continue;
      }
      // B 组：安全 JSON 合并三家
      if (values.local) {
        skipped.push(`${host} MCP：--local 跳过（项目级 MCP 路径未核实）`);
        continue;
      }
      if (
        host === "kimi" &&
        !existsSync(join(home, ".kimi-code")) &&
        existsSync(join(home, ".kimi"))
      ) {
        skipped.push("kimi MCP：存在旧 .kimi 目录但无 .kimi-code，不猜路径，跳过");
        continue;
      }
      const relPath =
        host === "kimi"
          ? ".kimi-code/mcp.json"
          : host === "minimax"
            ? ".minimax/mcp.json"
            : ".omp/agent/mcp.json";
      const entry: Record<string, unknown> =
        host === "minimax"
          ? { type: "stdio", command: nodePath, args: [mcpJsPath], enabled: true }
          : { command: nodePath, args: [mcpJsPath] };
      const filePath = join(home, relPath);
      let rawText: string | null = null;
      try {
        rawText = existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
      } catch (error) {
        failed.push(`${host} MCP 读取失败：${(error as Error).message}`);
        continue;
      }
      try {
        const merged = mergeMcpServerJson(rawText, entry, { force: values.force });
        if (merged.action === "unchanged") {
          skipped.push(`${host} MCP：配置已一致，跳过写盘`);
          continue;
        }
        if (dryRun) {
          log(`[dry-run] 写入 ${filePath}（${merged.action}）`);
          skipped.push(`${host} MCP（dry-run 未写盘）`);
          continue;
        }
        mkdirSync(dirname(filePath), { recursive: true });
        if (rawText !== null) {
          copyFileSync(filePath, `${filePath}.bak-pi-dispatch`);
        }
        const tmpPath = `${filePath}.tmp-${process.pid}`;
        writeFileSync(tmpPath, merged.text, "utf8");
        renameSync(tmpPath, filePath);
        succeeded.push(`${host} MCP 已合并到 ${filePath}`);
        undo.push(
          `编辑或移除 ${filePath} 中的 mcpServers["pi-dispatch"]（备份：${filePath}.bak-pi-dispatch）`,
        );
      } catch (error) {
        failed.push(
          `${host} MCP 未写入：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  // ── --skill / --skill-dir ──
  if (wantSkill) {
    const source = resolveSkillSource(existsSync, import.meta.url);
    const skillDir = values.skillDir || join(home, ".agents", "skills", "pi-dispatch-audit");
    const dest = join(skillDir, "SKILL.md");
    const piPkgInstalled = existsSync(piManagedPkgJson(piGlobalRoot));
    log(
      "提示：pi 包已通过 pi.skills 自带 pi-dispatch-audit Skill；手动拷贝同名目录可能触发 pi 同名 Skill 先到先得告警",
    );
    if (
      piPkgInstalled &&
      (skillDir.startsWith(join(home, ".agents", "skills")) ||
        skillDir.startsWith(join(home, ".pi")))
    ) {
      log(
        "提醒：目标目录在 ~/.agents/skills 或 ~/.pi 下且 pi 包已装，pi 可能出现同名 Skill 先到先得提醒",
      );
    }
    if (source === undefined) {
      failed.push("找不到包内 skills/pi-dispatch-audit/SKILL.md 源文件");
    } else {
      const srcBuf = readFileSync(source);
      let destBuf: Buffer | undefined;
      try {
        destBuf = readFileSync(dest);
      } catch {
        destBuf = undefined;
      }
      if (destBuf !== undefined && destBuf.equals(srcBuf)) {
        skipped.push(`Skill 内容已一致，跳过（${dest}）`);
      } else if (destBuf !== undefined && !values.force) {
        skipped.push(`Skill 目标已存在且内容不同，未加 --force 不覆盖（${dest}）`);
      } else if (dryRun) {
        log(`[dry-run] copy ${source} -> ${dest}`);
        skipped.push(`Skill（dry-run 未写入）：${dest}`);
      } else {
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, srcBuf);
        succeeded.push(`Skill 已写入 ${dest}`);
        undo.push(`rm ${dest}`);
      }
    }
  }

  log("\n=== init summary ===");
  log(
    `成功项（${succeeded.length}）：${succeeded.length ? succeeded.map((s) => `\n  - ${s}`).join("") : " 无"}`,
  );
  log(
    `跳过项（${skipped.length}）：${skipped.length ? skipped.map((s) => `\n  - ${s}`).join("") : " 无"}`,
  );
  log(
    `失败项（${failed.length}）：${failed.length ? failed.map((s) => `\n  - ${s}`).join("") : " 无"}`,
  );
  log(`撤销命令：${undo.length ? undo.map((s) => `\n  ${s}`).join("") : " 无（未做持久变更）"}`);
  return failed.length > 0 ? 1 : 0;
}

// 本文件被 pi-dispatch.ts 静态 import 内联进 dist/pi-dispatch.js 时 import.meta.url 与门面相同：
// 只有入口脚本本身叫 init.ts / init.js 时才自启动，避免 pi-dispatch.js 加载时误跑一遍 init。
if (
  /(?:^|[\\/])init\.(?:ts|js)$/.test(process.argv[1] ?? "") &&
  isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))
) {
  process.exitCode = runInit(process.argv.slice(2));
}
