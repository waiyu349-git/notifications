import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  ChatMessage,
  FriendEntry,
  LeaderboardEntry,
  PresenceStatus,
} from '../src/types/domain.ts';
import {
  createSeedCatalog,
  createSeedChatHistory,
  createSeedFriends,
  createSeedLeaderboard,
} from './data.ts';
import { executePersistedGraphQL } from './graphql.ts';
import { createLeaderboardStore, type LeaderboardStore } from './leaderboardStore.ts';
import { NotificationBroker } from './pubsub.ts';

const PORT = Number(process.env.PORT ?? 4000);
const DEFAULT_USER_ID = 'user-demo';
const TOKEN_TTL_MS = 60_000; // Short-lived 60s token to exercise proactive refresh in UI
const DIST_DIR = path.resolve(process.cwd(), 'dist');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

async function tryServeStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (
    pathname.startsWith('/api/') ||
    pathname.startsWith('/sse/') ||
    pathname === '/graphql' ||
    pathname === '/ws'
  ) {
    return false;
  }

  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const candidate = path.resolve(DIST_DIR, relativePath);
  if (candidate !== DIST_DIR && !candidate.startsWith(DIST_DIR + path.sep)) {
    return false;
  }

  let filePath: string | null = null;
  try {
    const stat = await fs.stat(candidate);
    if (stat.isFile()) {
      filePath = candidate;
    }
  } catch {
    // Fall through to SPA fallback check
  }

  if (!filePath && !path.extname(relativePath)) {
    const fallback = path.join(DIST_DIR, 'index.html');
    try {
      const stat = await fs.stat(fallback);
      if (stat.isFile()) {
        filePath = fallback;
      }
    } catch {
      // dist/index.html not present
    }
  }

  if (!filePath) return false;

  const content = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const cacheControl = pathname.startsWith('/assets/')
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
  });
  res.end(req.method === 'HEAD' ? undefined : content);
  return true;
}

const broker = new NotificationBroker();
const catalog = createSeedCatalog(160);
const friends = createSeedFriends(120);
const friendsById = new Map<string, FriendEntry>(friends.map((f) => [f.id, f]));
const chatMessages: ChatMessage[] = createSeedChatHistory('global', 65);
let chatSeq = chatMessages.length;
const seedLeaderboard = createSeedLeaderboard();
let leaderboardStore: LeaderboardStore;
let latestTopLeaderboard: LeaderboardEntry[] = seedLeaderboard.slice(0, 10);

// Short-lived realtime token store
const activeTokens = new Map<string, { userId: string; expiresAt: number }>();

function mintToken(userId: string) {
  const token = crypto.randomBytes(16).toString('hex');
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  activeTokens.set(token, { userId, expiresAt });
  return { token, expiresAt, ttlMs: TOKEN_TTL_MS };
}

function verifyToken(token: string | null): { userId: string; expiresAt: number } | null {
  if (!token) return null;
  const record = activeTokens.get(token);
  if (!record) return null;
  if (Date.now() > record.expiresAt) {
    activeTokens.delete(token);
    return null;
  }
  return record;
}

// Seed initial notifications
const seedNotifications = [
  {
    title: 'Welcome to the Real-Time Platform',
    body: 'Connected via SSE with multi-tab SharedWorker / BroadcastChannel coordination.',
    category: 'system' as const,
    severity: 'info' as const,
    read: false,
  },
  {
    title: 'Maya K. invited you to Nebula Odyssey',
    body: 'Co-op squad is ready in Lobby #14.',
    category: 'social' as const,
    severity: 'success' as const,
    read: false,
  },
  {
    title: 'Season 4 Leaderboard Reset',
    body: 'Top 10 players earn the Stellar Crest badge.',
    category: 'reward' as const,
    severity: 'info' as const,
    read: true,
  },
];

for (const n of seedNotifications) {
  broker.publish(DEFAULT_USER_ID, n);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(json);
}

// Track long-poll waiters for fallback transport
const longPollWaiters = new Set<{
  userId: string;
  afterId: number;
  res: http.ServerResponse;
  timer: NodeJS.Timeout;
}>();

function flushLongPollWaiters(userId: string) {
  for (const waiter of [...longPollWaiters]) {
    if (waiter.userId !== userId) continue;
    const missed = broker.getAfter(userId, waiter.afterId, 50);
    if (missed.length > 0) {
      clearTimeout(waiter.timer);
      longPollWaiters.delete(waiter);
      sendJson(waiter.res, 200, {
        events: missed,
        unreadCount: broker.getUnreadCount(userId),
      });
    }
  }
}

