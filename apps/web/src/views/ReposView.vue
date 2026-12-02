<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useReposStore, type NewRepo } from '../stores/repos';

const store = useReposStore();
const showForm = ref(false);
const form = reactive<NewRepo>({
  name: '',
  localPath: '',
  defaultBranch: 'main',
  testCommand: '',
  lintCommand: '',
  typecheckCommand: '',
  installCommand: '',
  githubOwner: '',
  githubRepo: '',
});

onMounted(() => {
  void store.refresh();
});

async function submit(): Promise<void> {
  const ok = await store.create({ ...form });
  if (ok) {
    showForm.value = false;
    form.name = '';
    form.localPath = '';
  }
}
</script>

<template>
  <section>
    <div class="mb-4 flex items-center gap-3">
      <h1 class="text-lg font-semibold">Repositories</h1>
      <button
        type="button"
        class="rounded border border-slate-300 px-2 py-1 text-sm"
        @click="showForm = !showForm"
      >
        {{ showForm ? 'Close' : 'Add repo' }}
      </button>
    </div>

    <p v-if="store.error" class="mb-3 rounded bg-red-50 px-3 py-2 text-sm text-red-800">
      {{ store.error }}
    </p>

    <form
      v-if="showForm"
      class="mb-4 grid max-w-xl gap-2 rounded border border-slate-200 bg-white p-3"
      @submit.prevent="submit"
    >
      <label class="text-sm">Name
        <input v-model="form.name" required class="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm" />
      </label>
      <label class="text-sm">Absolute path to the local clone
        <input v-model="form.localPath" required class="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm" />
      </label>
      <label class="text-sm">Default branch
        <input v-model="form.defaultBranch" class="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm" />
      </label>
      <label class="text-sm">Test command
        <input v-model="form.testCommand" class="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm" />
      </label>
      <label class="text-sm">Install command
        <input v-model="form.installCommand" class="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm" />
      </label>
      <div class="grid grid-cols-2 gap-2">
        <label class="text-sm">GitHub owner
          <input v-model="form.githubOwner" class="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm" />
        </label>
        <label class="text-sm">GitHub repo
          <input v-model="form.githubRepo" class="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm" />
        </label>
      </div>
      <p class="text-xs text-slate-500">
        Both GitHub fields are needed for the push step; leave them blank for a local-only repo.
      </p>
      <button type="submit" class="justify-self-start rounded bg-slate-900 px-3 py-1 text-sm text-white">
        Create
      </button>
    </form>

    <p v-if="!store.loading && store.repos.length === 0" class="text-sm text-slate-500">
      No repositories registered.
    </p>

    <table v-else class="w-full text-left text-sm">
      <thead class="text-xs uppercase text-slate-500">
        <tr><th class="py-2">Name</th><th>Path</th><th>Branch</th><th>GitHub</th></tr>
      </thead>
      <tbody>
        <tr v-for="repo in store.repos" :key="repo.id" class="border-t border-slate-200">
          <td class="py-2">{{ repo.name }}</td>
          <td class="font-mono text-xs">{{ repo.localPath }}</td>
          <td>{{ repo.defaultBranch }}</td>
          <td>
            {{ repo.githubOwner && repo.githubRepo ? `${repo.githubOwner}/${repo.githubRepo}` : '—' }}
          </td>
        </tr>
      </tbody>
    </table>
  </section>
</template>
