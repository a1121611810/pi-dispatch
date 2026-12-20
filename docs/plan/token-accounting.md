# 按环节分账的 token 量具

派发记录（`~/.pi/dispatch/**/records/*.json`）只记**孩子**的用量，父方自己那几十轮完全没进账。
所以「pi-dispatch 一轮跑下来，哪个环节消耗的 token 最高」没人能回答。

本报告是一次实测的结论。量具本体是 `scripts/token-stages.ts`（纯函数 + CLI），
本文只复述口径与结论，不重复判定——判定权在代码与测试里。

## 结论先说

**最费的不是派单，是读码检索。**

一次协调者跑（父方 113 轮）里：

- 读码检索占 **67.2%** 的 tokenTurns，其中 `read` 工具单独占 **44.1%**、
  ctx 类（`ctx_execute` + `ctx_search`）占 **18.1%**；
- 执行命令占 **24.7%**；
- 改写占 **5.0%**；
- **派单只占 1.3%**（117,036），观察验收 1.0%。

两个孩子的账也是同一个形状：读码检索 75.9% / 54.6%，派单与验收都在 1% 上下。

⇒ 子代理机制本身（派单 + 验收）几乎不花钱；**父方往上下文里塞的东西**才是账单主体，
而且因为 cacheRead 的存在，**越早塞进去的内容被重发得越多**——这就是 tokenTurns
比「上下文token」大一个量级的原因（读码检索的上下文 token 只有 8.4 万，tokenTurns 却有 626 万）。

后面三节把这个结论往外推了一层：

- **全机汇总**（本机所有 pi 会话，不是 pi-dispatch 专属）：读码检索 45.1% + 执行命令 31.7%，
  父方 3,642 轮扛了全机 **84.0%** 的 prompt token。
- **父方替孩子读码的重复**：那一次跑里父子读的是同一批 12 个文件（父方唯一文件的 48%），
  同一批内容付了两次钱。
- **token 数 ≠ 钱**：cacheRead 占 token 数的 89.2%，却只占成本的 28.3%；
  真正该盯的是 output（含 reasoning）和未命中的 input。

## 口径

判定权在 `scripts/token-stages.ts`，这里只写清楚它算的是什么。

| 概念                 | 口径                                                                        |
| -------------------- | --------------------------------------------------------------------------- |
| 一轮                 | 一条带 `usage` 的 assistant 消息                                            |
| 一轮的 prompt        | `usage.input + usage.cacheRead`                                             |
| 相邻两轮的 prompt 差 | 上一轮的工具结果带进上下文的新 token（这一轮没有工具结果 ⇒ 差值 0）         |
| 归因                 | 差值按该轮各工具结果的**字符数比例**分摊给对应工具（取整到 token）          |
| 存活轮数             | 该工具带进来的 token 之后还会被重发的轮数 = 总轮数 − 该轮序号               |
| tokenTurns           | 分摊量 × 存活轮数 —— 回答「哪个环节最费」的主指标                           |
| output / reasoning   | 按该轮各工具的分摊量比例分配；分摊量全 0 时均分                             |
| 成本                 | **不折算**：会话里的 `usage.cost` 常常是 0（免费路由），输出只给 token 口径 |

### 环节分类表

分类表是**数据**（`STAGE_TOOL_MAP` / `READ_ONLY_COMMANDS`），不是散在 if 里的硬编码，
单测直接对它断言，破坏点也指着表里的某一项。

| 工具                                                                                                                                                                                           | 环节       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `read` / `ctx_execute` / `ctx_search` / `ctx_resume` / memory 检索类工具                                                                                                                       | 读码检索   |
| `bash` 且命令是只读查看类（`cat` / `head` / `tail` / `grep` / `rg` / `sed` / `awk` / `ls` / `find` / `wc` / `stat` / `file` / `tree` / `git status` / `git log` / `git diff` / `git show` 等） | 读码检索   |
| `bash` 的其余命令                                                                                                                                                                              | 执行命令   |
| `edit` / `write`                                                                                                                                                                               | 改写       |
| `dispatch_task`                                                                                                                                                                                | 派单       |
| `dispatch_list` / `dispatch_read` / `dispatch_review` / `dispatch_status`                                                                                                                      | 观察验收   |
| 其余工具名                                                                                                                                                                                     | 其它       |
| 没有工具调用的轮次                                                                                                                                                                             | 纯文本输出 |

