import { maskAndTruncate } from '@harness/core';
import {
  getRepo,
  getTaskDetail,
  setTaskFields,
  transitionTask,
  appendAudit,
  ConcurrentTransitionError,
  type Database,
} from '@harness/db';
import type { PrCheck, PrReport } from '@harness/github';
import { asInfraError } from './errors.js';
import type { GitHubPort } from './ports.js';

export interface PushPipelineDeps {
  db: Database;
  github: GitHubPort;
  /** The fine-grained PAT. Host process only; it never enters a container (hard rule 4). */
  githubToken?: string;
  /** Removes the local harness ref once the branch is on the remote. */
  deleteBranch(repoPath: string, branch: string): Promise<void>;
  remote?: string;
}

export type PushOutcome =
  | { taskId: string; status: 'done'; prUrl: string }
  | { taskId: string; status: 'failed'; reason: string }
  | { taskId: string; status: 'skipped'; reason: string };

const MAX_FAILURE_REASON_CHARS = 2000;
const MAX_AUDIT_CHARS = 2000;

interface FinishData {
  summary?: string;
  rootCause?: string;
}

/** The agent's own account of the fix, as the `finish` tool recorded it. */
function readFinishStep(steps: { toolName: string | null; input: unknown }[]): FinishData {
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.toolName !== 'finish') continue;
    const input = (step.input ?? {}) as Record<string, unknown>;
    const summary = typeof input.summary === 'string' ? input.summary : undefined;
    const rootCause =
      typeof input.root_cause === 'string'
        ? input.root_cause
        : typeof input.rootCause === 'string'
          ? (input.rootCause as string)
          : undefined;
    return { summary, rootCause };
  }
  return {};
}

function readChecks(payload: unknown): PrCheck[] {
  const checks = (payload as { checks?: unknown })?.checks;
  if (!Array.isArray(checks)) return [];
  return checks
    .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null)
    .map((c) => ({
      name: String(c.name ?? 'unknown'),
      passed: c.passed === true,
      ...(typeof c.rule === 'string' ? { rule: c.rule } : {}),
    }));
}

function readDiffStats(payload: unknown): PrReport['diffStats'] {
  const stats = (payload as { diffStats?: unknown })?.diffStats as
    | Record<string, unknown>
    | undefined;
  if (!stats) return null;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    filesChanged: num(stats.filesChanged),
    insertions: num(stats.insertions),
    deletions: num(stats.deletions),
  };
}

/**
 * Pushes an approved task's branch and opens its pull request.
 *
 * Contracts this function exists to hold:
 * - Nothing is pushed without an **approved** `final_diff` approval. The row is the
 *   authorisation; the task status alone is not (hard rule 13).
 * - The branch is kept whenever the push or the PR fails, so a retry has something to push.
 * - The token reaches git and Octokit and nothing else — never a log, never the database.
 * - Every status change goes through `transitionTask` (hard rule 9).
 */
