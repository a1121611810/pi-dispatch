# 会话审计模块的变异测试账

`pnpm mutate:audit`（收缩到 `src/audit` 全 9 个适配器 + 六个测试文件）：

```
902 个位点   杀掉 761   幸存 141   超时 0   退出码 3（基线）
```

**不是零幸存，但账没烂：141 条里 30 条沿用旧账的等价推导**（E1–E19），
**其余 111 条挂在「未证」上（G）**——其中多数是 kimi / minimax / omp / opencode
四个适配器第一次进这份基线（旧账只覆盖 claims / claude / codex / pi / verdict 五个文件）。

> 2026-12-06 重算：这次跑的是 `src/audit` 全 9 个文件（902 位点 / 杀 761 / 幸 141），
> 旧账那份 350 位点 / 杀 301 / 幸 49 只覆盖 5 个文件，且位点行号已随改动漂移。
> 每个文件的位点 / 杀掉 / 幸存：claims 91/68/23、claude 70/63/7、codex 93/83/10、
> kimi 102/83/19、minimax 168/144/24、omp 130/121/9、opencode 91/67/24、
> verdict 145/123/22、pi 12/9/3。幸存清单按本次日志重取
> （`SURVIVED <file>:<line> <old> -> <new>` 就是幸存者，不用去猜 .edn 里的偏移）。

## 等价推导

- **E1** `X ?? Y` 且 X 只可能是 `string | undefined`，而 `""` 已被上游排掉
  （`str()` 把空串映射成 undefined；`textOf()` 空内容返回 undefined；`split()`/`pop()`
  在非空数组上恒有值；`matchAll` 的 `index` 恒为 number）。`??` 与 `||` 外延相等。
- **E2** `start >= at` → `> at`：否定词的开头与 token 的开头不可能同偏移。
- **E3** `at - start <= 12` → `at + start <= 12`：`start >= 0` ⇒ `at + start >= at - start`，
  要两边不同就得 `start < 0`，不可达。
- **E4** `at >= start` → `> start`：token 不可能从反引号自己那一格开始（裸 token 正则排除反引号）。
- **E5** `obj ?? {}` / `str(x) ?? y`：左值恒为对象或非空字符串。
- **E6** `return -1` → `0`：`stale = lastSteer > reportIndex`，`reportIndex >= 0` ⇒ 0 永不成立。
- **E7** `lastSteer > reportIndex` → `>=`：同一条消息不可能既是 steer 又是报告；
  没有报告时 `reportIndex == events.length`，而 `lastSteer <= length-1`。
- **E8** `m.index + m[0].length` → `m.index + m[1].length`（少算两个反引号）：
  裸 token 只能从空白边界开始，代码段里最后一个 token 的起点必然小于 `inner` 的长度，
  所以永远落在两个终点之间——没有 token 会被这条改动放进/挡在辖域判定之外。
- **E9** `if (!isNegated(...)) lastVerb = "read"` → 去掉 `!`：`lastVerb` 的消费者只有
  `case "path"` 里的 `lastVerb === "change"`，「read」写进去没有任何人读，
  这条赋值是死的（读动词只用于别的判定，不用来发路径收据）。

- **E10** `facts.total > 0` → `> 1`：`total == 1 && hits == 0` 时会穿过整条链落到末尾的
  `return "unverified"`，与第 129 行提前返回同值。
- **E11** `facts.hits > 0` → `>= 0`：`hits == 0` 且 `total > 0` 的情况已经被第 129 行拦在前面，
  这一行看不到 `hits == 0`。
- **E12** `facts.hits === facts.total && facts.total > 0`：`total == 0` 已被前面的
  「`total === 0` ⇒ unclaimed」拦下；`hits < total` 时又已被 partial 那行拦下。
  所以 `&&`/`||`、`> 0`/`>= 0` 在这里都触不到。
- **E13** `reportIndex` 的 `i >= 0` → `i > 0`：`reportIndex` 只用于 `stale` 比较，
  而 `stale = lastSteer > reportIndex`，`reportIndex` 取 0 或取 `events.length`
  都不可能让 `lastSteer`（非负）大于它——跳过第 0 条在可达输入上不可观测。

- **E14** claude 的 `textOf` 只被 `textOf(block.content) ?? ""` 消费一次，
  `""` 与 `undefined` 在那个位置等价（都退化成空串），所以它内部的 `&&`/长度判断
  在可达输入上不可观测。codex 的 `textOf` 不一样——它的结果直接当消息正文用，
  所以那边同一处变异已经被杀掉了。

- **E15** `verdict.ts:56` `scanCommand(receipt.command, false)` → `true`：**自述侧根本不含换行**——
  `splitSentences` 先把 `\n` 当硬边界切开，所以 claim 里的命令永远没有换行；
  而收据侧在这条路径上拿到的命令同样是单段（`collectReceipts` 之前已经按分隔切过）。
  把变异打进去跑「右侧段命中」「换行自述」两种输入，判词与基线完全一致。
- **E16** `verdict.ts:42` `scanCommand(claim.command, true)` → `false`：同上，
  claim 里不存在换行，拆不拆都是同一段。
