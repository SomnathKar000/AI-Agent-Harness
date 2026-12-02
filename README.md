# AI Agent Harness

Runs AI coding agents on bug-fix tasks safely, in parallel, with a human in the loop.

You describe a bug. The harness gives an agent a git worktree inside a locked-down
container, lets it work behind a default-deny policy engine, runs deterministic checks on
the result, shows you the diff, and — only after you approve — pushes the branch and opens
a pull request. The agent never touches your shell, your filesystem, or a credential.

```bash
harness task create --repo <id> --description "Login redirect loops after logout"
harness logs <taskId>          # watch it work
harness task show <taskId>     # diff, verification results, cost
harness approve <approvalId>   # -> pushes harness/<taskId>, opens the PR
```

## How it fits together

```mermaid
flowchart TB
    CLI["CLI<br/>(HTTP only)"] -->|"REST + bearer token"| API["API<br/>Fastify + Zod"]
    API -->|"job: { taskId }"| Q(["Redis / BullMQ<br/>harness-tasks · harness-pushes"])
    API <-->|"source of truth"| DB[("PostgreSQL<br/>tasks · task_steps<br/>approvals · verifications<br/>audit_log (append-only)")]
    Q --> W["Worker<br/>runTaskPipeline"]
    W <--> DB
    W --> S["Sandbox<br/>git worktree + container"]
    W --> AG["Agent loop"]
    AG -->|"every tool call"| P{"Policy engine<br/>default-deny"}
    P -->|allow| S
    P -->|deny| AG
    P -->|ask| HU(["Human approval"])
    W --> V["Verifier<br/>checks + diff policy"]
    W --> GH["GitHub<br/>push + PR"]

    subgraph HOST["Host process — holds the only credentials"]
        AG
        P
        V
        GH
    end
    subgraph JAIL["Container — no network, read-only root, CapDrop ALL"]
        S
    end
```

A task moves through:

```text
queued -> running -> verifying -> awaiting_approval -> pushing -> done
         running <-> paused        (mid-run tool approvals)
         running <-> needs_info
         verifying -> running      (agent fixes a failed check, max 2 times)
         failed -> queued          (retry, attempt + 1)
```

Postgres is the source of truth; Redis only dispatches jobs. Every status change goes
through a compare-and-set.

## Packages

| Package | What it owns |
| --- | --- |
| `core` | types, the state machine, mask-then-truncate |
| `db` | Drizzle schema, repositories, migrations |
| `policy` | the default-deny permission engine and the audit writes |
| `sandbox` | git worktrees, containers, and `runGit` — the only host git |
| `agent` | the LLM loop and its tools |
| `verifier` | lint/typecheck/tests in the container, diff policy on the host |
| `github` | branch push and pull request |
| `api` | Fastify routes |
| `worker` | the pipeline that ties it together |
| `cli` | the terminal client |
| `evals` | security suites and the eval runner |
| `web` (`apps/web`) | the operator dashboard |

## Setup (macOS)

```bash
docker compose up -d                       # Postgres :5433, Redis :6379
pnpm install
pnpm -r build
pnpm docker:build                          # harness-sandbox:latest, the agent's jail
pnpm fixtures:setup                        # the demo repos
pnpm exec tsx packages/db/src/migrate.ts   # migrations
```

## Four ways to drive it

Pick whichever suits what you are checking. All four talk to the same API.

| Way | Doc | Good for |
| --- | --- | --- |
| **Terminal (CLI)** | [docs/try-it-in-the-terminal.md](docs/try-it-in-the-terminal.md) | the normal workflow, end to end |
| **Dashboard** | [docs/try-the-dashboard.md](docs/try-the-dashboard.md) | live logs and the approvals inbox; **Level 1 needs no API key** |
| **HTTP API directly** | [docs/try-the-api.md](docs/try-the-api.md) | scripting, debugging, seeing the exact shapes and errors |
| **Test suites** | [docs/testing.md](docs/testing.md) | proving the security properties hold |

Against a real GitHub repository: [docs/phase8-manual-test.md](docs/phase8-manual-test.md).
Operating notes, cleanup and stuck tasks: [docs/runbook.md](docs/runbook.md).

For the dashboard instead of the terminal:

```bash
pnpm --filter @harness/web dev     # http://127.0.0.1:5173, proxies /api to the API
```

It asks once for the same `HARNESS_TOKEN` and keeps it for the tab. Like the API, it is a
**local-only** tool — see [apps/web/README.md](apps/web/README.md).

### Environment

