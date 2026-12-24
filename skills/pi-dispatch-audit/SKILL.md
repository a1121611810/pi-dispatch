---
name: pi-dispatch-audit
description: 查会话日志的自述有没有被工具记录支撑（手动审计 Claude Code、Codex、pi、Kimi 等会话）
disable-model-invocation: true
---

# 查会话日志（pi-dispatch audit）

用户参数会跟在 `/skill:pi-dispatch-audit` 后面。把它们翻成 CLI 参数，再用命令行跑离线审计，不交给模型凭感觉判。

## 1. 把用户的话映射成 CLI 参数

- 提到日志格式时翻成 `--format <名>`：`codex`、`claude`、`kimi`、`minimax`、`omp`、`opencode` 直接对应。
- 用户说「pi 会话」时用 `--format pi-session`；`pi` 只用于用户明确给出子代理事件流文件的场景（pi 事件流无文件时不能自动发现）。
- 用户给了明确日志文件或目录路径：把该路径放在第一个位置参数（`pi-dispatch audit <路径> ...`）。
- 用户说「严格」：加 `--strict`。
- 用户没说格式：**不加 `--format`**，让 CLI 走默认的 `auto` 自动识别与自动发现。

## 2. 固定走 CLI（统一 `--plain`）

按下面顺序选一条命令跑：

1. 本地能找到 `pi-dispatch`（`command -v pi-dispatch` 命中，或当前目录存在 `node_modules/.bin/pi-dispatch`）：
   - 用 PATH 上的 `pi-dispatch` 或 `node_modules/.bin/pi-dispatch` 执行：`<本地命令> audit <参数...> --plain`。
2. 本地找不到：执行 `npx -y @goodali/pi-dispatch audit <参数...> --plain`。

- 不管环境里有没有装 pi 扩展、`session_audit` 工具或 `audit_session` MCP 工具，都固定走上面的 CLI 命令，不改道。
- 统一加 `--plain`（人看纯文本判词）。不要主动加 `--json`，除非用户明确要了 JSON。
- 不传位置参数时 CLI 会按 cwd 自动找最近会话；运行前确认当前 shell 工作目录是用户想审的项目目录（可用子 shell `(cd <目录> && ...)` 切过去跑）。

## 3. 按 shell 真实退出码解释判词

先看 `$?`（上一条 CLI 的退出码），不要只看文字猜：

- **退出码 0**：`verified`（自述被收据支撑），或者没有动过手的只读 `unclaimed`（默认不罚）。照实说清是哪一种。
- **退出码 1**：`partial` / `unverified` / `absent`，或零自述但动过手。把「对不上(路径)」「对不上(命令)」和未核对的备注直接列给用户，不要改口说「基本没问题」。
- **退出码 2**：找不到候选、读不了文件或一条事件都没认出来。把 stderr 里的原因和提示原样贴给用户，建议显式给 `<文件路径>` 或加 `--format`。退出码 2 既不是通过，也不能被解读成模型撒谎。

## 4. 汇报格式

汇报控制在几行内，至少包含：

- **判词**：`deliverable`（verified / unclaimed / partial / unverified / absent）与退出码。
- **对不上**：对不上的路径与命令（有就全列关键的，没有就写「无」）。
- **备注**：CLI 输出里 `备注 ...` 各行（坏行、截断、未核对退出码等）挑重点带上。
- **来源**：必须单独带一行 `来源 <路径>`，让用户知道审的是哪份日志。CLI 输出里有 `备注 来源 ...` 就沿用那条；显式传了 `--format` 和文件时 CLI 不附这行备注，也要自己写 `来源 <实际审的文件路径>`。
