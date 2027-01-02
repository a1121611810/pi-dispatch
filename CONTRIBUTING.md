# 贡献

## 环境

- Node.js >= 22.22.1（`engines` 下限）
- pnpm

```bash
pnpm install
```

## 常用命令

```bash
pnpm build             # rolldown 打包到 dist/
pnpm check             # tsrs 类型检查
pnpm lint              # oxlint
pnpm fmt               # oxfmt
pnpm test              # node:test（Node 22.19+ 原生跑 TS）
pnpm test:node22       # 用 Node 22.22.1（engines floor）跑一遍
pnpm check:breakpoints # 破坏点表：每个功能点改坏一处，指名的测试用例必须红
pnpm check:discipline  # 纪律检查：src 行为变了须有测试与相关破坏点
pnpm exec vp run gate  # fmt:check + lint + 类型检查 + test + privacy + build:check
pnpm mutate            # 窄范围变异（默认 HEAD 改动的 src 文件，限位点/时间预算，进 Mac 沙箱，需本机 mutator；默认 4 worker，别开满核）
pnpm test:mode         # 真机验收（print/json/rpc/tui + 隔离/黑板/非 git 拒绝腿，真模型调用，慢且花钱）
```

`pnpm test:mode` 里的 tui 腿需要 python3 和 pyte。

## dist 入库

`dist/` 是提交进仓库的，因为 `pi install git:` 直接把克隆下来的目录当项目装。改完 `src/` 必须
跑 `pnpm build` 再提交，`pnpm build:check` 会在 CI 上比对产物和源码是否一致。

`dist/` 在 `.oxfmtrc.json` 的 `ignorePatterns` 里（lint 侧在 `.oxlintrc.json`）。oxfmt 会把
`0x811c9dc5` 改写成 `2166136261`，破坏 build:check。

## 两条测试纪律

**一、每个功能点都要有一条「改坏就必须红」的测试用例。**

普通算子逻辑优先走 `pnpm mutate` 窄变异，不硬写单行锚点；只有指名用例必须因特定原因变红
（可配 `redKeyword`）或顺序 / 缺席 / 反假绿等窄变异难表达的场景才写 CASE（与 `scripts/breakpoints.ts`
头部约定一致）。写在 `scripts/breakpoints.ts`：`from` 改一处源码（必须唯一出现），`to` 是破坏版，
`red` 是必须变红的那条用例标题，`file` 是被改坏的目标文件。D1 只统计 `file` 落在本次改动 `src`
文件中的新增条目（或改动 `src` 被有效 `UNCOVERABLE` 覆盖豁免）。

`pnpm check:breakpoints` 逐条验三种情况：假绿（改了还是绿的）、红错地方（红的是别的用例）、
标题写错（0 命中时 node 输出 `ok 1 - <文件名>`、退出码 0，看着像通过）。三种都判红。

写不出单行破坏点的 `src/` 功能点列在该文件顶部的 `UNCOVERABLE` 清单里（feature / reason / guard / files），
逐条写明理由，不静默缺（`files` 写 `src/` 文件才有豁免意义）。纪律检查用它豁免「破坏点没长」那条，测试仍要。

**二、真机验收的判断不落在模型散文上。**

`scripts/verdicts.ts` 里是纯函数，断言只看任务记录与子代理的 `output.log`。它们自己有夹具
用例（`test/verdicts.test.ts`），也各自进破坏点表。

## 本机跑门禁的注意事项

`TMPDIR` 必须显式设置，否则 worktree 相关用例会假红（宿主 `TMPDIR` 指到 `~/.config/alma/scratch` 时会报 `fatal: not a git repository`）：

```bash
export TMPDIR=$(getconf DARWIN_USER_TEMP_DIR)
```

`pnpm check:breakpoints` 不能并发跑，两个进程会互相踩坏源码；被 `pkill`/SIGTERM 中途杀掉会跳过
`finally` 复原、留下坏源码（下一轮莫名红、锚点 0 次），先查 `git diff src/` 复原。跑之前也要先 `pnpm fmt`——
oxfmt 折行会折断破坏点锚点。

macOS 上 `pnpm test`、`pnpm test:fast`、`pnpm check:breakpoints`、`pnpm mutate` 默认经 `scripts/macos-sandbox.ts`
进 Seatbelt 沙箱副本（改的是副本，不脏宿主 `src/`；内层在 `PD_SEATBELT_ACTIVE=1` 或非 macOS 时 wrapper 直接透传不嵌套，
远端 Linux CI 行为不变）。跑任意内层命令用 `node scripts/macos-sandbox.ts -- <内层命令>`（沙箱内 TMPDIR 自动指向沙箱临时目录）。
直跑内层（绕过 wrapper）的边界：

- 直跑 `node scripts/test.ts` 要加 `TMPDIR=$(getconf DARWIN_USER_TEMP_DIR)`（即上面说的假红根因）。
- 直跑 `node scripts/breakpoints.ts` 在宿主就地改源码再复原：别并发测试或 `pkill`；要隔离就跑 `pnpm check:breakpoints <过滤词>` 进沙箱。
- `pnpm test:fast` 只跑 pure 快层（`--tier pure`，名单在 `scripts/test-tiers.ts` 的 `INTEGRATION_TESTS`，`test/discipline.test.ts` 属集成层不在其中）。离线判绿要求 `pass === tests` 且 0 skipped/cancelled（仅 `--test-name-pattern` 允许 skip）。
- 盲测沙箱：`node scripts/macos-sandbox.ts --with-model-auth -- node scripts/live-suite.ts --suite <blind-route|blind-ab> --model <路由模型>`（只走本机 loopback 模型网关，与 `--allow-net` 互斥；产物跑完在沙箱销毁前做密钥扫描）。

改了 oxfmt/oxlint 配置或升级了 oxfmt，顺序恒是：`pnpm fmt` → 重取破坏点锚点 →
`pnpm check:breakpoints` 全 killed。

## 提交钩子

仓库的提交钩子由 vite-plus 托管（`.vite-hooks/pre-commit` 是项目自有部分，
dispatcher 由 vite-plus 安装并设 `core.hooksPath`）。clone 之后跑一次：

```bash
pnpm exec vp config
```

它会把 `.vite-hooks/pre-commit` 接上：纪律检查只看暂存区，src 改了却没补测试/破坏点 ⇒
挡下这次提交。已知上限：`git commit --no-verify` 能绕过 ⇒ CI 才是执法点。

## 提交前

```bash
export TMPDIR=$(getconf DARWIN_USER_TEMP_DIR)
pnpm build && pnpm exec oxfmt --check && pnpm lint && pnpm check && pnpm test && pnpm check:privacy
pnpm check:discipline
```

`pnpm check:privacy` 扫所有入库文件里的本机路径和凭据。加文件时注意别把本地绝对路径带进去。

发版流程见 [`workflows/release.md`](./workflows/release.md)。
