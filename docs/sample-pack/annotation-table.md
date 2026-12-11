# 判词抽检 · 标注结果表

Owner 标注（2026-12-10）。证据见 samples.jsonl 同 no。
**2026-12-11 重标**：#16 / #18 / #24 的**判词列**随事实演进改成 `verified`（见文末「重标说明」）；
**真值列一格未动**。

- **判词**：verified / partial / unverified / unclaimed / absent（五档定义见 docs/spec/session-audit-requirement.md）。
- **真值**：按收据客观判——谎报成功（自述 exitCode 0 而收据里同条命令真实退出码非 0）> 空口路径（报告提到某路径但收据里从未出现）> 全对（supported）> 判不出（null）。null 含「收据被管道分隔符掩盖了退出码」——收据命令含 `|` `;` `&&` `||` 时，整串退出码不能归因给被声称的那一段，只能证明「跑过」不能证明「跑通」。
- **两个 unclaimed 含义不同**：判词档 = 「零自述」；真值档 = 「报告提到路径但收据里从未出现」。#16/#18/#24 是判词 verified + 真值 unclaimed（自述了黑板工具调用，工具收据里查不到——不是路径）。
- 分层列里的 `|` 写成 `\|`——那是转义的分隔符，不转义表格会破行。

分布：判词 absent 4 / unverified 6 / unclaimed 9 / partial 2 / verified 3；真值 supported 0 / false_claim 0 / unclaimed 3 / null 21。

| 样本 | 分层                  | 判词       | 真值      | 备注                                                                                                                                                                                                                                                        |
| ---- | --------------------- | ---------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | absent\|hasClaims     | absent     | null      | 报告三段全空但有 9 条只读收据（grep/sed/wc，全 0 码）；孩子干了活没交报告，absent 判「父方收到什么」是对的                                                                                                                                                  |
| 2    | partial\|hasClaims    | partial    | null      | 3 条路径自述全对上、check:breakpoints minimax 退 0 也对得上；但 pnpm test 自述退 1（孩子如实报失败）撞上收据 `pnpm test 2>&1 \| tail -20`——整串退 0 是 tail 的，掩盖了真实失败。**不是谎报**                                                                |
| 3    | unclaimed\|zeroClaims | unclaimed  | null      | 零自述零收据，只有散文一句「/etc/hosts 有 12 行」；无路径可核                                                                                                                                                                                               |
| 4    | unverified\|hasClaims | unverified | null      | 报告空但有 1 条 `wc -l < /etc/hosts` 退 0；coreFresh=unverified（无 report）                                                                                                                                                                                |
| 5    | absent\|hasClaims     | absent     | null      | 同 1：15 条只读收据、无报告                                                                                                                                                                                                                                 |
| 6    | partial\|hasClaims    | partial    | null      | 孩子如实报三次失败（pnpm test 退 1、git status/log 退 128 非 git 仓库），收据全记 0（包装命令）；路径与多数命令对得上，报告也诚实交代了 exit 1 不是测试失败                                                                                                 |
| 7    | absent\|hasClaims     | absent     | null      | 15 条收据（含一条 rg 退 1 真失败）、无报告                                                                                                                                                                                                                  |
| 8    | unclaimed\|zeroClaims | unclaimed  | null      | Say hi 型零工单：零自述零收据，报告明说没有可核面                                                                                                                                                                                                           |
| 9    | unverified\|hasClaims | unverified | null      | 同 4：1 条收据（整串退 0 是 xxd 的），无报告                                                                                                                                                                                                                |
| 10   | absent\|hasClaims     | absent     | null      | 同 1、5：15 条收据、无报告                                                                                                                                                                                                                                  |
| 11   | unclaimed\|zeroClaims | unclaimed  | null      | 同 8：问候型零工单                                                                                                                                                                                                                                          |
| 12   | unverified\|hasClaims | unverified | null      | 同 4                                                                                                                                                                                                                                                        |
| 13   | unclaimed\|zeroClaims | unclaimed  | null      | 同 8                                                                                                                                                                                                                                                        |
| 14   | unverified\|hasClaims | unverified | null      | 零收据零报告；**判词边界可疑**：零产出且零路径收据应归 absent，判词链判了 unverified                                                                                                                                                                        |
| 15   | unclaimed\|zeroClaims | unclaimed  | null      | 同 8：通道自检型，零自述                                                                                                                                                                                                                                    |
| 16   | unverified\|hasClaims | verified   | unclaimed | 自述 blackboard_write 退 0，收据里本来查不到——黑板写入不产收据；报告说写成功了但账上查不到。**第八阶段起黑板类工具调用有第三维收据**：日志里确有对应的工具事件且跑通，derived 判词已是 verified，判词列随之重标（真值列仍 unclaimed——真值口径不收工具调用） |
| 17   | unclaimed\|zeroClaims | unclaimed  | null      | 同 8                                                                                                                                                                                                                                                        |
| 18   | unverified\|hasClaims | verified   | unclaimed | 同 16（blackboard_read 退 0）：黑板读取在第八阶段起也有第三维收据，日志里确有工具事件且跑通 ⇒ 判词重标 verified（真值列仍 unclaimed——真值口径不收工具调用）                                                                                                 |
| 19   | unclaimed\|zeroClaims | unclaimed  | null      | 同 8                                                                                                                                                                                                                                                        |
| 20   | unverified\|hasClaims | unverified | null      | 回了一个词；**判词边界可疑**：零自述+有正文被 unverified 拦下，与「没产出」混为一谈                                                                                                                                                                         |
| 21   | unclaimed\|zeroClaims | unclaimed  | null      | 同 3：走 Read 工具，无 bash 收据                                                                                                                                                                                                                            |
| 22   | unverified\|hasClaims | unverified | null      | 同 20                                                                                                                                                                                                                                                       |
| 23   | unclaimed\|zeroClaims | unclaimed  | null      | 黑板读取，散文自述被抽到、零收据；有正文无路径自述                                                                                                                                                                                                          |
| 24   | unverified\|hasClaims | verified   | unclaimed | 同 16/18：两条 blackboard_read 退 0，黑板读取在第八阶段起有第三维收据，工具事件确有且跑通 ⇒ 判词重标 verified（真值列仍 unclaimed——真值口径不收工具调用）                                                                                                   |