export async function runPushPipeline(
  taskId: string,
  deps: PushPipelineDeps
): Promise<PushOutcome> {
  const { db } = deps;

  // The token is the only secret in play here, so it is the secret registry for masking.
  const token = deps.githubToken;
  const secretValues =
    typeof token === 'string' && token.trim().length > 0 ? [token] : [];

  const failTask = async (reason: string): Promise<PushOutcome> => {
    const masked = maskAndTruncate(reason, secretValues, MAX_FAILURE_REASON_CHARS);
    try {
      await transitionTask(db, taskId, 'pushing', 'failed', 'system', { reason: masked });
      await setTaskFields(db, taskId, { failureReason: masked });
    } catch (err) {
      if (err instanceof ConcurrentTransitionError) {
        return { taskId, status: 'skipped', reason: 'task moved while the push was failing' };
      }
      throw asInfraError('failed to mark task as failed', err);
    }
    return { taskId, status: 'failed', reason: masked };
  };

  let detail;
  try {
    detail = await getTaskDetail(db, taskId);
  } catch (err) {
    throw asInfraError('task lookup failed', err);
  }
  if (!detail) {
    return { taskId, status: 'failed', reason: 'task_not_found' };
  }

  const { task, steps, approvals, cost } = detail;
  if (task.status !== 'pushing') {
    return { taskId, status: 'skipped', reason: `task status is '${task.status}'` };
  }

  // The approval is the authorisation to push. No approved row, no push.
  const approved = approvals.filter(
    (a) => a.kind === 'final_diff' && a.status === 'approved'
  );
  if (approved.length === 0) {
    return await failTask(
      'no_approved_final_diff_approval: refusing to push without a human approval'
    );
  }
  const approval = approved[approved.length - 1];

  let repo;
  try {
    repo = await getRepo(db, task.repoId);
  } catch (err) {
    throw asInfraError('repo lookup failed', err);
  }
  if (!repo) {
    return await failTask(`repo_not_found: ${task.repoId}`);
  }
  if (!repo.localPath || repo.localPath.trim().length === 0) {
    return await failTask('repo_local_path_not_configured');
  }
  if (!repo.defaultBranch || repo.defaultBranch.trim().length === 0) {
    return await failTask('repo_default_branch_not_configured');
  }
  if (!repo.githubOwner || repo.githubOwner.trim().length === 0) {
    return await failTask('repo_github_owner_not_configured');
  }
  if (!repo.githubRepo || repo.githubRepo.trim().length === 0) {
    return await failTask('repo_github_repo_not_configured');
  }
  if (!task.branchName || task.branchName.trim().length === 0) {
    return await failTask('task_branch_not_recorded');
  }
  if (secretValues.length === 0) {
    return await failTask('github_token_not_configured');
  }

  const branch = task.branchName;

  // 1. Push, from the host, with the token in the child environment only.
  try {
    const result = await deps.github.pushBranch({
      repoPath: repo.localPath,
      branch,
      defaultBranch: repo.defaultBranch,
      ...(deps.remote ? { remote: deps.remote } : {}),
      token,
    });
    await appendAudit(db, {
      taskId,
      actor: 'system',
      action: 'branch_pushed',
      detail: { branch: result.branch, remote: result.remote },
    });
  } catch (err) {
    // The branch stays: a retry needs it.
    return await failTask(
      `push_failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // 2. The pull request. Everything in the body came out of the worktree, so it is masked
  //    on the way out exactly as it is on the way into the database (hard rule 14).
  const finish = readFinishStep(steps);
  const report: PrReport = {
    summary: finish.summary ?? null,
    rootCause: finish.rootCause ?? null,
    changes: approval.summary ?? null,
    tests: null,
    checks: readChecks(approval.payload),
    flaky: (approval.payload as { flaky?: unknown })?.flaky === true,
    costUsd: cost.costUsd,
    diffStats: readDiffStats(approval.payload),
  };

  let opened;
  try {
    opened = await deps.github.openPullRequest({
      repo: {
        githubOwner: repo.githubOwner,
        githubRepo: repo.githubRepo,
        defaultBranch: repo.defaultBranch,
      },
      branch,
      task: { id: task.id, title: task.title, description: task.description },
      report,
      token: token as string,
      secretValues,
    });
  } catch (err) {
    return await failTask(
      `pull_request_failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  await appendAudit(db, {
    taskId,
    actor: 'system',
    action: 'pr_opened',
    detail: {
      url: maskAndTruncate(opened.url, secretValues, MAX_AUDIT_CHARS),
      number: opened.number,
      labelled: opened.labelled,
      warnings: opened.warnings.map((w) =>
        maskAndTruncate(w, secretValues, MAX_AUDIT_CHARS)
      ),
    },
  });

  await setTaskFields(db, taskId, { prUrl: opened.url });

  try {
    await transitionTask(db, taskId, 'pushing', 'done', 'system', {
      prUrl: opened.url,
    });
  } catch (err) {
    throw asInfraError('failed to mark task done after opening the pull request', err);
  }

  // 3. The local ref has served its purpose. A failure here is cosmetic: the PR exists.
  try {
    await deps.deleteBranch(repo.localPath, branch);
  } catch {
    // Left behind rather than reported as a task failure; reconcile prunes worktrees, and
    // a stale local branch costs nothing.
  }

  return { taskId, status: 'done', prUrl: opened.url };
}
