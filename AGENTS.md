# AGENTS.md — pi-dispatch

pi 的扩展：派子代理（队列 / 座位池 / 生命周期），收四样：正文、报告、用量、收据。核心在 `src/core/`，pi 适配在 `src/index.ts`。

## 这份文件是什么

给使用者看的**参考**，不是铁律：只记环境查不到的东西（顺序、坑、约定），判定权在代码与检查（`scripts/`、`test/`、lint/fmt 配置）里。纪律检查只判行为变更，不管文档措辞。

## 倒金字塔

投入顺序恒为：**代码库 > 静态分析 > 验证 > 提示词 > 人审**（Poteto 倒金字塔）：越往下越宽越值得投；每纠正一次智能体先问能否变成确定性检查（测试 / 破坏点 / lint / mutator），沉不下去的才留在本文件。本仓的层：代码库 = `src/` + 测试 + 破坏点，静态分析 = oxlint / oxfmt，验证 = `pnpm test` / `pnpm test:mode`，提示词 = 本文件与 GLOSSARY，人审 = 你的眼睛。纪律检查在 `scripts/discipline.ts`（src 行为变更 ⇒ 测试 + 破坏点）。

## 收尾

一条功能点 = 一条测试 + 一条破坏点（词见 GLOSSARY）。收尾跑这三条（纪律规则只在 `scripts/discipline.ts` 实现一次，钩子与 CI 共用）：

```bash
pnpm exec vp run gate             # 格式 + lint + 类型 + test + privacy + build:check
pnpm exec vp run gate:breakpoints # 破坏点：改源码 → 指名用例必须红 → 复原
pnpm check:discipline             # 纪律检查：src 行为变了要有测试与破坏点
```

本地推前门禁在 `.vite-hooks/pre-push`：纯文档跳过；普通改动跑 `--changed` 子集（全量由远端 CI 的 `gate:breakpoints` 强制兜底）；拿不准基线、多 ref 推送、改测试基建或子集 0 命中自动回落全量（沙箱内）。本机发版前全量用 `pnpm check:breakpoints` 不带参数。

## 摸代码：先 codegraph，后读文件

结构问题（X 怎么工作 / 怎么调到 Y）先 `codegraph_explore`，返回源码视为已读；改符号前用 `codegraph_callers` / `codegraph_impact` 拉影响面。索引不覆盖 `docs/spec/*.html`（规格照旧读文件）。MCP 掉线用 `codegraph` CLI；新文件约 4s 进图。

## 本机的坑

macOS 上 `pnpm test`、`pnpm check:breakpoints`、`pnpm mutate` 默认经 `scripts/macos-sandbox.ts` 进 Seatbelt 沙箱副本（沙箱内改副本不脏宿主 `src/`；内层在 `PD_SEATBELT_ACTIVE=1` 或非 macOS 时 wrapper 直接透传不嵌套，远端 Linux CI 行为不变）。跑任意内层命令用 `node scripts/macos-sandbox.ts -- <内层命令>`。

直跑内层（绕过 wrapper）的边界：

- 直跑 `node scripts/test.ts` 要加 `TMPDIR=$(getconf DARWIN_USER_TEMP_DIR)`：宿主 `TMPDIR` 指到 `~/.config/alma/scratch` 时 worktree 腿假红（`fatal: not a git repository`）。
- 直跑 `node scripts/breakpoints.ts` 在宿主就地改源码再复原：别并发测试或 `pkill`；要隔离就跑 `pnpm check:breakpoints <过滤词>` 进沙箱。

