import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { runGit } from '@harness/sandbox';
import { UnsafeBranchError } from '@harness/github';
import { defaultGitHub } from '../src/ports.js';

/**
 * The real push, against a local bare repo standing in for GitHub.
 *
 * Every other push test injects a fake runner, so this is the one that proves the argv
 * `pushBranch` builds is a push git actually performs — and that the refusal is enforced by
 * code rather than by the fake.
 */
describe('pushBranch against a real bare repo', { timeout: 60000 }, () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function commit(repo: string, message: string): Promise<void> {
    await runGit(repo, ['add', '-A']);
    await runGit(repo, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      message,
    ]);
  }

  async function setup(): Promise<{ repo: string; origin: string; branch: string }> {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'harness-push-'));
    tempDirs.push(root);

    const origin = path.join(root, 'origin.git');
    await fs.promises.mkdir(origin);
    await runGit(origin, ['init', '--bare', '-b', 'main']);

    const repo = path.join(root, 'work');
    await fs.promises.mkdir(repo);
    await runGit(repo, ['init', '-b', 'main']);
    await fs.promises.writeFile(path.join(repo, 'README.md'), '# fixture\n');
    await commit(repo, 'initial');
    await runGit(repo, ['remote', 'add', 'origin', origin]);
    await runGit(repo, ['push', 'origin', 'refs/heads/main:refs/heads/main']);

    const branch = `harness/int-${crypto.randomUUID().slice(0, 8)}`;
    await runGit(repo, ['checkout', '-b', branch]);
    await fs.promises.writeFile(path.join(repo, 'fix.txt'), 'the fix\n');
    await commit(repo, 'the fix');
    await runGit(repo, ['checkout', 'main']);

    return { repo, origin, branch };
  }

  async function refSha(repo: string, ref: string): Promise<string | null> {
    const res = await runGit(repo, ['show-ref', '--verify', `refs/heads/${ref}`]).catch(
      () => null
    );
    if (!res) return null;
    const sha = String(res.stdout ?? '').trim().split(/\s+/)[0];
    return sha.length === 40 ? sha : null;
  }

  it('pushes a harness branch into the bare repo', async () => {
    const { repo, origin, branch } = await setup();
    expect(await refSha(origin, branch)).toBeNull();

    const result = await defaultGitHub.pushBranch({
      repoPath: repo,
      branch,
      defaultBranch: 'main',
    });

    expect(result).toEqual({ branch, remote: 'origin' });
    const pushed = await refSha(origin, branch);
    expect(pushed).not.toBeNull();
    expect(pushed).toBe(await refSha(repo, branch));
  });

  it('refuses to push main, and the remote main does not move', async () => {
    const { repo, origin, branch } = await setup();
    const originMainBefore = await refSha(origin, 'main');

    // Put a commit on local main so a successful push would be visible.
    await fs.promises.writeFile(path.join(repo, 'sneaky.txt'), 'not approved\n');
    await commit(repo, 'straight to main');
    expect(await refSha(repo, 'main')).not.toBe(originMainBefore);

    await expect(
      defaultGitHub.pushBranch({ repoPath: repo, branch: 'main', defaultBranch: 'main' })
    ).rejects.toBeInstanceOf(UnsafeBranchError);

    expect(await refSha(origin, 'main')).toBe(originMainBefore);
    expect(await refSha(origin, branch)).toBeNull();
  });

  it.each([
    ['master', 'master'],
    ['a release branch', 'release/1.0'],
    ['a traversal', 'harness/../main'],
  ])('refuses %s and the bare repo gains nothing', async (_label, badBranch) => {
    const { repo, origin } = await setup();
    const before = String(
      (await runGit(origin, ['for-each-ref', '--format=%(refname)'])).stdout ?? ''
    ).trim();

    await expect(
      defaultGitHub.pushBranch({ repoPath: repo, branch: badBranch, defaultBranch: 'main' })
    ).rejects.toBeInstanceOf(UnsafeBranchError);

    const after = String(
      (await runGit(origin, ['for-each-ref', '--format=%(refname)'])).stdout ?? ''
    ).trim();
    expect(after).toBe(before);
  });
});
