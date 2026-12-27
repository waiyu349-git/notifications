import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { apiClient } from './api/client';
import { useQuery } from './api/useQuery';
import { CatalogGrid } from './components/CatalogGrid';
import { ChatPanel } from './components/ChatPanel';
import { Dropdown, type DropdownOption } from './components/Dropdown';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FriendsPresence } from './components/FriendsPresence';
import { LeaderboardPanel } from './components/LeaderboardPanel';
import { NotificationsPanel } from './components/NotificationsPanel';
import { NotificationTabCoordinator } from './realtime/tabCoordinator';
import { wsClient } from './realtime/wsClient';
import { notificationsStore } from './store/notificationsStore';
import type { CatalogPageResponse, DashboardSummary } from './types/domain';

type ActiveView = 'overview' | 'catalog' | 'social' | 'components';

const LARGE_DROPDOWN_OPTIONS: DropdownOption<string>[] = Array.from({ length: 500 }, (_, i) => ({
  value: `region-${i + 1}`,
  label: `Edge Cluster #${String(i + 1).padStart(3, '0')}`,
  description: i % 4 === 0 ? 'us-west-2 (Low Latency)' : i % 4 === 1 ? 'eu-central-1' : 'ap-northeast-1',
  disabled: i % 17 === 4,
}));

