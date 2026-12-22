// core 的宿主边界：core 不该知道 pi 的线上格式。
//
// pi 的 wire 细节（事件名、退出码的位置、argv 旗标、system 消息里的工具清单）
// 是宿主私有的协议，出现在 core 里就说明「下层依赖了上层的形态」——那是耦合，不是分层。
//
// 这一期之后 pi 的线上格式住在 src/host/pi-protocol.ts，core 一行都不许留。
// 两个方向都钉住：
//   · core 里出现任一 wire 关键字 ⇒ 红（下层又长出了上层的形态）；
//   · 宿主那份不再认识某个关键字 ⇒ 也红（有人把解析器掏空了，core 的"干净"是假的）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { blankComments, buildGraph, listSrcFiles } from "./helpers/import-graph.ts";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/**
 * pi 的 wire 关键字：宿主私有协议，core 不该认识。
 *
 * 收得宽一点：事件名（tool_execution_start / message_end / queue_update）、
 * 工具结果的角色（toolResult）、退出码的位置（exit_code / structuredContent）、
 * system 消息里的工具清单（sections.tools）、argv 旗标（--no-session / --no-mcp /
 * --no-extensions / --no-skills / --no-context-files / --append-system-prompt）。
 * 目标是「core 不认识 pi 的形态」，不是「core 恰好不含三个字符串」。
 */
const WIRE_KEYWORDS = [
  "structuredContent",
  "exit_code",
  "toolResult",
  "tool_execution_start",
  "tool_execution_end",
  "message_end",
  "queue_update",
  "sections.tools",
  "--no-session",
  "--no-mcp",
  "--no-extensions",
  "--no-skills",
  "--no-context-files",
  "--append-system-prompt",
];

/** 宿主那份：pi 的线上格式住在这里。 */
const HOST_PROTOCOL = "src/host/pi-protocol.ts";

function keywordsIn(file: string): string[] {
  const source = blankComments(readFileSync(join(repoRoot, file), "utf8"));
  return WIRE_KEYWORDS.filter((keyword) => source.includes(keyword));
}

test("core 里零 pi wire 关键字（下层不认识上层的形态）", () => {
  const offenders: string[] = [];
  for (const file of listSrcFiles(repoRoot).filter((name) => name.startsWith("src/core/"))) {
    const found = keywordsIn(file);
    if (found.length > 0) {
      offenders.push(`${file} 出现 pi wire 关键字：${found.join("、")}`);
    }
  }
  assert.deepEqual(offenders, [], "core 不该认识 pi 的 wire 格式");
});

test("宿主那份确实认识这些 wire 关键字（core 的干净不是掏空换来的）", () => {
  const source = blankComments(readFileSync(join(repoRoot, HOST_PROTOCOL), "utf8"));
  const missing = WIRE_KEYWORDS.filter((keyword) => !source.includes(keyword));
  assert.deepEqual(
    missing,
    [],
    `${HOST_PROTOCOL} 不认识 ${missing.join("、")}——是关键字清单宽了，还是解析器被掏空了？`,
  );
});

test("引擎只跟宿主端口打交道（不直接碰 pi 的适配层）", () => {
  const engine = blankComments(readFileSync(join(repoRoot, "src/core/engine.ts"), "utf8"));
  assert.doesNotMatch(engine, /from "\.\.\/host\//, "core 不许 import host：分层是 host → core");
  assert.doesNotMatch(
    engine,
    /\bbuildPiArgv\b|\bcreateStreamParser\b|\bparseChildStream\b|\bsupportsNoMcp\b/,
    "引擎不许直接调用 pi 的适配层函数——它只该说「派这个孩子」",
  );
});

test("core 不 import 宿主工具面 src/ast-edit/（工具面是宿主层，core 只收数据）", () => {
  const graph = buildGraph(repoRoot);
  const offenders = graph.edges.filter(
    (edge) =>
      edge.from.startsWith("src/core/") &&
      edge.to !== undefined &&
      edge.to.startsWith("src/ast-edit/"),
  );
  assert.deepEqual(offenders, [], "src/core/ 不许 import src/ast-edit/");
});
