# Real-Time Social & Content Platform — System Design

This design unifies all requested scenarios into one cohesive, production-grade architecture for a multi-million-user web platform (e.g., a large gaming, creator, or community hub) combining **real-time notifications**, a **low-latency multi-API frontend shell**, and five core interactive modules: **moderated chat**, **catalog search/filtering**, **friends presence**, **live leaderboards**, and a **shared accessible dropdown primitive**.

---

## 1. Unified High-Level Architecture

The system separates **cacheable reads**, **composed screen queries**, **one-way real-time feeds**, and **bidirectional real-time interactions** onto the transport and caching tier best suited to each workload.

```mermaid
flowchart TB
    subgraph Client["Browser Client (Multi-Tab)"]
        UI["UI Modules (Catalog, Chat, Friends, Leaderboard, Notifications, Dropdown)"]
        Store["Normalized Client Store + Server-State Cache (TanStack Query / SWR)"]
        Hub["Tab Coordinator (SharedWorker or BroadcastChannel Leader)"]
        UI --> Store
        Store <--> Hub
    end

    subgraph Edge["Edge / CDN (HTTP/2 & HTTP/3)"]
        CDN["CDN Cache + SSR/SSG Edge"]
        WAF["Auth / Rate Limit / Compression"]
    end

    subgraph API["API & Real-Time Gateway Tier"]
        REST["REST Services (Catalog, Profile, History Catch-Up)"]
        GQL["GraphQL BFF (Persisted Queries, Composed Views)"]
        SSEGW["SSE Notification Gateways (1-Way Push)"]
        WSGW["WebSocket Gateways (Bidirectional Chat & Presence)"]
    end

    subgraph Messaging["Eventing & State Tier"]
        PubSub["Redis Pub/Sub & Streams (Connection Routing / Presence)"]
        Bus["Kafka / Event Bus (Fan-Out & Moderation Pipeline)"]
        LBStore["Redis Sorted Sets (Leaderboards)"]
        NotifDB["Notifications Store (Event-ID Log & Unread State)"]
        ChatDB["Chat Store (Sequenced Messages)"]
        Search["Search Index (Catalog Filters & Facets)"]
    end

    Store -- "REST GET / SSR HTML" --> CDN
    CDN --> REST
    Store -- "GraphQL Persisted Queries" --> WAF --> GQL
    GQL --> REST
    Hub -- "SSE + Last-Event-ID (Long-Poll Fallback)" --> SSEGW
    Hub -- "WebSocket Multiplexed" --> WSGW

    SSEGW <--> PubSub
    WSGW <--> PubSub
    Bus --> PubSub
    Bus --> NotifDB
    Bus --> ChatDB
    Bus --> LBStore
    REST --> NotifDB
    REST --> Search
    GQL --> LBStore
```

### Core Architectural Principles

| Workload | Primary Transport / Pattern | Why |
| :--- | :--- | :--- |
| Public/shared catalog, profiles, static lists | **REST + CDN + SSR/SSG** | Maximizes CDN and browser HTTP cache hit ratio; best SEO and LCP. |
| Composed screen payloads (dashboard, item details) | **GraphQL BFF (Persisted Queries)** | Eliminates request waterfalls and over-fetching while keeping query cost bounded. |
| Notifications & leaderboard ticks | **SSE** (Long Polling fallback) | Strictly server-to-client, standard HTTP/2 multiplexing, native auto-reconnect and `Last-Event-ID`. |
| Chat & live presence subscriptions | **WebSockets** | Bidirectional, low-overhead framing for client sends, ACKs, moderation events, and viewport subscriptions. |

---

## 2. Subsystem 1: Real-Time Notifications to Millions of Users

### 2.1 Confirmed Requirements & Targets
- **Directionality:** One-way push (server to client); client mutations (mark read, preferences) go over standard REST.
- **Latency:** `< 1s` end-to-end p95 delivery from event creation to UI render.
- **State:** Accurate unread count badge + scrollable historical feed.
- **Multi-tab:** Users commonly open 3–10 tabs; must not multiply persistent connections per user.
- **Reliability:** Zero silent drops; missed events during disconnects or sleep must be deterministically recoverable.

### 2.2 Transport Selection & Fallback Ladder
1. **Primary — Server-Sent Events (SSE) over HTTP/2 or HTTP/3:**
   - Natural fit for unidirectional streams.
   - HTTP/2 multiplexing removes the legacy HTTP/1.1 6-connection-per-origin browser limit.
   - Built-in reconnection and `Last-Event-ID` header semantics; works cleanly through standard HTTP load balancers and proxies.
