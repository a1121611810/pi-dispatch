// 工作区、playbook 注入、黑板——这些「环境形状」的类型。叶子模块。

/**
 * playbook 注入回执。只在实际注入了 playbook 时出现——
 * 没注入（文件不在 / 空调用方关了）记录里就没有这个键。
 */
export interface PlaybookReceipt {
  /** 注入内容的稳定 hash（sha256 十六进制）——两次派发内容相同则 hash 相同。 */
  hash: string;
  /** 注入内容的字节数（UTF-8）。 */
  bytes: number;
  /** 注入文本撞上防御性上限被截断过（蒸馏时早裁好了，这是兜底）。 */
  clipped?: true;
}

/**
 * worktree 的观测回执。
 * 字段观测不到就留 undefined——**观测不到 ≠ 干净**（没测到脏，不能报 0）。
 */
export interface WorktreeInfo {
  /** worktree 目录（<bucket>/worktrees/<taskId>） */
  path: string;
  /** 分支名（pi-dispatch/<taskId>） */
  branch: string;
  /** 受理时钉死的基点提交 */
  baseCommit: string;
  /** 观测到的 HEAD（观测不到就没有） */
  headCommit?: string;
  /** git status --porcelain --untracked-files=all 的非空行数（= 脏文件数） */
  dirty?: number;
  /** 是不是在预期分支上 */
  onExpectedBranch?: boolean;
  /** 相对基点前进的提交数 */
  commitsAhead?: number;
  /** 目录已经不在（被手工删了） */
  missing?: boolean;
  /** 观测失败：只记，不回改终态 */
  captureError?: string;
}

/** 黑板。引擎会话级一块板，父方与孩子共读共写。 */
export interface BlackboardInfo {
  boardId: string;
  path: string;
}
