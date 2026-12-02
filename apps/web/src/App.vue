<script setup lang="ts">
import { ref } from 'vue';
import { RouterLink, RouterView } from 'vue-router';
import { client, tokenStore } from './api';

/**
 * The token gate.
 *
 * The API is a local-only service behind a shared bearer token, so the dashboard asks for
 * that token once and keeps it in sessionStorage, where it dies with the tab. There is no
 * login, no user and no session on the server: this is an operator tool on 127.0.0.1, and
 * the README says so rather than implying it is deployable.
 */
const hasToken = ref(client.hasToken());
const entered = ref('');

function saveToken(): void {
  const value = entered.value.trim();
  if (value.length === 0) return;
  tokenStore.set(value);
  entered.value = '';
  hasToken.value = client.hasToken();
}

function forgetToken(): void {
  tokenStore.clear();
  hasToken.value = false;
}
</script>

<template>
  <div class="min-h-screen bg-slate-50 text-slate-900">
    <header class="border-b border-slate-200 bg-white">
      <div class="mx-auto flex max-w-6xl items-center gap-6 px-4 py-3">
        <span class="font-semibold">AI Agent Harness</span>
        <nav class="flex gap-4 text-sm" v-if="hasToken">
          <RouterLink to="/tasks" class="hover:underline">Tasks</RouterLink>
          <RouterLink to="/approvals" class="hover:underline">Approvals</RouterLink>
          <RouterLink to="/repos" class="hover:underline">Repos</RouterLink>
        </nav>
        <button
          v-if="hasToken"
          type="button"
          class="ml-auto text-sm text-slate-500 hover:underline"
          @click="forgetToken"
        >
          Forget token
        </button>
      </div>
    </header>

    <main class="mx-auto max-w-6xl px-4 py-6">
      <section v-if="!hasToken" class="max-w-md rounded border border-slate-200 bg-white p-4">
        <h1 class="mb-2 text-lg font-semibold">API token</h1>
        <p class="mb-3 text-sm text-slate-600">
          Enter the same <code>HARNESS_TOKEN</code> the API was started with. It is kept for
          this tab only.
        </p>
        <form class="flex gap-2" @submit.prevent="saveToken">
          <input
            v-model="entered"
            type="password"
            autocomplete="off"
            placeholder="HARNESS_TOKEN"
            class="flex-1 rounded border border-slate-300 px-2 py-1 text-sm"
          />
          <button
            type="submit"
            class="rounded bg-slate-900 px-3 py-1 text-sm text-white disabled:opacity-40"
            :disabled="entered.trim().length === 0"
          >
            Save
          </button>
        </form>
      </section>

      <RouterView v-else />
    </main>
  </div>
</template>
