#!/usr/bin/env -S pnpm exec tsx
import { startWorker } from '../packages/worker/dist/worker.js';

// This is the only process that sees ANTHROPIC_API_KEY and GITHUB_TOKEN (hard rule 4).
const worker = await startWorker();
console.log('worker running: task queue + push queue');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void worker.close().then(() => process.exit(0));
  });
}
