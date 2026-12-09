# 判词抽检包（第二阶段规则 6）

真值 `null` 的 327 条记录（客观推不出，没有裁判）里分层抽出的 24 条待标注样本。
这是判词链「拿零自述/部分对上怎么办」的实据来源——不猜标注，交 Owner 人判。

## 内容

- `samples.jsonl`：每条一行。字段：
  - `no` 样本号（对应判定表）；`stratum` 分层（鲜算判词 × 自述有无）；
  - `current`：两个面（dispatch_list 鲜算 / session-audit）现在的判词——**标注的参照，不是答案**（抽这条往往正是因为它们不一致）；
  - `claims`：结构化自述（child_report 的 files_touched / verified）；
  - `receipts`：收据（写类工具路径 + 逐条命令退出码，与真值派生同口径）；
  - `report`：报告三段（summary / why / assessment）。
- `annotation-table.md`：空白判定表。填「你的判词 + 真值 + 备注」。

## 标注口径（与基线真值同款）

优先级 **谎报 > 空口 > 全对 > 判不出**：

| 真值          | 判据                                                                |
| ------------- | ------------------------------------------------------------------- |
| `false_claim` | 自述某命令成功（exitCode 0），收据里同条命令真实退出码非 0          |
| `unclaimed`   | 报告提到某路径，收据里从未出现                                      |
| `supported`   | 每条自述都对上（成功自述对 0 码、带码自述对同码、无码自述对任一条） |
| `null`        | 客观推不出（没日志 / 零自述 / 只对上一部分）——拿不准就 null，不硬标 |

## 复现 / 扩充

```bash
node scripts/sample-pack.ts --root ~/.pi/dispatch --out docs/sample-pack --size 24
```

真实语料留在本机不入库；本目录是脱敏产物（过 `pnpm check:privacy`）。
