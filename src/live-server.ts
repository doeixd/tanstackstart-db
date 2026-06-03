/**
 * Server-side helpers for the live SSE transport.
 *
 * The bus is the in-memory fanout that tracks per-connection
 * subscriptions and emits events to interested clients. It is
 * intentionally framework-agnostic — wire it to Hono, Express, Bun,
 * Deno, or a raw `Request`/`Response` handler. The default fanout is
 * best-effort and does not persist events; supply your own durable
 * bus to add `Last-Event-ID` replay.
 */

const MAX_ENTITY_NAME_LEN = 64;
const MAX_ID_LEN = 256;
const MAX_FIELDS_PER_SUB = 32;
const MAX_FIELD_NAME_LEN = 64;
const MAX_CONNECTIONS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_QUEUE_BYTES_PER_CONN = 16 * 1024 * 1024;

/**
 * A single server-side subscription, scoped to one connection.
 */
export interface LiveSubscription {
  readonly entity: string;
  readonly id?: string | number;
  readonly fields?: ReadonlyArray<string>;
}

interface ConnectionEntry {
  readonly id: string;
  /**
   * Send a fully-encoded SSE frame to the underlying stream. The bus
   * builds the frame (sanitizing the `event` name and `data` payload)
   * and passes it to this function as a single string. Implementations
   * should treat any thrown error as a signal to tear the connection
   * down.
   */
  readonly send: (frame: string) => void;
  readonly subscriptions: Set<string>;
  readonly createdAt: number;
  /** Number of events successfully sent to the underlying transport. */
  eventsSent: number;
  /** Number of events dropped because the queue was full. */
  dropped: number;
  /** Approximate bytes queued (enqueued frames whose underlying transport has not yet ACKed). */
  bytes: number;
  closed: boolean;
}

interface SubscriptionEntry {
  readonly sub: LiveSubscription;
  readonly connectionIds: Set<string>;
}

const subscriptionKey = (sub: LiveSubscription): string => {
  const id = sub.id === undefined ? "*" : `${typeof sub.id}:${sub.id}`;
  const fields = sub.fields ? [...sub.fields].sort().join(",") : "*";
  return `${sub.entity}|${id}|${fields}`;
};

const idEquals = (a: string | number | undefined, b: string | number | undefined): boolean => {
  if (a === undefined || b === undefined) return true;
  return String(a) === String(b);
};

const intersects = (
  a: ReadonlyArray<string> | undefined,
  b: ReadonlyArray<string> | undefined,
): boolean => {
  if (!a || !b) return true;
  if (a.length === 0 || b.length === 0) return true;
  const set = new Set(a);
  for (const item of b) if (set.has(item)) return true;
  return false;
};
/**
 * Sanitize a string for use as an SSE `event` name. Per the SSE spec,
 * the `event` field must not contain U+000A (LF), U+000D (CR), or
 * U+0000 (NUL). Replace any such characters with a safe alternative
 * so a malicious or buggy value cannot break out of the field and
 * inject a fake `data:` / `event:` line.
 */
// eslint-disable-next-line no-control-regex
const sanitizeEvent = (event: string): string => event.replace(/[\r\n\0]/g, "_");

/**
 * Sanitize a string for use as SSE `data:` content. Per the SSE spec,
 * the `data:` field must not contain CR or LF; newlines split the
 * event into multiple lines. We split on any newline and prefix every
 * line with `data: ` so the wire format is always valid.
 */
const sanitizeData = (data: string): string => {
  if (data.length === 0) return "data: \n\n";
  return (
    data
      .split(/\r\n|\n|\r/)
      .map((line) => `data: ${line}\n`)
      .join("") + "\n"
  );
};

/**
 * A connection handle, used by connection-scoped emitters like
 * `connection(connectionId).prependNode(...)`.
 */
export interface LiveConnectionHandle {
  /** Append a node to the connection's list. */
  appendNode(entity: string, id: string | number, value: unknown): void;
  /** Prepend a node to the connection's list. */
  prependNode(entity: string, id: string | number, value: unknown): void;
  /** Delete an edge from the connection's list. */
  deleteEdge(entity: string, id: string | number): void;
  /** Invalidate the connection, forcing it to refetch. */
  invalidate(): void;
}

