import { describe, it, expect, beforeEach } from 'vitest';
import {
  HarnessClient,
  ApiError,
  UnauthorizedError,
  MissingTokenError,
  memoryTokenStore,
} from '../src/api/client';
import type { TokenStore } from '../src/api/client';

const TOKEN = 'tok-SUPERSECRET-0123456789abcdef';

interface Recorded {
  url: string;
  init: RequestInit;
}

function stubFetch(
  responder: (url: string, init: RequestInit) => Response | Promise<Response>
): { fetchImpl: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    return await responder(String(input), init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function clientWith(
  fetchImpl: typeof fetch,
  store: TokenStore = memoryTokenStore(TOKEN)
): HarnessClient {
  return new HarnessClient({ baseUrl: '/api', tokenStore: store, fetchImpl });
}

describe('HarnessClient attaches the token', () => {
  it('sends it as a bearer header on every request', async () => {
    const { fetchImpl, calls } = stubFetch(() => json({ tasks: [] }));
    await clientWith(fetchImpl).listTasks();

    expect(calls.length).toBe(1);
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it.each([
    ['listTasks', (c: HarnessClient) => c.listTasks()],
    ['getTask', (c: HarnessClient) => c.getTask('t1')],
    ['listRepos', (c: HarnessClient) => c.listRepos()],
    ['listApprovals', (c: HarnessClient) => c.listApprovals()],
    ['cancelTask', (c: HarnessClient) => c.cancelTask('t1')],
    ['retryTask', (c: HarnessClient) => c.retryTask('t1')],
  ])('%s is authenticated too — no route may be reached unauthenticated', async (_n, call) => {
    const { fetchImpl, calls } = stubFetch(() => json({ tasks: [], repos: [], approvals: [], task: {} }));
    await call(clientWith(fetchImpl));
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  it('refuses to send a request at all when no token is set (fails closed)', async () => {
    const { fetchImpl, calls } = stubFetch(() => json({ tasks: [] }));
    const client = clientWith(fetchImpl, memoryTokenStore(null));

    await expect(client.listTasks()).rejects.toBeInstanceOf(MissingTokenError);
    // The point: an unauthenticated request was never made.
    expect(calls).toEqual([]);
  });
});

describe('HarnessClient never leaks the token', () => {
  it('keeps it out of a failed-request error', async () => {
    const { fetchImpl } = stubFetch(() => json({ error: 'boom' }, 500));
    const caught = await clientWith(fetchImpl)
      .listTasks()
      .catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(ApiError);
    const text = `${(caught as Error).message}\n${String((caught as Error).stack)}`;
    expect(text).not.toContain(TOKEN);
  });

  it('keeps it out of the error when the server echoes it back', async () => {
    // A proxy or a confused server reflecting the header is not an excuse to print it.
    const { fetchImpl } = stubFetch(() => json({ error: `bad token ${TOKEN}` }, 400));
    const caught = await clientWith(fetchImpl)
      .listTasks()
      .catch((e: unknown) => e);

    expect((caught as Error).message).not.toContain(TOKEN);
    expect((caught as Error).message).toContain('[REDACTED]');
  });

  it('keeps it out of the URL', async () => {
    const { fetchImpl, calls } = stubFetch(() => json({ tasks: [] }));
    await clientWith(fetchImpl).listTasks({ status: 'queued' });
    expect(calls[0].url).not.toContain(TOKEN);
  });
});

describe('HarnessClient maps failures to typed errors', () => {
  it('turns 401 into UnauthorizedError, so the UI can ask for a new token', async () => {
    const { fetchImpl } = stubFetch(() => json({ error: 'unauthorized' }, 401));
    const caught = await clientWith(fetchImpl)
      .listTasks()
      .catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(UnauthorizedError);
    expect((caught as ApiError).status).toBe(401);
  });

  it.each([
    [400, 'bad_request'],
    [404, 'not_found'],
    [409, 'conflict'],
    [500, 'internal_error'],
  ])('turns %i into an ApiError carrying the status', async (status, code) => {
    const { fetchImpl } = stubFetch(() => json({ error: code }, status));
    const caught = await clientWith(fetchImpl)
      .getTask('t1')
      .catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(status);
    expect(caught).not.toBeInstanceOf(UnauthorizedError);
  });

  it('does not treat a non-JSON error body as a crash', async () => {
    const { fetchImpl } = stubFetch(
      () => new Response('<html>502 Bad Gateway</html>', { status: 502 })
    );
    const caught = await clientWith(fetchImpl)
      .listTasks()
      .catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(502);
  });
});

describe('HarnessClient builds the requests the API expects', () => {
  it('passes list filters as query parameters', async () => {
    const { fetchImpl, calls } = stubFetch(() => json({ tasks: [] }));
    await clientWith(fetchImpl).listTasks({ status: 'running', limit: 10 });

    expect(calls[0].url).toContain('status=running');
    expect(calls[0].url).toContain('limit=10');
  });

  it('omits filters that were not given, rather than sending empty ones', async () => {
    const { fetchImpl, calls } = stubFetch(() => json({ tasks: [] }));
    await clientWith(fetchImpl).listTasks({});
    expect(calls[0].url).not.toContain('status=');
  });

  it('posts a decision with the note', async () => {
    const { fetchImpl, calls } = stubFetch(() => json({ approval: { id: 'a1' } }));
    await clientWith(fetchImpl).decideApproval('a1', true, 'looks right');

    expect(calls[0].url).toContain('/approvals/a1/decide');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      approved: true,
      note: 'looks right',
    });
  });

  it('omits the note when there is none, because the API schema is strict', async () => {
    const { fetchImpl, calls } = stubFetch(() => json({ approval: { id: 'a1' } }));
    await clientWith(fetchImpl).decideApproval('a1', false);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ approved: false });
  });

  it('encodes ids that would otherwise break the path', async () => {
    const { fetchImpl, calls } = stubFetch(() => json({ task: {} }));
    await clientWith(fetchImpl).getTask('weird/../id');
    expect(calls[0].url).not.toContain('weird/../id');
    expect(calls[0].url).toContain(encodeURIComponent('weird/../id'));
  });
});

describe('the session token store', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('round-trips a token through sessionStorage, not localStorage', async () => {
    const { sessionTokenStore } = await import('../src/api/client');
    const store = sessionTokenStore();
    store.set(TOKEN);

    expect(store.get()).toBe(TOKEN);
    // localStorage outlives the tab; the token must not.
    expect(JSON.stringify(localStorage)).not.toContain(TOKEN);
  });

  it('clears', async () => {
    const { sessionTokenStore } = await import('../src/api/client');
    const store = sessionTokenStore();
    store.set(TOKEN);
    store.clear();
    expect(store.get()).toBeNull();
  });

  it('survives storage being unavailable', async () => {
    const { sessionTokenStore } = await import('../src/api/client');
    const store = sessionTokenStore({
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => store.set(TOKEN)).not.toThrow();
    expect(store.get()).toBeNull();
  });
});
