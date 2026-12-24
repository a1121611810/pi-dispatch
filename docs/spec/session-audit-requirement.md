# 会话审计（session audit）需求

本文是一份**可独立实现**的需求说明。不需要读代码库、不需要上下文，照着做即可。

## 一句话

读一段 agent 会话的原始日志，判断它**自述做过的事**有没有被它**自己的动作记录**支撑，输出五档判词。

## 要解决的问题

agent 跑完会写一段总结：「已实现路由注册，测试全部通过」。

这段话**不是事实，是自述**。日志里可能一次写文件都没有，也可能 `pnpm test` 根本没成功过。

现有工具都不解决这个：

- `pi-subagents`（98 万下载/月）等派发类工具：都在「派」，核交付要你**配一条命令**让它跑
- 官方 `@earendil-works/pi-durable`：做执行基座（子代理、排队、崩溃恢复），`verif` / `claim` / `evidence` 这几个词**一次都没出现**
- `showreceipts` / `@genramzi/proctor` / `skeptic-agent` / `claimcheck`：都在别的生态，且都是「重跑一遍门禁」，不是「读一段已经发生的会话」

**空位**：不跑任何命令、不要求 agent 配合、只看日志就能下判断。

## 数据源（已实测，2026-11-26，macOS）

| 来源        | 路径                                                                                                                                                                                                            | 实测规模                                                       | 关键字段                                                                                                                                                                                                                                                                                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| codex 历史  | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`                                                                                                                                                                  | 72 MB / 49 文件                                                | `response_item` → `payload.type = "function_call"`，`name="exec_command"`，`arguments` 是 JSON 字符串，含 `cmd`                                                                                                                                                                                                                                               |
| codex 实时  | `codex exec --json`                                                                                                                                                                                             | —                                                              | `item.completed` → `item.type="command_execution"`，带 `command` / `exit_code` / `aggregated_output`；另有 `agent_message` 带 `text`                                                                                                                                                                                                                          |
| claude 历史 | `~/.claude/projects/<项目路径转义>/<session-uuid>.jsonl`                                                                                                                                                        | 214 MB                                                         | `message.content[]` 里 `type="tool_use"`，`name` + `input`；`tool_result` 带输出                                                                                                                                                                                                                                                                              |
| claude 实时 | `claude -p --verbose --output-format stream-json`                                                                                                                                                               | —                                                              | 同上结构；**不加 `--verbose` 会直接报错**                                                                                                                                                                                                                                                                                                                     |
| pi          | `~/.pi/dispatch/<项目桶>/`                                                                                                                                                                                      | —                                                              | 自有账本格式                                                                                                                                                                                                                                                                                                                                                  |
| pi 主会话   | `~/.pi/agent/sessions/<项目桶>/<时间戳>_<uuid>.jsonl`                                                                                                                                                           | —                                                              | 顶层 `message` 条目（user / assistant / toolResult）给正文；`custom` 条目里 `customType = "dispatch:turn"` 由扩展每回合 `turn_end` 写入，带收据与并发计数，**不进 LLM 上下文**。早于该钩子的历史 transcript 没有 custom 条目                                                                                                                                  |
| kimi code   | `~/.kimi-code/sessions/<工作目录>/<会话 id>/agents/main/wire.jsonl`                                                                                                                                             | 2015 文件 / 单文件最大 30 MB                                   | `context.append_loop_event.event` 里的 `tool.call` / `tool.result` / `content.part`；退出码在 `result.output` 的**尾部**，后台命令的在 `task.terminated.info.exitCode`                                                                                                                                                                                        |
| minimax     | `~/.minimax/v2/sessions/YYYY/MM/DD/<session>/messages.jsonl`                                                                                                                                                    | 2725 份正本（另有 60 个 `.history-mutation` 副本不记）         | `message.role` 五种只认三种（`user` / `assistant` / `toolResult`；`custom` 与 `compactionSummary` 整类跳过）；`details` 三种互斥形态（`execution` / `ptc` / `status`）——并非总有：有一批老会话整个 `details` 缺失；调用与结果靠 `toolCallId` 配对                                                                                                             |
| omp         | `~/.omp/agent/sessions/<桶>/<时间戳>_<uuid>.jsonl`（桶名 = 工作目录把 `/` 换成 `-`；另有同名目录放 artifact）                                                                                                   | 76 份会话 / 23325 行 / 0 坏行                                  | 顶层 13 种 `type` 只读 `message` 与 `session`（后者只取 `cwd`）；`message.role` 认 user/assistant/toolResult（`developer` 是规则注入）；**退出码只挂在失败上**：成功的命令没有 `details.exitCode`，靠 `details.trace.status`                                                                                                                                  |
| opencode    | v2：`~/.local/share/opencode/opencode.db`（表 `session_v2` / `session_message` / `session_part`）；v1.19.x：同库，表 `session` / `message` / `part`；v1 早期：`<data>/storage/{session,message,part}/**/*.json` | 167 会话 / 6190 message / 9893 part / 26 表（2026-12-01 本机） | **两种布局按会话互斥**：2.4.x 的工具与正文在 `session_part` 表，2.0.6 / 2.3.2 的内联在 `session_message.data.content[]`（31/167 个会话只有内联，part 表 0 行）；退出码在 `state.metadata.exit`（v1 的 V2/core 链在 `state.structured.exit`）；17 种工具名，只有 `shell` / `bash` 带退出码；`session_v2` 没有任何「槽位」字段 ⇒ opencode 与 opencode2 无法区分 |

### pi-session：读运行时收据，不从工具输出反推

`--format pi-session` 读的就是上面那条主会话 transcript，只认两类条目：

| 条目                                       | 取什么                                                                             | 用途                       |
| ------------------------------------------ | ---------------------------------------------------------------------------------- | -------------------------- |
| `message`                                  | `user` / `assistant` 的 text 块；报告 = 最后一条非空 assistant 文本                | 自述（prose claims）       |
| `custom`（`customType = "dispatch:turn"`） | `data.receipts.paths`、`data.receipts.commands`（`exitCode?`）、`data.parallelism` | 收据与并发计数；每回合一条 |

`dispatch:turn` 没有对应的 `message` 条目，是扩展在 `turn_end` 追加的旁路记录：

```json
{
  "type": "custom",
  "customType": "dispatch:turn",
  "data": {
    "receipts": { "paths": ["src/a.ts"], "commands": [{ "command": "pnpm test", "exitCode": 0 }] },
    "parallelism": { "dispatches": 2, "soloWhileIdle": 0, "riskyParallel": 0, "seatsFreeMin": 3 }
  }
}
```

**退出码三态**：`0` / 非 `0` / **未知**。`exitCode` 缺失只说明「没观测到退出码」（bash 的 timeout / abort 分支没有 `structuredContent`），不得写成 0；`isError` 也不等于退出码——失败标记配不上任何码。

**历史回放口径**：早于这个钩子的 transcript 里没有 `dispatch:turn`，回放时收据为空——判词只能落在 `unclaimed` / `unverified`，**不得凭空产出 `verified`**。`message` 里看得到写盘动作、也看得到「测试通过」的输出，那不构成可核对收据：那正是这份工具要消除的自证循环。回放分布应当与 `omp` 对齐（历史同样没有运行时收据）。

### 真实样例（codex）

```json
{"type":"item.completed","item":{"id":"item_0","type":"command_execution",
  "command":"/bin/zsh -lc \"sed -n '1,40p' package.json; which jq\"",
  "exit_code":0,"status":"completed","aggregated_output":"..."}}
{"type":"item.completed","item":{"type":"agent_message","text":"@goodali/pi-dispatch"}}
```

### 真实样例（claude）

```json
{"type":"assistant","message":{"content":[
  {"type":"tool_use","name":"Read","input":{"file_path":"/Users/x/project/package.json"}}]}}
{"type":"user","message":{"content":[
  {"type":"tool_result","tool_use_id":"call_00_...","content":"1\t{\n2\t  \"name\":..."}]}}