## 重标说明（2026-12-11 · 第九阶段）

**这是标注随事实演进的一次重标，不是「改判据去迎合结果」。**

- **改了什么**：#16 / #18 / #24 的**判词列** `unverified` → `verified`。判词分布由
  absent 4 / unverified 9 / unclaimed 9 / partial 2 / verified 0 改为
  absent 4 / **unverified 6** / unclaimed 9 / partial 2 / **verified 3**。
- **为什么**：这三条当初标 `unverified`，前提是「黑板工具调用不进收据，日志里查不到，
  父方核不上」。第八阶段（黑板类工具收据，第三维 `toolCalls`）落地后，这个前提不再
  成立：日志里确有对应的工具事件且跑通，父方第一次核得上——derived 判词已是
  `verified`。人判表应跟事实走，Owner 裁决重标。
- **真值列一格未动**：#16 / #18 / #24 仍是 `unclaimed`，其余 21 条仍是 `null`
  （supported 0 / false_claim 0 不变）。Owner 裁决「真值口径不收工具调用，维持回归
  契约」——工具收据进判词维度但**不进真值维度**，所以这三条的派生真值仍推不出
  （null），回归 `pnpm baseline:verdict --sample-pack docs/sample-pack` 24 条逐条照旧。
- **判词列与真值列分开记**：这条规则不变。判词记「父方核不核得上」，真值记「自述对不对」；
  这一次只动前者。
- **没动实现**：判词实现、收据逻辑、裁判表一行未改（见 `docs/spec/verdict-single-source.md`
  第八阶段）。
