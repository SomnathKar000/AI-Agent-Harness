# Testing the dashboard

Two levels. **Level 1 needs no Anthropic key and costs nothing** — it proves every screen
against real API data. Level 2 is a full agent run.

Every command below was run on this machine; the output quoted is what it actually printed.
What was **not** done is the part only you can do: look at the screens in a browser.

---

## Level 1 — the screens, without spending anything (~5 minutes)

### 1. Infrastructure

```bash
cd "/Users/somnathkar/Desktop/Projects/Active Projects/AI Agent Harness"
git switch phase-10-web-dashboard

docker compose up -d                        # Postgres :5433, Redis :6379
pnpm install
pnpm -r build
pnpm exec tsx packages/db/src/migrate.ts
```

### 2. Two terminals

**Terminal 1 — the API.** Pick any token of 16+ characters; the API refuses to start without
one.

```bash
export HARNESS_TOKEN=local-demo-token-0123456789
pnpm exec tsx scripts/run-api.ts
```

**Terminal 2 — the dashboard.**

```bash
pnpm --filter @harness/web dev
```

Verified output:

```text
  VITE v7.3.8  ready in 302 ms
  ➜  Local:   http://127.0.0.1:5173/
```

The worker is **not** needed for Level 1. Without it a task simply stays `queued`, which is
exactly what you want to look at.

### 3. Open it

<http://127.0.0.1:5173/>

It asks for the token first. Paste the same `HARNESS_TOKEN`. It is kept for this tab only —
close the tab and it is gone.

### 4. Give it something to show

If your database is empty, seed a repo and a task through the API. Save as `seed.mjs` and
run `node seed.mjs`:

```js
const token = 'local-demo-token-0123456789';
const web = 'http://127.0.0.1:5173';
const auth = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };

const { repo } = await (await fetch(web + '/api/repos', {
  method: 'POST', headers: auth,
  body: JSON.stringify({
    name: 'demo-dashboard',
    localPath: process.cwd() + '/fixtures/buggy-repo',
    defaultBranch: 'main',
    testCommand: 'pnpm test',
  }),
})).json();

const { task } = await (await fetch(web + '/api/tasks', {
  method: 'POST', headers: auth,
  body: JSON.stringify({
    repoId: repo.id,
    title: 'Dashboard smoke test',
    description: 'Seeded so the dashboard has a row to render.',
  }),
})).json();

console.log('task', task.id, task.status);
```

Or use the CLI, which does the same thing:

```bash
export HARNESS_TOKEN=local-demo-token-0123456789
alias harness='node "'"$PWD"'/packages/cli/dist/cli.js"'
harness repo add --name demo --path "$PWD/fixtures/buggy-repo" --test-command "pnpm test"
harness task create --repo <repoId> --description "Dashboard smoke test"
```

### 5. What to check on each screen

| Screen | What should be true |
| --- | --- |
| **Tasks** (`/tasks`) | a row per task, status badge coloured by state, the filter narrows the list, **Refresh** re-queries |
| **Task detail** (click an id) | the live log pane connects and prints `[status] queued`; cost and step count shown; **Cancel** offered for a live task and **not** for `done`/`cancelled`; a failed task shows its reason |
| **Approvals** | empty says "Nothing waiting"; with a pending approval you get a note box, **Approve** and **Reject** |
| **Repos** | the repos table; **Add repo** opens a form; the two GitHub fields are optional |

**Cancel is the easiest end-to-end proof:** open a `queued` task, press Cancel, and the badge
turns `cancelled`. That round-trips browser → proxy → API → Postgres and back.

### 6. Three things worth deliberately breaking

They tell you the security properties are real, not decorative:

1. **Press "Forget token"** — every screen stops working until you re-enter it. Nothing is
   cached behind your back.
2. **Open the browser devtools → Application → Local Storage.** It is empty. The token is in
   **Session** storage, so it dies with the tab. Checked in code by
   `apps/web/test/guard.test.ts`.
3. **Hit the API through the proxy without the header:**
   ```bash
   node -e "fetch('http://127.0.0.1:5173/api/tasks').then(r => console.log(r.status))"
   ```
   Verified: prints `401`. The proxy forwards; it does not authenticate for you.

### What I verified for you

Run through the Vite proxy, not against the API directly, so the whole browser path is
covered:

```text
GET /            -> 200 (app shell present)
GET /api/tasks   -> 200
GET /api/tasks   -> 401 (no token: must be 401)
POST /api/repos  -> 201
POST /api/tasks  -> 201
seeded task      -> 5fac0e08-…-4a5d9fceeb03 queued
tasks visible    -> 10
GET .../logs     -> 200 text/event-stream
first SSE frame  -> "event: status\ndata: {\"taskId\":\"5fac0e08-…\",\"sta…
```

The last two lines matter most: the log stream really is `text/event-stream`, and the first
frame really is a status event — which is what the dashboard's hand-rolled SSE reader
consumes, because `EventSource` cannot send the bearer header.

---

## Level 2 — a real agent run (needs a key, spends money)

Everything above, plus:

```bash
pnpm docker:build       # harness-sandbox:latest — the agent's container
pnpm fixtures:setup     # a repo with a real bug in it
```

**Terminal 3 — the worker.** This is the only process that ever sees the keys.

```bash
export ANTHROPIC_API_KEY=sk-ant-...
export GITHUB_TOKEN=github_pat_...     # only if you want the PR step
pnpm exec tsx scripts/run-worker.ts
```

Then create a task against `fixtures/buggy-repo` (a genuine off-by-one in `src/paginate.ts`)
and watch the task detail screen. You should see, in order:

```text
queued → running → verifying → awaiting_approval
```

with the log pane filling as the agent reads files, edits, and runs the tests. When it
reaches `awaiting_approval`, go to **Approvals** and approve — the task moves to `pushing`
and, with GitHub configured, to `done` with a PR link on the detail screen.

Without `GITHUB_TOKEN` it fails at `pushing` with a named reason and keeps the branch. That
is the designed fail-closed behaviour, not a bug.

---

## What the dashboard does not do

- **No diff viewer.** The diff is not stored anywhere the API can read — only `diffStats`.
  Use `harness task show <id>` or `git -C <repo> show harness/<taskId>` to read the actual
  change. `apps/web/README.md` explains what adding one would take.
- **No eval history chart.** Eval results are files on disk, not rows.
- **No login.** There is no user and no session — just the shared token.

## Cleaning up

```bash
# stop the dev server and the API with Ctrl-C, then, to remove the seeded rows:
psql "postgres://harness:harness_password@127.0.0.1:5433/harness" \
  -c "delete from repos where name = 'demo-dashboard';"   -- tasks cascade
```

## If it does not work

| Symptom | Cause |
| --- | --- |
| Token box keeps coming back | the token you pasted is not the one the API started with |
| Every screen shows an error | the API is not running, or not on 3017 — set `HARNESS_URL` for the proxy |
| Log pane says "waiting for events…" forever | normal for a `queued` task with no worker; the stream only emits on change |
| `POST /api/tasks` returns 400 | the API requires `title`; the CLI fills it from the description |
| Task never leaves `queued` | no worker running — that is Level 2 |
