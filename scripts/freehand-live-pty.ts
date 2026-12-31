// 手动真机脚本共享的 pty + pyte 驱动字符串与只读辅助；只被手动脚本 import，不在 import 时起模型。
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { delimiter } from "node:path";
import { dirname, join } from "node:path";

export function pyteAvailable(): boolean {
  try {
    execFileSync("python3", ["-c", "import pyte"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export function whichOnPath(binary: string, pathEnv = process.env.PATH ?? ""): string | undefined {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // 下一个 PATH 目录
    }
  }
  return undefined;
}

/** 递归读取某 HOME 下 pi-dispatch 落盘的全部 TaskRecord JSON。 */
export function readHomeTaskRecords(home: string): Array<Record<string, unknown>> {
  const base = join(home, ".pi", "dispatch");
  const out: Array<Record<string, unknown>> = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) walk(full);
      else if (name.endsWith(".json") && full.includes(`${"/"}records${"/"}`)) {
        try {
          out.push(JSON.parse(readFileSync(full, "utf8")) as Record<string, unknown>);
        } catch {
          // 原子写中途的坏文件跳过
        }
      }
    }
  };
  mkdirSync(base, { recursive: true });
  walk(base);
  return out;
}

export interface PtyFrameRecord {
  t: number;
  display: string;
  samples: Array<{ text: string; fg: string }>;
}

export interface PtyStep {
  atMs: number;
  send: string;
  enter?: boolean;
}

export interface PtyRunResult {
  status: number | null;
  frames: PtyFrameRecord[];
  stderr: string;
}

export function runPtySession(
  opts: {
    pythonCode: string;
    extPath: string;
    cwd: string;
    model: string | undefined;
    controlFile: string;
    outFile: string;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
  },
  steps: readonly PtyStep[],
  shouldStop?: () => boolean,
): Promise<PtyRunResult> {
  mkdirSync(dirname(opts.controlFile), { recursive: true });
  writeFileSync(opts.controlFile, "", "utf8");
  return new Promise((resolvePromise) => {
    const args = [
      "-c",
      opts.pythonCode,
      opts.extPath,
      opts.cwd,
      opts.model ?? "",
      opts.controlFile,
      opts.outFile,
      String(Math.max(5, Math.ceil(opts.timeoutMs / 1000))),
    ];
    const child = spawn("python3", args, {
      env: opts.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (c) => {
      stderr = `${stderr}${String(c)}`.slice(-32 * 1024);
    });
    const timers: NodeJS.Timeout[] = [];
    for (const step of steps) {
      const timer = setTimeout(() => {
        try {
          appendFileSync(
            opts.controlFile,
            `${JSON.stringify({ send: step.send, enter: step.enter ?? true })}\n`,
            "utf8",
          );
        } catch {
          // 驱动已退出时不再写
        }
      }, step.atMs);
      timers.push(timer);
    }
    let stopSent = false;
    const stopPoll = shouldStop
      ? setInterval(() => {
          if (!stopSent && shouldStop()) {
            stopSent = true;
            try {
              appendFileSync(opts.controlFile, '{"stop":true}\n', "utf8");
            } catch {
              // 已退出
            }
          }
        }, 500)
      : undefined;
    stopPoll?.unref();
    const finish = (status: number | null): void => {
      if (stopPoll) clearInterval(stopPoll);
      for (const t of timers) clearTimeout(t);
      let frames: PtyFrameRecord[] = [];
      try {
        frames = JSON.parse(readFileSync(opts.outFile, "utf8")) as PtyFrameRecord[];
      } catch {
        frames = [];
      }
      resolvePromise({ status, frames, stderr });
    };
    child.on("error", () => finish(1));
    child.on("close", (code) => finish(code));
  });
}

/**
 * 通用 pyte 驱动：起真 pi TUI（argv 仅 pi --no-session -ne -e <打包扩展>），
 * 按 control.jsonl 追加指令（send/enter 或 raw），周期保存 screen.display 与关键字提示行单元格 fg。
 */
export const FREEHAND_TUI_DRIVER = String.raw`
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time
import pyte
os.environ.pop("PYTHONPATH", None)

ext, cwd, model, control_path, out_path = sys.argv[1:6]
timeout_s = float(sys.argv[6])
COLS, ROWS = 160, 48
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
argv = ["pi", "--no-session", "-ne", "-e", ext] + (["--model", model] if model else [])
proc = subprocess.Popen(argv, cwd=cwd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
screen = pyte.Screen(COLS, ROWS)
stream = pyte.ByteStream(screen)
frames = []
start = time.time()
last_snap = 0.0
seen_lines = 0
stop_requested = False

def snap(force=False):
    global last_snap
    now = time.time()
    if not force and now - last_snap < 0.4:
        return
    last_snap = now
    samples = []
    display_lines = screen.display
    for y in range(min(len(display_lines), ROWS)):
        line = display_lines[y]
        fg = "default"
        non_default_fg = None
        for x in range(min(len(line), COLS)):
            cell_fg = screen.buffer[y][x].fg
            if cell_fg not in ("default", ""):
                non_default_fg = cell_fg
                break
        if non_default_fg is not None:
            fg = non_default_fg
        if ("Freehand" in line) or ("freehand" in line) or (non_default_fg is not None):
            samples.append({"text": line.strip()[:240], "fg": fg})
    frames.append({"t": now - start, "display": "\n".join(display_lines), "samples": samples})
    with open(out_path + ".live.tmp", "w", encoding="utf-8") as f:
        json.dump(frames, f, ensure_ascii=False)
    os.replace(out_path + ".live.tmp", out_path)

while time.time() - start < timeout_s:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            data = os.read(master, 65536)
        except OSError:
            data = b""
        if not data:
            break
        stream.feed(data)
    try:
        with open(control_path, "r", encoding="utf-8") as f:
            lines = f.readlines()
        if len(lines) > seen_lines:
            for raw_line in lines[seen_lines:]:
                if not raw_line.strip():
                    continue
                cmd = json.loads(raw_line)
                if cmd.get("stop"):
                    stop_requested = True
                    break
                payload = cmd.get("send", "")
                suffix = b"\r" if cmd.get("enter", True) else b""
                os.write(master, payload.encode("utf-8") + suffix)
            seen_lines = len(lines)
    except Exception:
        pass
    if stop_requested:
        snap(True)
        break
    snap(False)
    if proc.poll() is not None:
        break

snap(True)
try:
    proc.terminate()
    proc.wait(timeout=3)
except Exception:
    try:
        proc.kill()
    except Exception:
        pass
try:
    os.close(master)
except Exception:
    pass
with open(out_path, "w", encoding="utf-8") as f:
    json.dump(frames, f, ensure_ascii=False)
`;

export function writeBinaryExecWrapper(opts: {
  wrapperPath: string;
  realBinary: string;
  logPath: string;
}): string {
  mkdirSync(dirname(opts.wrapperPath), { recursive: true });
  writeFileSync(
    opts.wrapperPath,
    [
      "#!/usr/bin/env python3",
      "import json, os, sys",
      `open(${JSON.stringify(opts.logPath)}, "a", encoding="utf-8").write(json.dumps({"bin": ${JSON.stringify(opts.wrapperPath)}, "argv": sys.argv[1:]}, ensure_ascii=False) + chr(10))`,
      `os.execv(${JSON.stringify(opts.realBinary)}, [${JSON.stringify(opts.realBinary)}] + sys.argv[1:])`,
      "",
    ].join("\n"),
    "utf8",
  );
  chmodSync(opts.wrapperPath, 0o755);
  return opts.wrapperPath;
}

export function readExecLog(logPath: string): Array<{ bin?: string; argv: string[] }> {
  if (!existsSync(logPath)) return [];
  const out: Array<{ bin?: string; argv: string[] }> = [];
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { bin?: string; argv?: unknown };
      if (Array.isArray(parsed.argv)) out.push({ bin: parsed.bin, argv: parsed.argv.map(String) });
    } catch {
      // 半行跳过
    }
  }
  return out;
}