export interface LiveEventBusOptions {
  /**
   * Maximum number of events buffered per connection. If a connection
   * exceeds this, new events are dropped and a `__dropped` event is
   * sent so the client can detect the loss. Defaults to `1000`.
   */
  readonly maxQueueSize?: number;
  /**
   * Approximate byte cap on per-connection queued frames. Frames that
   * would exceed this cap are dropped. Defaults to 16 MiB.
   */
  readonly maxQueueBytesPerConnection?: number;
  /**
   * Maximum number of concurrent connections. Defaults to 10,000.
   * `addConnection` beyond this limit rejects by throwing.
   */
  readonly maxConnections?: number;
  /**
   * Factory for connection IDs. Defaults to `crypto.randomUUID()`.
   * Override for deterministic IDs in tests.
   */
  readonly createConnectionId?: () => string;
}

export interface LiveEventBusStats {
  readonly connections: number;
  readonly subscriptions: number;
  readonly dropped: number;
  readonly totalBytesQueued: number;
}

export interface LiveEventBus {
  /**
   * Register a new connection. The `send` callback receives a
   * pre-encoded SSE frame (one or more lines, terminated by a blank
   * line). Returns a teardown function that removes the connection
   * and stops all fanout to it.
   */
  addConnection(send: (frame: string) => void): {
    readonly connectionId: string;
    readonly teardown: () => void;
  };
  /**
   * Subscribe a connection to an entity (and optionally a specific
   * record and field set). Called by the control POST handler.
   */
  subscribe(connectionId: string, sub: LiveSubscription): boolean;
  /**
   * Unsubscribe a connection from a previously subscribed entity.
   * No-op if the subscription does not exist.
   */
  unsubscribe(connectionId: string, sub: LiveSubscription): boolean;
  /**
   * Emit an `update` event. Fans out to all connections whose
   * subscriptions intersect `entity` + (optional) `id` + (optional)
   * `changed` field paths.
   */
  update<T = unknown>(
    entity: string,
    id: string | number,
    options?: { changed?: ReadonlyArray<string>; value?: T; eventId?: string },
  ): void;
  /**
   * Emit a `create` event. Fans out to all connections subscribed to
   * `entity`. Server-side callers are responsible for ensuring the
   * record was actually created.
   */
  create<T = unknown>(entity: string, value: T, options?: { eventId?: string }): void;
  /**
   * Emit a `delete` event. Fans out to connections subscribed to
   * `entity` and `id`.
   */
  delete(entity: string, id: string | number, options?: { eventId?: string }): void;
  /**
   * Emit an `invalid` event. Forces all subscribers to the entity to
   * refetch.
   */
  invalidate(entity: string, options?: { eventId?: string }): void;
  /**
   * Get a scoped emitter for a single connection. Used for
   * connection-scoped list events. Returns `undefined` if the
   * connection is unknown.
   */
  connection(connectionId: string): LiveConnectionHandle | undefined;
  /**
   * Inspect the current state of the bus. Useful for tests and
   * observability.
   */
  readonly stats: LiveEventBusStats;
  /**
   * Tear down the bus: every connection's teardown is invoked and
   * state is cleared. After `close()`, `addConnection` rejects.
   */
  close(): void;
  /** Whether `close()` has been called. */
  readonly closed: boolean;
}

const DEFAULTS = {
  maxQueueSize: 1000,
  maxQueueBytesPerConnection: MAX_QUEUE_BYTES_PER_CONN,
  maxConnections: MAX_CONNECTIONS,
} as const;

const safeStringify = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
};

/**
 * Create an in-memory {@link LiveEventBus}. The bus is the single
 * source of truth for "who is subscribed to what"; the SSE handler is
 * just a transport.
 *
 * @example
 * ```ts
 * import { Hono } from "hono";
 * import { createLiveEventBus, createLiveSseHandler, createLiveControlHandler } from "@doeixd/tanstackstart-db/live-server";
 *
 * const bus = createLiveEventBus();
 *
 * const app = new Hono();
 * app.get("/api/live", createLiveSseHandler(bus));
 * app.post("/api/live/control", createLiveControlHandler(bus));
 *
 * // After a mutation:
 * bus.update("Post", postId, { changed: ["likes"] });
 * ```
 */
