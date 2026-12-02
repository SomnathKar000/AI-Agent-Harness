<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ status: string }>();

const classes = computed(() => {
  switch (props.status) {
    case 'done':
      return 'bg-emerald-100 text-emerald-800';
    case 'failed':
      return 'bg-red-100 text-red-800';
    case 'cancelled':
      return 'bg-slate-200 text-slate-700';
    case 'awaiting_approval':
    case 'paused':
    case 'needs_info':
      return 'bg-amber-100 text-amber-800';
    default:
      return 'bg-sky-100 text-sky-800';
  }
});
</script>

<template>
  <span class="rounded px-2 py-0.5 text-xs font-medium" :class="classes">{{ status }}</span>
</template>
