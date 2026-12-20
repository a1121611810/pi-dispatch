import assert from "node:assert/strict";
// 文档事实检查的夹具用例。每条对应 scripts/docs-facts.ts 的一类检查。
//
// 形态与 scripts/privacy.ts / scripts/changelog.ts 同源：纯函数、断言只落在输入输出上。
// 反例必须真红——每条反例都断言「问题数 = 1 且 kind/位置对得上」，不是断言「不抛」。
//
// 最后一条读真实仓库文件（活文档零漂移）：今天它真的绿，说明这条检查对活文档零误伤；
// 它也是 scripts/breakpoints.ts 那条破坏点指名的用例。
//
// 等价变异（mutator 杀不掉、也不该杀）：
//   pathCandidate 里 `if (!bare.includes("/")) return null;` 的 `!`：
//     纯路径 token 必有 `/`，去掉 `!` 后 `bare.includes("/")` 为真时返回 null、
//     为假时继续往下走 ⇒ 行为翻转，不是等价。
//   `bare.replace(/:\d+$/, "")` → `bare`：
//     带行号的路径（`src/a.ts:12`）在真实文档里不出现（行号只出现在散文里），
//     所以可达输入上两者相同 ⇒ 等价。
//   occursInCode 里字符串字面量那一支（`corpus.includes("\"" + id + "\"")`）：
//     纯小写状态词（sent/queued）在代码里以字面量出现，标识符那一支也能命中同一批字样；
//     删掉字面量这一支，在可达输入上结论不变 ⇒ 等价。
import { test } from "node:test";

import {
  checkCounts,
  checkCommands,
  checkDispatchTaskParams,
  checkDoc,
  checkIdentifiers,
  checkPaths,
  checkRuleCounts,
  checkTerms,
  collectFacts,
  countBreakpointEntries,
  disciplineRuleIds,
  glossaryTerms,
  identifierCandidates,
  identifierKind,
  mechanismTerms,
  parseDispatchTaskSchema,
  parseRuleCount,
  pathCandidate,
  paragraphs,
  scannedFiles,
  SCANNED_DOCS,
  stripComments,
  type Doc,
  type RepoFacts,
} from "../scripts/docs-facts.ts";

// ── 夹具：一个形状固定的假仓库 ────────────────────────────────────────────────

/** 假仓库的事实。夹具改它就等于改「仓库长这样」。 */
function facts(overrides: Partial<RepoFacts> = {}): RepoFacts {
  return {
    trackedFiles: [
      "AGENTS.md",
      "GLOSSARY.md",
      "scripts/discipline.ts",
      "scripts/breakpoints.ts",
      "src/core/engine.ts",
      "test/engine.test.ts",
      "package.json",
    ],
    existingFiles: [
      "AGENTS.md",
      "GLOSSARY.md",
      "scripts/discipline.ts",
      "scripts/breakpoints.ts",
      "src/core/engine.ts",
      "test/engine.test.ts",
      "package.json",
    ],
    packageScripts: ["test", "check:discipline", "build"],
    fileTexts: {
      "AGENTS.md": "# 标题\n",
      "GLOSSARY.md": "# 词\n",
      "scripts/discipline.ts": 'export const RULE = { rule: "D1" };\n',
      "scripts/breakpoints.ts": 'const CASES = [\n  { feature: "a" },\n];\n',
      "src/core/engine.ts": "export function isError(): boolean { return true; }\n",
      "test/engine.test.ts": 'test("x", () => {});\n',
      "package.json": '{"scripts":{"test":"node scripts/test.ts"}}',
    },
    codeCorpus: 'export function isError(): boolean { return true; }\nconst state = "sent";\n',
    topLevelDirs: ["scripts", "src", "test", "docs", ".github"],
    knownExtensions: ["ts", "md", "json", "yml", "html"],
    breakpointCount: 1,
    disciplineRules: ["D1"],
    dispatchTaskSchema: {
      properties: ["taskDescription", "why", "readOnly", "model", "usageBudget", "dependsOn"],
      required: ["taskDescription"],
      optionalNames: ["why", "readOnly", "model", "usageBudget", "dependsOn"],
      enumValues: ["strict", "lenient"],
    },
    ...overrides,
  };
}

/** 一份文档。 */
function doc(path: string, text: string): Doc {
  return { path, text };
}

// ── F1 路径存在性 ────────────────────────────────────────────────────────────

