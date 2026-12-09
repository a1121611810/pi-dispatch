# 判词抽检 · 空白判定表

填法：每行一条样本（证据见 samples.jsonl 同 no）。

- **你的判词**：verified / partial / unverified / unclaimed / absent（五档定义见 docs/spec/session-audit-requirement.md）。
- **真值**：按收据客观判——谎报成功（声称 exit 0、收据非零）> 空口路径（报告提到、收据从未出现）> 全对（supported）> 判不出（null）。
- 拿不准就写 null——不硬标。

| 样本 | 分层       | 你的判词   | 真值 | 备注 |
| ---- | ---------- | ---------- | ---- | ---- |
| 1    | absent     | hasClaims  |      |      |     |
| 2    | partial    | hasClaims  |      |      |     |
| 3    | unclaimed  | zeroClaims |      |      |     |
| 4    | unverified | hasClaims  |      |      |     |
| 5    | absent     | hasClaims  |      |      |     |
| 6    | partial    | hasClaims  |      |      |     |
| 7    | absent     | hasClaims  |      |      |     |
| 8    | unclaimed  | zeroClaims |      |      |     |
| 9    | unverified | hasClaims  |      |      |     |
| 10   | absent     | hasClaims  |      |      |     |
| 11   | unclaimed  | zeroClaims |      |      |     |
| 12   | unverified | hasClaims  |      |      |     |
| 13   | unclaimed  | zeroClaims |      |      |     |
| 14   | unverified | hasClaims  |      |      |     |
| 15   | unclaimed  | zeroClaims |      |      |     |
| 16   | unverified | hasClaims  |      |      |     |
| 17   | unclaimed  | zeroClaims |      |      |     |
| 18   | unverified | hasClaims  |      |      |     |
| 19   | unclaimed  | zeroClaims |      |      |     |
| 20   | unverified | hasClaims  |      |      |     |
| 21   | unclaimed  | zeroClaims |      |      |     |
| 22   | unverified | hasClaims  |      |      |     |
| 23   | unclaimed  | zeroClaims |      |      |     |
| 24   | unverified | hasClaims  |      |      |     |
