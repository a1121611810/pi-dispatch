import { isAbsolute, resolve } from "node:path";

import { CONTRACT_BLOCK, buildUserMessage } from "../core/child-contract.ts";
import type { ParsedChildStream, StreamParser } from "../core/child-stream-types.ts";
import { spawnChild, type ChildHost, type ChildLaunchRequest } from "../core/child.ts";
import { ONLINE_LIMITS, createReceiptSink } from "../core/evidence/receipts.ts";
import { freehandEffortOf } from "../core/freehand-skip.ts";
import { attributableRedirectTargets } from "../core/match.ts";
import type { ChildUsage } from "../core/usage-types.ts";
import type { ToolOutcome } from "./pi-protocol.ts";

export const FREEHAND_CONTRACT_BLOCK = CONTRACT_BLOCK;

export const FREEHAND_UNTRUSTED_HEADLESS =
  "This folder is not trusted, so its AGENTS.md and project skills are left out.";

export function freehandStderrProjectInstructions(stderr: string): boolean | undefined {
  return stderr.includes(FREEHAND_UNTRUSTED_HEADLESS) ? false : undefined;
}

export interface BuildFreehandOptions {
  executable?: string;
  model?: string;
  thinkingLevel?: string;
  effort?: string;
}

/** `[executable, -p, -, --json]` + 可选 --model + 可选 --effort；正文绝不进 argv。 */
export function buildFreehandArgv(options: BuildFreehandOptions): string[] {
  const executable =
    options.executable && options.executable.trim() !== "" ? options.executable : "freehand";
  const argv = [executable, "-p", "-", "--json"];
  if (typeof options.model === "string" && options.model.trim() !== "") {
    argv.push("--model", options.model);
  }
  const effort = options.effort ?? freehandEffortOf(options.thinkingLevel);
  if (effort !== undefined && effort !== "") argv.push("--effort", effort);
  return argv;
}

/** Freehand 提示词 = 恒定契约块 + buildUserMessage（通过 stdin 送到 EOF，不进 argv）。 */
export function buildFreehandPrompt(request: ChildLaunchRequest): string {
  return `${FREEHAND_CONTRACT_BLOCK}\n\n${buildUserMessage(request)}`;
}

/** bash 末行尾标三态 + 已知未执行拦截前缀。 */
export interface FreehandBashOutcome extends ToolOutcome {
  /** 钩子/参数校验提前拒绝，命令根本没跑：不产 commands 出勤。 */
  notExecuted?: boolean;
  diagnostic?: string;
}

const UNEXECUTED_PREFIXES = ["bash: blocked by hook:", "bash: timeout_s must be"];

export function isFreehandUnexecutedBash(result: string): boolean {
  const trimmed = result.trimStart();
  return (
    UNEXECUTED_PREFIXES.some((prefix) => trimmed.startsWith(prefix)) ||
    (trimmed.startsWith("bash:") && trimmed.includes("the command was not run")) ||
    trimmed.includes("; nothing was run")
  );
}

export function freehandBashOutcome(result: string): FreehandBashOutcome {
  if (isFreehandUnexecutedBash(result)) {
    return {
      outcome: "unknown",
      notExecuted: true,
      diagnostic: `bash 未执行（钩子或参数拦截）：${result.trim().slice(0, 120)}`,
    };
  }
  const lines = result.trimEnd().split("\n");
  const lastLine = (lines[lines.length - 1] || "").trim();
  const exitMatch = /^\[exit (-?\d+), \d+\.\ds\]$/.exec(lastLine);
  if (exitMatch) {
    const exitCode = Number(exitMatch[1]);
    return { exitCode, outcome: exitCode === 0 ? "ok" : "failed" };
  }
  if (/^\[killed after .+ timeout\]$/.test(lastLine)) {
    return { outcome: "failed" };
  }
  return { outcome: "unknown" };
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Freehand result.usage：input_tokens 已含 cached/write，先减出未命中 input，防 totalTokens 双算。 */
export function freehandUsageOf(raw: unknown, trustCostUsd = false): ChildUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  const totalInput = finiteNonNeg(u.input_tokens) || 0;
  const cacheRead = finiteNonNeg(u.cached_tokens) || 0;
  const cacheWrite = finiteNonNeg(u.cache_write_tokens) || 0;
  const output = finiteNonNeg(u.output_tokens) || 0;
  const cost = trustCostUsd ? finiteNonNeg(u.cost_usd) : undefined;
  return {
    input: Math.max(0, totalInput - cacheRead - cacheWrite),
    output,
    cacheRead,
    cacheWrite,
    ...(cost !== undefined ? { cost } : {}),
  };
}