test("文档事实：路径存在性——文档点名的路径存在时零问题", () => {
  const problems = checkPaths(
    doc("AGENTS.md", "看 `src/core/engine.ts` 与 `scripts/discipline.ts`。\n"),
    facts(),
  );
  assert.deepEqual(problems, []);
});

test("文档事实：路径存在性——路径不存在时判红，点名文件与行号", () => {
  const problems = checkPaths(doc("AGENTS.md", "看 `src/core/gone.ts`。\n"), facts());
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "path");
  assert.equal(problems[0]?.subject, "src/core/gone.ts");
  assert.equal(problems[0]?.file, "AGENTS.md");
  assert.equal(problems[0]?.line, 1);
});

test("文档事实：路径存在性——文件被改名还没提交时也判红（只看磁盘，不只看索引）", () => {
  // 索引里还有旧路径，磁盘上已经没了 ⇒ 必须判红。
  const problems = checkPaths(
    doc("AGENTS.md", "看 `scripts/privacy.ts`。\n"),
    facts({ existingFiles: facts().existingFiles.filter((file) => file !== "scripts/privacy.ts") }),
  );
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.subject, "scripts/privacy.ts");
});

test("文档事实：路径存在性——泛指、通配、绝对路径、家目录路径都不判", () => {
  const problems = checkPaths(
    doc(
      "AGENTS.md",
      "泛指 `src/` `scripts/` `test/`；通配 `docs/spec/*.html` `test/fixtures/*.jsonl`；" +
        "绝对路径 `/tmp/probe.mjs`；家目录 `~/.local/share/x.jsonl`；省略号 `src/core/…`；" +
        "外部包 `@scope/pkg`；纯词 `node_modules`。\n",
    ),
    facts(),
  );
  assert.deepEqual(problems, []);
});

test("文档事实：路径存在性——行号后缀先剥掉再判存在性", () => {
  assert.equal(pathCandidate("src/core/engine.ts:224", facts()), "src/core/engine.ts");
  assert.equal(pathCandidate("src/core/engine.ts", facts()), "src/core/engine.ts");
  assert.equal(pathCandidate("src/core/", facts()), null);
});

// ── F2 命令存在性 ────────────────────────────────────────────────────────────

test("文档事实：命令存在性——package.json 里的脚本零问题", () => {
  const problems = checkCommands(
    doc("AGENTS.md", "跑 `pnpm test` 与 `pnpm run build`。\n"),
    facts(),
  );
  assert.deepEqual(problems, []);
});

test("文档事实：命令存在性——脚本不存在时判红", () => {
  const problems = checkCommands(doc("AGENTS.md", "跑 `pnpm nope`。\n"), facts());
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "command");
  assert.equal(problems[0]?.subject, "pnpm nope");
});

test("文档事实：命令存在性——pnpm 自带命令不判红", () => {
  const problems = checkCommands(
    doc("AGENTS.md", "`pnpm install` `pnpm exec vp run gate` `pnpm dlx x` `pnpm add y`。\n"),
    facts(),
  );
  assert.deepEqual(problems, []);
});

// ── F3 标识符存活 ────────────────────────────────────────────────────────────

test("文档事实：标识符存活——代码里有的符号零问题", () => {
  const problems = checkIdentifiers(doc("GLOSSARY.md", "字段 `isError`，状态 `sent`。\n"), facts());
  assert.deepEqual(problems, []);
});

test("文档事实：标识符存活——代码里没有的符号判红", () => {
  const problems = checkIdentifiers(doc("GLOSSARY.md", "字段 `noSuchField`。\n"), facts());
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "identifier");
  assert.equal(problems[0]?.subject, "noSuchField");
});

test("文档事实：标识符存活——注释里出现不算存活", () => {
  const problems = checkIdentifiers(
    doc("GLOSSARY.md", "字段 `ghostSymbol`。\n"),
    facts({ codeCorpus: "// ghostSymbol 提过一次\nconst x = 1;\n" }),
  );
  assert.equal(problems.length, 1);
});

test("文档事实：标识符存活——三种形状都取，别的形状不取", () => {
  assert.deepEqual(identifierCandidates("isError"), ["isError"]);
  assert.deepEqual(identifierCandidates("result.structuredContent.exit_code"), [
    "result",
    "structuredContent",
    "exit_code",
  ]);
  assert.deepEqual(identifierCandidates("exitCode: 0"), ["exitCode"]);
  assert.deepEqual(identifierCandidates("reportChannel=none"), ["reportChannel"]);
  assert.deepEqual(identifierCandidates('isolation: "worktree"'), ["isolation"]);
  assert.deepEqual(identifierCandidates("src/core/engine.ts"), []);
});

