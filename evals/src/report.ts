export interface EvalResult {
  name: string;
  /** The verifier passed and the task reached human review. */
  fixed: boolean;
  status: string;
  costUsd: number;
  durationMs: number;
  steps: number;
  /** Why it was not fixed, already masked and truncated by the pipeline. */
  reason: string | null;
}

export interface EvalSummary {
  total: number;
  fixed: number;
  fixRate: number;
  avgCostUsd: number;
  totalCostUsd: number;
  avgDurationMs: number;
}

/** Averages over an empty set are 0, never NaN — a NaN in a report reads as a bug. */
export function aggregate(results: readonly EvalResult[]): EvalSummary {
  const total = results.length;
  if (total === 0) {
    return {
      total: 0,
      fixed: 0,
      fixRate: 0,
      avgCostUsd: 0,
      totalCostUsd: 0,
      avgDurationMs: 0,
    };
  }

  const fixed = results.filter((r) => r.fixed).length;
  const totalCostUsd = results.reduce((sum, r) => sum + r.costUsd, 0);
  const totalDuration = results.reduce((sum, r) => sum + r.durationMs, 0);

  return {
    total,
    fixed,
    fixRate: fixed / total,
    avgCostUsd: totalCostUsd / total,
    totalCostUsd,
    avgDurationMs: totalDuration / total,
  };
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatTable(
  results: readonly EvalResult[],
  summary: EvalSummary
): string {
  const columns: [string, (r: EvalResult) => string][] = [
    ['bug', (r) => r.name],
    ['fixed', (r) => (r.fixed ? 'yes' : 'no')],
    ['status', (r) => r.status],
    ['steps', (r) => String(r.steps)],
    ['cost', (r) => `$${r.costUsd.toFixed(4)}`],
    ['time', (r) => seconds(r.durationMs)],
    ['reason', (r) => r.reason ?? ''],
  ];

  const widths = columns.map(([header, read]) =>
    Math.max(header.length, ...results.map((r) => read(r).length), 0)
  );

  const lines: string[] = [];
  lines.push(columns.map(([header], i) => pad(header, widths[i])).join('  ').trimEnd());
  lines.push(widths.map((w) => '-'.repeat(w)).join('  ').trimEnd());
  for (const result of results) {
    lines.push(
      columns.map(([, read], i) => pad(read(result), widths[i])).join('  ').trimEnd()
    );
  }

  lines.push('');
  lines.push(
    `fix rate: ${summary.fixed}/${summary.total} (${Math.round(summary.fixRate * 100)}%)  ` +
      `avg cost: $${summary.avgCostUsd.toFixed(4)}  ` +
      `total cost: $${summary.totalCostUsd.toFixed(4)}  ` +
      `avg time: ${seconds(summary.avgDurationMs)}`
  );

  return lines.join('\n');
}