`bash` 的只读判定：按 `&&` / `||` / `;` / `|` 切成段，**每一段都只读**才算只读；
段里出现重定向、只读命令带写旗标（`sed -i` / `find -delete` / `find -exec`）、
或 git 子命令会写盘（`git worktree add` / `git branch -D` / `git config x y`）都算写。

## 实测数据

来源（2026-12-16 的一次协调者跑，家目录一律写 `~`）：

- 父方会话：`~/.pi/agent/sessions/<项目桶>/2026-12-16T05-24-47-925Z_01a27d4f-70b5-7041-9cd1-c781f37b6776.jsonl`
- 孩子会话 A：`~/.pi/dispatch/<项目桶>/sessions/7fec3187-feb8-439f-a479-3a342b824d9f/2026-12-16T05-39-42-817Z_01a27d5d-1860-7326-9fc1-92532ed6c9aa.jsonl`
- 孩子会话 B：`~/.pi/dispatch/<项目桶>/sessions/6b1bcdde-6a75-418b-bf81-50fad7762a91/2026-12-16T06-17-27-603Z_01a27d7f-a733-70cc-a1ef-36c0b6053a5d.jsonl`

模型名按隐私红线换成假名（真名在会话文件的 `model_change` 行里）：`vendor-local/group/main`。

### 父方（113 轮）

prompt 合计 11,813,344　output 66,968　reasoning 35,489　tokenTurns 合计 9,331,565

按环节（本次分类表口径）：

| 环节       | 轮次 | 上下文token | tokenTurns | output | reasoning | tokenTurns占比 |
| ---------- | ---: | ----------: | ---------: | -----: | --------: | -------------: |
| 读码检索   |   80 |      83,624 |  6,269,318 | 19,504 |    10,795 |          67.2% |
| 执行命令   |   50 |      39,243 |  2,305,692 | 22,895 |    16,548 |          24.7% |
| 改写       |    5 |       6,998 |    468,919 |  6,619 |     1,642 |           5.0% |
| 派单       |    2 |       4,476 |    117,036 |  4,246 |     1,401 |           1.3% |
| 观察验收   |    6 |       3,425 |     96,128 |    805 |       430 |           1.0% |
| 其它       |    1 |       1,284 |     74,472 |  1,200 |       473 |           0.8% |
| 纯文本输出 |   11 |           0 |          0 | 11,699 |     4,200 |           0.0% |

按工具名（同一口径换个切面；这一层是跟首轮实测对得上的那一层）：

| 工具              | 次数 | 上下文token | tokenTurns | tokenTurns占比 |
| ----------------- | ---: | ----------: | ---------: | -------------: |
| `read`            |   45 |      53,326 |  4,114,175 |          44.1% |
| `bash`            |   63 |      46,328 |  2,729,774 |          29.3% |
| `ctx_execute`     |    6 |      10,269 |  1,009,924 |          10.8% |
| `ctx_search`      |   13 |      12,533 |    679,407 |           7.3% |
| `write`           |    1 |       4,952 |    406,064 |           4.4% |
| `dispatch_task`   |    2 |       4,476 |    117,036 |           1.3% |
| `dispatch_read`   |    2 |       2,948 |     77,226 |           0.8% |
| `codemode`        |    1 |       1,284 |     74,472 |           0.8% |
| `edit`            |    4 |       2,046 |     62,855 |           0.7% |
| `ctx_resume`      |    1 |         209 |     23,199 |           0.2% |
| memory 检索       |    2 |         202 |     18,531 |           0.2% |
| `dispatch_list`   |    2 |         374 |     17,170 |           0.2% |
| `dispatch_review` |    2 |         103 |      1,732 |           0.0% |

这一层正好复现首轮实测的六个数：读码检索 44.1%（4,114,175，即 `read` 工具）、执行命令 29.3%
（2,729,774，即 `bash` 工具的全部调用）、ctx 类 18.1%（`ctx_execute` + `ctx_search`）、
改写 5.8%（`write` + `codemode` + `edit`）、派单 1.3%（117,036）、观察验收 1.0%。
剩下 0.45% 是两个零头（`ctx_resume` 0.2%、memory 检索 0.2%），首轮实测没单列它们。

> 两层为什么不一样：首轮实测把 `bash` 全部算进「执行命令」、ctx 类单列；
> 本次按分类表把只读 `bash` 与 ctx 类都归进「读码检索」。
> 同一份数据、同一个量具，两层都能复现——差别只在分类粒度，不在归因。

