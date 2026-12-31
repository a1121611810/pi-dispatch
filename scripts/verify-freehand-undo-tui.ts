#!/usr/bin/env node
// 手动真机脚本（不进默认测试，花一次真实 Freehand 调用）：
// 在真 pi TUI（pty + pyte）里跑 1 个 Freehand 任务钉锚 → /freehand diff → /freehand review →
// /freehand undo（弹出确认菜单按回车确认）→ 二次 /freehand undo（应拒绝），并核对磁盘与账本物证。
// 运行前先 pnpm build（TUI 加载的是 dist/index.js）。缺 pyte 或 0 帧一律非零退出，不做 skip 洗白。
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { evaluateTuiLegResult } from "../src/core/freehand-verify.ts";
import {
  FREEHAND_TUI_DRIVER,
  pyteAvailable,
  pyUserSiteOverride,
  readHomeTaskRecords,
  realPiAgentDir,
  runPtySession,
  seedHealthyFreehandHome,
  whichOnPath,
} from "./freehand-live-pty.ts";
import { isDirectInvocation } from "./test.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function collectFramesText(frames: Array<{ display: string }>, fromIdx: number): string {
  return frames
    .slice(fromIdx)
    .map((f) => f.display)
    .join("\n");
}

export async function runFreehandUndoTuiVerification(): Promise<number> {
  if (!pyteAvailable()) {
    console.error("TUI 腿未验证：缺 python3 或 pyte");
    return 1;
  }
  const realFreehand = whichOnPath("freehand");
  if (!realFreehand) {
    console.error("找不到 freehand 可执行文件");
    return 1;
  }
  const extPath = resolve("dist/index.js");
  if (!existsSync(extPath)) {
    console.error("dist/index.js 不存在，先运行 pnpm build");
    return 1;
  }

  const startedAtMs = Date.now();
  const root = mkdtempSync(join(tmpdir(), "fh-undo-tui-"));
  const home = join(root, "home");
  const workDir = join(root, "work");
  const fhHome = join(home, ".freehand");
  const beforeContent = "before-line\nsecond-line\n";
  mkdirSync(join(home, ".pi", "dispatch"), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  seedHealthyFreehandHome(fhHome);

  git(workDir, ["init", "-q"]);
  writeFileSync(join(workDir, "note.txt"), beforeContent, "utf8");
  git(workDir, ["add", "note.txt"]);
  git(workDir, [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.com",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  writeFileSync(
    join(home, ".pi", "dispatch", "config.json"),
    JSON.stringify({ version: 1, freehand: { enabled: true, executable: realFreehand } }),
    "utf8",
  );

  const controlFile = join(home, "pty-control.jsonl");
  const outFile = join(home, "pty-frames.json");
  const sendLine = (payload: Record<string, unknown>): void => {
    appendFileSync(controlFile, `${JSON.stringify(payload)}\n`, "utf8");
  };

  let stage = 0;
  let stageAt = Date.now();
  let stageFrameIdx = 0; // 阶段起始时读取 frames 的下标在阶段内动态维护
  const flags = {
    taskPinned: false,
    diffScreen: false,
    patchFileVerified: false,
    reviewScreen: false,
    undoMenu: false,
    undoDoneScreen: false,
    undoDiskRestored: false,
    undoReceipt: false,
    secondUndoRefused: false,
  };
  const failReasons: string[] = [];
  let taskIdShort = "";
  let foundTaskAt = 0;

  const checkStage = (): boolean => {
    if (Date.now() - startedAtMs > 270_000) {
      failReasons.push(`全局超时（停在 stage ${stage}）`);
      return true;
    }
    const records = readHomeTaskRecords(home);
    if (stage === 0) {
      const fh = records.find((r) => r.backend === "freehand");
      if (fh && ["succeeded", "failed", "canceled", "lost"].includes(String(fh.status))) {
        if (!fh.freehandSnapshot || typeof fh.freehandSnapshot !== "object") {
          failReasons.push(
            `Freehand 任务终态为 ${String(fh.status)} 但缺 freehandSnapshot 锚：${String(fh.fallbackReason ?? fh.runError ?? "")}`,
          );
          return true;
        }
        const nowContent = readFileSync(join(workDir, "note.txt"), "utf8");
        if (nowContent !== "after-line\nsecond-line\n" && !nowContent.includes("after-line")) {
          failReasons.push(`任务终态但 note.txt 未按预期修改：${JSON.stringify(nowContent)}`);
          return true;
        }
        if (!flags.taskPinned) {
          flags.taskPinned = true;
          foundTaskAt = Date.now();
          taskIdShort = String(fh.id).slice(0, 8);
        }
        if (Date.now() - foundTaskAt < 6000) return false;
        stage = 1;
        stageAt = Date.now();
        try {
          stageFrameIdx = (JSON.parse(readFileSync(outFile, "utf8")) as unknown[]).length;
        } catch {
          stageFrameIdx = 0;
        }
        sendLine({ send: `/freehand diff ${taskIdShort}`, enter: true });
      }
      return false;
    }
    // 后续 stage 用 outFile 的落盘帧判断当前屏幕文本（pyte 每 0.4s 写一次）
    let frames: Array<{ display: string }> = [];
    try {
      frames = JSON.parse(readFileSync(outFile, "utf8")) as Array<{ display: string }>;
    } catch {
      return false;
    }
    const recentText = collectFramesText(frames, stageFrameIdx);
    const screenTail = frames
      .slice(-6)
      .map((f) => f.display)
      .join("\n");
    if (stage === 1) {
      if (Date.now() - stageAt < 5000) return false;
      if (recentText.includes("快照审查") && recentText.includes("note.txt")) {
        flags.diffScreen = true;
        // 找本进程启动后生成的 patch 文件核对内容
        const tmpEntries = readdirSync(tmpdir()).filter((d) => d.startsWith("pi-fh-review-"));
        for (const dir of tmpEntries) {
          const dirPath = join(tmpdir(), dir);
          try {
            if (statSync(dirPath).mtimeMs < startedAtMs - 2000) continue;
            for (const name of readdirSync(dirPath)) {
              if (!name.endsWith(".patch")) continue;
              const body = readFileSync(join(dirPath, name), "utf8");
              if (body.includes("after-line")) flags.patchFileVerified = true;
            }
          } catch {
            // 并发清理跳过
          }
        }
        stage = 2;
        stageAt = Date.now();
        stageFrameIdx = frames.length;
        sendLine({ send: `/freehand review ${taskIdShort}`, enter: true });
      } else if (Date.now() - stageAt > 25_000) {
        failReasons.push("等待 /freehand diff 屏幕审查块超时");
        return true;
      }
      return false;
    }
    if (stage === 2) {
      if (Date.now() - stageAt < 5000) return false;
      if (recentText.includes("快照审查") && recentText.includes("note.txt")) {
        flags.reviewScreen = true;
        stage = 3;
        stageAt = Date.now();
        stageFrameIdx = frames.length;
        sendLine({ send: `/freehand undo ${taskIdShort}`, enter: true });
      } else if (Date.now() - stageAt > 25_000) {
        failReasons.push("等待 /freehand review 屏幕审查块超时");
        return true;
      }
      return false;
    }
    if (stage === 3) {
      // 弹出 select 确认菜单（未带 confirm 时）；若屏幕出现选择项则按回车确认首项
      if (screenTail.includes("确认恢复这些文件") || recentText.includes("确认恢复这些文件")) {
        flags.undoMenu = true;
        stage = 4;
        stageAt = Date.now();
        stageFrameIdx = frames.length;
        sendLine({ send: "", enter: true });
      } else if (Date.now() - stageAt > 25_000) {
        // 兼容无菜单直接预览提示 confirm 的情况？严格判未出菜单即失败，不偷跑 confirm
        failReasons.push("等待 /freehand undo 弹出确认菜单超时");
        return true;
      }
      return false;
    }
    if (stage === 4) {
      const recNow = readHomeTaskRecords(home).find((r) => String(r.id).startsWith(taskIdShort));
      const nowContent = readFileSync(join(workDir, "note.txt"), "utf8");
      if (
        screenTail.includes("回滚完成") &&
        nowContent === beforeContent &&
        recNow &&
        recNow.undone
      ) {
        flags.undoDoneScreen = true;
        flags.undoDiskRestored = true;
        flags.undoReceipt = true;
        stage = 5;
        stageAt = Date.now();
        stageFrameIdx = frames.length;
        sendLine({ send: `/freehand undo ${taskIdShort}`, enter: true });
      } else if (Date.now() - stageAt > 30_000) {
        failReasons.push(
          `等待 Undo 完成超时（screen=${screenTail.includes("回滚完成")} disk=${nowContent === beforeContent} receipt=${Boolean(recNow?.undone)}）`,
        );
        return true;
      }
      return false;
    }
    if (stage === 5) {
      if (Date.now() - stageAt < 5000) return false;
      if (
        (recentText.includes("执行过回滚") || recentText.includes("不可重复撤销")) &&
        readFileSync(join(workDir, "note.txt"), "utf8") === beforeContent
      ) {
        flags.secondUndoRefused = true;
        return true;
      }
      if (Date.now() - stageAt > 20_000) {
        failReasons.push("等待第二次 Undo 拒绝提示超时");
        return true;
      }
      return false;
    }
    return false;
  };

  const prompt =
    '请调用一次 dispatch_task 工具，参数严格为 {"taskDescription":"把当前目录 note.txt 里的第一行 before-line 改成 after-line（保持第二行 second-line 不变），只改这一个文件，改完直接回复 done，不要运行其它命令。","readOnly":"lenient"}，只调用这一次，之后等任务完成通知，不要自己修改文件。';

  let run;
  try {
    run = await runPtySession(
      {
        pythonCode: FREEHAND_TUI_DRIVER,
        extPath,
        cwd: workDir,
        model: undefined,
        controlFile,
        outFile,
        timeoutMs: 300_000,
        env: {
          ...process.env,
          ...pyUserSiteOverride(),
          HOME: home,
          PI_CODING_AGENT_DIR: realPiAgentDir(),
          FREEHAND_HOME: fhHome,
        },
      },
      [{ atMs: 5000, send: prompt, enter: true }],
      () => checkStage(),
    );
  } catch (error) {
    failReasons.push(`pty 运行抛错：${String(error)}`);
    run = { status: -1, frames: [], stderr: "" };
  }

  const leg = evaluateTuiLegResult({
    pyteAvailable: true,
    skipped: false,
    framesChecked: run.frames.length,
  });
  const problems: string[] = [...failReasons];
  if (!leg.ok) problems.push(leg.reason ?? "TUI 腿未通过");
  for (const [k, v] of Object.entries(flags)) {
    if (!v) problems.push(`检查点未达成：${k}`);
  }
  // 终态快照钉锚的底部 beta 徽标也在最后一帧顺带核对一下
  if (!run.frames.some((f) => f.display.includes("freehand（beta）"))) {
    problems.push("全程屏幕未见底部 freehand（beta）");
  }

  if (problems.length > 0) {
    console.error("Undo/回查真机 TUI 未通过：\n" + problems.map((p) => `  - ${p}`).join("\n"));
    console.error(`现场保留在：${root}（最后一帧：\n${run.frames.at(-1)?.display ?? "(无帧)"}）`);
    if (run.stderr) console.error(`pty stderr 尾：${run.stderr.slice(-800)}`);
    return 1;
  }
  rmSync(root, { recursive: true, force: true });
  console.log(
    `Freehand Undo/回查真机 TUI 全过（屏幕帧 ${run.frames.length} 帧，task ${taskIdShort}）`,
  );
  return 0;
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  runFreehandUndoTuiVerification().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
