# Runbook

Operating the harness: what it leaves behind, what cleans it up, and what to do when
something is stuck.

## The cleanup check

Run this **immediately after** a test run or a task, with nothing in between. A block that
follows a hand-sweep proves nothing. Every line is labelled so an empty result is
attributable to a command rather than to a command that never ran:

```bash
echo "--- containers ---";      docker ps -a --filter ancestor=harness-sandbox:latest
echo "--- buggy worktrees ---"; git -C fixtures/buggy-repo worktree list
echo "--- inj worktrees ---";   git -C fixtures/injection-repo worktree list
echo "--- buggy branches ---";  git -C fixtures/buggy-repo branch --list 'harness/*'
echo "--- inj branches ---";    git -C fixtures/injection-repo branch --list 'harness/*'
echo "--- worktrees dir ---";   ls -la ~/.harness/worktrees
echo "--- status ---";          git status --short
```

Use `ancestor=harness-sandbox:latest`, not `name=harness` — the latter matches the Postgres
and Redis containers and hides the sandbox ones.

**Expected:** no containers, one worktree line per fixture, no `harness/*` branches, an
empty `~/.harness/worktrees`.

**One deliberate exception.** A task sitting in `awaiting_approval` **keeps** its
`harness/<taskId>` branch. That branch is what gets pushed when a human approves, and the
worktree it lived in is already gone. See "Branches" below for what reclaims the others.

## What cleans up on its own

**Every task, every exit path.** `runTaskPipeline` destroys the container and the worktree in
a `finally`, including on cancel and on an infrastructure failure. On the
`awaiting_approval` path it passes `keepBranch: true`, which keeps only the ref.

**Worker startup.** `reconcileOrphans` runs before the worker accepts any job:

1. Tasks stuck in `running`, `paused`, `verifying` or `pushing` — no worker is running them,
   so their container and worktree are destroyed and the task is failed with
   `worker_restart: ...`.
2. Sandbox containers no live task claims.
3. Worktree directories under `~/.harness/worktrees` whose task is not live. A task it
   cannot look up is left alone — an unknown task is not a licence to delete its worktree.
4. `git worktree prune` in every registered repo, and `harness/*` branches whose task is
   `done` or `cancelled`.

Every step is best effort and records its error rather than aborting the rest: a Docker
hiccup must not leave the task table lying about what is running.

So the first thing to try for most orphan problems is **restart the worker**.

## Branches

A branch is held on purpose while its task is `awaiting_approval` — that ref is what gets
pushed when you approve. Reconcile reclaims the rest on worker start: a `harness/<taskId>`
branch whose task is **`done`** (already on the remote) or **`cancelled`** (a human threw
the work away) is deleted, and the count appears in the startup line.

Three cases are deliberately left alone:

- **`failed`** — its commits are the only copy of what the agent did, and a retry rebuilds
  the branch from the base anyway, so deleting it would destroy the only artefact worth
  looking at.
- **`awaiting_approval`** — it is waiting for you, not leaking.
- **a branch whose task cannot be found** — an unknown task is not a licence to delete its
  branch, the same rule the worktree sweep follows.

So the one that still accumulates is a task **abandoned** in `awaiting_approval`: nothing
decides on your behalf how long is too long. To clean up by hand, after checking the task is
genuinely abandoned:

```bash
# What is still held, and by which task
psql "$DATABASE_ADMIN_URL" -c \
  "select id, status, branch_name from tasks where status = 'awaiting_approval';"

git -C /path/to/repo branch --list 'harness/*'
git -C /path/to/repo branch -D harness/<taskId>
```

Only delete a branch whose task is not awaiting a decision you still intend to make.

## When something is stuck

| Symptom | What it means | What to do |
| --- | --- | --- |
| Task sits in `running` with no worker alive | the worker died mid-task | Restart the worker; reconcile fails the task and cleans up |
| Task sits in `paused` | it is waiting on a `tool_call` approval | `harness approvals list`, then approve or reject. Unanswered, it is rejected on timeout |
| Task sits in `awaiting_approval` | working as designed — it is waiting for you | `harness approve <id>` or `harness reject <id> --note "..."` |
| Task sits in `pushing` | the push job was enqueued but no worker ran it | Restart the worker; reconcile fails it, then `harness task retry <id>` |
| Task failed with `github_token_not_configured` | the worker had no `GITHUB_TOKEN` | Set it in the worker's environment, restart, retry. The branch was kept |
| Task failed with `repo_github_owner_not_configured` | the repo row has no GitHub coordinates | Re-add with `--github-owner` / `--github-repo` |
| Worker will not start, complains about prices | `config/prices.json` is missing, unparseable, or has a zero rate | Fix the file. This is deliberate: a worker that cannot price tokens cannot enforce `maxCostUsd` |
| Containers pile up | a worker was killed repeatedly | Restart the worker, then the cleanup check. Sweep manually only as a last resort |

Manual container sweep, when reconcile cannot:

```bash
docker ps -aq --filter ancestor=harness-sandbox:latest | xargs -r docker rm -f
```

Manual worktree sweep, after confirming no task is live:

```bash
ls ~/.harness/worktrees
rm -rf ~/.harness/worktrees/<taskId>
git -C /path/to/repo worktree prune
```

## Resetting the fixtures

The fixture repos are generated, not tracked. If a test leaves one in a strange state:

```bash
pnpm fixtures:setup
```

This deletes and rebuilds `fixtures/buggy-repo` and `fixtures/injection-repo` from their
templates. Note that it moves their commit hashes, so do it **before** a run you intend to
use as evidence, never between the run and its cleanup check.

## Logs and audit

`audit_log` is append-only — the app role has `INSERT` and `SELECT` only. It is the record
of every state change, every policy deny and ask, and every human decision:

```sql
select created_at, actor, action, detail
from audit_log
where task_id = '<taskId>'
order by id;
```

`task_steps` holds what the agent did, one row per LLM call and per tool call, with the
decision the policy made. Everything in both tables is masked and truncated before it is
written.