同一天同一个桶里还有另一个父方会话（171 轮，prompt 合计 17,957,688，
`~/.pi/agent/sessions/<项目桶>/2026-12-16T02-25-49-100Z_01a27cab-942c-71c6-9589-f6d4b342171a.jsonl`），
形状一样：读码检索 67.8%、执行命令 29.2%、改写 3.0%。结论不是单场会话的偶然。

### 孩子 A（84 轮）

prompt 合计 7,282,957　output 37,387　reasoning 17,139　tokenTurns 合计 6,725,906

| 环节       | 轮次 | 上下文token | tokenTurns | tokenTurns占比 |
| ---------- | ---: | ----------: | ---------: | -------------: |
| 读码检索   |   63 |      77,689 |  5,108,043 |          75.9% |
| 执行命令   |   42 |      23,632 |  1,088,488 |          16.2% |
| 改写       |   17 |      13,753 |    468,475 |           7.0% |
| 其它       |   11 |       3,304 |     60,900 |           0.9% |
| 纯文本输出 |    1 |           0 |          0 |          1,062 | 0.0% |

工具级：`read` 4,817,690（71.6%）、`bash` 1,378,841（20.5%）、`edit` 468,475（7.0%）。

### 孩子 B（49 轮）

prompt 合计 3,270,283　output 22,725　reasoning 11,168　tokenTurns 合计 2,958,446

| 环节       | 轮次 | 上下文token | tokenTurns | tokenTurns占比 |
| ---------- | ---: | ----------: | ---------: | -------------: |
| 读码检索   |   39 |      48,796 |  1,614,685 |          54.6% |
| 执行命令   |   21 |      33,668 |  1,203,244 |          40.7% |
| 改写       |    7 |       4,666 |    105,988 |           3.6% |
| 其它       |    7 |       2,216 |     34,529 |           1.2% |
| 纯文本输出 |    1 |           0 |          0 |            956 | 0.0% |

工具级：`bash` 1,437,705（48.6%）、`read` 1,380,224（46.7%）、`edit` 105,988（3.6%）。

孩子 B 的会话文件在本次实测时已经读不到（目录项还在、文件不可达），
它的总量用同一次跑的派发记录交叉核对：`input + cacheRead = 3,270,283`、`output = 22,725`，
与会话解析出来的数一致。

## 全机汇总（2026-12-01 起）

> **口径警告，先看这段**：下面这一节统计的是**本机所有 pi 会话**，**不是 pi-dispatch 的派发**。
> 父方取 `~/.pi/agent/sessions/**` 下的全部会话，孩子取 `~/.pi/dispatch/**/sessions/**` 下的全部会话——
> 里面混着**别的项目、别的 agent** 的会话。凡是这里的跨会话结论，都不能当成「pi-dispatch 的开销」来读。

复现（`--since` 按会话文件的 mtime 过滤，口径同上文）：

```bash
node scripts/token-stages.ts --since 2026-12-01 --json
```

这次扫到 **511 个会话**（父方 191 / 孩子 320）、**7,417 轮**（父方 3,642 / 孩子 3,775）：

| 范围 | 会话 |  轮次 |      prompt |    output | reasoning |  tokenTurns |
| ---- | ---: | ----: | ----------: | --------: | --------: | ----------: |
| 父方 |  191 | 3,642 | 380,520,941 | 2,879,219 | 1,979,227 | 375,621,600 |
| 孩子 |  320 | 3,775 |  72,444,464 | 1,955,395 |   910,576 |  55,451,365 |
| 总计 |  511 | 7,417 | 452,965,405 | 4,834,614 | 2,889,803 | 431,072,965 |

**父方 3,642 轮扛了全机 84.0% 的 prompt token**（380,520,941 / 452,965,405），孩子 3,775 轮只占 16.0%。
轮次几乎对半，prompt 差 5.3 倍——父方每一轮的上下文都更大。

按环节（511 个会话合计，与上文同一口径）：

| 环节       |  轮次 | 上下文token |  tokenTurns | tokenTurns占比 |
| ---------- | ----: | ----------: | ----------: | -------------: |
| 读码检索   | 2,590 |   2,498,983 | 194,374,239 |          45.1% |
| 执行命令   | 3,817 |   3,404,922 | 136,841,001 |          31.7% |
| 改写       |   994 |     908,929 |  82,626,289 |          19.2% |
| 其它       | 1,470 |     731,429 |  17,006,464 |           3.9% |
| 派单       |     3 |       5,025 |     120,330 |           0.0% |
| 观察验收   |     8 |       5,305 |     104,642 |           0.0% |
| 纯文本输出 |   580 |           0 |           0 |           0.0% |

