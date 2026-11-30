import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createWorkspace, destroy, deleteBranch, runGit } from '../src/index.js';

/**
 * Phase 8 needs the task branch to still exist when a human approves the diff, minutes or
 * hours after the run finished. Until now `destroy` removed the worktree AND ran
 * `git branch -D`, so there was nothing left to push.
 *
 * These run against a throwaway repo in the system temp directory, not the fixtures: a test
 * whose whole point is to leave a branch behind must not leave it in a fixture repo the
 * cleanup proof inspects.
 */
describe('destroy({ keepBranch })', { timeout: 60000 }, () => {
  const tempRepos: string[] = [];

  afterEach(async () => {
    for (const repo of tempRepos.splice(0)) {
      await fs.promises.rm(repo, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function makeRepo(): Promise<string> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'harness-keepbranch-'));
    tempRepos.push(dir);
    await runGit(dir, ['init', '-b', 'main']);
    await fs.promises.writeFile(path.join(dir, 'README.md'), '# fixture\n');
    await runGit(dir, ['add', '-A']);
    await runGit(dir, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      'initial',
    ]);
    return dir;
  }

  async function branchExists(repo: string, branch: string): Promise<boolean> {
    const res = await runGit(repo, ['branch', '--list', branch]);
    return String(res.stdout ?? '').trim().length > 0;
  }

  it('keeps the branch and still removes the worktree', async () => {
    const repo = await makeRepo();
    const taskId = `keep-${crypto.randomUUID().slice(0, 8)}`;
    const ws = await createWorkspace(repo, taskId, 'main');

    await destroy({ workspace: ws, keepBranch: true });

    expect(fs.existsSync(ws.worktreePath)).toBe(false);
    const worktrees = String((await runGit(repo, ['worktree', 'list'])).stdout ?? '')
      .trim()
      .split('\n');
    expect(worktrees.length).toBe(1);
    expect(await branchExists(repo, ws.branch)).toBe(true);

    await deleteBranch(repo, ws.branch);
    expect(await branchExists(repo, ws.branch)).toBe(false);
  });

  it('still deletes the branch by default, exactly as before', async () => {
    const repo = await makeRepo();
    const taskId = `drop-${crypto.randomUUID().slice(0, 8)}`;
    const ws = await createWorkspace(repo, taskId, 'main');

    await destroy({ workspace: ws });

    expect(fs.existsSync(ws.worktreePath)).toBe(false);
    expect(await branchExists(repo, ws.branch)).toBe(false);
  });

  it('keepBranch: false is the same as leaving it out', async () => {
    const repo = await makeRepo();
    const taskId = `drop2-${crypto.randomUUID().slice(0, 8)}`;
    const ws = await createWorkspace(repo, taskId, 'main');

    await destroy({ workspace: ws, keepBranch: false });

    expect(await branchExists(repo, ws.branch)).toBe(false);
  });

  it.each([
    ['the default branch', 'main'],
    ['master', 'master'],
    ['a foreign namespace', 'feature/x'],
    ['an empty name', ''],
  ])('deleteBranch refuses %s', async (_label, branch) => {
    const repo = await makeRepo();
    await expect(deleteBranch(repo, branch)).rejects.toThrow();
    expect(await branchExists(repo, 'main')).toBe(true);
  });
});
