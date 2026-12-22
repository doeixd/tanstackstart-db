import type { CollectionConfig, UtilsRecord } from "@tanstack/db";

/**
 * A single live event delivered to subscribers. Wire format follows the
 * Server-Sent Events contract: each `event:` line is the event name and
 * `data:` is the JSON payload.
 *
 * @typeParam TValue - the entity type the event is about.
 */
export type LiveEvent<TValue = unknown> =
  | {
      readonly type: "create";
      readonly entity: string;
      readonly value: TValue;
      readonly eventId?: string;
    }
  | {
      readonly type: "update";
      readonly entity: string;
      readonly id?: string | number;
      readonly value?: TValue;
      readonly changed?: ReadonlyArray<string>;
      readonly eventId?: string;
    }
  | {
      readonly type: "delete";
      readonly entity: string;
      readonly id: string | number;
      readonly eventId?: string;
    }
  | {
      readonly type: "invalid";
      readonly entity: string;
      readonly eventId?: string;
    };

/**
 * Control message sent from the client to the server over a regular
 * `fetch` POST. The server uses these to track per-connection
 * subscriptions so it only fans events out to interested clients.
 */
export type LiveControlMessage =
  | {
      readonly type: "subscribe";
      readonly connectionId: string;
      readonly entity: string;
      readonly id?: string | number;
      readonly fields?: ReadonlyArray<string>;
    }
  | {
      readonly type: "unsubscribe";
      readonly connectionId: string;
      readonly entity: string;
      readonly id?: string | number;
      readonly fields?: ReadonlyArray<string>;
    };

/**
 * Options for {@link subscribe}. Use `id` to subscribe to a single
 * record, and `fields` to enable field-level filtering on the server.
 */
export interface LiveSubscribeOptions {
  /** Subscribe to a specific record by key. Omit to subscribe to all records of the entity. */
  readonly id?: string | number;
  /** Restrict the subscription to a set of field paths. Used to skip events whose `changed` paths do not intersect. */
  readonly fields?: ReadonlyArray<string>;
}

/**
 * Connection state of a {@link LiveClient}.
 */
export type LiveClientStatus =
  | "idle"
  | "connecting"
  | "open"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "closed"
  | "error";

/** Alias for {@link LiveClientStatus}. */
export type LiveConnectionStatus = LiveClientStatus;

/**
 * Options for {@link createLiveClient}.
 */
export interface CreateLiveClientOptions {
  /**
   * URL of the SSE endpoint (e.g. `/api/live`). The client opens a
   * single `EventSource` connection to this URL and listens for events
   * named `entity.create`, `entity.update`, `entity.delete`, and
   * `entity.invalid`.
   */
  readonly url: string;
  /**
   * URL for sending control messages (subscribe / unsubscribe). Defaults
   * to `${url}/control`.
   */
  readonly controlUrl?: string;
  /**
   * `fetch` implementation. Defaults to the global `fetch`. Override
   * for custom auth headers, credentials, or test stubs.
   */
  readonly fetch?: typeof fetch;
  /**
   * Constructor for the SSE transport. Defaults to the global
   * `EventSource`. Override in Node.js test environments where no
   * global is available.
   */
  readonly eventSourceCtor?: typeof EventSource;
  /** Reconnect automatically when the connection drops. Defaults to `true`. */
  readonly reconnect?: boolean;
  /** Initial reconnect delay in milliseconds. Defaults to `1000`. */
  readonly reconnectDelay?: number;
  /** Maximum reconnect delay in milliseconds. Defaults to `30000`. */
  readonly maxReconnectDelay?: number;
  /**
   * Maximum number of consecutive reconnect attempts before transitioning
   * to `"disconnected"` and reporting an error. Defaults to `Infinity`.
   */
  readonly maxReconnectAttempts?: number;
  /**
   * Apply full-jitter exponential backoff (`[1, cap]` when `reconnectDelay > 0`)
   * to avoid thundering-herd reconnect storms. Defaults to `true`. Set to
   * `false` for deterministic exponential backoff.
   */
  readonly jitter?: boolean;
  /**
   * Maximum number of events buffered per subscriber before older
   * events are dropped. Defaults to `1000`. Mirrors fate's
   * `maxQueueSize` so a slow subscriber cannot grow memory unbounded.
   */
  readonly maxQueueSize?: number;
  /** Called whenever a non-fatal live error occurs (parse failure, send failure, etc). */
  readonly onLiveError?: (
    error: Error,
    context: { kind: "parse" | "send" | "sse" | "callback" },
  ) => void;
  /** Optional simplified error callback invoked alongside `onLiveError`. */
  readonly onError?: (error: Error) => void;
  /** Custom headers attached to control POSTs. */
  readonly headers?: Record<string, string>;
}

