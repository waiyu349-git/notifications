export interface QueryOptions {
  staleTimeMs?: number;
  timeoutMs?: number;
  retries?: number;
  idempotent?: boolean;
  signal?: AbortSignal;
}

interface CacheEntry<T = unknown> {
  data: T;
  updatedAt: number;
}

type CacheListener = () => void;

/**
 * Unified server-state cache & multi-API data layer:
 * - Cache by deterministic key + stale-while-revalidate (SWR)
 * - In-flight request deduplication
 * - Timeouts, AbortController support, bounded retries with backoff (idempotent calls only)
 * - Surgical real-time cache patching & invalidation
 * - Persisted GraphQL BFF queries + cacheable REST requests
 */
export class ApiDataClient {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly listeners = new Map<string, Set<CacheListener>>();

  getCached<T>(key: string): CacheEntry<T> | undefined {
    return this.cache.get(key) as CacheEntry<T> | undefined;
  }

  subscribe(key: string, listener: CacheListener): () => void {
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.listeners.delete(key);
    };
  }

  /**
   * Surgical real-time cache patch when SSE/WS events arrive.
   */
  patchQueryData<T>(key: string, updater: (prev: T | undefined) => T) {
    const existing = this.cache.get(key) as CacheEntry<T> | undefined;
    const next = updater(existing?.data);
    this.cache.set(key, { data: next, updatedAt: Date.now() });
    this.notify(key);
  }

  invalidateQueries(prefix: string) {
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        const existing = this.cache.get(key);
        if (existing) {
          this.cache.set(key, { ...existing, updatedAt: 0 });
          this.notify(key);
        }
      }
    }
  }

  async fetchQuery<T>(
    key: string,
    fetcher: (signal: AbortSignal) => Promise<T>,
    options: QueryOptions = {},
  ): Promise<T> {
    const {
      staleTimeMs = 15_000,
      timeoutMs = 6_000,
      retries = 2,
      idempotent = true,
      signal,
    } = options;

    const cached = this.cache.get(key) as CacheEntry<T> | undefined;
    if (cached && Date.now() - cached.updatedAt < staleTimeMs) {
      return cached.data;
    }

    // Deduplicate concurrent in-flight requests for the same key (when not using a caller-private AbortSignal)
    if (!signal && this.inFlight.has(key)) {
      return this.inFlight.get(key) as Promise<T>;
    }

    const execute = async (): Promise<T> => {
      const maxAttempts = idempotent ? retries + 1 : 1;
      let lastError: unknown;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        const controller = new AbortController();
        const onExternalAbort = () => controller.abort();
        signal?.addEventListener('abort', onExternalAbort, { once: true });
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

        try {
          const data = await fetcher(controller.signal);
          clearTimeout(timeoutId);
          signal?.removeEventListener('abort', onExternalAbort);

          this.cache.set(key, { data, updatedAt: Date.now() });
          this.notify(key);
          return data;
        } catch (err) {
          clearTimeout(timeoutId);
          signal?.removeEventListener('abort', onExternalAbort);
          lastError = err;

          if (signal?.aborted) throw err;
          if (attempt < maxAttempts - 1) {
            const backoff = Math.min(4_000, 250 * Math.pow(2, attempt));
            const jitter = Math.floor(Math.random() * backoff);
            await new Promise((r) => setTimeout(r, jitter + 50));
          }
        }
      }
      throw lastError;
    };

    const promise = execute().finally(() => {
      if (!signal) {
        this.inFlight.delete(key);
      }
    });

    if (!signal) {
      this.inFlight.set(key, promise);
    }
    return promise;
  }

  prefetch<T>(key: string, fetcher: (signal: AbortSignal) => Promise<T>, staleTimeMs = 30_000) {
    void this.fetchQuery(key, fetcher, { staleTimeMs }).catch(() => {
      // Prefetch errors are silently ignored
    });
  }

  async persistedGraphQL<T>(
    persistedQueryHash: string,
    variables: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await fetch('/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ persistedQueryHash, variables }),
      signal,
    });
    const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (!res.ok || json.errors?.length) {
      throw new Error(json.errors?.[0]?.message ?? `GraphQL error (${res.status})`);
    }
    return json.data as T;
  }

  private notify(key: string) {
    const set = this.listeners.get(key);
    if (!set) return;
    for (const fn of set) {
      fn();
    }
  }
}

export const apiClient = new ApiDataClient();
