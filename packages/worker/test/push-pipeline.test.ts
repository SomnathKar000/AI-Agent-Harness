import { describe, it, expect, beforeAll } from 'vitest';
import crypto from 'node:crypto';
import {
  createRepo,
  createTask,
  createApproval,
  decideApproval,
  appendStep,
  getTask,
  auditLog,
  eq,
  asc,
  type Database,
} from '@harness/db';
import { runPushPipeline, type PushPipelineDeps } from '../src/push-pipeline.js';
import type { GitHubPort, PushArgs, OpenPrArgs } from '../src/ports.js';
import { setupTestDb } from './helpers.js';

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const PR_URL = 'https://github.com/acme/widgets/pull/7';

interface Seeded {
  taskId: string;
  repoId: string;
  branch: string;
}

interface SeedOptions {
  status?: 'pushing' | 'awaiting_approval' | 'done' | 'failed';
  githubOwner?: string | null;
  githubRepo?: string | null;
  branchName?: string | null;
  approval?: 'approved' | 'rejected' | 'pending' | 'none';
  withFinishStep?: boolean;
}

async function seedPushingTask(db: Database, options: SeedOptions = {}): Promise<Seeded> {
  const suffix = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const taskId = `pt-${suffix}`;
  const repoId = `pr-${suffix}`;
  const branch = `harness/${taskId}`;

  await createRepo(db, {
    id: repoId,
    name: 'push-fixture',
    localPath: '/tmp/push-fixture',
    defaultBranch: 'main',
    githubOwner: options.githubOwner === undefined ? 'acme' : options.githubOwner,
    githubRepo: options.githubRepo === undefined ? 'widgets' : options.githubRepo,
    testCommand: 'pnpm test',
  });

  await createTask(db, {
    id: taskId,
    repoId,
    title: 'Login redirect loops after logout',
    description: 'It loops.',
    status: options.status ?? 'pushing',
    branchName: options.branchName === undefined ? branch : options.branchName,
    maxCostUsd: '1.00',
  });

  const approvalKind = options.approval ?? 'approved';
  if (approvalKind !== 'none') {
    const approvalId = crypto.randomUUID();
    await createApproval(db, {
      id: approvalId,
      taskId,
      kind: 'final_diff',
      summary: 'Final diff ready for review: 2 file(s), +12/-3',
      payload: {
        diffStats: { filesChanged: 2, insertions: 12, deletions: 3, totalLines: 15 },
        flaky: false,
        diffBaseRef: 'b'.repeat(40),
        checks: [
          { name: 'tests', passed: true, rule: null, reviewItem: false },
          { name: 'diff_policy', passed: true, rule: null, reviewItem: false },
        ],
      },
      status: 'pending',
    });
    if (approvalKind !== 'pending') {
      await decideApproval(db, approvalId, approvalKind, 'looks good');
    }
  }

  if (options.withFinishStep !== false) {
    await appendStep(db, {
      id: crypto.randomUUID(),
      taskId,
      idx: 1,
      kind: 'tool_call',
      toolName: 'finish',
      input: { summary: 'Cleared the stale cookie.', root_cause: 'Redirect ran too early.' },
      output: { ok: true },
      decision: 'allow',
      costUsd: '0.2500',
    });
  }

  return { taskId, repoId, branch };
}

interface FakeGitHub {
  github: GitHubPort;
  pushes: PushArgs[];
  prs: OpenPrArgs[];
}

function fakeGitHub(options?: {
  pushThrows?: Error;
  prThrows?: Error;
  warnings?: string[];
}): FakeGitHub {
  const pushes: PushArgs[] = [];
  const prs: OpenPrArgs[] = [];
  const github: GitHubPort = {
    async pushBranch(args) {
      pushes.push(args);
      if (options?.pushThrows) throw options.pushThrows;
      return { branch: args.branch, remote: args.remote ?? 'origin' };
    },
    async openPullRequest(args) {
      prs.push(args);
      if (options?.prThrows) throw options.prThrows;
      return {
        url: PR_URL,
        number: 7,
        labelled: (options?.warnings ?? []).length === 0,
        warnings: options?.warnings ?? [],
      };
    },
  };
  return { github, pushes, prs };
}

