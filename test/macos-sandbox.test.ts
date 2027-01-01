import assert from "node:assert/strict";
// scripts/macos-sandbox.ts 纯函数与编排分支测试：全跨平台，不真调 sandbox-exec。
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildSeatbeltProfile,
  evaluatePreflight,
  filterCopyPaths,
  parseSandboxArgs,
  planModelAuth,
  resolveModelAuthArg,
  runMacosSandbox,
  sandboxEnv,
} from "../scripts/macos-sandbox.ts";
import type { ChildLike, SandboxDeps, SpawnLike, SpawnSyncLike } from "../scripts/macos-sandbox.ts";

const SCRIPTS_TEST_TS = fileURLToPath(new URL("../scripts/test.ts", import.meta.url));

describe("parseSandboxArgs", () => {
  it("--test 模式原样透传文件与旗标参数", () => {
    const r = parseSandboxArgs(["--keep", "--test", "test/a.test.ts", "--test-name-pattern=foo"]);
    assert.ok(!("error" in r));
    assert.equal(r.testMode, true);
    assert.equal(r.keep, true);
    assert.deepEqual(r.passthrough, ["test/a.test.ts", "--test-name-pattern=foo"]);
    assert.deepEqual(r.innerCmd, [
      process.execPath,
      SCRIPTS_TEST_TS,
      "test/a.test.ts",
      "--test-name-pattern=foo",
    ]);
  });

  it("--test 支持任意位置 wrapper 旗标与 --key=value 写法", () => {
    const r = parseSandboxArgs([
      "--timeout-ms=5000",
      "--test",
      "--max-disk-mb",
      "100",
      "--allow-net",
      "test/x.test.ts",
    ]);
    assert.ok(!("error" in r));
    assert.equal(r.timeoutMs, 5000);
    assert.equal(r.maxDiskMb, 100);
    assert.equal(r.allowNet, true);
    assert.deepEqual(r.passthrough, ["test/x.test.ts"]);
  });

  it("--test 与 -- 同用报错", () => {
    assert.ok("error" in parseSandboxArgs(["--test", "--", "node", "-v"]));
    assert.ok("error" in parseSandboxArgs(["--", "--test"]));
  });

  it("非法 timeout/maxDisk（0、负数、非数字、非整数、缺值）报错", () => {
    for (const bad of ["0", "-1", "NaN", "abc", "1.5", ""]) {
      assert.ok("error" in parseSandboxArgs(["--timeout-ms", bad]), `timeout ${bad}`);
      assert.ok("error" in parseSandboxArgs([`--max-disk-mb=${bad}`]), `disk ${bad}`);
    }
    assert.ok("error" in parseSandboxArgs(["--timeout-ms"]));
  });

  it("通用模式 -- 后内层命令正确解析；-- 后为空回退默认测试命令", () => {
    const r = parseSandboxArgs(["--allow-net", "--", "node", "-e", "console.log(1)"]);
    assert.ok(!("error" in r));
    assert.equal(r.allowNet, true);
    assert.deepEqual(r.innerCmd, ["node", "-e", "console.log(1)"]);

    const empty = parseSandboxArgs(["--keep", "--"]);
    assert.ok(!("error" in empty));
    assert.deepEqual(empty.innerCmd, [process.execPath, SCRIPTS_TEST_TS]);
  });

  it("通用模式未加 -- 带裸参数或未知旗标报错", () => {
    assert.ok("error" in parseSandboxArgs(["test/a.test.ts"]));
    assert.ok("error" in parseSandboxArgs(["--unknown"]));
  });
});