/**
 * A `LiveClient` is the single SSE transport for an app. Components and
 * collections call `subscribe` to receive events; the client handles
 * reconnection, buffering, and dispatch.
 */
export interface LiveClient {
  /** Current connection state. */
  readonly status: LiveClientStatus;
  /** The underlying `EventSource` (or `null` if not yet connected). */
  readonly eventSource: EventSource | null;
  /** The connection ID assigned by the server on first connect. `null` until then. */
  readonly connectionId: string | null;
  /**
   * The last SSE `eventId` seen on the wire. Useful for resilient
   * backends that want to resume from `Last-Event-ID`; the default
   * in-memory bus does not persist events so it cannot replay, but
   * a custom server can.
   */
  readonly lastEventId: string | null;
  /**
   * Subscribe to live events for an entity. Returns a teardown
   * function. The callback may be invoked on a microtask.
   */
  subscribe<TValue = unknown>(
    entity: string,
    callback: (event: LiveEvent<TValue>) => void,
    options?: LiveSubscribeOptions,
  ): () => void;
  /**
   * Subscribe to connection status transitions. Invoked whenever `status`
   * changes. Returns an unsubscribe function.
   */
  onStatusChange(listener: (status: LiveConnectionStatus) => void): () => void;
  /** Alias for {@link onStatusChange}. */
  subscribeStatus(listener: (status: LiveConnectionStatus) => void): () => void;
  /**
   * Send a control message to the server. Most callers should use
   * `subscribe` instead — this is exposed for advanced use cases
   * (e.g. batched subscribe).
   */
  sendControl(message: LiveControlMessage): Promise<void>;
  /** Permanently close the client (transitions status to `"closed"`). Reopening requires a new client. */
  close(): void;
  /** Disconnect and tear down the client (transitions status to `"disconnected"`). */
  disconnect(): void;
  /** Explicit resource disposal alias for `disconnect()`. */
  [Symbol.dispose](): void;
}

type Subscriber = {
  readonly entity: string;
  readonly id?: string | number;
  readonly fields?: ReadonlyArray<string>;
  readonly callback: (event: LiveEvent) => void;
  buffer: Array<LiveEvent>;
  dropped: number;
  scheduled: boolean;
  closed: boolean;
};

type EventSourceLike = {
  url: string;
  withCredentials: boolean;
  readyState: number;
  onopen: ((this: EventSourceLike, ev: Event) => unknown) | null;
  onmessage: ((this: EventSourceLike, ev: MessageEvent) => unknown) | null;
  onerror: ((this: EventSourceLike, ev: Event) => unknown) | null;
  addEventListener: (type: string, listener: ((ev: Event) => unknown) | null) => void;
  removeEventListener: (type: string, listener: ((ev: Event) => unknown) | null) => void;
  close: () => void;
};

