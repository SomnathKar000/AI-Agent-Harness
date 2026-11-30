/**
 * The one hard boundary Phase 8 adds: what the harness is allowed to push.
 *
 * Everything else about a push is convenience. This is the check that stops an
 * agent-authored change from reaching a repo's default branch, so it is a small, pure
 * function with no I/O, called before any git process is created.
 */

export class UnsafeBranchError extends Error {
  constructor(
    public readonly branch: string,
    public readonly reason: string
  ) {
    super(`refusing to push branch ${JSON.stringify(branch)}: ${reason}`);
    this.name = 'UnsafeBranchError';
  }
}

/** The shape `createWorkspace` gives every task branch: `harness/<taskId>`. */
export const HARNESS_BRANCH_REGEX = /^harness\/[a-z0-9-]+$/;

/**
 * Names that are never pushable whatever the repo says its default branch is. None of them
 * can match HARNESS_BRANCH_REGEX, so this list is defence in depth, not the real check.
 */
const PROTECTED_BRANCHES = new Set([
  'main',
  'master',
  'head',
  'develop',
  'development',
  'trunk',
  'release',
  'production',
]);

const MAX_BRANCH_LENGTH = 200;

/**
 * Returns the branch when it is safe to push, and throws otherwise. There is no boolean
 * form on purpose: a caller that ignores a `false` is a caller that pushes to main.
 */
export function assertPushableBranch(branch: string, defaultBranch: string): string {
  if (typeof branch !== 'string') {
    throw new UnsafeBranchError(String(branch), 'branch is not a string');
  }
  if (branch.length === 0) {
    throw new UnsafeBranchError(branch, 'branch is empty');
  }
  if (branch.length > MAX_BRANCH_LENGTH) {
    throw new UnsafeBranchError(branch.slice(0, 40), `branch is longer than ${MAX_BRANCH_LENGTH} characters`);
  }

  // An absent or blank default branch means the repo is not configured. Pushing anyway
  // would mean pushing without knowing what we are pushing against (hard rule 13).
  if (typeof defaultBranch !== 'string' || defaultBranch.trim().length === 0) {
    throw new UnsafeBranchError(branch, 'the repo has no default branch configured');
  }

  const lower = branch.toLowerCase();

  if (PROTECTED_BRANCHES.has(lower)) {
    throw new UnsafeBranchError(branch, 'that is a protected branch name');
  }
  if (lower === defaultBranch.trim().toLowerCase()) {
    throw new UnsafeBranchError(branch, 'that is the repo default branch');
  }
  if (branch.includes('..')) {
    throw new UnsafeBranchError(branch, 'branch contains a path traversal');
  }
  if (!HARNESS_BRANCH_REGEX.test(branch)) {
    throw new UnsafeBranchError(
      branch,
      'only branches matching ^harness/[a-z0-9-]+$ may be pushed'
    );
  }

  return branch;
}
