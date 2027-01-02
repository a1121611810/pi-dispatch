# AGENTS.md — pi-dispatch

pi 的扩展：派子代理（队列 / 座位池 / 生命周期），收四样：正文、报告、用量、收据。核心在 `src/core/`，pi 适配在 `src/index.ts`。

本文给使用者和子代理作参考：只记环境查不到的原则与边界，判定以 `scripts/`、`test/` 里的自动检查为准。

## 五层优先级（倒金字塔）

优先级恒为 **代码库 > 静态分析 > 验证 > 提示词 > 人审**：越靠代码库这层地基越宽、越值得投，越靠提示词和人审越薄、只作兜底。纠正一次智能体先想能否沉成测试 / lint / 破坏点 / 窄变异，沉不下去才留在本文。五层对应：代码库 = `src/` + 测试，静态分析 = oxlint / oxfmt，验证 = `pnpm test` / `pnpm mutate` / 破坏点跑器，提示词 = 本文与 GLOSSARY，人审 = 你的眼睛。

## 收尾与检查边界

- 普通算子逻辑交给 `pnpm mutate` 窄变异覆盖；`scripts/breakpoints.ts` 的 CASES 只收窄变异难表达的场景（顺序 / 缺席 / 反假绿等，准入约定见该文件头部注释）。新代码窄变异零幸存，退出码 3 是既有等价幸存基线。
- D1（`scripts/discipline.ts`，钩子与 CI 共用）只管 `src/` 行为变更：要求测试净增，且 CASES 里 `file` 落在本次改动 `src` 文件中的条目净增（或改动 `src` 被有效 UNCOVERABLE 豁免）；`scripts/` 改动不触发 D1，由对应单测、CASES 与 `pnpm mutate --suite t0-discipline` 守。文档措辞不参与判定。
- 收尾跑：`pnpm exec vp run gate`、`pnpm check:discipline`；动了破坏点锚点或跑器再按过滤词跑 `pnpm check:breakpoints <过滤词>`，全量由 CI 兜底。本地 pre-push 默认跑 `--changed` 子集，纯文档跳过，改测试基建 / 多 ref / 子集 0 命中自动回落全量（判定在 `scripts/prepush-breakpoints.ts`）。

## 子代理干活要守的边界

- 摸代码先 `codegraph_explore`，改符号前用 `codegraph_callers` / `codegraph_impact`；MCP 掉线用 `codegraph` CLI。
- 别直接 `node --test`（会 0 用例假绿）：用 `pnpm test` 或 `node scripts/macos-sandbox.ts -- node scripts/test.ts <文件…>`；本机沙箱与 TMPDIR 排障见 `CONTRIBUTING.md`。
- `pnpm check:breakpoints` 同时只能跑一个（就地改源码）：不并发测试、不 `pkill`；中断后先查 `git diff src/` 复原再跑。改 oxfmt/oxlint 配置后顺序：`pnpm fmt` → 重取锚点 → 全量验红。
- `pnpm mutate` 默认只扫 `src/` 导出函数的 `defn/`（`#` 私有方法不扫）；改 `scripts/discipline.ts` 用 `pnpm mutate --suite t0-discipline`。
- 真机验收 `pnpm test:mode` 花模型钱、不进默认测试：改拼命令 / 事件解析 / 报告通道 / 用量 / TUI 后按需跑，盲测沙箱命令见 `CONTRIBUTING.md`。
- 样本先 `pnpm sanitize:fixture <in> <out>` 脱敏，不提交家目录路径或凭据（`pnpm check:privacy` 会扫）。静态分析用仓里钉的 oxlint/oxfmt（`.oxlintrc.json` / `.oxfmtrc.json`），不走 `vp check`。
- `src/` 改动要 `pnpm build` 同步提交 `dist/`；术语查 `GLOSSARY.md`，规格查 `docs/spec/core-spec.html`。clone 后跑 `pnpm exec vp config` 接提交钩子（`--no-verify` 可绕过，CI 兜底）。