/**
 * A constructor compatible with the global `EventSource`. Accepts any
 * class with the standard `EventSource` instance shape so callers can
 * supply polyfills in environments without a global `EventSource`
 * (e.g. older Node test runners).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EventSourceCtor = new (url: string, init?: { withCredentials?: boolean }) => any;

const READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSED: 2,
} as const;

const DEFAULTS = {
  reconnect: true,
  reconnectDelay: 1000,
  maxReconnectDelay: 30000,
  maxReconnectAttempts: Number.POSITIVE_INFINITY,
  jitter: true,
  maxQueueSize: 1000,
} as const;

const SSE_EVENT_NAMES = [
  "connected",
  "__dropped",
  "entity.create",
  "entity.update",
  "entity.delete",
  "entity.invalid",
] as const;

const resolveCtor = (ctor: EventSourceCtor | undefined): EventSourceCtor => {
  if (ctor) return ctor;
  if (
    typeof globalThis !== "undefined" &&
    (globalThis as { EventSource?: EventSourceCtor }).EventSource
  ) {
    return (globalThis as { EventSource: EventSourceCtor }).EventSource;
  }
  throw new Error(
    "createLiveClient: no global EventSource is available; pass `eventSourceCtor` explicitly.",
  );
};

const resolveFetch = (fetcher: typeof fetch | undefined): typeof fetch => {
  if (fetcher) return fetcher;
  if (typeof globalThis !== "undefined" && globalThis.fetch)
    return globalThis.fetch.bind(globalThis);
  throw new Error("createLiveClient: no global fetch is available; pass `fetch` explicitly.");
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

const matches = (sub: Subscriber, event: LiveEvent): boolean => {
  if (sub.entity !== event.entity) return false;
  if (sub.id !== undefined) {
    // Normalize id comparison: a server may send `1` (number) while
    // a subscriber filters by `"1"` (string), or vice versa. Compare
    // via `String(...)` to avoid silently dropping events.
    const subId = String(sub.id);
    if ("id" in event && event.id !== undefined) {
      if (String(event.id) !== subId) return false;
    } else if ("value" in event && event.value !== undefined) {
      const value = event.value as { id?: string | number };
      if (value.id === undefined) return false;
      if (String(value.id) !== subId) return false;
    } else if (event.type !== "invalid") {
      return false;
    }
  }
  if (sub.fields && event.type === "update" && event.changed) {
    return intersects(sub.fields, event.changed);
  }
  return true;
};

/**
 * Create a {@link LiveClient} that opens a single SSE connection to
 * `url` and dispatches typed events to subscribers.
 *
 * The client automatically reconnects with `Last-Event-ID` (when the
 * server sends `eventId`s) and buffers events to subscribers so a slow
 * callback cannot drop messages. It also sends subscribe/unsubscribe
 * control messages to the server so events are only fanned out to
 * interested clients.
 *
 * @example
 * ```ts
 * const live = createLiveClient({
 *   url: "/api/live",
 * });
 *
 * const unsubscribe = live.subscribe<Post>("Post", (event) => {
 *   if (event.type === "update") console.log("post updated", event.value);
 * });
 * ```
 */
