import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// 更新说明本地化的假绿测试。每条对应 scripts/breakpoints.ts 的一条破坏点。
//
// F8/F9/F10 读仓库根的两份真实文件——今天 CHANGELOG.zh-CN.md 不存在，必红；
// 夹具只作负控（证明检查器真的会红，而不是对真文件恒真）。
//
// 等价变异（mutator 杀不掉，也不该杀）：
//   resolveLang 里 `raw.startsWith("zh") ? "zh" : "en"` 的 trinary → if-else：
//     可达输入上两分支返回值相同，纯写法差异 ⇒ 等价。
//   `if (!raw || ...)` 的 `!raw ||` —— 空串在后面的正则上不匹配，继续走也会被
//     `startsWith("zh")` 判成 en，而非跳过；但空串继续会挡住后面的 LANG，所以不等价，
//     由 F2 的 POSIX 跳过用例杀。
//   parseZhSections / splitSections 的 `body.join("\n").trim()` → 不 trim：
//     真实文件的正文首尾是空行，transformer 拼回时会多出空行，F3 的整段 deepEqual 会红 ⇒ 可杀。
//   `??` → `||`（src/changelog.ts 的两处 env 读、scripts/changelog.ts 的两处 Map.get）：
//     取到的值只可能是 string | undefined，唯一 falsy 的字符串是空串，而兜底也是空串，
//     所以 `??` 与 `||` 在可达输入上返回值恒等 ⇒ 等价。
//   scripts/changelog.ts 里 `match[1] ?? match[0]` → `match[1]` / `match[1] || match[0]`：
//     MAINTAINER_PATTERNS 每条都带一个捕获组（名词那个括号就是），match[1] 恒有值且非空，
//     所以 `??` 的右支永远轮不到 ⇒ 等价。
import { test } from "node:test";

import {
  checkPackageVersion,
  checkTokenParity,
  checkVersionCoverage,
  findBadHeadings,
  findInternalPathHits,
  findInternalPaths,
  findMaintainerTerms,
  splitSections,
} from "../scripts/changelog.ts";
import {
  changelogTransformer,
  localizeChangelogMarkdown,
  makeZhReader,
  OWN_PACKAGE_NAME,
  parseZhSections,
  resolveLang,
} from "../src/changelog.ts";

const root = new URL("../", import.meta.url);
const enText = readFileSync(new URL("CHANGELOG.md", root), "utf8");
const zhText = readFileSync(new URL("CHANGELOG.zh-CN.md", root), "utf8");
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
  name: string;
  version: string;
};

// ── F1 / F2 语言判定 ──────────────────────────────────────────────────────────

test("更新说明：PI_DISPATCH_LANG 前缀归一（zh_CN/ZH/en-US 都认）", () => {
  const env = { LC_ALL: "C.UTF-8", LANG: "C.UTF-8" };
  assert.deepEqual(
    ["zh", "ZH", "zh_CN", "zh-CN", "zh-Hans"].map((v) =>
      resolveLang({ ...env, PI_DISPATCH_LANG: v }, "en-US"),
    ),
    ["zh", "zh", "zh", "zh", "zh"],
  );
  assert.deepEqual(
    ["en", "EN", "en_US", "en-US"].map((v) =>
      resolveLang({ ...env, PI_DISPATCH_LANG: v }, "zh-CN"),
    ),
    ["en", "en", "en", "en"],
  );
  // 空串和其它值当没设，落回探测
  assert.deepEqual(resolveLang({ ...env, PI_DISPATCH_LANG: "  " }, "zh-CN"), "zh");
  assert.deepEqual(resolveLang({ ...env, PI_DISPATCH_LANG: "fr" }, "zh-CN"), "zh");
});

test("更新说明：语言按 env 顺序取第一个命名 locale，POSIX 值跳过，Intl 可注入", () => {
  assert.deepEqual(
    resolveLang({ LC_ALL: "C", LC_MESSAGES: "POSIX", LANG: "zh_CN.UTF-8" }, "en-US"),
    "zh",
  );
  assert.deepEqual(resolveLang({ LC_ALL: "C.UTF-8", LANG: "en_US.UTF-8" }, "zh-CN"), "en");
  assert.deepEqual(resolveLang({ LC_ALL: "C.UTF-8", LANG: "C.UTF-8" }, "zh-CN"), "zh");
  assert.deepEqual(resolveLang({}, "en-US"), "en");
  assert.deepEqual(resolveLang({}, undefined), "en");
});