2. **Conditional Upgrade — WebSockets:**
   - Used when the session already requires bidirectional traffic (e.g., active Chat or Presence), avoiding redundant protocol stacks where appropriate, though keeping notification gateways independently scalable is often simpler operationally.
3. **Fallback — Long Polling:**
   - Automatically engaged if SSE fails initial handshake due to restrictive corporate proxies or firewalls that buffer/block streaming responses.

### 2.3 Client Architecture (Multi-Tab, Resilience & Rendering)

```mermaid
sequenceDiagram
    participant Prod as Event Producer
    participant Broker as Redis Pub/Sub
    participant GW as SSE Gateway
    participant Worker as SharedWorker / Leader Tab
    participant Tabs as All Open Browser Tabs
    participant REST as Notifications REST API

    Prod->>Broker: Publish event (userId, eventId=1042)
    Broker->>GW: Route to gateway holding userId
    GW-->>Worker: SSE frame (id: 1042, data: payload)
    Worker->>Tabs: BroadcastChannel postMessage (event 1042)
    Tabs->>Tabs: Dedupe by eventId + rAF batch commit

    Note over GW,Worker: Network drop / laptop sleep
    Worker->>Worker: Exponential backoff + jitter
    Worker->>REST: GET /notifications?after=1042 (gap recovery)
    REST-->>Worker: Missed events [1043..1048] + unreadCount
    Worker->>GW: Reconnect SSE (Last-Event-ID: 1048)
    Worker->>Tabs: Sync missed events & mark state "live"
```

Key client design mechanisms:
- **Single Connection per User across Tabs:**
  - Prefer a **`SharedWorker`** owning the single SSE connection and fanning events out to connected ports.
  - Fallback for browsers without `SharedWorker` (e.g., iOS Safari): **`BroadcastChannel` + Web Locks API** leader election. Exactly one tab acquires the `notif-stream-leader` lock and holds the SSE stream; if that tab closes, the lock automatically releases and another tab seamlessly promotes itself.
- **Authentication & Token Refresh:**
  - Mint a short-lived, stream-scoped token (e.g., 5–15 min TTL) via an authenticated cookie/session endpoint (`POST /realtime/token`).
  - Refresh proactively (e.g., at 80% TTL) and perform a clean overlap or brief reconnect before expiration so auth never stalls mid-session.
- **Reconnect & Gap Recovery:**
  - Reconnect with **exponential backoff + full jitter**: `delay = random(0, min(maxDelay, baseDelay * 2^attempt))` (e.g., `base=1s`, `max=30s`) to prevent thundering herds after gateway deploys.
  - Track the highest contiguous `lastEventId`. On reconnect, pass `Last-Event-ID` and/or call `GET /notifications?after=<lastEventId>` to backfill missed events beyond the gateway's in-memory replay buffer.
- **Idempotency & Normalized State:**
  - Store notifications in a normalized shape:
    - `byId: Record<EventId, Notification>`
    - `orderedIds: EventId[]`
    - `unreadCount: number`
    - `connectionStatus: 'live' | 'reconnecting' | 'stale'`
  - **Deduplicate by `eventId`** so overlapping SSE + REST backfill deliveries are completely idempotent.
- **Burst Coalescing & Smooth Rendering:**
  - Buffer incoming events in a lightweight queue and flush once per animation frame (`requestAnimationFrame`), turning a burst of 200 events into a single React/store commit.
  - **Virtualize** the notification drawer list (rendering only visible items + overscan) to keep DOM nodes constant regardless of history length.
  - Display a subtle **"Offline / Stale — Reconnecting..."** indicator when disconnected beyond a grace threshold (e.g., 3 seconds).
- **Optimistic Mark-as-Read:**
  - Immediately update `read = true`, decrement `unreadCount`, and broadcast the change across all open tabs.
  - Issue `PATCH /notifications/:id/read` (or batch `POST /notifications/read`). On failure, roll back the local state and re-sync `unreadCount` from the server.

### 2.4 Backend Scaling & Capacity Planning

- **Stateless API vs. Stateful Connection Tier:**
  - Each SSE Gateway only knows about sockets terminated on its own process.
  - A **Pub/Sub routing layer** (Redis Pub/Sub, Redis Streams, or sharded NATS) decouples event producers from connection gateways. Gateways subscribe to channels for their currently connected `userId`s (or consistent-hashed user shards).
