import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { createCollection } from "@tanstack/db";
import { StrictMode, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OBSERVE, createEffect, flush, type Element as SolidElement } from "solid-js";
import { insert, isServer, render } from "@solidjs/web";
import { createStartDbFromSchema } from "../src/db.ts";
import {
  createLiveClient,
  liveCollectionOptions,
  type LiveConnectionStatus,
  type LiveEvent,
} from "../src/live-client.ts";
import {
  createLiveControlHandler,
  createLiveEventBus,
  createLiveSseHandler,
  type LivePubSubAdapter,
  type LiveServerEvent,
} from "../src/live-server.ts";
import { defineDbSchema, entity, passthrough } from "../src/schema.ts";
import { createDbServerAction } from "../src/server.ts";
import { useLiveCollection } from "../src/react.ts";
import { createLiveCollection } from "../src/solid.ts";

type Post = {
  readonly id: string;
  readonly title: string;
  readonly likes: number;
  readonly internalSecret: string;
};

type Principal = {
  readonly userId: string;
};

interface ParsedSseFrame {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
}

interface WireEventSourceHandle {
  readonly url: string;
  readonly simulateNetworkDrop: () => void;
  readonly pauseReading: () => void;
  readonly resumeReading: () => void;
}

function createPostSchema() {
  return defineDbSchema({
    entities: {
      post: entity(passthrough<Post>(), {
        key: "id",
      }),
    },
  });
}

function solidEl(tag: string, content: (() => unknown) | string): HTMLElement {
  const node = document.createElement(tag);
  if (typeof content === "function") {
    insert(node, content as () => SolidElement);
  } else {
    node.textContent = content;
  }
  return node;
}

const waitFor = async (predicate: () => boolean, timeoutMs = 2500): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/**
 * Real SSE Wire Bridge: fetches a REAL `Response` from `createLiveSseHandler`,
 * reads its REAL `ReadableStream<Uint8Array>` UTF-8 chunks, parses actual SSE
 * frames (`event:`, `id:`, `data:`, blank-line delimiters), and dispatches
 * genuine `MessageEvent` instances into `createLiveClient` following WHATWG
 * EventSource semantics (`onmessage` only for unnamed `"message"` events;
 * named events exclusively via `addEventListener(eventName, ...)`).
 */
