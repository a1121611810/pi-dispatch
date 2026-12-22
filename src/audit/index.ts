// 会话审计的公开面。判定层是纯函数；归一化与 CLI 各自在自己的文件里。
export { audit, claimHit, collectReceipts, commandRecordedInChain, verdictOf } from "./verdict.ts";
export { extractClaims, normalizePath } from "./claims.ts";
export {
  claimsOfReport,
  parentWhyOf,
  reportClaims,
  reportWhyLines,
  toCommandClaim,
  whyBlockOf,
  whyLines,
} from "./report-claims.ts";
export { normalizeCodex, unwrapShell } from "./normalize-codex.ts";
export { normalizeClaude } from "./normalize-claude.ts";
export { normalizeKimi } from "./normalize-kimi.ts";
export {
  hasUnattributedFailure,
  normalizeMinimax,
  ptcBashExitCode,
  ptcExitCode,
  ptcFailureReason,
  ptcNeverRan,
  ptcTextAbsent,
} from "./normalize-minimax.ts";
export { bashExitCode, editPathOf, normalizeOmp, writePathOf } from "./normalize-omp.ts";
export { nestedCallsIn, normalizeOpencode, opencodeExitCode } from "./normalize-opencode.ts";
export { normalizePi } from "./normalize-pi.ts";
export { whyCoverageOf } from "./verdict-core.ts";
export type {
  AuditOptions,
  AuditResult,
  ClaimOutcome,
  ClaimSet,
  CommandClaim,
  CommandReceipt,
  ExtractedClaims,
  Receipts,
  SessionEvent,
} from "./types.ts";