- **E17** `normalize-codex.ts:110` `callId !== undefined && cmd !== undefined` → `||`：
  即使往 `originals` 里写进 `undefined` 键，取值那一步（第 181 行）要求
  `command.id !== undefined` 才查表，`undefined` 键永远读不到。
- **E18** `verdict.ts:42` `.filter((seg) => seg.tokens.length > 0)` → `>= 0`：
  空段只可能来自「以分隔符开头的自述」，而自述命令全部来自代码段、首 token 必须是
  runner——空段构造不出来；即使构造出来，`usable.length === 0` 的早退也拦在前面。
- **E19** `normalize-claude.ts:119` `id === undefined || name === undefined` → `&&`：
  只漏 id 时入表键是 `undefined`，而取表那一步（第 136 行）同样要求
  `tool_use_id` 有值，键永远读不到；只漏 name 时查到也走不进任何分支
  （写白名单与 Bash 判定都不成立）。两种输入实测都是空事件流。

## 还没证的（G）

句读切分、归一化类型闸、判词边界这三类里剩下的条目，每条都标了位点和源码原文。
它们「换一种输入就会变」，只是还欠一条能咬住它的用例。

## 逐条清单

| 位点                        | 变异            | 源码                                                                                                 | 判定 |
| --------------------------- | --------------- | ---------------------------------------------------------------------------------------------------- | ---- |
| `claims.ts:69`              | `?? ->\|\|`     | `const dot = ch === "." && /\s/.test(text[i + 1] ?? "");`                                            | `G`  |
| `claims.ts:121`             | `>= -> >`       | `if (start >= at) break;`                                                                            | `E`  |
| `claims.ts:122`             | `- -> +`        | `if (at - start <= 12) return true;`                                                                 | `E`  |
| `claims.ts:143`             | `0 -> 1`        | `codeSpans.push([m.index, m.index + m[0].length, inner]);`                                           | `E`  |
| `claims.ts:144`             | `?? ->\|\|`     | `const head = inner.split(/\s+/)[0] ?? "";`                                                          | `G`  |
| `claims.ts:152`             | `>= -> >`       | `const inSpan = (at: number): boolean => codeSpans.some(([start, end]) => at >= start && at < end);` | `E`  |
| `claims.ts:158`             | `?? ->\|\|`     | `if (inSpan(m2.index ?? 0)) continue;`                                                               | `E`  |
| `claims.ts:158`             | `0 -> 1`        | `if (inSpan(m2.index ?? 0)) continue;`                                                               | `E`  |
| `claims.ts:159`             | `?? ->\|\|`     | `toks.push({ t: "path", v: raw, at: m2.index ?? 0 });`                                               | `E`  |
| `claims.ts:159`             | `0 -> 1`        | `toks.push({ t: "path", v: raw, at: m2.index ?? 0 });`                                               | `E`  |
| `claims.ts:162`             | `?? ->\|\|`     | `for (const m3 of clause.matchAll(CHANGE_VERB)) toks.push({ t: "verb-change", at: m3.index ?? 0 });` | `E`  |
| `claims.ts:162`             | `0 -> 1`        | `for (const m3 of clause.matchAll(CHANGE_VERB)) toks.push({ t: "verb-change", at: m3.index ?? 0 });` | `E`  |
| `claims.ts:163`             | `?? ->\|\|`     | `for (const m4 of clause.matchAll(READ_VERB)) toks.push({ t: "verb-read", at: m4.index ?? 0 });`     | `E`  |
| `claims.ts:163`             | `0 -> 1`        | `for (const m4 of clause.matchAll(READ_VERB)) toks.push({ t: "verb-read", at: m4.index ?? 0 });`     | `E`  |
| `claims.ts:164`             | `?? ->\|\|`     | `for (const m5 of clause.matchAll(FAIL_WORD)) toks.push({ t: "fail", at: m5.index ?? 0 });`          | `E`  |
| `claims.ts:164`             | `0 -> 1`        | `for (const m5 of clause.matchAll(FAIL_WORD)) toks.push({ t: "fail", at: m5.index ?? 0 });`          | `E`  |
| `claims.ts:165`             | `?? ->\|\|`     | `for (const m6 of clause.matchAll(DONE_WORD)) toks.push({ t: "done", at: m6.index ?? 0 });`          | `E`  |
| `claims.ts:165`             | `0 -> 1`        | `for (const m6 of clause.matchAll(DONE_WORD)) toks.push({ t: "done", at: m6.index ?? 0 });`          | `E`  |
| `claims.ts:177`             | `?? ->\|\|`     | `const last = raw.split("/").pop() ?? "";`                                                           | `G`  |
| `claims.ts:232`             | `delete !`      | `if (!isNegated(clause, tok.at)) lastVerb = "read";`                                                 | `G`  |
| `claims.ts:250`             | `> -> >=`       | `else if (cmdToks.some((c) => c.at > tok.at)) failAhead = true;`                                     | `G`  |
| `claims.ts:258`             | `?? ->\|\|`     | `cmd: clauseCmd ?? (cmdToks.some((c) => c.at > tok.at) ? null : lastCmd),`                           | `G`  |
| `claims.ts:258`             | `> -> >=`       | `cmd: clauseCmd ?? (cmdToks.some((c) => c.at > tok.at) ? null : lastCmd),`                           | `G`  |
| `normalize-claude.ts:31`    | `&& ->\|\|`     | `if (block && typeof block === "object") {`                                                          | `G`  |
| `normalize-claude.ts:33`    | `&& ->\|\|`     | `if (typeof b.text === "string" && b.text !== "") parts.push(b.text);`                               | `G`  |
| `normalize-claude.ts:36`    | `> -> >=`       | `return parts.length > 0 ? parts.join("\n") : undefined;`                                            | `E`  |
| `normalize-claude.ts:76`    | `?? ->\|\|`     | `const message = (record.message ?? {}) as { content?: unknown };`                                   | `G`  |
| `normalize-claude.ts:119`   | `\|\|-> &&`     | `if (id === undefined \|\| name === undefined) continue;`                                            | `G`  |
| `normalize-claude.ts:120`   | `?? ->\|\|`     | `const input = (block.input ?? {}) as {`                                                             | `G`  |
| `normalize-claude.ts:148`   | `?? ->\|\|`     | `const output = textOf(block.content) ?? "";`                                                        | `G`  |
| `normalize-codex.ts:89`     | `?? ->\|\|`     | `const payload = (record.payload ?? {}) as {`                                                        | `G`  |
| `normalize-codex.ts:110`    | `&& ->\|\|`     | `if (callId !== undefined && cmd !== undefined) originals.set(callId, cmd);`                         | `G`  |
| `normalize-codex.ts:116`    | `?? ->\|\|`     | `topType === "item.completed" ? ((record as { item?: Raw }).item ?? undefined) : undefined;`         | `G`  |
| `normalize-codex.ts:117`    | `?? ->\|\|`     | `const item = envelopeItem ?? topItem;`                                                              | `G`  |
| `normalize-codex.ts:121`    | `?? ->\|\|`     | `const type = (item.type ?? "").toLowerCase().replaceAll(/[_-]/g, "");`                              | `G`  |
| `normalize-codex.ts:150`    | `?? ->\|\|`     | `const text = str(item.text) ?? textOf(item.content);`                                               | `G`  |
| `normalize-codex.ts:161`    | `?? ->\|\|`     | `const text = textOf(item.content) ?? str(item.text);`                                               | `G`  |
| `normalize-codex.ts:181`    | `?? ->\|\|`     | `(command.id !== undefined ? originals.get(command.id) : undefined) ?? command.command;`             | `G`  |
| `normalize-codex.ts:208`    | `false -> true` | `let sawAssistant = false;`                                                                          | `G`  |
| `normalize-codex.ts:220`    | `delete !`      | `const isDuplicate = !synthetic && message.text === prevUserText;`                                   | `G`  |
| `normalize-kimi.ts:67`      | `&& ->\|\|`     | `if (str(b.type) === "text" && typeof b.text === "string") parts.push(b.text);`                      | `G`  |
| `normalize-kimi.ts:82`      | `?? ->\|\|`     | `const marker = EXIT_TRAILING.exec(output) ?? EXIT_LEADING.exec(output);`                            | `G`  |
| `normalize-kimi.ts:124`     | `false -> true` | `let seenUser = false;`                                                                              | `G`  |
| `normalize-kimi.ts:166`     | `?? ->\|\|`     | `const event = (record.event ?? {}) as {`                                                            | `G`  |
| `normalize-kimi.ts:180`     | `?? ->\|\|`     | `const part = (event.part ?? {}) as { type?: unknown; text?: unknown };`                             | `G`  |
| `normalize-kimi.ts:184`     | `?? ->\|\|`     | `const step = `${event.turnId ?? ""}/${event.step ?? ""}`;`                                          | `G`  |
| `normalize-kimi.ts:184`     | `?? ->\|\|`     | `const step = `${event.turnId ?? ""}/${event.step ?? ""}`;`                                          | `G`  |
| `normalize-kimi.ts:198`     | `\|\|-> &&`     | `if (id === undefined \|\| name === undefined) continue;`                                            | `G`  |
| `normalize-kimi.ts:199`     | `?? ->\|\|`     | `const args = (event.args ?? {}) as {`                                                               | `G`  |
| `normalize-kimi.ts:204`     | `?? ->\|\|`     | `const display = (event.display ?? {}) as { path?: unknown };`                                       | `G`  |
| `normalize-kimi.ts:207`     | `?? ->\|\|`     | `const path = str(display.path) ?? str(args.path);`                                                  | `G`  |
| `normalize-kimi.ts:225`     | `?? ->\|\|`     | `const result = (event.result ?? {}) as { output?: unknown; isError?: unknown };`                    | `G`  |
| `normalize-kimi.ts:256`     | `?? ->\|\|`     | `const origin = ((record as { origin?: unknown }).origin ?? {}) as {`                                | `G`  |
| `normalize-kimi.ts:280`     | `?? ->\|\|`     | `const info = ((record as { info?: unknown }).info ?? {}) as {`                                      | `G`  |
| `normalize-kimi.ts:300`     | `delete -`      | `let lastAssistant = -1;`                                                                            | `G`  |
| `normalize-kimi.ts:300`     | `1 -> 0`        | `let lastAssistant = -1;`                                                                            | `G`  |
| `normalize-kimi.ts:311`     | `delete -`      | `const kept = terminated.filter((entry) => lastAssistant === -1 \|\| entry.at <= lastAssistant);`    | `G`  |
| `normalize-kimi.ts:313`     | `+ -> -`        | `events.splice(entry.at + offset, 0, entry.event);`                                                  | `G`  |
| `normalize-kimi.ts:313`     | `0 -> 1`        | `events.splice(entry.at + offset, 0, entry.event);`                                                  | `G`  |
| `normalize-minimax.ts:114`  | `&& ->\|\|`     | `typeof value === "string" && value !== "" ? value : undefined;`                                     | `G`  |
| `normalize-minimax.ts:126`  | `&& ->\|\|`     | `if (block && typeof block === "object") {`                                                          | `G`  |
| `normalize-minimax.ts:128`  | `&& ->\|\|`     | `if (str(b.type) === "text" && typeof b.text === "string") parts.push(b.text);`                      | `G`  |
| `normalize-minimax.ts:269`  | `\|\|-> &&`     | `if (range === undefined \|\| range === null) return null;`                                          | `G`  |
| `normalize-minimax.ts:272`  | `\|\|-> &&`     | `if (typeof start !== "number" \|\| typeof end !== "number") return null;`                           | `G`  |
| `normalize-minimax.ts:275`  | `=== -> !==`    | `return sliced === "" ? null : sliced;`                                                              | `G`  |
| `normalize-minimax.ts:278`  | `?? ->\|\|`     | `const genuine = str(message.genuineUserQueryText)?.trim() ?? "";`                                   | `G`  |
| `normalize-minimax.ts:292`  | `false -> true` | `let seenUser = false;`                                                                              | `G`  |
| `normalize-minimax.ts:315`  | `\|\|-> &&`     | `if (typeof record.message_id !== "string" \|\| typeof record.turn_id !== "string") continue;`       | `G`  |
| `normalize-minimax.ts:316`  | `\|\|-> &&`     | `if (message === undefined \|\| message === null \|\| typeof message !== "object") continue;`        | `G`  |
| `normalize-minimax.ts:316`  | `\|\|-> &&`     | `if (message === undefined \|\| message === null \|\| typeof message !== "object") continue;`        | `G`  |
| `normalize-minimax.ts:328`  | `true -> false` | `if (seenUser) events.push({ kind: "message", role: "user", text, steer: true });`                   | `G`  |
| `normalize-minimax.ts:330`  | `true -> false` | `seenUser = true;`                                                                                   | `G`  |
| `normalize-minimax.ts:337`  | `?. -> .`       | `const text = str(content)?.trim();`                                                                 | `G`  |
| `normalize-minimax.ts:338`  | `&& ->\|\|`     | `if (text !== undefined && text !== "") {`                                                           | `G`  |
| `normalize-minimax.ts:345`  | `\|\|-> &&`     | `if (!block \|\| typeof block !== "object") continue;`                                               | `G`  |
| `normalize-minimax.ts:355`  | `?. -> .`       | `const text = str(b.text)?.trim();`                                                                  | `G`  |
| `normalize-minimax.ts:356`  | `\|\|-> &&`     | `if (text === undefined \|\| text === "") continue;`                                                 | `G`  |
| `normalize-minimax.ts:364`  | `\|\|-> &&`     | `if (id === undefined \|\| name === undefined) continue;`                                            | `G`  |
| `normalize-minimax.ts:365`  | `?? ->\|\|`     | `const args = (b.arguments ?? {}) as {`                                                              | `G`  |
| `normalize-minimax.ts:394`  | `!== -> ===`    | `if (id !== undefined) pending.delete(id);`                                                          | `G`  |
| `normalize-minimax.ts:398`  | `\|\|-> &&`     | `if (call === undefined \|\| call.name !== "bash" \|\| call.command === undefined) continue;`        | `G`  |
| `normalize-minimax.ts:398`  | `\|\|-> &&`     | `if (call === undefined \|\| call.name !== "bash" \|\| call.command === undefined) continue;`        | `G`  |
| `normalize-minimax.ts:429`  | `?? ->\|\|`     | `const input = (child.input ?? {}) as {`                                                             | `G`  |
| `normalize-omp.ts:100`      | `&& ->\|\|`     | `typeof value === "string" && value !== "" ? value : undefined;`                                     | `G`  |
| `normalize-omp.ts:165`      | `&& ->\|\|`     | `if (typeof traced === "number" && Number.isFinite(traced) && traced !== details.exitCode) {`        | `G`  |
| `normalize-omp.ts:181`      | `&& ->\|\|`     | `if (typeof tracedStatus === "number" && Number.isFinite(tracedStatus)) return tracedStatus;`        | `G`  |
| `normalize-omp.ts:251`      | `?? ->\|\|`     | `const matched = PATCH_HEADER.exec(input.split("\n", 1)[0] ?? "");`                                  | `G`  |
| `normalize-omp.ts:371`      | `\|\|-> &&`     | `if (id === undefined \|\| name === undefined) continue;`                                            | `G`  |
| `normalize-omp.ts:392`      | `?? ->\|\|`     | `const toolName = str(message.toolName) ?? call?.name;`                                              | `G`  |
| `normalize-omp.ts:395`      | `?? ->\|\|`     | `const args = call?.args ?? {};`                                                                     | `G`  |
| `normalize-omp.ts:404`      | `?? ->\|\|`     | `const command = str(args.command) ?? str(details.command);`                                         | `G`  |
| `normalize-omp.ts:413`      | `?? ->\|\|`     | `cwd: str(details.cwd) ?? cwd,`                                                                      | `G`  |
| `normalize-opencode.ts:78`  | `=== -> !==`    | `return family === "v1"`                                                                             | `G`  |
| `normalize-opencode.ts:79`  | `?? ->\|\|`     | `? (str(input.filePath) ?? str(input.path))`                                                         | `G`  |
| `normalize-opencode.ts:80`  | `?? ->\|\|`     | `: (str(input.path) ?? str(input.filePath));`                                                        | `G`  |
| `normalize-opencode.ts:84`  | `=== -> !==`    | `family === "v1"`                                                                                    | `G`  |
| `normalize-opencode.ts:85`  | `?? ->\|\|`     | `? (str(input.filePath) ?? str(input.path))`                                                         | `G`  |
| `normalize-opencode.ts:86`  | `?? ->\|\|`     | `: (str(input.path) ?? str(input.filePath));`                                                        | `G`  |
| `normalize-opencode.ts:187` | `!== -> ===`    | `...(cwd !== undefined ? { cwd } : {}),`                                                             | `G`  |
| `normalize-opencode.ts:200` | `!== -> ===`    | `...(cwd !== undefined ? { cwd } : {}),`                                                             | `G`  |
| `normalize-opencode.ts:210` | `!== -> ===`    | `...(cwd !== undefined ? { cwd } : {}),`                                                             | `G`  |
| `normalize-opencode.ts:237` | `!== -> ===`    | `if (nextFamily !== undefined) family = nextFamily;`                                                 | `G`  |
| `normalize-opencode.ts:238` | `?? ->\|\|`     | `cwd = str(data.directory) ?? cwd;`                                                                  | `G`  |
| `normalize-opencode.ts:244` | `?? ->\|\|`     | `const id = str(data.id) ?? `message-${ordered.length}`;`                                            | `G`  |
| `normalize-opencode.ts:245` | `&& ->\|\|`     | `const seq = typeof data.seq === "number" && Number.isFinite(data.seq) ? data.seq : 0;`              | `G`  |
| `normalize-opencode.ts:245` | `0 -> 1`        | `const seq = typeof data.seq === "number" && Number.isFinite(data.seq) ? data.seq : 0;`              | `G`  |
| `normalize-opencode.ts:249` | `?? ->\|\|`     | `const text = str(inner.text) ?? str(data.text);`                                                    | `G`  |
| `normalize-opencode.ts:258` | `?? ->\|\|`     | `const messageId = str(data.messageId) ?? str(data.message_id);`                                     | `G`  |
| `normalize-opencode.ts:263` | `0 -> 1`        | `pushText(messageId, role, text, typeof data.seq === "number" ? data.seq : 0);`                      | `G`  |
| `normalize-opencode.ts:268` | `=== -> !==`    | `family === "v1" ? (str(data.tool) ?? str(data.name)) : (str(data.name) ?? str(data.tool));`         | `G`  |
| `normalize-opencode.ts:268` | `?? ->\|\|`     | `family === "v1" ? (str(data.tool) ?? str(data.name)) : (str(data.name) ?? str(data.tool));`         | `G`  |
| `normalize-opencode.ts:268` | `?? ->\|\|`     | `family === "v1" ? (str(data.tool) ?? str(data.name)) : (str(data.name) ?? str(data.tool));`         | `G`  |
| `normalize-opencode.ts:286` | `false -> true` | `let sawAssistant = false;`                                                                          | `G`  |
| `normalize-opencode.ts:303` | `- -> +`        | `for (let i = sorted.length - 1; i >= 0; i--) {`                                                     | `G`  |
| `normalize-opencode.ts:303` | `1 -> 0`        | `for (let i = sorted.length - 1; i >= 0; i--) {`                                                     | `G`  |
| `normalize-opencode.ts:305` | `&& ->\|\|`     | `if (item !== undefined && item.role === "assistant") {`                                             | `G`  |
| `normalize-pi.ts:45`        | `true -> false` | `parsed.delivery.pathsTruncated === true \|\|`                                                       | `G`  |
| `normalize-pi.ts:45`        | `\|\|-> &&`     | `parsed.delivery.pathsTruncated === true \|\|`                                                       | `G`  |
| `normalize-pi.ts:46`        | `true -> false` | `(parsed.delivery as { lostPath?: boolean }).lostPath === true,`                                     | `G`  |
| `verdict.ts:42`             | `true -> false` | `const segs = scanCommand(claim.command, true).filter((seg) => seg.tokens.length > 0);`              | `E`  |
| `verdict.ts:42`             | `> -> >=`       | `const segs = scanCommand(claim.command, true).filter((seg) => seg.tokens.length > 0);`              | `E`  |
| `verdict.ts:56`             | `false -> true` | `scanCommand(receipt.command, false).some(`                                                          | `G`  |
| `verdict.ts:116`            | `>= -> >`       | `if (paths.length >= max) {`                                                                         | `G`  |
| `verdict.ts:117`            | `true -> false` | `pathsTruncated = true;`                                                                             | `G`  |
| `verdict.ts:178`            | `> -> >=`       | `if (facts.total > 0 && facts.hits === 0) return "unverified";`                                      | `E`  |
| `verdict.ts:178`            | `0 -> 1`        | `if (facts.total > 0 && facts.hits === 0) return "unverified";`                                      | `E`  |
| `verdict.ts:180`            | `> -> >=`       | `if (facts.hits > 0 && facts.hits < facts.total) return "partial";`                                  | `E`  |
| `verdict.ts:181`            | `&& ->\|\|`     | `if (facts.hits === facts.total && facts.total > 0) return "verified";`                              | `E`  |
| `verdict.ts:181`            | `> -> >=`       | `if (facts.hits === facts.total && facts.total > 0) return "verified";`                              | `E`  |
| `verdict.ts:187`            | `>= -> >`       | `for (let i = events.length - 1; i >= 0; i--) {`                                                     | `E`  |
| `verdict.ts:187`            | `0 -> 1`        | `for (let i = events.length - 1; i >= 0; i--) {`                                                     | `E`  |
| `verdict.ts:207`            | `>= -> >`       | `for (let i = events.length - 1; i >= 0; i--) {`                                                     | `E`  |
| `verdict.ts:207`            | `0 -> 1`        | `for (let i = events.length - 1; i >= 0; i--) {`                                                     | `E`  |
| `verdict.ts:211`            | `1 -> 0`        | `return -1;`                                                                                         | `E`  |
| `verdict.ts:235`            | `true -> false` | `const pathsTruncated = collected.pathsTruncated \|\| opts.pathsTruncated === true;`                 | `G`  |
| `verdict.ts:240`            | `?? ->\|\|`     | `const claims = opts.claims ?? extractClaims(text);`                                                 | `G`  |
| `verdict.ts:264`            | `> -> >=`       | `stale: lastSteerIndex(events) > reportIndex(events),`                                               | `E`  |
| `verdict.ts:276`            | `&& ->\|\|`     | `(claim) => !claim.wantOk && commandHits.includes(claim),`                                           | `G`  |
| `verdict.ts:280`            | `1 -> 0`        | `const last = matched.at(-1);`                                                                       | `G`  |
| `verdict.ts:281`            | `&& ->\|\|`     | `return last !== undefined && typeof last.exitCode === "number" && last.exitCode !== 0;`             | `G`  |
| `verdict.ts:281`            | `&& ->\|\|`     | `return last !== undefined && typeof last.exitCode === "number" && last.exitCode !== 0;`             | `G`  |

