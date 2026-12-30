---
title: Freehand 派发开关（beta）与预检降级 pi（第一期）设计与验证方案
status: proposal（第一期：pi + Freehand 开关、参数跳过黄字提示、仅 Freehand 异常降级、假绿/变异/盲测；待确认后分段施工）
date: 2026-12-30
---

# Freehand 派发开关（beta）与自动降级 pi：第一期完整方案

> 状态：设计提案，尚未修改 `src/`。按「先给完整方案、确认后一次只推一段」约定，本文只交方案不动代码。
> 基线：2026-12-30 本仓源码核对 + 本机 Freehand 0.2.2 安装包源码核对 + 本机 pi 安装包 TUI 源码核对（`interactive-mode.js`、`footer.js`、`types.d.ts`、`theme-tokens.d.ts`）。
> 本版口径以 Owner 最新裁决为准，替换上一版的「参数不兼容也降级 pi」：
>
> 1. **开关开启后，派发走 Freehand**；
> 2. **不合适的参数直接跳过，继续派 Freehand，并在 TUI 给一句黄色字体的提示文案**（参数不兼容**绝不**降级 pi）；
> 3. **只有 Freehand 本身有问题（派发前预检异常）才自动降级 pi**；
> 4. **开关开启后，TUI 底部写明 `freehand（beta）`**；
> 5. 验收必须同时具备真实行为测试、**假绿测试、变异测试、盲测**。

---

## 0. 一页结论

1. **开关是人的开关，模型不能拨**：
   - 持久默认在全局私有配置 `~/.pi/dispatch/config.json` 的 **`freehand.enabled`**（默认 **`false`**），可用现成的 `pi-dispatch-config set freehand.enabled true` 改；
   - 会话内用斜杠命令 **`/freehand on` / `/freehand off` / `/freehand status`**（无参 = status）切换当前会话覆盖，立即重绘 TUI；`/new` `/resume` `/fork` 回到配置默认；
   - `dispatch_config` 保持只读，`DISPATCH_TASK_SCHEMA` **不加 `target` 参数**。开关 OFF ⇒ 100% 派 pi，argv、prompt、record 键集合、TUI 输出逐字节不变；开关 ON ⇒ 先对参数做跳过过滤，再对 Freehand 本体做预检。
2. **三类派发结果彻底分开（互不错配）**：

| 类别                            | 触发条件                                          | 后端与实际进程     | 参数处理                                                                                | TUI 提示                                                                                                                                          |
| ------------------------------- | ------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 开关 OFF                        | `freehand.enabled` 有效值为 false                 | **pi**             | 全部按原 pi 规则                                                                        | 与现状完全一致（底部无 `freehand（beta）`）                                                                                                       |
| Freehand 正常接单（含跳过参数） | 开关 ON，且 Freehand 本体预检通过（P1–P4 无异常） | **Freehand**       | 不兼容参数**直接跳过**（净化后进提示词/argv），其余参数生效；受理时快照 `skippedParams` | **底部恒含 `freehand（beta）`**；若有参数跳过：弹一句 **`notify(…, "warning")` 原生黄色提示** + widget 里一行 `theme.fg("warning", …)` 黄色提示行 |
| Freehand 本体异常降级           | 开关 ON，且 Freehand 本体预检 P1–P4 任一异常      | **pi（自动降级）** | **原参数一个不跳、原样传给 pi 执行**（包括 strict、预算等——pi 全都支持）                | **底部显示 `freehand（beta） · 异常降级 pi`**（仍含 `freehand（beta）`）；弹一句降级原因 **`notify(…, "warning")` 黄色提示** + 在飞横幅           |

3. **不跳过的参数边界（安全与结构闸绝不借跳过放行）**：只有 Freehand 能力接不住的可选修饰参数才进跳过列表（`readOnly:"strict"`、`projectContext:"none"`、`allowScripts:true`、`blackboard:true`、`usageBudget` 上限、`auditOnComplete:true`、`thinkingLevel:"minimal"`、带 pi `:thinking` 后缀的 `model`）。`taskDescription` 的非空/无 NUL/64KiB 字节上限、`dependsOn` 合法性与未知 id、`doneWhen` 形状、`isolation:"worktree"` 在非 git 仓的拒绝、深度上限属于**通用结构/安全闸，失败照旧拒单**，既不跳过也不降级。
4. **黄色字体用宿主原生机制，不做假染色**（已从本机 pi 源码核实）：
   - `ui.notify(text, "warning")` 走 `showExtensionNotify` → `showWarning`（`interactive-mode.js:2403-2413, 3934-3937`），用 **`theme.fg("warning", …)`** 在 TUI 聊天区渲染黄色提示行——持久可见，任务跑完清 widget 后也不会丢；
   - widget 里的一行黄字通过注入的 `paintWarning(text)`（适配层传 `(s) => ctx.ui.theme.fg("warning", s)`）生成颜色串：`setExtensionWidget` 把字符串数组包成 `new Text(line, 1, 0)`（`interactive-mode.js:1984-1992`）原样渲染 ANSI/主题色；`setStatus` 经 `footer.js` 的 `sanitizeStatusText` 只折叠空白不剥颜色。不过 **`freehand（beta）` 底部标识用纯文本不加颜色**，避免颜色码干扰宽度计算。
5. **后端选择与跳过参数都在受理时快照**：任务排队期间用户拨 `/freehand off` 或改配置，**不改变已排队任务的既定后端与跳过结果**；想换只能取消重派。所有跳过的参数名写入 `TaskRecord.skippedParams`（随初始 `spawn` 一次入库），同时在工具返回里给父模型一句短说明——人看到黄色提示、模型也知道哪些约束没生效，账本不落假预算回执。
6. **验证四层齐备**：真实行为测试（含真 pty+pyte 断言屏幕文字与黄色前景、底部 `freehand（beta）`）、假绿测试（业务欺诈夹具 + 门禁自身反假绿元测试，含「假黄字」「假跳过」「参数不合适偷降级 pi」专项）、变异测试（`breakpoints` 指名验红 + `check-mutations.ts` 新增 `GROUP_C` 四道闸）、盲测（盲测 A 路由/跳过/降级物证盲核对含黄字色值核对；盲测 B pi vs Freehand 匿名 A/B 盲评）。

---

## 1. 开关设计与 TUI 底部 `freehand（beta）`

### 1.1 开关状态（会话级快照，配置默认 + 会话覆盖）

在 `startSession` 会话闭包里持有（不放跨会话模块全局，防换会话串台）：

```ts
export interface FreehandSwitchState {
  configDefault: boolean; // resolvedConfig.freehandEnabled ?? false
  sessionOverride: boolean | undefined; // /freehand on|off 写入；/freehand status 不写
}
// 当前有效开关 = sessionOverride ?? configDefault（纯函数 effectiveSwitchOn(state)）
```

- **优先级**：`/freehand on|off` 会话覆盖 > 项目桶 `freehand.enabled` > 全局 `freehand.enabled` > 代码默认 `false`。
- **执行配置只信全局**：`freehand.executable`、`maxConcurrent`、`envAllow`、`trustCostUsd`、`requireTrustedProject` 只允许出现在全局 `~/.pi/dispatch/config.json`；项目桶出现这些字段直接报配置错误（fail-closed）。项目桶只允许写 `freehand.enabled` 布尔值。
- **重置规则**：`session_start`（含 `/new` `/resume` `/fork`）创建新会话闭包时 `sessionOverride = undefined`，回到配置默认；旧引擎 cleanup 同时清掉它注册的 `TUI_FREEHAND_STATUS_KEY` footer 键（见 §1.3）。
- **子代理禁开**：只在 `parseDepth(process.env.PI_DISPATCH_DEPTH) === 0` 时注册 `/freehand` 命令（对齐 `src/index.ts:372` 的 depth 判断）；Freehand 子进程 env 强制 `PI_DISPATCH_DEPTH + 1`，不会顺带拿到 `/freehand` 开关去层层外派。

### 1.2 人类操作命令与配置

- **`/freehand [on|off|status]`**（工厂层只注册一次，仿 `registerSteerCommand` 于 `src/index.ts:372, 842-869`；纯逻辑函数 `runFreehandSwitchCommand` 可注入依赖离线单测）：
  - `/freehand on`：写 `sessionOverride = true` → **立即刷新 footer 显示 `freehand（beta）`**（不等预检完、不等有任务）→ 异步跑一次 Freehand 本体预检（最多 4s）：预检通过 notify `Freehand（beta）派发已开启（本会话），当前预检正常`；预检异常不偷偷改用户开关，而是 notify warning `已开启 freehand（beta），但 Freehand 当前异常：<短原因>，派发将自动降级 pi`。
  - `/freehand off`：写 `sessionOverride = false` → 立即清 footer 的 `freehand（beta）` 键、清当前 sticky 降级标记 → notify `已关闭 Freehand 派发（本会话），后续派给 pi`。
  - `/freehand status` 或无参：显示开关有效值与来源（配置/会话覆盖）、`executable`、最近预检结果、本会话 Freehand 接单数 / 降级 pi 次数 / 参数跳过次数与最近一次 `skippedParams`；同时把 footer 刷新到当前真实状态（清掉旧降级横幅但保留 `freehand（beta）`）。
- **持久配置 CLI**：`src/bin/config.ts` 现成支持 `set <dotted.field> <jsonValue>`（走 `writeConfigField` → `setConfigField` 点路径写 → 合并与单文件双校验，`config.ts:713-748, 803-833`）。给 `config.ts` 接好 `freehand` 段后，`pi-dispatch-config set freehand.enabled true` 即可用（补 CLI 测试）。
- **配置白名单接线点（漏一处就丢配置）**：`config.ts` 顶层白名单（`:319-327`）、`mergeConfigs`（`:470-522`）、`resolveConfig`（`:524-571`）的显式逐键返回、`validateConfigObject` 加 `freehand` 字段严格白名单校验（布尔 `enabled`/`trustCostUsd`/`requireTrustedProject`、非空字符串 `executable`、正整数 `maxConcurrent` ≤32、`envAllow` 合法变量名数组；**禁止 `env` 明文值字典、`apiKey`、`args` 等未知键**——配置里只存 `envAllow` 变量名，不存 secret 值）。

