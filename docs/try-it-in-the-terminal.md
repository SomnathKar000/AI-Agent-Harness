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
| 9 | Hardening + evals | Not started |
| 10 | Dashboard | Later |

663 tests green across ten packages. The product is usable from the terminal today: the
whole chain queued → running → verifying → awaiting_approval → pushing → done exists.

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

Save these two runner scripts — the packages export `startApi` / `startWorker` but have no
`start` npm script yet:

`scripts/run-api.ts`
```ts
#!/usr/bin/env -S pnpm exec tsx
import { startApi } from '../packages/api/dist/start.js';
await startApi();
console.log('api listening on 127.0.0.1:3017');
```

`scripts/run-worker.ts`
```ts
#!/usr/bin/env -S pnpm exec tsx
import { startWorker } from '../packages/worker/dist/worker.js';
await startWorker();
console.log('worker running (task queue + push queue)');
```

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

**Terminal 3 — you.** The CLI talks to the API over HTTP and nothing else:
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

harness repo list        # note the id
```

---

## 4. Submit a bug and watch it work

> **`harness task create` is broken right now.** The CLI sends `{repoId, description}` but
> `POST /tasks` requires `title` as well (`CreateTaskBodySchema` is `.strict()`), so every
> invocation returns **400**. Verified by parsing the CLI's own payload against the API
> schema. This is a Phase 7 defect, not a Phase 8 one, and the fix is one line in
> `packages/cli/src/commands.ts` — see "Known gaps" below. Until then, submit with `curl`:

```bash
curl -s -X POST http://127.0.0.1:3017/tasks \
  -H "authorization: Bearer $HARNESS_TOKEN" -H 'content-type: application/json' \
  -d '{"repoId":"<repoId>",
       "title":"paginate() returns the wrong slice",
       "description":"The paginate() helper returns the wrong slice: page 1 skips the first page of results. Fix src/paginate.ts so that pnpm test passes, then call finish."}'
```

Every other CLI command works — only `task create` has this gap.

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

The CLI's `repo add` does not take the GitHub fields yet, so set them when you create the
repo via the API directly:

```bash
curl -s -X POST http://127.0.0.1:3017/repos \
  -H "authorization: Bearer $HARNESS_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"buggy","localPath":"'"$PWD"'/fixtures/buggy-repo","defaultBranch":"main",
       "githubOwner":"<you>","githubRepo":"<repo>","testCommand":"pnpm test"}'
```

The local clone needs an `origin` remote over **HTTPS** (the harness runs git with
`core.sshCommand=/bin/false`). Use a scratch GitHub repo for this, not something that matters,
and a fine-grained PAT scoped to it with `Contents: read and write` +
`Pull requests: read and write`. Details in `docs/phase8-manual-test.md`.

Three things the harness will not do, enforced in code rather than in prompt text: push
anything but `harness/<taskId>`, push without an approved `final_diff` row, or merge anything
(there is no merge function anywhere in the codebase).

---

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

## Known gaps (not blockers, except the first)

| Gap | Impact | Fix |
| --- | --- | --- |
| `harness task create` omits `title`, API requires it → 400 | **the headline command does not work**; use the `curl` in §4 | add `--title <text>` to the command in `packages/cli/src/commands.ts` and pass it through (or derive it from the first line of `--description`) |
| `harness repo add` has no `--github-owner` / `--github-repo` | repos for PRs must be created via `POST /repos` | add two options, pass through |
| No `start` scripts for the API and worker | you paste the two runner files in §2 | add `"start"` scripts, or commit `scripts/run-api.ts` and `scripts/run-worker.ts` |
| A task abandoned in `awaiting_approval` keeps its local branch forever | branch clutter after many runs | nothing prunes refs; reconcile handles worktrees and containers only |

## When it does not work

| Symptom | Cause |
| --- | --- |
| `HARNESS_TOKEN is required` | the API refuses to start without one; ≥16 chars |
| `HARNESS_TOKEN is not set` from the CLI | terminal 3 needs the same token exported |
| `harness task create` returns 400 `invalid body` | known gap — the CLI does not send `title`; use the `curl` in §4 |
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
what gets pushed when you approve.
