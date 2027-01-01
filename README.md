# pi-dispatch

[![CI](https://github.com/a1121611810/pi-dispatch/actions/workflows/ci.yml/badge.svg)](https://github.com/a1121611810/pi-dispatch/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@goodali/pi-dispatch)](https://www.npmjs.com/package/@goodali/pi-dispatch)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[English](./README.md) · [简体中文](./README.zh-CN.md)

pi-dispatch: a pi extension for child agents, receipt-checked reports, and model-free log audits.

**Try:** [dispatch in pi](#dispatch) · [audit without pi](#audit-without-installing-pi) · [offline demo](#see-it-in-ten-seconds)

## At a glance

- **Check:** `pnpm test` claims are checked against receipts, not rerun. On mismatch, the verdict is `partial`/`unverified`.
- **No model:** log auditing is local regex matching; it spends no tokens.
- **Not a sandbox:** `readOnly` limits write tools, not the shared board; worktree covers the checkout only.
- **Pi-only:** dispatch runs only in pi; `print`/`json` cannot steer; other limits are in [dispatch limits](#dispatch-limits).

**Also worth knowing**

- The parent runs `doneWhen` verification commands itself, with no model tokens. A failed check triggers one rework child by default.
- Edits through `bash`, `sed -i`, `vim`, an IDE, or a subagent can leave no path receipt, so an honest report can still come back `unverified`.
- Worktree isolation has no `node_modules` and does not cover the network, processes, or home directory.
- Fewer workflow features than the packages below: no OS sandbox, journaled resume, workflow or persona system, or live fleet UI.
- Usage budgets stop on observed usage, not as a spending cap; the in-flight request can overshoot. Details in [Usage budget](#usage-budget-usagebudget).
- **Use it if** you run pi and want subagent reports checked against observed receipts, or you only need to audit an existing log.
- **Skip it if** you need OS sandboxing, workflow graphs, resumable detached runs, or a live fleet view; start with [Where it fits](#where-it-fits).

## See it in ten seconds

From a checkout, run the demo without installing:

```bash
node dist/pi-dispatch.js demo
```

Or run the same demo from the published package:

```bash
npx @goodali/pi-dispatch demo
```

The demo makes no model call and no network request. It feeds two built-in sample session logs
through `audit()`. One sample report matches its receipts; the other claims it changed the
lexer and passed `pnpm test`. The receipts show only a write to the parser
and one `pnpm lint` run, so that report gets `UNVERIFIED`. The demo never reads your own logs.

The demo prints three follow-ups. `npx @goodali/pi-dispatch demo --case liar` shows the lying sample's
full card. `/dispatch` works once the package is installed in pi (see [Install](#install)). The third,
`pi install npm:@goodali/pi-dispatch`, installs `v0.13.0`, which includes the demo, `/dispatch`, and
the verdict card.

To audit one of your own logs, pass its path to `session-audit`. It reads the log input you supply,
not your other logs: one file for most formats, or a session directory for some formats such as Kimi
and omp. In pi, type `/dispatch <task>`: the bundled prompt tells the model how to call
`dispatch_task` and how to report the `deliverable` check result from execution records.

## How it works

Dispatch runs while a pi session is active. Audit runs afterward, against either a dispatch record
or a finished session log from another agent.

```
Dispatch (live, inside pi)
  dispatch_task ──▶ seat pool ──▶ child pi ──▶ tool calls
                    (memory budget; no seat free? queue, FIFO, never reject)
  dispatch_steer ──▶ mailbox ──▶ child reads at next turn boundary
  dispatch_stop  ──▶ SIGTERM ──▶ SIGKILL
  dispatch_list  ◀── ledger ──▶ status      = exit code
                     ~/.pi/…      deliverable = claims vs receipts
Audit (after the fact, anywhere)
  codex / claude / pi .jsonl ──▶ claims vs receipts ──▶ verdict
  CLI: session-audit          library: @goodali/pi-dispatch/audit
```

[![pi-dispatch: subagent dispatch with receipts](https://raw.githubusercontent.com/a1121611810/pi-dispatch/main/assets/social-preview.png)](https://pi.dev/packages/@goodali/pi-dispatch)

## Install

Two ways to install. Checked 2026-12-23:

- `pi install npm:@goodali/pi-dispatch` installs the latest published release (`v0.13.0` at the time
  of writing). It includes the extension, `session-audit`, the demo, the `/dispatch` prompt, the
  verdict card flags, and `--all`.
- `pi install git:github.com/a1121611810/pi-dispatch` installs the default branch `main`, which has
  the same features.

Pin to a tag: append `@v0.13.0` to the git form or `@0.13.0` to the npm form.

### Audit without installing pi

If you only want to check existing logs, skip the extension. The short command runs straight from the
published package and picks the latest session for that format:

```bash
npx @goodali/pi-dispatch audit --format codex
```

`--format` can now be omitted (it defaults to `auto`): with `<file>` it detects the format, and
without `<file>` it tries each format's newest session (excluding `pi`) from newest mtime to oldest
and audits the first one that parses. Passing `--format codex|claude|pi|pi-session|kimi|minimax|omp|opencode`
keeps the per-format behavior: when `<file>` is omitted it searches codex under `~/.codex/sessions`,
claude under `~/.claude/projects/<slug of --cwd>`, kimi under `~/.kimi-code/sessions` or `~/.kimi/sessions`,
minimax under `~/.minimax/v2/sessions`, omp under `~/.omp/agent/sessions`, `pi-session` under only
this project's bucket `~/.pi/agent/sessions/<slug of --cwd>`, and opencode's default database at
`~/.local/share/opencode/opencode.db` with `--session latest` when you did not pass `--session`.
Auto-selected sources appear as a source note at the end of the output. Pass `<file>` explicitly to
audit a specific log, with either `audit` or the standalone `session-audit` binary:

```bash
npx @goodali/pi-dispatch audit ./session.jsonl --format codex
npx -p @goodali/pi-dispatch session-audit ./session.jsonl --format codex
```

Limits when `<file>` is omitted: `--format pi` needs an explicit file, because it audits subagent
event streams rather than pi sessions (use `--format pi-session` for those). `pi-session` discovery
never falls back to a global newest scan: if the current cwd's bucket has no candidate it reports
exit `2` instead of auditing another project's session. `pi-session` needs the `dispatch:turn`
receipts this extension records; transcripts without them will not come back `verified`. `claude`
and `pi-session` discovery filter by `--cwd` (default: the current directory).

Replace `codex` with your log's format. [The section "Checking a log that pi did not produce" below](#checking-a-log-that-pi-did-not-produce)
lists all formats and flags.

Use the scoped name. `pi-dispatch` on npm is a different project by another author.

pi skips an extension whose entry point is missing without reporting it. Confirm the extension
loaded with a read-only task (the live check needs a model in pi, and the demo above needs none).
In pi, type `/dispatch list the first three headings in README.md`. A `taskId` in the
reply confirms dispatch, and the headings come from `dispatch_read`. The parent reports the
`deliverable` verdict separately. `unclaimed` is normal for read-only work because no file changed.

Or use a one-shot host directly:

```bash
pi -p "dispatch a task and give me its taskId"
```

A `taskId` in the reply means it is installed. If there is none, check whether `dispatch_task`
appears in the tool list. A missing entry point is the failure this check is looking for.

## Compatibility

- Node.js >= 22.22.1
- `@earendil-works/pi-coding-agent` >= 1.0.0 (peer)
- Host modes: `rpc` and `tui` dispatch asynchronously and notify on completion. `print` and `json`
  wait for the terminal state, because a one-shot host process exits before a background child
  could deliver anything.

Update notes in pi's panel follow your terminal locale. Set `PI_DISPATCH_LANG=zh` or
`PI_DISPATCH_LANG=en` before starting pi to choose explicitly. `zh-CN` and `en-US` work too.
Without a named locale, English is used.

## Dispatch

**Queue.** Concurrency slots come from a memory pool: available memory, minus a reserve of 10% of total memory.
Each slot is 512 MiB or 2% of total, whichever is larger. In a long-lived host, tasks wait in FIFO
order when slots run out. A one-shot host cannot free a slot, so it returns
`machine is too tight` instead of waiting.

**Watch.** The engine shuts down a child that has no activity and no tool call in flight. The
threshold is 5 minutes by default. You can configure it, and 0 turns it off.

**Stop.** `dispatch_stop` removes a queued task, or sends SIGTERM then SIGKILL to a running one.
Stopping one child leaves the others running.

**Steer.** `dispatch_steer` writes into a mailbox the child reads after the current turn's tool calls finish. In-flight
tool calls keep running. Up to 4096 characters per message, 16 messages per task. Feedback from the `/steer`
slash command goes through `ctx.ui.notify` in TUI and non-Orca RPC hosts, and through a read-only custom card
(`dispatch-feedback`, `display: true`, `triggerTurn: false`) in Orca native sessions where the host drops `notify`.
Slash commands must be sent over RPC `prompt` (extension commands execute immediately there, even while streaming);
sending slash text over the RPC `steer` channel does not run extension commands. Send a plain instruction asking
the model to call `dispatch_steer` instead.

**Keep a ledger.** Every accepted dispatch writes a record under `~/.pi/dispatch/<project bucket>/`,
with atomic writes, compressed archives, and restore on restart. A dispatch rejected before it gets
an id (whether by a gate or by the one-shot capacity check) leaves no record.

## Learn

The workflow has three parts: **dispatch** work, **inspect** the records, **learn** from
them. The learn step distills past dispatch records into a per-project playbook, and the playbook
opens the next child's user message.

`playbook refresh` (or the `dispatch_playbook` tool with `action: "refresh"`) reads the project's
dispatch records, aggregates them by model × category × deliverable, and rewrites the stats
entries of `~/.pi/dispatch/<project bucket>/playbook.md`. Hand-written entries in the
`## manual` section survive a refresh. The file is strict markdown: every entry carries its
evidence task ids, and `playbook check` reports format errors with line numbers. `playbook prune`
re-caps a hand-edited file without re-distilling.

When `playbook.md` exists and is not empty, its text goes at the start of the child's user message
inside a `<pi-dispatch-playbook>` block. These are clues with evidence, not commands. The block is
byte-identical across dispatches until the file changes, so the child's prompt prefix stays cacheable.
By default the engine caps the injected selection at 20 entries and 2000 characters (set in the
`playbook` section of the config file). It keeps whole entries and puts manual entries first.
Pass `playbook: false` to `dispatch_task` to opt a single dispatch out. Tag a dispatch with
`category` (for example `refactor`) and the stats bucket by it. The engine does no heuristic
classification.

## Audit

The final report a child writes is a claim. The execution records show what pi actually saw it do. A dispatch
ends with two values that are computed separately:

- `status`: the process outcome. An exit code decides `succeeded` or `failed`; `canceled` (removed
  from the queue before running) and `lost` (reconciled away) are lifecycle outcomes with no exit
  code behind them. None of these judges report quality.
- `deliverable`: whether claims are supported by receipts.

| `deliverable` | Meaning                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| `verified`    | Every claimed path and command was found in the receipts.                                             |
| `unclaimed`   | A report arrived, but it claimed no paths or commands to check. A read-only analysis looks like this. |
| `partial`     | Some claims matched; the child reports how many of each.                                              |
| `unverified`  | Claims exist and the receipts do not support them.                                                    |
| `absent`      | No report, empty text, no paths touched. A child that exits 0 having done nothing lands here.         |

A report with some claims matched and some unmatched gets `partial`. A report whose claims get no
match at all gets `unverified`. `unverified` also covers a body with no report, a report older than
the last steer, a vacuous self-assessment, and a truncated receipt that still leaves a claim
unmatched. It means **no observed
evidence**, not proof of lying. A file changed through `bash` or `sed -i` cannot appear as a path
receipt (the command itself can). The matcher resolves a `..` path against the working directory
before matching it, so an honest child can be marked `unverified`. The record states what the audit
observed. It does not conclude that the child lied.

The exact matching rules (suffix matching for paths, per-segment trust for compound commands) are in
[`docs/spec/core-spec.html`](./docs/spec/core-spec.html). Inside pi the receipt window keeps the
first 20 path receipts, the last 65 command receipts, and the last 20 tool-call receipts; the CLI
below keeps every one unless you ask for a cap.

### Checking a log that pi did not produce

`dispatch_list` can only audit children pi itself started. The same check also runs offline against a
raw session log, for runs that happened elsewhere:

```bash
npx -p @goodali/pi-dispatch session-audit ./session.jsonl --format codex --json
# {"deliverable":"verified","claims":{"paths":["src/a.ts"],"commands":["pnpm test"]},
#  "receipts":{...},"mismatch":{"paths":[],"commands":[]},"truncated":false,"notes":[]}
```

The plain-text render prints in Chinese (`判词 verified  自述 2 路径 / 1 命令`). `--json` is the
language-neutral form.

- `--format codex|claude|pi|pi-session|kimi|minimax|omp|opencode|auto`: which log shape to read; omit it (or pass `auto`) to auto-detect an explicit `<file>` or try formats newest-first when `<file>` is omitted. If several formats parse the same file into conflicting event shapes, `auto` exits `2` and lists the candidate formats so you can pass `--format` explicitly. `kimi` takes either the `wire.jsonl` or the session directory (it resolves `agents/main/wire.jsonl`). `minimax` reads `messages.jsonl` from the per-session directory under `~/.minimax/v2/sessions/YYYY/MM/DD/` (it auto-detects both `execution`/`ptc`/`flat` layouts). `omp` reads `~/.omp/agent/sessions/<bucket>/<timestamp>_<uuid>.jsonl` and accepts the sibling directory too; successful omp commands carry no `details.exitCode`, so most receipts come from `details.trace.status`. `opencode` reads `~/.local/share/opencode/opencode.db` (v2) or the v1 `storage/` JSON tree. When you pass the SQLite database explicitly it **still requires a session**: `--session <id>` or `--session latest`, with `--list` to see candidates; when `<file>` is omitted the default database selects `--session latest`. It copies the database and any `-wal`/`-shm` sidecars to a temporary directory and reads the selected session there. A single DB holds 100+ sessions, so an explicit database with no session means exit 2. On the legacy v1 JSON tree, the directory is read as a whole and `--session`/`--list` are ignored: give it a tree that contains only the session you mean to audit.
- `--cwd DIR`: base for relative paths in claims.
- `--max N`: keep only the first N path receipts and the last N command and tool-call receipts
  (default: keep all).
- `--json`: the full record.
- `--strict`: treat `unclaimed` as a failure.
- `--card` / `--plain`: a terminal draws a verdict card by default (verdict banner, ✓/✗ claim
  rows, mismatch list); piped or redirected output stays the original plain text. `--card` forces
  the card, `--plain` forces the old format. `--color` / `--no-color` control ANSI color (on by
  default on a TTY unless `NO_COLOR` is set), `--theme dark|light` picks the palette, `--width
  48..100` sets the card width, and `--all` lists all claims and receipts on the card (default 8
  each; `--json` is unchanged). Exit codes and verdicts do not change.
- `pi-dispatch demo [--case both|liar|honest] [--color|--no-color] [--theme dark|light] [--width
  48..100] [--json]`: a one-screen comparison computed live by real `audit()` from two built-in
  sample logs; `--case liar` or `--case honest` prints that sample's full verdict card; `--json`
  prints the two audit results as JSON for scripts and CI.

`pi-session` reads pi's own main-session transcript (`~/.pi/agent/sessions/<bucket>/<timestamp>_<uuid>.jsonl`). The `message` entries supply the prose. The `dispatch:turn` custom entries this extension appends once per turn supply the receipts it actually observed (`paths`, `commands` with the real `exitCode` when one existed) plus that turn's parallelism counters. Replaying a transcript written before that hook finds no receipts at all. An old session can come out `unclaimed` or `unverified`, never `verified`.

Exit codes: `0` for `verified`. `0` also for `unclaimed` when nothing was touched: no path or
tool-call receipts, and receipts not truncated (a read-only command receipt alone still exits 0).
`1` for the rest, including `unclaimed` after files were touched, tool calls were made, or receipts
were truncated (and any `unclaimed` under `--strict`). `2` when the log cannot be parsed.

### Four ways to run an audit (CLI, pi tool and command, MCP, manual Skill)

All four entry points call the same audit logic and return the same verdicts and exit codes:

1. **CLI** — `pi-dispatch audit [file] [--format ...]` or the standalone `session-audit` binary. Pipes and
   `--plain` print plain verdict lines, terminals draw the verdict card (`--card` forces it), and `--json`
   prints the full audit record. Exit codes: `0` verified (or untouched read-only unclaimed), `1` mismatch
   or unclaimed with changes, `2` cannot find or parse the log.
2. **pi native tool and command** — installing this package in pi loads a second extension entry that registers
   the `session_audit` tool and the `/audit` command. Inside pi, prefer `session_audit` over any same-named
   MCP tool: it runs in-process and defaults to the current session transcript when no `file` is given. Its
   text payload is a compact summary (up to 20 mismatches per side, commands capped at 200 characters, with an
   `omitted` count and full notes), and an `unverified` verdict is returned normally rather than thrown as a
   tool crash. Type `/audit` to audit the current session, `/audit codex` (or `auto`, `claude`, etc.) to
   discover by format, `/audit <file>` to audit a specific file, and `/audit clear` to clear the panel.
   In Orca native sessions (`mode !== "tui"` with `ORCA_STRUCTURED_SESSION=1`), a successful `/audit` that can
   write a static HTML card into the current chat visual scratch directory wakes the current assistant once
   (`triggerTurn: true`, `followUp`) so the normal reply shows the inline card; if scratch is missing, untrusted
   or unwritable, the audit fails, or card pre-generation fails, it posts the existing fenced text once without
   waking the assistant. Usage hints stay fenced text, and `/audit clear` is a silent no-op (no resident panel to
   clear); TUI and non-Orca RPC hosts keep the widget.
3. **MCP server** — `pi-dispatch mcp` starts a stdio MCP server exposing one tool, `audit_session` (bundled
   into the package, so no dev dependencies are needed). Prefer native `session_audit` when your host already
   has it. `audit_session` marks `isError: true` only when the audit itself cannot run (exit code `2`), never
   for an `unverified` verdict (exit code `1`).
4. **Manual Skill** — `/skill:pi-dispatch-audit [格式 | 文件路径 | 严格]`. It is declared for manual invocation
   only (models do not auto-trigger it) and always shells out to `pi-dispatch audit ... --plain` (or
   `npx -y @goodali/pi-dispatch audit ... --plain` when no local binary exists). It reports the verdict,
   mismatches, notes, and a `来源` line naming the audited log.

### `pi-dispatch init` — one non-interactive command to wire it all up

Run `pi-dispatch init --help` or any combination below. Without any action flag, bare `pi-dispatch init` checks
for `pi` on PATH: with `pi` it installs the package via `pi install npm:@goodali/pi-dispatch` (skipping if
already installed) and links the CLI to that pi-managed package root — the Skill already ships through
`pi.skills` so it is not copied again, and MCP is not configured unless asked. Without `pi` it prints
that only the CLI will be configured and links `pi-dispatch` to the global npm package root.

| Flag                | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--link-cli`        | Creates `~/.local/bin/pi-dispatch` pointing to `<stable package root>/dist/pi-dispatch.js`. Always this path, even with `--local`. A symlink already pointing there is skipped; one pointing elsewhere is only replaced with `--force`; a regular file is never overwritten. If `~/.local/bin` is not on `PATH`, prints an `export PATH=...` line and never edits shell rc files.                                                                                                                                                                                           |
| `--mcp <targets>`   | Configures `audit_session` MCP (comma-separated or repeated values: the 8 formats plus `all`; `pi` and `pi-session` map to one `pi` target; `all` expands to hosts detected on this machine). `pi`, `claude`, `codex`, `opencode` go through their official `mcp add` CLIs (claude gets explicit `-s user`, opencode gets `--global`); missing CLI binaries are skipped with a manual JSON snippet. `kimi`, `minimax`, `omp` are safely merged into `.kimi-code/mcp.json`, `~/.minimax/mcp.json`, `.omp/agent/mcp.json` with a `.bak-pi-dispatch` backup and atomic rename. |
| `--skill`           | Copies `skills/pi-dispatch-audit/SKILL.md` to `~/.agents/skills/pi-dispatch-audit/` for non-pi or manual hosts. Identical files are skipped; different files need `--force`.                                                                                                                                                                                                                                                                                                                                                                                                |
| `--skill-dir <dir>` | Sets the Skill target directory (implies `--skill`; file written is `<dir>/SKILL.md`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `--local`           | Uses project-local pi install (`-l`) and `claude -s project`; B-group JSON hosts skip because project-level MCP paths are unverified.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `--dry-run`         | Prints planned commands, links, and file writes with zero writes and zero install spawns.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `--force`           | Replaces symlinks pointing elsewhere, differing MCP entries (after a best-effort remove for CLI hosts), and differing Skill copies. Never overwrites a regular file at the link path.                                                                                                                                                                                                                                                                                                                                                                                       |
| `--help`            | Prints init usage and exits 0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Exit codes: `0` when everything succeeded or only skipped, `1` when at least one item failed (other targets still
run; the summary lists succeeded, skipped, and failed items plus undo commands), and `2` for invalid flags or
invalid `--mcp` values with zero files written. Long-term links and MCP configs only point to pi-managed or global
npm package roots, never to an `_npx` cache directory.

**Why `pi-dispatch init --link-cli` is needed after `pi install`:** `pi install` puts package binaries under
`~/.pi/agent/npm/node_modules/.bin`, which is usually not on your shell `PATH`. Linking
`~/.local/bin/pi-dispatch` to that stable package directory gives you one `pi-dispatch` command on PATH.

**Three install commands are not interchangeable:**

- `pi install npm:@goodali/pi-dispatch` installs into pi's own package store so pi loads the dispatch and audit
  extensions, the `/dispatch` prompt, and the Skill. Use this for pi integration.
- `npm install -g @goodali/pi-dispatch` installs the package into global npm's root and links its `bin` entries
  (`pi-dispatch`, `session-audit`, etc.) into global npm's bin directory, which is already on most users' PATH.
  Note that `npm run install` is a different command: it runs a package's script named `install` instead of
  installing a dependency.
- `npm install @goodali/pi-dispatch` (without `run`) adds the package to the current project's dependencies under
  `node_modules`; the binary then lives at `node_modules/.bin/pi-dispatch` rather than on your global PATH.

**FAQ: using `pi install` and global npm together** — They can coexist without conflict. The pi package gives
you in-pi tools (`session_audit`) and `/audit`, while the npm CLI/MCP entry gives terminal and non-pi hosts the
same engine. Inside pi, use native `session_audit` (or `/audit`) instead of also calling MCP `audit_session`
for the same question; outside pi or from the manual Skill, use the CLI or MCP. `pi-dispatch init` only creates
one CLI symlink and one `pi-dispatch` MCP entry per host, both idempotent when unchanged.

It runs no model and opens no socket. It does regex matching over the log you already have, so an
offline audit spends no model tokens and needs no network access.

Notes ride along with the verdict: `self-reported failure`, `no auditable claim`,
`report predates last steer`, plus three Chinese reasons that say what happened when a
completion claim is not backed by the log.

Known blind spots: a path receipt only comes from a write tool or a shell redirect (`>`, `>>`, `tee`).
If you edit files through `vim`, an IDE, or a subagent, no receipt exists. The report can be honest and
still come back `unverified`.

Kimi has two more known limits: only the main agent is read (subagent `agents/agent-*` reads and
writes do not count as main-chain receipts), and wire 1.0 or sessions with only
`context.append_message` are unsupported (exit 2, with a message naming the case).

Minimax blind spots (beyond the generic ones above): the PTC layout carries no exit-code field on its
bash sub-calls, so the audit reconstructs it from the output text. The audit records a `completed` sub-call as exit 0 when its output
is present and shows no failure signal. A sub-call produces **no** receipt only
when the output was swapped out (context compaction, truncation), the failure marker cannot be attributed
to it, or the command was blocked/cancelled before running. Timed-out or cancelled bash commands in
the flat layout also get no exit code and no receipt. In those cases the record says "no evidence
observed". It does **not** say the child lied. The CLI prints how many PTC commands had no verifiable
exit code, so "not checked" stays distinguishable from "not delivered".

```ts
import { audit } from "@goodali/pi-dispatch/audit";
```

## Where it fits

> Pi ships with powerful defaults but skips features like sub-agents and plan mode. Ask Pi to
> build what you want, or install a package that does it your way.
> — [pi's own README](https://github.com/earendil-works/pi)

pi ships `examples/extensions/subagent` as a copyable reference: a single agent, up to eight parallel
tasks with four running at once, or a chain. It is an example, not a maintained package. If that
shape fits, copy it.

The ecosystem already has mature packages. Each line is what that package is best at, from its own
documentation:

- [`pi-subagents`](https://github.com/nicobailon/pi-subagents): scripted multi-agent workflows, durable
  missions, configurable acceptance gates, and a live fleet inspector.
- [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents): Claude Code-style named agents you
  address with `@handle`, with a queue, mid-run steering, scripted workflows, and a live fleet view.
- [`@quintinshaw/pi-dynamic-workflows`](https://github.com/QuintinShaw/pi-dynamic-workflows): JavaScript
  fan-out with per-agent model routing, worktree isolation, and journaled resume.
- [`pi-better-subagents`](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-subagents):
  detached runs with an opt-in OS sandbox (macOS and Linux; Linux needs Bubblewrap), durable logs,
  and resumable sessions.

Two defaults separate this package from the alternatives:

|                         | pi-dispatch                                            | A configured concurrency cap       |
| ----------------------- | ------------------------------------------------------ | ---------------------------------- |
| When a child waits      | slots sized from available memory, minus a 10% reserve | the number you wrote down          |
| What a dispatch returns | exit code **plus** a verdict checked against receipts  | exit code plus the child's summary |

The packages above also check work, either by running a command you configure or by asking other
models to vote. pi-dispatch reads the `edit`, `write`, and command receipts the parent already
observed, so there is nothing to configure. It uses a different mechanism, not a stronger one.

Those packages are ahead on OS sandboxing, journaled resume, workflow and persona systems, and a
live UI. Use one of them if you need those features.

_Package descriptions were checked against upstream documentation on 2026-12-20. Upstreams move
quickly; verify before relying on any claim here._

## Dispatch tools

| Tool                  | What it does                                                                      |
| --------------------- | --------------------------------------------------------------------------------- |
| `dispatch_task`       | Dispatch a child. `taskDescription` is required; everything else is optional.     |
| `dispatch_list`       | Read records: status, duration, usage, report, receipts.                          |
| `dispatch_playbook`   | Refresh, read, or prune the project playbook.                                     |
| `dispatch_blackboard` | Read this session's shared blackboard. Read-only.                                 |
| `dispatch_config`     | Read the resolved config: every field, where it came from, and errors. Read-only. |
| `dispatch_steer`      | Change a running child's direction. Running tasks only.                           |
| `dispatch_stop`       | Stop a task: remove it from the queue, or signal it.                              |

Optional `dispatch_task` parameters include `why`, `readOnly` (`strict` or `lenient`), `model`,
`thinkingLevel`, `timeoutMs`, `projectContext`, `allowScripts`, `isolation`, `blackboard`,
`category`, `playbook`, `auditOnComplete`, `dependsOn`, `doneWhen`, and `usageBudget`.

`auditOnComplete` defaults to `false`. Only when explicitly set to `true` in the current session, a
`succeeded`/`failed` task with a non-empty, untruncated regular `output.log` at its expected task storage
path is audited in-process as `pi` during the existing completion notification; the audit extension
augments that same notification via Pi's `message_end` event so the normal reply can show up to 8 static
`::orca-visual` cards. Opt-in state lives only in session memory (never persisted or inherited on resume).
Canceled/lost/truncated/missing/non-regular logs and tasks past the card limit add only a short reason to
the original notification; ordinary and resumed tasks are not read and their notification text is unchanged.

`thinkingLevel` sets the child's thinking depth. When omitted, the engine picks the lowest
thinking level the child model supports (for example `low` on deepseek-flash). If the model is not
in the catalog, no level is forced and the session default applies. An explicit `thinkingLevel`
is still validated against the catalog and only downgraded, never upgraded.

## Config

Two optional JSON files, read once per session:

- `~/.pi/dispatch/config.json`: global.
- `~/.pi/dispatch/<project bucket>/config.json`: project; it overrides the global file field by field.

```json
{
  "version": 1,
  "engine": {
    "stallMs": 300000,
    "maxDepth": 3,
    "terminalKeep": 500,
    "archiveTtlDays": 30,
    "pool": { "reserveRatio": 0.1, "perSeatMinBytes": 536870912, "perSeatMaxRatio": 0.02 }
  },
  "playbook": { "maxEntries": 20, "maxChars": 2000 },
  "read": { "maxChars": 8192, "contextLines": 20 },
  "astEdit": { "enabled": false, "maxFiles": 1000, "maxCharsPerFile": 200000 },
  "writeGate": { "enabled": true },
  "acceptance": { "maxRounds": 1 },
  "defaults": {
    "readOnly": "strict",
    "projectContext": "none",
    "allowScripts": false,
    "timeoutMs": 600000,
    "usageBudget": { "maxUsd": 5 }
  }
}
```

Every field is optional. `engine`, `playbook`, `read`, `astEdit`, `writeGate`, and `acceptance` hold
code defaults (`astEdit.enabled` is false by default, `writeGate.enabled` is true, `acceptance.maxRounds`
is 1). `defaults` has none: those values are examples. A dispatch uses one only when the field is set,
and the parent's own parameter still wins. Unknown fields and out-of-range values are rejected, so a
broken config fails closed instead of silently falling back to the defaults. The hard limits are defined in code:
`playbook.maxEntries` ≤ 200, `playbook.maxChars` ≤ 20000, `read.maxChars` ≤ 1000000,
`read.contextLines` ≤ 1000, `astEdit.maxFiles` ≤ 10000, `astEdit.maxCharsPerFile` ≤ 2000000, and
`acceptance.maxRounds` is in 0..3.

- `astEdit` (`enabled`, `maxFiles` default 1000, `maxCharsPerFile` default 200000) controls the child-only
  `ast_edit` tool. Default off: children only get `ast_edit` when `astEdit.enabled` is true, and children run with
  `readOnly: "strict"` never get `ast_edit` even when `astEdit.enabled` is true.
- `writeGate` (`enabled`, default true) is the child-side post-write syntax gate. On by default for children;
  set `writeGate.enabled` to false to turn it off. It is passed to children over the environment (no new argv flags).
- `acceptance.maxRounds` (default 1, range 0..3) caps how many times the parent reworks a child automatically after
  parent-run verification fails. `0` verifies without reworking.
- `progressUpdates` (top-level, default true) controls parent TUI progress cards. Children can always call
  `child_progress`; with `false` (or outside TUI mode) the parent does not append `dispatch:progress` custom
  entries. These entries render live in a fixed widget above the input and above the dispatch status widget (cleared when the task finishes or the session switches; the live card itself is not duplicated in chat) and replay from JSONL on resume as `进展:title · label` (ASCII colon, muted label/body, width-aware wrap with hanging indent and no bare task ID), never trigger a model turn, and stay out of model context.

`dispatch_config` is read-only: it reports every resolved field, where the value came from (global /
project / code default), and any config errors. A broken config still registers the tool so you can
diagnose it.

### Writing config (`pi-dispatch-config` CLI)

`pi-dispatch-config` is a terminal CLI, not a session tool: writing config is high-privilege, low-frequency, and
the parent or a child should never do it by accident. Values are JSON (`300000`, `true`,
`{"maxUsd":5}`).

- `pi-dispatch-config get [--scope global|project] [--project <path>]`: print the raw config for one scope
  (not the merged result); a missing file prints a note and exits 0.
- `pi-dispatch-config set <dotted.field> <jsonValue> [--scope ...] [--project <path>]`: change one field.
  Default scope is `global`; `project` uses the same bucket lookup as the playbook CLI.
- `pi-dispatch-config validate [--scope ...] [--project <path>]`: validate only, no writes; prints `OK` per
  field, exits 0 or 1.

`version` cannot be set. A write loads the other scope, validates the whole merged result before
touching the file, writes `<file>.tmp`, renames it into place, and reads the file back to confirm
the field. If the target exists, the CLI first copies it to `<file>.bak` (overwriting an older
`.bak`). To recover, copy `<file>.bak` back over `<file>`. Bad values and unknown fields are rejected
before any write.

`usageBudget` has no default: leave it out of config and there is no budget. Only a field explicitly
written in config (or passed to `dispatch_task`) creates one.

## Why (`why`)

`why` records what the parent wants to know: the motive, the trade-offs, and where a constraint
belongs. It is the part of the brief no machine can judge.

**One paragraph by default.** Write what the parent wants answered: why it is done this way, what
was given up, and why that choice. Split it into lines only when every line is a separate question or
judgement. The child then answers line by line, in the same order, in the report's `why` section.

**Left out** means no reason was given, not that a reason was removed.

**Coverage.** A `why` of more than one line is counted: `whyCoverage` records how many questions
were asked, how many were answered, and the numbers of the unanswered ones. A single-line `why`
gets no coverage field, since one question has no "which one was missed". The record, the terminal
notification, `dispatch_list`, and the offline session audit all show it. Online and offline audit
always give the same text the same result.

**Two reminders at acceptance time.** Both only remind; neither rejects a dispatch:
`whyDupCriteria` when a criterion is written in `why` as well as in the acceptance criteria, and
`whyUnverifiedCommands` when a command written in inline code or in a fenced block inside `why` is
not registered as a `verify` command.

**Where each thing belongs.** `why` holds only what a machine cannot judge. Machine-checkable
criteria belong in the acceptance criteria, and a rule a script can enforce belongs in the
repository's own checks.

## Acceptance criteria (`doneWhen`)

`doneWhen` carries what "done" means for one dispatch: a list of criteria, each with an optional
command that verifies it.

```json
{
  "taskDescription": "add the parser",
  "doneWhen": [
    { "criterion": "the parser passes its unit test", "verify": "pnpm test -- parser" },
    { "criterion": "the working tree is clean" }
  ]
}
```

The criteria go into the child's user message as a `<pi-dispatch-done-when>` block, so the child
knows which command to run. When the child comes back, the parent checks each `verify` command against the
**real command receipts** (the exit codes the parent observed). The child's own summary is never
evidence. The terminal notification then reports, per criterion: the command passed
(`hit`), ran and failed (`failed`), was never run (`missing`), or cannot be judged because the
receipts were truncated (`unknown`). A criterion without a `verify` command is reported as
`manual`: a machine cannot check it, so the parent decides.

The receipt comparison reports facts. It does not decide pass or fail or re-run anything; what to do
about a missed criterion is still the parent's call.

**Parent verification and automatic rework.** Separately from the receipt check, if the child finishes
successfully and at least one `doneWhen` entry has a `verify` command, the parent engine itself runs those
commands (in a shell, no model tokens spent) in the task's own working directory (the worktree for isolated
dispatches, otherwise the project root). It records each exit code and the tail of its output (at most 2,000
characters). The result lands as `acceptance` (`{ passed, rounds, checks }`) on the record and in the
terminal notification and `dispatch_list`. The notification says whether parent verification passed.

If any `verify` command fails (non-zero exit code, timeout, or cannot be started), the engine starts another
child for the same task, in the same worktree and with the same `doneWhen`. Its user message carries a
`<pi-dispatch-acceptance-feedback>` block naming the failed commands, their exit codes, and their output
tails. The number of rework rounds is capped by `acceptance.maxRounds` (default 1;
`0` runs verification without reworking, allowed range 0–3). When every command passes, `acceptance.passed`
is `true` and the original terminal semantics are unchanged (`status` is `succeeded`, `doneWhenChecks` kept).
When the rounds run out and checks still fail, `acceptance.passed` is `false` and the task stops at its terminal
state. A child that exited 0 keeps `status` `succeeded`: acceptance is a separate fact, not a status override.
Criteria without `verify`, tasks without `doneWhen`, and failed children never trigger verification or rework.

## Child code tools (`ast_edit`) and the write gate

**Write gate (on by default for children).** In child processes (`depth > 0`) with `writeGate.enabled`, the
extension hooks pi's `tool_call` and `tool_result` events. For `edit` and `write`, it records the target
file's content before the call. After a successful result, it parses the file back with ast-grep for its
extension. If the tree has syntax `ERROR` nodes, it rolls the file back (deleting it if it did not exist before)
and replaces the tool result with an `isError` message asking the child to re-read and retry. For `bash`, it
takes a snapshot of code files in the working directory before the call (supported source extensions only;
hidden directories plus `node_modules` and `dist` are skipped; at most 512 KiB per file and 2,000 files;
over-limit files are skipped and the snapshot records `truncated`). After a successful result it rescans and checks
only new or changed code files. Syntax-broken files are rolled back to their snapshot content (newly created
ones are deleted) and the result becomes an error asking the child to use `edit`. Unchanged files are not
parsed, deleted files are not restored (deletion is not a syntax error), and unsupported extensions such as
`.md` and `.json` are skipped. `ast_edit` has its own post-rewrite parse check.

**ast_edit (off by default).** When `astEdit.enabled` is true, children get `ast_edit` for AST-structured
rewrites via ast-grep. It is a two-stage tool:

1. **Preview (nothing written to disk).** Pass `ops` (a list of `{ pat, out }` patterns using ast-grep syntax and
   `$X` metavariables; `out` uses matched text for each `$X`, and an empty `out` deletes the node) and `paths`
   (files, directories, or globs inside the working directory; paths outside it are rejected and directory/glob
   expansion respects `.gitignore`). By default the response is a compact summary with `{ path, replaced, samples }`
   per file (1–2 single-line before/after samples, each line capped at about 160 characters) and a total sample
   budget; when the budget omits samples it sets `samplesTruncated`. Pass `diff: true` to also get line-level diffs
   (changed lines ±1 line of context; capped at 2,000 characters per file and 16,000 characters total, marked
   `…truncated` when cut).
2. **Apply.** Call `ast_edit` again with `resolve` (a short reason string). Before writing, the tool re-runs the same
   rewrites and compares `replaced` counts per file; if they changed it refuses with `stalePreview` and writes
   nothing. A successful `resolve` returns `{ ok, phase: "applied", resolve, writtenCount, replaced }`.

Overlapping edit ranges (`ambiguous`), patterns that do not compile (`pattern-invalid`), and rewrites that
fail to parse afterwards (`parse-error`) are rejected before anything is written. Identity rewrites count in
`replaced`. The rewrites work on JavaScript/TypeScript/TSX and other languages `@ast-grep/napi` supports by extension.

**TUI in-flight rework counter.** In `tui` mode, a task that is currently reworking shows a compact `返工第N轮`
(round N) hint on its in-flight widget line (`reworkRounds` on the record). First-run tasks, queued tasks, and
terminal tasks show no hint. Once terminal, it shows up as `acceptance.rounds` instead.

## Usage budget (`usageBudget`)

`usageBudget` is a soft budget on what one dispatch may use. Give at least one of `maxUsd`
(cumulative cost in dollars) or `maxTokens` (cumulative tokens processed: input + output +
cacheRead + cacheWrite, cache hits included). Each ceiling must be a positive finite number. A
budget with neither is rejected. `maxUsd` is the recommended one.

**Soft gate first.** When the observed usage reaches the ceiling, the child gets one wrap-up
instruction through the steering channel: stop expanding, deliver what you have. In-flight tool
calls are not interrupted.

**Hard gate second.** The child is stopped when observed usage reaches the ceiling times `hardFactor`
(default 2), or when `hardGraceMs` (default 120000 ms) passes after the soft gate without a
delivery. The stop is SIGTERM then SIGKILL, `status` stays `canceled`, and whatever body arrived
is still handed over.

The budget is judged on the usage the parent observed, never on what the child reports. Usage is
only known after a request completes, so the request that exceeded the limit was already paid for and
can overshoot the threshold. The hard gate is a stop threshold on observed usage, not a maximum
charge. `hardFactor: 1` puts the hard gate on the ceiling itself and leaves no wrap-up chance.
A provider that reports no cost counts as zero for `maxUsd`, so a dollar-only budget may not
trigger; `maxTokens` still works, or use a provider that reports cost.

Two edges: the budget is pinned when the dispatch is accepted, so changing it while the task waits
in the queue changes nothing. A dispatch whose report channel is `none` is still judged
against it.

## Dependencies (`dependsOn`)

`dependsOn` takes task ids. The dispatch waits for them.

**Rejected at acceptance** when an id is unknown: no record is written and no slot is taken.
Declare real data or file dependencies only. Independent work should be dispatched in parallel.

**Queued** while a dependency is still running. A blocked task does not hold up the tasks behind
it: independent ones still start.

**Canceled** when a dependency ends in anything but success (failed, canceled, or lost), with the
reason recorded.

**Released** when a dependency's record is no longer in the ledger (a restart, an evicted
record): the dispatch starts instead of waiting forever.

## Isolation and blackboard

Both are off by default. With both off, records, argv, the child's tool list, and the on-disk
layout are unchanged from a plain dispatch.

**`isolation: "worktree"`** puts the child in a separate git worktree with a clean checkout. Three
costs: the checkout has no `node_modules`, so running tests means installing dependencies. The
child must commit its own work, because the parent does not commit for it. Merging is the
parent's job: review, then `git merge --ff-only pi-dispatch/<taskId>`, then remove the worktree
and delete the branch. Outside a git repository the check refuses the dispatch, leaving no record.
**Isolation is not a sandbox**: it isolates the working directory, not the network, the process
tree, or the home directory.

**`blackboard: true`** gives children in this session a shared board they can read and write.
`dispatch_blackboard` reads it from the parent. **Nothing on the board is trusted**: every message
arrives with `trust=unverified`, and any trust a file claims about itself is ignored. Treat it as
leads, not facts. The author stamp is a tool contract, not a security boundary. `readOnly: "strict"`
children can still read and write the board. With a single child there is nothing to exchange, so
the board is just noise.

## Dispatch limits

- **Steering lands after the current tool calls finish.** A long tool call in progress is not interrupted; the
  message enters the child's context after the current tool batch finishes. `sent` only means the
  message reached the mailbox. Delivery is a separate receipt state: `queued`, `delivered`, `seen`,
  `undelivered`.
- **A steer written after the child's last `turn_end` is never delivered.** The child is done. It
  will not be replayed. The parent sees `undelivered` and must dispatch again.
- **A report can predate the last steer.** If the tool-channel report is older than the last
  delivered steer, the record is marked stale and loses its short-window eligibility.
- **One-shot hosts have no steering window.** In `print` and `json` the parent is blocked inside
  `dispatch_task`, so steering only makes sense in `rpc` and `tui`.
- **Notifications arrive on the next turn.** In long-lived hosts the completion notification is
  delivered on the _next_ turn, so a child finishing at the end of turn N is seen at turn N+1.
- **A synchronous wait can be long.** In `print` and `json` the parent's tool call stays open for the
  child's whole run. `timeoutMs` and the stall check bound it.
- **Zero slots available: return immediately.** Under memory pressure `seatCap` is 0. No child in this process
  can finish and free a slot, so the dispatch returns "machine is too tight" rather than hanging.
- **`readOnly: "strict"` is not a sandbox.** It blocks writes, not reads.

## Freehand external agent switch (beta)

Phase 1 can route dispatches from pi children to the external Freehand runtime (`freehand -p - --json`). Freehand runs as its own agent process with its own config, default model, sign-in state, and tool loop; pi-dispatch still owns the queue, seats, worktrees, timeouts, stop, receipt checks, and acceptance. With the switch OFF (default), behavior is byte-for-byte unchanged.

**The switch belongs to the human, not the model.** The `DISPATCH_TASK_SCHEMA` gains no `target` parameter, and `dispatch_config` stays read-only.

- Persistent default: `freehand.enabled` in config (default `false`). Global `~/.pi/dispatch/config.json` or project-bucket config may set this boolean; execution fields such as `executable`, `maxConcurrent`, and `envAllow` are global-only.
- Per-session override: slash command `/freehand on`, `/freehand off`, `/freehand status` (no argument behaves like `status`) updates the current session immediately and refreshes the footer without writing config files. A new `session_start` (`/new`, `/resume`, `/fork`) resets the override to the config default.
- You can also persist it from a terminal with the existing CLI, e.g. `pi-dispatch-config set freehand.enabled true`, then verify with `pi-dispatch-config validate`.
- Requires Freehand CLI installed on the machine (probed via `--version` / `--help` without model calls; pi-dispatch never auto-installs it).

**Three dispatch outcomes.**

1. Switch OFF: dispatch to pi as before.
2. Switch ON and Freehand preflight passes: dispatch to Freehand.
3. Switch ON and Freehand preflight fails: **automatically fall back to pi with the original, unskipped parameters preserved** (so `strict` read-only or budgets are still honored natively by pi).

"Preflight failure" means Freehand itself is unavailable: executable missing or not executable, `--version`/`--help` probe timeout/failure/missing flags, unreadable Freehand `config.json` or empty `model`, or a configured `http://127.0.0.1` / `http://localhost` port refusing TCP connections (local model service not running). Probes use caching and singleflight and finish within 4 seconds total.

It does **not** fall back when Freehand's concurrency slots (`maxConcurrent`, default 2) are full (tasks queue normally) or after Freehand has started running and failed (it finishes honestly as failed, never silently re-dispatched to pi, to avoid duplicate side effects). Invalid task inputs (empty/oversize/NUL text, unknown `dependsOn`, malformed `doneWhen`, `worktree` isolation outside git) are rejected as usual with no record.

**Unsupported parameters are skipped, never fallen back to pi.** When Freehand is healthy, the following 7 optional parameters are skipped (`auditOnComplete` is not among them) in fixed canonical order and the task still goes to Freehand:

- `readOnly` set to `strict` (the yellow note warns it will run writable); `lenient` is not skipped.
- `projectContext` set to `none` (Freehand loads its default context); `auto` is not skipped.
- `allowScripts` set to `true` (pi codemode feature, not available in Freehand).
- `blackboard` set to `true` (no shared blackboard is opened).
- A valid `usageBudget` with `maxUsd`/`maxTokens` (Freehand only reports usage at the end, so live budget gates are impossible; malformed budget values with no limit are still rejected by the general budget gate).
- `thinkingLevel` when it has no exact `--effort` mapping (`off` maps to `none` and `low`/`medium`/`high`/`xhigh`/`max` map to themselves; `minimal` is skipped).
- `model` ending in a pi `:thinking` level suffix such as `:high` (the whole `model` override is skipped so Freehand uses its own default model). Plain model strings pass through `--model`, and an omitted `model` never inherits the parent pi session model.

Skipped names are stored in `record.skippedParams`, never appear in the child's argv/prompt, and never produce fake budget receipts; the dispatch tool return also includes a short note so the model knows those constraints were skipped.

**TUI display and yellow prompt.**

- When ON, the bottom footer always shows `freehand（beta）` (or `freehand（beta） · 异常降级 pi` during a fallback episode, still containing `freehand（beta）`); when OFF it clears.
- On parameter skip or preflight fallback, a single host `warning` notification renders a theme-yellow line in the TUI transcript (persistent for review, coalesced per signature over 5 seconds), and a yellow line painted with the theme warning color appears in the active widget (strictly counted within the 10-line budget; the widget still clears when all tasks finish).
- The skip message fits on one line of at most 160 characters and always preserves the risk phrases for writable mode and missing token/USD budget cap.

### /freehand review, diff and undo commands

While Freehand runs, it writes turn snapshots into its own shadow Git repository. On completion, the parser captures the session `path` from the `session` event and the engine pins the checkpoint anchor `freehandSnapshot` (`sessionDir`, `commit`, `end`, `entryCount`) into the task record and persists it (no anchor is invented when there is no valid checkpoint or a read-only turn left none). The following commands are triggered **only by the human** on the slash-command layer; the model has no tool or parameter that can invoke Undo.

- `/freehand diff <taskId> [path] [--now]`: by default shows the snapshot diff for that turn (`commit→end`), **not** a diff against the current working tree, with an optional relative path filter. Adding `--now` (before or after the path) compares **the turn's end snapshot `end` → the live current working directory**, surfacing post-turn edits: it includes newly created on-disk regular files not ignored by `.gitignore` (via read-only `git ls-files --others --exclude-standard`), while still excluding `left_out` and `.gitignore`-ignored paths; symlinks and directories on disk are never followed/read as regular files (preventing out-of-tree reads), and git runs strictly read-only (no index writes, no `hash-object -w`, no `--no-index`). Its text begins with a header marking the live `end → current` comparison, and the patch is code-point truncated under `maxChars`. The full patch is written to a private temp directory (`0700`) as a `.patch` file (`0600`), and its path is included in the review text.
- `/freehand review [taskId]`: produces a **snapshot review** card with three explicit states: `changes` (snapshot changes in N files), `no-changes` (0 file changes within snapshot coverage — read-only or no snapshot-covered edits), and `unavailable` (missing/corrupt index, invalid checkpoint, etc. — never misreported as 0 changes). The card states it reconciles file changes from Freehand snapshots, does not issue a `verified` self-report verdict, and scrubs absolute paths and control/bidirectional characters from failure reasons. Passing `taskId` (or a unique prefix of ≥4 characters) queries directly; omitting it opens a selector of recent terminal Freehand tasks when the host supports `ui.select`, or asks for an explicit `taskId` in non-interactive hosts.
- `/freehand undo <taskId> [confirm]`: shows a preview listing files to restore (`write`) or remove (`delete`) (up to 20 entries plus an overflow count) together with three honest boundary notes. `confirm` (or `--yes`) executes immediately. Without `confirm`, interactive UIs show a confirmation menu (`确认恢复这些文件` / `取消`), while non-interactive environments **never execute on their own** and print the preview with a `confirm` hint. On success it records an `undone` receipt (`source: "human"` with timestamp and restored/removed files), surfaced conditionally in `dispatch_list`, and **does not rewrite** the historical `deliverable` or `acceptance` verdicts. A second Undo of the same task is rejected as `already-undone` (idempotent protection against double-click rollbacks).
  - Safety policy: conservative whole-file matching (if a target file was modified after the turn, changed kind to directory/symlink, or a file deleted in the turn reappeared on disk, the whole undo is rejected with **0 files changed**); `left out` paths (for example a pre-existing gitignored `secret.env` that shows up as added later) are never deleted as turn additions; checkpoint `expectedCommit/End/EntryCount` must match; overlapping sessions in the same directory are rejected; in-process `inFlight` mutex plus a lock; private backup, post-write hash checks, `snapshots.json` raw-text compare-and-swap, and compensating rollback on failure. It never uses `force` or runs mutating git commands such as `git checkout/reset/clean`.
  - Boundaries: it **restores working-tree files to their pre-turn state only and never reverts commits already on project Git branches**; for `worktree` tasks whose branch was already merged, commits in the main repository are not withdrawn. Gitignored paths, `node_modules`, large files (Freehand skips files over 10MB by default), and files missing from snapshots due to timeouts are outside recovery scope. Checkpoints are subject to Freehand's 30-day / 100-entry retention and `freehand gc`.
- **Presentation and `auditOnComplete` boundary**: review/undo results are posted as persistent custom messages (`customType: "freehand-review"`, `triggerTurn: false` so no model turn is triggered) plus a short `notify` line (falling back to a compact widget when `sendMessage` is unavailable). `auditOnComplete: true` is **no longer skipped** on Freehand and instead triggers snapshot review: on `succeeded`/`failed` it appends a snapshot review summary to the TUI / non-Orca completion notice (and writes a snapshot review HTML card page with `::orca-visual` in native Orca sessions; `canceled`/`lost` are skipped, and tasks already `undone` are marked as such); tasks that fell back to pi keep the native pi log audit card. Manual `/freehand review` and `/freehand diff` remain available, and `auditOnComplete` authorization stays session-memory-only (never persisted in `TaskRecord`). The model can read the `.patch` path printed in the review text to inspect full diffs and can read `undone` in `dispatch_list` to see whether a task was rolled back.

**Capability boundaries and receipt honesty.**

- **No mid-run steering**: a one-shot Freehand process closes stdin after reading the prompt. `dispatch_steer` on it fails clearly (and it is excluded from `/steer` choices); steering remains a pi-child feature.
- **File rollback goes through human `/freehand undo`**: the model cannot call Undo, but a human can roll back snapshot-covered working-tree files with `/freehand undo <taskId>` (no git commit rollback, historical verdicts preserved; see the section above).
- **No enforced read-only**: skipping `strict` means Freehand can write files. Use `isolation: "worktree"` and review the diff for sensitive work.
- **No automatic rework**: parent `verify` and `doneWhen` receipt checks still run and write `acceptance`, but failed acceptance does not trigger automatic rework rounds. Playbook is off by default for Freehand (injected only with explicit `playbook: true`).
- **Exit code 0 is not completion**: Freehand exits 0 for `stopped_max_cost`, `stopped_max_turns`, and `stopped_refusal`. pi-dispatch checks `result.status` and treats only `done` as normal completion.
- **Receipt sources**: bash exit codes come from the harness's trailing exit tag; hook/argument-blocked calls that never ran do not produce command attendance receipts. Write paths use the same redirection attribution as pi when the whole command exits 0. Freehand's `input_tokens` includes cached and cache-write tokens, which are subtracted when mapping `input` so cache is not double-counted. `cost_usd` is omitted from ledger cost by default because missing model pricing silently yields 0 (`trustCostUsd` opts in).
- **Directory trust**: a fresh worktree path may not be `trusted` in Freehand. Freehand then loads no project AGENTS.md or project skills (user-level instructions still load) without prompting. pi-dispatch never edits Freehand's trust config; it records `projectInstructionsApplied: false` and surfaces this in `dispatch_list` and the terminal notification without falling back to pi.
- **Stop and restart cleanup**: Freehand runs each bash command in a new session/process group, so stop sends SIGINT to Freehand's direct pid first for self-cleanup, then kills the recorded descendant tree after a grace period. `ownedProcess` is persisted right after spawn so a restarted parent can verify process identity and clean orphans as `lost`. Raw protocol events are redacted to `trace.jsonl` for review, while `output.log` holds the deliverable text for `dispatch_read`.
- **Manual live suites** (spend model money, excluded from default tests): after `pnpm build`, run `pnpm test:mode` for the default modes legs, `pnpm test:mode --suite fh-switch` for the four switch scenarios (real pty/pyte yellow checks, non-zero fail if pyte is missing), `pnpm test:mode --suite blind-route` for blind route checking, or `pnpm test:mode --suite blind-ab` for blind pi-vs-Freehand A/B.

## Documentation

- [`docs/spec/core-spec.html`](./docs/spec/core-spec.html): design and the delivery verdict rules
- [`GLOSSARY.md`](./GLOSSARY.md): terms used in records, receipts, and specs
- [`CHANGELOG.md`](./CHANGELOG.md): release notes from 0.7.0 onward, in English
- [`CHANGELOG.zh-CN.md`](./CHANGELOG.zh-CN.md): full Chinese history, including 0.7.0 onward
- [`CONTRIBUTING.md`](./CONTRIBUTING.md): build, test, and the breakpoint discipline
- [`AGENTS.md`](./AGENTS.md): working notes for coding agents (in Chinese)
- [`workflows/release.md`](./workflows/release.md): release procedure (in Chinese)

## License

MIT, see [LICENSE](./LICENSE).