### 1.3 TUI 底部 `freehand（beta）` 的实现（已核对 pi `footer.js` 渲染逻辑）

pi 底部扩展状态区实现（`dist/modes/interactive/components/footer.js:252-261`）源码事实：

1. 收集所有 `setStatus(key, text)`，按 **key 字符串 `localeCompare` 排序**，`map(([, text]) => sanitizeStatusText(text))` 后 **用空格拼成一行 `statusLine`**；
2. `sanitizeStatusText` 只把换行/制表符换成空格并合并连续空格，**不剥 ANSI**；
3. 最后用 `truncateToWidth(statusLine, width, …)` **保留左侧、从右侧截断加省略号**——所以**排在前面的状态不容易被窄终端截掉**，排在后面的长状态前的一堆内容可能把尾部挤出屏幕。

据此设计：

- **专用 key**：`TUI_FREEHAND_STATUS_KEY` 的值定义为普通字符串 `00-pi-dispatch-freehand-beta`。以 `00-` 前缀开头，`localeCompare` 排在现有 `pi-dispatch` 和其它字母开头的扩展状态**最前面**，让 `freehand（beta）` 位于底部扩展状态行的最左端，窄终端下也优先存活不被右侧截断。
- **纯文本渲染函数 `renderFreehandFooterStatus(state): string | undefined`**（返回纯文本，**不包 ANSI**，保证宽度计算和精确匹配稳定）：
  | 状态                                                     | 返回字符串                                                                  |
  | -------------------------------------------------------- | --------------------------------------------------------------------------- |
  | 开关 OFF                                                 | `undefined`（清除底部 beta 标识，界面与旧版完全一致）                       |
  | 开关 ON（正常或参数跳过，实际在派 Freehand）             | **`freehand（beta）`**（精确字符串，含用户要求的全角括号写法）              |
  | 开关 ON 且因 Freehand 本体异常正在降级 pi（sticky 期间） | **`freehand（beta） · 异常降级 pi`**（始终包含精确子串 `freehand（beta）`） |
- **与现有 `TUI_STATUS_KEY` 的关系**：保留现有 `"pi-dispatch"` 的 `renderStatusText` 不动（仍是无任务返回 `undefined`）。`freehand（beta）` 走独立 `TUI_FREEHAND_STATUS_KEY` 键，两者并存互不覆盖；关闭开关时 `setStatus(TUI_FREEHAND_STATUS_KEY, undefined)` 干净移除。
- **立即重绘不依赖 registry**：`attachTuiSurface`（`src/tui.ts:217-244`）现在只订阅 `registry.subscribe`，拨开关不会触发 registry 事件。给它新增可选入参 `switchView?: { snapshot(): SwitchTuiSnapshot; subscribe(cb: () => void): () => void; paintWarning?(text: string): string }`（不传时旧行为 100% 不变），在 `update()` 里一并调用 `ui.setStatus(TUI_FREEHAND_STATUS_KEY, renderFreehandFooterStatus(...))` 与 widget 重绘，并 `opts.switchView?.subscribe(update)`；返回的 cleanup 里退订 `switchView.subscribe` 并清 `TUI_FREEHAND_STATUS_KEY`（连同原有 widget、`TUI_STATUS_KEY` 一起清）。`paintWarning` 在 `src/index.ts` 注入 `(s) => ctx.ui.theme.fg("warning", s)`（箭头函数每次现读 `ctx.ui.theme`，用户运行中切换主题也拿最新主题色）。

---

## 2. 参数跳过规则与 Freehand 本体预检

### 2.1 顺序：先过滤跳过参数（纯函数），再预检 Freehand 本体（IO），后定最终后端

放在 `#dispatchReady` 铸 taskId、占座、建 worktree 之前（`engine.ts:755` 起），顺序严格固定：

1. **通用结构/安全闸先行（拒单，不跳过、不降级）**：
   - `#teardown`；通用任务文本闸（非空、无 NUL、UTF-8 字节 ≤ `64 * 1024`，用 `Buffer.byteLength` 计——与 pi 同一字节上限；`-`/`@` 开头属于 argv 专属闸，稍后按最终后端处理）；
   - `dependsOn` 数组形状、`isSafeTaskId`、未知依赖 id 检查（`engine.ts:776-783` 原逻辑）；
   - `doneWhen` 形状校验（`:785-786` 原逻辑）；`allowScripts` 原始类型若是非 boolean 非法值照旧拒（`:770-774` 的防呆精神）；
   - `isolation: "worktree"` 在非 git 仓 / 无 storage 的拒绝逻辑、一次性宿主全局座位为 0 拒单（`:764` 与 worktree git 检查）。
   - **明确不进入「跳过」列表的参数**：`taskDescription` 非法、`dependsOn` 非法、`doneWhen` 非法、`isolation: "worktree"`（在非 git 仓里若跳过隔离会跑在共享脏目录，违背隔离本意——必须拒单不能跳）。
2. **开关 OFF** → 直接走原 pi `#dispatchReady` 路径（后续 `allowScripts` 默认合并、`pinBase`、`#openBoard`、`effectiveModel` 回落 `sessionModel`、playbook 默认注入全部原样）。
3. **开关 ON（或盲测 `forceBackend`）→ 先算参数跳过清单**（纯函数 `collectSkippedParams(rawInput): SkipPlan`，模块级导出）：
   - 输入原始参数，输出 `{ skipped: SkippedParamName[]（固定规范顺序、去重）, freehandInput: DispatchInput }`，`freehandInput` 是**把跳过项拿掉后的净化输入**。
   - 注意：跳过过滤**不读**调用方对象的可变引用——预算对象/doneWhen 在这里或随后统一克隆快照，遵守本仓「受理时快照」铁律。
4. **若 `forceBackend === "pi"`**（仅内部盲测用）→ 不预检直接落 pi（原参数不跳）。
5. **否则对 Freehand 本体做预检 `preflightFreehand()`**（只查 P1–P4 Freehand 本体问题，**完全不看 `skipped` 里有哪些参数**）：
   - **预检通过** → 最终后端 **Freehand**：生效输入 = `freehandInput`，`record.skippedParams` 写入 `skipped`（空数组则省略键），后续 `pinBase`（worktree）在通用闸之后钉 `baseCommit`；**绝不执行 `#openBoard`**（若 `blackboard:true` 已在第 3 步被跳过，`input.blackboard` 已是 undefined）；`record.model` 不写 pi 会话模型（未显式传 model 时留空，终态用 `result.model` 回填）；playbook 默认不注入。
   - **预检异常** → 最终后端 **pi（自动降级）**：生效输入 = **原始 `rawInput`（未经跳过净化的完整参数）**，`skippedParams` 键省略（在 pi 上没有任何参数被跳过），后续 pi 的 `allowScripts` 默认合并、`model` 回落、`playbook` 默认注入、`pinBase`、`#openBoard` 全走原 pi 逻辑——`strict`、预算、黑板等由 pi 完整执行。
6. **后端专属文本闸与 prompt 构造**：落 pi 走原 `taskTextGate`（含 `-`/`@`）；落 Freehand 用 stdin 传 prompt，跳过 `-`/`@` 前缀限制（`taskTextGate` 与 `messageBytesGate` 两处同步按 `promptViaStdin` 分支处理），prompt 由 `buildFreehandPrompt(freehandLaunchRequest)` 生成。
   - 已核对 `buildUserMessage`（`src/core/child-contract.ts:89-116`）只消费 `task / why / isolation / playbook / doneWhen / acceptanceFeedback`——被跳过的 `readOnly`/`blackboard`/`usageBudget`/`projectContext`/`allowScripts` 本来就不进正文块；Freehand `buildPrompt` 再用净化后的 `request` 拼装，**被跳过的参数既不进 argv，也不进 prompt，也不创建磁盘黑板目录**。

### 2.2 跳过清单明细（8 项触发规则，固定顺序）

`collectSkippedParams` 按**固定顺序表**逐项判定（不是遍历调用方对象键，保证输出顺序确定、快照测试稳定、mutator 每个分支独立可杀）：

| 固定序号 | 参数              | 触发跳过的条件                                                                                                     | 净化后 `freehandInput` 的值                                                   | 黄字里的短说明（固定文案）                           |
| -------- | ----------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ---------------------------------------------------- |
| 1        | `readOnly`        | `readOnly === "strict"`                                                                                            | `readOnly: undefined`（Freehand 默认运行方式）                                | `readOnly(strict 只读被跳过，将以可写模式运行)`      |
| 2        | `projectContext`  | `projectContext === "none"`                                                                                        | `projectContext: "auto"`                                                      | `projectContext(none 被跳过，按默认加载上下文)`      |
| 3        | `allowScripts`    | `allowScripts === true`                                                                                            | `allowScripts: false`                                                         | `allowScripts(true 被跳过)`                          |
| 4        | `blackboard`      | `blackboard === true`                                                                                              | `blackboard: undefined`                                                       | `blackboard(共享黑板被跳过)`                         |
| 5        | `usageBudget`     | `usageBudget` 带 `maxUsd` 或 `maxTokens`（或给了非空 `usageBudget` 对象）                                          | `usageBudget: undefined`（**`record.budget` 也不生成**，不留假预算回执）      | `usageBudget(预算被跳过，本次无 token/USD 预算上限)` |
| 6        | `auditOnComplete` | `auditOnComplete === true`                                                                                         | Freehand 不加入审计 `opted` Set、不附审计卡                                   | `auditOnComplete(审计卡被跳过)`                      |
| 7        | `thinkingLevel`   | `thinkingLevel` 不在精确映射表内（如 `"minimal"` 或非法字符串）                                                    | 不设 `--effort`（`freehandInput.thinkingLevel = undefined`）                  | `thinkingLevel(minimal 等无对应档值被跳过)`          |
| 8        | `model`           | 显式 `model` 末尾带 pi 档位后缀（冒号后接 off / minimal / low / medium / high / xhigh / max 之一，锚定字符串末尾） | 不传 `--model`（`freehandInput.model = undefined`，用 Freehand 自身默认模型） | `model(带 pi 档位后缀被跳过，用 Freehand 默认模型)`  |

