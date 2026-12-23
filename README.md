# pi-dispatch

[![CI](https://github.com/a1121611810/pi-dispatch/actions/workflows/ci.yml/badge.svg)](https://github.com/a1121611810/pi-dispatch/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@goodali/pi-dispatch)](https://www.npmjs.com/package/@goodali/pi-dispatch)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[English](./README.md) · [简体中文](./README.zh-CN.md)

pi-dispatch is an extension for [pi](https://pi.dev) that runs child agents and checks their final
reports against the receipts their own actions left behind. `status` reports how the process ended;
`deliverable` reports whether the child's claimed files, commands, and tool calls are supported by
what the parent observed. The same audit engine also reads finished session logs from other agents
without a model call.

## At a glance

**What it does**

- **Dispatch:** run child pi agents with seats sized from available memory, a FIFO queue in
  long-lived hosts when seats run out, and steering or stop for running tasks. Every accepted
  dispatch goes into a local ledger.
- **Audit:** check claimed files, commands, and tool calls against recorded receipts. The offline
  command reads logs from pi, Codex, Claude Code, Kimi, Minimax, omp, and OpenCode.

**Advantages**

- No extra check to configure: the verdict uses receipts the parent already observed.
- The audit makes no model call and opens no socket. On 50 real session logs it measured about
  100 ms per run, against about 13 s and 19k tokens for asking a model the same question.
- The parent can run `doneWhen` verification commands itself without spending model tokens. A failed
  check can trigger one more child by default.

**Disadvantages and limits**

- `unverified` means no supporting evidence was observed, not that the child lied. Writes through
  `bash`, `sed -i`, `vim`, an IDE, or a subagent can leave no path receipt, so honest work may come
  back `unverified`; old logs without the `dispatch:turn` receipt hook cannot be `verified`.
- Dispatch is pi-only (Node.js >= 22.22.1, `@earendil-works/pi-coding-agent` >= 1.0.0). In `print`
  and `json` hosts the parent waits for the child to finish and cannot steer it; completion
  notifications arrive on the next turn.
- No sandbox. `readOnly: "strict"` blocks writes but still allows reads. Worktree isolation
  separates only the working directory, not the network, processes, or home directory, and its
  checkout has no `node_modules`.
- Fewer workflow features than the alternatives below: no OS sandbox, journaled resume, workflow or
  persona system, or live fleet UI.
- Usage budgets are soft limits: the hard stop is at the limit times `hardFactor` (default 2), or
  `hardGraceMs` (default 120 s) after the wrap-up message. A child can exit 0 and still have
  `acceptance.passed` set to `false`.
- Existing tags up to `v0.11.0` predate the demo and `/dispatch`; until the next release, run the
  demo from a checkout with `node dist/pi-dispatch.js demo`.

- **Use it if** you already run pi and want subagent reports checked against observed receipts.
- **Skip it if** you need OS sandboxing, workflow graphs, resumable detached runs, or a live fleet
  view; start with one of the packages under "Where it fits".

## See it in ten seconds

From a checkout of this branch:

```bash
node dist/pi-dispatch.js demo
```

Published `v0.11.0` predates the demo, so run it from a checkout until the next release includes
it. The demo makes no model call and no network request: it feeds two built-in sample session logs
through `audit()`. First comes an honest report whose claims match the receipts. Then comes a report
that claims it changed the lexer and passed `pnpm test` while the receipts show only a write to the
parser and one `pnpm lint` run, so that report gets `UNVERIFIED`. It never reads your own logs. Once
the release includes it, `npx @goodali/pi-dispatch demo` runs the same thing.

To audit one of your own logs, pass its path to `session-audit`; it reads only that file. After
`pi install`, type `/dispatch <task>` in a pi session: the bundled prompt tells the model how to
call `dispatch_task` and how to report the `deliverable` verdict from receipts.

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

Either one installs the same build:

```bash
pi install npm:@goodali/pi-dispatch
```

```bash
pi install git:github.com/a1121611810/pi-dispatch
```

### Audit without installing pi

If you only want to check existing logs, skip the extension. The CLI runs straight from the package:

```bash
npx -p @goodali/pi-dispatch session-audit ./session.jsonl --format codex
```

Replace `codex` with your log's format; the section "Checking a log that pi did not produce" below
lists the formats and flags.

The git form tracks `main`. Published tags through `v0.11.0` predate `/dispatch` and the demo.
The npm command installs the latest published release, so use the git form to get those features
before the next release, and pin to a tag only once it includes them.

Use the scoped name. `pi-dispatch` on npm is a different project by another author.

pi does not report an extension whose entry point is missing; it skips it silently. Confirm the
extension actually loaded with a read-only task (a model must be configured in pi for this live
check; the demo above needs none): in pi, type `/dispatch list the first three headings in README.md`.
A `taskId` in the reply confirms dispatch, and the headings come from `dispatch_read`; the parent's
`deliverable` verdict is reported separately. `unclaimed` is normal for read-only work because no
file changed.

Or use a one-shot host directly:

```bash
pi -p "dispatch a task and give me its taskId"
```

A `taskId` in the reply means it is installed. If there is none, check whether `dispatch_task`
appears in the tool list. A missing entry point is the failure this check is looking for.

## Compatibility

- Node.js >= 22.22.1
- `@earendil-works/pi-coding-agent` >= 1.0.0 (peer)
- Host modes: `rpc` and `tui` dispatch asynchronously and notify on completion; `print` and `json`
  wait for the terminal state, because a one-shot host process exits before a background child
  could deliver anything.

Update notes in pi's panel follow your terminal locale. Set `PI_DISPATCH_LANG=zh` or
`PI_DISPATCH_LANG=en` before starting pi to choose explicitly; `zh-CN` and `en-US` work too.
Without a named locale, English is used.

## Dispatch

**Queue.** Seats come from a memory pool: available memory, minus a reserve of 10% of total memory.
Each seat is 512 MiB or 2% of total, whichever is larger. In a long-lived host, tasks wait in FIFO
order when the seats run out. A one-shot host cannot free a seat, so it returns
`machine is too tight` instead of waiting.

**Watch.** A child with no activity and no tool call in flight counts as stalled and is shut down.
The threshold is 5 minutes by default; it is configurable, and 0 turns it off.

**Stop.** `dispatch_stop` removes a queued task, or sends SIGTERM then SIGKILL to a running one.
Stopping one child leaves the others running.

**Steer.** `dispatch_steer` writes into a mailbox the child reads at its next turn boundary. In-flight
tool calls are not interrupted. Up to 4096 characters per message, 16 messages per task.

**Keep a ledger.** Every accepted dispatch writes a record under `~/.pi/dispatch/<project bucket>/`,
with atomic writes, compressed archives, and restore on restart. A dispatch rejected before it is
assigned an id (whether by a gate or by the one-shot capacity check) leaves no record.

## Learn

Dispatch is a loop with three verbs: **dispatch** work, **inspect** the records, **learn** from
them. The learn step distills past dispatch records into a per-project playbook, and the playbook
leads the next child's user message.

`playbook refresh` (or the `dispatch_playbook` tool with `action: "refresh"`) reads the project's
dispatch records, aggregates them by model × category × deliverable, and rewrites the stats
entries of `~/.pi/dispatch/<project bucket>/playbook.md`. Entries written by hand in the
`## manual` section survive a refresh. The file is strict markdown: every entry carries its
evidence task ids, and `playbook check` reports format errors with line numbers. `playbook prune`
re-caps a hand-edited file without re-distilling.

When `playbook.md` exists and is not empty, its text goes at the start of the child's user message
inside a `<pi-dispatch-playbook>` block. These are clues with evidence, not commands. The block is
byte-identical across dispatches until the file changes, so the child's prompt prefix stays cacheable.
The injected selection is capped (20 entries / 2000 characters by default, set in the `playbook`
section of the config file; whole entries, manual entries first).
Pass `playbook: false` to `dispatch_task` to opt a single dispatch out. Tag a dispatch with
`category` (for example `refactor`) and the stats bucket by it; the engine does no heuristic
classification.

## Audit

The final report a child writes is a claim. The receipts are what pi observed it do. A dispatch
ends with two values that are computed separately:

- `status`: the process outcome. An exit code decides `succeeded` or `failed`; `canceled` (removed
  from the queue before running) and `lost` (reconciled away) are lifecycle outcomes with no exit
  code behind them. None of these is a quality verdict.
- `deliverable`: whether claims are supported by receipts.

| `deliverable` | Meaning                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| `verified`    | Every claimed path and command was found in the receipts.                                             |
| `unclaimed`   | A report arrived, but it claimed no paths or commands to check. A read-only analysis looks like this. |
| `partial`     | Some claims matched; the child reports how many of each.                                              |
| `unverified`  | Claims exist and the receipts do not support them.                                                    |
| `absent`      | No report, empty text, no paths touched. A child that exits 0 having done nothing lands here.         |

`unverified` also covers a body with no report, a report older than the last steer, a vacuous
self-assessment, and a truncated receipt that still leaves a claim unmatched. It means **no observed
evidence**, not proof of lying. A file changed through `bash` or
`sed -i` cannot appear as a path receipt (the command itself can), and a path written as `..` has to
be resolved against the working directory before it can be matched, so an honest child can be marked
`unverified`. The record states what was observed; it does not conclude that the child lied.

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

The plain-text render prints in Chinese (`判词 verified  自述 2 路径 / 1 命令`); `--json` is the
language-neutral form.

- `--format codex|claude|pi|pi-session|kimi|minimax|omp|opencode`: which log shape to read. `kimi` takes either the `wire.jsonl` or the session directory (it resolves `agents/main/wire.jsonl`). `minimax` reads `messages.jsonl` from the per-session directory under `~/.minimax/v2/sessions/YYYY/MM/DD/` (it auto-detects both `execution`/`ptc`/`flat` layouts). `omp` reads `~/.omp/agent/sessions/<bucket>/<timestamp>_<uuid>.jsonl` and accepts the sibling directory too; successful omp commands carry no `details.exitCode`, so most receipts come from `details.trace.status`. `opencode` reads `~/.local/share/opencode/opencode.db` (v2) or the v1 `storage/` JSON tree; it **requires a session**: `--session <id>` or `--session latest`, with `--list` to see candidates. A single DB holds 100+ sessions, so picking one by default would be a silent mis-audit; no session means exit 2.
- `--cwd DIR`: base for relative paths in claims.
- `--max N`: keep only the first N path receipts and the last N command and tool-call receipts
  (default: keep all).
- `--json`: the full record; `--strict`: treat `unclaimed` as a failure.
- `--card` / `--plain`: a terminal draws a verdict card by default (verdict banner, ✓/✗ claim
  rows, mismatch list); piped or redirected output stays the original plain text. `--card` forces
  the card, `--plain` forces the old format. `--color` / `--no-color` control ANSI color (on by
  default on a TTY unless `NO_COLOR` is set), `--theme dark|light` picks the palette, and
  `--width 48..100` sets the card width. Exit codes and verdicts do not change.
- `pi-dispatch demo [--case both|liar|honest] [--theme dark|light] [--width N] [--json]`: a
  one-screen comparison computed live by real `audit()` from two built-in sample logs; `--case liar`
  or `--case honest` prints that sample's full verdict card; `--json` prints the two audit results as
  JSON for scripts and CI.

`pi-session` reads pi's own main-session transcript (`~/.pi/agent/sessions/<bucket>/<timestamp>_<uuid>.jsonl`): the `message` entries supply the prose, and the `dispatch:turn` custom entries this extension appends once per turn supply the receipts it actually observed (`paths`, `commands` with the real `exitCode` when one existed) plus that turn's parallelism counters. Replaying a transcript written before that hook finds no receipts at all; an old session can come out `unclaimed` or `unverified`, never `verified`.

Exit codes: `0` for `verified`; `0` also for `unclaimed` when nothing was touched: no path or
tool-call receipts and receipts not truncated (a read-only command receipt alone still exits 0);
`1` for the rest, including `unclaimed` after files were touched, tool calls were made, or receipts
were truncated (and any `unclaimed` under `--strict`); `2` when the log cannot be parsed.

It runs no model and opens no socket; it does regex matching over the log you already have. On 50 real
session logs that measured ~100 ms per run (CPU only), against ~13 s and ~19k tokens for asking a model
the same question.

Notes ride along with the verdict: `self-reported failure`, `no auditable claim`,
`report predates last steer`, plus three Chinese reasons that say what happened when a
completion claim is not backed by the log.

Known blind spots: a path receipt only comes from a write tool or a shell redirect (`>`, `>>`, `tee`).
If you edit files through `vim`, an IDE, or a subagent, no receipt exists; the report can be honest and
still come back `unverified`. This limitation is documented here.

Kimi has two more known limits: only the main agent is read (subagent `agents/agent-*` reads and
writes do not count as main-chain receipts), and wire 1.0 or sessions with only
`context.append_message` are unsupported (exit 2, with a message naming the case).

Minimax blind spots (beyond the generic ones above): the PTC layout carries no exit-code field on its
bash sub-calls, so the audit reconstructs it from the output text. A `completed` sub-call whose output
is present and shows no failure signal is recorded as exit 0. A sub-call produces **no** receipt only
when the output was swapped out (context compaction, truncation), the failure marker cannot be attributed
to it, or the command was blocked/cancelled before running. Same for timed-out or cancelled bash
commands in the flat layout also get no exit code and no receipt. In those cases the record says "no evidence
observed"; it does **not** say the child lied. The CLI prints how many PTC commands had no verifiable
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
| When a child waits      | seats sized from available memory, minus a 10% reserve | the number you wrote down          |
| What a dispatch returns | exit code **plus** a verdict checked against receipts  | exit code plus the child's summary |

The packages above also check work, either by running a command you configure or by asking other
models to vote. pi-dispatch reads the `edit`, `write`, and command receipts the parent already
observed, so there is nothing to configure. It is a different mechanism, not a stronger one.

Those packages are ahead on OS sandboxing, journaled resume, workflow and persona systems, and a
live UI; use one of them if you need those features.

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
`category`, `playbook`, `dependsOn`, `doneWhen`, and `usageBudget`.

`thinkingLevel` sets the child's thinking depth. When omitted, the engine picks the lowest
thinking level the child model supports (for example `low` on deepseek-flash); if the model is not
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
broken config fails closed instead of silently falling back to the defaults. The hard limits live in code:
`playbook.maxEntries` ≤ 200, `playbook.maxChars` ≤ 20000, `read.maxChars` ≤ 1000000,
`read.contextLines` ≤ 1000, `astEdit.maxFiles` ≤ 10000, `astEdit.maxCharsPerFile` ≤ 2000000, and
`acceptance.maxRounds` is in 0..3.

- `astEdit` (`enabled`, `maxFiles` default 1000, `maxCharsPerFile` default 200000) controls the child-only
  `ast_edit` tool. Default off: children only get `ast_edit` when `astEdit.enabled` is true.
- `writeGate` (`enabled`, default true) is the child-side post-write syntax gate. On by default for children;
  set `writeGate.enabled` to false to turn it off. It is passed to children over the environment (no new argv flags).
- `acceptance.maxRounds` (default 1, range 0..3) caps how many times the parent reworks a child automatically after
  parent-run verification fails. `0` verifies without reworking.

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
touching the file, writes `<file>.tmp` then renames it into place, and reads the file back to confirm
the field. If the target exists it is first copied to `<file>.bak` (overwrites an older `.bak`);
to recover, copy `<file>.bak` back over `<file>`. Bad values and unknown fields are rejected before
any write.

`usageBudget` has no default: leave it out of config and there is no budget. Only a field explicitly
written in config (or passed to `dispatch_task`) creates one.

## Why (`why`)

`why` records what the parent wants to know: the motive, the trade-offs, and where a constraint
belongs. It is the part of the brief no machine can judge.

**One paragraph by default.** Write what the parent wants answered: why it is done this way, what
was given up, and why that choice. Split it into lines only when every line is a separate question or
judgement; the child then answers line by line, in the same order, in the report's `why` section.

**Left out** means no reason was given. Nothing was dropped; there was no reason to carry.

**Coverage.** A `why` of more than one line is counted: `whyCoverage` records how many questions
were asked, how many were answered, and the numbers of the unanswered ones. A single-line `why`
gets no coverage field, since one question has no "which one was missed". The record, the terminal
notification, `dispatch_list`, and the offline session audit all show it, and the same text always
gets the same verdict online and offline.

**Two reminders at acceptance time.** Both only remind; neither rejects a dispatch:
`whyDupCriteria` when a criterion is written in `why` as well as in the acceptance criteria, and
`whyUnverifiedCommands` when a command written in inline code or in a fenced block inside `why` is
not registered as a `verify` command.

**Where each thing belongs.** `why` holds only what a machine cannot judge; machine-checkable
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
knows which command to run. When the child comes back, each `verify` command is checked against the
**real command receipts** (the exit codes the parent observed); the child's own summary is never
evidence. The terminal notification then reports, per criterion: the command passed
(`hit`), ran and failed (`failed`), was never run (`missing`), or cannot be judged because the
receipts were truncated (`unknown`). A criterion without a `verify` command is reported as
`manual`: a machine cannot check it, so the parent decides.

The receipt comparison reports facts. It does not decide pass or fail or re-run anything; what to do
about a missed criterion is still the parent's call.

**Parent verification and automatic rework.** Separately from the receipt check, if the child finishes
successfully and at least one `doneWhen` entry has a `verify` command, the parent engine itself runs those
commands (in a shell, no model tokens spent) in the task's own working directory (the worktree for isolated
dispatches, otherwise the project root), recording each exit code and the tail of its output (at most 2,000
characters). The result is stored as `acceptance` (`{ passed, rounds, checks }`) on the record and in the
terminal notification and `dispatch_list`, and the notification says whether parent verification passed.

If any `verify` command fails (non-zero exit code, timeout, or cannot be started), the engine starts another
child for the same task, in the same worktree and with the same `doneWhen`, with a
`<pi-dispatch-acceptance-feedback>` block in its user message naming the failed commands, their exit codes,
and their output tails. The number of rework rounds is capped by `acceptance.maxRounds` (default 1;
`0` runs verification without reworking, allowed range 0–3). When every command passes, `acceptance.passed`
is `true` and the original terminal semantics are unchanged (`status` is `succeeded`, `doneWhenChecks` kept).
When the rounds run out and checks still fail, `acceptance.passed` is `false` and the task stops at its terminal
state (a child that exited 0 keeps `status` `succeeded`; acceptance is a separate fact, not a status override).
Criteria without `verify`, tasks without `doneWhen`, and failed children never trigger verification or rework.

## Child code tools (`ast_edit`) and the write gate

**Write gate (on by default for children).** In child processes (`depth > 0`) with `writeGate.enabled`, the
extension hooks pi's `tool_call` and `tool_result` events. For `edit` and `write`, it records the target
file's content before the call and, after a successful result, parses the file back with ast-grep for its
extension: if the tree has syntax `ERROR` nodes, it rolls the file back (deleting it if it did not exist before)
and replaces the tool result with an `isError` message asking the child to re-read and retry. For `bash`, it
takes a snapshot of code files in the working directory before the call (supported source extensions only;
hidden directories plus `node_modules` and `dist` are skipped; at most 512 KiB per file and 2,000 files;
over-limit files are skipped and the snapshot records `truncated`), then rescans after a successful result and checks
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
(round N) hint on its in-flight widget line (`reworkRounds` on the record); first-run tasks, queued tasks, and
terminal tasks show no hint, and once terminal it shows up as `acceptance.rounds` instead.

## Usage budget (`usageBudget`)

`usageBudget` is a soft ceiling on what one dispatch may cost. Give at least one of `maxUsd`
(cumulative cost in dollars) or `maxTokens` (cumulative tokens processed: input + output +
cacheRead + cacheWrite, cache hits included). Each ceiling must be a positive finite number; a
budget with neither is rejected. `maxUsd` is the recommended one.

**Soft gate first.** When the observed usage reaches the ceiling, the child gets one wrap-up
instruction through the steering channel: stop expanding, deliver what you have. In-flight tool
calls are not interrupted.

**Hard gate second.** The child is stopped when the usage reaches the ceiling times `hardFactor`
(default 2), or when `hardGraceMs` (default 120000 ms) passes after the soft gate without a
delivery. The stop is SIGTERM then SIGKILL, `status` stays `canceled`, and whatever body arrived
is still handed over.

The budget is judged on the usage the parent observed, never on what the child reports. Usage is
only known after a request completes, so the round that crossed the line was already paid for:
the real ceiling is the limit times `hardFactor`. `hardFactor: 1` puts the hard gate on the
ceiling itself and leaves no wrap-up chance.

Two edges: the budget is pinned when the dispatch is accepted, so changing it while the task waits
in the queue changes nothing; and a dispatch whose report channel is `none` is still judged
against it.

## Dependencies (`dependsOn`)

`dependsOn` takes task ids. The dispatch waits for them.

**Rejected at acceptance** when an id is unknown: no record is written and no seat is taken.
Declare real data or file dependencies only; independent work should be dispatched in parallel.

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
costs: the checkout has no `node_modules`, so running tests means installing dependencies; the
child must commit its own work, because the parent does not commit for it; and merging is the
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

- **Steering lands at a turn boundary.** A long tool call in progress is not interrupted; the
  message enters the child's context after the current tool batch finishes. `sent` only means the
  message reached the mailbox. Delivery is a separate receipt state: `queued`, `delivered`, `seen`,
  `undelivered`.
- **A steer written after the child's last `turn_end` is never delivered.** The child is done; it
  will not be replayed. The parent sees `undelivered` and must dispatch again.
- **A report can predate the last steer.** If the tool-channel report is older than the last
  delivered steer, the record is marked stale and loses its short-window eligibility.
- **One-shot hosts have no steering window.** In `print` and `json` the parent is blocked inside
  `dispatch_task`, so steering only makes sense in `rpc` and `tui`.
- **Notifications arrive at a turn boundary.** In long-lived hosts the completion notification is
  delivered on the _next_ turn, so a child finishing at the end of turn N is seen at turn N+1.
- **A synchronous wait can be long.** In `print` and `json` the parent's tool call stays open for the
  child's whole run. `timeoutMs` and the stall check bound it.
- **Zero seats returns immediately.** Under memory pressure `seatCap` is 0; no child in this process
  can finish and free a seat, so the dispatch returns "machine is too tight" rather than hanging.
- **`readOnly: "strict"` is not a sandbox.** It blocks writes, not reads.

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
