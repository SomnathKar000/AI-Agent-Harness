# Phase 8: testing against a real GitHub repository

Everything in the automated suite uses a mocked Octokit and a local bare repo standing in for
`origin` (`packages/worker/test/push.integration.test.ts`). No test in this repo has ever
talked to github.com, so **a real PR is UNVERIFIED until you run these steps.**

## 1. A token with the smallest useful scope

Create a **fine-grained** personal access token, scoped to the one test repository:

- Repository access: **only select repositories** → your test repo
- Permissions: **Contents: read and write**, **Pull requests: read and write**
- Nothing else. No `workflow`, no org permissions.

Put it in `.env` as `GITHUB_TOKEN=...`. It is read once, by the worker process
(`loadWorkerConfig`), and handed to git through the child environment and to Octokit in
memory. It is never written to the database, never logged, and never passed into a container.

## 2. A repository registered with its GitHub coordinates

The push step fails the task if `github_owner` or `github_repo` is missing, so set both:

```bash
harness repo add --name demo --path /abs/path/to/local/clone --branch main \
  --test-command "pnpm test"
# then set github_owner / github_repo on the row (the CLI does not take them yet):
psql "$DATABASE_ADMIN_URL" -c \
  "update repos set github_owner='<you>', github_repo='<repo>' where name='demo';"
```

The local clone must have an `origin` remote pointing at that GitHub repository, over HTTPS
(the harness runs git with `core.sshCommand=/bin/false`).

## 3. The run

There is no `start` script yet; run the two entry points directly (`startApi()` in
`packages/api/src/start.ts`, `startWorker()` in `packages/worker/src/worker.ts`), for example:

```bash
pnpm tsx -e "import('./packages/api/src/start.js').then(m => m.startApi())"
pnpm tsx -e "import('./packages/worker/src/worker.js').then(m => m.startWorker())"
# the worker process is the one that needs GITHUB_TOKEN in its environment

harness task create --repo <repoId> --description "…"
harness logs <taskId>
harness task show <taskId>            # waits in awaiting_approval
harness approvals list
harness approve <approvalId> --note "looks right"
harness task show <taskId>            # status done, prUrl populated
```

## 4. What to check on GitHub

- A PR exists from `harness/<taskId>` into the repo default branch.
- It carries the `ai-generated` label (created on the repo if it was not there).
- The body has Summary, Root cause, Changes, Tests, a Verification table, Cost and the task id.
- Nothing was merged. Branch protection is untouched.

## 5. The refusal, by hand

```bash
psql "$DATABASE_ADMIN_URL" -c "update tasks set branch_name='main' where id='<taskId>';"
```

Re-approve: the task must end `failed` with a reason naming the refused branch, and the
remote default branch must be untouched. This is the same check
`packages/worker/test/push.integration.test.ts` makes against a local bare repo.

## 6. Afterwards

- Close the PR and delete the remote branch.
- Revoke the token if it was created only for this.