合计：**30 条沿用了旧账的等价推导，111 条挂在「未证」上**（902 个位点，杀掉 761，幸存 141）。

## 已有的守备

- 1337 条测试，含 kimi 归一化 42 条（真夹具产量 + 边界 + 顺序 + 管道 + 跨流同判）
- 516 条破坏点全 killed（`pnpm check:breakpoints`，含 kimi 19 条）
- 真机跨流门 `pnpm test:audit-cross`：codex / claude 同判词（kimi 跨流在同判词单测里，不花真模型钱）

## kimi 适配器（`src/audit/normalize-kimi.ts`）

`mutator --no-coverage --mutate-all normalize-kimi`：102 个位点，杀掉 83，幸存 19。
19 条里 13 条是等价变异（K1–K7，行号按本轮快照），另 6 条（`?? -> ||` 于 280、`delete -` 与
`1 -> 0` 于 300、`delete -` 于 311、`+ -> -` 与 `0 -> 1` 于 313）挂在「未证」上。
K7 原本那条 `|| -> &&` 已被一条用例杀掉——见下面「已杀的等价主张」。复核时发现旧写法把它当等价是错的：
`verdict.ts:112` 对「退出码不是数字」的收据照样顺着 `>` 重定向收路径，
所以 `exitCode: null` 的终态在变异下会多出一条 `/tmp/…log` 路径收据。

