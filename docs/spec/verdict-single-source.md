# 判词单一源：统一语义、六条规则落地与实测对照

第二阶段产物（2026-12-10）。判词合并前基线见 `docs/plan/verdict-baseline.md`（第一阶段数字）；
本文档是合并后的**唯一口径**。两处冲突时以本文档为准，改动理由在各规则小节写明。

## 一句话

判词只有**一个实现**：`src/audit/verdict.ts`（判定链 + 匹配 + 收据收集 + 空转判据），
core 侧 `src/audit/verdict-core.ts` 只是把 `TaskRecord` 映射成这条链要的输入。
`dispatch_list`（在线）与 `session-audit`（离线）对同一份证据给出同一个答案；
两个面的差异只可能来自**输入适配器**（收据窗口、自述来源），不再来自判词逻辑。

## 判词输入契约

判定链只消费一份事实（`VerdictFacts`），不认识证据形状——这是「同证据同答案」的结构保证：

| 事实                                      | 含义                     | core 适配器                  | audit 适配器                |
| ----------------------------------------- | ------------------------ | ---------------------------- | --------------------------- |
| `hasReport`                               | 父方收到报告             | report 对象存在              | 正文非空                    |
| `textChars` / `hasBody`                   | 正文长度 / 有正文        | delivery.textChars / 恒真    | 正文长度 / 非空             |
| `hasPathReceipts` / `hasReceipts`         | 路径收据 / 收据本体      | delivery                     | 收集结果（恒真）            |
| `pathsTruncated`                          | 路径维丢过证据           | delivery 旗标                | 本地∪上游取或               |
| `stale`                                   | 报告早于最后转向         | record.reportStale           | 事件序列重放                |
| `deliveryUnverified` / `verifyUnverified` | 那一维**整维零命中**     | 重算                         | 重算（同一原语）            |
| `assessmentVacuous`                       | 自评空转（实体核对）     | 重算                         | 恒假（无结构化 assessment） |
| `deliveryPartial` / `verifyPartial`       | 那一维部分命中           | 重算                         | 重算                        |
| `receiptGap`                              | 截断且那一维有自述对不上 | 重算                         | 重算                        |
| `total` / `hits`                          | 自述数 / 兑现数          | 重算                         | 重算                        |
| `vagueBoundIssue` / `vagueUnbound`        | 完成词绑定问题           | 恒无（结构化自述不带完成词） | 散文抽取                    |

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

### 规则 4（重定向路径收据下沉 core）❌ 不合入，留作待解（实测否决）

任务原案：把 audit 的 shell 重定向目标（`> file` / `tee`）下沉进 core，两个面共用。
**实测合入后**：真值子集 coreFresh 94→91（−3）、audit 120→125 的反方向（−5）——
固定裁判表（只认写类工具路径）不认重定向证据，合入即掉准确率，硬验收线不许。

裁决：保持**不对称**——离线 collectReceipts 照 spec（session-audit-requirement 规则 2b）
收重定向收据（codex 等无写类工具的格式靠它）；在线 parseChildStream 不收（pi 有
edit/write 白名单，与真值裁判同口径）。这是两个**收据适配器**的差异，判词链仍唯一。
→ **待 Owner 裁决**：要么改真值定义（重定向算写盘证据——事实上文件真被写了，
3 条 unclaimed「假绿」是裁判表的盲点），要么 pi 在线链也收重定向（同样 −3 的代价）。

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

## 残余不一致的显式清单（不是判词分歧）

合并后两链一致率 49.2%，残余全部是**输入适配器**差异，按显式规则处理：

1. **重定向收据**（规则 4 待解）：audit 收、core 不收，3+ 条判词不同。
2. **空转判据的输入不对称**：core 有结构化 assessment（判空转）；session-audit CLI
   只有日志正文（不判）。基线的 claims 腿显式传结构化自述，亦复如此。
3. **收据窗口**：在线引擎截断在 MAX_PATHS/MAX_COMMANDS=20；离线 CLI 默认不截断
   （spec：收据默认不截断，`--max N` 显式上限）。窗口不同时收据不是同一份。
4. **旧快照退出码合成**：无逐条结局的旧快照按旧口径回退（失败⇒1、跑通⇒0）；
   事件流的收据不合成（normalizePi 明言不编造退出码）。旧记录两面的命令证据精度不同。

## 待 Owner 裁决

1. **规则 2 的放宽**：实体悬空 + 词表命中 ⇒ 不空转（字面是「悬空即空转」）。救回 2 条
   supported，代价是「全正面 + 列没碰过的文件」若带否定式信号词（「无风险」含「风险」）
   会漏判——词表的子串盲区仍在。
2. **规则 4 的方向**：重定向算不算写盘证据。算（改真值定义）：3 条 unclaimed 变 supported，
   core 在线链要不要跟着收？不算：维持现状的不对称。
3. **49.2% 一致率的胃口**：要不要把空转判据也喂给离线 pi 面（pi 日志里有结构化报告，
   只是 CLI 没抽）——那需要 session-audit CLI 解析 child_report，是另一个功能点。
4. **抽检包**（`docs/sample-pack/`）：24 条 null 样本等标注。标注结果回来后，
   「零自述 ⇒ unclaimed」「部分对上 ⇒ partial」的边界应以它为准再校。
