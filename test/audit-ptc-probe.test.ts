import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// PTC 探针的形态分桶 + 跳过 .history-mutation 副本。
// 作为子进程跑探针，注入合成语料（AUDIT_PROBE_ROOTS），断言各桶计数。
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function runProbe(roots: string): { status: number | null; stdout: string } {
  const child = spawnSync(process.execPath, ["scripts/audit-ptc-exit-probe.mjs", "0", "0"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, AUDIT_PROBE_ROOTS: roots },
  });
  return { status: child.status, stdout: child.stdout };
}

const rec = (id: string, childId: string, status: string, text: string): string =>
  JSON.stringify({
    message_id: "m" + id,
    turn_id: "t1",
    message: {
      role: "toolResult",
      details: {
        ptc: {
          child_calls: [
            { child_tool_call_id: childId, tool_name: "bash", status, input: { command: "ls" } },
          ],
        },
      },
      content: [{ type: "text", text }],
    },
  });

const CORPUS = [
  rec("1", "c1", "completed", "PTC Bash child c1 completed with exit code 0."),
  rec("2", "c2", "failed", "FAIL"),
  rec("3", "c3", "completed", "[Earlier tool output removed by context compaction]"),
  rec("4", "c4", "completed", "PTC child bash (c4) output was truncated."),
  rec("5", "c5", "completed", "[run_code result truncated: showing 1 of 9 bytes]"),
  rec("6", "c6", "completed", "   "),
  rec("7", "c7", "completed", "Command exited with code 1"),
  rec("8", "c8", "completed", "ok"),
].join("\n");

function countsOf(stdout: string): Map<string, number> {
  const map = new Map<string, number>();
  for (const line of stdout.split("\n")) {
    const m = /^\s+(\d+)\s{2}(\S.*)$/.exec(line);
    if (m) map.set(m[2]!, Number(m[1]!));
  }
  return map;
}
const byLabel = (map: Map<string, number>, needle: string): number | undefined => {
  for (const [k, v] of map) if (k.includes(needle)) return v;
  return undefined;
};

test("探针：按形态分桶，且跳过 .history-mutation 副本", () => {
  const base = mkdtempSync(join(tmpdir(), "probe-"));
  try {
    const s1 = join(base, "s1");
    mkdirSync(s1, { recursive: true });
    writeFileSync(join(s1, "messages.jsonl"), CORPUS, "utf8");
    const dup = join(s1, ".history-mutation-xyz");
    mkdirSync(dup, { recursive: true });
    writeFileSync(join(dup, "messages.jsonl"), CORPUS, "utf8");
    const out = runProbe(base);
    assert.equal(out.status, 0);
    assert.match(out.stdout, /PTC bash 子调用 8 条/, "跳过 .history-mutation 副本（否则是 16 条）");
    const c = countsOf(out.stdout);
    assert.equal(byLabel(c, "PTC 专属 marker"), 1, "marker 桶");
    assert.equal(byLabel(c, "status=failed"), 1, "failed 桶");
    assert.equal(byLabel(c, "上下文压缩占位"), 1, "压缩占位桶");
    assert.equal(byLabel(c, "output was truncated"), 1, "子调用截断桶");
    assert.equal(byLabel(c, "run_code result truncated"), 1, "run_code 截断桶");
    assert.equal(byLabel(c, "空文本"), 1, "空文本桶");
    assert.equal(byLabel(c, "嵌套任务 generic marker"), 1, "generic 桶（不采用）");
    assert.equal(byLabel(c, "干净"), 1, "clean 桶");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
