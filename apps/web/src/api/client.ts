/**
 * The only module that knows the bearer token exists.
 *
 * The API puts every route behind an instance-wide bearer hook, so the dashboard holds a
 * credential. Three rules follow, and `test/guard.test.ts` enforces all three: the token is
 * attached here and nowhere else, it never reaches a log or an error message, and it lives
 * in `sessionStorage` so it dies with the tab rather than outliving it in `localStorage`.
 */

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Separated out so the UI can prompt for a new token instead of showing a generic failure. */
export class UnauthorizedError extends ApiError {
  constructor(message: string) {
    super(401, message);
    this.name = 'UnauthorizedError';
  }
}

/** Thrown before any request is made: an unauthenticated call is never worth sending. */
export class MissingTokenError extends Error {
  constructor() {
    super('No API token is set. Enter the token the API was started with.');
    this.name = 'MissingTokenError';
  }
}

export interface TokenStore {
  get(): string | null;
  set(token: string): void;
  clear(): void;
}

/** For tests, and for holding a token that was passed in rather than typed. */
export function memoryTokenStore(initial: string | null = null): TokenStore {
  let token = initial;
  return {
    get: () => token,
    set: (value: string) => {
      token = value;
    },
    clear: () => {
      token = null;
    },
  };
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const STORAGE_KEY = 'harness.token';

/**
 * sessionStorage, deliberately: the token is gone when the tab closes.
 *
 * Every access is wrapped — storage throws in a private window, with site data blocked, and
 * in some embedded webviews. A dashboard that cannot remember a token is usable; one that
 * crashes on load is not.
 */
export function sessionTokenStore(storage?: StorageLike): TokenStore {
  const resolve = (): StorageLike | null => {
    if (storage) return storage;
    try {
      return globalThis.sessionStorage as unknown as StorageLike;
    } catch {
      return null;
    }
  };

  return {
    get(): string | null {
      try {
        return resolve()?.getItem(STORAGE_KEY) ?? null;
      } catch {
        return null;
      }
    },
    set(token: string): void {
      try {
        resolve()?.setItem(STORAGE_KEY, token);
      } catch {
        // Not fatal: the session keeps working, the token just is not remembered.
      }
    },
    clear(): void {
      try {
        resolve()?.removeItem(STORAGE_KEY);
      } catch {
        // as above
      }
    },
  };
}

export interface HarnessClientOptions {
  baseUrl?: string;
  tokenStore: TokenStore;
  fetchImpl?: typeof fetch;
}

export interface ListTasksQuery {
  status?: string;
  limit?: number;
}

export interface ListApprovalsQuery {
  status?: string;
  taskId?: string;
}

type Query = Record<string, string | number | undefined>;

export class HarnessClient {
  private readonly baseUrl: string;
  private readonly tokenStore: TokenStore;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HarnessClientOptions) {
    this.baseUrl = (options.baseUrl ?? '/api').replace(/\/+$/, '');
    this.tokenStore = options.tokenStore;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  hasToken(): boolean {
    const token = this.tokenStore.get();
    return typeof token === 'string' && token.length > 0;
  }

  /** Removes the token from anything about to be shown to a human. */
  scrub(text: string): string {
    const token = this.tokenStore.get();
    if (!token || token.length === 0) return text;
    return text.split(token).join('[REDACTED]');
  }

  private url(path: string, query?: Query): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === '') continue;
      search.set(key, String(value));
    }
    const qs = search.toString();
    return `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`;
  }

  /** Builds the authenticated init, or throws before anything is sent. */
  requestInit(method: string, body?: unknown): RequestInit {
    const token = this.tokenStore.get();
    if (!token || token.length === 0) {
      throw new MissingTokenError();
    }
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    return {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
  }

  private async request<T>(
    method: string,
    path: string,
    options?: { query?: Query; body?: unknown }
  ): Promise<T> {
    const init = this.requestInit(method, options?.body);
    const response = await this.fetchImpl(this.url(path, options?.query), init);

    if (!response.ok) {
      // The body may echo the token back — a proxy, or a confused server. Scrub before it
      // becomes an error message anyone can read.
      let detail = '';
      try {
        const text = await response.text();
        detail = this.scrub(text).slice(0, 500);
      } catch {
        detail = '';
      }
      const message = `${method} ${path} failed with ${response.status}${
        detail ? `: ${detail}` : ''
      }`;
      throw response.status === 401
        ? new UnauthorizedError(message)
        : new ApiError(response.status, message);
    }

    return (await response.json()) as T;
  }

  /** The raw response, for the log stream, which is read rather than parsed as JSON. */
  async rawGet(path: string): Promise<Response> {
    const init = this.requestInit('GET');
    const response = await this.fetchImpl(this.url(path), init);
    if (!response.ok) {
      const message = `GET ${path} failed with ${response.status}`;
      throw response.status === 401
        ? new UnauthorizedError(message)
        : new ApiError(response.status, message);
    }
    return response;
  }

  listTasks(query: ListTasksQuery = {}): Promise<{ tasks: Record<string, unknown>[] }> {
    return this.request('GET', '/tasks', { query: { ...query } });
  }

  getTask(id: string): Promise<Record<string, unknown>> {
    return this.request('GET', `/tasks/${encodeURIComponent(id)}`);
  }

  createTask(body: {
    repoId: string;
    title: string;
    description: string;
    maxSteps?: number;
  }): Promise<{ task: Record<string, unknown> }> {
    return this.request('POST', '/tasks', { body });
  }

  cancelTask(id: string): Promise<{ task: Record<string, unknown> }> {
    return this.request('POST', `/tasks/${encodeURIComponent(id)}/cancel`);
  }

  retryTask(id: string): Promise<{ task: Record<string, unknown> }> {
    return this.request('POST', `/tasks/${encodeURIComponent(id)}/retry`);
  }

  listRepos(): Promise<{ repos: Record<string, unknown>[] }> {
    return this.request('GET', '/repos');
  }

  createRepo(body: Record<string, unknown>): Promise<{ repo: Record<string, unknown> }> {
    return this.request('POST', '/repos', { body });
  }

  listApprovals(
    query: ListApprovalsQuery = {}
  ): Promise<{ approvals: Record<string, unknown>[] }> {
    return this.request('GET', '/approvals', { query: { ...query } });
  }

  decideApproval(
    id: string,
    approved: boolean,
    note?: string
  ): Promise<{ approval: Record<string, unknown> }> {
    // The API schema is strict: an undefined note must be absent, not null.
    const body = note === undefined || note === '' ? { approved } : { approved, note };
    return this.request('POST', `/approvals/${encodeURIComponent(id)}/decide`, { body });
  }

  logStreamPath(id: string): string {
    return `/tasks/${encodeURIComponent(id)}/logs`;
  }
}