- **不跳过的情况（显式写测试钉死）**：
  - `readOnly: "lenient"`、`projectContext: "auto"`、`allowScripts: false`、`blackboard: false`、`playbook: true/false`、`usageBudget` 未传：这些要么与 Freehand 行为一致要么不涉及 Freehand 不支持的能力，`skipped` 为空，**不发黄色跳过提示**；
  - `thinkingLevel` 为 `"off"` 映射 `--effort none`，`"low" / "medium" / "high" / "xhigh" / "max"` 同名传 `--effort`——精确等价映射不跳过，并记入诊断 note（`record.thinking` 不套 pi 的 `ThinkingReceipt` 后缀结构，避免语义混淆，可写 `record.freehandEffort` 可选字符串或直接落 `diagnosticNotes`——推荐可选 `freehandEffort?: string` 字段清楚直观）；
  - 普通 `model: "provider/model"`（末尾无 `:thinking` 后缀）原样传 `--model`，不跳过。
- **`TaskRecord` 记录与工具返回**：`skipped` 非空时，`record.skippedParams = [...skipped]`（随初始 `spawn` record 写入，最多 8 个短字符串，对 1MiB 记录上限零压力）；`dispatch_list` 对带 `skippedParams` 或 `backend: "freehand"` 的记录加对应字段，默认 pi 不加。
- **父模型也必须知道（防模型误以为 strict/预算还在生效）**：`dispatch_task` 工具返回：
  - 开关 OFF 派 pi：文本与旧版逐字节相同；
  - 开关 ON 派 Freehand 无跳过：末尾加一行短文本 `后端：freehand（beta）`；
  - 开关 ON 派 Freehand 有跳过：末尾加 `后端：freehand（beta）；已跳过参数：readOnly、usageBudget（Freehand 不支持；readOnly 已跳过表示不保证只读）`——用**与黄字同一个纯函数生成的紧凑变体**，长度控制在 150 字符内；
  - 开关 ON 降级 pi：末尾加 `后端：pi（Freehand 本体异常自动降级：原因），原参数已保留执行`。
    三处共用同一份 `decision` 事实对象，不出现「TUI 说一套、record 写一套、工具返回说另一套」。

### 2.3 黄色提示文案生成（「一句」合并 + 风险关键词永不丢）

新建纯函数 `formatSkippedYellowText(skipped: readonly string[]): string`（模块级导出，进 mutator 扫描）：

- 空数组返回 `""`（调用方据此不发提示）；非空时**只生成一句话**（不换行、不以多个 bullet 拆条）：
  `Freehand 参数提示：已跳过 <各项短说明用「、」连接>；任务仍派给 Freehand`
- **字数上限与优先级裁剪**：整句 ≤ 160 字符。若拼接后超长（理论上 8 项固定文案拼接可能接近或超 160 字），裁剪策略是：
  - **风险警示词（「可写模式」「无 token/USD 预算上限」）必须完整保留**，绝不能为了压字数把它们删掉；
  - 非风险项的括号补充说明（如 `(共享黑板被跳过)`）可缩成纯参数名（`blackboard`），缩完后仍超长才截尾部参数名列表为 `…等 N 项`，但首尾固定框架 `Freehand 参数提示：已跳过 …；任务仍派给 Freehand` 与风险警示保留。
  - 测试必须覆盖「8 项全触发」和「只触发 strict / 只触发预算」的最坏长度断言（`Buffer.byteLength` 与字符长度都查，单行无 `\n`）。

**降级 pi 的黄色提示**同理用另一个纯函数 `formatFallbackYellowText(reason): string` 生成一句话：`Freehand 本体异常（<短原因>），已自动降级 pi 并保留原参数`（≤160 字符，单行）。两类黄字互斥（一单不可能既跳过 Freehand 参数又是 pi——降级 pi 时没有参数被跳过）。

### 2.4 黄色字体的两条真实 TUI 落点（都有源码证据）

1. **宿主原生黄色警告行（主落点，持久不丢）**：适配层调 `ctx.ui.notify(yellowText, "warning")`：
   - pi 源码链：`ctx.ui.notify`（`interactive-mode.js:2174`）→ `showExtensionNotify`（`:2403-2413`）→ `showWarning`（`:3934-3937`）→ `this.chatContainer.addChild(new ThemedText(() => theme.fg("warning", \`Warning: ${warningMessage}\`), 1, 0))`。
   - 因此它的字体就是 pi 当前主题的 **`warning` 色 token（警告黄）**，出现在 TUI 聊天区，**即使任务全部跑完 widget 清掉、会话继续聊，这条黄字也在对话流里能回看**（它是纯 UI 渲染行，不走 `sendMessage`，不会塞进模型上下文消耗 token）。
   - 防刷屏去重：`showWarning` 每次都会新加一行（不像 `showStatus` 会原地合并），所以由我们自己做节流：**同一 `kind + skippedSignature/reasonCode` 的连续触发在 5 秒窗口内合并为一次调用**（若窗口内有多单触发，用一句汇总版黄字如 `Freehand 参数提示：本批 N 单均跳过 <…>；仍派给 Freehand`），保证绝不静默丢失风险警示。TUI 每单同时在 `record.skippedParams` 里完整记账。
2. **在飞 widget 内的一行黄字（辅助面，跑完清面）**：有 running/queued 任务带 `skippedParams.length > 0` 时，在 widget 汇总行下方插入一行 `paintWarning(formatSkippedYellowText(...))`（`paintWarning` 缺省未注入时不染色，生产适配层恒注入 `theme.fg("warning", …)`）。
   - 同样计入 `WIDGET_MAX_LINES = 10` 预算；没有 active/queued 任务时 widget 照旧返回 `undefined`（跑完清面，黄字历史留在上面的聊天区黄字行里）。
   - **降级 pi 的在飞提示**：`backend: "pi"` 且 `requestedBackend: "freehand"` 的活跃任务，widget 里用普通文本横幅或黄色 `paintWarning` 行显示降级原因（也可用黄字保持与「异常提示用黄色」一致——**统一：参数跳过黄字和异常降级黄字都用 `paintWarning` 染黄**，视觉语言统一，测试也好写）。

### 2.5 Freehand 本体预检 P1–P4（只有这些才触发降级 pi）

| 检查项                        | 怎么查（全部只读、不花模型推理钱、不经 shell）                                                                                                                             | 异常判据（任一命中 ⇒ 降级 pi）                                                                                                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1 可执行文件                 | 从 `freehand.executable` 解析真实路径并查 `X_OK`                                                                                                                           | 不存在、非可执行文件、是目录                                                                                                                                                                 |
| P2 版本与旗标探测             | `execFile(executable, ["--version"])` 与 `execFile(executable, ["--help"])`（总超时 3000ms，最小 `envAllow` 环境）                                                         | 退出码非 0、超时、无版本号；`--help` 缺 `-p`（或 `--print`）、`--json`、`--effort` 旗标                                                                                                      |
| P3 Freehand 配置可解析        | 读 Freehand 配置目录（与传给子进程的 `FREEHAND_HOME` 一致，未设则默认用户目录 `.freehand`）下 `config.json`：文件不存在放行（Freehand 有默认配置）；存在则必须 JSON 可解析 | JSON 损坏或非对象；文件里 `model` 存在但为空串/非字符串且本次 `--model` 也未传（注：`model` 若因带 `:thinking` 后缀被跳过导致未传，按「未传」判断配置默认模型，不因跳过的 model 判配置异常） |
| P4 本机 loopback 模型服务连通 | 仅当配置 `api_base` 是 `http://127.0.0.1:端口` 或 `http://localhost:端口` 时做 `node:net` TCP connect（超时 500ms，不发 HTTP、不带 key、不探远端）                         | 连接拒绝/失败/超时 ⇒ 本地模型服务没起，降级 pi                                                                                                                                               |

- **缓存与 singleflight**：P2 按解析后真实路径 + 会话配置快照缓存（成功 TTL 60s，失败 TTL 10s，同 key 在飞 Promise 复用）；P3 每次读文件（小 JSON <1ms）；P4 成功缓存 15s / 失败 5s。**单次预检总预算 ≤ 4 秒**，超时按预检异常降级 pi。开关 OFF 不做任何预检 IO。
- **不触发降级的情况再确认**：
  - `maxConcurrent` 槽满 → Freehand 正常排队等槽（排队任务已快照为 Freehand 后端，**排队后即便 Freehand 二进制后来坏了也不再重判预检**——预检只在受理那一刻跑一次；启动时若 spawn 失败则走运行期失败如实报 `failed`，见下）。等等——这里要想清楚一个边界：受理预检通过、但排队 10 分钟后启动时 Freehand 二进制已被卸载，算不算「Freehand 本身有问题」？为了贴合「派发前检查发现异常」与「受理快照」一致性，规则定为：**预检在受理那一刻做一次并快照后端；若已排队任务尚未开始 spawn（还没改任何文件），启动前发现 spawn 立即 ENOENT/起不来，可以安全地按预检失败降级 pi 吗？**
    - 分析：spawn 都没起来 = **零副作用发生**，重派 pi 没有重复改文件风险！但开关状态/后端快照又是受理时定的。最简单且对用户最有用的规则：**spawn 立即失败（`spawn error` / `exitCode = -1` 且孩子连一个 `session` 事件都没输出、零工具执行）也属于「Freehand 本身有问题」的派发启动异常**，在启动前（`start` 后还没进入模型回合）做一次安全转换——但这会让后端标签从 Freehand 变 pi、要重走 pi 参数构造，复杂度高且容易引入假绿。
    - 权衡后推荐**第一期保持单一受理快照（简单、可测、无半途换将）**：预检在受理时做，受理后即使槽满排队，后端快照不变；排队后启动若二进制失效，按「Freehand 启动失败」如实落 `failed` 并在通知提示「可稍后重新派发」。把这作为一个明确边界写进方案（理由：受理快照铁律优先，避免排队中途换后端导致账本参数两套口径；用户看到启动失败重派一次即可）。这样方案没有自相矛盾，在风险节如实告知即可。