function createWireEventSourceCtor(
  sseHandler: (req: Request) => Response | Promise<Response>,
  options: {
    readonly headers?: Record<string, string>;
    readonly onFrame?: (frame: ParsedSseFrame) => void;
    readonly onInstance?: (handle: WireEventSourceHandle) => void;
  } = {},
) {
  return class WireEventSource {
    url: string;
    withCredentials: boolean;
    readyState = 0;
    onopen: ((ev: Event) => unknown) | null = null;
    onmessage: ((ev: MessageEvent) => unknown) | null = null;
    onerror: ((ev: Event) => unknown) | null = null;

    private readonly listeners = new Map<string, Set<(ev: Event) => unknown>>();
    private readonly abortController = new AbortController();
    private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    private lastEventId = "";
    private closedByClient = false;
    private dropped = false;
    private paused = false;
    private resumeWaiter: (() => void) | null = null;

    constructor(url: string, init?: { withCredentials?: boolean }) {
      this.url = url;
      this.withCredentials = init?.withCredentials ?? false;
      options.onInstance?.({
        url: this.url,
        simulateNetworkDrop: () => this.simulateNetworkDrop(),
        pauseReading: () => this.pauseReading(),
        resumeReading: () => this.resumeReading(),
      });
      void this.connect();
    }

    addEventListener(type: string, listener: ((ev: Event) => unknown) | null): void {
      if (!listener) return;
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener);
    }

    removeEventListener(type: string, listener: ((ev: Event) => unknown) | null): void {
      if (!listener) return;
      this.listeners.get(type)?.delete(listener);
    }

    pauseReading(): void {
      this.paused = true;
    }

    resumeReading(): void {
      this.paused = false;
      const resume = this.resumeWaiter;
      this.resumeWaiter = null;
      resume?.();
    }

    simulateNetworkDrop(): void {
      if (this.closedByClient || this.dropped) return;
      this.dropped = true;
      this.resumeReading();
      this.readyState = 2;
      this.abortController.abort(new Error("simulated network drop"));
      void this.reader?.cancel().catch(() => {});
      this.onerror?.(new Event("error"));
    }

    private async waitIfPaused(): Promise<void> {
      while (this.paused && !this.closedByClient && !this.dropped) {
        await new Promise<void>((resolve) => {
          this.resumeWaiter = resolve;
        });
      }
    }

    private dispatchSseFrame(rawFrame: string): void {
      let eventType = "message";
      let frameId: string | undefined;
      const dataLines: Array<string> = [];

      for (const line of rawFrame.split("\n")) {
        if (line.length === 0 || line.startsWith(":")) continue;
        if (line.startsWith("id: ")) {
          frameId = line.slice(4);
          this.lastEventId = frameId;
        } else if (line.startsWith("event: ")) {
          eventType = line.slice(7);
        } else if (line.startsWith("data: ")) {
          dataLines.push(line.slice(6));
        }
      }

      if (dataLines.length === 0) return;
      const data = dataLines.join("\n");
      options.onFrame?.({
        event: eventType,
        data,
        ...(frameId !== undefined ? { id: frameId } : {}),
      });

      const ev = new MessageEvent(eventType, {
        data,
        lastEventId: this.lastEventId,
      });

      if (eventType === "message") {
        this.onmessage?.(ev);
      }
      for (const fn of Array.from(this.listeners.get(eventType) ?? [])) {
        fn(ev);
      }
    }

    private async connect(): Promise<void> {
      const fullUrl =
        this.url.startsWith("http://") || this.url.startsWith("https://")
          ? this.url
          : `http://localhost${this.url}`;
      const req = new Request(fullUrl, {
        headers: options.headers,
        signal: this.abortController.signal,
      });

      let res: Response;
      try {
        res = await sseHandler(req);
      } catch {
        if (this.closedByClient || this.dropped) return;
        this.readyState = 2;
        this.onerror?.(new Event("error"));
        return;
      }

      if (this.closedByClient || this.dropped) return;
      if (!res.ok) {
        this.readyState = 2;
        this.onerror?.(new Event("error"));
        return;
      }

      this.readyState = 1;
      this.onopen?.(new Event("open"));

      const reader = res.body?.getReader();
      if (!reader) return;
      this.reader = reader;

      const decoder = new TextDecoder();
      let buffer = "";

      try {
        while (true) {
          await this.waitIfPaused();
          if (this.closedByClient || this.dropped) break;
          const { done, value } = await reader.read();
          if (done) {
            if (!this.closedByClient && !this.dropped) {
              this.readyState = 2;
              this.onerror?.(new Event("error"));
            }
            break;
          }
          if (value) {
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
            const frames = buffer.split("\n\n");
            buffer = frames.pop() ?? "";
            for (const frame of frames) {
              if (frame.trim().length > 0) {
                this.dispatchSseFrame(frame);
              }
            }
          }
        }
      } catch {
        // Stream aborted on client close or simulated drop.
      }
    }

    close(): void {
      this.closedByClient = true;
      this.resumeReading();
      this.readyState = 2;
      this.abortController.abort();
      void this.reader?.cancel().catch(() => {});
    }
  };
}

function createControlFetch(
  controlHandler: (req: Request) => Promise<Response>,
  onResponse?: (info: { readonly status: number; readonly body: string }) => void,
): typeof fetch {
  return async (input, init) => {
    const url =
      typeof input === "string"
        ? input.startsWith("http://") || input.startsWith("https://")
          ? input
          : `http://localhost${input}`
        : input instanceof URL
          ? input.toString()
          : input.url;
    const bodyText = typeof init?.body === "string" ? init.body : "";
    const res = await controlHandler(new Request(url, init));
    onResponse?.({ status: res.status, body: bodyText });
    return res;
  };
}

/**
 * In-memory pub/sub hub simulating Redis Pub/Sub or Postgres LISTEN/NOTIFY
 * across server nodes: every published event is JSON-cloned and broadcast to
 * ALL subscribed nodes (including the publisher node itself, verifying origin
 * deduplication in `LiveEventBus`).
 */
function createInMemoryPubSubHub() {
  const subscribers = new Set<(event: LiveServerEvent) => void>();
  let publishedCount = 0;
  let closedAdapters = 0;

  const createAdapter = (): LivePubSubAdapter => ({
    publish(event) {
      publishedCount += 1;
      const cloned = JSON.parse(JSON.stringify(event)) as LiveServerEvent;
      for (const handler of Array.from(subscribers)) {
        handler(cloned);
      }
    },
    subscribe(handler) {
      subscribers.add(handler);
      return () => {
        subscribers.delete(handler);
      };
    },
    close() {
      closedAdapters += 1;
    },
  });

  return {
    createAdapter,
    get subscriberCount() {
      return subscribers.size;
    },
    get publishedCount() {
      return publishedCount;
    },
    get closedAdapters() {
      return closedAdapters;
    },
  };
}