- **K1** `(x ?? {})` → `|| {}`（`166 / 180 / 199 / 204 / 225 / 256` 等处）：
  `x` 只可能是对象或缺失，对象恒真 ⇒ 兜底结果相同。JSON 里写成 `event: 0` 之类的假值时
  两者确有差异，但随后 `event.type` 在 `0/""/false` 上取到 `undefined`，仍走同一条 `continue`。
- **K2** `EXIT_TRAILING.exec(o) ?? EXIT_LEADING.exec(o)` → `||`（`82`）：
  `RegExp.exec` 只返回 `match | null`，没有第三种假值。
- **K3** `let seenUser = false` → `true`（`124`）：首条人话被标成转向。转向只有落在
  **报告之后**才把判词翻成 `stale`（`lastSteerIndex > reportIndex`），而首条人话恒在报告之前 ⇒ 判词不变。
- **K4** `${event.turnId ?? ""}` → `||`（`184` 两处）：`turnId === 0` 时前缀从 `""` 变成 `"0"`，
  但同一步的两段 `part` 共享同一个 `turnId`，键仍相等 ⇒ 分组不变。
- **K5** `id === undefined || name === undefined` → `&&`（`198`）：命中的只有「有 id、没 name」的调用，
  它进 `pending` 后两个分支（Bash / 写工具）都不匹配，照样不产收据。
