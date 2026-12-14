import type { ConnectionStatus, NotificationItem } from '../types/domain';
import { DirectSseClient } from './sseClient';

export type CoordinatorMode = 'shared-worker' | 'broadcast-leader' | 'broadcast-follower';

export interface TabCoordinatorCallbacks {
  onEvents: (events: NotificationItem[], unreadCount?: number) => void;
  onStatus: (
    status: ConnectionStatus,
    meta: { transport: 'sse' | 'polling'; mode: CoordinatorMode; tabs: number },
  ) => void;
  onSyncMarkRead: (id: number | 'all') => void;
}

/**
 * Coordinates a SINGLE real-time connection per user across all open browser tabs.
 * Prefers SharedWorker; falls back to BroadcastChannel + Web Locks leader election.
 */
export class NotificationTabCoordinator {
  private worker: SharedWorker | null = null;
  private channel: BroadcastChannel | null = null;
  private directClient: DirectSseClient | null = null;
  private mode: CoordinatorMode = 'broadcast-leader';
  private lockRelease: (() => void) | null = null;
  private readonly callbacks: TabCoordinatorCallbacks;

  constructor(callbacks: TabCoordinatorCallbacks) {
    this.callbacks = callbacks;
  }

  start() {
    if (typeof SharedWorker !== 'undefined') {
      try {
        this.startSharedWorker();
        return;
      } catch {
        // Fall back to BroadcastChannel leader election if SharedWorker is blocked
      }
    }
    this.startBroadcastLeaderElection();
  }

  private startSharedWorker() {
    this.mode = 'shared-worker';
    const worker = new SharedWorker('/notification-worker.js', { name: 'notifications-hub' });
    this.worker = worker;
    worker.port.start();

    worker.port.onmessage = (event: MessageEvent) => {
      const msg = event.data as Record<string, unknown>;
      if (!msg) return;
      if (msg.type === 'EVENTS' && Array.isArray(msg.events)) {
        this.callbacks.onEvents(
          msg.events as NotificationItem[],
          typeof msg.unreadCount === 'number' ? msg.unreadCount : undefined,
        );
      } else if (msg.type === 'STATUS') {
        this.callbacks.onStatus(msg.status as ConnectionStatus, {
          transport: (msg.transport as 'sse' | 'polling') ?? 'sse',
          mode: 'shared-worker',
          tabs: Number(msg.tabs ?? 1),
        });
      } else if (msg.type === 'SYNC_MARK_READ') {
        this.callbacks.onSyncMarkRead(msg.id as number | 'all');
      }
    };

    window.addEventListener('beforeunload', this.handleUnload);
  }

  private startBroadcastLeaderElection() {
    const channel =
      typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel('notifications-tab-bus')
        : null;
    this.channel = channel;

    if (channel) {
      channel.onmessage = (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (!msg) return;
        if (msg.type === 'EVENTS' && Array.isArray(msg.events)) {
          this.callbacks.onEvents(
            msg.events as NotificationItem[],
            typeof msg.unreadCount === 'number' ? msg.unreadCount : undefined,
          );
        } else if (msg.type === 'STATUS') {
          this.callbacks.onStatus(msg.status as ConnectionStatus, {
            transport: (msg.transport as 'sse' | 'polling') ?? 'sse',
            mode: this.mode,
            tabs: 2,
          });
        } else if (msg.type === 'SYNC_MARK_READ') {
          this.callbacks.onSyncMarkRead(msg.id as number | 'all');
        } else if (msg.type === 'DISCONNECT_SIMULATE' && this.directClient) {
          this.directClient.simulateDisconnect();
        } else if (msg.type === 'RECONNECT' && this.directClient) {
          this.directClient.start();
        } else if (msg.type === 'SWITCH_POLLING' && this.directClient) {
          this.directClient.switchToPolling();
        }
      };
    }

    const becomeLeader = () => {
      this.mode = 'broadcast-leader';
      this.directClient = new DirectSseClient({
        onEvents: (events, unreadCount) => {
          this.callbacks.onEvents(events, unreadCount);
          this.channel?.postMessage({ type: 'EVENTS', events, unreadCount });
        },
        onStatus: (status, transport) => {
          this.callbacks.onStatus(status, { transport, mode: 'broadcast-leader', tabs: 1 });
          this.channel?.postMessage({ type: 'STATUS', status, transport });
        },
      });
      this.directClient.start();
    };

    if (typeof navigator !== 'undefined' && navigator.locks) {
      this.mode = 'broadcast-follower';
      void navigator.locks.request('notif-stream-leader', () => {
        becomeLeader();
        return new Promise<void>((resolve) => {
          this.lockRelease = resolve;
        });
      });
    } else {
      becomeLeader();
    }
  }

  simulateDisconnect() {
    if (this.worker) {
      this.worker.port.postMessage({ type: 'DISCONNECT_SIMULATE' });
    } else if (this.directClient) {
      this.directClient.simulateDisconnect();
    } else {
      this.channel?.postMessage({ type: 'DISCONNECT_SIMULATE' });
    }
  }

  reconnect() {
    if (this.worker) {
      this.worker.port.postMessage({ type: 'RECONNECT' });
    } else if (this.directClient) {
      this.directClient.start();
    } else {
      this.channel?.postMessage({ type: 'RECONNECT' });
    }
  }

  switchToPolling() {
    if (this.worker) {
      this.worker.port.postMessage({ type: 'SWITCH_POLLING' });
    } else if (this.directClient) {
      this.directClient.switchToPolling();
    } else {
      this.channel?.postMessage({ type: 'SWITCH_POLLING' });
    }
  }

  broadcastMarkRead(id: number | 'all') {
    if (this.worker) {
      this.worker.port.postMessage({ type: 'SYNC_MARK_READ', id });
    } else {
      this.channel?.postMessage({ type: 'SYNC_MARK_READ', id });
    }
  }

  private handleUnload = () => {
    this.worker?.port.postMessage({ type: 'PORT_CLOSE' });
  };

  destroy() {
    window.removeEventListener('beforeunload', this.handleUnload);
    this.worker?.port.postMessage({ type: 'PORT_CLOSE' });
    this.worker?.port.close();
    this.directClient?.destroy();
    this.lockRelease?.();
    this.channel?.close();
  }
}
