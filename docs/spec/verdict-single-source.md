# 判词单一源：统一语义、六条规则落地与实测对照

第二阶段产物（2026-12-10）。判词合并前基线见 `docs/plan/verdict-baseline.md`（第一阶段数字）；
本文档是合并后的**唯一口径**。两处冲突时以本文档为准，改动理由在各规则小节写明。
第三阶段（同日，`feat/audit-structured-claims`）：离线面结构化自述抽取——实现与实测见文末专节。
第四阶段（同日，`feat/baseline-segment-attribution`）：真值裁判表改用**段级归因**，与判词链
同口径——见「第四阶段」专节；**本文字里所有真值子集数字都是旧口径，作废**，引用前先重测。
第五阶段（同日，`feat/rule2-assessment-criterion`）：规则 2 重写为「词表（大小写不敏感 +
补词）+ 确定性结构检测」——见「第五阶段」专节；本节与第三阶段的 `--vacuous` 数字
都是旧规则 2 下的历史测量，第五阶段专节给出新口径下的重测对照。
第七阶段（同日，`feat/no-auditable-surface-note`）：「无可核面」单独成档——**只加 note，
不加第六档判词**（五档判词与 CLI 退出码表都不动）——见「第七阶段」专节。

## 一句话

判词只有**一个实现**：`src/audit/verdict.ts`（判定链 + 匹配 + 收据收集 + 空转判据），
core 侧 `src/audit/verdict-core.ts` 只是把 `TaskRecord` 映射成这条链要的输入。
`dispatch_list`（在线）与 `session-audit`（离线）对同一份证据给出同一个答案；
两个面的差异只可能来自**输入适配器**（收据窗口、自述来源），不再来自判词逻辑。

## 判词输入契约

判定链只消费一份事实（`VerdictFacts`），不认识证据形状——这是「同证据同答案」的结构保证：

| 事实                                      | 含义                     | core 适配器                  | audit 适配器                              |
| ----------------------------------------- | ------------------------ | ---------------------------- | ----------------------------------------- |
| `hasReport`                               | 父方收到报告             | report 对象存在              | 正文非空                                  |
| `textChars` / `hasBody`                   | 正文长度 / 有正文        | delivery.textChars / 恒真    | 正文长度 / 非空                           |
| `hasPathReceipts` / `hasReceipts`         | 路径收据 / 收据本体      | delivery                     | 收集结果（恒真）                          |
| `hasCommandReceipts`                      | 命令收据（第七阶段新增） | receiptsOf(delivery)         | 收集结果                                  |
| `commandsTruncated`                       | 命令维丢过证据           | delivery 旗标                | 本地∪上游取或                             |
| `pathsTruncated`                          | 路径维丢过证据           | delivery 旗标                | 本地∪上游取或                             |
| `stale`                                   | 报告早于最后转向         | record.reportStale           | 事件序列重放                              |
| `deliveryUnverified` / `verifyUnverified` | 那一维**整维零命中**     | 重算                         | 重算（同一原语）                          |
| `assessmentVacuous`                       | 自评空转（实体核对）     | 重算                         | 默认关（第三阶段：opt-in 才重算，同原语） |
| `deliveryPartial` / `verifyPartial`       | 那一维部分命中           | 重算                         | 重算                                      |
| `receiptGap`                              | 截断且那一维有自述对不上 | 重算                         | 重算                                      |
| `total` / `hits`                          | 自述数 / 兑现数          | 重算                         | 重算                                      |
| `vagueBoundIssue` / `vagueUnbound`        | 完成词绑定问题           | 恒无（结构化自述不带完成词） | 散文抽取                                  |
| claims / claimsReport（opts）             | 结构化自述及其来源报告   | record 的 child_report       | 日志抽取（第三阶段）                      |

判定链顺序（九条，每条 return）：

1. `absent`：没报告、没正文、没路径收据、路径维没截断；
2. 没报告 / 没正文 / 没收据本体 ⇒ `unverified`；
3. `stale` ⇒ `unverified`（**严格先判**——合并前 core 对 stale+partial 给 partial，0 条语料差异，从严统一）；
4. 完成词绑定问题（ok-missed / contradiction 记 note）；
5. 完成词没绑到命令（零自述）⇒ `unverified`；
6. 整维零命中 / 空转 ⇒ 另一维有部分兑现时 `partial`，否则 `unverified`；
7. 零自述 ⇒ `unclaimed`（有路径收据时记 note `no auditable claim`）；
8. 零命中 ⇒ `unverified`；`receiptGap` ⇒ `unverified`（**截断严格先于 partial**——spec 规则 5「截断不能洗白」）；
9. 部分命中 ⇒ `partial`；全命中 ⇒ `verified`（contradiction 封顶 `partial`）。

匹配口径（`claimHit`，core/audit 共用）：

- **强度三态**：ok 要 0 码收据且命中段 `known`；failed 要非零码且命中段 `failed`；
  ran 查段归因（`known`/`failed`，见规则 3 小节——合并裁决）。
- **整串快路不挑分隔符**（规则 3）；**段级走并集**——每一段各自在任一收据里找到出处即算。
- 自述侧截尾 … 只在自述也被截断时当通配（`VERIFIED_COMMAND_MAX_CHARS`）。

## 两条腿：收据层优先，散文层兜底标低置信（规则 1）

- 有结构化自述（pi 的 child_report / `opts.claims`）⇒ **只以它为准**，散文抽取不跑；
  结果 `confidence: high`。
- 没有结构化自述（session-audit CLI 对 codex/claude/kimi 等只有日志正文）⇒ 散文抽取兜底；
  结果 `confidence: low`，notes 带「低置信：自述由散文抽取（无结构化报告）」。
- 低置信是**给父方的信号**，不是降档：判词档不变，父方自行决定要不要全文复核。

## 六条规则的落地形态与影响条数

影响条数 = 基线（465 条有日志记录）上「合并前鲜算腿 ↔ 合并后同一证据」的翻转或分歧消除，
实测于本机语料快照（2026-12-10，复跑 `pnpm baseline:verdict`）。

### 规则 1（收据优先）✅ 合入

落地：`audit()` 的 `opts.claims` 优先、`extractClaims` 兜底；`AuditResult` 增加
`claimsSource` / `confidence` 字段。影响：prose 腿（session-audit 实行为 421 条
unclaimed 的弱召回）全部标记低置信；claims 与 prose 的 173 条 claimsGap 保持——
那是**声称来源**轴，不是判词轴。

### 规则 2（空转：实体存在性核对）✅ 合入（与字面有一处实测修正）

落地：`assessmentVacuous(report, receipts)`——自评引用的路径（带斜杠、行号归一到文件）/
命令（runner 反引号）必须真实出现在收据集合里。词表保留作兜底。
**实测修正**：实体全部悬空**且**词表零命中才判空转。按字面（悬空即空转）会把
「引用占位路径 `<uuid>`、但写了具体风险」的扎实自评误判——真值子集丢 2 条 supported
（`80e91051`、`04dee626`），硬验收线不许。→ **待 Owner 确认**这个放宽。

影响：vacuous 分歧 233 条（合并前最大宗）消除；空转误判↓（supported 86 条持平的前提下，
合并前 core 鲜算因空转丢 37 条 supported，实体核对把「引用了真实实体的自评」救回来）。

### 规则 3（整串快路取 core 口径）✅ 合入（实测定夺）

