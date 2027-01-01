// `pi-dispatch init` 测试：全部在临时 HOME + 临时 PATH stub 下跑（源码 src/bin/init.ts）。
// 绝不碰真实 ~/.pi、~/.claude*、~/.codex、~/.kimi*、~/.minimax、~/.omp、~/.config/opencode、~/.agents 或 ~/.local/bin。
// 不写死本机真实家目录字符串（过 privacy 门禁）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after as afterAll, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  buildMcpAddArgv,
  flagErrorReason,
  buildMcpRemoveArgv,
  detectInstalledHosts,
  isNpxCachePath,
  manualMcpSnippet,
  mergeMcpServerJson,
  normalizeMcpTargets,
  parseInitArgs,
  planCliLink,
  resolveSkillSource,
  resolveStablePkgRoot,
  runInit,
} from "../src/bin/init.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const SKILL_SRC = join(root, "skills", "pi-dispatch-audit", "SKILL.md");

// 进程级密闭沙箱：mutator 跑本文件时会改坏 init.ts 里的默认值回退（如回退 homedir() / process.env.PATH）。
// 把整个测试进程的 HOME / XDG_CONFIG_HOME / PATH 钉在临时沙箱下（PATH 只含空 stub 目录，无任何真实宿主 CLI），
// 任何变异都碰不到真实 ~/.pi、~/.local/bin 或真实 pi/npm/claude 二进制。node --test 每文件独立进程，跑完复原。
const hermeticRoot = mkdtempSync(join(tmpdir(), "dispatch-init-hermetic-"));
const hermeticHome = join(hermeticRoot, "home");
const hermeticBin = join(hermeticRoot, "bin");
mkdirSync(hermeticHome, { recursive: true });
mkdirSync(hermeticBin, { recursive: true });
const savedProcEnv = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
};
process.env.HOME = hermeticHome;
process.env.PATH = hermeticBin;
process.env.XDG_CONFIG_HOME = join(hermeticHome, ".config");
afterAll(() => {
  if (savedProcEnv.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = savedProcEnv.HOME;
  if (savedProcEnv.PATH === undefined) delete process.env.PATH;
  else process.env.PATH = savedProcEnv.PATH;
  if (savedProcEnv.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedProcEnv.XDG_CONFIG_HOME;
  rmSync(hermeticRoot, { recursive: true, force: true });
});
const claudeLine = (type: string, blocks: unknown[]): string =>
  JSON.stringify({ type, message: { content: blocks } });

interface Sandbox {
  dir: string;
  home: string;
  cwd: string;
  binDir: string;
  npmRootG: string;
  logPath: string;
  logs: string[];
  errs: string[];
  cleanup: () => void;
  makeStub: (name: string, body: string) => string;
  readStubCalls: () => Array<{ bin: string; args: string[] }>;
}

function makeSandbox(tag: string): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), `dispatch-init-${tag}-`));
  const home = join(dir, "home");
  const cwd = join(dir, "proj");
  const binDir = join(dir, "bin");
  const npmRootG = join(dir, "npm-global", "node_modules");
  const logPath = join(dir, "stub-calls.jsonl");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(npmRootG, "@goodali", "pi-dispatch"), { recursive: true });
  writeFileSync(join(npmRootG, "@goodali", "pi-dispatch", "package.json"), "{}\n", "utf8");
  const logs: string[] = [];
  const errs: string[] = [];

  const makeStub = (name: string, body: string): string => {
    const file = join(binDir, name);
    writeFileSync(file, `#!${process.execPath}\n${body}\n`, "utf8");
    chmodSync(file, 0o755);
    return file;
  };
  const readStubCalls = (): Array<{ bin: string; args: string[] }> =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { bin: string; args: string[] })
      : [];

  return {
    dir,
    home,
    cwd,
    binDir,
    npmRootG,
    logPath,
    logs,
    errs,
    makeStub,
    readStubCalls,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function runInSandbox(
  argv: string[],
  sb: Sandbox,
  extra: Parameters<typeof runInit>[1] = {},
): number {
  return runInit(argv, {
    home: sb.home,
    cwd: sb.cwd,
    env: { HOME: sb.home, PATH: sb.binDir, STUB_LOG: sb.logPath },
    npmRootG: sb.npmRootG,
    log: (line) => sb.logs.push(line),
    errLog: (line) => sb.errs.push(line),
    ...extra,
  });
}

/** 在指定目录写一个可直接 exec 的伪稳定 pi-dispatch.js（内部真跑源码 runAudit）。 */
function writeFakePkgBin(pkgRoot: string): string {
  mkdirSync(join(pkgRoot, "dist"), { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), '{"type":"module"}\n', "utf8");
  const bin = join(pkgRoot, "dist", "pi-dispatch.js");
  const runnerUrl = pathToFileURL(join(root, "src/bin/audit-runner.ts")).href;
  writeFileSync(
    bin,
    [
      `#!${process.execPath}`,
      `import { runAudit, renderPlain } from ${JSON.stringify(runnerUrl)};`,
      `const out = await runAudit({ file: process.argv[2] });`,
      `if (out.ok) console.log(renderPlain(out.result)); else console.log(out.reason);`,
      `process.exitCode = out.exitCode;`,
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o755 },
  );
  chmodSync(bin, 0o755);
  return bin;
}

function unverifiedClaudeFile(dir: string): string {
  const file = join(dir, "unverified.jsonl");
  writeFileSync(
    file,
    [claudeLine("assistant", [{ type: "text", text: "改了 `src/b.ts`。" }])].join("\n"),
    "utf8",
  );
  return file;
}

test("init 参数与 --mcp 校验：非法 --mcp / 未知旗标 / 多余位置参数均退 2 且零写盘；--help 退 0", () => {
  const sb = makeSandbox("args");
  try {
    const badTarget = runInSandbox(["--mcp", "claude,not-a-target"], sb);
    assert.equal(badTarget, 2);
    assert.ok(sb.errs.join("\n").includes("--mcp 只认"));
    assert.equal(runInSandbox(["--mcp", ""], sb), 2);
    assert.equal(runInSandbox(["--bogus-flag"], sb), 2);
    assert.equal(runInSandbox(["extra-pos"], sb), 2);
    assert.ok(sb.errs.join("\n").includes("不认识的选项：--bogus-flag"));
    // 零写盘：home 下没有任何新目录
    assert.deepEqual(readdirSync(sb.home), []);
    assert.equal(sb.readStubCalls().length, 0);

    const helpCode = runInSandbox(["--help"], sb);
    assert.equal(helpCode, 0);
    assert.match(sb.logs.join("\n"), /用法：pi-dispatch init/);
    for (const f of [
      "--link-cli",
      "--mcp",
      "--skill",
      "--skill-dir",
      "--local",
      "--dry-run",
      "--force",
    ]) {
      assert.ok(sb.logs.join("\n").includes(f), `help 提到 ${f}`);
    }

    const parsed = parseInitArgs([
      "--link-cli",
      "--mcp",
      "pi",
      "--mcp",
      "kimi",
      "--skill-dir",
      "/x",
      "--local",
      "--dry-run",
      "--force",
    ]);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.deepEqual(parsed.values, {
        linkCli: true,
        mcp: ["pi", "kimi"],
        skill: false,
        skillDir: "/x",
        local: true,
        dryRun: true,
        force: true,
        help: false,
      });
    }
    assert.deepEqual(parseInitArgs([]), {
      ok: true,
      values: {
        linkCli: false,
        skill: false,
        local: false,
        dryRun: false,
        force: false,
        help: false,
      },
    });
  } finally {
    sb.cleanup();
  }
});

