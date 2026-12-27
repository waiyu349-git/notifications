import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import type { CatalogItem, CatalogPageResponse } from '../types/domain';
import { Dropdown, type DropdownOption } from './Dropdown';
import { VirtualList } from './VirtualList';

const CATEGORY_OPTIONS: DropdownOption<string>[] = [
  { value: 'all', label: 'All Categories' },
  { value: 'Action', label: 'Action' },
  { value: 'RPG', label: 'RPG' },
  { value: 'Co-op', label: 'Co-op' },
  { value: 'Strategy', label: 'Strategy' },
  { value: 'Creator Tools', label: 'Creator Tools' },
];

const SORT_OPTIONS: DropdownOption<string>[] = [
  { value: 'popular', label: 'Most Active Players' },
  { value: 'rating', label: 'Highest Rated' },
  { value: 'price_asc', label: 'Price: Low to High' },
];

function createCardArtworkUrl(item: CatalogItem): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 140"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${item.accentColor}" stop-opacity="0.18"/><stop offset="100%" stop-color="#f8fafc" stop-opacity="1"/></linearGradient></defs><rect width="320" height="140" fill="#f8fafc"/><rect width="320" height="140" fill="url(#g)"/><g stroke="${item.accentColor}" stroke-width="1.2" opacity="0.28" fill="none"><path d="M170 -10 C215 30, 235 90, 310 150"/><path d="M196 -10 C240 32, 260 88, 332 150"/><path d="M222 -10 C265 34, 285 86, 354 150"/></g><rect x="14" y="96" width="${Math.max(76, item.category.length * 8.5 + 24)}" height="28" rx="14" fill="#ffffff" stroke="${item.accentColor}" stroke-opacity="0.35"/><text x="26" y="114" fill="${item.accentColor}" font-family="system-ui,sans-serif" font-size="12" font-weight="600">${item.category}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function readInitialUrlFilters() {
  if (typeof window === 'undefined') {
    return { q: '', category: 'all', sort: 'popular' };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    q: params.get('q') ?? '',
    category: params.get('category') ?? 'all',
    sort: params.get('sort') ?? 'popular',
  };
}

/**
 * Catalog Grid with Search & Filters:
 * - Filters synced to URL (shareable, Back/Forward safe)
 * - 250ms debounced search + AbortController cancellation for stale requests
 * - Cursor-based infinite scroll + row virtualization
 * - Lazy-loaded responsive images with reserved aspect-ratio (0 CLS)
 * - Cacheable REST endpoint backed by ApiDataClient SWR cache
 */
