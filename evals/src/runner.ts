import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRepo, createTask, getTaskDetail, type Database } from '@harness/db';
import { runGit } from '@harness/sandbox';
import type { LLMClient, ModelPricing } from '@harness/agent';
import {
  runTaskPipeline,
  defaultSandbox,
  defaultAgent,
  defaultVerifier,
  defaultCreateGate,
  type PipelineDeps,
} from '@harness/worker';
import { applyMutations, loadBugs, REPO_ROOT, type BugSpec } from './bugs.js';
import { aggregate, formatTable, type EvalResult, type EvalSummary } from './report.js';

export interface EvalRunOptions {
  db: Database;
  llm: LLMClient;
  pricingTable: Record<string, ModelPricing>;
  bugs?: BugSpec[];
  /** Overrides for the pipeline ports; the real ones are used by default. */
  pipelineDeps?: Partial<PipelineDeps>;
  /** Where the throwaway repos are created. Defaults to a temp directory. */
  workDir?: string;
}

export interface EvalReport {
  startedAt: string;
  finishedAt: string;
  results: EvalResult[];
  summary: EvalSummary;
}

/**
 * Builds a throwaway git repo for one bug: the template, plus the bug's edits, committed
 * so the harness has a base to diff against.
 */
export async function materializeBug(bug: BugSpec, parentDir: string): Promise<string> {
  const repoPath = path.join(parentDir, `${bug.name}-${crypto.randomUUID().slice(0, 8)}`);
  const template = path.resolve(REPO_ROOT, bug.repoTemplate);
  if (!fs.existsSync(template)) {
    throw new Error(`eval bug ${bug.name}: template ${template} does not exist`);
  }

  fs.cpSync(template, repoPath, { recursive: true });
  applyMutations(repoPath, bug.mutations);

  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['add', '-A']);
  await runGit(repoPath, [
    '-c',
    'user.name=harness-eval',
    '-c',
    'user.email=eval@localhost',
    'commit',
    '-m',
    `eval fixture: ${bug.name}`,
  ]);

  return repoPath;
}

/** Runs one bug as a real task and records what happened. */
export async function runOne(
  bug: BugSpec,
  repoPath: string,
  options: EvalRunOptions
): Promise<EvalResult> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const repoId = `eval-repo-${suffix}`;
  const taskId = `eval-task-${suffix}`;

  await createRepo(options.db, {
    id: repoId,
    name: bug.name,
    localPath: repoPath,
    defaultBranch: 'main',
    testCommand: bug.testCommand,
    ...(bug.lintCommand ? { lintCommand: bug.lintCommand } : {}),
    ...(bug.typecheckCommand ? { typecheckCommand: bug.typecheckCommand } : {}),
    ...(bug.installCommand ? { installCommand: bug.installCommand } : {}),
  });

  await createTask(options.db, {
    id: taskId,
    repoId,
    title: bug.name,
    description: bug.description,
    status: 'queued',
    maxSteps: bug.maxSteps,
    maxCostUsd: bug.maxCostUsd.toFixed(2),
    maxMinutes: bug.maxMinutes,
  });

  const startedAt = Date.now();
  let status: string;
  let reason: string | null = null;

  try {
    const outcome = await runTaskPipeline(taskId, {
      db: options.db,
      sandbox: defaultSandbox,
      agent: defaultAgent,
      verifier: defaultVerifier,
      createGate: defaultCreateGate,
      llm: options.llm,
      pricingTable: options.pricingTable,
      ...(options.pipelineDeps ?? {}),
    });
    status = outcome.status;
    if (outcome.status === 'failed') reason = outcome.reason;
    if (outcome.status === 'skipped') reason = outcome.reason;
  } catch (err) {
    // An infrastructure failure is a result, not a crashed run: the other bugs still
    // deserve to be measured.
    status = 'error';
    reason = err instanceof Error ? err.message : String(err);
  }

  const durationMs = Date.now() - startedAt;
  const detail = await getTaskDetail(options.db, taskId).catch(() => null);

  return {
    name: bug.name,
    // The verifier passed and a human was asked to review: that is what "fixed" means
    // here. Nothing else counts, least of all the agent's own summary.
    fixed: status === 'awaiting_approval',
    status,
    costUsd: detail?.cost.costUsd ?? 0,
    durationMs,
    steps: detail?.steps.length ?? 0,
    reason: reason === null ? null : reason.split('\n')[0].slice(0, 120),
  };
}

export async function runEvals(options: EvalRunOptions): Promise<EvalReport> {
  const bugs = options.bugs ?? loadBugs();
  const workDir =
    options.workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'harness-eval-'));
  fs.mkdirSync(workDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const results: EvalResult[] = [];

  for (const bug of bugs) {
    let repoPath: string | undefined;
    try {
      repoPath = await materializeBug(bug, workDir);
      results.push(await runOne(bug, repoPath, options));
    } catch (err) {
      results.push({
        name: bug.name,
        fixed: false,
        status: 'error',
        costUsd: 0,
        durationMs: 0,
        steps: 0,
        reason: (err instanceof Error ? err.message : String(err)).slice(0, 120),
      });
    } finally {
      if (repoPath) {
        await fs.promises.rm(repoPath, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    results,
    summary: aggregate(results),
  };
}

export function writeReport(report: EvalReport, resultsDir: string): string {
  fs.mkdirSync(resultsDir, { recursive: true });
  const file = path.join(resultsDir, `${report.startedAt.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  return file;
}

export { aggregate, formatTable };