两处别误读：

- **「派单 0.0%」不能当成「派发不花钱」。** 这一栏只认 pi-dispatch 自己的 `dispatch_task` 工具；
  别的 agent 的派单工具叫别的名字，落进「其它」（1,470 次调用、3.9%）。
  单跑一次 pi-dispatch 的实测（上一节）里派单是 1.3%，那个数才是 pi-dispatch 自己的口径。
- **全机合计里「改写 19.2%」远高于单跑那次的 5.0%**，因为全机混着大量写代码的会话。

会话条数是**快照**：新会话、新派发会持续把它推高，复现时条数会不一样，量级与结构不变。

## 父方替孩子读码的重复

数据源是 2026-12-16 那次协调者跑的两个会话文件（路径见「实测数据」一节）。

**方法**：解析 assistant 消息里 `name == "read"` 的 toolCall，取 `arguments.path`；
把 worktree 前缀归一化（`.worktrees/<name>/` 与 `…/worktrees/<taskId>/` 都剥掉，只留仓库相对路径）；
再取两边唯一文件集的交集。归一化是必须的——父方读的是 `.worktrees/assess-omp/src/index.ts`，
孩子读的是 `src/index.ts`，不归一化就看不见这是同一个文件。

|        | read 调用 |                             唯一文件 |
| ------ | --------: | -----------------------------------: |
| 父方   |        45 | 25（原始路径去重是 29，归一化后 25） |
| 孩子 A |        50 |                                   24 |
| 交集   |         — |                               **12** |

交集 12 个 = 父方唯一文件的 **48%**、孩子唯一文件的 **50%**。

| 交集文件                         | 父方读了几次 | 孩子读了几次 |
| -------------------------------- | -----------: | -----------: |
| `README.md`                      |            3 |            1 |
| `scripts/breakpoints.ts`         |            2 |            6 |
| `scripts/discipline.ts`          |            1 |            2 |
| `src/core/child-contract.ts`     |            1 |            1 |
| `src/core/child.ts`              |            1 |            1 |
| `src/core/coordinator-policy.ts` |            2 |            1 |
| `src/core/engine.ts`             |            5 |            6 |
| `src/core/notifications.ts`      |            2 |            1 |
| `src/host/pi-host.ts`            |            1 |            1 |
| `src/host/pi-protocol.ts`        |            2 |            1 |
| `src/index.ts`                   |            9 |            8 |
| `test/adapter.test.ts`           |            1 |            4 |

**这是同一批文件被读了两遍——付了两次钱。**

- 父方那 45 次 read 里有 **30 次**落在共享文件上（占三分之二），
  按上文的存活轮数口径折成 **2,679,245 tokenTurns**，占父方全部 read 开销（4,114,175）的 **65%**。
- **其中一遍发生在更贵、更长的父方上下文里**：父方 113 轮、末轮 prompt 169,782；
  孩子 A 84 轮、末轮 prompt 125,010（父方是 1.4 倍）。
  存活轮数 = 总轮数 − 该轮序号，父方会话跑得更久 ⇒ 同样一份内容在父方那边被重发得更久。
- 孩子那遍也不便宜：50 次 read 全算 **4,817,690 tokenTurns**。

⇒ 能省的是**孩子那遍**：父方读过的文件，把要点连同路径一起交给孩子，孩子就不必从零再读一遍。
反过来父方那遍省不掉（父方自己要做判断），所以「父方替孩子读码」不是白读，
但**必须转述**，否则等于同一批文件读两次、付两次钱。

## token 数 ≠ 钱

**token 数不是钱。** 同一批 token，单价差 40 倍（output $0.6/M 对 cacheRead $0.015/M）。

派发记录（`~/.pi/dispatch/<桶>/records/*.json`）里带用量的单，本次实测 **1,596 条**。

**口径只有一个，和仓里引擎写记录那一行一致**（`src/core/engine.ts`：
`usage: record.usage ?? record.report?.usage`）：

- 顶层 `usage` = **引擎从事件流逐轮累加的真实用量**，是主；
- `report.usage` = **孩子自报**，只在引擎没观察到时兜底；
- 顶层有非零值就用它；顶层没有或全零，才回退到 `report.usage`；都没有 ⇒ 这一单没用量。