export function createLiveClient(options: CreateLiveClientOptions): LiveClient {
  const {
    url,
    controlUrl = `${url.replace(/\/$/, "")}/control`,
    fetch: fetchOption,
    eventSourceCtor,
    reconnect = DEFAULTS.reconnect,
    reconnectDelay = DEFAULTS.reconnectDelay,
    maxReconnectDelay = DEFAULTS.maxReconnectDelay,
    maxReconnectAttempts = DEFAULTS.maxReconnectAttempts,
    jitter = DEFAULTS.jitter,
    maxQueueSize = DEFAULTS.maxQueueSize,
    onLiveError,
    onError,
    headers,
  } = options;

  const fetchImpl = resolveFetch(fetchOption);
  const EventSourceImpl = resolveCtor(eventSourceCtor);

  const subscribers = new Set<Subscriber>();
  const statusListeners = new Set<(status: LiveConnectionStatus) => void>();
  let connectionId: string | null = null;
  let es: EventSourceLike | null = null;
  let attachedListener: ((ev: Event) => unknown) | null = null;
  let status: LiveClientStatus = "idle";
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let lastEventId: string | null = null;

  const emitError = (err: unknown, kind: "parse" | "send" | "sse" | "callback") => {
    const error = err instanceof Error ? err : new Error(String(err));
    if (!onLiveError && !onError) {
      // Default: log to console.error so errors aren't silently dropped.
      // eslint-disable-next-line no-console
      console.error(`[live-client] ${kind} error:`, error);
      return;
    }
    if (onLiveError) {
      try {
        onLiveError(error, { kind });
      } catch {
        // swallow user-callback errors
      }
    }
    if (onError) {
      try {
        onError(error);
      } catch {
        // swallow user-callback errors
      }
    }
  };

  const setStatus = (next: LiveClientStatus) => {
    if (status === next) return;
    status = next;
    for (const listener of Array.from(statusListeners)) {
      try {
        listener(next);
      } catch (err) {
        emitError(err, "callback");
      }
    }
  };

  const flushSubscriber = (sub: Subscriber) => {
    if (sub.closed) return;
    if (sub.scheduled) return;
    sub.scheduled = true;
    queueMicrotask(() => {
      sub.scheduled = false;
      if (sub.closed) return;
      while (sub.buffer.length > 0) {
        const event = sub.buffer.shift()!;
        try {
          sub.callback(event);
        } catch (err) {
          emitError(err, "callback");
        }
      }
    });
  };

  const dispatch = (event: LiveEvent) => {
    for (const sub of subscribers) {
      if (sub.closed) continue;
      if (!matches(sub, event)) continue;
      if (sub.buffer.length >= maxQueueSize) {
        sub.buffer.shift();
        sub.dropped += 1;
      }
      sub.buffer.push(event);
      flushSubscriber(sub);
    }
  };

  const sendControl = async (message: LiveControlMessage): Promise<void> => {
    try {
      const response = await fetchImpl(controlUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...headers,
        },
        credentials: "include",
        body: JSON.stringify(message),
      });
      if (!response.ok) {
        throw new Error(`control POST returned ${response.status}`);
      }
    } catch (err) {
      emitError(err, "send");
      throw err;
    }
  };

  const subscribeToServer = (sub: Subscriber) => {
    if (!connectionId) return;
    void sendControl({
      type: "subscribe",
      connectionId,
      entity: sub.entity,
      id: sub.id,
      fields: sub.fields,
    }).catch(() => {
      // already reported via onLiveError
    });
  };

  const unsubscribeFromServer = (sub: Subscriber) => {
    if (!connectionId) return;
    void sendControl({
      type: "unsubscribe",
      connectionId,
      entity: sub.entity,
      id: sub.id,
      fields: sub.fields,
    }).catch(() => {
      // already reported via onLiveError
    });
  };

  const handleMessage = (raw: MessageEvent | { data: string; lastEventId?: string }) => {
    if (raw.lastEventId) lastEventId = raw.lastEventId;
    let payload: unknown;
    try {
      payload = JSON.parse(raw.data);
    } catch (err) {
      emitError(err, "parse");
      return;
    }
    if (!payload || typeof payload !== "object") return;
    const obj = payload as Record<string, unknown>;
    const type = obj["type"];
    if (typeof type !== "string") return;
    const entity = obj["entity"];
    const eventId = typeof obj["eventId"] === "string" ? (obj["eventId"] as string) : undefined;

    if (type === "connected") {
      const newId = obj["connectionId"];
      if (typeof newId === "string") {
        const isReconnect = connectionId !== null && connectionId !== newId;
        const wasUnassigned = connectionId === null;
        connectionId = newId;
        setStatus("connected");
        // Re-subscribe on the FIRST connect AND on every reconnect. The
        // server forgets subscriptions on a new connectionId, so we
        // must always re-issue the subscribe control messages.
        if (wasUnassigned || isReconnect) {
          for (const sub of subscribers) subscribeToServer(sub);
        }
      }
      return;
    }

    if (type === "create") {
      if (typeof entity !== "string") return;
      const value = obj["value"];
      if (!value || typeof value !== "object") return;
      dispatch({
        type: "create",
        entity,
        value,
        ...(eventId ? { eventId } : {}),
      });
      return;
    }

    if (type === "update") {
      if (typeof entity !== "string") return;
      const rawId = obj["id"];
      const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : undefined;
      const rawValue = obj["value"];
      const value = rawValue && typeof rawValue === "object" ? rawValue : undefined;
      const changed = Array.isArray(obj["changed"])
        ? (obj["changed"] as ReadonlyArray<string>).filter(
            (c): c is string => typeof c === "string",
          )
        : undefined;
      // Accept full-row updates (`value`) as well as partial field-only updates (`id` + `changed`).
      if (value === undefined && id === undefined) return;
      dispatch({
        type: "update",
        entity,
        ...(id !== undefined ? { id } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(changed ? { changed } : {}),
        ...(eventId ? { eventId } : {}),
      });
      return;
    }

    if (type === "delete") {
      if (typeof entity !== "string") return;
      const id = obj["id"];
      if (typeof id !== "string" && typeof id !== "number") return;
      dispatch({ type, entity, id, ...(eventId ? { eventId } : {}) } as LiveEvent);
      return;
    }

    if (type === "invalid" || type === "__dropped") {
      if (typeof entity === "string" && entity.length > 0) {
        dispatch({ type: "invalid", entity, ...(eventId ? { eventId } : {}) });
        return;
      }
      // Connection-scoped invalidation or dropped-frame notice: notify all active entities.
      const entities = new Set<string>();
      for (const sub of subscribers) {
        if (!sub.closed) entities.add(sub.entity);
      }
      for (const activeEntity of entities) {
        dispatch({ type: "invalid", entity: activeEntity, ...(eventId ? { eventId } : {}) });
      }
      return;
    }
  };

  const detach = (esInstance: EventSourceLike) => {
    esInstance.onopen = null;
    esInstance.onmessage = null;
    esInstance.onerror = null;
    if (attachedListener) {
      for (const eventName of SSE_EVENT_NAMES) {
        esInstance.removeEventListener(eventName, attachedListener);
      }
      attachedListener = null;
    }
    esInstance.close();
  };

  const attach = (esInstance: EventSourceLike) => {
    es = esInstance;
    const onMessage = (ev: Event) => {
      if (es !== esInstance || closed) return;
      handleMessage(ev as MessageEvent);
    };
    attachedListener = onMessage;
    esInstance.onopen = () => {
      if (es !== esInstance || closed) return;
      reconnectAttempts = 0;
      setStatus("open");
    };
    esInstance.onmessage = (ev) => {
      if (es !== esInstance || closed) return;
      handleMessage(ev as MessageEvent);
    };
    esInstance.onerror = (err) => {
      if (es !== esInstance || closed) return;
      emitError(err, "sse");
      if (esInstance.readyState === READY_STATE.CLOSED) {
        if (closed) return;
        if (reconnect) {
          scheduleReconnect();
        } else {
          detach(esInstance);
          es = null;
          setStatus("disconnected");
        }
      } else {
        setStatus("reconnecting");
      }
    };
    for (const eventName of SSE_EVENT_NAMES) {
      esInstance.addEventListener(eventName, onMessage);
    }
  };

  const open = () => {
    if (closed) return;
    if (es) {
      detach(es);
      es = null;
    }
    setStatus("connecting");
    let instance: EventSourceLike;
    try {
      instance = new EventSourceImpl(url, { withCredentials: true });
    } catch (err) {
      emitError(err, "sse");
      if (reconnect) {
        scheduleReconnect();
      } else {
        setStatus("disconnected");
      }
      return;
    }
    attach(instance);
  };

  const scheduleReconnect = () => {
    if (closed) return;
    if (reconnectTimer !== null) return;
    if (reconnectAttempts >= maxReconnectAttempts) {
      if (es) {
        detach(es);
        es = null;
      }
      setStatus("disconnected");
      emitError(
        new Error(`LiveClient: maximum reconnect attempts (${maxReconnectAttempts}) reached`),
        "sse",
      );
      return;
    }
    setStatus("reconnecting");
    const cap = Math.min(maxReconnectDelay, reconnectDelay * 2 ** reconnectAttempts);
    const delay = jitter
      ? reconnectDelay > 0
        ? Math.max(1, Math.floor(Math.random() * cap))
        : Math.floor(Math.random() * cap)
      : cap;
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open();
    }, delay);
  };

  const teardownClient = (finalStatus: "closed" | "disconnected") => {
    if (closed) return;
    closed = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (es) {
      detach(es);
      es = null;
    }
    // Mark every subscriber as closed and remove them from the set so
    // the closure on `subscribers` can be GC'd along with the client.
    for (const sub of subscribers) {
      sub.closed = true;
    }
    subscribers.clear();
    connectionId = null;
    setStatus(finalStatus);
    statusListeners.clear();
  };

  const close = () => teardownClient("closed");
  const disconnect = () => teardownClient("disconnected");

  const onStatusChange: LiveClient["onStatusChange"] = (listener) => {
    if (closed) return () => {};
    statusListeners.add(listener);
    return () => {
      statusListeners.delete(listener);
    };
  };

  const subscribe: LiveClient["subscribe"] = (entity, callback, options) => {
    if (closed) {
      // Subscribing to a closed client is a no-op; return a teardown
      // so callers don't have to special-case it.
      return () => {};
    }
    const sub: Subscriber = {
      entity,
      ...(options?.id !== undefined ? { id: options.id } : {}),
      ...(options?.fields ? { fields: options.fields } : {}),
      callback: callback as (event: LiveEvent) => void,
      buffer: [],
      dropped: 0,
      scheduled: false,
      closed: false,
    };
    subscribers.add(sub);
    // Always try to subscribe on the server. If `connectionId` is not
    // yet set, `subscribeToServer` is a no-op; the `connected` event
    // handler will pick this subscriber up and re-subscribe.
    subscribeToServer(sub);
    return () => {
      if (sub.closed) return;
      sub.closed = true;
      subscribers.delete(sub);
      unsubscribeFromServer(sub);
    };
  };

  // Open the SSE connection eagerly. The caller can also call close() to tear it down.
  open();

  return {
    get status() {
      return status;
    },
    get eventSource() {
      return es as EventSource | null;
    },
    get connectionId() {
      return connectionId;
    },
    get lastEventId() {
      return lastEventId;
    },
    subscribe,
    onStatusChange,
    subscribeStatus: onStatusChange,
    sendControl,
    close,
    disconnect,
    [Symbol.dispose]: disconnect,
  };
}