- `pnpm check:static-rules`：毫秒级静态检查（4 条零豁免：指定 timer 禁 unref、freehand-skip 禁 while、禁裸 node --test、package.json 禁裸调 mutator 且窄变异须套沙箱）。
- `pnpm test:fast`：沙箱内跑 pure 快层（`--tier pure`，名单在 scripts/test-tiers.ts 的 `INTEGRATION_TESTS`）。离线判绿默认 `pass === tests` 且 0 skipped/cancelled（`evaluateTapGreen`，仅 `--test-name-pattern` 允许 skip）；盲审规则负控在 `test/blind-gate-rules.test.ts`，重台架在 `test/freehand-snapshot-blind.test.ts`，门禁假绿矩阵在 `test/gate-false-green.test.ts`。
- 变异统一走 `pnpm mutate`（进沙箱，带 T0 小票审计，超时不算 KILLED）：日常 `pnpm mutate <文件>`（默认基线 `HEAD`、`--max-files 3` / `--max-sites 120` / `--budget-minutes 5` 分钟；超位点预算退 2 不抽样，时间耗尽未跑目标按未验证退 1；预算分钟上限 15，外层沙箱 20 分钟兜底）。预设套件 `pnpm mutate --suite <a|b|c|d|audit|t0-discipline|t0-breakpoint>`（未给位宽上限时由 5 分钟时间预算封顶）。
- 统一等价主表在 `scripts/mutation-exemptions.ts`（去 line 用 `anchor` 定位，每条带 `proof` 自检）；盲测 B 报告扩展字段在 `scripts/blind-ab-summary.ts`。
- `pnpm verify:invariants`：业务底线不变量 + preflight TTL 轨迹对拍，加 `--out-dir <目录>` 导出报告/状态图（逻辑在 scripts/verify-invariants.ts）。
- 静态分析不走 `vp check`（自带另一份 tsrs）：用仓里钉的版本，配置在 `.oxlintrc.json` / `.oxfmtrc.json`。
- 提交钩子由 vite-plus 托管：clone 后跑一次 `pnpm exec vp config`（自有部分 `.vite-hooks/pre-commit`）。
- 改 oxfmt/oxlint 配置或升级 oxfmt 后顺序恒是：`pnpm fmt` → 重取破坏点锚点 → `pnpm check:breakpoints` 全 killed。

## 何时跑真机

`pnpm test:mode` 是手动真机统一入口（花模型钱，不进默认测试）：默认 modes 腿用于改拼命令/事件解析/报告通道/用量或 TUI 人看面后验收；其它真机套件用 `pnpm test:mode --suite <fh-switch|fh-undo-tui|blind-route|blind-ab>`（开关验证、Undo TUI、盲测 A 路由核对、盲测 B 匿名对照）。完成线：全用例 ✅、tui 腿「在飞上过屏、跑完面板即清」、报告通道 none 时用量非零；盲测看物证评分退出码。

沙箱内跑盲测用 `node scripts/macos-sandbox.ts --with-model-auth -- node scripts/live-suite.ts --suite <blind-route|blind-ab> --model <路由模型>`（只走本机 loopback 模型网关，与 `--allow-net` 互斥；产物跑完在沙箱销毁前做密钥扫描）。

## 文档分工

| 文件                       | 角色                         |
| -------------------------- | ---------------------------- |
| `docs/spec/core-spec.html` | 设计说明，写给人看，代码同步 |
| `GLOSSARY.md`              | 术语表：功能点/破坏点/假绿等 |
| `scripts/breakpoints.ts`   | 破坏点账本 + 豁免清单        |
| `scripts/discipline.ts`    | 纪律检查规则                 |
| `scripts/privacy.ts`       | 隐私扫描规则与豁免清单       |
| 测试文件头                 | 等价变异说明（为何杀不掉）   |
| 本文件                     | 环境查不到的顺序/坑/约定参考 |

## 别把本机的东西带进仓库

真机样本（`test/fixtures/*.jsonl`）和文档路径示例易带家目录/模型路由名：新样本先 `pnpm sanitize:fixture <in> <out>` 脱敏再提交；`pnpm check:privacy` 扫全部入库文件。规则在 `scripts/privacy.ts`；它自身、`scripts/privacy-gate.ts`、`scripts/sanitize-fixture.ts`、`test/privacy.test.ts` 四个文件豁免（路径故意）。

## 仓库约定

- JSONL 断言喂真机样本（`test/child.test.ts` 的 `REAL_STREAM` / `REAL_TOOL_STREAM` / `REAL_USAGE_STREAM`）。孩子 argv 每段有理由；新增旗标进 spec 命令表并补测试 + 破坏点。
- `pnpm mutate` 退出码 3 是既有等价幸存基线，新代码零幸存才是线；只扫导出的 `defn/`（`#` 私有方法不扫，引擎接线靠 `scripts/breakpoints.ts`）。
- 门禁入口 `scripts/test.ts`（`pnpm test`）先擦掉 `NODE_TEST_CONTEXT` / `NODE_TEST_WORKER_ID` / `PI_DISPATCH_DEPTH` 并钉 `LC_ALL`/`LANG=C.UTF-8` 防 `node --test` 0 用例假绿——别直接 `node --test`。
- `pnpm check:breakpoints` 同时只能跑一个（就地改写源码，并行会读到半成品）；被 `pkill`/SIGTERM 中途杀掉会跳过 `finally` 复原留下坏源码（下一轮测试莫名红、锚点 0 次）⇒ 先查 `git diff src/` 复原，别急改测试。
