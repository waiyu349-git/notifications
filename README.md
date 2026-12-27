# PulseHub — Real-Time Social & Notifications Platform

[![CI](https://github.com/waiyu349-git/notifications/actions/workflows/ci.yml/badge.svg)](https://github.com/waiyu349-git/notifications/actions/workflows/ci.yml)
[![CD](https://github.com/waiyu349-git/notifications/actions/workflows/cd.yml/badge.svg)](https://github.com/waiyu349-git/notifications/actions/workflows/cd.yml)

Full-stack TypeScript + React + Node.js implementation of [system_design.md](./system_design.md), unifying:

1. **Real-Time Notifications (`SSE` + `SharedWorker` / `BroadcastChannel` + Long Polling Fallback)**
   - Single persistent connection shared across tabs (`public/notification-worker.js` + `src/realtime/tabCoordinator.ts`)
   - Short-lived token rotation, exponential backoff + full jitter, `Last-Event-ID` + REST gap recovery (`GET /api/notifications?after=<id>`)
   - Normalized store (`src/store/notificationsStore.ts`) with `eventId` deduplication, `requestAnimationFrame` burst coalescing, optimistic mark-as-read with rollback, and virtualized list rendering
2. **Low-Latency Multi-API Frontend Shell (`src/api/client.ts`)**
   - Cacheable REST with `Cache-Control` & `ETag`, Persisted GraphQL BFF (`server/graphql.ts`), in-flight deduplication, SWR caching, real-time cache patching, `AbortController`, idempotent retries with backoff, route prefetching, and per-panel `ErrorBoundary` isolation
3. **Interactive Feature Modules**
   - **Catalog Grid (`src/components/CatalogGrid.tsx`):** URL-synced filters, 250ms debounced search + cancellation, cursor infinite scroll, virtualized grid, lazy responsive artwork
   - **Moderated Chat (`src/components/ChatPanel.tsx`):** WebSocket bidirectional messaging, optimistic `clientMsgId` (`sending` / `sent` / `failed`), server `seq` ordering, backward cursor pagination, XSS-safe escaped rendering, live `MESSAGE_MODERATED` redaction
   - **Friends Presence (`src/components/FriendsPresence.tsx`):** Viewport-scoped `SUBSCRIBE_PRESENCE` / `UNSUBSCRIBE_PRESENCE` diffs, coalesced updates, "last known" disconnect UX
   - **Real-Time Leaderboard (`src/components/LeaderboardPanel.tsx`):** 1 Hz throttled snapshots, keyed memoized rows, GPU-composited `transform` rank animations
   - **Reusable Accessible Dropdown (`src/components/Dropdown.tsx`):** Controlled & uncontrolled API, ARIA Listbox/Combobox, full keyboard nav + type-ahead + focus restoration, Portal with viewport collision flipping, and virtualization for large option sets

## Run Locally

```bash
npm install
npm run dev
```

### Optional: Back the Leaderboard with Redis Sorted Sets

Start Redis via Docker Compose and point `REDIS_URL` at it (without `REDIS_URL`, the server automatically falls back to an in-memory Sorted Set):

```bash
docker compose up -d
REDIS_URL=redis://localhost:6379 npm run dev
```

- Frontend: `http://localhost:5173`
- Backend (REST, GraphQL BFF, SSE, WebSocket): `http://localhost:4000`

## Verify

```bash
npm run typecheck
npm test
npm run build
```

## Run with Docker (Container Delivery)

On every push to `main`, GitHub Actions builds the multi-stage Docker image and publishes it to GitHub Container Registry (GHCR):

```bash
docker run -p 4000:4000 ghcr.io/waiyu349-git/notifications:latest
```

Or build and run locally:

```bash
docker build -t notifications .
docker run -p 4000:4000 notifications
```

Optionally connect Redis by passing `-e REDIS_URL=redis://host.docker.internal:6379`. The container serves the full app (frontend, REST, GraphQL BFF, SSE, and WebSockets) at `http://localhost:4000` with a healthcheck endpoint at `http://localhost:4000/healthz`.