- **Heartbeats & Stale Connection Pruning:**
  - Send lightweight SSE comments (`: ping\n\n`) every 25–30 seconds to keep NAT/load-balancer mappings alive and promptly detect half-open TCP connections.
  - Enforce server-side write deadlines to reclaim file descriptors and memory from dead clients.
- **Scale & Cost Math (1,000,000 Concurrent Users):**

| Dimension | Short Polling (every 5s) | Persistent SSE / WS |
| :--- | :--- | :--- |
| Request Rate | **~200,000 req/s** (mostly empty responses) | Connection churn + actual event volume only |
| Primary Cost Driver | CPU, TLS/HTTP overhead, load balancer L7 RPS, DB reads | RAM (~20–40 KB/conn → **20–40 GB fleet RAM**), file descriptors, Pub/Sub fan-out |
| Fleet Sizing Example | Heavy stateless compute + caching tier | ~20–25 gateway nodes at 50k conns/node (`ulimit -n`, tuned TCP buffers) |
| When Competitive | **Mostly-idle populations** with very low event rate and relaxed latency | **Sub-second delivery** or moderate-to-high event rates |

> [!TIP]
> **Measure before committing globally:** Segment users by activity. Active foreground tabs benefit enormously from SSE; backgrounded/idle cohorts can gracefully downgrade to slower polling or OS Web Push to save millions of idle sockets.

### 2.5 Transport Trade-Offs

| Protocol | Pros | Cons |
| :--- | :--- | :--- |
| **SSE** | Simple HTTP semantics, native reconnect + `Last-Event-ID`, easy proxy/LB ops, HTTP/2 multiplexing | One-way only (server → client), UTF-8 text payloads only |
| **WebSockets** | Full-duplex bidirectional, binary frames, lowest per-message framing overhead | Stateful upgrades, trickier L7 load balancing/sticky timeouts, custom heartbeat & resume logic |
| **Long Polling** | Universal firewall/proxy compatibility | High connection/header churn, poor latency under bursts, higher server RPS |

---

## 3. Subsystem 2: Low-Latency Multi-API Frontend Shell

### 3.1 API Partitioning Strategy
- **REST + CDN (Cacheable Resources):**
  - Catalog listings, item details, public profiles, localization bundles, and static config lists.
  - Leverage `Cache-Control: public, max-age=60, stale-while-revalidate=300`, `ETag`, and CDN edge caching so repeat requests never hit origin.
- **GraphQL behind a BFF (Composed Views):**
  - Screen-specific aggregate queries (e.g., home dashboard combining user entitlements, tailored recommendations, and pinned stats) collapse 4–6 sequential REST calls into one request with exact field selection.
  - Guardrails enforced at the BFF: **Persisted Queries** (client sends query hash + variables via `GET` where cacheable or compact `POST`), maximum query depth/complexity budgets, and DataLoader batching to upstream microservices.
- **SSE / WebSockets (Live Updates):**
  - Stream deltas directly into the client cache rather than re-polling heavy endpoints.

### 3.2 Unified Data Layer & Cache Synchronization
Place a **server-state manager** (TanStack Query, SWR, or Apollo Client) as the single façade over REST and GraphQL:
- **Deterministic Cache Keys:** e.g., `['catalog', { q, category, sort }]`, `['item', itemId]`, `['notifications', 'unreadCount']`.
- **In-Flight Request Deduplication:** Multiple components mounting and requesting the same key trigger exactly one network request.
- **Stale-While-Revalidate (SWR):** Immediately paint cached data on navigation, refresh quietly in the background, and update if changed.
- **Real-Time Cache Patching:**
  - When an SSE/WS event arrives (e.g., `ITEM_PRICE_UPDATED` or `NEW_NOTIFICATION`), apply a **surgical cache patch** (`queryClient.setQueryData`) for simple entity updates, or **targeted invalidation** (`invalidateQueries`) when server-computed ordering/aggregates change.
- **Parallelism & Prefetching:**
  - Trigger independent route queries in parallel (route-level loaders) to eliminate component-mount fetch waterfalls.
  - Prefetch likely next routes on link hover / focus or viewport intersection (`prefetchQuery` with short `staleTime`).

### 3.3 Latency & Resilience Tactics
- **Network & Perceived Speed:**
  - Serve all origins over **HTTP/2 or HTTP/3 (QUIC)** with Brotli compression and early hints/preconnect.
  - Pair **skeleton screens** (matching final layout geometry to avoid CLS) with **optimistic updates** on mutations.
