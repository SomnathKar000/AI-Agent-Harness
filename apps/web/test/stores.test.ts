import { describe, it, expect, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useTasksStore, canCancel, canRetry, isTerminal } from '../src/stores/tasks';
import { useApprovalsStore } from '../src/stores/approvals';
import { useReposStore, cleanRepoPayload } from '../src/stores/repos';
import type { HarnessClient } from '../src/api';

interface Call {
  name: string;
  args: unknown[];
}

function stubClient(overrides: Record<string, unknown> = {}): {
  client: HarnessClient;
  calls: Call[];
} {
  const calls: Call[] = [];
  const record =
    (name: string, result: unknown) =>
    (...args: unknown[]) => {
      calls.push({ name, args });
      return Promise.resolve(result);
    };
  const client = {
    listTasks: record('listTasks', { tasks: [{ id: 't1', status: 'running' }] }),
    getTask: record('getTask', { task: { id: 't1', status: 'running' }, steps: [] }),
    cancelTask: record('cancelTask', { task: { id: 't1', status: 'cancelled' } }),
    retryTask: record('retryTask', { task: { id: 't1', status: 'queued' } }),
    listRepos: record('listRepos', { repos: [{ id: 'r1', name: 'demo' }] }),
    createRepo: record('createRepo', { repo: { id: 'r1' } }),
    listApprovals: record('listApprovals', {
      approvals: [{ id: 'a1', taskId: 't1', kind: 'final_diff', status: 'pending' }],
    }),
    decideApproval: record('decideApproval', { approval: { id: 'a1', status: 'approved' } }),
    ...overrides,
  } as unknown as HarnessClient;
  return { client, calls };
}

beforeEach(() => {
  setActivePinia(createPinia());
});

describe('task status helpers', () => {
  it.each([
    ['done', true],
    ['cancelled', true],
    ['running', false],
    ['failed', false],
  ])('isTerminal(%s) is %s', (status, expected) => {
    expect(isTerminal(status)).toBe(expected);
  });

  it.each(['queued', 'running', 'paused', 'verifying', 'awaiting_approval', 'pushing'])(
    'offers cancel for %s',
    (status) => {
      expect(canCancel(status)).toBe(true);
    }
  );

  it.each(['done', 'cancelled', 'failed'])('does not offer cancel for %s', (status) => {
    expect(canCancel(status)).toBe(false);
  });

  it('offers retry only for a failed task, matching what the API allows', () => {
    expect(canRetry('failed')).toBe(true);
    for (const status of ['done', 'running', 'cancelled', 'queued']) {
      expect(canRetry(status)).toBe(false);
    }
  });
});

describe('tasks store', () => {
  it('loads the list', async () => {
    const { client, calls } = stubClient();
    const store = useTasksStore();
    store.useClient(client);

    await store.refresh();

    expect(store.tasks.map((t) => t.id)).toEqual(['t1']);
    expect(store.loading).toBe(false);
    expect(calls[0].name).toBe('listTasks');
  });

  it('passes the status filter through, and omits it when blank', async () => {
    const { client, calls } = stubClient();
    const store = useTasksStore();
    store.useClient(client);

    store.setStatusFilter('running');
    await store.refresh();
    expect(calls[0].args[0]).toEqual({ status: 'running' });

    store.setStatusFilter('');
    await store.refresh();
    expect(calls[1].args[0]).toEqual({});
  });

  it('keeps the last good list when a refresh fails, and surfaces the error', async () => {
    const { client } = stubClient();
    const store = useTasksStore();
    store.useClient(client);
    await store.refresh();

    const failing = stubClient({
      listTasks: () => Promise.reject(new Error('API unreachable')),
    });
    store.useClient(failing.client);
    await store.refresh();

    // Blanking the table on a transient failure is worse than showing stale rows.
    expect(store.tasks.map((t) => t.id)).toEqual(['t1']);
    expect(store.error).toContain('API unreachable');
    expect(store.loading).toBe(false);
  });

  it('re-reads the task after cancelling, rather than assuming the new status', async () => {
    const { client, calls } = stubClient();
    const store = useTasksStore();
    store.useClient(client);

    await store.cancel('t1');

    expect(calls.map((c) => c.name)).toEqual(['cancelTask', 'getTask']);
  });

  it('re-reads the task after retrying', async () => {
    const { client, calls } = stubClient();
    const store = useTasksStore();
    store.useClient(client);

    await store.retry('t1');

    expect(calls.map((c) => c.name)).toEqual(['retryTask', 'getTask']);
  });

  it('clears the detail when opening a task fails', async () => {
    const { client } = stubClient({
      getTask: () => Promise.reject(new Error('not_found')),
    });
    const store = useTasksStore();
    store.useClient(client);

    await store.open('missing');

    expect(store.detail).toBeNull();
    expect(store.error).toContain('not_found');
  });
});

describe('approvals store', () => {
  it('lists pending approvals by default', async () => {
    const { client, calls } = stubClient();
    const store = useApprovalsStore();
    store.useClient(client);

    await store.refresh();

    expect(store.approvals.map((a) => a.id)).toEqual(['a1']);
    expect(calls[0].args[0]).toEqual({ status: 'pending' });
  });

  it('refetches after a decision instead of applying it optimistically', async () => {
    // Approving a final_diff moves the task to pushing and enqueues a push. Showing that
    // as done before the server agreed would be showing a push that may not have happened.
    const { client, calls } = stubClient();
    const store = useApprovalsStore();
    store.useClient(client);

    await store.decide('a1', true, 'looks right');

    expect(calls.map((c) => c.name)).toEqual(['decideApproval', 'listApprovals']);
    expect(calls[0].args).toEqual(['a1', true, 'looks right']);
    expect(store.deciding).toBeNull();
  });

  it('surfaces a rejected decision and stops showing it as in flight', async () => {
    const { client } = stubClient({
      decideApproval: () => Promise.reject(new Error('409 conflict')),
    });
    const store = useApprovalsStore();
    store.useClient(client);

    await store.decide('a1', true);

    expect(store.error).toContain('409');
    expect(store.deciding).toBeNull();
  });
});

describe('repos store', () => {
  it('drops blank optional fields, because the API schema is strict', () => {
    const payload = cleanRepoPayload({
      name: ' demo ',
      localPath: ' /tmp/demo ',
      defaultBranch: 'main',
      testCommand: '',
      lintCommand: '   ',
      githubOwner: 'acme',
      githubRepo: '',
    });

    expect(payload).toEqual({
      name: 'demo',
      localPath: '/tmp/demo',
      defaultBranch: 'main',
      githubOwner: 'acme',
    });
    expect(Object.keys(payload)).not.toContain('testCommand');
    expect(Object.keys(payload)).not.toContain('githubRepo');
  });

  it('creates a repo and reloads the list', async () => {
    const { client, calls } = stubClient();
    const store = useReposStore();
    store.useClient(client);

    const ok = await store.create({ name: 'demo', localPath: '/tmp/demo' });

    expect(ok).toBe(true);
    expect(calls.map((c) => c.name)).toEqual(['createRepo', 'listRepos']);
  });

  it('reports a failed create rather than pretending it worked', async () => {
    const { client } = stubClient({
      createRepo: () => Promise.reject(new Error('400 invalid body')),
    });
    const store = useReposStore();
    store.useClient(client);

    const ok = await store.create({ name: '', localPath: '' });

    expect(ok).toBe(false);
    expect(store.error).toContain('400');
  });
});
