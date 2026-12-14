import React, { useState, useSyncExternalStore } from 'react';
import { notificationsStore } from '../store/notificationsStore';
import type { NotificationTabCoordinator } from '../realtime/tabCoordinator';
import { VirtualList } from './VirtualList';

interface NotificationsPanelProps {
  coordinator: NotificationTabCoordinator | null;
}

export const NotificationsPanel: React.FC<NotificationsPanelProps> = ({ coordinator }) => {
  const state = useSyncExternalStore(notificationsStore.subscribe, notificationsStore.getSnapshot);
  const [simulateReadError, setSimulateReadError] = useState(false);
  const [simulatingBurst, setSimulatingBurst] = useState(false);

  const items = state.orderedIds.map((id) => state.byId[id]);

  const triggerBurst = async (count: number) => {
    setSimulatingBurst(true);
    try {
      await fetch('/api/notifications/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count }),
      });
    } finally {
      setSimulatingBurst(false);
    }
  };

  const handleMarkAllRead = async () => {
    notificationsStore.applyMarkReadLocal('all');
    coordinator?.broadcastMarkRead('all');
    await fetch('/api/notifications/read-all', { method: 'POST' });
  };

  const statusLabel: Record<typeof state.connectionStatus, string> = {
    connecting: 'Connecting...',
    live: 'Live (SSE)',
    reconnecting: 'Reconnecting (backoff + jitter)...',
    stale: 'Offline / Stale — gap recovery queued',
    polling: 'Long Polling Fallback',
  };

  return (
    <section className="panel" aria-labelledby="notif-heading">
      <div className="panel-header">
        <div>
          <h2 id="notif-heading">
            Real-Time Notifications{' '}
            <span className="badge" aria-label={`${state.unreadCount} unread notifications`}>
              {state.unreadCount} unread
            </span>
          </h2>
          <p className="panel-subtitle">
            1 connection shared via <code>{state.coordinatorMode}</code> ({state.connectedTabs}{' '}
            tab{state.connectedTabs === 1 ? '' : 's'}) · Last event ID{' '}
            <code>#{state.lastEventId}</code> · Last rAF batch: {state.lastCommitCount}
          </p>
        </div>

        <div className={`status-pill status-${state.connectionStatus}`} role="status">
          <span className="status-dot" aria-hidden="true" />
          {statusLabel[state.connectionStatus]}
        </div>
      </div>

      {state.connectionStatus === 'stale' && (
        <div role="alert" className="stale-banner">
          <span>
            Connection is offline/stale. Events emitted while offline will be backfilled via{' '}
            <code>GET /api/notifications?after={state.lastEventId}</code> on reconnect.
          </span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => coordinator?.reconnect()}
          >
            Reconnect &amp; Recover Gap
          </button>
        </div>
      )}

      {state.rollbackNotice && (
        <div role="alert" className="rollback-banner">
          <span>{state.rollbackNotice}</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => notificationsStore.clearRollbackNotice()}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="toolbar">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={simulatingBurst}
          onClick={() => void triggerBurst(1)}
        >
          Push 1 Event
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={simulatingBurst}
          onClick={() => void triggerBurst(80)}
        >
          Burst 80 Events (rAF Batch)
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() =>
            state.connectionStatus === 'stale'
              ? coordinator?.reconnect()
              : coordinator?.simulateDisconnect()
          }
        >
          {state.connectionStatus === 'stale' ? 'Reconnect SSE' : 'Simulate Offline'}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() =>
            state.transport === 'polling'
              ? coordinator?.reconnect()
              : coordinator?.switchToPolling()
          }
        >
          {state.transport === 'polling' ? 'Use SSE' : 'Fallback: Long Poll'}
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => void handleMarkAllRead()}
          disabled={state.unreadCount === 0}
        >
          Mark All Read
        </button>
        <label className="checkbox-inline">
          <input
            type="checkbox"
            checked={simulateReadError}
            onChange={(e) => setSimulateReadError(e.target.checked)}
          />
          Simulate read error (test rollback)
        </label>
      </div>

      {items.length === 0 ? (
        <div className="empty-state">No notifications yet.</div>
      ) : (
        <VirtualList
          items={items}
          itemHeight={76}
          height={320}
          role="list"
          ariaLabel="Notifications feed"
          getKey={(item) => item.id}
          renderItem={(item) => (
            <div
              role="listitem"
              className={`notif-row ${item.read ? 'is-read' : 'is-unread'} sev-${item.severity}`}
            >
              <div className="notif-title-row">
                <span className="notif-title">{item.title}</span>
                <div className="notif-title-right">
                  <span className="notif-meta">
                    #{item.id} · {item.category}
                  </span>
                  <div className="notif-actions">
                    {!item.read ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        onClick={() =>
                          void notificationsStore.markReadOptimistic(item.id, {
                            simulateError: simulateReadError,
                            onSuccess: () => coordinator?.broadcastMarkRead(item.id),
                          })
                        }
                      >
                        Mark read
                      </button>
                    ) : (
                      <span className="read-tag">Read</span>
                    )}
                  </div>
                </div>
              </div>
              <p className="notif-body">{item.body}</p>
            </div>
          )}
        />
      )}
    </section>
  );
};
