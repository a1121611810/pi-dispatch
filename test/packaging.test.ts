import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
// 打包契约：README 教用户装的东西，必须就是这个包；tarball 里必须有运行入口。
//
// 为什么这些是「假绿测试」：CI 全绿、dist 也构建成功，但 users 照着 README 装到的
// 是别人的同名包（npm 上 pi-dispatch 归别人），或者 files 漏了入口发出去是空包——
// 这两种都只有发布之后才疼。锁在这里，第一个红。
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as Record<
  string,
  unknown
>;
const readme = readFileSync(new URL("README.md", root), "utf8");

const pkgName = pkg.name as string;
const pkgFiles = pkg.files as string[];
const scripts = pkg.scripts as Record<string, string>;
const repository = pkg.repository as { url: string };
const pi = (pkg.pi ?? {}) as { extensions?: string[]; prompts?: string[] };
const slug = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(repository.url);

test("打包：README 不用 npm 上的同名包（那个名字是别人的项目）", () => {
  assert.doesNotMatch(readme, /pi install npm:pi-dispatch/, "npm:pi-dispatch 装不到本仓代码");
});

test("打包：README 的 git 安装指令指向本仓", () => {
  assert.ok(slug, "package.json 的 repository 要能解析出 owner/repo");
  assert.match(
    readme,
    new RegExp(`pi install git:github\\.com/${slug[1]}/${slug[2]}`),
    "README 的安装指令要指向 package.json 的 repository",
  );
});