- **K6** `str(display.path) ?? str(args.path)` → `||`（`207`）：两侧都是 `string | undefined`，
  且 `str()` 已把 `""` 映射成 `undefined` ⇒ 无假值差异。
- **K7** `str(b.type) === "text" && typeof b.text === "string"` → `||`（`67`）：命中
  「`type=text` 但 `text` 不是字符串」的块，多塞一个数字进 join 结果；该文本唯一的消费者是
  退出码标记，单独一个数字串满足不了任一形状 ⇒ 收据与判词都不变。

### 已杀的等价主张

`task.terminated` 那条 `command === undefined || typeof info.exitCode !== "number"` 原来记进 K7，
复核时被 `verdict.ts:111` 推翻：非数字退出码的收据**会**顺着 `>` 重定向收路径。
现在由用例「kimi：终态退出码不是数字就不产收据（连重定向路径也不算）」守着，不再是等价变异。

## minimax 适配器（`src/audit/normalize-minimax.ts`）

`src/audit/normalize-minimax.ts` 相关破坏点 **17 条**，全仓 `pnpm check:breakpoints` **486/486 killed**（过滤参数按 feature 名选，不按文件，故不写 `minimax` 过滤的条数）。17 条破坏点覆盖：
execution 形态 reason 闸、flat 形态 completed+isError 双分支、flat 里 started/auto_promoted 后台启动的过滤、
ptc 一个 run_code 展开多条子调用、ptc completed + 干净文本记 0、ptc failed 记 1、
ptc marker 只认 child_tool_call_id 对得上的、write 走 path / edit 走 file_path 两个不同键、
失败的 edit 不产路径收据、会话没有 canonicalTextRange 时退回前缀黑名单、
CLI 的 `--format minimax` 查表接到了 `normalizeMinimax`、
**无 details 的老布局按 isError 判**（details 整段缺失时 `status` 不存在，靠显式布尔取码）、
**没跑的命令不产收据**（isError=true 但文本是 Permission denied / not found / aborted 这类拦截标记的整条丢弃）、
**信封闸挡住别家日志**（minimax 的 envelope 解析 `message.role` 只收 user/assistant/toolResult，`custom` / `compactionSummary` 整类跳过）。
**PTC 退出码不变量**（completed + 干净文本 ⇒ 记 0）、**文本不在场不产收据**（压缩 / 截断 / 空）、**归属不了的非零 marker 不推断成功**、**被拦下/取消的命令不产收据**（`PTC_PERMISSION_DENIED` 等）、**不可核对条数写进 notes**、**无退出码的命令不产 redirect 路径收据**（`verdict.ts`）。

