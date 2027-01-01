#!/usr/bin/env node
// 手动真机验收（花模型钱，绝不接进 pnpm test）：真 pi + 打包 dist/index.js + pty/pyte。
// 用法：pnpm build && pnpm test:mode --suite fh-switch --model <provider/model>
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isFreehandInferenceExec, resolveFreehandTestModel } from "../src/core/blind-backend.ts";
import { evaluateTuiLegResult } from "../src/core/freehand-verify.ts";
import {
  FREEHAND_TUI_DRIVER,
  closedLoopbackPort,
  listDirNames,
  pyteAvailable,
  pyUserSiteOverride,
  readHomeTaskRecords,
  realPiAgentDir,
  readRealFreehandConfig,
  runPtySession,
  seedHealthyFreehandHome,
  whichOnPath,
  writeBinaryExecWrapper,
  type PtyFrameRecord,
} from "./freehand-live-pty.ts";
import { isDirectInvocation } from "./test.ts";

function countFreehandInference(logPath: string): number {
  return readExecLogLines(logPath).filter((argv) => isFreehandInferenceExec(["freehand", ...argv]))
    .length;
}

function readExecLogLines(logPath: string): string[][] {
  if (!existsSync(logPath)) return [];
  const out: string[][] = [];
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { argv?: string[] };
      if (Array.isArray(parsed.argv)) out.push(parsed.argv);
    } catch {
      // 半行跳过
    }
  }
  return out;
}

function listSessionIds(fhHome: string): string[] {
  return listDirNames(join(fhHome, "sessions"));
}

function dispatchPrompt(marker: string, toolArgs: Record<string, unknown>): string {
  return `验收脚本指令（只执行这一次工具调用，参数一字不差）：请立即调用 dispatch_task，args 为 ${JSON.stringify({ taskDescription: `${marker} 请只做最小只读回答（1+1=?），不要修改文件。`, ...toolArgs })}。`;
}