test("更新说明：Intl 探测抛异常时回退英文且不往外抛", () => {
  const real = Intl.DateTimeFormat;
  Intl.DateTimeFormat = class {
    constructor() {
      throw new RangeError("probe");
    }
  } as never;
  let result: unknown;
  let error: unknown;
  try {
    result = resolveLang({}, undefined);
  } catch (error_) {
    error = error_;
  } finally {
    Intl.DateTimeFormat = real;
  }
  assert.equal(error, undefined, "Intl 探测失败不该把异常抛给调用方");
  assert.equal(result, "en");
});

// ── F3 / F4 / F5 / F6 面板替换 ────────────────────────────────────────────────

const PANEL = [
  "## @goodali/pi-dispatch [0.7.0] - 2026-12-02",
  "",
  "English body for 0.7.0.",
  "",
  "## @goodali/pi-dispatch [0.8.0] - 2026-12-10",
  "",
  "English body for 0.8.0.",
  "",
  "## @other/pkg [0.7.0] - 2026-12-02",
  "",
  "Another extension's body.",
].join("\n");
const ZH_MAP = new Map([
  ["0.7.0", "中文正文 0.7.0。"],
  ["0.8.0", "中文正文 0.8.0。"],
]);

test("更新说明：面板只换本扩展的段，标题保留 pi 原文，两个版本同屏", () => {
  const out = localizeChangelogMarkdown(PANEL, ZH_MAP, "@goodali/pi-dispatch");
  assert.deepEqual(out.split("\n"), [
    "## @goodali/pi-dispatch [0.7.0] - 2026-12-02",
    "",
    "中文正文 0.7.0。",
    "",
    "## @goodali/pi-dispatch [0.8.0] - 2026-12-10",
    "",
    "中文正文 0.8.0。",
    "",
    "## @other/pkg [0.7.0] - 2026-12-02",
    "",
    "Another extension's body.",
  ]);
});

test("更新说明：前缀相同的别的扩展段原样保留", () => {
  // 两个段都以我们的包名开头，但不是我们：一个带后缀 fork，一个把版本号塞进包名。
  // zhMap 必须放得下 2.0.0，否则「标题第一个版本号查不到 ⇒ 留英文」会假绿。
  const panel = [
    "## @goodali/pi-dispatch [0.7.0] - 2026-12-02",
    "",
    "English body for 0.7.0.",
    "",
    "## @goodali/pi-dispatch-fork [0.7.0] - 2026-12-02",
    "",
    "Fork's own body.",
    "",
    "## @goodali/pi-dispatch-2.0.0 [0.7.0] - 2026-12-02",
    "",
    "Other extension's body.",
  ].join("\n");
  const zh = new Map([
    ["0.7.0", "中文正文 0.7.0。"],
    ["2.0.0", "中文正文 2.0.0。"],
  ]);
  const out = localizeChangelogMarkdown(panel, zh, "@goodali/pi-dispatch");
  assert.deepEqual(out.split("\n"), [
    "## @goodali/pi-dispatch [0.7.0] - 2026-12-02",
    "",
    "中文正文 0.7.0。",
    "",
    "## @goodali/pi-dispatch-fork [0.7.0] - 2026-12-02",
    "",
    "Fork's own body.",
    "",
    "## @goodali/pi-dispatch-2.0.0 [0.7.0] - 2026-12-02",
    "",
    "Other extension's body.",
  ]);
});

test("更新说明：中文缺该版本时留英文且不抛", () => {
  const partial = new Map([["0.7.0", "中文正文 0.7.0。"]]);
  const out = localizeChangelogMarkdown(PANEL, partial, "@goodali/pi-dispatch");
  assert.deepEqual(out.split("\n"), [
    "## @goodali/pi-dispatch [0.7.0] - 2026-12-02",
    "",
    "中文正文 0.7.0。",
    "",
    "## @goodali/pi-dispatch [0.8.0] - 2026-12-10",
    "",
    "English body for 0.8.0.",
    "",
    "## @other/pkg [0.7.0] - 2026-12-02",
    "",
    "Another extension's body.",
  ]);
  assert.doesNotThrow(() => localizeChangelogMarkdown(PANEL, new Map(), "@goodali/pi-dispatch"));
});

