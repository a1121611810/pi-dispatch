// 测试快慢分层：pure（默认 test:fast）与 integration（含重型台架、子进程或 git 的慢文件）。
// 不在 integration 名单里的 test/ 根目录 *.test.ts 全归 pure；两层拼回完整集合、不重不漏。

export const INTEGRATION_TESTS: readonly string[] = [
  "test/acceptance.test.ts",
  "test/adapter.test.ts",
  "test/ast-edit-tool.test.ts",
  "test/audit-extension.test.ts",
  "test/audit-runner.test.ts",
  "test/audit-structured-claims.test.ts",
  "test/check-lock.test.ts",
  "test/child.test.ts",
  "test/config-cli.test.ts",
  "test/demo-cli.test.ts",
  "test/depends-on.test.ts",
  "test/discipline-gate.test.ts",
  "test/discipline.test.ts",
  "test/docs-facts.test.ts",
  "test/engine.test.ts",
  "test/freehand-dispatch.test.ts",
  "test/freehand-fake-green.test.ts",
  "test/freehand-preflight.test.ts",
  "test/freehand-protocol.test.ts",
  "test/freehand-restore.test.ts",
  "test/freehand-review-integration.test.ts",
  "test/freehand-snapshot-blind.test.ts",
  "test/freehand-snapshot-store.test.ts",
  "test/freehand-snapshot.test.ts",
  "test/freehand-switch.test.ts",
  "test/freehand-undo-integration.test.ts",
  "test/freehand-undo.test.ts",
  "test/init-cli.test.ts",
  "test/mcp-server.test.ts",
  "test/must-not-break.test.ts",
  "test/parallelism-metric.test.ts",
  "test/playbook.test.ts",
  "test/process-tree.test.ts",
  "test/progress.test.ts",
  "test/runtime-dag.test.ts",
  "test/session-audit-cli.test.ts",
  "test/session-audit-omp-malformed.test.ts",
  "test/session-audit-opencode.test.ts",
  "test/steer-feedback.test.ts",
  "test/storage.test.ts",
  "test/strict-ast-edit-guard.test.ts",
  "test/mutation-analysis.test.ts",
  "test/test-runner.test.ts",
  "test/verdict-card.test.ts",
  "test/verdict-core-exitcode-trust.test.ts",
  "test/verdict-single-source.test.ts",
  "test/verify-modes-gate.test.ts",
  "test/why-commands.test.ts",
  "test/why-coverage.test.ts",
  "test/worktree.test.ts",
  "test/write-gate.test.ts",
];

const TEST_FILE_RE = /^test\/[^/]+\.test\.ts$/;

/** 把 allTestFiles 分成 pure 与 integration：名单内（且合法存在）进 integration，其余补集进 pure，各自排序去重。 */
export function partitionTestFiles(
  allTestFiles: readonly string[],
  integrationList: readonly string[],
): { pure: string[]; integration: string[] } {
  const all = new Set(allTestFiles.filter((f) => TEST_FILE_RE.test(f)));
  const integrationSet = new Set(integrationList.filter((f) => all.has(f)));
  const integration = [...integrationSet].sort();
  const pure = [...all].filter((f) => !integrationSet.has(f)).sort();
  return { pure, integration };
}

/** 有显式目标时只取属于 pure 的子集（保持传入顺序去重），否则给整份 pure 列表。 */
export function selectPureTargets(
  explicitTargets: readonly string[],
  pureFiles: readonly string[],
): string[] {
  const pureSet = new Set(pureFiles);
  if (explicitTargets.length === 0) return [...pureFiles];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const target of explicitTargets) {
    if (!pureSet.has(target) || seen.has(target)) continue;
    seen.add(target);
    out.push(target);
  }
  return out;
}
