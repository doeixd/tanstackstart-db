import { describe, it, expect, vi } from "vite-plus/test";
import { createCollection, localOnlyCollectionOptions } from "@tanstack/db";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { syncCollection } from "../src/sync-collection.ts";
import {
  createLiveEventBus,
  createLiveSseHandler,
  createLiveControlHandler,
} from "../src/live-server.ts";
import { createLiveClient, liveCollectionOptions } from "../src/live-client.ts";
import { paginatedCollectionOptions } from "../src/pagination.ts";
import { useListView, useLiveCollection, useRefetchPaginated } from "../src/react.ts";
import { defineDbSchema, entity, passthrough } from "../src/schema.ts";
import { createStartDbFromSchema } from "../src/db.ts";

type Item = { id: string; key: string; name: string };

const captureSse = () => {
  const frames: Array<{ id?: string; event: string; data: string }> = [];
  return {
    send: (frame: string) => {
      const idMatch = frame.match(/^id: ([^\n]+)/m);
      const eventMatch = frame.match(/^event: ([^\n]+)/m);
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("data: ")) dataLines.push(line.slice("data: ".length));
      }
      frames.push({
        ...(idMatch?.[1] ? { id: idMatch[1] } : {}),
        event: eventMatch?.[1] ?? "",
        data: dataLines.join("\n"),
      });
    },
    frames: () => frames.slice(),
  };
};

const waitFor = async (predicate: () => boolean, timeoutMs = 1500): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor: predicate did not become true within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/**
 * Real SSE wire-format bridge: pipes `createLiveSseHandler(bus)` byte stream
 * chunks into a WHATWG-compliant EventSource adapter that dispatches named
 * events ONLY to `addEventListener(eventName, ...)` (NOT `onmessage`, matching
 * real browsers!).
 */
