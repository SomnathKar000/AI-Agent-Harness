import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import type { Database } from '@harness/db';
import { createApproval, getApproval, getTask, auditLog, eq, asc } from '@harness/db';
import {
  setupTestDb,
  buildTestServer,
  auth,
  seedRepo,
  seedTask,
  type TestServer,
} from './helpers.js';

/**
 * Phase 8. Deciding a `final_diff` approval is the moment a human authorises a push, and
 * until now it only flipped a row: the task sat in `awaiting_approval` forever.
 */
describe('Deciding a final_diff approval drives the push', () => {
  let db: Database;
  let server: TestServer;
  let repoId: string;

  beforeAll(async () => {
    db = await setupTestDb();
    server = await buildTestServer(db);
    repoId = await seedRepo(db);
  });

  afterAll(async () => {
    await server?.close();
  });

  async function seedApproval(
    taskId: string,
    kind: 'final_diff' | 'tool_call' = 'final_diff'
  ): Promise<string> {
    const id = crypto.randomUUID();
    await createApproval(db, {
      id,
      taskId,
      kind,
      summary: 'Final diff ready',
      payload: { diffStats: { filesChanged: 1, insertions: 1, deletions: 1 } },
      status: 'pending',
    });
    return id;
  }

  async function decide(
    approvalId: string,
    approved: boolean,
    note?: string
  ): Promise<ReturnType<TestServer['app']['inject']>> {
    return await server.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/decide`,
      headers: auth(),
      payload: { approved, ...(note === undefined ? {} : { note }) },
    });
  }

  it('moves an approved task to pushing and enqueues exactly one push job', async () => {
    const taskId = await seedTask(db, repoId, 'awaiting_approval', {
      branchName: 'harness/api-branch',
    });
    const approvalId = await seedApproval(taskId);
    const before = server.pushEnqueued.length;

    const res = await decide(approvalId, true, 'ship it');
    expect(res.statusCode).toBe(200);

    expect((await getApproval(db, approvalId))?.status).toBe('approved');
    expect((await getTask(db, taskId))?.status).toBe('pushing');
    expect(server.pushEnqueued.length).toBe(before + 1);
    expect(server.pushEnqueued[server.pushEnqueued.length - 1]).toBe(taskId);

    const audits = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.taskId, taskId))
      .orderBy(asc(auditLog.id));
    const transitions = audits
      .filter((a) => a.action === 'task_transition')
      .map((a) => (a.detail as { from: string; to: string }));
    expect(transitions.some((t) => t.from === 'awaiting_approval' && t.to === 'pushing')).toBe(
      true
    );
    expect(audits.some((a) => a.action === 'approval_decided' && a.actor === 'human')).toBe(
      true
    );
  });

  it('fails the task with the note when the diff is rejected, and enqueues nothing', async () => {
    const taskId = await seedTask(db, repoId, 'awaiting_approval');
    const approvalId = await seedApproval(taskId);
    const before = server.pushEnqueued.length;

    const res = await decide(approvalId, false, 'the fix is wrong');
    expect(res.statusCode).toBe(200);

    const task = await getTask(db, taskId);
    expect(task?.status).toBe('failed');
    expect(task?.failureReason ?? '').toContain('the fix is wrong');
    expect(server.pushEnqueued.length).toBe(before);
  });

  it('rejects without a note without inventing one', async () => {
    const taskId = await seedTask(db, repoId, 'awaiting_approval');
    const approvalId = await seedApproval(taskId);

    expect((await decide(approvalId, false)).statusCode).toBe(200);
    const task = await getTask(db, taskId);
    expect(task?.status).toBe('failed');
    expect(task?.failureReason ?? '').toMatch(/reject/i);
  });

  it('a tool_call decision touches neither the task status nor the push queue', async () => {
    const taskId = await seedTask(db, repoId, 'awaiting_approval');
    const approvalId = await seedApproval(taskId, 'tool_call');
    const before = server.pushEnqueued.length;

    expect((await decide(approvalId, true)).statusCode).toBe(200);

    expect((await getTask(db, taskId))?.status).toBe('awaiting_approval');
    expect(server.pushEnqueued.length).toBe(before);
  });

  it.each([
    ['queued', 'queued' as const],
    ['running', 'running' as const],
    ['failed', 'failed' as const],
  ])(
    'records the decision but pushes nothing when the task is %s',
    async (_label, status) => {
      const taskId = await seedTask(db, repoId, status);
      const approvalId = await seedApproval(taskId);
      const before = server.pushEnqueued.length;

      expect((await decide(approvalId, true)).statusCode).toBe(200);

      expect((await getApproval(db, approvalId))?.status).toBe('approved');
      expect((await getTask(db, taskId))?.status).toBe(status);
      expect(server.pushEnqueued.length).toBe(before);
    }
  );

  it('does not leave a task stuck in pushing when the queue is unreachable', async () => {
    const brokenServer = await buildTestServer(db, {
      enqueuePushThrows: new Error('redis is down'),
    });
    try {
      const taskId = await seedTask(db, repoId, 'awaiting_approval');
      const approvalId = await seedApproval(taskId);

      const res = await brokenServer.app.inject({
        method: 'POST',
        url: `/approvals/${approvalId}/decide`,
        headers: auth(),
        payload: { approved: true },
      });

      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      const task = await getTask(db, taskId);
      expect(task?.status).toBe('failed');
      expect(task?.failureReason ?? '').toMatch(/enqueue/i);
    } finally {
      await brokenServer.close();
    }
  });

  it('409s a second decision, and enqueues only one push', async () => {
    const taskId = await seedTask(db, repoId, 'awaiting_approval');
    const approvalId = await seedApproval(taskId);
    const before = server.pushEnqueued.length;

    expect((await decide(approvalId, true)).statusCode).toBe(200);
    expect((await decide(approvalId, true)).statusCode).toBe(409);

    expect(server.pushEnqueued.length).toBe(before + 1);
  });
});