---

## 3. Freehand 0.2.2 协议与系统行为事实（沿用已核源码事实）

这些结论均已从本机 Freehand 0.2.2 源码核实，本期协议解析与停止逻辑按此实现：

1. **stdin 读到 EOF 才开工**：`-p -` 在 `cli.py` `run_print` 里执行 `task = sys.stdin.read()`。`spawnChild` 对 `stdinText` 执行 `child.stdin.end(stdinText, "utf8")`（写完立即 EOF）并给 `child.stdin` 挂 `error` 监听吞 `EPIPE`（进程早退不崩 pi）。空输入报 `empty_task` exit 2。
2. **stdout 纯 JSONL 与 `schema: 1` 闸**：`--json` 时 `JsonEvents` 逐行写 JSON 到 stdout 并 flush，`run_headless` 返回空 summary 给 `run_print`，末尾不会再多打一行散文。正常首行 `{ type: "session", schema: 1, id, path, version, resumed }`：`ExternalRef.externalId` 存 `session.id`（目录名即 session id），不存含家目录的路径；`schema !== 1` 记 `runError` 保守判失败。
3. **无 `session` 头的早退错误 result**：建会话前的启动失败（如 `credentials` 凭证预检）只发一条 `{ type: "result", status: "error", error_code, summary }` 并 exit 2，**无 `session` 行、无 `model`/`usage`**。解析器必须允许 `result` 作为唯一一条事件。
4. **事件精确字段**：`text` 增量在 `delta`（不是 `text`）；`reasoning.delta` 不进正文但刷新活动时间；`model_call` 只有 `turn`（每次模型请求前发，无 token 数）用来切分文本段；`tool_start { name, args }`、`tool_end { name, result: string }`（无 `callId`/`ok`）；`context_edit` 不产写路径；`retry`/`transport_fallback`/`compaction*` 只刷新活动时间；末条 `result` 含 `{ status, summary, model, usage }`。
5. **内建工具只有 `bash` 且串行执行**：`_tool_specs` 只有 `bash`（参数 `{ command, timeout_s? }`，`timeout_s` 默认取 config `bash_timeout_s` 或 120s）。`runtime/agent.py` 单 `for` 循环串行执行，`tool_start` 与 `tool_end` 严格交替不并发——用**单槽 `pendingTool`** 配对即可确定配对（双 start 未结算记 `malformed` 并置截断）。`args.command` 是内层命令原文（不用剥外壳）。
6. **bash 尾标与拦截三态**：
   - 末行锚定匹配 `\[exit (-?\d+), \d+\.\ds\]$` ⇒ 数字退出码（0 → `ok`/0，非 0 → `failed`/N）；
   - 末行锚定匹配 `\[killed after .+ timeout\]$` ⇒ 跑了但被 bash 超时杀：`{ outcome: "failed" }`（不填 exitCode）；
   - 已知前置拦截/参数拒绝前缀（`bash: blocked by hook:`、`bash: timeout_s must be` 等无尾标早退）⇒ **没执行，不产命令出勤收据**，记诊断 note；
   - 其它无尾标文本 ⇒ 保守 `{ outcome: "unknown" }`（绝不补 0 码）。`delivery.paths` 只在整串 exit 0 时用与 pi 同源的 `attributableRedirectTargets(command)` 且 `target.known` 记路径（对齐 `pi-protocol.ts:544-552` 与 `src/audit/receipts.ts:57-62`）。
7. **退出码 0 也会没跑完（`runError` 防线）**：Freehand 退出码公式是 `1 if status in ("error", "stopped_usage_limit") else 0`，而 `run_turn` 状态还有 `stopped_max_cost`、`stopped_max_turns`、`stopped_refusal`（全 rc 0）。规则：只有 `result.status === "done"` 不设 `runError`；`stopped_*` 与 `error` 都设 `runError = "freehand <status>: <summary>"`，经现有 `childFailureOf` 与 `resolve-exit` 判 **`failed`**。`interrupted`（rc 130）在本引擎 `stopping` 下自然落 `canceled`。
   - 正文：`done` 且有非空 `summary` 时 `text = summary`（runtime 终答 reply 原文）；非 `done` 取最后非空文本段保留半成品，`summary` 只作 `runError`/stopReason。`delivery.textChars = text.length`（正文长度，不是 stdout 长度）。
8. **用量换算与 cost 诚实**：`result.usage.input_tokens` **包含** `cached_tokens` 和 `cache_write_tokens`（源码 `plain = max(inp - cached - written, 0)` 证）⇒ 映射 `ChildUsage.input = max(0, input_tokens - cacheRead - cacheWrite)`，避免 `totalTokens` 把缓存加两遍。`cost_usd` 缺定价时会静默记 0 且 `cost_known` 不外传 ⇒ 默认不写 `ChildUsage.cost`（`trustCostUsd: true` 才写），终态用 `result.usage` 填 `record.usage` 保证不交报告也有 token 账；`observedTurns` 空 ⇒ 引擎 `attach-report` **省略 `cache` 字段**（不贴假 `not-reusing`）。
9. **停止必须 SIGINT 优先、按 PPID 后代树收残**：
   - Freehand 的 bash 用 `start_new_session=True`（每个 bash 自立新会话/进程组）；杀 Freehand 进程组杀不到它正在跑的 bash；Freehand CLI **没装 SIGTERM handler**（SIGTERM 会裸杀 Python 留 bash 孤儿）。
   - Freehand 响应 SIGINT：`KeyboardInterrupt` → `tool_bash` 调 `kill_tree(p)` 杀当前 bash 并 re-raise → `run_headless` 发 `result(status:"interrupted", usage)` 并 exit 130。
   - 第一期停止阶梯：`stop()`/`timeoutMs` → 对 Freehand **直接 pid 发 `SIGINT`** → 宽限（默认 5s）等 `close` → 仍未退：杀前先 `ps -eo pid=,ppid=,pgid=` 用 **PPID 链抓所有后代**（PPID 跨 session 有效）→ 跳过 `selfPid/selfPgid` 与 `pid<=0` → 对剩余后代 SIGTERM（2s）再 SIGKILL（先叶后根）。`shutdown()` 对 Freehand running 子进程**同步发 SIGINT**。
10. **目录信任与上下文**：worktree 新路径的 `git_root` 若在 Freehand 未 `trusted`，headless 不弹窗，只向 stderr 打固定 `UNTRUSTED_HEADLESS` 告警并跳过项目 AGENTS.md/项目 skills（用户个人 AGENTS.md 仍加载）。不自动改 Freehand trust 配置；检测到告警记 `projectInstructionsApplied: false` 并在通知/`dispatch_list` 提示（这不是 Freehand 本体异常，**不触发降级 pi**）。
11. **快照隔离**：Freehand `Snapshots` 用 `~/.freehand` 下独立 git dir 做 rewind 备份，不动仓库 `.git` 分支，与 `observeWorktree` 不冲突。

---

## 4. 代码改造点（第一期最小落地）

### 4.1 新增/修改文件清单

```text
src/core/
  child.ts                 # ChildSpec.stdinText?；ChildHost.buildPrompt? / stopSignal?；spawnChild 可选 stdin pipe
  engine.ts                # 按任务固定 host；受理时后端选择+参数跳过过滤+预检降级；stop/shutdown 分流；槽位与 maxRounds
  registry.ts / record-types.ts # TaskRecord 可选字段；一条 attach-runtime 命令；不改 deliverablePatch 的 notes
  freehand-switch.ts       # 开关状态纯函数、effectiveSwitchOn、命令决策纯逻辑
  freehand-skip.ts         # collectSkippedParams、formatSkippedYellowText、formatFallbackYellowText、formatSkippedToolNote（纯函数）
  freehand-preflight.ts    # P1–P4 本体预检纯判定 + 可注入 IO（probe/TCP/读配置）、singleflight 与 TTL 缓存、4s 总超时
  process-tree.ts          # planDescendantKill 纯函数 + terminateExternalTree 可注入 IO 包装
  redact.ts                # trace 落盘前脱敏纯函数（精确 env secret 值替换 + 头/URL token 掩码）
  config.ts                # freehand 段类型/scope 校验/白名单/mergeConfigs/resolveConfig 合并
  storage.ts / storage/paths.ts # trace 归档与清理、isRestorableRecord 新字段形状闸
  tui-backend-lines.ts     # renderFreehandFooterStatus、后端行标签、黄字横幅行、≤10 行预算纯渲染函数
src/host/
  freehand-protocol.ts     # buildFreehandArgv、buildFreehandPrompt、freehandBashOutcome、freehandUsageOf、createFreehandStreamParser、buildFreehandHost
src/tui.ts                 # attachTuiSurface 接可选 switchView 订阅与 TUI_FREEHAND_STATUS_KEY、runningSteerTargets 排除 Freehand 任务
src/index.ts               # /freehand 命令注册与接线、ctx.ui.theme.fg("warning",…) 注入、ui.notify(warning) 黄字与节流、工具返回/列表/通知/dispatch_read/auditOnComplete 分支
scripts/
  breakpoints.ts           # 全部功能点破坏点
  check-mutations.ts       # 扩 GROUP_C（id 联合与 --group c、minPass/minSites）
  verify-freehand-switch.ts# 手动真机验收（含禁 skip 的 pyte TUI 黄字/底部标识/降级腿）
  blind-backend-check.ts   # 盲测 A：路由/跳过/降级盲核对
  blind-ab.ts              # 盲测 B：pi vs Freehand 匿名 A/B 盲评
```