- **Fault Isolation & Resilience:**
  - **Timeouts:** Explicit per-endpoint budgets (e.g., 3s for non-critical widgets, 8s for primary catalog).
  - **Safe Retries:** Exponential backoff + jitter strictly on **idempotent requests** (`GET`, idempotent `PUT`/`DELETE`, or mutations carrying an `Idempotency-Key` header). Never blindly retry non-idempotent `POST`s.
  - **Cancellation:** Attach an `AbortController` to every query so rapid typing, tab switching, or filter changes immediately cancel obsolete in-flight requests and prevent out-of-order response races.
  - **Partial Rendering:** Wrap independent page regions (Chat, Friends, Leaderboard, Catalog) in isolated React **Error Boundaries** + **Suspense boundaries**. If the Leaderboard service returns `503`, the Catalog and Chat panels still render cleanly with an inline retry prompt for the failed widget.

### 3.4 Key Trade-Off
GraphQL significantly reduces client round trips and payload bloat on complex views, but it complicates HTTP caching (typically `POST` bodies) and opens the backend to expensive ad-hoc queries. Keeping **public, cacheable entities on REST** while restricting **GraphQL to persisted queries on a BFF** captures the strengths of both without sacrificing CDN efficiency or backend safety.

---

## 4. Platform Feature Modules (Blueprints)

### 4.1 Chat Panel with Real-Time Moderation
- **Transport:** **WebSockets** (bidirectional: client sends messages/typing/ACKs; server pushes messages and moderation events).
- **Optimistic Send & Lifecycle State Machine:**
  - Client generates a `clientMsgId` (UUIDv7) and inserts the message immediately with status `sending`.
  - Server persists, assigns an authoritative monotonic channel sequence number `seq`, and emits an ACK + fan-out event containing `{ clientMsgId, serverMsgId, seq }`.
  - Client reconciles `clientMsgId` → `sent` (or `failed` with a one-click retry action on timeout/error).
- **Ordering & Pagination:**
  - Always sort rendered messages by server `seq` (with unsent optimistic messages pinned at the tail) so client clock skew never scrambles conversation order.
  - **Virtualize** the chat transcript and paginate history backward by cursor (`GET /channels/:id/messages?beforeSeq=<minSeq>&limit=50`), anchoring scroll position when older messages prepend.
- **XSS Safety & Live Moderation:**
  - Render all user-authored text strictly as **escaped plain text** (never raw HTML injection; validate any markdown/linkifier output against a strict allowlist + enforce CSP).
  - Support two-stage moderation: synchronous pre-broadcast filtering for high-confidence policy violations, plus asynchronous post-hoc moderation events (`MESSAGE_MODERATED { serverMsgId, action: 'redact' | 'remove', reason }`) that immediately replace or hide the message in the normalized store across all connected clients.

### 4.2 Catalog Grid with Search & Filters
- **Initial Render (Speed & SEO):**
  - Render the first page via **SSR** (for dynamic search/filter URLs) or **SSG/ISR** (for popular landing categories) so the hero catalog grid paints quickly and is fully crawlable.
- **URL as Source of Truth:**
  - Encode query, category, tags, price range, and sort order in `URLSearchParams` (`/catalog?q=sci-fi&sort=popular&tag=coop`) so views are bookmarkable, shareable, and compatible with browser Back/Forward navigation.
- **Search Ergonomics & Cancellation:**
  - **Debounce** search input (200–300ms) before triggering network fetches.
  - Cancel stale requests via `AbortController` and key results by normalized filter tuple so returning to a previous filter hits cache instantly.
- **Infinite Scroll, Virtualization & Media:**
  - Use **cursor-based pagination** (`afterCursor`) rather than offset pagination to prevent duplicate/skipped cards when catalog rankings shift.
  - Virtualize the responsive grid (row-based virtualizer) to keep memory flat after scrolling hundreds of items.
  - Serve responsive images (`srcset`, `sizes`, WebP/AVIF) with `loading="lazy"`, `decoding="async"`, and reserved `aspect-ratio` containers to keep CLS near `0`.

### 4.3 Friends List with Live Presence
- **Viewport-Scoped Subscriptions:**
  - Never subscribe to presence for a user's entire 500+ friend graph if only 15 rows are visible.
  - Combine the virtualized friends list range (or `IntersectionObserver`) with lightweight WebSocket subscription diffs (`SUBSCRIBE_PRESENCE { userIds }`, `UNSUBSCRIBE_PRESENCE { userIds }`), plus a small buffer above/below the viewport.