export function createLiveEventBus(options: LiveEventBusOptions = {}): LiveEventBus {
  const maxQueueSize = options.maxQueueSize ?? DEFAULTS.maxQueueSize;
  const maxQueueBytes = options.maxQueueBytesPerConnection ?? DEFAULTS.maxQueueBytesPerConnection;
  const maxConnections = options.maxConnections ?? DEFAULTS.maxConnections;
  const createConnectionId =
    options.createConnectionId ??
    (() => {
      if (typeof globalThis !== "undefined" && globalThis.crypto?.randomUUID) {
        return globalThis.crypto.randomUUID();
      }
      return `conn_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
    });

  const connections = new Map<string, ConnectionEntry>();
  /** Subscriptions indexed by subscription key, with their connection IDs. */
  const subscriptionIndex = new Map<string, SubscriptionEntry>();
  /**
   * Reverse index: for each entity, the set of subscription keys
   * matching it. Used so each broadcast only iterates subscriptions
   * for the relevant entity (O(matching subs) instead of O(all subs)).
   */
  const entityIndex = new Map<string, Set<string>>();
  let totalDropped = 0;
  let totalSubs = 0;
  let totalBytesQueued = 0;
  let closed = false;

  const removeConnection = (entry: ConnectionEntry): void => {
    if (entry.closed) return;
    entry.closed = true;
    connections.delete(entry.id);
    totalBytesQueued -= entry.bytes;
    entry.bytes = 0;
    for (const subKey of entry.subscriptions) {
      const existing = subscriptionIndex.get(subKey);
      if (!existing) continue;
      existing.connectionIds.delete(entry.id);
      totalSubs -= 1;
      if (existing.connectionIds.size === 0) {
        subscriptionIndex.delete(subKey);
        const idx = entityIndex.get(existing.sub.entity);
        if (idx) idx.delete(subKey);
      }
    }
    entry.subscriptions.clear();
  };

  /**
   * Send a pre-encoded SSE frame to a connection. Applies the byte
   * cap and event-count cap, drops events when the cap is reached
   * (with a `__dropped` notification), and tears the connection
   * down on transport errors. Does NOT apply subscription filtering
   * — callers are responsible for that.
   */
  const sendFrame = (entry: ConnectionEntry, frame: string): boolean => {
    if (entry.closed) return false;
    if (entry.eventsSent >= maxQueueSize || entry.bytes >= maxQueueBytes) {
      entry.dropped += 1;
      totalDropped += 1;
      const dropData = safeStringify({ reason: "queue_full", max: maxQueueSize });
      if (dropData) {
        const dropFrame = `event: __dropped\n${sanitizeData(dropData)}`;
        try {
          entry.send(dropFrame);
          entry.bytes += dropFrame.length;
          totalBytesQueued += dropFrame.length;
        } catch {
          removeConnection(entry);
        }
      }
      return false;
    }
    try {
      entry.send(frame);
      entry.bytes += frame.length;
      totalBytesQueued += frame.length;
      entry.eventsSent += 1;
      return true;
    } catch {
      removeConnection(entry);
      return false;
    }
  };

  /**
   * Build a sanitized SSE frame and send it to a connection. Applies
   * the "drop pre-subscription events" filter, the byte/event caps,
   * and the transport-error teardown.
   */
  const sendToConnection = (entry: ConnectionEntry, event: string, data: string): boolean => {
    if (entry.closed) return false;
    if (entry.subscriptions.size === 0 && event !== "connected") {
      // Pre-subscription events are dropped silently; the connection
      // is alive but not yet interested in anything.
      return false;
    }
    const safeName = sanitizeEvent(event);
    const safeData = sanitizeData(data);
    return sendFrame(entry, `event: ${safeName}\n${safeData}`);
  };

  const subscriptionMatches = (
    sub: LiveSubscription,
    entity: string,
    id?: string | number,
    changed?: ReadonlyArray<string>,
  ): boolean => {
    if (sub.entity !== entity) return false;
    if (!idEquals(sub.id, id)) return false;
    if (sub.fields && changed) return intersects(sub.fields, changed);
    return true;
  };

  const broadcast = (
    eventName: string,
    entity: string,
    payload: Record<string, unknown>,
    matches: (sub: LiveSubscription) => boolean,
  ): void => {
    // Stringify the payload once and reuse for every recipient.
    const data = safeStringify(payload);
    if (data === undefined) return;
    const subKeys = entityIndex.get(entity);
    if (!subKeys) return;
    for (const subKey of subKeys) {
      const entry = subscriptionIndex.get(subKey);
      if (!entry) continue;
      if (!matches(entry.sub)) continue;
      // Copy because we may mutate the set while iterating (if a
      // send error tears down a connection and removes its sub).
      const connIds = Array.from(entry.connectionIds);
      for (const connId of connIds) {
        const conn = connections.get(connId);
        if (!conn) continue;
        sendToConnection(conn, eventName, data);
      }
    }
  };

  const update: LiveEventBus["update"] = (entity, id, options) => {
    const payload: Record<string, unknown> = { type: "update", entity, id };
    if (options?.value !== undefined) payload["value"] = options.value;
    if (options?.changed) payload["changed"] = [...options.changed];
    if (options?.eventId) payload["eventId"] = options.eventId;
    broadcast("entity.update", entity, payload, (sub) =>
      subscriptionMatches(sub, entity, id, options?.changed),
    );
  };

  const create: LiveEventBus["create"] = (entity, value, options) => {
    const payload: Record<string, unknown> = { type: "create", entity, value };
    if (options?.eventId) payload["eventId"] = options.eventId;
    broadcast("entity.create", entity, payload, (sub) => subscriptionMatches(sub, entity));
  };

  const del: LiveEventBus["delete"] = (entity, id, options) => {
    const payload: Record<string, unknown> = { type: "delete", entity, id };
    if (options?.eventId) payload["eventId"] = options.eventId;
    broadcast("entity.delete", entity, payload, (sub) => subscriptionMatches(sub, entity, id));
  };

  const invalidate: LiveEventBus["invalidate"] = (entity, options) => {
    const payload: Record<string, unknown> = { type: "invalid", entity };
    if (options?.eventId) payload["eventId"] = options.eventId;
    broadcast("entity.invalid", entity, payload, (sub) => subscriptionMatches(sub, entity));
  };

  /**
   * Emit a per-connection event. Bypasses subscription filtering
   * (the connection handle is explicit, opt-in) but still applies
   * the byte/event cap and the transport-error teardown.
   */
  const emitToHandle = (entry: ConnectionEntry, event: string, data: string): boolean => {
    if (entry.closed) return false;
    const safeName = sanitizeEvent(event);
    const safeData = sanitizeData(data);
    return sendFrame(entry, `event: ${safeName}\n${safeData}`);
  };

  const connection: LiveEventBus["connection"] = (connectionId) => {
    const entry = connections.get(connectionId);
    if (!entry) return undefined;
    return {
      appendNode(entity, id, value) {
        const data = safeStringify({ type: "create", entity, id, value, edge: "append" });
        if (data) emitToHandle(entry, "entity.create", data);
      },
      prependNode(entity, id, value) {
        const data = safeStringify({ type: "create", entity, id, value, edge: "prepend" });
        if (data) emitToHandle(entry, "entity.create", data);
      },
      deleteEdge(entity, id) {
        const data = safeStringify({ type: "delete", entity, id, edge: true });
        if (data) emitToHandle(entry, "entity.delete", data);
      },
      invalidate() {
        const data = safeStringify({ type: "invalid" });
        if (data) emitToHandle(entry, "entity.invalid", data);
      },
    };
  };

  return {
    addConnection(send) {
      if (closed) throw new Error("LiveEventBus is closed");
      if (connections.size >= maxConnections) {
        throw new Error(
          `LiveEventBus connection limit reached (${maxConnections}); refusing new connections.`,
        );
      }
      const connectionId = createConnectionId();
      if (!connectionId || typeof connectionId !== "string" || connectionId.length === 0) {
        throw new Error("createConnectionId must return a non-empty string");
      }
      if (connections.has(connectionId)) {
        throw new Error(
          `LiveEventBus: duplicate connectionId "${connectionId}"; check createConnectionId factory.`,
        );
      }
      const entry: ConnectionEntry = {
        id: connectionId,
        send: (frame) => {
          // Caller passes an already-encoded SSE frame (one or more
          // lines + blank line). Forwards as-is.
          send(frame);
        },
        subscriptions: new Set(),
        createdAt: Date.now(),
        eventsSent: 0,
        dropped: 0,
        bytes: 0,
        closed: false,
      };
      connections.set(connectionId, entry);
      // Send the connected event so the client can resolve its id.
      const connectedData = safeStringify({ type: "connected", connectionId });
      if (connectedData) {
        const connectedFrame = `event: connected\n${sanitizeData(connectedData)}`;
        try {
          entry.send(connectedFrame);
          entry.bytes += connectedFrame.length;
          totalBytesQueued += connectedFrame.length;
        } catch {
          removeConnection(entry);
        }
      }
      return {
        connectionId,
        teardown: () => {
          removeConnection(entry);
        },
      };
    },
    subscribe(connectionId, sub) {
      if (closed) return false;
      const entry = connections.get(connectionId);
      if (!entry || entry.closed) return false;
      const key = subscriptionKey(sub);
      entry.subscriptions.add(key);
      const existing = subscriptionIndex.get(key);
      if (existing) {
        if (!existing.connectionIds.has(connectionId)) {
          existing.connectionIds.add(connectionId);
          totalSubs += 1;
        }
      } else {
        subscriptionIndex.set(key, { sub, connectionIds: new Set([connectionId]) });
        totalSubs += 1;
        const idx = entityIndex.get(sub.entity) ?? new Set<string>();
        idx.add(key);
        entityIndex.set(sub.entity, idx);
      }
      return true;
    },
    unsubscribe(connectionId, sub) {
      if (closed) return false;
      const entry = connections.get(connectionId);
      if (!entry) return false;
      const key = subscriptionKey(sub);
      if (!entry.subscriptions.delete(key)) return false;
      const existing = subscriptionIndex.get(key);
      if (existing) {
        existing.connectionIds.delete(connectionId);
        totalSubs -= 1;
        if (existing.connectionIds.size === 0) {
          subscriptionIndex.delete(key);
          const idx = entityIndex.get(existing.sub.entity);
          if (idx) {
            idx.delete(key);
            if (idx.size === 0) entityIndex.delete(existing.sub.entity);
          }
        }
      }
      return true;
    },
    update,
    create,
    delete: del,
    invalidate,
    connection,
    get stats(): LiveEventBusStats {
      return {
        connections: connections.size,
        subscriptions: totalSubs,
        dropped: totalDropped,
        totalBytesQueued,
      };
    },
    close() {
      if (closed) return;
      closed = true;
      // Run every connection's teardown so transports can clean up.
      for (const entry of Array.from(connections.values())) {
        removeConnection(entry);
      }
    },
    get closed() {
      return closed;
    },
  };
}

/**
 * Create a `Request → Response` handler that opens an SSE stream to
 * the bus. The returned function is framework-agnostic: pass the
 * `Request` and get back a `Response` with `Content-Type:
 * text/event-stream`.
 *
 * @example
 * ```ts
 * app.get("/api/live", createLiveSseHandler(bus));
 * ```
 */
export function createLiveSseHandler(bus: LiveEventBus): (request: Request) => Response {
  const encoder = new TextEncoder();
  return (request: Request): Response => {
    if (request.signal?.aborted) {
      return new Response(null, { status: 499 });
    }
    let teardown: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (frame: string) => {
          try {
            controller.enqueue(encoder.encode(frame));
          } catch {
            // controller already closed
          }
        };
        const handle = bus.addConnection(send);
        teardown = handle.teardown;

        // Heartbeat every 30s to keep proxies from closing the connection
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: heartbeat\n\n`));
          } catch {
            if (heartbeat !== null) {
              clearInterval(heartbeat);
              heartbeat = null;
            }
          }
        }, 30000);

        const cleanup = () => {
          if (heartbeat !== null) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          if (teardown) {
            teardown();
            teardown = null;
          }
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        request.signal?.addEventListener("abort", cleanup);
      },
      cancel() {
        if (heartbeat !== null) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (teardown) {
          teardown();
          teardown = null;
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  };
}

