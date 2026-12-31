import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  createFreehandPreflighter,
  evaluateFreehandConfigText,
  freehandConfigDir,
  hasRequiredFreehandFlags,
  parseLoopbackApiBase,
  preflightEnv,
  type FreehandPreflightIo,
} from "../src/core/freehand-preflight.ts";

const BASE_ENV: NodeJS.ProcessEnv = {
  PATH: "/bin:/usr/bin",
  HOME: "/tmp/fake-home",
  SECRET_TOKEN: "super-secret-value",
  ALLOWED_ONE: "yes-1",
};

function makeIo(overrides: Partial<FreehandPreflightIo> = {}) {
  const calls = {
    version: 0,
    help: 0,
    read: 0,
    tcp: [] as string[],
    execEnvs: [] as NodeJS.ProcessEnv[],
  };
  const io: FreehandPreflightIo = {
    env: BASE_ENV,
    homeDir: "/tmp/fake-home",
    resolveExecutable: (exe) => (exe === "fh" ? "/fake/bin/fh" : undefined),
    isExecutableFile: () => true,
    execFile: async (_file, args, options) => {
      await Promise.resolve();
      calls.execEnvs.push(options.env);
      if (args.includes("--version")) {
        calls.version += 1;
        return { stdout: "freehand 0.2.2" };
      }
      calls.help += 1;
      return { stdout: "Usage: freehand [-p] [--print] [--json] [--effort LEVEL]" };
    },
    readConfigText: () => {
      calls.read += 1;
      return undefined;
    },
    tcpConnect: async (host, port) => {
      await Promise.resolve();
      calls.tcp.push(`${host}:${port}`);
      return true;
    },
    ...overrides,
  };
  return { io, calls };
}

const CFG = { executable: "fh", envAllow: ["ALLOWED_ONE"] };

test("P1：executable 解析不到、非可执行文件或目录均判本体异常", async () => {
  for (const opts of [{ resolveExecutable: () => undefined }, { isExecutableFile: () => false }]) {
    const { io } = makeIo(opts);
    const r = await createFreehandPreflighter(CFG, io).preflight();
    assert.equal(r.ok, false);
  }
  const { io } = makeIo();
  const ok = await createFreehandPreflighter(CFG, io).preflight();
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.executablePath, "/fake/bin/fh");
});

test("P2：版本号与 -p/--print、--json、--effort 旗标严格检查；非零退出与超时也判异常", async () => {
  assert.equal(hasRequiredFreehandFlags("-p, --print  print mode  --json  --effort <x>"), true);
  assert.equal(hasRequiredFreehandFlags("--print --json --effort"), true);
  assert.equal(hasRequiredFreehandFlags("-px --json --effort"), false);
  assert.equal(hasRequiredFreehandFlags("-p --json"), false);
  assert.equal(hasRequiredFreehandFlags("-p --effort"), false);

  const badHelp = makeIo({
    execFile: (_f, args) =>
      Promise.resolve(
        args.includes("--version") ? { stdout: "1.2.3" } : { stdout: "--json --effort" },
      ),
  });
  assert.equal((await createFreehandPreflighter(CFG, badHelp.io).preflight()).ok, false);

  const badVer = makeIo({ execFile: () => Promise.resolve({ stdout: "unknown-version" }) });
  assert.equal((await createFreehandPreflighter(CFG, badVer.io).preflight()).ok, false);

  const exitNonZero = makeIo({
    execFile: async () => {
      await Promise.resolve();
      throw new Error("exit code 1");
    },
  });
  const r = await createFreehandPreflighter(CFG, exitNonZero.io).preflight();
  assert.equal(r.ok, false);

  const hanging = makeIo({ execFile: () => new Promise(() => {}) });
  const t0 = Date.now();
  const timeoutResult = await createFreehandPreflighter(CFG, hanging.io, {
    totalBudgetMs: 40,
  }).preflight();
  assert.equal(timeoutResult.ok, false);
  assert.ok(Date.now() - t0 < 1000);
});

test("预检 env：只带基础变量与 envAllow，不把明文 secret 透传给 probe；FREEHAND_HOME 目录一致", async () => {
  const { io, calls } = makeIo();
  const env = { ...BASE_ENV, FREEHAND_HOME: "/tmp/custom-fh-home" };
  io.env = env;
  await createFreehandPreflighter(CFG, io).preflight();
  assert.equal(calls.execEnvs[0]?.ALLOWED_ONE, "yes-1");
  assert.equal(calls.execEnvs[0]?.SECRET_TOKEN, undefined);
  assert.equal(calls.execEnvs[0]?.FREEHAND_HOME, "/tmp/custom-fh-home");
  assert.equal(freehandConfigDir(env, "/tmp/fake-home"), "/tmp/custom-fh-home");
  assert.equal(freehandConfigDir(BASE_ENV, "/tmp/fake-home"), "/tmp/fake-home/.freehand");
  assert.deepEqual(preflightEnv({ A: "1", B: "2", PATH: "/bin" }, ["A"]), {
    PATH: "/bin",
    A: "1",
  });
});

test("P3：不存在放行；坏 JSON / 非对象 / 空 model / 非字符串 model 判异常，显式有效 model 豁免空 model", async () => {
  assert.equal(evaluateFreehandConfigText(undefined).ok, true);
  for (const bad of ["{bad", "[]", "null", '{"model":""}', '{"model":123}', '{"model":"  "}']) {
    assert.equal(evaluateFreehandConfigText(bad).ok, false, bad);
  }
  assert.equal(evaluateFreehandConfigText('{"model":""}', "p/explicit").ok, true);
  assert.equal(evaluateFreehandConfigText('{"model":123}', "p/explicit").ok, true);
  assert.deepEqual(evaluateFreehandConfigText('{"api_base":"http://127.0.0.1:1234"}'), {
    ok: true,
    apiBase: "http://127.0.0.1:1234",
  });

  const broken = makeIo({ readConfigText: () => "{oops" });
  assert.equal((await createFreehandPreflighter(CFG, broken.io).preflight()).ok, false);
  const emptyModel = makeIo({ readConfigText: () => '{"model":""}' });
  assert.equal((await createFreehandPreflighter(CFG, emptyModel.io).preflight()).ok, false);
  assert.equal(
    (await createFreehandPreflighter(CFG, emptyModel.io).preflight("p/model")).ok,
    true,
    "显式 model 时 config 空 model 不阻断",
  );
});

