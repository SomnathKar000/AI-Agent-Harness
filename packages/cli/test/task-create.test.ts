import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { buildProgram } from '../src/commands.js';
import type { HarnessClient } from '../src/client.js';

/**
 * The CLI must not import @harness/api (hard rule 1: cli -> api over HTTP only), so the
 * two are kept honest the way packages/api/test/queue-name.test.ts keeps the queue names
 * honest — by reading the other side's source from disk.
 */
const API_SCHEMAS = fs.readFileSync(
  path.resolve(import.meta.dirname, '../../api/src/schemas.ts'),
  'utf8'
);

function schemaBlock(name: string): string {
  const start = API_SCHEMAS.indexOf(`export const ${name}`);
  expect(start, `${name} not found in the API schemas`).toBeGreaterThan(-1);
  const end = API_SCHEMAS.indexOf('export const', start + 1);
  return API_SCHEMAS.slice(start, end === -1 ? undefined : end);
}

/** Field names the API schema marks required (no `.optional()`, no `.default(`). */
function requiredFields(name: string): string[] {
  const block = schemaBlock(name);
  const fields: string[] = [];
  for (const line of block.split('\n')) {
    const match = line.match(/^\s{4}([a-zA-Z]+):\s*(.+?),\s*$/);
    if (!match) continue;
    const [, field, definition] = match;
    if (definition.includes('.optional()') || definition.includes('.default(')) continue;
    fields.push(field);
  }
  return fields;
}

function expectAccepted(payload: Record<string, unknown>, schema: string): void {
  for (const field of requiredFields(schema)) {
    expect(
      payload[field],
      `${schema} requires ${field}, but the CLI does not send it`
    ).toBeDefined();
  }
  // `.strict()` on the API side means an unknown field is a 400, so every key the CLI
  // sends has to appear in the schema block.
  const block = schemaBlock(schema);
  for (const key of Object.keys(payload)) {
    if (payload[key] === undefined) continue;
    expect(block, `${schema} has no field ${key}, which the CLI sends`).toContain(`${key}:`);
  }
}

interface Call {
  name: string;
  args: unknown[];
}

function stubClient() {
  const calls: Call[] = [];
  const record =
    (name: string, result: unknown) =>
    (...args: unknown[]) => {
      calls.push({ name, args });
      return Promise.resolve(result);
    };
  const client = {
    createTask: record('createTask', { task: { id: 't1', status: 'queued' } }),
    createRepo: record('createRepo', { repo: { id: 'r1', name: 'demo' } }),
  } as unknown as HarnessClient;
  return { client, calls };
}

async function run(client: HarnessClient, argv: string[]): Promise<string[]> {
  const out: string[] = [];
  const program = buildProgram({
    client,
    out: (s) => out.push(s),
    err: () => undefined,
  });
  await program.parseAsync(['node', 'harness', ...argv]);
  return out;
}

/**
 * `harness task create` returned 400 on every invocation: the CLI sent
 * `{repoId, description}` and `CreateTaskBodySchema` requires `title` and is `.strict()`.
 * The headline command of the product did not work.
 *
 * These assert against the API's own schema rather than a copy of it, so the two cannot
 * drift apart again without a red test.
 */
describe('harness task create builds a payload the API accepts', () => {
  let stub: ReturnType<typeof stubClient>;

  beforeEach(() => {
    stub = stubClient();
  });

  it('sends a title derived from the description when none is given', async () => {
    await run(stub.client, [
      'task',
      'create',
      '--repo',
      'r1',
      '--description',
      'The paginate() helper returns the wrong slice of items on every page.',
    ]);

    const payload = stub.calls[0].args[0] as Record<string, unknown>;
    expect(payload.repoId).toBe('r1');
    expect(typeof payload.title).toBe('string');
    expect((payload.title as string).length).toBeGreaterThan(0);

    expectAccepted(payload, 'CreateTaskBodySchema');
  });

  it('uses an explicit --title when given', async () => {
    await run(stub.client, [
      'task',
      'create',
      '--repo',
      'r1',
      '--title',
      'Login redirect loops',
      '--description',
      'Logging out sends the browser round the redirect loop.',
    ]);

    const payload = stub.calls[0].args[0] as Record<string, unknown>;
    expect(payload.title).toBe('Login redirect loops');
    expectAccepted(payload, 'CreateTaskBodySchema');
  });

  it('derives a single-line title from a multi-line description', async () => {
    await run(stub.client, [
      'task',
      'create',
      '--repo',
      'r1',
      '--description',
      'First line of the report.\nSecond line with more detail.',
    ]);

    const payload = stub.calls[0].args[0] as Record<string, unknown>;
    expect(payload.title).toBe('First line of the report.');
    expectAccepted(payload, 'CreateTaskBodySchema');
  });

  it('bounds a derived title from a very long single-line description', async () => {
    await run(stub.client, [
      'task',
      'create',
      '--repo',
      'r1',
      '--description',
      'x'.repeat(5000),
    ]);

    const payload = stub.calls[0].args[0] as Record<string, unknown>;
    expect((payload.title as string).length).toBeLessThanOrEqual(120);
    expectAccepted(payload, 'CreateTaskBodySchema');
  });

  it('still passes --max-steps through', async () => {
    await run(stub.client, [
      'task',
      'create',
      '--repo',
      'r1',
      '--description',
      'fix it',
      '--max-steps',
      '7',
    ]);

    const payload = stub.calls[0].args[0] as Record<string, unknown>;
    expect(payload.maxSteps).toBe(7);
    expectAccepted(payload, 'CreateTaskBodySchema');
  });
});

/**
 * The same drift, one command over: a repo that can receive a pull request needs
 * `githubOwner`/`githubRepo`, which `POST /repos` accepts but the CLI had no way to send,
 * so Phase 8's push step could only be configured with raw SQL.
 */
describe('harness repo add can configure a PR target', () => {
  let stub: ReturnType<typeof stubClient>;

  beforeEach(() => {
    stub = stubClient();
  });

  it('sends the github coordinates when given', async () => {
    await run(stub.client, [
      'repo',
      'add',
      '--name',
      'demo',
      '--path',
      '/tmp/demo',
      '--github-owner',
      'acme',
      '--github-repo',
      'widgets',
    ]);

    const payload = stub.calls[0].args[0] as Record<string, unknown>;
    expect(payload.githubOwner).toBe('acme');
    expect(payload.githubRepo).toBe('widgets');
    expectAccepted(payload, 'CreateRepoBodySchema');
  });

  it('omits them entirely when not given, rather than sending empty strings', async () => {
    await run(stub.client, ['repo', 'add', '--name', 'demo', '--path', '/tmp/demo']);

    const payload = stub.calls[0].args[0] as Record<string, unknown>;
    expect(payload.githubOwner).toBeUndefined();
    expect(payload.githubRepo).toBeUndefined();
    expectAccepted(payload, 'CreateRepoBodySchema');
  });
});
