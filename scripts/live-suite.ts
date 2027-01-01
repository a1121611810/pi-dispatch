#!/usr/bin/env node
// 手动真机验收统一入口（对应 `pnpm test:mode`）：把原来散落在 2 个 npm 脚本和 3 个裸脚本里的真机用例收进 --suite。
// 不带 --suite 时默认跑 modes（与原 pnpm test:mode 行为完全一致，其余参数原样透传）。
// 全部花模型钱或起真 TUI，绝不接进默认 pnpm test。

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { scrubbedEnv } from "./test-env.ts";
import { isDirectInvocation } from "./test.ts";

export const LIVE_SUITE_SCRIPTS: Record<string, string> = {
  modes: "scripts/verify-modes.ts",
  "fh-switch": "scripts/verify-freehand-switch.ts",
  "fh-undo-tui": "scripts/verify-freehand-undo-tui.ts",
  "blind-route": "scripts/blind-backend-check.ts",
  "blind-ab": "scripts/blind-ab.ts",
};

export function planLiveSuite(
  argv: readonly string[],
): { script: string; forwardArgs: string[] } | { error: string } {
  let suite: string | undefined;
  const forwardArgs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--suite") {
      if (suite !== undefined) return { error: "--suite 只能指定一次" };
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) return { error: "--suite 需要套件名" };
      suite = next;
      i++;
    } else if (arg.startsWith("--suite=")) {
      if (suite !== undefined) return { error: "--suite 只能指定一次" };
      suite = arg.slice("--suite=".length);
      if (!suite) return { error: "--suite= 后不能为空" };
    } else {
      forwardArgs.push(arg);
    }
  }
  const key = suite ?? "modes";
  const script = LIVE_SUITE_SCRIPTS[key];
  if (!script) {
    return {
      error: `未知的 --suite ${key}（支持：${Object.keys(LIVE_SUITE_SCRIPTS).join(", ")}）`,
    };
  }
  return { script, forwardArgs };
}

export function runLiveSuiteCli(
  argv: readonly string[],
  deps: { spawn?: typeof spawnSync; err?: (s: string) => void } = {},
): number {
  const err = deps.err ?? ((s: string) => console.error(s));
  const run = deps.spawn ?? spawnSync;
  const plan = planLiveSuite(argv);
  if ("error" in plan) {
    err(`live-suite 参数错误：${plan.error}`);
    return 2;
  }
  const scriptPath = fileURLToPath(new URL(plan.script, new URL("../", import.meta.url)));
  const r = run(process.execPath, [scriptPath, ...plan.forwardArgs], {
    stdio: "inherit",
    env: scrubbedEnv(),
  });
  return r.status ?? 1;
}

if (isDirectInvocation(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exitCode = runLiveSuiteCli(process.argv.slice(2));
}