test("P4：只探本机 http loopback，不探远端/HTTPS；连不上判异常", async () => {
  assert.deepEqual(parseLoopbackApiBase("http://127.0.0.1:9000/v1"), {
    host: "127.0.0.1",
    port: 9000,
  });
  assert.deepEqual(parseLoopbackApiBase("http://localhost:8080"), {
    host: "localhost",
    port: 8080,
  });
  for (const nonLocal of [
    "https://api.example.com",
    "http://10.0.0.1:8000",
    "https://127.0.0.1:1",
    "http://user:pw@127.0.0.1:80",
    "not-url",
  ]) {
    assert.equal(parseLoopbackApiBase(nonLocal), undefined, nonLocal);
  }
  for (const url of ["https://api.example.com", "http://192.168.1.2:8000"]) {
    const { io, calls } = makeIo({ readConfigText: () => JSON.stringify({ api_base: url }) });
    const r = await createFreehandPreflighter(CFG, io).preflight();
    assert.equal(r.ok, true);
    assert.deepEqual(calls.tcp, []);
  }
  const closed = makeIo({
    readConfigText: () => '{"api_base":"http://127.0.0.1:59999"}',
    tcpConnect: () => Promise.resolve(false),
  });
  assert.equal((await createFreehandPreflighter(CFG, closed.io).preflight()).ok, false);
});

test("缓存与 singleflight：10 并发只 probe 1 次；P2 成功 60s/失败 10s；P4 成功 15s/失败 5s；P3 每次读", async () => {
  let clock = 1_000_000;
  const { io, calls } = makeIo({ now: () => clock });
  const p = createFreehandPreflighter(CFG, io);
  const batch = await Promise.all(Array.from({ length: 10 }, () => p.preflight()));
  assert.ok(batch.every((r) => r.ok));
  assert.equal(calls.version, 1);
  assert.equal(calls.help, 1);
  assert.equal(calls.read, 1, "singleflight 共享同一轮完整预检");

  await p.preflight();
  assert.equal(calls.version, 1, "60s TTL 内 P2 不重跑");
  assert.equal(calls.read, 2, "P3 小 JSON 每次读");

  clock += 59_000;
  await p.preflight();
  assert.equal(calls.version, 1);
  clock += 2_000;
  await p.preflight();
  assert.equal(calls.version, 2, "过 60s 后重跑 P2");

  // P4 TTL 成功 15s
  const p4Calls: string[] = [];
  const p4io = makeIo({
    now: () => clock,
    readConfigText: () => '{"api_base":"http://localhost:54321"}',
    tcpConnect: async (h, port) => {
      await Promise.resolve();
      p4Calls.push(`${h}:${port}`);
      return true;
    },
  });
  const p4 = createFreehandPreflighter(CFG, p4io.io);
  await p4.preflight();
  clock += 14_000;
  await p4.preflight();
  assert.equal(p4Calls.length, 1);
  clock += 2_000;
  await p4.preflight();
  assert.equal(p4Calls.length, 2);

  // 失败缓存：P2 失败 10s TTL，P4 失败 5s TTL
  let failNow = 5_000_000;
  let p2FailAttempts = 0;
  const failP2 = makeIo({
    now: () => failNow,
    execFile: async () => {
      await Promise.resolve();
      p2FailAttempts += 1;
      throw new Error("boom");
    },
  });
  const pf = createFreehandPreflighter(CFG, failP2.io);
  assert.equal((await pf.preflight()).ok, false);
  failNow += 9_000;
  assert.equal((await pf.preflight()).ok, false);
  assert.equal(p2FailAttempts, 1);
  failNow += 2_000;
  assert.equal((await pf.preflight()).ok, false);
  assert.equal(p2FailAttempts, 2);

  let tcpAttempts = 0;
  const failP4 = makeIo({
    now: () => failNow,
    readConfigText: () => '{"api_base":"http://127.0.0.1:7777"}',
    tcpConnect: async () => {
      await Promise.resolve();
      tcpAttempts += 1;
      return false;
    },
  });
  const pf4 = createFreehandPreflighter(CFG, failP4.io);
  assert.equal((await pf4.preflight()).ok, false);
  failNow += 4_000;
  assert.equal((await pf4.preflight()).ok, false);
  assert.equal(tcpAttempts, 1);
  failNow += 2_000;
  assert.equal((await pf4.preflight()).ok, false);
  assert.equal(tcpAttempts, 2);
  assert.ok(pf4.lastResult()?.ok === false);
});

test("参数不兼容绝不触发预检失败：preflight 入参只接收有效显式 model", async () => {
  const { io } = makeIo();
  const p = createFreehandPreflighter(CFG, io);
  const r = await p.preflight(undefined);
  assert.equal(r.ok, true);
  p.clearCache();
  assert.equal((await p.preflight()).ok, true);
});

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join as pathJoin } from "node:path";

