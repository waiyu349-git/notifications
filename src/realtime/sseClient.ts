import type { ConnectionStatus, NotificationItem } from '../types/domain';

export interface SseClientCallbacks {
  onEvents: (events: NotificationItem[], unreadCount?: number) => void;
  onStatus: (status: ConnectionStatus, transport: 'sse' | 'polling') => void;
}

export function computeJitteredBackoffMs(attempt: number, baseMs = 1000, capMs = 30_000): number {
  const exp = Math.min(capMs, baseMs * Math.pow(2, attempt));
  return Math.floor(Math.random() * exp);
}

/**
 * Direct SSE client with short-lived token rotation, exponential backoff + full jitter,
 * Last-Event-ID + REST gap recovery, and automatic Long Polling fallback.
 * Used inside the BroadcastChannel leader tab when SharedWorker is unavailable.
 */
export class DirectSseClient {
  private eventSource: EventSource | null = null;
  private lastEventId = 0;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private forcedOffline = false;
  private transport: 'sse' | 'polling' = 'sse';
  private readonly callbacks: SseClientCallbacks;

  constructor(callbacks: SseClientCallbacks) {
    this.callbacks = callbacks;
  }

  start() {
    this.forcedOffline = false;
    this.attempt = 0;
    void this.connectSse();
  }

  simulateDisconnect() {
    this.forcedOffline = true;
    this.cleanup();
    this.callbacks.onStatus('stale', this.transport);
  }

  switchToPolling() {
    this.forcedOffline = false;
    this.cleanup();
    void this.startLongPolling();
  }

  destroy() {
    this.forcedOffline = true;
    this.cleanup();
  }

  private cleanup() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async backfill(): Promise<void> {
    const url =
      this.lastEventId > 0
        ? `/api/notifications?after=${this.lastEventId}`
        : '/api/notifications?limit=100';
    const res = await fetch(url);
    if (!res.ok) return;
    const data = (await res.json()) as { events: NotificationItem[]; unreadCount: number };
    for (const ev of data.events) {
      if (ev.id > this.lastEventId) this.lastEventId = ev.id;
    }
    if (data.events.length > 0) {
      this.callbacks.onEvents(data.events, data.unreadCount);
    }
  }

  private async startLongPolling(): Promise<void> {
    if (this.forcedOffline) return;
    this.transport = 'polling';
    this.callbacks.onStatus('polling', 'polling');
    try {
      const res = await fetch(`/api/notifications/poll?after=${this.lastEventId}`);
      if (!res.ok) throw new Error(`Poll failed (${res.status})`);
      const data = (await res.json()) as { events: NotificationItem[]; unreadCount: number };
      for (const ev of data.events) {
        if (ev.id > this.lastEventId) this.lastEventId = ev.id;
      }
      if (data.events.length > 0) {
        this.callbacks.onEvents(data.events, data.unreadCount);
      }
      this.attempt = 0;
      this.pollTimer = setTimeout(() => void this.startLongPolling(), 200);
    } catch {
      this.callbacks.onStatus('stale', 'polling');
      const delay = computeJitteredBackoffMs(this.attempt++);
      this.pollTimer = setTimeout(() => void this.startLongPolling(), delay);
    }
  }

  private async connectSse(): Promise<void> {
    this.cleanup();
    if (this.forcedOffline) {
      this.callbacks.onStatus('stale', 'sse');
      return;
    }
    this.transport = 'sse';
    this.callbacks.onStatus(this.attempt > 0 ? 'reconnecting' : 'connecting', 'sse');

    try {
      const tokenRes = await fetch('/api/realtime/token', { method: 'POST' });
      if (!tokenRes.ok) throw new Error('Token mint failed');
      const { token, ttlMs } = (await tokenRes.json()) as { token: string; ttlMs: number };

      await this.backfill();

      const es = new EventSource(
        `/sse/notifications?token=${encodeURIComponent(token)}&lastEventId=${this.lastEventId}`,
      );
      this.eventSource = es;

      es.onopen = () => {
        this.attempt = 0;
        this.callbacks.onStatus('live', 'sse');
      };

      es.addEventListener('notification', (event) => {
        const parsed = JSON.parse((event as MessageEvent<string>).data) as NotificationItem;
        if (parsed.id > this.lastEventId) this.lastEventId = parsed.id;
        this.callbacks.onEvents([parsed]);
      });

      es.addEventListener('token_expiring', () => {
        void this.connectSse();
      });

      es.onerror = () => {
        this.cleanup();
        if (this.forcedOffline) {
          this.callbacks.onStatus('stale', 'sse');
          return;
        }
        this.attempt++;
        if (this.attempt >= 4) {
          void this.startLongPolling();
          return;
        }
        this.callbacks.onStatus(this.attempt >= 2 ? 'stale' : 'reconnecting', 'sse');
        const delay = computeJitteredBackoffMs(this.attempt);
        this.reconnectTimer = setTimeout(() => void this.connectSse(), delay);
      };

      this.refreshTimer = setTimeout(() => {
        if (!this.forcedOffline && this.transport === 'sse') {
          void this.connectSse();
        }
      }, Math.max(10_000, Math.floor((ttlMs || 60_000) * 0.8)));
    } catch {
      this.attempt++;
      this.callbacks.onStatus('stale', 'sse');
      const delay = computeJitteredBackoffMs(this.attempt);
      this.reconnectTimer = setTimeout(() => void this.connectSse(), delay);
    }
  }
}
