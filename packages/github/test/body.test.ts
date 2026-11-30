import { describe, it, expect } from 'vitest';
import { buildPrBody, buildPrTitle, MAX_PR_BODY_CHARS } from '../src/body.js';
import type { PrReport, PrTask } from '../src/body.js';

const task: PrTask = {
  id: 'task-0001',
  title: 'Login redirect loops after logout',
  description: 'Logging out sends the browser round the redirect loop.',
};

const report: PrReport = {
  summary: 'Cleared the stale session cookie before redirecting.',
  rootCause: 'logout() redirected before the cookie was cleared.',
  changes: 'src/auth/logout.ts (+12/-3)',
  tests: 'Added a regression test for the logout redirect.',
  checks: [
    { name: 'tests', passed: true, flaky: false },
    { name: 'lint', passed: true, flaky: false },
    { name: 'diff_policy', passed: true, flaky: false, rule: null },
  ],
  flaky: false,
  costUsd: 0.1234,
  diffStats: { filesChanged: 2, insertions: 12, deletions: 3 },
};

describe('buildPrTitle', () => {
  it('uses the task title', () => {
    expect(buildPrTitle(task)).toBe('Login redirect loops after logout');
  });

  it('falls back to the task id rather than opening a PR with no title', () => {
    expect(buildPrTitle({ id: 'task-0002', title: '   ' })).toContain('task-0002');
  });

  it('bounds the title length', () => {
    const long = buildPrTitle({ id: 'x', title: 'a'.repeat(500) });
    expect(long.length).toBeLessThanOrEqual(120);
  });

  it('keeps a newline out of the title', () => {
    expect(buildPrTitle({ id: 'x', title: 'first line\nsecond line' })).not.toContain('\n');
  });
});

describe('buildPrBody', () => {
  it('has every section the phase requires', () => {
    const body = buildPrBody({ task, report });
    for (const heading of [
      '## Summary',
      '## Root cause',
      '## Changes',
      '## Tests',
      '## Verification',
      '## Cost',
    ]) {
      expect(body).toContain(heading);
    }
    expect(body).toContain('task-0001');
  });

  it('renders the verification table with one row per check', () => {
    const body = buildPrBody({ task, report });
    expect(body).toContain('| Check | Result | Flaky |');
    expect(body).toMatch(/\|\s*tests\s*\|\s*pass\s*\|\s*no\s*\|/);
    expect(body).toMatch(/\|\s*lint\s*\|\s*pass\s*\|\s*no\s*\|/);
  });

  it('marks a failed and a flaky check as such', () => {
    const body = buildPrBody({
      task,
      report: {
        ...report,
        flaky: true,
        checks: [
          { name: 'tests', passed: true, flaky: true },
          { name: 'lint', passed: false, flaky: false },
        ],
      },
    });
    expect(body).toMatch(/\|\s*tests\s*\|\s*pass\s*\|\s*yes\s*\|/);
    expect(body).toMatch(/\|\s*lint\s*\|\s*fail\s*\|\s*no\s*\|/);
  });

  it('says so explicitly when a section has nothing, instead of dropping it silently', () => {
    const body = buildPrBody({ task, report: { checks: [] } });
    expect(body).toContain('## Summary');
    expect(body).toContain('## Verification');
    expect(body).toMatch(/not provided|no checks recorded/i);
  });

  it('shows the cost', () => {
    expect(buildPrBody({ task, report })).toContain('0.1234');
  });

  it('masks collected secret values out of every section (hard rule 14)', () => {
    const secret = 'sk-live-abcdef0123456789';
    const body = buildPrBody({
      task: { ...task, title: `fix ${secret}` },
      report: {
        ...report,
        summary: `the key ${secret} was hard coded`,
        rootCause: secret,
        changes: secret,
        tests: secret,
      },
      secretValues: [secret],
    });
    expect(body).not.toContain(secret);
    expect(body).toContain('[REDACTED]');
  });

  it('is bounded in length', () => {
    const body = buildPrBody({
      task,
      report: { ...report, summary: 'x'.repeat(MAX_PR_BODY_CHARS * 2) },
    });
    expect(body.length).toBeLessThanOrEqual(MAX_PR_BODY_CHARS + 200);
  });

  it('states that nothing was merged automatically', () => {
    expect(buildPrBody({ task, report }).toLowerCase()).toContain('merge');
  });
});
