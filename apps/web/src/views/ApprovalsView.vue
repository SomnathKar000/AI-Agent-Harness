<script setup lang="ts">
import { onMounted, reactive } from 'vue';
import { RouterLink } from 'vue-router';
import { useApprovalsStore } from '../stores/approvals';

const store = useApprovalsStore();
const notes = reactive<Record<string, string>>({});

onMounted(() => {
  void store.refresh();
});

function decide(id: string, approved: boolean): void {
  void store.decide(id, approved, notes[id]);
  notes[id] = '';
}
</script>

<template>
  <section>
    <div class="mb-4 flex items-center gap-3">
      <h1 class="text-lg font-semibold">Approvals</h1>
      <button
        type="button"
        class="rounded border border-slate-300 px-2 py-1 text-sm"
        @click="store.refresh()"
      >
        Refresh
      </button>
      <span v-if="store.loading" class="text-sm text-slate-500">loading…</span>
    </div>

    <p v-if="store.error" class="mb-3 rounded bg-red-50 px-3 py-2 text-sm text-red-800">
      {{ store.error }}
    </p>

    <p v-if="!store.loading && store.approvals.length === 0" class="text-sm text-slate-500">
      Nothing waiting.
    </p>

    <ul class="space-y-3">
      <li
        v-for="approval in store.approvals"
        :key="approval.id"
        class="rounded border border-slate-200 bg-white p-3"
        data-testid="approval"
      >
        <div class="mb-1 flex items-center gap-2 text-sm">
          <span class="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium">
            {{ approval.kind }}
          </span>
          <RouterLink :to="`/tasks/${approval.taskId}`" class="font-mono text-xs hover:underline">
            {{ approval.taskId }}
          </RouterLink>
        </div>
        <p class="mb-2 text-sm">{{ approval.summary }}</p>
        <div class="flex gap-2">
          <input
            v-model="notes[approval.id]"
            type="text"
            placeholder="note (optional)"
            class="flex-1 rounded border border-slate-300 px-2 py-1 text-sm"
            :aria-label="`Note for ${approval.id}`"
          />
          <button
            type="button"
            class="rounded bg-emerald-600 px-3 py-1 text-sm text-white disabled:opacity-40"
            :disabled="store.deciding === approval.id"
            @click="decide(approval.id, true)"
          >
            Approve
          </button>
          <button
            type="button"
            class="rounded bg-red-600 px-3 py-1 text-sm text-white disabled:opacity-40"
            :disabled="store.deciding === approval.id"
            @click="decide(approval.id, false)"
          >
            Reject
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>
