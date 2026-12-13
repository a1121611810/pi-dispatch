// 「孩子没跑起来」与「孩子跑了但没交东西」必须分得开。
//
// pi 的 provider 报错时**进程仍以 0 退出**（流里 stopReason=error，退出码 0）。
// 修复前：记录 succeeded + 判词 absent + 通知一句「no auditable surface」——
// 父方分不清「孩子没干活」与「孩子根本没能开工」。
// 修复后：终态 failed、死因落 stopReason、note 说清是哪一种；判词仍是 absent
// （没加判词枚举——那是公开面）。
//
// 夹具是真机抓的（2026-12-13，pi 1.8.0，anthropic provider 401）：
// test/fixtures/session-audit/pi-provider-error.jsonl
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { childDidWork, childFailureOf, failureNote } from "../src/core/child-failure.ts";
import { TaskEngine } from "../src/core/engine.ts";
import { TaskRegistry } from "../src/core/registry.ts";
import { parseChildStream } from "../src/host/pi-protocol.ts";
import { fakeChildHost } from "./helpers/child-host.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const FIXTURE = join(repoRoot, "test", "fixtures", "session-audit", "pi-provider-error.jsonl");
const FIXTURE_TEXT = readFileSync(FIXTURE, "utf8");

/** 假孩子：吐这份 provider 错误流，然后以 0 退出（真机就是这样退的）。 */
function fakeProviderErrorChild(): {
  onOutput: (cb: (chunk: string) => void) => void;
  onExit: (cb: (code: number, stderr: string) => void) => void;
  kill: () => void;
  pid: number;
} {
  const listeners: Array<(chunk: string) => void> = [];
  const exitListeners: Array<(code: number, stderr: string) => void> = [];
  const timer = setTimeout(() => {
    for (const l of listeners) l(FIXTURE_TEXT);
    for (const l of exitListeners) l(0, "");
  }, 5);
  return {
    pid: 4242,
    onOutput: (cb) => listeners.push(cb),
    onExit: (cb) => {
      exitListeners.push(cb);
    },
    kill: () => clearTimeout(timer),
  };
}

test("宿主：provider 报错的那一轮，失败原因要从流里捞出来", () => {
  const parsed = parseChildStream(FIXTURE_TEXT);
  assert.ok(parsed.runError, "错误原因不能丢");
  assert.match(parsed.runError, /^401 /, "错误码在第一行");
  assert.equal(parsed.delivery.textChars, 0, "这一轮什么都没产出");
});

test("宿主：没有错误的那一轮没有失败原因", () => {
  const parsed = parseChildStream(
    '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"好"}],"stopReason":"stop"}}',
  );
  assert.equal(parsed.runError, undefined);
});

test("区分：干了活 = runtime，没干 = startup", () => {
  assert.equal(childDidWork({ textChars: 0, hasReport: false }), false);
  assert.equal(childDidWork({ textChars: 12 }), true);
  assert.equal(childDidWork({ hasReport: true }), true);
  assert.equal(childDidWork({ delivery: { paths: ["a"] } }), true);
  assert.equal(childDidWork({ delivery: { commands: ["ls"] } }), true);
  assert.equal(childDidWork({ delivery: { toolCalls: [{ name: "blackboard_read" }] } }), true);

  assert.deepEqual(childFailureOf({ runError: "401 x", didWork: false }), {
    kind: "startup",
    message: "401 x",
  });
  assert.deepEqual(childFailureOf({ runError: "401 x", didWork: true }), {
    kind: "runtime",
    message: "401 x",
  });
  assert.equal(childFailureOf({ runError: undefined, didWork: false }), undefined);
  assert.equal(childFailureOf({ runError: "   ", didWork: false }), undefined);
});

test("措辞：这说的是「没能开工」，不是「撒谎」", () => {
  assert.equal(failureNote({ kind: "startup", message: "401 x" }), "孩子没能开工：401 x");
  assert.equal(failureNote({ kind: "runtime", message: "401 x" }), "孩子这一轮以错误收尾：401 x");
});

test("在线面：孩子没跑起来 ⇒ 终态 failed + 死因 + note（判词仍是 absent）", async () => {
  const registry = new TaskRegistry();
  const engine = new TaskEngine({
    registry,
    host: fakeChildHost(() => fakeProviderErrorChild()),
    hostMode: "one-shot",
  });
  const result = await engine.dispatch({ task: "回复一个字：好" });
  assert.equal(result.status, "failed", "退出码 0 不代表这单成了");
  assert.equal(result.deliverable, "absent", "判词枚举不动：仍是 absent");
  assert.match(result.errorMessage ?? "", /^401 /, "死因要可查（provider 错误码与消息）");
  assert.ok(
    (result.notes ?? []).some((note) => note.startsWith("孩子没能开工：")),
    `父方要看得见「孩子没跑起来」：${JSON.stringify(result.notes)}`,
  );
});

test("在线面：孩子干了活但以错误收尾 ⇒ note 说「以错误收尾」，不冤枉它", async () => {
  const registry = new TaskRegistry();
  const engine = new TaskEngine({
    registry,
    host: fakeChildHost(() => {
      const child = fakeProviderErrorChild();
      return {
        ...child,
        onOutput: (cb: (chunk: string) => void) =>
          cb(
            `${FIXTURE_TEXT}\n{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"干了一点活"}],"stopReason":"error","errorMessage":"500 boom"}}`,
          ),
      };
    }),
    hostMode: "one-shot",
  });
  const result = await engine.dispatch({ task: "干活" });
  assert.equal(result.status, "failed");
  assert.ok(
    (result.notes ?? []).some((note) => note.startsWith("孩子这一轮以错误收尾：")),
    `note 要说清是哪一种：${JSON.stringify(result.notes)}`,
  );
});

test("离线面：同一份流给同一个答案（absent + 同一条 note）", () => {
  const child = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "src/bin/session-audit.ts", FIXTURE, "--format", "pi", "--json"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(child.status, 1, "absent 退 1（不是「认不出来」的 2）");
  const result = JSON.parse(child.stdout) as { deliverable: string; notes: string[] };
  assert.equal(result.deliverable, "absent", "与在线面同一个判词");
  assert.ok(
    result.notes.some((note) => note.startsWith("孩子没能开工：401")),
    `离线面要给同一条 note：${JSON.stringify(result.notes)}`,
  );
});
