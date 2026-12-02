# @harness/web

The operator dashboard. Vue 3 + Vite + Pinia + Tailwind, talking to the existing API over
HTTP and nothing else.

```bash
pnpm --filter @harness/web dev     # http://127.0.0.1:5173
pnpm --filter @harness/web build
pnpm --filter @harness/web test
```

The dev server proxies `/api` to `http://127.0.0.1:3017` (override with `HARNESS_URL`), so
the browser is always same-origin and **no CORS configuration was added to the API**.

## Screens

| Route | What it does |
| --- | --- |
| `/tasks` | every task, filterable by status |
| `/tasks/:id` | live log, verification results, cost, approvals; cancel and retry |
| `/approvals` | the inbox — approve or reject with a note |
| `/repos` | registered repos, and a form to add one |

## The token

The API is local-only by construction: it binds to `127.0.0.1` by constant and its bearer
token is, in its own words, "a thin shared secret, not an authentication system". The
dashboard inherits that, so **it is a local tool too** — do not expose it.

You type the token once. It is kept in `sessionStorage`, so it dies with the tab, and it is
attached to requests in exactly one module (`src/api/client.ts`). `test/guard.test.ts`
enforces all three of those: one module touches `Authorization`, nothing touches
`localStorage`, and nothing calls `console.*`.

## Why the log stream is hand-rolled

`EventSource` cannot send an `Authorization` header, and every route is behind the bearer
hook. Putting the token in the query string instead would write it into access logs and
browser history. So `src/api/sse.ts` reads `GET /tasks/:id/logs` with `fetch` and parses the
SSE framing itself — which means chunk boundaries are this app's problem, and the tests
cover a frame split mid-field and mid-multi-byte-character.

## What it does not have

- **A diff viewer.** The diff is not anywhere the API can reach: there is no `/tasks/:id/diff`
  route and no diff text in `tasks`, `approvals` or `verifications` — only `diffStats`. The
  diff exists solely as commits on the kept `harness/<taskId>` branch, and the API may not
  run git (hard rule 1). Giving it one means having the worker put the masked, truncated diff
  into the `final_diff` approval payload it already writes; that is a worker change and so a
  separate piece of work.
- **An eval history chart.** Eval results are JSON files on disk, not rows, and nothing
  serves them.
- **Any login.** There is no user and no session on the server. That is productization.
