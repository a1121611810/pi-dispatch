# Changelog

Release notes for pi-dispatch. For records of versions before 0.7.0, see [CHANGELOG.zh-CN.md](./CHANGELOG.zh-CN.md) (Chinese).

This file follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow [Semantic Versioning](https://semver.org/).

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
