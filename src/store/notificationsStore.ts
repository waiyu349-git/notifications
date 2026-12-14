import type { ConnectionStatus, NotificationItem } from '../types/domain';
import type { CoordinatorMode } from '../realtime/tabCoordinator';

export interface NotificationsState {
  byId: Record<number, NotificationItem>;
  orderedIds: number[];
  unreadCount: number;
  lastEventId: number;
  connectionStatus: ConnectionStatus;
  transport: 'sse' | 'polling';
  coordinatorMode: CoordinatorMode;
  connectedTabs: number;
  lastCommitCount: number;
  rollbackNotice: string | null;
}

type Listener = () => void;

/**
 * Normalized notifications store implementing:
 * - Idempotent deduplication by eventId
 * - requestAnimationFrame burst coalescing (1 commit per animation frame)
 * - Optimistic mark-as-read with rollback on server error
 */
export class NotificationsStore {
  private state: NotificationsState = {
    byId: {},
    orderedIds: [],
    unreadCount: 0,
    lastEventId: 0,
    connectionStatus: 'connecting',
    transport: 'sse',
    coordinatorMode: 'shared-worker',
    connectedTabs: 1,
    lastCommitCount: 0,
    rollbackNotice: null,
  };

  private pendingBatch: NotificationItem[] = [];
  private rafHandle: number | null = null;
  private readonly listeners = new Set<Listener>();

  getSnapshot = (): NotificationsState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Queue incoming events and coalesce bursts into a single render per animation frame.
   */
  enqueueEvents(events: NotificationItem[]) {
    if (events.length === 0) return;
    this.pendingBatch.push(...events);
    if (this.rafHandle !== null) return;

    if (typeof requestAnimationFrame === 'function') {
      this.rafHandle = requestAnimationFrame(() => {
        this.rafHandle = null;
        this.flushBatch();
      });
    } else {
      this.flushBatch();
    }
  }

  flushBatch() {
    if (this.pendingBatch.length === 0) return;
    const batch = this.pendingBatch;
    this.pendingBatch = [];

    const nextById = { ...this.state.byId };
    let inserted = 0;
    let maxId = this.state.lastEventId;

    for (const ev of batch) {
      const existing = nextById[ev.id];
      if (!existing) {
        nextById[ev.id] = ev;
        inserted++;
      } else {
        // Idempotent merge: preserve server read state if true
        nextById[ev.id] = { ...existing, ...ev, read: existing.read || ev.read };
      }
      if (ev.id > maxId) maxId = ev.id;
    }

    const orderedIds = Object.keys(nextById)
      .map(Number)
      .sort((a, b) => b - a);
    const unreadCount = orderedIds.reduce((sum, id) => sum + (nextById[id].read ? 0 : 1), 0);

    this.state = {
      ...this.state,
      byId: nextById,
      orderedIds,
      unreadCount,
      lastEventId: maxId,
      lastCommitCount: inserted > 0 ? inserted : this.state.lastCommitCount,
    };
    this.emit();
  }

  setConnectionMeta(
    status: ConnectionStatus,
    meta: { transport: 'sse' | 'polling'; mode: CoordinatorMode; tabs: number },
  ) {
    this.state = {
      ...this.state,
      connectionStatus: status,
      transport: meta.transport,
      coordinatorMode: meta.mode,
      connectedTabs: meta.tabs,
    };
    this.emit();
  }

  applyMarkReadLocal(id: number | 'all') {
    if (id === 'all') {
      const nextById: Record<number, NotificationItem> = {};
      for (const key of this.state.orderedIds) {
        nextById[key] = { ...this.state.byId[key], read: true };
      }
      this.state = { ...this.state, byId: nextById, unreadCount: 0, rollbackNotice: null };
      this.emit();
      return;
    }

    const target = this.state.byId[id];
    if (!target || target.read) return;

    this.state = {
      ...this.state,
      byId: { ...this.state.byId, [id]: { ...target, read: true } },
      unreadCount: Math.max(0, this.state.unreadCount - 1),
      rollbackNotice: null,
    };
    this.emit();
  }

  /**
   * Optimistically mark read and roll back cleanly if the server request fails.
   */
  async markReadOptimistic(
    id: number,
    options: { simulateError?: boolean; onSuccess?: () => void } = {},
  ): Promise<boolean> {
    const prev = this.state.byId[id];
    if (!prev || prev.read) return true;

    this.applyMarkReadLocal(id);

    try {
      const res = await fetch(`/api/notifications/${id}/read`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ simulateError: Boolean(options.simulateError) }),
      });
      if (!res.ok) {
        throw new Error(`Server returned ${res.status}`);
      }
      options.onSuccess?.();
      return true;
    } catch (err) {
      // Roll back optimistic state
      const current = this.state.byId[id];
      if (current) {
        const nextById = { ...this.state.byId, [id]: { ...current, read: false } };
        const unreadCount = this.state.orderedIds.reduce(
          (sum, key) => sum + (nextById[key].read ? 0 : 1),
          0,
        );
        this.state = {
          ...this.state,
          byId: nextById,
          unreadCount,
          rollbackNotice: `Failed to mark #${id} as read (${
            err instanceof Error ? err.message : 'network error'
          }) — rolled back.`,
        };
        this.emit();
      }
      return false;
    }
  }

  clearRollbackNotice() {
    if (!this.state.rollbackNotice) return;
    this.state = { ...this.state, rollbackNotice: null };
    this.emit();
  }

  private emit() {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const notificationsStore = new NotificationsStore();