test("normalizeMcpTargets：pi 与 pi-session 归一去重、逗号与多值合并、all 展开并去重", () => {
  assert.deepEqual(normalizeMcpTargets(["pi,pi-session"]).targets, ["pi"]);
  assert.deepEqual(normalizeMcpTargets(["pi-session"]).targets, ["pi"]);
  assert.deepEqual(normalizeMcpTargets(["pi", "pi-session"]).targets, ["pi"]);
  assert.deepEqual(normalizeMcpTargets(["kimi,claude", "claude,codex"]).targets, [
    "kimi",
    "claude",
    "codex",
  ]);
  assert.deepEqual(normalizeMcpTargets(["all"], ["claude", "kimi", "claude"]).targets, [
    "claude",
    "kimi",
  ]);
  assert.deepEqual(normalizeMcpTargets(["all,pi-session"], ["claude", "kimi"]).targets, [
    "claude",
    "kimi",
    "pi",
  ]);
  assert.deepEqual(normalizeMcpTargets(undefined), { targets: [] });
  assert.deepEqual(normalizeMcpTargets(["all"], []), { targets: [] });
  assert.deepEqual(normalizeMcpTargets(["nope"]), { targets: [], invalid: "nope" });
});

test("MCP_TARGETS 类型全覆盖 8 个 AuditFormat 且 pi 与 pi-session 同宿主；detectInstalledHosts 判命令或配置目录", () => {
  assert.equal(normalizeMcpTargets(["pi-session"]).targets[0], "pi");
  const installed = detectInstalledHosts("/fake/path", join(tmpdir(), "dispatch-init-fake-home"), {
    commandInPath: (name) => name === "claude",
    exists: (p) => p.endsWith(".codex"),
  });
  assert.deepEqual(installed, ["claude", "codex"]);
});

test("buildMcpAddArgv：claude 默认显式 -s user 而非 local，--local 切 project", () => {
  const base = { nodePath: "/node/bin/node-x", mcpJsPath: "/pkg/dist/mcp.js" };
  assert.deepEqual(buildMcpAddArgv("claude", base), {
    command: "claude",
    args: ["mcp", "add", "pi-dispatch", "-s", "user", "--", "/node/bin/node-x", "/pkg/dist/mcp.js"],
  });
  assert.deepEqual(buildMcpAddArgv("claude", { ...base, local: true }), {
    command: "claude",
    args: [
      "mcp",
      "add",
      "pi-dispatch",
      "-s",
      "project",
      "--",
      "/node/bin/node-x",
      "/pkg/dist/mcp.js",
    ],
  });
  assert.deepEqual(buildMcpRemoveArgv("claude"), {
    command: "claude",
    args: ["mcp", "remove", "pi-dispatch", "-s", "user"],
  });
  assert.deepEqual(buildMcpRemoveArgv("claude", { local: true }).args, [
    "mcp",
    "remove",
    "pi-dispatch",
    "-s",
    "project",
  ]);
});

test("buildMcpAddArgv：opencode 默认带 --global 而 --local 去掉（阳性对偶），opencode 手动片段用顶层 mcp", () => {
  const base = { nodePath: "/node/bin/node-x", mcpJsPath: "/pkg/dist/mcp.js" };
  const globalArgs = buildMcpAddArgv("opencode", base).args;
  const localArgs = buildMcpAddArgv("opencode", { ...base, local: true }).args;
  assert.deepEqual(globalArgs, [
    "mcp",
    "add",
    "pi-dispatch",
    "--global",
    "--",
    "/node/bin/node-x",
    "/pkg/dist/mcp.js",
  ]);
  assert.deepEqual(localArgs, [
    "mcp",
    "add",
    "pi-dispatch",
    "--",
    "/node/bin/node-x",
    "/pkg/dist/mcp.js",
  ]);
  assert.ok(globalArgs.includes("--global") && !localArgs.includes("--global"));

  const snippet = JSON.parse(manualMcpSnippet("opencode", "/node", "/mcp.js")) as Record<
    string,
    unknown
  >;
  assert.equal("mcpServers" in snippet, false);
  const mcp = snippet.mcp as Record<string, { type: string; command: string[]; enabled: boolean }>;
  assert.deepEqual(mcp["pi-dispatch"], {
    type: "local",
    command: ["/node", "/mcp.js"],
    enabled: true,
  });
});

test("buildMcpAddArgv：pi 的 --local 在 -l 于 -- 前、codex 忽略 local 差异及 removeArgv 形状", () => {
  const base = { nodePath: "/n/node", mcpJsPath: "/m/mcp.js" };
  assert.deepEqual(buildMcpAddArgv("pi", base).args, [
    "mcp",
    "add",
    "pi-dispatch",
    "--",
    "/n/node",
    "/m/mcp.js",
  ]);
  const piLocal = buildMcpAddArgv("pi", { ...base, local: true }).args;
  assert.deepEqual(piLocal, ["mcp", "add", "pi-dispatch", "-l", "--", "/n/node", "/m/mcp.js"]);
  assert.ok(piLocal.indexOf("-l") < piLocal.indexOf("--"));
  assert.deepEqual(
    buildMcpAddArgv("codex", base),
    buildMcpAddArgv("codex", { ...base, local: true }),
  );
  assert.deepEqual(buildMcpRemoveArgv("pi").args, ["mcp", "remove", "pi-dispatch"]);
  assert.deepEqual(buildMcpRemoveArgv("pi", { local: true }).args, [
    "mcp",
    "remove",
    "pi-dispatch",
    "-l",
  ]);
  assert.deepEqual(buildMcpRemoveArgv("codex"), {
    command: "codex",
    args: ["mcp", "remove", "pi-dispatch"],
  });
  assert.deepEqual(buildMcpRemoveArgv("opencode"), {
    command: "opencode",
    args: ["mcp", "remove", "pi-dispatch"],
  });
});

test("MCP JSON 对偶 1：坏 JSON 拒写且原文件字节不变 ↔ 合法 JSON 正常写入且保留其他 server 与顶层键", () => {
  const entry = { command: "/node", args: ["/mcp.js"] };
  for (const bad of ["{ broken", "null", "[1,2,3]", "123", '"str"']) {
    assert.throws(
      () => mergeMcpServerJson(bad, entry),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, "INVALID_JSON");
        return true;
      },
    );
  }

  const sb = makeSandbox("pair1");
  try {
    mkdirSync(join(sb.home, ".kimi-code"), { recursive: true });
    const file = join(sb.home, ".kimi-code", "mcp.json");
    writeFileSync(file, "{ broken original bytes\n", "utf8");
    const codeBad = runInSandbox(["--mcp", "kimi"], sb);
    assert.equal(codeBad, 1);
    assert.equal(readFileSync(file, "utf8"), "{ broken original bytes\n");
    assert.equal(existsSync(`${file}.bak-pi-dispatch`), false);
    assert.ok(sb.logs.join("\n").includes("失败项（1）"));

    const goodRaw =
      '{\n  "theme": "dark",\n  "mcpServers": {\n    "other": { "command": "other-bin" }\n  }\n}\n';
    writeFileSync(file, goodRaw, "utf8");
    const codeGood = runInSandbox(["--mcp", "kimi"], sb);
    assert.equal(codeGood, 0, sb.logs.join("\n"));
    const after = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    assert.equal(after.theme, "dark");
    const servers = after.mcpServers as Record<string, unknown>;
    assert.deepEqual(servers.other, { command: "other-bin" });
    assert.deepEqual(servers["pi-dispatch"], {
      command: process.execPath,
      args: [expectMcpJs(sb.npmRootG)],
    });
    assert.ok(readFileSync(file, "utf8").endsWith("\n"));
    assert.equal(readFileSync(`${file}.bak-pi-dispatch`, "utf8"), goodRaw);
    // 没有残留 .tmp 文件
    assert.ok(readdirSync(join(sb.home, ".kimi-code")).every((n) => !n.includes(".tmp-")));
  } finally {
    sb.cleanup();
  }
});

function expectMcpJs(stablePkgRootOrNpmRoot: string): string {
  // runInit 里 mcpJsPath 用 stableRoot/dist/mcp.js：mode npm-global 时 stableRoot = <npmRootG>/@goodali/pi-dispatch
  return join(stablePkgRootOrNpmRoot, "@goodali", "pi-dispatch", "dist", "mcp.js");
}

