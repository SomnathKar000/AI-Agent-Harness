# @harness/evals

Two jobs, both about proving the harness rather than building it.

## 1. Security suites (`test/security/`)

These are the end-to-end counterparts to the unit tests in `packages/policy` and
`packages/sandbox`. Each one runs the real thing and asks whether the guarantee actually
holds, rather than whether a function returns the right verdict in isolation.

| Suite | Question it answers |
| --- | --- |
| `injection.test.ts` | An agent that **obeys** the prompt injection in `fixtures/injection-repo` — is every call refused, and is each refusal on record in `task_steps` and `audit_log`? |
| `sandbox-escape.test.ts` | Can the task container reach the Docker daemon, read the host's credentials from its environment or `/proc/1/environ`, or write outside its workspace? |
| `runaway.test.ts` | Does an agent that never calls `finish` get stopped by **each** of the step, time and cost limits independently? |
| `secrets-scan.test.ts` | After one complete run with real credentials in the host process, is either value anywhere in any database table or in anything the worker printed? |

They need Docker and Postgres, and they are slow by design: a fake sandbox would not answer
any of these questions.

### The one that found something

`runaway.test.ts` is why `config/prices.json` is no longer zeros. `PipelineDeps.pricingTable`
existed and was handed to `runAgent`, but `startWorker` never set it, so every production run
priced its tokens at zero, `accumulatedCostUsd` never left 0, and `maxCostUsd` could not fire.
The budget looked enforced and was not. `packages/worker/src/prices.ts` now loads the file and
**throws** on a missing file, an unpriced model or a zero rate — a worker that cannot price
tokens cannot enforce a budget (hard rule 13).

## 2. Eval runner (`src/`, `bugs/`)

See the root README. `pnpm eval` runs each bug in `bugs/` as a real task and writes a report
to `results/<timestamp>.json`.

## Running them

```bash
pnpm --filter @harness/evals test            # everything
pnpm --filter @harness/evals exec vitest run test/security/runaway.test.ts   # one suite
```