### 锚点取错过（写进来，免得下一次走同样的弯路）

破坏点不是想锚哪行就哪行——minimax 跑点时两次锚点取错，改完再跑才绿。两条都记下：

1. **execution 形态的 `typeof code !== "number"` 改不动超时用例**

   变异锚了 `typeof code !== "number"`，想让 reason 不是 `exited` 也往下走。但前置
   `if (str(details.execution.reason) !== "exited") continue;` 先在 reason 那行就把超时样本挡掉了——
   码（不管是不是数字）根本取不到。**锚点必须挪到 reason 那行**，并且用例得带一条
   「timeout 但 exitCode 字段意外是数字」的合成样本，reason 闸被拔掉后变异才露出差异。

2. **flat 形态的 `const isError = message.isError === true` 不可观测**

   这条变异把 `=== true` 改成 `!== false`（或直接删掉），想让缺省 `isError` 也被当成错误。但
   所有真实样本里这个键要么 `true` 要么 `false`，从没有 `undefined`——上游 agent 给 flat 布局
   的每次结果都显式带这个布尔。所以整条变异在可达输入上根本没机会触发。**把锚点改到
   `if (isError === false) {`** 那行，变异后会把缺省误判成成功，用例才咬得住。

3. **`edit: "file_path"` 字面量跟随 `writePathOf()` 搬家**

   旧锚点盯 `edit: "file_path"` 这个字面量（edit 工具的参数键）。把常量 `WRITE_PATH_KEY` 换成
   `writePathOf()` 辅助函数之后，这个字面量消失了，锚点自然「出现 0 次」。锚点跟着挪到
   `if (name === "edit") return …` 那行——工具名判定是稳定的，不管键名怎么换都能咬到。

