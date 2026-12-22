# Live Transport (SSE)

`@doeixd/tanstackstart-db/live-server` and `@doeixd/tanstackstart-db/live-client`
provide a hardened, framework-agnostic Server-Sent Events (SSE) push transport
with a POST control plane, per-record and per-field subscription filtering,
authentication & authorization hooks, horizontal pub/sub scaling, and
TanStack DB collection integration for both React and SolidJS 2.0.

---

## 1. Architecture overview

The live transport splits reads and subscription management into two HTTP
endpoints:

1. **SSE push stream (`GET /api/live`)** — The client opens a single
   `EventSource` per app. On connect, the server assigns a `connectionId` and
   emits a `connected` frame. Subsequent server mutations fan out matching
   `entity.create`, `entity.update`, `entity.delete`, and `entity.invalid`
   frames over the same stream.
2. **Control plane (`POST /api/live/control`)** — The client sends JSON
   `subscribe` / `unsubscribe` messages referencing its `connectionId`. The
   server validates auth, ownership, origin, body size, and subscription caps
   before mutating the bus's subscription index.

```txt
Client (LiveClient)                          Server (LiveEventBus)
───────────────────                          ─────────────────────
GET  /api/live           ───────────────►    createLiveSseHandler(bus, opts)
                         ◄── event: connected { connectionId }
POST /api/live/control   ───────────────►    createLiveControlHandler(bus, opts)
  { type: "subscribe", connectionId, entity, id?, fields? }
                         ◄── 200 { ok: true }
                         ◄── event: entity.update  (filtered by entity/id/fields)
                         ◄── : heartbeat           (every heartbeatMs)
```

### Wire format

Every SSE frame is sanitized against CR/LF/NUL injection:

- **Optional `id:` line** — emitted when `eventId` is passed, exposed on the
  client as `live.lastEventId` (standard `Last-Event-ID` support for custom
  replay-capable backends).
- **`event:` line** — one of:
  - `connected` — `{ type: "connected", connectionId }`
  - `entity.create` — `{ type: "create", entity, value, eventId? }`
  - `entity.update` — `{ type: "update", entity, id, value?, changed?, eventId? }`
  - `entity.delete` — `{ type: "delete", entity, id, eventId? }`
  - `entity.invalid` — `{ type: "invalid", entity, eventId? }` (or `{ type: "invalid", scope: "connection" }`)
  - `__dropped` — `{ type: "__dropped", reason: "queue_full", max }` when per-connection backpressure drops frames (client translates this into an entity invalidation so collections refetch).
- **Heartbeat comment** — `: heartbeat\n\n` sent every `heartbeatMs` (default
  `30_000` ms) to keep proxies from closing idle connections.

---

## 2. Server: `createLiveEventBus`

`createLiveEventBus(options?)` creates the in-memory subscription index and
fanout engine. It maintains an entity reverse index so broadcasts only inspect
subscriptions matching the mutated entity.

```ts
import {
  createLiveEventBus,
  createLiveSseHandler,
  createLiveControlHandler,
} from "@doeixd/tanstackstart-db/live-server";

export const liveBus = createLiveEventBus({
  maxQueueSize: 1000,
  maxQueueBytesPerConnection: 16 * 1024 * 1024,
  maxConnections: 10_000,
  maxSubscriptions: 500,
  onConnect: ({ connectionId, principal }) => {
    console.log("connected", connectionId, principal);
  },
  onDisconnect: ({ connectionId }) => {
    console.log("disconnected", connectionId);
  },
  onSubscribe: ({ connectionId, subscription }) => {
    console.log("subscribed", connectionId, subscription);
  },
  onUnsubscribe: ({ connectionId, subscription }) => {
    console.log("unsubscribed", connectionId, subscription);
  },
  onError: (error) => {
    console.error("live bus error", error);
  },
});
```

### Bus options (`LiveEventBusOptions`)