export function listDirNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

export async function closedLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 59999;
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  return port;
}

/** 真实 pi agent 配置目录（登录态、模型目录与 provider 配置），不随临时 HOME 走。 */
export function realPiAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  return envDir ? envDir : join(homedir(), ".pi", "agent");
}

/** 只读读取用户真实 Freehand config（用于构造故障覆盖配置副本）。 */
export function readRealFreehandConfig(): Record<string, unknown> {
  try {
    const raw = readFileSync(join(realFreehandDir(), "config.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 给临时 FREEHAND_HOME 补齐健康配置（仅复制缺失文件，绝不覆盖已有故障注入配置；不复制 sessions）。 */
export function seedHealthyFreehandHome(fhHome: string): void {
  mkdirSync(fhHome, { recursive: true });
  const srcDir = realFreehandDir();
  for (const name of ["config.json", "models.json"]) {
    const src = join(srcDir, name);
    const dst = join(fhHome, name);
    if (!existsSync(dst) && existsSync(src)) {
      writeFileSync(dst, readFileSync(src), { mode: 0o600 });
      chmodSync(dst, 0o600);
    }
  }
}

function realFreehandDir(): string {
  return join(homedir(), ".freehand");
}

/** 真实 HOME 下 Python 用户级 site-packages 覆盖（pyte 装在用户目录时，假 HOME 下也能 import）。 */
export function pyUserSiteOverride(): Record<string, string> {
  const siteDir = execFileSync(
    "python3",
    ["-c", "import site; print(site.getusersitepackages())"],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  ).trim();
  return {
    PYTHONPATH: process.env.PYTHONPATH
      ? `${siteDir}${delimiter}${process.env.PYTHONPATH}`
      : siteDir,
  };
}
