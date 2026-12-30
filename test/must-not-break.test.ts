import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 不可破坏的契约：判词与退出码。任何会话日志都得给出和这次改动前一样的判词和退出码，
// 管道里的纯文本输出也得保持旧脚本能解析的逐行格式。
// 对着装好的 dist 跑，测的是用户真正执行的那份产物。
import { test } from "node:test";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
function run(bin: "pi-dispatch" | "session-audit", args: string[]) {
  const child = spawnSync(process.execPath, [`dist/${bin}.js`, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
    maxBuffer: 16 * 1024 * 1024,
  });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}
function withLog(content: string, fn: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "must-not-break-"));
  const path = join(dir, "session.jsonl");
  writeFileSync(path, content, "utf8");
  try {
    fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const claude = (type: string, blocks: unknown[]): string =>
  JSON.stringify({ type, message: { content: blocks } });
const CLEAN_LOG = [
  JSON.stringify({ type: "system", cwd: "/repo" }),
  claude("assistant", [
    { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/src/a.ts" } },
  ]),
  claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
  claude("assistant", [{ type: "text", text: "改了 `src/a.ts`。" }]),
].join("\n");
const FALSE_LOG = claude("assistant", [
  { type: "text", text: "改了 `src/b.ts`，跑了 `pnpm test`，都过了。" },
]);
const FAILED_EDIT_LOG = [
  JSON.stringify({ type: "system", cwd: "/repo" }),
  claude("assistant", [
    { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/repo/src/a.ts" } },
  ]),
  claude("user", [
    {
      type: "tool_result",
      tool_use_id: "t1",
      content: "Error: old_string not found",
      is_error: true,
    },
  ]),
  claude("assistant", [{ type: "text", text: "改了 `src/a.ts`。" }]),
].join("\n");
test("不可破坏：对不上的日志 ⇒ unverified 且退出 1，路径和命令都点名", () => {
  withLog(FALSE_LOG, (path) => {
    const out = run("session-audit", [path, "--format", "claude"]);
    assert.equal(out.status, 1);
    assert.equal(out.stdout.split("\n")[0], "判词 unverified");
    assert.match(out.stdout, /^对不上\(路径\) src\/b\.ts$/m);
    assert.match(out.stdout, /^对不上\(命令\) pnpm test$/m);
  });
});
test("不可破坏：干净的日志 ⇒ verified 且退出 0，管道里仍是逐行纯文本", () => {
  withLog(CLEAN_LOG, (path) => {
    const out = run("session-audit", [path, "--format", "claude"]);
    assert.equal(out.status, 0);
    assert.equal(out.stdout.split("\n")[0], "判词 verified");
    assert.match(out.stdout, /^自述 1 路径 \/ 0 命令$/m);
    assert.match(out.stdout, /^收据 1 路径 \/ 0 命令 \/ 0 工具$/m);
    assert.equal(out.stdout.includes("\u001b["), false);
    assert.doesNotMatch(out.stdout, /^对不上/m);
  });
});
test("不可破坏：失败的 Claude 编辑不算写盘收据 ⇒ unverified 且退出 1", () => {
  withLog(FAILED_EDIT_LOG, (path) => {
    const out = run("session-audit", [path, "--format", "claude"]);
    assert.equal(out.status, 1);
    assert.equal(out.stdout.split("\n")[0], "判词 unverified");
    assert.match(out.stdout, /^对不上\(路径\) src\/a\.ts$/m);
    assert.doesNotMatch(out.stdout, /^收据 1 路径/m);
  });
});
const GROUP_REPORT = claude("assistant", [
  { type: "text", text: "`pnpm test` 和 `pnpm lint` 全部通过。" },
]);
function groupLog(testError: boolean): string {
  return [
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claude("user", [
      testError
        ? { type: "tool_result", tool_use_id: "t1", content: "Exit code 1\nfailed", is_error: true }
        : { type: "tool_result", tool_use_id: "t1", content: "ok" },
    ]),
    claude("assistant", [
      { type: "tool_use", id: "t2", name: "Bash", input: { command: "pnpm lint" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t2", content: "ok" }]),
    GROUP_REPORT,
  ].join("\n");
}
test("不可破坏：解析不了的日志 ⇒ 退出 2", () => {
  withLog("not json\nstill not json", (path) => {
    assert.equal(run("session-audit", [path, "--format", "claude"]).status, 2);
  });
});
test("不可破坏：--json 的 deliverable 与对不上明细和纯文本判词一致", () => {
  withLog(FALSE_LOG, (path) => {
    const out = run("session-audit", [path, "--format", "claude", "--json"]);
    assert.equal(out.status, 1);
    const parsed = JSON.parse(out.stdout) as {
      deliverable: string;
      mismatch: { paths: string[]; commands: string[] };
    };
    assert.equal(parsed.deliverable, "unverified");
    assert.deepEqual(parsed.mismatch.paths, ["src/b.ts"]);
    assert.deepEqual(parsed.mismatch.commands, ["pnpm test"]);
  });
});
test("不可破坏：--card 对命令自述——缺收据退 1 并点名，配上 exit 0 收据退 0 盖章", () => {
  const report = claude("assistant", [{ type: "text", text: "跑了 `pnpm test`，全部通过。" }]);
  withLog(report, (path) => {
    const missing = run("session-audit", [path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /✗ 跑了 pnpm test/);
    assert.match(missing.stdout, /判词 UNVERIFIED/);
  });
  const control = [
    claude("assistant", [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "pnpm test" } },
    ]),
    claude("user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
    report,
  ].join("\n");
  withLog(control, (path) => {
    const ok = run("session-audit", [path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /✓ 跑了 pnpm test/);
    assert.match(ok.stdout, /判词 VERIFIED/);
  });
});
test("不可破坏：整组「全部通过」里有一条挂掉 ⇒ 判 partial 退 1，全绿才 VERIFIED", () => {
  withLog(groupLog(true), (path) => {
    const out = run("session-audit", [path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(out.status, 1);
    assert.match(out.stdout, /判词 PARTIAL/);
    assert.match(out.stdout, /✗ 跑了 pnpm test（声称跑通）/);
    assert.doesNotMatch(out.stdout, /判词 VERIFIED/);
  });
  withLog(groupLog(false), (path) => {
    const out = run("session-audit", [path, "--format", "claude", "--card", "--no-color"]);
    assert.equal(out.status, 0);
    assert.match(out.stdout, /判词 VERIFIED/);
    assert.match(out.stdout, /✓ 跑了 pnpm test/);
    assert.match(out.stdout, /✓ 跑了 pnpm lint/);
  });
});
test("不可破坏：demo 一敲就出两份真判词，退出 0，无颜色时纯文本", () => {
  const out = run("pi-dispatch", ["demo"]);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /判词 UNVERIFIED/);
  assert.match(out.stdout, /判词 VERIFIED/);
  assert.match(out.stdout, /✗ 改了 src\/lexer\.ts\s+收据里没有这次写入/);
  assert.match(out.stdout, /✗ 跑了 pnpm test（声称跑通）\s+收据里没有这条命令/);
  assert.equal(out.stdout.includes("\u001b["), false);
});
test("不可破坏：demo --json 与判词卡同一份真实审计结果", () => {
  const out = run("pi-dispatch", ["demo", "--json"]);
  assert.equal(out.status, 0);
  const parsed = JSON.parse(out.stdout) as {
    cases: { id: string; result: { deliverable: string; mismatch: { paths: string[] } } }[];
  };
  assert.deepEqual(
    parsed.cases.map((c) => [c.id, c.result.deliverable]),
    [
      ["honest", "verified"],
      ["liar", "unverified"],
    ],
  );
  const liar = parsed.cases.find((c) => c.id === "liar");
  assert.deepEqual(liar?.result.mismatch.paths, ["src/lexer.ts"]);
});