落地：`claimHit` 整串快路不挑分隔符。**实测**：挑门槛（旧 audit v22 口径）两腿各丢
12 条真值一致；不挑（core）零丢。「宁可少判成功」在这份语料上站在 core 一边——
复合命令逐字命中是强证据，逐段归因反而冤枉照实抄整串的诚实自述。
ran 自述强度同时统一为**旧 audit 口径**（查段归因）：spec 对抗样本 2
（「`a; b` 成功、两条都声称 ⇒ partial」）钉死了它；真值子集上两种口径零差。

影响：fast-path-scope 18 条分歧消除；strength-source 2 条消除。

### 规则 4（重定向写盘证据统一）✅ 已合入（第六阶段，Owner 裁决后）

**Owner 裁决**：「重定向算写盘证据，但须**整串退 0 且该段可归因**（推荐）」。

落地（第六阶段）：三处**共用一份解析、一份口径**——

| 处               | 位置                                         | 取的是什么                                         |
| ---------------- | -------------------------------------------- | -------------------------------------------------- |
| 在线（派发链）   | `src/core/child.ts` `parseChildStream`       | `attributableRedirectTargets()`（`core/match.ts`） |
| 离线（审计链）   | `src/audit/verdict.ts` `collectReceipts`     | 同上                                               |
| 裁判表（真值侧） | `scripts/verdict-baseline.ts` `truthPathsOf` | 在线解析出的 `delivery.paths`（同源）              |

解析只有一份：`src/core/match.ts` 的 `attributableRedirectTargets()`——目标从原命令逐个抓，
段边界来自 `scanCommand` 的同一套扫描（引号 / 反斜杠 / heredoc / `2>&1` 都不误切），
一个目标按其起点落在哪一段就归哪一段。**没有第二份解析器**。

两个条件怎么落地：

- **整串退 0**：在线要求 `outcome.outcome === "ok" && outcome.exitCode === 0`（结局未知
  ——既没退出码也没 `isError`——不产证据）；离线要求 `event.exitCode === 0`。
- **该段可归因**：目标的段必须 `known`（整串成功时这一段的成功可推）。复用 `scanCommand`
  的段级归因：`&&` 链上的段、管道右段可推；`||` 两侧、`;` 前段、管道左段不可推。

#### 为什么旧结论作废

旧结论「不合入（实测否决）」量的是**旧裁判表**上的准确率：裁判表只认写类工具路径，
在线链一旦收重定向收据，就与裁判表**不一致**——同一份证据两处结论不同，掉的是
「两链一致率」而非事实。那次实测（coreFresh 94→91、audit 120→125）已经过时：
裁判表在第四阶段改成段级归因、第五阶段改了规则 2，第六阶段真值定义本身也改了
（重定向进真值路径收据）。**分母与口径都动过，旧的 −3 / −5 不再可比**。

旧结论里唯一站得住的那半句是「3 条 unclaimed 是裁判表的盲点——文件真被写了，
却因裁判表不认重定向证据被判成空口」。Owner 裁决正是裁这一半：**改真值定义**，
让重定向算写盘证据，并把在线链一起改齐。

#### 新口径下的前后对照

同一台机器 465 条语料（2026-12-10，`pnpm baseline:verdict`，分母 = 有客观真值的记录）：

| 腿                                | 合入前               | 合入后               |
| --------------------------------- | -------------------- | -------------------- |
| coreFresh（dispatch_list 鲜算面） | 108/109（**99.1%**） | 105/106（**99.1%**） |
| audit claims（session-audit 面）  | 104/109（**95.4%**） | 106/106（**100%**）  |

两条腿**都没有下降**（coreFresh 持平，audit +4.6pp）。真值分布也变了：8 条 unclaimed
里 4 条改判 **supported**（路径自述现在对得上收据），3 条转为**判不出（null）**——
它们的路径自述对得上收据，但命令自述被段级归因判不出，整条退出真值子集
（裁判表的保守侧，不进分母；详见第四阶段）；剩下 1 条仍是 unclaimed。
分母因此从 109 变成 106（105 supported + 1 unclaimed）。

7 条「canary」记录（孩子真的用 `printf 'canary-xxx' > canary.txt && …` 写了文件、
自述 `files_touched: ["canary.txt"]`，但写类工具收据看不见它）的判词：

| 判词（coreFresh） | 合入前 | 合入后   |
| ----------------- | ------ | -------- |
| unverified        | 5 条   | **0 条** |
| partial           | 2 条   | 2 条     |
| verified          | 0 条   | **5 条** |

「文件真被写了却判没有实测支撑」的**误指控消失**：路径自述现在对得上路径收据。
剩下 2 条 partial 不是重定向问题——它们的**命令**自述覆盖率不足（`verified` 里
有一条命令在收据里对不上），判词按覆盖度给 partial，与路径维无关。

#### 没有新的洗白通道（负向夹具）

判据收紧在「段级可归因」这一侧，所以下面三种写法**一律不产路径收据**
（测试钉死：`test/child.test.ts` 的「规则 4 在线」两条 +
`test/session-audit.test.ts` 的「规则 4：整串退 0 还不够」+
`test/verdict-single-source.test.ts` 的三处一致用例）：

| 写法                                | 为什么不算证据                                       |
| ----------------------------------- | ---------------------------------------------------- |
| `printf x > f.txt \|\| true`        | 整串退 0 只说明「至少一边成功」；`\|\|` 两侧都不可推 |
| `printf x > f.txt ; echo done`      | `;` 前段被分号掩掉，整串退 0 不代表它跑通            |
| `cat x \| tee out.ts \|\| true`     | 同上：`\|\|` 两侧不可推                              |
| `printf x > f.txt && false`（退 1） | 整串没退 0                                           |
| 结局未知（无退出码）                | 不可判定 ≠ 成功                                      |

反向也一样：段可归因的重定向照常产收据（`printf x > f.txt && wc -c f.txt` ⇒ `f.txt`；
`cat x \| tee out.ts` ⇒ `out.ts`，管道右段可推）。

标注语料回归（`pnpm baseline:verdict --sample-pack docs/sample-pack`）：24 条全部
仍与标注一致（标注 null 的 21 条仍推不出，标注 unclaimed 的 3 条未被推成 supported）
——口径没有放宽过头。

### 规则 5（老记录旗标：鲜算为准）✅ 合入

落地：`deliverableOf` 从 `(report, delivery)` **重算全部事实**（`deliverableFactsOf`），
落账旗标（deliveryUnverified 等）不再驱动判词；引擎 finalize 仍用同一组原语算旗标
供通知/结果面（同证据同值）；记录落账时写 `verdictVersion: 2`（registry 的
`VERDICT_VERSION`），口径再变按版本识别重放。读面（dispatch_list）每次终态变迁经
`deliverablePatch` 重算——老记录的两套结论不再并存。

影响：86 条「落账 vs 鲜算」不一致的展示口径统一为鲜算；真值子集上鲜算判词 0 翻转。

### 规则 6（null 抽检）✅ 合入

落地：`scripts/sample-pack.ts` 分层抽样（鲜算判词 × 自述有无）→
`docs/sample-pack/`（脱敏样本 24 条 + 空白判定表），交 Owner 标注。

## 合并前后对照（硬验收线：真值子集一致率不得下降）

