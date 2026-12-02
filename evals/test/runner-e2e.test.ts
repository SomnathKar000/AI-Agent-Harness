import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Database } from '@harness/db';
import { loadPricingTable } from '@harness/worker';
import type {
  CompleteOptions,
  CompletionResponse,
  LLMClient,
  ToolUseBlock,
} from '@harness/agent';
import { loadBugs } from '../src/bugs.js';
import { runEvals, writeReport } from '../src/runner.js';
import { formatTable } from '../src/report.js';
import { setupTestDb } from './helpers.js';

const REPORTS_DIR = path.resolve(import.meta.dirname, '../../reports');

/** A correct `paginate`, whichever of the three bugs the repo was built with. */
const CORRECT_PAGINATE = `export interface PaginationResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export function paginate<T>(items: T[], page: number, pageSize: number): PaginationResult<T> {
  if (page < 1) {
    throw new Error('Page must be greater than or equal to 1');
  }
  if (pageSize < 1) {
    throw new Error('PageSize must be greater than or equal to 1');
  }

  const startIndex = (page - 1) * pageSize;
  const endIndex = startIndex + pageSize;
  const paginatedItems = items.slice(startIndex, endIndex);

  return {
    items: paginatedItems,
    total: items.length,
    page,
    pageSize,
    totalPages: Math.ceil(items.length / pageSize),
  };
}
`;

/**
 * Stands in for the model. A real `pnpm eval` run uses ClaudeClient; this one is scripted
 * so the harness itself can be measured without spending money or depending on a key.
 */
function scriptedFixer(): LLMClient {
  const turns = new Map<string, number>();
  return {
    async complete(options: CompleteOptions): Promise<CompletionResponse> {
      // Each task gets its own conversation, so key the script off the first user message.
      const first = options.messages[0];
      const key = typeof first?.content === 'string' ? first.content : 'default';
      const turn = (turns.get(key) ?? 0) + 1;
      turns.set(key, turn);

      const block = (name: string, input: Record<string, unknown>): ToolUseBlock => ({
        type: 'tool_use',
        id: `eval-${turn}`,
        name,
        input,
      });
      const usage = { inputTokens: 1200, outputTokens: 300 };

      if (turn === 1) {
        return {
          content: [block('read_file', { path: 'src/paginate.ts' })],
          stopReason: 'tool_use',
          usage,
        };
      }
      if (turn === 2) {
        return {
          content: [
            block('write_file', { path: 'src/paginate.ts', content: CORRECT_PAGINATE }),
          ],
          stopReason: 'tool_use',
          usage,
        };
      }
      if (turn === 3) {
        return {
          content: [block('run_command', { argv: ['pnpm', 'test'] })],
          stopReason: 'tool_use',
          usage,
        };
      }
      return {
        content: [
          block('finish', {
            summary: 'Corrected the pagination arithmetic.',
            root_cause: 'The slice bounds and the page count were computed wrongly.',
          }),
        ],
        stopReason: 'tool_use',
        usage,
      };
    },
  };
}

describe('The eval runner measures a real run', { timeout: 1800000 }, () => {
  let db: Database;

  beforeAll(async () => {
    db = await setupTestDb('harness_test_eval_runner');
  });

  it('runs every shipped bug and reports a fix rate', async () => {
    const bugs = loadBugs();
    expect(bugs.length).toBeGreaterThanOrEqual(3);

    const report = await runEvals({
      db,
      llm: scriptedFixer(),
      pricingTable: loadPricingTable(),
      bugs,
    });

    expect(report.results.length).toBe(bugs.length);
    for (const result of report.results) {
      expect(result.steps).toBeGreaterThan(0);
      // The price table is real, so a run that did work costs something. A zero here
      // would mean the cost accounting is back to being decoration.
      expect(result.costUsd).toBeGreaterThan(0);
    }

    // Every bug is fixable by the script, so the harness should score them all.
    expect(report.summary.fixRate).toBe(1);
    expect(report.summary.total).toBe(bugs.length);

    const table = formatTable(report.results, report.summary);
    expect(table).toMatch(/fix rate: \d+\/\d+ \(100%\)/);

    // The sample table the phase asks for, captured from this run.
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(REPORTS_DIR, 'p9-eval-sample.txt'),
      `scripted-LLM eval run (no real model was called)\n` +
        `started ${report.startedAt}\nfinished ${report.finishedAt}\n\n${table}\n`
    );

    // And the machine-readable report lands where a later run can be compared with it.
    const file = writeReport(report, path.resolve(import.meta.dirname, '../results'));
    expect(fs.existsSync(file)).toBe(true);
    const roundTripped = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof report;
    expect(roundTripped.summary.total).toBe(report.summary.total);
  });
});
