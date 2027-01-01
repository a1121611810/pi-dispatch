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

本地推前门禁在 `.vite-hooks/pre-push`：纯文档改动跳过；普通 `src` 改动跑 `--changed` 改动子集（全量由远端 CI 的 `gate:breakpoints` 强制兜底）；拿不准基线、多 ref 推送、改了测试基建或子集匹配 0 条时自动回落全量（沙箱内执行）。发版前想本机跑全量仍用 `pnpm check:breakpoints` 不带参数。

## 摸代码：先 codegraph，后读文件

结构问题（X 怎么工作 / X 怎么调到 Y / 摸一片区域）先 `codegraph_explore`，返回的源码视为已读，别再开文件复核。改符号前用 `codegraph_callers` / `codegraph_impact` 拉影响面——正好喂「改动收尾」的 scope 清单。索引不覆盖 `docs/spec/*.html`：规格对质照旧读文件。MCP 掉线时 `codegraph` CLI 等价；查不到先等几秒再怀疑（新文件约 4s 进图）。

## 本机的坑

`pnpm test` 在 macOS 上默认经 scripts/macos-sandbox.ts 在 Seatbelt 沙箱副本内执行（内层仍执行 `scripts/test.ts`，沙箱内 `PD_SEATBELT_ACTIVE=1` 时不嵌套）；跑任意内层命令用 `node scripts/macos-sandbox.ts -- <内层命令>`。

本机 macOS 上 `pnpm check:breakpoints` 和 `pnpm mutate` 默认也经 scripts/macos-sandbox.ts 进同一个 Seatbelt 沙箱副本执行（沙箱内改的是副本里的源码，`src/` 宿主源码不被就地改写）。远端 Linux CI 或沙箱内（`PD_SEATBELT_ACTIVE=1`）wrapper 直接透传内层命令，不嵌套沙箱，远端 CI 行为不变。

直接跑内层（绕过 wrapper）的边界：

- 直跑内层 `node scripts/test.ts` 仍要加 `TMPDIR=$(getconf DARWIN_USER_TEMP_DIR)`：宿主把 `TMPDIR` 指到 `~/.config/alma/scratch` 这类目录时 worktree 腿会假红（报 `fatal: not a git repository`，与代码无关）。
- 直跑内层 `node scripts/breakpoints.ts` 是在宿主工作区就地改源码再复原：跑的时候别并发跑测试，也别 `pkill` 中途杀（中途被杀会留下未复原源码，见下条排查口径）。要隔离就跑 `pnpm check:breakpoints <过滤词>` 进沙箱。

新增的本地快检与窄变异命令：

- `pnpm check:static-rules`：毫秒级静态检查（4 条零豁免规则：指定 timer 禁 unref、freehand-skip 禁 while、禁裸 node --test、package.json 禁裸调 mutator 且窄变异须套沙箱）。
- `pnpm test:fast`：Mac 沙箱内只跑 pure 快层（`--tier pure`）；分层名单在 scripts/test-tiers.ts 的 `INTEGRATION_TESTS`，其余归 pure。离线判绿默认强制 `pass === tests` 且 0 skipped / 0 cancelled（`evaluateTapGreen`，仅显式 `--test-name-pattern` 允许 skip）；盲审状态机与判分负控已拆入 pure 快层 `test/blind-gate-rules.test.ts`，重台架留在慢层 `test/freehand-snapshot-blind.test.ts`；门禁假绿矩阵见 `test/gate-false-green.test.ts`。
- 变异入口统一为 `pnpm mutate`（进 Mac 沙箱，带 T0 小票审计，超时不算 KILLED）：日常窄变异 `pnpm mutate <文件>`（默认基线 `HEAD`、上限 `--max-files 3` / `--max-sites 120` / 总时间 `--budget-minutes 5` 分钟；超位点预算起跑前退 2 绝不偷偷抽样，时间耗尽未跑目标按未验证退 1，`--budget-minutes` 上限 15 分钟，外层沙箱 20 分钟兜底内层先停）。预设组套件用 `pnpm mutate --suite <a|b|c|d|audit>`（复用原四组与审计测试表；未显式给位宽上限时由 5 分钟时间预算封顶，跑不完按未验证退非零）。
- `pnpm verify:invariants`：业务底线不变量（座位不超卖、预算单调不回松、进程树不误杀自身）+ preflight TTL 状态机 1,364 条轨迹对拍与并发单飞验证，产出验证状态图；加 `--out-dir <目录>` 导出 report.json、statechart.mmd、summary.md。验证逻辑在 scripts/verify-invariants.ts。

- 静态分析不走 `vp check`：它带自己那份 tsrs，和仓里钉的 tsrs 是两个类型检查事实源。lint/fmt 配置在 `.oxlintrc.json` / `.oxfmtrc.json`，格式化器与类型检查器都用仓里钉的版本。
- 提交钩子由 vite-plus 托管：clone 后跑一次 `pnpm exec vp config`。项目自有部分是 `.vite-hooks/pre-commit`。
- 改 oxfmt/oxlint 配置或升级 oxfmt 后，顺序恒是：`pnpm fmt` → 重取破坏点锚点 → `pnpm check:breakpoints` 全 killed。

## 何时跑真机

`pnpm test:mode` 是手动真机统一入口（花模型钱，不进默认测试）：默认 modes 腿用于改拼命令/事件解析/报告通道/用量或 TUI 人看面后验收；其它真机套件用 `pnpm test:mode --suite <fh-switch|fh-undo-tui|blind-route|blind-ab>`（原开关验证、Undo TUI、盲测 A 路由盲核对、盲测 B 匿名对照都归这一入口）。完成线：全用例 ✅、tui 腿「在飞上过屏、跑完面板即清」、报告通道 none 时用量非零；盲测套件看各自物证评分退出码。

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