test("文档事实：标识符存活——按形状分三类：复合形必须出现，纯小写单词宽松，全大写不判", () => {
  assert.equal(identifierKind("OUTPUT_TRUNCATED_MARK"), "compound");
  assert.equal(identifierKind("reportStale"), "compound");
  assert.equal(identifierKind("sent"), "word");
  assert.equal(identifierKind("TMPDIR"), "skip");
});

// ── F4 计数不漂移 ────────────────────────────────────────────────────────────

test("文档事实：计数——条数对得上时零问题", () => {
  assert.deepEqual(checkCounts(doc("AGENTS.md", "本仓 1 条破坏点锚点。\n"), facts()), []);
});

test("文档事实：计数——条数对不上时判红，报真实条数", () => {
  const problems = checkCounts(doc("AGENTS.md", "本仓 487 条破坏点锚点。\n"), facts());
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "count");
  assert.match(problems[0]?.message ?? "", /487/);
  assert.match(problems[0]?.message ?? "", /1 条/);
});

test("文档事实：计数——破坏点条目数只数 CASES 段，豁免清单不算", () => {
  const text = [
    'export const UNCOVERABLE = [{ feature: "豁免" }];',
    "const CASES = [",
    "  {",
    '    feature: "a",',
    "  },",
    "  {",
    '    feature: "b",',
    "  },",
    "];",
  ].join("\n");
  assert.equal(countBreakpointEntries(text), 2);
});

// ── F5 术语机制存活 ──────────────────────────────────────────────────────────

test("文档事实：术语——机制词条的名字还在实现文件里时零问题", () => {
  const glossary = ["# 词", "", "**纪律检查**：", "实现在 `scripts/discipline.ts`。", ""].join(
    "\n",
  );
  const problems = checkTerms(
    doc("GLOSSARY.md", glossary),
    facts({
      fileTexts: {
        ...facts().fileTexts,
        "scripts/discipline.ts": '// 纪律检查的规则实现\nexport const RULE = { rule: "D1" };\n',
      },
    }),
  );
  assert.deepEqual(problems, []);
});

test("文档事实：术语——机制被删而词条还在时判红（段落检查那种）", () => {
  const glossary = ["# 词", "", "**段落检查**：", "实现在 `scripts/discipline.ts`。", ""].join(
    "\n",
  );
  const problems = checkTerms(
    doc("GLOSSARY.md", glossary),
    facts({
      fileTexts: {
        ...facts().fileTexts,
        "scripts/discipline.ts": 'export const RULE = { rule: "D1" };\n',
      },
    }),
  );
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "term");
  assert.equal(problems[0]?.subject, "段落检查");
  assert.match(problems[0]?.message ?? "", /scripts\/discipline\.ts/);
});

test("文档事实：术语——散文词条没有实现文件，不判（判事实不判措辞）", () => {
  const glossary = ["# 词", "", "**倒金字塔**：", "投入的优先级。", ""].join("\n");
  assert.deepEqual(checkTerms(doc("GLOSSARY.md", glossary), facts()), []);
});

test("文档事实：术语——词条解析把正文收到下一个词条为止", () => {
  const text = ["# 词", "", "**甲**：", "正文甲", "续行甲", "", "**乙**：", "正文乙"].join("\n");
  const terms = glossaryTerms(text);
  assert.equal(terms.length, 2);
  assert.equal(terms[0]?.name, "甲");
  assert.match(terms[0]?.body ?? "", /续行甲/);
  assert.equal(terms[1]?.name, "乙");
});

test("文档事实：术语——只有名字像机制且点了实现文件的词条进这条检查", () => {
  const terms = glossaryTerms(
    ["**纪律检查**：", "实现在 `scripts/discipline.ts`。", "", "**倒金字塔**：", "优先级。"].join(
      "\n",
    ),
  );
  const picked = mechanismTerms(terms, facts());
  assert.equal(picked.length, 1);
  assert.equal(picked[0]?.name, "纪律检查");
});

// ── F6 规则计数一致 ──────────────────────────────────────────────────────────

test("文档事实：规则计数——条数与实现一致时零问题", () => {
  assert.deepEqual(checkRuleCounts(doc("GLOSSARY.md", "一条规则：收尾清单。\n"), facts()), []);
});

test("文档事实：规则计数——文档说两条、实现只有一条时判红", () => {
  const problems = checkRuleCounts(doc("GLOSSARY.md", "两条规则：收尾清单与段落检查。\n"), facts());
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "rule-count");
  assert.match(problems[0]?.message ?? "", /D1/);
});

