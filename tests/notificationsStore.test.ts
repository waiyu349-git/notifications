import { describe, expect, it, vi } from 'vitest';
import { NotificationsStore } from '../src/store/notificationsStore';
import type { NotificationItem } from '../src/types/domain';

function makeEvent(id: number, read = false): NotificationItem {
  return {
    id,
    title: `Event #${id}`,
    body: `Body ${id}`,
    category: 'social',
    severity: 'info',
    read,
    createdAt: new Date().toISOString(),
  };
}

describe('NotificationsStore', () => {
  it('deduplicates events by ID and batches bursts into a single animation-frame commit', () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });

    const store = new NotificationsStore();
    const listener = vi.fn();
    store.subscribe(listener);

    // Burst 30 events + duplicates
    for (let i = 1; i <= 30; i++) {
      store.enqueueEvents([makeEvent(100 + i)]);
    }
    store.enqueueEvents([makeEvent(105), makeEvent(110)]);

    // Nothing committed yet until animation frame fires
    expect(listener).toHaveBeenCalledTimes(0);
    expect(rafCallbacks).toHaveLength(1);

    rafCallbacks[0](16);

    // Entire burst committed in ONE render notification
    expect(listener).toHaveBeenCalledTimes(1);
    const snap = store.getSnapshot();
    expect(snap.orderedIds).toHaveLength(30);
    expect(snap.unreadCount).toBe(30);
    expect(snap.lastEventId).toBe(130);

    vi.unstubAllGlobals();
  });

  it('marks read optimistically and rolls back cleanly on server error', async () => {
    const store = new NotificationsStore();
    store.enqueueEvents([makeEvent(201, false), makeEvent(202, false)]);
    store.flushBatch();
    expect(store.getSnapshot().unreadCount).toBe(2);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 503 }),
    );

    const promise = store.markReadOptimistic(201, { simulateError: true });
    // Optimistically decremented immediately
    expect(store.getSnapshot().unreadCount).toBe(1);
    expect(store.getSnapshot().byId[201].read).toBe(true);

    const ok = await promise;
    expect(ok).toBe(false);
    // Rolled back on 503
    expect(store.getSnapshot().unreadCount).toBe(2);
    expect(store.getSnapshot().byId[201].read).toBe(false);
    expect(store.getSnapshot().rollbackNotice).toContain('rolled back');

    vi.unstubAllGlobals();
  });
});