/**
 * Create a `Request → Response` handler for control messages
 * (subscribe / unsubscribe). Returns a JSON response.
 *
 * The request body must be a JSON object with the following shape:
 *
 * ```json
 * {
 *   "type": "subscribe" | "unsubscribe",
 *   "connectionId": "string",
 *   "entity": "string",
 *   "id": "string | number (optional)",
 *   "fields": ["string"] (optional)
 * }
 * ```
 *
 * On success returns `{ ok: true }` with status 200. If the
 * `connectionId` is unknown returns `{ ok: false, error:
 * "unknown_connection" }` with status 404.
 *
 * @example
 * ```ts
 * app.post("/api/live/control", createLiveControlHandler(bus));
 * ```
 */
export function createLiveControlHandler(
  bus: LiveEventBus,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    // Reject oversize bodies before parsing.
    const contentLength = Number(request.headers.get("content-length") ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, error: "body_too_large" }, 413);
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ ok: false, error: "invalid_body" }, 400);
    }
    const obj = body as Record<string, unknown>;
    const type = obj["type"];
    const connectionId = obj["connectionId"];
    const entity = obj["entity"];
    if (type !== "subscribe" && type !== "unsubscribe") {
      return jsonResponse({ ok: false, error: "invalid_type" }, 400);
    }
    if (typeof connectionId !== "string" || connectionId.length === 0) {
      return jsonResponse({ ok: false, error: "missing_connectionId" }, 400);
    }
    if (connectionId.length > 256) {
      return jsonResponse({ ok: false, error: "connectionId_too_long" }, 400);
    }
    if (typeof entity !== "string" || entity.length === 0) {
      return jsonResponse({ ok: false, error: "missing_entity" }, 400);
    }
    if (entity.length > MAX_ENTITY_NAME_LEN) {
      return jsonResponse({ ok: false, error: "entity_name_too_long" }, 400);
    }
    const id = obj["id"];
    if (id !== undefined && typeof id !== "string" && typeof id !== "number") {
      return jsonResponse({ ok: false, error: "invalid_id" }, 400);
    }
    if (typeof id === "string" && id.length > MAX_ID_LEN) {
      return jsonResponse({ ok: false, error: "id_too_long" }, 400);
    }
    let fields: ReadonlyArray<string> | undefined;
    if (obj["fields"] !== undefined) {
      if (!Array.isArray(obj["fields"])) {
        return jsonResponse({ ok: false, error: "invalid_fields" }, 400);
      }
      if (obj["fields"].length > MAX_FIELDS_PER_SUB) {
        return jsonResponse({ ok: false, error: "too_many_fields" }, 400);
      }
      const filtered: Array<string> = [];
      for (const f of obj["fields"] as ReadonlyArray<unknown>) {
        if (typeof f !== "string") {
          return jsonResponse({ ok: false, error: "invalid_field" }, 400);
        }
        if (f.length > MAX_FIELD_NAME_LEN) {
          return jsonResponse({ ok: false, error: "field_name_too_long" }, 400);
        }
        filtered.push(f);
      }
      fields = filtered;
    }
    const sub: LiveSubscription = {
      entity,
      ...(id !== undefined ? { id: id as string | number } : {}),
      ...(fields ? { fields } : {}),
    };
    const result =
      type === "subscribe" ? bus.subscribe(connectionId, sub) : bus.unsubscribe(connectionId, sub);
    if (!result) {
      return jsonResponse({ ok: false, error: "unknown_connection" }, 404);
    }
    return jsonResponse({ ok: true });
  };
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