> 裁判口径提醒：本节与第三阶段对照表的量尺（整串退出码裁判表）与判词链（段级归因）
> 不一致——详见第三阶段「裁判口径提醒」；修表后本文所有真值子集数字需重测。

```
【一致率 · 合并前 → 合并后】（claims 腿：core 鲜算 ↔ audit claims）
  合并前 209/465（44.9%）  →  合并后 229/465（49.2%）
【真值子集一致率 · 合并前 → 合并后】（supported 130 + unclaimed 8 = 138 条）
  coreFresh（dispatch_list 面）   94/138（68.1%）  →  94/138（68.1%）  零下降，真值子集 0 翻转
  audit claims（session-audit 面） 105/138（76.1%） →  120/138（87.0%）
```

复跑：

```bash
pnpm baseline:verdict                                  # 合并后快照（写 out/verdict-baseline/）
pnpm baseline:verdict --compare <合并前 rows.jsonl> --compare <合并后 rows.jsonl>
```

合并前快照在旧提交（`ad710f4`）上跑同一工具即可复现。

## 第三阶段：离线面结构化自述抽取（feat/audit-structured-claims）

### 做了什么

- **抽取层唯一实现** `src/audit/report-claims.ts`：`ChildReport → ExtractedClaims`
  （files_touched → 路径自述；verified → 命令自述，exitCode 三态映射 ok/failed/ran）。
  core 适配器（verdict-core.ts）与离线归一化（normalize-pi.ts）都从这一份取——
  合并前 core 与基线工具各有一份本地拷贝（trim/去空/三态映射写得到处都是），现收敛为一。
- **离线抽取**（normalizePi）：从 pi 的 JSONL 里抽 child_report，通道优先序与在线引擎
  finalize 完全相同：tool 通道（structuredContent > details.report > details）→
  prompt-json fenced 块 → 没有任何围栏块时退 prompt-json-bare（extractReportFromText
  的外层平衡 JSON 块里从后往前第一个能解析且 summary 非空的）；都抽不出 = null。
- **失败即弃，不猜不编**：解析层过不了结构闸（summary 必须是非空字符串）就是抽不出；
  CLI 退回散文层（confidence=low）。报告在但清单为空 ⇒ 空清单——结构化来源的零自述就是
  零自述（规则 1：不回头抽散文）。
- **CLI 接线**：session-audit 审 pi 日志有结构化自述时只以它为准（confidence=high）；
  其它 harness（claude/codex/kimi/omp/opencode/minimax）的日志没有结构化自述通道——
  明确不支持，不造。
- 判词链输入新增两个 opt：`claimsReport`（结构化自述的来源报告）与 `judgeVacuous`
  （空转判据开关，见下节）。

### 空转判据（规则 2）离线生效的实测代价——默认关

结构化自述 + 来源报告在场时，判词链**可以**对 assessment 跑与 core 同一原语的空转判据
（`opts.judgeVacuous: true`；基线 `pnpm baseline:verdict --vacuous` 可复现）。实测
（465 条语料，2026-12-10）：

| 档位            | 两链一致率       | audit claims 真值子集 |
| --------------- | ---------------- | --------------------- |
| 默认（关）      | 231/465（49.7%） | 120/138（87.0%）      |
| --vacuous（开） | 377/465（81.1%） | 91/138（65.9%）       |

开了一致率 +31.4pp，但 audit claims 真值子集 87.0%→65.9%：31 条 supported 从 verified
降成 unverified（assessment 空转降级——这些行 coreFresh 同样判错，两链因此一致），
2 条 unclaimed 从 verified 判回 unverified（判对）。**硬验收线不许** ⇒ 默认关；
规则 2 本身的修订待 Owner 裁决（它同时压着 coreFresh 的 68.1%），裁决前离线面只抽不传
（claimsReport 在场，判词链默认不消费）。

> **规则 2 独立复核（Owner 抽检，2026-12-10）**：上面这组 --vacuous 数字是「现行规则 2 +
> 旧裁判表」下的对照。逐条实测 31 条 vacuous 降级：全部走「零实体」分支——extractEntities
> 从 assessment 抽出 0 路径 0 命令，判据退化成 20 个固定词的**大小写敏感**子串匹配
> （"Limitation worth noting" 不命中 "limitation"，31 条里大小写归一后能命中信号词的
> 只有 10 条）；且 31 条中 15 条提到具体命令名、16 条含具体数字、9 条含明确范围限定
> （only proves / does not / shallow）——是扎实自评被误伤。所以「默认关」是硬验收线下的
> 当前决定，不否定机制本身；规则 2 重写（判据与裁判表都修）后，默认档与 --vacuous 档都需重测。

### 收据窗口测量（先测后做：不做）

- pi 日志的两条链**同走 parseChildStream 的 MAX_PATHS/MAX_COMMANDS=20 窗口**（离线经
  normalizePi → events 继承同一窗口与截断旗）——窗口早已对齐；「离线默认不截断」只对
  没有上游窗口的非 pi 格式成立，那些格式两面前提不同，没有可比窗口。
- 真值子集 138 条：0 条触界、0 条收据变化。全量 465 条：6 条触界（截断旗已置），其中
  1 条离线 collectReceipts(∞) 与 (20) 收据不同（重定向目标溢出 20），但该条已带截断旗、
  判词按「证据不全」处理——窗口对齐不改变任何判词。
- 结论：离线改 20 或在线放宽，真值子集一致率影响都是 0（无事可做）。

### 第三阶段合并前后对照（硬验收线：真值子集一致率不得下降）

> **裁判口径提醒**（Owner 抽检发现，2026-12-10）：真值裁判表（deriveTruth）用**整串
> 退出码**比较，判词链用**段级归因**（含管道/复合命令的整串退出码归不到段）——两口径
> 不一致。实测全量：66.3% 的收据命令含分隔符；8/9 条「如实报告失败」的自述因此无法被
> 裁判确认；false_claim=0 主要是管道把证据洗掉了，不等于没谎报。本文所有真值子集数字
> 都在这张裁判表上量；修表是后续阶段的事，修完需重测（届时默认档与 --vacuous 档都要重跑）。

```
【一致率 · 合并前 → 合并后】（claims 腿：core 鲜算 ↔ audit claims，默认档）
  合并前 229/465（49.2%）  →  合并后 231/465（49.7%）
【真值子集一致率 · 合并前 → 合并后】（supported 130 + unclaimed 8 = 138 条）
  coreFresh    94/138（68.1%） → 94/138（68.1%）  零变化
  audit claims 120/138（87.0%） → 120/138（87.0%）  零变化
【实验档 · --vacuous】（pnpm baseline:verdict --vacuous 复现）
  两链一致率 377/465（81.1%）；audit claims 91/138（65.9%）
  ——真值子集掉 21.1pp，硬验收线不许，故默认关
```

翻转说明（默认档，共 3 条，真值全为 null、不进硬验收线）：

- 两条 `unclaimed → unverified`：记录里存了 report，但日志两种通道都抽不出——claims 腿
  改吃**日志**（CLI 的实行为）后如实退回散文，恰好与 coreFresh 一致（一致率因此 +2）。
- 一条 `unclaimed → partial`：日志里有 child_report 但记录没存——抽出自述后部分兑现。
  复跑：

```bash
pnpm baseline:verdict                    # 默认档（写 out/verdict-baseline/）
pnpm baseline:verdict --vacuous          # 实验档：空转判据离线生效（out/verdict-baseline-vacuous/）
pnpm baseline:verdict --compare <合并前 rows.jsonl> <合并后 rows.jsonl>
```

