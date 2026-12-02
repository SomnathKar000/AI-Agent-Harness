<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useTasksStore, canCancel, canRetry } from '../stores/tasks';
import { client, readSseStream, type SseEvent } from '../api';
import StatusBadge from '../components/StatusBadge.vue';

const props = defineProps<{ id: string }>();
const store = useTasksStore();

const logLines = ref<string[]>([]);
const streaming = ref(false);
const streamError = ref<string | null>(null);
let controller: AbortController | null = null;

const task = computed(() => (store.detail?.task ?? null) as Record<string, unknown> | null);
const steps = computed(() => (store.detail?.steps ?? []) as Record<string, unknown>[]);
const verifications = computed(
  () => (store.detail?.verifications ?? []) as Record<string, unknown>[]
);
const approvals = computed(() => (store.detail?.approvals ?? []) as Record<string, unknown>[]);
const cost = computed(() => (store.detail?.cost ?? null) as Record<string, unknown> | null);
const status = computed(() => String(task.value?.status ?? ''));

/**
 * The live log.
 *
 * `EventSource` cannot carry the bearer header, so the stream is a plain authenticated GET
 * whose body is read as SSE. The API closes it when the task reaches a terminal state or
 * awaiting_approval, so this ends on its own; the abort controller is for leaving the page.
 */
async function startStream(): Promise<void> {
  controller?.abort();
  controller = new AbortController();
  streaming.value = true;
  streamError.value = null;
  logLines.value = [];

  try {
    const response = await client.rawGet(client.logStreamPath(props.id));
    if (!response.body) {
      streamError.value = 'the log stream returned no body';
      return;
    }
    await readSseStream(
      response.body,
      (event: SseEvent) => {
        logLines.value.push(formatEvent(event));
      },
      controller.signal
    );
  } catch (err) {
    streamError.value = err instanceof Error ? err.message : String(err);
  } finally {
    streaming.value = false;
    // The task has usually moved on by the time the stream ends.
    void store.open(props.id);
  }
}

function formatEvent(event: SseEvent): string {
  const data = event.data as Record<string, unknown>;
  if (event.event === 'status') return `[status] ${String(data?.status ?? '')}`;
  if (event.event === 'error') return `[error] ${String(data?.message ?? '')}`;
  if (event.event === 'step') {
    const tool = data?.toolName ? ` ${String(data.toolName)}` : '';
    const decision = data?.decision ? ` (${String(data.decision)})` : '';
    return `[${String(data?.idx ?? '?')}] ${String(data?.kind ?? 'step')}${tool}${decision}`;
  }
  return `[${event.event}] ${JSON.stringify(event.data)}`;
}

onMounted(async () => {
  await store.open(props.id);
  void startStream();
});

onUnmounted(() => {
  controller?.abort();
});
</script>

<template>
  <section>
    <div class="mb-4 flex items-center gap-3">
      <h1 class="font-mono text-sm">{{ props.id }}</h1>
      <StatusBadge v-if="status" :status="status" />
      <button
        v-if="canCancel(status)"
        type="button"
        class="rounded border border-slate-300 px-2 py-1 text-sm"
        @click="store.cancel(props.id)"
      >
        Cancel
      </button>
      <button
        v-if="canRetry(status)"
        type="button"
        class="rounded border border-slate-300 px-2 py-1 text-sm"
        @click="store.retry(props.id)"
      >
        Retry
      </button>
      <button
        type="button"
        class="rounded border border-slate-300 px-2 py-1 text-sm"
        :disabled="streaming"
        @click="startStream"
      >
        {{ streaming ? 'streaming…' : 'Reconnect log' }}
      </button>
    </div>

    <p v-if="store.error" class="mb-3 rounded bg-red-50 px-3 py-2 text-sm text-red-800">
      {{ store.error }}
    </p>

    <p
      v-if="task?.failureReason"
      class="mb-3 rounded bg-red-50 px-3 py-2 text-sm text-red-800"
      data-testid="failure-reason"
    >
      {{ task.failureReason }}
    </p>

    <p v-if="task?.prUrl" class="mb-3 text-sm">
      Pull request:
      <a class="text-sky-700 underline" :href="String(task.prUrl)" target="_blank" rel="noreferrer">
        {{ task.prUrl }}
      </a>
    </p>

    <div class="grid gap-6 md:grid-cols-2">
      <div>
        <h2 class="mb-2 text-sm font-semibold uppercase text-slate-500">Live log</h2>
        <pre
          class="h-72 overflow-auto rounded bg-slate-900 p-3 text-xs text-slate-100"
          data-testid="log"
        >{{ logLines.join('\n') || 'waiting for events…' }}</pre>
        <p v-if="streamError" class="mt-1 text-xs text-red-700">{{ streamError }}</p>
      </div>

      <div>
        <h2 class="mb-2 text-sm font-semibold uppercase text-slate-500">Verification</h2>
        <table v-if="verifications.length" class="w-full text-left text-sm">
          <thead class="text-xs uppercase text-slate-500">
            <tr><th class="py-1">Check</th><th>Result</th></tr>
          </thead>
          <tbody>
            <tr v-for="v in verifications" :key="String(v.id)" class="border-t border-slate-200">
              <td class="py-1">{{ v.check }}</td>
              <td>{{ v.passed ? 'pass' : 'fail' }}</td>
            </tr>
          </tbody>
        </table>
        <p v-else class="text-sm text-slate-500">No checks recorded.</p>

        <h2 class="mb-2 mt-4 text-sm font-semibold uppercase text-slate-500">Cost</h2>
        <p class="text-sm" data-testid="cost">
          {{ cost ? `$${Number(cost.costUsd ?? 0).toFixed(4)}` : 'not recorded' }}
          <span class="text-slate-500">({{ steps.length }} steps)</span>
        </p>

        <h2 class="mb-2 mt-4 text-sm font-semibold uppercase text-slate-500">Approvals</h2>
        <ul v-if="approvals.length" class="text-sm">
          <li v-for="a in approvals" :key="String(a.id)" class="border-t border-slate-200 py-1">
            <span class="font-mono text-xs">{{ a.kind }}</span> — {{ a.status }}
          </li>
        </ul>
        <p v-else class="text-sm text-slate-500">None.</p>
      </div>
    </div>
  </section>
</template>
