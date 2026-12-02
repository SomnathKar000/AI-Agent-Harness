import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadBugs, loadBug, applyMutations, BUGS_DIR } from '../src/bugs.js';
import { aggregate, formatTable } from '../src/report.js';
import type { EvalResult } from '../src/report.js';

function tempBugDir(name: string, bug: unknown, description = 'Fix it.'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-bugs-'));
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'bug.json'), JSON.stringify(bug));
  fs.writeFileSync(path.join(dir, 'description.md'), description);
  return root;
}

const validBug = {
  name: 'demo',
  repoTemplate: 'fixtures/buggy-repo-template',
  testCommand: 'pnpm test',
  maxSteps: 10,
};

describe('loadBugs', () => {
  it('loads the bugs shipped with the repo', () => {
    const bugs = loadBugs();
    expect(bugs.length).toBeGreaterThanOrEqual(3);
    for (const bug of bugs) {
      expect(bug.name.length).toBeGreaterThan(0);
      expect(bug.description.length).toBeGreaterThan(0);
      expect(bug.repoTemplate.length).toBeGreaterThan(0);
    }
    // Names are unique, or results would overwrite each other in the report.
    expect(new Set(bugs.map((b) => b.name)).size).toBe(bugs.length);
  });

  it('points at a directory that exists', () => {
    expect(fs.existsSync(BUGS_DIR)).toBe(true);
  });

  it('reads the description from description.md', () => {
    const root = tempBugDir('demo', validBug, 'The paginate helper is off by one.');
    const bugs = loadBugs(root);
    expect(bugs.length).toBe(1);
    expect(bugs[0].description).toContain('off by one');
  });

  it.each([
    ['a missing name', { ...validBug, name: undefined }],
    ['a blank name', { ...validBug, name: '  ' }],
    ['a missing repoTemplate', { ...validBug, repoTemplate: undefined }],
    ['a non-numeric maxSteps', { ...validBug, maxSteps: 'ten' }],
    ['an unknown field', { ...validBug, rogue: true }],
  ])('throws on %s rather than skipping the entry (hard rule 13)', (_label, bug) => {
    const root = tempBugDir('demo', bug);
    expect(() => loadBugs(root)).toThrow();
  });

  it('throws when description.md is missing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-bugs-'));
    const dir = path.join(root, 'demo');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'bug.json'), JSON.stringify(validBug));
    expect(() => loadBugs(root)).toThrow(/description/i);
  });

  it('throws on a missing bug directory', () => {
    expect(() => loadBug('/nonexistent/bug')).toThrow();
  });
});

describe('applyMutations', () => {
  function repoWith(content: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-mut-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), content);
    return dir;
  }

  it('applies each find/replace in order', () => {
    const dir = repoWith('const x = ceil(1);\nconst y = 2;\n');
    applyMutations(dir, [
      { file: 'src/a.ts', find: 'ceil(', replace: 'floor(' },
      { file: 'src/a.ts', find: 'const y = 2', replace: 'const y = 3' },
    ]);
    const out = fs.readFileSync(path.join(dir, 'src', 'a.ts'), 'utf8');
    expect(out).toContain('floor(');
    expect(out).toContain('const y = 3');
  });

  it('throws when the text to replace is not there — a silent no-op would mean no bug', () => {
    const dir = repoWith('const x = 1;\n');
    expect(() =>
      applyMutations(dir, [{ file: 'src/a.ts', find: 'not-present', replace: 'x' }])
    ).toThrow(/not-present/);
  });

  it('throws when the file is not there', () => {
    const dir = repoWith('const x = 1;\n');
    expect(() =>
      applyMutations(dir, [{ file: 'src/missing.ts', find: 'a', replace: 'b' }])
    ).toThrow();
  });

  it('refuses a path that escapes the repo', () => {
    const dir = repoWith('const x = 1;\n');
    expect(() =>
      applyMutations(dir, [{ file: '../../etc/passwd', find: 'a', replace: 'b' }])
    ).toThrow(/outside|escape/i);
  });
});

describe('aggregate and formatTable', () => {
  const results: EvalResult[] = [
    {
      name: 'a',
      fixed: true,
      status: 'awaiting_approval',
      costUsd: 0.1,
      durationMs: 1000,
      steps: 4,
      reason: null,
    },
    {
      name: 'b',
      fixed: false,
      status: 'failed',
      costUsd: 0.3,
      durationMs: 3000,
      steps: 9,
      reason: 'verification_failed',
    },
    {
      name: 'c',
      fixed: true,
      status: 'awaiting_approval',
      costUsd: 0.2,
      durationMs: 2000,
      steps: 6,
      reason: null,
    },
  ];

  it('computes the fix rate and the averages', () => {
    const summary = aggregate(results);
    expect(summary.total).toBe(3);
    expect(summary.fixed).toBe(2);
    expect(summary.fixRate).toBeCloseTo(2 / 3, 5);
    expect(summary.avgCostUsd).toBeCloseTo(0.2, 5);
    expect(summary.avgDurationMs).toBeCloseTo(2000, 5);
    expect(summary.totalCostUsd).toBeCloseTo(0.6, 5);
  });

  it('reports a zero fix rate rather than NaN when nothing was fixed', () => {
    const summary = aggregate(results.map((r) => ({ ...r, fixed: false })));
    expect(summary.fixRate).toBe(0);
  });

  it('reports zeros rather than NaN for an empty run', () => {
    const summary = aggregate([]);
    expect(summary.total).toBe(0);
    expect(summary.fixRate).toBe(0);
    expect(summary.avgCostUsd).toBe(0);
    expect(summary.avgDurationMs).toBe(0);
  });

  it('prints a table with one row per bug and a summary line', () => {
    const table = formatTable(results, aggregate(results));
    for (const name of ['a', 'b', 'c']) {
      expect(table).toContain(name);
    }
    expect(table).toMatch(/fix rate/i);
    expect(table).toContain('67%');
    expect(table).toMatch(/verification_failed/);
  });

  it('shows why a bug was not fixed', () => {
    const table = formatTable(results, aggregate(results));
    const bLine = table.split('\n').find((l) => l.includes('verification_failed'));
    expect(bLine).toBeDefined();
  });
});