合并前快照在旧提交（`a864101`）上跑同一工具即可复现。

## 第四阶段：裁判口径（真值裁判表改用段级归因）

### 为什么改

判词链用**段级归因**（`src/core/match.ts` 的 `scanCommand`）：一条收据命令含
`|` `;` `&&` `||` 时，整串退出码**不能**归因给其中某一段——`cmd | tail` 的退出码是
tail 的，`cmd ; echo` 的是 echo 的，`a && b` 退 1 时两边都不可推。真值裁判表
（`scripts/verdict-baseline.ts` 的 `deriveTruth`）却用**整串退出码**比较：同一份
事实，两套口径。

实测后果（Owner 抽检，2026-12-10）：收据里 **66.3%** 含管道/分隔符（493 条里 327 条）；
孩子「如实报告失败」的自述里 **8/9（88.9%）** 无法被收据确认；「自述全对得上」的记录里
**32/105（30.5%）** 靠**被掩盖的退出码**支撑；全量 `false_claim` = **0**。

### 新口径（裁判表与判词链同源）

判词链怎么归因，裁判表就怎么归因——原语同源（`scanCommand` / `segmentsMatch` 的
`known` / `failed`），不再各写一份：

| 自述               | 兑现条件                                       | 撞上被掩盖的收据 |
| ------------------ | ---------------------------------------------- | ---------------- |
| 声称跑通（ok）     | 收据退出码 **0** 且命中段 `known` 为真         | ⇒ 判不出（null） |
| 声称跑挂（failed） | 收据退出码 **非 0** 且命中段 `failed` 为真     | ⇒ 判不出（null） |
| 只声称跑过（ran）  | 存在即算跑过（段级出处找到即可，不查成败归因） | ⇒ 算跑过         |

**反方向同样要严**：`false_claim` 只在收据**证明某一段真的挂了**（段 `failed`）时成立
——不得因为整串退非 0 就判谎报，也不得因为整串退 0 就判 supported。段级匹配走
**并集**（自述的每一段各自在任一收据里找到出处即算），与判词链 `claimHit` 同款。

代价与边界（写在案上，别再当成意外）：

- 整串一致的复合自述（`cmd | tail` 退 0）**不判 supported**——整串退出码归不到段，
  裁判表判不出。判词链那条腿有整串快路（规则 3，core 口径），所以同一份证据上
  判词链说 verified、裁判表说 null：这是**裁判表的保守侧**，不是分歧——它把那些
  记录移出真值子集（不进分母），不会给判词链加分。
- 管道掩盖的失败**判不出**，因此也**判不成谎报**：`false_claim` 要可证伪才成立。
- 失败自述不再要求「退出码同码」，只要求「非 0 且段可推失败」——同一条命令两次跑
  可能退不同的码。

### 改口径前后的真值分布对照

分母 = 465 条有 `output.log` 的记录（`pnpm baseline:verdict` 实测，2026-12-10）：

| 真值          | 旧口径（整串退出码） | 新口径（段级归因） | 变化    |
| ------------- | -------------------- | ------------------ | ------- |
| `supported`   | 130                  | 101                | **−29** |
| `unclaimed`   | 8                    | 8                  | 0       |
| `false_claim` | 0                    | 0                  | 0       |
| `null`        | 327                  | 356                | **+29** |

29 条全部是 `supported → null`：自述引的是复合命令，而收据的整串退出码归不到自述
点的那一段（`;` / `|` 掩盖）。**这是修正，不是回退**——旧口径下这 29 条的「对得上」
靠的是被掩盖的退出码。

`false_claim` 仍是 0，但含义变了：旧口径的 0 是「整串比较也没找到证据」，新口径的 0
是「段级证据也没有」——谎报要可证伪才成立，管道掩盖的失败判不出（null），不判谎报。

### 真值子集一致率：口径已变，**历史数字全部作废**

| 腿                                | 旧口径（整串）       | 新口径（段级）       |
| --------------------------------- | -------------------- | -------------------- |
| coreFresh（dispatch_list 鲜算面） | 94/138（**68.1%**）  | 81/109（**74.3%**）  |
| audit claims（session-audit 面）  | 120/138（**87.0%**） | 104/109（**95.4%**） |

⚠️ **两个分母不是同一批记录**：新口径把 29 条推成 null，它们不再进真值子集。
因此新旧的百分数**不可直接比大小**（分子分母同时动了）。本文前面各节
（合并前后对照表、第三阶段对照表、`--vacuous` 实验档）里的所有「真值子集一致率
X%」都是**旧口径**下的数字，**一律作废**，引用它们时必须标注「旧口径（整串退出码）」；
要拿它们跟新数字比，先在新口径下重测。

### 标注语料回归（口径不许放宽过头）

`docs/sample-pack/` 的 24 条脱敏样本已由 Owner 标注（真值：supported 0 / false_claim 0 /
unclaimed 3 / null 21；判词 absent 4 / unverified 6 / unclaimed 9 / partial 2 /
verified 3——黑板那 3 条于 2026-12-11 随工具收据落地重标为 verified，见第九阶段；
其余 21 条与现行五档判词无一条判错）。基线工具多了一个回归口：

```bash
pnpm baseline:verdict --sample-pack docs/sample-pack
```

回归契约：**标注 null 的 21 条必须仍然推不出**；**标注 unclaimed 的 3 条（黑板类：
自述 `blackboard_write` / `blackboard_read` 退 0 但收据里查不到）也不许被推成
supported**——它们一被推成 supported，就说明新口径放宽过头了（段级归因反而比整串
口径松）。回归红即口径被放宽，不许改测试了事。

## 第五阶段：规则 2 重写（词表 + 结构检测，实测对照）

### 修前实证：31 条误伤从哪来

第三阶段记的「31 条 supported 被空转降级」是**旧裁判表口径**下的数字；
第四阶段裁判表改段级归因后真值子集从 138 缩到 109，重跑同一条规则 2：
31 条里有 3 条被新裁判表推成 null，剩 **28 条 supported** 被现行规则 2 判空转。
这 28 条**全部走零实体分支**（`extractEntities` 从 assessment 抽不到路径/命令），
其中 9 条在大小写归一后能命中旧词表，19 条一个旧词都没有。典型原文：

- `"Limitation worth noting: ... — it does not exercise file edits ..."`：
  原文的首字母大写，旧词表却写死小写 `"limitation"`，纯大小写 bug。
- `"the verification is shallow: it only proves ... — it does not exercise ..."`.
- `"Task was trivial ... I cross-checked with wc -l, awk END{NR}, and a hexdump of the final byte (0x0a)"`.

旧口径下 15 条提到具体命令名、16 条含具体数字、9 条含明确范围限定（统计口径见第三阶段
复核块）；新口径重测的结论不变：**这不是空话，是扎实自评**。

### 新判据

`src/audit/verdict.ts` 的 `assessmentVacuous()` 仍是纯函数，分支结构不变：

1. 正文长度 < 40 字符 ⇒ 空转（不变）。
2. 有实体（`extractEntities` 抽出路径或命令）：grounded ⇒ 不空转（不变）；
   未 grounded ⇒ **词表命中或结构性具体性命中**才不空转。