describe("Real-Time SSE + Multi-Node + Cross-Framework (React 19 + Solid 2.0) E2E Integration", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let solidDiagnostics: Array<{ code?: string; message?: string; severity?: string }>;
  let stopDiagnostics: (() => void) | undefined;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    solidDiagnostics = [];
    if (OBSERVE?.diagnostics?.subscribe) {
      stopDiagnostics = OBSERVE.diagnostics.subscribe((event) => {
        solidDiagnostics.push({
          code: event.code,
          message: event.message,
          severity: event.severity,
        });
      });
    }
  });

  afterEach(() => {
    stopDiagnostics?.();
    stopDiagnostics = undefined;

    const warnCalls = warnSpy.mock.calls.map((args: ReadonlyArray<unknown>) =>
      args.map(String).join(" "),
    );
    const errorCalls = errorSpy.mock.calls.map((args: ReadonlyArray<unknown>) =>
      args.map(String).join(" "),
    );
    warnSpy.mockRestore();
    errorSpy.mockRestore();

    expect(warnCalls, `Unexpected console.warn calls: ${warnCalls.join(" | ")}`).toEqual([]);
    expect(errorCalls, `Unexpected console.error calls: ${errorCalls.join(" | ")}`).toEqual([]);
    expect(
      solidDiagnostics,
      `Unexpected Solid 2.0 dev diagnostics: ${JSON.stringify(solidDiagnostics)}`,
    ).toEqual([]);
  });

  it("1. Multi-node authenticated SSE wire -> LivePubSubAdapter -> shared live collection -> React 19 <StrictMode> AND Solid 2.0 simultaneously", async () => {
    expect(isServer).toBe(false);

    const hub = createInMemoryPubSubHub();
    const nodeA = createLiveEventBus({ pubsub: hub.createAdapter() });
    const nodeB = createLiveEventBus({ pubsub: hub.createAdapter() });

    // Full security configuration on Node B
    const tokens = new Map<string, string>([
      ["token-alice", "user-alice"],
      ["token-bob", "user-bob"],
    ]);

    const authenticate = (request: Request): Principal | null => {
      const auth = request.headers.get("authorization");
      if (!auth || !auth.startsWith("Bearer ")) return null;
      const userId = tokens.get(auth.slice("Bearer ".length));
      if (!userId) return null;
      // Return a fresh object per request to prove `matchPrincipal` is genuinely enforced.
      return { userId };
    };

    const matchPrincipal = (connPrincipal: unknown, reqPrincipal: unknown): boolean => {
      const a = connPrincipal as Principal | undefined;
      const b = reqPrincipal as Principal | undefined;
      return Boolean(a && b && a.userId === b.userId);
    };

    const authorizeSubscribe = ({ entity: targetEntity }: { readonly entity: string }): boolean => {
      if (targetEntity === "post") return true;
      if (targetEntity === "secretAudit") return false;
      return false;
    };

    const allowedOrigins = ["https://app.example.com"] as const;

    const sseHandlerA = createLiveSseHandler(nodeA, { heartbeatMs: 0 });
    const sseHandlerB = createLiveSseHandler(nodeB, {
      authenticate,
      allowedOrigins,
      requireOrigin: true,
      heartbeatMs: 0,
    });
    const controlHandlerB = createLiveControlHandler(nodeB, {
      authenticate,
      matchPrincipal,
      authorizeSubscribe,
      allowedOrigins,
      requireOrigin: true,
    });

    // --- Security boundary checks BEFORE connecting ---
    const unauthSseRes = await sseHandlerB(
      new Request("http://localhost/api/live", {
        headers: { Origin: "https://app.example.com" },
      }),
    );
    expect(unauthSseRes.status).toBe(401);
    expect(nodeB.stats.connections).toBe(0);

    const badOriginCtrlRes = await controlHandlerB(
      new Request("http://localhost/api/live/control", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer token-alice",
          Origin: "https://evil.attacker.test",
        },
        body: JSON.stringify({ type: "subscribe", connectionId: "any", entity: "post" }),
      }),
    );
    expect(badOriginCtrlRes.status).toBe(403);

    // Attach a real SSE wire observer on Node A to prove zero duplicate local deliveries
    const nodeAFrames: Array<ParsedSseFrame> = [];
    const nodeASseRes = sseHandlerA(new Request("http://localhost/api/live"));
    const nodeAReader = nodeASseRes.body!.getReader();
    const nodeADecoder = new TextDecoder();
    let nodeABuffer = "";
    let nodeAConnectionId: string | null = null;

    const nodeAReadLoop = (async () => {
      try {
        while (true) {
          const { done, value } = await nodeAReader.read();
          if (done) break;
          nodeABuffer += nodeADecoder.decode(value, { stream: true });
          const rawFrames = nodeABuffer.split("\n\n");
          nodeABuffer = rawFrames.pop() ?? "";
          for (const raw of rawFrames) {
            if (raw.trim().length === 0) continue;
            let eventType = "message";
            let frameId: string | undefined;
            const dataLines: Array<string> = [];
            for (const line of raw.split("\n")) {
              if (line.startsWith("id: ")) frameId = line.slice(4);
              else if (line.startsWith("event: ")) eventType = line.slice(7);
              else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
            }
            const data = dataLines.join("\n");
            if (eventType === "connected") {
              nodeAConnectionId = (JSON.parse(data) as { connectionId: string }).connectionId;
            } else if (dataLines.length > 0) {
              nodeAFrames.push({
                event: eventType,
                data,
                ...(frameId ? { id: frameId } : {}),
              });
            }
          }
        }
      } catch {
        // closed on teardown
      }
    })();

    await waitFor(() => nodeAConnectionId !== null);
    nodeA.subscribe(nodeAConnectionId!, { entity: "post" });

    // --- Connect User A to Node B via real SSE wire bridge ---
    const nodeBFrames: Array<ParsedSseFrame> = [];
    const controlResponses: Array<{ readonly status: number; readonly body: string }> = [];
    const clientErrors: Array<Error> = [];

    const WireEventSourceB = createWireEventSourceCtor(sseHandlerB, {
      headers: {
        Authorization: "Bearer token-alice",
        Origin: "https://app.example.com",
      },
      onFrame: (frame) => nodeBFrames.push(frame),
    });

    const liveClient = createLiveClient({
      url: "/api/live",
      eventSourceCtor: WireEventSourceB as unknown as typeof EventSource,
      fetch: createControlFetch(controlHandlerB, (info) => controlResponses.push(info)),
      headers: {
        Authorization: "Bearer token-alice",
        Origin: "https://app.example.com",
      },
      onError: (err) => clientErrors.push(err),
    });

    // Authoritative server backing store (for initialFetch + partial field-only refetch)
    const serverStore = new Map<string, Post>();
    let fetchCount = 0;

    const schema = createPostSchema();
    const viewDb = createStartDbFromSchema(schema);
    const PostCardView = viewDb.view("post", { id: true, title: true, likes: true });

    const livePosts = createCollection(
      liveCollectionOptions<Post>({
        id: "multi-node-posts",
        entity: "post",
        live: liveClient,
        initialFetch: async () => {
          fetchCount += 1;
          return Array.from(serverStore.values()).map((row) => ({ ...row }));
        },
      }),
    );

    let reactRoot: Root | null = null;
    let disposeSolid: (() => void) | null = null;

    try {
      await waitFor(
        () =>
          liveClient.connectionId !== null &&
          liveClient.status === "connected" &&
          nodeB.stats.subscriptions === 1 &&
          controlResponses.some((r) => r.status === 200),
      );
      const userAConnectionId = liveClient.connectionId!;
      expect(nodeB.getConnectionInfo(userAConnectionId)?.principal).toEqual({
        userId: "user-alice",
      });

      // User A subscribing to denied entity "secretAudit" -> 403
      const deniedEntityRes = await controlHandlerB(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer token-alice",
            Origin: "https://app.example.com",
          },
          body: JSON.stringify({
            type: "subscribe",
            connectionId: userAConnectionId,
            entity: "secretAudit",
          }),
        }),
      );
      expect(deniedEntityRes.status).toBe(403);

      // User B attempting to subscribe on User A's connectionId -> 403
      const hijackSubscribeRes = await controlHandlerB(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer token-bob",
            Origin: "https://app.example.com",
          },
          body: JSON.stringify({
            type: "subscribe",
            connectionId: userAConnectionId,
            entity: "post",
          }),
        }),
      );
      expect(hijackSubscribeRes.status).toBe(403);

      // User B attempting to unsubscribe on User A's connectionId -> 403
      const hijackUnsubscribeRes = await controlHandlerB(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer token-bob",
            Origin: "https://app.example.com",
          },
          body: JSON.stringify({
            type: "unsubscribe",
            connectionId: userAConnectionId,
            entity: "post",
          }),
        }),
      );
      expect(hijackUnsubscribeRes.status).toBe(403);
      expect(nodeB.stats.subscriptions).toBe(1);

      // --- Mount BOTH React 19 (<StrictMode>) AND SolidJS 2.0 on the SAME live collection ---
      const reactContainer = document.createElement("div");
      const solidContainer = document.createElement("div");
      reactRoot = createRoot(reactContainer);

      let reactProjectedItems: ReadonlyArray<Record<string, unknown>> = [];
      const solidProjectedSnapshots: Array<ReadonlyArray<Record<string, unknown>>> = [];

      const ReactPostList = () => {
        const items = useLiveCollection({ collection: livePosts, view: PostCardView });
        reactProjectedItems = items as ReadonlyArray<Record<string, unknown>>;
        return createElement(
          "div",
          null,
          items.map((p) => `${p.id}:${p.title}:${p.likes}`).join("|"),
        );
      };

      const SolidPostList = () => {
        const items = createLiveCollection({ collection: livePosts, view: PostCardView });
        createEffect(
          () => items(),
          (projected) => {
            solidProjectedSnapshots.push(projected as ReadonlyArray<Record<string, unknown>>);
          },
        );
        return solidEl("div", () =>
          items()
            .map((p) => `${p.id}:${p.title}:${p.likes}`)
            .join("|"),
        );
      };

      await act(async () => {
        reactRoot!.render(createElement(StrictMode, null, createElement(ReactPostList)));
      });
      disposeSolid = render(() => SolidPostList(), solidContainer);
      flush();

      expect(reactContainer.textContent).toBe("");
      expect(solidContainer.textContent).toBe("");

      // 1) Publish `entity.create` from Node A -> fans out over pubsub -> Node B -> SSE wire -> React + Solid
      const createdPost: Post = {
        id: "p1",
        title: "Hello Multi-Node",
        likes: 7,
        internalSecret: "top-secret-42",
      };
      serverStore.set(createdPost.id, createdPost);

      await act(async () => {
        nodeA.publish({
          type: "create",
          entity: "post",
          value: createdPost,
          eventId: "ev-create-1",
        });
        await waitFor(
          () =>
            reactContainer.textContent === "p1:Hello Multi-Node:7" &&
            solidContainer.textContent === "p1:Hello Multi-Node:7",
        );
      });

      expect(reactContainer.textContent).not.toContain("top-secret-42");
      expect(solidContainer.textContent).not.toContain("top-secret-42");
      expect(reactProjectedItems).toHaveLength(1);
      expect("internalSecret" in reactProjectedItems[0]!).toBe(false);
      const latestSolidCreate = solidProjectedSnapshots.at(-1)!;
      expect(latestSolidCreate).toHaveLength(1);
      expect("internalSecret" in latestSolidCreate[0]!).toBe(false);
      expect(liveClient.lastEventId).toBe("ev-create-1");

      // 2) Publish partial field-only `entity.update` (`changed: ["title"]`) from Node A
      //    Server mutates only `title` while preserving `likes: 7` and emits field-only update.
      const fetchesBeforePartialUpdate = fetchCount;
      serverStore.set("p1", {
        ...serverStore.get("p1")!,
        title: "Updated Live",
      });

      await act(async () => {
        nodeA.publish({
          type: "update",
          entity: "post",
          id: "p1",
          changed: ["title"],
          eventId: "ev-update-2",
        });
        await waitFor(
          () =>
            reactContainer.textContent === "p1:Updated Live:7" &&
            solidContainer.textContent === "p1:Updated Live:7",
        );
      });

      expect(fetchCount).toBeGreaterThan(fetchesBeforePartialUpdate);
      expect(reactContainer.textContent).toBe("p1:Updated Live:7");
      expect(solidContainer.textContent).toBe("p1:Updated Live:7");
      expect("internalSecret" in reactProjectedItems[0]!).toBe(false);
      expect("internalSecret" in solidProjectedSnapshots.at(-1)![0]!).toBe(false);
      expect(liveClient.lastEventId).toBe("ev-update-2");

      // 3) Publish `entity.delete` from Node A -> BOTH React and Solid remove the row
      serverStore.delete("p1");

      await act(async () => {
        nodeA.publish({
          type: "delete",
          entity: "post",
          id: "p1",
          eventId: "ev-delete-3",
        });
        await waitFor(() => reactContainer.textContent === "" && solidContainer.textContent === "");
      });

      expect(livePosts.size).toBe(0);
      expect(liveClient.lastEventId).toBe("ev-delete-3");

      // Prove zero duplicate local deliveries on Node A despite pubsub echoing back to Node A
      await waitFor(() => nodeAFrames.length >= 3);
      expect(nodeAFrames.map((f) => `${f.event}:${f.id}`)).toEqual([
        "entity.create:ev-create-1",
        "entity.update:ev-update-2",
        "entity.delete:ev-delete-3",
      ]);
      expect(
        nodeBFrames.filter((f) => f.event !== "connected").map((f) => `${f.event}:${f.id}`),
      ).toEqual([
        "entity.create:ev-create-1",
        "entity.update:ev-update-2",
        "entity.delete:ev-delete-3",
      ]);
      expect(clientErrors).toEqual([]);
    } finally {
      if (reactRoot) {
        await act(async () => {
          reactRoot!.unmount();
        });
      }
      disposeSolid?.();
      liveClient[Symbol.dispose]();
      livePosts.utils.dispose();
      await nodeAReader.cancel().catch(() => {});
      nodeA[Symbol.dispose]();
      nodeB[Symbol.dispose]();
      await nodeAReadLoop;
    }

    expect(liveClient.status).toBe("disconnected");
    expect(liveClient.eventSource).toBeNull();
    expect(nodeA.closed).toBe(true);
    expect(nodeB.closed).toBe(true);
    expect(nodeA.stats.connections).toBe(0);
    expect(nodeB.stats.connections).toBe(0);
    expect(hub.subscriberCount).toBe(0);
    expect(hub.closedAdapters).toBe(2);
  });

  it("2. Real wire reconnect + onStatusChange lifecycle + server backpressure __dropped -> refetch() recovery", async () => {
    // Configure bus with `maxQueueSize: 2` and a byte budget so a synchronous burst
    // deterministically emits a real `event: __dropped` SSE frame over `ReadableStream`.
    const bus = createLiveEventBus({
      maxQueueSize: 2,
      maxQueueBytesPerConnection: 220,
    });
    const sseHandler = createLiveSseHandler(bus, { heartbeatMs: 0 });
    const controlHandler = createLiveControlHandler(bus);

    const wireInstances: Array<WireEventSourceHandle> = [];
    const wireFrames: Array<ParsedSseFrame> = [];
    const controlBodies: Array<Record<string, unknown>> = [];
    const statuses: Array<LiveConnectionStatus> = [];
    const clientErrors: Array<Error> = [];

    const WireEventSource = createWireEventSourceCtor(sseHandler, {
      onInstance: (handle) => wireInstances.push(handle),
      onFrame: (frame) => wireFrames.push(frame),
    });

    const live = createLiveClient({
      url: "/api/live",
      eventSourceCtor: WireEventSource as unknown as typeof EventSource,
      fetch: createControlFetch(controlHandler, ({ body }) => {
        if (body) controlBodies.push(JSON.parse(body) as Record<string, unknown>);
      }),
      reconnect: true,
      jitter: false,
      reconnectDelay: 20,
      maxReconnectAttempts: 5,
      onError: (err) => clientErrors.push(err),
    });

    const unsubStatus = live.onStatusChange((status) => statuses.push(status));

    // Server store backing `initialFetch` / `refetch()`
    const serverRows = new Map<string, Post>([
      [
        "p1",
        {
          id: "p1",
          title: "Initial Post",
          likes: 1,
          internalSecret: "s1",
        },
      ],
    ]);
    let fetchCalls = 0;

    const liveEvents: Array<LiveEvent<Post>> = [];
    const posts = createCollection(
      liveCollectionOptions<Post>({
        id: "reconnect-backpressure-posts",
        entity: "post",
        live,
        initialFetch: async () => {
          fetchCalls += 1;
          return Array.from(serverRows.values()).map((row) => ({ ...row }));
        },
      }),
    );
    const unsubDirect = live.subscribe<Post>("post", (ev) => liveEvents.push(ev));

    try {
      await waitFor(
        () =>
          live.status === "connected" &&
          live.connectionId !== null &&
          bus.stats.subscriptions === 1 &&
          posts.size === 1,
      );

      const firstConnectionId = live.connectionId!;
      expect(wireInstances).toHaveLength(1);
      expect(statuses).toEqual(["open", "connected"]);

      // --- Part A: Mid-stream network drop -> reconnect -> auto re-subscribe -> live delivery ---
      const statusCountBeforeDrop = statuses.length;
      wireInstances[0]!.simulateNetworkDrop();

      // Wait for real reconnect with a brand-new server connectionId and automatic re-subscribe
      await waitFor(
        () =>
          wireInstances.length === 2 &&
          live.status === "connected" &&
          live.connectionId !== null &&
          live.connectionId !== firstConnectionId &&
          bus.stats.connections === 1 &&
          bus.stats.subscriptions === 1,
      );

      const reconnectTransitions = statuses.slice(statusCountBeforeDrop);
      expect(reconnectTransitions).toContain("reconnecting");
      expect(reconnectTransitions.at(-1)).toBe("connected");
      expect(clientErrors.length).toBeGreaterThanOrEqual(1);

      // Control handler received a real subscribe POST for the new connectionId
      const newConnId = live.connectionId!;
      expect(
        controlBodies.some(
          (msg) =>
            msg["type"] === "subscribe" &&
            msg["connectionId"] === newConnId &&
            msg["entity"] === "post",
        ),
      ).toBe(true);

      // Newly published event after reconnect arrives cleanly over the new SSE wire
      const post2: Post = {
        id: "p2",
        title: "After Reconnect",
        likes: 10,
        internalSecret: "s2",
      };
      serverRows.set(post2.id, post2);
      bus.create("post", post2, { eventId: "ev-post-reconnect" });

      await waitFor(() => posts.has("p2") && posts.get("p2")?.title === "After Reconnect");
      expect(live.lastEventId).toBe("ev-post-reconnect");

      // --- Part B: Server backpressure -> real `event: __dropped` SSE frame -> refetch() recovery ---
      // Update authoritative server state with BOTH a modified existing item (`p1`)
      // and a brand-new item (`p3`) before triggering server backpressure.
      serverRows.set("p1", {
        id: "p1",
        title: "Recovered Modified P1",
        likes: 99,
        internalSecret: "s1",
      });
      serverRows.set("p3", {
        id: "p3",
        title: "Recovered New P3",
        likes: 5,
        internalSecret: "s3",
      });

      const activeWire = wireInstances[1]!;
      const droppedBeforeBurst = bus.stats.dropped;
      const fetchesBeforeDrop = fetchCalls;
      const invalidCountBeforeDrop = liveEvents.filter((e) => e.type === "invalid").length;

      // Pause the wire reader so the stream simulates a slow consumer, then synchronously
      // burst frames exceeding the per-connection queue budget (`maxQueueSize: 2`,
      // `maxQueueBytesPerConnection: 220`).
      // Frame #1 consumes the pending read (~160 bytes), Frame #2 exceeds the byte budget
      // and emits a REAL `event: __dropped` SSE frame (`max: 2`), and Frame #3 is dropped.
      activeWire.pauseReading();
      bus.update("post", "p2", {
        value: {
          id: "p2",
          title: "Burst-Frame-1-Padding-To-Exceed-Queue-Budget",
          likes: 11,
          internalSecret: "s2",
        },
        eventId: "ev-burst-1",
      });
      bus.update("post", "p2", {
        value: {
          id: "p2",
          title: "Burst-Frame-2-Dropped-By-Server-Backpressure",
          likes: 12,
          internalSecret: "s2",
        },
        eventId: "ev-burst-2",
      });
      bus.update("post", "p2", {
        value: {
          id: "p2",
          title: "Burst-Frame-3-Also-Dropped-By-Server-Backpressure",
          likes: 13,
          internalSecret: "s2",
        },
        eventId: "ev-burst-3",
      });

      expect(bus.stats.dropped).toBeGreaterThan(droppedBeforeBurst);
      activeWire.resumeReading();

      // Assert a REAL `event: __dropped` SSE frame was parsed from the wire stream!
      await waitFor(() => wireFrames.some((f) => f.event === "__dropped"));
      const droppedFrame = wireFrames.find((f) => f.event === "__dropped")!;
      expect(JSON.parse(droppedFrame.data)).toEqual({
        type: "__dropped",
        reason: "queue_full",
        max: 2,
      });

      // `createLiveClient` translates `__dropped` into an `"invalid"` event for active entities,
      // and `liveCollectionOptions` automatically triggers `refetch()` recovering both p1 & p3!
      await waitFor(
        () =>
          liveEvents.filter((e) => e.type === "invalid").length > invalidCountBeforeDrop &&
          fetchCalls > fetchesBeforeDrop &&
          posts.get("p1")?.title === "Recovered Modified P1" &&
          posts.get("p1")?.likes === 99 &&
          posts.get("p3")?.title === "Recovered New P3" &&
          posts.get("p3")?.likes === 5,
      );

      expect(posts.size).toBe(3);
      expect(posts.get("p1")).toMatchObject({
        id: "p1",
        title: "Recovered Modified P1",
        likes: 99,
      });
      expect(posts.get("p3")).toMatchObject({
        id: "p3",
        title: "Recovered New P3",
        likes: 5,
      });
    } finally {
      unsubDirect();
      unsubStatus();
      live[Symbol.dispose]();
      posts.utils.dispose();
      bus[Symbol.dispose]();
    }
  });

  it("3. Full Server StartDb + createDbServerAction -> LiveEventBus -> Client StartDb (syncCollection + liveCollectionOptions) -> live db.q.post.byId(...).as(view)", async () => {
    const schema = createPostSchema();
    const serverDb = createStartDbFromSchema(schema);
    const bus = createLiveEventBus();

    const sseHandler = createLiveSseHandler(bus, { heartbeatMs: 0 });
    const controlHandler = createLiveControlHandler(bus);

    // Server actions built with `createDbServerAction` that mutate `serverDb` and publish to `bus`
    const createPostServerAction = createDbServerAction({
      db: serverDb,
      input: (raw: {
        readonly id: string;
        readonly title: string;
        readonly likes: number;
        readonly internalSecret: string;
      }) => {
        if (!raw.id || !raw.title.trim()) {
          throw new Error("Invalid post payload");
        }
        return raw;
      },
      authorize: ({ context }) => {
        const ctx = context as { readonly role?: string } | undefined;
        return ctx?.role === "editor";
      },
      handler: async ({ a, q, input }) => {
        await a.post.create(input);
        const persisted = await q.post.byId(input.id).required().execute();
        bus.publish({
          type: "create",
          entity: "post",
          value: persisted,
          eventId: `srv-create-${persisted.id}`,
        });
        return persisted;
      },
    });

    const patchPostServerAction = createDbServerAction({
      db: serverDb,
      input: (raw: { readonly id: string; readonly title: string; readonly likes: number }) => raw,
      authorize: ({ context }) => {
        const ctx = context as { readonly role?: string } | undefined;
        return ctx?.role === "editor";
      },
      handler: async ({ a, q, input }) => {
        await a.post.patch({
          id: input.id,
          changes: { title: input.title, likes: input.likes },
        });
        const persisted = await q.post.byId(input.id).required().execute();
        bus.publish({
          type: "update",
          entity: "post",
          id: persisted.id,
          value: persisted,
          changed: ["title", "likes"],
          eventId: `srv-update-${persisted.id}`,
        });
        return persisted;
      },
    });

    // Client SSE transport wired directly to real `createLiveSseHandler` + `createLiveControlHandler`
    const clientErrors: Array<Error> = [];
    const WireEventSource = createWireEventSourceCtor(sseHandler);
    const liveClient = createLiveClient({
      url: "/api/live",
      eventSourceCtor: WireEventSource as unknown as typeof EventSource,
      fetch: createControlFetch(controlHandler),
      onError: (err) => clientErrors.push(err),
    });

    const livePostCollection = createCollection(
      liveCollectionOptions<Post>({
        id: "client-sync-live-posts",
        entity: "post",
        live: liveClient,
      }),
    );

    // Client StartDb backed by `syncCollection("post", { engine: livePostCollection })`
    const clientDb = createStartDbFromSchema(schema, {
      collections: ({ syncCollection }) => ({
        post: syncCollection<Post>("post", {
          engine: livePostCollection,
        }),
      }),
    });

    const PostCardView = clientDb.view("post", {
      id: true,
      title: true,
      likes: true,
    });

    const emitted: Array<
      { readonly id: string; readonly title: string; readonly likes: number } | undefined
    > = [];
    const queryErrors: Array<unknown> = [];

    const unsubscribeQuery = clientDb.q.post
      .byId("p1")
      .as(PostCardView)
      .subscribe(
        (value) => emitted.push(value),
        (err) => queryErrors.push(err),
      );

    try {
      await waitFor(
        () =>
          liveClient.status === "connected" && bus.stats.subscriptions === 1 && emitted.length >= 1,
      );
      // Initial emission before creation is `undefined`
      expect(emitted[0]).toBeUndefined();

      // Unauthorized caller is rejected by `createDbServerAction`
      await expect(
        createPostServerAction({
          data: {
            id: "p1",
            title: "Blocked",
            likes: 0,
            internalSecret: "never",
          },
          context: { role: "guest" },
        }),
      ).rejects.toThrow(/authorization failed/i);

      // Authorized server action creates the post in `serverDb` and publishes over `LiveEventBus`
      const created = await createPostServerAction({
        data: {
          id: "p1",
          title: "Created on Server",
          likes: 3,
          internalSecret: "server-only-secret",
        },
        context: { role: "editor" },
      });
      expect(created.id).toBe("p1");
      expect(await serverDb.q.post.byId("p1").execute()).toEqual(created);

      // Client StartDb live query emits the projected PostCardView automatically!
      await waitFor(() => emitted.at(-1)?.title === "Created on Server");
      const firstProjected = emitted.at(-1)!;
      expect(firstProjected).toEqual({
        id: "p1",
        title: "Created on Server",
        likes: 3,
      });
      expect("internalSecret" in firstProjected).toBe(false);
      expect(liveClient.lastEventId).toBe("srv-create-p1");

      // Authorized server action updates the post -> streams over SSE -> live query emits updated view!
      const updated = await patchPostServerAction({
        data: {
          id: "p1",
          title: "Patched on Server",
          likes: 15,
        },
        context: { role: "editor" },
      });
      expect(updated.title).toBe("Patched on Server");
      expect(updated.internalSecret).toBe("server-only-secret");
      expect(await serverDb.q.post.byId("p1").execute()).toEqual(updated);

      await waitFor(() => emitted.at(-1)?.title === "Patched on Server");
      const updatedProjected = emitted.at(-1)!;
      expect(updatedProjected).toEqual({
        id: "p1",
        title: "Patched on Server",
        likes: 15,
      });
      expect("internalSecret" in updatedProjected).toBe(false);
      expect(liveClient.lastEventId).toBe("srv-update-p1");
      expect(queryErrors).toEqual([]);
      expect(clientErrors).toEqual([]);
    } finally {
      unsubscribeQuery();
      liveClient[Symbol.dispose]();
      livePostCollection.utils.dispose();
      bus[Symbol.dispose]();
    }
  });
});
