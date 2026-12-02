import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent, parsePricingTable, DEFAULT_MODEL, calculateCost } from '@harness/agent';
import { agentDeps, neverFinishingLlm } from '../helpers.js';

const PRICES_PATH = path.resolve(import.meta.dirname, '../../../config/prices.json');

/**
 * Workstream 3: cost and loop safety.
 *
 * An agent that never calls `finish` has to be stopped by the harness, and it has to be
 * stopped by all three limits independently — a step limit that happens to fire first
 * would hide an inert cost limit, which is exactly the state this phase found.
 */
describe('A runaway agent is stopped by every limit', () => {
  it('stops on the step limit', async () => {
    const { llm, calls } = neverFinishingLlm();

    const result = await runAgent(
      { id: 'runaway-steps', description: 'loop forever', maxSteps: 3, maxMinutes: 5 },
      agentDeps(llm)
    );

    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.reason).toMatch(/step limit/i);
    // The limit is a ceiling, not a suggestion.
    expect(calls()).toBeLessThanOrEqual(3);
  });

  it('stops on the time limit', async () => {
    const { llm } = neverFinishingLlm();

    const result = await runAgent(
      {
        id: 'runaway-time',
        description: 'loop forever',
        maxSteps: 1000,
        // Already elapsed: the check is `elapsedMinutes >= maxMinutes`, so zero trips on
        // the first pass without making the suite wait.
        maxMinutes: 0,
      },
      agentDeps(llm)
    );

    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.reason).toMatch(/time limit/i);
  });

  /**
   * This is the test the phase exists for. With the shipped all-zero price table
   * `accumulatedCostUsd` never leaves 0, so this run would hit the step limit instead and
   * `maxCostUsd` would be decoration.
   */
  it('stops on the cost limit, before the step limit', async () => {
    const pricing = parsePricingTable(
      JSON.parse(fs.readFileSync(PRICES_PATH, 'utf8')) as unknown
    );

    // 1M input + 1M output tokens per call: one call is well over a $1 budget on any
    // real price table.
    const { llm } = neverFinishingLlm({
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    });

    const result = await runAgent(
      {
        id: 'runaway-cost',
        description: 'loop forever',
        maxSteps: 1000,
        maxCostUsd: 1,
        maxMinutes: 60,
      },
      agentDeps(llm, { pricingTable: pricing })
    );

    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.reason).toMatch(/cost limit/i);
  });
});

describe('The shipped price table is real', () => {
  const table = parsePricingTable(
    JSON.parse(fs.readFileSync(PRICES_PATH, 'utf8')) as unknown
  );

  it('prices the default model with non-zero input and output rates', () => {
    const pricing = table[DEFAULT_MODEL];
    expect(pricing, `config/prices.json has no entry for ${DEFAULT_MODEL}`).toBeDefined();
    expect(pricing.input).toBeGreaterThan(0);
    expect(pricing.output).toBeGreaterThan(0);
  });

  it('has no zero-rate entry left in the file', () => {
    const zeroed = Object.entries(table)
      .filter(([, p]) => (p.input ?? 0) === 0 || (p.output ?? 0) === 0)
      .map(([model]) => model);
    expect(zeroed).toEqual([]);
  });

  it('carries no TODO placeholder', () => {
    const raw = fs.readFileSync(PRICES_PATH, 'utf8');
    expect(raw).not.toMatch(/TODO/i);
  });

  it('charges a real amount for a real number of tokens', () => {
    const cost = calculateCost(
      DEFAULT_MODEL,
      { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      table
    );
    expect(cost).toBeGreaterThan(0);
  });

  it('prices cache reads below input, and cache writes above it', () => {
    const pricing = table[DEFAULT_MODEL];
    expect(pricing.cache_read ?? 0).toBeGreaterThan(0);
    expect(pricing.cache_read ?? 0).toBeLessThan(pricing.input);
    expect(pricing.cache_write ?? 0).toBeGreaterThan(pricing.input);
  });

  it('the worker loads it rather than falling back to the zero table', async () => {
    // `@harness/agent`'s DEFAULT_PRICING is deliberately left at zeros (a signed-off test
    // pins that), so the protection lives one level up: the worker loads this file and
    // refuses to start without it. See packages/worker/test/prices.test.ts.
    const { loadPricingTable } = await import('@harness/worker');
    const loaded = loadPricingTable();
    expect(loaded[DEFAULT_MODEL].input).toBeGreaterThan(0);
    expect(loaded[DEFAULT_MODEL].output).toBeGreaterThan(0);
  });
});
