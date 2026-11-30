import { assertPushableBranch } from './branch.js';
import { buildPrBody, buildPrTitle, type PrReport, type PrTask } from './body.js';
import type { GitHubApi } from './api.js';

export const AI_LABEL = 'ai-generated';
const AI_LABEL_COLOR = '5319e7';
const AI_LABEL_DESCRIPTION = 'Opened by the AI agent harness';

export interface PrRepo {
  githubOwner?: string | null;
  githubRepo?: string | null;
  defaultBranch: string;
}

export interface OpenPullRequestArgs {
  repo: PrRepo;
  branch: string;
  task: PrTask;
  report: PrReport;
  secretValues?: readonly string[];
}

export interface OpenedPullRequest {
  url: string;
  number: number;
  labelled: boolean;
  /** Non-fatal problems. A PR that exists but could not be labelled is still a PR. */
  warnings: string[];
}

function required(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`openPullRequest: ${field} is not configured`);
  }
  return value.trim();
}

/**
 * Opens the pull request for an approved task.
 *
 * Ordering is the contract: the branch is validated before any API call, so a refused
 * branch leaves no label and no PR behind.
 */
export async function openPullRequest(
  args: OpenPullRequestArgs,
  deps: { api: GitHubApi }
): Promise<OpenedPullRequest> {
  const owner = required(args.repo?.githubOwner, 'githubOwner');
  const repoName = required(args.repo?.githubRepo, 'githubRepo');
  const base = required(args.repo?.defaultBranch, 'defaultBranch');

  const head = assertPushableBranch(args.branch, base);

  const warnings: string[] = [];
  const secretValues = args.secretValues ?? [];

  // The label is ensured before the PR exists, so a label failure cannot strand a PR.
  try {
    if (!(await deps.api.labelExists(owner, repoName, AI_LABEL))) {
      await deps.api.createLabel(
        owner,
        repoName,
        AI_LABEL,
        AI_LABEL_COLOR,
        AI_LABEL_DESCRIPTION
      );
    }
  } catch (err) {
    warnings.push(
      `could not ensure the '${AI_LABEL}' label: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const created = await deps.api.createPullRequest({
    owner,
    repo: repoName,
    head,
    base,
    title: buildPrTitle(args.task, secretValues),
    body: buildPrBody({ task: args.task, report: args.report, secretValues }),
  });

  let labelled = false;
  try {
    await deps.api.addLabels(owner, repoName, created.number, [AI_LABEL]);
    labelled = true;
  } catch (err) {
    warnings.push(
      `could not add the '${AI_LABEL}' label to PR #${created.number}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  return { url: created.url, number: created.number, labelled, warnings };
}
