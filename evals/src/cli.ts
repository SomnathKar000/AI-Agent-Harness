#!/usr/bin/env -S pnpm exec tsx
import path from 'node:path';
import { createDb } from '@harness/db';
import { ClaudeClient } from '@harness/agent';
import { loadPricingTable } from '@harness/worker';
import { loadBugs } from './bugs.js';
import { formatTable } from './report.js';
import { runEvals, writeReport } from './runner.js';

const RESULTS_DIR = path.resolve(import.meta.dirname, '..', 'results');

/**
 * `pnpm eval`. Runs every bug in `evals/bugs/` as a real task against the real model.
 *
 * This spends money. The scripted-LLM path lives in the tests; there is no fake mode here
 * on purpose, so a number in `results/` is never a number a fake produced.
 */
async function main(): Promise<number> {
  const bugs = loadBugs();
  if (bugs.length === 0) {
    console.error('no bugs found in evals/bugs');
    return 1;
  }

  // The key stays in this process (hard rule 4). ClaudeClient throws without one.
  const llm = new ClaudeClient();
  const db = createDb();

  console.log(`running ${bugs.length} eval bug(s)...`);
  const report = await runEvals({
    db,
    llm,
    pricingTable: loadPricingTable(),
    bugs,
  });

  const file = writeReport(report, RESULTS_DIR);
  console.log('');
  console.log(formatTable(report.results, report.summary));
  console.log('');
  console.log(`report written to ${file}`);

  // A run where nothing was fixed is a result, not a crash: exit 0 and let the table talk.
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
