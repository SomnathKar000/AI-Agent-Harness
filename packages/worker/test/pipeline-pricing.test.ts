import { describe, it, expect, beforeAll } from 'vitest';
import type { Database } from '@harness/db';
import type { AgentDeps, AgentTask } from '@harness/agent';
import { DEFAULT_MODEL } from '@harness/agent';
import { runTaskPipeline } from '../src/pipeline.js';
import { loadPricingTable } from '../src/prices.js';
import type { AgentPort } from '../src/ports.js';
import {
  setupTestDb,
  seedQueuedTask,
  makeFakeSandbox,
  makeFakeVerifier,
  makeRecordingGate,
  passingVerify,
  unusedLlm,
} from './helpers.js';

/**
 * The wiring that makes `maxCostUsd` mean something: whatever price table the worker was
 * built with has to reach `runAgent`. Without it the agent prices every call at zero and
 * the budget can never be exceeded.
 */
describe('The pipeline hands the agent a real price table', () => {
  let db: Database;

  beforeAll(async () => {
    db = await setupTestDb();
  });

  function capturingAgent(): {
    agent: AgentPort;
    seen: { task: AgentTask; deps: AgentDeps }[];
  } {
    const seen: { task: AgentTask; deps: AgentDeps }[] = [];
    return {
      seen,
      agent: {
        async runAgent(task, deps) {
          seen.push({ task, deps });
          return { status: 'done', summary: 's', rootCause: 'r' };
        },
      },
    };
  }

  it('passes the table through to runAgent', async () => {
    const { taskId } = await seedQueuedTask(db);
    const fake = makeFakeSandbox();
    const { agent, seen } = capturingAgent();
    const pricingTable = loadPricingTable();

    await runTaskPipeline(taskId, {
      db,
      sandbox: fake.sandbox,
      agent,
      verifier: makeFakeVerifier([passingVerify()]).verifier,
      createGate: makeRecordingGate().createGate,
      llm: unusedLlm,
      pricingTable,
    });

    expect(seen.length).toBe(1);
    const table = seen[0].deps.pricingTable;
    expect(table).toBeDefined();
    expect(table![DEFAULT_MODEL].input).toBeGreaterThan(0);
    expect(table![DEFAULT_MODEL].output).toBeGreaterThan(0);
  });

  it('also passes the task budget the agent is meant to respect', async () => {
    const { taskId } = await seedQueuedTask(db);
    const fake = makeFakeSandbox();
    const { agent, seen } = capturingAgent();

    await runTaskPipeline(taskId, {
      db,
      sandbox: fake.sandbox,
      agent,
      verifier: makeFakeVerifier([passingVerify()]).verifier,
      createGate: makeRecordingGate().createGate,
      llm: unusedLlm,
      pricingTable: loadPricingTable(),
    });

    expect(seen[0].task.maxCostUsd).toBe(1);
    expect(seen[0].task.maxSteps).toBe(5);
  });
});