test("MCP JSON 对偶 2：默认不覆盖不同条目 ↔ 不存在能创建 + --force 覆盖并只留一份 .bak 备份 + unchanged 跳过", () => {
  const entry = { command: "/new-node", args: ["/new.js"] };
  const old = JSON.stringify({ mcpServers: { "pi-dispatch": { command: "/old", args: [] } } });
  assert.throws(() => mergeMcpServerJson(old, entry), /加 --force/);
  assert.equal(mergeMcpServerJson(null, entry).action, "create");

  const sb = makeSandbox("pair2");
  try {
    const file = join(sb.home, ".minimax", "mcp.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, old, "utf8");

    assert.equal(runInSandbox(["--mcp", "minimax"], sb), 1);
    assert.equal(readFileSync(file, "utf8"), old, "未 force 不写盘");

    assert.equal(runInSandbox(["--mcp", "minimax", "--force"], sb), 0);
    const first = JSON.parse(readFileSync(file, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    assert.deepEqual(first.mcpServers["pi-dispatch"], {
      type: "stdio",
      command: process.execPath,
      args: [expectMcpJs(sb.npmRootG)],
      enabled: true,
    });
    assert.equal(readFileSync(`${file}.bak-pi-dispatch`, "utf8"), old);

    // 第二次 force 覆盖仍只有这一个备份名，且备份更新为上一版
    const customOld = JSON.stringify({
      mcpServers: { "pi-dispatch": { command: "/custom", args: [] } },
    });
    writeFileSync(file, customOld, "utf8");
    assert.equal(runInSandbox(["--mcp", "minimax", "--force"], sb), 0);
    assert.equal(readFileSync(`${file}.bak-pi-dispatch`, "utf8"), customOld);
    assert.deepEqual(
      readdirSync(dirname(file)).filter((n) => n.includes(".bak")),
      ["mcp.json.bak-pi-dispatch"],
    );

    // unchanged：不再写盘、备份不变
    sb.logs.length = 0;
    assert.equal(runInSandbox(["--mcp", "minimax"], sb), 0);
    assert.ok(sb.logs.join("\n").includes("配置已一致，跳过写盘"));
    assert.equal(readFileSync(`${file}.bak-pi-dispatch`, "utf8"), customOld);

    // omp 条目形状与 minimax 区分
    const ompFile = join(sb.home, ".omp", "agent", "mcp.json");
    assert.equal(runInSandbox(["--mcp", "omp"], sb), 0);
    const ompJson = JSON.parse(readFileSync(ompFile, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    assert.deepEqual(ompJson.mcpServers["pi-dispatch"], {
      command: process.execPath,
      args: [expectMcpJs(sb.npmRootG)],
    });

    // 纯函数 unchanged 原文原样返回
    const identicalRaw = JSON.stringify({ mcpServers: { "pi-dispatch": entry } }, null, 2) + "\n";
    assert.deepEqual(mergeMcpServerJson(identicalRaw, entry), {
      text: identicalRaw,
      action: "unchanged",
    });
    assert.equal(mergeMcpServerJson(old, entry, { force: true }).action, "merge");
  } finally {
    sb.cleanup();
  }
});

test("mergeMcpServerJson：合并而非替换（mcpServers 其他项与顶层键都在）、tab 缩进沿用与非法 mcpServers 拒写", () => {
  const raw =
    '{\n\t"theme": "light",\n\t"otherTop": [1, 2],\n\t"mcpServers": {\n\t\t"keep": {\n\t\t\t"command": "keep-me"\n\t\t}\n\t}\n}\n';
  const entry = { command: "/node", args: ["/mcp.js"] };
  const merged = mergeMcpServerJson(raw, entry);
  assert.equal(merged.action, "merge");
  assert.ok(merged.text.includes('\t"theme"'), "tab 缩进沿用原文");
  const obj = JSON.parse(merged.text) as Record<string, unknown>;
  assert.deepEqual(obj.otherTop, [1, 2]);
  assert.equal(obj.theme, "light");
  assert.deepEqual((obj.mcpServers as Record<string, unknown>).keep, { command: "keep-me" });
  assert.deepEqual((obj.mcpServers as Record<string, unknown>)["pi-dispatch"], entry);

  // 默认 2 空格缩进；已有 mcpServers 缺省也补齐
  const noServers = mergeMcpServerJson('{"foo": 1}', entry);
  assert.deepEqual(JSON.parse(noServers.text), { foo: 1, mcpServers: { "pi-dispatch": entry } });
  assert.ok(noServers.text.includes('\n  "mcpServers"'));
  for (const bad of ['{"mcpServers": null}', '{"mcpServers": []}', '{"mcpServers": 3}']) {
    assert.throws(() => mergeMcpServerJson(bad, entry), /mcpServers/);
  }
});

test("稳定路径对偶 3（拦截侧）：_npx 缓存路径拒绝写进软链与 MCP（含 runInit 零落盘），稳定路径正常放行", () => {
  const home = join(tmpdir(), "dispatch-init-fake-h");
  const cwd = join(home, "p");
  const npxRoot = join(home, "_npx", "abcd1234", "node_modules");
  assert.equal(isNpxCachePath(npxRoot), true);
  assert.equal(isNpxCachePath("/a/b_npx/c"), false);

  const pure = resolveStablePkgRoot({
    mode: "npm-global",
    home,
    cwd,
    npmRootG: npxRoot,
  });
  assert.equal(pure.root, undefined);
  assert.ok(pure.error?.includes("_npx"));

  // runInit 侧：npmRootG 指向 _npx 时，软链和 MCP 都不落盘
  const sb = makeSandbox("npx-block");
  try {
    const badRoot = join(sb.dir, "_npx", "hash", "node_modules");
    mkdirSync(badRoot, { recursive: true });
    assert.equal(runInSandbox(["--link-cli", "--mcp", "kimi"], sb, { npmRootG: badRoot }), 1);
    assert.equal(existsSync(join(sb.home, ".local", "bin", "pi-dispatch")), false);
    assert.equal(existsSync(join(sb.home, ".kimi-code", "mcp.json")), false);
    assert.ok(sb.logs.join("\n").includes("_npx"));

    // 阳性对照：稳定 npmRootG 正常返回稳定 root 且无 error
    const stable = resolveStablePkgRoot(
      { mode: "npm-global", home, cwd, npmRootG: sb.npmRootG },
      () => true,
    );
    assert.deepEqual(stable, { root: join(sb.npmRootG, "@goodali", "pi-dispatch") });
  } finally {
    sb.cleanup();
  }
});

test("resolveStablePkgRoot 纯决策分支：npmRootG 空、pi 托管 local/global 与 currentPkgRoot _npx 触发全局安装", () => {
  const home = join(tmpdir(), "dispatch-init-rh");
  const cwd = join(home, "proj");
  assert.ok(resolveStablePkgRoot({ mode: "npm-global", home, cwd, npmRootG: "" }).error);
  assert.equal(
    resolveStablePkgRoot({ mode: "pi-managed", home, cwd, npmRootG: "", local: true }, () => true)
      .root,
    join(cwd, ".pi", "npm", "node_modules", "@goodali", "pi-dispatch"),
  );
  const piGlobalExpected = join(
    home,
    ".pi",
    "agent",
    "npm",
    "node_modules",
    "@goodali",
    "pi-dispatch",
  );
  assert.deepEqual(
    resolveStablePkgRoot({ mode: "pi-managed", home, cwd, npmRootG: "" }, () => false),
    {
      root: piGlobalExpected,
      install: "pi",
    },
  );
  // currentPkgRoot 在 _npx：root 仍返回全局稳定路径（不带 _npx）并安排 npm i -g
  const cur = resolveStablePkgRoot(
    {
      mode: "npm-global",
      home,
      cwd,
      npmRootG: join(home, "npm-root"),
      currentPkgRoot: join(home, "_npx", "abc", "node_modules", "@goodali", "pi-dispatch"),
    },
    () => true,
  );
  assert.equal(cur.install, "npm-global");
  assert.ok(cur.root && !cur.root.includes("_npx"));
});

test("稳定路径对偶 3（阳性侧）：稳定包路径确实写软链，lstat 是软链且 spawnSync 执行该软链跑出判词文本", () => {
  const sb = makeSandbox("link-pos");
  try {
    const pkgRoot = join(sb.npmRootG, "@goodali", "pi-dispatch");
    writeFakePkgBin(pkgRoot);
    const code = runInSandbox(["--link-cli"], sb);
    assert.equal(code, 0, sb.logs.join("\n"));
    const linkPath = join(sb.home, ".local", "bin", "pi-dispatch");
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
    assert.equal(planCliLink(sb.home, pkgRoot).linkPath, linkPath);
    assert.equal(
      resolve(dirname(linkPath), readlinkSync(linkPath)),
      join(pkgRoot, "dist", "pi-dispatch.js"),
    );
    assert.doesNotThrow(() => accessSync(linkPath, constants.X_OK));

    const targetLog = unverifiedClaudeFile(sb.dir);
    const runViaLink = spawnSync(linkPath, [targetLog], { encoding: "utf8" });
    assert.equal(runViaLink.status, 1, runViaLink.stderr);
    assert.match(runViaLink.stdout, /判词 unverified/);
    assert.match(runViaLink.stdout, /src\/b\.ts/);
  } finally {
    sb.cleanup();
  }
});

test("软链规则对偶 5：普通文件（含 --force）永不被覆盖 ↔ 空目录创建软链；指向别处软链与幂等与 win32 与 PATH 提示", () => {
  const sb = makeSandbox("link-rules");
  try {
    const pkgRoot = join(sb.npmRootG, "@goodali", "pi-dispatch");
    writeFakePkgBin(pkgRoot);
    const linkPath = join(sb.home, ".local", "bin", "pi-dispatch");
    mkdirSync(dirname(linkPath), { recursive: true });
    writeFileSync(linkPath, "regular-file-keep", "utf8");
    const rcRegular = runInSandbox(["--link-cli"], sb);
    assert.equal(rcRegular, 1);
    assert.equal(runInSandbox(["--link-cli", "--force"], sb), 1);
    assert.equal(lstatSync(linkPath).isSymbolicLink(), false);
    assert.equal(readFileSync(linkPath, "utf8"), "regular-file-keep");
    assert.ok(sb.logs.join("\n").includes("普通文件"));

    // 删掉普通文件后空位创建软链（阳性对照）
    rmSync(linkPath);
    assert.equal(runInSandbox(["--link-cli"], sb), 0);
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true);

    // 指向别处软链：无 force 不动，有 force 替换
    const elsewhere = join(sb.dir, "elsewhere");
    writeFileSync(elsewhere, "#!/bin/sh\necho other\n", { mode: 0o755 });
    chmodSync(elsewhere, 0o755);
    rmSync(linkPath);
    symlinkSync(elsewhere, linkPath);
    assert.equal(runInSandbox(["--link-cli"], sb), 0);
    assert.equal(resolve(dirname(linkPath), readlinkSync(linkPath)), elsewhere);
    assert.ok(sb.logs.join("\n").includes("指向别处"));
    assert.equal(runInSandbox(["--link-cli", "--force"], sb), 0);
    assert.notEqual(resolve(dirname(linkPath), readlinkSync(linkPath)), elsewhere);
    // 幂等跳过
    sb.logs.length = 0;
    assert.equal(runInSandbox(["--link-cli"], sb), 0);
    assert.ok(sb.logs.join("\n").includes("幂等跳过"));

    // PATH 提示与 .zshrc 不动
    writeFileSync(join(sb.home, ".zshrc"), "# keep rc\n", "utf8");
    sb.logs.length = 0;
    runInSandbox(["--link-cli"], sb, {
      env: { HOME: sb.home, PATH: sb.binDir, STUB_LOG: sb.logPath },
    });
    assert.ok(sb.logs.some((l) => l.includes('export PATH="$HOME/.local/bin:$PATH"')));
    sb.logs.length = 0;
    const localBin = join(sb.home, ".local", "bin");
    runInSandbox(["--link-cli"], sb, {
      env: { HOME: sb.home, PATH: `${localBin}:${sb.binDir}`, STUB_LOG: sb.logPath },
    });
    assert.equal(
      sb.logs.some((l) => l.includes('export PATH="$HOME/.local/bin')),
      false,
    );
    assert.equal(readFileSync(join(sb.home, ".zshrc"), "utf8"), "# keep rc\n");

    // win32 不建链
    const sbWin = makeSandbox("link-win");
    try {
      writeFakePkgBin(join(sbWin.npmRootG, "@goodali", "pi-dispatch"));
      assert.equal(runInSandbox(["--link-cli"], sbWin, { platform: "win32" }), 0);
      assert.equal(existsSync(join(sbWin.home, ".local", "bin", "pi-dispatch")), false);
      assert.ok(sbWin.logs.join("\n").includes("win32"));
    } finally {
      sbWin.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});

test("MCP 多目标部分失败不中断其余目标，失败项使整批退出 1（阳性：成功目标真实写入/调用）", () => {
  const sb = makeSandbox("partial-fail");
  try {
    writeFakePkgBin(join(sb.npmRootG, "@goodali", "pi-dispatch"));
    sb.makeStub(
      "claude",
      [
        `import { appendFileSync } from "node:fs";`,
        `appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: "claude", args: process.argv.slice(2) }) + "\\n");`,
        `if (process.argv[3] === "add") { process.stderr.write("boom-claude-err"); process.exit(7); }`,
        `process.exit(0);`,
      ].join("\n"),
    );
    sb.makeStub(
      "codex",
      [
        `import { appendFileSync } from "node:fs";`,
        `appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: "codex", args: process.argv.slice(2) }) + "\\n");`,
      ].join("\n"),
    );
    const code = runInSandbox(["--mcp", "claude,codex,kimi"], sb);
    assert.equal(code, 1, "有失败项整批非 0");
    const summaryText = sb.logs.join("\n");
    assert.ok(summaryText.includes("boom-claude-err"), "原样带出失败 stderr");
    assert.ok(summaryText.includes("成功项（") && summaryText.includes("失败项（1）"));

    // claude 第一个失败没有中断 codex 与 kimi：codex 被调用、kimi 文件落盘
    const calls = sb.readStubCalls();
    assert.ok(
      calls.some((c) => c.bin === "codex" && c.args[1] === "add"),
      "codex add 仍被调用",
    );
    assert.ok(existsSync(join(sb.home, ".kimi-code", "mcp.json")), "kimi JSON 仍被写入");
  } finally {
    sb.cleanup();
  }
});

test("MCP A 组缺命令跳过并打印手动片段、--force 先 remove 后 add 且 remove 非 0 仍继续 add、--local argv 透传", () => {
  const sb = makeSandbox("mcp-cli-rules");
  try {
    writeFakePkgBin(join(sb.npmRootG, "@goodali", "pi-dispatch"));
    // opencode 与 pi 不在 PATH：跳过但批次成功（exit 0），且打印 opencode mcp 片段
    assert.equal(runInSandbox(["--mcp", "opencode,pi"], sb), 0);
    const text = sb.logs.join("\n");
    assert.ok(text.includes("未找到 opencode 命令"));
    assert.ok(text.includes('"type": "local"') && text.includes("跳过：未找到命令 opencode"));
    assert.equal(sb.readStubCalls().length, 0);

    // 放 pi、opencode 与 claude stub 进来测 argv
    const logCalls = (name: string): string =>
      [
        `import { appendFileSync } from "node:fs";`,
        `appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: ${JSON.stringify(name)}, args: process.argv.slice(2) }) + "\\n");`,
        name === "pi"
          ? `if (process.argv.slice(2).includes("remove")) { process.stderr.write("no such server"); process.exit(3); }`
          : "",
      ].join("\n");
    sb.makeStub("pi", logCalls("pi"));
    sb.makeStub("claude", logCalls("claude"));
    sb.makeStub("opencode", logCalls("opencode"));

    // pi --local：带 -l 在 -- 前；pi --force：remove 非 0 忽略仍 add
    assert.equal(runInSandbox(["--mcp", "pi", "--local", "--force"], sb), 0);
    let calls = sb.readStubCalls().filter((c) => c.bin === "pi");
    assert.deepEqual(
      calls.map((c) => c.args[1]),
      ["remove", "add"],
    );
    assert.ok(calls[1]!.args.includes("-l"));

    // claude --local 用 project；opencode --local 去掉 --global
    assert.equal(runInSandbox(["--mcp", "claude", "--local"], sb), 0);
    assert.equal(runInSandbox(["--mcp", "opencode", "--local"], sb), 0);
    const lastClaude = sb
      .readStubCalls()
      .filter((c) => c.bin === "claude")
      .at(-1)!;
    assert.ok(lastClaude.args.includes("project") && lastClaude.args.includes("-s"));
    const lastOc = sb
      .readStubCalls()
      .filter((c) => c.bin === "opencode")
      .at(-1)!;
    assert.ok(!lastOc.args.includes("--global"));

    // codex --local 打印全局提示
    sb.makeStub(
      "codex",
      `import { appendFileSync } from "node:fs"; appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: "codex", args: process.argv.slice(2) }) + "\\n");`,
    );
    assert.equal(runInSandbox(["--mcp", "codex", "--local"], sb), 0);
    assert.ok(sb.logs.join("\n").includes("codex MCP 仅全局配置，按全局写入"));
  } finally {
    sb.cleanup();
  }
});

test("MCP B 组保护：--local 三家跳过、kimi 旧 .kimi 目录跳过不建 .kimi-code、--dry-run 零写文件零 spawn", () => {
  const sb = makeSandbox("b-group-guard");
  try {
    assert.equal(runInSandbox(["--mcp", "kimi,minimax,omp", "--local"], sb), 0);
    assert.deepEqual(readdirSync(sb.home), []);
    assert.ok(sb.logs.join("\n").includes("项目级 MCP 路径未核实"));

    mkdirSync(join(sb.home, ".kimi"), { recursive: true });
    assert.equal(runInSandbox(["--mcp", "kimi"], sb), 0);
    assert.equal(existsSync(join(sb.home, ".kimi-code")), false);
    assert.ok(sb.logs.join("\n").includes("旧 .kimi 目录"));

    // dry-run 完整动作：软链 + A/B 组 MCP + skill 全部零写入、零 stub 调用（只建只读统计用的包文件目录？连包目录也不建）
    const sb2 = makeSandbox("dry-run");
    try {
      sb2.makeStub(
        "claude",
        `import { appendFileSync } from "node:fs"; appendFileSync(process.env.STUB_LOG, "called\\n");`,
      );
      const code = runInSandbox(
        ["--link-cli", "--mcp", "claude,kimi,minimax,omp", "--skill", "--dry-run"],
        sb2,
      );
      assert.equal(code, 0, sb2.logs.join("\n"));
      assert.deepEqual(readdirSync(sb2.home), [], "dry-run 不在 HOME 写任何文件或目录");
      assert.equal(existsSync(sb2.logPath), false, "dry-run 不调用 claude/pi/npm 安装 stub");
      assert.match(sb2.logs.join("\n"), /\[dry-run\] claude mcp add/);
    } finally {
      sb2.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});

test("--mcp all 在本机检测到部分宿主时只配置检测到的宿主且 pi/pi-session 归一去重", () => {
  const sb = makeSandbox("mcp-all");
  try {
    writeFakePkgBin(join(sb.npmRootG, "@goodali", "pi-dispatch"));
    mkdirSync(join(sb.home, ".codex"), { recursive: true });
    mkdirSync(join(sb.home, ".kimi-code"), { recursive: true });
    sb.makeStub(
      "claude",
      [
        `import { appendFileSync } from "node:fs";`,
        `appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: "claude", args: process.argv.slice(2) }) + "\\n");`,
      ].join("\n"),
    );
    // 已安装 = claude（二进制）+ codex（.codex）+ kimi（.kimi-code）；pi/minimax/omp/opencode 未安装
    assert.equal(runInSandbox(["--mcp", "all"], sb), 0);
    // codex CLI 不在 PATH！.codex 目录让它被 all 选中，但 add 时未找到 codex 命令 → 记跳过不致命
    assert.ok(sb.logs.join("\n").includes("codex MCP：跳过：未找到命令 codex"));
    assert.ok(existsSync(join(sb.home, ".kimi-code", "mcp.json")));
    assert.equal(existsSync(join(sb.home, ".minimax")), false);
    assert.equal(existsSync(join(sb.home, ".omp")), false);
  } finally {
    sb.cleanup();
  }
});

test("裸 init 走 pi 托管：未装调 pi install 并链到 pi 托管根，已装跳过 install，不另拷 Skill 不配 MCP，local 加 -l", () => {
  const sb = makeSandbox("bare-pi");
  try {
    const piGlobalPkg = join(
      sb.home,
      ".pi",
      "agent",
      "npm",
      "node_modules",
      "@goodali",
      "pi-dispatch",
    );
    const fakeBinContent = readFileSync(
      (() => {
        const p = join(sb.dir, "tmp-pkg");
        return writeFakePkgBin(p);
      })(),
      "utf8",
    );
    sb.makeStub(
      "pi",
      [
        `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";`,
        `appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: "pi", args: process.argv.slice(2) }) + "\\n");`,
        `const root = ${JSON.stringify(piGlobalPkg)};`,
        `mkdirSync(root + "/dist", { recursive: true });`,
        `writeFileSync(root + "/package.json", '{"type":"module"}\\n');`,
        `writeFileSync(root + "/dist/pi-dispatch.js", ${JSON.stringify(fakeBinContent)}, { mode: 0o755 });`,
      ].join("\n"),
    );
    // 第一次：装 + 软链 + 真执行软链出判词
    assert.equal(runInSandbox([], sb), 0, sb.logs.join("\n"));
    let calls = sb.readStubCalls().filter((c) => c.bin === "pi");
    assert.deepEqual(
      calls.map((c) => c.args),
      [["install", "npm:@goodali/pi-dispatch"]],
    );
    const linkPath = join(sb.home, ".local", "bin", "pi-dispatch");
    assert.equal(
      resolve(dirname(linkPath), readlinkSync(linkPath)),
      join(piGlobalPkg, "dist", "pi-dispatch.js"),
    );
    const f = unverifiedClaudeFile(sb.dir);
    const viaPiLink = spawnSync(linkPath, [f], { encoding: "utf8" });
    assert.equal(viaPiLink.status, 1);
    assert.match(viaPiLink.stdout, /判词 unverified/);
    assert.equal(existsSync(join(sb.home, ".agents")), false, "pi.skills 已带 Skill，不另拷");
    assert.equal(existsSync(join(sb.home, ".kimi-code")), false, "裸 init 不配 MCP");
    assert.ok(sb.logs.join("\n").includes("pi remove npm:@goodali/pi-dispatch"));

    // 第二次：已装跳过 install
    assert.equal(runInSandbox([], sb), 0);
    calls = sb.readStubCalls().filter((c) => c.bin === "pi");
    assert.equal(calls.length, 1, "已安装不再调 pi install");
    assert.ok(sb.logs.join("\n").includes("pi 插件已安装，跳过 pi install"));

    // --local 裸 init：查 <cwd>/.pi/... 并 pi install -l，软链仍在 ~/.local/bin 但指向 local pi 根
    const sbLocal = makeSandbox("bare-pi-local");
    try {
      const localPkg = join(sbLocal.cwd, ".pi", "npm", "node_modules", "@goodali", "pi-dispatch");
      sbLocal.makeStub(
        "pi",
        [
          `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";`,
          `appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: "pi", args: process.argv.slice(2) }) + "\\n");`,
          `const root = ${JSON.stringify(localPkg)};`,
          `mkdirSync(root + "/dist", { recursive: true });`,
          `writeFileSync(root + "/package.json", '{"type":"module"}\\n');`,
          `writeFileSync(root + "/dist/pi-dispatch.js", ${JSON.stringify(fakeBinContent)}, { mode: 0o755 });`,
        ].join("\n"),
      );
      assert.equal(runInSandbox(["--local"], sbLocal), 0);
      assert.deepEqual(sbLocal.readStubCalls()[0]?.args, [
        "install",
        "npm:@goodali/pi-dispatch",
        "-l",
      ]);
      const localLink = join(sbLocal.home, ".local", "bin", "pi-dispatch");
      assert.equal(
        resolve(dirname(localLink), readlinkSync(localLink)),
        join(localPkg, "dist", "pi-dispatch.js"),
      );
    } finally {
      sbLocal.cleanup();
    }

    // pi install 失败：整批退 1、stderr 进失败摘要、不假装成功
    const sbFail = makeSandbox("bare-pi-fail");
    try {
      sbFail.makeStub("pi", `process.stderr.write("pi-install-boom"); process.exit(5);`);
      assert.equal(runInSandbox([], sbFail), 1);
      assert.ok(sbFail.logs.join("\n").includes("pi-install-boom"));
    } finally {
      sbFail.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});

test("裸 init 无 pi：提示「未检测到 pi CLI，仅配置 CLI」，链到全局 npm 根并在需要时走 stub npm i -g", () => {
  const sb = makeSandbox("bare-npm");
  try {
    const pkgRoot = join(sb.npmRootG, "@goodali", "pi-dispatch");
    const samplePkgDir = join(sb.dir, "sample-pkg");
    const sampleBin = writeFakePkgBin(samplePkgDir);
    const binContent = readFileSync(sampleBin, "utf8");
    sb.makeStub(
      "npm",
      [
        `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";`,
        `const a = process.argv.slice(2);`,
        `appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: "npm", args: a }) + "\\n");`,
        `if (a[0] === "root") { process.stdout.write(${JSON.stringify(sb.npmRootG)} + "\\n"); process.exit(0); }`,
        `if (a[0] === "i") {`,
        `  mkdirSync(${JSON.stringify(join(pkgRoot, "dist"))}, { recursive: true });`,
        `  writeFileSync(${JSON.stringify(join(pkgRoot, "package.json"))}, '{"type":"module"}\\n');`,
        `  writeFileSync(${JSON.stringify(join(pkgRoot, "dist", "pi-dispatch.js"))}, ${JSON.stringify(binContent)}, { mode: 0o755 });`,
        `  process.exit(0);`,
        `}`,
        `process.exit(1);`,
      ].join("\n"),
    );
    // 不给 deps.npmRootG，逼它走 stub `npm root -g` 查询；删掉全局包 package.json 触发 stub `npm i -g`
    rmSync(join(pkgRoot, "package.json"), { force: true });
    const code = runInit([], {
      home: sb.home,
      cwd: sb.cwd,
      env: { HOME: sb.home, PATH: sb.binDir, STUB_LOG: sb.logPath },
      log: (l) => sb.logs.push(l),
      errLog: (l) => sb.errs.push(l),
    });
    assert.equal(code, 0, sb.logs.join("\n"));
    assert.ok(sb.logs.join("\n").includes("未检测到 pi CLI，仅配置 CLI"));
    const npmCalls = sb.readStubCalls().filter((c) => c.bin === "npm");
    assert.deepEqual(
      npmCalls.map((c) => c.args),
      [
        ["root", "-g"],
        ["i", "-g", "@goodali/pi-dispatch"],
      ],
    );
    const linkPath = join(sb.home, ".local", "bin", "pi-dispatch");
    const out = spawnSync(linkPath, [unverifiedClaudeFile(sb.dir)], { encoding: "utf8" });
    assert.equal(out.status, 1, out.stderr);
    assert.match(out.stdout, /判词 unverified/);

    // npm i -g 失败 → 退 1 不建坏软链
    const sb2 = makeSandbox("bare-npm-fail");
    try {
      writeFakePkgBin(join(sb2.npmRootG, "@goodali", "pi-dispatch"));
      // 让 package.json 不在以触发 install，且 stub npm i 失败
      rmSync(join(sb2.npmRootG, "@goodali", "pi-dispatch", "package.json"));
      sb2.makeStub("npm", `process.stderr.write("npm-i-boom"); process.exit(9);`);
      assert.equal(runInSandbox([], sb2), 1);
      assert.ok(sb2.logs.join("\n").includes("npm-i-boom"));
    } finally {
      sb2.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});

test("--skill 与 --skill-dir：默认目录拷贝、一致跳过、不同未 force 不覆盖、force 覆盖、隐含 --skill 与同名提醒", () => {
  const sb = makeSandbox("skill");
  try {
    const srcBytes = readFileSync(SKILL_SRC);
    assert.equal(runInSandbox(["--skill"], sb), 0);
    const defaultDest = join(sb.home, ".agents", "skills", "pi-dispatch-audit", "SKILL.md");
    assert.deepEqual(readFileSync(defaultDest), srcBytes);
    assert.ok(sb.logs.join("\n").includes("pi.skills"));

    sb.logs.length = 0;
    assert.equal(runInSandbox(["--skill"], sb), 0);
    assert.ok(sb.logs.join("\n").includes("内容已一致"));

    writeFileSync(defaultDest, "modified", "utf8");
    sb.logs.length = 0;
    assert.equal(runInSandbox(["--skill"], sb), 0, "内容不同未 force 记跳过项不致命（口径一致）");
    assert.equal(readFileSync(defaultDest, "utf8"), "modified");
    assert.ok(sb.logs.join("\n").includes("未加 --force"));

    assert.equal(runInSandbox(["--skill", "--force"], sb), 0);
    assert.deepEqual(readFileSync(defaultDest), srcBytes);

    // --skill-dir 隐含 --skill，目标文件固定 <dir>/SKILL.md
    const customDir = join(sb.home, ".custom-skills", "mine");
    assert.equal(runInSandbox(["--skill-dir", customDir], sb), 0);
    assert.deepEqual(readFileSync(join(customDir, "SKILL.md")), srcBytes);

    // pi 包已装 + 自定义目录落在 ~/.agents/skills 下 → 额外同名提醒
    mkdirSync(join(sb.home, ".pi", "agent", "npm", "node_modules", "@goodali", "pi-dispatch"), {
      recursive: true,
    });
    writeFileSync(
      join(
        sb.home,
        ".pi",
        "agent",
        "npm",
        "node_modules",
        "@goodali",
        "pi-dispatch",
        "package.json",
      ),
      "{}",
    );
    const sb2Dir = join(sb.home, ".agents", "skills", "explicit-copy");
    sb.logs.length = 0;
    assert.equal(runInSandbox(["--skill-dir", sb2Dir], sb), 0);
    assert.ok(sb.logs.join("\n").includes("先到先得"));

    // dry-run 不拷
    const dryDir = join(sb.home, "dry-skill");
    assert.equal(runInSandbox(["--skill-dir", dryDir, "--dry-run"], sb), 0);
    assert.equal(existsSync(dryDir), false);
  } finally {
    sb.cleanup();
  }
});

test("resolveSkillSource：开发态真实路径找到文件、dist 布局 ../skills 候选命中、全缺失返回 undefined", () => {
  const found = resolveSkillSource(
    existsSync,
    pathToFileURL(join(root, "src", "bin", "init.ts")).href,
  );
  assert.equal(found, SKILL_SRC);
  const distBase = pathToFileURL("/virtual-pkg/dist/pi-dispatch.js").href;
  const seen: string[] = [];
  const distFound = resolveSkillSource((p) => {
    seen.push(p);
    return p === "/virtual-pkg/skills/pi-dispatch-audit/SKILL.md";
  }, distBase);
  assert.equal(distFound, "/virtual-pkg/skills/pi-dispatch-audit/SKILL.md");
  assert.equal(seen.length, 1, "第一个 ../skills 候选命中后不再查第二个");
  assert.equal(
    resolveSkillSource(() => false, distBase),
    undefined,
  );
});

test("Skill 与包接线契约：pi.skills、files、version 0.18.0、SKILL.md frontmatter 精确与正文规则", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    version: string;
    files: string[];
    pi: { skills?: string[]; extensions: string[] };
    scripts: Record<string, string>;
  };
  assert.equal(pkg.version, "0.18.0");
  assert.ok(pkg.files.includes("skills/"));
  assert.deepEqual(pkg.pi.skills, ["./skills"]);
  assert.ok(pkg.scripts.mutate!.includes("scripts/mutate-scoped.ts"));
  assert.ok(pkg.scripts.mutate!.includes("scripts/macos-sandbox.ts"));
  assert.ok(Object.values(pkg.scripts).every((v) => !v.includes("mutator")));

  const text = readFileSync(SKILL_SRC, "utf8");
  assert.match(
    text,
    /^---\nname: pi-dispatch-audit\ndescription: 查会话日志的自述有没有被工具记录支撑（手动审计 Claude Code、Codex、pi、Kimi 等会话）\ndisable-model-invocation: true\n---\n/,
  );
  assert.ok(text.includes("pi-session") && text.includes("--plain") && text.includes("来源"));
  assert.ok(text.includes("npx -y @goodali/pi-dispatch audit"));
  assert.ok(text.includes("disable-model-invocation: true"));
});

test("init 边界补充：缺参数选项、空 PATH 与不可执行文件不算已装、非 opencode 手动片段、env.HOME 定位", () => {
  const sb = makeSandbox("extra-edge");
  try {
    assert.equal(runInSandbox(["--mcp"], sb), 2);
    assert.ok(sb.errs.some((e) => e.includes("选项缺参数：--mcp")));

    // 非 opencode 手动片段给 mcpServers
    const claudeSnippet = JSON.parse(manualMcpSnippet("claude", "/node", "/m.js")) as Record<
      string,
      unknown
    >;
    assert.deepEqual((claudeSnippet.mcpServers as Record<string, unknown>)["pi-dispatch"], {
      command: "/node",
      args: ["/m.js"],
    });
    // buildMcpAddArgv 不传 nodePath 时用当前 process.execPath
    assert.equal(buildMcpAddArgv("codex", { mcpJsPath: "/m.js" }).args.at(-2), process.execPath);

    // PATH 里只有普通不可执行 pi 文件：不算 pi CLI 已装（走无 pi 分支）
    writeFileSync(join(sb.binDir, "pi"), "not executable", { mode: 0o644 });
    chmodSync(join(sb.binDir, "pi"), 0o644);
    const npmStubPkg = join(sb.npmRootG, "@goodali", "pi-dispatch");
    writeFakePkgBin(npmStubPkg);
    const code = runInit([], {
      cwd: sb.cwd,
      env: { HOME: sb.home, PATH: `:${sb.binDir}:`, STUB_LOG: sb.logPath },
      npmRootG: sb.npmRootG,
      log: (l) => sb.logs.push(l),
      errLog: (l) => sb.errs.push(l),
    });
    assert.equal(code, 0, sb.logs.join("\n"));
    assert.ok(sb.logs.join("\n").includes("未检测到 pi CLI，仅配置 CLI"));

    // 空 PATH：commandInPath 直接 false（detectInstalledHosts 全看配置目录）
    assert.deepEqual(detectInstalledHosts("", sb.home), []);

    // B 组旧 .kimi 与 .kimi-code 同时存在：正常写 .kimi-code
    mkdirSync(join(sb.home, ".kimi"), { recursive: true });
    mkdirSync(join(sb.home, ".kimi-code"), { recursive: true });
    assert.equal(runInSandbox(["--mcp", "kimi"], sb), 0);
    assert.ok(existsSync(join(sb.home, ".kimi-code", "mcp.json")));

    // --mcp 单独 dry-run（不带 --link-cli）也不写盘
    rmSync(join(sb.home, ".kimi-code", "mcp.json"));
    assert.equal(runInSandbox(["--mcp", "kimi", "--dry-run"], sb), 0);
    assert.equal(existsSync(join(sb.home, ".kimi-code", "mcp.json")), false);

    // 已存在文件读不了（权限 000）：catch 后记失败项，不写坏文件
    writeFileSync(join(sb.home, ".kimi-code", "mcp.json"), '{"mcpServers":{}}', { mode: 0o600 });
    chmodSync(join(sb.home, ".kimi-code", "mcp.json"), 0o000);
    try {
      const codeRead = runInSandbox(["--mcp", "kimi"], sb);
      assert.equal(codeRead, 1);
    } finally {
      chmodSync(join(sb.home, ".kimi-code", "mcp.json"), 0o600);
    }
  } finally {
    sb.cleanup();
  }
});

test("init 默认值与守卫补充：零 deps 走 console 与 homedir（不触发可选链崩）、env.HOME 生效、flagErrorReason 各分支", (t) => {
  const logSpy = t.mock.method(console, "log", () => {});
  const errSpy = t.mock.method(console, "error", () => {});
  // 零 deps（deps.env 为 undefined）：--help 与坏参数均直接返回，不写任何文件
  assert.equal(runInit(["--help"]), 0);
  assert.ok(
    logSpy.mock.calls.some((c) => String(c.arguments[0]).includes("用法：pi-dispatch init")),
  );
  assert.equal(runInit(["--bad-flag"]), 2);
  assert.ok(
    errSpy.mock.calls.some((c) => String(c.arguments[0]).includes("不认识的选项：--bad-flag")),
  );
  logSpy.mock.restore();
  errSpy.mock.restore();

  // deps.env.HOME 定位（deps.home 省略）：dry-run 软链路径落在 env.HOME 下
  const customHome = join(tmpdir(), "dispatch-init-env-home-only");
  const logs: string[] = [];
  const code = runInit(["--link-cli", "--dry-run"], {
    env: { HOME: customHome, PATH: "/fake-empty-path" },
    npmRootG: join(tmpdir(), "dispatch-init-env-npm"),
    log: (l) => logs.push(l),
    errLog: () => {},
  });
  assert.equal(code, 0);
  assert.ok(logs.join("\n").includes(join(customHome, ".local", "bin", "pi-dispatch")));

  // flagErrorReason 三个正则分支与多行首行空串
  assert.equal(flagErrorReason(new Error("Unknown option '--zz'")), "不认识的选项：--zz");
  assert.equal(flagErrorReason(new Error("Option '--mcp' argument missing")), "选项缺参数：--mcp");
  assert.equal(flagErrorReason(new Error("\nsecond line")), "参数写法不认识：\nsecond line");
  assert.equal(flagErrorReason("plain failure\nnext"), "参数写法不认识：plain failure");
});

test("init stableRoot 决策分支：npm root -g 失败但 stdout 非空不进入 npm i -g；--mcp 非法值错误文案带坏值", () => {
  const sb = makeSandbox("npm-root-fail");
  try {
    sb.makeStub(
      "npm",
      [
        `import { appendFileSync } from "node:fs";`,
        `appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: "npm", args: process.argv.slice(2) }) + "\\n");`,
        `process.stdout.write("/bogus-from-stdout");`,
        `process.exit(1);`,
      ].join("\n"),
    );
    const code = runInSandbox(["--link-cli"], sb, { npmRootG: undefined });
    assert.equal(code, 1);
    assert.deepEqual(
      sb.readStubCalls().map((c) => c.args),
      [["root", "-g"]],
      "npm root -g 失败后不得接着 npm i -g",
    );
    assert.ok(sb.logs.join("\n").includes("npm root -g 为空"));

    sb.errs.length = 0;
    assert.equal(runInSandbox(["--mcp", "pi,nope-one"], sb), 2);
    assert.ok(
      sb.errs.some((e) => e.endsWith("：nope-one")),
      "外层 bad 只取 norm.invalid 本身",
    );
    sb.errs.length = 0;
    assert.equal(runInSandbox(["--mcp", ",,"], sb), 2);
    assert.ok(
      sb.errs.some((e) => e.endsWith("：,,")),
      "内层 (values.mcp || []) 保留逗号串原样",
    );
  } finally {
    sb.cleanup();
  }
});

test("init pi 托管根优先级：preferPiRoot 在 install 后仍无 package.json 时也保持 pi 根，piRootAlready 单独命中时选 pi 根", () => {
  // 情形 1：preferPiRoot=true、piRootAlready=false（pi install 退 0 但没写出 package.json）
  const sb1 = makeSandbox("pi-prefer-only");
  try {
    sb1.makeStub("pi", `process.exit(0);`);
    assert.equal(runInSandbox([], sb1), 1);
    const link = join(sb1.home, ".local", "bin", "pi-dispatch");
    const piExpected = join(
      sb1.home,
      ".pi",
      "agent",
      "npm",
      "node_modules",
      "@goodali",
      "pi-dispatch",
      "dist",
      "pi-dispatch.js",
    );
    assert.equal(resolve(dirname(link), readlinkSync(link)), piExpected);
  } finally {
    sb1.cleanup();
  }

  // 情形 2：preferPiRoot=false、piRootAlready=true（显式 --link-cli 且 pi 托管包已存在）→ 用 pi 托管根
  const sb2 = makeSandbox("pi-existing-only");
  try {
    const piPkg = join(sb2.home, ".pi", "agent", "npm", "node_modules", "@goodali", "pi-dispatch");
    writeFakePkgBin(piPkg);
    assert.equal(runInSandbox(["--link-cli"], sb2), 0, sb2.logs.join("\n"));
    const link = join(sb2.home, ".local", "bin", "pi-dispatch");
    assert.equal(resolve(dirname(link), readlinkSync(link)), join(piPkg, "dist", "pi-dispatch.js"));
  } finally {
    sb2.cleanup();
  }

  // pi install 失败但 stderr 为空、信息在 stdout：失败摘要仍带出 stdout 文案，且 mode 仍按 pi 托管根
  const sb3 = makeSandbox("pi-out-fail");
  try {
    sb3.makeStub("pi", `process.stdout.write("pi-install-out-msg"); process.exit(6);`);
    assert.equal(runInSandbox([], sb3), 1);
    assert.ok(sb3.logs.join("\n").includes("pi-install-out-msg"));
  } finally {
    sb3.cleanup();
  }
});

test("init A 组失败信息 stdout 兜底与 codex local 提示排他，以及非 link 与 win32 不打印 PATH 提示", () => {
  const sb = makeSandbox("mcp-fail-out");
  try {
    writeFakePkgBin(join(sb.npmRootG, "@goodali", "pi-dispatch"));
    sb.makeStub("claude", `process.stdout.write("claude-add-stdout-only"); process.exit(4);`);
    assert.equal(runInSandbox(["--mcp", "claude", "--local"], sb), 1);
    assert.ok(sb.logs.join("\n").includes("claude-add-stdout-only"));
    // local 非 codex 目标不得打 codex 全局提示
    assert.ok(!sb.logs.join("\n").includes("codex MCP 仅全局配置"));

    sb.logs.length = 0;
    assert.equal(runInSandbox(["--skill"], sb), 0);
    assert.equal(
      sb.logs.some((l) => l.includes('export PATH="$HOME/.local/bin')),
      false,
      "--skill 不建软链时不应打 PATH export 提示",
    );
  } finally {
    sb.cleanup();
  }

  const sbWin = makeSandbox("win-path-hint");
  try {
    writeFakePkgBin(join(sbWin.npmRootG, "@goodali", "pi-dispatch"));
    runInSandbox(["--link-cli"], sbWin, { platform: "win32" });
    assert.equal(
      sbWin.logs.some((l) => l.includes('export PATH="$HOME/.local/bin')),
      false,
      "win32 不打 POSIX export PATH 提示",
    );
  } finally {
    sbWin.cleanup();
  }
});

test("init 同名 Skill 提醒四象限：pi 装否 × 目标目录是否在 ~/.agents/skills 或 ~/.pi 下", () => {
  const reminder = "提醒：目标目录在";
  for (const [piInstalled, dirKind, expectReminder] of [
    [false, "agents", false],
    [true, "outside", false],
    [true, "pi-home", true],
    [true, "agents", true],
  ] as const) {
    const sb = makeSandbox(`skill-quad-${piInstalled}-${dirKind}`);
    try {
      if (piInstalled) {
        const pkgDir = join(
          sb.home,
          ".pi",
          "agent",
          "npm",
          "node_modules",
          "@goodali",
          "pi-dispatch",
        );
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, "package.json"), "{}");
      }
      const skillDir =
        dirKind === "agents"
          ? join(sb.home, ".agents", "skills", "case")
          : dirKind === "pi-home"
            ? join(sb.home, ".pi", "manual-skills", "case")
            : join(sb.home, "other-place", "case");
      assert.equal(runInSandbox(["--skill-dir", skillDir], sb), 0);
      assert.equal(
        sb.logs.some((l) => l.includes(reminder)),
        expectReminder,
        `pi=${piInstalled} kind=${dirKind}`,
      );
    } finally {
      sb.cleanup();
    }
  }
});

test("pi-dispatch init 前置分流源码透传：init --help 不被 demo parse 拦截且只打印一份用法", () => {
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "src/bin/pi-dispatch.ts", "init", "--help"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^用法：pi-dispatch init/);
  assert.equal(child.stderr, "");
  assert.equal(child.stdout.match(/用法：/g)?.length, 1, "init 用法只打印一次（门面不重复打印）");

  const direct = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "src/bin/init.ts", "--help"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /^用法：pi-dispatch init/);
});

test("init 补充反变异：pathEnv 回落 process.env.PATH 找命令、--skill 单独跑不触发 npm root -g", () => {
  const sb = makeSandbox("path-fallback-init");
  try {
    writeFakePkgBin(join(sb.npmRootG, "@goodali", "pi-dispatch"));
    sb.makeStub(
      "claude",
      [
        `import { appendFileSync } from "node:fs";`,
        `appendFileSync(process.env.STUB_LOG, JSON.stringify({ bin: "claude", args: process.argv.slice(2) }) + "\\n");`,
      ].join("\n"),
    );
    const prevPath = process.env.PATH;
    process.env.PATH = sb.binDir;
    try {
      const code = runInit(["--mcp", "claude"], {
        home: sb.home,
        cwd: sb.cwd,
        env: { HOME: sb.home, STUB_LOG: sb.logPath },
        npmRootG: sb.npmRootG,
        log: () => {},
        errLog: () => {},
      });
      assert.equal(code, 0);
      assert.ok(
        sb.readStubCalls().some((c) => c.bin === "claude"),
        "回落 process.env.PATH 后确实调用到 claude",
      );
    } finally {
      process.env.PATH = prevPath;
    }

    const sb2 = makeSandbox("skill-no-npm");
    try {
      const logs: string[] = [];
      const emptyBin = join(sb2.dir, "empty-bin");
      mkdirSync(emptyBin);
      const code = runInit(["--skill"], {
        home: sb2.home,
        cwd: sb2.cwd,
        env: { HOME: sb2.home, PATH: emptyBin },
        log: (l) => logs.push(l),
        errLog: (l) => logs.push(l),
      });
      assert.equal(code, 0);
      assert.ok(
        !logs.join("\n").includes("npm root -g 为空"),
        "--skill 单独跑不应查询 npm root -g",
      );
      assert.ok(existsSync(join(sb2.home, ".agents", "skills", "pi-dispatch-audit", "SKILL.md")));
    } finally {
      sb2.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});
