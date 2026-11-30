import { describe, it, expect } from 'vitest';
import { pushBranch, PushError } from '../src/push.js';
import { UnsafeBranchError } from '../src/branch.js';
import type { GitRunner } from '../src/push.js';

const TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB';
const BRANCH = 'harness/task-0001';
const REPO = '/tmp/repo-under-test';

interface Call {
  repoPath: string;
  args: string[];
  env: Record<string, string | undefined>;
}

function recorder(impl?: () => Promise<unknown>): { runGit: GitRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runGit: GitRunner = async (repoPath, args, opts) => {
    calls.push({ repoPath, args: [...args], env: { ...(opts?.env ?? {}) } });
    if (impl) await impl();
    return { stdout: '', stderr: '' };
  };
  return { runGit, calls };
}

describe('pushBranch', () => {
  it('pushes the harness branch to origin through the injected runner', async () => {
    const { runGit, calls } = recorder();

    const result = await pushBranch(
      { repoPath: REPO, branch: BRANCH, defaultBranch: 'main' },
      { runGit }
    );

    expect(result).toEqual({ branch: BRANCH, remote: 'origin' });
    expect(calls.length).toBe(1);
    expect(calls[0].repoPath).toBe(REPO);
    expect(calls[0].args).toEqual([
      'push',
      'origin',
      `refs/heads/${BRANCH}:refs/heads/${BRANCH}`,
    ]);
  });

  it('never force-pushes', async () => {
    const { runGit, calls } = recorder();
    await pushBranch({ repoPath: REPO, branch: BRANCH, defaultBranch: 'main' }, { runGit });
    const flat = calls[0].args.join(' ');
    expect(flat).not.toMatch(/--force|(^|\s)-f(\s|$)|--delete|--mirror/);
  });

  it('refuses a non-harness branch before running any git at all', async () => {
    const { runGit, calls } = recorder();

    await expect(
      pushBranch({ repoPath: REPO, branch: 'main', defaultBranch: 'main' }, { runGit })
    ).rejects.toBeInstanceOf(UnsafeBranchError);

    expect(calls).toEqual([]);
  });

  it.each([
    ['main', 'main'],
    ['master', 'master'],
    ['a foreign namespace', 'release/1.0'],
    ['a traversal', 'harness/../main'],
  ])('refuses %s and runs nothing', async (_label, branch) => {
    const { runGit, calls } = recorder();
    await expect(
      pushBranch({ repoPath: REPO, branch, defaultBranch: 'main' }, { runGit })
    ).rejects.toBeInstanceOf(UnsafeBranchError);
    expect(calls).toEqual([]);
  });

  it('keeps the token out of argv entirely (argv is world-readable in ps)', async () => {
    const { runGit, calls } = recorder();

    await pushBranch(
      { repoPath: REPO, branch: BRANCH, defaultBranch: 'main', token: TOKEN },
      { runGit }
    );

    expect(JSON.stringify(calls[0].args)).not.toContain(TOKEN);
    expect(JSON.stringify(calls[0].args)).not.toContain('Authorization');
    expect(JSON.stringify(calls[0].args)).not.toContain('extraheader');
  });

  it('passes the token to git through the environment, base64 encoded, never in the clear', async () => {
    const { runGit, calls } = recorder();

    await pushBranch(
      { repoPath: REPO, branch: BRANCH, defaultBranch: 'main', token: TOKEN },
      { runGit }
    );

    const env = calls[0].env;
    expect(env.GIT_CONFIG_COUNT).toBe('1');
    expect(env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader');
    expect(env.GIT_CONFIG_VALUE_0).toContain('Authorization: Basic ');
    // The header carries base64(x-access-token:<token>), so the raw token is not present.
    expect(env.GIT_CONFIG_VALUE_0).not.toContain(TOKEN);
    const expected = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
    expect(env.GIT_CONFIG_VALUE_0).toContain(expected);
  });

  it('sets no git config at all when there is no token', async () => {
    const { runGit, calls } = recorder();

    await pushBranch({ repoPath: REPO, branch: BRANCH, defaultBranch: 'main' }, { runGit });

    expect(calls[0].env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(calls[0].env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(calls[0].env.GIT_CONFIG_VALUE_0).toBeUndefined();
  });

  it('scrubs the token out of a failing push before the error escapes', async () => {
    const encoded = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
    const { runGit } = recorder(async () => {
      const err = new Error(
        `fatal: Authentication failed using Authorization: Basic ${encoded} with ${TOKEN}`
      ) as Error & { stderr?: string; stdout?: string };
      err.stderr = `remote: token ${TOKEN} rejected`;
      err.stdout = '';
      throw err;
    });

    const caught = await pushBranch(
      { repoPath: REPO, branch: BRANCH, defaultBranch: 'main', token: TOKEN },
      { runGit }
    ).catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(PushError);
    const text = `${(caught as Error).message}\n${String((caught as Error).stack ?? '')}`;
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(encoded);
    expect((caught as Error).message).toContain('[REDACTED]');
  });

  it('honours an explicit remote name', async () => {
    const { runGit, calls } = recorder();
    await pushBranch(
      { repoPath: REPO, branch: BRANCH, defaultBranch: 'main', remote: 'upstream' },
      { runGit }
    );
    expect(calls[0].args[1]).toBe('upstream');
  });

  it.each([
    ['an empty remote', ''],
    ['a whitespace remote', '  '],
    ['an option-looking remote', '--exec=evil'],
    ['a URL instead of a remote name', 'https://github.com/o/r.git'],
  ])('fails closed on %s (hard rule 13)', async (_label, remote) => {
    const { runGit, calls } = recorder();
    await expect(
      pushBranch(
        { repoPath: REPO, branch: BRANCH, defaultBranch: 'main', remote },
        { runGit }
      )
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it.each([
    ['an empty repo path', ''],
    ['a whitespace repo path', '   '],
  ])('fails closed on %s', async (_label, repoPath) => {
    const { runGit, calls } = recorder();
    await expect(
      pushBranch({ repoPath, branch: BRANCH, defaultBranch: 'main' }, { runGit })
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});
