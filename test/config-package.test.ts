import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// 打包契约：config CLI 的 bin 名不能占用通用命令 `config`，产物与 rolldown 入口要成对。
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
  bin?: Record<string, string>;
};
const rolldown = readFileSync(new URL("rolldown.config.ts", root), "utf8");

const BIN_KEY = "pi-dispatch-config";
const BIN_PATH = "./dist/pi-dispatch-config.js";

test("打包契约：config CLI 的 bin key 带前缀，不占用通用命令 config", () => {
  const bin = pkg.bin ?? {};
  assert.equal(bin[BIN_KEY], BIN_PATH);
  assert.equal(bin["config"], undefined, "通用名 config 不能出现");
  const distEntry = new URL(BIN_PATH.replace(/^\.\//, ""), root);
  assert.match(readFileSync(distEntry, "utf8").split("\n")[0] ?? "", /^#!\/usr\/bin\/env node$/);
});

test("打包契约：rolldown 的 input/output 与 bin 成对", () => {
  assert.match(rolldown, /input:\s*"src\/bin\/config\.ts"/, "源文件名可以保留");
  assert.match(rolldown, /file:\s*"dist\/pi-dispatch-config\.js"/, "产物必须与 bin 指向一致");
  assert.doesNotMatch(rolldown, /file:\s*"dist\/config\.js"/, "旧产物路径不能留");
});
