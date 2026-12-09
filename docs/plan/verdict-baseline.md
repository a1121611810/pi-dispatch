# 判词基线：双跑工具、口径与实测数字

> 第二阶段（2026-12-10）已合并判词：统一语义、六条规则的落地形态与合并前后对照见
> **docs/spec/verdict-single-source.md**（唯一口径）。本文档保留为合并前的基线记录；
> 下面的「未解问题」一节在合并文档里逐条落了地（含两条被实测否决/修正的规则）。

第一阶段产物（2026-12-09，本机语料快照）。目标：合并 core `deliverableOf` 与 audit `verdictOf`
之前，先在真实派发记录上把「两链对同一份证据判得不一样」钉成可复现的数字。**不改任何
`src/` 业务逻辑**——只加 `scripts/verdict-baseline.ts`、`test/verdict-baseline.test.ts` 与本文件。

## 复跑

```bash
pnpm baseline:verdict            # 默认读 ~/.pi/dispatch，写 out/verdict-baseline/
node scripts/verdict-baseline.ts --root <派发根> --out <输出目录>
```

产出：`rows.jsonl`（每条记录一行：两链判词、一致位、分歧类、机制签名、真值）+
`summary.json` + 摘要打印。脚本是确定性的（记录按桶+id 排序，无随机、无时钟）。
真实语料留在本机不入库；仓库里只有工具、脱敏夹具和本文的聚合数字。

## 数据源与收据权威

- 记录：`~/.pi/dispatch/<桶>/records/<id>.json`，解析走 `src/core/storage.ts` 的
  `readRecordsDir`（结构闸、坏文件跳过都是它的），不另发明路径假设。
- 事件流：`tasks/<id>/output.log`（pi JSONL）。**收据一律重新解析 output.log**
  （`parseChildStream`）：逐条命令的真实退出码只在流里有；记录里的 `delivery` 是引擎
  落账时的快照，本机 465 条快照全部是旧格式（只有 `failedCommands`、没有
  `commandOutcomes`）——快照是二手的，流是一手的。
- output.log 缺失的 13/478（2.7%）：audit 腿与真值如实记 `null`，备注留痕，不放宽判据。

## 双跑的四条腿

| 腿           | 入口                                                                                                                                                            | 回答什么                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| core 落账    | `deliverableOf(record)`（记录自带旗标）                                                                                                                         | dispatch_list 面今天显示什么             |
| core 鲜算    | core export 的判定函数（`verifyUnverified`/`deliveryUnverified`/`deliveryCoverage`/`verifyCoverage`/`assessmentVacuous`）对重解析的流重算旗标再 `deliverableOf` | 今天的 core 逻辑对着这份证据说什么       |
| audit claims | `audit(normalizePi(log), report, {claims: 结构化自述})`                                                                                                         | 同一份声称同一份收据，判词链本身的差距   |
| audit prose  | `audit(normalizePi(log), report)`                                                                                                                               | session-audit 对 pi 日志的 shipping 行为 |

合并判词要对的是 **core 鲜算 ↔ audit claims**；core 落账腿报的是线上面的真实差距；
prose 腿在 claims 腿之外多一根轴：**声称来源**（结构化 child_report vs 散文抽取）。

## 真值定义（只从收据客观派生，不用 LLM）

| 真值          | 条件                                                                | 本次覆盖 |
| ------------- | ------------------------------------------------------------------- | -------- |
| `false_claim` | 自述 `exitCode: 0`（声称跑通），收据里同条命令真实退出码非 0        | 0        |
| `unclaimed`   | 报告 `files_touched` 提到某路径，收据里从未出现                     | 8        |
| `supported`   | 每条自述都对上（成功自述对 0 码、带码自述对同码、无码自述对任一条） | 130      |
| `null`        | 客观推不出：没日志/零自述/只对上一部分——留给人工抽检，不硬标        | 327      |

优先级 `false_claim > unclaimed > supported > null`；谎报比空口严重。命令匹配复用 core 的
`scanCommand`/`segmentsMatch` 原语（整串空白归一相等，或声称的每一段都在收据里找到出处），
不另发明匹配规则。

## 实测数字（2026-12-09，478 条记录，465 条有日志）

**一致率**

| 对比                                       | 一致             | 分歧                                       |
| ------------------------------------------ | ---------------- | ------------------------------------------ |
| core 鲜算 ↔ audit claims（判词链本身）     | 209/465（44.9%） | 256                                        |
| core 落账 ↔ audit claims（两个面的实差距） | 273/465（58.7%） | 192                                        |
| core 鲜算 ↔ audit prose（shipping 行为）   | 98/465（21.1%）  | 367，其中 claimsGap（audit 两腿就不同）173 |

**5 类已知分歧的分布（claims 鲜算腿）**：stale-partial 0、receipt-gap-order 0、
completion-word 0（claims 腿不抽散文，结构性不触发）、zero-hit-dimension 4、
strength-source 2。prose 腿：completion-word 7、zero-hit-dimension 1、strength-source 3。

5 类在真实语料上几乎不点火——真正的大宗在 `other` 里，已逐个钉出机制签名：

| 机制              | claims 腿 | prose 腿 | 是什么                                                                                                  |
| ----------------- | --------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `vacuous`         | 233       | 240      | core 独有的 assessment 空转启发式（audit 链没有这条输入）；两边都有它时纯 core 降级                     |
| `claim-source`    | —         | 153      | 散文抽取一条自述都没抽到、结构化报告里有——第六根轴                                                      |
| `fast-path-scope` | 18        | —        | core 的整串快路不挑分隔符；audit 只对无分隔符自述开（v22 裁决），复合命令逐字命中时 core 认、audit 不认 |
| `redirect-path`   | 4         | 7        | audit 把 shell 重定向目标（`> file`）算路径收据，core 只认写工具 args.path                              |
| 未解释            | 0         | 7        | 欠账，留给第二阶段                                                                                      |

**旗标过时**：465 条里 86 条（18.5%）鲜算判词与落账判词不同（本机快照全是旧格式，
旗标是旧代码算的；落账 `deliverable` 与 `deliverableOf` 重跑 0 不一致——重跑忠实复现落账，
但两个都可能与今天的逻辑不同）。合并判词时老记录要么重算旗标、要么按鲜算口径重放。

**判词分布**：core 落账 verified 97 / unclaimed 154 / unverified 208 / partial 2 / absent 17；
core 鲜算 verified 88 / unverified 282 / unclaimed 80；audit claims verified 105 / unclaimed 280 /
unverified 53；audit prose unclaimed 421 / unverified 33 / verified 4。

## 为合并判词留下的未解问题

1. **assessment 空转要不要进判词链**：233+ 条分歧的第一机制。它是 core 的小窗资格粗筛，
   audit 没有对应物。合并时要么两边都实现、要么两边都不判、要么显式记成第六档输入。
2. **声称来源统一**：prose 腿 153 条 claim-source + 173 条 claimsGap。pi 面有结构化
   child_report，audit 面只有散文——合并需要一条「结构化自述优先、散文补充」的规约。
3. **整串快路的分隔符门槛**：18 条。v22 裁决（audit 侧）与 core 现状相反，合并时按哪个？
4. **重定向路径收据**：core 要不要收 `> file`（4+7 条）？audit 已经收了。
5. **老记录旗标重放**：86 条落账 vs 鲜算不一致。线上 dispatch_list 显示的是落账值，
   合并升级时这批记录要不要批量重算。
6. **真值 null 的 327 条**（70.3%）：大部分是零自述/部分对上，是人工抽检队列，
   也是「判词到底该拿零自述怎么办」的实据来源。