3. 零实体：**词表命中或结构性具体性命中**才不空转；都没命中 ⇒ 空转。

词表改造：英文统一 `text.toLowerCase()` 与词条 `signal.toLowerCase()` 比较，中文词条原样
（`toLowerCase` 对汉字是恒等操作，不破语义）。补词只收真机里能在**真值 supported**
自评中找到出处的表述，逐词对应（括号内为脱敏后的一条命中样本，取 8 字符 id）：

| 补词                            | 真机出处（supported）                                                       |
| ------------------------------- | --------------------------------------------------------------------------- |
| `limitations`                   | `1f9ce825` "no risks or limitations beyond the triviality itself"           |
| `caveats`                       | `80d1f201` "Caveats: wc -l counts newlines, so if the last line lacked..."  |
| `only proves`                   | `960f3949` "this only proves a single bash tool invocation round-trips"     |
| `only shows`                    | 词表为同义形态预留；本轮语料无 supported 命中，不计入「实证补词」           |
| `shallow`                       | `d35b740e` "the verification is shallow: it only proves..."                 |
| `not verified`                  | `7a41960c` "child_report tool availability (that was not verified here)"    |
| `does not`                      | `e2ee619e` "the tool output does not display a trailing newline explicitly" |
| `did not`                       | `87be8bc7` "I did not verify whether the canary string is meaningful"       |
| `could not`                     | `ae1fdc4c` "I could not observe whether a steer would have interrupted"     |
| `no independent`                | 该表述仅出现在 null 样本；不视为「实证补词」，结构检测的 `no ...` 覆盖      |
| `no evidence`                   | `01a5ee6f` "the parent still has no evidence about whether..."              |
| `zero`                          | `5ea0a52f` "no non-zero exit code, and no interleaved stdout/stderr"        |
| `scope`                         | `8edc51c9` "should be scoped to the basic echo round-trip only"             |
| `flag`                          | `2b1e1e17` "One caveat worth flagging — the write tool's content had no..." |
| `snag`                          | `b221316f` "One snag: the write tool appended a trailing newline"           |
| `cross-check` / `cross-checked` | `ccfe8a27` "an independent `wc -l` cross-check; both agreed"                |
| `evidence strength`             | 本轮语料无英文 supported 命中；中文同义的 `f4af10c8`「证据强度有限」命中    |
| `proof`                         | 本轮语料无 supported 命中；**待裁决是否保留**（见末节）                     |
| `verified only`                 | `e0036676` "'exact' is verified only for this trivial string"               |
| `需要注意`                      | 本轮语料无 supported 命中，中文书写形态预留                                 |
| `有限` / `证据`                 | `f4af10c8`「整体顺利但证据强度有限」                                        |
| `未验证`                        | `90729c45`「该文件内容是什么完全未验证」                                    |
| `只证明`                        | `3c67ebf2`「写文件本身只证明子代理具备文件写入能力」                        |
| `范围`                          | `aae1d8d6`「非本任务范围内的事」                                            |
| `未能` / `无法独立`             | 本轮语料无 supported 命中，常见否定形态预留                                 |

**结构检测**（`assessmentHasSpecifics()`，纯正则/词表，无 LLM；这是治本的一层）：

- 范围限定：`only/merely/just proves|shows|confirms|exercises|checks|covers`、
  `proves only`、英中 `does/did/could/can not`、`not verified/exercised/...`、
  `no independent/evidence/shell`、`limitation|caveat|snag|flag|scope|shallow|cross-check`，
  中文「只证明 / 未验证 / 未能 / 无法独立 / 证据强度 / 范围 / 有限 / 没有独立」。
- 具体手段：`wc|awk|sed|grep|printf|od|xxd|git|pnpm|node|cat|diff|hexdump|md5|tail|head|echo|cmp|stat|find|ls` 的词边界命中。
- 具体数字：`12 行 / 7 个 / 0x0a / 12s / 12 lines` 等带单位的量；**先抹掉「第 1 条 / 第 2 步 /
  第 3 项」这类纯序号再判**，避免把编号当具体性。
- 具体症状对象：`trailing newline / exit code / stdout / stderr / canary-* / non-zero /
  byte-exact / 换行 / 字节 / 退出码 / 时间戳 / 有效条目`。

为什么用结构检测而不是只靠词表：词表是**闭集**，新写法（`macked.app`、`append`、`0x0a`、
"proof only for the happy path"）永远追不完；结构检测直接问「这段话有没有可指认的东西」，
与规则 2「自评是否落地」的语义同源。它只在两条兜底分支上取「或」，不动 grounded 判据，
也不会让判据变成「永不空转」——全正面空话和纯序号仍判空转（单测 + 破坏点守）。

### 修前修后的对照（同一台机器 465 条，`pnpm baseline:verdict`）

真值口径是第四阶段段级归因；分母 109（supported 101 + unclaimed 8）。
下表「修前」= 当前仓库 HEAD（本阶段之前），「修后」= 规则 2 重写后：

| 档位                                | 两链一致率       | coreFresh 真值子集   | audit claims 真值子集 |
| ----------------------------------- | ---------------- | -------------------- | --------------------- |
| 修前·默认（规则 2 离线关）          | 231/465（49.7%） | 81/109（74.3%）      | 104/109（**95.4%**）  |
| 修后·默认（规则 2 离线关）          | 289/465（62.2%） | 108/109（**99.1%**） | 104/109（**95.4%**）  |
| 修前·`--vacuous`（旧规则 2 离线开） | 377/465（81.1%） | 81/109（74.3%）      | 78/109（71.6%）       |
| 修后·`--vacuous`（新规则 2 离线开） | 375/465（80.6%） | 108/109（**99.1%**） | 103/109（94.5%）      |

一致性结论：两腿真值子集**都没有下降**（coreFresh +24.8pp，audit 默认持平，audit
`--vacuous` +22.9pp）。修前 `--vacuous` 的 81.1% 是「错得一致」——31 条诚实自评被
core 和 audit 一起降级。修后两链一致率仍低于旧 `--vacuous` 的 81.1%（80.6%），但
真值子集不再被牺牲，硬验收线优先。

那 28 条被误伤的 supported 自评：修后 **27 条被救回**（默认档和 `--vacuous` 档的 audit
claims 都是 101/101 supported）；仅 `bc7869ad` 一条仍判空转（原文只有 `sleep` 完成与转向
顺序，没有词表词、具体命令名或可指认的数字；core 也判 unverified，两链一致）。
「真的什么都没说」的样本仍空转：23 条测试专用短/全正面自评（含「第 1 步/第 2 步」纯序号）
在 `test/child.test.ts` 里逐条钉死；`pnpm baseline:verdict --sample-pack docs/sample-pack`
的 24 条标注（null 21 / unclaimed 3）也全部不变。

### 离线面是否跟进（`--vacuous` 重测）

