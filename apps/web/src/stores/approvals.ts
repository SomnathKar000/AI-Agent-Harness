import { defineStore } from 'pinia';
import { ref } from 'vue';
import { client as defaultClient, type HarnessClient } from '../api';

export interface ApprovalRow {
  id: string;
  taskId: string;
  kind: string;
  summary: string;
  status: string;
  note?: string | null;
  createdAt?: string;
}

/**
 * The approvals inbox.
 *
 * A decision is never applied optimistically: approving a final_diff moves the task to
 * `pushing` and enqueues a push, and showing that as done before the server agreed would be
 * showing a push that may not have happened. The row is refetched instead.
 */
export const useApprovalsStore = defineStore('approvals', () => {
  const approvals = ref<ApprovalRow[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const deciding = ref<string | null>(null);

  let api: HarnessClient = defaultClient;
  function useClient(next: HarnessClient): void {
    api = next;
  }

  async function refresh(status = 'pending'): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const result = await api.listApprovals(status ? { status } : {});
      approvals.value = result.approvals as unknown as ApprovalRow[];
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      loading.value = false;
    }
  }

  async function decide(id: string, approved: boolean, note?: string): Promise<void> {
    deciding.value = id;
    error.value = null;
    try {
      await api.decideApproval(id, approved, note);
      await refresh();
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      deciding.value = null;
    }
  }

  return { approvals, loading, error, deciding, useClient, refresh, decide };
});