/**
 * Configuration for {@link liveCollectionOptions}.
 *
 * @typeParam TItem - the item type stored in the collection.
 */
export interface LiveCollectionConfig<TItem extends object & { id: string | number }> {
  /** Optional collection ID. If omitted, a stable ID is generated. */
  readonly id?: string;
  /** Function to extract the key from an item. Defaults to `item.id`. */
  readonly getKey?: (item: TItem) => string | number;
  /** The entity name to subscribe to on the live bus (e.g. `"Post"`). */
  readonly entity: string;
  /** The live client to use for transport. */
  readonly live: LiveClient;
  /** Optional initial fetch. Called once when the collection is first created. */
  readonly initialFetch?: () => Promise<ReadonlyArray<TItem>>;
  /** Optional fields to subscribe with. Enables field-level filtering on the server. */
  readonly fields?: ReadonlyArray<keyof TItem & string>;
  /**
   * Called when a delete event arrives for this entity. Return `true`
   * if the delete was handled externally (e.g. you have your own copy
   * of the data and don't want the collection's local write to fire);
   * otherwise the collection will issue a `delete` write for the key.
   */
  readonly onDeleteMissing?: (id: string | number) => boolean | void;
}

/**
 * Live collection utilities exposed via `collection.utils`.
 */
export interface LiveUtils<TItem extends object> extends UtilsRecord {
  /** Force-replay the initial fetch and merge results into the collection. */
  readonly refetch: () => Promise<void>;
  /** Subscribe to live events for this collection. Returns a teardown function. */
  readonly subscribe: (
    callback: (event: LiveEvent<TItem>) => void,
    options?: LiveSubscribeOptions,
  ) => () => void;
  /** Get the current items tracked by this collection's local cache. */
  readonly getItems: () => ReadonlyArray<TItem>;
  /** The live client used by this collection. */
  readonly live: LiveClient;
  /**
   * Tear down the live subscription and the local item cache. Called
   * automatically when the collection is garbage-collected; rarely
   * needed by user code.
   */
  readonly dispose: () => void;
}