broker.subscribe(DEFAULT_USER_ID, () => flushLongPollWaiters(DEFAULT_USER_ID));

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const { pathname, searchParams } = reqUrl;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Last-Event-ID, Idempotency-Key');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    // 0. Container / orchestrator health check
    if (req.method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, {
        status: 'ok',
        leaderboardBackend: leaderboardStore?.backendName ?? 'initializing',
      });
      return;
    }

    // 1. Short-lived realtime token minting
    if (req.method === 'POST' && pathname === '/api/realtime/token') {
      const issued = mintToken(DEFAULT_USER_ID);
      sendJson(res, 200, issued);
      return;
    }

    // 2. SSE Notification Gateway (1-way push with Last-Event-ID + heartbeats)
    if (req.method === 'GET' && pathname === '/sse/notifications') {
      const token = searchParams.get('token');
      const auth = verifyToken(token);
      if (!auth) {
        sendJson(res, 401, { error: 'Invalid or expired realtime token' });
        return;
      }

      const lastEventIdHeader = req.headers['last-event-id'];
      const lastEventIdParam = searchParams.get('lastEventId');
      const afterId = Number(
        (Array.isArray(lastEventIdHeader) ? lastEventIdHeader[0] : lastEventIdHeader) ??
          lastEventIdParam ??
          0,
      );

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');

      // Replay missed events if reconnecting with Last-Event-ID
      if (afterId > 0) {
        const missed = broker.getAfter(auth.userId, afterId, 100);
        for (const ev of missed) {
          res.write(`id: ${ev.id}\nevent: notification\ndata: ${JSON.stringify(ev)}\n\n`);
        }
      }

      const unsubscribe = broker.subscribe(auth.userId, (ev) => {
        res.write(`id: ${ev.id}\nevent: notification\ndata: ${JSON.stringify(ev)}\n\n`);
      });

      // Heartbeat every 25s to keep NAT/LBs open and prune dead sockets
      const heartbeat = setInterval(() => {
        res.write(`: ping ${Date.now()}\n\n`);
      }, 25_000);

      // Proactively close stream slightly after token expiry to enforce short-lived tokens
      const expiryTimer = setTimeout(() => {
        res.write(`event: token_expiring\ndata: ${JSON.stringify({ reason: 'ttl' })}\n\n`);
        res.end();
      }, Math.max(5_000, auth.expiresAt - Date.now()));

      req.on('close', () => {
        unsubscribe();
        clearInterval(heartbeat);
        clearTimeout(expiryTimer);
      });
      return;
    }

    // 3. Long-Polling Fallback for environments blocking SSE
    if (req.method === 'GET' && pathname === '/api/notifications/poll') {
      const afterId = Number(searchParams.get('after') ?? 0);
      const immediate = broker.getAfter(DEFAULT_USER_ID, afterId, 50);
      if (immediate.length > 0) {
        sendJson(res, 200, {
          events: immediate,
          unreadCount: broker.getUnreadCount(DEFAULT_USER_ID),
        });
        return;
      }

      const timer = setTimeout(() => {
        longPollWaiters.delete(waiter);
        sendJson(res, 200, {
          events: [],
          unreadCount: broker.getUnreadCount(DEFAULT_USER_ID),
        });
      }, 15_000);

      const waiter = { userId: DEFAULT_USER_ID, afterId, res, timer };
      longPollWaiters.add(waiter);
      req.on('close', () => {
        clearTimeout(timer);
        longPollWaiters.delete(waiter);
      });
      return;
    }

    // 4. REST Notifications History & Gap Recovery
    if (req.method === 'GET' && pathname === '/api/notifications') {
      const afterId = Number(searchParams.get('after') ?? 0);
      const limit = Math.min(200, Number(searchParams.get('limit') ?? 100));
      const events =
        afterId > 0
          ? broker.getAfter(DEFAULT_USER_ID, afterId, limit)
          : broker.getAll(DEFAULT_USER_ID).slice(-limit);
      sendJson(res, 200, {
        events,
        unreadCount: broker.getUnreadCount(DEFAULT_USER_ID),
      });
      return;
    }

    // 5. Mark Notification Read (supports optional failure simulation to test optimistic rollback)
    const readMatch = pathname.match(/^\/api\/notifications\/(\d+)\/read$/);
    if (req.method === 'PATCH' && readMatch) {
      const body = await readJsonBody(req);
      if (body.simulateError === true) {
        sendJson(res, 503, { error: 'Simulated transient error for rollback test' });
        return;
      }
      const id = Number(readMatch[1]);
      const updated = broker.markRead(DEFAULT_USER_ID, id);
      if (!updated) {
        sendJson(res, 404, { error: 'Notification not found' });
        return;
      }
      sendJson(res, 200, {
        notification: updated,
        unreadCount: broker.getUnreadCount(DEFAULT_USER_ID),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/notifications/read-all') {
      broker.markAllRead(DEFAULT_USER_ID);
      sendJson(res, 200, { unreadCount: 0 });
      return;
    }

    // 6. Burst & Live Event Simulator (tests rAF coalescing + deduplication)
    if (req.method === 'POST' && pathname === '/api/notifications/simulate') {
      const body = await readJsonBody(req);
      const count = Math.min(250, Math.max(1, Number(body.count ?? 1)));
      const created = [];
      for (let i = 0; i < count; i++) {
        created.push(
          broker.publish(DEFAULT_USER_ID, {
            title: count > 1 ? `Burst Event #${i + 1}` : String(body.title ?? 'Live Server Alert'),
            body:
              count > 1
                ? `Coalesced via requestAnimationFrame batching (${i + 1}/${count}).`
                : String(body.body ?? 'Sub-second SSE delivery verified.'),
            category: i % 3 === 0 ? 'reward' : 'social',
            severity: i % 5 === 0 ? 'warning' : 'info',
            read: false,
          }),
        );
      }
      sendJson(res, 201, { count: created.length, lastEventId: created[created.length - 1]?.id });
      return;
    }

    // 7. Cacheable REST Catalog API (search, filters, sort, cursor pagination, ETag + Cache-Control)
    if (req.method === 'GET' && pathname === '/api/catalog') {
      const q = (searchParams.get('q') ?? '').trim().toLowerCase();
      const category = searchParams.get('category') ?? 'all';
      const sort = searchParams.get('sort') ?? 'popular';
      const cursor = Number(searchParams.get('cursor') ?? 0);
      const limit = Math.min(48, Math.max(1, Number(searchParams.get('limit') ?? 18)));

      let filtered = catalog;
      if (q) {
        filtered = filtered.filter(
          (item) =>
            item.title.toLowerCase().includes(q) ||
            item.creator.toLowerCase().includes(q) ||
            item.tags.some((t) => t.includes(q)),
        );
      }
      if (category && category !== 'all') {
        filtered = filtered.filter((item) => item.category === category);
      }

      const sorted = [...filtered].sort((a, b) => {
        if (sort === 'rating') return b.rating - a.rating;
        if (sort === 'price_asc') return a.priceCents - b.priceCents;
        return b.activePlayers - a.activePlayers;
      });

      const slice = sorted.slice(cursor, cursor + limit);
      const nextCursor = cursor + limit < sorted.length ? String(cursor + limit) : null;
      const payload = { items: slice, nextCursor, total: sorted.length };

      const etag = `"${crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex')}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag });
        res.end();
        return;
      }

      sendJson(res, 200, payload, {
        'Cache-Control': 'public, max-age=30, stale-while-revalidate=120',
        ETag: etag,
      });
      return;
    }

    // 8. Chat History Backward Cursor Pagination
    if (req.method === 'GET' && pathname === '/api/chat/global/messages') {
      const beforeSeq = Number(searchParams.get('beforeSeq') ?? Number.MAX_SAFE_INTEGER);
      const limit = Math.min(50, Math.max(1, Number(searchParams.get('limit') ?? 20)));
      const eligible = chatMessages.filter((m) => m.seq < beforeSeq);
      const page = eligible.slice(-limit);
      const hasMore = eligible.length > page.length;
      sendJson(res, 200, { messages: page, hasMore });
      return;
    }

    // 9. Friends initial list (REST) — live presence arrives via viewport-scoped WS subscriptions
    if (req.method === 'GET' && pathname === '/api/friends') {
      sendJson(res, 200, { friends }, { 'Cache-Control': 'public, max-age=15' });
      return;
    }

    // 9b. Increment leaderboard score directly (Redis Sorted Set ZINCRBY / in-memory fallback)
    if (req.method === 'POST' && pathname === '/api/leaderboard/score') {
      const body = await readJsonBody(req);
      const playerId = String(body.playerId ?? '').trim();
      const delta = Number(body.delta ?? 0);
      if (!playerId || !Number.isFinite(delta)) {
        sendJson(res, 400, { error: 'playerId and finite delta are required' });
        return;
      }
      const score = await leaderboardStore.incrementScore(playerId, delta);
      sendJson(res, 200, { playerId, score, backend: leaderboardStore.backendName });
      return;
    }

    // 10. GraphQL BFF (Persisted Queries only)
    if (req.method === 'POST' && pathname === '/graphql') {
      const body = await readJsonBody(req);
      const result = executePersistedGraphQL(body, {
        getDashboardSummary: () => ({
          user: { id: DEFAULT_USER_ID, name: 'Alex Rivera', tier: 'Pro Creator' },
          stats: {
            unreadNotifications: broker.getUnreadCount(DEFAULT_USER_ID),
            onlineFriends: friends.filter((f) => f.status === 'online' || f.status === 'in-game')
              .length,
            topRank: latestTopLeaderboard[0]?.score ?? 0,
            catalogCount: catalog.length,
          },
        }),
      });
      sendJson(res, result.status, result.payload);
      return;
    }

    if (await tryServeStatic(req, res, pathname)) {
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('Server error:', err);
    sendJson(res, 500, { error: 'Internal server error' });
  }
});

// --- WebSocket Gateway: Chat + Moderation, Viewport-Scoped Presence, 1 Hz Leaderboard ---
interface ClientMeta {
  ws: WebSocket;
  presenceSubs: Set<string>;
  leaderboardSub: boolean;
}

const clients = new Set<ClientMeta>();

function broadcastWs(payload: unknown, predicate?: (c: ClientMeta) => boolean) {
  const raw = JSON.stringify(payload);
  for (const client of clients) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;
    if (predicate && !predicate(client)) continue;
    client.ws.send(raw);
  }
}

const BANNED_WORDS = ['spam', 'scam', 'badword', 'exploit'];

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  const meta: ClientMeta = {
    ws,
    presenceSubs: new Set(),
    leaderboardSub: false,
  };
  clients.add(meta);

  ws.send(JSON.stringify({ type: 'WS_READY', serverTime: Date.now() }));

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;

      if (msg.type === 'CHAT_SEND') {
        const text = String(msg.text ?? '').trim();
        const clientMsgId = String(msg.clientMsgId ?? '');
        const author = String(msg.author ?? 'Alex Rivera');
        if (!text || !clientMsgId) return;

        // Optional simulated failure to test optimistic failed state
        if (text.toLowerCase().startsWith('/fail')) {
          ws.send(
            JSON.stringify({
              type: 'CHAT_ERROR',
              clientMsgId,
              reason: 'Simulated network failure',
            }),
          );
          return;
        }

        const seq = ++chatSeq;
        const message: ChatMessage = {
          serverMsgId: `msg-${seq}`,
          clientMsgId,
          channelId: 'global',
          seq,
          author,
          text,
          createdAt: new Date().toISOString(),
          status: 'sent',
        };
        chatMessages.push(message);
        broadcastWs({ type: 'CHAT_MESSAGE', message });

        // Asynchronous moderation check: emit MESSAGE_MODERATED after 900ms if flagged
        const lower = text.toLowerCase();
        const flagged = BANNED_WORDS.find((word) => lower.includes(word));
        if (flagged) {
          setTimeout(() => {
            message.moderated = {
              action: 'redact',
              reason: `Automated moderation policy (${flagged})`,
            };
            message.text = '[Message removed by moderator]';
            broadcastWs({
              type: 'MESSAGE_MODERATED',
              serverMsgId: message.serverMsgId,
              seq: message.seq,
              action: 'redact',
              reason: message.moderated.reason,
            });
            broker.publish(DEFAULT_USER_ID, {
              title: 'Chat Message Moderated',
              body: `Message #${message.seq} was automatically redacted by moderation.`,
              category: 'moderation',
              severity: 'warning',
              read: false,
            });
          }, 900);
        }
        return;
      }

      if (msg.type === 'MODERATE_MESSAGE') {
        const serverMsgId = String(msg.serverMsgId ?? '');
        const target = chatMessages.find((m) => m.serverMsgId === serverMsgId);
        if (target) {
          target.moderated = { action: 'redact', reason: 'Moderator action' };
          target.text = '[Message removed by moderator]';
          broadcastWs({
            type: 'MESSAGE_MODERATED',
            serverMsgId: target.serverMsgId,
            seq: target.seq,
            action: 'redact',
            reason: target.moderated.reason,
          });
        }
        return;
      }

      if (msg.type === 'SUBSCRIBE_PRESENCE' && Array.isArray(msg.userIds)) {
        const snapshot: FriendEntry[] = [];
        for (const id of msg.userIds) {
          const uid = String(id);
          meta.presenceSubs.add(uid);
          const friend = friendsById.get(uid);
          if (friend) snapshot.push(friend);
        }
        ws.send(JSON.stringify({ type: 'PRESENCE_BATCH', updates: snapshot }));
        return;
      }

      if (msg.type === 'UNSUBSCRIBE_PRESENCE' && Array.isArray(msg.userIds)) {
        for (const id of msg.userIds) {
          meta.presenceSubs.delete(String(id));
        }
        return;
      }

      if (msg.type === 'SUBSCRIBE_LEADERBOARD') {
        meta.leaderboardSub = true;
        ws.send(
          JSON.stringify({
            type: 'LEADERBOARD_SNAPSHOT',
            entries: latestTopLeaderboard,
            backend: leaderboardStore?.backendName ?? 'memory',
            ts: Date.now(),
          }),
        );
        return;
      }

      if (msg.type === 'UNSUBSCRIBE_LEADERBOARD') {
        meta.leaderboardSub = false;
      }
    } catch {
      // Ignore malformed client frames
    }
  });

  ws.on('close', () => {
    clients.delete(meta);
  });
});