async function runScenario(opts: {
  name: string;
  marker: string;
  model: string | undefined;
  globalFreehand: Record<string, unknown>;
  home: string;
  workDir: string;
  fhHome: string;
  wrapperBinDir: string;
  execLogPath: string;
  extPath: string;
  enableViaCommand: boolean;
  toolArgs: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<{
  frames: PtyFrameRecord[];
  record: Record<string, unknown> | undefined;
  fhInferenceDelta: number;
  sessionDelta: number;
}> {
  mkdirSync(join(opts.home, ".pi", "dispatch"), { recursive: true });
  mkdirSync(opts.workDir, { recursive: true });
  seedHealthyFreehandHome(opts.fhHome);
  writeFileSync(
    join(opts.home, ".pi", "dispatch", "config.json"),
    JSON.stringify({ version: 1, freehand: opts.globalFreehand }, null, 2),
  );
  const beforeSessions = new Set(listSessionIds(opts.fhHome));
  const beforeExec = countFreehandInference(opts.execLogPath);
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const steps = [];
  if (opts.enableViaCommand) steps.push({ atMs: 4000, send: "/freehand on", enter: true });
  steps.push({
    atMs: opts.enableViaCommand ? 9000 : 4500,
    send: dispatchPrompt(opts.marker, opts.toolArgs),
    enter: true,
  });

  let foundAt: number | undefined;
  const controlFile = join(opts.home, "pty-control.jsonl");
  const outFile = join(opts.home, "pty-frames.json");
  const run = await runPtySession(
    {
      pythonCode: FREEHAND_TUI_DRIVER,
      extPath: opts.extPath,
      cwd: opts.workDir,
      model: opts.model,
      controlFile,
      outFile,
      timeoutMs,
      env: {
        ...process.env,
        ...pyUserSiteOverride(),
        HOME: opts.home,
        PI_CODING_AGENT_DIR: realPiAgentDir(),
        FREEHAND_HOME: opts.fhHome,
        PATH: `${opts.wrapperBinDir}:${process.env.PATH ?? ""}`,
      },
    },
    steps,
    () => {
      const rec = readHomeTaskRecords(opts.home).find(
        (r) =>
          typeof r.task === "string" &&
          r.task.includes(opts.marker) &&
          ["succeeded", "failed", "canceled", "lost"].includes(String(r.status)),
      );
      if (rec && foundAt === undefined) foundAt = Date.now();
      return foundAt !== undefined && Date.now() - foundAt > 4000;
    },
  );
  const afterSessions = listSessionIds(opts.fhHome).filter((id) => !beforeSessions.has(id));
  const records = readHomeTaskRecords(opts.home).filter(
    (r) => typeof r.task === "string" && r.task.includes(opts.marker),
  );
  return {
    frames: run.frames,
    record: records[records.length - 1],
    fhInferenceDelta: countFreehandInference(opts.execLogPath) - beforeExec,
    sessionDelta: afterSessions.length,
  };
}

export function chooseFaultKind(
  roll = Math.random(),
): "bad_executable" | "bad_json_config" | "loopback_unreachable" {
  const kinds = ["bad_executable", "bad_json_config", "loopback_unreachable"] as const;
  return kinds[Math.min(kinds.length - 1, Math.floor(roll * kinds.length))]!;
}

async function main(): Promise<number> {
  const model = resolveFreehandTestModel(process.argv.slice(2));
  const pyteOk = pyteAvailable();
  if (!pyteOk) {
    console.error("TUI 腿未验证：缺 python3 或 pyte");
    return 1;
  }
  const extPath = resolve("dist/index.js");
  const realFreehand = whichOnPath("freehand");
  if (!existsSync(extPath) || !realFreehand) {
    console.error("请先运行 pnpm build 并确保 PATH 中有真实 freehand 二进制");
    return 2;
  }

  const root = mkdtempSync(join(tmpdir(), "verify-fh-switch-"));
  const problems: string[] = [];
  let framesChecked = 0;
  try {
    const wrapperBinDir = join(root, "wrapper-bin");
    const execLogPath = join(root, "freehand-exec.jsonl");
    const wrapperPath = writeBinaryExecWrapper({
      wrapperPath: join(wrapperBinDir, "freehand"),
      realBinary: realFreehand,
      logPath: execLogPath,
    });

    // 1. 默认 OFF 派 pi
    const s1Home = join(root, "s1-home");
    const s1Fh = join(s1Home, ".freehand");
    const s1 = await runScenario({
      name: "OFF",
      marker: "[FH-S1-OFF]",
      model,
      globalFreehand: { enabled: false, executable: wrapperPath },
      home: s1Home,
      workDir: join(root, "s1-work"),
      fhHome: s1Fh,
      wrapperBinDir,
      execLogPath,
      extPath,
      enableViaCommand: false,
      toolArgs: { readOnly: "strict" },
    });
    framesChecked += s1.frames.length;
    if (s1.fhInferenceDelta !== 0 || s1.sessionDelta !== 0)
      problems.push("S1 OFF 出现了 Freehand 推理 exec/session");
    if (!s1.record || s1.record.status !== "succeeded") problems.push("S1 OFF pi 任务未成功完成");
    if (s1.record && ("skippedParams" in s1.record || s1.record.backend === "freehand"))
      problems.push("S1 OFF 记录后端错误");

    // 2. /freehand on 后底部 beta 且派 Freehand
    const s2 = await runScenario({
      name: "ON-OK",
      marker: "[FH-S2-ON]",
      model,
      globalFreehand: { enabled: false, executable: wrapperPath },
      home: join(root, "s2-home"),
      workDir: join(root, "s2-work"),
      fhHome: join(root, "s2-fh-home"),
      wrapperBinDir,
      execLogPath,
      extPath,
      enableViaCommand: true,
      toolArgs: {},
    });
    framesChecked += s2.frames.length;
    if (!s2.frames.some((f) => f.display.includes("freehand（beta）")))
      problems.push("S2 屏幕底部未出现 freehand（beta）");
    if (s2.record?.backend !== "freehand") problems.push("S2 /freehand on 后未派 Freehand");
    if (s2.fhInferenceDelta !== 1 || s2.sessionDelta !== 1)
      problems.push("S2 Freehand 推理/session 增量不为 1");

    // 3. ON + strict/预算/黑板 参数跳过：仍派 Freehand 且黄字真上色、风险词齐
    const s3 = await runScenario({
      name: "ON-SKIP",
      marker: "[FH-S3-SKIP]",
      model,
      globalFreehand: { enabled: true, executable: wrapperPath },
      home: join(root, "s3-home"),
      workDir: join(root, "s3-work"),
      fhHome: join(root, "s3-fh-home"),
      wrapperBinDir,
      execLogPath,
      extPath,
      enableViaCommand: false,
      toolArgs: { readOnly: "strict", usageBudget: { maxUsd: 1 }, blackboard: true },
    });
    const s3Rec = s3.record;
    framesChecked += s3.frames.length;
    if (s3Rec?.backend !== "freehand" || s3Rec.status !== "succeeded")
      problems.push("S3 跳过参数后未在 Freehand 跑完");
    const skipped = Array.isArray(s3Rec?.skippedParams) ? (s3Rec.skippedParams as string[]) : [];
    for (const need of ["readOnly", "usageBudget", "blackboard"]) {
      if (!skipped.includes(need)) problems.push(`S3 skippedParams 缺 ${need}`);
    }
    if (s3Rec?.budget !== undefined || s3Rec?.blackboard !== undefined)
      problems.push("S3 被跳过项仍产生了回执");
    const s3YellowPerFrame = s3.frames.map((f) =>
      f.samples
        .filter((s) => s.fg !== "default" && s.fg !== "")
        .map((s) => s.text)
        .join(" "),
    );
    if (
      !s3YellowPerFrame.some(
        (t) =>
          t.includes("参数提示") && t.includes("可写模式") && t.includes("无 token/USD 预算上限"),
      )
    ) {
      problems.push("S3 未采样到带颜色的可写模式/无预算上限黄字（fg != default）");
    }
    if (
      s3.frames.length > 0 &&
      !s3.frames[s3.frames.length - 1]!.display.includes("freehand（beta）")
    ) {
      problems.push("S3 跑完后底部 freehand（beta）未保留");
    }

    // 4. FREEHAND_HOME 本体故障注入 → 降级 pi + 底部降级 beta + 黄字降级原因
    const faultKind = chooseFaultKind();
    const s4Home = join(root, "s4-home");
    const s4FhHome = join(root, "s4-fh-home");
    mkdirSync(s4FhHome, { recursive: true });
    let s4Executable = wrapperPath;
    if (faultKind === "bad_json_config")
      writeFileSync(join(s4FhHome, "config.json"), "{broken json", "utf8");
    if (faultKind === "loopback_unreachable") {
      const port = await closedLoopbackPort();
      writeFileSync(
        join(s4FhHome, "config.json"),
        JSON.stringify({ ...readRealFreehandConfig(), api_base: `http://127.0.0.1:${port}` }),
        "utf8",
      );
    }
    if (faultKind === "bad_executable") s4Executable = join(root, "missing-freehand-binary");
    const s4 = await runScenario({
      name: `FALLBACK-${faultKind}`,
      marker: "[FH-S4-FALLBACK]",
      model,
      globalFreehand: { enabled: true, executable: s4Executable },
      home: s4Home,
      workDir: join(root, "s4-work"),
      fhHome: s4FhHome,
      wrapperBinDir,
      execLogPath,
      extPath,
      enableViaCommand: false,
      toolArgs: { readOnly: "strict" },
    });
    framesChecked += s4.frames.length;
    if (
      s4.record?.backend === "freehand" ||
      s4.record?.fallbackReason === undefined ||
      typeof s4.record.fallbackReason !== "string"
    ) {
      problems.push("S4 本体故障未自动降级 pi");
    }
    if (s4.fhInferenceDelta !== 0) problems.push("S4 故障注入下不应启动 Freehand 推理 exec");
    if (s4.record && "skippedParams" in s4.record) problems.push("S4 降级 pi 不应写 skippedParams");
    if (
      !s4.frames.some((f) => f.display.includes("freehand（beta）") && f.display.includes("降级"))
    ) {
      problems.push("S4 底部未显示 freehand（beta） 与降级说明");
    }
    const s4YellowPerFrame = s4.frames.map((f) =>
      f.samples
        .filter((s) => s.fg !== "default" && s.fg !== "")
        .map((s) => s.text)
        .join(" "),
    );
    if (!s4YellowPerFrame.some((t) => t.includes("Freehand 本体异常") && t.includes("降级 pi")))
      problems.push("S4 未采样到上色的降级提示黄字");

    const leg = evaluateTuiLegResult({ pyteAvailable: pyteOk, skipped: false, framesChecked });
    if (!leg.ok) problems.push(leg.reason ?? "TUI 腿未验证");
  } finally {
    if (process.env.FH_VERIFY_KEEP_TMP !== "1") rmSync(root, { recursive: true, force: true });
  }
  if (problems.length > 0) {
    console.error("Freehand 真机验收未通过：\n" + problems.map((p) => `  - ${p}`).join("\n"));
    return 1;
  }
  console.log(`Freehand 真机验收全过（检查屏幕帧 ${framesChecked} 帧）`);
  return 0;
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