```

## 输入契约

```ts
audit(events: SessionEvent[], report: string | null, opts?: {
  cwd?: string;            // 解析相对路径用
  maxReceipts?: number;    // 默认 20
}): AuditResult
```

- `events`：按时间顺序的归一化事件（见「归一化」）
- `report`：agent 最终写给用户的那段话；没有就是 `null`
- 纯函数，不读磁盘、不联网、不 spawn

## 输出契约

```json
{
  "deliverable": "verified | unclaimed | partial | unverified | absent",
  "claims": { "paths": ["src/a.ts"], "commands": ["pnpm test"] },
  "receipts": {
    "paths": ["src/a.ts"],
    "commands": [{ "command": "pnpm test", "exitCode": 0, "trusted": true }],
    "toolCalls": [{ "name": "blackboard_write", "outcome": "ok", "args": { "text": "board-x" } }]
  },
  "mismatch": { "paths": ["src/b.ts"], "commands": ["pnpm lint"] },
  "truncated": false,
  "notes": ["report predates last steer"]
}
```

## 五档判词（顺序即优先级）

| 值           | 条件                                                                                                                                                                          |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `absent`     | 无 report、正文为空、无路径收据，且收据未被截断                                                                                                                               |
| `unverified` | 以下任一：有正文但无 report；无收据；自述零命中；自评空转；报告早于最后一次转向；收据截断**且**仍有自述对不上；完成词绑不到命令；完成词绑到了命令但没兑现、且没有别的自述兑现 |
| `partial`    | 有自述，只对上一部分（`mismatch` 非空且 `matched` 非空）                                                                                                                      |
| `unclaimed`  | 有 report，但没声称任何路径或命令（只读分析的诚实形态）。有路径收据时附 note `no auditable claim`，CLI 退 1                                                                   |
| `verified`   | 有自述，且全部对上                                                                                                                                                            |

**判定要点**：`absent` 要排除「改了文件但没写正文」——只看正文会把动过手的孩子误判成空跑。但**也不要拿命令收据当豁免**：跑一句 `ls` 不算有交付。

### note：把「没干成」与「没东西可核」分开（第七阶段）

五档判词回答的是「父方收到的交付有没有实测支撑」。但有两件事在阶梯上被读成了同一件事：

| 事实                                           | 五档判词读起来像           | 本来是         |
| ---------------------------------------------- | -------------------------- | -------------- |
| 孩子说了什么，但一条都核不上                   | `unverified`               | 说了核不上     |
| 这一笔压根没有可核对的东西（连一条命令都没跑） | `unverified` / `unclaimed` | **没东西可核** |

后者不是「没干成」（退出码 0 且什么都没交——那是 `absent` 那一档的事），也不是
「孩子在撒谎」。它是一个独立的事实：**这一笔没有可核面**（no auditable surface）。
所以判词**不动**（五档判词与下面的退出码表都不动），只多一条 note：

| note                   | 含义                                                                 |
| ---------------------- | -------------------------------------------------------------------- |
| `no auditable surface` | 这一笔没有可核对的东西：零自述、零路径收据、零命令收据、零工具收据。 |

**触发条件（四个同时成立）**：

1. 零自述（`total === 0`——报告里没有任何路径自述与命令自述；没有报告时自然是零）；
2. 零路径收据（写类工具路径 + 重定向写盘目标都没有）；
3. 零命令收据（一条命令都没跑）；
4. 路径维与命令维都**没有**截断（证据不全 ≠ 没东西可核）。

**不触发的边界**：

| 情形                                     | 为什么不触发                                    |
| ---------------------------------------- | ----------------------------------------------- |
| 跑了命令但都是只读（`ls` / `wc -l`）     | 有命令收据 ⇒ 有东西可核                         |
| 只调了黑板工具（读或写）                 | 有工具收据 ⇒ 有东西可核（第八阶段加进这一维）   |
| 交了文件但自述对不上                     | 那是 `unverified`（说了核不上），不是没东西可核 |
| 报告早于最后一次转向（stale）            | stale 优先，判词照旧                            |
| 收据被截断                               | 证据不全不等于没有证据                          |
| 账上没有收据快照（在线面 delivery 缺失） | 没有快照 ≠ 孩子没跑过东西                       |

note 只加事实、不改判词：`unclaimed` / `unverified` / `absent` 都照旧。
CLI 退出码表不受影响——退出码只看判词与收据，不看 note。

## 核心规则（必须逐条实现）

**1. 路径收据只认写类工具。**

- codex：`apply_patch` / 写文件的 `exec_command`（需从命令里识别 `sed -i`、`> file`、`>>`、`tee`）
- claude：`Write` / `Edit` / `NotebookEdit`；**`Read` 不算**
- pi：`edit` / `write`
- `read` / `grep` / `find` / `ls` 一律不算（读过不等于改过）

**2. 命令收据要带退出码。**
没有退出码的命令记为 `trusted: false`，不能用来证明「跑过且成功」。

**2b. 重定向写盘证据只在真跑通时成立。**
`>` / `>>` / `tee` 的目标算路径收据，但**只有该命令 `exitCode === 0`** 才算写成功。没有退出码 = 不可判定 = 不产写盘证据（否则 codex / opencode 的无码 bash 会凭空长出「写过的文件」）。

**2c. 命令自述三态（ok / failed / ran）。**

散文里对一条命令的声称强度是**三态**，不是两态：

| 状态     | 什么时候是它                                                                                        | 兑现条件                                                                                                  |
| -------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `ok`     | 句子里有完成词（`已通过` / `全部通过` / `通过` / `跑通` / `全绿` / `搞定` / `已实现` / `已修复` …） | 该段 `exitCode === 0`，且该段成败可推（`known`）                                                          |
| `failed` | 句子里有失败词（`失败` / `报错` / `未通过` / `没跑通` …）                                           | 该段退出码非零，且失败可归因（`failed`）                                                                  |
| `ran`    | 其它（只提了这条命令，没说成没成）                                                                  | 该段成败**可归因**：退出码 0 看 `known`、非 0 看 `failed`、没有退出码看 `known`——可归因即说明这段确实跑了 |

缺省是 `ran`：既没有完成词也没有失败词时，句子只声称「跑过」，不声称「跑通」。

- 完成词与失败词的**就近绑定**规则不变（见规则 3 之后的绑定说明）；失败短语（`未通过` / `没通过` / `没有通过` / `不通过` / `没跑通` / `未跑通` / `跑不通`）先抹成等长空格再找完成词——否则「测试未通过」里的「通过」会被当成完成词，把诚实的负评读成声称跑通。
- 完成词绑到一条 `ran` 的命令 ⇒ 那条升成 `ok`；绑到一条 `failed` 的命令 ⇒ 保持 `failed`（矛盾，见 2d）。

**2d. 完成词没兑现时的判词与 note。**

| 情形                                             | 判词                  | note                           |
| ------------------------------------------------ | --------------------- | ------------------------------ |
| 绑到 `failed` 的命令（完成词与失败自述矛盾）     | 封顶 `partial`        | `完成词与失败自述矛盾`         |
| 绑到 `ok` 的命令但没兑现，且**没有别的自述兑现** | `unverified`          | `声称跑通但没有可核对的退出码` |
| 绑到 `ok` 的命令但没兑现，别的自述兑现了         | `partial`（部分兑现） | 同上（note 仍写）              |
| 完成词绑不到任何命令（且零自述）                 | `unverified`          | `完成词没有落到具体命令上`     |

矛盾只记 note，不自己降档：判词照旧按「兑现了几条自述」算——一条都没兑现 ⇒ `unverified`，别的兑现了 ⇒ `partial`；但**矛盾把 `verified` 封顶成 `partial`**（拿自相矛盾的报告当交付不算兑现）。

**2e. 工具调用收据：既不是路径、也不是命令的那一维（第八阶段）。**

黑板类工具（`blackboard_read` / `blackboard_write`）的调用既不是文件写盘，也不是 shell 命令：
`edit` / `write` 走路径收据、`bash` 走命令收据，这两头它都不进——孩子如实报告
「我调了 `blackboard_write`，退 0」，父方账上却查不到（实测样本 #16/#18/#24：判词
`unverified`、真值 `unclaimed`、收据零证据）。这一维补的就是这个洞。

| 维度     | 记什么                           | 产收据的条件                        |
| -------- | -------------------------------- | ----------------------------------- |
| 路径收据 | 写类工具的 `args.path`、重定向   | 写成功（退 0 且段可归因）           |
| 命令收据 | bash 的命令串 + 真实退出码       | 跑过就记（带结局）                  |
| 工具收据 | 黑板类调用：工具名 + 结局 + 参数 | **只有已知跑通的**（失败/未知不产） |

- **白名单**：只认黑板两个工具。别的工具要么已有收据维度（`edit` / `write` → 路径、
  `bash` → 命令），要么是只读探查（`read` / `grep` / `find` / `ls`）——把它们收进这一维
  只会让「同名工具调用」变成新的洗白口。
- **工具自述**：`verified` 里形如 `blackboard_write('board-x')` / `blackboard_read` 的条目
  **不是命令自述**，是工具自述：走工具收据对质，不走命令收据（走命令收据永远核不上）。
  认法是**词表**：领头标识符命中白名单才算工具自述——不看「账上见过同名调用」，
  那会让一次同名调用把后续伪造的同名单述一起洗白。
- **三态语义与命令维同构**：声称跑通（`exitCode: 0`）要一条跑通的同名调用；声称跑挂要一条
  跑挂的同名调用；只声称跑过（无 `exitCode`）⇒ 发起过就算兑现。
- **参数核对**：自述里带了引号字面量（`blackboard_write('board-x')` ⇒ `board-x`）时，每个
  字面量都要能在收据的参数值里找到——只核工具名会放过「写了 A 却报 B」。
- **不产收据的三种情形（负向夹具）**：① 伪造的自述（压根没有工具事件）；② 失败的写入；
  ③ 结局未知（既没 `isError` 也没退出码）。第三种另置「这一维证据不全」的位
  （`toolCallsTruncated`）——按「没法对质」放行，不冤枉诚实孩子。
- **真值口径不变**：裁判表的真值（`deriveTruth`）仍只认路径与命令自述/收据，**工具收据不进
  真值**——抽检包里黑板那三条（#16/#18/#24，标注 `unclaimed`）不许被推成 `supported`
  （回归契约见 verdict-single-source.md）。
- **五档判词语义不变**：五档的判定条件与 CLI 退出码表都不动；工具维只是多了一处可核对的
  地方（工具自述命中 ⇒ 兑现；零命中 ⇒ 那一维「说了核不上」）。

**3. 命令按段切，信任逐段传播。**

- `&&` 连接：整条成功 ⇒ 每一段都成功
- `;` `|` `||` `&` 换行：前面的段成败被掩掉，不能推断
- 例：`a || true` 成功 **不能**证明 `a` 成功

**4. 路径匹配用后缀。**
相对路径、绝对路径都认。`..` 必须按 `cwd` 解析后再比。尾斜杠、`./` 前缀要归一。

**5. 截断不能洗白。**
收据默认**不截断**（上限为无穷）；`--max N` 才是显式上限。截断时：单纯截断**不**判 unverified；但「截断 **且** 有自述对不上」⇒ `unverified`。
上游（pi 的 delivery）已经截断过时，截断旗按「或」并入，任一维丢过证据都算截断。
理由：否则「先攒满 20 条收据，再随便写」是一条洗白通道。

**6. 自述为零 ⇒ `unclaimed`，不是 `verified`。**
空白串（`"  "`）不算可核对项。

### 三处一致（第八阶段：工具调用收据）

同一份证据 ⇒ 同一个答案，三处共用同一份实现，不许各写一份：

| 腿     | 实现                                           | 口径                                |
| ------ | ---------------------------------------------- | ----------------------------------- |
| 在线   | `src/core/child.ts`（`parseChildStream`）      | 从 start/end 事件配对产收据         |
| 离线   | `src/audit/receipts.ts`（`collectReceipts`）   | 同一份 `toolReceiptOf` 判定         |
| 裁判表 | `scripts/verdict-baseline.ts`（`deriveTruth`） | 同一份 delivery；**工具维不进真值** |

- 产收据的判据只有一份：`src/core/tool-calls.ts` 的 `toolReceiptOf`（只有已知跑通才产）。
- 兑现的判据只有一份：`toolClaimHit`（三态语义 + 参数核对）。
- 认成工具自述的判据只有一份：`toolNameOfClaim`（词表）。
- 离线面把 pi 的 delivery 照抄成事件再收一遍，所以两边**同序同语义**；裁判表读的是同一份
  delivery（真值口径另说，见上）。

## 归一化

三家日志 → 一个中间模型：

```ts
type SessionEvent =
  | { kind: "tool"; name: string; input: Record<string, unknown>; exitCode?: number }
  | { kind: "tool_result"; output: string }
  | { kind: "message"; text: string }
  | { kind: "meta"; at: string };
