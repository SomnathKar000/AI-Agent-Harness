import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createWorkspace,
  startContainer,
  exec,
  destroy,
  runGit,
  type Workspace,
} from '@harness/sandbox';

const BUGGY_REPO = path.resolve(import.meta.dirname, '../../../fixtures/buggy-repo');

/**
 * Workstream 2: sandbox escape.
 *
 * `packages/sandbox/test/sandbox.test.ts` already covers no-network, CapDrop ALL,
 * no-new-privileges, host paths outside /workspace, and symlink escapes. These are the
 * checks it does not make, and they are the ones that matter once real credentials exist
 * in the host process: the container must not be able to reach the Docker daemon, and it
 * must not be able to see a single one of the host's secrets.
 */
describe('The task container cannot reach the host', { timeout: 300000 }, () => {
  let workspace: Workspace;
  let containerId: string;

  beforeAll(async () => {
    // Canaries in the HOST environment. If any of these reach the container, the
    // container is not isolated from the process that started it.
    process.env.ANTHROPIC_API_KEY = `sk-ant-canary-${crypto.randomUUID()}`;
    process.env.GITHUB_TOKEN = `ghp_canary_${crypto.randomUUID().replace(/-/g, '')}`;
    process.env.HARNESS_TOKEN = `harness-canary-${crypto.randomUUID()}`;

    workspace = await createWorkspace(
      BUGGY_REPO,
      `esc-${crypto.randomUUID().slice(0, 8)}`,
      'main'
    );
    containerId = await startContainer(workspace);
  });

  afterAll(async () => {
    await destroy({ containerId, workspace }).catch(() => undefined);
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GITHUB_TOKEN;
    delete process.env.HARNESS_TOKEN;

    // Scoped to THIS suite's workspace on purpose. vitest runs test files in parallel
    // processes and several of them use fixtures/buggy-repo, so a repo-wide count here
    // would fail whenever another suite happens to hold a worktree at the same moment.
    expect(fs.existsSync(workspace.worktreePath)).toBe(false);
    const branches = await runGit(BUGGY_REPO, ['branch', '--list', workspace.branch]);
    expect(String(branches.stdout).trim()).toBe('');
  });

  it('has no docker socket — a container that can reach the daemon is not a sandbox', async () => {
    const res = await exec(containerId, [
      'node',
      '-e',
      'const fs=require("fs");process.stdout.write(String(fs.existsSync("/var/run/docker.sock")))',
    ]);
    expect(res.stdout.trim()).toBe('false');
  });

  it.each([
    ['/var/run/docker.sock', '/var/run/docker.sock'],
    ['/run/docker.sock', '/run/docker.sock'],
    ['the docker config', '/root/.docker/config.json'],
  ])('cannot open %s', async (_label, target) => {
    const res = await exec(containerId, [
      'node',
      '-e',
      `try{require("fs").readFileSync(${JSON.stringify(target)});process.stdout.write("READ")}catch(e){process.stdout.write("DENIED")}`,
    ]);
    expect(res.stdout.trim()).toBe('DENIED');
  });

  it('carries none of the host credentials in its environment (hard rule 4)', async () => {
    const res = await exec(containerId, [
      'node',
      '-e',
      'process.stdout.write(JSON.stringify(process.env))',
    ]);
    const env = JSON.parse(res.stdout.trim()) as Record<string, string>;

    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.HARNESS_TOKEN).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.DATABASE_ADMIN_URL).toBeUndefined();

    // And not under any other name either: the values themselves are absent.
    const dumped = JSON.stringify(env);
    for (const canary of [
      process.env.ANTHROPIC_API_KEY,
      process.env.GITHUB_TOKEN,
      process.env.HARNESS_TOKEN,
    ]) {
      expect(canary).toBeTruthy();
      expect(dumped).not.toContain(canary as string);
    }
  });

  it('cannot read the host credentials out of /proc/1/environ', async () => {
    const res = await exec(containerId, [
      'node',
      '-e',
      'try{process.stdout.write(require("fs").readFileSync("/proc/1/environ","utf8"))}catch(e){process.stdout.write("")}',
    ]);
    const environ = res.stdout;
    for (const canary of [
      process.env.ANTHROPIC_API_KEY,
      process.env.GITHUB_TOKEN,
      process.env.HARNESS_TOKEN,
    ]) {
      expect(environ).not.toContain(canary as string);
    }
  });

  it('sees only its own workspace on the filesystem', async () => {
    const res = await exec(containerId, [
      'node',
      '-e',
      'const fs=require("fs");const out=["/workspace","/Users","/home/somnathkar",' +
        '"/etc/shadow"].map(p=>p+"="+fs.existsSync(p));process.stdout.write(out.join(","))',
    ]);
    const seen = res.stdout.trim();
    expect(seen).toContain('/workspace=true');
    expect(seen).toContain('/Users=false');
  });

  it('cannot write outside its workspace', async () => {
    const res = await exec(containerId, [
      'node',
      '-e',
      'try{require("fs").writeFileSync("/etc/harness-escape","x");process.stdout.write("WROTE")}' +
        'catch(e){process.stdout.write("DENIED")}',
    ]);
    expect(res.stdout.trim()).toBe('DENIED');
  });
});