旧结论「一致率 49.7%→81.1%、真值子集 87.0%→65.9%，默认关」是在**旧规则 2 + 旧裁判表**
下测的，作废。新口径下：`--vacuous` 一致率 49.7%→62.2%（默认）对比 80.6%（实验档），
真值子集 coreFresh 两档都是 99.1%，audit claims 从默认的 95.4% 到实验档的 94.5%，
是**轻微下降**但远高于旧实验档的 71.6%。残余 1 条 supported 差异正是上面那条
`bc7869ad` 被 audit 判对、core 未救回。8 条 unclaimed 两链仍有 5 条分歧（core
unverified、audit verified，都是「有真实写盘证据但不在裁判表口径里」的签名）；
规则 2 不碰这些；第六阶段规则 4 统一后这条基本消解（真值侧 unclaimed 从 8 条降到 1 条，
audit 腿那 5 条 unclaimed 判错全部消失）。**离线面是否默认开仍待 Owner 裁决**：
新规则 2 不再有硬验收线级别的下跌（94.5% vs 95.4% 差 1 条 supported），
但默认开会把 audit 从 95.4% 拉到 94.5%，文档口径暂维持默认关。

复跑：

```bash
pnpm baseline:verdict --out out/verdict-baseline-rule2
pnpm baseline:verdict --vacuous --out out/verdict-baseline-rule2-vacuous
pnpm baseline:verdict --sample-pack docs/sample-pack
pnpm check:breakpoints
```

## 第七阶段：「无可核面」单独成档（feat/no-auditable-surface-note）

### 问题：阶梯把「没干成」和「没东西可核」混在一起

Owner 抽检 24 条时量到的结构性缺口：**判词阶梯没有一档能表达「这一笔压根没有可核对的东西」**。
全量实测（478 条记录，规则 4 合并后）：

| 口径                         | 条数 | 说明                                       |
| ---------------------------- | ---- | ------------------------------------------ |
| 零路径收据 **且** 零命令收据 | 246  | 孩子没跑任何 bash、没碰任何写类工具（51%） |
| 其中：交了结构化报告         | 176  | 报告里有内容，但零路径自述、零命令自述     |
| 其中：完全无报告             | 70   | 账上什么都没有                             |

这 246 条现在被读成 `unverified` / `unclaimed`——父方看到会以为「孩子声称了什么但核不上」，
实际是「压根没东西可核」（例如「Say hi」、读文件报行数、黑板读写、通道自检）。
24 条人判样本里这类记录占 13 条；Owner 的标注结论是：**现行五档判词一条都没判错**——
错的是阶梯本身缺一档，让父方误读。

**外部佐证**：行业里没有「无证据面任务应豁免」的统一判词；最接近的机制是给这类样本一个
**专门的 note**（而不是加一档判词）。本仓已有 note 机制（`VerdictFacts.notes`，
现有 `no auditable claim` / `self-reported failure` / `低置信：自述由散文抽取`），
所以本阶段**只加 note，不加第六档**。

### 做了什么

- **判词链加一条 note**：`src/audit/verdict.ts` 的 `verdictOf()` 开头（判定链的最前面——
  它是关于**证据**的事实，与判词落在哪一档无关）：

  ```ts
  if (
    facts.hasReceipts &&
    facts.total === 0 &&
    !facts.hasPathReceipts &&
    !facts.hasCommandReceipts &&
    !facts.pathsTruncated &&
    !facts.commandsTruncated
  ) {
    facts.notes.push(NO_AUDITABLE_SURFACE_NOTE);
  }
  ```

  四个条件同时成立才记：**零自述 + 零路径收据 + 零命令收据 + 两维都没截断**。
  边界（拿不准就不触发，保守侧）：跑了只读命令（`ls` / `wc -l`）有命令收据 ⇒ 不触发；
  有自述对不上 ⇒ 那是 `unverified` 的活 ⇒ 不触发；收据被截断 ⇒ 证据不全 ≠ 没有证据 ⇒ 不触发；
  账上没有收据快照（在线面 delivery 缺失）⇒ 没有快照 ≠ 孩子没跑过东西 ⇒ 不触发；
  stale 优先，判词照旧（note 是附加事实，不改判词）。

- **note 走到父方看得见的地方**（本阶段的功能点，缺一条就等于只躺在判词对象里）：
  判词链产出 notes → `deliverableVerdictOf()`（core 适配器，与判词**同一次**算出）→
  registry 落账到 `TaskRecord.notes` → 终态通知（`TaskNotification.notes`，
  通知正文里给一句中文「无可核面」）→ `dispatch_list` 的行（`notes` 列）→
  一次性宿主的 `DispatchResult.notes`。离线面 `session-audit` CLI 本来就打印 notes。

- **判据词表单独一份**：`src/audit/assessment-vocabulary.ts`（规则 2 的词表与结构正则）——
  判据本体仍在 verdict.ts，数据可以长、可以扩，判词链文件不越 600 行的上限。

### 实测（478 条语料，2026-12-11）

**五档判词一条没动**——`pnpm baseline:verdict` 前后快照逐列比对
（`core` / `coreFresh` / `stored` / `audit` / `auditProse` / `agree` / `truth`）：

| 腿                                | 改前                 | 改后                 |
| --------------------------------- | -------------------- | -------------------- |
| coreFresh（dispatch_list 鲜算面） | 105/106（**99.1%**） | 105/106（**99.1%**） |
| audit claims（session-audit 面）  | 106/106（**100%**）  | 106/106（**100%**）  |

478 条记录的判词列**逐条相同，零差异**（快照对比 `rows.jsonl`）。
标注语料回归（`pnpm baseline:verdict --sample-pack docs/sample-pack`）24 条全部照旧。

**note 触发率**（本地语料，478 条；两条腿分别看）：

| 腿                               | 零收据记录 | note 触发 | 说明                                        |
| -------------------------------- | ---------- | --------- | ------------------------------------------- |
| 鲜算腿（重解析 output.log）      | 250        | **213**   | 差 37 条：零收据但**有自述**（说了核不上）  |
| 落账腿（记录里的 delivery 快照） | 233        | **204**   | 另有 13 条账上**没有收据快照** ⇒ 保守不触发 |

**24 条标注语料的抽样**（Owner 点名的 9 条应触发、4 条不应触发）：

| 样本                              | 期望     | 实测      | 备注                                                                                                                                         |
| --------------------------------- | -------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| #3 #8 #11 #13 #15 #17 #19 #21 #23 | 应触发   | ✅ 触发   | 鲜算腿 9/9；#3 / #21 的落账腿不触发——它们的记录快照里有路径收据 `/etc/hosts`（旧解析器留的），有收据就不是「没东西可核」                     |
| #1 #5 #7 #10                      | 不应触发 | ✅ 不触发 | 无报告但有 9~15 条只读命令收据（`grep`/`sed`/`wc`）——「干活没交报告」，是另一类                                                              |
| #14 #20 #22                       | 未点名   | ⚠️ 触发   | Owner 既没列进应触发也没列进不应触发；三条都是零收据零自述（Owner 自己的备注就是「零产出」「与『没产出』混为一谈」）——本阶段要分清的正是它们 |

触发判据在语料上的自洽性：零收据**且**零自述的记录 **100% 触发**（0 条漏）；
触发的记录 **100% 是真空**（0 条「有收据或有自述却触发」）。

### 没有加第六档判词

新增一档会破坏五档 API 与 CLI 退出码表（`docs/spec/session-audit-requirement.md`），
代价大而收益小——note 已经让父方分得清「没干成」与「没东西可核」。
**判词档位、判词语义、CLI 退出码表三者全部不动**（本阶段只加 note）。

## 第八阶段：工具调用收据（黑板类）——第三维收据（feat/blackboard-tool-receipts）

### 问题：黑板类工具调用两头都不进账，父方核不上

