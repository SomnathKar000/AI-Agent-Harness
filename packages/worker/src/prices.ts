import fs from 'node:fs';
import path from 'node:path';
import { parsePricingTable, getAgentModel, type ModelPricing } from '@harness/agent';

/**
 * The repo's price table: `config/prices.json`, resolved from this file.
 *
 * `src/` and `dist/` sit at the same depth under the package, so the same relative path
 * works whether the worker runs from source (tsx) or from the build.
 */
export const DEFAULT_PRICES_PATH = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'config',
  'prices.json'
);

/**
 * Loads the price table the agent loop charges calls against.
 *
 * Everything here fails closed (hard rule 13). `PipelineDeps.pricingTable` was optional and
 * unset before Phase 9, so `runAgent` fell back to `@harness/agent`'s `DEFAULT_PRICING` —
 * all zeros. `accumulatedCostUsd` then never left 0 and `maxCostUsd` could not fire: the
 * budget looked enforced and was not. A worker that cannot price tokens cannot enforce a
 * budget, so a missing file, unreadable JSON, an unpriced model or a zero rate is a startup
 * failure rather than a quiet fallback.
 */
export function loadPricingTable(
  pricesPath: string = DEFAULT_PRICES_PATH,
  model: string = getAgentModel()
): Record<string, ModelPricing> {
  let raw: string;
  try {
    raw = fs.readFileSync(pricesPath, 'utf8');
  } catch (err) {
    throw new Error(
      `could not read the prices file at ${pricesPath}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `prices file ${pricesPath} is not valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  const table = parsePricingTable(parsed);
  const pricing = table[model];
  if (!pricing) {
    throw new Error(
      `prices file ${pricesPath} has no entry for model ${model}; refusing to run an agent with no price`
    );
  }
  if (!(pricing.input > 0) || !(pricing.output > 0)) {
    throw new Error(
      `prices file ${pricesPath} has a zero rate for model ${model}; a free agent has no budget to exceed`
    );
  }

  return table;
}
