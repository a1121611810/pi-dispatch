# Changelog

Release notes for pi-dispatch. For records of versions before 0.7.0, see [CHANGELOG.zh-CN.md](./CHANGELOG.zh-CN.md) (Chinese).

This file follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow [Semantic Versioning](https://semver.org/).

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
