# pi-dispatch

[![CI](https://github.com/a1121611810/pi-dispatch/actions/workflows/ci.yml/badge.svg)](https://github.com/a1121611810/pi-dispatch/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@goodali/pi-dispatch)](https://www.npmjs.com/package/@goodali/pi-dispatch)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

[![pi-dispatch: subagent dispatch with receipts](https://raw.githubusercontent.com/a1121611810/pi-dispatch/main/assets/social-preview.png)](https://pi.dev/packages/@goodali/pi-dispatch)

Delegate work to child agents from [pi](https://pi.dev), then check what they say they did.

- **Coordinate** (default in long-lived hosts): the main session reviews while child executors plan
  their own Workflow, run to completion, and come back for a `pass` or a same-session `redo`.
- **Dispatch** sizes seats from a memory budget, caps concurrent coordinators, queues the rest FIFO,
  and can stop, pause, resume, or steer a child.
- **Audit** reads any session log — pi, Codex, Claude Code — and matches each claim against the
  receipts the agent's own actions left behind. No model call, and it works on logs pi never wrote.

```
Coordinate (live, inside pi; on by default in rpc/tui)
  depth 0: dispatch_task ──▶ seat pool + maxConcurrent ──▶ depth 1 executor
           (goal + doneWhen in taskDescription)               workflow_plan / workflow_step
  clean exit ──▶ awaiting_review (seat released)               └─▶ workflow.jsonl
           ├─▶ dispatch_review pass ──▶ succeeded
           └─▶ dispatch_review redo ──▶ pi --session <file> (round+1, context kept)
  dispatch_stop intent:"pause" ──▶ paused ──▶ dispatch_resume ──▶ same session
  dispatch_steer ──▶ mailbox ──▶ child reads at next turn boundary
  dispatch_stop  ──▶ SIGTERM ──▶ SIGKILL

Audit (evidence base; also offline on any log)
  claims vs receipts ──▶ deliverable: verified / unclaimed / partial / unverified / absent
  CLI: session-audit          library: @goodali/pi-dispatch/audit
```

## Install

Either one installs the same build:

```bash
pi install npm:@goodali/pi-dispatch
```

```bash
pi install git:github.com/a1121611810/pi-dispatch
```

Auditing needs neither: `npx @goodali/pi-dispatch session-audit ./session.jsonl --format codex`
runs straight from the package.

The git form tracks `main`; append `@v0.8.1` to pin. The npm form takes `@0.8.1`.

Use the scoped name. `pi-dispatch` on npm is a different project by another author.

pi does not report an extension whose entry point is missing — it skips it silently. Confirm the
extension actually loaded:

```bash
pi -p "dispatch a task and give me its taskId"
```

A `taskId` in the reply means it is installed. If there is none, check whether `dispatch_task`
appears in the tool list — a missing entry point is the failure this check is looking for.

## Compatibility

- Node.js >= 22.22.1
- `@earendil-works/pi-coding-agent` >= 1.0.0 (peer)
- Host modes: `rpc` and `tui` dispatch asynchronously and notify on completion; `print` and `json`
  wait for the terminal state, because a one-shot host process exits before a background child
  could deliver anything. Coordinator mode runs in `rpc` and `tui`; one-shot hosts dispatch directly.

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
Stopping one child leaves the others running. In coordinator mode, `intent: "pause"` parks a running
executor as `paused` instead of canceling it.

**Steer.** `dispatch_steer` writes into a mailbox the child reads at its next turn boundary. In-flight
tool calls are not interrupted. Up to 4096 characters per message, 16 messages per task.

**Keep a ledger.** Every accepted dispatch writes a record under `~/.pi/dispatch/<project bucket>/`,
with atomic writes, compressed archives, and restore on restart. A dispatch rejected before it is
assigned an id — by a gate, or by the one-shot capacity check — leaves no record.

## Coordinator mode

Coordinator mode is **on by default** in long-lived hosts (`rpc` and `tui`). It turns the main
session (depth 0) into a reviewer: executors (depth 1) do the work, and Audit supplies the evidence
for the review. Toggle it with `/coordinator on|off|status`, which writes
`<bucket>/coordinator.json`. The config snapshot is pinned when a task is accepted, so the switch
only affects new dispatches; with it off, records and `dispatch_list` output match 0.7.8
byte-for-byte.

**Review loop.** Each dispatch is a short-lived executor: the coordinator states the goal and
acceptance criteria (`doneWhen`) in `taskDescription`, and the executor breaks the work into a
Workflow via `workflow_plan` / `workflow_step`, appended to `<bucket>/tasks/<id>/workflow.jsonl`. A
clean exit moves the task to `awaiting_review` and releases its seat. The coordinator checks the
report and Audit verdict against the acceptance criteria:

- `dispatch_review({ taskId, decision: "pass" })` marks it `succeeded`. With `strictAudit: true`,
  non-`verified` deliveries are rejected.
- `dispatch_review({ taskId, decision: "redo", feedback })` resumes the **same session** via
  `pi --session <file>` at `round + 1`, keeping prior context.
- `dispatch_stop({ taskId, intent: "pause" })` parks a running executor as `paused`;
  `dispatch_resume` continues the same session. Timeouts, stalls, and hard budget limits stay
  terminal.

**Executors stay single-layer.** Children at depth > 0 never get `dispatch_*` tools, and a
lightweight `tool_call` guard rejects bash commands that launch another `pi` (a string check, not a
sandbox). Executor thinking defaults to the model's lowest supported reasoning level — not a
hard-coded `off` — and can be overridden with `coordinator.executorThinking` or per-task
`thinkingLevel`.

**Bounded parallelism.** Coordinator executors run under both the memory seat pool and
`coordinator.maxConcurrent` (default 3). Same-tick batch dispatches count toward the cap too: with
`maxConcurrent: 3`, a 4-way burst queues the fourth executor until a slot frees. One dispatch runs
one executor serially through its own Workflow; split a large request into independent dispatches to
run in parallel.

**Configuration.** `<bucket>/coordinator.json` accepts:

| Key                | Default       | Meaning                                                      |
| ------------------ | ------------- | ------------------------------------------------------------ |
| `enabled`          | `true`        | Coordinator review loop for new dispatches                   |
| `strictAudit`      | `false`       | Reject `pass` unless `deliverable` is `verified`             |
| `steerMode`        | `"immediate"` | Also accepts `"queue"` (reserved; steering uses the mailbox) |
| `maxConcurrent`    | `3`           | Max running coordinators, 1–16, alongside the seat pool      |
| `timelineWindow`   | `150`         | Workflow timeline window, 100–200 (parsed; no viewer yet)    |
| `maxEventBytes`    | `65536`       | Workflow event byte cap, 1024–4194304                        |
| `executorThinking` | model minimum | Explicit executor reasoning level                            |

In the TUI, the task panel stays visible while tasks are running, queued, awaiting review, or
paused, and the status bar adds `待审 N · 暂停 N` only when those records exist. For state
transitions and edge cases, see [`docs/spec/core-spec.html`](./docs/spec/core-spec.html) (§21,
Coordinator–executor mode).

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

When `playbook.md` exists and is not empty, its text leads the child's user message inside a
`<pi-dispatch-playbook>` block — clues with evidence, not commands. The block is byte-identical
across dispatches until the file changes, so the child's prompt prefix stays cacheable. The
injected selection is capped (20 entries / 2000 characters, whole entries, manual entries first).
Pass `playbook: false` to `dispatch_task` to opt a single dispatch out. Tag a dispatch with
`category` (for example `refactor`) and the stats bucket by it; the engine does no heuristic
classification.

## Audit

The final report a child writes is a claim. The receipts are what pi observed it do. In coordinator
mode, this verdict is the evidence the reviewer reads before calling `dispatch_review`. A dispatch
ends with two values that are computed separately:

- `status` — the process outcome. An exit code decides `succeeded` or `failed`; `canceled` (removed
  from the queue before running) and `lost` (reconciled away) are lifecycle outcomes with no exit
  code behind them. None of these is a quality verdict.
- `deliverable` — whether claims are supported by receipts.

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

The exact matching rules — suffix matching for paths, per-segment trust for compound commands — are in
[`docs/spec/core-spec.html`](./docs/spec/core-spec.html). Inside pi, the receipt window is capped at 20
entries; the CLI below keeps every one unless you ask for a cap.

### Checking a log that pi did not produce

`dispatch_list` can only audit children pi itself started. The same check also runs offline against a
raw session log, for runs that happened elsewhere:

```bash
npx @goodali/pi-dispatch session-audit ./session.jsonl --format codex --json
# {"deliverable":"verified","claims":{"paths":["src/a.ts"],"commands":["pnpm test"]},
#  "receipts":{...},"mismatch":{"paths":[],"commands":[]},"truncated":false,"notes":[]}
```

The plain-text render prints in Chinese (`判词 verified  自述 2 路径 / 1 命令`); `--json` is the
language-neutral form.

- `--format codex|claude|pi|pi-session|kimi|minimax|omp|opencode` — which log shape to read. `kimi` takes either the `wire.jsonl` or the session directory (it resolves `agents/main/wire.jsonl`). `minimax` reads `messages.jsonl` from the per-session directory under `~/.minimax/v2/sessions/YYYY/MM/DD/` (it auto-detects both `execution`/`ptc`/`flat` layouts). `omp` reads `~/.omp/agent/sessions/<bucket>/<timestamp>_<uuid>.jsonl` and accepts the sibling directory too; successful omp commands carry no `details.exitCode`, so most receipts come from `details.trace.status`. `opencode` reads `~/.local/share/opencode/opencode.db` (v2) or the v1 `storage/` JSON tree; it **requires a session**: `--session <id>` or `--session latest`, with `--list` to see candidates. A single DB holds 100+ sessions, so picking one by default would be a silent mis-audit — no session means exit 2.
- `--cwd DIR` — base for relative paths in claims.
- `--max N` — keep only the last N command / first N path receipts (default: keep all).
- `--json` — the full record; `--strict` — treat `unclaimed` as a failure.

`pi-session` reads pi's own main-session transcript (`~/.pi/agent/sessions/<bucket>/<timestamp>_<uuid>.jsonl`): the `message` entries supply the prose, and the `dispatch:turn` custom entries this extension appends once per turn supply the receipts it actually observed (`paths`, `commands` with the real `exitCode` when one existed) plus that turn's parallelism counters. Replaying a transcript written before that hook finds no receipts at all — an old session can come out `unclaimed` or `unverified`, never `verified`.

Exit codes: `0` for `verified`, and for `unclaimed` with nothing observed; `1` for the rest, including
`unclaimed` after files were touched; `2` when the log cannot be parsed.

It runs no model and opens no socket — it is regex matching over the log you already have. On 50 real
session logs that measured ~100 ms per run (CPU only), against ~13 s and ~19k tokens for asking a model
the same question.

Notes ride along with the verdict: `self-reported failure`, `no auditable claim`,
`report predates last steer`, plus three Chinese reasons that say what happened when a
completion claim is not backed by the log.

Known blind spots: a path receipt only comes from a write tool or a shell redirect (`>`, `>>`, `tee`).
Edit files through `vim`, an IDE, or a subagent, and no receipt exists — the report can be honest and
still come back `unverified`. That is stated, not hidden.

Minimax blind spots (beyond the generic ones above): the PTC layout carries no exit-code field on its
bash sub-calls, so the audit reconstructs it from the output text — a `completed` sub-call whose output
is present and shows no failure signal is recorded as exit 0. A sub-call produces **no** receipt only
when the output was swapped out (context compaction, truncation), the failure marker cannot be attributed
to it, or the command was blocked/cancelled before running. Same for timed-out or cancelled bash
commands in the flat layout — no exit code, no receipt. In those cases the record says "no evidence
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

- [`pi-subagents`](https://github.com/nicobailon/pi-subagents) — scripted multi-agent workflows, missions, configurable acceptance gates.
- [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) — Claude Code-style named agents, with a queue and a live fleet view.
- [`@quintinshaw/pi-dynamic-workflows`](https://github.com/QuintinShaw/pi-dynamic-workflows) — JavaScript fan-out with journaled resume.
- [`pi-better-subagents`](https://github.com/1aboveio/pi-better-harness/tree/main/packages/pi-better-subagents) — detached runs in an OS sandbox.

The packages above check work too: by running a command you configure, or by asking other models to
vote. This one reads the `edit`, `write`, and command receipts the parent already observed, so there
is nothing to configure. That is a different mechanism, not a stronger one.

|                         | pi-dispatch                                                                  | A configured concurrency cap       |
| ----------------------- | ---------------------------------------------------------------------------- | ---------------------------------- |
| When a child waits      | seats sized from available memory, minus a 10% reserve; plus `maxConcurrent` | the number you wrote down          |
| What a dispatch returns | exit code **plus** a verdict checked against receipts                        | exit code plus the child's summary |
| Who plans the steps     | the executor writes its own Workflow (`workflow_plan` / `workflow_step`)     | the coordinator's prompt           |
| Rework and live view    | `redo` / `dispatch_resume` on the same session; TUI task panel               | re-prompt a fresh child            |

Where they are ahead: OS sandboxing, journaled multi-agent graph resume, persona / named-agent
systems, and rich fleet dashboards. If you need those, use them.

_Package descriptions were checked against upstream documentation on 2026-11-26. Upstreams move
quickly; verify before relying on any claim here._

## Tools and commands

Depth 0 (main session):

| Tool                  | What it does                                                                  |
| --------------------- | ----------------------------------------------------------------------------- |
| `dispatch_task`       | Dispatch a child. `taskDescription` is required; everything else is optional. |
| `dispatch_list`       | Read records: status, duration, usage, report, receipts.                      |
| `dispatch_read`       | Read a task's prose output, or a line window via `around: "N:hash"`.          |
| `dispatch_review`     | Judge an `awaiting_review` task: `pass`, or `redo` with `feedback`.           |
| `dispatch_resume`     | Resume a `paused` coordinator task on its original session.                   |
| `dispatch_steer`      | Change a running child's direction at its next turn boundary.                 |
| `dispatch_stop`       | Dequeue or signal a task; `intent: "pause"` parks a coordinator executor.     |
| `dispatch_playbook`   | Refresh, read, or prune the project playbook.                                 |
| `dispatch_blackboard` | Read this session's shared blackboard. Read-only.                             |

Optional `dispatch_task` parameters: `why`, `doneWhen`, `readOnly` (`strict` or `lenient`),
`model`, `thinkingLevel`, `timeoutMs`, `projectContext`, `allowScripts`, `isolation`, `blackboard`,
`category`, `playbook`, `dependsOn`, and `usageBudget`. In coordinator mode (on by default in
long-lived `rpc`/`tui` sessions), pass acceptance criteria as a string array in `doneWhen`: they
are injected into the child's user message and returned with the `awaiting_review` notification,
which you close out with `dispatch_review` (`pass`, or `redo` to resume the same session).

Depth 1 (child sessions): `child_report` is always registered; `blackboard_write` and
`blackboard_read` appear when `blackboard: true`; coordinator executors also get `workflow_plan`
and `workflow_step`, and never get `dispatch_*` tools.

Slash commands (depth 0): `/coordinator status|on|off` toggles coordinator mode for new dispatches;
`/steer [message]` sends a steer to a running child from the TUI or RPC prompt.

## Isolation and blackboard

Both are off by default. With both off, records, argv, the child's tool list, and the on-disk
layout are unchanged from a plain dispatch.

**`isolation: "worktree"`** puts the child in a separate git worktree with a clean checkout. Three
costs: the checkout has no `node_modules`, so running tests means installing dependencies; the
child must commit its own work, because the parent does not commit for it; and merging is the
parent's job — review, then `git merge --ff-only pi-dispatch/<taskId>`, then remove the worktree
and delete the branch. Outside a git repository the check refuses the dispatch, leaving no record.
**Isolation is not a sandbox** — it isolates the working directory, not the network, the process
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
- **`readOnly: "strict"` is not a sandbox.** It blocks writes, not reads.

## Documentation

- [`docs/spec/core-spec.html`](./docs/spec/core-spec.html) — design and the delivery verdict rules
- [`GLOSSARY.md`](./GLOSSARY.md) — terms used in records, receipts, and specs
- [`CHANGELOG.md`](./CHANGELOG.md) — release notes from 0.7.0 onward, in English
- [`CHANGELOG.zh-CN.md`](./CHANGELOG.zh-CN.md) — full Chinese history, including 0.7.0 onward
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — build, test, and the breakpoint discipline
- [`AGENTS.md`](./AGENTS.md) — working notes for coding agents (in Chinese)
- [`workflows/release.md`](./workflows/release.md) — release procedure (in Chinese)

## License

MIT, see [LICENSE](./LICENSE).
