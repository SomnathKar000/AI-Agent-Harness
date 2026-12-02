# Testing the HTTP API directly

The API is the only thing the CLI and the dashboard talk to, so driving it by hand is the
most direct way to see what the harness does. Every response shape below was captured from a
running instance, not written from the source.

`curl` examples are given, but the probes here used Node's `fetch` so they can print parsed
JSON — use whichever you prefer.

## Start it

```bash
export HARNESS_TOKEN=local-demo-token-0123456789   # 16+ chars, or it refuses to start
pnpm -r build
pnpm exec tsx scripts/run-api.ts                   # 127.0.0.1:3017
```

The host is a constant — there is no environment variable that binds it to a public
interface. `HARNESS_PORT` changes the port.

## Authentication

One shared bearer token on every route, checked by an instance-wide hook so a route added
later cannot forget it.

```bash
curl -s -H "authorization: Bearer $HARNESS_TOKEN" http://127.0.0.1:3017/tasks
```

Verified:

```text
GET /tasks  (with token) -> 200
GET /tasks  (no token)   -> 401 {"error":"unauthorized"}
```

The rejected value is never echoed back or logged.

---

## The surface

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/repos` | list registered repositories |
| `GET` | `/repos/:id` | one repository |
| `POST` | `/repos` | register a repository |
| `GET` | `/tasks` | list tasks (`?status=`, `?limit=`) |
| `GET` | `/tasks/:id` | task with steps, verifications, approvals and cost |
| `POST` | `/tasks` | create and enqueue a task |
| `POST` | `/tasks/:id/cancel` | cancel a live task |
| `POST` | `/tasks/:id/retry` | re-queue a failed task, `attempt + 1` |
| `GET` | `/tasks/:id/logs` | SSE stream of steps and status changes |
| `GET` | `/approvals` | list approvals (`?status=`, `?taskId=`) |
| `POST` | `/approvals/:id/decide` | approve or reject |

There is **no diff endpoint** — the diff is not stored anywhere the API can read. Use
`git -C <repo> show harness/<taskId>`.

---

## Register a repository

```bash
curl -s -X POST http://127.0.0.1:3017/repos \
  -H "authorization: Bearer $HARNESS_TOKEN" -H 'content-type: application/json' \
  -d '{
    "name": "demo",
    "localPath": "/absolute/path/to/clone",
    "defaultBranch": "main",
    "testCommand": "pnpm test",
    "installCommand": "pnpm install",
    "githubOwner": "you",
    "githubRepo": "repo"
  }'
```

`201` with `{ repo }`. `name` and `localPath` are required; everything else is optional, and
the schema is **strict** — an unknown field is a 400 and an empty string is not the same as
omitting the field. The two GitHub fields are only needed for the push step.

Returned repo fields:

```text
id, name, localPath, githubOwner, githubRepo, defaultBranch,
testCommand, lintCommand, typecheckCommand, installCommand, createdAt, updatedAt
```

## Create a task

```bash
curl -s -X POST http://127.0.0.1:3017/tasks \
  -H "authorization: Bearer $HARNESS_TOKEN" -H 'content-type: application/json' \
  -d '{
    "repoId": "<repoId>",
    "title": "Login redirect loops after logout",
    "description": "Logging out sends the browser round the redirect loop. Fix it so the tests pass, then call finish."
  }'
```

`201` with `{ task }`. **`title` is required** — this is the single most common 400:

```text
POST /tasks (no title) -> 400
{"error":"invalid_request","message":"title: Invalid input: expected string, received undefined"}
```

Optional: `maxSteps`, `maxCostUsd`, `maxMinutes`, `type`. The row is written before the job
is enqueued, so a worker can never pick up a job whose task does not exist yet.

## Read a task

```bash
curl -s -H "authorization: Bearer $HARNESS_TOKEN" http://127.0.0.1:3017/tasks/<taskId>
```

Returns five keys, verified:

```text
task, steps, verifications, approvals, cost
cost: {"costUsd":0,"promptTokens":0,"completionTokens":0}
```

`task` carries:

```text
id, repoId, type, title, description, status, branchName, worktreePath, containerId,
attempt, maxSteps, maxCostUsd, maxMinutes, failureReason, prUrl, createdAt, updatedAt
```

Everything in `steps` and `verifications` was masked and truncated on the way into the
database, so nothing here needs sanitising before you print it.

A missing task is a clean 404, not a crash:

```text
GET /tasks/no-such-task -> 404 {"error":"not_found","message":"task not found"}
```

## Watch a task live

```bash
curl -N -H "authorization: Bearer $HARNESS_TOKEN" \
  http://127.0.0.1:3017/tasks/<taskId>/logs
