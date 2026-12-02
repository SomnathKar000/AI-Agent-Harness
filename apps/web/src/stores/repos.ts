import { defineStore } from 'pinia';
import { ref } from 'vue';
import { client as defaultClient, type HarnessClient } from '../api';

export interface RepoRow {
  id: string;
  name: string;
  localPath: string;
  defaultBranch?: string;
  githubOwner?: string | null;
  githubRepo?: string | null;
  testCommand?: string | null;
}

export interface NewRepo {
  name: string;
  localPath: string;
  defaultBranch?: string;
  testCommand?: string;
  lintCommand?: string;
  typecheckCommand?: string;
  installCommand?: string;
  githubOwner?: string;
  githubRepo?: string;
}

/** Drops blank optional fields: the API schema is strict and rejects empty strings. */
export function cleanRepoPayload(input: NewRepo): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: input.name.trim(),
    localPath: input.localPath.trim(),
  };
  const optional: (keyof NewRepo)[] = [
    'defaultBranch',
    'testCommand',
    'lintCommand',
    'typecheckCommand',
    'installCommand',
    'githubOwner',
    'githubRepo',
  ];
  for (const key of optional) {
    const value = (input[key] ?? '').toString().trim();
    if (value.length > 0) out[key] = value;
  }
  return out;
}

export const useReposStore = defineStore('repos', () => {
  const repos = ref<RepoRow[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  let api: HarnessClient = defaultClient;
  function useClient(next: HarnessClient): void {
    api = next;
  }

  async function refresh(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const result = await api.listRepos();
      repos.value = result.repos as unknown as RepoRow[];
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      loading.value = false;
    }
  }

  async function create(input: NewRepo): Promise<boolean> {
    error.value = null;
    try {
      await api.createRepo(cleanRepoPayload(input));
      await refresh();
      return true;
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  return { repos, loading, error, useClient, refresh, create };
}); 
