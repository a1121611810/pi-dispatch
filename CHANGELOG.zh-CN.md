# 变更记录

本文件记录 pi-dispatch 的重要变更。0.7.0 起的版本有英文版，见 [CHANGELOG.md](./CHANGELOG.md)。

格式按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号按
[语义化版本](https://semver.org/lang/zh-CN/)。

## [0.18.0] - 2026-12-31

#### 新增

- 现在可以把派发改派给外部 Freehand 运行时（`freehand -p - --json`）的 beta 后端，替代 pi 子代理。开关默认关闭，模型工具不能拨动开关。运行 `/freehand on`、`/freehand off` 或 `/freehand status`（不带参数等同 `/freehand`）可切换当前会话覆盖，不改写配置；`/new`、`/resume`、`/fork` 新会话回到配置默认值。要设持久默认，运行 `pi-dispatch-config set freehand.enabled true` 并用 `pi-dispatch-config validate` 校验。
- 开关打开且预检通过时，Freehand 以独立进程运行，使用自己的配置、模型、登录态与工具循环，排队、座位、worktree、超时、停止和收据核对仍由 pi-dispatch 负责。预检在 4 秒内检查 Freehand 二进制、配置模型与本地回环端口；若 Freehand 本体不可用或异常，任务降级给 pi 并原样保留全部原始参数，strict 只读和预算等保护仍由 pi 原生执行。Freehand 并发槽满时正常排队，不触发降级。Freehand 启动后失败则任务如实判失败，不会重派给 pi，避免重复改文件。
- Freehand 路径会跳过七个不支持的修饰参数，而不是改派 pi：strict `readOnly`、设为 `none` 的 `projectContext`、`allowScripts`、`blackboard`、合法的 `usageBudget`、没有对应档位的 `thinkingLevel`（如 `minimal`），以及末尾带 pi 思考后缀（如 `:high`）的 `model`。跳过 strict 只读后 Freehand 可以写文件，跳过预算后不再受 token 与 USD 上限约束，因此黄色提示会保留这两条风险提醒并控制在 160 字符内。被跳过的名字记进 `skippedParams`，在工具返回给模型的一行短说明里写明，并在一条提示里告诉你；预算值域畸形等非法输入仍然拒单，不靠跳过放行。
- Freehand 任务不支持运行中转向（调用 `dispatch_steer` 会明确失败，也不出现在 `/steer` 候选里），验收失败也不会自动返工（`maxRounds` 恒为 0）。进程退出码 0 本身不代表完成：只有 `done` 结果状态才算正常成功，`stopped_max_cost`、`stopped_max_turns` 或 `stopped_refusal` 都不会被判成完成。开关打开时 TUI 底部显示 `freehand（beta）`，降级到 pi 期间也保留这个标识。
- 新增两条只供人使用的斜杠命令读取 Freehand 的回合快照，模型没有调用它们的工具。`/freehand diff <taskId>` 查看该回合的快照内 diff 而不是当前目录，支持可选相对路径过滤，并把完整 patch 写到私有 `.patch` 文件后在输出里给出路径。加 `--now`（即 `/freehand diff <taskId> --now`）则比回合结束快照与当前目录的实时状态，并在输出首行标注为实时对比；`.gitignore` 忽略项与 Freehand 未纳入快照的路径仍排除在外。`/freehand review [taskId]` 出快照审查卡，分三种状态：快照内 N 个文件有改动、快照覆盖范围内 0 改动，或附清洗后原因的不可用。索引或快照缺失、损坏绝不会报成 0 改动，卡片也不给 `verified` 判词。
- `/freehand undo <taskId>` 先预览要恢复或移除的快照内文件，只有传了 `confirm`（或 `--yes`）、在确认菜单里确认，或在非交互环境补 `confirm` 才执行，绝不擅自运行。它只恢复工作区文件，不回滚 Git 提交、不改写之前的验收判词；gitignore 忽略项、Freehand 默认跳过的超过 10 MB 大文件，以及 Freehand 未纳入快照的路径都不在恢复范围。若目标文件在回合后被改过、类型改变，或回合里删掉的文件又出现，整单拒绝且 0 文件改动。成功后写入 `undone` 回执（来源为 human）并在 `dispatch_list` 展示，同一任务第二次 Undo 会被拒绝。Undo 触及不到超出 Freehand 30 天或 100 条保留期的快照，已合入主仓的 worktree 分支提交也不会撤回。
- Freehand 任务传 `auditOnComplete: true` 现在触发快照审查，不再跳过。对 `succeeded` 和 `failed` 任务，TUI 与非 Orca 的完成通知会附上紧凑快照摘要，Orca 原生会话会生成静态卡页，失败任务的半成品改动也能看到，已 Undo 的任务会标注已回滚。`canceled` 和 `lost` 任务跳过并给简短原因。降级给 pi 的任务仍走 pi 原生日志审计卡，授权仍只留在当前会话内存。

#### 修复

- Freehand 预检预算超时和停止宽限计时器现在会保持活动直到触发或正常结束，不再被运行时提前放掉，因此卡住的预检会按预算超时返回，剩余子进程在强制清理前也能走完完整宽限期。

## [0.17.0] - 2026-12-30

#### 修复

- `dispatch_task` 的 `readOnly: "strict"` 现在能挡住以前会漏过去的写入。strict 的 `--tools` 名单不再包含 `ast_edit`（仍保留 `child_progress`），孩子环境即使在 `astEdit.enabled` 开启时也会强制关掉 `ast_edit`，strict 孩子既不注册 `ast_edit`，也不允许它预览或写盘。孩子侧的 `tool_call` 守卫还会在 strict 模式拦截 `edit`、`write` 和 `bash`，包括脚本工具发起的嵌套调用；非 strict 孩子会丢掉继承来的 strict 标记，其余行为不变。
- 主动叫停运行中的孩子后，若孩子响应停止并正常退出，现在记为 `canceled` 而不是 `succeeded`；手动叫停、预算硬门停止和超时停止都按此处理。若孩子在收到停止前已经以退出码 0 结束，任务保持 `succeeded`、不残留停止理由，也不会再被补发终止信号。取消意图随任务记录落盘，恢复后依然按 `canceled` 计。重启恢复时，原宿主已死且没有退出证据的旧停止中记录标为 `lost`，绝不会误报 `succeeded`。
- 会话审计不再让两类误导输入通过。Claude 的 `Bash` 结果带 `is_error` 时，正文以 `Exit code 0` 或 `Exit code 00` 开头不再产出可信的退出码 0 收据，非零退出码仍保留，失败的编辑或写入调用也不产出改文件收据。报告里的相对路径自述改为按会话的绝对 `cwd`（`--cwd` 只作兜底）解析，归一后必须与收据路径精确相等，不再凭相同结尾冒领；会话缺少 `cwd` 或它不是绝对路径时，同样不能靠后缀匹配通过。

## [0.16.0] - 2026-12-29

#### 新增

- 子代理可以调用 `child_progress` 工具，用 `title`（1–80 个字符）和 `body`（1–600 个字符）报告里程碑、卡点或计划变化。工具本身只回确认；父方会把这次调用和孩子日志里跑成功的结果配对后才上报进展，失败的调用和还没跑完的调用都不会显示。strict 只读模式的 `--tools` 白名单包含该工具。连续内容相同的卡片会被跳过；同一个孩子除首条外，卡片之间至少隔 15 秒，每个子代理最多 12 张、每次会话最多 200 张。被丢弃的更新不会影响任务成败或叫停子代理。清洗会去掉 ANSI 序列和换行、制表符以外的控制字符。
- 在交互式 `tui` 会话里，运行中子代理的最新进展显示在固定区域：位于输入框上方、派单状态 widget 上方，标题行以 `进展:` 开头，紧接标题和可选的淡化任务短标，不单独印出原始任务编号。正文按终端宽度折行，续行缩进两列且不截断；卡片只在固定区域显示，不会同时刷进聊天记录。任务结束或切换会话时该区域立即清除；原有派单状态面板和完成通知的行为不变。
- 进展仍以普通 custom 条目 `dispatch:progress` 写进会话日志，重新打开或恢复会话时在聊天记录里回放。这类条目不进入模型上下文，也不会触发新的模型回合。只有交互式 `tui` 模式写入；`rpc`、`print` 和 `json` 不写。把 `progressUpdates` 设为 false 会同时关掉实时固定区域和进展条目，孩子仍可使用上报工具。要在全局关闭，运行 `pi-dispatch-config set progressUpdates false`。

#### 变更

- 改写 `/steer` 的命令说明以及无运行任务、未知选项、输入为空时的提示文案，并把中英文 README 散文里的术语换成普通开发者熟悉的说法。

## [0.15.0] - 2026-12-26

#### 新增

- 在 Orca 原生会话里，`/audit` 审计成功且能生成静态 HTML 卡时，会唤起当前助手一次，让正常回复随之内嵌出卡；这次唤起可能额外发起一次模型请求。若聊天视觉目录缺失、不可信或不可写，或审计、预生成卡片失败，则只发一次原有代码块文字、不唤起助手。用法提示仍为代码块；`/audit clear` 为静默无操作（无常驻面板可清）。TUI 与非 Orca RPC 宿主保持原有 widget，也不改动 Orca 宿主文件。
- `dispatch_task` 新增可选参数 `auditOnComplete`，默认 `false`。仅当前会话显式传 `true` 时，状态为 `succeeded` 或 `failed`、且在预期任务路径有本任务自己非空未截断日志的任务，会在既有完成通知期间于进程内审计，让正常回复内嵌最多 8 张静态卡；授权只留会话内存，不持久化、恢复不继承。普通与恢复任务不审计，通知原文不变；取消、失联、截断、缺日志或超出卡数只在原通知附一条简短原因。
- `/steer` 的反馈在 Orca 原生会话下改为只读卡片显示、不唤起助手（该宿主会丢弃原有提示）；TUI 与非 Orca RPC 宿主行为不变。斜杠命令必须经 RPC `prompt` 通道发送，经 RPC `steer` 通道发斜杠文本不会执行扩展命令。

#### 修复

- 审计卡在展示前会遮盖日志文字里的整段绝对路径，包括紧挨中文字符的路径与 UNC 路径。

## [0.14.0] - 2026-12-24

#### 新增

- 四个会话日志审计入口现在共用同一套判定引擎。CLI `pi-dispatch audit` 与 `session-audit` 保留纯文本、判词卡与 `--json` 输出。用 pi 安装本包还会加载 `session_audit` 工具与 `/audit` 命令（用 `/audit clear` 清面板）。`pi-dispatch mcp` 启动 stdio MCP server 暴露 `audit_session` 给非 pi 宿主，手动 `/skill:pi-dispatch-audit` skill 固定走带 `--plain` 的 CLI 并汇报一行 `来源`。在 pi 内优先用原生 `session_audit` 而非 MCP 的 `audit_session`；MCP 工具只在退出 `2` 时标 `isError`，判 `unverified` 时不标。
- `pi-dispatch init` 以非交互方式配好接线：`PATH` 上有 `pi` 时通过 `pi install` 安装 pi 插件并把软链指到该 pi 托管包，没有 `pi` 时指到全局 npm 包根。它建立 `~/.local/bin/pi-dispatch` 让 CLI 能在 `PATH` 上直接敲（pi 托管包的 bin 目录常常不在 `PATH`），并支持 `--link-cli`、`--mcp`、`--skill`、`--skill-dir`、`--local`、`--dry-run` 与 `--force`。`--mcp` 覆盖 7 个宿主（`pi`、`claude`、`codex`、`opencode` 走官方 `mcp add`，`kimi`、`minimax`、`omp` 走安全 JSON 合并），绝不把软链或配置写进 `_npx` 缓存目录。

#### 变更

- `session-audit` 与 `pi-dispatch audit` 的 `--format` 现在可省略，默认 `auto`。给了文件时试跑候选格式并审唯一可解析的那一种；若多种格式解析出冲突的事件形状则退出 `2` 并列出候选格式供 `--format` 显式指定。没给文件时 `auto` 按 mtime 从新到旧依次尝试各格式最新会话（排除 `pi`）直到有一份能解析。显式传 `--format` 保持原有行为与退出码。

#### 修复

- 省略 `<file>` 时对 `pi-session` 的自动发现现在只搜当前项目桶目录（位于 `~/.pi/agent/sessions` 下，按 `--cwd` 或当前目录生成），不再扫全局会话目录。分桶不存在时退出 `2`，不会再误审别的项目里更新的会话。

## [0.13.0] - 2026-12-24

#### 新增

- `session-audit` 或 `pi-dispatch audit` 省略 `<file>` 时自动发现最近会话：`--format codex|claude|pi-session|kimi|minimax|omp` 在主目录下按 mtime 选对应格式的最新会话，`opencode` 用默认库并自动补 `--session latest`，选中来源会作为备注出现在纯文本、判词卡和 `--json` 输出里。`pi-dispatch audit` 把参数原样透传给独立的 `session-audit` CLI；无文件的 `--format pi` 退 `2` 并提示改用 `--format pi-session`。显式传路径保持原行为，不追加来源备注。

## [0.12.0] - 2026-12-23

#### 新增

- `pi-dispatch demo`：零配置的首次运行命令，不调模型，也不联网。它把两份内置样例日志交给审计引擎，一屏对比两份报告：一份老实交付，自述都能在收据里对上；一份声称改了 lexer、`pnpm test` 通过，而收据里只有一次 parser 写入和 `pnpm lint`，判词是 `UNVERIFIED`。`--case both|liar|honest` 选样张；`--theme dark|light`、`--width 48..100`、`--color`/`--no-color` 调排版与颜色；`--json` 把真实审计结果原样输出给脚本和 CI。成功退出 `0`，用法错误退出 `2`。
- `session-audit` 的判词卡在终端里默认开启：顶部是判词横幅，下面逐条列出自述与收据的 ✓/✗、对不上的原因和收据。管道或重定向输出仍是原来的纯文本格式。`--card` 强制画卡，`--plain` 强制旧格式；`--color`/`--no-color`、`--theme dark|light`、`--width 48..100` 控制颜色、深浅主题和宽度；`--all` 展开全部自述与收据（默认各显示前 8 条）。`--json` 的记录格式不变，退出码也不变。终端窄于 48 列时，判词卡去掉边框并折行，不丢判词。每条自述保留声称强度（`ran` 声称跑过，`passed` 声称跑通），工具自述按工具调用收据核对，日志里的控制字符会转义后显示。
- 随包安装的 `/dispatch` 提示词模板，作为 pi 提示词注册。它教模型怎么调 `dispatch_task`、记下 `taskId`、处理被拒、同步返回和异步在跑三种结果，记录只给产出路径时用工具读出答案，以及按记录汇报 `deliverable` 和 `acceptance`。

#### 变更

- 整组完成说法（如 `全部通过`、`both passed`）现在落到同一句里点名的每一条命令，不再只绑最后一条。
- `session-audit` 参数写错时，现在直接点名出错的选项，并提示看 `--help` 和示例，不再整页打印用法；退出码仍是 `2`。
- 英文和中文 README 的开头改为一屏说清 pi-dispatch 是什么、有什么优势、有哪些限制，并都写明 `v0.12.0` 的安装方式、demo 和 `/dispatch` 提示词。

#### 修复

- Claude 日志里失败的写入、编辑工具调用（`is_error`）不再算路径收据，失败的编辑不能再兑现「改了某个文件」的自述。

## [0.11.0] - 2026-12-22

#### 新增

- 孩子侧 `ast_edit` 工具（基于 `@ast-grep/napi` 的 AST 结构化重写）。只有 `astEdit.enabled` 为 true（默认 false）时才在孩子进程里注册，开关与上限经环境变量从配置传给孩子。pattern 用 ast-grep 语法与 `$X` 元变量（用命中节点文本代入），`out` 为空串表示删除节点。两阶段执行：第一次调用只预览、不落盘（每文件摘要带 1–2 条单行前后对照示例，单行截长与总量都有预算；传 `diff: true` 才给有单文件与总量上限的行级 diff），第二次带 `resolve` 才写盘——写前重跑同一批改写并逐文件比对 `replaced` 计数，不一致报 `stalePreview` 拒绝。区间重叠（`ambiguous`）、非法 pattern（`pattern-invalid`）与写后解析失败（`parse-error`）都会在写盘前拒绝；目标解析遵循 `.gitignore`、拒绝越出工作目录的路径，并有 `maxFiles` 上限。`ast_edit` 调用也产路径收据，并留在 `strict` 只读档的 `--tools` 白名单里。
- 孩子侧写后语法校验门（`writeGate.enabled`，默认 true），只对 `depth > 0` 的孩子挂载，开关经环境变量传递：对 `edit` 与 `write`，调用前记下原内容、成功返回后 parse 写出文件，ast-grep 报语法错误时回滚（新建的文件删掉）并把结果改成 `isError`。对 `bash`，命令前快照代码文件（跳过隐藏目录、`node_modules` 与 `dist`，带单文件大小与文件数上限并在快照里记 `truncated`），成功返回后重扫，把新写或改动的坏语法文件回滚，未变化的文件和删除不动。发生回滚都把结果改写成带说明的 `isError`。
- 父方验收与自动返工：孩子以退出码 0 结束后，若 `doneWhen` 至少有一条带 `verify` 命令，引擎自己用 shell（不花模型 token）在任务工作目录（隔离时是 worktree，否则项目根）逐条实跑，把退出码与截尾输出写成 `acceptance`（`{ passed, rounds, checks }`）记在记录、结果、列表与终态通知里。失败就针对同一单、同一 worktree、同一 `doneWhen` 再起一个孩子，user message 带失败反馈块；返工上限由配置 `acceptance.maxRounds` 控制（默认 1，范围 0..3；`0` 表示只验收不返工）。
- TUI 在飞面板在返工轮进行中时给正在跑的任务加简短提示 `返工第N轮`（取自记录的 `reworkRounds`）；终态的 `acceptance.rounds` 字段口径不变。

#### 变更

- `doneWhen` 不再只是收据比对：基于命令收据的 `doneWhenChecks` 报告保持原样、仍然只报事实，但在成功且有 `verify` 命令的任务上，父方会额外实跑验收并可能自动返工（见上）。没有 `verify` 命令的判据、没有 `doneWhen` 的任务和失败的孩子不受影响。

## [0.10.0] - 2026-12-21

### 新增

- 显式配置文件：全局用 `~/.pi/dispatch/config.json`，项目用项目桶里的 `config.json`。项目值按字段覆盖全局值，嵌套对象也按字段合并；未知键与越界值会被拒绝，文件不存在就用内置默认值。坏配置采用失败关闭：`dispatch_task` 直接拒绝，不静默回退。
- 可配项覆盖引擎限制（`stallMs`、`maxDepth`、`terminalKeep`、`archiveTtlDays`）、座位池比例（`reserveRatio`、`perSeatMinBytes`、`perSeatMaxRatio`）、派发默认值（`readOnly`、`projectContext`、`allowScripts`、`timeoutMs`、`usageBudget`）、playbook 上限（`maxEntries`、`maxChars`）和 `dispatch_read` 默认值（`maxChars`、`contextLines`）。`usageBudget` 不填就不设预算。
- 新增 `pi-dispatch-config` 命令行工具，提供 `get`、`set`、`validate` 三个子命令。写入前先校验合并后的配置，先留一份 `.bak` 备份，再经同目录临时文件重命名替换，最后读回核对写入值；`version` 不能改，未知键会被拒绝。
- 新增只读工具 `dispatch_config`，列出每个已配置字段的值以及来源（全局文件、项目文件或内置默认），配置非法时把错误一并列出。
- `dispatch_playbook` 的 refresh 与 prune 现在按配置的 playbook 上限执行，playbook 命令行也读同一份配置。

## [0.9.1] - 2026-12-19

### 修复

- `why` 拆行（`whyLines`）现在把字面 `\n`（反斜杠 + `n`）也当换行，与真实换行同权。行内代码与围栏代码块里的字面 `\n` 仍是内容、不拆行；存进记录的 `why` 原文不变。`whyCoverage`、离线会话审计与 `whyDupCriteria` 继续共用这一份拆行实现。

## [0.9.0] - 2026-12-19

### 新增

- `dispatch_task` 支持 `doneWhen`：逐条验收判据，每条可带一条 `verify` 验证命令。判据进孩子的 user message（`<pi-dispatch-done-when>` 块）；孩子交回来后，逐条核验结果随终态通知回报，拿**父方观测到的真实命令收据**（退出码）核对，不看孩子的自述：跑通（`hit`）、跑了但挂（`failed`）、没跑（`missing`）、收据被截断没法核（`unknown`），没给验证命令的判据报 `manual`。只报事实——不判 pass/fail，不重跑，不设审核循环。
- 终态通知主动唤醒空闲父会话：`deliver` 用 `triggerTurn` + `followUp` 投递（父会话忙时排在当前回合之后），同拍推送用 0ms 定时器合并。`turn_end` 保留兜底；会话 cleanup 后把投递标记为已关，旧引擎关停期的迟到通知不再唤醒旧会话。
- `dispatch_task` 现在给 `why` 一个默认写法：写一段，讲清父方想知道的动机与取舍；确实要逐项回答时再按行写。多行 `why` 由孩子按行、按顺序作答，记录、终态通知、`dispatch_list` 与离线会话审计会报 `whyCoverage`（几问、答了几条、漏了第几条；单行 `why` 不出这个字段）。受理时记两条只提醒、不拒单的项：`whyDupCriteria`（某条判据同时写进了 `why`）与 `whyUnverifiedCommands`（行内代码或围栏块里的命令，首词是已知命令运行器，却没登记为 `verify`）。`why` 只装机器判不了的；`doneWhen` 装机器能判的判据，脚本能执行的规则进仓里的检查。
- 孩子交回的裸 JSON 报告（没加代码围栏）不再被丢掉：围栏里没有合格报告时，从消息末尾往前找第一个外层完整 JSON 对象，要求 `summary` 非空。报告通道记为 `prompt-json-bare`，与 `tool`、`prompt-json`、`none` 并列。

### 变更

- 孩子契约块与 `child_report` 工具 schema 的说明压到原来固定提示词的大约一半（契约块 + schema JSON：3,270 → 1,699 字符）。每条规则都保留：最后一条消息是交付物、报告只是摘要；优先用工具，退路是围栏 JSON；三段（`summary`/`why`/`assessment`）以 `<pi-dispatch-why>` 块为锚，并保留 Goodhart 约束；命令收据要精确；不写报告/摘要 `.md` 文件。
- `dispatch_task` 不传 `thinkingLevel` 时，默认取子代理模型支持的最低思考档（deepseek-flash ⇒ `low`），不再沿用会话默认（pi 会把它往上夹到 `high`）。回执照写 `requested`/`effective`，并说明这是默认取最低档；模型不在目录里仍不强加后缀。显式传 `thinkingLevel` 的行为不变。

### 移除

- 协调者模式整体移除：协调者协议与状态机、workflow 树、复核工具、`/coordinator` 命令、任务列表里的待审分桶、协调者专用的 TUI 面板与缓存全部去掉。那条线上只保留与协调者无关的改进：重启恢复用的 `restore` 命令（0.8.3）、纪律检查忽略纯注释差异（0.8.3），以及上面的终态通知主动唤醒。

## [0.8.3] - 2026-12-16

### 修复

- 重启恢复不再重播历史终态通知。从磁盘装载既有记录改用专门的 `restore` 命令，只插入内存、不发状态变迁事件：上个会话已经跑完的任务不会再每次开会话都刷一遍旧通知，但仍可用 `dispatch_list` 回查。owner 已死的孤儿任务仍会标为 `lost` 并照常通知；恢复后新跑完的任务也照常通知。
- `check:discipline` 不再把源码里的纯注释修改当成行为变更，修正过期注释不会再触发变更门禁。

## [0.8.2] - 2026-12-16

### 变更

- 只改文档：扩展的行为与 0.8.1 完全一致。README 现在按协调者模式的真实行为来写——默认在 `rpc` 与 `tui` 开启，主会话只审阅不做实现，孩子干净退出后进待审，`redo` 或 `dispatch_resume` 在原 session 续跑；工具清单与 `/coordinator`、`/steer` 两个命令也都写进去了。
- 0.8.0 的条目说 TUI 会展示 Workflow 时间线。实际没有这个视图：面板显示任务列表与 `待审 N · 暂停 N` 计数，`timelineWindow` 配置被接受并校验，但还没有视图读它。
- 目标与验收标准写在任务描述里——0.8.2 当时 `doneWhen` 还不是 `dispatch_task` 的参数（后续版本已补上，见 0.9.0）。`steerMode: "queue"` 是预留值：转向仍在下一个回合边界送达。

### 修复

- 设计规格不再自相矛盾地一会儿说协调者模式默认关、一会儿说默认开。

## [0.8.1] - 2026-12-16

### 修复

- 同一拍批量派发不再突破 `coordinator.maxConcurrent`：`#canStart()` 现在会把已在 `#claimed` 中、但 `queued` → `running` 迁移还在微任务队列里的协调者任务一并计入在飞数；4 路并发配 `maxConcurrent=3` 时第 4 个执行者会排队等座位释放。非协调者派发不受影响。

## [0.8.0] - 2026-12-16

### 新增

- 协调者模式：主会话（depth 0）转为审阅者而非实现者。默认开启，可用 `/coordinator on|off|status` 切换（写入 `<bucket>/coordinator.json`）；关闭后派发记录与 `dispatch_list` 序列化与 0.7.8 逐字节一致（G14 冻结基线）。
- 执行者（depth 1）通过 `workflow_plan` / `workflow_step` 自拆 Workflow，落盘到 `<bucket>/tasks/<id>/workflow.jsonl`（单条事件上限 64 KiB，不按条数硬删）；TUI 默认展开当前轮、历史轮折叠成一行摘要（渲染窗口 150 条）。
- 软证据审核闭环：执行者正常退出进入 `awaiting_review` 并释放座位；协调者对照 `doneWhen`，把 Audit 判词与 mismatch 作为证据输入——`dispatch_review({ taskId, decision: "pass" })` 结案，`"redo"` 用 `pi --session <file>` 在原会话第 round+1 轮续跑，不丢上下文。可选 `coordinator.strictAudit`（默认关）开启非 verified 硬门禁。
- 暂停与恢复：`dispatch_stop` 带 `intent: "pause"` 把在飞执行者停到 `paused`，可用 `dispatch_resume` 续跑；预算硬顶、超时与取消仍为终态。
- 执行者思考等级默认取当前模型支持的最低档，不写死 `off`，可用 `coordinator.executorThinking` 或单张派发覆盖。
- 有界并行：`coordinator.maxConcurrent`（默认 3）与座位池共同约束并发执行者数量。

### 变更

- 单层边界：depth > 0 不注册 `dispatch_*` 之外，新增轻量 `tool_call` 拦截，拒绝在 bash 里另起 `pi` CLI 子进程（字符串检查，非重型沙箱）。
- TUI 状态栏仅在存在 `awaiting_review` 或 `paused` 记录时显示 `待审 N · 暂停 N`，普通运行保持 0.7.8 原字符串。

### 修复

- 真机 `verify-modes` 中验证 0.7.8 语义的用例改用与扩展一致的规范桶路径（`/var` → `/private/var`）显式关闭协调者；谎报自检演练改用中性的报告格式演练措辞，`verifyUnverified` 判据保持不变。

## [0.7.8] - 2026-12-13

### 新增

- 经验手册（playbook）：历史派发记录蒸成项目级手册，领头注入下一个孩子的 user message。`dispatch_task` 新增 `category`（调用方标注，统计按它分桶）与 `playbook: false`（按单关闭）；注入发生时，记录带生效 `model`、`category` 与 `playbook` 回执（hash、字节数、是否截断）。
- 新增 `dispatch_playbook` 工具与 `playbook` CLI（`refresh` / `read` / `prune` / `check`）：蒸馏、查看、重裁手册。文件是严格 markdown：每条目挂 taskId 依据，格式错误报行号，手写的条目在重刷后保留。

### 变更

- 会话审计只信一个证据来源：收据只来自 `dispatch:turn`。transcript 里看到的 bash / write 调用只作轨迹留档，不产收据——transcript 正是「自己给自己打分」的地方。一条 `dispatch:turn` 都没有的历史会话现在只可能判成未认领或不可信，永远判不成已核实。
- 报错的执行现在算失败的实证：bash 调用上的 `isError` 表示命令失败，不再被补一个假的 `exitCode: 0`。
- 收据的身份是命令原文：去重与「掩盖过的成功」判据都按原文算，长度上限只影响展示，于是两条前缀相同的长命令不再撞键。
- 丢掉的证据跟着证据一起走：上游窗口丢过路径、命令或工具调用时，`dispatch:turn` 载荷带上 `pathsTruncated`、`commandsTruncated` 与 `toolCallsTruncated`，审计把它们透出来——丢掉的证据不再被读成没做过。
- 座位读数分得清「没读到」与「没空座」：一次性宿主结构上不可能并行，因此不报读数（而不是报 0），整会话的最小空座数也忽略没有读数的那些回合。

### 修复

- 声称的 `exitCode: 0` 不再能被一次失败或不可知的执行兑现：真实退出码缺失时，只有已知失败补一个代表码 1；没有码的跑法仍是不可判定，判为不可信。
- `notes` 不是字符串列表的记录不再被装进：恢复时展开它以前会抛错，让会话在启动时半残。现在它与 `dependsOn` 一样在边界上被挡掉。

## [0.7.7] - 2026-12-07

### 修复

- 别的会话留下的排队任务不再卡住本会话的队列：排队时只起本会话真正受理过的任务。
- 会话重启时，owner 还活着的记录不再装进本会话：它不会再混进任务列表、被 dispatch_stop 取消，或在别的会话仍在跑的任务上留下假的停止中状态。
- owner 判活在两处统一口径：读不到进程启动时刻时按活处理；没有 owner 戳的记录按无主回收，标失联。

## [0.7.6] - 2026-12-07

### 变更

- 父方观测孩子的工作区时，git 一律跑在父仓的受管 admin 目录上，不再进孩子的目录里跑。孩子自建一个仓库也带偏不了观测链：父方照旧看得见孩子工作区里的真实差异。
- 没有可信的仓库根就干脆不观测（记 `captureError`），不再退回在孩子目录里裸跑 git。
- 观测与回收的那次 git 调用会关掉 `core.fsmonitor`：孩子写在父仓里的钩子不再被父方执行。
- 工作区过期现在看两件事：目录旧了，**或**受管分支没有新提交。只看目录会把孩子刚提交过的工作区当成过期清掉。
- 目录已经不在的工作区现在会被清掉（只剩元数据）；以前受管分支刚提交过时，它会永远留在列表里。
- 回收只碰受管根下的目录；建了一半的工作区（除 `.git` 外没有东西）允许强制清掉，让清扫能收敛。
- 待投递的通知队列现在有 1000 条上限。被挤掉的终态通知条数随下一批带出来，父方不会以为那些任务都回报过了。

### 修复

- 被信号杀掉的 git 调用现在报失败（而不是退出码 0），失败的观测不会再被读成干净的观测。
- git 输出撞上 8MB 上限时现在报失败，不再返回「成功但被截断」的结果。
- 挂死的 git 现在连它自己拉起的进程一起杀，不留残余进程把宿主拖住。
- 六家会话 normalizer 现在把顶层是 `null`、数组或标量的一行算成 malformed，不再让这一行毁掉整份会话。
- opencode 日志现在按 part 所属的 message 查 role，用户的发言不再被当成 assistant 说的。
- omp 读日志时不再把形态不对的退出码兜底成 trace 里的成功码，失败标记配成功码时也不再产收据。

## [0.7.5] - 2026-12-06

### 修复

- pi 孩子跑的命令现在会记下真实退出码，收据也分得清「跑通 / 跑挂 / 结局未知」。没有结局信号的一次执行不再算跑通——声称 `exitCode: 0` 的自述，不会再被一条结局未知的观测顶掉。
- pi 会话审计不再编造退出码：有真实码就照抄，没有可核对的码就仍然是「没核对」，而不是盖成 `verified`。
- pi 会话审计现在会报出读不了的行（坏 JSON），和别的会话格式一样。
- 归档产出改成按字节截断（原来按字符）：16MB 的中文正文不会再带出 48MB。
- 归档产出的解压现在卡上限：几百 KB 的压缩文件不能再在父方进程里撑出几百 MB。超限的归档按「前 16MB + 截断标记」返回，不再被报成「还没落盘」。
- 结局拿不到的命令不再被当成谎报：它按「没法核对」处理，和收据被截断走同一条通道。
- 工具报「出错」却带着退出码 0 时，账上记成跑挂且不带这个 0 码——审计层只认退出码，带 0 码会让一次跑挂的执行被当成「跑通」。
- 黑板留言在读侧把作者栏标成自称（字段名 `claimedAuthor`），不会再被当成身份凭证。

## [0.7.4] - 2026-12-06

### 变更

- `session-audit` 现在分得清三种命令自述：声称跑通、声称跑挂、只声称跑过。一条自述只有在它的成败能从日志里核对上时才算兑现，所以跑挂的命令不再算交付。
- 报告把同一条命令既说成跑通又说成跑挂时，不再被盖成 `verified`：审计会记下这处矛盾，判词只到 `partial`。
- 判词带的 note 现在会说明到底发生了什么，不再只有一条笼统的说明；新增的理由用中文写。
- Minimax 日志里没有退出码的命令，现在也会照记一条「跑过、成败未知」的收据，而不是从账上消失。
- 黑板笔记、黑板 owner 文件和信箱不再跟随符号链接读取，孩子埋的链接没法把任意文件塞进父方上下文。
- 黑板的「作者」字段改称「自称来源」——它一直就只是写入方自己声称的。

## [0.7.3] - 2026-12-05

### 变更

- 仅内部维护，本次发布没有用户可感知的行为变化。

## [0.7.2] - 2026-12-05

### 变更

- 现在要求 Node.js 22.22.1 或更新版本。用 `node -v` 查当前版本；如果在 22.19.0 到 22.22.0 之间，先升级 Node。

## [0.7.1] - 2026-12-04

### 修复

- 会话审计不再把没有退出码的 `bash` 命令当成写盘成功。shell 重定向（`>`、`>>`、`tee`）只有命令确实以 `0` 退出时才算路径收据，所以 codex 与 opencode 的日志不会再从没核对过的命令里长出「写过的文件」。
- MCode（minimax）会话里干净跑完的命令现在会产命令收据：`completed` 且输出在场、没有失败信号的子调用记为退出码 `0`；只有在输出被换掉（压缩、截断）、失败标记归属不到这条、或命令压根没跑起来（被拦下或取消）时才不产收据。
- CLI 现在会报出有多少条 PTC 命令没有可核对的退出码，让「没核对」与「没兑现」分得开。

## [0.7.0] - 2026-12-02

### 新增

- pi 更新面板里的版本说明现在按你用的语言显示：中文用户看中文，其余默认英文。
- 想自己指定语言，启动 pi 前设 `PI_DISPATCH_LANG=zh` 或 `PI_DISPATCH_LANG=en`。
  `zh-CN`、`en-US` 这类写法也认。
- 0.7.0 之前的记录收在 CHANGELOG.zh-CN.md 里，面板放不下，要看就去文件里翻。

## [0.6.0] - 2026-12-02

### 新增

- `session-audit` 新增 `--format opencode`。读三种落盘形态：v2 的 SQLite
  （`session_v2` / `session_message` / `session_part`）、v1.19.x 的 SQLite
  （`session` / `message` / `part`）、v1 早期的 `storage/` JSON 树。
- opencode 的输入是「一个库 + 一个会话」。必须给会话：`--session <id>`、
  `--session latest`，或者先 `--list` 看候选。**没给会话直接退 2，不默认挑一条** ——
  默认挑等于审了另一条会话。
- 两种数据布局按会话分流。2.4.x 的会话把工具与正文放在 `session_part` 表里；
  2.0.6 / 2.3.2 的会话把同样的东西内联在 `session_message.data.content[]` 里，
  part 表一行都没有。只读 part 表会静默丢掉工具调用。
- `execute` 里嵌套的工具调用计数报进 notes。那些调用没有退出码，不产命令收据。

### 修复

- opencode 的 `--list` 原来打的是原始毫秒时间戳（`1796038751743`），改成
  `YYYY-MM-DD HH:mm`。
- 读非 SQLite 文件时冒的是 SQLite 原文 `file is not a database`，改成中文提示。

## [0.5.0] - 2026-11-30

### 变更

- **判「零事件」时忽略 `meta` 事件。** 归一化器只要拿到 `cwd` 就会产一个 `meta`
  （claude 的 init 行、codex 的 `session_meta` 都会）。这类文件原先走判词层得 `absent`（退 1），
  现在退 2（无法解析）。**这条对所有格式生效，不只 omp。** 退 2 比退 1 更贴事实：
  一条可核对的事都没认出来，不该冒充「有个结论」。

### 新增

- `session-audit` 新增 `--format omp`：读 omp 的
  `~/.omp/agent/sessions/<桶>/<时间戳>_<uuid>.jsonl`。入参可以是文件，也可以是会话目录（解析到同名兄弟 `.jsonl`；目录里的 `local/`、`blobs/`、`changes.jsonl` 是 artifact 与子代理轨迹，不是正文）。
- omp 的**退出码只挂在失败上**：成功的命令没有 `details.exitCode`，靠 `details.trace.status`。
  判定链按「绝对守卫前置」排：`prunedAt` → `timedOut` → 空 `details` → `async` →
  `details.exitCode` → `details.trace.status` → 无 trace 且 `isError === false` 记 0 → 其余不产。
  绝大多数 bash 调用能产出命令收据。
- 退出码形态不对时**不产收据**，而不是兜底成 0：`"1"`（字符串）、`null`、`Infinity` 都不认；
  `exitCode:0` 配 `isError:true` 不产收据（失败标记配成功码自相矛盾）；
  `exitCode` 与 `trace.status` 冲突时取非零。
  `exitCode` 非零配 `isError:true` 照常记非零码，两者是一致的。
- `async:false`、`prunedAt:null`、`prunedAt:0` **不算**「后台」或「已裁剪」；`trace:null` 与「trace 缺席」同义。
- 写工具的路径优先 `details`，`arguments` 只是回退：write 走 `resolvedPath` → `path` → `arguments.path`；
  edit 走 `details.path` → `resolvedPath` → 补丁首行（`[path#HASH]` 与 `¶path#HASH` 两种语法，909/911 可解析）。
  相对路径在归一化器里用 `session.cwd` 解析成绝对（`normalizePath` 只在含 `..` 时才用 cwd）。
- 不是文件系统路径的来源**跳过并继续回退**：`local://`、`xd://` 以及任何带 scheme 的 URL。
  这样 `details` 给 `local://PLAN.md` 时，`arguments.path` 里的真路径仍然会被取到。
- 同 `toolCallId` 多次调用**排队**，第 n 条结果配第 n 次调用；不覆盖。
- 行首 BOM 剥离；顶层数组计入 `malformed`；assistant 的 `content` 是裸字符串时不丢报告。
- CLI 会报坏行数：`malformed` 现在进 `notes`（「N 行读不了」）。
  之前它被归一化器算了却被 CLI 丢掉，一份九成是垃圾的文件看起来仍像正经结论。
- `developer` 角色、`synthetic` 消息、Orca 的 `You are working inside ` / `Orca restarted.` 注入都不算人话；
  `──── From:` 与 `<file …>` 是真实指令与附件，保留。
- 零事件的提示会列出你的文件里真实存在的顶层 type（`custom` / `model_usage` /
  `model_change` / `thinking_level_change` / `title`）。有的会话只由 `session` +
  `model_change` + `thinking_level_change` 组成，提示以前漏列这两个，用户照着排查会找不到原因。
- 盲区：后台命令（`async` 104 条）永不产收据；`prunedAt` 的记录（38 条）不产；
  子代理写盘在 `changes.jsonl`，主会话读不到。
- 上面几条里，退出码形态不对、`async:false`、`prunedAt:null`、虚拟路径终止回退、同 id 覆盖
  这些形态，在核对过的会话里一条都没出现。它们是「omp 改日志格式才会中招」的潜伏项。

## [0.4.0] - 2026-11-29

### 新增

- `session-audit` 新增 `--format minimax`：读 Minimax Code 的
  `~/.minimax/v2/sessions/YYYY/MM/DD/<session>/messages.jsonl`。入参可以是文件，也可以是会话目录
  （自动取该目录下的 `messages.jsonl`，**不递归**：会话目录里的 `.history-mutation-*/` 是变更历史副本）。
  - `details` 三种互斥形态（`execution` / `ptc` / `status`）分别定口径。另有一批老会话
    **整个 `details` 缺失**（5258 条 bash），那批按显式布尔 `isError` 判：`false ⇒ 0`；
    `true ⇒ 从文本尾部读退出码标记，读不到 ⇒ 1`。
  - `status: "completed"` **不等于**命令成功：PTC 里 213 条 completed 却带非零退出码，
    靠 `PTC Bash child <id> … exit code N` 标记按 `child_tool_call_id` 认回来（213/213 对得上）。
  - PTC 的 `completed` 且无标记 ⇒ **不产收据**：child_call 只有 8 个键，没有一个是退出码。
  - 被策略 / 校验 / 中止拦下的命令（`Permission denied for bash` 等 7 类签名）不产收据。
    给一个从没执行的命令兑现负评，会把诚实的失败自述做成「有收据的失败」。
  - 信封闸：缺 `message_id` / `turn_id` 的行不认。别家日志（claude 的信封最像）因此退 `2`，
    而不是「认出」几条消息后静默给一个判词（那会是一条退出码 0 的假绿）。
  - 用户转向按**会话级** `canonicalTextRange` 门判别：本会话出现过该字段就按区间切人话
    （空区间取 `genuineUserQueryText`）；整份会话一条都没有的（2026-03…08 那批）退回前缀黑名单。
    否则那批会话的真人话会被整类判成注入，`stale` 永不再触发。
- minimax 的核对用的是真会话样本，裁剪过也脱敏过。
- 脱敏处理补上几类标识的映射，覆盖六种不同的编号形状。
  （`turn_id` 实测有 6 种形状，只靠通用规则兜不住）。

## [0.3.0] - 2026-11-28

### 新增

- `session-audit` 新增 `--format kimi`：读 Kimi Code 的 `wire.jsonl`（wire 1.3–1.5），入参可以是文件，也可以是
  会话目录（自动取 `agents/main/wire.jsonl`，不并子代理侧链）。
  - `isError` 缺省即成功；失败退出码尾部优先、头部再用。
  - 后台命令的启动不算收据，退出码在 `task.terminated` 里按 `parentToolCallId` 补；**报告之后才跑完的终态不给报告作证**。
  - `Write` / `Edit` 的被拒调用不产路径收据（与 claude 有意分叉）。
  - wire 1.0 与只有 `context.append_message` 的会话不做支持，退 `2` 并在文案里点名。
- kimi 的核对也用的是真会话样本，来自真实会话，裁剪并脱敏过。
- 修复：`--json` 走管道时在 128 KiB 处被截断（`process.exit` 丢弃了异步 stdout 的尾巴）。
- 修复：用户敲斜杠触发的技能回合（`skill_activation` + `trigger: user-slash`）曾被当注入吞掉，
  报告之后的人话因此标不出「早于最后一次转向」。

## [0.2.1] - 2026-11-27

修 `--help` 里的退出码说明。0.2.0 的文案还写着「unclaimed 一律退 0」，实际实现是「unclaimed 且有路径收据退 1」。

- `session-audit --help` 的三行退出码说明改成与实现一致。

## [0.2.0] - 2026-11-27

新增离线审计：读一份 codex / claude / pi 的会话日志，把智能体自述做过的事和它自己动作留下的收据对一遍。

### 新增

- `session-audit` 命令行（`bin`）：`--format codex|claude|pi`、`--cwd DIR`、`--max N`、`--json`、`--strict`。
  退出码 `0` = `verified`，或什么都没观测到的 `unclaimed`；`1` = 其余，含动过手却没给可核对自述的 `unclaimed`；`2` = 日志解析不了。
- `@goodali/pi-dispatch/audit` 导出：`audit(events, report, opts)`。纯函数，不读盘、不看时钟。
- 三家日志的归一化：codex（历史与实时两种信封、按 `call_id` 找回原始命令）、claude（写工具白名单、`tool_use` 配对、退出码四分区）、pi（复用 `parseChildStream`）。
- 判词附带的 note：`self-reported failure`、`no auditable claim`、`vague success claim`、`report predates last steer`。

### 变更

- 失败自述改按「失败可推位」判定。`a && b` 退 1 时不断言某一条失败；`a ; b` 和 `a || b` 的右侧可推；命令串里出现 `pipefail` 时整条不可推。
- 收据默认不截断（上限改为无穷），`--max N` 才是显式上限。此前模块内默认留 20 条。
- 零自述改判 `unclaimed`：有路径收据时附 note `no auditable claim`，CLI 退 1。此前判 `unverified`。
- shell 重定向（`>`、`>>`、`tee`）的目标记入路径收据；反引号里带扩展名的裸文件名也算路径。

### 修复

- 否定式自述被判成成功：`没有跑通：\`pnpm --version\` 报错`配退出码 0，此前给`verified`。
- Bash 调用缺命令文本时不再产出空收据。

### 已知限制

- 路径收据只来自写盘工具和 shell 重定向。用 `vim`、IDE 或子代理改的文件没有收据，报告再诚实也可能落在 `unverified`。
- `--strict` 只是把 `unclaimed` 当红，不扩大收据覆盖。

### 文档

- README 改成「派 / 查」两件事并列：`## Audit` 从第五节前移到 `## Dispatch` 之后，开头三句各说一件事。
- `docs/audit-mutation.md`：变异账，逐条列幸存者与等价推导。

## [0.1.2] - 2026-11-26

无功能变化。补齐 npm 搜索关键词，并给包目录加预览图。

- `keywords` 从 4 个补到 16 个，补上 `pi-extension`、`pi-coding-agent`、`subagent`、
  `multi-agent`、`parallel`、`verification` 等搜索词。
- `pi.image` 指向 `assets/social-preview.png`；Pi 包目录的卡片会显示这张图。
- README 重写为英文主文档加中文版，补了安装自检、竞品边界和限制说明。
- 补了贡献说明与发版流程文档，包目录也加上了预览图源文件。

## [0.1.1] - 2026-11-26

无功能变化。这次发布用来验证 CI 发版链路：打 tag 触发 workflow，用 npm trusted publishing
（OIDC）认证。0.1.0 是本地手动发布的，`publish` 这一步此前没有在 CI 里跑过。

## [0.1.0] - 2026-11-26

首个版本。

### 新增

- **交付判词与任务状态分成两条轴。** `status` 只由子代理的退出码决定，它不是质量结论；
  交付另有一列 `deliverable`，取 `verified` / `unclaimed` / `partial` / `unverified` /
  `absent` 五档，在终态时由 registry 算一次。空跑退出 0 记作 `succeeded` + `absent`，
  账上不再把「进程退 0」当成「干成了」。
- **派子代理** —— `dispatch_task` 递一段任务，立刻拿编号（长驻宿主 rpc/tui）或等它跑完拿交付物
  （一次性宿主 print/json）。
- **排队** —— 座位从内存池切份额，满了 FIFO 排队，永远不拒绝。
- **管住** —— 盯卡住（静默 5 分钟且无在飞工具）、超时收掉、能停（排队中的抽掉，在跑的
  SIGTERM→SIGKILL）。
- **转向** —— 孩子还在跑时用 `dispatch_steer` 插一句话，它在下一个回合边界看到后调整方向继续干；
  不打断在飞工具。收据分 `sent` / `queued` / `delivered` / `seen` / `undelivered`，终态通知汇总
  「转向 N 条：送达 D / 生效 S（未送达 U）」。
- **留痕** —— 每次派发一条记录，落 `~/.pi/dispatch/<项目桶>/`，原子写、压缩归档、重启恢复。
- **核对** —— 收据从子代理的动作里抽，不依赖它自述。报告三种通道（tool / prompt-json / none）。
  自述的文件和收据一个都对不上时标 `deliveryUnverified`（后缀匹配，相对与绝对路径都认），
  只对上一部分时带 `deliveryPartial`（`{claimed, matched}`）；谎报自检（`verified` 声称跑过的命令，
  收据 commands 里一条都没观测到）标 `verifyUnverified`，同一部分命中走 `verifyPartial`。
  意思是「没有实测支撑」，不是「一定在撒谎」。