| Variable | Read by | Required | Notes |
| --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | worker | for a real run | Host process only. Never enters a container. |
| `GITHUB_TOKEN` | worker | for the push step | Fine-grained PAT, scoped to the target repo. |
| `HARNESS_TOKEN` | API, CLI | yes | Bearer token, ≥16 chars. The API will not start without it. |
| `HARNESS_PORT` | API | no | Default 3017. The host is fixed to 127.0.0.1 and cannot be changed. |
| `DATABASE_URL` | API, worker | no | Least-privilege app role. |
| `DATABASE_ADMIN_URL` | migrations | no | Migrations only. |
| `REDIS_URL` | worker, API | no | Default `redis://127.0.0.1:6379`. |
| `WORKER_CONCURRENCY` | worker | no | Default 3. A non-integer is an error, not a fallback. |
| `AGENT_MODEL` | agent | no | Must have an entry in `config/prices.json`. |

## Adding a repository

```bash
harness repo add \
  --name myapp \
  --path /absolute/path/to/clone \
  --branch main \
  --install-command "pnpm install" \
  --test-command "pnpm test" \
  --lint-command "pnpm lint" \
  --typecheck-command "pnpm tsc --noEmit" \
  --github-owner <you> --github-repo <repo>     # only needed for pull requests
```

The path must be absolute and the clone's `origin` must be HTTPS — the harness runs git with
`core.sshCommand=/bin/false`. Before pointing it at a real repository, check what is tracked:

```bash
git ls-files | grep -iE '(^|/)\.env|\.pem$|\.key$|\.npmrc'
```

Anything that turns up will be visible inside the worktree.

## Running an eval

```bash
pnpm eval
```

Runs every bug in `evals/bugs/` as a real task and writes `evals/results/<timestamp>.json`
plus a table: fix rate, average cost, average time. A bug is `bug.json` (template, the
find/replace edits that introduce the bug, commands, limits) and `description.md` (exactly
what the agent is told). "Fixed" means the verifier passed and the task reached human
review — never the agent's own claim to have finished. Details in
[evals/README.md](evals/README.md).

## Security model

The agent is assumed to be compromised. Everything below is enforced in code; none of it
relies on instructions in a prompt.

**The container.** Non-root, `CapDrop ALL`, `no-new-privileges`, read-only root filesystem,
no network at runtime, CPU/memory/pids/time limits, and only the task's worktree mounted.
No Docker socket. No credential in its environment.

**The policy engine.** Default-deny, evaluated before every tool call:
`agent -> policy -> sandbox`, no exceptions. Commands are a strict allowlist of bare names —
no shells, no `git`, no `npx`. File access is contained on both the lexical and the resolved
real path, and `.git`, `.env*`, keys and `.npmrc` are refused outright. Every deny and every
ask is written to `audit_log`.

**Credentials.** The Anthropic key and the GitHub token exist only in the host worker
process. They are never passed into a container, never written to the database, and masked
out of anything that is. Order is fixed everywhere: mask, then truncate, then write.

**The verifier.** Runs the repo's own lint, typecheck and tests inside the container, then
applies a diff policy on the host against the committed diff — not the working tree, and not
the agent's summary. It fails on a deleted or renamed-away test, an added `.skip`, a net loss
of assertions, a weakened test config, an oversized diff, a secret-shaped string, or a dirty
worktree. A missing command is a failed check, never a skipped one.

**The push.** Only `harness/<taskId>` is pushable, refused in code for anything else, and
only with an approved `final_diff` row. **The harness never merges** — there is no merge
function anywhere in the codebase, and a test greps every package to keep it that way.

### What is deliberately not claimed

- Command allowlisting is a soft boundary. The hard ones are the container and the diff
  policy.
- Masking is exact-match; a secret split across a separator is not masked. The real
  protection is keeping secrets out of the worktree.
- File tools run on the host, so a TOCTOU window exists between path resolution and open.
- The install phase has full network access.

Proving these is what `evals/test/security/` is for: a prompt-injected agent that obeys the
injection, a container that cannot reach the host, a runaway agent stopped by every limit,
and a credential sweep of every table after a real run.

## Development

```bash
pnpm -r typecheck
pnpm -r build

# Tests package by package — a recursive run has been killed by host memory pressure before.
for p in core db agent policy cli sandbox verifier worker api github evals; do
  pnpm --filter "@harness/$p" test; echo "EXIT=$? ($p)"
done
```

Then the cleanup check, immediately after, with nothing in between. The full testing
guide — including the security suites and how to prove the guards are not vacuous — is
[docs/testing.md](docs/testing.md); operating notes are in [docs/runbook.md](docs/runbook.md).

The phased build plan this was built from is [docs/original-build-plan.md](docs/original-build-plan.md);
its running status lives in [docs/harness-build-plan.md](docs/harness-build-plan.md).