export const CatalogGrid: React.FC = () => {
  const initial = useMemo(() => readInitialUrlFilters(), []);
  const [searchInput, setSearchInput] = useState(initial.q);
  const [debouncedQ, setDebouncedQ] = useState(initial.q);
  const [category, setCategory] = useState(initial.category);
  const [sort, setSort] = useState(initial.sort);

  const [items, setItems] = useState<CatalogItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeAbortRef = useRef<AbortController | null>(null);

  // Debounce search input (250ms)
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(searchInput), 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Sync filters to URL without full page reload
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (debouncedQ) params.set('q', debouncedQ);
    else params.delete('q');
    if (category !== 'all') params.set('category', category);
    else params.delete('category');
    if (sort !== 'popular') params.set('sort', sort);
    else params.delete('sort');

    const query = params.toString();
    const nextUrl = `${window.location.pathname}${query ? `?${query}` : ''}`;
    window.history.replaceState(null, '', nextUrl);
  }, [debouncedQ, category, sort]);

  // Fetch first cursor page whenever normalized filters change; cancel stale in-flight requests
  useEffect(() => {
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    const queryKey = `catalog:${debouncedQ}:${category}:${sort}:0`;
    const cached = apiClient.getCached<CatalogPageResponse>(queryKey)?.data;
    if (cached) {
      setItems(cached.items);
      setNextCursor(cached.nextCursor);
      setTotal(cached.total);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(null);

    const qs = new URLSearchParams({
      q: debouncedQ,
      category,
      sort,
      cursor: '0',
      limit: '18',
    });

    apiClient
      .fetchQuery<CatalogPageResponse>(
        queryKey,
        async (signal) => {
          const res = await fetch(`/api/catalog?${qs.toString()}`, { signal });
          if (!res.ok) throw new Error(`Catalog API error (${res.status})`);
          return (await res.json()) as CatalogPageResponse;
        },
        { staleTimeMs: 30_000, signal: controller.signal },
      )
      .then((page) => {
        if (controller.signal.aborted) return;
        setItems(page.items);
        setNextCursor(page.nextCursor);
        setTotal(page.total);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Failed to load catalog');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [debouncedQ, category, sort]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const qs = new URLSearchParams({
        q: debouncedQ,
        category,
        sort,
        cursor: nextCursor,
        limit: '18',
      });
      const res = await fetch(`/api/catalog?${qs.toString()}`);
      if (!res.ok) throw new Error(`Failed to fetch next page (${res.status})`);
      const page = (await res.json()) as CatalogPageResponse;
      setItems((prev) => {
        const seen = new Set(prev.map((i) => i.id));
        const deduped = page.items.filter((i) => !seen.has(i.id));
        return [...prev, ...deduped];
      });
      setNextCursor(page.nextCursor);
      setTotal(page.total);
    } finally {
      setLoadingMore(false);
    }
  }, [nextCursor, loadingMore, debouncedQ, category, sort]);

  // Group into rows of 3 for virtualized 2D grid rendering
  const rows = useMemo(() => {
    const grouped: CatalogItem[][] = [];
    for (let i = 0; i < items.length; i += 3) {
      grouped.push(items.slice(i, i + 3));
    }
    return grouped;
  }, [items]);

  const handleVisibleRows = useCallback(
    (_start: number, end: number) => {
      if (nextCursor && !loadingMore && end >= rows.length - 2) {
        void loadMore();
      }
    },
    [nextCursor, loadingMore, rows.length, loadMore],
  );

  return (
    <section className="panel" aria-labelledby="catalog-heading">
      <div className="panel-header">
        <div>
          <h2 id="catalog-heading">Catalog Grid (REST + Cache + Virtualized Infinite Scroll)</h2>
          <p className="panel-subtitle">
            Showing {items.length} of {total} items · URL-synced filters · 250ms debounce +{' '}
            <code>AbortController</code>
          </p>
        </div>
      </div>

      <div className="catalog-controls">
        <div className="input-group">
          <label htmlFor="catalog-search-input">Search catalog</label>
          <input
            id="catalog-search-input"
            type="search"
            className="text-input search-input"
            placeholder="Title, studio, or tag (e.g. sci-fi, co-op)..."
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
        </div>

        <Dropdown
          label="Category"
          options={CATEGORY_OPTIONS}
          value={category}
          onChange={setCategory}
        />

        <Dropdown label="Sort by" options={SORT_OPTIONS} value={sort} onChange={setSort} />
      </div>

      {error && (
        <div role="alert" className="rollback-banner">
          {error}
        </div>
      )}

      {loading ? (
        <div className="catalog-skeleton-grid" aria-busy="true" aria-label="Loading catalog items">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="catalog-card skeleton-card" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <div className="empty-state">No catalog items match your filters.</div>
      ) : (
        <VirtualList
          items={rows}
          itemHeight={236}
          height={472}
          getKey={(row) => row[0]?.id ?? 'empty'}
          onVisibleRangeChange={handleVisibleRows}
          ariaLabel="Catalog items grid"
          renderItem={(row) => (
            <div className="catalog-row">
              {row.map((item) => (
                <article key={item.id} className="catalog-card">
                  <div className="catalog-thumb-wrap">
                    <img
                      src={createCardArtworkUrl(item)}
                      alt={`${item.title} cover artwork`}
                      loading="lazy"
                      decoding="async"
                      width={320}
                      height={140}
                      className="catalog-thumb"
                    />
                  </div>
                  <div className="catalog-card-body">
                    <div className="catalog-card-top">
                      <h3>{item.title}</h3>
                      <span className="price-tag">
                        {item.priceCents === 0 ? 'Free' : `$${(item.priceCents / 100).toFixed(0)}`}
                      </span>
                    </div>
                    <p className="catalog-meta">
                      {item.creator} · ★ {item.rating} · {item.activePlayers.toLocaleString()}{' '}
                      playing
                    </p>
                    <div className="tag-list">
                      {item.tags.map((tag) => (
                        <span key={tag} className="tag">
                          #{tag}
                        </span>
                      ))}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
        />
      )}

      {nextCursor && (
        <div className="load-more-bar">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore ? 'Loading next cursor page...' : 'Load more results'}
          </button>
        </div>
      )}
    </section>
  );
};
