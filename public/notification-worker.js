// SharedWorker: owns ONE persistent SSE connection per user across all open browser tabs.
// Features: short-lived token refresh, exponential backoff + full jitter, Last-Event-ID + REST gap recovery,
// and automatic Long Polling fallback.

const ports = new Set();
let eventSource = null;
let lastEventId = 0;
let reconnectAttempt = 0;
let reconnectTimer = null;
let refreshTimer = null;
let pollingTimer = null;
let forcedOffline = false;
let transportMode = 'sse'; // 'sse' | 'polling'
let connectionStatus = 'connecting';

function broadcast(message) {
  for (const port of [...ports]) {
    try {
      port.postMessage(message);
    } catch {
      ports.delete(port);
    }
  }
}

function setStatus(next) {
  connectionStatus = next;
  broadcast({ type: 'STATUS', status: next, transport: transportMode, tabs: ports.size });
}

function jitteredBackoff(attempt) {
  const cap = 30_000;
  const base = 1_000;
  const exp = Math.min(cap, base * Math.pow(2, attempt));
  return Math.floor(Math.random() * exp);
}

async function fetchShortLivedToken() {
  const res = await fetch('/api/realtime/token', { method: 'POST' });
  if (!res.ok) throw new Error(`Token fetch failed (${res.status})`);
  return res.json();
}

async function backfillMissedEvents() {
  try {
    const url =
      lastEventId > 0
        ? `/api/notifications?after=${encodeURIComponent(String(lastEventId))}`
        : '/api/notifications?limit=100';
    const res = await fetch(url);
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data.events) && data.events.length > 0) {
      for (const ev of data.events) {
        if (ev.id > lastEventId) lastEventId = ev.id;
      }
      broadcast({
        type: 'EVENTS',
        events: data.events,
        unreadCount: data.unreadCount,
      });
    }
  } catch {
    // Will retry on next reconnect cycle
  }
}

function cleanupTimersAndStream() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (pollingTimer) {
    clearTimeout(pollingTimer);
    pollingTimer = null;
  }
}

async function startLongPolling() {
  if (forcedOffline) return;
  transportMode = 'polling';
  setStatus('polling');

  try {
    const res = await fetch(`/api/notifications/poll?after=${lastEventId}`);
    if (!res.ok) throw new Error('Long poll error');
    const data = await res.json();
    if (Array.isArray(data.events) && data.events.length > 0) {
      for (const ev of data.events) {
        if (ev.id > lastEventId) lastEventId = ev.id;
      }
      broadcast({
        type: 'EVENTS',
        events: data.events,
        unreadCount: data.unreadCount,
      });
    }
    reconnectAttempt = 0;
    pollingTimer = setTimeout(startLongPolling, 200);
  } catch {
    setStatus('stale');
    const delay = jitteredBackoff(reconnectAttempt++);
    pollingTimer = setTimeout(startLongPolling, delay);
  }
}

async function connectSse() {
  cleanupTimersAndStream();
  if (forcedOffline) {
    setStatus('stale');
    return;
  }

  transportMode = 'sse';
  setStatus(reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

  try {
    const { token, ttlMs } = await fetchShortLivedToken();
    await backfillMissedEvents();

    const url = `/sse/notifications?token=${encodeURIComponent(token)}&lastEventId=${lastEventId}`;
    eventSource = new EventSource(url);

    eventSource.onopen = () => {
      reconnectAttempt = 0;
      setStatus('live');
    };

    eventSource.addEventListener('notification', (event) => {
      try {
        const parsed = JSON.parse(event.data);
        if (parsed.id > lastEventId) lastEventId = parsed.id;
        broadcast({ type: 'EVENTS', events: [parsed] });
      } catch {
        // Ignore malformed event
      }
    });

    eventSource.addEventListener('token_expiring', () => {
      connectSse();
    });

    eventSource.onerror = () => {
      cleanupTimersAndStream();
      if (forcedOffline) {
        setStatus('stale');
        return;
      }
      reconnectAttempt++;
      if (reconnectAttempt >= 4) {
        // Fallback to Long Polling after repeated SSE failures
        startLongPolling();
        return;
      }
      setStatus(reconnectAttempt >= 2 ? 'stale' : 'reconnecting');
      const delay = jitteredBackoff(reconnectAttempt);
      reconnectTimer = setTimeout(connectSse, delay);
    };

    // Proactively rotate token at 80% TTL before expiry
    refreshTimer = setTimeout(() => {
      if (!forcedOffline && transportMode === 'sse') {
        connectSse();
      }
    }, Math.max(10_000, Math.floor((ttlMs ?? 60_000) * 0.8)));
  } catch {
    reconnectAttempt++;
    setStatus('stale');
    const delay = jitteredBackoff(reconnectAttempt);
    reconnectTimer = setTimeout(connectSse, delay);
  }
}

self.onconnect = (event) => {
  const port = event.ports[0];
  ports.add(port);
  port.start();

  port.postMessage({
    type: 'STATUS',
    status: connectionStatus,
    transport: transportMode,
    tabs: ports.size,
  });

  if (ports.size === 1 && !forcedOffline && !eventSource && !pollingTimer) {
    connectSse();
  } else {
    backfillMissedEvents();
  }

  port.onmessage = (msgEvent) => {
    const msg = msgEvent.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'DISCONNECT_SIMULATE') {
      forcedOffline = true;
      cleanupTimersAndStream();
      setStatus('stale');
    } else if (msg.type === 'RECONNECT') {
      forcedOffline = false;
      reconnectAttempt = 0;
      connectSse();
    } else if (msg.type === 'SWITCH_POLLING') {
      forcedOffline = false;
      cleanupTimersAndStream();
      startLongPolling();
    } else if (msg.type === 'SYNC_MARK_READ') {
      broadcast(msg);
    } else if (msg.type === 'PORT_CLOSE') {
      ports.delete(port);
      broadcast({ type: 'STATUS', status: connectionStatus, transport: transportMode, tabs: ports.size });
    }
  };
};