describe("buildSeatbeltProfile", () => {
  const base = {
    sbRoot: "/private/tmp/sb-root",
    hostRepo: "/host/repo",
    realHome: "/home/example",
    allowNetwork: false,
  };

  it("默认 profile 规则齐备且不放开外网与 appleevent", () => {
    const p = buildSeatbeltProfile(base);
    assert.ok(p.includes("(deny network*)"));
    assert.ok(!p.split("\n").includes("(allow network-outbound)"));
    assert.ok(p.includes('(allow network-outbound (remote ip "localhost:*"))'));
    assert.ok(p.includes(`(deny file-read* (subpath "${base.hostRepo}"))`));
    for (const sub of [".ssh", ".aws", ".gnupg", ".pi", ".config/alma", "Library/Keychains"]) {
      assert.ok(p.includes(`(deny file-read* (subpath "${base.realHome}/${sub}"))`), sub);
    }
    assert.ok(p.includes('(allow process-exec (with no-sandbox) (literal "/bin/ps"))'));
    assert.ok(!p.includes("appleevent-send"));
    assert.ok(p.indexOf("(deny file-write*)") < p.indexOf("(allow file-write*"));
  });

  it("路径含双引号时正确转义", () => {
    const p = buildSeatbeltProfile({ ...base, hostRepo: '/host/we"ird\\repo' });
    assert.ok(p.includes('(deny file-read* (subpath "/host/we\\"ird\\\\repo"))'));
  });

  it("allowNetwork: true 追加 (allow network-outbound)", () => {
    const p = buildSeatbeltProfile({ ...base, allowNetwork: true });
    assert.ok(p.split("\n").includes("(allow network-outbound)"));
    assert.ok(
      p.indexOf('(allow network-bind (local ip "localhost:*"))') <
        p.indexOf("(allow network-outbound)\n"),
    );
  });
});

describe("filterCopyPaths / sandboxEnv / evaluatePreflight", () => {
  it("filterCopyPaths 过滤忽略目录、绝对路径与 .. 段，去重排序", () => {
    const text = [
      "b.ts",
      "node_modules/x",
      "target/y",
      ".metrics/z",
      "/abs/p",
      "a/../b",
      "a.ts",
      "b.ts",
      "",
    ].join("\0");
    assert.deepEqual(filterCopyPaths(text), ["a.ts", "b.ts"]);
  });

  it("sandboxEnv 设置沙箱变量并擦掉继承的测试上下文", () => {
    const env = sandboxEnv(
      { PATH: "/usr/bin", NODE_TEST_CONTEXT: "child", PI_DISPATCH_DEPTH: "2", HOME: "/realhome" },
      "/sb",
      "/node/bin",
    );
    assert.equal(env.PD_SEATBELT_ACTIVE, "1");
    assert.equal(env.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN, "false");
    assert.equal(env.HOME, join("/sb", "home"));
    assert.equal(env.TMPDIR, join("/sb", "tmp"));
    assert.equal(env.NODE_TEST_CONTEXT, undefined);
    assert.equal(env.PI_DISPATCH_DEPTH, undefined);
    assert.equal(env.LC_ALL, "C.UTF-8");
    assert.ok(env.PATH?.startsWith("/node/bin:"));
  });

  it("evaluatePreflight 判定各失败与通过分支", () => {
    assert.equal(evaluatePreflight("not json", { allowNetwork: false }).ok, false);
    assert.equal(
      evaluatePreflight(JSON.stringify({ readHost: true, writeHost: false, netExternal: false }), {
        allowNetwork: false,
      }).ok,
      false,
    );
    assert.equal(
      evaluatePreflight(JSON.stringify({ readHost: false, writeHost: true, netExternal: false }), {
        allowNetwork: false,
      }).ok,
      false,
    );
    assert.equal(
      evaluatePreflight(JSON.stringify({ readHost: false, writeHost: false, netExternal: true }), {
        allowNetwork: false,
      }).ok,
      false,
    );
    assert.equal(
      evaluatePreflight(JSON.stringify({ readHost: false, writeHost: false, netExternal: false }), {
        allowNetwork: false,
      }).ok,
      true,
    );
    assert.equal(
      evaluatePreflight(JSON.stringify({ readHost: false, writeHost: false, netExternal: true }), {
        allowNetwork: true,
      }).ok,
      true,
    );
  });
});

function makeFakeChild(onSpawn: (child: EventEmitter & ChildLike) => void): ChildLike {
  const emitter = new EventEmitter() as EventEmitter & ChildLike;
  emitter.pid = 424242;
  onSpawn(emitter);
  return emitter;
}