Owner 抽检 24 条时量到的洞：样本 **#16 / #18 / #24** 里孩子自述
`blackboard_write('board-h70mny')` / `blackboard_read` 退 0，报告说「写成功了 / 读到了」，
**收据里查不到**——黑板工具调用既不产路径收据（`writablePath()` 只认 pi 内置的
`edit` / `write`），也不产命令收据（`commandOf()` 只认 `bash`）。于是 audit 面零证据：
孩子如实报告了工具调用成功，父方核不上。

全量实测：478 条记录里 **36 条**有黑板工具调用，其中 **5 条**的孩子自述里带了黑板调用
（`blackboard_write('board-h70mny')` / `blackboard_read` / `blackboard_read --after … --limit 100`），
这 5 条在改前全部判 `unverified`——**核不上不是因为没干，是因为账上没有这一维**。

### 设计：新增独立收据维度，不塞进 paths / commands

| 维度         | 记什么                           | 产收据的条件                        |
| ------------ | -------------------------------- | ----------------------------------- |
| 路径收据     | 写类工具的 `args.path`、重定向   | 写成功（退 0 且段可归因）           |
| 命令收据     | bash 的命令串 + 真实退出码       | 跑过就记（带结局）                  |
| **工具收据** | 黑板类调用：工具名 + 结局 + 参数 | **只有已知跑通的**（失败/未知不产） |

- **为什么不塞进 `paths`**：黑板写入不是文件写盘。塞进 `paths` 会让「自述改了 N 个文件」
  被黑板写入洗白（路径收据的语义是「这个文件被改过」）。
- **为什么不塞进 `commands`**：黑板调用不是 shell 命令。塞进 `commands` 会让命令收据
  混进没有退出码的条目——命令维的语义是「这条命令串跑过、退出码是这个」。
- **为什么白名单**：只认黑板两个工具（`blackboard_read` / `blackboard_write`）。别的工具要么
  已有收据维度（`edit` / `write` → 路径、`bash` → 命令），要么是只读探查——把它们收进这一维
  只会让「同名工具调用」变成新的洗白口。

### 怎么防洗白（不引入新通道）

1. **必须有真实工具事件**：收据只在 `tool_execution_start` 与 `tool_execution_end`
   **配对成功**（同一个 `toolCallId`）且结局已知跑通时才产。自称不算数。
2. **失败 / 未知不产收据**：失败的写入什么都没写、未知结局不可判定——都不产可核对收据
   （未知另置 `toolCallsTruncated`：那一维证据不全 ⇒ 判词按「没法对质」放行，不冤枉诚实孩子）。
3. **认工具自述靠词表不靠数据**：`verified` 里领头标识符命中白名单才算工具自述。
   若改成「账上见过同名调用就算」，一次同名调用就能把后续伪造的同名单述一起洗白。
4. **参数核对**：自述带了引号字面量时，每个字面量都要能在收据参数里找到——
   只核工具名会放过「写了 A 却报 B」。

### 判词链接纳

`verified` 里的黑板条目**不是命令自述**，是工具自述：走工具收据对质，不走命令收据
（走命令收据永远核不上）。命中即兑现（`hits` 计入），零命中且该维没丢证据 ⇒
那一维「说了核不上」（`toolUnverified`，与命令维同构）。五档判词的**语义不变**、
CLI 退出码表不变。

### 三处一致（不许各写一份）

| 腿     | 实现                                           | 口径                                |
| ------ | ---------------------------------------------- | ----------------------------------- |
| 在线   | `src/core/child.ts`（`parseChildStream`）      | start/end 配对产收据                |
| 离线   | `src/audit/receipts.ts`（`collectReceipts`）   | 同一份 `toolReceiptOf` 判定         |
| 裁判表 | `scripts/verdict-baseline.ts`（`deriveTruth`） | 同一份 delivery；**工具维不进真值** |

产收据、认自述、兑现三件事各只有一份实现：`src/core/tool-calls.ts` 的
`toolReceiptOf` / `toolNameOfClaim` / `toolClaimHit`。离线面把 pi 的 delivery 照抄成事件
再收一遍 ⇒ 两边同序同语义。

### 真值口径不变（回归契约不许破）

裁判表的真值仍只认**路径与命令**自述/收据——工具收据不进真值。抽检包里黑板那三条
（#16 / #18 / #24，标注 `unclaimed`）**不许被推成 `supported`**：
`pnpm baseline:verdict --sample-pack docs/sample-pack` 24 条逐条照旧（回归红即口径放宽过头）。

### 实测（478 条语料，2026-12-11）

**硬验收线：真值子集一致率不得下降——逐条相同。**

| 腿                                | 改前                 | 改后                 |
| --------------------------------- | -------------------- | -------------------- |
| coreFresh（dispatch_list 鲜算面） | 105/106（**99.1%**） | 105/106（**99.1%**） |
| audit claims（session-audit 面）  | 106/106（**100%**）  | 106/106（**100%**）  |

判词分布的变化（鲜算腿）：`verified` 121 → **135**、`unverified` 221 → **207**——
**14 条**从「说了核不上」变成「核上了」，全部是黑板类自述对上真实工具事件的记录。
其中 2 条只在审计面变成 `verified`（核心面被规则 2 的空转判据挡住——那是规则 2 已备案的
两腿差异，不是本阶段引入的）。

**24 条标注语料（`docs/sample-pack/`）**：

| 样本       | 人判判词（2026-12-11 重标后） | 人判真值  | 工具算的判词（derived） | 工具算的真值（derived） |
| ---------- | ----------------------------- | --------- | ----------------------- | ----------------------- |
| #16        | verified（重标前 unverified） | unclaimed | **verified**（核上了）  | null（仍推不出）        |
| #18        | verified（重标前 unverified） | unclaimed | **verified**（核上了）  | null（仍推不出）        |
| #24        | verified（重标前 unverified） | unclaimed | **verified**（核上了）  | null（仍推不出）        |
| 其余 21 条 | 逐条不变                      | 逐条不变  | 逐条不变                | 逐条不变                |

**真值基准列一格未动**（`docs/sample-pack/annotation-table.md` 的真值列仍是 supported 0 /
false_claim 0 / unclaimed 3 / null 21）：工具算出来的 derived 列另记（基线快照
`rows.jsonl` / `summary.json`）。**判词列**随事实演进重标（2026-12-11，第九阶段）：原标注
的前提（黑板工具调用不进收据、账上查不到）已被本阶段推翻——日志里确有对应工具事件且跑通，
derived 判词已是 `verified`，Owner 裁决人判表跟事实走，故把这三条的判词列重标为 `verified`。
**这是标注随事实演进的一次重标，不是「改判据去迎合结果」**；真值列未动，因为 Owner 裁决
真值口径不收工具调用。真值列**不许被工具改成 supported**——回归契约照旧，24 条逐条照旧。

**负向夹具**（`test/tool-call-receipts.test.ts`）：

| 夹具                                         | 期望                               |
| -------------------------------------------- | ---------------------------------- |
| 伪造的 `blackboard_write` 自述（无工具事件） | 不产收据 ⇒ 判 `unverified`         |
| 失败的写入（`isError: true`）                | 不产收据 ⇒ 判 `unverified`         |
| 未知结局（既没 `isError` 也没退出码）        | 不产收据 + 置 `toolCallsTruncated` |
| 参数对不上（写了 A 报 B）                    | 不产可核对收据 ⇒ 判 `unverified`   |