| Option                       | Default             | Description                                                                   |
| ---------------------------- | ------------------- | ----------------------------------------------------------------------------- |
| `maxQueueSize`               | `1000`              | Max events per microtask drain window before dropping + sending `__dropped`.  |
| `maxQueueBytesPerConnection` | `16 MiB`            | Approximate byte cap per connection per drain window.                         |
| `maxConnections`             | `10_000`            | Max concurrent connections (`addConnection` throws when exceeded).            |
| `maxSubscriptions`           | `500`               | Max active subscriptions per connection.                                      |
| `createConnectionId`         | `crypto.randomUUID` | Custom connection ID generator (useful for deterministic tests).              |
| `pubsub`                     | `undefined`         | Optional `LivePubSubAdapter` for multi-node horizontal scaling.               |
| `onConnect`                  | `undefined`         | Hook called when a connection is registered (`{ connectionId, principal? }`). |
| `onDisconnect`               | `undefined`         | Hook called when a connection is removed (`{ connectionId, principal? }`).    |
| `onSubscribe`                | `undefined`         | Hook called when a new subscription is added.                                 |
| `onUnsubscribe`              | `undefined`         | Hook called when a subscription is removed.                                   |
| `onError`                    | `console.error`     | Error sink for lifecycle hook or `pubsub` adapter failures.                   |

### Emitting events

```ts
// Entity created
liveBus.create("Post", { id: "post_1", title: "Hello", likes: 0 }, { eventId: "evt_1" });

// Entity updated (full row, partial field-only, or both)
liveBus.update("Post", "post_1", {
  changed: ["likes"],
  value: { id: "post_1", title: "Hello", likes: 1 },
  eventId: "evt_2",
});

// Entity deleted
liveBus.delete("Post", "post_1", { eventId: "evt_3" });

// Force subscribers to refetch
liveBus.invalidate("Post");

// Generic structured event (also forwarded through pubsub when configured)
liveBus.publish({ type: "update", entity: "Post", id: "post_1", changed: ["title"] });

// Connection-scoped list helpers
const conn = liveBus.connection(connectionId);
conn?.prependNode("Post", "post_2", { id: "post_2", title: "New" });
conn?.appendNode("Post", "post_3", { id: "post_3", title: "Older" });
conn?.deleteEdge("Post", "post_2");
conn?.invalidate("Post"); // or conn?.invalidate() for the entire connection
```

### Backpressure, stats & disposal

- **Drain-window backpressure**: Per-connection event and byte counters reset
  via `queueMicrotask`, so healthy long-lived connections never hit cumulative
  caps. If a burst exceeds `maxQueueSize` / `maxQueueBytesPerConnection` or the
  underlying `ReadableStream` signals backpressure (`controller.desiredSize <= 0`),
  frames are dropped, `stats.dropped` increments, and a `__dropped` event is
  emitted so the client invalidates and refetches.
- **Dead-stream cleanup**: Any enqueue error, heartbeat write error, request
  `abort`, or stream `cancel()` tears down the connection and clears its
  subscriptions immediately.
- **Observability**: Read `liveBus.stats` (`{ connections, subscriptions, dropped, totalBytesQueued }`),
  `liveBus.getConnectionInfo(connectionId)`, and `liveBus.closed`.
- **Disposal**: Call `liveBus.close()` or use TC39 Explicit Resource Management
  (`using bus = createLiveEventBus()` — implements `[Symbol.dispose]()`).
  Closing tears down all connections and closes the `pubsub` adapter if present.

---

## 3. HTTP handlers: `createLiveSseHandler` & `createLiveControlHandler`

Both handlers use standard Web `Request` / `Response` objects, so they plug
directly into TanStack Start API routes, Hono, Bun, Deno, Cloudflare Workers,
or Node HTTP adapters.

```ts
import {
  createLiveEventBus,
  createLiveSseHandler,
  createLiveControlHandler,
} from "@doeixd/tanstackstart-db/live-server";

const bus = createLiveEventBus();

// GET /api/live
export const GET = createLiveSseHandler(bus, {
  authenticate: async (request) => getSessionUser(request),
  allowedOrigins: ["https://app.example.com"],
  requireOrigin: true,
  heartbeatMs: 25_000,
});

// POST /api/live/control
export const POST = createLiveControlHandler(bus, {
  authenticate: async (request) => getSessionUser(request),
  matchPrincipal: (connUser, reqUser) =>
    (connUser as { id: string }).id === (reqUser as { id: string }).id,
  authorizeSubscribe: async ({ principal, entity, id }) => {
    const user = principal as { id: string; role: string };
    if (entity === "AdminAuditLog") return user.role === "admin";
    if (entity === "PrivateNote" && id !== undefined) {
      return userOwnsNote(user.id, String(id));
    }
    return true;
  },
  allowedOrigins: ["https://app.example.com"],
  requireOrigin: true,
  maxBodyBytes: 16 * 1024,
  maxSubscriptions: 100,
});
```

