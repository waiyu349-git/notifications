import { computeJitteredBackoffMs } from './sseClient';

type WsMessageHandler = (message: Record<string, unknown>) => void;
type WsStatusHandler = (connected: boolean) => void;

/**
 * Reconnecting multiplexed WebSocket client shared by Chat, viewport-scoped Presence,
 * and 1 Hz Leaderboard subscriptions.
 */
export class PlatformWsClient {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private connected = false;
  private readonly messageHandlers = new Set<WsMessageHandler>();
  private readonly statusHandlers = new Set<WsStatusHandler>();
  private readonly pendingQueue: string[] = [];

  connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.closed = false;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
    this.ws = ws;

    ws.onopen = () => {
      this.attempt = 0;
      this.setConnected(true);
      while (this.pendingQueue.length > 0) {
        const next = this.pendingQueue.shift();
        if (next) ws.send(next);
      }
    };

    ws.onmessage = (event) => {
      try {
        const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
        for (const handler of this.messageHandlers) {
          handler(parsed);
        }
      } catch {
        // Ignore invalid JSON frames
      }
    };

    ws.onclose = () => {
      this.ws = null;
      this.setConnected(false);
      if (!this.closed) {
        const delay = computeJitteredBackoffMs(this.attempt++, 600, 15_000);
        this.reconnectTimer = setTimeout(() => this.connect(), delay);
      }
    };
  }

  send(payload: Record<string, unknown>) {
    const raw = JSON.stringify(payload);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(raw);
    } else {
      this.pendingQueue.push(raw);
    }
  }

  onMessage(handler: WsMessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onStatus(handler: WsStatusHandler): () => void {
    this.statusHandlers.add(handler);
    handler(this.connected);
    return () => this.statusHandlers.delete(handler);
  }

  isConnected(): boolean {
    return this.connected;
  }

  simulateDisconnect() {
    this.ws?.close();
  }

  destroy() {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  private setConnected(next: boolean) {
    this.connected = next;
    for (const handler of this.statusHandlers) {
      handler(next);
    }
  }
}

export const wsClient = new PlatformWsClient();