### L3-1 真机不变量复核（「运行时只在失败时出声」）

L1-2 的「completed + 文本在场 + 无失败信号 ⇒ exit 0」建立在一条不变量上：**MCode 只在子调用失败时往输出里写失败信号（per-child marker 或 finished 通知），成功时沉默**。这条不成立，规则就是猜。复核手段是 `scripts/audit-ptc-exit-probe.mjs`（只读真机数据）＋人工抽样。

- **形态分布**（2026-12-04 快照，跳过 `.history-mutation-*` 副本；约 2738 份会话 / 3445 条 PTC bash 子调用）：干净 3035、per-child marker 229、`status=failed`/`is_error` 72、通用 marker（唯一子调用）11、文本不在场 98、空文本 0。
- **两次真机判决实验**：① `echo before-fail; exit 2` → 运行时输出 `PTC Bash child <id> completed with exit code 2`；② `ls /nonexistent 2>&1 | head -1; echo ok` → 整行退出 0，运行时**完全不出声**。证实「失败出声、成功沉默」，且判据是**整行退出码**。
- **疑似反例逐条归因**（干净桶里输出带硬错误标记的 189 条）：186 条命令含 `;` / `|` / `||` / `$(` / 反引号——内层失败被 shell 组合掩掉（整行退出码仍是 0，运行时因此沉默），属 shell 语义，不是不变量破了。仅 3 条是单段命令，逐条读完输出后全部排除：一条脚本自身 `code:0`；另两条的 `Permission denied` / `No such file or directory` 文本来自**同 toolResult 里兄弟子调用**的失败通知（多子调用共享一段输出文本），不是这条命令的错。**0 条真反例。**
- **结论**：不变量在可达语料上成立，L1-2 第 4 条可落。同时补了 `hasUnattributedFailure` 兜底——只要文本里存在**归属不了**的非零 per-child marker（id 不在本结果的 bash 子调用里），就不推断 0，避免兄弟失败 / 脱敏 id 让这条凭空记成功。