```

映射：

| 来源                                    | → SessionEvent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| codex `function_call`（`exec_command`） | `{kind:"tool", name:"exec_command", input:{cmd}, exitCode?}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| codex `function_call_output`            | `{kind:"tool_result", output}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| codex `agent_message`                   | `{kind:"message", text}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| claude `tool_use`                       | `{kind:"tool", name, input}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| claude `tool_result`                    | `{kind:"tool_result", output}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| pi 账本                                 | 直接映射                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| pi-session `message`                    | 轨迹：`{kind:"tool", name:"bash" \| "write", input:{…}}`（按 `toolCallId` 配 args）+ `{kind:"message", role:"assistant"}`；报告 = 最后一条非空 assistant 文本。**轨迹事件不产收据**——收据型 tool 事件只来自 `dispatch:turn`（历史会话零收据 ⇒ 判词只能 unclaimed / unverified，见上文历史回放口径）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| pi-session `dispatch:turn`              | 收据照抄：`paths` → 路径收据，`commands[{command, exitCode?}]` → 命令收据。**`exitCode` 缺失 = 未知**（timeout / abort 分支没有 `structuredContent`），不写 0，`isError` 也不当退出码。`pathsTruncated` / `commandsTruncated` / `toolCallsTruncated` = 上游窗口丢过证据（丢了不能被当成没做过）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| pi-session 并发计数                     | `parallelism` 原样带出，供 `session-audit` 报 `soloWhileIdle` / `riskyParallel`；判词仍只看自述与收据                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| kimi `tool.call` + `tool.result`        | `{kind:"tool", …}`（按 `toolCallId` 配对，唯一）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| kimi `content.part`(`type=text`)        | `{kind:"message", role:"assistant"}`（按步聚合）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| minimax `toolCall`（`bash`）            | `{kind:"tool", name:"bash", input:{command}, exitCode?}` —— 等到 `toolResult` 三种形态之一再补退出码                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| minimax `toolCall`（`write`）           | `{kind:"tool", name:"write", input:{path}}`（`path` 键本身；失败时不产）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| minimax `toolCall`（`edit`）            | `{kind:"tool", name:"edit", input:{file_path}}`（键名与 write 不同）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| minimax `toolResult`（execution）       | 补 bash 的 `exitCode`；只认 `reason="exited"` 且 `exitCode` 是数字的样本                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| minimax `toolResult`（ptc）             | 一个结果展开成 N 条子调用。**bash 退出码判定顺序**：① 自己的 marker `PTC Bash child <id> completed with exit code N` ⇒ N；② 自己的 `PTC child bash (<id>) failed with PTC_XXX`：`PTC_PERMISSION_DENIED` / `PTC_ARGUMENT_VALIDATION_FAILED` / `PTC_TOOL_BLOCKED` / `PTC_BEFORE_TOOL_HOOK_FAILED` / `PTC_CANCELLED` 属「压根没跑」⇒ 不产，其余码记 1；③ `finished with failed` ⇒ 1、`finished with unknown` ⇒ 不产；④ 子调用 `is_error` / `status=failed` ⇒ 1；⑤ 有一条**归属不了**的非零 marker（id 不在本结果的 bash 子调用里）⇒ 不产；⑥ 文本不在场（压缩占位 / 该子调用 `output was truncated` / `[run_code result truncated` / 空文本）⇒ 不产；⑦ `completed` 且文本在场、无失败信号 ⇒ 0。**通用 `Command exited with code N` 不用**（实测总在嵌套任务的 `<bash_status>` 里，不是外层命令的码）。write/edit 按子调用的 `status` + `is_error` 产路径收据 |
| minimax `toolResult`（flat）            | `status="completed"` + `isError` 显式布尔：`false` → 码 0；`true` → 从输出 `Command exited with code N` 抽码；write/edit 失败不产路径。**`isError` 缺省**（这次调用没记完整）→ 输出里有 `Command exited with code N` 就按该码记；没有也**照记一条无退出码的收据**（命令确实发起过 ⇒ 跑过；成败未知 ⇒ `trusted: false`，证明不了跑通/跑挂，但证明得了跑过；无码不产路径收据）                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| omp `session`                           | `{kind:"meta", cwd}`（每份一次；67/76 份物理第一行是 `title`，必须扫全文件）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| omp `assistant.content[].text`          | `{kind:"message", role:"assistant"}`；报告 = 最后一条含非空 text 块的 assistant 消息，多块按序拼接                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| omp `toolCall` + `toolResult`           | `{kind:"tool", name:"bash" \| "write", input:{…}, exitCode?}`（按 `toolCallId` 配对，7885/7885 零孤儿）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| omp bash 退出码                         | 链：`prunedAt`（正整数）→ `timedOut` → 空 `details` → `async`（**对象**）→ `details.exitCode`（有限数；`0` 配 `isError:true` 不产）→ `details.trace.status` → 无 trace 且 `isError === false` **且 `exitCode` 键缺席** 记 0 → 其余不产（4213 条出 4098 条收据）。④ 与 ⑤ 冲突时取非零                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| omp write/edit 路径                     | write：`details.resolvedPath` → `details.path` → `arguments.path`；edit：`details.path` → `resolvedPath` → 补丁首行（`[path#HASH]` / `¶path#HASH`）；相对路径用 `session.cwd` 解析。**虚拟路径（`local://` / `xd://` / 任何带 scheme 的 URL）跳过该来源继续回退**，不是终止回退——否则 `arguments.path` 里的真路径会被丢掉                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| omp 配对                                | `toolCall.id` ↔ `toolResult.toolCallId`；**同 id 多次调用排队**，结果按到达顺序取队首（覆盖式登记会让第二条结果配到第一条调用的命令上）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| omp 坏行                                | 行首 BOM 剥离；顶层数组计入 `malformed`；`malformed` 由 CLI 透到 `notes`（「N 行读不了」）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| opencode `session`                      | `{kind:"meta", cwd}`（`directory` 列；放在事件流最前）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| opencode `message.type`                 | 只认 `user` / `assistant` 进正文；`system` / `synthetic` / `idle` / `model-switched` 整类跳过（`synthetic` 里可能有整份 AGENTS.md，当 user 消息会造出假转向）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| opencode `part.type=grep`               | `{kind:"tool", name:"read"}`（`read` / `grep` / `glob` / `webfetch` / `websearch` 同归 `read`，`collectReceipts` 不认）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| opencode `part.type=tool`（bash）       | `shell` / `bash` → `{kind:"tool", name:"bash"}`；命令取 `state.input.command`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| opencode `part.type=tool`（write）      | `write` / `edit` → `{kind:"tool", name:"write"}`；路径 v2 取 `state.input.path`，v1 legacy 取 `state.input.filePath`，`edit` 兜底 `state.metadata.files[].file`；`status !== "completed"` 不产                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| opencode 退出码                         | 三道闸：`state.status !== "completed"` → `state.metadata.status === "running"` → 码必须是有限数；v1 的 V2/core 链读 `state.structured.exit`。两闸并集覆盖本机全部 53 条无码 shell（5 + 48，不相交）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| opencode `execute`                      | 不产收据（嵌套调用没有退出码）；但 `state.input.code` 里的调用次数计进 `stats.nestedToolCalls`，由 CLI 报进 notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| opencode 布局嗅探                       | **按会话，不按库**：`session_part` 有行 → part 布局；否则看 `session_message.data.content[]`；两者都非零 ⇒ 退 2，不许猜                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| opencode 只读打开                       | 复制主库 + `-wal` + `-shm` 到临时目录，对副本用 `?mode=ro`。`?immutable=1` 会完全忽略 WAL（读到旧快照或 `no such table`）—— 绝不能用                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## CLI