### SSE response headers & status codes

`createLiveSseHandler` returns:

- `200 OK` with `Content-Type: text/event-stream`,
  `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`.
- `401 Unauthorized` when `authenticate` returns `null`, `undefined`, `false`,
  or throws.
- `403 Forbidden` when `allowedOrigins` / `requireOrigin` rejects the `Origin`
  header.
- `499` if `request.signal` is already aborted.
- `503 Service Unavailable` if `bus.closed` is `true`.

When `authenticate` is omitted, `createLiveSseHandler` returns a synchronous
`(request: Request) => Response`; when `authenticate` is provided, it returns
`(request: Request) => Promise<Response>`.

---

## 4. Security & hardening reference

`createLiveControlHandler` enforces strict HTTP and authorization checks by
default:

| Check                            | Option                                    | Failure Status                           | Error Code                                                   |
| -------------------------------- | ----------------------------------------- | ---------------------------------------- | ------------------------------------------------------------ |
| HTTP method (`POST` only)        | Built-in                                  | `405 Method Not Allowed` (`Allow: POST`) | `method_not_allowed`                                         |
| Origin / CSRF check              | `allowedOrigins`, `requireOrigin`         | `403 Forbidden`                          | `forbidden_origin`                                           |
| Authentication                   | `authenticate(request)`                   | `401 Unauthorized`                       | `unauthorized`                                               |
| `Content-Type: application/json` | Built-in                                  | `415 Unsupported Media Type`             | `unsupported_media_type`                                     |
| Streaming UTF-8 body cap         | `maxBodyBytes` (default 64 KiB)           | `413 Payload Too Large`                  | `body_too_large`                                             |
| JSON & payload shape validation  | Built-in (entity/id/fields length limits) | `400 Bad Request`                        | `invalid_json`, `invalid_type`, `missing_connectionId`, etc. |
| Active connection lookup         | Built-in                                  | `404 Not Found`                          | `unknown_connection`                                         |
| Connection ownership binding     | `authenticate` + `matchPrincipal`         | `403 Forbidden`                          | `forbidden`                                                  |
| Per-subscription authorization   | `authorizeSubscribe(ctx)`                 | `403 Forbidden`                          | `forbidden`                                                  |
| Per-connection subscription cap  | `maxSubscriptions` (bus & handler min)    | `429 Too Many Requests`                  | `too_many_subscriptions`                                     |

Important security details:

- **Connection ownership binding**: When `authenticate` is provided on both the
  SSE handler and the control handler, the principal returned during `GET /api/live`
  is bound to the `connectionId`. Every `POST /api/live/control` request verifies
  that the caller's principal matches the connection's owner — preventing a
  different authenticated user from subscribing or unsubscribing someone else's
  connection even if they guess or intercept the `connectionId`. By default
  principals are compared with `Object.is`; pass `matchPrincipal` whenever
  `authenticate` returns fresh objects per request (such as `{ userId }`).
- **Streaming UTF-8 byte enforcement**: `maxBodyBytes` counts actual bytes read
  from `request.body.getReader()` in addition to checking `Content-Length`, so
  chunked requests or spoofed `Content-Length` headers cannot bypass the cap.
- **`authorizeSubscribe` context**: Receives
  `{ principal, entity, id?, fields?, connectionId, request }` and may return
  a `boolean` or `Promise<boolean>`. Throwing or returning `false` responds
  with `403 Forbidden`.

---

## 5. Horizontal scaling (`LivePubSubAdapter`)

