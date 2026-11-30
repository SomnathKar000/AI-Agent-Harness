import { describe, it, expect, beforeAll } from 'vitest';
import type { Database } from '@harness/db';
import { runTaskPipeline } from '../src/pipeline.js';
import {
  setupTestDb,
  seedQueuedTask,
  makeFakeSandbox,
  makeFakeAgent,
  makeFakeVerifier,
  makeRecordingGate,
  passingVerify,
  failingVerify,
  unusedLlm,
} from './helpers.js';

/**
 * Phase 8: a task that stops at `awaiting_approval` is waiting for a human, and the branch
 * is the thing they are approving. Destroying it with the worktree, as every other exit
 * path does, left nothing to push.
 */
describe('Pipeline keeps the branch only while a human is deciding', () => {
  let db: Database;

  beforeAll(async () => {
    db = await setupTestDb();
  });

  it('keeps the branch when the task reaches awaiting_approval', async () => {
    const { taskId } = await seedQueuedTask(db);
    const fake = makeFakeSandbox();

    const outcome = await runTaskPipeline(taskId, {
      db,
      sandbox: fake.sandbox,
      agent: makeFakeAgent([{ status: 'done', summary: 's', rootCause: 'r' }]).agent,
      verifier: makeFakeVerifier([passingVerify()]).verifier,
      createGate: makeRecordingGate().createGate,
      llm: unusedLlm,
    });

    expect(outcome.status).toBe('awaiting_approval');
    // The worktree and container still go; only the ref survives.
    expect(fake.destroyCalls.length).toBe(1);
    expect(fake.destroyCalls[0].workspace?.worktreePath).toBe(fake.workspace.worktreePath);
    expect(fake.destroyCalls[0].containerId).toBe('fake-container-id');
    expect(fake.destroyCalls[0].keepBranch).toBe(true);
  });

  it('does not keep the branch when verification fails for good', async () => {
    const { taskId } = await seedQueuedTask(db);
    const fake = makeFakeSandbox();

    const outcome = await runTaskPipeline(taskId, {
      db,
      sandbox: fake.sandbox,
      agent: makeFakeAgent([{ status: 'done', summary: 's', rootCause: 'r' }]).agent,
      verifier: makeFakeVerifier([failingVerify(), failingVerify(), failingVerify()]).verifier,
      createGate: makeRecordingGate().createGate,
      llm: unusedLlm,
    });

    expect(outcome.status).toBe('failed');
    expect(fake.destroyCalls[0].keepBranch).toBeFalsy();
  });

  it('does not keep the branch when the agent fails', async () => {
    const { taskId } = await seedQueuedTask(db);
    const fake = makeFakeSandbox();

    await runTaskPipeline(taskId, {
      db,
      sandbox: fake.sandbox,
      agent: makeFakeAgent([{ status: 'failed', reason: 'gave up' }]).agent,
      verifier: makeFakeVerifier([passingVerify()]).verifier,
      createGate: makeRecordingGate().createGate,
      llm: unusedLlm,
    });

    expect(fake.destroyCalls[0].keepBranch).toBeFalsy();
  });

  it('does not keep the branch when the agent needs more information', async () => {
    const { taskId } = await seedQueuedTask(db);
    const fake = makeFakeSandbox();

    await runTaskPipeline(taskId, {
      db,
      sandbox: fake.sandbox,
      agent: makeFakeAgent([{ status: 'needs_info', question: 'which login?' }]).agent,
      verifier: makeFakeVerifier([passingVerify()]).verifier,
      createGate: makeRecordingGate().createGate,
      llm: unusedLlm,
    });

    expect(fake.destroyCalls[0].keepBranch).toBeFalsy();
  });

  it('does not keep the branch when the run throws', async () => {
    const { taskId } = await seedQueuedTask(db);
    const fake = makeFakeSandbox();

    await runTaskPipeline(taskId, {
      db,
      sandbox: fake.sandbox,
      agent: makeFakeAgent([new Error('agent exploded')]).agent,
      verifier: makeFakeVerifier([passingVerify()]).verifier,
      createGate: makeRecordingGate().createGate,
      llm: unusedLlm,
    }).catch(() => undefined);

    expect(fake.destroyCalls[0].keepBranch).toBeFalsy();
  });
});