type SyncWriteMessage<TItem extends object, TKey extends string | number> =
  | { readonly type: "insert"; readonly value: TItem }
  | { readonly type: "update"; readonly value: TItem }
  | { readonly type: "delete"; readonly key: TKey };

/**
 * Create a collection config that syncs data over a {@link LiveClient}.
 *
 * On mount, the sync function calls `initialFetch` (if provided) and
 * inserts the results. It then subscribes to the live bus for the
 * configured entity and applies `create` / `update` / `delete` events
 * as `begin` / `write` / `commit` transactions against the
 * collection. When the collection is garbage-collected, the live
 * subscription is torn down.
 *
 * Any `useDbLiveQuery` (or other reactive consumer) against the
 * resulting collection automatically re-renders when an event arrives.
 *
 * @typeParam TItem - the item type stored in the collection.
 *
 * @example
 * ```ts
 * const live = createLiveClient({ url: "/api/live" });
 *
 * const posts = createCollection(
 *   liveCollectionOptions<Post>({
 *     id: "posts",
 *     entity: "Post",
 *     live,
 *     initialFetch: () => fetch("/api/posts").then((r) => r.json()),
 *     fields: ["id", "title", "likes"],
 *   }),
 * );
 *
 * // In a component:
 * const post = useDbLiveQuery(db.q.post.byId(id));
 * // `post.likes` updates automatically when the server pushes an update.
 * ```
 */
