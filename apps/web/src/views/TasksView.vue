<script setup lang="ts">
import { onMounted } from 'vue';
import { RouterLink } from 'vue-router';
import { useTasksStore } from '../stores/tasks';
import StatusBadge from '../components/StatusBadge.vue';

const store = useTasksStore();

const STATUSES = [
  '',
  'queued',
  'running',
  'paused',
  'verifying',
  'awaiting_approval',
  'pushing',
  'done',
  'failed',
  'cancelled',
];

onMounted(() => {
  void store.refresh();
});

function onFilter(event: Event): void {
  store.setStatusFilter((event.target as HTMLSelectElement).value);
  void store.refresh();
}
</script>

<template>
  <section>
    <div class="mb-4 flex items-center gap-3">
      <h1 class="text-lg font-semibold">Tasks</h1>
      <select
        class="rounded border border-slate-300 px-2 py-1 text-sm"
        :value="store.statusFilter"
        aria-label="Filter by status"
        @change="onFilter"
      >
        <option v-for="status in STATUSES" :key="status" :value="status">
          {{ status === '' ? 'all statuses' : status }}
        </option>
      </select>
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

    <p v-if="!store.loading && store.tasks.length === 0" class="text-sm text-slate-500">
      No tasks.
    </p>

    <table v-else class="w-full text-left text-sm">
      <thead class="text-xs uppercase text-slate-500">
        <tr>
          <th class="py-2">Task</th>
          <th>Status</th>
          <th>Attempt</th>
          <th>Title</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="task in store.tasks" :key="task.id" class="border-t border-slate-200">
          <td class="py-2">
            <RouterLink :to="`/tasks/${task.id}`" class="font-mono text-xs hover:underline">
              {{ task.id }}
            </RouterLink>
          </td>
          <td><StatusBadge :status="task.status" /></td>
          <td>{{ task.attempt ?? 1 }}</td>
          <td class="max-w-md truncate">{{ task.title ?? task.description }}</td>
        </tr>
      </tbody>
    </table>
  </section>
</template>
