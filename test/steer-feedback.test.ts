// /steer 反馈路由纯单测与 handler 测试：deliverSteerFeedback 显式传 env，不依赖全局环境；
// handler 测试用 withOrcaEnv try/finally 隔离 ORCA_STRUCTURED_SESSION（Orca 会话里它原本就是 "1"）。
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { TaskEngine } from "../src/core/engine.ts";
import { deliverSteerFeedback, registerSteerCommand } from "../src/index.ts";

interface SentCard {
  customType: string;
  content: string;
  display: boolean;
  triggerTurn: boolean;
}

function capture() {
  const sends: SentCard[] = [];
  const notes: Array<[string, string]> = [];
  const pi = {
    registerCommand(_name: string, _def: unknown) {},
    sendMessage(
      msg: { customType: string; content: string; display: boolean },
      opts: { triggerTurn: boolean },
    ) {
      sends.push({ ...msg, triggerTurn: opts.triggerTurn });
    },
  } as unknown as ExtensionAPI;
  const uiNotify = (message: string, level: "info" | "warning" | "error") => {
    notes.push([message, level]);
  };
  return { pi, sends, notes, uiNotify };
}

async function withOrcaEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.ORCA_STRUCTURED_SESSION;
  try {
    if (value === undefined) delete process.env.ORCA_STRUCTURED_SESSION;
    else process.env.ORCA_STRUCTURED_SESSION = value;
    await fn();
  } finally {
    if (prev === undefined) delete process.env.ORCA_STRUCTURED_SESSION;
    else process.env.ORCA_STRUCTURED_SESSION = prev;
  }
}

test("deliverSteerFeedback：TUI 即使带 Orca 变量也走 ui.notify", () => {
  const { pi, sends, notes, uiNotify } = capture();
  deliverSteerFeedback(pi, "tui", { ORCA_STRUCTURED_SESSION: "1" }, uiNotify, "你好", "info");
  assert.deepEqual({ sends, notes }, { sends: [], notes: [["你好", "info"]] });
});

test("deliverSteerFeedback：Orca 结构化会话走 display 与 triggerTurn 正确的 sendMessage", () => {
  const { pi, sends, notes, uiNotify } = capture();
  deliverSteerFeedback(
    pi,
    "rpc",
    { ORCA_STRUCTURED_SESSION: "1" },
    uiNotify,
    "卡片反馈",
    "warning",
  );
  assert.deepEqual(
    { sends, notes },
    {
      sends: [
        { customType: "dispatch-feedback", content: "卡片反馈", display: true, triggerTurn: false },
      ],
      notes: [],
    },
  );
});

test("deliverSteerFeedback：非 Orca RPC 保持 ui.notify", () => {
  const { pi, sends, notes, uiNotify } = capture();
  deliverSteerFeedback(pi, "rpc", {}, uiNotify, "普通通知", "error");
  assert.deepEqual({ sends, notes }, { sends: [], notes: [["普通通知", "error"]] });
});

test("deliverSteerFeedback：ORCA_STRUCTURED_SESSION 为 0 时不走卡片", () => {
  const { pi, sends, notes, uiNotify } = capture();
  deliverSteerFeedback(pi, "rpc", { ORCA_STRUCTURED_SESSION: "0" }, uiNotify, "保持通知", "info");
  assert.deepEqual({ sends, notes }, { sends: [], notes: [["保持通知", "info"]] });
});

test("registerSteerCommand：Orca 下空任务走卡片反馈", async () => {
  await withOrcaEnv("1", async () => {
    let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    const { pi, sends, notes } = capture();
    (
      pi as unknown as { registerCommand: (n: string, d: { handler: typeof handler }) => void }
    ).registerCommand = (_n, d) => {
      handler = d.handler;
    };
    const engine = { registry: { list: () => [] } } as unknown as TaskEngine;
    registerSteerCommand(pi, () => engine);
    await handler!("", {
      hasUI: true,
      mode: "rpc",
      ui: {
        notify: (m: string, l: string) => notes.push([m, l]),
        select: () => Promise.resolve(undefined),
        input: () => Promise.resolve(undefined),
      },
    });
    assert.deepEqual(
      { sends, notes },
      {
        sends: [
          {
            customType: "dispatch-feedback",
            content: "没有正在运行的任务（排队中的先 dispatch_stop 再重派）",
            display: true,
            triggerTurn: false,
          },
        ],
        notes: [],
      },
    );
  });
});

test("registerSteerCommand：引擎未就绪在 Orca 下也走卡片反馈", async () => {
  await withOrcaEnv("1", async () => {
    let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    const { pi, sends, notes } = capture();
    (
      pi as unknown as { registerCommand: (n: string, d: { handler: typeof handler }) => void }
    ).registerCommand = (_n, d) => {
      handler = d.handler;
    };
    registerSteerCommand(pi, () => {
      throw new Error("no session");
    });
    await handler!("", {
      hasUI: true,
      mode: "rpc",
      ui: {
        notify: (m: string, l: string) => notes.push([m, l]),
        select: () => Promise.resolve(undefined),
        input: () => Promise.resolve(undefined),
      },
    });
    assert.deepEqual(
      { sends, notes },
      {
        sends: [
          {
            customType: "dispatch-feedback",
            content: "派单引擎未就绪",
            display: true,
            triggerTurn: false,
          },
        ],
        notes: [],
      },
    );
  });
});
