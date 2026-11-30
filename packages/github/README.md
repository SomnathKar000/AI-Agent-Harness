# @harness/github

Pushing an approved branch and opening its pull request. Nothing else.

## What is in here

| Export | What it does |
| --- | --- |
| `assertPushableBranch(branch, defaultBranch)` | The hard boundary. Allows `^harness/[a-z0-9-]+$` and nothing else; refuses the repo default branch, protected names, traversals. Throws `UnsafeBranchError`. |
| `pushBranch(args, { runGit })` | Pushes `refs/heads/<branch>:refs/heads/<branch>` to a remote **name**. Validates the branch before a process exists. |
| `buildPrTitle` / `buildPrBody` | Pure. The PR text, every field masked then truncated. |
| `openPullRequest(args, { api })` | Ensures the `ai-generated` label, creates the PR against `repo.defaultBranch`, labels it, returns the URL. |
| `createOctokitApi(token)` | The `GitHubApi` port backed by `@octokit/rest`. |

## Rules this package holds

- **It never merges.** There is no merge method on `GitHubApi` and no merge function anywhere
  in the monorepo; `test/guard.test.ts` greps every `packages/*/src` tree to keep it that way.
- **It never runs git.** Hard rule 6 says host git goes through `runGit` in `@harness/sandbox`.
  This package declares a one-method `GitRunner` interface and the worker injects the real
  `runGit`, so there is no `execa`, no `child_process` and no `git` string here at all.
- **It never reads a credential.** `process.env` does not appear in `src/`. The token is a
  parameter, supplied by the worker from the host process (hard rule 4).
- **The token never reaches argv.** `ps` is readable by every process on the host, so the
  Authorization header goes to git through `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_0` /
  `GIT_CONFIG_VALUE_0` on the child environment, base64 encoded. A failing push is rethrown
  as a `PushError` whose message has the token and its encoding replaced with `[REDACTED]`,
  and the original error is deliberately not attached as `cause`.
- **It never logs.** No `console.*` in `src/`; the guard test enforces that too.

## Why a branch is still there to push

`runTaskPipeline` destroys the container and the worktree on every exit path. On the path
that ends at `awaiting_approval` it passes `keepBranch: true`, so `harness/<taskId>` survives
in the main clone while a human decides. `runPushPipeline` deletes the local ref once the
branch is on the remote, and keeps it when the push or the PR fails so a retry has something
to push.