export const App: React.FC = () => {
  const [activeView, setActiveView] = useState<ActiveView>('overview');
  const [selectedCluster, setSelectedCluster] = useState<string>('region-1');
  const coordinatorRef = useRef<NotificationTabCoordinator | null>(null);
  const notifState = useSyncExternalStore(
    notificationsStore.subscribe,
    notificationsStore.getSnapshot,
  );

  // Composed screen summary via Persisted GraphQL BFF
  const summaryQuery = useQuery<{ dashboardSummary: DashboardSummary }>(
    'gql:dashboard_summary_v1',
    (signal) => apiClient.persistedGraphQL('sha256:dashboard_summary_v1', {}, signal),
    { staleTimeMs: 20_000 },
  );

  // Boot shared multi-tab SSE coordinator & multiplexed WebSocket client
  useEffect(() => {
    const coordinator = new NotificationTabCoordinator({
      onEvents: (events) => {
        notificationsStore.enqueueEvents(events);
        // Surgically patch GraphQL BFF cache when live notifications arrive
        apiClient.patchQueryData<{ dashboardSummary: DashboardSummary }>(
          'gql:dashboard_summary_v1',
          (prev) => {
            if (!prev) return prev as unknown as { dashboardSummary: DashboardSummary };
            return {
              dashboardSummary: {
                ...prev.dashboardSummary,
                stats: {
                  ...prev.dashboardSummary.stats,
                  unreadNotifications: notificationsStore.getSnapshot().unreadCount,
                },
              },
            };
          },
        );
      },
      onStatus: (status, meta) => {
        notificationsStore.setConnectionMeta(status, meta);
      },
      onSyncMarkRead: (id) => {
        notificationsStore.applyMarkReadLocal(id);
      },
    });
    coordinatorRef.current = coordinator;
    coordinator.start();
    wsClient.connect();

    return () => {
      coordinator.destroy();
      wsClient.destroy();
    };
  }, []);

  // Prefetch catalog first page on tab hover
  const prefetchCatalog = () => {
    apiClient.prefetch<CatalogPageResponse>(
      'catalog::all:popular:0',
      async (signal) => {
        const res = await fetch('/api/catalog?q=&category=all&sort=popular&cursor=0&limit=18', {
          signal,
        });
        if (!res.ok) throw new Error('Prefetch failed');
        return (await res.json()) as CatalogPageResponse;
      },
      30_000,
    );
  };

  const summary = summaryQuery.data?.dashboardSummary;
  const clusterSummary = useMemo(
    () => LARGE_DROPDOWN_OPTIONS.find((o) => o.value === selectedCluster)?.label ?? selectedCluster,
    [selectedCluster],
  );

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link visually-hidden">
        Skip to main content
      </a>

      <header className="app-header">
        <div className="brand">
          <span className="brand-dot" aria-hidden="true" />
          <div>
            <span className="brand-title">PulseHub</span>
            <span className="brand-sub">Real-Time Social &amp; Notifications Platform</span>
          </div>
        </div>

        <nav aria-label="Primary" className="primary-nav">
          <button
            type="button"
            className={`nav-btn ${activeView === 'overview' ? 'is-active' : ''}`}
            aria-current={activeView === 'overview' ? 'page' : undefined}
            onClick={() => setActiveView('overview')}
          >
            Overview
          </button>
          <button
            type="button"
            className={`nav-btn ${activeView === 'catalog' ? 'is-active' : ''}`}
            aria-current={activeView === 'catalog' ? 'page' : undefined}
            onMouseEnter={prefetchCatalog}
            onFocus={prefetchCatalog}
            onClick={() => setActiveView('catalog')}
          >
            Catalog
          </button>
          <button
            type="button"
            className={`nav-btn ${activeView === 'social' ? 'is-active' : ''}`}
            aria-current={activeView === 'social' ? 'page' : undefined}
            onClick={() => setActiveView('social')}
          >
            Chat &amp; Social
          </button>
          <button
            type="button"
            className={`nav-btn ${activeView === 'components' ? 'is-active' : ''}`}
            aria-current={activeView === 'components' ? 'page' : undefined}
            onClick={() => setActiveView('components')}
          >
            Dropdown Lab
          </button>
        </nav>

        <div className="header-meta">
          <span className="badge" aria-live="polite">
            {notifState.unreadCount} unread
          </span>
          <span className="user-chip">{summary?.user.name ?? 'Alex Rivera'}</span>
        </div>
      </header>

      <main className="app-main">
        <section className="hero-banner">
          <h1 id="main-content" tabIndex={-1} className="page-title">
            Welcome, {summary?.user.name ?? 'Alex Rivera'}
          </h1>
          <p className="hero-subtitle">
            Currently connected to: PulseHub Server [SSE · WebSocket · GraphQL BFF]
          </p>
        </section>

        {/* Composed GraphQL BFF KPI Strip (with skeleton fallback & live SSE cache patching) */}
        <section className="kpi-grid" aria-label="Platform summary metrics">
          <div className="kpi-card">
            <span className="kpi-icon kpi-icon-blue" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
            </span>
            <div className="kpi-content">
              <span className="kpi-label">Unread Notifications (SSE)</span>
              <strong className="kpi-value">{notifState.unreadCount}</strong>
            </div>
          </div>
          <div className="kpi-card">
            <span className="kpi-icon kpi-icon-green" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                <path d="M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
            </span>
            <div className="kpi-content">
              <span className="kpi-label">Online Friends (BFF)</span>
              <strong className="kpi-value">
                {summaryQuery.isLoading ? '…' : (summary?.stats.onlineFriends ?? '—')}
              </strong>
            </div>
          </div>
          <div className="kpi-card">
            <span className="kpi-icon kpi-icon-amber" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6" />
                <path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18" />
                <path d="M4 22h16" />
                <path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22" />
                <path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22" />
                <path d="M18 2H6v7a6 6 0 0 0 12 0V2Z" />
              </svg>
            </span>
            <div className="kpi-content">
              <span className="kpi-label">Top Leaderboard Score</span>
              <strong className="kpi-value">
                {summaryQuery.isLoading ? '…' : (summary?.stats.topRank.toLocaleString() ?? '—')}
              </strong>
            </div>
          </div>
          <div className="kpi-card">
            <span className="kpi-icon kpi-icon-coral" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="14" y="14" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" />
              </svg>
            </span>
            <div className="kpi-content">
              <span className="kpi-label">Catalog Titles (REST)</span>
              <strong className="kpi-value">
                {summaryQuery.isLoading ? '…' : (summary?.stats.catalogCount ?? '—')}
              </strong>
            </div>
          </div>
        </section>

        {activeView === 'overview' && (
          <div className="layout-grid">
            <div className="primary-col">
              <ErrorBoundary panelName="Notifications">
                <NotificationsPanel coordinator={coordinatorRef.current} />
              </ErrorBoundary>

              <ErrorBoundary panelName="Catalog Grid">
                <CatalogGrid />
              </ErrorBoundary>
            </div>

            <aside className="side-col" aria-label="Live social and leaderboard widgets">
              <ErrorBoundary panelName="Leaderboard">
                <LeaderboardPanel />
              </ErrorBoundary>

              <ErrorBoundary panelName="Friends Presence">
                <FriendsPresence />
              </ErrorBoundary>

              <ErrorBoundary panelName="Chat">
                <ChatPanel />
              </ErrorBoundary>
            </aside>
          </div>
        )}

        {activeView === 'catalog' && (
          <ErrorBoundary panelName="Catalog Grid">
            <CatalogGrid />
          </ErrorBoundary>
        )}

        {activeView === 'social' && (
          <div className="layout-grid">
            <div className="primary-col">
              <ErrorBoundary panelName="Chat">
                <ChatPanel />
              </ErrorBoundary>
            </div>
            <aside className="side-col" aria-label="Friends and rankings">
              <ErrorBoundary panelName="Friends Presence">
                <FriendsPresence />
              </ErrorBoundary>
              <ErrorBoundary panelName="Leaderboard">
                <LeaderboardPanel />
              </ErrorBoundary>
            </aside>
          </div>
        )}

        {activeView === 'components' && (
          <section className="panel" aria-labelledby="dropdown-lab-heading">
            <div className="panel-header">
              <div>
                <h2 id="dropdown-lab-heading">Reusable Accessible Dropdown Component</h2>
                <p className="panel-subtitle">
                  Controlled &amp; uncontrolled API · ARIA Listbox/Combobox · Arrow/Home/End/Type-ahead/Escape ·
                  Portal + viewport collision flipping · Virtualized for 500 options
                </p>
              </div>
            </div>

            <div className="dropdown-lab-grid">
              <div className="lab-card">
                <h3>1. Controlled + Searchable + Virtualized (500 options)</h3>
                <Dropdown
                  label="Edge Gateway Cluster"
                  options={LARGE_DROPDOWN_OPTIONS}
                  value={selectedCluster}
                  onChange={setSelectedCluster}
                  searchable
                  renderOption={(opt) => (
                    <div className="custom-opt">
                      <strong>{opt.label}</strong>
                      <span>{opt.description}</span>
                    </div>
                  )}
                />
                <p className="lab-note">
                  Selected: <code>{clusterSummary}</code>
                </p>
              </div>

              <div className="lab-card">
                <h3>2. Uncontrolled Mode + Type-Ahead</h3>
                <Dropdown
                  label="Notification Delivery Mode"
                  defaultValue="sse"
                  options={[
                    { value: 'sse', label: 'SSE (Default 1-way)' },
                    { value: 'ws', label: 'WebSocket (Bidirectional)' },
                    { value: 'poll', label: 'Long Polling (Firewall Fallback)' },
                    { value: 'push', label: 'OS Web Push (Idle Cohort)', disabled: true },
                  ]}
                />
                <p className="lab-note">
                  Try opening with Space/ArrowDown, typing &ldquo;l&rdquo; for type-ahead, and
                  pressing Escape to restore focus.
                </p>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  );
};
