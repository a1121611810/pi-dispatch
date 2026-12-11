# 判词抽检包（第二阶段规则 6 · 第四阶段已标注）

真值 `null` 的记录（客观推不出，没有裁判）里分层抽出的 24 条样本。这是判词链
「拿零自述/部分对上怎么办」的实据来源——不猜标注，交 Owner 人判。
**Owner 已标注完成（2026-12-10）**，标注结果落在 `annotation-table.md`。
**2026-12-11 重标**：黑板那 3 条（#16 / #18 / #24）的**判词列**随第八阶段工具收据
落地改成 `verified`（真值列一格未动）——口径与理由见 `annotation-table.md` 的「重标说明」。

## 内容

- `samples.jsonl`：每条一行。字段：
  - `no` 样本号（对应判定表）；`stratum` 分层（鲜算判词 × 自述有无）；
  - `current`：两个面（dispatch_list 鲜算 / session-audit）现在的判词——**标注的参照，不是答案**（抽这条往往正是因为它们不一致）；
  - `claims`：结构化自述（child_report 的 files_touched / verified）；
  - `receipts`：收据（写类工具路径 + 逐条命令退出码，与真值派生同口径）；
  - `report`：报告三段（summary / why / assessment）。
- `annotation-table.md`：标注结果表（判词 + 真值 + 备注）。分层列里的 `|` 写成
  `\|`——那是转义的分隔符，不转义表格会破。

## 标注口径（与真值裁判同款）

优先级 **谎报 > 空口 > 全对 > 判不出**：

| 真值          | 判据                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------ |
| `false_claim` | 自述某命令成功（exitCode 0），收据**证明某一段真的挂了**（段级归因）                             |
| `unclaimed`   | 报告提到某路径，收据里从未出现                                                                   |
| `supported`   | 每条自述都对上（成功自述对 0 码且段 known、失败自述对非零码且段 failed、无码自述任一条命中即可） |
| `null`        | 客观推不出（没日志 / 零自述 / 段级归因推不出）——拿不准就 null，不硬标                            |

标注结果：supported 0 / false_claim 0 / unclaimed 3 / null 21；判词 absent 4 /
unverified 6 / unclaimed 9 / partial 2 / verified 3（黑板那 3 条 2026-12-11 重标为
verified，其余 21 条与现行五档判词无一条判错）。
那 3 条 unclaimed 是黑板类：自述 `blackboard_write` / `blackboard_read` 退 0，
但收据里查不到——真值口径不收工具调用，所以真值列仍是 unclaimed（派生真值仍推不出）。

## 回归（第四阶段）

新口径（段级归因）下这 24 条必须**仍然推不出**——尤其那 3 条黑板类不许被推成
supported（一被推成 supported，就说明口径放宽过头了）：

```bash
pnpm baseline:verdict --sample-pack docs/sample-pack
```

回归红即口径被放宽，不许改测试了事。

## 复现 / 扩充

```bash
node scripts/sample-pack.ts --root ~/.pi/dispatch --out docs/sample-pack --size 24
```

真实语料留在本机不入库；本目录是脱敏产物（过 `pnpm check:privacy`）。