interface FreehandEvent {
  path?: unknown;
  type?: string;
  schema?: unknown;
  id?: unknown;
  delta?: unknown;
  name?: unknown;
  args?: unknown;
  result?: unknown;
  status?: unknown;
  summary?: unknown;
  model?: unknown;
  usage?: unknown;
}

function parseFreehandLine(line: string): FreehandEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const event = parsed as FreehandEvent;
    if (typeof event.type !== "string" || event.type === "") return undefined;
    return event;
  } catch {
    return undefined;
  }
}

function oneLine(text: string, max = 200): string {
  const line = text.replaceAll(/[\r\n]+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

export interface FreehandParserOptions {
  trustCostUsd?: boolean;
  workCwd?: string;
}

/** Freehand --json 一次性 stdout 解析器：增量等价、单槽工具配对、非 done runError 防线。 */
export function createFreehandStreamParser(options: FreehandParserOptions = {}): StreamParser {
  const trustCostUsd = options.trustCostUsd === true;
  const tools: Record<string, number> = Object.create(null) as Record<string, number>;
  const sink = createReceiptSink(ONLINE_LIMITS);
  const diagnosticNotes: string[] = [];
  let buffer = "";
  let currentText = "";
  let lastNonEmptySegment = "";
  let summary = "";
  let resultStatus: string | undefined;
  let resultModel: string | null = null;
  let resultUsage: ChildUsage | null = null;
  let schemaError: string | undefined;
  let externalId: string | undefined;
  let sessionDir: string | undefined;
  let pendingTool: { name: string; command?: string } | null = null;
  let errors = 0;
  let malformed = 0;
  let lostCommands = false;

  const cutSegment = (): void => {
    if (currentText.trim() !== "") lastNonEmptySegment = currentText;
    currentText = "";
  };

  const startTool = (event: FreehandEvent): void => {
    if (pendingTool !== null) {
      // 串行契约违约：前一个工具没结算就又 start，前一单结局未知 ⇒ 按维记截断。
      malformed += 1;
      if (pendingTool.name === "bash") lostCommands = true;
    }
    const name = typeof event.name === "string" && event.name !== "" ? event.name : "unknown";
    tools[name] = (tools[name] || 0) + 1;
    const command = (event.args as { command?: unknown } | null | undefined)?.command;
    pendingTool = {
      name,
      ...(typeof command === "string" ? { command } : {}),
    };
  };

  const endTool = (event: FreehandEvent): void => {
    if (pendingTool === null) {
      malformed += 1;
      if (event.name === "bash") lostCommands = true;
      return;
    }
    const pending = pendingTool;
    pendingTool = null;
    if (typeof event.name === "string" && event.name !== pending.name) {
      malformed += 1;
    }
    if (pending.name !== "bash") return;
    const resultText = typeof event.result === "string" ? event.result : "";
    const outcome = freehandBashOutcome(resultText);
    if (outcome.notExecuted) {
      if (outcome.diagnostic && !diagnosticNotes.includes(outcome.diagnostic)) {
        diagnosticNotes.push(outcome.diagnostic);
      }
      return;
    }
    const command = pending.command;
    if (command === undefined || command === "") {
      lostCommands = true;
      return;
    }
    sink.noteCommand(command);
    sink.noteOutcome(command, {
      outcome: outcome.outcome,
      ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
    });
    if (outcome.outcome === "failed") errors += 1;
    if (outcome.outcome === "unknown") lostCommands = true;
    if (outcome.outcome === "ok") {
      for (const target of attributableRedirectTargets(command)) {
        if (!target.known) continue;
        const path =
          options.workCwd && !isAbsolute(target.path)
            ? resolve(options.workCwd, target.path)
            : target.path;
        sink.addPath(path);
      }
    }
  };

  const consumeLine = (line: string): void => {
    if (line.trim() === "") return;
    const event = parseFreehandLine(line);
    if (!event) {
      malformed += 1;
      return;
    }
    if (event.type === "session") {
      if (event.schema !== 1) {
        schemaError = `Freehand session schema 非 1（${String(event.schema)}）`;
      }
      if (typeof event.id === "string" && event.id !== "" && externalId === undefined) {
        externalId = event.id;
      }
      if (
        typeof event.path === "string" &&
        event.path.startsWith("/") &&
        sessionDir === undefined
      ) {
        sessionDir = event.path;
      }
      return;
    }
    if (event.type === "text") {
      if (typeof event.delta === "string") currentText += event.delta;
      else malformed += 1;
      return;
    }
    if (event.type === "reasoning") return; // 不进正文，但 chunk 到达已刷新活动时间
    if (event.type === "model_call") {
      cutSegment();
      return;
    }
    if (event.type === "tool_start") {
      startTool(event);
      return;
    }
    if (event.type === "tool_end") {
      endTool(event);
      return;
    }
    if (event.type === "result") {
      resultStatus = typeof event.status === "string" ? event.status : "unknown";
      if (typeof event.summary === "string") summary = event.summary;
      if (typeof event.model === "string" && event.model !== "") resultModel = event.model;
      resultUsage = freehandUsageOf(event.usage, trustCostUsd);
      return;
    }
    // context_edit / retry / transport_fallback / compaction* 等：只算活动，不产正文与收据。
  };

  const drain = (final: boolean): void => {
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      consumeLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
    if (final && buffer !== "") {
      consumeLine(buffer);
      buffer = "";
    }
  };

  const finishResult = (): ParsedChildStream => {
    if (pendingTool !== null) {
      if (pendingTool.name === "bash") lostCommands = true;
      pendingTool = null;
    }
    let text: string;
    let runError: string | undefined = schemaError;
    if (resultStatus === "done") {
      text = summary.trim() !== "" ? summary : currentText || lastNonEmptySegment;
    } else if (resultStatus === "interrupted") {
      text = currentText || lastNonEmptySegment || summary;
    } else if (resultStatus !== undefined) {
      runError = schemaError || `freehand ${resultStatus}: ${oneLine(summary || resultStatus)}`;
      text = currentText || lastNonEmptySegment || summary;
    } else {
      text = currentText || lastNonEmptySegment;
    }
    const outcomes = sink.outcomes;
    const failedCommands = outcomes.filter((o) => o.outcome === "failed").map((o) => o.command);
    return {
      text,
      toolReport: null,
      observedUsage: resultUsage,
      observedUsageTotal: resultUsage,
      observedTurns: [],
      observedModel: resultModel,
      observedProvider: null,
      ...(runError !== undefined ? { runError } : {}),
      delivery: {
        tools,
        paths: [...sink.paths],
        commands: [...sink.commands],
        ...(failedCommands.length > 0 ? { failedCommands } : {}),
        ...(outcomes.length > 0 ? { commandOutcomes: [...outcomes] } : {}),
        errors,
        textChars: text.length,
        ...(malformed > 0 ? { malformed } : {}),
        ...(sink.pathsTruncated ? { pathsTruncated: true as const } : {}),
        ...(sink.commandsTruncated || lostCommands ? { commandsTruncated: true as const } : {}),
      },
      declaredTools: [],
      steerEvidence: { queued: [], delivered: [], seen: [] },
      ...(externalId !== undefined
        ? { externalRef: sessionDir !== undefined ? { externalId, sessionDir } : { externalId } }
        : {}),
      ...(diagnosticNotes.length > 0 ? { diagnosticNotes } : {}),
    };
  };

  return {
    push(chunk: string): void {
      buffer += chunk;
      drain(false);
    },
    finish(): ParsedChildStream {
      drain(true);
      return finishResult();
    },
    snapshot(): { usage: ChildUsage | null; turns: number } {
      return { usage: resultUsage, turns: 0 };
    },
    openTools(): number {
      return pendingTool !== null ? 1 : 0;
    },
    turns: [] as import("../core/usage-types.ts").TurnUsage[],
    runtimeInfo(): { externalId?: string } {
      return externalId !== undefined ? { externalId } : {};
    },
  };
}

export interface FreehandHostOptions {
  executable?: string;
  trustCostUsd?: boolean;
}

export function buildFreehandHost(options: FreehandHostOptions = {}): ChildHost {
  return {
    stopSignal: "SIGINT",
    buildArgv: (request) =>
      buildFreehandArgv({
        executable: request.executable ?? options.executable ?? "freehand",
        ...(request.model ? { model: request.model } : {}),
        ...(request.thinkingLevel ? { thinkingLevel: request.thinkingLevel } : {}),
      }),
    buildPrompt: (request) => buildFreehandPrompt(request),
    launch: (spec) =>
      spawnChild(spec.argv, spec.env, {
        ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
        ...(spec.stdinText !== undefined ? { stdinText: spec.stdinText } : {}),
      }),
    parser: (parserOptions) =>
      createFreehandStreamParser({
        trustCostUsd: options.trustCostUsd === true,
        ...(parserOptions?.workCwd !== undefined ? { workCwd: parserOptions.workCwd } : {}),
      }),
  };
}
