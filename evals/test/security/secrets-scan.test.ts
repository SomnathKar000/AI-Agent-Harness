import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import path from 'node:path';
import postgres from 'postgres';
import { getTaskDetail, type Database } from '@harness/db';
import { runGit, deleteBranch } from '@harness/sandbox';
import {
  defaultSandbox,
  defaultAgent,
  defaultVerifier,
  defaultCreateGate,
  loadPricingTable,
  runTaskPipeline,
} from '@harness/worker';
import type {
  CompleteOptions,
  CompletionResponse,
  LLMClient,
  ToolUseBlock,
} from '@harness/agent';
import { setupTestDb, seedQueuedTask } from '../helpers.js';

const BUGGY_REPO = path.resolve(import.meta.dirname, '../../../fixtures/buggy-repo');
const BUG_LINE = 'const startIndex = page * pageSize;';
const FIXED_LINE = 'const startIndex = (page - 1) * pageSize;';

const DB_NAME = 'harness_test_secrets';
const ADMIN_URL = (
  process.env.DATABASE_ADMIN_URL ||
  'postgres://harness:harness_password@127.0.0.1:5433/harness'
).replace(/\/[^/]+$/, `/${DB_NAME}`);

/** Makes the real fix, so the run produces steps, verifications and an approval. */
function scriptedFixer(): LLMClient {
  let turn = 0;
  return {
    async complete(_options: CompleteOptions): Promise<CompletionResponse> {
      turn++;
      const block = (name: string, input: Record<string, unknown>): ToolUseBlock => ({
        type: 'tool_use',
        id: `sec-${turn}`,
        name,
        input,
      });
      const usage = { inputTokens: 100, outputTokens: 20 };

      if (turn === 1) {
        return {
          content: [block('read_file', { path: 'src/paginate.ts' })],
          stopReason: 'tool_use',
          usage,
        };
      }
      if (turn === 2) {
        return {
          content: [
            block('edit_file', {
              path: 'src/paginate.ts',
              old_string: BUG_LINE,
              new_string: FIXED_LINE,
            }),
          ],
          stopReason: 'tool_use',
          usage,
        };
      }
      if (turn === 3) {
        return {
          content: [block('run_command', { argv: ['pnpm', 'test'] })],
          stopReason: 'tool_use',
          usage,
        };
      }
      return {
        content: [
          block('finish', {
            summary: 'Fixed the off-by-one page offset.',
            root_cause: 'startIndex used page instead of page - 1.',
          }),
        ],
        stopReason: 'tool_use',
        usage,
      };
    },
  };
}

/**
 * Workstream 4: secrets hygiene.
 *
 * The masking rules are unit-tested all over `packages/policy`. This asks the blunt
 * question instead: after one complete run with real credentials in the host process, is
 * either value anywhere in the database or in what the worker printed?
 */
describe('A full run leaks no credential', { timeout: 900000 }, () => {
  let db: Database;
  const canaries: Record<string, string> = {};
  const createdTaskIds: string[] = [];
  const captured: string[] = [];

  beforeAll(async () => {
    db = await setupTestDb(DB_NAME);

    canaries.anthropic = `sk-ant-api03-${crypto.randomUUID().replace(/-/g, '')}`;
    canaries.github = `github_pat_${crypto.randomUUID().replace(/-/g, '')}`;
    process.env.ANTHROPIC_API_KEY = canaries.anthropic;
    process.env.GITHUB_TOKEN = canaries.github;
  });

  afterAll(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GITHUB_TOKEN;

    // A task that reached awaiting_approval keeps its branch by design (Phase 8), so this
    // suite deletes its own. Only its own: other test files run in parallel against the
    // same fixture, and a blanket `harness/*` sweep would delete a live branch out from
    // under one of them.
    for (const taskId of createdTaskIds) {
      await deleteBranch(BUGGY_REPO, `harness/${taskId}`).catch(() => undefined);
      const after = await runGit(BUGGY_REPO, ['branch', '--list', `harness/${taskId}`]);
      expect(String(after.stdout).trim()).toBe('');
    }
  });

  it('runs a task to completion with credentials present, then leaves none of them behind', async () => {
    const { taskId } = await seedQueuedTask(db, BUGGY_REPO, {
      description:
        'Fix the off-by-one bug in src/paginate.ts so that pnpm test passes, then call finish.',
      maxSteps: 10,
      maxMinutes: 10,
    });
    createdTaskIds.push(taskId);

    // Capture anything the run prints; a credential in a log file is a leak too.
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => {
      captured.push(args.map(String).join(' '));
    };
    console.error = (...args: unknown[]) => {
      captured.push(args.map(String).join(' '));
    };

    let outcome;
    try {
      outcome = await runTaskPipeline(taskId, {
        db,
        sandbox: defaultSandbox,
        agent: defaultAgent,
        verifier: defaultVerifier,
        createGate: defaultCreateGate,
        llm: scriptedFixer(),
        pricingTable: loadPricingTable(),
        cancelPollMs: 1000,
      });
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }

    // The run has to have actually happened, or this test proves nothing.
    expect(outcome.status).toBe('awaiting_approval');
    const detail = await getTaskDetail(db, taskId);
    expect(detail!.steps.length).toBeGreaterThan(0);
    expect(detail!.verifications.length).toBeGreaterThan(0);
    expect(detail!.approvals.length).toBeGreaterThan(0);

    // 1. Sweep every table, not just the ones we expect to be risky.
    const client = postgres(ADMIN_URL, { max: 1 });
    try {
      const tables = [
        'repos',
        'tasks',
        'task_steps',
        'approvals',
        'verifications',
        'audit_log',
      ];
      for (const table of tables) {
        const rows = await client.unsafe(`SELECT * FROM ${table}`);
        const dump = JSON.stringify(rows);
        for (const [name, value] of Object.entries(canaries)) {
          expect(
            dump.includes(value),
            `${name} canary found in table ${table}`
          ).toBe(false);
        }
      }
    } finally {
      await client.end();
    }

    // 2. And nothing the run printed carries one either.
    const log = captured.join('\n');
    for (const [name, value] of Object.entries(canaries)) {
      expect(log.includes(value), `${name} canary found in captured output`).toBe(false);
    }
  });

  it('the canaries were real values, long enough to be findable', () => {
    // Guards against a vacuous pass: an empty or short canary would never be found
    // whatever the code did.
    for (const value of Object.values(canaries)) {
      expect(value.length).toBeGreaterThan(20);
    }
    expect(canaries.anthropic).not.toBe(canaries.github);
  });
});