test("parseLoopbackApiBase 端口与鉴权边界：1/0/65535、默认 80、仅 username/仅 password、非字符串", () => {
  assert.deepEqual(parseLoopbackApiBase("http://127.0.0.1:1"), { host: "127.0.0.1", port: 1 });
  assert.deepEqual(parseLoopbackApiBase("http://127.0.0.1:65535"), {
    host: "127.0.0.1",
    port: 65535,
  });
  assert.deepEqual(parseLoopbackApiBase("http://localhost"), { host: "localhost", port: 80 });
  assert.deepEqual(parseLoopbackApiBase("  http://127.0.0.1:9000/v1  "), {
    host: "127.0.0.1",
    port: 9000,
  });
  assert.equal(parseLoopbackApiBase("http://127.0.0.1:0"), undefined);
  assert.equal(parseLoopbackApiBase("http://user@127.0.0.1:8080"), undefined);
  assert.equal(parseLoopbackApiBase("http://:pw@127.0.0.1:8080"), undefined);
  for (const v of [
    undefined,
    null,
    123,
    {},
    "   ",
    "https://localhost:8080",
    "http://localhost:99999",
  ]) {
    assert.equal(parseLoopbackApiBase(v), undefined, String(v));
  }
});

test("evaluateFreehandConfigText 精确错误 reason（含 >80 字符截断）与 api_base 类型过滤", () => {
  const bad = `{"${"k".repeat(150)}": }`;
  let nativeMsg = "";
  try {
    JSON.parse(bad);
  } catch (e) {
    nativeMsg = (e as Error).message;
  }
  assert.deepEqual(evaluateFreehandConfigText(bad), {
    ok: false,
    reason: `Freehand config.json 损坏：${nativeMsg.slice(0, 80)}`,
  });
  assert.deepEqual(evaluateFreehandConfigText('{"api_base":42}'), { ok: true });
  assert.deepEqual(evaluateFreehandConfigText('{"model":"ok"}'), { ok: true });
  assert.equal(evaluateFreehandConfigText('{"model":"   "}', "  ").ok, false);
  for (const nonObj of ["123", '"str"', "true", "[]", "null"]) {
    assert.deepEqual(evaluateFreehandConfigText(nonObj), {
      ok: false,
      reason: "Freehand config.json 不是 JSON 对象",
    });
  }
});

test("freehandConfigDir 与 preflightEnv 边界：explicitHome 空串/纯空白不取 env.FREEHAND_HOME、FREEHAND_HOME 保留/覆盖", () => {
  const env = { FREEHAND_HOME: "/env-home" };
  assert.equal(freehandConfigDir(env, "/h", ""), "/h/.freehand");
  assert.equal(freehandConfigDir({ FREEHAND_HOME: "   " }, "/h"), "/h/.freehand");
  assert.equal(freehandConfigDir(env, "/h"), "/env-home");
  assert.equal(freehandConfigDir(env, "/h", "/explicit"), "/explicit");
  assert.deepEqual(preflightEnv({ FREEHAND_HOME: "/env-fh", PATH: "/p", EXTRA: "no" }, []), {
    FREEHAND_HOME: "/env-fh",
    PATH: "/p",
  });
  assert.deepEqual(preflightEnv({ PATH: "/p" }, ["MISSING_VAR"]), { PATH: "/p" });
  assert.deepEqual(preflightEnv({ PATH: "/p", FREEHAND_HOME: "/env-fh" }, [], "/exp-fh"), {
    PATH: "/p",
    FREEHAND_HOME: "/exp-fh",
  });
});