export function liveCollectionOptions<TItem extends object & { id: string | number }>(
  config: LiveCollectionConfig<TItem>,
): CollectionConfig<TItem, string | number, never, LiveUtils<TItem>> & { utils: LiveUtils<TItem> } {
  const getKey = config.getKey ?? ((item: TItem) => item.id);
  const live = config.live;
  const subscribers = new Set<(event: LiveEvent<TItem>) => void>();
  let liveUnsubscribe: (() => void) | null = null;

  const notify = () => {
    for (const cb of subscribers) {
      try {
        cb(currentEvent);
      } catch {
        // ignore subscriber errors
      }
    }
  };

  let currentEvent: LiveEvent<TItem> = {
    type: "invalid",
    entity: config.entity,
  };

  // Track the sync primitives so `refetch` can write through them.
  // `sync` is called by TanStack DB when the collection is created; we
  // capture the primitives in a closure so later calls (refetch,
  // user-driven loads) can use them.
  let syncPrims:
    | {
        readonly begin: () => void;
        readonly write: (message: SyncWriteMessage<TItem, string | number>) => void;
        readonly commit: () => void;
      }
    | undefined;

  const itemsCache = new Map<string | number, TItem>();
  const getItems = (): ReadonlyArray<TItem> => Array.from(itemsCache.values());

  const upsertItems = (
    prims: {
      readonly begin: () => void;
      readonly write: (message: SyncWriteMessage<TItem, string | number>) => void;
      readonly commit: () => void;
    },
    items: ReadonlyArray<TItem>,
  ) => {
    if (items.length === 0) return;
    prims.begin();
    for (const item of items) {
      const key = getKey(item);
      if (itemsCache.has(key)) {
        prims.write({ type: "update", value: item });
      } else {
        prims.write({ type: "insert", value: item });
      }
      itemsCache.set(key, item);
    }
    prims.commit();
  };

  const refetch = async (): Promise<void> => {
    if (!config.initialFetch) return;
    const items = await config.initialFetch();
    if (!syncPrims) return;
    upsertItems(syncPrims, items);
  };

  const sync = (params: {
    readonly begin: () => void;
    readonly write: (message: SyncWriteMessage<TItem, string | number>) => void;
    readonly commit: () => void;
    readonly markReady: () => void;
  }) => {
    const { begin, write, commit, markReady } = params;
    syncPrims = { begin, write, commit };

    // Initial fetch (optional). If no initialFetch, mark ready immediately
    // and start the live subscription; otherwise fetch then mark ready.
    if (!config.initialFetch) {
      markReady();
    } else {
      void (async () => {
        try {
          const items = await config.initialFetch!();
          if (syncPrims) upsertItems(syncPrims, items);
        } catch {
          // initialFetch errors are surfaced via user loaders / refetch
        } finally {
          markReady();
        }
      })();
    }

    // Single live subscription (drives both collection writes and `itemsCache`).
    liveUnsubscribe = live.subscribe<TItem>(
      config.entity,
      (event) => {
        currentEvent = event;
        notify();
        if (event.type === "create") {
          const key = getKey(event.value);
          begin();
          write({ type: itemsCache.has(key) ? "update" : "insert", value: event.value });
          commit();
          itemsCache.set(key, event.value);
        } else if (event.type === "update") {
          if (event.value !== undefined) {
            const key = getKey(event.value);
            begin();
            write({ type: itemsCache.has(key) ? "update" : "insert", value: event.value });
            commit();
            itemsCache.set(key, event.value);
          } else if (config.initialFetch) {
            // Partial field-only update without payload: refetch authoritative rows.
            void refetch().catch(() => {});
          }
        } else if (event.type === "delete") {
          const id = event.id;
          itemsCache.delete(id);
          if (config.onDeleteMissing) {
            const handled = config.onDeleteMissing(id);
            if (handled === true) return;
          }
          begin();
          write({ type: "delete", key: id });
          commit();
        } else if (event.type === "invalid" && config.initialFetch) {
          void refetch().catch(() => {});
        }
      },
      config.fields ? { fields: [...config.fields] } : undefined,
    );

    return () => {
      if (liveUnsubscribe) {
        liveUnsubscribe();
        liveUnsubscribe = null;
      }
      itemsCache.clear();
      syncPrims = undefined;
    };
  };

  const subscribe = (
    callback: (event: LiveEvent<TItem>) => void,
    options?: LiveSubscribeOptions,
  ): (() => void) => {
    if (options) {
      // Forward to the live client with the additional options
      return live.subscribe(config.entity, callback as (event: LiveEvent) => void, options);
    }
    subscribers.add(callback);
    return () => {
      subscribers.delete(callback);
    };
  };

  return {
    id: config.id,
    getKey: getKey as (item: TItem) => string | number,
    startSync: true,
    sync: {
      sync: sync as never,
    },
    utils: {
      refetch,
      subscribe,
      getItems,
      live,
      dispose: () => {
        if (liveUnsubscribe) {
          liveUnsubscribe();
          liveUnsubscribe = null;
        }
        subscribers.clear();
        itemsCache.clear();
        syncPrims = undefined;
      },
    },
  } as CollectionConfig<TItem, string | number, never, LiveUtils<TItem>> & {
    utils: LiveUtils<TItem>;
  };
}

export interface LiveCollectionLike<TItem extends object> {
  readonly toArray: ReadonlyArray<TItem>;
  readonly subscribeChanges: (callback: () => void) => { unsubscribe: () => void };
}
