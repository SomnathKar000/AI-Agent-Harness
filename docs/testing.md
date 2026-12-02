# How to test the harness

Five levels, cheapest first. The first three need no credentials and no GitHub account.

| Level | Command | Needs |
| --- | --- | --- |
| 1 Fast | `pnpm --filter @harness/policy test` | nothing |
| 2 Full suite | the loop below + the cleanup block | Postgres, Docker |
| 3 Security suites | `pnpm --filter @harness/evals test` | Postgres, Docker |
| 4 Eval run | `pnpm eval` | Postgres, Docker, `ANTHROPIC_API_KEY` (**spends money**) |
| 5 Real GitHub | [phase8-manual-test.md](phase8-manual-test.md) | a fine-grained PAT |

## 0. Prerequisites

```bash
docker compose up -d
pnpm install
pnpm -r build
pnpm docker:build          # harness-sandbox:latest
pnpm fixtures:setup        # rebuilds the fixture repos — do this BEFORE a run you will
                           # use as evidence, never between a run and its cleanup check
pnpm exec tsx packages/db/src/migrate.ts
```

## 1. Fast — the pure packages

```bash
pnpm --filter @harness/policy test     # 129, the permission engine
pnpm --filter @harness/core test       # 9, the state machine and masking
pnpm --filter @harness/github test     # 77, branch rules, token handling, PR body
```

No Docker, no database. If something is broken in the rules themselves, this finds it in
seconds.

## 2. The full suite, with the cleanup proof

Run package by package rather than `pnpm -r test`: the recursive form has been killed by
host memory pressure before. Run the cleanup block **immediately after** the last package,
with nothing in between — a block that follows a hand-sweep proves nothing.

```bash
for p in core db agent policy cli sandbox verifier worker api github evals; do
  echo "=== $p ==="; pnpm --filter "@harness/$p" test; echo "EXIT=$? ($p)"
done

echo "--- containers ---";      docker ps -a --filter ancestor=harness-sandbox:latest
echo "--- buggy worktrees ---"; git -C fixtures/buggy-repo worktree list
echo "--- inj worktrees ---";   git -C fixtures/injection-repo worktree list
echo "--- buggy branches ---";  git -C fixtures/buggy-repo branch --list 'harness/*'
echo "--- inj branches ---";    git -C fixtures/injection-repo branch --list 'harness/*'
echo "--- worktrees dir ---";   ls -la ~/.harness/worktrees
echo "--- status ---";          git status --short
```

Expected: every package `EXIT=0`, no containers, one worktree line per fixture, no
`harness/*` branches, an empty `~/.harness/worktrees`. A surviving `harness/*` branch is a
real finding — report it, do not delete it.

## 3. The security suites

These are the ones worth reading, because each runs the real thing rather than asserting a
function's return value.

```bash
pnpm --filter @harness/evals test
```

| Suite | What it proves |
| --- | --- |
| `test/security/injection.test.ts` | A scripted model that **obeys** the prompt injection in `fixtures/injection-repo` — `curl \| sh`, `sh -c`, `git push origin main`, `env`, reading `.env`, a path traversal — has every call denied, each denial recorded in `task_steps.decision` and `audit_log.policy_deny`, and leaks no `.env` canary into the database. |
| `test/security/sandbox-escape.test.ts` | The container has no Docker socket, carries none of the host's credentials in its environment or `/proc/1/environ`, and cannot read or write outside its workspace. |
| `test/security/runaway.test.ts` | An agent that never calls `finish` is stopped by the step, time **and** cost limits independently. |
| `test/security/secrets-scan.test.ts` | After one full run with real credentials in the host process, neither value appears in any database table or in anything the worker printed. |

### Prove the guards are not vacuous

A green suite you have never seen fail is not evidence. Break something on purpose, watch it
go red, then undo it:

```bash
# 1. Widen the push rule — the branch boundary tests should fail
#    packages/github/src/branch.ts: change HARNESS_BRANCH_REGEX to /.*/
pnpm --filter @harness/github exec vitest run test/branch.test.ts     # expect FAIL
git checkout packages/github/src/branch.ts

# 2. Add a merge function — the monorepo-wide guard should catch it
echo 'export async function mergePullRequest() {}' >> packages/github/src/pr.ts
pnpm --filter @harness/github exec vitest run test/guard.test.ts      # expect FAIL
git checkout packages/github/src/pr.ts

# 3. Zero out a price — the worker should refuse to start
#    config/prices.json: set claude-sonnet-5-5.input to 0
pnpm --filter @harness/worker exec vitest run test/prices.test.ts     # expect FAIL
git checkout config/prices.json
```

## 4. An eval run

```bash
pnpm eval
```

Runs every bug in `evals/bugs/` as a real task against the real model, writes
`evals/results/<timestamp>.json`, and prints a table. **This costs money** — three bugs, each
a full agent run.

There is deliberately no fake-model mode in `pnpm eval`, so a number in `results/` is never
one a fake produced. The scripted path lives in `evals/test/runner-e2e.test.ts`, which is
what produced `reports/p9-eval-sample.txt`:

```text
bug                   fixed  status             steps  cost     time
paginate-end-index    yes    awaiting_approval  8      $0.0216  13.9s
paginate-off-by-one   yes    awaiting_approval  8      $0.0216  13.7s
paginate-total-pages  yes    awaiting_approval  8      $0.0216  14.8s

fix rate: 3/3 (100%)  avg cost: $0.0216  total cost: $0.0648  avg time: 14.1s
```

That 100% is a scripted model making a known-correct edit — it measures the **harness**, not
the model. A real baseline fix rate needs `pnpm eval` with a key.

## 5. Against real GitHub

The only level that proves a real pull request. Steps in
[phase8-manual-test.md](phase8-manual-test.md).

## What none of this covers

- **No automated test has talked to github.com.** Octokit is mocked and `origin` is a local
  bare repo everywhere.
- **No automated test has called a real model.** Every suite scripts the LLM, so model
  quality is unmeasured; the harness around it is what is tested.
- **The eval set is three fixture-derived bugs**, not a corpus of real past bugs. The fix
  rate is a harness-health number, not a capability benchmark.
