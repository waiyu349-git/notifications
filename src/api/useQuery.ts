import { useEffect, useState } from 'react';
import { apiClient, type QueryOptions } from './client';

export interface UseQueryResult<T> {
  data: T | undefined;
  error: Error | null;
  isLoading: boolean;
  isRevalidating: boolean;
  refetch: () => void;
}

export function useQuery<T>(
  key: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options: QueryOptions = {},
): UseQueryResult<T> {
  const initialCached = apiClient.getCached<T>(key)?.data;
  const [data, setData] = useState<T | undefined>(initialCached);
  const [error, setError] = useState<Error | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(initialCached === undefined);
  const [isRevalidating, setIsRevalidating] = useState<boolean>(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    const unsubscribe = apiClient.subscribe(key, () => {
      const latest = apiClient.getCached<T>(key);
      if (latest) setData(latest.data);
    });
    return unsubscribe;
  }, [key]);

  useEffect(() => {
    const controller = new AbortController();
    const cached = apiClient.getCached<T>(key);
    if (cached) {
      setData(cached.data);
      setIsLoading(false);
      setIsRevalidating(true);
    } else {
      setIsLoading(true);
    }
    setError(null);

    apiClient
      .fetchQuery(key, fetcher, { ...options, signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) {
          setData(result);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
          setIsRevalidating(false);
        }
      });

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce]);

  return {
    data,
    error,
    isLoading,
    isRevalidating,
    refetch: () => setNonce((n) => n + 1),
  };
}
