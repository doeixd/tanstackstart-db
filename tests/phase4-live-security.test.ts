import { describe, it, expect, vi, afterEach } from "vite-plus/test";
import {
  createLiveEventBus,
  createLiveSseHandler,
  createLiveControlHandler,
  type LivePubSubAdapter,
  type LiveServerEvent,
  type LiveSubscription,
} from "../src/live-server.ts";
import { createLiveClient, type LiveConnectionStatus, type LiveEvent } from "../src/live-client.ts";

/**
 * Helper: read the first SSE frame from a `ReadableStreamDefaultReader` and
 * extract the server-assigned `connectionId` from `event: connected`.
 */
const readConnectedId = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string> => {
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Error("SSE stream closed before connected event");
    buffer += decoder.decode(value, { stream: true });
    if (buffer.includes("\n\n")) {
      const match = buffer.match(/"connectionId":"([^"]+)"/);
      if (!match?.[1]) throw new Error(`Missing connectionId in frame: ${buffer}`);
      return match[1];
    }
  }
};

/**
 * Helper: read the next SSE frame chunk as decoded text.
 */
const readNextChunk = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<string | null> => {
  const { done, value } = await reader.read();
  if (done || !value) return null;
  return new TextDecoder().decode(value);
};

/**
 * Real SSE wire-format bridge: pipes `createLiveSseHandler(bus)` byte stream
 * into a WHATWG-compliant EventSource adapter.
 */
function createWireEventSourceCtor(
  sseHandler: (req: Request) => Response | Promise<Response>,
  headers?: Record<string, string>,
) {
  return class WireEventSource {
    url: string;
    withCredentials: boolean;
    readyState = 0;
    onopen: ((ev: Event) => unknown) | null = null;
    onmessage: ((ev: MessageEvent) => unknown) | null = null;
    onerror: ((ev: Event) => unknown) | null = null;
    private listeners = new Map<string, Set<(ev: Event) => unknown>>();
    private abortController = new AbortController();
    private lastEventId = "";

    constructor(url: string, init?: { withCredentials?: boolean }) {
      this.url = url;
      this.withCredentials = init?.withCredentials ?? false;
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

    private dispatchSseFrame(rawFrame: string) {
      let eventType = "message";
      const dataLines: string[] = [];
      for (const line of rawFrame.split("\n")) {
        if (line.startsWith(":") || line.length === 0) continue;
        if (line.startsWith("id: ")) this.lastEventId = line.slice(4);
        else if (line.startsWith("event: ")) eventType = line.slice(7);
        else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
      }
      if (dataLines.length === 0) return;
      const ev = {
        type: eventType,
        data: dataLines.join("\n"),
        lastEventId: this.lastEventId,
      } as unknown as MessageEvent;
      if (eventType === "message") {
        this.onmessage?.(ev);
      }
      for (const fn of this.listeners.get(eventType) ?? []) {
        fn(ev);
      }
    }

    private async connect() {
      const req = new Request(`http://localhost${this.url}`, {
        headers,
        signal: this.abortController.signal,
      });
      const res = await sseHandler(req);
      if (!res.ok) {
        this.readyState = 2;
        this.onerror?.({ type: "error" } as Event);
        return;
      }
      this.readyState = 1;
      this.onopen?.({ type: "open" } as Event);
      const reader = res.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            if (frame.trim().length > 0) this.dispatchSseFrame(frame);
          }
        }
      } catch {
        // aborted on close
      }
    }

    close(): void {
      this.readyState = 2;
      this.abortController.abort();
    }
  };
}

/**
 * Inspectable EventSource mock that tracks attached/detached listeners so
 * tests can assert zero listener leaks across reconnects and teardown.
 */
class TrackedEventSource {
  static instances: Array<TrackedEventSource> = [];
  url: string;
  withCredentials: boolean;
  readyState = 0;
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  readonly listeners = new Map<string, Set<(ev: Event) => unknown>>();
  closedCount = 0;

  constructor(url: string, init?: { withCredentials?: boolean }) {
    this.url = url;
    this.withCredentials = init?.withCredentials ?? false;
    TrackedEventSource.instances.push(this);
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

  activeListenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({ type: "open" } as Event);
  }

