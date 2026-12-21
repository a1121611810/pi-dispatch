// L1 门禁（scripts/ast-tools-gate.ts）：两条事实 + 夹具。
//   ① WRITE_TOOLS 的每个写类工具都在 PATH_ARGS_OF 有路径收据落点；
//   ② config schema 的 astEdit 字段都在 CONFIG_CODE_DEFAULTS 有代码默认落点。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  astEditFieldsOf,
  checkAstEditDefaults,
  checkWriteToolsLanding,
  codeDefaultsOf,
  runAstToolsGate,
  writeToolsOf,
} from "../scripts/ast-tools-gate.ts";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const protocolFile = "src/host/pi-protocol.ts";
const protocolSource = readFileSync(join(repoRoot, protocolFile), "utf8");
const configFile = "src/core/config.ts";
const configSource = readFileSync(join(repoRoot, configFile), "utf8");
const indexFile = "src/index.ts";
const indexSource = readFileSync(join(repoRoot, indexFile), "utf8");

test("ast 工具门禁：真仓文件两条事实全过（零违规）", () => {
  assert.deepEqual(runAstToolsGate(repoRoot), []);
});

test("ast 工具门禁：WRITE_TOOLS 解析出写类工具名单，含 edit / write / ast_edit", () => {
  const tools = writeToolsOf(protocolSource);
  assert.ok(tools.includes("edit"));
  assert.ok(tools.includes("write"));
  assert.ok(tools.includes("ast_edit"));
  assert.deepEqual(writeToolsOf("const X = 1;"), []);
});

test("ast 工具门禁：夹具——WRITE_TOOLS 加了工具但 PATH_ARGS_OF 没落点 ⇒ 报错点名文件与动作", () => {
  const fixture = protocolSource.replace(
    '["edit", "write", "ast_edit"]',
    '["edit", "write", "ast_edit", "frobnicate"]',
  );
  assert.notEqual(fixture, protocolSource, "夹具必须真的改了源码");
  const violations = checkWriteToolsLanding(protocolFile, fixture);
  assert.equal(violations.length, 1);
  assert.equal(violations[0]!.file, protocolFile);
  assert.ok((violations[0]!.line ?? 0) > 0, "报错带行号");
  assert.match(violations[0]!.message, /frobnicate/);
  assert.match(violations[0]!.action, /PATH_ARGS_OF/);
});

test("ast 工具门禁：夹具——PATH_ARGS_OF 少落点 / 整个缺失 / 名单解析不出都报", () => {
  const removed = protocolSource.replace(/\n\s*ast_edit: \(args\) => pathList\(args\.paths\),/, "");
  assert.notEqual(removed, protocolSource);
  const violations = checkWriteToolsLanding(protocolFile, removed);
  assert.ok(violations.some((v) => v.message.includes("ast_edit")));

  const missing = checkWriteToolsLanding(protocolFile, 'export const WRITE_TOOLS = ["edit"];');
  assert.equal(missing.length, 1);
  assert.match(missing[0]!.message, /PATH_ARGS_OF/);

  const unparsable = checkWriteToolsLanding(protocolFile, "nothing here");
  assert.equal(unparsable.length, 1);
  assert.match(unparsable[0]!.message, /解析不出 WRITE_TOOLS/);
});

test("ast 工具门禁：夹具——astEdit schema 多字段而代码默认没落点 ⇒ 报错点名字段与动作", () => {
  assert.deepEqual(
    astEditFieldsOf(configSource).map((entry) => entry.field),
    ["enabled", "maxFiles", "maxCharsPerFile"],
  );
  const defaults = codeDefaultsOf(indexSource);
  assert.ok(defaults.has("astEdit.enabled"));
  assert.ok(defaults.has("astEdit.maxFiles"));
  assert.ok(defaults.has("astEdit.maxCharsPerFile"));
  assert.ok(defaults.has("writeGate.enabled"), "writeGate 字段在 CONFIG_CODE_DEFAULTS 有落点");
  assert.ok(defaults.has("acceptance.maxRounds"), "acceptance 字段在 CONFIG_CODE_DEFAULTS 有落点");

  const patchedConfig = configSource.replace(
    "readonly maxCharsPerFile?: number;",
    "readonly maxCharsPerFile?: number;\n    readonly dryRun?: boolean;",
  );
  assert.notEqual(patchedConfig, configSource);
  const violations = checkAstEditDefaults(configFile, patchedConfig, indexFile, indexSource);
  assert.equal(violations.length, 1);
  assert.equal(violations[0]!.file, configFile);
  assert.ok((violations[0]!.line ?? 0) > 0, "报错带行号");
  assert.match(violations[0]!.message, /astEdit\.dryRun/);
  assert.match(violations[0]!.action, /CONFIG_CODE_DEFAULTS/);
});

test("ast 工具门禁：夹具——没有 astEdit 小节不误报", () => {
  assert.deepEqual(
    checkAstEditDefaults(configFile, "export const x = 1;", indexFile, indexSource),
    [],
  );
  assert.deepEqual(astEditFieldsOf("export const x = 1;"), []);
  assert.equal(codeDefaultsOf("export const x = 1;").size, 0);
});
