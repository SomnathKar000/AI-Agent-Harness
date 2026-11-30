import { maskAndTruncate } from '@harness/core';

/** Hard ceiling on the PR body. GitHub's own limit is 65536 characters. */
export const MAX_PR_BODY_CHARS = 60000;
/** Per-section ceiling, so one runaway section cannot crowd out the rest. */
export const MAX_SECTION_CHARS = 8000;
export const MAX_TITLE_CHARS = 120;

export interface PrCheck {
  name: string;
  passed: boolean;
  flaky?: boolean;
  rule?: string | null;
}

export interface PrDiffStats {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

export interface PrReport {
  summary?: string | null;
  rootCause?: string | null;
  changes?: string | null;
  tests?: string | null;
  checks?: PrCheck[];
  flaky?: boolean;
  costUsd?: number | null;
  diffStats?: PrDiffStats | null;
}

export interface PrTask {
  id: string;
  title: string;
  description?: string;
}

const NOT_PROVIDED = '_Not provided._';

function section(
  value: string | null | undefined,
  secrets: readonly string[]
): string {
  if (typeof value !== 'string' || value.trim().length === 0) return NOT_PROVIDED;
  return maskAndTruncate(value.trim(), secrets, MAX_SECTION_CHARS);
}

/** Keeps a cell from breaking the table, whatever the agent wrote. */
function cell(value: string): string {
  return value.replace(/[|\r\n]+/g, ' ').trim();
}

export function buildPrTitle(task: PrTask, secretValues: readonly string[] = []): string {
  const raw = typeof task?.title === 'string' ? task.title.replace(/\s+/g, ' ').trim() : '';
  const base = raw.length > 0 ? raw : `Harness fix for task ${task?.id ?? 'unknown'}`;
  const masked = maskAndTruncate(base, secretValues, MAX_TITLE_CHARS * 4).replace(/\s+/g, ' ');
  return masked.length <= MAX_TITLE_CHARS
    ? masked
    : `${masked.slice(0, MAX_TITLE_CHARS - 3)}...`;
}

function verificationTable(checks: PrCheck[] | undefined, secrets: readonly string[]): string {
  if (!Array.isArray(checks) || checks.length === 0) {
    return '_No checks recorded._';
  }
  const rows = checks.map((check) => {
    const name = cell(maskAndTruncate(String(check?.name ?? 'unknown'), secrets, 200));
    const result = check?.passed ? 'pass' : 'fail';
    const flaky = check?.flaky ? 'yes' : 'no';
    return `| ${name} | ${result} | ${flaky} |`;
  });
  return ['| Check | Result | Flaky |', '| --- | --- | --- |', ...rows].join('\n');
}

function changesSection(report: PrReport, secrets: readonly string[]): string {
  const parts: string[] = [];
  const stats = report?.diffStats;
  if (stats) {
    parts.push(
      `${stats.filesChanged} file(s) changed, +${stats.insertions}/-${stats.deletions}`
    );
  }
  const text = section(report?.changes, secrets);
  if (text !== NOT_PROVIDED) parts.push(text);
  return parts.length > 0 ? parts.join('\n\n') : NOT_PROVIDED;
}

function costSection(report: PrReport): string {
  const cost = report?.costUsd;
  if (typeof cost !== 'number' || !Number.isFinite(cost)) return '_Not recorded._';
  return `$${cost.toFixed(4)}`;
}

/**
 * The PR body a human reads before merging.
 *
 * Every field it renders came out of a repo the agent was working in, so each one is masked
 * and truncated on the way through (hard rule 14 applies here for the same reason it
 * applies to the database: this text leaves the host).
 */
export function buildPrBody(args: {
  task: PrTask;
  report: PrReport;
  secretValues?: readonly string[];
}): string {
  const secrets = args.secretValues ?? [];
  const report = args.report ?? {};

  const body = [
    '## Summary',
    section(report.summary, secrets),
    '',
    '## Root cause',
    section(report.rootCause, secrets),
    '',
    '## Changes',
    changesSection(report, secrets),
    '',
    '## Tests',
    section(report.tests, secrets),
    '',
    '## Verification',
    verificationTable(report.checks, secrets),
    '',
    report.flaky ? '> A check passed only on a rerun (flaky).' : '',
    '',
    '## Cost',
    costSection(report),
    '',
    '---',
    `Task id: \`${maskAndTruncate(String(args.task?.id ?? 'unknown'), secrets, 200)}\``,
    'Opened by the AI agent harness after a human approved the diff. The harness never ' +
      'merges; use this repository’s own review and merge process.',
  ]
    .filter((line) => line !== '')
    .join('\n');

  return maskAndTruncate(body, secrets, MAX_PR_BODY_CHARS);
}
