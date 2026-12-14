import { describe, expect, it, vi } from 'vitest';
import { ApiDataClient } from '../src/api/client';

describe('ApiDataClient', () => {
  it('deduplicates concurrent in-flight requests and serves cached results within staleTime', async () => {
    const client = new ApiDataClient();
    const fetcher = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { count: 42 };
    });

    const [a, b] = await Promise.all([
      client.fetchQuery('stats', fetcher, { staleTimeMs: 10_000 }),
      client.fetchQuery('stats', fetcher, { staleTimeMs: 10_000 }),
    ]);

    expect(a).toEqual({ count: 42 });
    expect(b).toEqual({ count: 42 });
    expect(fetcher).toHaveBeenCalledTimes(1);

    const c = await client.fetchQuery('stats', fetcher, { staleTimeMs: 10_000 });
    expect(c).toEqual({ count: 42 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('patches cache surgically on real-time events and notifies subscribers', () => {
    const client = new ApiDataClient();
    const listener = vi.fn();
    client.subscribe('summary', listener);

    client.patchQueryData<{ unread: number }>('summary', () => ({ unread: 3 }));
    client.patchQueryData<{ unread: number }>('summary', (prev) => ({
      unread: (prev?.unread ?? 0) + 1,
    }));

    expect(client.getCached<{ unread: number }>('summary')?.data).toEqual({ unread: 4 });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('retries idempotent queries on transient failure, but never retries non-idempotent ones', async () => {
    const client = new ApiDataClient();
    let calls = 0;
    const flaky = vi.fn(async () => {
      calls++;
      if (calls < 2) throw new Error('Transient 503');
      return 'ok';
    });

    const result = await client.fetchQuery('flaky-get', flaky, {
      retries: 2,
      idempotent: true,
      staleTimeMs: 0,
    });
    expect(result).toBe('ok');
    expect(flaky).toHaveBeenCalledTimes(2);

    const nonIdempotent = vi.fn(async () => {
      throw new Error('POST failed');
    });
    await expect(
      client.fetchQuery('unsafe-post', nonIdempotent, {
        retries: 2,
        idempotent: false,
        staleTimeMs: 0,
      }),
    ).rejects.toThrow('POST failed');
    expect(nonIdempotent).toHaveBeenCalledTimes(1);
  });
});
