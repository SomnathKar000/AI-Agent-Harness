import { Worker, type Job } from 'bullmq';
import { createDb, type Database } from '@harness/db';
import { ClaudeClient, type LLMClient } from '@harness/agent';
import { loadWorkerConfig, type WorkerConfig } from './config.js';
import { loadPricingTable } from './prices.js';
import {
  TASK_QUEUE_NAME,
  PUSH_QUEUE_NAME,
  createRedisConnection,
  parseTaskJob,
  parsePushJob,
  type TaskJob,
  type PushJob,
} from './queue.js';
import { runTaskPipeline, type PipelineDeps, type PipelineOutcome } from './pipeline.js';
import {
  runPushPipeline,
  type PushPipelineDeps,
  type PushOutcome,
} from './push-pipeline.js';
import { reconcileOrphans, defaultReconcilePorts } from './reconcile.js';
import { InfraError } from './errors.js';
import {
  defaultSandbox,
  defaultAgent,
  defaultVerifier,
  defaultCreateGate,
  defaultGitHub,
  defaultDeleteBranch,
} from './ports.js';

export interface StartWorkerOptions {
  db?: Database;
  llm?: LLMClient;
  config?: WorkerConfig;
  /** Overrides for tests; production uses the real ports. */
  pipelineDeps?: Partial<PipelineDeps>;
  /** Same, for the push worker. */
  pushDeps?: Partial<PushPipelineDeps>;
}

export interface RunningWorker {
  worker: Worker<TaskJob>;
  pushWorker: Worker<PushJob>;
  close(): Promise<void>;
}

/**
 * Builds the processor BullMQ runs per job.
 *
 * Only InfraError escapes. Every other outcome — a failed agent, a failed verification, a
 * cancelled task — resolves, so BullMQ's retry applies to infrastructure and nothing else.
 */
export function createJobProcessor(
  deps: PipelineDeps
): (job: Job<TaskJob>) => Promise<PipelineOutcome> {
  return async (job: Job<TaskJob>): Promise<PipelineOutcome> => {
    // The payload is validated, never defaulted (hard rule 13).
    const { taskId } = parseTaskJob(job.data);
    return await runTaskPipeline(taskId, deps);
  };
}

/**
 * The processor for the push queue.
 *
 * A push job arrives from a human approval, long after the run finished, so it carries the
 * task id and nothing else; everything it needs is in Postgres (hard rule 9).
 */
export function createPushJobProcessor(
  deps: PushPipelineDeps
): (job: Job<PushJob>) => Promise<PushOutcome> {
  return async (job: Job<PushJob>): Promise<PushOutcome> => {
    const { taskId } = parsePushJob(job.data);
    return await runPushPipeline(taskId, deps);
  };
}

export async function startWorker(
  options?: StartWorkerOptions
): Promise<RunningWorker> {
  const config = options?.config ?? loadWorkerConfig();
  const db = options?.db ?? createDb();

  // The Anthropic key lives in this host process and nowhere else (hard rule 4).
  const llm = options?.llm ?? new ClaudeClient();

  const deps: PipelineDeps = {
    db,
    sandbox: defaultSandbox,
    agent: defaultAgent,
    verifier: defaultVerifier,
    createGate: defaultCreateGate,
    llm,
    // Without this the agent prices every call at zero and `maxCostUsd` can never fire.
    // loadPricingTable throws rather than returning a free table (hard rule 13).
    pricingTable: loadPricingTable(),
    ...(options?.pipelineDeps ?? {}),
  };

  // Clean up after a crashed run before accepting new work.
  const report = await reconcileOrphans(defaultReconcilePorts(db));
  if (
    report.failedTaskIds.length > 0 ||
    report.removedContainerIds.length > 0 ||
    report.removedWorktreePaths.length > 0 ||
    report.removedBranches.length > 0 ||
    report.errors.length > 0
  ) {
    console.log(
      `[worker] reconciled on startup: ${report.failedTaskIds.length} task(s) failed, ` +
        `${report.removedContainerIds.length} container(s) removed, ` +
        `${report.removedWorktreePaths.length} worktree(s) removed, ` +
        `${report.removedBranches.length} branch(es) reclaimed, ` +
        `${report.errors.length} error(s)`
    );
    for (const err of report.errors) {
      console.error(`[worker] reconcile: ${err}`);
    }
  }

  const pushDeps: PushPipelineDeps = {
    db,
    github: defaultGitHub,
    deleteBranch: defaultDeleteBranch,
    // The token stays in this process: it is handed to git through the child environment
    // and to Octokit in memory, and never written anywhere (hard rule 4).
    ...(config.githubToken ? { githubToken: config.githubToken } : {}),
    ...(options?.pushDeps ?? {}),
  };

  const connection = createRedisConnection(config.redisUrl);
  const worker = new Worker<TaskJob>(TASK_QUEUE_NAME, createJobProcessor(deps), {
    connection,
    concurrency: config.concurrency,
  });

  // BullMQ blocks on the connection it reads from, so the push worker needs its own.
  // Concurrency 1: two pushes in the same clone would contend on the same git index lock,
  // and a push is short enough that serialising them costs nothing.
  const pushConnection = createRedisConnection(config.redisUrl);
  const pushWorker = new Worker<PushJob>(
    PUSH_QUEUE_NAME,
    createPushJobProcessor(pushDeps),
    { connection: pushConnection, concurrency: 1 }
  );

  worker.on('failed', (job, err) => {
    const retryable = err instanceof InfraError;
    console.error(
      `[worker] job ${job?.id ?? '?'} failed (${retryable ? 'infra, will retry' : 'not retryable'}): ${err.message}`
    );
  });

  pushWorker.on('failed', (job, err) => {
    console.error(
      `[worker] push job ${job?.id ?? '?'} failed: ${err.message}`
    );
  });

  return {
    worker,
    pushWorker,
    async close(): Promise<void> {
      await worker.close();
      await pushWorker.close();
      await connection.quit();
      await pushConnection.quit();
    },
  };
}
