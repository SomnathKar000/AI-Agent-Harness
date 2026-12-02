import { describe, it, expect, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import TasksView from '../src/views/TasksView.vue';
import ApprovalsView from '../src/views/ApprovalsView.vue';
import TaskDetailView from '../src/views/TaskDetailView.vue';
import { useTasksStore } from '../src/stores/tasks';
import { useApprovalsStore } from '../src/stores/approvals';
import type { HarnessClient } from '../src/api';

const RouterLinkStub = {
  props: ['to'],
  template: '<a :href="String(to)"><slot /></a>',
};

const global = { stubs: { RouterLink: RouterLinkStub } };

interface Call {
  name: string;
  args: unknown[];
}

function stub(overrides: Record<string, unknown> = {}): { client: HarnessClient; calls: Call[] } {
  const calls: Call[] = [];
  const record =
    (name: string, result: unknown) =>
    (...args: unknown[]) => {
      calls.push({ name, args });
      return Promise.resolve(result);
    };
  const client = {
    listTasks: record('listTasks', { tasks: [] }),
    getTask: record('getTask', { task: {}, steps: [], verifications: [], approvals: [], cost: {} }),
    cancelTask: record('cancelTask', { task: {} }),
    retryTask: record('retryTask', { task: {} }),
    listApprovals: record('listApprovals', { approvals: [] }),
    decideApproval: record('decideApproval', { approval: {} }),
    rawGet: () => Promise.reject(new Error('no stream in this test')),
    logStreamPath: (id: string) => `/tasks/${id}/logs`,
    ...overrides,
  } as unknown as HarnessClient;
  return { client, calls };
}

beforeEach(() => {
  setActivePinia(createPinia());
});

describe('TasksView', () => {
  it('renders a row per task with a link to it', async () => {
    const { client } = stub({
      listTasks: () =>
        Promise.resolve({
          tasks: [
            { id: 't1', status: 'running', title: 'Fix pagination', attempt: 1 },
            { id: 't2', status: 'done', title: 'Fix logout', attempt: 2 },
          ],
        }),
    });
    const store = useTasksStore();
    store.useClient(client);

    const wrapper = mount(TasksView, { global });
    await flushPromises();

    expect(wrapper.text()).toContain('t1');
    expect(wrapper.text()).toContain('Fix pagination');
    expect(wrapper.text()).toContain('running');
    expect(wrapper.findAll('tbody tr').length).toBe(2);
  });

  it('says so when there is nothing, instead of showing an empty table', async () => {
    const { client } = stub();
    const store = useTasksStore();
    store.useClient(client);

    const wrapper = mount(TasksView, { global });
    await flushPromises();

    expect(wrapper.text()).toContain('No tasks');
  });

  it('shows the error when the list cannot be loaded', async () => {
    const { client } = stub({ listTasks: () => Promise.reject(new Error('API unreachable')) });
    const store = useTasksStore();
    store.useClient(client);

    const wrapper = mount(TasksView, { global });
    await flushPromises();

    expect(wrapper.text()).toContain('API unreachable');
  });
});

describe('TaskDetailView', () => {
  async function mountDetail(task: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const { client, calls } = stub({
      getTask: () =>
        Promise.resolve({
          task,
          steps: [{ idx: 1, kind: 'llm_call' }],
          verifications: [{ id: 'v1', check: 'test', passed: true }],
          approvals: [],
          cost: { costUsd: 0.1234 },
          ...extra,
        }),
    });
    const store = useTasksStore();
    store.useClient(client);
    const wrapper = mount(TaskDetailView, { props: { id: 't1' }, global });
    await flushPromises();
    return { wrapper, calls, store };
  }

  it('offers cancel for a running task', async () => {
    const { wrapper } = await mountDetail({ id: 't1', status: 'running' });
    expect(wrapper.text()).toContain('Cancel');
    expect(wrapper.text()).not.toContain('Retry');
  });

  it.each(['done', 'cancelled'])('hides cancel for a %s task', async (status) => {
    const { wrapper } = await mountDetail({ id: 't1', status });
    expect(wrapper.text()).not.toContain('Cancel');
  });

  it('offers retry for a failed task and shows why it failed', async () => {
    const { wrapper } = await mountDetail({
      id: 't1',
      status: 'failed',
      failureReason: 'verification_failed: tests did not pass',
    });

    expect(wrapper.text()).toContain('Retry');
    expect(wrapper.find('[data-testid="failure-reason"]').text()).toContain(
      'verification_failed'
    );
  });

  it('cancels through the client when the button is pressed', async () => {
    const { wrapper, calls } = await mountDetail({ id: 't1', status: 'running' });

    const cancel = wrapper.findAll('button').find((b) => b.text() === 'Cancel');
    expect(cancel).toBeDefined();
    await cancel!.trigger('click');
    await flushPromises();

    expect(calls.map((c) => c.name)).toContain('cancelTask');
  });

  it('shows the pull request link once there is one', async () => {
    const { wrapper } = await mountDetail({
      id: 't1',
      status: 'done',
      prUrl: 'https://github.com/acme/widgets/pull/7',
    });
    const link = wrapper.find('a[href="https://github.com/acme/widgets/pull/7"]');
    expect(link.exists()).toBe(true);
  });

  it('shows the cost and the verification results', async () => {
    const { wrapper } = await mountDetail({ id: 't1', status: 'awaiting_approval' });
    expect(wrapper.find('[data-testid="cost"]').text()).toContain('0.1234');
    expect(wrapper.text()).toContain('pass');
  });

  it('reports a log stream that will not open, without breaking the page', async () => {
    const { wrapper } = await mountDetail({ id: 't1', status: 'running' });
    // rawGet rejects in this stub; the rest of the detail must still be rendered.
    expect(wrapper.text()).toContain('t1');
    expect(wrapper.find('[data-testid="log"]').exists()).toBe(true);
  });
});

describe('ApprovalsView', () => {
  it('renders approve and reject for a pending approval', async () => {
    const { client } = stub({
      listApprovals: () =>
        Promise.resolve({
          approvals: [
            {
              id: 'a1',
              taskId: 't1',
              kind: 'final_diff',
              summary: '2 files, +12/-3',
              status: 'pending',
            },
          ],
        }),
    });
    const store = useApprovalsStore();
    store.useClient(client);

    const wrapper = mount(ApprovalsView, { global });
    await flushPromises();

    expect(wrapper.findAll('[data-testid="approval"]').length).toBe(1);
    expect(wrapper.text()).toContain('2 files, +12/-3');
    const labels = wrapper.findAll('button').map((b) => b.text());
    expect(labels).toContain('Approve');
    expect(labels).toContain('Reject');
  });

  it('sends the id, the decision and the typed note', async () => {
    const { client, calls } = stub({
      listApprovals: () =>
        Promise.resolve({
          approvals: [
            { id: 'a1', taskId: 't1', kind: 'final_diff', summary: 's', status: 'pending' },
          ],
        }),
    });
    const store = useApprovalsStore();
    store.useClient(client);

    const wrapper = mount(ApprovalsView, { global });
    await flushPromises();

    await wrapper.find('input[type="text"]').setValue('ship it');
    await wrapper.findAll('button').find((b) => b.text() === 'Approve')!.trigger('click');
    await flushPromises();

    const decide = calls.find((c) => c.name === 'decideApproval');
    expect(decide?.args).toEqual(['a1', true, 'ship it']);
  });

  it('rejects with the note too', async () => {
    const { client, calls } = stub({
      listApprovals: () =>
        Promise.resolve({
          approvals: [
            { id: 'a1', taskId: 't1', kind: 'final_diff', summary: 's', status: 'pending' },
          ],
        }),
    });
    const store = useApprovalsStore();
    store.useClient(client);

    const wrapper = mount(ApprovalsView, { global });
    await flushPromises();

    await wrapper.find('input[type="text"]').setValue('wrong fix');
    await wrapper.findAll('button').find((b) => b.text() === 'Reject')!.trigger('click');
    await flushPromises();

    const decide = calls.find((c) => c.name === 'decideApproval');
    expect(decide?.args).toEqual(['a1', false, 'wrong fix']);
  });

  it('says the inbox is empty rather than showing nothing at all', async () => {
    const { client } = stub();
    const store = useApprovalsStore();
    store.useClient(client);

    const wrapper = mount(ApprovalsView, { global });
    await flushPromises();

    expect(wrapper.text()).toContain('Nothing waiting');
  });
});
