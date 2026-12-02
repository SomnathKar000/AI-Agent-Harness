# Try the harness in the terminal

A full run, end to end, on the deliberately-buggy fixture repo: submit a bug → watch the
agent work in a locked-down container → review the diff → approve → (optionally) get a PR.

> **Not run here.** These steps are written from the code, not from a recorded session. The
> agent loop calls the real Claude API, which needs a key this machine's session did not
> have. Everything up to "submit a task" is mechanical; from there you are the first to run
> it. If a step is wrong, the fix is usually in the "When it does not work" table at the end.

---

## Where the project is

| Phase | What | State |
| --- | --- | --- |
| 0–4 | Scaffold, sandbox, DB, agent loop, policy + audit | Done (4 signed off) |
| 5 | Verifier + diff policy | Done, awaiting reviewer sign-off |
| 6 | API + queue + parallel workers | Done, awaiting sign-off |
| 7 | CLI + approval flow | Done, awaiting sign-off |
| 8 | **GitHub PRs** | **Done and merged** (`fb42ee5`, PR #1), awaiting sign-off |
| 9 | Hardening + evals | Done, awaiting sign-off |
| 10 | Dashboard | Done, awaiting sign-off |

The product is usable from the terminal today: the whole chain
queued → running → verifying → awaiting_approval → pushing → done exists.

---

## 1. What you need

| Thing | Why | Without it |
| --- | --- | --- |
| Docker running | Postgres, Redis, and the agent's sandbox container | nothing runs |
| `ANTHROPIC_API_KEY` | the agent loop is a real Claude conversation | the task fails immediately |
| `HARNESS_TOKEN` | bearer token shared by API and CLI, ≥16 chars | the API refuses to start |
| `GITHUB_TOKEN` | only for the push/PR step | everything works up to `awaiting_approval`, then the push fails cleanly |

The two tokens live **only** in the host processes. Neither is ever passed into a container.

---

## 2. Start everything (one-time, ~2 minutes)

```bash
cd "/Users/somnathkar/Desktop/Projects/Active Projects/AI Agent Harness"

docker compose up -d        # Postgres on 127.0.0.1:5433, Redis on 6379
pnpm install
pnpm -r build
pnpm docker:build           # builds harness-sandbox:latest — the agent's jail
pnpm fixtures:setup         # creates fixtures/buggy-repo with a real bug in it

# migrations
pnpm exec tsx packages/db/src/migrate.ts
```

The two entry points are in the repo as `scripts/run-api.ts` and `scripts/run-worker.ts`.

**Terminal 1 — the API** (holds no secrets beyond its own token):
```bash
export HARNESS_TOKEN=pick-something-at-least-16-chars
pnpm exec tsx scripts/run-api.ts
```

**Terminal 2 — the worker** (this is the only process that sees the keys):
```bash
export ANTHROPIC_API_KEY=sk-ant-...
export GITHUB_TOKEN=github_pat_...        # optional, only for the PR step
pnpm exec tsx scripts/run-worker.ts
```

**Terminal 3 — you.** The CLI talks to the API over HTTP and nothing else.

> The `harness` binary is the **built** file, `packages/cli/dist/cli.js`, not the source. If
> you pull changes and the CLI behaves like an older version, you are running a stale build —
> `pnpm --filter @harness/cli build`. (This is a real trap: `task create` kept returning 400
> after the fix had already landed in `src`.)

```bash
export HARNESS_TOKEN=pick-something-at-least-16-chars   # the same one
alias harness='node "'"$PWD"'/packages/cli/dist/cli.js"'
harness --help
```

---

## 3. Register the fixture repo

`fixtures/buggy-repo` has a genuine off-by-one in `src/paginate.ts`
(`page * pageSize` where it should be `(page - 1) * pageSize`), and a test that fails because
of it. These exact commands are the ones the integration suite uses, so they are known to
work:

```bash
harness repo add \
  --name buggy \
  --path "$PWD/fixtures/buggy-repo" \
  --branch main \
  --install-command "pnpm install --allow-build esbuild" \
  --test-command "pnpm test" \
  --lint-command 'node -e "process.exit(0)"' \
  --typecheck-command "node_modules/.bin/tsc --noEmit"
  # add --github-owner <you> --github-repo <repo> if you want the PR step

harness repo list        # note the id
```

---

## 4. Submit a bug and watch it work

```bash
harness task create --repo <repoId> \
  --description "The paginate() helper returns the wrong slice: page 1 skips the first page of results. Fix src/paginate.ts so that pnpm test passes, then call finish."
```

`--title` is optional: the first line of `--description` becomes the title when it is left
out. (Before Phase 9 this command returned 400 on every invocation — the CLI did not send a
title and the API requires one.)

```bash
harness logs <taskId>        # streams until the task reaches a terminal state
```

What you should see, in order:

```text
queued      job picked up
running     worktree created, deps installed, container started (no network, read-only root,
            CapDrop ALL), then the agent reads files, edits, runs the tests
verifying   lint / typecheck / tests inside the container, then the diff policy on the host
            (no deleted tests, no .skip added, no secrets, size limit, clean worktree)
awaiting_approval   a final_diff approval row is waiting for you
```

Every tool call the agent makes goes agent → policy engine → sandbox. Denials are written to
`audit_log` with the reason.

---

## 5. Review and approve

```bash
harness task show <taskId>      # status, cost, verification results, approvals, step count
harness approvals list          # the pending final_diff
harness approve <approvalId> --note "looks right"
```

Approving is the moment Phase 8 added:

```text
awaiting_approval → pushing      (the API transitions and enqueues on harness-pushes)
   push harness/<taskId>          from the host, never from the container
   open the PR                    Octokit, base = the repo default branch, ai-generated label
   store prUrl → done
```

```bash
harness task show <taskId>      # prUrl is now filled in
```

To reject instead: `harness reject <approvalId> --note "wrong fix"` → the task goes to
`failed` with your note as the reason, and nothing is pushed.

---

## 6. About the push step

**Without `GITHUB_TOKEN`, or without GitHub coordinates on the repo**, the task will reach
`pushing` and then fail with a clear reason (`github_token_not_configured`,
`repo_github_owner_not_configured`). That is the designed behaviour — it fails closed rather
than pushing unauthenticated. The branch is kept so you can fix the config and retry.

Set the GitHub coordinates when you add the repo:

```bash
harness repo add --name buggy --path "$PWD/fixtures/buggy-repo" --branch main \
  --test-command "pnpm test" \
  --github-owner <you> --github-repo <repo>
```

The local clone needs an `origin` remote over **HTTPS** (the harness runs git with
`core.sshCommand=/bin/false`). Use a scratch GitHub repo for this, not something that matters,
and a fine-grained PAT scoped to it with `Contents: read and write` +
`Pull requests: read and write`. Details in `docs/phase8-manual-test.md`.

Three things the harness will not do, enforced in code rather than in prompt text: push
anything but `harness/<taskId>`, push without an approved `final_diff` row, or merge anything
(there is no merge function anywhere in the codebase).

---

## 6a. Verified CLI session

Run against a live API on this machine, so these are real outputs rather than examples:

```text
$ harness repo list
id                             name        localPath                        defaultBranch
repo-demo-1795172480111        buggy-repo  …/fixtures/buggy-repo            main

$ harness task create --repo repo-demo-1795172480111 --description "CLI smoke test: …"
queued task c355afc9-5c33-4171-884e-a8b8ba215ff0

$ harness task show c355afc9-5c33-4171-884e-a8b8ba215ff0
id: c355afc9-5c33-4171-884e-a8b8ba215ff0
title: CLI smoke test: verify task creation works end to end.
status: queued
attempt: 1
maxSteps: 40
maxCostUsd: 2.00

$ harness task cancel c355afc9-5c33-4171-884e-a8b8ba215ff0
cancelled c355afc9-5c33-4171-884e-a8b8ba215ff0

$ harness approvals list
id                                    taskId                  kind       status   summary
b323ae07-0c91-4c94-832c-bd13270e5f3a  gate-int-1795176157432  tool_call  pending  Adding dependencies via "pnpm add" requires human approval
```

Note `--title` was not passed: it is derived from the first line of `--description`.

## 6b. The same thing in a browser

Everything above has a dashboard equivalent, if you would rather click than type:

```bash
pnpm --filter @harness/web dev      # http://127.0.0.1:5173
```

Enter the same `HARNESS_TOKEN` when it asks. Tasks list, task detail with a **live log**,
the approvals inbox with approve/reject, and repo registration. It proxies `/api` to the
API, so only the API needs to be running — and like the API it is local-only, not something
to expose.

There is no diff viewer: the diff is not stored anywhere the API can read. `apps/web/README.md`
explains what it would take.

## 7. Other things worth trying

```bash
harness task list
harness task cancel <taskId>     # mid-run: the container is killed, everything cleaned up
harness task retry <taskId>      # a failed task, attempt + 1
harness approvals list --status approved
```

Run three tasks at once against the same repo — each gets its own worktree and its own
container, which is what `packages/worker/test/parallel.integration.test.ts` proves.

---

## Known gaps

Both of the blockers this guide used to carry — `task create` sending no title, and
`repo add` having no way to set the GitHub coordinates — were fixed in Phase 9.

| Gap | Impact | Fix |
| --- | --- | --- |
| A task abandoned in `awaiting_approval` keeps its local branch | a held branch per undecided task | by design — it is what gets pushed on approval. Reconcile reclaims `done` and `cancelled` branches on worker start; nothing decides for you when an undecided task is abandoned |

## When it does not work

| Symptom | Cause |
| --- | --- |
| `HARNESS_TOKEN is required` | the API refuses to start without one; ≥16 chars |
| `HARNESS_TOKEN is not set` from the CLI | terminal 3 needs the same token exported |
| task fails instantly, no steps | no `ANTHROPIC_API_KEY` in the **worker's** environment |
| `startContainer failed` | `pnpm docker:build` was not run, or Docker is not up |
| `repo_local_path_not_configured` | `--path` must be absolute |
| install step fails | the repo's `--install-command` is wrong for that repo |
| task fails at `pushing` | expected without `GITHUB_TOKEN` / GitHub coordinates — see §6 |
| stale containers or worktrees | the worker reconciles orphans on startup; restart it |

**Cleanup check** any time you want to confirm the harness left nothing behind:

```bash
docker ps -a --filter ancestor=harness-sandbox:latest
git -C fixtures/buggy-repo worktree list
git -C fixtures/buggy-repo branch --list 'harness/*'
ls -la ~/.harness/worktrees
```

All empty except one worktree line per fixture — with one deliberate exception: a task
sitting in `awaiting_approval` **keeps** its `harness/<taskId>` branch, because that branch is
what gets pushed when you approve. Branches of `done` and `cancelled` tasks are reclaimed by
the worker on start.
