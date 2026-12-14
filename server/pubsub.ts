import type { NotificationItem } from '../src/types/domain.ts';

type Subscriber = (event: NotificationItem) => void;

/**
 * In-memory Pub/Sub + monotonic Event-ID log modeling a Redis Pub/Sub / Streams layer.
 * Gateways subscribe by userId; missed events are recovered via `getAfter(lastEventId)`.
 */
export class NotificationBroker {
  private nextEventId = 1000;
  private readonly logByUser = new Map<string, NotificationItem[]>();
  private readonly subscribersByUser = new Map<string, Set<Subscriber>>();
  private readonly maxRetainedPerUser = 500;

  publish(
    userId: string,
    payload: Omit<NotificationItem, 'id' | 'createdAt'>,
  ): NotificationItem {
    const event: NotificationItem = {
      ...payload,
      id: ++this.nextEventId,
      createdAt: new Date().toISOString(),
    };

    const list = this.logByUser.get(userId) ?? [];
    list.push(event);
    if (list.length > this.maxRetainedPerUser) {
      list.splice(0, list.length - this.maxRetainedPerUser);
    }
    this.logByUser.set(userId, list);

    const subs = this.subscribersByUser.get(userId);
    if (subs) {
      for (const fn of subs) {
        fn(event);
      }
    }
    return event;
  }

  subscribe(userId: string, fn: Subscriber): () => void {
    let subs = this.subscribersByUser.get(userId);
    if (!subs) {
      subs = new Set();
      this.subscribersByUser.set(userId, subs);
    }
    subs.add(fn);
    return () => {
      subs?.delete(fn);
      if (subs && subs.size === 0) {
        this.subscribersByUser.delete(userId);
      }
    };
  }

  getAfter(userId: string, afterId: number, limit = 100): NotificationItem[] {
    const list = this.logByUser.get(userId) ?? [];
    return list.filter((item) => item.id > afterId).slice(0, limit);
  }

  getAll(userId: string): NotificationItem[] {
    return [...(this.logByUser.get(userId) ?? [])];
  }

  markRead(userId: string, notificationId: number): NotificationItem | null {
    const list = this.logByUser.get(userId);
    if (!list) return null;
    const item = list.find((n) => n.id === notificationId);
    if (!item) return null;
    item.read = true;
    return item;
  }

  markAllRead(userId: string): number {
    const list = this.logByUser.get(userId) ?? [];
    let updated = 0;
    for (const item of list) {
      if (!item.read) {
        item.read = true;
        updated++;
      }
    }
    return updated;
  }

  getUnreadCount(userId: string): number {
    const list = this.logByUser.get(userId) ?? [];
    return list.reduce((acc, item) => acc + (item.read ? 0 : 1), 0);
  }
}
