# 变更记录

本文件记录 pi-dispatch 的重要变更。

格式按 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号按
[语义化版本](https://semver.org/lang/zh-CN/)。

## [0.6.0] - 2026-12-02

### 新增

- `session-audit` 新增 `--format opencode`。读三种落盘形态：v2 的 SQLite
  （`session_v2` / `session_message` / `session_part`）、v1.19.x 的 SQLite
  （`session` / `message` / `part`）、v1 早期的 `storage/` JSON 树。
- opencode 的输入是「一个库 + 一个会话」。必须给会话：`--session <id>`、
  `--session latest`，或者先 `--list` 看候选。**没给会话直接退 2，不默认挑一条** ——
  本机一个库里有 167 个会话，默认挑等于审了另一条会话。
- 两种数据布局按会话分流。2.4.x 的会话把工具与正文放在 `session_part` 表里；
  2.0.6 / 2.3.2 的会话把同样的东西内联在 `session_message.data.content[]` 里，
  part 表一行都没有（本机 31/167 个会话属于后者）。只读 part 表会静默丢掉 24% 的工具调用。
- `execute` 里嵌套的工具调用计数报进 notes。那些调用没有退出码，不产命令收据。
- `scripts/opencode-export.ts`：从库里导出脱敏会话，落成 JSONL 夹具。合成库能测嗅探
  与分流，测不出上游真实的会话形状；上游改一次 schema，合成样本会跟着一起失效，
  测试照样绿。真机样本是那条唯一的锚。

### 修复

- 脱敏脚本的嵌套 `model` 缺口：值是对象时原样赋值，一个字节都脱不掉。
  opencode 的 `data.model` 是 `{id, providerID}`，老的字符串分支碰不到它。
- `.db` 加进隐私门禁的二进制白名单。不认的话，一个 105 MB 的库会被当文本扫。
- opencode 的 `--list` 原来打的是原始毫秒时间戳（`1796038751743`），改成
  `YYYY-MM-DD HH:mm`。
- 读非 SQLite 文件时冒的是 SQLite 原文 `file is not a database`，改成中文提示。

## [0.5.0] - 2026-11-30

### 变更

- **判「零事件」时忽略 `meta` 事件。** 归一化器只要拿到 `cwd` 就会产一个 `meta`
  （claude 的 init 行、codex 的 `session_meta` 都会）。这类文件原先走判词层得 `absent`（退 1），
  现在退 2（无法解析）。**这条对所有格式生效，不只 omp。** 退 2 比退 1 更贴事实：
  一条可核对的事都没认出来，不该冒充「有个结论」。
  用它的破坏点：`scripts/breakpoints.ts` 的「零事件判据忽略 meta」。

### 新增

- `session-audit` 新增 `--format omp`：读 omp 的
  `~/.omp/agent/sessions/<桶>/<时间戳>_<uuid>.jsonl`。入参可以是文件，也可以是会话目录（解析到同名兄弟 `.jsonl`；目录里的 `local/`、`blobs/`、`changes.jsonl` 是 artifact 与子代理轨迹，不是正文）。
- omp 的**退出码只挂在失败上**：成功的命令没有 `details.exitCode`，靠 `details.trace.status`。
  判定链按「绝对守卫前置」排：`prunedAt` → `timedOut` → 空 `details` → `async` →
  `details.exitCode` → `details.trace.status` → 无 trace 且 `isError === false` 记 0 → 其余不产。
  本机 4213 条 bash 出 4098 条命令收据。
- 退出码形态不对时**不产收据**，而不是兜底成 0：`"1"`（字符串）、`null`、`Infinity` 都不认；
  `exitCode:0` 配 `isError:true` 不产收据（失败标记配成功码自相矛盾）；
  `exitCode` 与 `trace.status` 冲突时取非零。
  `exitCode` 非零配 `isError:true` 照常记非零码：本机 79 条全是这个形态，两者是一致的。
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
- 零事件的提示会列出本机真实存在的顶层 type（`custom` / `model_usage` /
  `model_change` / `thinking_level_change` / `title`）。本机有两份会话只由
  `session` + `model_change` + `thinking_level_change` 组成，提示漏列这两个，用户照着排查会找不到原因。
- 盲区：后台命令（`async` 104 条）永不产收据；`prunedAt` 的记录（38 条）不产；
  子代理写盘在 `changes.jsonl`，主会话读不到。
- 上面几条里，退出码形态不对、`async:false`、`prunedAt:null`、虚拟路径终止回退、同 id 覆盖
  这些形态，在本机 76 份真会话里一条都没出现。它们是「omp 改日志格式才会中招」的潜伏项，
  现在各有断言与破坏点守。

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
- 真夹具 `test/fixtures/session-audit/minimax-{write,flat,readonly}.jsonl`（真实会话裁剪 + 脱敏）。
- `scripts/sanitize-fixture.ts`：补 `message_id` / `turn_id` / `toolCallId` / `child_tool_call_id` /
  `parent_tool_call_id` / `task_id` 六个键，以及 `bg_` / `msg-` / `turn_` 三种前缀的映射
  （`turn_id` 实测有 6 种形状，只靠 uuid 正则兜不住）。
- 破坏点 16 条（`scripts/breakpoints.ts`），全部 killed。

## [0.3.0] - 2026-11-28

### 新增

- `session-audit` 新增 `--format kimi`：读 Kimi Code 的 `wire.jsonl`（wire 1.3–1.5），入参可以是文件，也可以是
  会话目录（自动取 `agents/main/wire.jsonl`，不并子代理侧链）。
  - `isError` 缺省即成功（本机 708 份主线里 77.8% 的结果没有这个键）；失败退出码尾部优先、头部再用。
  - 后台命令的启动不算收据，退出码在 `task.terminated` 里按 `parentToolCallId` 补；**报告之后才跑完的终态不给报告作证**。
  - `Write` / `Edit` 的被拒调用不产路径收据（与 claude 有意分叉）。
  - wire 1.0 与只有 `context.append_message` 的会话不做支持，退 `2` 并在文案里点名。
- 真夹具 `test/fixtures/session-audit/kimi-{write,readonly}.jsonl`（来自真实会话，裁剪 + 脱敏）。
- 修复：`--json` 走管道时在 128 KiB 处被截断（`process.exit` 丢弃了异步 stdout 的尾巴）。
- 修复：用户敲斜杠触发的技能回合（`skill_activation` + `trigger: user-slash`）曾被当注入吞掉，
  报告之后的人话因此标不出「早于最后一次转向」。
- 破坏点 19 条（`scripts/breakpoints.ts`），`pnpm check:breakpoints` 395/395 全 killed。

## [0.2.1] - 2026-11-27

修 `--help` 里的退出码说明。0.2.0 的文案还写着「unclaimed 一律退 0」，实际实现是「unclaimed 且有路径收据退 1」。

- `session-audit --help` 的三行退出码说明改成与实现一致。
- 补一条 CLI 用例钉住这段文案。

## [0.2.0] - 2026-11-27

新增离线审计：读一份 codex / claude / pi 的会话日志，把智能体自述做过的事和它自己动作留下的收据对一遍。

### 新增

- `session-audit` 命令行（`bin`）：`--format codex|claude|pi`、`--cwd DIR`、`--max N`、`--json`、`--strict`。
  退出码 `0` = `verified`，或什么都没观测到的 `unclaimed`；`1` = 其余，含动过手却没给可核对自述的 `unclaimed`；`2` = 日志解析不了。
- `@goodali/pi-dispatch/audit` 导出：`audit(events, report, opts)`。纯函数，不读盘、不看时钟。
- 三家日志的归一化：codex（历史与实时两种信封、按 `call_id` 找回原始命令）、claude（写工具白名单、`tool_use` 配对、退出码四分区）、pi（复用 `parseChildStream`）。
- 判词附带的 note：`self-reported failure`、`no auditable claim`、`vague success claim`、`report predates last steer`。
- `pnpm mutate:audit`：把变异测试收缩到 `src/audit`。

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
- 新增 `CONTRIBUTING.md`、`workflows/release.md` 和社交预览图源文件。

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
