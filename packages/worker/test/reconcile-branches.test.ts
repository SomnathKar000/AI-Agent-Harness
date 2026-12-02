import { describe, it, expect, beforeAll } from 'vitest';
import type { Database } from '@harness/db';
import { transitionTask, setTaskFields, createApproval } from '@harness/db';
import crypto from 'node:crypto';
import { reconcileOrphans, type ReconcilePorts } from '../src/reconcile.js';
import { setupTestDb, seedQueuedTask } from './helpers.js';

/**
 * Phase 8 made `runTaskPipeline` keep `harness/<taskId>` when a task reaches
 * `awaiting_approval`, because that branch is what gets pushed once a human approves.
 * Nothing then pruned refs — reconcile handled worktrees and containers only — so every
 * concluded task that failed to clean up its own branch left one behind forever.
 *
 * The rule this encodes: a branch is reclaimable only when its task is *definitively*
 * concluded. `done` means it is already on the remote. `cancelled` means a human threw the
 * work away. Everything else is either live or still holds work someone may want, and is
 * left alone — including `failed`, whose commits are the only copy of what the agent did.
 */
function makePorts(
  db: Database,
  branchesByRepo: Record<string, string[]>
): {
  ports: ReconcilePorts;
  deleted: { repoPath: string; branch: string }[];
} {
  const deleted: { repoPath: string; branch: string }[] = [];
  return {
    deleted,
    ports: {
      db,
      listSandboxContainers: async () => [],
      listWorktreeDirs: async () => [],
      destroy: async () => undefined,
      pruneWorktrees: async () => undefined,
      removeDirectory: async () => undefined,
      listHarnessBranches: async (repoPath: string) => branchesByRepo[repoPath] ?? [],
      deleteBranch: async (repoPath: string, branch: string) => {
        deleted.push({ repoPath, branch });
      },
    },
  };
}

describe('Reconciliation reclaims concluded branches', () => {
  let db: Database;

  beforeAll(async () => {
    db = await setupTestDb('harness_test_reconcile_branches');
  });

  /** Drives a task to awaiting_approval, which is where a branch starts being kept. */
  async function toAwaitingApproval(taskId: string): Promise<void> {
    await transitionTask(db, taskId, 'queued', 'running', 'system');
    await transitionTask(db, taskId, 'running', 'verifying', 'system');
    await transitionTask(db, taskId, 'verifying', 'awaiting_approval', 'system');
    await setTaskFields(db, taskId, { branchName: `harness/${taskId}` });
    await createApproval(db, {
      id: crypto.randomUUID(),
      taskId,
      kind: 'final_diff',
      summary: 'ready',
      status: 'pending',
    });
  }

  /** Each test gets its own repo path: reconcile walks every repo, and a shared path
   *  would let one test's branch list be evaluated against another test's tasks. */
  const uniqueRepo = (): { repoPath: string } => ({
    repoPath: `/tmp/recon-${crypto.randomUUID().slice(0, 8)}`,
  });

  it('deletes the branch of a task that is done', async () => {
    const { taskId } = await seedQueuedTask(db, uniqueRepo());
    await toAwaitingApproval(taskId);
    await transitionTask(db, taskId, 'awaiting_approval', 'pushing', 'human');
    await transitionTask(db, taskId, 'pushing', 'done', 'system');

    const repoPath = (await repoPathOf(db, taskId))!;
    const { ports, deleted } = makePorts(db, { [repoPath]: [`harness/${taskId}`] });
    const report = await reconcileOrphans(ports);

    expect(deleted).toEqual([{ repoPath, branch: `harness/${taskId}` }]);
    expect(report.removedBranches).toEqual([`harness/${taskId}`]);
  });

  it('deletes the branch of a cancelled task', async () => {
    const { taskId } = await seedQueuedTask(db, uniqueRepo());
    await transitionTask(db, taskId, 'queued', 'cancelled', 'human');

    const repoPath = (await repoPathOf(db, taskId))!;
    const { ports, deleted } = makePorts(db, { [repoPath]: [`harness/${taskId}`] });
    await reconcileOrphans(ports);

    expect(deleted.map((d) => d.branch)).toEqual([`harness/${taskId}`]);
  });

  it('keeps the branch of a task still awaiting approval — that is the whole point of it', async () => {
    const { taskId } = await seedQueuedTask(db, uniqueRepo());
    await toAwaitingApproval(taskId);

    const repoPath = (await repoPathOf(db, taskId))!;
    const { ports, deleted } = makePorts(db, { [repoPath]: [`harness/${taskId}`] });
    const report = await reconcileOrphans(ports);

    expect(deleted).toEqual([]);
    expect(report.removedBranches).toEqual([]);
  });

  it('keeps the branch of a failed task — its commits are the only copy of the work', async () => {
    const { taskId } = await seedQueuedTask(db, uniqueRepo());
    await transitionTask(db, taskId, 'queued', 'failed', 'system');

    const repoPath = (await repoPathOf(db, taskId))!;
    const { ports, deleted } = makePorts(db, { [repoPath]: [`harness/${taskId}`] });
    await reconcileOrphans(ports);

    expect(deleted).toEqual([]);
  });

  it('leaves a branch whose task it cannot find — an unknown task is not a licence to delete', async () => {
    const { taskId } = await seedQueuedTask(db, uniqueRepo());
    await transitionTask(db, taskId, 'queued', 'cancelled', 'human');
    const repoPath = (await repoPathOf(db, taskId))!;

    const { ports, deleted } = makePorts(db, {
      [repoPath]: ['harness/no-such-task-at-all'],
    });
    await reconcileOrphans(ports);

    expect(deleted).toEqual([]);
  });

  it('ignores a branch outside the harness namespace', async () => {
    const { taskId } = await seedQueuedTask(db, uniqueRepo());
    await transitionTask(db, taskId, 'queued', 'cancelled', 'human');
    const repoPath = (await repoPathOf(db, taskId))!;

    const { ports, deleted } = makePorts(db, { [repoPath]: ['main', 'feature/x'] });
    await reconcileOrphans(ports);

    expect(deleted).toEqual([]);
  });

  it('records a listing failure instead of aborting the rest of reconciliation', async () => {
    const { taskId } = await seedQueuedTask(db, uniqueRepo());
    await transitionTask(db, taskId, 'queued', 'cancelled', 'human');

    const { ports } = makePorts(db, {});
    ports.listHarnessBranches = async () => {
      throw new Error('git is unavailable');
    };
    const report = await reconcileOrphans(ports);

    expect(report.errors.join(' ')).toMatch(/git is unavailable/);
  });

  it('records a delete failure without failing the run', async () => {
    const { taskId } = await seedQueuedTask(db, uniqueRepo());
    await transitionTask(db, taskId, 'queued', 'cancelled', 'human');
    const repoPath = (await repoPathOf(db, taskId))!;

    const { ports } = makePorts(db, { [repoPath]: [`harness/${taskId}`] });
    ports.deleteBranch = async () => {
      throw new Error('branch is checked out');
    };
    const report = await reconcileOrphans(ports);

    expect(report.removedBranches).toEqual([]);
    expect(report.errors.join(' ')).toMatch(/branch is checked out/);
  });
});

/** The repo path seedQueuedTask registered for this task. */
async function repoPathOf(db: Database, taskId: string): Promise<string | null> {
  const { getTask, listRepos } = await import('@harness/db');
  const task = await getTask(db, taskId);
  if (!task) return null;
  const repos = await listRepos(db);
  return repos.find((r) => r.id === task.repoId)?.localPath ?? null;
}