  emit(type: string, data: string): void {
    const ev = { type, data, lastEventId: "" } as unknown as MessageEvent;
    if (type === "message") this.onmessage?.(ev);
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  failClosed(): void {
    this.readyState = 2;
    this.onerror?.({ type: "error" } as Event);
  }

  close(): void {
    this.readyState = 2;
    this.closedCount += 1;
  }

  static reset(): void {
    TrackedEventSource.instances = [];
  }
}

const waitFor = async (predicate: () => boolean, timeoutMs = 1500): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  TrackedEventSource.reset();
});

describe("Phase 4.2: Live SSE Server Security, Horizontal Scaling & Client Hardening", () => {
  describe("Authentication & Ownership Binding", () => {
    it("rejects unauthenticated SSE and control requests with 401 (null, undefined, false, or thrown)", async () => {
      const bus = createLiveEventBus();
      const authenticate = async (req: Request): Promise<unknown> => {
        const mode = req.headers.get("x-auth-mode");
        if (mode === "null") return null;
        if (mode === "undefined") return undefined;
        if (mode === "false") return false;
        if (mode === "throw") throw new Error("boom");
        if (mode === "valid") return "user-1";
        return null;
      };

      const sseHandler = createLiveSseHandler(bus, { authenticate });
      const controlHandler = createLiveControlHandler(bus, { authenticate });

      for (const mode of ["null", "undefined", "false", "throw"]) {
        const sseRes = await sseHandler(
          new Request("http://localhost/api/live", { headers: { "x-auth-mode": mode } }),
        );
        expect(sseRes.status).toBe(401);

        const ctrlRes = await controlHandler(
          new Request("http://localhost/api/live/control", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-auth-mode": mode,
            },
            body: JSON.stringify({ type: "subscribe", connectionId: "c1", entity: "Post" }),
          }),
        );
        expect(ctrlRes.status).toBe(401);
      }

      expect(bus.stats.connections).toBe(0);

      // Valid principal opens SSE stream and binds principal
      const okSse = await sseHandler(
        new Request("http://localhost/api/live", { headers: { "x-auth-mode": "valid" } }),
      );
      expect(okSse.status).toBe(200);
      const reader = okSse.body!.getReader();
      const connId = await readConnectedId(reader);
      expect(bus.getConnectionInfo(connId)?.principal).toBe("user-1");

      await reader.cancel();
      bus.close();
    });

    it("enforces connection ownership binding for primitive principals (default Object.is)", async () => {
      const bus = createLiveEventBus();
      const authenticate = (req: Request) =>
        req.headers.get("authorization")?.replace("Bearer ", "");
      const sseHandler = createLiveSseHandler(bus, { authenticate });
      const controlHandler = createLiveControlHandler(bus, { authenticate });

      // User A opens SSE connection
      const sseRes = await sseHandler(
        new Request("http://localhost/api/live", {
          headers: { authorization: "Bearer user-A" },
        }),
      );
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const connId = await readConnectedId(reader);

      // User B tries to subscribe on User A's connectionId -> 403 Forbidden
      const hijackSub = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            authorization: "Bearer user-B",
          },
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(hijackSub.status).toBe(403);
      expect(bus.stats.subscriptions).toBe(0);

      // User A subscribes on their own connectionId -> 200 OK
      const ownSub = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            authorization: "Bearer user-A",
          },
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(ownSub.status).toBe(200);
      expect(bus.stats.subscriptions).toBe(1);

      // User B tries to unsubscribe User A's connection -> 403 Forbidden
      const hijackUnsub = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            authorization: "Bearer user-B",
          },
          body: JSON.stringify({ type: "unsubscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(hijackUnsub.status).toBe(403);
      expect(bus.stats.subscriptions).toBe(1);

      // User A unsubscribes -> 200 OK
      const ownUnsub = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            authorization: "Bearer user-A",
          },
          body: JSON.stringify({ type: "unsubscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(ownUnsub.status).toBe(200);
      expect(bus.stats.subscriptions).toBe(0);

      await reader.cancel();
      bus.close();
    });

    it("supports custom matchPrincipal for object principals", async () => {
      type Principal = { readonly userId: string; readonly tenantId: string };
      const bus = createLiveEventBus();
      const authenticate = (req: Request): Principal | null => {
        const uid = req.headers.get("x-user-id");
        const tid = req.headers.get("x-tenant-id");
        if (!uid || !tid) return null;
        // Returns a fresh object per request (Object.is would be false)
        return { userId: uid, tenantId: tid };
      };
      const matchPrincipal = (a: unknown, b: unknown) => {
        const pa = a as Principal;
        const pb = b as Principal;
        return pa.userId === pb.userId && pa.tenantId === pb.tenantId;
      };

      const sseHandler = createLiveSseHandler(bus, { authenticate });
      const controlHandler = createLiveControlHandler(bus, { authenticate, matchPrincipal });

      const sseRes = await sseHandler(
        new Request("http://localhost/api/live", {
          headers: { "x-user-id": "u1", "x-tenant-id": "t1" },
        }),
      );
      const reader = sseRes.body!.getReader();
      const connId = await readConnectedId(reader);

      // Same user, different tenant -> 403
      const wrongTenant = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-user-id": "u1",
            "x-tenant-id": "t2",
          },
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(wrongTenant.status).toBe(403);

      // Same user and tenant (fresh object instance) -> 200
      const sameOwner = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-user-id": "u1",
            "x-tenant-id": "t1",
          },
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(sameOwner.status).toBe(200);

      await reader.cancel();
      bus.close();
    });

    it("enforces authorizeSubscribe for entities/ids and handles async/throwing authorizers", async () => {
      const bus = createLiveEventBus();
      const authenticate = (req: Request) => req.headers.get("x-user");
      const sseHandler = createLiveSseHandler(bus, { authenticate });
      const controlHandler = createLiveControlHandler(bus, {
        authenticate,
        authorizeSubscribe: async ({ principal, entity, id }) => {
          if (entity === "Crash") throw new Error("policy engine error");
          if (entity === "AdminSecret") return principal === "admin";
          if (entity === "PrivateNote") return id === `${String(principal)}-note`;
          return true;
        },
      });

      const sseRes = await sseHandler(
        new Request("http://localhost/api/live", { headers: { "x-user": "alice" } }),
      );
      const reader = sseRes.body!.getReader();
      const connId = await readConnectedId(reader);

      const postControl = (body: Record<string, unknown>) =>
        controlHandler(
          new Request("http://localhost/api/live/control", {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user": "alice" },
            body: JSON.stringify({ type: "subscribe", connectionId: connId, ...body }),
          }),
        );

      // Unauthorized entity -> 403
      expect((await postControl({ entity: "AdminSecret" })).status).toBe(403);
      // Unauthorized record id -> 403
      expect((await postControl({ entity: "PrivateNote", id: "bob-note" })).status).toBe(403);
      // Throwing authorizer -> 403 (fail-closed)
      expect((await postControl({ entity: "Crash" })).status).toBe(403);
      // Authorized record id -> 200
      expect((await postControl({ entity: "PrivateNote", id: "alice-note" })).status).toBe(200);

      // Verify real SSE event delivery works for the authorized subscription
      bus.update("PrivateNote", "alice-note", { value: { id: "alice-note", text: "secret" } });
      const chunk = await readNextChunk(reader);
      expect(chunk).toContain("event: entity.update");
      expect(chunk).toContain("alice-note");

      await reader.cancel();
      bus.close();
    });
  });

  describe("Control Endpoint HTTP Hardening", () => {
    it("rejects non-POST methods with 405 and Allow: POST header", async () => {
      const bus = createLiveEventBus();
      const controlHandler = createLiveControlHandler(bus);

      for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
        const res = await controlHandler(
          new Request("http://localhost/api/live/control", { method }),
        );
        expect(res.status).toBe(405);
        expect(res.headers.get("Allow")).toBe("POST");
      }
      bus.close();
    });

    it("rejects non-JSON Content-Type with 415 and allows application/json with charset", async () => {
      const bus = createLiveEventBus();
      const sseHandler = createLiveSseHandler(bus);
      const controlHandler = createLiveControlHandler(bus);

      const sseRes = sseHandler(new Request("http://localhost/api/live"));
      const reader = sseRes.body!.getReader();
      const connId = await readConnectedId(reader);

      const textRes = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(textRes.status).toBe(415);

      const missingCtRes = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(missingCtRes.status).toBe(415);

      const charsetRes = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: { "Content-Type": "Application/JSON; charset=utf-8" },
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(charsetRes.status).toBe(200);

      await reader.cancel();
      bus.close();
    });

    it("enforces allowedOrigins (array & predicate) and requireOrigin", async () => {
      const bus = createLiveEventBus();
      const sseHandler = createLiveSseHandler(bus, {
        allowedOrigins: ["https://app.example.com"],
      });
      const controlHandler = createLiveControlHandler(bus, {
        allowedOrigins: ["https://app.example.com"],
        requireOrigin: true,
      });

      // Disallowed origin on SSE -> 403
      const badSse = sseHandler(
        new Request("http://localhost/api/live", {
          headers: { Origin: "https://evil.example.com" },
        }),
      );
      expect(badSse.status).toBe(403);

      // Allowed origin on SSE -> 200
      const okSse = sseHandler(
        new Request("http://localhost/api/live", {
          headers: { Origin: "https://app.example.com" },
        }),
      );
      expect(okSse.status).toBe(200);
      const reader = okSse.body!.getReader();
      const connId = await readConnectedId(reader);

      // Missing Origin when requireOrigin: true -> 403
      const missingOrigin = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(missingOrigin.status).toBe(403);

      // Disallowed Origin -> 403
      const evilOrigin = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://evil.example.com",
          },
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(evilOrigin.status).toBe(403);

      // Allowed Origin -> 200
      const okOrigin = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://app.example.com",
          },
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Post" }),
        }),
      );
      expect(okOrigin.status).toBe(200);

      // Predicate allowedOrigins
      const predicateControl = createLiveControlHandler(bus, {
        allowedOrigins: (origin) => origin.endsWith(".trusted.dev"),
      });
      const okPred = await predicateControl(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://sub.trusted.dev",
          },
          body: JSON.stringify({ type: "subscribe", connectionId: connId, entity: "Comment" }),
        }),
      );
      expect(okPred.status).toBe(200);

      await reader.cancel();
      bus.close();
    });

    it("enforces streaming byte limit even when Content-Length is spoofed small (returns 413 and cancels stream)", async () => {
      const bus = createLiveEventBus();
      const controlHandler = createLiveControlHandler(bus, { maxBodyBytes: 64 });

      let streamCancelled = false;
      let chunksEmitted = 0;
      const encoder = new TextEncoder();
      const oversizedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksEmitted += 1;
          controller.enqueue(encoder.encode("x".repeat(40)));
          if (chunksEmitted >= 10) controller.close();
        },
        cancel() {
          streamCancelled = true;
        },
      });

      const req = new Request("http://localhost/api/live/control", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Spoofed tiny Content-Length header
          "Content-Length": "10",
        },
        body: oversizedStream,
        // @ts-expect-error Node/Undici requires duplex: "half" for streaming Request bodies
        duplex: "half",
      });

      const res = await controlHandler(req);
      expect(res.status).toBe(413);
      expect(streamCancelled).toBe(true);
      // Stopped reading immediately after exceeding 64 bytes (2 chunks = 80 bytes), not all 10 chunks
      expect(chunksEmitted).toBeLessThan(10);

      // Also verify multi-byte UTF-8 characters are measured in UTF-8 bytes (each emoji is 4 bytes)
      const emojiBody = JSON.stringify({
        type: "subscribe",
        connectionId: "c1",
        entity: "🚀".repeat(20), // 20 emojis = 80 UTF-8 bytes > 64 bytes
      });
      const utf8Res = await controlHandler(
        new Request("http://localhost/api/live/control", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: emojiBody,
        }),
      );
      expect(utf8Res.status).toBe(413);
      bus.close();
    });

    it("enforces per-connection maxSubscriptions with 429 Too Many Requests", async () => {
      const bus = createLiveEventBus();
      const sseHandler = createLiveSseHandler(bus);
      const controlHandler = createLiveControlHandler(bus, { maxSubscriptions: 2 });

      const sseRes = sseHandler(new Request("http://localhost/api/live"));
      const reader = sseRes.body!.getReader();
      const connId = await readConnectedId(reader);

      const postSub = (entity: string, type: "subscribe" | "unsubscribe" = "subscribe") =>
        controlHandler(
          new Request("http://localhost/api/live/control", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type, connectionId: connId, entity }),
          }),
        );

      expect((await postSub("Post")).status).toBe(200);
      expect((await postSub("Comment")).status).toBe(200);
      // Re-subscribing to an existing subscription is idempotent -> 200
      expect((await postSub("Post")).status).toBe(200);
      // 3rd distinct subscription exceeds maxSubscriptions=2 -> 429
      expect((await postSub("User")).status).toBe(429);
      expect(bus.stats.subscriptions).toBe(2);

      // Unsubscribing frees a slot -> new subscription succeeds
      expect((await postSub("Comment", "unsubscribe")).status).toBe(200);
      expect((await postSub("User")).status).toBe(200);
      expect(bus.stats.subscriptions).toBe(2);

      await reader.cancel();
      bus.close();
    });
  });

  describe("Lifecycle, Leak Prevention & Horizontal Scaling (PubSub)", () => {
    it("immediately cleans up dead connection, timers, and abort listeners when stream enqueue throws", async () => {
      vi.useFakeTimers();
      const disconnected: Array<{ connectionId: string }> = [];
      const bus = createLiveEventBus({
        onDisconnect: (info) => disconnected.push(info),
      });

      const sseHandler = createLiveSseHandler(bus, { heartbeatMs: 1000 });
      const abortController = new AbortController();
      const req = new Request("http://localhost/api/live", { signal: abortController.signal });
      const addSpy = vi.spyOn(req.signal, "addEventListener");
      const removeSpy = vi.spyOn(req.signal, "removeEventListener");

      // Spy on TextEncoder.prototype.encode so the 2nd encode (after `connected`) throws inside send()
      let encodeCalls = 0;
      vi.spyOn(TextEncoder.prototype, "encode").mockImplementation((input?: string) => {
        encodeCalls += 1;
        if (encodeCalls === 2) {
          throw new Error("broken pipe: stream closed");
        }
        return new Uint8Array(Buffer.from(input ?? "", "utf-8"));
      });

      const res = sseHandler(req);
      expect(res.status).toBe(200);
      expect(bus.stats.connections).toBe(1);
      expect(addSpy).toHaveBeenCalledWith("abort", expect.any(Function));

      const reader = res.body!.getReader();
      const connId = await readConnectedId(reader);
      bus.subscribe(connId, { entity: "Post" });
      expect(bus.stats.subscriptions).toBe(1);

      // Broadcast triggers encode #2 -> throws inside send() -> immediate cleanup!
      bus.update("Post", "1", { value: { id: "1" } });

      expect(bus.stats.connections).toBe(0);
      expect(bus.stats.subscriptions).toBe(0);
      expect(disconnected).toEqual([{ connectionId: connId }]);
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
      // Heartbeat interval must be cleared (zero active timers left)
      expect(vi.getTimerCount()).toBe(0);

      // Stream is cleanly closed
      const end = await reader.read();
      expect(end.done).toBe(true);
      bus.close();
    });

    it("cleans up heartbeat timer and abort listener when heartbeat enqueue throws or signal aborts", async () => {
      vi.useFakeTimers();
      const disconnected: string[] = [];
      const bus = createLiveEventBus({
        onDisconnect: ({ connectionId }) => disconnected.push(connectionId),
      });
      const sseHandler = createLiveSseHandler(bus, { heartbeatMs: 500 });
      const abortController = new AbortController();
      const req = new Request("http://localhost/api/live", { signal: abortController.signal });
      const removeSpy = vi.spyOn(req.signal, "removeEventListener");

      vi.spyOn(TextEncoder.prototype, "encode").mockImplementation((input?: string) => {
        if (input?.includes(": heartbeat")) {
          throw new Error("socket destroyed");
        }
        return new Uint8Array(Buffer.from(input ?? "", "utf-8"));
      });

      const res = sseHandler(req);
      expect(bus.stats.connections).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      vi.advanceTimersByTime(500);

      expect(bus.stats.connections).toBe(0);
      expect(disconnected).toHaveLength(1);
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);

      await res.body?.cancel();

      // Also verify direct AbortController.abort() cleans up connection, heartbeat, and listener
      vi.restoreAllMocks();
      const ac2 = new AbortController();
      const req2 = new Request("http://localhost/api/live", { signal: ac2.signal });
      const removeSpy2 = vi.spyOn(req2.signal, "removeEventListener");
      const res2 = sseHandler(req2);
      expect(bus.stats.connections).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      ac2.abort();
      expect(bus.stats.connections).toBe(0);
      expect(disconnected).toHaveLength(2);
      expect(removeSpy2).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);

      await res2.body?.cancel();
      bus.close();
    });

    it("bridges two LiveEventBus instances via LivePubSubAdapter without double-delivering locally", async () => {
      // Simulate a real broadcast pub/sub hub (e.g. Redis) that delivers published
      // events to ALL subscribed nodes (including the publisher node itself).
      const handlers = new Set<(event: LiveServerEvent) => void>();
      let closeCalls = 0;
      const createNodeAdapter = (): LivePubSubAdapter => ({
        publish(event) {
          // Simulate JSON round-trip over network
          const cloned = JSON.parse(JSON.stringify(event)) as LiveServerEvent;
          for (const h of Array.from(handlers)) h(cloned);
        },
        subscribe(handler) {
          handlers.add(handler);
          return () => {
            handlers.delete(handler);
          };
        },
        close() {
          closeCalls += 1;
        },
      });

      const busA = createLiveEventBus({ pubsub: createNodeAdapter() });
      const busB = createLiveEventBus({ pubsub: createNodeAdapter() });

      const sseA = createLiveSseHandler(busA);
      const sseB = createLiveSseHandler(busB);

      const resA = sseA(new Request("http://localhost/api/live"));
      const resB = sseB(new Request("http://localhost/api/live"));
      const readerA = resA.body!.getReader();
      const readerB = resB.body!.getReader();

      const connA = await readConnectedId(readerA);
      const connB = await readConnectedId(readerB);

      busA.subscribe(connA, { entity: "Post" });
      busB.subscribe(connB, { entity: "Post" });

      // Publish via busA.publish(...)
      busA.publish({
        type: "update",
        entity: "Post",
        id: "p1",
        value: { id: "p1", title: "Cross-node" },
        eventId: "ev-1",
      });

      // Both client A and client B receive the event
      const chunkA1 = await readNextChunk(readerA);
      const chunkB1 = await readNextChunk(readerB);
      expect(chunkA1).toContain("event: entity.update");
      expect(chunkA1).toContain("Cross-node");
      expect(chunkB1).toContain("event: entity.update");
      expect(chunkB1).toContain("Cross-node");

      // Publish a second event on busB to prove busA received ONLY ONE copy of ev-1
      busB.create("Post", { id: "p2", title: "From-B" }, { eventId: "ev-2" });
      const chunkA2 = await readNextChunk(readerA);
      const chunkB2 = await readNextChunk(readerB);
      // If busA had double-delivered ev-1, chunkA2 would have been ev-1 instead of ev-2!
      expect(chunkA2).toContain("event: entity.create");
      expect(chunkA2).toContain("From-B");
      expect(chunkB2).toContain("event: entity.create");
      expect(chunkB2).toContain("From-B");

      await readerA.cancel();
      await readerB.cancel();
      busA.close();
      busB.close();
      expect(handlers.size).toBe(0);
      expect(closeCalls).toBe(2);
    });

    it("fires onConnect, onDisconnect, onSubscribe, and onUnsubscribe lifecycle hooks", async () => {
      const events: Array<string> = [];
      const subscribed: Array<LiveSubscription> = [];
      const unsubscribed: Array<LiveSubscription> = [];

      const bus = createLiveEventBus({
        onConnect: ({ connectionId, principal }) =>
          events.push(`connect:${connectionId}:${String(principal)}`),
        onDisconnect: ({ connectionId, principal }) =>
          events.push(`disconnect:${connectionId}:${String(principal)}`),
        onSubscribe: ({ connectionId, subscription }) => {
          events.push(`sub:${connectionId}:${subscription.entity}`);
          subscribed.push(subscription);
        },
        onUnsubscribe: ({ connectionId, subscription }) => {
          events.push(`unsub:${connectionId}:${subscription.entity}`);
          unsubscribed.push(subscription);
        },
      });

      const sseHandler = createLiveSseHandler(bus, {
        authenticate: () => "principal-42",
      });
      const res = await sseHandler(new Request("http://localhost/api/live"));
      const reader = res.body!.getReader();
      const connId = await readConnectedId(reader);

      bus.subscribe(connId, { entity: "Post", id: 1 });
      // Duplicate subscribe should NOT re-fire onSubscribe
      bus.subscribe(connId, { entity: "Post", id: 1 });
      bus.unsubscribe(connId, { entity: "Post", id: 1 });
      await reader.cancel();

      expect(events).toEqual([
        `connect:${connId}:principal-42`,
        `sub:${connId}:Post`,
        `unsub:${connId}:Post`,
        `disconnect:${connId}:principal-42`,
      ]);
      expect(subscribed).toEqual([{ entity: "Post", id: 1 }]);
      expect(unsubscribed).toEqual([{ entity: "Post", id: 1 }]);

      bus.close();
    });

    it("implements [Symbol.dispose]() on LiveEventBus", async () => {
      const bus = createLiveEventBus();
      const sseHandler = createLiveSseHandler(bus);
      const res = sseHandler(new Request("http://localhost/api/live"));
      const reader = res.body!.getReader();
      await readConnectedId(reader);
      expect(bus.stats.connections).toBe(1);

      bus[Symbol.dispose]();
      expect(bus.closed).toBe(true);
      expect(bus.stats.connections).toBe(0);
      const end = await reader.read();
      expect(end.done).toBe(true);
    });
  });

  describe("LiveClient Hardening", () => {
    it("enforces maxReconnectAttempts, transitions to disconnected, and invokes onError", () => {
      vi.useFakeTimers();
      const errors: Array<Error> = [];
      const statuses: Array<LiveConnectionStatus> = [];

      const live = createLiveClient({
        url: "/api/live",
        eventSourceCtor: TrackedEventSource as unknown as typeof EventSource,
        fetch: vi.fn().mockResolvedValue(new Response("{}", { status: 200 })),
        reconnectDelay: 50,
        maxReconnectDelay: 500,
        maxReconnectAttempts: 2,
        jitter: false,
        onError: (err) => errors.push(err),
      });
      live.onStatusChange((s) => statuses.push(s));

      expect(TrackedEventSource.instances).toHaveLength(1);

      // Fail #1 -> schedules reconnect attempt 1 (50ms)
      TrackedEventSource.instances[0]!.failClosed();
      expect(live.status).toBe("reconnecting");
      vi.advanceTimersByTime(50);
      expect(TrackedEventSource.instances).toHaveLength(2);

      // Fail #2 -> schedules reconnect attempt 2 (100ms)
      TrackedEventSource.instances[1]!.failClosed();
      expect(live.status).toBe("reconnecting");
      vi.advanceTimersByTime(100);
      expect(TrackedEventSource.instances).toHaveLength(3);

      // Fail #3 -> maxReconnectAttempts (2) reached -> transitions to disconnected, stops reconnecting
      TrackedEventSource.instances[2]!.failClosed();
      expect(live.status).toBe("disconnected");
      expect(errors.some((e) => /maximum reconnect attempts \(2\)/i.test(e.message))).toBe(true);

      // Advancing timers further must NOT open any new EventSource
      vi.advanceTimersByTime(60_000);
      expect(TrackedEventSource.instances).toHaveLength(3);
      expect(statuses).toContain("disconnected");
    });

    it("uses full-jitter backoff by default (with 1ms floor) and deterministic exponential backoff when jitter: false", () => {
      vi.useFakeTimers();
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

      // Deterministic (jitter: false)
      const detClient = createLiveClient({
        url: "/api/live",
        eventSourceCtor: TrackedEventSource as unknown as typeof EventSource,
        fetch: vi.fn().mockResolvedValue(new Response("{}", { status: 200 })),
        reconnectDelay: 100,
        maxReconnectDelay: 300,
        jitter: false,
        onError: () => {},
      });

      TrackedEventSource.instances[0]!.failClosed(); // attempt 0 -> 100ms
      vi.advanceTimersByTime(100);
      TrackedEventSource.instances[1]!.failClosed(); // attempt 1 -> 200ms
      vi.advanceTimersByTime(200);
      TrackedEventSource.instances[2]!.failClosed(); // attempt 2 -> capped at 300ms
      const detDelays = setTimeoutSpy.mock.calls.map((call) => call[1]);
      expect(detDelays).toEqual([100, 200, 300]);
      detClient.close();

      setTimeoutSpy.mockClear();
      TrackedEventSource.reset();

      // Full-jitter (jitter: true, default)
      const randomSpy = vi
        .spyOn(Math, "random")
        .mockReturnValueOnce(0) // floor to 1ms when reconnectDelay > 0
        .mockReturnValueOnce(0.5); // 0.5 * 200 = 100ms

      const jitterClient = createLiveClient({
        url: "/api/live",
        eventSourceCtor: TrackedEventSource as unknown as typeof EventSource,
        fetch: vi.fn().mockResolvedValue(new Response("{}", { status: 200 })),
        reconnectDelay: 100,
        maxReconnectDelay: 1000,
        onError: () => {},
      });

      TrackedEventSource.instances[0]!.failClosed(); // random=0 -> max(1, 0) = 1ms
      vi.advanceTimersByTime(1);
      TrackedEventSource.instances[1]!.failClosed(); // random=0.5, cap=200 -> 100ms
      const jitterDelays = setTimeoutSpy.mock.calls.map((call) => call[1]);
      expect(jitterDelays).toEqual([1, 100]);
      expect(randomSpy).toHaveBeenCalledTimes(2);
      jitterClient.close();
    });

    it("detaches all event listeners from previous EventSource on reconnect and teardown", async () => {
      vi.useFakeTimers();
      const received: Array<LiveEvent> = [];

      const live = createLiveClient({
        url: "/api/live",
        eventSourceCtor: TrackedEventSource as unknown as typeof EventSource,
        fetch: vi.fn().mockResolvedValue(new Response("{}", { status: 200 })),
        reconnectDelay: 10,
        jitter: false,
        onError: () => {},
      });
      live.subscribe("Post", (ev) => received.push(ev));

      const firstEs = TrackedEventSource.instances[0]!;
      expect(firstEs.activeListenerCount()).toBeGreaterThan(0);

      // Drop connection and trigger reconnect
      firstEs.failClosed();
      vi.advanceTimersByTime(10);

      const secondEs = TrackedEventSource.instances[1]!;
      expect(secondEs).not.toBe(firstEs);

      // Previous EventSource must have ALL handlers and named listeners removed + closed
      expect(firstEs.onopen).toBeNull();
      expect(firstEs.onmessage).toBeNull();
      expect(firstEs.onerror).toBeNull();
      expect(firstEs.activeListenerCount()).toBe(0);
      expect(firstEs.closedCount).toBe(1);

      // Emitting a stale event on firstEs must NOT deliver anything
      firstEs.emit(
        "entity.update",
        JSON.stringify({ type: "update", entity: "Post", id: 1, value: { id: 1 } }),
      );
      await Promise.resolve();
      expect(received).toHaveLength(0);

      // Disconnecting detaches secondEs too
      live.disconnect();
      expect(secondEs.onopen).toBeNull();
      expect(secondEs.onmessage).toBeNull();
      expect(secondEs.onerror).toBeNull();
      expect(secondEs.activeListenerCount()).toBe(0);
      expect(secondEs.closedCount).toBe(1);
    });

    it("exposes reactive onStatusChange and subscribeStatus alias across real SSE wire lifecycle", async () => {
      const bus = createLiveEventBus();
      const sseHandler = createLiveSseHandler(bus);
      const controlHandler = createLiveControlHandler(bus);
      const WireEventSource = createWireEventSourceCtor(sseHandler);

      const log1: Array<LiveConnectionStatus> = [];
      const log2: Array<LiveConnectionStatus> = [];

      const live = createLiveClient({
        url: "/api/live",
        eventSourceCtor: WireEventSource as unknown as typeof EventSource,
        fetch: (input, init) => {
          const url =
            typeof input === "string"
              ? `http://localhost${input}`
              : input instanceof URL
                ? input.toString()
                : input.url;
          return controlHandler(new Request(url, init));
        },
      });

      const unsub1 = live.onStatusChange((s) => log1.push(s));
      const unsub2 = live.subscribeStatus((s) => log2.push(s));

      await waitFor(() => live.status === "connected");
      expect(log1).toEqual(["open", "connected"]);
      expect(log2).toEqual(["open", "connected"]);

      // Unsubscribe log2 before disconnect
      unsub2();
      live.disconnect();

      expect(live.status).toBe("disconnected");
      expect(log1).toEqual(["open", "connected", "disconnected"]);
      expect(log2).toEqual(["open", "connected"]);

      unsub1();
      bus.close();
    });

    it("implements [Symbol.dispose]() on LiveClient (calls disconnect)", () => {
      const live = createLiveClient({
        url: "/api/live",
        eventSourceCtor: TrackedEventSource as unknown as typeof EventSource,
        fetch: vi.fn().mockResolvedValue(new Response("{}", { status: 200 })),
      });
      const es = TrackedEventSource.instances[0]!;
      es.open();
      expect(live.status).toBe("open");

      live[Symbol.dispose]();
      expect(live.status).toBe("disconnected");
      expect(live.eventSource).toBeNull();
      expect(es.activeListenerCount()).toBe(0);
      expect(es.closedCount).toBe(1);
    });
  });
});
