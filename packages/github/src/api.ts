import { Octokit } from '@octokit/rest';

export interface CreatePullRequestInput {
  owner: string;
  repo: string;
  head: string;
  base: string;
  title: string;
  body: string;
}

export interface CreatedPullRequest {
  number: number;
  url: string;
}

/**
 * The GitHub operations this harness performs. There is deliberately no merge method: the
 * harness opens a PR and stops, and a port with no merge on it cannot grow one by accident.
 */
export interface GitHubApi {
  labelExists(owner: string, repo: string, name: string): Promise<boolean>;
  createLabel(
    owner: string,
    repo: string,
    name: string,
    color?: string,
    description?: string
  ): Promise<void>;
  addLabels(
    owner: string,
    repo: string,
    issueNumber: number,
    labels: readonly string[]
  ): Promise<void>;
  createPullRequest(input: CreatePullRequestInput): Promise<CreatedPullRequest>;
}

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown })?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * The real implementation. The token is a parameter, never read from the environment here,
 * so this package has no way to pick up a credential on its own (hard rule 4).
 */
export function createOctokitApi(
  token: string,
  options?: { baseUrl?: string }
): GitHubApi {
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw new Error('createOctokitApi: a GitHub token is required');
  }
  const octokit = new Octokit({
    auth: token,
    ...(options?.baseUrl ? { baseUrl: options.baseUrl } : {}),
  });

  return {
    async labelExists(owner, repo, name) {
      try {
        await octokit.rest.issues.getLabel({ owner, repo, name });
        return true;
      } catch (err) {
        if (statusOf(err) === 404) return false;
        throw err;
      }
    },

    async createLabel(owner, repo, name, color, description) {
      await octokit.rest.issues.createLabel({
        owner,
        repo,
        name,
        ...(color ? { color } : {}),
        ...(description ? { description } : {}),
      });
    },

    async addLabels(owner, repo, issueNumber, labels) {
      await octokit.rest.issues.addLabels({
        owner,
        repo,
        issue_number: issueNumber,
        labels: [...labels],
      });
    },

    async createPullRequest(input) {
      const res = await octokit.rest.pulls.create({
        owner: input.owner,
        repo: input.repo,
        title: input.title,
        head: input.head,
        base: input.base,
        body: input.body,
      });
      return { number: res.data.number, url: res.data.html_url };
    },
  };
}