同一件事只有一个事实源：量具跟引擎用同一份口径，不另发明。
实测 2,545 条记录里，**1,528 条**取引擎观察值、**68 条**走自报兜底、949 条没有用量。

> 脚注：**12 条记录两处都有非零值且不相同**（其余 1,316 条两处一致）。
> 这 12 条一律**取引擎观察值**——引擎逐轮累加的数比孩子自述的数更接近真实账单。

定价基准取 `docs/spec/cost-control.md` 的那一套：input $0.15/M、output $0.6/M、
cacheRead $0.015/M、cacheWrite $0。

token 绝对量：input 9,632,524 / output 5,541,768 / cacheRead 125,757,038 / cacheWrite 0。

|           | token 数份额 | 成本份额（按基准价折算） |
| --------- | -----------: | -----------------------: |
| cacheRead |        89.2% |                    28.3% |
| input     |         6.8% |                    21.7% |
| output    |         3.9% |                **50.0%** |

折算总成本 **$6.66**；记录里 `cost` 字段合计 **$6.65**——两者对得上（差 0.1%）。

所以：

1. **优化目标不是 cacheRead。** 它是 token 数的大头（89.2%），但单价最低，只占成本的 28.3%。
   真要降成本，要动的是 **output（含 reasoning）** 和**未命中的 input**。
2. **父方那部分没有实付金额。** 父方会话的 `usage.cost` 字段常常是 0（免费路由），
   所以父方只有 token 数、没有钱。要谈父方的成本只能用同一基准价**折算**，
   并且标明是**折算不是实付**——本节所有美元数都属这一类。
3. **比「少读文件」更值钱的一条：把上下文变小。** 同一个 token 进上下文越早，
   被重发的轮数越多（存活轮数 = 总轮数 − 该轮序号），所以早期读进来的一次性内容，
   远比后期读进来的贵。这也是上一节「父方替孩子读码」那段里父方那遍更贵的原因。

### 怎么复现这两节的数

全机汇总（第一节）：

```bash
node scripts/token-stages.ts --since 2026-12-01 --json
```

重复读码（第二节）：

```bash
python3 - <<'PY'
import json, os, re

HOME = os.path.expanduser("~")
PARENT = f"{HOME}/.pi/agent/sessions/<项目桶>/2026-12-16T05-24-47-925Z_01a27d4f-70b5-7041-9cd1-c781f37b6776.jsonl"
CHILD = f"{HOME}/.pi/dispatch/<项目桶>/sessions/7fec3187-feb8-439f-a479-3a342b824d9f/2026-12-16T05-39-42-817Z_01a27d5d-1860-7326-9fc1-92532ed6c9aa.jsonl"

# 重复读码：read 工具的 arguments.path，剥掉 worktree 前缀后取交集
def norm(p):
    p = re.sub(r"^.*/worktrees/[^/]+/", "", p)
    return re.sub(r"^\.worktrees/[^/]+/", "", p)

def reads(path):
    out = []
    for line in open(path):
        row = json.loads(line)
        if row.get("type") != "message":
            continue
        m = row["message"]
        if m.get("role") != "assistant":
            continue
        for c in m.get("content") or []:
            if c.get("type") == "toolCall" and c.get("name") == "read":
                out.append(norm((c.get("arguments") or {}).get("path")))
    return out

p, c = reads(PARENT), reads(CHILD)
print("父方", len(p), "次 /", len(set(p)), "个唯一文件")
print("孩子", len(c), "次 /", len(set(c)), "个唯一文件")
print("交集", len(set(p) & set(c)), "个")
PY
```

成本份额（第三节）——直接用量具的输出，用量取值已经是「引擎观察值优先、自报兜底」：

```bash
node scripts/token-stages.ts --json | python3 -c '
import json, sys

d = json.load(sys.stdin)
used = [r for r in d["records"] if r["usageSource"] != "none"]
ti = sum(r["usage"]["input"] for r in used)
to = sum(r["usage"]["output"] for r in used)
tc = sum(r["usage"]["cacheRead"] for r in used)
tw = sum(r["usage"]["cacheWrite"] for r in used)
tt = ti + to + tc + tw
ci, co, cc = ti * 0.15 / 1e6, to * 0.6 / 1e6, tc * 0.015 / 1e6
ct = ci + co + cc
print(len(used), "单", {s: sum(1 for r in used if r["usageSource"] == s) for s in ("observed", "self-reported")})
print("token 份额: input %.1f%% output %.1f%% cacheRead %.1f%%" % (ti / tt * 100, to / tt * 100, tc / tt * 100))
print("成本份额: input %.1f%% output %.1f%% cacheRead %.1f%%  合计 $%.2f" % (ci / ct * 100, co / ct * 100, cc / ct * 100, ct))
'
```

