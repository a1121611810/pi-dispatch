# AGENTS.md — pi-dispatch

pi 的扩展：派子代理（队列 / 座位池 / 生命周期），收四样：正文、报告、用量、收据。核心在 `src/core/`，pi 适配在 `src/index.ts`。

## 这份文件是什么

给使用者看的**参考**，不是铁律：只记环境查不到的东西（顺序、坑、约定），不替代码判定行为。
能被检查判定的事，判定权在代码与检查里（`scripts/`、`test/`、lint/fmt 配置）——在这里再抄一遍只会漂移。
本仓的纪律检查也只判行为变更，不管文档措辞。

## 倒金字塔

投入顺序恒为：**代码库 > 静态分析 > 验证 > 提示词 > 人审**（Poteto 的倒金字塔架构）。越往下越宽、越值得投人力；越往上越薄，只放沉不下去的东西。

本仓的层：代码库 = `src/` + 测试 + 破坏点；静态分析 = oxlint / oxfmt；验证 = `pnpm test` / `pnpm test:mode`；提示词层 = 本文件与 GLOSSARY；人审 = 你的眼睛。

每纠正一次智能体，先问「能不能变成确定性检查」（测试 / 破坏点 / lint / mutator），而不是往任何文档加一行。
沉得下去的往下沉；沉不下去的才留在本文件里——那时它是参考，不是铁律。

守代码库层的检查：纪律检查在 `scripts/discipline.ts`（src 有行为变更 ⇒ 长出测试 + 破坏点）。

## 收尾

一条功能点 = 一条测试 + 一条破坏点（词见 GLOSSARY）。收尾跑这三条：

```bash
pnpm exec vp run gate             # fmt:check + lint + 类型检查 + test + privacy + build:check
pnpm exec vp run gate:breakpoints # 破坏点：改源码 → 指名用例必须红 → 复原
pnpm check:discipline             # 纪律检查：src 行为变了要有测试与破坏点
```

纪律检查的那条规则（收尾清单）只在 `scripts/discipline.ts` 里实现一次，钩子与 CI 都调它。

推之前跑**全量**破坏点：`pnpm check:breakpoints` 不带过滤参数——过滤跑的子集不算验证（全量才会撞上的用例，子集漏得无声无息）。执法点是 `.vite-hooks/pre-push`：推送的提交碰到 `src/` `test/` `scripts/` `package.json` 就自动跑全量；`git push --no-verify` 能绕过，但 CI 会拦。

## 摸代码：先 codegraph，后读文件

结构问题（X 怎么工作 / X 怎么调到 Y / 摸一片区域）先 `codegraph_explore`，返回的源码视为已读，别再开文件复核。改符号前用 `codegraph_callers` / `codegraph_impact` 拉影响面——正好喂「改动收尾」的 scope 清单。索引不覆盖 `docs/spec/*.html`：规格对质照旧读文件。MCP 掉线时 `codegraph` CLI 等价；查不到先等几秒再怀疑（新文件约 4s 进图）。

## 本机的坑

`pnpm test` 的 worktree 腿吃 `TMPDIR`。宿主把 `TMPDIR` 指到别处时（Alma 的 Bash 就把它设成 `~/.config/alma/scratch`），「worktree：分支建在受理时钉死的 baseCommit 上」会假红，报 `fatal: not a git repository` 或 `Unable to read current working directory`。**与代码无关**——stash 掉全部改动后照样失败。

跑门禁前先钉死：

```bash
TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm test
```

`pnpm check:breakpoints` 和 `pnpm mutate` 同理会跑测试，也带同一个前缀。

- 静态分析不走 `vp check`：它带自己那份 tsrs，和仓里钉的 tsrs 是两个类型检查事实源。lint/fmt 配置在 `.oxlintrc.json` / `.oxfmtrc.json`，格式化器与类型检查器都用仓里钉的版本。
- 提交钩子由 vite-plus 托管：clone 后跑一次 `pnpm exec vp config`。项目自有部分是 `.vite-hooks/pre-commit`。
- 改 oxfmt/oxlint 配置或升级 oxfmt 后，顺序恒是：`pnpm fmt` → 重取破坏点锚点 → `pnpm check:breakpoints` 全 killed。

