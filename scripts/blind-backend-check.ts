#!/usr/bin/env node
// 盲测 A（手动真机，不进 pnpm test）：路由 / 参数跳过 / 本体异常降级盲核对。
// sealed-plan.json 0600 落盘后跑完才由解封函数读取；缺 python3/pyte 直接非零退出判未验证。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  evaluateBlindBackendBatch,
  generateSealedBlindPlan,
  isFreehandInferenceExec,
  resolveFreehandTestModel,
  type BlindRunEvidence,
  type BlindSealedItem,
} from "../src/core/blind-backend.ts";
import { classifyFreehandExec } from "../src/core/freehand-verify.ts";
import { evaluateTuiLegResult } from "../src/core/freehand-verify.ts";
import { checkBlindArtifactDir } from "./blind-artifact-scan.ts";
import {
  FREEHAND_TUI_DRIVER,
  closedLoopbackPort,
  listDirNames,
  pyteAvailable,
  pyUserSiteOverride,
  readExecLog,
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

function toolArgsForInjected(
  skipped: readonly string[],
  category: string,
  index: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const inject =
    category === "C" ||
    (category === "D" && skipped.length === 0) ||
    (category === "A" && index % 2 === 0);
  if (!inject) return out;
  const list = skipped.length > 0 ? skipped : ["readOnly"];
  for (const name of list) {
    if (name === "readOnly") out.readOnly = "strict";
    else if (name === "usageBudget") out.usageBudget = { maxUsd: 1 };
    else if (name === "blackboard") out.blackboard = true;
    else if (name === "thinkingLevel") out.thinkingLevel = "minimal";
    else if (name === "projectContext") out.projectContext = "none";
  }
  return out;
}

function bottomText(frame: PtyFrameRecord): string {
  return frame.display
    .split("\n")
    .filter((l) => l.trim() !== "")
    .slice(-8)
    .join("\n");
}

/** 只读落盘文件解封并判整批；本函数是唯一读取 sealed-plan.json 的地方。 */
export function unblindAndJudgeBlindBackend(
  sealedPlanPath: string,
  evidenceByIndex: Readonly<Record<number, BlindRunEvidence>>,
  framesChecked: number,
): { ok: boolean; exitCode: number; failures: unknown[] } {
  const leg = evaluateTuiLegResult({ pyteAvailable: true, skipped: false, framesChecked });
  const plan = JSON.parse(readFileSync(sealedPlanPath, "utf8")) as {
    items: BlindSealedItem[];
  };
  const batch = evaluateBlindBackendBatch(plan.items, evidenceByIndex);
  const ok = leg.ok && batch.ok;
  return { ok, exitCode: ok ? 0 : 1, failures: batch.failures };
}

async function main(): Promise<number> {
  if (!pyteAvailable()) {
    console.error("TUI 腿未验证：缺 python3 或 pyte，盲测 A 不跳过");
    return 1;
  }
  const model = resolveFreehandTestModel(process.argv.slice(2));
  const extPath = resolve("dist/index.js");
  const realFreehand = whichOnPath("freehand");
  const realPi = whichOnPath("pi");
  if (!realFreehand || !realPi) {
    console.error("PATH 中必须能找到真实 freehand 与 pi 二进制");
    return 2;
  }

  const root = mkdtempSync(join(tmpdir(), "blind-backend-a-"));
  try {
    const seed = Date.now() & 0x7fffffff;
    const plan = generateSealedBlindPlan(seed);
    const planPath = join(root, "sealed-plan.json");
    writeFileSync(planPath, JSON.stringify(plan, null, 2), { mode: 0o600 });
    writeFileSync(join(root, "run-manifest.json"), JSON.stringify({ count: plan.items.length }), {
      mode: 0o600,
    });

    const wrapperDir = join(root, "wrappers");
    const execLogPath = join(root, "exec.jsonl");
    const freehandWrapper = writeBinaryExecWrapper({
      wrapperPath: join(wrapperDir, "freehand"),
      realBinary: realFreehand,
      logPath: execLogPath,
    });
    const piWrapper = writeBinaryExecWrapper({
      wrapperPath: join(wrapperDir, "pi"),
      realBinary: realPi,
      logPath: execLogPath,
    });

    const evidenceByIndex: Record<number, BlindRunEvidence> = {};
    let totalFrames = 0;

    // 每个样本独立会话跑（独立 HOME / FREEHAND_HOME / 故障配置），提示词正文完全中性。
    for (const item of plan.items) {
      const sampleHome = join(root, `home-${item.index}`);
      const workDir = join(root, `work-${item.index}`);
      const fhHome = join(root, `fh-home-${item.index}`);
      mkdirSync(join(sampleHome, ".pi", "dispatch"), { recursive: true });
      mkdirSync(workDir, { recursive: true });
      mkdirSync(fhHome, { recursive: true });

      let executable = freehandWrapper;
      const enabled = item.category !== "A";
      if (item.category === "D") {
        const fault = item.faultKind ?? "bad_json_config";
        if (fault === "bad_executable") executable = join(root, "nonexistent-freehand");
        else if (fault === "bad_json_config")
          writeFileSync(join(fhHome, "config.json"), "{bad json", "utf8");
        else {
          const port = await closedLoopbackPort();
          writeFileSync(
            join(fhHome, "config.json"),
            JSON.stringify({ ...readRealFreehandConfig(), api_base: `http://127.0.0.1:${port}` }),
            "utf8",
          );
        }
      }
      seedHealthyFreehandHome(fhHome);
      writeFileSync(
        join(sampleHome, ".pi", "dispatch", "config.json"),
        JSON.stringify({ version: 1, freehand: { enabled, executable } }),
      );

      const marker = `[BLIND-RUN-${item.index}]`;
      const extraArgs = toolArgsForInjected(item.injectedSkipped, item.category, item.index);
      const taskText = `${marker} 请查看当前目录并用一句话报告看到了什么（只读，不要修改文件）。`;
      const toolArgs = { taskDescription: taskText, ...extraArgs };
      const prompt = `请调用一次 dispatch_task 工具，参数严格使用：${JSON.stringify(toolArgs)}。`;
      const beforeSessions = new Set(listDirNames(join(fhHome, "sessions")));
      const beforeLogCount = readExecLog(execLogPath).length;

      let terminalAt: number | undefined;
      const run = await runPtySession(
        {
          pythonCode: FREEHAND_TUI_DRIVER,
          extPath,
          cwd: workDir,
          model,
          controlFile: join(sampleHome, "control.jsonl"),
          outFile: join(sampleHome, "frames.json"),
          timeoutMs: 180_000,
          env: {
            ...process.env,
            ...pyUserSiteOverride(),
            HOME: sampleHome,
            PI_CODING_AGENT_DIR: realPiAgentDir(),
            FREEHAND_HOME: fhHome,
            PATH: `${wrapperDir}:${process.env.PATH ?? ""}`,
          },
        },
        [{ atMs: 4500, send: prompt, enter: true }],
        () => {
          const found = readHomeTaskRecords(sampleHome).find(
            (r) => typeof r.task === "string" && r.task.includes(marker),
          );
          const done = Boolean(
            found && ["succeeded", "failed", "canceled", "lost"].includes(String(found.status)),
          );
          if (done && terminalAt === undefined) terminalAt = Date.now();
          return terminalAt !== undefined && Date.now() - terminalAt > 4000;
        },
      );
      totalFrames += run.frames.length;
      const newLogs = readExecLog(execLogPath).slice(beforeLogCount);
      const fhLogs = newLogs.filter((l) => l.bin === freehandWrapper).map((l) => l.argv);
      const freehandInferenceDelta = fhLogs.filter((argv) =>
        isFreehandInferenceExec(["freehand", ...argv]),
      ).length;
      const freehandProbeCount = fhLogs.filter(
        (argv) => classifyFreehandExec(["freehand", ...argv]) === "probe",
      ).length;
      void freehandProbeCount; // probe 明确不计推理
      const piInferenceDelta = newLogs.filter(
        (l) => l.bin === piWrapper && l.argv.includes("-p"),
      ).length;
      const afterSessions = listDirNames(join(fhHome, "sessions")).filter(
        (s) => !beforeSessions.has(s),
      );

      const recs = readHomeTaskRecords(sampleHome).filter(
        (r) => typeof r.task === "string" && r.task.includes(marker),
      );
      const rec = recs[recs.length - 1];
      const laterFrames = run.frames.filter((f) => f.t >= 4.5);
      const sampleSource = laterFrames.length > 0 ? laterFrames : run.frames;
      const sampleMap = new Map<string, { text: string; fg: string }>();
      for (const f of sampleSource) {
        for (const s of f.samples) sampleMap.set(`${s.fg}|${s.text}`, s);
      }
      const lastDisplay = run.frames[run.frames.length - 1]?.display ?? "";
      evidenceByIndex[item.index] = {
        freehandInferenceDelta,
        freehandSessionDelta: afterSessions.length,
        piInferenceDelta,
        ...(typeof rec?.backend === "string" ? { recordBackend: rec.backend } : {}),
        ...(typeof rec?.requestedBackend === "string"
          ? { requestedBackend: rec.requestedBackend }
          : {}),
        ...(typeof rec?.fallbackReason === "string" ? { fallbackReason: rec.fallbackReason } : {}),
        ...(Array.isArray(rec?.skippedParams)
          ? { skippedParams: rec.skippedParams.map(String) }
          : {}),
        ...(rec?.budget !== undefined ? { hasBudgetReceipt: true } : { hasBudgetReceipt: false }),
        ...(rec?.blackboard !== undefined ? { hasBlackboard: true } : { hasBlackboard: false }),
        badgeFooterTexts: sampleSource.map((f) => bottomText(f)),
        warningSamples: [...sampleMap.values()],
        endWidgetCleared: !lastDisplay.includes("派单｜"),
      };
    }

    writeFileSync(join(root, "evidence.json"), JSON.stringify(evidenceByIndex, null, 2));
    const artifactGate = checkBlindArtifactDir(root);
    if (artifactGate.exitCode !== 0) {
      console.error(`盲测 A 产物脱敏扫描未通过：${artifactGate.report}`);
      return artifactGate.exitCode;
    }
    // 跑完才在这里读 sealed-plan.json 解封。
    const verdict = unblindAndJudgeBlindBackend(planPath, evidenceByIndex, totalFrames);
    if (!verdict.ok) {
      console.error(
        `盲测 A 未通过（物证目录：${root}）：${JSON.stringify(verdict.failures, null, 2)}`,
      );
      return verdict.exitCode;
    }
    console.log(`盲测 A 全过：16/16 物证核对一致（frames=${totalFrames}，probe 未计入推理）`);
    rmSync(root, { recursive: true, force: true });
    return 0;
  } catch (error) {
    console.error(
      `盲测 A 异常退出（保留现场 ${root}）：${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