- **Throttling & Coalescing:**
  - Server coalesces noisy online/away/in-game flaps into batched updates (e.g., max 1 batch every 2–5 seconds per subscriber).
  - Client merges presence patches in batches to avoid cascading re-renders across the sidebar.
- **Disconnect UX:**
  - When offline or reconnecting, keep displaying the **"Last known"** presence state with a muted indicator and timestamp tooltip instead of falsely marking every friend offline during a brief network blip.

### 4.4 Real-Time Leaderboard
- **Throttled Snapshots & Deltas:**
  - High-frequency games can generate thousands of score mutations per second. Instead of pushing every individual score event, aggregate scores server-side (e.g., **Redis Sorted Sets**) and broadcast **throttled snapshots/deltas** (e.g., once per second at 1 Hz) scoped to the visible Top N (plus the current user's own rank row).
- **Smooth, Jank-Free Animations:**
  - Key rows strictly by stable `playerId` (never by rank index) and memoize row components so unchanged rows skip re-rendering.
  - Animate rank swaps using GPU-composited **CSS `transform: translateY(...)`** (FLIP technique) rather than animating layout properties (`top`, `height`), maintaining 60fps even during rapid rank churn.

### 4.5 Reusable Accessible Dropdown Component
- **Flexible Component API:**
  - Supports both **controlled** (`value`, `onChange`) and **uncontrolled** (`defaultValue`, optional `onChange`) usage.
  - Clean props: `options`, `value` / `defaultValue`, `onChange`, `renderOption` (custom row rendering), `getOptionLabel` / `getOptionValue`, `disabled`, `placeholder`, and optional `searchable` mode.
- **Accessibility (WAI-ARIA Listbox / Combobox Pattern):**
  - Non-searchable select uses a trigger button (`aria-haspopup="listbox"`, `aria-expanded`, `aria-controls`) paired with `role="listbox"` and `role="option"` (`aria-selected`). Searchable variant follows the ARIA **Combobox** pattern (`role="combobox"`, `aria-activedescendant`).
  - Full keyboard support: `ArrowDown` / `ArrowUp` (skipping disabled options), `Home` / `End`, `Enter` / `Space` to select, `Escape` to close, **type-ahead character matching** (buffered ~500ms), and deterministic **focus restoration** back to the trigger on close.
- **Positioning & Performance:**
  - Render the popup menu inside a **Portal** (`document.body` / top-layer popover) so parent `overflow: hidden` or `z-index` stacking contexts never clip it.
  - Use viewport **collision handling** (flip top/bottom, shift horizontally, constrain `max-height` to available space via Floating UI or CSS Anchor Positioning).
  - Automatically **virtualize** the option list when option counts grow large (e.g., `> 100` items), keeping open/scroll latency instantaneous while preserving `aria-setsize` and `aria-posinset` for screen readers.

---

## 5. Failure Modes, Observability & Key Trade-Offs

### 5.1 Failure Modes & Mitigations

| Failure Scenario | Blast Radius without Mitigation | Mitigation Built into Design |
| :--- | :--- | :--- |
| **SSE/WS Gateway Restart** | 50k+ clients reconnect simultaneously (thundering herd) | Exponential backoff + full jitter, admission rate limiting, stateless token verification |
| **Redis Pub/Sub Failover** | Brief gap in real-time push delivery | Client detects disconnect/heartbeat timeout → `GET /notifications?after=<id>` gap backfill |
| **Downstream API Outage** | Whole page crashes or spins indefinitely | Per-widget Error Boundaries, timeouts, SWR cached fallback, partial rendering |
| **Moderation Service Lag** | Abusive chat messages stay visible | Optimistic pre-check for critical rules + async `MESSAGE_MODERATED` redaction event |
| **Rapid User Input / Filter Thrash** | Out-of-order stale responses overwrite newer results | Debounce + `AbortController` + query-key cache isolation |

### 5.2 Core Metrics (SLIs) to Monitor
- **Real-Time Delivery:** End-to-end notification latency (`p50`, `p95`, `p99`), active connections per gateway, heartbeat drop rate, REST backfill trigger rate, reconnect storm rate.
- **API & Cache Efficiency:** CDN cache hit ratio (REST), GraphQL BFF p95 latency & persisted-query rejection rate, client deduplication/cache hit rate.
- **Frontend UX:** Core Web Vitals (**LCP** on SSR Catalog, **INP** during Chat/Dropdown interaction, **CLS** during skeleton-to-content swap), JS frame drops during notification bursts and leaderboard ticks.