```

`200 text/event-stream`. Verified first frame:

```text
event: status
data: {"taskId":"5fac0e08-…","status":"queued"}
```

Events are `status`, `step` and `error`. The server polls Postgres rather than using
LISTEN/NOTIFY, which keeps the source of truth singular. The stream **ends on its own** when
the task reaches a terminal state or `awaiting_approval` — that is by design, not a dropped
connection.

Note for browser clients: `EventSource` cannot send an `Authorization` header, so it cannot
be used here. The dashboard reads this with `fetch` and parses the framing itself.

## Cancel and retry

```bash
curl -s -X POST -H "authorization: Bearer $HARNESS_TOKEN" \
  http://127.0.0.1:3017/tasks/<taskId>/cancel

curl -s -X POST -H "authorization: Bearer $HARNESS_TOKEN" \
  http://127.0.0.1:3017/tasks/<taskId>/retry
```

Cancel refuses a task that is already terminal (`409`). Retry only accepts `failed` (`409`
otherwise) and increments `attempt`.

## Approvals — the interesting one

```bash
curl -s -H "authorization: Bearer $HARNESS_TOKEN" \
  'http://127.0.0.1:3017/approvals?status=pending'
```

Two kinds matter:

- **`tool_call`** — the policy returned `ask` mid-run and the agent loop is blocked on your
  answer. Approve and the call runs; reject and the agent gets a denial and continues.
- **`final_diff`** — verification passed and the task is parked in `awaiting_approval`.

```bash
curl -s -X POST http://127.0.0.1:3017/approvals/<approvalId>/decide \
  -H "authorization: Bearer $HARNESS_TOKEN" -H 'content-type: application/json' \
  -d '{"approved": true, "note": "looks right"}'
```

Deciding a **`final_diff`** is the authorisation for a push. Approving moves the task
`awaiting_approval → pushing` and enqueues a push job; rejecting moves it to `failed` with
your note as the reason. Both write an `audit_log` row with actor `human`.

A second decision on the same approval is a `409`. A decision on a task that is not in
`awaiting_approval` is still recorded but moves nothing — a queued or failed task has no
diff to push.

## Error format

Every error is the same shape, so a client can branch on `error`:

```json
{ "error": "not_found", "message": "task not found" }
```

| Status | `error` | When |
| --- | --- | --- |
| 400 | `invalid_request` | schema rejected the body, query or params |
| 401 | `unauthorized` | missing or wrong bearer token |
| 404 | `not_found` | no such task, repo or approval |
| 409 | `conflict` | illegal transition, or a second decision |
| 503 | `queue_unavailable` | the push could not be enqueued; the task is failed, not stranded |

## A full pass with no agent

This exercises everything except the agent itself, and costs nothing. Save as `api-tour.mjs`:

```js
const token = process.env.HARNESS_TOKEN;
const base = 'http://127.0.0.1:3017';
const auth = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
const call = async (method, path, body) => {
  const r = await fetch(base + path, {
    method, headers: auth, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  console.log(method, path, '->', r.status);
  return text ? JSON.parse(text) : null;
};

const { repo } = await call('POST', '/repos', {
  name: 'api-tour', localPath: process.cwd() + '/fixtures/buggy-repo',
  defaultBranch: 'main', testCommand: 'pnpm test',
});
const { task } = await call('POST', '/tasks', {
  repoId: repo.id, title: 'API tour', description: 'Seeded by the API tour script.',
});
await call('GET', `/tasks/${task.id}`);
await call('POST', `/tasks/${task.id}/cancel`);
await call('GET', '/approvals?status=pending');
await call('GET', '/tasks/no-such-task');          // expect 404
await call('POST', '/tasks', { repoId: repo.id, description: 'no title' }); // expect 400
```

Expected: `201, 201, 200, 200, 200, 404, 400`. The last two are the point — the API fails
loudly on a bad request rather than guessing.

## Cleaning up

```bash
psql "postgres://harness:harness_password@127.0.0.1:5433/harness" \
  -c "delete from repos where name in ('api-tour','demo');"   -- tasks cascade
```