test("更新说明：中文文件读失败后下次要重试", () => {
  let calls = 0;
  const reader = makeZhReader(() => {
    calls++;
    if (calls === 1) throw new Error("read failed");
    return "## [0.7.0]\n\n中文正文 0.7.0。";
  });
  const first = reader();
  assert.equal(first.get("0.7.0"), undefined);
  assert.equal(calls, 1);
  const second = reader();
  assert.equal(second.get("0.7.0"), "中文正文 0.7.0。");
  assert.equal(calls, 2);
});

test("更新说明：中文文件读成功之后只读一次", () => {
  let calls = 0;
  const reader = makeZhReader(() => {
    calls++;
    return "## [0.7.0]\n\n中文正文 0.7.0。";
  });
  for (let i = 0; i < 4; i++) {
    assert.equal(reader().get("0.7.0"), "中文正文 0.7.0。");
  }
  assert.equal(calls, 1);
});

test("更新说明：非 changelog 面的消息原样返回", () => {
  // 钉住中文：否则语言判定先落英文，守卫是否被拆掉都原样返回（假绿）。
  const old = process.env.PI_DISPATCH_LANG;
  process.env.PI_DISPATCH_LANG = "zh";
  try {
    const markdown = "## @goodali/pi-dispatch [0.7.0] - 2026-12-02\n\nEnglish body.";
    assert.deepEqual(
      changelogTransformer(markdown, { messageType: "user" }).split("\n"),
      markdown.split("\n"),
    );
    assert.deepEqual(changelogTransformer(markdown, undefined).split("\n"), markdown.split("\n"));
    assert.deepEqual(
      changelogTransformer(markdown, { messageType: "assistant" }).split("\n"),
      markdown.split("\n"),
    );
    // 正控：changelog 面确实会换（证明守卫不是唯一拦路的东西）
    assert.notDeepEqual(
      changelogTransformer(markdown, { messageType: "changelog" }).split("\n"),
      markdown.split("\n"),
    );
  } finally {
    if (old === undefined) delete process.env.PI_DISPATCH_LANG;
    else process.env.PI_DISPATCH_LANG = old;
  }
});

test("更新说明：面板前缀常量与包名一致", () => {
  // 改名时源码里的常量没跟着改 ⇒ 本地化静默失效，别的用例全绿。
  assert.equal(OWN_PACKAGE_NAME, pkg.name);
});

test("更新说明：解析器认三种标题形态并取到版本号", () => {
  const text = [
    "## [1.2.0]",
    "",
    "first",
    "",
    "## 1.3.0 - 2026-01-01",
    "",
    "second",
    "",
    "## @goodali/pi-dispatch [1.4.0] - 2026-01-02",
    "",
    "third",
  ].join("\n");
  assert.deepEqual(
    [...parseZhSections(text)],
    [
      ["1.2.0", "first"],
      ["1.3.0", "second"],
      ["1.4.0", "third"],
    ],
  );
});

// ── F8 / C1② / F9a / F9b / F10 真文件检查 ────────────────────────────────────

const enSections = splitSections(enText);
const zhSectionsMap = splitSections(zhText);
const versions = [...enSections.keys()];

test("更新说明：EN 每个版本 ZH 都有同版本段且正文非空（真文件）", () => {
  const problems = checkVersionCoverage(enSections, zhSectionsMap);
  assert.deepEqual(
    problems.filter((p) => p.version === pkg.version),
    [],
  );
  assert.deepEqual(problems, []);
  // 负控：检查器不是对真文件恒真
  assert.deepEqual(checkVersionCoverage(new Map([["9.9.9", ""]]), new Map()), [
    { version: "9.9.9", problem: "missing-in-zh" },
    { version: "9.9.9", problem: "empty-in-en" },
  ]);
});

test("更新说明：两份 0.7.0 段正文都指向更早记录", () => {
  // 必须断言段正文：两份文件的前言里本来就有指针，断言整个文件会假绿。
  const enBody = enSections.get("0.7.0") ?? "";
  const zhBody = zhSectionsMap.get("0.7.0") ?? "";
  assert.ok(enBody.includes("CHANGELOG.zh-CN.md"), "EN 0.7.0 正文没有指向旧记录的指针");
  assert.ok(zhBody.includes("CHANGELOG.zh-CN.md"), "ZH 0.7.0 正文没有指向旧记录的指针");
});

test("更新说明：package.json 版本必须作为 EN 的版本标题出现（真文件）", () => {
  assert.deepEqual(checkPackageVersion(enText, pkg.version), true);
  assert.deepEqual(checkPackageVersion(enText, "9.9.9"), false);
  assert.deepEqual(checkPackageVersion("see 9.9.9 in text", "9.9.9"), false);
});

