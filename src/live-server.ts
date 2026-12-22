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
const MAX_SUBSCRIPTIONS_PER_CONN = 500;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_QUEUE_BYTES_PER_CONN = 16 * 1024 * 1024;
const DEFAULT_HEARTBEAT_MS = 30_000;

/**
 * A single server-side subscription, scoped to one connection.
 */
export interface LiveSubscription {
  readonly entity: string;
  readonly id?: string | number;
  readonly fields?: ReadonlyArray<string>;
}

/**
 * A canonical server-side live event emitted through {@link LiveEventBus}
 * and optionally bridged across instances via {@link LivePubSubAdapter}.
 */
export type LiveServerEvent<TValue = unknown> =
  | {
      readonly type: "create";
      readonly entity: string;
      readonly value: TValue;
      readonly eventId?: string;
      readonly origin?: string;
    }
  | {
      readonly type: "update";
      readonly entity: string;
      readonly id: string | number;
      readonly changed?: ReadonlyArray<string>;
      readonly value?: TValue;
      readonly eventId?: string;
      readonly origin?: string;
    }
  | {
      readonly type: "delete";
      readonly entity: string;
      readonly id: string | number;
      readonly eventId?: string;
      readonly origin?: string;
    }
  | {
      readonly type: "invalid";
      readonly entity: string;
      readonly eventId?: string;
      readonly origin?: string;
    };

/**
 * Pluggable pub/sub adapter for horizontal scaling across multiple
 * {@link LiveEventBus} instances (e.g., Redis Pub/Sub, Postgres
 * `LISTEN/NOTIFY`, NATS, BroadcastChannel).
 */
export interface LivePubSubAdapter {
  publish(event: LiveServerEvent): void | Promise<void>;
  subscribe(handler: (event: LiveServerEvent) => void): () => void;
  close?(): void | Promise<void>;
}

export interface LiveConnectionInfo {
  readonly connectionId: string;
  readonly principal?: unknown;
  readonly hasPrincipal: boolean;
  readonly subscriptionCount: number;
  readonly maxSubscriptions: number;
  readonly hasSubscription: (sub: LiveSubscription) => boolean;
}

interface ConnectionEntry {
  readonly id: string;
  readonly principal?: unknown;
  readonly hasPrincipal: boolean;
  /**
   * Send a fully-encoded SSE frame to the underlying stream. Returning
   * `false` indicates transport backpressure (stream buffer is full).
   * Throwing indicates a broken transport and tears the connection down.
   */
  readonly send: (frame: string) => boolean | void;
  /** Optional transport teardown invoked whenever the connection is removed (including `bus.close()`). */
  readonly onClose?: () => void;
  readonly subscriptions: Set<string>;
  readonly createdAt: number;
  /** Number of events queued in the current drain window (reset once flushed). */
  queuedEvents: number;
  /** Whether a microtask drain has been scheduled for this connection. */
  drainScheduled: boolean;
  /** Number of events dropped due to backpressure / burst cap. */
  dropped: number;
  /** Approximate bytes queued in the current drain window. */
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
const sanitizeEvent = (event: string): string =>
  event.replace(/[\r\n]/g, "_").replaceAll("\0", "_");
const sanitizeId = (id: string): string => id.replace(/[\r\n]/g, "_").replaceAll("\0", "_");

const formatSseFrame = (event: string, data: string, eventId?: string): string => {
  const idLine = eventId !== undefined && eventId.length > 0 ? `id: ${sanitizeId(eventId)}\n` : "";
  return `${idLine}event: ${sanitizeEvent(event)}\n${sanitizeData(data)}`;
};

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
  /** Invalidate the connection (or a specific entity on it), forcing it to refetch. */
  invalidate(entity?: string): void;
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
   * Maximum number of active subscriptions allowed per connection.
   * Defaults to `500`.
   */
  readonly maxSubscriptions?: number;
  /**
   * Factory for connection IDs. Defaults to `crypto.randomUUID()`.
   * Override for deterministic IDs in tests.
   */
  readonly createConnectionId?: () => string;
  /**
   * Optional pub/sub adapter for horizontal scaling across multiple
   * server instances.
   */
  readonly pubsub?: LivePubSubAdapter;
  /** Invoked when a connection is registered on the bus. */
  readonly onConnect?: (info: {
    readonly connectionId: string;
    readonly principal?: unknown;
  }) => void;
  /** Invoked when a connection is removed from the bus. */
  readonly onDisconnect?: (info: {
    readonly connectionId: string;
    readonly principal?: unknown;
  }) => void;
  /** Invoked when a new subscription is added to a connection. */
  readonly onSubscribe?: (info: {
    readonly connectionId: string;
    readonly subscription: LiveSubscription;
  }) => void;
  /** Invoked when a subscription is removed from a connection. */
  readonly onUnsubscribe?: (info: {
    readonly connectionId: string;
    readonly subscription: LiveSubscription;
  }) => void;
  /** Optional error sink for lifecycle hook or pub/sub adapter failures. */
  readonly onError?: (error: unknown) => void;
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
  addConnection(
    send: (frame: string) => boolean | void,
    options?: { readonly onClose?: () => void; readonly principal?: unknown },
  ): {
    readonly connectionId: string;
    readonly teardown: () => void;
  };
  /**
   * Inspect metadata for an active connection (principal, subscription count, etc).
   * Returns `undefined` if the connection does not exist or is closed.
   */
  getConnectionInfo(connectionId: string): LiveConnectionInfo | undefined;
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
   * Publish a structured {@link LiveServerEvent} locally and (when
   * configured) across the {@link LivePubSubAdapter}.
   */
  publish(event: LiveServerEvent): void;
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
  /** Explicit resource disposal alias for `close()`. */
  [Symbol.dispose](): void;
  /** Whether `close()` has been called. */
  readonly closed: boolean;
}