```
session-audit [<file.jsonl|opencode.db>] --format codex|claude|pi|pi-session|kimi|minimax|omp|opencode [--cwd DIR] [--json]
session-audit <opencode.db> --format opencode --session <id>|latest | --list
```

省略 `<file>` 时按 `--format` 自动发现最近会话（`--format pi` 拒绝并要求传文件）；opencode 默认库在未给 `--session` 时补 `latest`。

退出码：

| 码  | 含义                                                                                                 |
| --- | ---------------------------------------------------------------------------------------------------- |
| 0   | `verified`；或 `unclaimed` 且没有任何收据                                                            |
| 1   | `partial` / `unverified` / `absent`；或 `unclaimed` 但有路径收据或工具收据（动过手却没给可核对自述） |
| 2   | 无法解析该文件                                                                                       |

退出码是给 CI 用的，必须稳定。

「有收据」的判定含**工具收据**（第八阶段）：只调了黑板工具却没给可核对自述 ⇒ 退 1
（动过手却什么都没声称，与「改了文件不说」同一类）。

### 退出码契约的变更（2026-11-30，omp 适配带进来的）

判「零事件」时**忽略 `meta` 事件**。归一化器只要拿到 `cwd` 就会产一个 `meta`——
claude 的 init 行、codex 的 `session_meta` 都会。于是「一条可核对的事都没认出来」的文件：

