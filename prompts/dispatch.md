---
description: 派一个子代理去做一件事（pi-dispatch），跑完按真实收据核对交付
argument-hint: "<要交给子代理的任务>"
---

用 pi-dispatch 把下面这件事派给一个子代理去做：

${@:-（这里粘贴你的任务；没写任务就先问我一句要派什么）}

照这个顺序来：

1. 调一次 `dispatch_task`。`taskDescription` 写清目标、边界和完成后要交回什么。
2. 有能实跑的验证命令就传 `doneWhen`（每条 `{ criterion, verify }`）；要它解释取舍就传 `why`；
   只读调查传 `readOnly: "strict"`；要改文件且可能和别的任务并行时传 `isolation: "worktree"`。
   互不依赖的几件事可以一次多派几条并行跑；有先后的用 `dependsOn`。
3. 派完就结束本回合，等终态通知；不要轮询 `dispatch_list`。
4. 收到终态通知后向用户汇报：任务编号、`status`、`deliverable` 判词，以及通知里点名的「对不上」项。
   `deliverable` 是父方拿真实收据（写入路径、命令退出码）核出来的，照实转述；
   不要用子代理自己的总结去覆盖或改写判词。判词是 `unverified` / `partial` 时把缺了哪些收据说清楚。