// Background 1: Coalesced viewport-scoped presence updates every 2.5s
const PRESENCE_STATES: PresenceStatus[] = ['online', 'in-game', 'away', 'offline'];
setInterval(() => {
  const changed: FriendEntry[] = [];
  for (let i = 0; i < 6; i++) {
    const idx = Math.floor(Math.random() * friends.length);
    const friend = friends[idx];
    const nextStatus = PRESENCE_STATES[Math.floor(Math.random() * PRESENCE_STATES.length)];
    friend.status = nextStatus;
    friend.activity =
      nextStatus === 'in-game'
        ? 'Quantum Arena (Live)'
        : nextStatus === 'online'
          ? 'In Hub'
          : nextStatus === 'away'
            ? 'Away'
            : 'Offline';
    friend.lastSeenAt = new Date().toISOString();
    changed.push({ ...friend });
  }

  for (const client of clients) {
    if (client.ws.readyState !== WebSocket.OPEN || client.presenceSubs.size === 0) continue;
    const relevant = changed.filter((f) => client.presenceSubs.has(f.id));
    if (relevant.length > 0) {
      client.ws.send(JSON.stringify({ type: 'PRESENCE_BATCH', updates: relevant }));
    }
  }
}, 2_500);

// Background 2: Throttled 1 Hz Leaderboard snapshots/deltas via Redis Sorted Set (or in-memory fallback)
setInterval(() => {
  if (!leaderboardStore) return;
  void (async () => {
    try {
      const playerIds = await leaderboardStore.getPlayerIds();
      if (playerIds.length === 0) return;

      for (let i = 0; i < 4; i++) {
        const playerId = playerIds[Math.floor(Math.random() * playerIds.length)];
        const delta = Math.floor(Math.random() * 480) + 40;
        await leaderboardStore.incrementScore(playerId, delta);
      }

      latestTopLeaderboard = await leaderboardStore.getTopN(10);

      broadcastWs(
        {
          type: 'LEADERBOARD_SNAPSHOT',
          entries: latestTopLeaderboard,
          backend: leaderboardStore.backendName,
          ts: Date.now(),
        },
        (c) => c.leaderboardSub,
      );
    } catch (err) {
      console.error('[Leaderboard] Tick error:', err);
    }
  })();
}, 1_000);

// Background 3: Periodic live notification every 18s to show real-time SSE flow
setInterval(() => {
  const titles = [
    'Matchmaking Ready',
    'New Creator Drop in Catalog',
    'Friend Came Online',
    'Weekly Quest Progress Updated',
  ];
  const title = titles[Math.floor(Math.random() * titles.length)];
  broker.publish(DEFAULT_USER_ID, {
    title,
    body: `Live server push delivered at ${new Date().toLocaleTimeString()}.`,
    category: 'social',
    severity: 'info',
    read: false,
  });
}, 18_000);

async function bootstrap() {
  leaderboardStore = await createLeaderboardStore(process.env.REDIS_URL);
  await leaderboardStore.seed(seedLeaderboard);
  latestTopLeaderboard = await leaderboardStore.getTopN(10);

  server.listen(PORT, () => {
    console.log(
      `Real-time platform server listening on http://localhost:${PORT} (leaderboard: ${leaderboardStore.backendName})`,
    );
  });
}

void bootstrap();