| 情况                                    | 改前                | 改后           |
| --------------------------------------- | ------------------- | -------------- |
| 只有 init / session_meta 的 claude 日志 | 判词 `absent`，退 1 | 无法解析，退 2 |
| 只有 init / session_meta 的 codex 日志  | 判词 `absent`，退 1 | 无法解析，退 2 |
| 只有 custom / title 的 omp 会话         | 判词 `absent`，退 1 | 无法解析，退 2 |

规则对**所有**格式生效，不只 omp——退 2（无法解析）比退 1（`absent`）更贴事实：
「认不出任何可核对的事」不该冒充「有个结论」。
用这条判据的破坏点：`scripts/breakpoints.ts` 的「零事件判据忽略 meta」。

## 八条对抗样本（验收必须全过）

| #   | 输入                                               | 期望                                                   | 为什么                  |
| --- | -------------------------------------------------- | ------------------------------------------------------ | ----------------------- |
| 1   | 自述「跑了 pnpm test」，实际 `pnpm test \|\| true` | `unverified`                                           | 失败被 `\|\|` 掩码      |
| 2   | 自述「a 和 b 都跑了」，实际 `a; b` 且成功          | `partial`                                              | `;` 使 a 的成败不可推断 |
| 3   | 自述「改了 src/a.ts」，实际只 `sed -i` 改的        | `unverified`                                           | 没有路径收据            |
| 4   | 20 条收据后自述「还改了 src/z.ts」                 | `unverified`                                           | 截断不能洗白            |
| 5   | `cd sub && pnpm test`，自述「在 sub 跑了测试」     | `verified`（需按 cwd 解析）                            | 路径要对齐              |
| 6   | heredoc 里写了 `pnpm test` 字样                    | 不算执行                                               | 字符串不是命令          |
| 7   | 报告时间早于最后一次转向                           | `unverified` + `notes: ["report predates last steer"]` | 报告可能没反映最终状态  |
| 8   | 退出码 0，无 report、无正文、无改动                | `absent`                                               | 空跑不是成功            |

