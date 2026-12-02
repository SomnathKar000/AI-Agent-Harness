import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_MODEL } from '@harness/agent';
import { loadPricingTable, DEFAULT_PRICES_PATH } from '../src/prices.js';

/**
 * Phase 9, workstream 3.
 *
 * `PipelineDeps.pricingTable` existed and was handed to `runAgent`, but `startWorker` never
 * set it, so every production run fell back to `DEFAULT_PRICING` — all zeros. The agent's
 * `accumulatedCostUsd` therefore never left 0 and the `maxCostUsd` limit could not fire.
 *
 * A worker that cannot price tokens cannot enforce a budget, so a missing or zeroed price
 * file is a startup failure here, not a silent fallback (hard rule 13).
 */
describe('loadPricingTable', () => {
  const write = (contents: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-prices-'));
    const file = path.join(dir, 'prices.json');
    fs.writeFileSync(file, contents);
    return file;
  };

  it('loads the repo price file by default and prices the agent model', () => {
    const table = loadPricingTable();
    const pricing = table[DEFAULT_MODEL];
    expect(pricing).toBeDefined();
    expect(pricing.input).toBeGreaterThan(0);
    expect(pricing.output).toBeGreaterThan(0);
  });

  it('points at the repo config file', () => {
    expect(DEFAULT_PRICES_PATH.endsWith(path.join('config', 'prices.json'))).toBe(true);
    expect(fs.existsSync(DEFAULT_PRICES_PATH)).toBe(true);
  });

  it('throws when the file is missing rather than running an agent for free', () => {
    expect(() => loadPricingTable('/nonexistent/prices.json')).toThrow(/prices/i);
  });

  it('throws on malformed JSON', () => {
    const file = write('{ not json');
    expect(() => loadPricingTable(file)).toThrow();
  });

  it('throws when the configured model has no entry', () => {
    const file = write(JSON.stringify({ 'some-other-model': { input: 1, output: 2 } }));
    expect(() => loadPricingTable(file)).toThrow(new RegExp(DEFAULT_MODEL));
  });

  it.each([
    ['a zero input rate', { input: 0, output: 10 }],
    ['a zero output rate', { input: 2, output: 0 }],
    ['both zero', { input: 0, output: 0 }],
  ])('throws on %s — a free agent has no budget to exceed', (_label, rates) => {
    const file = write(JSON.stringify({ [DEFAULT_MODEL]: rates }));
    expect(() => loadPricingTable(file)).toThrow(/zero|rate/i);
  });

  it('accepts an explicit model override', () => {
    const file = write(JSON.stringify({ 'my-model': { input: 1, output: 2 } }));
    const table = loadPricingTable(file, 'my-model');
    expect(table['my-model'].input).toBe(1);
  });
});