A single `LiveEventBus` fans out in-memory to connections attached to that
process. To scale across multiple server instances, pass a `LivePubSubAdapter`
to `createLiveEventBus({ pubsub })`:

```ts
export interface LivePubSubAdapter {
  publish(event: LiveServerEvent): void | Promise<void>;
  subscribe(handler: (event: LiveServerEvent) => void): () => void;
  close?(): void | Promise<void>;
}
```

The bus tags every outbound event with a unique `origin` ID and ignores echoed
events carrying its own `origin`, so local delivery happens immediately without
duplicate fanout.

### Example: Redis Pub/Sub adapter

```ts
import Redis from "ioredis";
import {
  createLiveEventBus,
  type LivePubSubAdapter,
  type LiveServerEvent,
} from "@doeixd/tanstackstart-db/live-server";

function createRedisPubSubAdapter(
  redisUrl: string,
  channel = "tanstackstart:live",
): LivePubSubAdapter {
  const pub = new Redis(redisUrl);
  const sub = new Redis(redisUrl);

  return {
    async publish(event) {
      await pub.publish(channel, JSON.stringify(event));
    },
    subscribe(handler) {
      const onMessage = (ch: string, message: string) => {
        if (ch !== channel) return;
        try {
          handler(JSON.parse(message) as LiveServerEvent);
        } catch {
          // ignore malformed messages
        }
      };
      sub.on("message", onMessage);
      void sub.subscribe(channel);
      return () => {
        sub.off("message", onMessage);
        void sub.unsubscribe(channel);
      };
    },
    async close() {
      await Promise.all([pub.quit(), sub.quit()]);
    },
  };
}

export const liveBus = createLiveEventBus({
  pubsub: createRedisPubSubAdapter(process.env.REDIS_URL!),
});
```

The same interface works with Postgres `LISTEN`/`NOTIFY`, NATS, Cloudflare
Durable Objects, or `BroadcastChannel` for multi-worker setups.

---

## 6. Client: `createLiveClient`

`@doeixd/tanstackstart-db/live-client` is framework-neutral and manages the
single `EventSource` connection, automatic re-subscription on reconnect,
per-subscriber microtask buffering, and backoff.

```ts
import { createLiveClient } from "@doeixd/tanstackstart-db/live-client";

export const live = createLiveClient({
  url: "/api/live",
  // controlUrl defaults to "/api/live/control"
  reconnect: true,
  reconnectDelay: 1000,
  maxReconnectDelay: 30_000,
  maxReconnectAttempts: 10,
  jitter: true,
  headers: { "X-Client-Version": "1" },
  onLiveError: (error, { kind }) => {
    console.warn(`[live:${kind}]`, error);
  },
});

// Observe connection status transitions
const stopStatus = live.onStatusChange((status) => {
  // "idle" | "connecting" | "open" | "connected" | "reconnecting" | "disconnected" | "closed" | "error"
  console.log("live status:", status);
});

// Field-level & record-level subscriptions
const unsubscribe = live.subscribe<{ id: string; likes: number }>(
  "Post",
  (event) => {
    if (event.type === "update") {
      console.log("updated likes:", event.id, event.changed, event.value);
    }
  },
  { id: "post_1", fields: ["likes"] },
);

// Clean teardown
unsubscribe();
stopStatus();
live.disconnect(); // or live.close(), or `using live = createLiveClient(...)`
```

### Client options (`CreateLiveClientOptions`)