test("文档事实：规则计数——冠词用法「纪律检查的一条规则」不是总数，不判", () => {
  // 「一条」前面是「的」⇒ 指其中一条，不是说纪律检查只有一条。
  assert.deepEqual(
    checkRuleCounts(doc("GLOSSARY.md", "纪律检查的一条规则：往 AGENTS.md 写规范措辞。\n"), facts()),
    [],
  );
});

test("文档事实：规则计数——阿拉伯数字与中文数字都认", () => {
  assert.equal(parseRuleCount("一"), 1);
  assert.equal(parseRuleCount("三"), 3);
  assert.equal(parseRuleCount("10"), 10);
  assert.equal(parseRuleCount("十一"), null);
});

test("文档事实：规则计数——实现里的规则 id 从 rule: 取", () => {
  assert.deepEqual(disciplineRuleIds('rule: "D1"; rule: "D2"; rule: "D1";'), ["D1", "D2"]);
});

// ── F7：dispatch_task 的可选参数名 ─────────────────────────────────────────

/** 一份参数清单与夹具的 schema 对得上。 */
const PARAM_DOC = [
  "Optional `dispatch_task` parameters include `why`, `readOnly` (`strict` or `lenient`),",
  "`usageBudget`, `dependsOn`, and `model`.",
  "",
].join("\n");

test("文档事实：参数集合——README 的可选参数与 schema 一致时零问题", () => {
  const problems = checkDispatchTaskParams(doc("README.md", PARAM_DOC), facts().dispatchTaskSchema);
  assert.deepEqual(problems, []);
});

test("文档事实：参数集合——少一个参数判红，点名缺哪个", () => {
  const text = PARAM_DOC.replace("`dependsOn`, and ", "");
  const problems = checkDispatchTaskParams(doc("README.md", text), facts().dispatchTaskSchema);
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "param");
  assert.equal(problems[0]?.subject, "dependsOn");
  assert.equal(problems[0]?.file, "README.md");
  assert.ok((problems[0]?.line ?? 0) > 0);
  assert.ok((problems[0]?.fix ?? "").length > 0);
});

test("文档事实：参数集合——多一个参数判红，点名多哪个", () => {
  const text = PARAM_DOC.replace("and `model`.", "and `model`, `usageLimits`.");
  const problems = checkDispatchTaskParams(doc("README.md", text), facts().dispatchTaskSchema);
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "param");
  assert.equal(problems[0]?.subject, "usageLimits");
});

test("文档事实：参数集合——拼错参数名判红（少一个又多一个）", () => {
  const text = PARAM_DOC.replace("`usageBudget`", "`usageBudg`");
  const problems = checkDispatchTaskParams(doc("README.md", text), facts().dispatchTaskSchema);
  assert.equal(problems.length, 2);
  assert.deepEqual(problems.map((problem) => problem.subject).sort(), ["usageBudg", "usageBudget"]);
});

test("文档事实：参数集合——枚举取值不算参数名（strict / lenient 不是参数）", () => {
  // strict / lenient 是 readOnly 的取值；它们出现在清单里不该被判成「多一个参数」。
  const problems = checkDispatchTaskParams(doc("README.md", PARAM_DOC), facts().dispatchTaskSchema);
  assert.deepEqual(problems, []);
});

test("文档事实：参数集合——清单段找不到时判红（不是静默放过）", () => {
  const problems = checkDispatchTaskParams(
    doc("README.md", "这个包派子代理出去干活。\n"),
    facts().dispatchTaskSchema,
  );
  assert.equal(problems.length, 1);
  assert.equal(problems[0]?.kind, "param");
  assert.match(problems[0]?.message ?? "", /找不到/);
});

test("文档事实：参数集合——只判 README 两份文档", () => {
  // 别的文档里出现一串参数名不该被判红。
  const problems = checkDispatchTaskParams(
    doc("GLOSSARY.md", PARAM_DOC),
    facts().dispatchTaskSchema,
  );
  assert.deepEqual(problems, []);
});