const DEFAULTS = {
  maxQueueSize: 1000,
  maxQueueBytesPerConnection: MAX_QUEUE_BYTES_PER_CONN,
  maxConnections: MAX_CONNECTIONS,
  maxSubscriptions: MAX_SUBSCRIPTIONS_PER_CONN,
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
const generateUniqueId = (): string => {
  if (typeof globalThis !== "undefined" && globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return `id_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
};

export function createLiveEventBus(options: LiveEventBusOptions = {}): LiveEventBus {
  const maxQueueSize = options.maxQueueSize ?? DEFAULTS.maxQueueSize;
  const maxQueueBytes = options.maxQueueBytesPerConnection ?? DEFAULTS.maxQueueBytesPerConnection;
  const maxConnections = options.maxConnections ?? DEFAULTS.maxConnections;
  const maxSubscriptions = options.maxSubscriptions ?? DEFAULTS.maxSubscriptions;
  const createConnectionId = options.createConnectionId ?? generateUniqueId;
  const pubsub = options.pubsub;
  const busOrigin = `bus_${generateUniqueId()}`;

  const reportError = (err: unknown): void => {
    if (options.onError) {
      try {
        options.onError(err);
      } catch {
        // swallow error-handler errors
      }
      return;
    }
    // eslint-disable-next-line no-console
    console.error("[live-server] error:", err);
  };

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
    entry.queuedEvents = 0;
    for (const subKey of entry.subscriptions) {
      const existing = subscriptionIndex.get(subKey);
      if (!existing) continue;
      existing.connectionIds.delete(entry.id);
      totalSubs -= 1;
      if (existing.connectionIds.size === 0) {
        subscriptionIndex.delete(subKey);
        const idx = entityIndex.get(existing.sub.entity);
        if (idx) {
          idx.delete(subKey);
          if (idx.size === 0) entityIndex.delete(existing.sub.entity);
        }
      }
    }
    entry.subscriptions.clear();
    try {
      entry.onClose?.();
    } catch {
      // Ignore transport close errors during cleanup.
    }
    if (options.onDisconnect) {
      try {
        options.onDisconnect({
          connectionId: entry.id,
          ...(entry.hasPrincipal ? { principal: entry.principal } : {}),
        });
      } catch (err) {
        reportError(err);
      }
    }
  };

  const scheduleDrain = (entry: ConnectionEntry): void => {
    if (entry.drainScheduled || entry.closed) return;
    entry.drainScheduled = true;
    queueMicrotask(() => {
      entry.drainScheduled = false;
      if (entry.closed) return;
      totalBytesQueued -= entry.bytes;
      entry.bytes = 0;
      entry.queuedEvents = 0;
    });
  };

  /**
   * Send a pre-encoded SSE frame to a connection. Applies per-window
   * event-count and byte caps (reset asynchronously on drain so healthy
   * long-lived connections never brick), drops excess bursts or
   * backpressured frames with a `__dropped` notification, and tears the
   * connection down on transport errors.
   */
  const sendFrame = (entry: ConnectionEntry, frame: string): boolean => {
    if (entry.closed) return false;
    if (entry.queuedEvents >= maxQueueSize || entry.bytes + frame.length > maxQueueBytes) {
      entry.dropped += 1;
      totalDropped += 1;
      const dropData = safeStringify({
        type: "__dropped",
        reason: "queue_full",
        max: maxQueueSize,
      });
      if (dropData) {
        const dropFrame = formatSseFrame("__dropped", dropData);
        try {
          entry.send(dropFrame);
        } catch {
          removeConnection(entry);
        }
      }
      scheduleDrain(entry);
      return false;
    }
    try {
      const accepted = entry.send(frame);
      if (accepted === false) {
        entry.dropped += 1;
        totalDropped += 1;
        return false;
      }
      entry.bytes += frame.length;
      totalBytesQueued += frame.length;
      entry.queuedEvents += 1;
      scheduleDrain(entry);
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
  const sendToConnection = (
    entry: ConnectionEntry,
    event: string,
    data: string,
    eventId?: string,
  ): boolean => {
    if (entry.closed) return false;
    if (entry.subscriptions.size === 0 && event !== "connected") {
      // Pre-subscription events are dropped silently; the connection
      // is alive but not yet interested in anything.
      return false;
    }
    return sendFrame(entry, formatSseFrame(event, data, eventId));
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
    eventId?: string,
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
        sendToConnection(conn, eventName, data, eventId);
      }
    }
  };

  const deliverLocal = (event: LiveServerEvent): void => {
    if (closed) return;
    if (event.type === "update") {
      const payload: Record<string, unknown> = {
        type: "update",
        entity: event.entity,
        id: event.id,
      };
      if (event.value !== undefined) payload["value"] = event.value;
      if (event.changed) payload["changed"] = [...event.changed];
      if (event.eventId) payload["eventId"] = event.eventId;
      broadcast(
        "entity.update",
        event.entity,
        payload,
        (sub) => subscriptionMatches(sub, event.entity, event.id, event.changed),
        event.eventId,
      );
      return;
    }
    if (event.type === "create") {
      const payload: Record<string, unknown> = {
        type: "create",
        entity: event.entity,
        value: event.value,
      };
      if (event.eventId) payload["eventId"] = event.eventId;
      broadcast(
        "entity.create",
        event.entity,
        payload,
        (sub) => subscriptionMatches(sub, event.entity),
        event.eventId,
      );
      return;
    }
    if (event.type === "delete") {
      const payload: Record<string, unknown> = {
        type: "delete",
        entity: event.entity,
        id: event.id,
      };
      if (event.eventId) payload["eventId"] = event.eventId;
      broadcast(
        "entity.delete",
        event.entity,
        payload,
        (sub) => subscriptionMatches(sub, event.entity, event.id),
        event.eventId,
      );
      return;
    }
    if (event.type === "invalid") {
      const payload: Record<string, unknown> = {
        type: "invalid",
        entity: event.entity,
      };
      if (event.eventId) payload["eventId"] = event.eventId;
      broadcast(
        "entity.invalid",
        event.entity,
        payload,
        (sub) => subscriptionMatches(sub, event.entity),
        event.eventId,
      );
    }
  };

  const publish: LiveEventBus["publish"] = (event) => {
    if (closed) return;
    deliverLocal(event);
    if (!pubsub) return;
    const outbound: LiveServerEvent = { ...event, origin: busOrigin };
    try {
      const res = pubsub.publish(outbound);
      if (res && typeof (res as Promise<void>).then === "function") {
        void (res as Promise<void>).catch((err) => reportError(err));
      }
    } catch (err) {
      reportError(err);
    }
  };

  const pubsubUnsubscribe = pubsub
    ? pubsub.subscribe((event) => {
        if (closed) return;
        if (event.origin === busOrigin) return;
        deliverLocal(event);
      })
    : null;

  const update: LiveEventBus["update"] = (entity, id, updateOptions) => {
    publish({
      type: "update",
      entity,
      id,
      ...(updateOptions?.value !== undefined ? { value: updateOptions.value } : {}),
      ...(updateOptions?.changed ? { changed: [...updateOptions.changed] } : {}),
      ...(updateOptions?.eventId ? { eventId: updateOptions.eventId } : {}),
    });
  };

  const create: LiveEventBus["create"] = (entity, value, createOptions) => {
    publish({
      type: "create",
      entity,
      value,
      ...(createOptions?.eventId ? { eventId: createOptions.eventId } : {}),
    });
  };

  const del: LiveEventBus["delete"] = (entity, id, deleteOptions) => {
    publish({
      type: "delete",
      entity,
      id,
      ...(deleteOptions?.eventId ? { eventId: deleteOptions.eventId } : {}),
    });
  };

  const invalidate: LiveEventBus["invalidate"] = (entity, invalidateOptions) => {
    publish({
      type: "invalid",
      entity,
      ...(invalidateOptions?.eventId ? { eventId: invalidateOptions.eventId } : {}),
    });
  };

  /**
   * Emit a per-connection event. Bypasses subscription filtering
   * (the connection handle is explicit, opt-in) but still applies
   * the byte/event cap and the transport-error teardown.
   */
  const emitToHandle = (
    entry: ConnectionEntry,
    event: string,
    data: string,
    eventId?: string,
  ): boolean => {
    if (entry.closed) return false;
    return sendFrame(entry, formatSseFrame(event, data, eventId));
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
      invalidate(entity) {
        const data = safeStringify(
          entity ? { type: "invalid", entity } : { type: "invalid", scope: "connection" },
        );
        if (data) emitToHandle(entry, "entity.invalid", data);
      },
    };
  };

  const closeBus = () => {
    if (closed) return;
    closed = true;
    if (pubsubUnsubscribe) {
      try {
        pubsubUnsubscribe();
      } catch (err) {
        reportError(err);
      }
    }
    // Run every connection's teardown so transports can clean up.
    for (const entry of Array.from(connections.values())) {
      removeConnection(entry);
    }
    if (pubsub?.close) {
      try {
        const res = pubsub.close();
        if (res && typeof (res as Promise<void>).then === "function") {
          void (res as Promise<void>).catch((err) => reportError(err));
        }
      } catch (err) {
        reportError(err);
      }
    }
  };

  return {
    addConnection(send, addOptions) {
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
      const hasPrincipal =
        addOptions !== undefined && "principal" in addOptions && addOptions.principal !== undefined;
      const entry: ConnectionEntry = {
        id: connectionId,
        ...(hasPrincipal ? { principal: addOptions.principal } : {}),
        hasPrincipal,
        send,
        onClose: addOptions?.onClose,
        subscriptions: new Set(),
        createdAt: Date.now(),
        queuedEvents: 0,
        drainScheduled: false,
        dropped: 0,
        bytes: 0,
        closed: false,
      };
      connections.set(connectionId, entry);
      if (options.onConnect) {
        try {
          options.onConnect({
            connectionId,
            ...(hasPrincipal ? { principal: entry.principal } : {}),
          });
        } catch (err) {
          reportError(err);
        }
      }
      // Send the connected event so the client can resolve its id.
      const connectedData = safeStringify({ type: "connected", connectionId });
      if (connectedData) {
        const connectedFrame = formatSseFrame("connected", connectedData);
        try {
          entry.send(connectedFrame);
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
    getConnectionInfo(connectionId) {
      const entry = connections.get(connectionId);
      if (!entry || entry.closed) return undefined;
      return {
        connectionId: entry.id,
        ...(entry.hasPrincipal ? { principal: entry.principal } : {}),
        hasPrincipal: entry.hasPrincipal,
        subscriptionCount: entry.subscriptions.size,
        maxSubscriptions,
        hasSubscription: (sub: LiveSubscription) => entry.subscriptions.has(subscriptionKey(sub)),
      };
    },
    subscribe(connectionId, sub) {
      if (closed) return false;
      const entry = connections.get(connectionId);
      if (!entry || entry.closed) return false;
      const key = subscriptionKey(sub);
      if (entry.subscriptions.has(key)) {
        return true;
      }
      if (entry.subscriptions.size >= maxSubscriptions) {
        return false;
      }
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
      if (options.onSubscribe) {
        try {
          options.onSubscribe({ connectionId, subscription: sub });
        } catch (err) {
          reportError(err);
        }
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
      if (options.onUnsubscribe) {
        try {
          options.onUnsubscribe({ connectionId, subscription: sub });
        } catch (err) {
          reportError(err);
        }
      }
      return true;
    },
    publish,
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
    close: closeBus,
    [Symbol.dispose]: closeBus,
    get closed() {
      return closed;
    },
  };
}

export interface LiveSseHandlerOptions {
  /**
   * Optional authenticator invoked on incoming SSE connection requests.
   * Returning `null`, `undefined`, `false`, or throwing rejects the
   * connection with `401 Unauthorized`. Any other return value is bound
   * as the connection's `principal`.
   */
  readonly authenticate?: (request: Request) => unknown;
  /**
   * Optional allowed `Origin` values (or predicate) for cross-origin
   * protection. When configured, requests with a disallowed `Origin`
   * header are rejected with `403 Forbidden`.
   */
  readonly allowedOrigins?: ReadonlyArray<string> | ((origin: string, request: Request) => boolean);
  /**
   * When `true` alongside `allowedOrigins`, reject requests missing an
   * `Origin` header with `403 Forbidden`.
   */
  readonly requireOrigin?: boolean;
  /**
   * Interval in milliseconds for SSE heartbeat comments (`: heartbeat`).
   * Defaults to `30000`.
   */
  readonly heartbeatMs?: number;
}

export interface LiveAuthorizeSubscribeContext {
  readonly principal: unknown;
  readonly entity: string;
  readonly id?: string | number;
  readonly fields?: ReadonlyArray<string>;
  readonly connectionId: string;
  readonly request: Request;
}

export interface LiveControlHandlerOptions {
  /**
   * Optional authenticator invoked on control requests. Returning
   * `null`, `undefined`, `false`, or throwing rejects with `401 Unauthorized`.
   */
  readonly authenticate?: (request: Request) => unknown;
  /**
   * Custom ownership comparator used when `authenticate` returns
   * non-primitive objects (e.g. `{ userId: "u1" }`). Defaults to `Object.is`.
   */
  readonly matchPrincipal?: (connectionPrincipal: unknown, requestPrincipal: unknown) => boolean;
  /**
   * Per-subscription authorization hook run on `subscribe` requests.
   * Returning `false` or throwing rejects with `403 Forbidden`.
   */
  readonly authorizeSubscribe?: (
    context: LiveAuthorizeSubscribeContext,
  ) => boolean | Promise<boolean>;
  /**
   * Optional allowed `Origin` values (or predicate). Disallowed origins
   * are rejected with `403 Forbidden`.
   */
  readonly allowedOrigins?: ReadonlyArray<string> | ((origin: string, request: Request) => boolean);
  /**
   * When `true`, reject requests missing an `Origin` header with `403 Forbidden`.
   */
  readonly requireOrigin?: boolean;
  /**
   * Maximum request body size in UTF-8 bytes enforced while streaming
   * the body (independent of any `Content-Length` header). Defaults to 64 KiB.
   */
  readonly maxBodyBytes?: number;
  /**
   * Maximum active subscriptions allowed per connection. Requests that
   * would exceed this limit are rejected with `429 Too Many Requests`.
   */
  readonly maxSubscriptions?: number;
}

const isOriginAllowed = (
  request: Request,
  allowedOrigins:
    | ReadonlyArray<string>
    | ((origin: string, request: Request) => boolean)
    | undefined,
  requireOrigin: boolean | undefined,
): boolean => {
  if (allowedOrigins === undefined && !requireOrigin) return true;
  const origin = request.headers.get("origin");
  if (!origin) return !requireOrigin;
  if (allowedOrigins === undefined) return true;
  if (typeof allowedOrigins === "function") {
    try {
      return Boolean(allowedOrigins(origin, request));
    } catch {
      return false;
    }
  }
  return allowedOrigins.includes(origin);
};

const isAuthenticatedPrincipal = (value: unknown): boolean =>
  value !== null && value !== undefined && value !== false;

const readBoundedBody = async (
  request: Request,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "too_large" | "read_error" }
> => {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null && contentLengthHeader.trim().length > 0) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await request.body?.cancel();
      } catch {
        // ignore cancel error
      }
      return { ok: false, reason: "too_large" };
    }
  }
  if (!request.body) {
    try {
      const buf = await request.arrayBuffer();
      if (buf.byteLength > maxBytes) {
        return { ok: false, reason: "too_large" };
      }
      return { ok: true, text: new TextDecoder().decode(buf) };
    } catch {
      return { ok: false, reason: "read_error" };
    }
  }
  const reader = request.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          return { ok: false, reason: "too_large" };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, reason: "read_error" };
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
};

/**
 * Create a `Request → Response` handler that opens an SSE stream to
 * the bus. The returned function is framework-agnostic: pass the
 * `Request` and get back a `Response` with `Content-Type:
 * text/event-stream`.
 *
 * When `options.authenticate` is omitted, the returned handler runs
 * synchronously and returns `Response`. When `options.authenticate` is
 * provided, the returned handler returns `Promise<Response>`.
 *
 * @example
 * ```ts
 * app.get("/api/live", createLiveSseHandler(bus));
 * ```
 */
export function createLiveSseHandler(
  bus: LiveEventBus,
  options?: Omit<LiveSseHandlerOptions, "authenticate"> & { readonly authenticate?: undefined },
): (request: Request) => Response;
export function createLiveSseHandler(
  bus: LiveEventBus,
  options: LiveSseHandlerOptions & {
    readonly authenticate: (request: Request) => unknown;
  },
): (request: Request) => Promise<Response>;
export function createLiveSseHandler(
  bus: LiveEventBus,
  options?: LiveSseHandlerOptions,
): (request: Request) => Response | Promise<Response>;
export function createLiveSseHandler(
  bus: LiveEventBus,
  options: LiveSseHandlerOptions = {},
): (request: Request) => Response | Promise<Response> {
  const encoder = new TextEncoder();
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  const openStreamResponse = (
    request: Request,
    principal: unknown,
    hasPrincipal: boolean,
  ): Response => {
    if (request.signal?.aborted) {
      return new Response(null, { status: 499 });
    }
    if (bus.closed) {
      return jsonResponse({ ok: false, error: "bus_closed" }, 503);
    }
    let teardown: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let cleanupRef: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          request.signal?.removeEventListener("abort", cleanup);
          if (heartbeat !== null) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          const td = teardown;
          teardown = null;
          td?.();
          try {
            controller.close();
          } catch {
            // already closed
          }
        };
        cleanupRef = cleanup;

        const send = (frame: string): boolean => {
          if (cleaned) return false;
          const isControlFrame =
            frame.startsWith("event: __dropped\n") || frame.startsWith("event: connected\n");
          if (!isControlFrame && controller.desiredSize !== null && controller.desiredSize <= 0) {
            return false;
          }
          try {
            controller.enqueue(encoder.encode(frame));
            return true;
          } catch (err) {
            cleanup();
            throw err;
          }
        };
        const handle = bus.addConnection(send, {
          onClose: cleanup,
          ...(hasPrincipal ? { principal } : {}),
        });
        teardown = handle.teardown;

        // If the initial `connected` frame failed to enqueue, `cleanup()`
        // has already run — do not attach timers or abort listeners.
        if (cleaned) return;

        // Heartbeat to keep proxies from closing idle connections.
        if (heartbeatMs > 0) {
          heartbeat = setInterval(() => {
            if (cleaned) return;
            try {
              controller.enqueue(encoder.encode(`: heartbeat\n\n`));
            } catch {
              cleanup();
            }
          }, heartbeatMs);
          (heartbeat as { unref?: () => void }).unref?.();
        }

        request.signal?.addEventListener("abort", cleanup);
      },
      cancel() {
        cleanupRef?.();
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

  if (!options.authenticate) {
    return (request: Request): Response => {
      if (!isOriginAllowed(request, options.allowedOrigins, options.requireOrigin)) {
        return jsonResponse({ ok: false, error: "forbidden_origin" }, 403);
      }
      return openStreamResponse(request, undefined, false);
    };
  }

  const authenticate = options.authenticate;
  return async (request: Request): Promise<Response> => {
    if (!isOriginAllowed(request, options.allowedOrigins, options.requireOrigin)) {
      return jsonResponse({ ok: false, error: "forbidden_origin" }, 403);
    }
    if (request.signal?.aborted) {
      return new Response(null, { status: 499 });
    }
    let principal: unknown;
    try {
      principal = await authenticate(request);
    } catch {
      return jsonResponse({ ok: false, error: "unauthorized" }, 401);
    }
    if (!isAuthenticatedPrincipal(principal)) {
      return jsonResponse({ ok: false, error: "unauthorized" }, 401);
    }
    return openStreamResponse(request, principal, true);
  };
}

/**
 * Create a `Request → Response` handler for control messages
 * (subscribe / unsubscribe). Returns a JSON response.
 *
 * Enforces HTTP hardening (`POST` only, `application/json` content type,
 * streaming byte-limit enforcement independent of `Content-Length`,
 * optional `Origin` allow-list, authentication + connection ownership
 * binding, per-subscription authorization, and per-connection
 * subscription caps).
 *
 * @example
 * ```ts
 * app.post("/api/live/control", createLiveControlHandler(bus));
 * ```
 */
export function createLiveControlHandler(
  bus: LiveEventBus,
  options: LiveControlHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;

  return async (request: Request): Promise<Response> => {
    if (request.method.toUpperCase() !== "POST") {
      return new Response(JSON.stringify({ ok: false, error: "method_not_allowed" }), {
        status: 405,
        headers: {
          "Content-Type": "application/json",
          Allow: "POST",
        },
      });
    }

    if (!isOriginAllowed(request, options.allowedOrigins, options.requireOrigin)) {
      return jsonResponse({ ok: false, error: "forbidden_origin" }, 403);
    }

    let principal: unknown = undefined;
    if (options.authenticate) {
      try {
        principal = await options.authenticate(request);
      } catch {
        return jsonResponse({ ok: false, error: "unauthorized" }, 401);
      }
      if (!isAuthenticatedPrincipal(principal)) {
        return jsonResponse({ ok: false, error: "unauthorized" }, 401);
      }
    }

    const rawContentType = request.headers.get("content-type") ?? "";
    const mediaType = rawContentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (mediaType !== "application/json") {
      return jsonResponse({ ok: false, error: "unsupported_media_type" }, 415);
    }

    const bodyRead = await readBoundedBody(request, maxBodyBytes);
    if (!bodyRead.ok) {
      if (bodyRead.reason === "too_large") {
        return jsonResponse({ ok: false, error: "body_too_large" }, 413);
      }
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }

    let body: unknown;
    try {
      body = JSON.parse(bodyRead.text);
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

    const connInfo = bus.getConnectionInfo(connectionId);
    if (!connInfo) {
      return jsonResponse({ ok: false, error: "unknown_connection" }, 404);
    }

    if (options.authenticate && connInfo.hasPrincipal) {
      let ownerMatches = false;
      try {
        ownerMatches = options.matchPrincipal
          ? options.matchPrincipal(connInfo.principal, principal)
          : Object.is(connInfo.principal, principal);
      } catch {
        ownerMatches = false;
      }
      if (!ownerMatches) {
        return jsonResponse({ ok: false, error: "forbidden" }, 403);
      }
    }

    const sub: LiveSubscription = {
      entity,
      ...(id !== undefined ? { id: id as string | number } : {}),
      ...(fields ? { fields } : {}),
    };

    if (type === "subscribe") {
      if (options.authorizeSubscribe) {
        let allowed = false;
        try {
          allowed = Boolean(
            await options.authorizeSubscribe({
              principal: options.authenticate ? principal : connInfo.principal,
              entity,
              ...(id !== undefined ? { id: id as string | number } : {}),
              ...(fields ? { fields } : {}),
              connectionId,
              request,
            }),
          );
        } catch {
          allowed = false;
        }
        if (!allowed) {
          return jsonResponse({ ok: false, error: "forbidden" }, 403);
        }
      }

      const effectiveMaxSubs =
        options.maxSubscriptions !== undefined
          ? Math.min(options.maxSubscriptions, connInfo.maxSubscriptions)
          : connInfo.maxSubscriptions;
      if (!connInfo.hasSubscription(sub) && connInfo.subscriptionCount >= effectiveMaxSubs) {
        return jsonResponse({ ok: false, error: "too_many_subscriptions" }, 429);
      }
    }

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