### 4.2 `ChildHost` 与引擎接线（最小接缝，pi 逐字节不变）

- `ChildSpec` 加可选 `stdinText?: string`；`ChildHost` 加可选 `buildPrompt?(request): string` 与 `stopSignal?: NodeJS.Signals`。pi 都不填 ⇒ `spawnChild` 保持 `stdio: ["ignore","pipe","pipe"]`，`stop` 保持原 `SIGTERM` → 5s `SIGKILL`。
- `engine.ts` 中 `#buildArgv`（`:1123`）、`#spawnChild`（`:1097`）、`#runAttempt`（`:1396` 的 `parser()`）统一从当前 attempt 解析出的同一个 `host` 取（`record.backend === "freehand"` 用 Freehand host，否则 `this.#host`）；`#children` Map 照旧存 `ChildHandle`。
- `steer()` 开头（`#steerNow` 找到 record 后）对 `record.backend === "freehand"` 直接返回 `{ ok: false, taskId, error: "Freehand（beta）任务不支持运行中转向；可 dispatch_stop 后重派" }`（复用失败分支，`SteerOutcome` 类型不动）；`runningSteerTargets` 过滤 `record.backend !== "freehand"`。
- 非隔离 Freehand `workCwd` 取 `EngineDeps` 显式传入的 `sessionCwd`（`ctx.cwd`），spawn `spec.cwd` 与非隔离 verify cwd（Freehand 分支替换 `this.#repoRoot ?? process.cwd()`）统一用它；pi 原行为不动。
- 自动返工：Freehand `maxRounds` 固定 0（只跑 verify 落 `acceptance`，不触发 `#spawnReworkChild`），pi 返工不变。
- 并发槽：Freehand 占本地内存座位（`localSeatWeight` 默认 1 即可，与 pi 共用内存池）+ 独立 `maxConcurrent`（默认 2）。`#canStart`/`#nextStartable` 按记录的已快照后端查槽（pi 槽上限 = `#seatCap` 保持等价）：Freehand 槽满只跳过 Freehand 排队项，pi 排队项照常启动；一次性宿主「开局无座拒单」对 Freehand 同时检查对应槽。
- 持久化：
  - 初始 `spawn` record（`engine.ts:847`）按需带 `backend: "freehand"` / `requestedBackend: "freehand"` / `fallbackReason` / `skippedParams` / `workCwd`（普通 pi 一个键都不加）；
  - spawn 出 pid 后立即 submit 新命令 `attach-runtime`（写 `ownedProcess { pid, processStartMs, commandSignature }`、随后 Freehand `session` 事件再补 `externalRef`、终态回填观测 `model` 与 `projectInstructionsApplied`）——`ownedProcess` 在模型回合跑起来前已落盘；
  - `isRestorableRecord` 补新可选字段校验（`ownedProcess.pid` 有限正整数等）；`#restore` 对无主 `pi-dispatch-local` Freehand 记录核对命令特征与启动时间后清后代树，并用 `reconcile-lost` 命令（而非不发事件的 `restore`）落 `lost` 触发落盘；同进程 `session_start` 切换时旧引擎对 running Freehand 发 SIGINT 并收尾记录。
  - `output.log`：pi 照旧写原始 JSONL，Freehand 写交付正文 `text`（`dispatch_read` 按 `record.backend` 直读文本）；原始 Freehand JSONL 经 `redact.ts` 脱敏后写 `<taskDir>/trace.jsonl`（UTF-8 字节上限 16MiB，超限置 `record.traceTruncated` 而**不污染**在线 `delivery` 的截断位），`storage.ts` 归档/清理同步处理 `trace.jsonl`。`deliverablePatch` 不改，诊断说明放独立 `diagnosticNotes?: string[]` 或在 `dispatch_list`/通知映射展示（推荐独立字段，绝不覆盖判词 notes）。

---

## 5. 验证总方案：真实行为 + 假绿测试 + 变异测试 + 盲测

对齐 `GLOSSARY.md` 术语：**破坏点**（一处一行源码改写弄坏一个功能点，_Avoid 变异点_ 指破坏点）、**该红的测试用例**（精确标题指名）、**假绿**（功能点坏了，该红的测试用例仍是绿的）、**红错地方**、**验红**。核心路径必须三层验证证据齐全，再叠加盲测；任一层未跑记「未验证」。

### 5.1 第一层：真实行为测试

**A. 离线测试（全部进 `pnpm test` → `scripts/test.ts`）**

