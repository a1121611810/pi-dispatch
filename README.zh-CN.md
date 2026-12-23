# pi-dispatch

[![CI](https://github.com/a1121611810/pi-dispatch/actions/workflows/ci.yml/badge.svg)](https://github.com/a1121611810/pi-dispatch/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@goodali/pi-dispatch)](https://www.npmjs.com/package/@goodali/pi-dispatch)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[English](./README.md) · 简体中文

pi-dispatch 是 [pi](https://pi.dev) 的一个扩展：替你派子代理干活，并把它们的交付报告和自己动作留下的收据对一遍。`status` 只说明进程怎么结束的；`deliverable` 另外说明报告里声称改过的文件、跑过的命令、调过的工具，父方有没有真的观测到。同一套审计引擎也能离线检查别的 agent 留下的会话日志，全程不调模型。

## 一眼看懂

**它做什么**

- **派子代理**：按可用内存分席位，长驻宿主没空位时 FIFO 排队，在跑的任务能转向、能停；每次被接受的派发都写进本地账本。
- **核报告**：拿文件、命令、工具调用收据去对子代理的自述。离线命令支持 pi、Codex、Claude Code、Kimi、Minimax、omp、OpenCode 的日志。

**优势**

- 核对不用另配检查命令：判词直接读父方已经观测到的收据。
- 审计不装扩展、不调模型、不联网，就是对现有日志做匹配。50 份真实会话日志实测每次约 100 ms；同样的问题问模型要约 13 秒、1.9 万 token。
- 派发可以让父方自己跑 `doneWhen` 里的验证命令（不花模型 token），默认失败后自动返工一轮。

**劣势与限制**

- `unverified` 表示没观测到支持证据，不是断定子代理撒谎。用 `bash`、`sed -i`、`vim`、IDE 或子代理改的文件可能没有路径收据，老实交活也会落成 `unverified`；没有 `dispatch:turn` 收据钩子的旧日志不会是 `verified`。
- 只能在 pi 里派发（Node.js >= 22.22.1，`@earendil-works/pi-coding-agent` >= 1.0.0）。`print` 和 `json` 宿主里父方要等子代理跑完，没法中途转向；完成通知下一个回合才到。
- 不是沙箱。`readOnly: "strict"` 只挡写，不挡读；worktree 隔离只隔离工作目录，不隔离网络、进程和主目录，检出里也没有 `node_modules`。
- 比下面列出的替代包少一些工作流能力：没有 OS 沙箱、journaled resume、工作流或人格系统，也没有实时舰队面板。
- 用量预算是软限制：硬停在上限 × `hardFactor`（默认 2），或收尾消息后过了 `hardGraceMs`（默认 120 秒）。子代理退出码 0 也可能 `acceptance.passed` 为 `false`。
- 现有已发布标签到 `v0.11.0` 为止都早于 demo 和 `/dispatch`；新版本发布前，在检出的仓库里跑 `node dist/pi-dispatch.js demo`。

已经用 pi、又想让子代理的报告有收据可查，它适合你。需要 OS 沙箱、工作流编排、可续跑的独立任务或实时面板，就去看「它适合谁」里列出的包。

## 先看一眼（10 秒）

```bash
npx @goodali/pi-dispatch demo
```

首次 `npx` 会先下载这个包；demo 本身不调模型、不联网，只把包里内置的两份样例会话日志过一遍审计
引擎（样例由包内构造，不读取你自己的日志）。先是一份老实交付，自述每条都有收据；再是一份「改了
lexer、说 `pnpm test` 全部通过」的报告，而收据里只有对 parser 的写入和一次 `pnpm lint`——于是当场
盖下 `UNVERIFIED`。判词由 `audit()` 现场算出，不是预制文案。要查自己的日志，把路径交给
`session-audit`，它只读你指定的那个文件。
装进 pi 之后，直接在会话里敲 `/dispatch <任务>`：提示词模板随包安装，把「怎么调 `dispatch_task`、
跑完怎么照实转述 `deliverable` 判词」一次讲给模型。
发布提示：这个分支仍写着版本 `0.11.0`，而现有的 `v0.11.0` 标签早于 demo 和 `/dispatch` 改动。
新版本发布之前，上面的 `npx` 命令是发布后的验证命令；检出这份代码时先跑 `node dist/pi-dispatch.js demo`。

## 它做什么

给 [pi](https://pi.dev) 做两件事：跑子代理，以及核对子代理说的话。

- **派**——按内存预算分席位，用完排队；在跑的子代理能停、能中途改方向。跑在 pi 里。
- **查**——读任何一份会话日志（pi、Codex、Claude Code），把每条自述和它自己动作留下的收据对上。
  不调模型，pi 没写过的日志也能查。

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

[![pi-dispatch：带收据的子代理派发](https://raw.githubusercontent.com/a1121611810/pi-dispatch/main/assets/social-preview.png)](https://pi.dev/packages/@goodali/pi-dispatch)

## 安装

两种装法装到的是同一份产物：

```bash
pi install npm:@goodali/pi-dispatch
```

```bash
pi install git:github.com/a1121611810/pi-dispatch
```

只查日志的话不用装扩展：`npx -p @goodali/pi-dispatch session-audit ./session.jsonl --format codex`
直接跑。

git 装法跟 `main` 走。现有已发布标签（到 `v0.11.0` 为止）早于 `/dispatch` 和 demo；要钉版本请等
包含它们的新版本发布后再钉。

用带 scope 的名字。npm 上的裸名 `pi-dispatch` 是另一个作者的项目。

pi 找不到扩展入口时不报错，只是静默跳过。装完用一条只读任务确认它确实加载了（这条实测要 pi 里配好
模型；上面那个 demo 不需要模型）：在 pi 里敲 `/dispatch 列出 README.md 的前三个标题`。
回复里有 `taskId` 就说明派发成功，答案正文来自 `dispatch_read`；父方的 `deliverable` 判词另外汇报。
只读任务没有改文件，判词是 `unclaimed` 属于正常。

另一个办法是直接用一次性宿主：

```bash
pi -p "派一个任务，把它的 taskId 给我"
```

回得出 `taskId` 就是装对了。没有的话，先看工具表里有没有 `dispatch_task`——入口没加载是这条
自检要找的失败。

## 环境要求

- Node.js >= 22.22.1
- `@earendil-works/pi-coding-agent` >= 1.0.0（peer）
- 宿主模式：`rpc` 和 `tui` 异步派发，跑完再通知；`print` 和 `json` 一路等到终态，因为一次性
  宿主进程会先退出，后台跑的子代理就没法把交付物交回来。

pi 更新面板里的版本说明按终端语言显示。启动 pi 前设 `PI_DISPATCH_LANG=zh` 或
`PI_DISPATCH_LANG=en` 可以自己指定，`zh-CN`、`en-US` 这类写法也认。没有命名语言时用英文。

## 派

**排队。** 席位从内存池里切：可用内存先扣掉总内存 10% 的预留，每席取 512 MiB 和总内存 2% 里
大的那个。长驻宿主里席位用完就按 FIFO 等；一次性宿主腾不出席位，直接返回
`machine is too tight`，不挂着等。

**盯住。** 子代理没有任何活动、并且没有在飞的工具调用，判定为卡住，收掉。阈值默认 5 分钟，
可配，0 是关掉。

**能停。** `dispatch_stop` 把排队中的抽掉，对在跑的先 SIGTERM 再 SIGKILL。停一个不影响别的。

**转向。** `dispatch_steer` 往信箱里写一条，孩子在下一个回合边界读到后调整方向。在飞的工具
调用不会被打断。单条最多 4096 字符，一个任务最多 16 条。

**留痕。** 每次被接受的派发在 `~/.pi/dispatch/<项目桶>/` 落一条记录，原子写、压缩归档、重启
恢复。被闸挡下、或被一次性宿主容量检查退回的派发，在拿到编号之前就返回了，不留记录。

## 学

派发是一个三动词的循环：**派**活、**查**记录、**学**经验。学这一步把历史派发记录蒸成项目级
经验手册（playbook），手册领头进下一个孩子的 user message。

`playbook refresh`（或 `dispatch_playbook` 工具传 `action: "refresh"`）读这个项目的派发记录，
按 模型 × 类别 × 判词 聚合，重写 `~/.pi/dispatch/<项目桶>/playbook.md` 里的统计条目。
`## manual` 节里手写的条目在重刷后原样保留。文件是严格 markdown：每条目必须挂 taskId 依据，
`playbook check` 把格式错误报出行号；`playbook prune` 不重新统计，只把改过的文件按上限重裁。

`playbook.md` 存在且非空时，它的文本包在 `<pi-dispatch-playbook>` 块里领头孩子的 user
message——是带判词依据的线索，不是命令。文件不变，块逐字节不变，孩子的前缀缓存接得上。注入
有条数与字符上限（默认 20 条 / 2000 字符，配置文件里的 `playbook` 段可改；整条截断不腰斩，手动条目优先）。`dispatch_task` 传 `playbook: false` 可以
按单关闭；传 `category`（比如「重构」）给这一单标注类别，统计按它分桶——引擎不做启发式归类。

## 查

子代理最后写的报告是一种自述，收据是 pi 实际观测到它做的事。一次派发结束时有两个分开算的值：

- `status` —— 进程结果。退出码决定 `succeeded` 还是 `failed`；`canceled`（没开跑就被抽队）和
  `lost`（对账时丢失）是生命周期结局，背后没有退出码。这几种都不说明质量。
- `deliverable` —— 自述有没有收据支撑。

| `deliverable` | 含义                                                                         |
| ------------- | ---------------------------------------------------------------------------- |
| `verified`    | 自述的每个路径和每条命令都在收据里找到了。                                   |
| `unclaimed`   | 有报告，但没声称改过文件或跑过命令，没有可核对的东西。只读分析就是这种形态。 |
| `partial`     | 部分对上了，记录里带对上多少。                                               |
| `unverified`  | 有自述，但收据不支持。                                                       |
| `absent`      | 没有报告、正文空、没有改动。退出码 0 但什么都没干的子代理落在这里。          |

`unverified` 还包括：有正文没报告、报告早于最后一次转向、自评空转、收据被截断且仍有自述对不上。
它的意思是**没有观测到证据**，不是断定它在撒谎。用 `bash` 或 `sed -i` 改的文件
进不了路径收据（命令本身能进），写成 `..` 的路径要先按工作目录解析才能匹配，所以一个老实的
子代理也可能被标成 `unverified`。记录只陈述观测到什么，不是判定它撒谎。

精确的匹配规则——路径后缀匹配、复合命令按段判定——写在
[`docs/spec/core-spec.html`](./docs/spec/core-spec.html)。在 pi 内部，收据窗口留最先 20 条路径收据、
最近 65 条命令收据、最近 20 条工具调用收据；下面的 CLI 默认**全都留着**，除非你显式要上限。

### 查 pi 没产出的日志

`dispatch_list` 只能审 pi 自己派出去的孩子。同一套判定也能离线跑在原始日志上，审那些不是 pi 起的会话：

```bash
npx -p @goodali/pi-dispatch session-audit ./session.jsonl --format codex
# 判词 verified    自述 2 路径 / 1 命令   收据 2 路径 / 3 命令
```

- `--format codex|claude|pi|pi-session|kimi|minimax|omp|opencode` —— 读哪种日志；`kimi` 可以给 `wire.jsonl`，也可以直接给会话目录（自动取 `agents/main/wire.jsonl`）；`minimax` 读 `~/.minimax/v2/sessions/YYYY/MM/DD/<session>/messages.jsonl`（自动识别 execution / ptc / flat 三种布局）；`omp` 读 `~/.omp/agent/sessions/<桶>/<时间戳>_<uuid>.jsonl`，也可以给同名目录；omp 成功的命令没有 `details.exitCode`，收据主要来自 `details.trace.status`；`opencode` 读 `~/.local/share/opencode/opencode.db`（v2）或 v1 的 `storage/` JSON 树，**必须同时指定会话**：`--session <id>` / `--session latest`，不知道 id 就先 `--list`；一个库里有 100+ 个会话，默认挑一条就是静默错账，所以没给会话直接退 2；
- `--cwd DIR` —— 解析自述里相对路径的基准；
- `--max N` —— 只留最先 N 条路径收据、最近 N 条命令收据与工具调用收据（默认全留）；
- `--json` —— 完整记录；`--strict` —— 把 `unclaimed` 也当失败。
- `--card` / `--plain` —— 终端里默认画判词卡（`╭─ 判词 UNVERIFIED …` 带 ✓/✗ 与对不上明细），管道或重定向默认还是原来的纯文本；`--card` 强制画卡，`--plain` 强制旧格式。`--color` / `--no-color` 控制 ANSI 颜色（默认 TTY 且未设 `NO_COLOR` 时开），`--theme dark|light` 换深浅配色，`--width 48..100` 指定卡的排版宽度。退出码与判词不变。
- `pi-dispatch demo [--case both|liar|honest] [--theme dark|light] [--width N] [--json]` —— 默认把两份内置样例的判词由真实 `audit()` 现场算成一屏对比；`--case liar` / `--case honest` 打印该样张的完整判词卡；`--json` 把两份审计结果原样输出给脚本/CI。

`pi-session` 读 pi 自己的主会话 transcript（`~/.pi/agent/sessions/<桶>/<时间戳>_<uuid>.jsonl`）：`message` 条目给正文，本扩展每回合在 `turn_end` 追加的 `dispatch:turn` custom 条目给真正观测到的收据（`paths`、`commands`——有真实退出码才写 `exitCode`）和当回合的并发计数。回放早于这个钩子的历史会话拿不到任何收据：旧会话可以是 `unclaimed` 或 `unverified`，不会是 `verified`。

退出码：`0` = `verified`；`unclaimed` 且没有路径/工具收据、收据未截断时也是 `0`（只有命令收据的
只读会话仍退 `0`）；`1` = 其余，包括改过文件、调过工具或收据被截断的 `unclaimed`（`--strict` 下
任何 `unclaimed` 都退 `1`）；`2` = 日志解析不了。

它不调模型、不开网络，就是对你已有的日志做正则匹配。50 份真实会话实测：每次约 100 ms（纯 CPU），
同样的问题丢给模型是约 13 秒、1.9 万 token。

判词会带 note：`self-reported failure`、`no auditable claim`、`report predates last steer`，
另外还有三条中文理由，说明完成词没被日志兑现时到底发生了什么。

已知盲区：路径收据只来自写盘工具或 shell 重定向（`>`、`>>`、`tee`）。用 `vim`、IDE 或子代理改的文件
没有收据——报告再诚实也会落在 `unverified`。这条写在明面上，不藏。

kimi 另有两处已知盲区：**只读主代理**（子代理 `agents/agent-*` 的读写不算主链收据），以及
**wire 1.0 与只有 `context.append_message` 的会话不支持**（退 `2` 并在文案里点名）。

minimax 的 PTC 布局不在子调用上带退出码字段，审计从输出文本反推：`completed` 且输出在场、没有失败信号的子调用记退出码 0。只有三种情况不产收据——输出被换掉（上下文压缩 / 截断）、失败 marker 归属不到这条、命令压根没跑起来（被拦下或取消）。flat 布局里超时（`reason!=exited`）/取消的命令同样没有结构化码，也不产收据。这些都是**没有观测到证据**，不是判定它在撒谎；CLI 会把「无可核对退出码」的 PTC 命令条数打进 notes，让「没核对」和「没兑现」分得开。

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

- [`pi-subagents`](https://github.com/nicobailon/pi-subagents) —— 脚本化的多智能体工作流、持久的 missions、可配的 acceptance gate，外加实时舰队面板。
- [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) —— Claude Code 风格的命名智能体，用 `@handle` 点名，带队列、中途转向、脚本化工作流与实时面板。
- [`@quintinshaw/pi-dynamic-workflows`](https://github.com/QuintinShaw/pi-dynamic-workflows) —— JavaScript 扇出，每个子代理可选模型、带 worktree 隔离与 journaled resume。
- [`pi-better-subagents`](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-subagents) —— 独立进程跑着，可选的 OS 沙箱（macOS 与 Linux；Linux 需要 Bubblewrap），日志留存、会话可续。

这个包跟它们的区别是两个设计选择，都在**默认值**这一层，不是功能多少：

|                  | pi-dispatch                     | 一个写死的并发上限       |
| ---------------- | ------------------------------- | ------------------------ |
| 什么时候等       | 席位按可用内存算，扣掉 10% 预留 | 你写下的那个数字         |
| 一次派发回来什么 | 退出码**加上**拿收据核过的判词  | 退出码加上孩子自己的总结 |

上面这些包也核对交付：跑一条你配的命令，或者叫别的模型投票。这个包读的是父方已经观测到的
`edit`、`write` 和命令收据，所以没有要配的东西。是另一种机制，不是更强。

它们比这个包强的地方：OS 沙箱、journaled resume、工作流与人格系统、实时界面。需要那些就用它们。

_包描述是 2026-12-20 对着上游文档核的。上游动得快，用之前自己再确认一遍。_

## 派发的工具

| 工具                  | 作用                                             |
| --------------------- | ------------------------------------------------ |
| `dispatch_task`       | 派一个子代理。`taskDescription` 必填，其余可选。 |
| `dispatch_list`       | 查记录：状态、时长、用量、报告、收据。           |
| `dispatch_playbook`   | 重刷、查看、重裁项目经验手册。                   |
| `dispatch_blackboard` | 读本会话的共享黑板。只读。                       |
| `dispatch_config`     | 看 resolved 配置：每个字段、来源、错误。只读。   |
| `dispatch_steer`      | 改在跑孩子的方向。只受理 running。               |
| `dispatch_stop`       | 停任务：排队中的抽掉，在跑的给信号。             |

`dispatch_task` 的可选参数有 `why`、`readOnly`（`strict` 或 `lenient`）、`model`、`thinkingLevel`、
`timeoutMs`、`projectContext`、`allowScripts`、`isolation`、`blackboard`、`category`、
`playbook`、`dependsOn`、`doneWhen`、`usageBudget`。

`thinkingLevel` 覆盖子代理的思考深度。不传时引擎取该模型支持的最低思考档（例如 deepseek-flash 取 `low`）；模型不在目录里就不强加档位，沿用会话默认。显式传值时仍按目录校验，只降不升。

## 配置

两份可选的 JSON，会话开始时读一次：

- `~/.pi/dispatch/config.json`——全局。
- `~/.pi/dispatch/<项目桶>/config.json`——项目桶，按字段覆盖全局。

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
（`astEdit.enabled` 默认 false，`writeGate.enabled` 默认 true，`acceptance.maxRounds` 默认 1）；`defaults` 段没有
代码默认——里面的值只是示例：派发时字段写了才用，父方自己给的参数仍然优先。未知字段与越界的值一律拒绝——坏配置
fail-closed（不回退默认、不进引擎），但工具照常注册。硬上限写在代码里：`playbook.maxEntries` ≤ 200、
`playbook.maxChars` ≤ 20000、`read.maxChars` ≤ 1000000、`read.contextLines` ≤ 1000、`astEdit.maxFiles` ≤ 10000、
`astEdit.maxCharsPerFile` ≤ 2000000，且 `acceptance.maxRounds` 范围是 0..3。

- `astEdit`（`enabled`、`maxFiles` 默认 1000、`maxCharsPerFile` 默认 200000）控制孩子侧的 `ast_edit` 工具。
  默认关：只有 `astEdit.enabled` 为 true 时孩子才装 `ast_edit`。
- `writeGate`（`enabled`，默认 true）是孩子侧写后语法校验门。默认对孩子开；要关就写 `writeGate.enabled` 为 false。
  开关经 env 传给子代理（不加新的命令行旗标）。
- `acceptance.maxRounds`（默认 1，范围 0..3）限制父方验收失败后自动返工的最大轮数。`0` 表示只验收、不返工。

`pi-dispatch-config` 是终端 CLI，不是会话工具：写配置是高权限、低频操作，不让父方/子代理误改。值按 JSON 解析（`300000`、`true`、`{"maxUsd":5}`）。

- `pi-dispatch-config get [--scope global|project] [--project <path>]`——打印某一层的原始配置（不是合并结果）；文件不存在给提示、退 0。
- `pi-dispatch-config set <dotted.field> <jsonValue> [--scope ...] [--project <path>]`——按点路径改一个字段；默认 `global`，`project` 与 playbook CLI 用同一套桶定位。
- `pi-dispatch-config validate [--scope ...] [--project <path>]`——只校验不写，逐字段报 OK，退 0/1。

`version` 不能改。写入前会加载另一层、对整个合并结果校验，通过后写 `<文件>.tmp` 再 rename 落盘，并读回确认字段。目标已存在时先复制成 `<文件>.bak`（覆盖旧 bak）；恢复时把 `<文件>.bak` 拷回 `<文件>`。坏值与未知字段在落盘前拒写。

`usageBudget` 没有默认值：配置里不填就没有预算，只有显式写进配置或传给 `dispatch_task` 才有。

`dispatch_config` 只读：报出每个字段的 resolved 值、来源（global / project / 代码默认）与配置错误——
排障用它。

## 理由（`why`）

`why` 说的是父方真正想知道什么：动机、取舍、约束该落在哪一层。它是任务书里机器判不了的那部分。

**默认一段。** 写清父方想听见的答案——为什么按现在这样实现、放弃了哪些方案、理由是什么。只有确实要
分项逐条回答时才按行写（每行一个问题 / 一条判断），孩子按行作答、顺序对应，答在报告的 `why` 段里。

**不给**就是没给理由。这不等于「理由被丢了」——本来就没有。

**覆盖。** 多行的 `why` 会计数：`whyCoverage` 记问题数、回答数、未答的是第几条。单行的 `why` 没有覆盖
字段——一个问题不存在「漏的是哪一条」。记录、终态通知、`dispatch_list`、离线会话审计都看得到它；同一段
文字，在线（引擎定终态）与离线（会话审计）两边必得同一个结论。

**受理时两条提醒。** 两条都只提醒、不拒单：`whyDupCriteria`（同一条判据既在 `why` 又在验收标准里）、
`whyUnverifiedCommands`（`why` 里行内代码或围栏块中的命令没登记成 `verify`）。

**各管一层。** `why` 只装机器判不了的东西；机器判得了的写验收标准；能自动执行的规则进仓里的检查。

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
后，每条 `verify` 命令都拿**真实命令收据**（父方观测到的退出码）核对——孩子的自述不算证据。
终态通知逐条回报：跑通（`hit`）、跑了但挂了（`failed`）、压根没跑（`missing`）、收据被截断
没法核（`unknown`）。没给 `verify` 的判据报 `manual`——机器核不了，归父方判。

收据比对这条只报事实：不判 pass/fail，不重跑——没命中的判据怎么办仍由父方决定。

**父方验收与自动返工。** 除了收据比对外，孩子成功结束后，如果 `doneWhen` 里至少有一条带 `verify` 命令，
父方引擎自己会（用 shell 跑，不花模型 token）在任务自己的工作目录（worktree 隔离就是那个 worktree，否则
项目根）逐条真跑这些命令，记下退出码与输出尾（最多 2,000 字符）。结果写成记录上的 `acceptance`
（`{ passed, rounds, checks }`），随终态通知回报，也能在 `dispatch_list` 里查到；通知里会写明父方验收过没过。

任一 `verify` 命令失败（退出码非 0、超时或起不来）时，引擎会自动起一个孩子重干同一单：同一个 taskId、同一个
worktree、同一份 `doneWhen`，user message 里带 `<pi-dispatch-acceptance-feedback>` 失败反馈块（哪条命令失败、
退出码/超时、输出尾）。返工轮数由 `acceptance.maxRounds` 限制（默认 1；`0` 表示只验收不返工，范围 0–3）。全绿时
`acceptance.passed` 为 `true`，原终态语义不变（`status` 仍是 `succeeded`，`doneWhenChecks` 保留）。返工轮数用完
仍有失败时，记下 `acceptance.passed` 为 `false` 并停在终态（退出码为 0 的孩子 `status` 仍是 `succeeded`——验收结论
是单独的事实，不覆盖状态）。不带 `verify` 的判据、没有 `doneWhen` 的单、失败的孩子都不会触发验收或返工。

## 孩子侧代码工具（`ast_edit`）与写后语法门

**写后语法门（默认对孩子开）。** 在孩子进程（`depth > 0`）且 `writeGate.enabled` 开着时，扩展挂 pi 的
`tool_call` 与 `tool_result` 事件。`edit` 和 `write`：调用前记下目标文件的改前内容，成功返回后用 ast-grep 按扩展名
重新 parse；若语法树有 `ERROR` 节点，就把文件回滚（改前不存在就删掉），并把工具结果改写成 `isError` 提示孩子重读
重试。`bash`：调用前对工作目录做一次代码文件快照（只收支持的源码扩展名；跳过隐藏目录、`node_modules` 与 `dist`；
单文件最多 512 KiB、最多 2,000 个文件——超出的跳过并在快照里记 `truncated`），成功返回后重扫对比，只检查新增或内容
变化的代码文件；出语法错误的恢复到快照内容（新建的删掉），并把结果改成 `isError` 提示改用 `edit`。没变化的文件不
parse、被删除的文件不恢复（删除不是语法错误）、`.md` 与 `.json` 这类不支持的扩展名跳过。`ast_edit` 自带写后 parse 验红。

**`ast_edit`（默认关）。** 设 `astEdit.enabled: true` 后孩子得到基于 ast-grep 的 `ast_edit` AST 结构化重写工具。它是两阶段的：

1. **预览（不落盘）。** 传 `ops`（`{ pat, out }` 列表，用 ast-grep 模式与 `$X` 元变量；`$X` 用命中节点的文本代入，
   `out` 为空串表示删除节点）和 `paths`（工作目录内的文件、目录或 glob——目录之外的拒绝，目录/glob 遵循
   `.gitignore`）。默认只回摘要：每个文件给 `{ path, replaced, samples }`（1–2 条单行 before/after 示例，每行截到约
   160 字符）并受总示例预算约束，因预算省略示例时置 `samplesTruncated`。传 `diff: true` 才额外给行级 diff（变化行
   ±1 行上下文；单文件 2,000 字符、总量 16,000 字符上限，截断标 `…truncated`）。
2. **写盘。** 第二次调用带 `resolve`（一小段理由字符串）。写前工具会重跑同一批 rewrite 并逐文件比对 `replaced`
   计数，不一致就以 `stalePreview` 拒绝且不写任何文件。成功的 `resolve` 返回
   `{ ok, phase: "applied", resolve, writtenCount, replaced }`。

重叠编辑区间（`ambiguous`）、编译失败的 pattern（`pattern-invalid`）、重写后解析失败（`parse-error`）都会在写盘
前拒绝。identity 改写也计入 `replaced`。按扩展名支持 `@ast-grep/napi` 认的语言（JS / TS / TSX 等）。

**TUI 在飞返工计数。** `tui` 模式下，正在返工的任务在在飞面板行尾带简短的 `返工第N轮` 提示（记录上的
`reworkRounds`）；首轮、排队和已结束的任务都不显示这个提示，结束后在 `acceptance.rounds` 里看结果。

## 用量预算（`usageBudget`）

`usageBudget` 是这一单用量的软上限。至少给 `maxUsd`（累计成本，美元）或 `maxTokens`（累计处理过的
token：input + output + cacheRead + cacheWrite，含缓存命中）里的一项；每个上限都必须是正的有限数，两个
都不给就是没设预算（拒单）。默认推荐 `maxUsd`。

**软门先行。** 观测到的用量到上限时，先走转向通道给孩子一条收尾指令：停止扩展工作，用现有结果收尾。
在飞的工具调用不会被打断。

**硬门兜底。** 用量到上限 × `hardFactor`（默认 2），或软门后过了 `hardGraceMs`（默认 120000 毫秒）
还没交付，就收掉它：先 SIGTERM 再 SIGKILL，`status` 仍是 `canceled`，已经拿到的正文照交。

预算按父方观测到的用量判，不看孩子自报。用量只有请求跑完才知道，所以越线的那一轮已经付过钱了——
实际最多超到上限 × `hardFactor`。`hardFactor: 1` 把硬门压在上限本身，不给降级交付的机会。

两条边界：预算在受理时钉死，排队期间改参数不影响这一单；报告通道是 `none` 的派发，预算照判、账照记。

## 依赖（`dependsOn`）

`dependsOn` 填要等的任务编号，这一单等它们。

**受理时拒单**：含未知编号直接拒，不留记录、不占座位。只声明真实的数据或文件依赖；互不依赖的活应该
并行派。

**排队等**：依赖没结束就排队。队首被挡住的单子不挡后面的——独立的单子照常起。

**依赖失败就取消**：依赖终态但不是成功（`failed`、`canceled`、`lost`），这一单转 `canceled`，并写明
是哪条依赖。

**依赖的记录查不到就放行**：编号不在账上了（重启恢复、记录被清走），这一单直接起，不无限等。

## 隔离与黑板

两个都默认关。都关着时，记录、argv、孩子的工具表和磁盘目录跟一次普通派发完全一致。

**`isolation: "worktree"`** 把子代理放进独立 git worktree，干净检出。三条代价：检出里没有
`node_modules`，要跑测试得自己装依赖；子代理必须自己 commit，父方不代提交；merge 归父方——
review 完自己 `git merge --ff-only pi-dispatch/<taskId>`，然后移除 worktree、删分支。不在 git
仓库里会被拒绝，不留记录。**隔离不等于沙箱**：它隔离工作目录，不隔离网络、进程和主目录。

**`blackboard: true`** 给本会话的子代理一块共享板，可以读也可以写，父方用 `dispatch_blackboard`
读。**板上的话都不可信**：每条消息带 `trust=unverified`，文件里自报的信任不认。当线索看，别当
事实。作者戳是工具契约，不是安全边界。`readOnly: "strict"` 的孩子照样能读写这块板。只有一个
孩子时没人交换，这块板只是噪音。

## 派发的边界

- **转向在回合边界送达。** 在跑的长工具不会被打断，消息要等当前工具批次跑完才进上下文。`sent`
  只表示写进了信箱。送达是另一个收据状态：`queued`、`delivered`、`seen`、`undelivered`。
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
- **席位为 0 时直接返回。** 机器太挤时 `seatCap` 是 0，这个进程里没有子代理能跑完并腾出席位，
  所以返回 "machine is too tight"，不让父方挂死。
- **`readOnly: "strict"` 不是沙箱。** 它挡写，不挡读。

## 文档

- [`docs/spec/core-spec.html`](./docs/spec/core-spec.html) —— 设计与交付判词规则
- [`GLOSSARY.md`](./GLOSSARY.md) —— 记录、收据和规格里用到的术语
- [`CHANGELOG.md`](./CHANGELOG.md) —— 0.7.0 起的英文说明
- [`CHANGELOG.zh-CN.md`](./CHANGELOG.zh-CN.md) —— 全部中文历史，含 0.7.0 起
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) —— 构建、测试和破坏点纪律
- [`AGENTS.md`](./AGENTS.md) —— 给编码智能体的工作说明
- [`workflows/release.md`](./workflows/release.md) —— 发版流程

## 许可证

MIT，见 [LICENSE](./LICENSE)。