test("更新说明：同版本行内代码 token 集合双向相等（真文件）", () => {
  const problems = checkTokenParity(enSections, zhSectionsMap, versions);
  assert.deepEqual(problems, []);
  // 负控：丢一个和编一个都要红
  assert.deepEqual(
    checkTokenParity(new Map([["1.0.0", "use `--flag`"]]), new Map([["1.0.0", "用 `--other`"]]), [
      "1.0.0",
    ]),
    [
      { version: "1.0.0", problem: "missing-in-zh:--flag" },
      { version: "1.0.0", problem: "extra-in-zh:--other" },
    ],
  );
});

test("更新说明：两份文件的全部段都没有内部路径与行号（真文件）", () => {
  assert.deepEqual(findInternalPathHits(enSections, zhSectionsMap), []);
  // 负控：目录带边界、六种目录都要认、行号只认源码文档扩展名、链接目标豁免
  assert.deepEqual(findInternalPaths("见 src/core/engine.ts"), ["dir:src/"]);
  // 命中在正文第一个字符时也要抓到（re.lastIndex 从 0 起扫）
  assert.deepEqual(findInternalPaths("src/core/engine.ts"), ["dir:src/"]);
  assert.deepEqual(findInternalPaths("见 scripts/changelog.ts 和 workflows/release.md"), [
    "dir:scripts/",
    "dir:workflows/",
  ]);
  assert.deepEqual(findInternalPaths("见 changelog.ts:116"), ["line:changelog.ts:116"]);
  // 负控：链接目标必须真会命中 DIR_RE，豁免才有牙（docs/ 不在名单里，原来的写法是假绿）
  assert.deepEqual(findInternalPaths("[文档](./src/core/engine.ts)"), []);
});

test("更新说明：只有中文文件有的版本段也要扫", () => {
  // 范围收窄回「只扫 EN 的版本」时这条必红——夹具正是 EN 里没有的版本。
  const en = new Map([["0.7.0", "干净正文"]]);
  const zh = new Map([["9.9.9", "见 src/core/engine.ts"]]);
  assert.deepEqual(findInternalPathHits(en, zh), [
    { version: "9.9.9", side: "zh", hits: ["dir:src/"] },
  ]);
});

test("更新说明：只有英文文件有的版本段也要扫", () => {
  const en = new Map([["9.9.9", "见 scripts/changelog.ts"]]);
  const zh = new Map([["0.7.0", "干净正文"]]);
  assert.deepEqual(findInternalPathHits(en, zh), [
    { version: "9.9.9", side: "en", hits: ["dir:scripts/"] },
  ]);
});

test("更新说明：链接文字里的内部路径要抓到", () => {
  assert.deepEqual(findInternalPaths("见 [scripts/changelog.ts](./changelog.md)"), [
    "dir:scripts/",
  ]);
  assert.deepEqual(findInternalPaths("[文档](./src/core/engine.ts)"), []);
});

test("更新说明：URL 后紧跟 ASCII 逗号与分号时路径不能被吞掉", () => {
  // 把 `,` `;` 收进 URL 字符集会把紧跟的真路径一起吞掉。
  assert.deepEqual(findInternalPaths("见 https://example.com/doc,src/core/engine.ts"), [
    "dir:src/",
  ]);
  assert.deepEqual(findInternalPaths("见 https://example.com/doc;src/core/engine.ts"), [
    "dir:src/",
  ]);
});

test("更新说明：URL 后紧跟中文标点时路径不能被吞掉", () => {
  // 5ca4d4a 的 \S+ 会把「，src/core/engine.ts」整段当 URL 吞掉 ⇒ 漏报（回退）。
  assert.deepEqual(findInternalPaths("见 https://example.com/doc，src/core/engine.ts"), [
    "dir:src/",
  ]);
});

test("更新说明：自动链接里的逗号与分号不漏成内部路径", () => {
  // 尖括号给出明确的 URL 边界，里面整段都是 URL；裸 URL 仍按逗号/分号切断。
  assert.deepEqual(findInternalPaths("见 <https://example.com/a,src/core/engine.ts>"), []);
  assert.deepEqual(findInternalPaths("见 <https://example.com/a;src/core/engine.ts>"), []);
  assert.deepEqual(findInternalPaths("见 <https://example.com/scripts/foo.ts>"), []);
  assert.deepEqual(findInternalPaths("见 <https://example.com/a> src/core/engine.ts"), [
    "dir:src/",
  ]);
  assert.deepEqual(findInternalPaths("见 <https://example.com/a\nsrc/core/engine.ts> 结束"), [
    "dir:src/",
  ]);
  assert.deepEqual(findInternalPaths("见 https://example.com/doc,src/core/engine.ts"), [
    "dir:src/",
  ]);
  assert.deepEqual(findInternalPaths("见 https://example.com/doc;src/core/engine.ts"), [
    "dir:src/",
  ]);
  assert.deepEqual(findInternalPaths("见 https://example.com/doc，src/core/engine.ts"), [
    "dir:src/",
  ]);
});