脚注里那条「12 条两处不同」要单独数（量具的输出不带两处原值）：

```bash
python3 - <<'PY'
import json, os

HOME = os.path.expanduser("~")
same = diff = 0
for bucket in os.listdir(f"{HOME}/.pi/dispatch"):
    d = f"{HOME}/.pi/dispatch/{bucket}/records"
    if not os.path.isdir(d):
        continue
    for n in os.listdir(d):
        if not n.endswith(".json"):
            continue
        r = json.load(open(os.path.join(d, n)))
        top = r.get("usage")
        rep = (r.get("report") or {}).get("usage")
        if not top or not rep:
            continue
        keys = ("input", "output", "cacheRead", "cacheWrite")
        if not any((top.get(k) or 0) for k in keys) or not any((rep.get(k) or 0) for k in keys):
            continue
        if all((top.get(k) or 0) == (rep.get(k) or 0) for k in keys):
            same += 1
        else:
            diff += 1
print("两处都有非零值：一 %d 条 / 不同 %d 条（不同的取引擎观察值）" % (same, diff))
PY
```

## 优化清单

按 tokenTurns 的大小排序，每条都指向上面能复现的数。

1. **别反复回读同一个文件。** `read` 一个工具就占父方 44.1%（4,114,175）。
   一次多读几个、把要看的内容一次读全，比分三次读便宜——因为每次读进来的内容
   都会被后面每一轮重发（存活轮数 = 113 − 该轮序号）。
2. **长输出别整个进上下文。** `bash` 占 29.3%，而带进上下文的原始字符只有 4.6 万，
   放大成 273 万——放大倍数全在「重发次数」上。用 `tail` / `head` 代替 `cat` 整个文件，
   或者把长输出落盘、只把结论带进上下文。
3. **优先用 ctx 类工具做检索。** `ctx_search` + `ctx_execute` 已经占 18.1%，
   但它们是**按需**取内容；对照 `read` 一次性吞掉整个文件的代价，检索优先是省的方向。
4. **派单机制本身不用优化。** 派单 1.3% + 观察验收 1.0% ≈ 2.3%，
   拆分成更多更小的子任务不会因为「派单本身」变贵；变贵的是每个子任务自己那几轮读码。
5. **子代理账和父方账要一起看。** 孩子 A 的读码检索 75.9% 比父方还高——
   父方省下的读码，可能在孩子身上又付一遍。
6. **派单时把「我已经读过的文件 + 要点」交给孩子。** 父子读的是同一批 12 个文件，
   父方那 30 次共享文件上的 read 值 2,679,245 tokenTurns（父方 read 开销的 65%）。
   父方那遍省不掉，孩子那遍可以省。
7. **盯钱别盯 token 数。** cacheRead 占 token 数的 89.2%，只占成本的 28.3%；
   output（含 reasoning）只占 token 数的 3.9%，却占成本的一半。
   父方的 `usage.cost` 常年是 0，父方的钱只能按基准价**折算**，别当实付。

## 怎么跑

```bash
# 默认口径：父方会话 ~/.pi/agent/sessions、派发目录 ~/.pi/dispatch
node scripts/token-stages.ts --since 2026-12-16

# 指目录、输出 JSON
node scripts/token-stages.ts \
  --sessions ~/.pi/agent/sessions/<项目桶> \
  --dispatch ~/.pi/dispatch/<项目桶> \
  --since 2026-12-16 --json

# 改代码后跑仓门禁（TMPDIR 必须钉死，否则 worktree 腿假红）
TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm test
TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm check:breakpoints
```

`--since` 按**会话文件的 mtime** 过滤（父方会话、孩子会话、派发记录同一条规则）。
路径不存在时优雅跳过，在报告末尾的「口径备注」里说明，不抛栈。

CLI 默认打印 markdown 表格到 stdout；`--json` 输出同口径的结构化数据
（`sessions[].stages` 是环节级，`sessions[].tools` 是工具级）。

> 输出里的「模型」列是本机真名。贴进公开文档前请自行替换成假名
> （隐私扫描会拦下真实路由组名）。
