---
description: 派一个子代理去做一件事（pi-dispatch），跑完按真实收据核对交付
argument-hint: "<要交给子代理的任务>"
---

用 pi-dispatch 把下面这件事派给一个子代理去做：

${@:-（这里粘贴你的任务；没写任务就先问我一句要派什么）}

照这个顺序来：

1. 调一次 `dispatch_task`，记下返回里的任务编号 `taskId`。`taskDescription` 写清目标、边界和完成后要交回什么。
2. 有能实跑的验证命令就传 `doneWhen`（每条 `{ criterion, verify }`）；要它解释取舍就传 `why`；
   注意 `verify` 是父方在子代理结束后单独用 shell 跑的（不在只读隔离里）：只读调查不要
   自动替它推断可执行检查；除非用户明确授权父方跑这些命令，否则只传文字 `criterion`，不传 `verify`。
   只读调查传 `readOnly: "strict"`；要改文件且可能和别的任务并行时传 `isolation: "worktree"`。
   互不依赖的几件事可以一次多派几条并行跑；有先后的用 `dependsOn`。
3. 看 `dispatch_task` 的返回，分三种情况：
   - `status` 是 `rejected`，或没有 `taskId`：不要等通知，立刻把拒绝原因告诉用户，结束。
   - 返回里直接带着任务结果（一次性宿主同步跑完）：按第 4 步的口径直接汇报（包括返回里的 `acceptance` 验收结果），不用等通知。
   - 已受理（在跑或排队）：结束本回合，等终态通知；不要轮询 `dispatch_list`。
4. 收到终态通知后，调一次 `dispatch_list`（只查这一次，不要轮询），按记下的 `taskId` 找到那条记录。
   先给用户答案本身：通知或记录里直接带着子代理的结果正文就照实转述；只给了 `outputPath`，
   或者用户在等一个问题的答案时，再调一次 `dispatch_read({ taskId })` 读产出正文，把答案说在前面。
   然后单独汇报父方的核对：任务编号、`status`、`deliverable` 判词，以及记录里点名的「对不上」项。
   `dispatch_list` 给的是元数据和 `outputPath`，不包含答案正文，别拿它当子代理的回答。
   `deliverable` 是父方拿真实收据（写入路径、命令退出码）核出来的，照实转述；
   不要用子代理自己的总结去覆盖或改写判词，也不要凭通知里的 `status` 猜判词——通知可能只带状态。
   父方验收单独报：记录或通知里带 `acceptance` 时，把 `acceptance.passed`、返工轮数 `rounds` 和未通过的检查项
   （`criterion`、`command`、退出码或超时/错误、输出尾部）说清楚；即使子代理成功退出、`status` 是 `succeeded`，
   验收未通过也要直说，不能省略。记录里没有 `acceptance` 就不编，直说这次没跑父方验收。
   判词是 `unverified` / `partial` 时，把记录里的 `deliveryPartial`、`verifyPartial`、
   `deliveryUnverified`、`verifyUnverified` 和备注说清楚；记录里没点名缺了哪些收据，就直说没点名，不要编。