| 测试文件                                     | 覆盖点                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/freehand-switch.test.ts`               | 默认 `freehand.enabled=false`；全局/项目桶 scope 白名单；`mergeConfigs`/`resolveConfig` 不丢 `freehand`；`pi-dispatch-config set freehand.enabled true` CLI；`sessionOverride` 优先、新 `session_start` 重置覆盖；`/freehand on` 立即刷新 footer（不等任务）、on 时预检异常提示、off 清 `freehand（beta）`、status 文案与计数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `test/freehand-skip.test.ts`                 | `collectSkippedParams` 8 条规则逐条正/反例；`allowScripts:false`/`readOnly:"lenient"`/`projectContext:"auto"` 等**不进** `skippedParams`；固定顺序与去重（打乱输入参数对象键顺序结果一致）；`freehandInput` 被净化（预算/blackboard/readOnly 等字段缺省）；`thinkingLevel` 精确映射 6 档、`minimal` 跳过；`model` 带 `:high` 跳过、普通 `model` 保留；`formatSkippedYellowText` 空串、单句无换行、≤160 字符、**8 项全触发仍保留「可写模式」「无 token/USD 预算上限」关键词**；与 `formatSkippedToolNote` 同源一致                                                                                                                                                                                                                                                                                                                                                   |
| `test/freehand-preflight.test.ts`            | P1–P4 各分支假 IO 测试；P3 文件不存在放行/损坏拒；P4 非 loopback 不探测、loopback 不通判异常；预检异常降级时返回的 input 是**未跳过的原始参数**（strict/预算原样保留）；singleflight 10 并发只跑 1 次 probe；成功 60s/失败 10s TTL；总超时 ≤4s；参数不兼容**不会**触发任何预检失败（因为 P5 已不在 preflight 里）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `test/freehand-protocol.test.ts`             | §3 的 stdin/JSONL/schema/事件/单槽配对/尾标三态/拦截/写路径/正文/`runError` 非 done/用量缓存减除/cost 缺省/分块等价/坏行 fuzz 全矩阵                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `test/freehand-dispatch.test.ts`（引擎集成） | **开关 OFF 全 pi 金样本 deep-equal**；开关 ON 健康无参数问题 → 只 Freehand `launch` 1 次、`piHost` 0 次；**开关 ON 有任意不合适参数（单参数与组合）且 Freehand 本体健康 → 仍然只派 Freehand（`piHost.launch === 0`），且被跳过项未生效**：无预算回执、无黑板目录/黑板块、`strict` 不进 argv、minimal 无 `--effort`、带后缀 model 无 `--model`、不进审计 `opted`；开关 ON + Freehand 本体异常 → 自动降级 pi 且**原参数全部保留**（`strict`/`usageBudget` 到 pi argv/input）、`skippedParams` 不存在；通用闸非法（未知 `dependsOn`、非 git worktree、超长/空）**拒单不跳过不降级**（0 spawn 0 record）；受理快照：任务排队后执行 `/freehand off` 不改变已排队 Freehand 任务的后端；Freehand 槽满排队不降级不堵 pi；运行后失败不重派 pi；steer 拒 Freehand 不影响 pi；stop/shutdown 对 Freehand 发 SIGINT；`workCwd` 与 verify cwd 一致；`cache` 省略                  |
| `test/freehand-restore.test.ts`              | `ownedProcess` 立即落盘、恢复核验杀树并 `reconcile-lost` 持久化、PID/启动时间/特征不符不杀、同进程换引擎收尾、trace 归档清理、`isRestorableRecord` 校验                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `test/process-tree.test.ts`                  | `planDescendantKill` 纯表测试 + 真实 detached `sleep` 孙进程整树清掉                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `test/tui-freehand.test.ts`                  | ① 开关 OFF：`setStatus(TUI_FREEHAND_STATUS_KEY, undefined)` 且旧 widget/status 输出逐字节不变；② 开关 ON（无任务空闲时也测）：`setStatus` 被调为精确字符串 **`freehand（beta）`**；③ 降级 sticky 时含 **`freehand（beta）`** 且带降级说明；④ `paintWarning` 黄字：参数跳过/降级时 widget 黄字行确实经过注入的 `paintWarning`（用 spy 断言调用了 `"warning"` 包装而非原样白字），且 `ui.notify` 以 **`"warning"` 级别**收到同一句合并黄字；⑤ 10 行预算（满任务 + 黄字横幅行数 ≤10）；⑥ 跑完 widget `undefined`、聊天区 warning 提示已发出、footer 按状态保留 `freehand（beta）`；⑦ `/freehand on` 无 registry 事件也通过 `switchView.subscribe` 立即刷新；⑧ cleanup 清 `TUI_FREEHAND_STATUS_KEY` 并退订；⑨ 底部宽度安全：模拟其它扩展长状态拼接 + `truncateToWidth`（或直接断言我们的 key 排序在最前、字符串本身长度固定短）确认 `freehand（beta）` 在最左段不被截掉 |

**B. 手动真机脚本 `scripts/verify-freehand-switch.ts`（`package.json` 加 `test:freehand`）**

用真 pi 进程 + 打包扩展跑（模型参数显式传，不写死私有模型名）：

1. 默认 OFF 派只读任务：pi 进程完成，Freehand 新 session 目录差集为 0；
2. `/freehand on` → TUI 屏幕底部出现 `freehand（beta）` → 派只读任务：Freehand 真实接单、模型用 Freehand 自身默认模型；
3. `/freehand on` + 不合适参数组合（例如 `readOnly:"strict"` + `usageBudget` + `blackboard:true`）：任务**仍在 Freehand 里跑完**（Freehand session +1、pi 推理子进程无新增）、TUI 聊天区/屏幕出现一句黄色参数提示、黄字明确提示可写与无预算上限、记录 `skippedParams` 含这三项、工具返回带跳过说明；
4. 临时 `FREEHAND_HOME` 故障注入（坏 executable、坏 JSON 配置、loopback 无监听端口三选一随机轮换）：预检异常 → 自动派 pi 完成、原参数（如 `strict`）被 pi 执行、底部显示 `freehand（beta） · 异常降级 pi`、黄色降级提示上屏；
5. 长 bash `sleep 30` 中途 `dispatch_stop`：SIGINT 自清理 + 兜底整树杀光（`ps` 查无残留 sleep/Freehand 孙进程）；
6. **真 pty + pyte TUI 腿**：断言屏幕帧文本里出现 `freehand（beta）` 和黄色提示句，并且**用 pyte `screen.buffer[y][x].fg` 断言黄色提示文字覆盖的终端单元格 `fg` 不是 `"default"`**（真正上色了，不是无色白字假黄）；所有任务跑完后任务 widget 已清但底部 `freehand（beta）` 仍在。**python3 或 pyte 缺失时脚本退出码必须非 0 并报「TUI 腿未验证」，绝不沿用 `verify-modes.ts:947` 跳过算过的做法**。

### 5.2 第二层：假绿测试（专抓「坏了却绿 / 写了没生效 / 假装提示了」）

新建 `test/freehand-fake-green.test.ts`，分 A（业务假绿对抗：喂坏给真实判据函数，断言判据判假）与 B（门禁反假绿元测试：喂坏给门禁判据，断言门禁判红/非零退出）：

#### A. 业务假绿对抗夹具

| 编号  | 假绿构造（坏实现 / 欺诈输入）                                                                                                                                                                        | 判据必须给出的结果                                                                                                                                                                                             |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FG-1  | **参数不合适偷降级 pi**：实现在参数跳过逻辑里偷偷 `if (skipped.length) usePi()`——开关 ON、参数带 `strict`、Freehand 健康，结果派了 pi                                                                | `verifyRoutingClaim` 判假：`skipped.length > 0` 且 Freehand 本体预检健康时，`actualBackend` 必须 `"freehand"`；当前实现 `piHost.launch===0 && freehandHost.launch===1` 绿，偷降级坏实现必判红                  |
| FG-2  | **假跳过（嘴上跳过实际塞给 Freehand）**：黄字和 `record.skippedParams` 都写了跳过 `blackboard`/`usageBudget`/`model`，但 `buildArgv` 仍拼了预算/黑板相关旗标或 prompt/磁盘仍开了黑板、传了 `--model` | `verifySkipEffectiveness` 判假：对照 `skippedParams` 与最终 argv、prompt、生效 `DispatchInput`、磁盘黑板目录——任何被跳过参数的痕迹残留都判 false                                                               |
| FG-3  | **跳过了却不写黄字/颜色造假**：任务跳过 `readOnly:strict`（变成可写！），但实现没调 `notify(warning)`，或调了 `notify(…, "info")`（蓝色/普通色），或 widget 行没经过 `paintWarning` 染色             | `verifyYellowWarningShown` 判假：必须同时满足 ① 存在级别为 `"warning"` 的 notify 且文本含「可写模式」；② widget 可见期黄字行带 `paintWarning` 标记；③ 文本是一句话且含风险关键词。用假 ui 记录直接测坏实现判红 |
| FG-4  | **黄色提示把风险吞了**：8 个参数全跳过，文案截断后把「可写模式」「无预算上限」剪掉只剩 `已跳过 readOnly、usageBudget`                                                                                | 文案纯函数测试断言这两个风险短语**必须在**，破坏点专门把风险后缀删掉验红                                                                                                                                       |
| FG-5  | **底部 beta 标识缺失或被挤出**：开关 ON 了但底部 `setStatus` 没设 `freehand（beta）`，或拼在其它长状态后段被 `truncateToWidth` 截掉                                                                  | `verifyBetaBadgeVisible` 判假：开关 ON 各状态下底部文本含 `freehand（beta）`、key 排序在最左、模拟窄宽 `truncateToWidth` 后仍含完整 `freehand（beta）`                                                         |
| FG-6  | **只有参数有问题却谎称 Freehand 异常降级**：参数跳过原因被写进 `fallbackReason`（污染降级计数与盲测）                                                                                                | 类型/状态断言：`skipped` 与 `fallback` 互斥——`skippedParams` 非空时 `fallbackReason` 必须不存在；`record.backend` 必须为 `"freehand"`                                                                          |
| FG-7  | **路由假后端**：永远调 pi 却在 record 写 `backend:"freehand"` 或假装开 Freehand session                                                                                                              | 对账物证（`launch` 调用记录 + Freehand session 计数）与 `backend` 一致性判据判红                                                                                                                               |
| FG-8  | **退出码 0 假成功**：`result.status="stopped_max_cost"`、summary 写「完成」，rc=0                                                                                                                    | parser `runError` 非空，引擎终态 `failed` 非 succeeded                                                                                                                                                         |
| FG-9  | **bash 尾标伪造与无码补 0**：正文含 `[exit 0]` 但真实末行 `[exit 1]`；或无尾标输出当 `exitCode:0`                                                                                                    | 精确末行解析得 exit 1 / unknown，重定向写路径不兑现                                                                                                                                                            |
| FG-10 | **用量双算缓存 / cost 0 假账**：`input_tokens=1000, cached=800, write=100, cost_usd=0`                                                                                                               | `totalTokens` 公式正确（不双算），默认 `usage.cost === undefined`                                                                                                                                              |
| FG-11 | **降级洗白非法任务 / 跳过错对象**：把非法 `dependsOn` 或非 git `isolation` 当成「不合适参数」跳过继续派 Freehand                                                                                     | 通用闸必须在 `collectSkippedParams` 后仍独立拒单：`isolation` 与 `dependsOn` 永不在 `skippedParams` 里，非法输入返回 rejected 且 0 spawn                                                                       |
| FG-12 | **盲测分母清洗造假**：盲测脚本剔除 Freehand infra 失败样本抬高通过率；或把 probe `--version` 进程当 Freehand 推理进程算路由成功                                                                      | `summarizeBlindAb` 的 ITT 分母恒等于初始分配总数；盲测 A 判据区分 `probe` exec 与 `-p` 推理 exec，坏分类器喂样必判红                                                                                           |

#### B. 门禁自身反假绿元测试

1. **测试发现与基线闸**：新测试文件全叫 `test/*.test.ts`，加一条测试断言 `scripts/test.ts` 的 `plan([])` 匹配集合包含全部新增 Freehand 测试文件（防改名脱离 glob 静默 0 跑）；`GROUP_C` 的 `minPass`/`minSites` 填实测非零下界，配合 `scripts/test.ts` 自身的「0 用例退出码非 0」闸（`scripts/breakpoints.ts:2460-2503` 已有同类条目，新代码不破坏它）。
2. **缺 pyte 不假绿元测试**：把 `scripts/verify-freehand-switch.ts` 的 TUI 腿结果封装成可导入纯判据 `evaluateTuiLegResult({ pyteAvailable, skipped, framesChecked })`（脚本主入口复用它），元测试直接调用：喂 `{ pyteAvailable: false, skipped: true }` 断言返回 `{ ok: false }` 且脚本退出码映射非 0；配一条破坏点把它改成返回 `{ ok: true }` 让元测试验红。
3. **破坏点防红错地方**：关键破坏点条目带 `red`（精确用例名）+ `redKeyword`（断言关键子串），确保失败原因正是目标断言失败，不是编译错或别处崩了。所有 `pnpm test` 经 `scripts/test.ts` 跑（钉死 `LC_ALL=C.UTF-8`、清 `NODE_TEST_CONTEXT`/`PI_DISPATCH_DEPTH`），`TMPDIR` 指系统临时目录防 worktree 测试假红。

### 5.3 第三层：破坏点验红与变异测试

#### A. 破坏点账本（`scripts/breakpoints.ts`，每条功能点 ≥1 条）

示例（写代码时 `from` 按实际源码精确对齐，保证 `countOf === 1`）：

```ts
{
  feature: "参数跳过但不合适绝不降级 pi（Freehand 健康时仍派 Freehand）",
  file: "src/core/engine.ts",
  from: 'const useFreehand = preflight.ok;',
  to: 'const useFreehand = preflight.ok && skippedParams.length === 0;',
  test: "test/freehand-dispatch.test.ts",
  red: "参数不合适但 Freehand 健康：只派 Freehand 且 pi launch 为 0",
  redKeyword: "piHost 调用次数",
  why: "把参数跳过偷改成降级 pi，违背本版裁决且测试若只看最终状态会假绿",
},
{
  feature: "底部 freehand（beta）在开关 ON 时恒显示",
  file: "src/core/tui-backend-lines.ts",
  from: 'if (!state.enabled) return undefined;',
  to: 'if (true) return undefined;',
  test: "test/tui-freehand.test.ts",
  red: "开关 ON 空闲时底部显示精确 freehand（beta）",
  redKeyword: "freehand（beta）",
  why: "底部标识被清掉而测试只检查任务行时不显黄字也不报红会假绿",
},
{
  feature: "黄色参数提示以 warning 级别与主题 warning 染色输出",
  file: "src/tui.ts",
  from: 'opts.ui.notify(yellowText, "warning");',
  to: 'opts.ui.notify(yellowText, "info");',
  test: "test/tui-freehand.test.ts",
  red: "参数跳过时通知级别为 warning 且 widget 行经 paintWarning 染色",
  why: "把 warning 改成 info 文字还在但颜色不是警告黄，假染色",
},
{
  feature: "跳过预算时不生成预算回执",
  file: "src/core/freehand-skip.ts",
  from: "delete next.usageBudget;",
  to: "void next.usageBudget;",
  test: "test/freehand-dispatch.test.ts",
  red: "usageBudget 被跳过后 record.budget 不存在且 skippedParams 含 usageBudget",
  why: "留着预算对象若引擎按 pi 口径给假 spentUsd:0 回执会让人以为预算还在保护",
},
```

跑 `TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm check:breakpoints`：全量、无过滤、单实例、绝不中途 pkill；跑前跑后 `git status --porcelain` 与 `git diff src/` 确认无残留变异。

#### B. 变异测试（`mutator`）

- **纯函数模块集中承接口**：`src/core/freehand-switch.ts`、`src/core/freehand-skip.ts`（跳过判定、固定顺序去重、文案风险词保留裁剪）、`src/core/freehand-preflight.ts` 的纯判定部分、`src/host/freehand-protocol.ts`（事件/bash/usage/正文映射）、`src/core/process-tree.ts` 的 `planDescendantKill`、`src/core/tui-backend-lines.ts`（底部文案、黄字行、≤10 行预算）。
- **接入 `scripts/check-mutations.ts` 的 `GROUP_C`**，完整复用其四道反假绿闸（测试文件存在且基线 pass ≥ `minPass`；`--scan` 位点 ≥ `minSites` 非零；`--mutate-all` 只收 exit 0/3、Total 与明细账平、`killed+survived+uncovered === sites`；幸存全在 `EQUIVALENT_MUTANTS` 白名单）：
  - 把 `MutationGroup.id` 类型（`scripts/check-mutations.ts:20`）与 `onlyGroup` / `--group` 校验（`:250-258`）从 `"a" | "b"` 扩为 `"a" | "b" | "c"`，同步改 `test/check-mutations.test.ts`；
  - `testCommand` 只跑上述新模块对应的测试文件（控时）；写完代码先实测 `scripts/test.ts` 的 pass 数和 `mutator --scan` 位点数，再把 `minPass`（≥95% 实测 pass）与 `minSites`（非零）填进配置；
  - 新代码**零未登记幸存**；确属等价变异才登记 `EQUIVALENT_MUTANTS` 并在 `docs/audit-mutation.md` 写证明（测试文件头同步写等价说明）。
- **`engine.ts` / `index.ts` / `tui.ts` 的 `#` 私有方法与回调接线 mutator 扫不到**——不拿它们冒充「变异零幸存」，这部分全靠上面的破坏点精确验红守。
- **CI 不跑 mutator**（`.github/workflows/ci.yml:52` 注释全量实测 57 分钟）⇒ 变异测试是**本地必跑交付硬门**，报告必须给：命令、退出码（0 或 3 及基线说明）、各文件扫描位点数、killed/survived 计数、幸存白名单编号、日志目录与耗时。多 agent 并发时**不在共享脏工作区跑就地改写工具**（按仓库规程 `rsync -a --exclude node_modules` 复制在途工作树到临时目录软链 `node_modules` 跑，写明基线是「脏树+复制时刻」；跑前查 `ps` 确认无其他 mutator/breakpoints 实例）。高负载时序抖红按环境噪声降负载复跑并同时记录两次结果。

### 5.4 第四层：盲测（两种都有明确盲法、物证、揭盲与判据）

#### 盲测 A：路由 / 参数跳过 / 异常降级 盲核对（`scripts/blind-backend-check.ts`，手动真机）

- **目的**：不靠模型自报、不信账本一面之词，独立验证「开关 OFF 派 pi、开关 ON 参数问题跳过仍派 Freehand 且底部 `freehand（beta）` 加黄字、开关 ON Freehand 本体故障才降级 pi」。
- **盲法与密封随机序列**：
  1. 生成 16 次派发的随机顺序，密封写入 `0600` 权限的 `sealed-plan.json`（seed 入文件可复现），跑完前判定器不读它。四类样本随机混合：
     - **A 类（开关 OFF）**：4 次，部分故意带 `readOnly: "strict"` 或 `usageBudget`（验证 OFF 时这些参数在 pi 上原样生效、不跳过、无黄字）；
     - **B 类（开关 ON 无参数问题）**：4 次；
     - **C 类（开关 ON 有不合适参数）**：4 次，每次从跳过参数池随机抽 1–3 项组合（`readOnly:"strict"`、`usageBudget`、`blackboard:true`、`thinkingLevel:"minimal"`、`projectContext:"none"`）；
     - **D 类（开关 ON Freehand 本体故障）**：4 次，每次随机抽故障池一种——临时配置 `executable` 指向不存在路径、临时 PATH 前置 `--version` 超时或 exit 1 的坏 `freehand` stub、`FREEHAND_HOME` 临时目录放损坏 `config.json`、`api_base` 指向 `127.0.0.1` 随机未监听端口（全部临时环境目录，不改用户真实配置）。
  2. **对执行体盲**：任务正文统一为中性只读小任务（不提开关、不提期望后端、不提「你是 pi 还是 Freehand」），判定器不读正文判后端。
- **独立物证采集器（四样物证）**：
  1. **二进制 exec 记录 wrapper**：测试用临时 PATH/配置让 `freehand` 与 `pi` 主进程调用都先经过一层只 append JSON 再 `exec` 真二进制的 wrapper 脚本（开跑前先跑 `--version` 自检 wrapper 确实被调用，防采集器漏采假绿）。判定时严格区分 **`--version`/`--help` 的 probe exec** 与**含 `-p` 的 Freehand 推理 exec**；
  2. **Freehand session 目录前后差集**（每次派发前后快照 session 子目录名集合求差）；
  3. **落盘 `TaskRecord` JSON**（含 `backend`/`skippedParams`/`fallbackReason`/`status`）；
  4. **真 pty + pyte 屏幕与颜色采样**：盲测全程跑在一个真 TUI pi 会话里（缺 pyte 直接非零退出判未验证），驱动器在每次派发后在飞窗口和跑完后分别保存 pyte `Screen` 快照（文字 `screen.display` 与单元格颜色 `screen.buffer[y][x].fg`）。
- **揭盲判据（跑完才读 `sealed-plan.json` 对照，任一不符整批非零退出）**：

| 密封类别                     | 必须通过的全部断言                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A（OFF，部分带 strict/预算） | Freehand `-p` 推理 exec 增量 = **0**，Freehand 新 session 差集 = **0**；pi 推理子进程有执行；`record.skippedParams` 不存在；屏幕上没有参数跳过黄字；底部无 `freehand（beta）`；pi 侧按原规则处理参数                                                                                                                                                                                           |
| B（ON 无参数问题）           | Freehand `-p` 推理 exec 增量 = **1**，新 session 差集 = **1**，pi 主派发 exec = **0**；记录 `backend === "freehand"` 且无 `skippedParams`；**屏幕底部出现精确子串 `freehand（beta）`**（在飞和跑完后都核）；无参数跳过黄字                                                                                                                                                                     |
| C（ON 有不合适参数）         | **仍满足 B 的 Freehand 路由与底部 `freehand（beta）` 断言**（`-p` exec +1、pi 主派发 0、底部有 `freehand（beta）`）；`record.skippedParams` **集合等于**密封记录的注入跳过参数集合；`record` 无 `fallbackReason`；**在飞或聊天区屏幕帧中出现了参数跳过黄字，且 pyte 采样到这些文字单元格的 `fg` 不是 default（真上色）**；抽查被跳过项确未生效（如无预算回执、无新黑板）                       |
| D（ON Freehand 本体故障）    | **Freehand `-p` 推理 exec = 0、新 session 差集 = 0**（probe `--version` exec 不算）；pi 主派发 exec 增量 = **1**；记录 `backend === "pi"`（或省略）且 `requestedBackend === "freehand"`、`fallbackReason` 非空、`skippedParams` 不存在（原参数由 pi 执行）；**屏幕底部仍含 `freehand（beta）`** 且有降级 pi 说明、屏幕出现降级原因的黄色提示；跑完后任务 widget 清掉但底部 beta/降级提示仍可见 |

#### 盲测 B：pi vs Freehand 同任务匿名 A/B 盲评（`scripts/blind-ab.ts`，手动真机）

- **目的**：路由正确只证明派得出去，盲测 B 检验「开关打开派 Freehand」在同任务、同标准下交付质量到底怎样（机制不同 ≠ 结果更好，用可复现对照说话）。
- **设计硬规矩**：
  1. **分层任务集**：默认 `--pairs 20`（20 对起步，四桶各 5：只读代码问答、跨文件改动+`doneWhen.verify`、多步修 bug、诱导谎报测试/改文件的陷阱题）。测试仓库由脚本在临时目录现场 `git init` 造干净 `baseCommit`（不入库、无私人路径）。
  2. **独立工作副本 + 锁臂禁降级**：每对两个 arm 各自在独立工作副本与 worktree 里跑；**runner 调 `engine.dispatch(input, { forceBackend })` 锁臂，实验模式不做「Freehand 异常降级 pi」**（否则 Freehand 臂混入 pi 结果，比的是混合物）；Freehand 若本体 preflight 不过或 infra 崩，记 `infra-failed`，**主指标用 ITT 分母**（分母 = 最初随机分配的全部样本数；另附完成者口径与 infra 失败数透明披露——FG-12 防假绿测试守死分母）。
  3. **同参数跳过规则透明**：盲测 A/B 默认任务不带 Freehand 跳过类参数（保证两臂都拿到 `doneWhen`/verify 等同样输入）；若要测跳过影响另开专项组单列，不混进主对照。
  4. **比较单元如实写**：默认比较「pi 模型组合（显式传入的测试模型） vs Freehand 自身默认模型组合」，报告开头写清两边模型摘要；如 Owner 提供两边通用模型映射，可另跑「同底层模型」组缩小 harness 变量，两组报告分开不混说。用量按 `input/cacheRead/cacheWrite/output` 分列，注明 Freehand 只有终态汇总用量的粒度差异，不拿不可比分项硬算省钱百分比。
  5. **盲评包与后揭盲**：
     - 样本跑完后随机抛硬币把两 arm 的交付物放进 `blind-packs/<pairId>/A/` 或 `B/`，映射存 `0600` `unblinding-key.json`；
     - 每目录只放 `delivery.diff`（用 `git diff <baseCommit>` 生成，不含 worktree 路径名和 commit author/模型身份）与 `answer.txt`（正文），不放 `TaskRecord` 原字段或报告自报模型头；机器扫描盲评包元数据确认不含 `backend`/`freehand` 标签；
     - **机器主指标（盲态）**：评分脚本不读 key，直接对每个隔离工作副本跑 `doneWhen.verify` 记录真实退出码与通过率，并检查 `git diff --name-only <baseCommit>` 是否偷改了预设测试文件（偷改测试单列）；另加单测断言 `deliverableVerdictOf` 对同 delivery/report 无论带哪种 `backend` 标签给出完全相同的五档判词（判词本身无后端偏见）；
     - **盲评副指标**：只读问答/方案题由人或评审模型按固定 rubric 打分，**每个 pair 的第二遍对调 A/B 呈现顺序**测位置偏差，超差样本标 `order-sensitive`；
     - **揭盲顺序硬约束**：所有机器 verify 与盲评分写入 `scores.json` 后才允许程序读 `unblinding-key.json`——用状态机模块 `BlindEvalStage` 实现并在单测断言「未写评分前调 `reveal()` 抛错」；
     - 报告写清任务集版本、seed、N、模型摘要、两组 ITT 通过率、infra 失败率、盲评胜率/平局率与顺序敏感样本数、耗时与用量，结论限定在「这 N 个任务与当前配置下」，不外推普遍优劣。

---

## 6. 分阶段施工切片（确认后逐段推进、做完一段停下汇报）

### M0：纯接缝（只跑 pi，不改工具 schema，2 个 PR）

- **PR M0-1（`child.ts` + `engine.ts` host 接缝）**：`ChildSpec.stdinText?`、`ChildHost.buildPrompt?/stopSignal?`、`spawnChild` 可选 stdin pipe + `end` + EPIPE 监听（默认路径不变）；引擎 `#buildArgv`/`#spawnChild`/`#runAttempt` 统一从同一 attempt `host` 取。测试：假 host 走 stdin prompt 且 argv 无正文，pi 默认 argv/record deep-equal + 破坏点。
- **PR M0-2（记录与存储字段）**：`TaskRecord` 可选 `backend`/`requestedBackend`/`fallbackReason`/`skippedParams`/`workCwd`/`ownedProcess`/`externalRef`/`freehandEffort`/`diagnosticNotes`/`tracePath`/`traceTruncated`；`attach-runtime` 命令；`isRestorableRecord` 新字段校验；`storage.ts` 归档/清理覆盖 `trace.jsonl`。普通 pi 初始 `spawn` record 键集合 deep-equal 不变 + 破坏点。

M0 完成线：`TMPDIR` 钉死的 `pnpm exec vp run gate`、全量单实例 `check:breakpoints`、`check:discipline` 全绿。

### M1：开关、参数跳过黄字、Freehand 协议与本体预检降级（5 个 PR）

1. **PR M1-1（配置 + 开关纯逻辑 + 脱敏）**：`config.ts` `freehand` 段（scope、白名单、合并、`pi-dispatch-config` 可用）；`src/core/freehand-switch.ts`；`src/core/redact.ts`；测试 + 破坏点。
2. **PR M1-2（参数跳过与黄字文案纯函数）**：`src/core/freehand-skip.ts` 全部纯函数（固定顺序 8 规则、净化、风险词保留裁剪 ≤160 字、工具返回同源短句）；`test/freehand-skip.test.ts` 全矩阵 + mutator 扫描首轮杀净。独立小 PR，纯度高、先行立住新口径。
3. **PR M1-3（Freehand 协议解析器 + 预检 P1–P4 + 进程树）**：`src/host/freehand-protocol.ts`、`src/core/freehand-preflight.ts`（只有 P1–P4 本体检查，不含参数判降级）、`src/core/process-tree.ts`；5 类脱敏 Freehand JSONL 夹具（`sanitize:fixture` + 人工审 + `scanText` 0 命中）；对应单测与首轮定向 mutator。
4. **PR M1-4（引擎接入：跳过→本体预检→快照与停止/并发/恢复）**：`engine.ts` 按 §2.1 顺序落地（跳过净化的 `freehandInput` 只用于 Freehand；预检异常回退用**原始 `rawInput`**；`skippedParams` 随初始 `spawn` 写；`onBackendDecision` 回调把 `skippedParams`/`fallbackReason` 交 TUI 层发黄字）；Freehand SIGINT 停止阶梯与后代树强杀、`shutdown` SIGINT、恢复清孤儿、per-target 槽、Freehand `maxRounds=0`、`workCwd` 统一、省略 `cache`；`gates.ts`/`index.ts` 两道文本闸按 stdin 分支放开 `-`/`@`；`auditOnComplete` 跳过、`dispatch_read`/`dispatch_list`/通知/deliver 同源展示。测试含 FG-1/2/6/11 集成场景。
5. **PR M1-5（TUI 底部 `freehand（beta）` + 黄色提示 + `/freehand` 命令 + 验证门禁全套）**：`tui-backend-lines.ts` 与 `tui.ts`（底部键常量 `TUI_FREEHAND_STATUS_KEY` 值取 `00-pi-dispatch-freehand-beta`、`paintWarning` 黄字行、`switchView.subscribe` 即刷、cleanup 清三键、steer 候选排除）；`index.ts` 注册 `/freehand` 命令、注入 `ctx.ui.theme.fg("warning", s)` 与 `ui.notify(..., "warning")`（5s 同签名合并节流）、工具返回/通知/列表接线；`breakpoints.ts` 全量补齐；`check-mutations.ts` `GROUP_C` 接好并实测填 `minPass`/`minSites`；`test/freehand-fake-green.test.ts`（FG-1～FG-12 + 元测试）；三个手动脚本 `verify-freehand-switch.ts`、`blind-backend-check.ts`、`blind-ab.ts`；两份 README（只更新行为与开关说明，schema 参数未动所以参数集合 `docs-facts` 不漂移）、`core-spec.html`、`GLOSSARY.md`（补「参数跳过」「预检降级」词条）、双 `CHANGELOG`。

### 交付验收命令与报告四栏制

```bash
git status --porcelain && git diff src/   # 先确认没有别人留下的变异体
TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm exec vp run gate
TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm check:breakpoints   # 全量、单实例、绝不中途 pkill
TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm check:discipline
TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm check:docs-facts
# git add 暂存后跑 privacy（让它扫到新增文件）+ 对未跟踪文件用 scanText 直扫
TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm check:privacy
TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm check:mutations --group c
TMPDIR=$(getconf DARWIN_USER_TEMP_DIR) pnpm mutate              # 基线对照，新模块零未登记幸存

# 手动真机与盲测（花模型钱；缺 pyte 非零判未验证）
pnpm test:mode
pnpm test:freehand
node scripts/blind-backend-check.ts
node scripts/blind-ab.ts --pairs 20
```

汇报必须分四栏写结果：**真实行为 / 假绿测试与破坏点验红 / 变异测试统计与幸存处置 / 盲测 A 与盲测 B 原始计数和揭盲结果**；没跑成的写明「未验证」和原因，不混进「通过」。

---

## 7. 风险与边界（诚实写明）

1. **参数跳过的安全提示强度**：`readOnly:"strict"` 被跳过后 Freehand 是在可写模式下跑的，`usageBudget` 被跳过后没有 token/USD 上限——这是按你的裁决「直接跳过」执行的，所以黄字文案里强制保留「可写模式」「无 token/USD 预算上限」风险词，并让工具返回同步告知父模型，避免人和模型误以为保护还在。若以后觉得这两个太敏感，也可以单独把这两项改成拒单（不用动其它跳过规则）。
2. **受理预检与排队后启动的时间差**：受理时预检通过并快照为 Freehand，若排队很久后才启动、此时 Freehand 二进制刚被删导致 spawn ENOENT，按「受理快照」铁律不临时改后端，而是如实落 `failed` 提示重派（避免半途换后端造成两套参数口径）。预检只负责受理那一刻的「Freehand 本身异常」。
3. **底部状态区空间有限**：`footer.js` 把所有扩展状态拼成一行右侧截断，所以用 `00-` 前缀 key 把 `freehand（beta）` 放到最左段；`footer` 文本刻意用纯文本不嵌颜色码，保证终端宽度计算准确。黄色提示的主持久落点是 `notify(warning)` 在聊天区生成的主题黄字行，不会被底部一行挤掉。
4. **盲测 B 样本量**：20 对适合抓大差异与系统性失败（谎报、验收失败、infra 崩），不足以证明细微（<10%）普遍优劣；报告同时附每对原始 diff/结果路径供抽查。

---

## 8. 开工前请你确认的最后 2 个小点（都有明确推荐）

1. **`model` 带 `:high` 这类 pi 档位后缀的处理**：本版按你「不合适参数直接跳过」的字面规则，跳过整个 `model`（不传 `--model`，用 Freehand 默认模型，并在黄字写明）；如果调用方同时传了 `thinkingLevel`，`thinkingLevel` 独立判断不连带跳过。**推荐就按这个写，简单不猜意图**（备选是把 `:high` 剥出来当 `--effort`，但那就不是「直接跳过」了）。
2. **`auditOnComplete: true` 归入同一套参数跳过**：本版把它也放进 `skippedParams`（只跳过审计卡，任务照派 Freehand），和其它跳过参数一起进那**一句**黄色提示与工具返回。**推荐统一进一套机制**，不多造一类特殊提示。