| Option                 | Default            | Description                                                                             |
| ---------------------- | ------------------ | --------------------------------------------------------------------------------------- |
| `url`                  | _(required)_       | SSE endpoint URL (e.g. `"/api/live"`).                                                  |
| `controlUrl`           | `${url}/control`   | Control POST endpoint URL.                                                              |
| `fetch`                | `globalThis.fetch` | Custom `fetch` implementation (for auth headers or tests).                              |
| `eventSourceCtor`      | `EventSource`      | Custom `EventSource` constructor (e.g. polyfill or mock in Node tests).                 |
| `reconnect`            | `true`             | Automatically reconnect when the SSE connection closes.                                 |
| `reconnectDelay`       | `1000`             | Base reconnect delay in ms.                                                             |
| `maxReconnectDelay`    | `30000`            | Maximum backoff cap in ms.                                                              |
| `maxReconnectAttempts` | `Infinity`         | Max consecutive reconnect attempts before transitioning to `"disconnected"` + error.    |
| `jitter`               | `true`             | Full-jitter exponential backoff (`[1, cap]`) to prevent reconnect storms.               |
| `maxQueueSize`         | `1000`             | Per-subscriber buffer size before dropping oldest queued events.                        |
| `onLiveError`          | `console.error`    | Detailed error callback `(error, { kind: "parse" \| "send" \| "sse" \| "callback" })`.  |
| `onError`              | `undefined`        | Simplified `(error: Error) => void` error callback invoked alongside `onLiveError`.     |
| `headers`              | `undefined`        | Extra headers attached to control `POST` requests (sent with `credentials: "include"`). |

### Client lifecycle & disposal

- **`onStatusChange(listener)`** (alias `subscribeStatus`) notifies on every
  status transition and returns an unsubscribe function.
- **Full listener detachment**: Every reconnect, `disconnect()`, or `close()`
  removes all named SSE listeners (`connected`, `__dropped`, `entity.create`,
  `entity.update`, `entity.delete`, `entity.invalid`) and closes the previous
  `EventSource`.
- **`disconnect()` vs `close()`**: `disconnect()` tears down the client and
  transitions `status` to `"disconnected"`; `close()` tears down and transitions
  to `"closed"`. `[Symbol.dispose]()` delegates to `disconnect()`.

---

## 7. Syncing into TanStack DB collections (`liveCollectionOptions`)

`liveCollectionOptions` turns a `LiveClient` entity subscription into a native
TanStack DB `Collection` config:

```ts
import { createCollection } from "@tanstack/db";
import { createLiveClient, liveCollectionOptions } from "@doeixd/tanstackstart-db/live-client";

interface Post {
  readonly id: string;
  readonly title: string;
  readonly likes: number;
}

const live = createLiveClient({ url: "/api/live" });

export const livePosts = createCollection(
  liveCollectionOptions<Post>({
    id: "posts",
    entity: "Post",
    live,
    initialFetch: () => fetch("/api/posts").then((r) => r.json()),
    fields: ["id", "title", "likes"],
  }),
);
```

How events are applied:

- `initialFetch` (optional) seeds the collection on mount and on `utils.refetch()`.
- `create` and full-row `update` events upsert directly into the collection.
- Partial field-only `update` events (no `value`) and `invalid` / `__dropped`
  events trigger `refetch()` when `initialFetch` is provided.
- `delete` events delete the key from the collection (unless
  `onDeleteMissing(id)` returns `true`).
- `collection.utils` exposes `refetch()`, `subscribe(cb, opts?)`, `getItems()`,
  `live`, and `dispose()`.

---

## 8. Consuming live collections in React & SolidJS 2.0

Because `live-client` is framework-neutral, UI hooks live in their respective
framework entrypoints:

### React (`@doeixd/tanstackstart-db/react`)

```tsx
import { useLiveCollection } from "@doeixd/tanstackstart-db/react";
import { livePosts } from "./live-posts";
import { postCard } from "./views";

export function LivePostList() {
  const posts = useLiveCollection({ collection: livePosts, view: postCard });

  return (
    <ul>
      {posts.map((post) => (
        <li key={post.id}>
          {post.title} ({post.likes})
        </li>
      ))}
    </ul>
  );
}
```

### SolidJS 2.0 (`@doeixd/tanstackstart-db/solid`)

```tsx
import { For } from "solid-js";
import { createLiveCollection } from "@doeixd/tanstackstart-db/solid";
import { livePosts } from "./live-posts";
import { postCard } from "./views";

export function LivePostList() {
  const posts = createLiveCollection({ collection: livePosts, view: postCard });

  return (
    <ul>
      <For each={posts()}>
        {(post) => (
          <li>
            {post.title} ({post.likes})
          </li>
        )}
      </For>
    </ul>
  );
}
```

Both `useLiveCollection` and `createLiveCollection` also accept `{ collection }`
without `view` to return unmasked `TItem` rows.