test("更新说明：URL 里的路径与端口不算内部引用", () => {
  assert.deepEqual(findInternalPaths("见 https://example.com:8080/src/foo.ts"), []);
  assert.deepEqual(findInternalPaths("见 <https://example.com/scripts/foo.ts>"), []);
  assert.deepEqual(findInternalPaths("[ref]: https://example.com/test/foo.ts"), []);
  assert.deepEqual(findInternalPaths("见 https://github.com/user/repo/src/index.ts"), []);
});

test("更新说明：行号只认源码文档扩展名", () => {
  assert.deepEqual(findInternalPaths("见 changelog.ts:116"), ["line:changelog.ts:116"]);
  assert.deepEqual(findInternalPaths("见 changelog.ts:116 与 scripts/changelog.ts:9"), [
    "dir:scripts/",
    "line:changelog.ts:116",
    "line:changelog.ts:9",
  ]);
  assert.deepEqual(findInternalPaths("见 example.com:8080"), []);
  assert.deepEqual(findInternalPaths("127.0.0.1:3425"), []);
});

test("更新说明：维护者账目按形状和动词认，不误杀用户向句子", () => {
  assert.deepEqual(findMaintainerTerms(enText), []);
  assert.deepEqual(findMaintainerTerms(zhText), []);
  // 整词
  assert.deepEqual(findMaintainerTerms("这条有专门的回归用例盯着。"), ["回归用例"]);
  assert.deepEqual(findMaintainerTerms("现在各有断言与破坏点守。"), ["破坏点"]);
  assert.deepEqual(findMaintainerTerms("审计逻辑单独跑变异测试，改动漏测会更容易被发现。"), [
    "变异测试",
  ]);
  assert.deepEqual(findMaintainerTerms("补一条 CLI 用例钉住这段文案。"), ["钉住"]);
  // 计数形状
  assert.ok(
    findMaintainerTerms("这条改动配了 16 条回归测试，全部通过。").includes("16 条回归测试"),
  );
  assert.ok(
    findMaintainerTerms("这条改动配了 19 条回归测试，全部通过。").includes("19 条回归测试"),
  );
  assert.ok(findMaintainerTerms("这条改动有 16 条用例。").includes("16 条用例"));
  assert.ok(findMaintainerTerms("Added 3 test suites.").includes("3 test suites"));
  // 所有权动词，没有条数的账目句型
  assert.ok(findMaintainerTerms("补了回归测试，全部通过。").includes("回归测试"));
  assert.ok(
    findMaintainerTerms("Added regression tests for this fix.").includes("regression tests"),
  );
  // 负控：一条都不能误杀
  assert.deepEqual(
    findMaintainerTerms("审计报告现在会列出回归测试失败的命令，方便你定位问题。"),
    [],
  );
  assert.deepEqual(
    findMaintainerTerms("Added conditional breakpoint support for debugging dispatched tasks."),
    [],
  );
  assert.deepEqual(
    findMaintainerTerms("The JSON report now includes mutation test results for your own repo."),
    [],
  );
  assert.deepEqual(findMaintainerTerms("这次运行会跑 5 条，测试全部通过。"), []);
  assert.deepEqual(findMaintainerTerms("共 5 条，回归测试完成。"), []);
  assert.deepEqual(findMaintainerTerms("支持 3 个测试框架"), []);
  assert.deepEqual(findMaintainerTerms("用户自己写用例，隐私门禁，变异账，不断言某一条失败。"), []);
});

test("更新说明：非版本二级标题一律红（真文件）", () => {
  assert.deepEqual(findBadHeadings(enText), []);
  assert.deepEqual(findBadHeadings(zhText), []);
  assert.deepEqual(findBadHeadings("## [0.7.0]\n\ntext\n\n## Notes\n\nmore"), ["## Notes"]);
  assert.deepEqual(findBadHeadings("## [0.7.0]\n\n### fine"), []);
});
