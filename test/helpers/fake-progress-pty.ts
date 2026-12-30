// 本地确定性 fake pty / 屏幕回放工具：给 scripts/verify-modes.ts 子进程喂假的 python3 与 pi。
// 假 python3 用标准库 pty.openpty() 真起本地假 TUI 进程（不连模型、不花一分钱），
// 从 PTY master 读字节、剥 ANSI、重建 50x140 屏幕帧，再按真驱动的 JSON 协议吐回给 verify-modes。
// 场景通过环境变量控制：
//   FAKE_PYTE=0                 模拟缺 pyte（import pyte 退出 1）
//   FAKE_PTY_SCENARIO=...       echo-only（只有 prompt 回显 token）/ card-ok（真卡）/ child-failed（真卡但子状态失败）
//   FAKE_CHILD_STATUS=...       覆盖子代理终态（默认 echo-only/card-ok 为 succeeded，child-failed 为 failed）
//   FAKE_VERIFY_LOG=<file>      记录 pyte 探测与驱动是否真跑过（验证缺 pyte 时没跑驱动）

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FAKE_PYTHON = `#!/usr/bin/python3
import json, os, pty, re, select, subprocess, sys

ANSI_CSI = re.compile(r"\\x1b\\[[0-?]*[ -/]*[@-~]")
LOG_FILE = os.environ.get("FAKE_VERIFY_LOG", "")


def note(line):
    if LOG_FILE:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\\n")


def emitter_source(with_card, title_token, body_token, resume):
    lines = [
        "> dispatch_task(child_progress title=\\"" + title_token + "\\" body=\\"" + body_token + "\\")",
        "父模型收到指令，参数里含 " + title_token,
        "\\x1b[36m派单｜在飞 1 · 排队 0 · 跑完 0 · 失败 0 · 取消 0 · 丢失 0\\x1b[0m",
    ]
    if with_card:
        lines.append("\\x1b[36m[子代理 #1a2b3c4d]\\x1b[0m \\x1b[1m" + title_token + "\\x1b[0m")
        lines.append(body_token)
        if resume:
            lines.append("重开恢复完成")
    return "import sys\\nfor line in " + repr(lines) + ":\\n    sys.stdout.write(line + '\\\\n')\\n    sys.stdout.flush()\\n"


def run_fake_pty(source):
    master, slave = pty.openpty()
    proc = subprocess.Popen(
        [sys.executable, "-u", "-c", source],
        stdin=slave, stdout=slave, stderr=slave, close_fds=True,
    )
    os.close(slave)
    chunks = []
    try:
        while True:
            r, _, _ = select.select([master], [], [], 2.0)
            if not r:
                break
            try:
                data = os.read(master, 65536)
            except OSError:
                break
            if not data:
                break
            chunks.append(data)
    finally:
        try:
            os.close(master)
        except OSError:
            pass
    proc.wait(timeout=5)
    raw = b"".join(chunks).decode("utf-8", "ignore").replace("\\r", "")
    clean = ANSI_CSI.sub("", raw)
    lines = clean.splitlines()[-50:]
    while len(lines) < 50:
        lines.append("")
    return "\\n".join(line[:140].ljust(140) for line in lines)


def main():
    args = sys.argv
    if len(args) >= 3 and args[1] == "-c" and args[2].strip() == "import pyte":
        note("pyte-probe")
        sys.exit(1 if os.environ.get("FAKE_PYTE") == "0" else 0)
    if len(args) >= 3 and args[1] == "-c" and args[2].startswith("import fcntl"):
        note("driver-ran")
        session_dir = args[5]
        title_token = args[6]
        body_token = args[7]
        scenario = os.environ.get("FAKE_PTY_SCENARIO", "card-ok")
        with_card = scenario in ("card-ok", "child-failed")
        live_screen = run_fake_pty(emitter_source(with_card, title_token, body_token, False))
        resume_screen = run_fake_pty(emitter_source(with_card, title_token, body_token, True))
        default_status = "failed" if scenario == "child-failed" else "succeeded"
        child_status = os.environ.get("FAKE_CHILD_STATUS", default_status)
        os.makedirs(session_dir, exist_ok=True)
        session_file = os.path.join(session_dir, "fake-progress-session.jsonl")
        with open(session_file, "w", encoding="utf-8") as f:
            f.write(json.dumps({
                "type": "custom",
                "customType": "dispatch:progress",
                "data": {"title": title_token, "body": body_token},
            }, ensure_ascii=False) + "\\n")
        out = {
            "sawCardFlying": title_token in live_screen and "在飞" in live_screen,
            "sawBodyFlying": body_token in live_screen,
            "progressType": "custom",
            "progressTitle": title_token,
            "progressCustomCount": 1,
            "customMessageProgress": 0,
            "assistantAtBaseline": 3,
            "assistantAfterIdle": 3,
            "sampledIdleWhileFlying": True,
            "sessionFile": session_file,
            "sawTitleResume": title_token in resume_screen,
            "sawBodyResume": body_token in resume_screen,
            "assistantBeforeResume": 3,
            "assistantAfterResume": 3,
            "progressBeforeResume": 1,
            "progressAfterResume": 1,
            "childFinalStatus": child_status,
            "tail": live_screen[-500:],
            "resumeScreen": resume_screen,
            "liveScreen": live_screen,
        }
        print(json.dumps(out, ensure_ascii=False))
        sys.exit(0)
    sys.stderr.write("unexpected fake python3 args: " + repr(args[:3]) + "\\n")
    sys.exit(64)


if __name__ == "__main__":
    main()
`;

export function setupFakeProgressBin(root: string): string {
  const binDir = join(root, "fake-bin");
  mkdirSync(binDir, { recursive: true });
  const pythonPath = join(binDir, "python3");
  writeFileSync(pythonPath, FAKE_PYTHON, "utf8");
  chmodSync(pythonPath, 0o755);
  const piPath = join(binDir, "pi");
  writeFileSync(
    piPath,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pi 0.0.0-fake"; exit 0; fi\nexit 0\n',
    "utf8",
  );
  chmodSync(piPath, 0o755);
  return binDir;
}
