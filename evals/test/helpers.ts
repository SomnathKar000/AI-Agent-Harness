import crypto from 'node:crypto';
import postgres from 'postgres';
import {
  createDb,
  runMigrations,
  createRepo,
  createTask,
  type Database,
} from '@harness/db';
import type {
  AgentDeps,
  CompleteOptions,
  CompletionResponse,
  LLMClient,
  LogStepParams,
  PolicyGate,
  StepLogger,
  ToolExecutor,
  ToolUseBlock,
  Usage,
} from '@harness/agent';

/**
 * Local fakes rather than imports from another package's test directory.
 *
 * `@harness/agent`'s `src/test-utils.ts` is deliberately not re-exported from its index
 * (AllowAllGate must not be reachable from production code), so these suites build their
 * own, the same way packages/worker/test/parallel.integration.test.ts does.
 */

const ROOT_ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ||
  'postgres://harness:harness_password@127.0.0.1:5433/harness';
const APP_URL_BASE =
  process.env.DATABASE_URL ||
  'postgres://harness_app:harness_app_password@127.0.0.1:5433/harness';

const adminUrlFor = (dbName: string): string =>
  ROOT_ADMIN_URL.replace(/\/[^/]+$/, `/${dbName}`);
const appUrlFor = (dbName: string): string =>
  APP_URL_BASE.replace(/\/[^/]+$/, `/${dbName}`);

/** Same advisory-lock dance as the other packages: vitest runs files in parallel processes. */
const SETUP_LOCK_KEY = 728343;

export async function setupTestDb(dbName = 'harness_test_evals'): Promise<Database> {
  const rootClient = postgres(ROOT_ADMIN_URL, { max: 1 });
  try {
    await rootClient`SELECT pg_advisory_lock(${SETUP_LOCK_KEY})`;
    const exists = await rootClient`SELECT 1 FROM pg_database WHERE datname = ${dbName}`;
    if (exists.length === 0) {
      await rootClient.unsafe(`CREATE DATABASE "${dbName}"`);
    }
    await runMigrations(adminUrlFor(dbName));
  } finally {
    try {
      await rootClient`SELECT pg_advisory_unlock(${SETUP_LOCK_KEY})`;
    } catch {
      // released with the session anyway
    }
    await rootClient.end();
  }
  return createDb(appUrlFor(dbName));
}

export interface SeededTask {
  taskId: string;
  repoId: string;
}

export async function seedQueuedTask(
  db: Database,
  repoPath: string,
  overrides?: {
    description?: string;
    maxSteps?: number;
    maxCostUsd?: string;
    maxMinutes?: number;
    defaultBranch?: string;
    installCommand?: string;
    testCommand?: string;
    lintCommand?: string;
    typecheckCommand?: string;
  }
): Promise<SeededTask> {
  const suffix = `${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  const taskId = `ev-${suffix}`;
  const repoId = `evr-${suffix}`;
  await createRepo(db, {
    id: repoId,
    name: 'eval-fixture',
    localPath: repoPath,
    defaultBranch: overrides?.defaultBranch ?? 'main',
    installCommand: overrides?.installCommand ?? 'pnpm install --allow-build esbuild',
    testCommand: overrides?.testCommand ?? 'pnpm test',
    lintCommand: overrides?.lintCommand ?? 'node -e "process.exit(0)"',
    typecheckCommand: overrides?.typecheckCommand ?? 'node_modules/.bin/tsc --noEmit',
  });
  await createTask(db, {
    id: taskId,
    repoId,
    title: 'Eval fixture task',
    description: overrides?.description ?? 'Fix the bug.',
    status: 'queued',
    maxSteps: overrides?.maxSteps ?? 8,
    maxCostUsd: overrides?.maxCostUsd ?? '1.00',
    maxMinutes: overrides?.maxMinutes ?? 5,
  });
  return { taskId, repoId };
}

/** A gate that allows everything. Only for tests that are not about the policy. */
export const allowAllGate: PolicyGate = {
  evaluate: () => ({ action: 'allow' }),
  maskSecrets: (text: string) => text,
};

export function recordingLogger(): { logger: StepLogger; steps: LogStepParams[] } {
  const steps: LogStepParams[] = [];
  return {
    steps,
    logger: {
      async logStep(params: LogStepParams): Promise<void> {
        steps.push(params);
      },
    },
  };
}

/** An executor that answers everything without touching a filesystem or a container. */
export function inertExecutor(): ToolExecutor {
  return {
    async listDir() {
      return [];
    },
    async readFile() {
      return '';
    },
    async writeFile() {
      return undefined;
    },
    async editFile() {
      return undefined;
    },
    async grep() {
      return '';
    },
    async runCommand() {
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
  };
}

export function toolUse(
  id: string,
  name: string,
  input: Record<string, unknown>
): ToolUseBlock {
  return { type: 'tool_use', id, name, input };
}

/**
 * An LLM that never finishes: every turn it asks for the same tool again.
 *
 * `usage` is per call, so a test can make the cost accumulate at a chosen rate.
 */
export function neverFinishingLlm(options?: {
  usage?: Usage;
  toolName?: string;
  input?: Record<string, unknown>;
}): { llm: LLMClient; calls: () => number } {
  let calls = 0;
  const usage = options?.usage ?? { inputTokens: 10, outputTokens: 10 };
  return {
    calls: () => calls,
    llm: {
      async complete(_options: CompleteOptions): Promise<CompletionResponse> {
        calls++;
        return {
          content: [
            toolUse(
              `loop-${calls}`,
              options?.toolName ?? 'list_dir',
              options?.input ?? { path: '.' }
            ),
          ],
          stopReason: 'tool_use',
          usage,
        };
      },
    },
  };
}

/** Builds AgentDeps around a given LLM, with everything else inert. */
export function agentDeps(llm: LLMClient, overrides?: Partial<AgentDeps>): AgentDeps {
  return {
    llm,
    gate: allowAllGate,
    executor: inertExecutor(),
    logger: recordingLogger().logger,
    ...(overrides ?? {}),
  };
}
