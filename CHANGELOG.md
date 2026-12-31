# Changelog

Release notes for pi-dispatch. For records of versions before 0.7.0, see [CHANGELOG.zh-CN.md](./CHANGELOG.zh-CN.md) (Chinese).

This file follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow [Semantic Versioning](https://semver.org/).

## [0.18.0] - 2026-12-31

#### Added

- You can now route dispatches to the external Freehand runtime (`freehand -p - --json`) in beta instead of pi child agents. The switch is off by default, and model tools cannot turn it on. Run `/freehand on`, `/freehand off`, or `/freehand status` (bare `/freehand` also shows status) to override the current session without writing config; `/new`, `/resume`, and `/fork` go back to the config default. To set a persistent default, run `pi-dispatch-config set freehand.enabled true` and check it with `pi-dispatch-config validate`.
- When the switch is on and preflight passes, Freehand runs as its own process with its own config, model, login, and tool loop while pi-dispatch manages queueing, seats, worktree, timeout, stop, and receipt checks. Preflight checks the Freehand binary, config model, and local loopback port within 4 seconds. If Freehand itself is unavailable or broken, the task falls back to pi with all original parameters untouched, so protections such as strict read-only and budgets still run natively on pi. A full Freehand concurrency slot queues normally instead of falling back. If Freehand fails after starting, the task stays failed and is not re-run on pi, avoiding duplicate file edits.
- On the Freehand path, pi-dispatch skips seven unsupported optional parameters instead of switching back to pi: strict `readOnly`, `projectContext` set to `none`, `allowScripts`, `blackboard`, a valid `usageBudget`, `thinkingLevel` values with no Freehand match such as `minimal`, and a `model` ending in a pi thinking suffix like `:high`. Skipping strict read-only lets Freehand write files, and skipping a budget removes token and USD limits, so the yellow warning keeps both of those risk warnings and stays within 160 characters. Skipped names are recorded in `skippedParams`, summarized in a short note to the model, and shown to you in one warning; malformed budgets and other invalid inputs are still rejected rather than skipped.
- Freehand tasks do not support mid-run steering (`dispatch_steer` fails clearly and they are excluded from `/steer` candidates) and never auto-rework failed acceptance checks (`maxRounds` stays 0). Process exit code 0 alone does not mean completion: only a `done` result status counts as normal success, so `stopped_max_cost`, `stopped_max_turns`, or `stopped_refusal` do not pass as completed. The TUI footer shows `freehand（beta）` while the switch is on and keeps it visible during a fallback to pi.
- Two human-only slash commands read Freehand's per-turn snapshots without giving the model any tool to call them. `/freehand diff <taskId>` shows the diff of that turn rather than the current directory, accepts an optional relative path filter, and writes the full patch to a private `.patch` file whose path is printed. Passing `--now` (`/freehand diff <taskId> --now`) compares the turn-end snapshot with the current directory as it is now and labels the output as a live comparison; `.gitignore` files and paths Freehand left out stay excluded. `/freehand review [taskId]` opens a snapshot review card in one of three states: changes in N files, zero changes within snapshot coverage, or unavailable with a cleaned reason. A missing or broken snapshot is never reported as zero changes, and the card makes no `verified` claim.
- `/freehand undo <taskId>` previews restoring or removing snapshot-covered files and only executes when you pass `confirm` (or `--yes`), confirm the menu choice, or add `confirm` in a non-interactive host; it never runs on its own. It restores working-tree files only and never reverts Git commits or rewrites earlier acceptance verdicts, and gitignored files, files over 10 MB skipped by Freehand, and paths Freehand left out stay untouched. If a target file was changed after the turn, changed type, or reappeared after deletion, the whole undo is rejected with 0 files changed. A successful undo records an `undone` receipt with human source shown in `dispatch_list`, and a second undo of the same task is rejected. Undo does not reach files outside Freehand's 30-day or 100-entry snapshot retention, and commits already on a merged worktree branch stay in place.
- Passing `auditOnComplete: true` on a Freehand task now triggers a snapshot review instead of being skipped. For `succeeded` and `failed` tasks, TUI and non-Orca completion notifications append a compact snapshot summary and Orca native sessions generate a static card page, so partial changes from failed tasks are visible too, and tasks already undone are marked as undone. `canceled` and `lost` tasks skip with a short reason. Tasks that fell back to pi keep pi's normal log audit card, and opt-in stays in session memory only.

#### Fixed

- Freehand preflight budget timeouts and the stop grace period now stay active until they fire or finish instead of being released early by the runtime, so a hung preflight check times out on budget and remaining child processes get their full grace period before forced cleanup.

## [0.17.0] - 2026-12-30

#### Fixed

- `readOnly: "strict"` in `dispatch_task` now stops writes that used to get through. The strict `--tools` list no longer contains `ast_edit` (it still has `child_progress`), the child environment turns `ast_edit` off even when `astEdit.enabled` is true, and a strict child neither registers `ast_edit` nor lets it preview or write files. A `tool_call` guard in the child also blocks `edit`, `write`, and `bash` in strict mode, including nested calls from script tools; non-strict children drop an inherited strict setting and are otherwise unchanged.
- Stopping a running child now records `canceled` when it exits cleanly in response to the stop, instead of `succeeded`. This applies to manual stop, budget-limit stop, and timeout stop. If the child had already exited with code 0 before the stop arrived, the task stays `succeeded` with no leftover stop reason and is not sent another terminate signal. Cancel intent is saved with the task record, so a stop still counts as `canceled` after recovery. Records left in a stopping state whose original host is gone and that have no exit evidence are marked `lost` on restart, never `succeeded`.
- Session audits no longer let two misleading inputs pass as success. On Claude `Bash` results marked `is_error`, an `Exit code 0` or `Exit code 00` prefix no longer produces a trusted exit-code 0 receipt, while a non-zero exit code is still kept and failed edit or write calls still produce no file-change receipt. Relative file claims in a report are now resolved against the session's absolute `cwd` (`--cwd` is only a fallback) and must match a receipt path exactly after normalization, rather than matching any receipt with the same suffix; missing or non-absolute session `cwd` no longer allows suffix matches either.

## [0.16.0] - 2026-12-29

#### Added

- Child agents can call the `child_progress` tool with `title` (1 to 80 characters) and `body` (1 to 600 characters) to report a milestone, blocker, or plan change. The tool only acknowledges the call; the parent pairs the call with a successful tool result from the child log before reporting progress, so failed or unfinished calls never show up. Strict read-only mode allows the tool in `--tools`. The parent skips identical consecutive cards, keeps at least 15 seconds between cards from the same child after the first one, and caps output at 12 cards per child and 200 per session. Dropped updates never fail or stop the child. ANSI sequences and control characters other than newlines and tabs are stripped.
- In interactive `tui` sessions, the latest progress from a running child appears in a fixed area above the input box and above the dispatch status widget. Its header starts with `进展:` immediately followed by the title and an optional dimmed task label, without printing a raw task id. The body wraps to the terminal width with a two-column hanging indent and is never cut off. The card stays in that fixed area rather than also being printed in chat. It clears as soon as its task finishes or you switch sessions; the existing dispatch status panel and completion notifications behave as before.
- Progress is saved as an ordinary `dispatch:progress` custom entry in the session log and replayed in chat when you reopen or resume the session. These entries do not enter model context or start a model turn. Only interactive `tui` mode writes them; `rpc`, `print`, and `json` do not. Setting `progressUpdates` to false disables both the live fixed area and progress entries while leaving the child tool available. To turn this off globally, run `pi-dispatch-config set progressUpdates false`.

#### Changed

- Reworded the `/steer` command description and its prompts for no running task, an unknown option, and empty input, and replaced technical jargon with plain wording in the Chinese and English README prose.

## [0.15.0] - 2026-12-26

#### Added

- In Orca native sessions, a successful `/audit` that can build a static HTML card now wakes the assistant once so the normal reply shows the card inline. That wake-up can make one extra model request. When the chat visual scratch directory is missing, untrusted, or unwritable, or the audit or card pre-generation fails, `/audit` posts the existing fenced text once instead and does not wake the assistant. Usage hints stay fenced text, and `/audit clear` is a silent no-op because there is no resident panel to clear. TUI and non-Orca RPC hosts keep the existing widget, and no Orca host files are changed.
- `dispatch_task` accepts an optional `auditOnComplete` parameter, default `false`. Only when you explicitly pass `true` for a task in the current session, a `succeeded` or `failed` task with its own non-empty, untruncated log at the expected task path gets an in-process audit attached to the existing completion notification, letting the normal reply show up to 8 static cards. The opt-in stays in session memory and is not persisted or inherited on resume; ordinary and resumed tasks are not audited and their notification text is unchanged. Canceled, lost, truncated, or missing logs, and tasks past the card limit, add only a short reason to the original notification.
- `/steer` feedback in Orca native sessions uses a read-only card that displays without waking the assistant, because the host drops the usual notification; TUI and non-Orca RPC hosts keep their existing feedback. To run slash commands there, send them over the RPC `prompt` channel — sending slash text over the RPC `steer` channel does not run extension commands.

#### Fixed

- Audit cards redact whole absolute paths in log text, including paths next to CJK characters and UNC paths, before showing the card to the assistant.

## [0.14.0] - 2026-12-24

#### Added

- Four entry points for session-log auditing now share one engine. CLI `pi-dispatch audit` and `session-audit` keep their plain, card, and `--json` views. Installing the package in pi also loads the `session_audit` tool and the `/audit` command (with `/audit clear` to clear the panel). `pi-dispatch mcp` starts a stdio MCP server exposing `audit_session` for non-pi hosts, and the manual `/skill:pi-dispatch-audit` skill runs the CLI with `--plain` and reports a `来源` line naming the audited log. Inside pi, prefer native `session_audit` over MCP `audit_session`; the MCP tool marks `isError` only on exit `2`, never on an `unverified` verdict.
- `pi-dispatch init` wires up installation non-interactively: with `pi` on `PATH` it installs the pi package via `pi install` and links the CLI to that pi-managed package, and without `pi` it links to the global npm package root. It adds `~/.local/bin/pi-dispatch` so the CLI works on `PATH` (pi-managed binaries sit in pi's package bin folder, which often is not on `PATH`), and supports `--link-cli`, `--mcp`, `--skill`, `--skill-dir`, `--local`, `--dry-run`, and `--force`. `--mcp` configures 7 hosts (official `mcp add` for `pi`, `claude`, `codex`, `opencode`, and safe JSON merging for `kimi`, `minimax`, `omp`) and never writes links or configs into `_npx` cache directories.

#### Changed

- `--format` on `session-audit` and `pi-dispatch audit` is now optional and defaults to `auto`. With a file, it tries candidate formats and audits the uniquely parsed one; if several formats parse with conflicting event shapes, it exits `2` and lists the candidates to pick from with `--format`. Without a file, `auto` tries each format's newest session (except `pi`) from newest mtime to oldest until one parses. Explicit `--format` values keep their existing behavior and exit codes.

#### Fixed

- Automatic discovery of `pi-session` when `<file>` is omitted now only searches the current project's bucket under `~/.pi/agent/sessions` (from `--cwd` or the current directory) instead of the global sessions folder. A missing bucket exits `2` rather than auditing another project's newer session.

## [0.13.0] - 2026-12-24

#### Added

- Automatic session discovery when `session-audit` or `pi-dispatch audit` omits `<file>`: `--format codex|claude|pi-session|kimi|minimax|omp` picks the newest matching session under the home directory, `opencode` uses its default database with `--session latest`, and the chosen source appears as a note in the plain, card, and `--json` output. `pi-dispatch audit` passes its arguments through to the standalone `session-audit` CLI; `--format pi` without a file exits `2` and points to `--format pi-session`. Explicit paths keep the old behavior and add no source note.

## [0.12.0] - 2026-12-23

#### Added

- `pi-dispatch demo`: a zero-config first run that makes no model call and opens no network connection. It feeds two built-in sample logs to the audit engine and prints one screen comparing an honest report, whose claims match its receipts, with a report claiming a lexer edit and passing `pnpm test` when the receipts show only a parser write and `pnpm lint` (`UNVERIFIED`). `--case both|liar|honest` chooses the samples; `--theme dark|light`, `--width 48..100`, and `--color`/`--no-color` set the layout; `--json` prints the real audit results for scripts and CI. Exit code `0` on success, `2` on a usage error.
- A verdict card for `session-audit`, on by default in a terminal: a verdict banner, a ✓/✗ row for each claim and receipt, mismatch reasons, and receipts. Piped or redirected output keeps the old plain-text format. `--card` forces the card and `--plain` forces the old format; `--color`/`--no-color`, `--theme dark|light`, and `--width 48..100` control color, palette, and width; `--all` shows every claim and receipt instead of the first 8 of each. `--json` keeps its record format, and exit codes do not change. Below 48 columns the card drops its border and wraps instead of dropping the verdict. Each claim keeps its strength (`ran` vs `passed`), tool claims are checked against tool receipts, and control characters in log text are shown as escapes.
- A bundled `/dispatch` prompt, installed with the package as a pi prompt. It tells the model how to call `dispatch_task`, record `taskId`, handle rejected, synchronous, and asynchronous results, read the answer from the output when the record only gives a path, and report `deliverable` and `acceptance` from the record.

#### Changed

- A group completion claim such as `全部通过` or `both passed` now applies to every command named in the same sentence, not just the last one.
- Bad arguments to `session-audit` now name the offending option and point to `--help` and an example instead of printing the full usage; the exit code is still `2`.
- The README and the Chinese README now open with what pi-dispatch is, its benefits, and its limits. Both describe the `v0.12.0` install, demo, and `/dispatch` prompt.

#### Fixed

- Failed Claude write and edit tool calls (`is_error`) no longer count as path receipts, so a failed edit cannot verify a claim that a file was changed.

## [0.11.0] - 2026-12-22

#### Added

- Child-side `ast_edit` tool for AST-structured rewrites built on `@ast-grep/napi`. It is registered only in child processes when `astEdit.enabled` is true (default false), and its switches and caps travel from config over an environment variable. Patterns use ast-grep syntax with `$X` metavariables filled from matched nodes; an empty `out` deletes the node. Rewrites run in two stages: the first call previews without writing anything to disk (a compact per-file summary with 1–2 single-line before/after samples, line-capped and budgeted, plus `diff: true` for line-level diffs capped per file and in total), and a second call with `resolve` applies after re-running and comparing `replaced` counts (`stalePreview` refusal on mismatch). Overlapping ranges (`ambiguous`), invalid patterns (`pattern-invalid`), and broken output syntax (`parse-error`) are rejected before writing; `.gitignore`, path-escape guards, and `maxFiles` limits apply to targets. `ast_edit` calls also produce path receipts and stay available under the `strict` read-only `--tools` whitelist.
- Child-side post-write syntax gate (`writeGate.enabled`, default true), installed for `depth > 0` children and controlled over an environment variable: for `edit` and `write` it records pre-call content and parses the written file after success, rolling back to the old content (or deleting a newly created file) and marking the tool result as an error when ast-grep reports syntax errors. For `bash` it snapshots code files before the command (skipping hidden directories, `node_modules`, and `dist`, with per-file size and total file-count caps and a `truncated` flag on the snapshot), rescans after success, and rolls back new or changed code files that fail to parse while leaving unchanged files and deletions alone. Each rollback rewrites the result to `isError` with an explanation.
- Parent-run acceptance and automatic rework: after a child finishes with exit code 0 and its `doneWhen` includes at least one `verify` command, the engine itself runs those commands in a shell (no model tokens) in the task's working directory (the worktree when isolated, otherwise the project root), recording exit codes and bounded output tails as `acceptance` (`{ passed, rounds, checks }`) on the record, result, list view, and terminal notification. On failure it starts another child for the same task, worktree, and `doneWhen` with a failure-feedback block in the user message, bounded by config `acceptance.maxRounds` (default 1, range 0..3; `0` verifies without reworking).
- The TUI in-flight widget shows a short rework-round hint (`返工第N轮`) on running tasks while a rework round is in flight, backed by the `reworkRounds` record field; the final `acceptance.rounds` field keeps its own meaning.

#### Changed

- `doneWhen` now does more than receipt comparison: the receipt-based `doneWhenChecks` report is unchanged and still reports facts only, but on succeeded tasks with `verify` commands the parent verifies by execution and can automatically rework (see above). Tasks without `verify` commands, tasks without `doneWhen`, and failed children are unaffected.

## [0.10.0] - 2026-12-21

### Added

- Explicit config files: `~/.pi/dispatch/config.json` for global settings and a per-project `config.json` in the project's dispatch bucket. Project values override global values field by field, nested objects merge per field, unknown keys and out-of-range values are rejected, and a missing file means the built-in defaults. Invalid config fails closed: `dispatch_task` returns a rejection instead of silently falling back.
- Configurable settings cover engine limits (`stallMs`, `maxDepth`, `terminalKeep`, `archiveTtlDays`), seat pool ratios (`reserveRatio`, `perSeatMinBytes`, `perSeatMaxRatio`), dispatch defaults (`readOnly`, `projectContext`, `allowScripts`, `timeoutMs`, `usageBudget`), playbook caps (`maxEntries`, `maxChars`), and `dispatch_read` defaults (`maxChars`, `contextLines`). No budget is set unless you put a `usageBudget` in the config.
- A `pi-dispatch-config` command-line tool with `get`, `set` and `validate` subcommands. Writes check the merged config first, keep a `.bak` copy, replace the file through a temp file and rename, and read it back to verify the value; `version` cannot be changed and unknown keys are rejected.
- A read-only `dispatch_config` tool that lists each configured field, its value, and whether it came from the global file, the project file, or a built-in default, and prints config errors when the configuration is invalid.
- `dispatch_playbook` refresh and prune honor the configured playbook caps, and the playbook command line reads the same config.

## [0.9.1] - 2026-12-19

### Fixed

- `why` line splitting (`whyLines`) now treats a literal `\n` (a backslash followed by `n`) as a line break, the same as a real newline. A literal `\n` inside inline code or a fenced code block remains content and is not split. The stored `why` text is unchanged, and `whyCoverage`, offline session audit, and `whyDupCriteria` all share this one splitter.

## [0.9.0] - 2026-12-19

### Added

- `dispatch_task` accepts `doneWhen`: a list of acceptance criteria, each with an optional `verify` command. The criteria are rendered into the child's user message as a `<pi-dispatch-done-when>` block, and the child's terminal notification reports each criterion's outcome, checked against the real command receipts the parent observed (exit codes, never the child's own summary): passed (`hit`), ran and failed (`failed`), never ran (`missing`), undecidable because receipts were truncated (`unknown`), or `manual` when no verify command was given. It reports facts only — no pass/fail ruling, no re-run, no review loop.
- Terminal notifications wake an idle parent session: `deliver` sends with `triggerTurn` + `followUp` (queued behind the current turn when the parent is busy), and a 0 ms timer coalesces notifications raised in the same tick. `turn_end` stays as a fallback; a session cleanup marks the delivery closed so a late notification from a stopping engine no longer wakes the old session.
- `dispatch_task` now gives `why` one default shape: a single paragraph on the motive and trade-offs the parent wants to see; split it into lines only when each question needs its own answer. A multi-line `why` is answered line by line in order, and `whyCoverage` reports questions, answers, and missing line numbers in the record, terminal notification, `dispatch_list`, and offline session audit (single-line `why` gets no coverage field). Two reminders at acceptance time never reject a dispatch: `whyDupCriteria` when a criterion is also written in `why`, and `whyUnverifiedCommands` when a command written in inline code or a fenced block (first word is a known command runner) is not registered as a `verify` command. `why` is for what a machine cannot judge; `doneWhen` is for machine-checkable criteria, and rules a script can enforce belong in the repository's own checks.
- Child reports delivered as plain JSON without a code fence are now read instead of dropped: when no fenced block yields a report, the message is scanned from the end for the first complete outer JSON object with a non-empty `summary`. The report channel records this path as `prompt-json-bare`, alongside `tool`, `prompt-json`, and `none`.

### Changed

- The child contract block and the `child_report` tool schema descriptions are compressed to roughly half their former fixed prompt size (contract block + schema JSON: 3,270 → 1,699 characters). Every rule is preserved: the final message is the deliverable and the report is a summary, tool-first with a fenced JSON fallback, the three sections (`summary`/`why`/`assessment`) with the `<pi-dispatch-why>` anchor and the Goodhart pin, exact machine-checked receipts, and no report/summary `.md` files.
- `dispatch_task` without `thinkingLevel` now defaults to the lowest thinking level the child model supports (deepseek-flash ⇒ `low`) instead of leaving the session default, which pi clamped up to `high`. The receipt records `requested`/`effective` and says the level was picked by default; a model missing from the catalog still gets no suffix. An explicit `thinkingLevel` behaves as before.

### Removed

- Coordinator mode is withdrawn in full: the coordinator protocol and state machine, workflow tree, review tools, the `/coordinator` command, the review bucket in the task list, and the coordinator-only TUI panel and caches are gone. Only the non-coordinator improvements from that line of work are kept: the `restore` command for restart recovery (0.8.3), the comment-only discipline fix (0.8.3), and terminal-notification wake-up (above).

## [0.8.3] - 2026-12-16

### Fixed

- Restart recovery no longer replays historical terminal notifications. Loading existing records from disk uses a dedicated `restore` command that inserts them into memory without emitting a status-change event, so tasks that already finished in an earlier session no longer flood the parent on startup while remaining queryable via `dispatch_list`. Orphaned tasks from a dead owner are still marked `lost` and notified, and a restored task that finishes later still notifies as usual.
- `check:discipline` no longer treats comment-only edits in source files as behavior changes, so fixing a stale comment no longer triggers the change gate.

## [0.8.2] - 2026-12-16

### Changed

- Documentation only: the extension behaves exactly as in 0.8.1. The README now describes coordinator mode the way it actually works — on by default in `rpc` and `tui`, the main session reviews instead of implementing, a clean child exit waits for review, and `redo` or `dispatch_resume` continues the same session. The full tool list and the `/coordinator` and `/steer` commands are documented too.
- The 0.8.0 notes promised a Workflow timeline in the TUI. No timeline view ships yet: the panel shows the task list and the `待审 N · 暂停 N` counters, and the `timelineWindow` setting is accepted and validated but no view reads it.
- The goal and the acceptance criteria go in the task description — `doneWhen` was not yet a `dispatch_task` parameter in 0.8.2 (added later; see 0.9.0). The `steerMode: "queue"` value is reserved: steering still arrives at the next turn boundary.

### Fixed

- The design specification no longer contradicts itself about whether coordinator mode is on by default.

## [0.8.1] - 2026-12-16

### Fixed

- Same-tick batch dispatches no longer bypass `coordinator.maxConcurrent`: `#canStart()` now counts coordinator tasks already in `#claimed` whose `queued` → `running` transition is still pending on the microtask queue, so a 4-way burst with `maxConcurrent=3` queues the fourth executor until a slot is released. Non-coordinator dispatches are unaffected.

## [0.8.0] - 2026-12-16

### Added

- Coordinator mode turns the main session (depth 0) into a reviewer instead of an implementer. It is enabled by default and can be toggled with `/coordinator on|off|status` (stored in `<bucket>/coordinator.json`); disabling it keeps dispatch records and `dispatch_list` output byte-for-byte identical to 0.7.8 (G14 baseline).
- Executors (depth 1) plan their own Workflow via `workflow_plan` / `workflow_step`, persisted to `<bucket>/tasks/<id>/workflow.jsonl` (single-event cap 64 KiB, no entry-count eviction). The TUI shows the current round expanded and folds earlier rounds into a one-line summary (150-event render window).
- Soft-evidence review loop: a clean executor exit moves the task to `awaiting_review` and releases its seat. The coordinator judges against `doneWhen` with Audit verdicts and mismatches as evidence: `dispatch_review({ taskId, decision: "pass" })` completes it, while `"redo"` resumes the same executor session (`pi --session <file>`) at round+1 so prior context is preserved. An optional `coordinator.strictAudit` switch (default off) hard-gates unverified deliveries.
- Pause and resume: `dispatch_stop` with `intent: "pause"` parks a running executor as `paused` (resumable with `dispatch_resume`); hard budget limits, timeouts and cancellations stay terminal.
- Executor thinking level defaults to the model's lowest supported reasoning level instead of a hard-coded `off`, configurable via `coordinator.executorThinking` or per dispatch.
- Bounded parallelism: `coordinator.maxConcurrent` (default 3) caps concurrently running coordinators alongside the seat pool.

### Changed

- Executors are single-layer: beyond not registering `dispatch_*` at depth > 0, a lightweight `tool_call` guard rejects bash commands that try to launch another `pi` CLI process.
- TUI status text shows `待审 N · 暂停 N` only when `awaiting_review` or `paused` records exist, keeping the 0.7.8 status string unchanged for ordinary runs.

### Fixed

- Real-machine `verify-modes` checks that assert 0.7.8 semantics now explicitly disable coordinator mode using the same canonical bucket path (`/var` → `/private/var`) as the extension, and the false-verification drill uses neutral report-format wording while keeping the same `verifyUnverified` oracle.

## [0.7.8] - 2026-12-13

### Added

- Playbook: past dispatch records are distilled into a per-project playbook that leads the next child's user message. `dispatch_task` accepts `category` (a caller label the stats bucket by) and `playbook: false` (opts a single dispatch out); records now carry the effective `model`, the `category`, and a `playbook` receipt (hash, bytes, clipped) when an injection happened.
- A `dispatch_playbook` tool and a `playbook` CLI (`refresh` / `read` / `prune` / `check`) distill, inspect, and re-cap the playbook. The file is strict markdown: every entry carries evidence task ids, format errors are reported with line numbers, and hand-written entries survive a refresh.

### Changed

- Session audit now trusts a single source of evidence: receipts come only from `dispatch:turn`. A bash or write call seen in a transcript is kept as trajectory, not as a receipt, because the transcript is where a run grades its own homework. A historical session with no `dispatch:turn` at all can now only come out unclaimed or unverified, never verified.
- A failed execution is now evidence of failure: `isError` on a bash call means the command failed, and it no longer gets a fabricated exit code of `exitCode: 0`.
- Receipt identity is the original command string. De-duplication and the masked-success check read the raw command, and the length cap now only shortens what is displayed, so two different commands sharing a long prefix no longer collide.
- Dropped evidence now travels with the evidence: when the upstream window dropped paths, commands or tool calls, the `dispatch:turn` payload carries `pathsTruncated`, `commandsTruncated` and `toolCallsTruncated`, and the audit surfaces them, so evidence that was dropped is no longer read as work that never happened.
- Seat readings now tell "not read" apart from "no seat free": a one-shot host cannot run tasks in parallel, so it reports no reading at all instead of zero, and a session's lowest seat count ignores the turns that had no reading.

### Fixed

- A claimed `exitCode: 0` is no longer settled by a failed or unknown execution: when the real exit code is missing, only a known failure gets a representative code of 1, while a run without a code stays undecidable and is judged untrusted.
- A record whose `notes` is not a list of strings is no longer loaded: expanding it during restore used to throw and leave the session half-initialized at startup. The boundary now rejects it the same way `dependsOn` is rejected.

## [0.7.7] - 2026-12-07

### Fixed

- A queued task left by another live pi session no longer stops this session's own queue from starting. The queue only picks up tasks this session actually accepted.
- On session restart, a record whose owner is still alive is no longer loaded into this session. It can no longer show up in the task list, be canceled by dispatch_stop, or leave a fake stopping state on a task another session still owns.
- Owner liveness now uses one rule in both places: when the process start time cannot be read, the owner is treated as alive. A record with no owner stamp is treated as ownerless and recovered as lost.

## [0.7.6] - 2026-12-07

### Changed

- The parent's observation of a child's worktree now runs git against the managed admin directory of the parent's repository instead of running it inside the child's directory. A child that builds its own repository can no longer pull the observation chain off course: the parent still sees the real differences in the child's working tree.
- Without a trusted repository root the observation is not attempted at all (it is recorded as `captureError`), instead of falling back to running git inside the child's directory.
- Observation and cleanup now switch off `core.fsmonitor` for that git call, so a hook that a child wrote in the parent's repository is no longer executed by the parent.
- A worktree is now considered expired when either its directory is old or its managed branch has had no new commit. Looking at the directory alone used to sweep away a worktree the child had just committed in.
- A worktree whose directory is already gone is now cleaned up (its metadata only). It used to stay in the list forever when the managed branch had been committed recently.
- Cleanup only touches directories under the managed root, and a half-built worktree (nothing in it but `.git`) may be removed forcibly so that cleanup converges.
- The pending notification queue is now capped at 1000 entries. When older entries are dropped, the number of dropped terminal notifications is reported with the next batch, so the parent is not left believing that those tasks reported back.

### Fixed

- A git call that is killed by a signal is now reported as a failure instead of exit code 0, so a failed observation is no longer read as a clean one.
- The output of a git call that exceeds the 8MB cap is now reported as a failure instead of a truncated success.
- A git call that hangs is now killed together with the processes it started, so no leftover process keeps the host from exiting.
- Six transcript normalizers now count a line whose top level is `null`, an array or a scalar as malformed, instead of letting that one line break the whole session.
- Opencode transcripts now resolve the role of a part from the message it belongs to, so a user's turn is no longer counted as the assistant's.
- The OMP transcript reader no longer turns an exit code of the wrong shape into the success code of the trace, and no longer reports a receipt for a failure flag paired with a success code.

## [0.7.5] - 2026-12-06

### Fixed

- Commands run by a pi child now record their real exit code, and the receipt says whether the command passed, failed, or is simply unknown. An execution with no outcome signal no longer counts as a pass, so a claim of `exitCode: 0` is no longer satisfied by a command whose result is unknown.
- Session audit of pi transcripts no longer invents an exit code. The real code is copied when there is one, and a command without a verifiable code stays "not checked" instead of being stamped `verified`.
- Session audit of pi transcripts now reports unreadable lines (bad JSON), like the other transcript formats already did.
- Archived output is truncated by bytes instead of characters, so a 16MB transcript of Chinese text can no longer pull out 48MB.
- Archived output is now decompressed with a cap, so a small compressed file can no longer expand into hundreds of megabytes inside the parent process. An oversized archive comes back truncated with a marker instead of being reported as missing.
- A command whose outcome cannot be determined is no longer reported as a lie: it counts as "cannot be checked", the same channel as a truncated receipt.
- A tool call that reports an error but carries an exit code of 0 is now recorded as failed without that code, so the audit can no longer count a failed run as a pass.
- Blackboard notes now label the author field as a self-reported source on the read side (`claimedAuthor`), so it is not mistaken for an identity.

## [0.7.4] - 2026-12-06

### Changed

- `session-audit` now tells three command claims apart: a command said to have passed, a command said to have failed, and a command that was only mentioned. A claim only counts as delivered when its outcome can be checked against the log, so a command that ran and failed no longer counts as work.
- A report that calls the same command both passed and failed is no longer stamped as `verified`: the auditor records the contradiction and stops at `partial`.
- The reason attached to a verdict now says what happened instead of one generic note, and the new reasons are written in Chinese.
- Minimax transcripts now record a command that ran without an exit code as such, instead of dropping it from the record.
- Blackboard notes, the board owner file, and the steering inbox are no longer read through symbolic links, so a link planted by a child agent cannot pull arbitrary files into the parent's context.
- The blackboard "author" field is now labeled as a self-reported source, because that is all it ever was.

## [0.7.3] - 2026-12-05

### Changed

- Internal maintenance only. No user-visible behavior changes in this release.

## [0.7.2] - 2026-12-05

### Changed

- Node.js 22.22.1 or newer is now required. Check your version with `node -v`; if it is between 22.19.0 and 22.22.0, update Node first.

## [0.7.1] - 2026-12-04

### Fixed

- Session audit no longer treats a `bash` command without an exit code as a successful write. A shell redirect (`>`, `>>`, `tee`) only counts as a path receipt when the command actually exited `0`, so codex and opencode logs can no longer grow "files written" out of unverified commands.
- MCode (minimax) sessions now produce command receipts for commands that ran cleanly. A `completed` sub-call whose output is present and shows no failure signal is recorded as exit `0`; a receipt is dropped only when the output was replaced (compaction, truncation), the failure marker cannot be attributed, or the command was blocked or cancelled before running.
- The CLI now reports how many PTC commands had no verifiable exit code, so "not checked" stays distinguishable from "not delivered".

## [0.7.0] - 2026-12-02

### Added

- Release notes in pi's update panel now follow your language. Chinese users see Chinese; everyone else sees English.
- To pick a language yourself, set `PI_DISPATCH_LANG=zh` or `PI_DISPATCH_LANG=en` before starting pi. Values such as `zh-CN` and `en-US` work too.
- Earlier releases (0.1.0–0.6.0) are listed in CHANGELOG.zh-CN.md, which is written in Chinese.