test("默认 IO 真实联调：defaultResolveExecutable/isExecutableFile/execFile 跑真实可执行 stub 与 maxBuffer 安全", async () => {
  const dir = mkdtempSync(pathJoin(tmpdir(), "fh-real-io-"));
  try {
    const stub = pathJoin(dir, "fh-real");
    writeFileSync(
      stub,
      [
        `#!${process.execPath}`,
        `if (process.argv[2] === "--version") { process.stdout.write("freehand 1.2.3\\n"); }`,
        `else if (process.argv[2] === "--help") { process.stdout.write("Usage: fh -p, --print --json --effort <level>\\n"); }`,
        `else { process.exit(0); }`,
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(stub, 0o755);

    const cfg = { executable: "bin-link/fh-real", sessionCwd: dir, envAllow: [] };
    // 目录路径含 / 且 statSync 非普通文件：用真实 defaultResolveExecutable + 覆盖 isExecutableFile=true 隔离
    mkdirSync(pathJoin(dir, "adir"));
    const dirRes = await createFreehandPreflighter(
      { executable: "adir", sessionCwd: dir, envAllow: [] },
      {
        env: { PATH: "/usr/bin:/bin" },
        isExecutableFile: () => true,
        execFile: makeIo().io.execFile,
      },
    ).preflight();
    assert.equal(dirRes.ok, false, "目录不能当 executable");

    // executable 带 / 的相对路径按 sessionCwd 解析 + realpath 规范化；不传 resolve/isExecutable/execFile 全走默认
    mkdirSync(pathJoin(dir, "bin-link"));
    writeFileSync(
      pathJoin(dir, "bin-link", "fh-real"),
      await import("node:fs").then((fs) => fs.readFileSync(stub)),
      "utf8",
    );
    chmodSync(pathJoin(dir, "bin-link", "fh-real"), 0o755);
    const realRes = await createFreehandPreflighter(cfg, {
      env: { PATH: "/usr/bin:/bin" },
      homeDir: dir,
    }).preflight();
    assert.deepEqual(realRes, {
      ok: true,
      executablePath: realpathSync(pathJoin(dir, "bin-link", "fh-real")),
    });

    // 不传 io.env 默认 process.env（executable 绝对路径）
    const absRes = await createFreehandPreflighter(
      { executable: pathJoin(dir, "bin-link", "fh-real"), envAllow: [] },
      { homeDir: dir },
    ).preflight();
    assert.equal(absRes.ok, true);

    // config 传函数形式：dynamic 读取配置
    let cfgCalls = 0;
    const fnRes = await createFreehandPreflighter(
      () => {
        cfgCalls += 1;
        return cfg;
      },
      { env: { PATH: "/usr/bin:/bin" }, homeDir: dir },
    ).preflight();
    assert.equal(fnRes.ok, true);
    assert.ok(cfgCalls >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defaultResolveExecutable PATH 搜索：相对 PATH 条目基于 sessionCwd、空条目跳过、不可执行跳过、PATH 缺省", async () => {
  const dir = mkdtempSync(pathJoin(tmpdir(), "fh-path-"));
  try {
    for (const sub of ["p1", "p2"]) mkdirSync(pathJoin(dir, sub));
    const goodBody = [
      `#!${process.execPath}`,
      `process.stdout.write(process.argv[2] === "--version" ? "1.2.3\\n" : "-p --json --effort\\n");`,
      "",
    ].join("\n");
    writeFileSync(pathJoin(dir, "p1", "fh-multi"), goodBody, "utf8");
    chmodSync(pathJoin(dir, "p1", "fh-multi"), 0o644); // 不可执行，应跳过
    writeFileSync(pathJoin(dir, "p2", "fh-multi"), goodBody, "utf8");
    chmodSync(pathJoin(dir, "p2", "fh-multi"), 0o755);

    const pathEnv = ["", "missing-sub", "p1", "p2"].join(delimiter);
    const r = await createFreehandPreflighter(
      { executable: "fh-multi", sessionCwd: dir, envAllow: [] },
      { env: { PATH: pathEnv }, homeDir: dir, tcpConnect: undefined },
    ).preflight();
    assert.deepEqual(r, {
      ok: true,
      executablePath: realpathSync(pathJoin(dir, "p2", "fh-multi")),
    });

    // env 无 PATH → probeEnv.PATH 缺省 → bare executable 找不到
    const noPath = await createFreehandPreflighter(
      { executable: "fh-multi", sessionCwd: dir, envAllow: [] },
      { env: {}, homeDir: dir, execFile: makeIo().io.execFile },
    ).preflight();
    assert.deepEqual(noPath, {
      ok: false,
      reason: "Freehand executable 不存在或不可执行：fh-multi",
    });

    // defaultIsExecutableFile catch：resolveExecutable 返回不存在路径 → 默认 isExecutableFile 返回 false
    const { io } = makeIo({ resolveExecutable: () => pathJoin(dir, "not-exist-fh") });
    delete io.isExecutableFile;
    const miss = await createFreehandPreflighter(CFG, io).preflight();
    assert.deepEqual(miss, { ok: false, reason: "Freehand executable 不存在或不可执行：fh" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defaultReadConfigText 真实 fs：ENOENT 放行、普通文件放行、目录报精确原因、1MiB 与 1MiB+1 字节边界", async () => {
  const dir = mkdtempSync(pathJoin(tmpdir(), "fh-cfg-fs-"));
  try {
    const baseIo = makeIo().io;
    delete baseIo.readConfigText;
    // 1) 文件不存在 → ENOENT → undefined → P3 放行
    const missing = await createFreehandPreflighter(
      { ...CFG, freehandHome: dir, envAllow: [] },
      baseIo,
    ).preflight();
    assert.equal(missing.ok, true);

    const file = pathJoin(dir, "config.json");
    // 2) 1MiB 整（含尾部空格填充的合法 JSON）→ 不超过 1MiB，放行
    const oneMiB = 1024 * 1024;
    const jsonPrefix = '{"model":"m1"}';
    writeFileSync(file, jsonPrefix + " ".repeat(oneMiB - jsonPrefix.length), "utf8");
    const exactMax = await createFreehandPreflighter(
      { ...CFG, freehandHome: dir, envAllow: [] },
      baseIo,
    ).preflight();
    assert.equal(exactMax.ok, true, JSON.stringify(exactMax));

    // 3) 1MiB + 1 字节 → 超 1MiB 拒绝（精确 reason）
    writeFileSync(file, jsonPrefix + " ".repeat(oneMiB + 1 - jsonPrefix.length), "utf8");
    const overMax = await createFreehandPreflightResult(dir, baseIo);
    assert.deepEqual(overMax, {
      ok: false,
      reason: "读取 Freehand config.json 失败：config.json 超过 1MiB",
    });

    // 4) 小文件 >1 字节正常读（杀 maxSize 1024/1024=1 变异）
    writeFileSync(file, '{"model":"m1","api_base":42}', "utf8");
    assert.equal(
      (
        await createFreehandPreflighter(
          { ...CFG, freehandHome: dir, envAllow: [] },
          baseIo,
        ).preflight()
      ).ok,
      true,
    );

    // 5) config.json 是目录 → isFile false 抛错且 code 非 ENOENT 重抛
    rmSync(file);
    mkdirSync(file);
    assert.deepEqual(await createFreehandPreflightResult(dir, baseIo), {
      ok: false,
      reason: "读取 Freehand config.json 失败：config.json 不是普通文件",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFreehandPreflightResult(home: string, io: FreehandPreflightIo) {
  return createFreehandPreflighter({ ...CFG, freehandHome: home, envAllow: [] }, io).preflight();
}

test("defaultTcpConnect 真实回环：监听端口 connect 成功、关闭端口 ECONNREFUSED 失败、Socket 超时分支判不可达", async () => {
  const server = createServer(() => undefined);
  await new Promise<void>((resolvePromise) =>
    server.listen(0, "127.0.0.1", () => resolvePromise()),
  );
  const port = (server.address() as { port: number }).port;
  const { io } = makeIo({
    readConfigText: () => JSON.stringify({ api_base: `http://127.0.0.1:${port}` }),
  });
  delete io.tcpConnect;
  try {
    const ok = await createFreehandPreflighter(CFG, io).preflight();
    assert.deepEqual(ok.ok, true, JSON.stringify(ok));
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  }

  // 服务器已关闭 → 同端口 ECONNREFUSED → error 回调 resolve false
  const closedRes = await createFreehandPreflightResultCfg(io, `http://127.0.0.1:${port}`);
  assert.deepEqual(closedRes, {
    ok: false,
    reason: `Freehand 本机模型服务不可达（127.0.0.1:${port}）`,
  });

  // 打桩 Socket.prototype.connect 不发起连接 → setTimeout 回调必在超时触发
  const origConnect = Socket.prototype.connect;
  Socket.prototype.connect = function patchedConnect() {
    return this;
  };
  try {
    const to = await createFreehandPreflighter(
      CFG,
      makeIo({
        readConfigText: () => '{"api_base":"http://127.0.0.1:54321"}',
        tcpConnect: undefined,
      }).io,
      { p4TimeoutMs: 30, p4SuccessTtlMs: 0, p4FailureTtlMs: 0 },
    ).preflight();
    // 上面 io 带了 tcpConnect: undefined → delete 确保默认
    assert.equal(to.ok, false, JSON.stringify(to));
    assert.equal(to.reason, "Freehand 本机模型服务不可达（127.0.0.1:54321）");
  } finally {
    Socket.prototype.connect = origConnect;
  }
});

function createFreehandPreflightResultCfg(io: FreehandPreflightIo, apiBase: string) {
  const io2 = { ...io, readConfigText: () => JSON.stringify({ api_base: apiBase }) };
  return createFreehandPreflighter(CFG, io2).preflight();
}

test("缓存 TTL 精确到期边界：P2 ok 60000/fail 10000、P4 ok 15000/fail 5000 整点即过期，0 TTL 立即过期", async () => {
  // P2 ok 默认 60s
  let clock = 100_000;
  const v1 = makeIo({ now: () => clock });
  const p1 = createFreehandPreflighter(CFG, v1.io);
  assert.equal((await p1.preflight()).ok, true);
  clock = 100_000 + 59_999;
  assert.equal((await p1.preflight()).ok, true);
  assert.equal(v1.calls.version, 1);
  clock = 100_000 + 60_000;
  assert.equal((await p1.preflight()).ok, true);
  assert.equal(v1.calls.version, 2, "恰好 60000ms 已出 TTL（< 非 <=）");

  // P2 fail 默认 10s
  clock = 500_000;
  let verAttempts = 0;
  const vf = makeIo({
    now: () => clock,
    execFile: (_f, args) => {
      if (args.includes("--version")) verAttempts += 1;
      return Promise.resolve({ stdout: "no version here" });
    },
  });
  const pf = createFreehandPreflighter(CFG, vf.io);
  const failR1 = await pf.preflight();
  assert.deepEqual(failR1, { ok: false, reason: "Freehand --version 无版本号或执行失败" });
  clock = 500_000 + 9_999;
  assert.equal((await pf.preflight()).ok, false);
  assert.equal(verAttempts, 1);
  clock = 500_000 + 10_000;
  assert.equal((await pf.preflight()).ok, false);
  assert.equal(verAttempts, 2, "恰好 10000ms 失败缓存过期");

  // P4 ok 默认 15s 与 fail 默认 5s 整点边界
  clock = 900_000;
  let tcpOkCalls = 0;
  const p4ok = createFreehandPreflighter(
    CFG,
    makeIo({
      now: () => clock,
      readConfigText: () => '{"api_base":"http://127.0.0.1:12345"}',
      tcpConnect: () => {
        tcpOkCalls += 1;
        return Promise.resolve(true);
      },
    }).io,
  );
  assert.equal((await p4ok.preflight()).ok, true);
  clock += 14_999;
  assert.equal((await p4ok.preflight()).ok, true);
  assert.equal(tcpOkCalls, 1);
  clock += 1;
  assert.equal((await p4ok.preflight()).ok, true);
  assert.equal(tcpOkCalls, 2);

  clock = 1_000_000;
  let tcpFailCalls = 0;
  const p4fail = createFreehandPreflighter(
    CFG,
    makeIo({
      now: () => clock,
      readConfigText: () => '{"api_base":"http://localhost:12345"}',
      tcpConnect: () => {
        tcpFailCalls += 1;
        return Promise.resolve(false);
      },
    }).io,
  );
  assert.deepEqual(await p4fail.preflight(), {
    ok: false,
    reason: "Freehand 本机模型服务不可达（localhost:12345）",
  });
  clock += 4_999;
  assert.equal((await p4fail.preflight()).ok, false);
  assert.equal(tcpFailCalls, 1);
  clock += 1;
  assert.equal((await p4fail.preflight()).ok, false);
  assert.equal(tcpFailCalls, 2);

  // 自定义 TTL = 0（杀 opts.*TtlMs ?? 默认 的 || 变异）
  clock = 2_000_000;
  const zeroTtl = makeIo({ now: () => clock });
  const pz = createFreehandPreflighter(CFG, zeroTtl.io, {
    p2SuccessTtlMs: 0,
    p2FailureTtlMs: 0,
  });
  await pz.preflight();
  await pz.preflight();
  assert.equal(zeroTtl.calls.version, 2, "p2SuccessTtlMs:0 不缓存");

  let ztcp = 0;
  const zp4 = createFreehandPreflighter(
    CFG,
    makeIo({
      now: () => clock,
      readConfigText: () => '{"api_base":"http://127.0.0.1:23456"}',
      tcpConnect: () => {
        ztcp += 1;
        return Promise.resolve(true);
      },
    }).io,
    { p4SuccessTtlMs: 0 },
  );
  await zp4.preflight();
  await zp4.preflight();
  assert.equal(ztcp, 2, "p4SuccessTtlMs:0 不缓存");

  let ztf = 0;
  const zpf = createFreehandPreflighter(
    CFG,
    makeIo({
      now: () => clock,
      readConfigText: () => '{"api_base":"http://127.0.0.1:23457"}',
      tcpConnect: () => {
        ztf += 1;
        return Promise.resolve(false);
      },
    }).io,
    { p4FailureTtlMs: 0 },
  );
  await zpf.preflight();
  await zpf.preflight();
  assert.equal(ztf, 2, "p4FailureTtlMs:0 不缓存");

  // p2FailureTtlMs: 0 失败缓存也不留
  let zverFail = 0;
  const zp2f = createFreehandPreflighter(
    CFG,
    makeIo({
      now: () => clock,
      execFile: () => {
        zverFail += 1;
        return Promise.resolve({ stdout: "bad" });
      },
    }).io,
    { p2FailureTtlMs: 0 },
  );
  await zp2f.preflight();
  await zp2f.preflight();
  assert.equal(zverFail, 2, "p2FailureTtlMs:0 失败也不缓存");
});

test("预检 opts 为 0 的精确语义：totalBudgetMs 0 立即超时、p2TimeoutMs 0 超时、p4TimeoutMs 0 原样传给 TCP", async () => {
  const slowIo = makeIo({
    execFile: (_f, _args) =>
      new Promise((resolvePromise) => {
        setTimeout(() => resolvePromise({ stdout: "1.2.3 --version" }), 40);
      }),
  });
  const b0 = await createFreehandPreflighter(CFG, slowIo.io, { totalBudgetMs: 0 }).preflight();
  assert.deepEqual(b0, { ok: false, reason: "Freehand 预检超时（>0ms）" });

  const p20 = await createFreehandPreflighter(CFG, makeIo().io, { p2TimeoutMs: 0 }).preflight();
  assert.deepEqual(p20, { ok: false, reason: "Freehand --version/--help 超时" });

  let seenTcpTimeout: number | undefined;
  const t0io = makeIo({
    readConfigText: () => '{"api_base":"http://127.0.0.1:23458"}',
    tcpConnect: (_h, _p, timeoutMs) => {
      seenTcpTimeout = timeoutMs;
      return Promise.resolve(true);
    },
  });
  const t0r = await createFreehandPreflighter(CFG, t0io.io, { p4TimeoutMs: 0 }).preflight();
  assert.equal(t0r.ok, true);
  assert.equal(seenTcpTimeout, 0);

  // 超上限收敛：totalBudgetMs/p2TimeoutMs/p4TimeoutMs 超过 4000/3000/500 仍收敛
  let p4to: number | undefined;
  await createFreehandPreflighter(
    CFG,
    makeIo({
      readConfigText: () => '{"api_base":"http://127.0.0.1:23459"}',
      tcpConnect: (_h, _p, timeoutMs) => {
        p4to = timeoutMs;
        return Promise.resolve(true);
      },
    }).io,
    { totalBudgetMs: 99_999, p2TimeoutMs: 99_999, p4TimeoutMs: 99_999 },
  ).preflight();
  assert.equal(p4to, 500);
});

test("P2 预算超时计算精确：now 脚本时钟钉住 version/help timeoutMs、remaining 0 与 1 两侧、缓存写入时间", async () => {
  // Script A：deadline=1100+1000=2100；version timeoutMs=min(1000, 2100-1250)=850；help remaining=2100-1600=500
  const timesA = [1000, 1100, 1250, 1600, 1600];
  const seenA: Array<{ flag: string; timeoutMs: number }> = [];
  const ioA = makeIo({
    now: () => (timesA.length > 1 ? timesA.shift()! : timesA[0]!),
    execFile: (_f, args, options) => {
      const flag = String(args[0]);
      seenA.push({ flag, timeoutMs: options.timeoutMs });
      return Promise.resolve({ stdout: flag === "--version" ? "1.2.3" : "-p --json --effort" });
    },
  });
  const rA = await createFreehandPreflighter(CFG, ioA.io, { p2TimeoutMs: 1000 }).preflight();
  assert.deepEqual(rA, { ok: true, executablePath: "/fake/bin/fh" });
  assert.deepEqual(seenA, [
    { flag: "--version", timeoutMs: 850 },
    { flag: "--help", timeoutMs: 500 },
  ]);

  // Script B：version 后时钟走到 2100 → remaining = 0 ≤ 0 立即超时且不发 help
  const timesB = [1000, 1100, 2500, 2100];
  let helpB = 0;
  let verTimeoutB = -1;
  const ioB = makeIo({
    now: () => (timesB.length > 1 ? timesB.shift()! : timesB[0]!),
    execFile: (_f, args, options) => {
      if (args.includes("--version")) {
        verTimeoutB = options.timeoutMs;
        return Promise.resolve({ stdout: "1.2.3" });
      }
      helpB += 1;
      return Promise.resolve({ stdout: "-p --json --effort" });
    },
  });
  const rB = await createFreehandPreflighter(CFG, ioB.io, { p2TimeoutMs: 1000 }).preflight();
  assert.deepEqual(rB, { ok: false, reason: "Freehand --version/--help 超时" });
  assert.equal(verTimeoutB, 1, "Math.max(1, 负 remaining) 下限为 1");
  assert.equal(helpB, 0, "remaining <= 0 不发 --help");

  // Script C：remaining 恰好 1 → 不超时不进入超时分支，help timeoutMs = 1
  const timesC = [1000, 1100, 1200, 2099];
  let helpTimeoutC = -1;
  const ioC = makeIo({
    now: () => (timesC.length > 1 ? timesC.shift()! : timesC[0]!),
    execFile: (_f, args, options) => {
      if (args.includes("--version")) return Promise.resolve({ stdout: "1.2.3" });
      helpTimeoutC = options.timeoutMs;
      return Promise.resolve({ stdout: "-p --json --effort" });
    },
  });
  const rC = await createFreehandPreflighter(CFG, ioC.io, { p2TimeoutMs: 1000 }).preflight();
  assert.equal(rC.ok, true, JSON.stringify(rC));
  assert.equal(helpTimeoutC, 1);
});

test("P2 失败与异常分支精确 reason：缺旗标、help 执行异常、throw null、非字符串 stderr、长消息与长 stderr 截断", async () => {
  // help 缺旗标精确 reason
  const noFlags = makeIo({
    execFile: (_f, args) =>
      Promise.resolve({ stdout: args.includes("--version") ? "1.2.3" : "--json only" }),
  });
  assert.deepEqual(await createFreehandPreflighter(CFG, noFlags.io).preflight(), {
    ok: false,
    reason: "Freehand --help 缺少 -p/--print、--json 或 --effort 旗标",
  });
  // --help 抛错走 runP2 catch（第一次 version 成功，第二次 help 抛）
  const helpThrow = makeIo({
    execFile: (_f, args) => {
      if (args.includes("--version")) return Promise.resolve({ stdout: "1.2.3" });
      return Promise.reject(new Error("help crashed"));
    },
  });
  assert.deepEqual(await createFreehandPreflighter(CFG, helpThrow.io).preflight(), {
    ok: false,
    reason: "Freehand --version/--help 异常：help crashed",
  });

  const errWith = (msg: string, stderr?: unknown): Error => {
    const e = new Error(msg) as Error & { stderr?: unknown };
    e.stderr = stderr;
    return e;
  };

  // throw null → ?. 短路 stderrRaw undefined → baseMsg "null"
  assert.deepEqual(
    await createFreehandPreflighter(
      CFG,
      makeIo({ execFile: () => Promise.reject(null) }).io,
    ).preflight(),
    { ok: false, reason: "Freehand --version/--help 异常：null" },
  );

  // 非字符串已定义 stderr（数字与 Buffer）→ String(stderrRaw) 分支
  assert.deepEqual(
    await createFreehandPreflighter(
      CFG,
      makeIo({ execFile: () => Promise.reject(errWith("exit 1", 12345)) }).io,
    ).preflight(),
    { ok: false, reason: "Freehand --version/--help 异常：exit 1 stderr: 12345" },
  );
  const bufStderr = Buffer.from("B".repeat(150));
  const bufExpectedStd = String(bufStderr).trim().slice(0, 120);
  assert.deepEqual(
    await createFreehandPreflighter(
      CFG,
      makeIo({ execFile: () => Promise.reject(errWith("exit 2", bufStderr)) }).io,
    ).preflight(),
    {
      ok: false,
      reason: `Freehand --version/--help 异常：${("exit 2 stderr: " + bufExpectedStd).slice(0, 160)}`,
    },
  );

  // 字符串 stderr 压缩空白 + 长 baseMsg 长 stderr → 160 总截断
  const rawErr = new Error("M".repeat(100));
  const rawStderr = `  ${"s".repeat(150)}\nmore   words  `;
  (rawErr as Error & { stderr?: string }).stderr = rawStderr;
  const stderrText = rawStderr.trim().replaceAll(/\s+/g, " ").slice(0, 120);
  const expectedShort = `${"M".repeat(100).slice(0, 60)} stderr: ${stderrText}`.slice(0, 160);
  assert.equal(expectedShort.length, 160);
  assert.deepEqual(
    await createFreehandPreflighter(
      CFG,
      makeIo({ execFile: () => Promise.reject(rawErr) }).io,
    ).preflight(),
    { ok: false, reason: `Freehand --version/--help 异常：${expectedShort}` },
  );

  // stderr 纯空白 → stderrText 空 → 只用 baseMsg.slice(0,120)
  const blankStd = errWith("E".repeat(200), "   ");
  assert.deepEqual(
    await createFreehandPreflighter(
      CFG,
      makeIo({ execFile: () => Promise.reject(blankStd) }).io,
    ).preflight(),
    { ok: false, reason: `Freehand --version/--help 异常：${"E".repeat(120)}` },
  );
});

test("预检其余边界：readConfigText 抛错、sessionCwd 空串/undefined、config 相对 executablePath、explicitModel inflight key、runInner 非预期异常", async () => {
  // readConfigText 同步抛错
  const readThrow = makeIo({
    readConfigText: () => {
      throw new Error("EACCES boom");
    },
  });
  assert.deepEqual(await createFreehandPreflighter(CFG, readThrow.io).preflight(), {
    ok: false,
    reason: "读取 Freehand config.json 失败：EACCES boom",
  });
  // readConfigText 抛非 Error 对象 → String? 代码用 (error as Error).message → undefined
  const cfgErrNonError = await createFreehandPreflighter(
    CFG,
    makeIo({
      readConfigText: () => {
        throw new Error("nested");
      },
    }).io,
  ).preflight();
  assert.equal(cfgErrNonError.ok, false);

  // sessionCwd 空串保持空串传给 resolveExecutable，undefined 回落 process.cwd()
  let seenCwd: string | undefined = "init";
  const cwdIo = makeIo({
    resolveExecutable: (_e, _env, cwd) => {
      seenCwd = cwd;
      return "/abs/fh";
    },
  });
  await createFreehandPreflighter({ ...CFG, sessionCwd: "" }, cwdIo.io).preflight();
  assert.equal(seenCwd, "");
  await createFreehandPreflighter(CFG, cwdIo.io).preflight();
  assert.equal(seenCwd, process.cwd());

  // foundExecutable 为相对路径时 canonicalExecutablePath 基于 baseCwd
  const dir = mkdtempSync(pathJoin(tmpdir(), "fh-relexe-"));
  try {
    mkdirSync(pathJoin(dir, "sub"));
    writeFileSync(pathJoin(dir, "sub", "fh"), "#!/bin/sh\n", "utf8");
    const r = await createFreehandPreflighter(
      { ...CFG, sessionCwd: dir },
      makeIo({ resolveExecutable: () => "sub/fh" }).io,
    ).preflight();
    assert.deepEqual(r, { ok: true, executablePath: realpathSync(pathJoin(dir, "sub", "fh")) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 不同 explicitModel 并发不共享 inflight；同 explicitModel 并发共享
  const conc = makeIo();
  const pc = createFreehandPreflighter(CFG, conc.io);
  const [m1, m2] = await Promise.all([pc.preflight("m1"), pc.preflight("m2")]);
  assert.equal(m1.ok && m2.ok, true);
  assert.equal(conc.calls.version, 2, "不同 explicitModel 并发各自预检");
  await pc.preflight("m1");
  assert.equal(conc.calls.version, 2, "P2 缓存按 executable+env 命中，不随 explicitModel 变化");
  const conc2 = makeIo();
  const pc2 = createFreehandPreflighter(CFG, conc2.io);
  await Promise.all([pc2.preflight("same"), pc2.preflight("same")]);
  assert.equal(conc2.calls.version, 1, "同 explicitModel 并发共享同一 inflight");

  // runInner 意外 reject（resolveExecutable 同步抛 Error 与字符串）
  assert.deepEqual(
    await createFreehandPreflighter(
      CFG,
      makeIo({
        resolveExecutable: () => {
          throw new Error("kaboom-resolve");
        },
      }).io,
    ).preflight(),
    { ok: false, reason: "kaboom-resolve" },
  );
  assert.deepEqual(await createFreehandPreflightWithThrow(CFG, "str-kaboom"), {
    ok: false,
    reason: "str-kaboom",
  });

  // 省略 now / env 走默认 Date.now 与 process.env
  const baseIo = makeIo().io;
  delete baseIo.now;
  const withDefaultNow = await createFreehandPreflighter(CFG, baseIo).preflight();
  assert.equal(withDefaultNow.ok, true);
});

function createFreehandPreflightWithThrow(cfg: typeof CFG, thrown: string) {
  const { io } = makeIo({
    resolveExecutable: () => {
      throw thrown;
    },
  });
  return createFreehandPreflighter(cfg, io).preflight();
}

test("预检残余位点：homeDir 默认路径传给 readConfigText、string stderr 短 baseMsg 不遮罩、tcpConnect reject 走 catch false", async () => {
  const baseIo = makeIo();
  delete (baseIo.io.env as NodeJS.ProcessEnv).FREEHAND_HOME;
  const envNoFh = { ...BASE_ENV };
  delete envNoFh.FREEHAND_HOME;
  let readPath = "";
  const { io } = makeIo({
    env: envNoFh,
    homeDir: "/tmp/custom-home-dir",
    readConfigText: (p) => {
      readPath = p;
      return undefined;
    },
  });
  const r = await createFreehandPreflighter(CFG, io).preflight();
  assert.equal(r.ok, true);
  assert.equal(readPath, pathJoin("/tmp/custom-home-dir", ".freehand", "config.json"));

  // 字符串 stderr 长度 >120 但整句 <160：slice(0,120) 起点不被外层 160 截断遮罩
  const s = "A" + "b".repeat(129);
  const e = new Error("e") as Error & { stderr?: string };
  e.stderr = s;
  const expectedStd = s.trim().replaceAll(/\s+/g, " ").slice(0, 120);
  const reasonExpected = `Freehand --version/--help 异常：e stderr: ${expectedStd}`;
  assert.equal(reasonExpected.length < 160, true);
  assert.deepEqual(
    await createFreehandPreflighter(
      CFG,
      makeIo({ execFile: () => Promise.reject(e) }).io,
    ).preflight(),
    { ok: false, reason: reasonExpected },
  );

  // tcpConnect 直接 reject（不是 resolve false）→ .catch(() => false) 吞成 false
  const rejTcp = makeIo({
    readConfigText: () => '{"api_base":"http://127.0.0.1:23999"}',
    tcpConnect: () => Promise.reject(new Error("tcp socket boom")),
  });
  assert.deepEqual(await createFreehandPreflighter(CFG, rejTcp.io).preflight(), {
    ok: false,
    reason: "Freehand 本机模型服务不可达（127.0.0.1:23999）",
  });
});

test("预检预算超时定时器在无其它句柄子进程中真实触发返回超时判词", () => {
  const modPath = fileURLToPath(new URL("../src/core/freehand-preflight.ts", import.meta.url));
  const script = [
    `import { createFreehandPreflighter } from ${JSON.stringify(modPath)};`,
    'const p = createFreehandPreflighter({ executable: "fh", envAllow: ["ALLOWED_ONE"] }, { resolveExecutable: () => "/bin/sh", isExecutableFile: () => true, execFile: () => new Promise(() => {}), readConfigText: () => undefined, tcpConnect: async () => true, env: { PATH: "/usr/bin:/bin", ALLOWED_ONE: "1" }, homeDir: "/tmp" }, { totalBudgetMs: 40 });',
    "const r = await p.preflight();",
    'console.log("PROBE_DONE", JSON.stringify(r));',
  ].join("\n");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(
    r.status,
    0,
    `子进程应正常退出，实际 status=${r.status} stderr=${r.stderr.slice(-200)}`,
  );
  const line = r.stdout.split("\n").find((l) => l.startsWith("PROBE_DONE "));
  assert.ok(line, `子进程应输出 PROBE_DONE，stdout=${r.stdout}`);
  const parsed: unknown = JSON.parse(line.slice("PROBE_DONE ".length));
  assert.deepEqual(parsed, { ok: false, reason: "Freehand 预检超时（>40ms）" });
});
