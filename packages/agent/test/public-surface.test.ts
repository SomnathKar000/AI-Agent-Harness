import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as publicApi from '../src/index.js';

const SRC_DIR = path.resolve(import.meta.dirname, '../src');

/**
 * `src/test-utils.ts` holds gates that exist to make tests easy: `AllowAllGate` permits
 * every tool call, `AskAllGate` and `DenyAllGate` the opposite. They are safe in a test and
 * catastrophic in production — an `AllowAllGate` reachable from the package's public entry
 * is one import away from an agent running with no policy at all.
 *
 * Phase 4 removed `AllowAllGate` from the demo script for exactly that reason, and the
 * follow-up list has carried "confirm AllowAllGate is not re-exported from @harness/agent's
 * index" ever since. It is not, today. This is what keeps that true: `index.ts` is one
 * `export *` away from undoing it, and nothing else would notice.
 */
describe('The agent package keeps its test doubles out of the public surface', () => {
  it('does not re-export test-utils from the package entry point', () => {
    const index = fs.readFileSync(path.join(SRC_DIR, 'index.ts'), 'utf8');
    expect(index).not.toMatch(/from\s+['"`]\.\/test-utils\.js['"`]/);
  });

  it.each([
    'AllowAllGate',
    'DenyAllGate',
    'AskAllGate',
    'CustomPolicyGate',
    'FakeLLMClient',
    'InMemoryToolExecutor',
    'InMemoryStepLogger',
  ])('does not expose %s to importers of @harness/agent', (name) => {
    expect(Object.keys(publicApi)).not.toContain(name);
  });

  it('still exports the things production code actually needs', () => {
    // Guards against the lazy fix: emptying index.ts would pass every assertion above.
    for (const name of ['runAgent', 'ClaudeClient', 'SandboxToolExecutor', 'calculateCost']) {
      expect(Object.keys(publicApi)).toContain(name);
    }
  });

  it('keeps the test doubles in exactly one file, so there is one place to check', () => {
    const files = fs
      .readdirSync(SRC_DIR, { withFileTypes: true, recursive: true })
      .filter((e) => e.isFile() && e.name.endsWith('.ts'))
      .map((e) => path.join(e.parentPath ?? SRC_DIR, e.name));

    const definingFiles = files
      .filter((file) => /export\s+class\s+AllowAllGate\b/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_DIR, file));

    expect(definingFiles).toEqual(['test-utils.ts']);
  });
});