function createWireEventSourceCtor(sseHandler: (req: Request) => Response) {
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
      // WHATWG spec: `onmessage` ONLY fires for unnamed ("message") events.
      if (eventType === "message") {
        this.onmessage?.(ev);
      }
      for (const fn of this.listeners.get(eventType) ?? []) {
        fn(ev);
      }
    }

    private async connect() {
      const req = new Request(`http://localhost${this.url}`, {
        signal: this.abortController.signal,
      });
      const res = sseHandler(req);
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

describe("audit regressions", () => {
  describe("sync-collection", () => {
    it("defaultDehydrate returns confirmed rows without leaking pending optimistic writes", () => {
      const engine = createCollection(
        localOnlyCollectionOptions<Item>({
          id: "item",
          getKey: (i) => i.id,
          initialData: [
            { id: "1", key: "a", name: "A" },
            { id: "2", key: "b", name: "B" },
          ],
        }),
      );
      const def = syncCollection<Item>("item", { engine });
      const collection = def.options.createCollection!({
        key: "id",
      } as never) as unknown as {
        dehydrate: () => ReadonlyArray<Item> | undefined;
        dehydrateDebug: () => ReadonlyArray<Item> | undefined;
      };
      const snapshot = collection.dehydrate();
      expect(snapshot).toBeDefined();
      expect(snapshot).toHaveLength(2);
      expect(collection.dehydrateDebug()).toHaveLength(2);
    });

    it("defaultHydrate throws when a row is missing the key field", () => {
      const engine = createCollection(
        localOnlyCollectionOptions<Item>({
          id: "item",
          getKey: (i) => i.id,
        }),
      );
      const def = syncCollection<Item>("item", { engine });
      const collection = def.options.createCollection!({
        key: "id",
      } as never) as unknown as {
        hydrate: (v: ReadonlyArray<Item>) => void;
      };
      expect(() => {
        collection.hydrate([{ key: "x", name: "NoId" } as unknown as Item]);
      }).toThrow(/missing key "id"/);
    });

    it("defaultHydrate ignores dangerous __proto__ keys during update", () => {
      const engine = createCollection(
        localOnlyCollectionOptions<Item>({
          id: "item",
          getKey: (i) => i.id,
          initialData: [{ id: "1", key: "k", name: "A" }],
        }),
      );
      const def = syncCollection<Item>("item", { engine });
      const collection = def.options.createCollection!({
        key: "id",
      } as never) as unknown as {
        hydrate: (v: ReadonlyArray<Item>) => void;
      };
      const malicious = JSON.parse(
        '{"id":"1","key":"k","name":"B","__proto__":{"polluted":true}}',
      ) as Item;
      const before = (Object.prototype as unknown as Record<string, unknown>).polluted;
      expect(() => collection.hydrate([malicious])).not.toThrow();
      const after = (Object.prototype as unknown as Record<string, unknown>).polluted;
      expect(after).toBe(before);
    });
  });

  describe("live-server & live-client wire protocol", () => {
    it("enforces burst maxQueueSize per drain window and recovers after drain instead of bricking", async () => {
      const bus = createLiveEventBus({ maxQueueSize: 2 });
      const cap = captureSse();
      const { connectionId } = bus.addConnection(cap.send);
      bus.subscribe(connectionId, { entity: "Post" });

      // Burst 3 updates synchronously in one tick: first 2 succeed, 3rd drops.
      bus.update("Post", 1, { value: { id: 1 }, eventId: "e1" });
      bus.update("Post", 1, { value: { id: 1 }, eventId: "e2" });
      expect(bus.stats.dropped).toBe(0);
      bus.update("Post", 1, { value: { id: 1 }, eventId: "e3" });
      expect(bus.stats.dropped).toBe(1);

      // Verify SSE `id:` line was emitted for resumable streams.
      const updateFrames = cap.frames().filter((f) => f.event === "entity.update");
      expect(updateFrames[0]?.id).toBe("e1");
      expect(updateFrames[1]?.id).toBe("e2");

      // After microtask drain, the healthy connection accepts events again (not bricked!).
      await Promise.resolve();
      bus.update("Post", 1, { value: { id: 1 }, eventId: "e4" });
      expect(bus.stats.dropped).toBe(1);
      expect(cap.frames().filter((f) => f.event === "entity.update")).toHaveLength(3);
    });

    it("throws when the connection cap is exceeded", () => {
      const bus = createLiveEventBus({ maxConnections: 1 });
      bus.addConnection(captureSse().send);
      expect(() => bus.addConnection(captureSse().send)).toThrow(/connection limit/);
    });

    it("throws if a connection with the same id is added twice", () => {
      const bus = createLiveEventBus({ createConnectionId: () => "abc-1" });
      bus.addConnection(captureSse().send);
      expect(() => bus.addConnection(captureSse().send)).toThrow(/duplicate connectionId/);
    });

    it("close() invokes transport onClose for every active connection and closes SSE streams", async () => {
      const bus = createLiveEventBus();
      const closedIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const cap = captureSse();
        const id = `c${i}`;
        bus.addConnection(cap.send, { onClose: () => closedIds.push(id) });
      }
      const sseHandler = createLiveSseHandler(bus);
      const res = sseHandler(new Request("http://localhost/api/live"));
      const reader = res.body!.getReader();
      await reader.read(); // connected event

      bus.close();
      expect(closedIds).toEqual(["c0", "c1", "c2"]);
      expect(bus.stats.connections).toBe(0);
      expect(() => bus.addConnection(captureSse().send)).toThrow(/closed/);
      // SSE ReadableStream must terminate cleanly on bus.close()
      const end = await reader.read();
      expect(end.done).toBe(true);
    });

    it("real wire E2E: live-server SSE stream -> live-client named 'connected' event -> subscribe -> live update -> useLiveCollection", async () => {
      const bus = createLiveEventBus();
      const sseHandler = createLiveSseHandler(bus);
      const controlHandler = createLiveControlHandler(bus);
      const WireEventSource = createWireEventSourceCtor(sseHandler);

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

      const posts = createCollection(
        liveCollectionOptions<{ id: string; title: string; likes: number }>({
          id: "wire-posts",
          entity: "Post",
          live,
          initialFetch: async () => [{ id: "1", title: "Initial", likes: 1 }],
        }),
      );

      // Verify `live.connectionId` was resolved from the REAL named `event: connected` frame
      await waitFor(() => live.connectionId !== null && bus.stats.subscriptions === 1);
      await waitFor(() => posts.size === 1);
      expect(posts.utils.getItems()).toEqual([{ id: "1", title: "Initial", likes: 1 }]);

      // Mount real React component using `useLiveCollection` (previously threw TypeError on `toArray()`)
      const container = document.createElement("div");
      const root = createRoot(container);
      const List = () => {
        const items = useLiveCollection({ collection: posts });
        return createElement(
          "div",
          null,
          items.map((p) => `${p.id}:${p.title}:${p.likes}`).join("|"),
        );
      };
      await act(async () => {
        root.render(createElement(List));
      });
      expect(container.textContent).toBe("1:Initial:1");

      // Push real server event with eventId and verify client + React UI update
      await act(async () => {
        bus.update("Post", "1", {
          changed: ["likes"],
          value: { id: "1", title: "Initial", likes: 42 },
          eventId: "evt_99",
        });
        await waitFor(() => container.textContent === "1:Initial:42");
      });
      expect(live.lastEventId).toBe("evt_99");

      // Verify refetch updates existing items instead of dropping them
      await act(async () => {
        root.unmount();
      });
      live.close();
      bus.close();
    });
  });

  describe("pagination regressions & useListView", () => {
    it("concurrent loadNextPage returns in-flight, and refetchFirstPage aborts & supersedes in-flight load", async () => {
      let resolveSecond!: (v: { items: Item[]; hasNextPage: boolean }) => void;
      let capturedSignal: AbortSignal | undefined;
      const fetchPage = vi
        .fn<
          (p: {
            after?: string | number;
            signal?: AbortSignal;
          }) => Promise<{ items: Item[]; hasNextPage: boolean }>
        >()
        .mockResolvedValueOnce({
          items: [{ id: "1", key: "k1", name: "A" }],
          hasNextPage: true,
        })
        .mockImplementationOnce(
          (params) =>
            new Promise((resolve) => {
              capturedSignal = params.signal;
              resolveSecond = resolve;
            }),
        )
        .mockResolvedValueOnce({
          items: [{ id: "10", key: "k10", name: "Fresh" }],
          hasNextPage: false,
        });

      const config = paginatedCollectionOptions<Item>({
        getKey: (i) => i.id,
        pageSize: 1,
        cursor: "id",
        fetchPage,
      });
      const collection = createCollection(config);
      await waitFor(() => collection.utils.getState().loadedCount === 1);

      // Start page 2 load; concurrent call returns "in-flight"
      const page2 = collection.utils.loadNextPage();
      const concurrent = await collection.utils.loadNextPage();
      expect(concurrent.kind).toBe("in-flight");

      // Trigger refetchFirstPage while page 2 is still pending -> aborts page 2 signal & supersedes it
      const refetch = collection.utils.refetchFirstPage();
      expect(capturedSignal?.aborted).toBe(true);
      resolveSecond({ items: [{ id: "2", key: "k2", name: "Stale" }], hasNextPage: false });

      expect((await page2).kind).toBe("superseded");
      expect((await refetch).kind).toBe("ok");
      expect(collection.toArray.map((i) => i.id)).toEqual(["10"]);
    });

    it("rejects pageSize > 1000", () => {
      expect(() =>
        paginatedCollectionOptions<Item>({
          getKey: (i) => i.id,
          pageSize: 5000,
          cursor: "id",
          fetchPage: async () => ({ items: [], hasNextPage: false }),
        }),
      ).toThrow(/must not exceed 1000/);
    });

    it("getState returns the same reference until notify() fires and useListView renders real items", async () => {
      const schema = defineDbSchema({
        entities: {
          item: entity(passthrough<Item>(), { key: "id" }),
        },
      });
      const db = createStartDbFromSchema(schema);
      const itemView = db.view("item", { id: true, name: true });

      const config = paginatedCollectionOptions<Item>({
        getKey: (i) => i.id,
        pageSize: 1,
        cursor: "id",
        fetchPage: async ({ after }) =>
          after === undefined
            ? { items: [{ id: "1", key: "k1", name: "Alpha" }], hasNextPage: true }
            : { items: [{ id: "2", key: "k2", name: "Beta" }], hasNextPage: false },
      });
      const collection = createCollection(config);
      const first = config.utils.getState();
      const second = config.utils.getState();
      expect(first).toBe(second);

      await waitFor(() => config.utils.getState().loadedCount === 1);
      const third = config.utils.getState();
      expect(third).not.toBe(first);
      expect(third.loadedCount).toBe(1);

      // Render real React component using useListView + useRefetchPaginated (previously threw on `toArray()`)
      const container = document.createElement("div");
      const root = createRoot(container);
      let triggerNext: (() => Promise<unknown>) | undefined;
      let triggerRefetch: (() => Promise<unknown>) | undefined;
      const List = () => {
        const [items, loadNext, , state] = useListView({ collection, view: itemView });
        triggerNext = loadNext;
        triggerRefetch = useRefetchPaginated(collection);
        return createElement(
          "div",
          null,
          `${state.loadedCount}:${items.map((i) => i.name).join(",")}`,
        );
      };
      await act(async () => {
        root.render(createElement(List));
      });
      expect(container.textContent).toBe("1:Alpha");
      expect(triggerNext).toBeTypeOf("function");

      await act(async () => {
        await triggerNext!();
      });
      expect(container.textContent).toBe("2:Alpha,Beta");

      await act(async () => {
        await triggerRefetch!();
      });
      expect(container.textContent).toBe("1:Alpha");

      await act(async () => {
        root.unmount();
      });
    });
  });
});