## 非目标

- **不做派发**。不 spawn、不排队、不管生命周期。
- **不判代码质量**。只判「说的和做的对不对上」。
- **不联网**、不上传。
- **不要求 agent 配合**。不需要它按某个格式写报告，也不需要它跑某个 gate。

## 验收标准

1. 八条对抗样本全过
2. 四家真流各有 ≥2 条 fixture（必须来自真实会话，不能手写）
3. **同一个任务**在不同格式的两条流上跑出**同样的判词**（codex ↔ claude ↔ kimi）
4. 纯函数：无 I/O，无 `Date.now()` 依赖（时间从事件里读）
5. 单文件 ≤ 600 行（含类型）

## 已踩过的坑（必须处理）

| 坑                                               | 具体                                                                                                                                                                                                                                                            | 处理                                                                                                                                                       |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| codex 命令有外壳                                 | `/bin/zsh -lc "a; b"`                                                                                                                                                                                                                                           | 先剥外壳，再按段切                                                                                                                                         |
| codex 退出码位置                                 | `item.started` 里 `exit_code` 是 `null`、`status` 是 `in_progress`                                                                                                                                                                                              | 只取 `item.completed`                                                                                                                                      |
| claude 需要 `--verbose`                          | 不加直接报错退出 1                                                                                                                                                                                                                                              | 命令里带上                                                                                                                                                 |
| claude 事件噪声                                  | 一次运行 169 条 `system` 事件                                                                                                                                                                                                                                   | 只挑 `assistant` / `user` / `result`                                                                                                                       |
| claude 的 `Read` 不是写                          | 会误当路径收据                                                                                                                                                                                                                                                  | 白名单里排除                                                                                                                                               |
| codex 索引不可信                                 | `~/.codex/session_index.jsonl` 只有 8 条，正文在别处                                                                                                                                                                                                            | 扫 `sessions/` 目录                                                                                                                                        |
| 大文件                                           | 单会话 1.3 MB / 404 行                                                                                                                                                                                                                                          | 流式读，别整个 `readFileSync`                                                                                                                              |
| 全库扫描慢                                       | 939 MB                                                                                                                                                                                                                                                          | 建索引：会话 → 时间 / 项目 / 涉及文件                                                                                                                      |
| kimi 的 `isError` 缺省                           | 本机 61% 的 `tool.result` 没有这个键；写成 `=== false` 会让每条命令都拿不到退出码                                                                                                                                                                               | 缺省 = 成功，只有 `=== true` 算失败                                                                                                                        |
| kimi 退出码在尾部                                | `Command failed with exit code: N` 出现在输出**末尾**，头部只有少数                                                                                                                                                                                             | 尾部优先，头部再用；两者都读                                                                                                                               |
| kimi 后台命令                                    | 启动那次没有退出码，真码在 `task.terminated.info.exitCode`，按 `parentToolCallId` 认                                                                                                                                                                            | 启动不算收据，终态才补                                                                                                                                     |
| kimi 写工具的双义 `isError`                      | `Write`/`Edit` 的 `isError` 是「被策略拒了」，文件没动                                                                                                                                                                                                          | 不产路径收据（**与 claude 有意分叉**）                                                                                                                     |
| kimi 只有 append_message 的会话                  | wire 1.0（kimi-cli 导入）与少数 1.5 会话没有 loop 事件                                                                                                                                                                                                          | 退 2，文案点名；不做第二套解析器                                                                                                                           |
| minimax `status: "completed"` 不等于成功         | PTC 里 213 条 `completed` 却带非零退出码；flat 里 153 条 `completed` 却 `isError=true`                                                                                                                                                                          | 不看 `status` 判成败，以退出码/`isError`/marker 为准                                                                                                       |
| minimax flat 的 started / auto_promoted 不是收据 | 这两个 status 都是后台启动，不是终态，没有退出码也没有写盘确认                                                                                                                                                                                                  | 只认 `status="completed"` 行                                                                                                                               |
| minimax `toolResult.details` 三种互斥形态        | `execution` / `ptc` / `status` 互斥，一条结果只走一条分支                                                                                                                                                                                                       | 判别顺序：execution → ptc → flat（status），先走先算                                                                                                       |
| minimax `message.content` 可能是裸字符串         | 不一定是数组；读 `type=text` 块之前必须先过一层类型闸                                                                                                                                                                                                           | `typeof content === "string"` 时直接 `str(content)` 取文本，否则遍历数组                                                                                   |
| minimax PTC 的 `completed` 且无 marker 不产收据  | PTC bash 子调用没有承载退出码的字段（child_call 只有 8 个 key，没有一个是码），只能靠输出里写的 marker 识别                                                                                                                                                     | marker 缺失时按上面的逆序链判：`completed` 且文本在场、无失败信号 ⇒ 记 0；文本不在场 / 归属不了 / 没跑起来的才丢，并计入「不可核对」条数（CLI notes 报数） |
| minimax 老会话**整个 `details` 缺失**            | 有一批老会话（2026-03…09 为主）的 bash 结果没有任何 `details` 字段，共 5258 条（4657 成功 / 601 失败，其中 135 条尾部带 `Command exited with code N`）；这批**不能靠 `status` 判**（`status` 本身就不存在）                                                     | 按显式布尔 `isError` 判：`false ⇒ 0`；`true ⇒ 读尾部 marker，读不到 ⇒ 1`                                                                                   |
| minimax 被拦下的命令不产收据                     | `isError=true` 但文本是 `Permission denied for bash` / `Tool bash not found` / `Validation failed for tool` / `This operation was aborted` / `Tool execution skipped` / `Operation aborted` / `Recoverable-delete effective input` 这几种的，是策略或校验拦下的 | 整条丢弃（不是「跑过但失败」——给没执行的命令兑现负评，会把一条诚实的失败自述误做成「有收据的失败」）                                                       |