async function withFixture<T>(
  fn: (fixture: { hostRepo: string; tempParent: string }) => Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "pd-sb-fixture-"));
  const hostRepo = join(root, "host");
  const tempParent = join(root, "temps");
  mkdirSync(join(hostRepo, "node_modules"), { recursive: true });
  mkdirSync(join(hostRepo, "scripts"), { recursive: true });
  mkdirSync(tempParent, { recursive: true });
  writeFileSync(join(hostRepo, "package.json"), '{"name":"fixture"}\n');
  writeFileSync(join(hostRepo, "scripts", "test.ts"), "// fixture\n");
  try {
    return await fn({ hostRepo, tempParent });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("runMacosSandbox 编排分支（注入假 deps）", () => {
  it("非 darwin 或 PD_SEATBELT_ACTIVE=1：直接跑内层命令，不调 sandbox-exec、不建沙箱目录，透传退出码", async () => {
    for (const [platform, env] of [
      ["linux", {}],
      ["darwin", { PD_SEATBELT_ACTIVE: "1" }],
    ] as const) {
      const calls: Array<{ cmd: string; args: string[]; opts?: Record<string, unknown> }> = [];
      const deps: SandboxDeps = {
        platform,
        env,
        spawnSync: (cmd, args, opts) => {
          calls.push({ cmd, args, opts });
          return { status: 7, stdout: "", stderr: "" };
        },
        spawn: () => {
          throw new Error("不应调用 async spawn");
        },
      };
      const code = await runMacosSandbox(["--test", "test/a.test.ts"], deps);
      assert.equal(code, 7);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.cmd, process.execPath);
      assert.deepEqual(calls[0]!.args.slice(0, 2), [SCRIPTS_TEST_TS, "test/a.test.ts"]);
      assert.ok(
        !calls.some((c) => c.cmd.includes("sandbox-exec") || c.cmd === "cp" || c.cmd === "git"),
      );
    }
  });

  it("darwin 正常路径顺序为 副本/profile → 预检 → 内层 sandbox-exec，返回码透传且 SB 被删", async () => {
    await withFixture(async ({ hostRepo, tempParent }) => {
      const order: string[] = [];
      const syncCalls: string[][] = [];
      const spawnArgs: string[][] = [];
      let sbRootSeen = "";
      const runSync: SpawnSyncLike = (cmd, args) => {
        syncCalls.push([cmd, ...args]);
        if (cmd === "git") return { status: 0, stdout: "package.json\0", stderr: "" };
        if (cmd === "/usr/bin/sandbox-exec") {
          order.push("preflight");
          const profilePath = args[1]!;
          sbRootSeen = profilePath.slice(0, profilePath.indexOf("/sandbox.sb"));
          assert.ok(existsSync(join(sbRootSeen, "sandbox.sb")));
          return {
            status: 0,
            stdout: JSON.stringify({ readHost: false, writeHost: false, netExternal: false }),
            stderr: "",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      };
      const runSpawn: SpawnLike = (_cmd, args) => {
        order.push("inner");
        spawnArgs.push(args);
        return makeFakeChild((child) => {
          setImmediate(() => child.emit("close", 3, null));
        });
      };
      const code = await runMacosSandbox(["--test", "test/a.test.ts"], {
        platform: "darwin",
        env: {},
        hasSandboxExec: () => true,
        hostRepo,
        tempParent,
        spawnSync: runSync,
        spawn: runSpawn,
      });
      assert.equal(code, 3);
      assert.deepEqual(order, ["preflight", "inner"]);
      assert.ok(syncCalls.some((c) => c[0] === "cp"));
      assert.ok(spawnArgs[0]!.includes(join(sbRootSeen, "repo", "scripts", "test.ts")));
      assert.equal(existsSync(sbRootSeen), false, "SB 目录结束后应删除");
    });
  });

  it("darwin 预检失败：内层 sandbox-exec 调用次数为 0，返回非 0 且清理 SB", async () => {
    await withFixture(async ({ hostRepo, tempParent }) => {
      let asyncSpawnCount = 0;
      let sbRootSeen = "";
      const code = await runMacosSandbox([], {
        platform: "darwin",
        env: {},
        hasSandboxExec: () => true,
        hostRepo,
        tempParent,
        spawnSync: (cmd, args) => {
          if (cmd === "git") return { status: 0, stdout: "", stderr: "" };
          if (cmd === "/usr/bin/sandbox-exec") {
            const profilePath = args[1]!;
            sbRootSeen = profilePath.slice(0, profilePath.indexOf("/sandbox.sb"));
            return {
              status: 0,
              stdout: JSON.stringify({ readHost: true, writeHost: false, netExternal: false }),
              stderr: "boom",
            };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
        spawn: () => {
          asyncSpawnCount++;
          throw new Error("预检失败不应启动内层命令");
        },
      });
      assert.notEqual(code, 0);
      assert.equal(asyncSpawnCount, 0);
      assert.ok(sbRootSeen !== "");
      assert.equal(existsSync(sbRootSeen), false);
    });
  });
  it("darwin 内层非 0 失败时把 tmp/pd-mut-audit-* 小票导出到沙箱外再拆房，exit 0 不导出", async () => {
    await withFixture(async ({ hostRepo, tempParent }) => {
      for (const [innerExit, expectSalvage] of [
        [1, true],
        [0, false],
      ] as const) {
        const code = await runMacosSandbox(["--test", "test/a.test.ts"], {
          platform: "darwin",
          env: {},
          hasSandboxExec: () => true,
          hostRepo,
          tempParent,
          spawnSync: (cmd, _args) => {
            if (cmd === "git") return { status: 0, stdout: "package.json\0", stderr: "" };
            if (cmd === "/usr/bin/sandbox-exec") {
              return {
                status: 0,
                stdout: JSON.stringify({ readHost: false, writeHost: false, netExternal: false }),
                stderr: "",
              };
            }
            return { status: 0, stdout: "", stderr: "" };
          },
          spawn: (_cmd, args) =>
            makeFakeChild((child) => {
              const profilePath = args[1]!;
              const sbRoot = profilePath.slice(0, profilePath.indexOf("/sandbox.sb"));
              const logDir = join(sbRoot, "tmp", "pd-mut-audit-unit");
              mkdirSync(logDir, { recursive: true });
              writeFileSync(join(logDir, "wrapper.jsonl"), `exit=${innerExit}\n`);
              setImmediate(() => child.emit("close", innerExit, null));
            }),
        });
        assert.equal(code, innerExit);
        const salvaged = readdirSync(tempParent)
          .filter((n) => n.startsWith("pd-salvage-"))
          .map((n) => join(tempParent, n, "pd-mut-audit-unit", "wrapper.jsonl"));
        if (expectSalvage) {
          assert.equal(salvaged.length, 1, "失败小票应在沙箱外保留 1 份");
          assert.equal(readFileSync(salvaged[0]!, "utf8"), `exit=${innerExit}\n`);
        } else {
          assert.equal(salvaged.length, 0, "成功退出不应导出小票");
        }
        for (const n of readdirSync(tempParent).filter((x) => x.startsWith("pd-salvage-"))) {
          rmSync(join(tempParent, n), { recursive: true, force: true });
        }
      }
    });
  });
  it("darwin 通用模式内层若传宿主仓内脚本绝对路径，自动映射为沙箱副本内路径", async () => {
    await withFixture(async ({ hostRepo, tempParent }) => {
      const hostScript = join(hostRepo, "scripts", "check-mutations.ts");
      mkdirSync(join(hostRepo, "scripts"), { recursive: true });
      writeFileSync(hostScript, "// fixture\n");
      let capturedArgs: string[] = [];
      let sbRootSeen = "";
      const code = await runMacosSandbox(["--", process.execPath, hostScript], {
        platform: "darwin",
        env: {},
        hasSandboxExec: () => true,
        hostRepo,
        tempParent,
        spawnSync: (cmd, _args) => {
          if (cmd === "git")
            return {
              status: 0,
              stdout: "package.json\0\nscripts/check-mutations.ts\0",
              stderr: "",
            };
          if (cmd === "/usr/bin/sandbox-exec")
            return {
              status: 0,
              stdout: JSON.stringify({ readHost: false, writeHost: false, netExternal: false }),
              stderr: "",
            };
          return { status: 0, stdout: "", stderr: "" };
        },
        spawn: (_cmd, args) =>
          makeFakeChild((child) => {
            sbRootSeen = String(args[1]).slice(0, String(args[1]).indexOf("/sandbox.sb"));
            capturedArgs = args;
            setImmediate(() => child.emit("close", 0, null));
          }),
      });
      assert.equal(code, 0);
      assert.ok(capturedArgs.includes(join(sbRootSeen, "repo", "scripts", "check-mutations.ts")));
      assert.ok(!capturedArgs.includes(hostScript));
    });
  });
  it("darwin 缺 /usr/bin/sandbox-exec（hasSandboxExec=false）时拒绝无沙箱运行返回 2 且绝不启动子进程", async () => {
    let syncCalls = 0;
    let asyncCalls = 0;
    await withFixture(async ({ hostRepo, tempParent }) => {
      const code = await runMacosSandbox(["--test", "test/a.test.ts"], {
        platform: "darwin",
        env: {},
        hasSandboxExec: () => false,
        hostRepo,
        tempParent,
        spawnSync: () => {
          syncCalls++;
          return { status: 0, stdout: "", stderr: "" };
        },
        spawn: () => {
          asyncCalls++;
          throw new Error("缺 sandbox-exec 时不应启动子进程");
        },
      });
      assert.equal(code, 2);
      assert.equal(syncCalls, 0);
      assert.equal(asyncCalls, 0);
    });
  });
});

const U6_MODELS = JSON.stringify({
  providers: {
    "local-gw": {
      baseUrl: "http://127.0.0.1:3425/v1",
      api: "openai-completions",
      apiKey: "host-loopback-key",
      models: [{ id: "group/example" }],
    },
    "external-gw": {
      baseUrl: "https://api.example.com/v1",
      api: "openai-completions",
      apiKey: "external-secret-key",
      models: [{ id: "group/other-code" }],
    },
  },
});

test("U6 参数：with-model-auth 与 allow-net 互斥且默认超时给足", () => {
  const def = parseSandboxArgs(["--with-model-auth", "--", "node", "x.mjs"]);
  assert.ok(!("error" in def));
  assert.equal(def.withModelAuth, true);
  assert.equal(def.timeoutMs, 1200000);
  const explicit = parseSandboxArgs(["--with-model-auth", "--timeout-ms", "5000", "--", "node"]);
  assert.ok(!("error" in explicit));
  assert.equal(explicit.timeoutMs, 5000);
  const plain = parseSandboxArgs(["--"]);
  assert.ok(!("error" in plain));
  assert.equal(plain.withModelAuth, false);
  assert.equal(plain.timeoutMs, 300000);
  for (const argv of [
    ["--with-model-auth", "--allow-net", "--", "node"],
    ["--allow-net", "--with-model-auth", "--", "node"],
  ]) {
    const r = parseSandboxArgs(argv);
    assert.ok("error" in r, "--with-model-auth 与 --allow-net 必须拒绝同时出现");
    assert.match(r.error, /--allow-net/);
  }
});

test("U6 凭据规划：只搬 loopback provider 且 apiKey 固定占位", () => {
  const plan = planModelAuth({ modelsJsonText: U6_MODELS, modelArg: "local-gw/group/example" });
  assert.ok(plan.ok);
  assert.deepEqual(Object.keys(plan.providers), ["local-gw"]);
  assert.equal(plan.providers["local-gw"]?.apiKey, "none");
  assert.equal(plan.apiBase, "http://127.0.0.1:3425/v1");
  assert.equal(plan.provider, "local-gw");
  assert.equal(plan.modelId, "group/example");
  const v6 = planModelAuth({
    modelsJsonText: JSON.stringify({
      providers: { v6gw: { baseUrl: "http://[::1]:9000/v1", apiKey: "k" } },
    }),
    modelArg: "v6gw/group/example",
  });
  assert.ok(v6.ok);
});

test("U6 凭据规划：非 loopback 目标 provider 拒绝，缺文件与坏格式也拒绝", () => {
  const ext = planModelAuth({
    modelsJsonText: U6_MODELS,
    modelArg: "external-gw/group/other-code",
  });
  assert.equal(ext.ok, false);
  if (!ext.ok) assert.match(ext.reason, /external-gw/);
  assert.equal(planModelAuth({ modelsJsonText: undefined, modelArg: "local-gw/x" }).ok, false);
  assert.equal(planModelAuth({ modelsJsonText: "{bad", modelArg: "local-gw/x" }).ok, false);
  assert.equal(planModelAuth({ modelsJsonText: "null", modelArg: "local-gw/x" }).ok, false);
  assert.equal(planModelAuth({ modelsJsonText: "{}", modelArg: "local-gw/x" }).ok, false);
  for (const bad of [undefined, "", "noslash", "/model", "local-gw/"]) {
    assert.equal(
      planModelAuth({ modelsJsonText: U6_MODELS, modelArg: bad }).ok,
      false,
      `非法 modelArg ${String(bad)} 应拒绝`,
    );
  }
});

test("U6 参数解析：内层 --model 优先且缺省不兜底默认模型", () => {
  assert.equal(
    resolveModelAuthArg(["node", "live.ts", "--model", "a/b"], { PI_DISPATCH_TEST_MODEL: "c/d" }),
    "a/b",
  );
  assert.equal(resolveModelAuthArg(["node", "--model=a/b"], {}), "a/b");
  assert.equal(resolveModelAuthArg(["node"], { PI_DISPATCH_TEST_MODEL: " c/d " }), "c/d");
  assert.equal(resolveModelAuthArg(["node", "--model", "--pairs"], {}), undefined);
  assert.equal(resolveModelAuthArg(["node"], {}), undefined);
});

test("U6 沙箱编排：非 darwin 或已沙箱内时 with-model-auth 拒透传返回 2", async () => {
  for (const [platform, env] of [
    ["linux", {}],
    ["darwin", { PD_SEATBELT_ACTIVE: "1" }],
  ] as const) {
    let syncCalls = 0;
    let asyncCalls = 0;
    const code = await runMacosSandbox(
      ["--with-model-auth", "--", "node", "x.mjs", "--model", "a/b"],
      {
        platform,
        env,
        spawnSync: () => {
          syncCalls++;
          return { status: 0 };
        },
        spawn: () => {
          asyncCalls++;
          throw new Error("拒透传时不应起子进程");
        },
      },
    );
    assert.equal(code, 2);
    assert.equal(syncCalls, 0);
    assert.equal(asyncCalls, 0);
  }
});

function u6DepsBase(hostRepo: string, tempParent: string, realHome: string) {
  let innerSpawned = 0;
  const runSync: SpawnSyncLike = (cmd) => {
    if (cmd === "git") return { status: 0, stdout: "package.json\0", stderr: "" };
    if (cmd === "python3") return { status: 0, stdout: "/fixture/user-site\n", stderr: "" };
    if (cmd === "/usr/bin/sandbox-exec") {
      return {
        status: 0,
        stdout: JSON.stringify({ readHost: false, writeHost: false, netExternal: false }),
        stderr: "",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return {
    innerSpawned: () => innerSpawned,
    deps: (over: Partial<SandboxDeps> = {}): SandboxDeps => ({
      platform: "darwin",
      env: {},
      hasSandboxExec: () => true,
      hostRepo,
      tempParent,
      realHome,
      spawnSync: runSync,
      spawn: (_cmd, _args, options) => {
        innerSpawned++;
        void options;
        return makeFakeChild((child) => {
          setImmediate(() => child.emit("close", 0, null));
        });
      },
      ...over,
    }),
  };
}

test("U6 沙箱编排：缺 models.json / 非 loopback / 缺 --model 均退 2 且内层 0 启动、沙箱目录拆净", async () => {
  await withFixture(async ({ hostRepo, tempParent }) => {
    const realHome = join(tempParent, "realhome");
    mkdirSync(join(realHome, ".pi", "agent"), { recursive: true });
    const base = u6DepsBase(hostRepo, tempParent, realHome);

    const missing = await runMacosSandbox(
      [
        "--with-model-auth",
        "--",
        process.execPath,
        "live-suite.ts",
        "--model",
        "local-gw/group/example",
      ],
      base.deps(),
    );
    assert.equal(missing, 2);

    writeFileSync(
      join(realHome, ".pi", "agent", "models.json"),
      JSON.stringify({ providers: { "external-gw": { baseUrl: "https://api.example.com/v1" } } }),
    );
    const ext = await runMacosSandbox(
      ["--with-model-auth", "--", process.execPath, "live-suite.ts", "--model", "external-gw/x"],
      base.deps(),
    );
    assert.equal(ext, 2);

    writeFileSync(join(realHome, ".pi", "agent", "models.json"), U6_MODELS);
    const noModel = await runMacosSandbox(
      ["--with-model-auth", "--", process.execPath, "live-suite.ts"],
      base.deps(),
    );
    assert.equal(noModel, 2);

    assert.equal(base.innerSpawned(), 0, "拒绝启动时内层子进程必须一次都没起");
    assert.deepEqual(
      readdirSync(tempParent).filter((n) => n !== "realhome"),
      [],
    );
  });
});

test("U6 沙箱编排：staging 落盘正确、假 HOME 生效、Seatbelt 仍禁外网与真实 .pi", async () => {
  await withFixture(async ({ hostRepo, tempParent }) => {
    const realHome = join(tempParent, "realhome");
    mkdirSync(join(realHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(realHome, ".pi", "agent", "models.json"), U6_MODELS);
    writeFileSync(join(realHome, ".pi", "agent", "auth.json"), '{"oauth":"host-token"}');
    const modelsBefore = readFileSync(join(realHome, ".pi", "agent", "models.json"), "utf8");
    const base = u6DepsBase(hostRepo, tempParent, realHome);

    let sbRoot = "";
    let innerEnv: NodeJS.ProcessEnv = {};
    const innerArgsSeen: string[][] = [];
    const runSync: SpawnSyncLike = (cmd, args) => {
      if (cmd === "git") return { status: 0, stdout: "package.json\0", stderr: "" };
      if (cmd === "python3") return { status: 0, stdout: "/fixture/user-site\n", stderr: "" };
      if (cmd === "/usr/bin/sandbox-exec") {
        const profilePath = String(args[1]);
        sbRoot = profilePath.slice(0, profilePath.indexOf("/sandbox.sb"));
        const profile = readFileSync(profilePath, "utf8");
        assert.ok(!profile.split("\n").includes("(allow network-outbound)"));
        assert.ok(profile.includes(`(subpath ${JSON.stringify(join(realHome, ".pi"))})`));
        const agentDir = join(sbRoot, "home", ".pi", "agent");
        const stagedModels = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
        assert.deepEqual(Object.keys(stagedModels.providers), ["local-gw"]);
        assert.equal(stagedModels.providers["local-gw"].apiKey, "none");
        assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")), {});
        const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
        assert.equal(settings.defaultModel, "group/example");
        assert.ok(!("packages" in settings));
        const fhCfg = JSON.parse(
          readFileSync(join(sbRoot, "home", ".freehand", "config.json"), "utf8"),
        );
        assert.equal(fhCfg.model, "group/example");
        assert.equal(fhCfg.auth, "none");
        assert.equal(fhCfg.api_base, "http://127.0.0.1:3425/v1");
      }
      return {
        status: 0,
        stdout:
          cmd === "/usr/bin/sandbox-exec"
            ? JSON.stringify({ readHost: false, writeHost: false, netExternal: false })
            : "",
        stderr: "",
      };
    };

    const code = await runMacosSandbox(
      [
        "--with-model-auth",
        "--",
        process.execPath,
        "scripts/live-suite.ts",
        "--suite",
        "blind-route",
        "--model",
        "local-gw/group/example",
      ],
      base.deps({
        spawnSync: runSync,
        spawn: (_cmd, args, options) => {
          innerArgsSeen.push(args.map(String));
          innerEnv = options.env as NodeJS.ProcessEnv;
          return makeFakeChild((child) => {
            setImmediate(() => child.emit("close", 0, null));
          });
        },
      }),
    );
    assert.equal(code, 0);
    assert.equal(innerEnv.PD_SEATBELT_ACTIVE, "1");
    assert.equal(innerEnv.HOME, join(sbRoot, "home"));
    assert.equal(innerEnv.PI_CODING_AGENT_DIR, join(sbRoot, "home", ".pi", "agent"));
    assert.equal(innerEnv.FREEHAND_HOME, join(sbRoot, "home", ".freehand"));
    assert.equal(innerEnv.PYTHONPATH, "/fixture/user-site");
    assert.equal(innerArgsSeen.length, 1);
    assert.equal(readFileSync(join(realHome, ".pi", "agent", "models.json"), "utf8"), modelsBefore);
    assert.equal(existsSync(sbRoot), false);
  });
});

test("U6 沙箱编排：宿主 ~/.pi mtime 变化时即使内层绿也判 1", async () => {
  await withFixture(async ({ hostRepo, tempParent }) => {
    const realHome = join(tempParent, "realhome");
    mkdirSync(join(realHome, ".pi", "agent"), { recursive: true });
    writeFileSync(join(realHome, ".pi", "agent", "models.json"), U6_MODELS);
    const piDir = join(realHome, ".pi");
    const base = u6DepsBase(hostRepo, tempParent, realHome);
    const code = await runMacosSandbox(
      ["--with-model-auth", "--", process.execPath, "live.ts", "--model", "local-gw/group/example"],
      base.deps({
        spawn: () =>
          makeFakeChild((child) => {
            setImmediate(() => {
              const future = new Date(Date.now() + 60_000);
              utimesSync(piDir, future, future);
              child.emit("close", 0, null);
            });
          }),
      }),
    );
    assert.equal(code, 1);
    assert.ok(statSync(piDir).mtimeMs > Date.now(), "utimes 确实改过 mtime");
  });
});