## 何时跑真机

`pnpm test:mode` 花真模型钱，只在改了这三处后手动跑：拼命令（`buildPiArgv`）、事件流解析（`parseChildStream`）、报告通道 / 用量。外加：TUI 人看面（`src/tui.ts` 的渲染/接线/清面）——完成线含 tui 腿「在飞上过屏、跑完面板即清」全 ✅。其余腿的完成线照旧：全部用例 ✅，含「没交报告账上也有数」（`reportChannel=none` 时用量仍非零）。

## 文档分工（各司其职）

| 文件                       | 角色                                             |
| -------------------------- | ------------------------------------------------ |
| `docs/spec/core-spec.html` | 设计说明，写给人看；代码跟它同步                 |
| `GLOSSARY.md`              | 术语表：功能点 / 破坏点 / 假绿 / 验红……          |
| `scripts/breakpoints.ts`   | 破坏点账本 + 写不出单行破坏点的豁免清单          |
| `scripts/discipline.ts`    | 纪律检查的规则（收尾清单）                       |
| `scripts/privacy.ts`       | 隐私扫描规则（家目录 / 密钥 / 邮箱）             |
| 测试文件头                 | 等价变异说明（mutator 杀不掉的，写清为何等价）   |
| 本文件                     | 只写环境查不到的：顺序、坑、约定（参考，非铁律） |

## 别把本机的东西带进仓库

真机抓的样本（`test/fixtures/*.jsonl`）和文档里的路径示例，最容易带出家目录、
模型路由名、全局 agent 配置。新抓的样本先跑 `pnpm sanitize:fixture <in> <out>` 脱敏，
再提交。`pnpm check:privacy` 扫全部入库文件，命中就红——CI 也跑它。

规则与豁免清单在 `scripts/privacy.ts`；`scripts/privacy.ts` / `scripts/privacy-gate.ts` /
`scripts/sanitize-fixture.ts` / `test/privacy.test.ts` 这四个文件自己豁免（里面的路径是故意的）。

## 仓库约定

- JSONL 断言喂真机抓的样本（`test/child.test.ts` 的 `REAL_STREAM` / `REAL_TOOL_STREAM` / `REAL_USAGE_STREAM`）。
- 孩子 argv 每段都有理由；新增旗标要进 spec 的命令表，并补测试 + 破坏点。
- `pnpm mutate` 退出码 3 是基线（既有等价变异），新代码零幸存才是线。
- `pnpm mutate` 只覆盖导出的 defn/；`#` 私有方法不在扫描里（实测 `mutator --scan src/core/engine.ts` 只报 78 个位点、全是公有函数）。引擎接线由 `scripts/breakpoints.ts` 守。
- 门禁入口是 `scripts/test.ts`（`pnpm test`）：它先擦掉继承来的 `NODE_TEST_CONTEXT` / `NODE_TEST_WORKER_ID` / `PI_DISPATCH_DEPTH`，并把 `LC_ALL` / `LANG` 钉在 `C.UTF-8`，否则在测试进程或子代理里 `node --test` 一条用例都不跑却退出 0（假绿）。别直接 `node --test`。
- `pnpm check:breakpoints` 同时只能有一个在跑：它会临时改写源码再复原，并行两跑会读到对方改到一半的源码（实测：别人的中间态让锚点「出现 0 次」）。
- `pnpm check:breakpoints` 跑到一半被 `pkill` / SIGTERM 杀掉 ⇒ **源码里的变异不会被复原**（复原在 `finally` 里，SIGTERM 跳过它）⇒ 下一轮 `pnpm test` 会红一条不相干的用例，且三条 `engine.ts` 锚点「出现 0 次」。发现这种症状先查 `git diff src/` 有没有被改坏的行，别急着改测试。
