export interface Workspace {
  taskId: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
}

export interface ContainerLimits {
  memory?: number;
  nanoCpus?: number;
  pidsLimit?: number;
}

export interface ExecOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  cwd?: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface DestroyTarget {
  containerId?: string;
  workspace?: Workspace;
  /**
   * Keeps the worktree's branch in the main repo after the worktree itself is removed.
   *
   * Phase 8: a task that reaches `awaiting_approval` is waiting for a human, and the branch
   * is what gets pushed once they approve. Everything else about the run still goes.
   */
  keepBranch?: boolean;
}
