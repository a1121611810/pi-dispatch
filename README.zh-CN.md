# pi-dispatch

[![CI](https://github.com/a1121611810/pi-dispatch/actions/workflows/ci.yml/badge.svg)](https://github.com/a1121611810/pi-dispatch/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@goodali/pi-dispatch)](https://www.npmjs.com/package/@goodali/pi-dispatch)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[English](./README.md) · 简体中文

pi-dispatch：pi 扩展，用于派发和调度子代理、用实际执行记录核对报告，以及不调模型的日志审计。

**先试：** [在 pi 里派发](#派) · [不装 pi 查日志](#不装-pi-也能查日志) · [离线 demo](#先看一眼10-秒)

## 一眼看懂

- **自带核对：** 孩子说 `pnpm test` 过了，只核对执行记录、不重跑；对不上判 `partial`/`unverified`。
- **不调模型：** 查日志只做本地正则匹配，不花 token。
- **不是沙箱：** `readOnly: "strict"` 只限制写工具（共享板仍可写）；worktree 隔离只覆盖检出目录。
- **只能在 pi 里派发：** `print`/`json` 宿主没法转向；其他边界见[派发的边界](#派发的边界)。

**还值得知道**

- 父方自己跑 `doneWhen` 验证命令，不花模型 token。验证失败默认会再派一轮子代理返工。
- 用 `bash`、`sed -i`、`vim`、IDE 或子代理改的文件可能没有路径记录，报告内容属实也可能判为 `unverified`。
- worktree 隔离的检出里没有 `node_modules`，也不隔离网络、进程和主目录。
- 比下面列出的替代包少一些工作流能力：没有 OS 沙箱、journaled resume、工作流或人格系统，也没有实时任务面板。
- 用量预算按观测到的用量触发停止，不是花费上限；正在处理的请求仍可能超出预算。细则见[用量预算](#用量预算usagebudget)。
- **适合你**：在用 pi 且想让子代理报告有执行记录可查；或者只想审计已有日志。
- **不太适合**：需要 OS 沙箱、工作流编排、可续跑的独立任务或实时任务面板；可先看[它适合谁](#它适合谁)的替代包。

## 先看一眼（10 秒）

在检出里直接跑（不用安装）：

```bash
node dist/pi-dispatch.js demo
```

或者从已发布的包跑同一个 demo：

```bash
npx @goodali/pi-dispatch demo
```

demo 不调模型，也不联网，只把两份内置样例会话日志交给 `audit()`：先是一份内容都能在执行记录里对上的报告；再是一份说自己改了 lexer、`pnpm test` 全部通过的报告，而执行记录里只有对 parser 的写入和一次 `pnpm lint`，因此判为 `UNVERIFIED`。它不会读你自己的日志。

demo 打印三个后续命令：`npx @goodali/pi-dispatch demo --case liar` 看谎报示例的完整核对结果卡；把包装进 pi 之后可以用 `/dispatch`（见[安装](#安装)）；第三个 `pi install npm:@goodali/pi-dispatch` 装的是 `v0.13.0`，已经包含 demo、`/dispatch` 和核对结果卡。

要查自己的日志，把路径交给 `session-audit`。它只读你给的日志输入，不碰别的日志：多数格式给一个文件，Kimi、omp 这类格式可以给会话目录。在装好包的 pi 里敲 `/dispatch <任务>`：随包安装的提示词模板会教模型怎么调 `dispatch_task`，跑完又怎么照实转述 `deliverable` 的核对结果。

## 它怎么工作

派发在 pi 会话里实时运行；审计在事后跑，可以查一次派发记录，也可以查别的 agent 留下的会话日志。

```
派（跑在 pi 里，实时）
  dispatch_task ──▶ 席位池 ──▶ 子代理 ──▶ 工具调用
                   （内存预算；没空位就排队，FIFO，不拒绝）
  dispatch_steer ──▶ 信箱 ──▶ 子代理在下一个回合边界读到
  dispatch_stop  ──▶ SIGTERM ──▶ SIGKILL
  dispatch_list  ◀── 账本 ──▶ status      = 退出码
                     ~/.pi/…    deliverable = 自述 vs 收据
查（事后，任何地方）
  codex / claude / pi 的 .jsonl ──▶ 自述 vs 收据 ──▶ 判词
  命令：session-audit          库：@goodali/pi-dispatch/audit
```

[![pi-dispatch：按执行记录核对子代理交付](https://raw.githubusercontent.com/a1121611810/pi-dispatch/main/assets/social-preview.png)](https://pi.dev/packages/@goodali/pi-dispatch)

## 安装

有两种安装方式。核对日期 2026-12-23：

- `pi install npm:@goodali/pi-dispatch` 装最新已发布版本（本文写作时为 `v0.13.0`），自带扩展、`session-audit`、demo、`/dispatch` 提示词、核对结果卡参数和 `--all`。
- `pi install git:github.com/a1121611810/pi-dispatch` 装默认分支 `main`，功能与上面相同。

要钉版本：git 装法在末尾加 `@v0.13.0`，npm 装法加 `@0.13.0`。

### 不装 pi 也能查日志

只查已有日志的话，不用装扩展，短命令直接从已发布包里跑，并按格式自动选最近一次会话：

```bash
npx @goodali/pi-dispatch audit --format codex
```

`--format` 现在可以省略（默认 `auto`）：给了 `<file>` 会自动识别格式；没给 `<file>` 时会在各格式
（排除 `pi`）的最新候选里按 mtime 从新到旧依次尝试，审第一份能解析的日志。显式传
`--format codex|claude|pi|pi-session|kimi|minimax|omp|opencode` 保持各格式原有规则：省略 `<file>` 时，
codex 在 `~/.codex/sessions`、claude 在 `~/.claude/projects/<按 --cwd 生成的 slug>`、kimi 在
`~/.kimi-code/sessions` 或 `~/.kimi/sessions`、minimax 在 `~/.minimax/v2/sessions`、omp 在
`~/.omp/agent/sessions`、`pi-session` 只在当前项目的桶 `~/.pi/agent/sessions/<按 --cwd 生成的 slug>`、
opencode 用默认库 `~/.local/share/opencode/opencode.db` 且没给 `--session` 时补 `latest`。
自动选中的来源会在输出末尾作为来源备注出现。要审指定日志就显式传 `<file>`，用 `audit` 或
独立的 `session-audit` 都行：

```bash
npx @goodali/pi-dispatch audit ./session.jsonl --format codex
npx -p @goodali/pi-dispatch session-audit ./session.jsonl --format codex
```

省略文件时的限制：`--format pi` 仍需显式传文件，因为它审的是子代理事件流，审 pi 会话请用
`--format pi-session`；`pi-session` 绝不回退全局最新扫描，当前 cwd 的分桶没有候选就退 `2`，不会误审
别的项目；`pi-session` 依赖本扩展写入的 `dispatch:turn` 回执，没开扩展记录的会话不会判
`verified`；`claude` 与 `pi-session` 都按 `--cwd` 过滤（默认当前目录）。

把 `codex` 换成你那份日志的格式；下面[「查 pi 没产出的日志」一节](#查-pi-没产出的日志)列出所有格式和参数。

用带 scope 的名字。npm 上的裸名 `pi-dispatch` 是另一个作者的项目。

pi 找不到扩展入口时不报错，只是静默跳过。装完用一条只读任务确认它确实加载了（这条自检要在 pi 里
配好模型；上面的 demo 不需要模型）：在 pi 里敲 `/dispatch 列出 README.md 的前三个标题`。
回复里有 `taskId` 就说明派发成功，答案正文来自 `dispatch_read`；父方另外汇报 `deliverable` 的核对结果。
只读任务没有改文件，核对结果是 `unclaimed` 属于正常。

另一个办法是直接用一次性宿主：

```bash
pi -p "派一个任务，把它的 taskId 给我"
```

回得出 `taskId` 就是装对了。没有的话，先看工具表里有没有 `dispatch_task`；入口没加载，正是这条
自检要抓的情况。

## 环境要求

- Node.js >= 22.22.1
- `@earendil-works/pi-coding-agent` >= 1.0.0（peer）
- 宿主模式：`rpc` 和 `tui` 异步派发，跑完再通知；`print` 和 `json` 一路等到终态，因为一次性
  宿主进程会先退出，后台跑的子代理就没法把交付物交回来。

pi 更新面板里的版本说明按终端语言显示。启动 pi 前设 `PI_DISPATCH_LANG=zh` 或
`PI_DISPATCH_LANG=en` 可以自己指定，`zh-CN`、`en-US` 这类写法也认。没有命名语言时用英文。

## 派

**排队。** 并发名额按内存计算：可用内存先扣掉总内存 10% 的预留，每个名额取 512 MiB 和总内存 2% 里
大的那个。长驻宿主的名额用完后按 FIFO 排队；一次性宿主腾不出名额，直接返回
`machine is too tight`，不会一直挂着等。

**盯住。** 子代理没有任何活动、也没有正在执行的工具调用，就算卡住，引擎会收掉它。阈值默认 5 分钟，
可配，0 是关掉。

**能停。** `dispatch_stop` 把排队中的抽掉，对在跑的先 SIGTERM 再 SIGKILL。停一个不影响别的。

**转向。** `dispatch_steer` 往信箱里写一条，孩子在当前这轮工具执行完后的下一轮读到，再调整方向。正在执行的工具
调用照常跑完。单条最多 4096 字符，一个任务最多 16 条。`/steer` 斜杠命令的反馈在 TUI 与非 Orca RPC 下走
`ctx.ui.notify`，在 Orca 原生会话下走只读卡片反馈（宿主丢弃 `notify`，卡片带 `display: true`、
`triggerTurn: false`）。斜杠命令必须经 RPC `prompt` 通道发送（即使流式中也立即执行扩展命令）；若在流式中经
RPC `steer` 通道发斜杠文本，pi 协议不会执行扩展命令，可改用普通自然语言指令让模型调用 `dispatch_steer`
工具兜底。

**留痕。** 每次被接受的派发在 `~/.pi/dispatch/<项目桶>/` 落一条记录，原子写、压缩归档、重启
恢复。被闸挡下、或被一次性宿主容量检查退回的派发，在拿到编号之前就返回了，不留记录。

## 学

派发流程分三步：**派**活、**查**记录、**学**经验。“学”这一步把历史派发记录整理成项目级
经验手册（playbook），下一轮子代理的 user message 会以它开头。

`playbook refresh`（或 `dispatch_playbook` 工具传 `action: "refresh"`）读这个项目的派发记录，
按 模型 × 类别 × 核对结果 聚合，重写 `~/.pi/dispatch/<项目桶>/playbook.md` 里的统计条目。
`## manual` 节里手写的条目在重刷后原样保留。文件是严格 markdown：每条目必须挂 taskId 依据，
`playbook check` 把格式错误报出行号；`playbook prune` 不重新统计，只把改过的文件按上限重裁。

`playbook.md` 存在且非空时，它的文本会放在下一轮子代理 user message 开头，包在
`<pi-dispatch-playbook>` 块里。里面是带核对结果依据的线索，不是命令。文件不变，块逐字节不变，
前缀缓存仍可复用。注入有条数与字符上限（默认 20 条 / 2000 字符，可在配置文件的 `playbook`
段修改）。只保留整条，不截半条，手动条目优先。`dispatch_task` 传 `playbook: false` 可以只对
这一单关闭。传 `category`（比如「重构」）给这一单标注类别，统计按它分桶。引擎不做启发式归类。

## 查

子代理最后写的报告只是它自己的说法，实际执行记录才是 pi 观测到它做的事。一次派发结束时有两个分开算的值：

- `status`：进程结果。退出码决定 `succeeded` 还是 `failed`；`canceled`（没开跑就被抽队）和
  `lost`（对账时丢失）是生命周期结局，背后没有退出码。这几种都不说明质量。
- `deliverable`：报告里写的内容有没有执行记录支撑。

| `deliverable` | 含义                                                                         |
| ------------- | ---------------------------------------------------------------------------- |
| `verified`    | 报告里写的每个路径和每条命令都在执行记录里找到了。                           |
| `unclaimed`   | 有报告，但没声称改过文件或跑过命令，没有可核对的内容。只读分析就是这种形态。 |
| `partial`     | 部分对上了，记录里带对上多少。                                               |
| `unverified`  | 报告里的说法没有执行记录支持。                                               |
| `absent`      | 没有报告、正文空、没有改动。退出码 0 但什么都没干的子代理落在这里。          |

报告里写的内容有的对得上、有的对不上时判 `partial`；报告里写的内容全都没对上时判 `unverified`。`unverified` 还包括：有正文但没交报告、报告早于最后一次转向、自我评估内容空泛、执行记录被截断且仍有报告里的内容对不上。
它的意思是**没有观测到证据**，不是断定它在撒谎。用 `bash` 或 `sed -i` 改的文件
进不了路径记录（命令本身能进）。写成 `..` 的路径，核对时要先按工作目录解析再匹配，所以一个老实的
子代理也可能被标成 `unverified`。记录只陈述观测到什么，不判定它撒谎。

精确的匹配规则（路径后缀匹配、复合命令按段判定）写在
[`docs/spec/core-spec.html`](./docs/spec/core-spec.html)。在 pi 内部，执行记录的保留范围留最先 20 条路径记录、
最近 65 条命令执行记录、最近 20 条工具调用记录；下面的 CLI 默认**全部保留**，除非你显式要上限。

### 查 pi 没产出的日志

`dispatch_list` 只能审 pi 自己派出去的孩子。同一套判定也能离线跑在原始日志上，审那些不是 pi 起的会话：

```bash
npx -p @goodali/pi-dispatch session-audit ./session.jsonl --format codex
# 判词 verified    自述 2 路径 / 1 命令   收据 2 路径 / 3 命令
```

- `--format codex|claude|pi|pi-session|kimi|minimax|omp|opencode|auto`：读哪种日志（可省略，默认 `auto`：给文件自动识别，没给文件按格式从新到旧试；多种格式解析出冲突事件形状时退 `2` 并列出候选格式让你显式指定）；`kimi` 可以给 `wire.jsonl`，也可以直接给会话目录（自动取 `agents/main/wire.jsonl`）；`minimax` 读 `~/.minimax/v2/sessions/YYYY/MM/DD/<session>/messages.jsonl`（自动识别 execution / ptc / flat 三种布局）；`omp` 读 `~/.omp/agent/sessions/<桶>/<时间戳>_<uuid>.jsonl`，也可以给同名目录；omp 成功的命令没有 `details.exitCode`，执行记录主要来自 `details.trace.status`；`opencode` 读 `~/.local/share/opencode/opencode.db`（v2）或 v1 的 `storage/` JSON 树。显式传 SQLite 库时**仍必须同时指定会话**：`--session <id>` / `--session latest`，不知道 id 就先 `--list`；省略 `<file>` 时默认库会自动补 `--session latest`。它会把数据库连同 `-wal`/`-shm` 伴随文件复制到临时目录，再读选中的会话。一个库里有 100+ 个会话，所以显式传库但没给会话直接退 2。读 v1 的旧 JSON 树时会把整个目录当一份日志读，`--session`/`--list` 不起作用：请给它一个只含目标会话的目录。
- `--cwd DIR`：解析报告里相对路径的基准；
- `--max N`：只留最先 N 条路径记录、最近 N 条命令执行记录与工具调用记录（默认全留）；
- `--json`：完整记录；`--strict`：把 `unclaimed` 也当失败。
- `--card` / `--plain`：终端里默认显示核对结果卡（`╭─ 判词 UNVERIFIED …` 带 ✓/✗ 与对不上明细），管道或重定向默认还是原来的纯文本；`--card` 强制显示结果卡，`--plain` 强制旧格式。`--color` / `--no-color` 控制 ANSI 颜色（默认 TTY 且未设 `NO_COLOR` 时开），`--theme dark|light` 换深浅配色，`--width 48..100` 指定卡的排版宽度，`--all` 让核对结果卡列出报告里的全部内容与执行记录（默认各 8 行；`--json` 格式不变）。退出码与核对结果不变。
- `pi-dispatch demo [--case both|liar|honest] [--color|--no-color] [--theme dark|light] [--width 48..100] [--json]`：默认把两份内置样例的核对结果由真实 `audit()` 现场算成一屏对比；`--case liar` / `--case honest` 打印该示例的完整核对结果卡；`--json` 把两份审计结果原样输出给脚本/CI。

`pi-session` 读 pi 自己的主会话 transcript（`~/.pi/agent/sessions/<桶>/<时间戳>_<uuid>.jsonl`）：`message` 条目给正文，本扩展每回合在 `turn_end` 追加的 `dispatch:turn` custom 条目给实际观测到的执行记录（`paths`、`commands`，有真实退出码才写 `exitCode`）和当回合的并发计数。回放早于这个钩子的历史会话拿不到任何执行记录：旧会话可以是 `unclaimed` 或 `unverified`，不会是 `verified`。

退出码：`0` = `verified`；`unclaimed` 且没有路径或工具调用记录、执行记录未截断时也是 `0`（只有命令执行记录的
只读会话仍退 `0`）；`1` = 其余，包括改过文件、调过工具或执行记录被截断的 `unclaimed`（`--strict` 下
任何 `unclaimed` 都退 `1`）；`2` = 日志解析不了。

### 四个审计入口（CLI、pi 原生工具与命令、MCP、手动 Skill）

四个入口共用同一套判定，核对结果和退出码完全一致：

1. **CLI** — `pi-dispatch audit [文件] [--format ...]` 或独立的 `session-audit`。管道与 `--plain` 输出纯文本核对结果，
   终端默认显示核对结果卡（`--card` 强制显示结果卡），`--json` 输出完整记录。退出码：`0` verified（或未动手的只读
   unclaimed），`1` 有对不上的内容，或报告没写改动但实际动过手，`2` 找不到或解析不了日志。
2. **pi 原生工具与命令** — 用 pi 装本包会多加载一个扩展入口，注册 `session_audit` 工具与 `/audit` 命令。在 pi
   里有原生工具时优先用 `session_audit`：进程内直跑，不传 `file` 默认审当前会话。工具文本是紧凑摘要（每维
   最多 20 条对不上、命令每条截到 200 字符，带 `omitted` 计数与完整 notes），判 `unverified` 也正常返回不抛异常。
   `/audit` 空参数审当前会话，`/audit codex`（或 `auto`、`claude` 等）按格式自动发现，`/audit <文件>` 审指定
   文件，`/audit clear` 清除面板。在 Orca 原生会话（`mode !== "tui"` 且 `ORCA_STRUCTURED_SESSION=1`）下，`/audit` 审日志
   成功且能在当前聊天视觉目录写好静态 HTML 卡时，只唤起当前助手一次（`triggerTurn: true`、`followUp`）随正常回复
   输出内嵌卡；scratch 缺失/不可信/不可写、审计失败或预生成失败时只发一次原有代码块文字、不唤起助手；用法提示
   仍发代码块，`/audit clear` 为静默 no-op（无常驻面板可清）。TUI 与非 Orca RPC 宿主保持原有 widget 面板。
3. **MCP server** — `pi-dispatch mcp` 启动 stdio MCP server，只暴露一个工具 `audit_session`（已打进包产物，不依赖
   devDependencies）。宿主已有原生 `session_audit` 时优先用原生工具。`audit_session` 只在审计跑不起来（退出码
   `2`）时带 `isError: true`，判 `unverified`（退出码 `1`）绝不带。
4. **手动 Skill** — `/skill:pi-dispatch-audit [格式 | 文件路径 | 严格]`。仅手动触发（模型不会自动调它），固定走
   `pi-dispatch audit ... --plain`（本地没有 `pi-dispatch` 时用 `npx -y @goodali/pi-dispatch audit ... --plain`），
   汇报核对结果、对不上的路径与命令、备注和一行 `来源`。

### `pi-dispatch init` —— 一条非交互命令配好安装接线

`pi-dispatch init --help` 查看参数。不带任何动作旗标直接跑 `pi-dispatch init` 时按 PATH 分流：有 `pi` 就调
`pi install npm:@goodali/pi-dispatch` 装 pi 插件（已装则跳过）并把软链指到 pi 托管包根——Skill 已由 `pi.skills`
自带所以不再另拷，MCP 也不默认配置；没有 `pi` 则打印「未检测到 pi CLI，仅配置 CLI」，把软链指到全局 npm 包根。

| 旗标                 | 行为                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--link-cli`         | 建 `~/.local/bin/pi-dispatch` 软链指向 `<稳定包根>/dist/pi-dispatch.js`（加 `--local` 软链位置也不变）。已指向目标幂等跳过；指向别处需 `--force` 才换；**普通文件永不覆盖**。若 `~/.local/bin` 不在 `PATH`，打印一行 `export PATH=...` 提示，绝不改 shell rc 文件。                                                                                                                                                                                                       |
| `--mcp <目标>`       | 配 `audit_session` MCP（逗号分隔或多次传：8 种格式名加 `all`；`pi` 与 `pi-session` 归一成同一个 pi 目标；`all` 展开为本机检测到的宿主）。`pi`、`claude`、`codex`、`opencode` 调官方 `mcp add`（claude 显式带 `-s user`，opencode 默认带 `--global`）；命令不在 PATH 的跳过并打印手动片段（opencode 给顶层 `mcp` 格式）。`kimi`、`minimax`、`omp` 安全合并进 `.kimi-code/mcp.json`、`~/.minimax/mcp.json`、`.omp/agent/mcp.json`，先备份到 `.bak-pi-dispatch` 再原子替换。 |
| `--skill`            | 拷 `skills/pi-dispatch-audit/SKILL.md` 到 `~/.agents/skills/pi-dispatch-audit/`（给非 pi 或手动场景）。字节一致跳过，内容不同需 `--force` 才覆盖。                                                                                                                                                                                                                                                                                                                        |
| `--skill-dir <目录>` | 指定 Skill 目标目录（隐含 `--skill`；写入文件固定为 `<目录>/SKILL.md`）。                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--local`            | 用项目级 pi 安装（`-l`）和 claude `-s project`；B 组三家 JSON 宿主因项目级路径未核实而跳过。                                                                                                                                                                                                                                                                                                                                                                              |
| `--dry-run`          | 只打印将执行的命令、软链和文件写入，零写文件、零 spawn 安装。                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--force`            | 替换指向别处的软链、不同的 MCP 条目（CLI 组会先尽力调一次 remove 再 add）和不同的 Skill 拷贝；软链位置是普通文件时永不覆盖。                                                                                                                                                                                                                                                                                                                                              |
| `--help`             | 打印 init 用法并退 0。                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

退出码：全成功或纯跳过退 `0`；有失败项退 `1`（其余目标照常跑完，最后 summary 打印成功、跳过、失败清单与
撤销命令）；旗标或 `--mcp` 取值写错退 `2` 且零写盘。长期软链与 MCP 配置只指向 pi 托管根或全局 npm 包根，
绝不指向 `_npx` 缓存目录。

**`pi install` 之后为什么要跑 `pi-dispatch init --link-cli`：** `pi install` 把包的 bin 放在
`~/.pi/agent/npm/node_modules/.bin`，这个目录通常不在你的 shell `PATH` 里。建一条
`~/.local/bin/pi-dispatch` 指向这个稳定包目录，就能在终端直接敲 `pi-dispatch`。

**三种安装命令不一样：**

- `pi install npm:@goodali/pi-dispatch` 装进 pi 自己的包目录，让 pi 加载派发与审计扩展、`/dispatch` 提示词和
  Skill。要 pi 里的能力用这个。
- `npm install -g @goodali/pi-dispatch` 装进全局 npm 根，并把包的 `bin`（`pi-dispatch`、`session-audit` 等）
  链进全局 npm 的 bin 目录（多数人的 PATH 里已有）。注意 `npm run install` 是另一条命令：它去跑包脚本里名叫
  `install` 的脚本，不是安装依赖。
- `npm install @goodali/pi-dispatch`（不带 `run`）把包作为当前项目依赖装进 `node_modules`，命令在
  `node_modules/.bin/pi-dispatch`，不在全局 PATH 上。

**FAQ：`pi install` 与全局 npm 双装会冲突吗？** 不会。pi 包提供进程内 `session_audit` 工具和 `/audit`，npm
CLI/MCP 给终端和其它宿主提供同一套判定。在 pi 里问当前会话时用原生 `session_audit`（或 `/audit`），不要同时
再调一遍 MCP 的 `audit_session`；在终端或手动 Skill 里走 CLI 或 MCP。双装时 `pi-dispatch init` 也只维护一条
CLI 软链和每个宿主一条 `pi-dispatch` MCP 条目，已一致时重复执行是幂等的。

它不调模型，也不开网络连接，只对已有日志做正则匹配，所以离线审计不花模型 token，也不需要网络。

核对结果会带 note：`self-reported failure`、`no auditable claim`、`report predates last steer`，
另外还有三条中文理由，说明报告里的完成说法在日志里找不到依据时发生了什么。

已知盲区：路径记录只来自写盘工具或 shell 重定向（`>`、`>>`、`tee`）。用 `vim`、IDE 或子代理改的文件
没有执行记录；即使报告内容属实，也会判为 `unverified`。

kimi 另有两处已知盲区：**只读主代理**（子代理 `agents/agent-*` 的读写不算主链执行记录），以及
**wire 1.0 与只有 `context.append_message` 的会话不支持**（退 `2` 并在文案里点名）。

minimax 的 PTC 布局不在子调用上带退出码字段，审计从输出文本反推：`completed` 且输出在场、没有失败信号的子调用记退出码 0。只有三种情况不留下执行记录：输出被换掉（上下文压缩 / 截断）、失败 marker 归属不到这条、命令根本没跑起来（被拦下或取消）。flat 布局里超时（`reason!=exited`）或取消的命令同样没有结构化码，也不留下执行记录。这些都属于**没有观测到证据**，不是判定它在撒谎。CLI 会把「无可核对退出码」的 PTC 命令条数写进 notes，让「没核对」和「没兑现」分得开。

```ts
import { audit } from "@goodali/pi-dispatch/audit";
```

## 它适合谁

> Pi ships with powerful defaults but skips features like sub-agents and plan mode. Ask Pi to
> build what you want, or install a package that does it your way.
> — [pi 官方 README](https://github.com/earendil-works/pi)

pi 自带 `examples/extensions/subagent`，是一份可以拷走改的参考实现：单个子代理、最多 8 个并行
任务（同时跑 4 个），或者一条链。它是示例，不是维护中的包。形状对得上，拷它就行。

这个生态里已经有成熟的包。下面每行写的是那个包最强的一件事，都出自它自己的文档：

- [`pi-subagents`](https://github.com/nicobailon/pi-subagents)：脚本化的多智能体工作流、持久的 missions、可配的 acceptance gate，外加实时任务面板。
- [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents)：Claude Code 风格的命名智能体，用 `@handle` 点名，带队列、中途转向、脚本化工作流与实时面板。
- [`@quintinshaw/pi-dynamic-workflows`](https://github.com/QuintinShaw/pi-dynamic-workflows)：JavaScript 扇出，每个子代理可选模型、带 worktree 隔离与 journaled resume。
- [`pi-better-subagents`](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-subagents)：独立进程跑着，可选的 OS 沙箱（macOS 与 Linux；Linux 需要 Bubblewrap），日志留存、会话可续。

这个包和它们的区别在两个默认值：

|                  | pi-dispatch                         | 一个写死的并发上限       |
| ---------------- | ----------------------------------- | ------------------------ |
| 子代理什么时候等 | 并发名额按可用内存算，扣掉 10% 预留 | 你写下的那个数字         |
| 一次派发回来什么 | 退出码**加上**用执行记录核过的结果  | 退出码加上孩子自己的总结 |

上面这些包也核对交付，方式是跑一条你配置的命令，或者让其他模型投票。pi-dispatch 读的是父方已经观测到的
`edit`、`write` 和命令执行记录，所以不用另配。这是另一种机制，不代表检查更强。

它们在 OS 沙箱、journaled resume、工作流与人格系统、实时界面上更全。需要这些功能就选对应的包。

_包描述是 2026-12-20 对着上游文档核的。上游动得快，用之前自己再确认一遍。_

## 派发的工具

| 工具                  | 作用                                             |
| --------------------- | ------------------------------------------------ |
| `dispatch_task`       | 派一个子代理。`taskDescription` 必填，其余可选。 |
| `dispatch_list`       | 查记录：状态、时长、用量、报告、执行记录。       |
| `dispatch_playbook`   | 重刷、查看、重裁项目经验手册。                   |
| `dispatch_blackboard` | 读本会话的共享黑板。只读。                       |
| `dispatch_config`     | 看 resolved 配置：每个字段、来源、错误。只读。   |
| `dispatch_steer`      | 改在跑孩子的方向。只受理 running。               |
| `dispatch_stop`       | 停任务：排队中的抽掉，在跑的给信号。             |

`dispatch_task` 的可选参数有 `why`、`readOnly`（`strict` 或 `lenient`）、`model`、`thinkingLevel`、
`timeoutMs`、`projectContext`、`allowScripts`、`isolation`、`blackboard`、`category`、
`playbook`、`auditOnComplete`、`dependsOn`、`doneWhen`、`usageBudget`。

`auditOnComplete` 默认 `false`。仅当前会话显式传 `true` 时，`succeeded`/`failed` 且在本任务预期存储路径有非空、未截断
普通 `output.log` 的任务，在既有完成通知投递期间于进程内按 `pi` 格式审计，由审计扩展通过 Pi `message_end`
事件原地增强同一通知，让正常回复内嵌最多 8 张静态 `::orca-visual` 卡；授权只留会话内存（不持久化、恢复不继承）。
取消/失联/截断/缺日志/非普通文件与超出卡数只在原通知附短文字原因；普通与恢复任务不查日志、原文不变。

`thinkingLevel` 覆盖子代理的思考深度。不传时引擎取该模型支持的最低思考档（例如 deepseek-flash 取 `low`）；模型不在目录里就不强加档位，沿用会话默认。显式传值时仍按目录校验，只降不升。

## 配置

两份可选的 JSON，会话开始时读一次：

- `~/.pi/dispatch/config.json`：全局。
- `~/.pi/dispatch/<项目桶>/config.json`：项目桶，按字段覆盖全局。

```json
{
  "version": 1,
  "engine": {
    "stallMs": 300000,
    "maxDepth": 3,
    "terminalKeep": 500,
    "archiveTtlDays": 30,
    "pool": { "reserveRatio": 0.1, "perSeatMinBytes": 536870912, "perSeatMaxRatio": 0.02 }
  },
  "playbook": { "maxEntries": 20, "maxChars": 2000 },
  "read": { "maxChars": 8192, "contextLines": 20 },
  "astEdit": { "enabled": false, "maxFiles": 1000, "maxCharsPerFile": 200000 },
  "writeGate": { "enabled": true },
  "acceptance": { "maxRounds": 1 },
  "defaults": {
    "readOnly": "strict",
    "projectContext": "none",
    "allowScripts": false,
    "timeoutMs": 600000,
    "usageBudget": { "maxUsd": 5 }
  }
}
```

每个字段都可省。`engine`、`playbook`、`read`、`astEdit`、`writeGate`、`acceptance` 几段有代码默认
（`astEdit.enabled` 默认 false，`writeGate.enabled` 默认 true，`acceptance.maxRounds` 默认 1）。`defaults` 段没有
代码默认，里面的值只是示例：派发时字段写了才用，父方自己给的参数仍然优先。未知字段与越界的值一律拒绝：
坏配置直接 fail-closed（不回退默认、不进引擎），但工具照常注册。硬上限写在代码里：
`playbook.maxEntries` ≤ 200、`playbook.maxChars` ≤ 20000、`read.maxChars` ≤ 1000000、`read.contextLines` ≤ 1000、
`astEdit.maxFiles` ≤ 10000、`astEdit.maxCharsPerFile` ≤ 2000000，且 `acceptance.maxRounds` 范围是 0..3。

- `astEdit`（`enabled`、`maxFiles` 默认 1000、`maxCharsPerFile` 默认 200000）控制孩子侧的 `ast_edit` 工具。
  默认关：只有 `astEdit.enabled` 为 true 时孩子才装 `ast_edit`；而 `readOnly: "strict"` 的孩子即使开了
  `astEdit.enabled` 也拿不到 `ast_edit`。
- `writeGate`（`enabled`，默认 true）是孩子侧写后语法校验门。默认对孩子开；要关就写 `writeGate.enabled` 为 false。
  开关经 env 传给子代理（不加新的命令行旗标）。
- `acceptance.maxRounds`（默认 1，范围 0..3）限制父方验收失败后自动返工的最大轮数。`0` 表示只验收、不返工。

### 写配置（`pi-dispatch-config` CLI）

`pi-dispatch-config` 是终端 CLI，不是会话工具：写配置是高权限、低频操作，不让父方/子代理误改。值按 JSON 解析（`300000`、`true`、`{"maxUsd":5}`）。

- `pi-dispatch-config get [--scope global|project] [--project <path>]`：打印某一层的原始配置（不是合并结果）；文件不存在给提示、退 0。
- `pi-dispatch-config set <dotted.field> <jsonValue> [--scope ...] [--project <path>]`：按点路径改一个字段；默认 `global`，`project` 与 playbook CLI 用同一套桶定位。
- `pi-dispatch-config validate [--scope ...] [--project <path>]`：只校验不写，逐字段报 OK，退 0/1。

`version` 不能改。写入前会加载另一层、对整个合并结果校验，通过后写 `<文件>.tmp` 再 rename 落盘，并读回确认字段。目标已存在时先复制成 `<文件>.bak`（覆盖旧 bak）；恢复时把 `<文件>.bak` 拷回 `<文件>`。坏值与未知字段在落盘前拒写。

`usageBudget` 没有默认值：配置里不填就没有预算，只有显式写进配置或传给 `dispatch_task` 才有。

`dispatch_config` 只读：报出每个字段的 resolved 值、来源（global / project / 代码默认）与配置错误，
排障时用它。

## 理由（`why`）

`why` 记录父方想知道的内容：动机、取舍、约束该落在哪一层，都是机器判断不了的部分。

**默认一段。** 写清父方想听的答案：为什么这样实现、放弃了哪些方案、理由是什么。只有确实要
逐条回答时才按行写（每行一个问题或一条判断）；孩子按行作答，顺序对应，答案写在报告的 `why` 段。

**不给**表示本来就没有理由，不存在「漏掉理由」这回事。

**覆盖。** 多行的 `why` 会计数：`whyCoverage` 记问题数、回答数、未答的是第几条。单行的 `why` 没有覆盖
字段，因为一个问题不存在「漏的是哪一条」。记录、终态通知、`dispatch_list`、离线会话审计都看得到它。
同一段文字，在线（引擎定终态）与离线（会话审计）两边必得同一个结论。

**受理时两条提醒。** 两条都只提醒、不拒单：`whyDupCriteria`（同一条判据既在 `why` 又在验收标准里）、
`whyUnverifiedCommands`（`why` 里行内代码或围栏块中的命令没登记成 `verify`）。

**各管一层。** `why` 只装机器判断不了的内容；机器判得了的写验收标准；能自动执行的规则进仓里的检查。

## 验收标准（`doneWhen`）

`doneWhen` 传的是这一单「什么算做完」：逐条判据，每条可带一条验证它的命令。

```json
{
  "taskDescription": "加解析器",
  "doneWhen": [
    { "criterion": "解析器过了单测", "verify": "pnpm test -- parser" },
    { "criterion": "工作区干净" }
  ]
}
```

判据进孩子的 user message（`<pi-dispatch-done-when>` 块），孩子因此知道该跑哪条命令。孩子交回来
后，每条 `verify` 命令都拿**真实的命令执行记录**（父方观测到的退出码）核对，报告里写的内容不算证据。
终态通知逐条回报：跑通（`hit`）、跑了但挂了（`failed`）、压根没跑（`missing`）、执行记录被截断
没法核（`unknown`）。没给 `verify` 的判据报 `manual`：机器核不了，归父方判。

执行记录比对只报事实：不判 pass/fail，也不重跑；没命中的判据怎么办仍由父方决定。

**父方验收与自动返工。** 除了执行记录比对外，孩子成功结束后，如果 `doneWhen` 里至少有一条带 `verify` 命令，
父方引擎自己会（用 shell 跑，不花模型 token）在任务自己的工作目录（worktree 隔离就是那个 worktree，否则
项目根）逐条真跑这些命令，记下退出码与输出尾（最多 2,000 字符）。结果写成记录上的 `acceptance`
（`{ passed, rounds, checks }`），随终态通知回报，也能在 `dispatch_list` 里查到；通知里会写明父方验收过没过。

任一 `verify` 命令失败（退出码非 0、超时或起不来）时，引擎会自动起一个孩子重干同一单：同一个
worktree、同一份 `doneWhen`，user message 里带 `<pi-dispatch-acceptance-feedback>` 失败反馈块（哪条命令失败、
退出码或超时、输出尾）。返工轮数由 `acceptance.maxRounds` 限制（默认 1；`0` 表示只验收不返工，范围 0–3）。全绿时
`acceptance.passed` 为 `true`，原终态语义不变（`status` 仍是 `succeeded`，`doneWhenChecks` 保留）。返工轮数用完
仍有失败时，记下 `acceptance.passed` 为 `false` 并停在终态（退出码为 0 的孩子 `status` 仍是 `succeeded`；验收结论
是单独的事实，不覆盖状态）。不带 `verify` 的判据、没有 `doneWhen` 的单、失败的孩子都不会触发验收或返工。

## 孩子侧代码工具（`ast_edit`）与写后语法门

**写后语法门（默认对孩子开）。** 在孩子进程（`depth > 0`）且 `writeGate.enabled` 开着时，扩展挂 pi 的
`tool_call` 与 `tool_result` 事件。`edit` 和 `write`：调用前记下目标文件的改前内容，成功返回后用 ast-grep 按扩展名
重新 parse；若语法树有 `ERROR` 节点，就把文件回滚（改前不存在就删掉），并把工具结果改写成 `isError` 提示孩子重读
重试。`bash`：调用前对工作目录做一次代码文件快照（只收支持的源码扩展名；跳过隐藏目录、`node_modules` 与 `dist`；
单文件最多 512 KiB、最多 2,000 个文件；超出的跳过并在快照里记 `truncated`），成功返回后重扫对比，只检查新增或内容
变化的代码文件；出语法错误的恢复到快照内容（新建的删掉），并把结果改成 `isError` 提示改用 `edit`。没变化的文件不
parse、被删除的文件不恢复（删除不是语法错误）、`.md` 与 `.json` 这类不支持的扩展名跳过。`ast_edit` 自带写后解析检查。

**`ast_edit`（默认关）。** 设 `astEdit.enabled: true` 后孩子得到基于 ast-grep 的 `ast_edit` AST 结构化重写工具。它是两阶段的：

1. **预览（不落盘）。** 传 `ops`（`{ pat, out }` 列表，用 ast-grep 模式与 `$X` 元变量；`$X` 用命中节点的文本代入，
   `out` 为空串表示删除节点）和 `paths`（工作目录内的文件、目录或 glob；目录之外的拒绝，目录/glob 遵循
   `.gitignore`）。默认只回摘要：每个文件给 `{ path, replaced, samples }`（1–2 条单行 before/after 示例，每行截到约
   160 字符）并受总示例预算约束，因预算省略示例时置 `samplesTruncated`。传 `diff: true` 才额外给行级 diff（变化行
   ±1 行上下文；单文件 2,000 字符、总量 16,000 字符上限，截断标 `…truncated`）。
2. **写盘。** 第二次调用带 `resolve`（一小段理由字符串）。写前工具会重跑同一批 rewrite 并逐文件比对 `replaced`
   计数，不一致就以 `stalePreview` 拒绝且不写任何文件。成功的 `resolve` 返回
   `{ ok, phase: "applied", resolve, writtenCount, replaced }`。

重叠编辑区间（`ambiguous`）、编译失败的 pattern（`pattern-invalid`）、重写后解析失败（`parse-error`）都会在写盘
前拒绝。原样不改的 identity 改写也计入 `replaced`。按扩展名支持 `@ast-grep/napi` 认的语言（JS / TS / TSX 等）。

**TUI 返工计数。** `tui` 模式下，正在返工的任务会在进行中的面板行上带一个简短的 `返工第N轮` 提示（记录上的
`reworkRounds`）。首轮、排队和已结束的任务都不显示这个提示，结束后在 `acceptance.rounds` 里看结果。

## 用量预算（`usageBudget`）

`usageBudget` 是这一单用量的软预算。至少给 `maxUsd`（累计成本，美元）或 `maxTokens`（累计处理过的
token：input + output + cacheRead + cacheWrite，含缓存命中）里的一项。每个上限都必须是正的有限数，
两个都不给会被拒单。推荐用 `maxUsd`。

**软门先行。** 观测到的用量到上限时，先走转向通道给孩子一条收尾指令：停止扩展工作，用现有结果收尾。
正在执行的工具调用照常跑完。

**硬门兜底。** 观测到的用量到上限 × `hardFactor`（默认 2），或软门后过了 `hardGraceMs`（默认 120000 毫秒）
还没交付，就收掉它：先 SIGTERM 再 SIGKILL，`status` 仍是 `canceled`，已经拿到的正文照交。

预算按父方观测到的用量判，不看孩子自报。用量只有请求跑完才知道，所以越线的那一轮已经付过钱，可能超出阈值。
硬门是按观测用量触发的停止阈值，不是花费上限。`hardFactor: 1` 把硬门压在上限本身，不给降级交付的机会。
provider 不报 cost 时 `maxUsd` 按 0 算，只靠美元预算可能不会触发；`maxTokens` 仍然有效，或者换一个报 cost 的 provider。

两条边界：预算在受理时钉死，排队期间改参数不影响这一单；报告通道是 `none` 的派发，预算照判、账照记。

## 依赖（`dependsOn`）

`dependsOn` 填要等的任务编号，这一单等它们。

**受理时拒单**：含未知编号直接拒，不留记录、不占并发名额。只声明真实的数据或文件依赖；互不依赖的活应该
并行派。

**排队等**：依赖没结束就排队。队首被挡住的单子不会挡住后面的，独立任务照常起。

**依赖失败就取消**：依赖终态但不是成功（`failed`、`canceled`、`lost`），这一单转 `canceled`，并写明
是哪条依赖。

**依赖的记录查不到就放行**：编号不在账上了（重启恢复、记录被清走），这一单直接起，不无限等。

## 隔离与黑板

两个都默认关。都关着时，记录、argv、孩子的工具表和磁盘目录跟一次普通派发完全一致。

**`isolation: "worktree"`** 把子代理放进独立 git worktree，干净检出。三条代价：检出里没有
`node_modules`，要跑测试得自己装依赖；子代理必须自己 commit，父方不代提交；merge 归父方：
review 完自己 `git merge --ff-only pi-dispatch/<taskId>`，然后移除 worktree、删分支。不在 git
仓库里会被拒绝，不留记录。**隔离不等于沙箱**：它隔离工作目录，不隔离网络、进程和主目录。

**`blackboard: true`** 给本会话的子代理一块共享板，可以读也可以写，父方用 `dispatch_blackboard`
读。**板上的话都不可信**：每条消息带 `trust=unverified`，文件里自报的信任不认。当线索看，别当
事实。作者戳是工具契约，不是安全边界。`readOnly: "strict"` 的孩子照样能读写这块板。只有一个
孩子时没人交换，这块板只是噪音。

## 派发的边界

- **转向等当前工具执行完才送达。** 正在运行的长工具不会被打断，消息要等当前工具批次跑完才进上下文。`sent`
  只表示写进了信箱。送达另有状态记录：`queued`、`delivered`、`seen`、`undelivered`。
- **最后一次 `turn_end` 之后写进去的转向永远送不到。** 子代理退出即结束，不重放。父方看到
  `undelivered`，要补就重新派。
- **报告可能早于最后一次转向。** 工具通道的报告比最后一次送达的转向还早时，记录标为过期，
  失去小窗资格。
- **一次性宿主没有插话窗口。** `print` 和 `json` 里父方阻塞在 `dispatch_task`，转向只在 `rpc`
  和 `tui` 有意义。
- **通知在 turn 边界投递。** 长驻宿主的完成通知要等到**下一个** turn 才到模型眼前。turn N 结束
  时完成的孩子，最早 turn N+1 才被看到。
- **同步等待可能很长。** `print` 和 `json` 里父方的工具调用会一直挂着，直到孩子跑完。有
  `timeoutMs` 和卡住判定兜底。
- **并发名额为 0 时直接返回。** 资源紧张时 `seatCap` 是 0，这个进程里没有子代理能跑完并腾出名额，
  所以返回 "machine is too tight"，不让父方挂死。
- **`readOnly: "strict"` 不是沙箱。** 它挡写，不挡读。

## Freehand 外部执行体开关（beta）

第一期可以把派发后端从 pi 子代理切到外部 Freehand 运行时（`freehand -p - --json`）。它跑的是独立的
Freehand 智能体进程：用自己的配置、默认模型、登录态和工具循环干活，pi-dispatch 负责排队、座位、worktree、超时、停止、收据核对与验收。
开关 OFF（默认）时行为与旧版完全一致。

**开关由人掌握，模型不能拨。** `DISPATCH_TASK_SCHEMA` 不加 `target` 参数，`dispatch_config` 保持只读。

- 持久默认写配置里的 `freehand.enabled`（默认 `false`）。全局 `~/.pi/dispatch/config.json` 或项目桶配置都可设这个布尔值；`executable`、`maxConcurrent`、`envAllow` 等执行定义只准写全局配置。
- 会话内用斜杠命令 `/freehand on`、`/freehand off`、`/freehand status`（无参等价 `status`）切换本会话覆盖，立即刷新底部状态，不写配置文件。`/new`、`/resume`、`/fork` 新会话回到配置默认。
- 也可以在终端用现成 CLI 改持久配置，例如 `pi-dispatch-config set freehand.enabled true`（随后用 `pi-dispatch-config validate` 校验）。
- 需要机器上已安装 Freehand CLI（probe 会检查 `--version` / `--help`；pi-dispatch 不自动安装它，也不花模型钱做 probe）。

**后端三种去向。**

1. 开关 OFF：派 pi，走原有子代理通道。
2. 开关 ON 且 Freehand 本体预检通过：派 Freehand。
3. 开关 ON 但 Freehand 本体预检异常：**自动降级 pi，并把原始参数一个不跳地交给 pi 执行**（例如 strict 只读或预算仍由 pi 原生执行）。

「本体预检异常」只指 Freehand 自身不可用：可执行文件缺失/不可执行、`--version`/`--help` 探测超时或失败或缺旗标、Freehand `config.json` 损坏或 `model` 为空、配置的 `http://127.0.0.1` / `http://localhost` 端口 TCP 连不上（本地模型服务没起）。探测带缓存与并发复用，单次预检不超过 4 秒。

以下情况**不降级**：Freehand 并发槽（`maxConcurrent`，默认 2）满时正常排队；预检通过、Freehand 开跑后失败时如实落失败，不自动重派 pi（避免重复改文件）。任务本身的非法输入（空/超长/NUL、未知 `dependsOn`、坏 `doneWhen` 形状、非 git 仓要求 `worktree`）照旧拒单，不留记录。

**不合适的参数直接跳过（继续派 Freehand，绝不因此降级 pi）。** 固定顺序跳过以下 7 个可选参数：

- `readOnly` 为 `strict` 时跳过（黄字明确提示将以可写模式运行）；`lenient` 不跳过。
- `projectContext` 为 `none` 时跳过（按 Freehand 默认加载上下文）；`auto` 不跳过。
- `allowScripts` 为 `true` 时跳过（pi 的 codemode 专属，Freehand 没有对应机制）。
- `blackboard` 为 `true` 时跳过（不建共享黑板）。
- 合法的 `usageBudget`（带 `maxUsd`/`maxTokens`）跳过（Freehand 只在结束时才报用量，运行中做不了预算门；预算值域畸形的预算仍由通用预算闸拒单）。
- `thinkingLevel` 只在能精确映射时传 `--effort`（`off→none` 与 `low`/`medium`/`high`/`xhigh`/`max` 同名）；`minimal` 等无对应档的值跳过。
- `model` 末尾带 pi 的 `:thinking` 档位后缀（如 `:high`）时跳过整个 `model`（用 Freehand 自身默认模型）；普通模型串原样传 `--model`，未传时不回落父 pi 的会话模型。

被跳过的参数名写进记录的可选字段 `skippedParams`，不进 argv/prompt，也不生成假预算回执；派发工具返回里也会给模型一行简短说明，提醒模型这些保护没生效。

**TUI 显示与黄色提示。**

- 开关 ON 时底部 footer 恒显示 `freehand（beta）`（Freehand 异常降级期间显示 `freehand（beta） · 异常降级 pi`，仍含 `freehand（beta）`）；开关 OFF 时清掉。
- 发生参数跳过或本体异常降级时，用宿主 `warning` 通知在 TUI 聊天区画一句主题黄色提示（`Warning: ...` 行持久保留可回看，同签名 5 秒内合并节流），同时在在飞 widget 里画一行同样用 `theme` 警告色染黄的提示行（严格计入 10 行预算，跑完后 widget 照常清掉）。
- 参数跳过的黄字一句话不超过 160 字符，且始终保留风险词「可写模式」（跳了 strict）与「无 token/USD 预算上限」（跳了预算）。

### /freehand 回查与回滚命令（快照 Diff / Review / Undo）

任务在 Freehand 运行期间，Freehand 会把回合前后的文件快照写进自己的影子 Git 仓；终态时解析器接住 `session` 事件的 `path`（会话目录），引擎在终态把当时的检查点锚 `freehandSnapshot`（`sessionDir` / `commit` / `end` / `entryCount`）钉进记录并落盘（没有有效检查点或只读零检查点未钉锚时不编造）。以下命令全部只由**人**在斜杠命令层触发，模型没有调 Undo 的工具或参数：

- `/freehand diff <taskId> [path] [--now]`：默认查看该任务**当时回合 `commit→end`** 的快照内 diff（默认**不是**比当前工作目录），支持可选相对路径过滤；加 `--now`（可放在路径前或后）则比「**回合结束快照 `end` → 当前工作目录实时状态**」，反映回合结束后的后续改动：包含磁盘新出现且未被 `.gitignore` 忽略的常规文件（只读 `git ls-files --others --exclude-standard` 枚举），仍排除 `left_out` 与 `.gitignore` 忽略项；磁盘上的符号链接/目录等特殊形态不当普通文件跟随读取（防越界），影子 git 全程只读（不写 index、不 `hash-object -w`、不用 `--no-index`）。返回文本首行标注「【实时对比：回合结束快照 end → 当前工作目录（含回合结束后的改动，非回合纯净 diff）】」，patch 同样按 `maxChars` 码点截断。完整 patch 写到系统临时目录下权限 `0700` 的私有目录里的 `.patch` 文件（文件权限 `0600`），回查文本给出该文件路径。
- `/freehand review [taskId]`：出**快照审查**卡，三态分明：`快照内改动 N 个文件`、`快照覆盖范围内 0 文件改动（只读或未改快照内文件）`、`快照回查不可用：<原因>`（如索引缺失/损坏、检查点失效；缺检查点/坏索引绝不误报成「0 文件改动」）。卡片说明是「基于 Freehand 快照的文件变更对账」，不给 `verified` 式自述判词；原因里的绝对路径与控制/双向字符会被清洗。带 `taskId`（支持 ≥4 位唯一前缀）直接查；不带 `taskId` 且宿主支持选择（`hasUI` 且有 `ui.select`）时弹出最近终态 Freehand 任务列表，非交互环境提示显式传 `taskId`。
- `/freehand undo <taskId> [confirm]`：先给预览——列出将恢复（`write`）与将移除（`delete`）的文件清单（最多列 20 条，其余计数），并附三条诚实边界。带 `confirm`（或 `--yes`）直接执行；不带 `confirm` 时交互 UI 弹选择菜单（`确认恢复这些文件` / `取消`），非交互环境**不擅自执行**，只输出预览与加 `confirm` 的提示。成功后写入 `undone` 回执（`source: "human"`，记录回滚时刻与恢复/移除文件列表）并在 `dispatch_list` 条件展示；**不改写**历史 `deliverable` / `acceptance` 判词。同一任务第二次 Undo 会因 `already-undone` 拒绝（幂等防连点撤两轮）。
  - 执行安全策略：保守整文件一致（回合后目标文件被用户改过、类型变成目录/软链、或本回合删除的文件在磁盘上重现 → 整单拒绝、**0 文件改动**）；左清单 `left out`（如原本被 `.gitignore` 忽略的 `secret.env` 中途出现在 diff 新增里）绝不按新增文件删除；检查点锚 `expectedCommit/End/EntryCount` 匹配；同目录会话重叠拒绝；`inFlight` 进程内互斥与影子仓锁；临时备份 + 写后哈希复核 + `snapshots.json` 原文 CAS 比对 + 失败补偿回滚；永不 `force`、永不执行 `git checkout/reset/clean` 等写仓库命令。
  - 回滚边界：**只恢复工作区文件到回合前，不回滚项目 Git 分支已存在的 commit**；`worktree` 任务若已把分支合并进主仓，主仓提交不会被撤回。`.gitignore` 忽略项、`node_modules`、大文件或快照超时未入库的文件不在恢复范围内（Freehand 默认跳过 >10MB 文件）；检查点受 Freehand 30 天 / 100 条保留与 `freehand gc` 限制。
- **展示与 `auditOnComplete` 边界**：回查/回滚结果以持久自定义消息（`customType: "freehand-review"`，`triggerTurn: false`，不唤醒模型回合）展示，并给一行简短 notify；不支持 `sendMessage` 时回退到短 widget。`auditOnComplete: true` 在 Freehand 上**不再跳过**，而是触发快照审查：`succeeded`/`failed` 终态在 TUI / 非 Orca 完成通知正文附快照审查摘要，Orca 原生会话生成快照审查卡页并附 `::orca-visual`（`canceled`/`lost` 跳过；已 `undone` 的任务标注「该单文件已被 Undo」）；降级 pi 的任务仍走 pi 原生日志审计卡；手动仍可用 `/freehand review` 与 `/freehand diff`。`auditOnComplete` 授权仍只在当前会话内存、不落 `TaskRecord`。模型想看完整 diff 可读取回查卡给出的 `.patch` 文件路径，想知道是否回过滚可查 `dispatch_list` 里的 `undone`。

**能力边界与收据诚实（Freehand 与 pi 子代理的差异）。**

- **不支持运行中转向**：一次性进程读完 stdin 就关输入流，对它调 `dispatch_steer` 会明确失败（`/steer` 候选列表也不含它）；转向只适用于 pi 目标。
- **文件回滚走人类 `/freehand undo`**：模型不能调 Undo；但人可以用 `/freehand undo <taskId>` 把 Freehand 快照覆盖范围内的工作区文件回滚到回合前（不回滚 git commit、不改历史判词，详见上一小节）。
- **不收窄只读**：`strict` 被跳过意味着 Freehand 可以写文件，敏感任务请用 `isolation: "worktree"` 隔离并由父方 review。
- **不支持自动返工**：父方 verify 验收与 `doneWhen` 收据核对照常跑并写 `acceptance`，但验收失败不自动返工（`maxRounds` 恒为 0）；playbook 默认不注入（显式 `playbook: true` 才注入）。
- **退出码 0 不等于完成**：Freehand 的 `stopped_max_cost`、`stopped_max_turns`、`stopped_refusal` 进程退出码也是 0；pi-dispatch 以 `result.status` 为准，只有 `done` 才走正常成功路径。
- **收据来源**：bash 退出码解析自 harness 固定尾标，钩子/参数拦截未执行的命令不记出勤；写路径在命令整体 exit 0 时按与 pi 相同的重定向归因。`result.usage` 里的输入数含缓存，账本映射时减去 `cached` 与 `cache_write` 防重复计；`cost_usd` 在模型组无单价时可能静默为 0，默认不写进账本（profile `trustCostUsd` 可开）。
- **目录信任**：worktree 新路径若在 Freehand 中未被 `trusted`，Freehand 不弹窗、只跳过项目 AGENTS.md 与项目技能（用户个人 AGENTS.md 仍加载）。pi-dispatch 不替用户改 Freehand 信任配置；这种情况在 `projectInstructionsApplied: false`、`dispatch_list` 和终态通知里如实提示，不触发降级 pi。
- **停止与重启清理**：Freehand 的 bash 各自跑在独立新会话里，停止先给 Freehand 直接 pid 发 SIGINT 让它自清理当前命令，宽限后按进程树清单强杀剩余后代；`ownedProcess` 落盘后重启会核验进程身份清理孤儿并标 `lost`。原始流脱敏落 `trace.jsonl` 供复查，`dispatch_read` 直接读交付正文。
- **手动真机验收入口**（花模型钱，不进默认测试）：`pnpm build` 后用 `pnpm test:mode` 跑默认模式腿、`pnpm test:mode --suite fh-switch` 跑开关四场景（真 pty/pyte 黄字核对，缺 pyte 非零退出不假绿）、`pnpm test:mode --suite blind-route` 跑盲测 A（路由盲核对）或 `pnpm test:mode --suite blind-ab` 跑盲测 B（pi 与 Freehand 匿名 A/B 对照）。

## 文档

- [`docs/spec/core-spec.html`](./docs/spec/core-spec.html)：设计与交付结果核对规则
- [`GLOSSARY.md`](./GLOSSARY.md)：任务记录、执行记录和规格里用到的术语
- [`CHANGELOG.md`](./CHANGELOG.md)：0.7.0 起的英文说明
- [`CHANGELOG.zh-CN.md`](./CHANGELOG.zh-CN.md)：全部中文历史，含 0.7.0 起
- [`CONTRIBUTING.md`](./CONTRIBUTING.md)：构建、测试和破坏点纪律
- [`AGENTS.md`](./AGENTS.md)：给编码智能体的工作说明
- [`workflows/release.md`](./workflows/release.md)：发版流程

## 许可证

MIT，见 [LICENSE](./LICENSE)。
