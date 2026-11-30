import { assertPushableBranch } from './branch.js';

/**
 * The host git this package is allowed to use: injected, never imported.
 *
 * Hard rule 6 says every host-side git call goes through `runGit` in @harness/sandbox.
 * Declaring the shape here instead of importing the implementation keeps this package free
 * of git, execa and child_process entirely (see test/guard.test.ts) while the worker wires
 * the real `runGit` in.
 */
export interface GitRunnerOptions {
  env?: Record<string, string | undefined>;
}

export type GitRunner = (
  repoPath: string,
  args: string[],
  opts?: GitRunnerOptions
) => Promise<{ stdout?: unknown; stderr?: unknown }>;

export class PushError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushError';
  }
}

export interface PushBranchArgs {
  /** The main repo clone. The worktree is gone by the time a push happens. */
  repoPath: string;
  branch: string;
  defaultBranch: string;
  /** Remote name, not a URL. Default 'origin'. */
  remote?: string;
  /** Fine-grained PAT. Host process only; it never reaches argv or a container. */
  token?: string;
  /** The origin the Authorization header is scoped to. */
  tokenHost?: string;
}

export interface PushResult {
  branch: string;
  remote: string;
}

const DEFAULT_REMOTE = 'origin';
const DEFAULT_TOKEN_HOST = 'https://github.com/';

/** A remote NAME. A URL here would let a caller push the branch anywhere. */
const REMOTE_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Removes the token, and the header it is encoded into, from anything about to escape. */
function scrub(text: string, token: string | undefined, encoded: string | undefined): string {
  let out = text;
  if (encoded && encoded.length > 0) out = out.replaceAll(encoded, '[REDACTED]');
  if (token && token.length > 0) out = out.replaceAll(token, '[REDACTED]');
  return out;
}

/**
 * Pushes one harness branch to a remote.
 *
 * Two things matter here and the rest is plumbing:
 * - the branch is validated before a git process exists, so a refusal cannot race a push;
 * - the token travels in the child's environment, never in argv, because argv is readable
 *   by any process on the host (hard rule 4).
 */
export async function pushBranch(
  args: PushBranchArgs,
  deps: { runGit: GitRunner }
): Promise<PushResult> {
  const { repoPath, branch, defaultBranch, token } = args;

  if (typeof repoPath !== 'string' || repoPath.trim().length === 0) {
    throw new PushError('pushBranch: repoPath is empty');
  }

  const remote = args.remote ?? DEFAULT_REMOTE;
  if (typeof remote !== 'string' || !REMOTE_NAME_REGEX.test(remote)) {
    throw new PushError(
      `pushBranch: ${JSON.stringify(remote)} is not a remote name (a URL is not allowed here)`
    );
  }

  // Before anything else, and before any process is spawned.
  const safeBranch = assertPushableBranch(branch, defaultBranch);

  let encoded: string | undefined;
  const env: Record<string, string | undefined> = {};
  if (token !== undefined) {
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new PushError('pushBranch: the token is empty');
    }
    if (/[\s\u0000-\u001f\u007f]/.test(token)) {
      throw new PushError('pushBranch: the token contains whitespace or control characters');
    }
    encoded = Buffer.from(`x-access-token:${token}`).toString('base64');
    const host = args.tokenHost ?? DEFAULT_TOKEN_HOST;
    // git reads configuration from the environment with these three variables, which keeps
    // the credential out of argv and out of any on-disk git config.
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = `http.${host}.extraheader`;
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${encoded}`;
  }

  // An explicit refspec: `git push origin <branch>` would be ambiguous if a tag of the same
  // name existed. Nothing here forces, deletes or mirrors.
  const refspec = `refs/heads/${safeBranch}:refs/heads/${safeBranch}`;

  try {
    await deps.runGit(repoPath, ['push', remote, refspec], { env });
  } catch (err) {
    const parts: string[] = [];
    if (err instanceof Error && err.message) parts.push(err.message);
    const withStreams = err as { stdout?: unknown; stderr?: unknown };
    if (typeof withStreams?.stderr === 'string' && withStreams.stderr.length > 0) {
      parts.push(withStreams.stderr);
    }
    if (typeof withStreams?.stdout === 'string' && withStreams.stdout.length > 0) {
      parts.push(withStreams.stdout);
    }
    if (parts.length === 0) parts.push(String(err));

    // The original error is deliberately not attached as `cause`: it still carries the
    // unscrubbed text, and anything that prints a cause would print the token.
    throw new PushError(
      `push of ${safeBranch} to ${remote} failed: ${scrub(parts.join('\n'), token, encoded)}`
    );
  }

  return { branch: safeBranch, remote };
}
