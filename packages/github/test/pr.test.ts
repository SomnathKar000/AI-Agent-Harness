import { describe, it, expect } from 'vitest';
import { openPullRequest, AI_LABEL } from '../src/pr.js';
import { UnsafeBranchError } from '../src/branch.js';
import type { GitHubApi, CreatePullRequestInput } from '../src/api.js';
import type { PrReport, PrTask } from '../src/body.js';

const repo = {
  githubOwner: 'acme',
  githubRepo: 'widgets',
  defaultBranch: 'main',
};

const task: PrTask = { id: 'task-0001', title: 'Login redirect loops after logout' };

const report: PrReport = {
  summary: 'Cleared the stale session cookie.',
  rootCause: 'logout() redirected too early.',
  changes: 'src/auth/logout.ts',
  tests: 'Added a regression test.',
  checks: [{ name: 'tests', passed: true, flaky: false }],
  costUsd: 0.5,
};

interface FakeApiOptions {
  labelExists?: boolean;
  createLabelThrows?: Error;
  addLabelsThrows?: Error;
  createPrThrows?: Error;
}

function fakeApi(options: FakeApiOptions = {}): {
  api: GitHubApi;
  created: CreatePullRequestInput[];
  labelsCreated: string[];
  labelsAdded: { issueNumber: number; labels: string[] }[];
} {
  const created: CreatePullRequestInput[] = [];
  const labelsCreated: string[] = [];
  const labelsAdded: { issueNumber: number; labels: string[] }[] = [];

  const api: GitHubApi = {
    async labelExists() {
      return options.labelExists ?? false;
    },
    async createLabel(_owner, _repo, name) {
      if (options.createLabelThrows) throw options.createLabelThrows;
      labelsCreated.push(name);
    },
    async addLabels(_owner, _repo, issueNumber, labels) {
      if (options.addLabelsThrows) throw options.addLabelsThrows;
      labelsAdded.push({ issueNumber, labels: [...labels] });
    },
    async createPullRequest(input) {
      if (options.createPrThrows) throw options.createPrThrows;
      created.push(input);
      return { number: 42, url: 'https://github.com/acme/widgets/pull/42' };
    },
  };

  return { api, created, labelsCreated, labelsAdded };
}

describe('openPullRequest', () => {
  it('opens the PR against the repo default branch from the harness branch', async () => {
    const { api, created } = fakeApi({ labelExists: true });

    const result = await openPullRequest(
      { repo, branch: 'harness/task-0001', task, report },
      { api }
    );

    expect(result.url).toBe('https://github.com/acme/widgets/pull/42');
    expect(result.number).toBe(42);
    expect(created.length).toBe(1);
    expect(created[0].owner).toBe('acme');
    expect(created[0].repo).toBe('widgets');
    expect(created[0].base).toBe('main');
    expect(created[0].head).toBe('harness/task-0001');
    expect(created[0].title).toContain('Login redirect');
    expect(created[0].body).toContain('## Summary');
  });

  it('creates the ai-generated label when the repo does not have it', async () => {
    const { api, labelsCreated, labelsAdded } = fakeApi({ labelExists: false });

    await openPullRequest({ repo, branch: 'harness/task-0001', task, report }, { api });

    expect(labelsCreated).toEqual([AI_LABEL]);
    expect(labelsAdded).toEqual([{ issueNumber: 42, labels: [AI_LABEL] }]);
  });

  it('does not re-create a label the repo already has', async () => {
    const { api, labelsCreated, labelsAdded } = fakeApi({ labelExists: true });

    await openPullRequest({ repo, branch: 'harness/task-0001', task, report }, { api });

    expect(labelsCreated).toEqual([]);
    expect(labelsAdded.length).toBe(1);
  });

  it('still returns the PR URL when labelling fails, and says labelling failed', async () => {
    const { api, created } = fakeApi({
      labelExists: true,
      addLabelsThrows: new Error('label API unavailable'),
    });

    const result = await openPullRequest(
      { repo, branch: 'harness/task-0001', task, report },
      { api }
    );

    expect(created.length).toBe(1);
    expect(result.url).toBe('https://github.com/acme/widgets/pull/42');
    expect(result.labelled).toBe(false);
    expect(result.warnings.join(' ')).toMatch(/label/i);
  });

  it('refuses to open a PR from a branch outside the harness namespace, calling nothing', async () => {
    const { api, created, labelsCreated } = fakeApi({ labelExists: true });

    await expect(
      openPullRequest({ repo, branch: 'main', task, report }, { api })
    ).rejects.toBeInstanceOf(UnsafeBranchError);

    expect(created).toEqual([]);
    expect(labelsCreated).toEqual([]);
  });

  it.each([
    ['a missing owner', { ...repo, githubOwner: null }],
    ['an empty owner', { ...repo, githubOwner: '  ' }],
    ['a missing repo name', { ...repo, githubRepo: null }],
    ['an empty repo name', { ...repo, githubRepo: '' }],
    ['a missing default branch', { ...repo, defaultBranch: '' }],
  ])('fails closed on %s (hard rule 13)', async (_label, badRepo) => {
    const { api, created } = fakeApi({ labelExists: true });

    await expect(
      openPullRequest(
        {
          repo: badRepo as unknown as typeof repo,
          branch: 'harness/task-0001',
          task,
          report,
        },
        { api }
      )
    ).rejects.toThrow();

    expect(created).toEqual([]);
  });

  it('surfaces a failure to create the pull request', async () => {
    const { api } = fakeApi({
      labelExists: true,
      createPrThrows: new Error('422 validation failed'),
    });

    await expect(
      openPullRequest({ repo, branch: 'harness/task-0001', task, report }, { api })
    ).rejects.toThrow(/422/);
  });

  it('masks secret values out of the PR body', async () => {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const { api, created } = fakeApi({ labelExists: true });

    await openPullRequest(
      {
        repo,
        branch: 'harness/task-0001',
        task,
        report: { ...report, summary: `leaked ${secret}` },
        secretValues: [secret],
      },
      { api }
    );

    expect(created[0].body).not.toContain(secret);
    expect(created[0].body).toContain('[REDACTED]');
  });
});