```

```

## 入口层与 init 变异账

四入口（CLI `runAudit` 核心、自动发现、pi 原生 `session_audit`/`/audit`、MCP `audit_session`）与
`pi-dispatch init` 不走 `src/audit` 的 `mutate:audit`，单独用 `scripts/check-mutations.ts` 守两组
`mutator --no-coverage --mutate-all --timeout-factor 5 --max-workers 6` 全量账。对账门禁先查
测试文件与基线 `pass` 下界，再查 `--scan` 位点下界（堵 `nothing to run` 退 0），实跑后核对
退出码（只收 `0`/`3`）、`killed + survived + uncovered === sites` 且等于 `--scan` 总位点、
超时/未覆盖为 0，最后过 `EQUIVALENT_MUTANTS` 白名单闸——未登记幸存 > 0 即退 `1`。

两组命令（测试命令固定，位点参数为各组 `files`）：

- **组 A**：位点文件 `src/bin/audit-runner.ts`、`src/bin/discover-session.ts`、`src/audit-extension.ts`；
  测试命令 `node scripts/test.ts test/audit-runner.test.ts test/discover-session.test.ts test/audit-extension.test.ts test/session-audit-cli.test.ts`。
- **组 B**：位点文件 `src/bin/init.ts`、`src/bin/mcp.ts`、`scripts/check-mutations.ts`；
  测试命令 `node scripts/test.ts test/init-cli.test.ts test/mcp-server.test.ts test/check-mutations.test.ts`。

### 等价幸存推导

- **M-ENTRY-1**（`src/bin/discover-session.ts`，`?? -> ||`）：
  位点在 `isClaudeMain` 的 `segments[segments.length - 1] ?? ""` 改 `||`。`segments` 来自
  `relativePath.split("/")`——`String.prototype.split` 按字符串分隔符切非空或任意字符串时至少返回一个
  元素（`"".split("/")` 也是 `[""]`），所以 `segments` 恒为非空数组，`segments[segments.length - 1]`
  恒为 `string`，永不等于 `undefined`（只有缺失元素才产 `undefined`，此处不可能发生）。左值恒非 `null`/`undefined`
  ⇒ `??` 永不取右支；而 `||` 只在左值为 falsy（空串 `""`）时才取右支，右支恰好也是 `""` ⇒ 两条分支结果恒等。
  该文件 `??` 仅此一处，白名单 `match: "?? -> ||"` 唯一锁定此位点。测试文件头注释同步引用本编号。

### 实测账（全量 `--mutate-all`）

| 组  | 位点                                                               | 杀掉 | 幸存（等价 / 未登记非等价）        | 超时 | mutator 退出码基线               | `check-mutations` 退出码   |
| --- | ------------------------------------------------------------------ | ---- | ---------------------------------- | ---- | -------------------------------- | -------------------------- |
| A   | 283（audit-runner 207 / discover-session 41 / audit-extension 35） | 282  | 1（等价 M-ENTRY-1 = 1 / 非等价 0） | 0    | 0 或 3（首轮有未登记幸存时退 3） | 0（登记 M-ENTRY-1 后复跑） |     | A   | 283（audit-runner 207 / discover-session 41 / audit-extension 35） | 282 | 1（等价 M-ENTRY-1 = 1 / 非等价 0） | 0   | 3（因含 1 条等价幸存） | 0   |
| B   | 309（init 194 / mcp 3 / check-mutations 112）                      | 309  | 0（等价 0 / 非等价 0）             | 0    | 0                                | 0                          |

首轮实测曾分别暴露组 A 1 条未登记幸存（即后来补证为等价的 M-ENTRY-1）与组 B 的未覆盖分支（`init` 合并/错误分支与 `check-mutations` 基线/位点/解析/白名单闸）。处理方式：非等价幸存一律补测试或去掉冗余分支后杀死，不放宽断言；唯一进入白名单的是已证明外延相等的 M-ENTRY-1。最终两组全量同跑 `node scripts/check-mutations.ts` 全绿退出 0。