function makeDeps(
  db: Database,
  github: GitHubPort,
  overrides?: Partial<PushPipelineDeps> & { deletedBranches?: { repoPath: string; branch: string }[] }
): PushPipelineDeps {
  return {
    db,
    github,
    githubToken: TOKEN,
    deleteBranch: async () => undefined,
    ...(overrides ?? {}),
  };
}

async function auditActions(db: Database, taskId: string): Promise<string[]> {
  const rows = await db
    .select()
    .from(auditLog)
    .where(eq(auditLog.taskId, taskId))
    .orderBy(asc(auditLog.id));
  return rows.map((r) => r.action);
}

describe('runPushPipeline', () => {
  let db: Database;

  beforeAll(async () => {
    db = await setupTestDb('harness_test_push');
  });

  it('pushes the branch, opens the PR, stores the URL and finishes the task', async () => {
    const { taskId, branch } = await seedPushingTask(db);
    const { github, pushes, prs } = fakeGitHub();
    const deleted: { repoPath: string; branch: string }[] = [];

    const outcome = await runPushPipeline(
      taskId,
      makeDeps(db, github, {
        deleteBranch: async (repoPath, b) => {
          deleted.push({ repoPath, branch: b });
        },
      })
    );

    expect(outcome).toEqual({ taskId, status: 'done', prUrl: PR_URL });

    expect(pushes.length).toBe(1);
    expect(pushes[0].repoPath).toBe('/tmp/push-fixture');
    expect(pushes[0].branch).toBe(branch);
    expect(pushes[0].defaultBranch).toBe('main');
    expect(pushes[0].token).toBe(TOKEN);

    expect(prs.length).toBe(1);
    expect(prs[0].branch).toBe(branch);
    expect(prs[0].repo.githubOwner).toBe('acme');
    expect(prs[0].repo.githubRepo).toBe('widgets');
    expect(prs[0].task.id).toBe(taskId);

    const task = await getTask(db, taskId);
    expect(task?.status).toBe('done');
    expect(task?.prUrl).toBe(PR_URL);

    const actions = await auditActions(db, taskId);
    expect(actions).toContain('branch_pushed');
    expect(actions).toContain('pr_opened');

    // The branch is on the remote now; the local ref is cleanup.
    expect(deleted).toEqual([{ repoPath: '/tmp/push-fixture', branch }]);
  });

  it('builds the PR report from the agent finish step, the approval and the cost', async () => {
    const { taskId } = await seedPushingTask(db);
    const { github, prs } = fakeGitHub();

    await runPushPipeline(taskId, makeDeps(db, github));

    const report = prs[0].report;
    expect(report.summary).toContain('Cleared the stale cookie');
    expect(report.rootCause).toContain('Redirect ran too early');
    expect(report.costUsd).toBe(0.25);
    expect(report.diffStats).toEqual({ filesChanged: 2, insertions: 12, deletions: 3 });
    expect((report.checks ?? []).map((c) => c.name)).toEqual(['tests', 'diff_policy']);
  });

  it.each([
    ['awaiting_approval', 'awaiting_approval' as const],
    ['done', 'done' as const],
    ['failed', 'failed' as const],
  ])('skips a task that is %s and pushes nothing', async (_label, status) => {
    const { taskId } = await seedPushingTask(db, { status });
    const { github, pushes } = fakeGitHub();

    const outcome = await runPushPipeline(taskId, makeDeps(db, github));

    expect(outcome.status).toBe('skipped');
    expect(pushes).toEqual([]);
    const task = await getTask(db, taskId);
    expect(task?.status).toBe(status);
  });

  it('fails a task whose row does not exist, without throwing', async () => {
    const { github, pushes } = fakeGitHub();
    const outcome = await runPushPipeline('no-such-task', makeDeps(db, github));
    expect(outcome.status).toBe('failed');
    expect(pushes).toEqual([]);
  });

  it.each([
    ['no approved final_diff approval at all', 'none' as const],
    ['an approval still pending', 'pending' as const],
    ['a rejected approval', 'rejected' as const],
  ])('refuses to push with %s (the approval IS the authorisation)', async (_label, approval) => {
    const { taskId } = await seedPushingTask(db, { approval });
    const { github, pushes, prs } = fakeGitHub();

    const outcome = await runPushPipeline(taskId, makeDeps(db, github));

    expect(outcome.status).toBe('failed');
    expect(pushes).toEqual([]);
    expect(prs).toEqual([]);
    const task = await getTask(db, taskId);
    expect(task?.status).toBe('failed');
    expect(task?.failureReason ?? '').toMatch(/approval/i);
  });

  it.each([
    ['a missing github owner', { githubOwner: null }],
    ['a blank github owner', { githubOwner: '  ' }],
    ['a missing github repo', { githubRepo: null }],
    ['a missing branch name', { branchName: null }],
  ])('fails closed on %s (hard rule 13)', async (_label, overrides) => {
    const { taskId } = await seedPushingTask(db, overrides as SeedOptions);
    const { github, pushes } = fakeGitHub();

    const outcome = await runPushPipeline(taskId, makeDeps(db, github));

    expect(outcome.status).toBe('failed');
    expect(pushes).toEqual([]);
    expect((await getTask(db, taskId))?.status).toBe('failed');
  });

  it.each([
    ['a missing token', undefined],
    ['a blank token', '   '],
  ])('fails closed on %s rather than pushing unauthenticated', async (_label, token) => {
    const { taskId } = await seedPushingTask(db);
    const { github, pushes } = fakeGitHub();

    const outcome = await runPushPipeline(
      taskId,
      makeDeps(db, github, { githubToken: token })
    );

    expect(outcome.status).toBe('failed');
    expect(pushes).toEqual([]);
  });

  it('a failed push fails the task, opens no PR and keeps the branch for a retry', async () => {
    const { taskId } = await seedPushingTask(db);
    const { github, prs } = fakeGitHub({ pushThrows: new Error('remote rejected the push') });
    const deleted: string[] = [];

    const outcome = await runPushPipeline(
      taskId,
      makeDeps(db, github, {
        deleteBranch: async (_repoPath, b) => {
          deleted.push(b);
        },
      })
    );

    expect(outcome.status).toBe('failed');
    expect(prs).toEqual([]);
    expect(deleted).toEqual([]);
    const task = await getTask(db, taskId);
    expect(task?.status).toBe('failed');
    expect(task?.failureReason ?? '').toMatch(/remote rejected/);
    expect(task?.prUrl).toBeFalsy();
  });

  it('a failed PR creation fails the task and keeps the branch', async () => {
    const { taskId } = await seedPushingTask(db);
    const { github } = fakeGitHub({ prThrows: new Error('422 validation failed') });
    const deleted: string[] = [];

    const outcome = await runPushPipeline(
      taskId,
      makeDeps(db, github, {
        deleteBranch: async (_repoPath, b) => {
          deleted.push(b);
        },
      })
    );

    expect(outcome.status).toBe('failed');
    expect(deleted).toEqual([]);
    expect((await getTask(db, taskId))?.status).toBe('failed');
  });

  it('never writes the token into the failure reason or the audit log (hard rule 4)', async () => {
    const { taskId } = await seedPushingTask(db);
    const { github } = fakeGitHub({
      pushThrows: new Error(`fatal: auth failed for ${TOKEN}`),
    });

    await runPushPipeline(taskId, makeDeps(db, github));

    const task = await getTask(db, taskId);
    expect(task?.failureReason ?? '').not.toContain(TOKEN);
    expect(task?.failureReason ?? '').toContain('[REDACTED]');

    const rows = await db.select().from(auditLog).where(eq(auditLog.taskId, taskId));
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
  });

  it('a local branch that will not delete does not undo a successful PR', async () => {
    const { taskId } = await seedPushingTask(db);
    const { github } = fakeGitHub();

    const outcome = await runPushPipeline(
      taskId,
      makeDeps(db, github, {
        deleteBranch: async () => {
          throw new Error('branch is checked out somewhere');
        },
      })
    );

    expect(outcome.status).toBe('done');
    const task = await getTask(db, taskId);
    expect(task?.status).toBe('done');
    expect(task?.prUrl).toBe(PR_URL);
  });

  it('records a labelling warning without failing the task', async () => {
    const { taskId } = await seedPushingTask(db);
    const { github } = fakeGitHub({ warnings: ['could not add the label'] });

    const outcome = await runPushPipeline(taskId, makeDeps(db, github));

    expect(outcome.status).toBe('done');
    const rows = await db.select().from(auditLog).where(eq(auditLog.taskId, taskId));
    expect(JSON.stringify(rows)).toContain('could not add the label');
  });
});