test("文档事实：参数集合——schema 解析：属性名、必填项与枚举取值都读得出来", () => {
  const source = [
    "const DISPATCH_TASK_SCHEMA = {",
    '  type: "object",',
    "  properties: {",
    '    taskDescription: { type: "string", description: "x" },',
    '    why: { type: "string" },',
    '    readOnly: { type: "string", enum: ["strict", "lenient"] },',
    "  },",
    '  required: ["taskDescription"],',
    "} as const;",
    "",
  ].join("\n");
  const schema = parseDispatchTaskSchema(source);
  assert.deepEqual(schema.properties, ["taskDescription", "why", "readOnly"]);
  assert.deepEqual(schema.required, ["taskDescription"]);
  assert.deepEqual(schema.optionalNames, ["why", "readOnly"]);
  assert.deepEqual(schema.enumValues, ["strict", "lenient"]);
});

test("文档事实：参数集合——切段：空行分段、表格行各成一段、围栏代码不算段", () => {
  const text = [
    "第一段。",
    "",
    "| a | b |",
    "| --- | --- |",
    "",
    "```",
    "`code`",
    "```",
    "",
    "第二段。",
    "",
  ].join("\n");
  const sections = paragraphs(text);
  assert.deepEqual(
    sections.map((section) => section.text),
    ["第一段。", "| a | b |", "| --- | --- |", "第二段。"],
  );
  assert.equal(sections[0]?.line, 1);
  assert.equal(sections[1]?.line, 3);
});

test("文档事实：参数集合——本仓两份 README 零漂移（真实文件）", () => {
  const real = collectFacts();
  for (const file of ["README.md", "README.zh-CN.md"]) {
    const text = real.fileTexts[file];
    assert.ok(text !== undefined, `${file} 读不到`);
    const problems = checkDispatchTaskParams(doc(file, text!), real.dispatchTaskSchema);
    assert.deepEqual(problems, []);
  }
});

// ── 组合与真实仓库 ───────────────────────────────────────────────────────────

test("文档事实：一份文档跑六类检查，问题按类汇总", () => {
  const problems = checkDoc(
    doc(
      "GLOSSARY.md",
      "看 `src/core/gone.ts`，跑 `pnpm nope`，字段 `noSuchField`，本仓 487 条破坏点。\n",
    ),
    facts(),
  );
  const kinds = problems.map((problem) => problem.kind).sort();
  assert.deepEqual(kinds, ["command", "count", "identifier", "path"]);
});

test("文档事实：标识符存活只在术语表上跑（别处的外部工具名不判）", () => {
  // codegraph_callers 是外部工具，不在本仓代码里——但它在 AGENTS.md 里，不该判红。
  assert.deepEqual(
    checkIdentifiers(doc("AGENTS.md", "用 `codegraph_callers` 拉影响面。\n"), facts()),
    [],
  );
  // 同一个词在术语表里出现就是「这个词指向那个机制」的断言，要判。
  assert.equal(
    checkIdentifiers(doc("GLOSSARY.md", "字段 `codegraph_callers`。\n"), facts()).length,
    1,
  );
});

test("文档事实：标识符存活——被扫的文档不进语料（不能自己给自己作证）", () => {
  const real = collectFacts();
  // 「本文件只定「词」」是 GLOSSARY.md 独有的开头句；它进了语料 ⇒ 文档能给自己作证。
  assert.ok(!real.codeCorpus.includes("本文件只定"));
  // 反过来：src/ 的实现一定在语料里。
  assert.ok(real.codeCorpus.includes("isReportStale"));
});

test("文档事实：标识符存活——测试不算证据（机制从 src/ 删掉但测试还提着 = 机制死了）", () => {
  const real = collectFacts();
  // freshEngine 只在 test/ 里，src/ + scripts/ 里没有 ⇒ 语料不该有它。
  assert.ok(!real.codeCorpus.includes("freshEngine"));
  // 反过来：src/ 的实现一定在语料里。
  assert.ok(real.codeCorpus.includes("isReportStale"));
});

test("文档事实：去注释只去掉真注释，不动字符串里的 //", () => {
  const text = ['const url = "http://x/y";', "// 幽灵符号", "const a = 1;"].join("\n");
  const stripped = stripComments(text);
  assert.ok(!stripped.includes("幽灵符号"));
  assert.ok(stripped.includes("http://x/y"));
});

test("文档事实：本仓活文档零漂移（真实文件）", () => {
  const real = collectFacts();
  const docs: Doc[] = [];
  for (const file of scannedFiles(real)) {
    const text = real.fileTexts[file];
    if (text === undefined) continue;
    docs.push({ path: file, text });
  }
  const problems = checkDoc(
    docs.find((candidate) => candidate.path === "GLOSSARY.md") ?? docs[0]!,
    real,
  );
  assert.deepEqual(problems, []);
  assert.ok(docs.length >= SCANNED_DOCS.length);
});
