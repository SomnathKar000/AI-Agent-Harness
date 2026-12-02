#!/usr/bin/env -S pnpm exec tsx
import { startApi } from '../packages/api/dist/start.js';

const server = await startApi();
console.log('api listening on 127.0.0.1:3017 (HARNESS_PORT overrides the port)');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void server.close().then(() => process.exit(0));
  });
}