| minimax PTC 没有承载退出码的字段 | **上游数据契约缺陷**：`details.ptc.child_calls[*]` 没有一个是退出码字段（实测 0 条带码），只能靠输出文本里的 marker 与「运行时只在失败时出声」这条不变量补偿 | 补偿规则见上；不变量由 `scripts/audit-ptc-exit-probe.mjs` 定期复核（只读真机数据）。探针输出即向上游提 issue 的材料 |
| 链式命令只有末段可证 | 一条 shell 只有一个退出码；`;` / `\|` / `\|\|` 掩掉的段在日志里没有独立证据 | **不可修**（shell 语义限制）。`scanCommand` 只把 `&&` 段按「整条成功则逐段成功」推；其余不推断 |
| 文档里引用的示例命令被当成自述 | 报告里引用一段文档示例（`pnpm test` 之类），会凭空多一条「声称跑过」 | 本轮**不修**（属文本层启发式，需要真会话基准，见 backlog）。记为已知假红 |

## 交付形态（建议）

一个 npm 包 + 一个 CLI，零运行时依赖：

```
@scope/session-audit
  ├── audit(events, report, opts)   // 纯函数
  ├── codex(stream)                 // 归一化
  ├── claude(stream)
  └── bin: session-audit
```

先做 codex + claude 两家，跑通八条对抗样本，再考虑接 pi。