test("打包：只发运行件——dist 在，src/test/scripts 不在", () => {
  assert.ok(pkgFiles.includes("dist/**/*.js"), "运行入口得跟着包走");
  assert.ok(pkgFiles.includes("README.md"));
  assert.ok(pkgFiles.includes("LICENSE"));
  const leaked = pkgFiles.filter((f) => /^(src|test|scripts)\//.test(f));
  assert.deepEqual(
    leaked,
    [],
    "源码/测试/破坏点脚本不进包：它们要 src 与 devDeps，装上也只是死脚本",
  );
});

test("打包：CHANGELOG.zh-CN.md 进 files，且相对产物路径成立", () => {
  // 中文文件漏进包 ⇒ 中文用户静默吃英文，本地与 CI 全绿，只有发布后才疼。
  assert.deepEqual(
    pkgFiles.filter((f) => f === "CHANGELOG.zh-CN.md"),
    ["CHANGELOG.zh-CN.md"],
  );
  // 运行时在 dist/index.js 里用 new URL("../CHANGELOG.zh-CN.md", import.meta.url) 定位。
  // 产物在包根下一层，../ 必须落到真文件；路径写错是另一种形式的静默降级。
  const entryUrl = new URL("dist/index.js", root);
  const zhUrl = new URL("../CHANGELOG.zh-CN.md", entryUrl);
  assert.doesNotThrow(() => readFileSync(zhUrl, "utf8"));
});

test("打包：pi 入口被 files 覆盖（否则装出来是空包）", () => {
  assert.deepEqual(pi.extensions, ["./dist/index.js", "./dist/audit-extension.js"]);
  const extEntry = readFileSync(new URL("dist/audit-extension.js", root), "utf8");
  assert.ok(extEntry.includes("session_audit"), "审计扩展产物含 session_audit 注册");
  assert.ok(extEntry.includes("registerCommand"), "审计扩展产物含 /audit 命令注册");
  assert.doesNotMatch(extEntry.split("\n")[0] ?? "", /^#!/, "pi 扩展产物不带 shebang");
  assert.ok(
    pkgFiles.some((f) => f.startsWith("dist/")),
    "pi 入口必须落在 files 里",
  );
  assert.match(pkg.main as string, /^\.\/dist\//);
});

test("打包：能发布——不 private、版本不是占位 0.0.0、用自己的 scope 名", () => {
  assert.notEqual(pkg.private, true, "private:true 会让 npm publish 直接拒绝");
  assert.notEqual(pkg.version, "0.0.0", "0.0.0 是没发过版的占位");
  assert.notEqual(pkgName, "pi-dispatch", "裸名在 npm 上属于别人的项目，必须换自己的 scope");
  assert.match(pkgName, /^@[a-z0-9._-]+\//, "必须是 scoped 名：@<npm 用户名>/<包名>");
});

test("打包：git 装必须靠入库的 dist，不靠 prepare 现场构建", () => {
  // pi 的 git 装是 clone + 在 clone 里跑一次包管理器安装（--omit=dev / --prod），
  // devDeps 不装、pnpm 分支不跑 prepare ⇒ 现场构建这条路不存在。
  // 正确形态：dist 入库（.gitignore 不再忽略它），装的时候直接有产物。
  assert.equal(scripts.prepare, undefined, "prepare 会让 npm-only 用户 pnpm: command not found");
});

test("打包：bin 指向 dist 里真实存在、带 shebang 的入口", () => {
  // 空 bin 映射会在装完之后才疼：命令不存在，但 npm pack 一路绿。
  const bin = (pkg.bin ?? {}) as Record<string, string>;
  assert.equal(bin["session-audit"], "./dist/session-audit.js", "bin 要指向 dist 里的 CLI");
  assert.equal(
    bin["pi-dispatch-config"],
    "./dist/pi-dispatch-config.js",
    "config CLI 的 bin 要带前缀",
  );
  assert.equal(bin["config"], undefined, "通用名 config 不能占用");
  const configEntry = new URL(bin["pi-dispatch-config"]!.replace(/^\.\//, ""), root);
  assert.match(
    readFileSync(configEntry, "utf8").split("\n")[0] ?? "",
    /^#!\/usr\/bin\/env node$/,
    "config CLI 首行必须是 shebang",
  );
  const entry = new URL(bin["session-audit"]!.replace(/^\.\//, ""), root);
  const text = readFileSync(entry, "utf8");
  assert.match(text.split("\n")[0] ?? "", /^#!\/usr\/bin\/env node$/, "首行必须是 shebang");
  assert.equal(bin["pi-dispatch"], "./dist/pi-dispatch.js", "门面 CLI 的 bin 要叫 pi-dispatch");
  const facade = readFileSync(new URL("dist/pi-dispatch.js", root), "utf8");
  assert.match(
    facade.split("\n")[0] ?? "",
    /^#!\/usr\/bin\/env node$/,
    "门面 CLI 首行必须是 shebang",
  );
});

test("打包：/dispatch 提示词随包安装（files + pi.prompts）", () => {
  // 装完就能在 pi 里敲 /dispatch：模板文件不在包里或 manifest 没报，用户只能靠 README 手拼。
  assert.ok(
    pkgFiles.some((f) => f === "prompts/**/*.md" || f === "prompts"),
    "prompts 必须进 files，否则 npm pack 后模板不存在",
  );
  assert.deepEqual(pi.prompts, ["./prompts/*.md"]);
  const prompt = readFileSync(new URL("prompts/dispatch.md", root), "utf8");
  assert.match(prompt, /description: .*pi-dispatch/);
  assert.match(prompt, /dispatch_task/);
  assert.match(prompt, /deliverable/);
});
test("打包：/dispatch 提示词先看派发返回再等通知，判词靠一次 dispatch_list 取", () => {
  const prompt = readFileSync(new URL("prompts/dispatch.md", root), "utf8");
  assert.match(prompt, /记下.*taskId/, "没有 taskId 就找不到通知对应哪条记录");
  assert.match(prompt, /rejected/, "被拒绝的任务不会发终态通知，得当场说");
  assert.match(prompt, /不要等通知/, "等一个永远不来的通知会让父会话挂住");
  assert.match(prompt, /直接带着任务结果/, "一次性宿主同步返回结果，不该再等通知");
  assert.match(prompt, /调一次 `dispatch_list`/, "通知只带状态，判词要从记录里取");
  assert.match(prompt, /不要轮询 `dispatch_list`/, "终态后查一次就够");
  assert.match(prompt, /不要凭通知里的 `status` 猜判词/, "succeeded 分不出 verified 与 unclaimed");
  assert.match(prompt, /先给用户答案本身/, "只报判词不报答案，读只问题等于没派");
  assert.match(prompt, /dispatch_read\(\{ taskId \}\)/, "答案正文在产出里，要读出来给用户");
  assert.match(prompt, /不包含答案正文/, "dispatch_list 只有元数据，别当成子代理的回答");
  assert.match(prompt, /deliveryPartial/, "partial 要把缺口点名");
  assert.match(prompt, /不要编/, "记录没点名就说没点名");
  assert.match(prompt, /acceptance\.passed/, "父方验收结果要单独报");
  assert.match(prompt, /`status` 是 `succeeded`/, "子代理成功但验收失败也要直说");
  assert.match(prompt, /返回里的 `acceptance` 验收结果/, "一次性宿主同步返回也要报验收");
});
test("打包：/dispatch 提示词不替只读调查自动加父方 verify", () => {
  const prompt = readFileSync(new URL("prompts/dispatch.md", root), "utf8");
  assert.match(prompt, /父方在子代理结束后单独用 shell 跑的/, "要说清 verify 不在只读隔离里");
  assert.match(prompt, /只读调查不要/, "只读调查默认不自动推断可执行检查");
  assert.match(
    prompt,
    /除非用户明确授权父方跑这些命令，否则只传文字 `criterion`，不传 `verify`/,
    "只读任务的检查必须用户明确授权才让父方跑",
  );
});
test("打包：README 安装段不拿早于 /dispatch 的旧标签当钉版本示例", () => {
  for (const file of ["README.md", "README.zh-CN.md"]) {
    const text = readFileSync(new URL(file, root), "utf8");
    assert.equal(text.includes("v0.10.0"), false, `${file} 还留着 v0.10.0 旧标签示例`);
    assert.equal(text.includes("@0.10.0"), false, `${file} 还留着 @0.10.0 旧标签示例`);
    assert.match(text, /@v0\.13\.0|@0\.13\.0/, `${file} 钉版本示例指向包含 /dispatch 的版本`);
  }
});
test("打包：README 给出检出运行 demo 的本地命令", () => {
  for (const file of ["README.md", "README.zh-CN.md"]) {
    const text = readFileSync(new URL(file, root), "utf8");
    assert.match(
      text,
      /```bash\nnode dist\/pi-dispatch\.js demo\n```/,
      `${file} 给出检出代码时的本地 demo 命令`,
    );
    assert.match(text, /npx @goodali\/pi-dispatch demo/, `${file} 也给出已发布包的 demo 命令`);
  }
});

test("打包：审计库面有子路径导出", () => {
  const exports = (pkg.exports ?? {}) as Record<string, string>;
  assert.equal(exports["./audit"], "./dist/audit.js");
  assert.ok(
    readFileSync(new URL("dist/audit.js", root), "utf8").includes("audit"),
    "产物存在且非空",
  );
});

test("打包：mutate:audit 白名单配置并入窄变异 audit 套件且含 opencode 测试文件", async () => {
  // 审计测试白名单漏文件的后果是静默的：新覆盖对 mutator 不可见。
  // 改检查窄变异内核导出的 audit 预设本身（不再绑死某个 npm script 键名字符串）。
  const { AUDIT_PRESET_TEST_FILES } = await import("../scripts/mutate-scoped.ts");
  assert.equal(AUDIT_PRESET_TEST_FILES.length, 6);
  assert.ok(AUDIT_PRESET_TEST_FILES.includes("test/session-audit-opencode.test.ts"));
});

test("打包：MCP stdio 入口 dist/mcp.js 存在且带 shebang、SDK 已打包进单文件", () => {
  const text = readFileSync(new URL("dist/mcp.js", root), "utf8");
  assert.match(text.split("\n")[0] ?? "", /^#!\/usr\/bin\/env node$/, "mcp.js 首行必须是 shebang");
  assert.ok(text.includes("audit_session"), "mcp.js 含 audit_session 工具名");
  assert.ok(
    !text.includes('from "@modelcontextprotocol/sdk'),
    "MCP SDK 必须内联打包，git 装（--omit=dev）不依赖 devDeps",
  );
});

test("打包：dist/pi-dispatch.js 的 init 分流不触发内联 init.ts 自启动守卫", () => {
  const facadeInit = spawnSync(
    process.execPath,
    [new URL("dist/pi-dispatch.js", root).pathname, "init", "--help"],
    { encoding: "utf8" },
  );
  assert.equal(facadeInit.status, 0, facadeInit.stderr);
  assert.match(facadeInit.stdout, /^用法：pi-dispatch init/);
  assert.equal(facadeInit.stdout.match(/用法：/g)?.length, 1);

  const facadeHelp = spawnSync(
    process.execPath,
    [new URL("dist/pi-dispatch.js", root).pathname, "--help"],
    { encoding: "utf8" },
  );
  assert.equal(facadeHelp.status, 0, facadeHelp.stderr);
  assert.doesNotMatch(
    facadeHelp.stdout,
    /用法：pi-dispatch init/,
    "门面 --help 不应打印 init 帮助",
  );
  assert.match(facadeHelp.stdout, /mcp/);
});