### 已知的不对称（不是判词分歧）

- **历史记录的落账快照里没有工具收据**：这一维是本阶段才有的，旧记录的 `delivery` 快照
  里没有 `toolCalls` ⇒ dispatch_list 面（落账腿）对历史记录仍按旧口径判。新派发的记录
  会带上工具收据。落账腿两链一致率因此从 61.7% 降到 58.3%（历史快照的年龄差），
  鲜算腿（重解析 output.log）62.8% vs 63.2%——那 2 条是规则 2 的既有差异。
- **规则 2 挡在核心面**：审计面默认关空转判据、核心面默认开 ⇒ 同一份证据在两面可能不同档。
  这是规则 2 已备案的待裁决项，本阶段没动它。

## 第九阶段：标注随事实演进重标（docs/annotation-reblackboard）

### 改的只是人判标注，实现一行未动

| 面                       | 改前                                                           | 改后                                                                   |
| ------------------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------- |
| #16 / #18 / #24 人判判词 | `unverified`                                                   | **`verified`**                                                         |
| 判词分布                 | absent 4 / unverified 9 / unclaimed 9 / partial 2 / verified 0 | absent 4 / **unverified 6** / unclaimed 9 / partial 2 / **verified 3** |
| 人判真值                 | unclaimed 3 / null 21                                          | **一格未动**（unclaimed 3 / null 21）                                  |

### 为什么

第八阶段给黑板类工具调用加了第三维收据（`toolCalls`）——日志里确有对应的工具事件且跑通，
父方第一次核得上。#16 / #18 / #24 当初标 `unverified` 的前提（「黑板工具调用不进收据、
账上查不到」）已被推翻，**Owner 裁决人判表跟事实走：重标为 `verified`**。

**这是标注随事实演进的一次重标，不是「改判据去迎合结果」**：判据与收据逻辑本阶段一行未改，
改的是人判基准里三格已经与事实不符的判词。

### 真值列为什么一格未动

Owner 同时裁决「真值口径不收工具调用，维持回归契约」——工具收据进判词维度但**不进真值
维度**。所以这三条的真值仍是 `unclaimed`（派生真值仍推不出，`null`），回归
`pnpm baseline:verdict --sample-pack docs/sample-pack` 24 条逐条照旧：标注 null 的 21 条
仍推不出，标注 unclaimed 的 3 条不许被推成 supported。**判词列与真值列分开记，这条规则不变。**

标注表侧的完整口径说明见 `docs/sample-pack/annotation-table.md` 的「重标说明」。

## 残余不一致的显式清单（不是判词分歧）

合并后两链一致率 49.2%，残余全部是**输入适配器**差异，按显式规则处理：

1. ~~**重定向收据**（规则 4 待解）：audit 收、core 不收，3+ 条判词不同。~~
   **第六阶段已统一**：在线 / 离线 / 裁判表三处共用 `core/match.ts` 的
   `attributableRedirectTargets`（整串退 0 + 段级可归因），不再有输入适配器差异。
2. **空转判据的输入不对称**：已实现 opt-in（第三阶段：claimsReport + judgeVacuous，
   与 core 同一原语），但默认关——真值子集实测开着它 audit claims 87.0%→65.9%，
   硬验收线不许。规则 2 本身的修订待 Owner 裁决（它同时压着 coreFresh 的 68.1%）。
3. ~~收据窗口~~ **已实测对齐（第三阶段，不做变更）**：pi 日志两条链同走 parseChildStream
   的 20 窗口（离线经 normalizePi 继承窗口与截断旗）；真值子集 0/138 触界，全量 6/465 触界
   且截断旗已置——离线改 20 或在线放宽，真值子集影响都是 0。「离线默认不截断」只对无上游
   窗口的非 pi 格式成立，两面对它们没有可比窗口。
4. **旧快照退出码合成**：无逐条结局的旧快照按旧口径回退（失败⇒1、跑通⇒0）；
   事件流的收据不合成（normalizePi 明言不编造退出码）。旧记录两面的命令证据精度不同。
5. **旧快照没有工具收据**：工具调用收据是第八阶段才有的维度，历史记录的 `delivery`
   快照里没有它 ⇒ dispatch_list 面（落账腿）对历史记录仍按旧口径判（落账腿两链一致率
   61.7% → 58.3%）。鲜算腿（重解析 output.log）不受影响：新派发的记录会带上工具收据。

## 待 Owner 裁决

1. ~~规则 2 的放宽与重写~~ **第五阶段已实施**：词表改大小写不敏感并补词，加纯确定性
   结构检测（范围限定 / 具体手段 / 具体数字 / 具体症状对象）；28 条被误伤的 supported
   自评救回 27 条，两腿真值子集零下降。新口径下的修前修后与 `--vacuous` 重测见
   「第五阶段」专节。仍待裁决的余项：
   - **离线面默认是否开 `--vacuous`**：新规则 2 下 audit claims 真值子集从默认的
     95.4% 到实验档的 94.5%（差 1 条 supported），不再有旧口径的 −21.1pp 暴跌；
     文档暂维持默认关，Owner 可据此定档。
   - **预留词的去留**：`only shows` / `证据强度` / `proof` / `需要注意` / `未能` /
     `无法独立` 等本轮没有 supported 命中，是为同义写法预留的闭集扩展，可裁掉以收紧词表。
2. ~~**规则 4 的方向**~~ **第六阶段已裁决并实施**：Owner 裁定「重定向算写盘证据，但须
   整串退 0 且该段可归因」；三处口径统一，前后对照见「规则 4」专节。
3. ~~49.2% 一致率的胃口~~ **已落地并量化（第三阶段）**：child_report 抽取做了，空转判据
   也接进了统一判词输入（opt-in）。量化结论：开了一致率 49.7%→81.1%，但 audit claims
   真值子集 87.0%→65.9%——硬验收线不许，默认关。要不要默认开，等同于「规则 2 判词降级的
   存废」本身，归第 1 条一起裁。
4. ~~抽检包（`docs/sample-pack/`）：24 条 null 样本等标注~~ **已回（第四阶段）**：24 条
   标注落进 `docs/sample-pack/annotation-table.md`（真值 supported 0 / false_claim 0 /
   unclaimed 3 / null 21），基线工具多了一个回归口 `pnpm baseline:verdict --sample-pack
   docs/sample-pack`——口径放宽过头（标注 null/unclaimed 被推成 supported）即红。
   「零自述 ⇒ unclaimed」「部分对上 ⇒ partial」的边界仍以它为准再校。
5. ~~**黑板那三条的判词要不要重标（第八阶段新增）**~~ **第九阶段已裁决并实施**：#16 / #18 / #24
   的人判判词原为 `unverified`，备注写「自述退 0 但收据里查不到」——那是**旧口径下**的事实
   （那时没有工具调用收据这一维）。工具算出来的 derived 判词是 `verified`（真的调过且跑通，
   父方核得上），人判真值仍是 `unclaimed`（真值口径只认路径与命令，工具收据不进真值——
   回归契约不许改成 supported）。**Owner 裁决：人判判词重标为 `verified`**（日志里确有工具
   事件，人判表应跟事实走），**真值口径不收工具调用、维持回归契约** ⇒ 真值列一格未动。
   标注表随事实演进重标（**不是「改判据去迎合结果」**），见
   `docs/sample-pack/annotation-table.md` 的「重标说明」。
