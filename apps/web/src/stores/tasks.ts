import { defineStore } from 'pinia';
import { ref } from 'vue';
import { client as defaultClient, type HarnessClient } from '../api';

export interface TaskRow {
  id: string;
  status: string;
  repoId?: string;
  title?: string;
  description?: string;
  attempt?: number;
  failureReason?: string | null;
  prUrl?: string | null;
  createdAt?: string;
}

/** Statuses a task can no longer leave, so the UI stops offering to cancel. */
export const TERMINAL = ['done', 'cancelled'] as const;

export function isTerminal(status: string): boolean {
  return (TERMINAL as readonly string[]).includes(status);
}

export function canCancel(status: string): boolean {
  return !isTerminal(status) && status !== 'failed';
}

export function canRetry(status: string): boolean {
  return status === 'failed';
}

/**
 * The task list and the currently open task.
 *
 * Errors are kept rather than thrown onward: a dashboard that blanks out on a failed poll
 * is worse than one that shows the last good data with the failure next to it.
 */
export const useTasksStore = defineStore('tasks', () => {
  const tasks = ref<TaskRow[]>([]);
  const detail = ref<Record<string, unknown> | null>(null);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const statusFilter = ref<string>('');

  let api: HarnessClient = defaultClient;
  /** Tests inject a stub; nothing in the app calls this. */
  function useClient(next: HarnessClient): void {
    api = next;
  }

  async function refresh(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const query = statusFilter.value ? { status: statusFilter.value } : {};
      const result = await api.listTasks(query);
      tasks.value = result.tasks as unknown as TaskRow[];
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      loading.value = false;
    }
  }

  async function open(id: string): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      detail.value = await api.getTask(id);
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
      detail.value = null;
    } finally {
      loading.value = false;
    }
  }

  async function cancel(id: string): Promise<void> {
    try {
      await api.cancelTask(id);
      await open(id);
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
    }
  }

  async function retry(id: string): Promise<void> {
    try {
      await api.retryTask(id);
      await open(id);
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
    }
  }

  function setStatusFilter(status: string): void {
    statusFilter.value = status;
  }

  return {
    tasks,
    detail,
    loading,
    error,
    statusFilter,
    useClient,
    refresh,
    open,
    cancel,
    retry,
    setStatusFilter,
  };
});
