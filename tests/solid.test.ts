import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { createCollection } from "@tanstack/db";
import {
  OBSERVE,
  Errored,
  Loading,
  createComponent,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  flush,
  type Element as SolidElement,
} from "solid-js";
import { insert, isServer, render } from "@solidjs/web";
import { createInfiniteQuery, createStartDbFromSchema, queryFactory } from "../src/index.ts";
import { createLiveClient, liveCollectionOptions } from "../src/live-client.ts";
import { paginatedCollectionOptions } from "../src/pagination.ts";
import { defineDbSchema, entity, passthrough } from "../src/schema.ts";
import {
  DbProvider,
  composeDbRouteFragments,
  createDbAction,
  createDbActionGroup,
  createDbAsyncQuery,
  createDbComponent,
  createDbFileRouteFactory,
  createDbLiveInfiniteQuery,
  createDbLiveQuery,
  createDbLiveQueryState,
  createListView,
  createLiveCollection,
  createRefetchPaginated,
  useDb,
  useDbCollections,
  useDbPending,
  useDbStatus,
  useDbSubmissions,
  type DbDeferredValue,
  type DbRouteLoaderPayload,
  type DbStatus,
} from "../src/solid.ts";
import { renderDbSolidComponent, waitFor } from "../src/testing-solid.ts";

type User = {
  readonly id: string;
  readonly name: string;
  readonly secret: string;
};

type Post = {
  readonly id: string;
  readonly authorId: string;
  readonly page: number;
  readonly title: string;
  readonly likes: number;
  readonly secret: string;
};

function createTestSchema() {
  return defineDbSchema({
    entities: {
      user: entity(passthrough<User>(), {
        key: "id",
      }),
      post: entity(passthrough<Post>(), {
        key: "id",
        indexes: ["authorId", "page"],
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
        }),
      }),
    },
  });
}

function el(tag: string, content: (() => unknown) | string | Node): HTMLElement {
  const node = document.createElement(tag);
  if (typeof content === "function") {
    insert(node, content as () => SolidElement);
  } else if (typeof content === "string") {
    node.textContent = content;
  } else {
    node.appendChild(content);
  }
  return node;
}

class MockEventSource {
  static last: MockEventSource | null = null;
  url: string;
  withCredentials: boolean;
  readyState = 0;
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  private listeners = new Map<string, Set<(ev: Event) => unknown>>();

  constructor(url: string, init?: { withCredentials?: boolean }) {
    this.url = url;
    this.withCredentials = init?.withCredentials ?? false;
    MockEventSource.last = this;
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

  emit(type: string, data: string, lastEventId = ""): void {
    const event = { data, type, lastEventId, origin: "test" } as unknown as MessageEvent;
    const set = this.listeners.get(type);
    if (set) {
      for (const fn of set) fn(event);
    }
    if (type === "message" && this.onmessage) this.onmessage(event);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({ type: "open" } as unknown as Event);
  }

  close(): void {
    this.readyState = 2;
  }
}

describe("SolidJS 2.0 + TanStack Start Solid integration", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let solidDiagnostics: Array<{ code?: string; message?: string; severity?: string }>;
  let stopDiagnostics: (() => void) | undefined;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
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
    warnSpy.mockRestore();
    expect(warnCalls, `Unexpected console.warn calls: ${warnCalls.join(" | ")}`).toEqual([]);
    expect(
      solidDiagnostics,
      `Unexpected Solid 2.0 dev diagnostics: ${JSON.stringify(solidDiagnostics)}`,
    ).toEqual([]);
  });

  it("runs Solid 2.0 client runtime in jsdom (isServer === false)", () => {
    expect(isServer).toBe(false);
  });

  describe("1. Context & Providers (DbProvider, useDb, useDbCollections, useDbStatus)", () => {
    it("provides db, collections, and status, preserves outer status when omitted, and throws when missing", () => {
      const schema = createTestSchema();
      const dbOuter = createStartDbFromSchema(schema);
      const dbInner = createStartDbFromSchema(schema);
      const outerStatus: DbStatus = {
        isLoading: false,
        isHydrating: false,
        isRefetching: true,
        isStale: true,
        deferred: { comments: { isLoading: true } },
      };

      // Outside provider: useDb throws, explicit db works, useDbStatus falls back to emptyStatus
      createRoot((dispose) => {
        expect(() => useDb()).toThrow(/DbProvider/);
        expect(useDb(dbOuter)).toBe(dbOuter);
        expect(useDbCollections(dbOuter)).toBe(dbOuter.collections);
        expect(useDbStatus()).toEqual({
          isLoading: false,
          isHydrating: false,
          isRefetching: false,
          isStale: false,
          deferred: {},
        });
        dispose();
      });

      // Nested DbProvider without status preserves enclosing DbStatusContext
      let seenInnerDb: unknown;
      let seenInnerCollections: unknown;
      let seenInnerStatus: DbStatus | undefined;

      const InnerReader = () => {
        seenInnerDb = useDb();
        seenInnerCollections = useDbCollections();
        seenInnerStatus = useDbStatus();
        return el("span", "ok");
      };

      const container = document.createElement("div");
      const dispose = render(
        () =>
          createComponent(DbProvider, {
            db: dbOuter,
            status: outerStatus,
            get children() {
              return createComponent(DbProvider, {
                db: dbInner,
                get children() {
                  return createComponent(InnerReader, {});
                },
              });
            },
          }),
        container,
      );
      flush();

      expect(container.textContent).toBe("ok");
      expect(seenInnerDb).toBe(dbInner);
      expect(seenInnerCollections).toBe(dbInner.collections);
      expect(seenInnerStatus).toBe(outerStatus);
      dispose();
    });
  });

  describe("2. Reactive Tracker (useDbPending & useDbSubmissions)", () => {
    it("reactively tracks pending.any(), pending.action(), and submissions.latest() across async transitions", async () => {
      const schema = createTestSchema();
      let resolveLike!: (value: number) => void;
      const db = createStartDbFromSchema(schema).extendActions(({ action }) => ({
        post: {
          like: action<{ id: string }, number>({
            run: () =>
              new Promise<number>((resolve) => {
                resolveLike = resolve;
              }),
          }),
        },
      }));

      const seenStates: Array<string> = [];
      const container = document.createElement("div");

      const TrackerView = () => {
        const pending = useDbPending();
        const submissions = useDbSubmissions();
        const summary = createMemo(
          () =>
            `${pending.any()}:${pending.action("post.like")}:${submissions.latest("post.like")?.status ?? "none"}:${submissions.all("post.like").length}`,
        );
        createEffect(
          () => summary(),
          (val) => {
            seenStates.push(val);
          },
        );
        return el("span", summary);
      };

      const dispose = render(
        () =>
          createComponent(DbProvider, {
            db,
            get children() {
              return createComponent(TrackerView, {});
            },
          }),
        container,
      );
      flush();

      expect(container.textContent).toBe("false:false:none:0");

      const submission = db.a.post.like({ id: "p1" });
      flush();
      expect(container.textContent).toBe("true:true:pending:1");

      await waitFor(() => typeof resolveLike === "function");
      resolveLike(42);
      expect(await submission).toBe(42);
      flush();
      expect(container.textContent).toBe("false:false:completed:1");

      expect(seenStates).toEqual([
        "false:false:none:0",
        "true:true:pending:1",
        "false:false:completed:1",
      ]);
      dispose();
    });
  });

  describe("3. Live Queries (createDbLiveQuery & createDbLiveQueryState)", () => {
    it("transitions loading -> ready, reacts to db.a and db.collections mutations, switches accessors without stale leaks, propagates errors, and cleans up on dispose", async () => {
      const schema = createTestSchema();
      const db = createStartDbFromSchema(schema);
      const postCardView = db.view("post", { id: true, title: true, likes: true });

      await db.a.post.create({
        id: "p1",
        authorId: "u1",
        page: 0,
        title: "Post 1",
        likes: 1,
        secret: "s1",
      });
      await db.a.post.create({
        id: "p2",
        authorId: "u1",
        page: 0,
        title: "Post 2",
        likes: 2,
        secret: "s2",
      });

      const observed: Array<string> = [];
      let setPostId!: (id: string) => void;

      const container = document.createElement("div");
      const dispose = render(() => {
        const [postId, _setPostId] = createSignal("p1");
        setPostId = _setPostId;
        const postState = createDbLiveQueryState(() => db.q.post.byId(postId()).as(postCardView));
        const postValue = createDbLiveQuery(() => db.q.post.byId(postId()).as(postCardView));

        const label = createMemo(() => {
          const st = postState();
          if (st.status === "loading") return "loading";
          if (st.status === "error") return "error";
          return `${st.value?.title ?? "missing"}:${postValue()?.likes ?? -1}`;
        });

        createEffect(
          () => label(),
          (val) => {
            observed.push(val);
          },
        );

        return el("span", label);
      }, container);
      flush();

      await waitFor(() => container.textContent === "Post 1:1");

      // Live update via db.a.post.patch
      await db.a.post.patch({ id: "p1", changes: { title: "Post 1 Edited", likes: 5 } });
      await waitFor(() => container.textContent === "Post 1 Edited:5");

      // Live update via db.collections.post.update
      db.collections.post.update("p1", (row) => ({ ...row, likes: 6 }));
      await waitFor(() => container.textContent === "Post 1 Edited:6");

      // Reactive accessor switching: p1 -> p2
      setPostId("p2");
      flush();
      await waitFor(() => container.textContent === "Post 2:2");

      // Mutate OLD post p1 — must be ignored!
      const countBeforeStale = observed.length;
      await db.a.post.patch({ id: "p1", changes: { title: "Stale P1", likes: 99 } });
      await new Promise((r) => setTimeout(r, 25));
      flush();
      expect(container.textContent).toBe("Post 2:2");
      expect(observed.length).toBe(countBeforeStale);

      // Mutate NEW post p2 — must update!
      await db.a.post.patch({ id: "p2", changes: { title: "Post 2 Updated", likes: 10 } });
      await waitFor(() => container.textContent === "Post 2 Updated:10");

      // Dispose and verify no updates occur after disposal
      const countAtDispose = observed.length;
      dispose();
      await db.a.post.patch({ id: "p2", changes: { title: "After Dispose", likes: 11 } });
      await new Promise((r) => setTimeout(r, 25));
      flush();
      expect(observed.length).toBe(countAtDispose);
    });

    it("surfaces errors in createDbLiveQueryState while createDbLiveQuery yields undefined", async () => {
      const failingSpec = queryFactory.one<string>({
        key: ["failing-live-state"],
        execute: async () => {
          throw new Error("query failed");
        },
      });

      const container = document.createElement("div");
      const dispose = render(() => {
        const state = createDbLiveQueryState(failingSpec);
        const value = createDbLiveQuery(failingSpec);
        return el("span", () => {
          const st = state();
          if (st.status === "error") {
            return `err:${(st.error as Error).message}:${String(value())}`;
          }
          return st.status;
        });
      }, container);
      flush();

      await waitFor(() => container.textContent === "err:query failed:undefined");
      dispose();
    });
  });

  describe("4. Solid 2.0 Async Queries (createDbAsyncQuery) with <Loading> and <Errored>", () => {
    it("suspends through <Loading>, resolves to data, and live-updates without re-showing fallback", async () => {
      const schema = createTestSchema();
      const db = createStartDbFromSchema(schema);
      const postCardView = db.view("post", { id: true, title: true });
      await db.a.post.create({
        id: "p1",
        authorId: "u1",
        page: 0,
        title: "Initial Async",
        likes: 0,
        secret: "hidden",
      });

      // First verify delayed async query actually displays <Loading fallback> while pending
      let resolveDelayed!: (value: string) => void;
      const delayedSpec = queryFactory.one<string>({
        key: ["delayed-async-query"],
        execute: () =>
          new Promise<string>((resolve) => {
            resolveDelayed = resolve;
          }),
      });

      const delayedContainer = document.createElement("div");
      const DelayedChild = () => {
        const data = createDbAsyncQuery(delayedSpec);
        return el("span", () => data());
      };
      const disposeDelayed = render(
        () =>
          createComponent(Loading, {
            fallback: el("span", "loading-delayed"),
            get children() {
              return createComponent(DelayedChild, {});
            },
          }),
        delayedContainer,
      );
      flush();
      expect(delayedContainer.textContent).toBe("loading-delayed");

      resolveDelayed("Loaded Delayed");
      await waitFor(() => delayedContainer.textContent === "Loaded Delayed");
      disposeDelayed();

      // Now verify live TanStack DB query resolves under <Loading> and updates live WITHOUT re-showing fallback
      let fallbackRenders = 0;
      const seenDomTexts: Array<string> = [];

      const LivePost = () => {
        const post = createDbAsyncQuery(() => db.q.post.byId("p1").as(postCardView));
        return el("span", () => {
          const text = post()?.title ?? "missing";
          seenDomTexts.push(text);
          return text;
        });
      };

      const container = document.createElement("div");
      const dispose = render(
        () =>
          createComponent(Loading, {
            get fallback() {
              fallbackRenders += 1;
              return el("span", "loading-live");
            },
            get children() {
              return createComponent(LivePost, {});
            },
          }),
        container,
      );
      flush();

      await waitFor(() => container.textContent === "Initial Async");
      const fallbacksAfterInitial = fallbackRenders;

      await db.a.post.patch({ id: "p1", changes: { title: "Live Mutated" } });
      await waitFor(() => container.textContent === "Live Mutated");
      // Fallback must NOT have been re-mounted on live mutation!
      expect(fallbackRenders).toBe(fallbacksAfterInitial);
      expect(seenDomTexts).toContain("Initial Async");
      expect(seenDomTexts).toContain("Live Mutated");
      dispose();
    });

    it("catches async query failures in <Errored> boundary", async () => {
      const failingSpec = queryFactory.one<string>({
        key: ["errored-async-query"],
        execute: async () => {
          throw new Error("boom");
        },
      });

      const FailingChild = () => {
        const value = createDbAsyncQuery(failingSpec);
        return el("span", () => value());
      };

      const container = document.createElement("div");
      const dispose = render(
        () =>
          createComponent(Errored, {
            fallback: (err) => el("span", () => `caught:${(err() as Error).message}`),
            get children() {
              return createComponent(Loading, {
                fallback: el("span", "loading"),
                get children() {
                  return createComponent(FailingChild, {});
                },
              });
            },
          }),
        container,
      );
      flush();

      await waitFor(() => container.textContent === "caught:boom");
      dispose();
    });

    it("switches reactive accessor params cleanly in createDbAsyncQuery and continues live updates", async () => {
      const schema = createTestSchema();
      const db = createStartDbFromSchema(schema);
      await db.a.post.create({
        id: "p1",
        authorId: "u1",
        page: 0,
        title: "First",
        likes: 0,
        secret: "s1",
      });
      await db.a.post.create({
        id: "p2",
        authorId: "u1",
        page: 0,
        title: "Second",
        likes: 0,
        secret: "s2",
      });

      let setPostId!: (id: string) => void;
      const Switcher = () => {
        const [postId, _setPostId] = createSignal("p1");
        setPostId = _setPostId;
        const post = createDbAsyncQuery(() => db.q.post.byId(postId()));
        return el("span", () => post()?.title ?? "missing");
      };

      const container = document.createElement("div");
      const dispose = render(
        () =>
          createComponent(Loading, {
            fallback: el("span", "loading-switch"),
            get children() {
              return createComponent(Switcher, {});
            },
          }),
        container,
      );
      flush();

      await waitFor(() => container.textContent === "First");

      setPostId("p2");
      flush();
      await waitFor(() => container.textContent === "Second");

      await db.a.post.patch({ id: "p2", changes: { title: "Second Live" } });
      await waitFor(() => container.textContent === "Second Live");

      dispose();
    });
  });

  describe("5. Infinite Queries (createDbLiveInfiniteQuery)", () => {
    it("loads initial page, paginates with loadMore(), live-updates page 1, and unsubscribes on dispose", async () => {
      const schema = createTestSchema();
      const db = createStartDbFromSchema(schema);
      await db.a.post.create({
        id: "p0",
        authorId: "u1",
        page: 0,
        title: "P0",
        likes: 0,
        secret: "s0",
      });
      await db.a.post.create({
        id: "p1",
        authorId: "u1",
        page: 1,
        title: "P1",
        likes: 0,
        secret: "s1",
      });

      const infSpec = createInfiniteQuery({
        pageSpec: (page: number) => db.q.post.byPage(page),
        initialPageParam: 0,
        getNextPageParam: (_last, all) => (all.length < 2 ? all.length : undefined),
      });

      let handle!: ReturnType<typeof createDbLiveInfiniteQuery<ReadonlyArray<Post>, number>>;
      const updates: Array<string> = [];

      const container = document.createElement("div");
      const dispose = render(() => {
        handle = createDbLiveInfiniteQuery(infSpec);
        const text = createMemo(
          () =>
            `${handle.status()}|${handle
              .pages()
              .flat()
              .map((p) => p.title)
              .join(
                ",",
              )}|${handle.pageParams().join(",")}|next=${handle.hasNextPage()}|loadingNext=${handle.isLoadingNext()}`,
        );
        createEffect(
          () => text(),
          (val) => {
            updates.push(val);
          },
        );
        return el("span", text);
      }, container);
      flush();

      await waitFor(() => container.textContent === "ready|P0|0|next=true|loadingNext=false");

      await handle.loadMore();
      flush();
      await waitFor(() => container.textContent === "ready|P0,P1|0,1|next=false|loadingNext=false");

      // Mutate page 1 and verify live reactivity
      await db.a.post.patch({ id: "p1", changes: { title: "P1-Live" } });
      await waitFor(
        () => container.textContent === "ready|P0,P1-Live|0,1|next=false|loadingNext=false",
      );

      // Dispose cleans up subscription
      const countAtDispose = updates.length;
      dispose();
      await db.a.post.patch({ id: "p1", changes: { title: "P1-AfterDispose" } });
      await new Promise((r) => setTimeout(r, 25));
      flush();
      expect(updates.length).toBe(countAtDispose);
      infSpec.dispose();
    });
  });

  describe("6. Paginated & Live Collections (createListView, createRefetchPaginated, createLiveCollection)", () => {
    it("projects paginated items through view (stripping hidden fields), loads next page, and refetches via createRefetchPaginated", async () => {
      const schema = createTestSchema();
      const db = createStartDbFromSchema(schema);
      const postCardView = db.view("post", { id: true, title: true });

      let version = 1;
      const collection = createCollection(
        paginatedCollectionOptions<Post>({
          id: "solid-paginated-posts",
          getKey: (item) => item.id,
          pageSize: 2,
          cursor: "id",
          fetchPage: async ({ after, isInitial }) => {
            if (isInitial || !after) {
              return {
                items: [
                  {
                    id: "p1",
                    authorId: "u1",
                    page: 0,
                    title: `First-v${version}`,
                    likes: 1,
                    secret: "top-secret-1",
                  },
                  {
                    id: "p2",
                    authorId: "u1",
                    page: 0,
                    title: `Second-v${version}`,
                    likes: 2,
                    secret: "top-secret-2",
                  },
                ],
                hasNextPage: true,
              };
            }
            return {
              items: [
                {
                  id: "p3",
                  authorId: "u1",
                  page: 1,
                  title: `Third-v${version}`,
                  likes: 3,
                  secret: "top-secret-3",
                },
              ],
              hasNextPage: false,
            };
          },
        }),
      );

      let listView!: ReturnType<typeof createListView<Post, typeof postCardView>>;
      let refetchFn!: () => Promise<unknown>;

      const container = document.createElement("div");
      const dispose = render(() => {
        listView = createListView({ collection, view: postCardView });
        refetchFn = createRefetchPaginated(collection);
        return el("span", () =>
          listView
            .items()
            .map((item) => item.title)
            .join(","),
        );
      }, container);
      flush();

      await waitFor(() => container.textContent === "First-v1,Second-v1");
      expect(listView.state().hasNextPage).toBe(true);
      // Verify hidden fields are stripped by the view projection
      for (const item of listView.items()) {
        expect("secret" in item).toBe(false);
        expect("likes" in item).toBe(false);
      }

      const loadNext = listView.loadNext();
      expect(loadNext).toBeTypeOf("function");
      await loadNext!();
      flush();
      await waitFor(() => container.textContent === "First-v1,Second-v1,Third-v1");
      expect(listView.state().hasNextPage).toBe(false);
      expect(listView.loadNext()).toBeUndefined();
      for (const item of listView.items()) {
        expect("secret" in item).toBe(false);
      }

      // Refetch via createRefetchPaginated
      version = 2;
      await refetchFn();
      flush();
      await waitFor(() => container.textContent?.includes("First-v2") ?? false);

      dispose();
    });

    it("reactively updates createLiveCollection (raw and view-projected) when live events arrive", async () => {
      const schema = createTestSchema();
      const db = createStartDbFromSchema(schema);
      const postCardView = db.view("post", { id: true, title: true });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi
        .fn()
        .mockResolvedValue(new Response("{}", { status: 200 })) as unknown as typeof fetch;

      try {
        MockEventSource.last = null;
        const live = createLiveClient({
          url: "/api/live",
          eventSourceCtor: MockEventSource as unknown as typeof EventSource,
        });
        const collection = createCollection(
          liveCollectionOptions<Post>({
            id: "solid-live-posts",
            entity: "post",
            live,
          }),
        );

        let rawItems!: ReturnType<typeof createLiveCollection<Post>>;
        let projectedItems!: ReturnType<typeof createLiveCollection<Post, typeof postCardView>>;

        const container = document.createElement("div");
        const dispose = render(() => {
          rawItems = createLiveCollection({ collection });
          projectedItems = createLiveCollection({ collection, view: postCardView });
          return el(
            "span",
            () =>
              `raw=${rawItems()
                .map((p) => `${p.title}:${p.secret}`)
                .join(",")}|view=${projectedItems()
                .map((p) => p.title)
                .join(",")}`,
          );
        }, container);
        flush();

        expect(container.textContent).toBe("raw=|view=");

        MockEventSource.last!.open();
        MockEventSource.last!.emit(
          "entity.create",
          JSON.stringify({
            type: "create",
            entity: "post",
            value: {
              id: "p1",
              authorId: "u1",
              page: 0,
              title: "Live1",
              likes: 1,
              secret: "sec1",
            },
          }),
        );
        await waitFor(() => container.textContent === "raw=Live1:sec1|view=Live1");
        expect("secret" in projectedItems()[0]!).toBe(false);
        expect(rawItems()[0]!.secret).toBe("sec1");

        MockEventSource.last!.emit(
          "entity.update",
          JSON.stringify({
            type: "update",
            entity: "post",
            id: "p1",
            value: {
              id: "p1",
              authorId: "u1",
              page: 0,
              title: "Live1-Updated",
              likes: 2,
              secret: "sec1",
            },
          }),
        );
        await waitFor(() => container.textContent === "raw=Live1-Updated:sec1|view=Live1-Updated");

        MockEventSource.last!.emit(
          "entity.delete",
          JSON.stringify({
            type: "delete",
            entity: "post",
            id: "p1",
          }),
        );
        await waitFor(() => container.textContent === "raw=|view=");

        dispose();
        live.close();
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe("7. Actions (createDbAction)", () => {
    it("tracks idle -> pending -> success/error, reset(), out-of-order concurrency, and disposal safety", async () => {
      const schema = createTestSchema();
      const resolvers: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = [];
      const db = createStartDbFromSchema(schema).extendActions(({ action }) => ({
        post: {
          rename: action<{ id: string; label: string }, string>({
            run: () =>
              new Promise<string>((resolve, reject) => {
                resolvers.push({ resolve, reject });
              }),
          }),
        },
      }));

      let runner!: ReturnType<typeof createDbAction<{ id: string; label: string }, string>>;
      const seenStatuses: Array<string> = [];

      const container = document.createElement("div");
      const dispose = render(() => {
        runner = createDbAction(db.a.post.rename);
        const text = createMemo(
          () =>
            `${runner.status()}:${runner.pending()}:${runner.result() ?? "none"}:${runner.error() ? (runner.error() as Error).message : "noerr"}`,
        );
        createEffect(
          () => text(),
          (val) => {
            seenStatuses.push(val);
          },
        );
        return el("span", text);
      }, container);
      flush();

      expect(container.textContent).toBe("idle:false:none:noerr");
      expect(runner.latest()).toBeUndefined();

      // Normal success transition
      const s1 = runner.run({ id: "p1", label: "A" });
      flush();
      expect(container.textContent).toBe("pending:true:none:noerr");
      expect(runner.latest()).toBe(s1);

      await waitFor(() => resolvers.length >= 1);
      resolvers[0]!.resolve("ok-A");
      expect(await s1).toBe("ok-A");
      flush();
      expect(container.textContent).toBe("success:false:ok-A:noerr");

      // Error transition
      const s2 = runner.run({ id: "p1", label: "B" });
      flush();
      expect(container.textContent).toBe("pending:true:ok-A:noerr");
      await waitFor(() => resolvers.length >= 2);
      resolvers[1]!.reject(new Error("denied"));
      await expect(s2).rejects.toThrow("Action failed.");
      flush();
      expect(container.textContent).toBe("error:false:ok-A:Action failed.");
      expect((runner.error() as Error & { cause?: Error }).cause?.message).toBe("denied");

      // Reset clears status, result, latest, error
      runner.reset();
      flush();
      expect(container.textContent).toBe("idle:false:none:noerr");
      expect(runner.latest()).toBeUndefined();

      // Out-of-order concurrency: run #3 (slow) then run #4 (fast)
      const s3 = runner.run({ id: "p1", label: "slow" });
      const s4 = runner.run({ id: "p1", label: "fast" });
      flush();
      expect(runner.pending()).toBe(true);
      expect(runner.latest()).toBe(s4);

      await waitFor(() => resolvers.length >= 4);
      // Newer run resolves first
      resolvers[3]!.resolve("new-value");
      expect(await s4).toBe("new-value");
      flush();
      expect(container.textContent).toBe("success:false:new-value:noerr");

      // Older run settles late — must NOT clobber newer result!
      resolvers[2]!.resolve("stale-old-value");
      expect(await s3).toBe("stale-old-value");
      flush();
      expect(container.textContent).toBe("success:false:new-value:noerr");

      // Disposal during in-flight run must not update after unmount
      const s5 = runner.run({ id: "p1", label: "inflight" });
      flush();
      await waitFor(() => resolvers.length >= 5);
      const countAtDispose = seenStatuses.length;
      dispose();
      resolvers[4]!.resolve("after-dispose");
      expect(await s5).toBe("after-dispose");
      flush();
      expect(seenStatuses.length).toBe(countAtDispose);
    });
  });

  describe("8. Components (createDbComponent, createDbActionGroup) & renderDbSolidComponent", () => {
    it("supports view-bound components with reactive props and .actions() chain with zero warnings", async () => {
      const schema = createTestSchema();
      let resolveLike!: (n: number) => void;
      const db = createStartDbFromSchema(schema).extendActions(({ action }) => ({
        post: {
          like: action<{ id: string }, number>({
            run: () =>
              new Promise<number>((resolve) => {
                resolveLike = resolve;
              }),
          }),
        },
      }));
      const PostCardView = db.view("post", { id: true, title: true });

      // Plain view-bound component with reactive getter prop (no top-level read warning!)
      const PostBadge = createDbComponent(PostCardView)((props) =>
        el("span", () => `${props.post.id}:${props.post.title}`),
      );

      let setPost!: (p: { readonly id: string; readonly title: string }) => void;
      const badgeContainer = document.createElement("div");
      const disposeBadge = render(() => {
        const [post, _setPost] = createSignal({ id: "p1", title: "Hello" });
        setPost = _setPost;
        return createComponent(PostBadge, {
          get post() {
            return post();
          },
        });
      }, badgeContainer);
      flush();
      expect(badgeContainer.textContent).toBe("p1:Hello");

      setPost({ id: "p1", title: "Updated" });
      flush();
      expect(badgeContainer.textContent).toBe("p1:Updated");
      disposeBadge();

      // View-bound component with .actions() + createDbActionGroup
      let triggerLike!: () => PromiseLike<number>;
      const PostWithActions = createDbComponent(PostCardView)
        .actions(({ a }) =>
          createDbActionGroup({
            like: a.post.like,
          }),
        )
        .render((props) => {
          triggerLike = () => props.actions.like({ id: props.post.id });
          return el(
            "span",
            () =>
              `${props.post.title}|pending=${props.pending.action("post.like")}|sub=${props.submissions.latest("post.like")?.status ?? "none"}`,
          );
        });

      const rendered = await renderDbSolidComponent(
        PostWithActions,
        { post: { id: "p1", title: "ActionPost" } },
        { db },
      );
      expect(rendered.html).toBe("<span>ActionPost|pending=false|sub=none</span>");

      const pendingPromise = triggerLike();
      flush();
      expect(rendered.html).toBe("<span>ActionPost|pending=true|sub=pending</span>");

      await waitFor(() => typeof resolveLike === "function");
      resolveLike(7);
      expect(await pendingPromise).toBe(7);
      flush();
      expect(rendered.html).toBe("<span>ActionPost|pending=false|sub=completed</span>");
      rendered.dispose();
    });

    it("renders bound-db and provider-based createDbComponent inside <Loading> via renderDbSolidComponent and live-updates", async () => {
      const schema = createTestSchema();
      const db = createStartDbFromSchema(schema);
      const postCardView = db.view("post", { id: true, title: true });
      await db.a.post.create({
        id: "p1",
        authorId: "u1",
        page: 0,
        title: "Owned Initial",
        likes: 0,
        secret: "s1",
      });

      const BoundCard = createDbComponent(db)
        .props<{ postId: string }>()
        .views(({ props, q }) => ({
          post: q.post.byId(props.postId).as(postCardView),
        }))
        .render((props) => el("span", () => `${props.postId}:${props.post?.title ?? "none"}`));

      const WrappedBound = (props: { postId: string }) =>
        createComponent(Loading, {
          fallback: el("span", "loading-card"),
          get children() {
            return createComponent(BoundCard, props);
          },
        });

      const boundRendered = await renderDbSolidComponent(WrappedBound, { postId: "p1" });
      await waitFor(() => boundRendered.html === "<span>p1:Owned Initial</span>");

      await db.a.post.patch({ id: "p1", changes: { title: "Owned Live" } });
      await waitFor(() => boundRendered.html === "<span>p1:Owned Live</span>");
      boundRendered.dispose();

      // Provider-based createDbComponent() using renderDbSolidComponent options.db
      const ProviderCard = createDbComponent<{ postId: string }>()
        .views(({ props, q }) => ({
          post: q.post.byId(props.postId).as(postCardView),
        }))
        .render((props) => el("span", () => props.post?.title ?? "none"));

      const WrappedProvider = (props: { postId: string }) =>
        createComponent(Loading, {
          fallback: el("span", "loading-provider"),
          get children() {
            return createComponent(ProviderCard, props);
          },
        });

      const providerRendered = await renderDbSolidComponent(
        WrappedProvider,
        { postId: "p1" },
        { db },
      );
      await waitFor(() => providerRendered.html === "<span>Owned Live</span>");
      providerRendered.dispose();
    });
  });

  describe("9. TanStack Start Solid Route Builder (createDbFileRouteFactory)", () => {
    it("compiles a real @tanstack/solid-router route with staged fragments, preloadOnly, defer, concurrent SSR isolation, client auto-hydration, action aliases, and deferred disposal", async () => {
      const schema = createTestSchema();
      let resolveLikeClient!: (n: number) => void;

      const makeDb = () =>
        createStartDbFromSchema(schema).extendActions(({ action }) => ({
          post: {
            like: action<{ id: string }, number>({
              run: () =>
                new Promise<number>((resolve) => {
                  resolveLikeClient = resolve;
                }),
            }),
          },
        }));

      const dbA = makeDb();
      const dbB = makeDb();
      const postCardView = dbA.view("post", { id: true, title: true, authorId: true });
      const userCardView = dbA.view("user", { id: true, name: true });

      await dbA.a.user.create({ id: "uA", name: "Alice", secret: "secA" });
      await dbA.a.post.create({
        id: "p1",
        authorId: "uA",
        page: 0,
        title: "Tenant A Post",
        likes: 1,
        secret: "postSecA",
      });
      await dbB.a.user.create({ id: "uB", name: "Bob", secret: "secB" });
      await dbB.a.post.create({
        id: "p1",
        authorId: "uB",
        page: 0,
        title: "Tenant B Post",
        likes: 2,
        secret: "postSecB",
      });

      const createDbFileRoute = createDbFileRouteFactory({
        db: dbA,
        getClient: (ctx) => (ctx as { db?: typeof dbA } | undefined)?.db ?? dbA,
        defaults: { hydrate: "route" },
      });

      let preloadRuns = 0;
      const postStage = createDbFileRoute.fragment(({ params, q }) => ({
        post: q.post.byId(params.postId!).as(postCardView),
        warmed: queryFactory
          .one({
            key: ["warmed", params.postId],
            execute: async () => {
              preloadRuns += 1;
              return "warm";
            },
          })
          .preloadOnly(),
      }));

      const authorStage = createDbFileRoute.fragment(({ data, q }) => ({
        author: q.user
          .byId((data as { post?: { authorId: string } }).post?.authorId ?? "")
          .as(userCardView),
        deferredPosts: q.post.all().as(postCardView).defer(),
      }));

      const composedFragment = composeDbRouteFragments(postStage, authorStage);

      let routeTriggerLike!: () => PromiseLike<number>;
      let routeDeferred!: DbDeferredValue<ReadonlyArray<{ id: string; title: string }>>;

      const routeBuilder = createDbFileRoute("/posts/$postId")
        .queries(composedFragment)
        .actions(({ a }) => ({
          like: a.post.like,
        }))
        .component((props) => {
          routeTriggerLike = () => props.actions.like({ id: props.post?.id ?? "p1" });
          createEffect(
            () => ({ deferred: props.deferredPosts }),
            ({ deferred }) => {
              routeDeferred = deferred as unknown as DbDeferredValue<
                ReadonlyArray<{ id: string; title: string }>
              >;
            },
          );
          return el(
            "span",
            () =>
              `${props.post?.title ?? "missing"}|${props.author?.name ?? "no-author"}|hasWarmed=${"warmed" in props}|likePending=${props.pending.action("like")}|likeSub=${props.submissions.latest("like")?.status ?? "none"}`,
          );
        });

      const built = routeBuilder.build() as {
        options: {
          loader: (opts: {
            params: Record<string, string>;
            context: unknown;
          }) => Promise<DbRouteLoaderPayload>;
          component: () => SolidElement;
        };
        useLoaderData: () => () => DbRouteLoaderPayload;
      };

      expect(typeof built.options.loader).toBe("function");
      expect(typeof built.options.component).toBe("function");

      // Concurrent SSR loader isolation across two tenants
      const [payloadA, payloadB] = await Promise.all([
        built.options.loader({ params: { postId: "p1" }, context: { db: dbA } }),
        built.options.loader({ params: { postId: "p1" }, context: { db: dbB } }),
      ]);

      expect(preloadRuns).toBe(2);
      expect(payloadA.data.post).toEqual({ id: "p1", title: "Tenant A Post", authorId: "uA" });
      expect(payloadA.data.author).toEqual({ id: "uA", name: "Alice" });
      expect("warmed" in payloadA.data).toBe(false);
      expect(payloadA.snapshot.collections.post).toHaveLength(1);
      expect(payloadA.snapshot.collections.post[0]).toMatchObject({ title: "Tenant A Post" });

      expect(payloadB.data.post).toEqual({ id: "p1", title: "Tenant B Post", authorId: "uB" });
      expect(payloadB.data.author).toEqual({ id: "uB", name: "Bob" });
      expect(payloadB.snapshot.collections.post[0]).toMatchObject({ title: "Tenant B Post" });

      // Wait for deferred live query on payloadA to settle
      const deferredA = payloadA.data.deferredPosts as DbDeferredValue<
        ReadonlyArray<{ id: string; title: string }>
      >;
      const deferredB = payloadB.data.deferredPosts as DbDeferredValue<
        ReadonlyArray<{ id: string; title: string }>
      >;
      expect(await deferredA).toEqual([{ id: "p1", title: "Tenant A Post", authorId: "uA" }]);
      expect(await deferredB).toEqual([{ id: "p1", title: "Tenant B Post", authorId: "uB" }]);
      deferredB.dispose();

      // Client mount with fresh empty clientDb + Solid Router Accessor from useLoaderData()
      const clientDb = makeDb();
      expect(await clientDb.q.post.byId("p1").execute()).toBeUndefined();

      const [loaderPayload, setLoaderPayload] = createSignal<DbRouteLoaderPayload>(payloadA);
      built.useLoaderData = () => loaderPayload;

      const container = document.createElement("div");
      const dispose = render(
        () =>
          createComponent(DbProvider, {
            db: clientDb,
            get children() {
              return createComponent(built.options.component, {});
            },
          }),
        container,
      );
      flush();

      // Auto-hydrated clientDb and unwrapped Solid Router Accessor
      expect(container.textContent).toBe(
        "Tenant A Post|Alice|hasWarmed=false|likePending=false|likeSub=none",
      );
      expect(await clientDb.q.post.byId("p1").execute()).toMatchObject({
        id: "p1",
        title: "Tenant A Post",
      });

      // Verify hydration is idempotent (modifying clientDb locally isn't overwritten when signal re-notifies same payload)
      await clientDb.a.post.patch({ id: "p1", changes: { title: "Local Client Edit" } });
      setLoaderPayload(payloadA);
      flush();
      expect(await clientDb.q.post.byId("p1").execute()).toMatchObject({
        title: "Local Client Edit",
      });

      // Route action alias reactivity: "like" maps to canonical "post.like"
      const likePromise = routeTriggerLike();
      flush();
      expect(container.textContent).toBe(
        "Tenant A Post|Alice|hasWarmed=false|likePending=true|likeSub=pending",
      );

      await waitFor(() => typeof resolveLikeClient === "function");
      resolveLikeClient(99);
      expect(await likePromise).toBe(99);
      flush();
      expect(container.textContent).toBe(
        "Tenant A Post|Alice|hasWarmed=false|likePending=false|likeSub=completed",
      );

      // Verify deferred live query receives updates before unmount, and is disposed on unmount
      await dbA.a.post.patch({ id: "p1", changes: { title: "Tenant A Live" } });
      await waitFor(() => routeDeferred.current?.[0]?.title === "Tenant A Live");

      dispose();

      // After unmount, deferred resource must be disposed and stop receiving updates from dbA
      await dbA.a.post.patch({ id: "p1", changes: { title: "Tenant A After Unmount" } });
      await new Promise((r) => setTimeout(r, 25));
      expect(routeDeferred.current?.[0]?.title).toBe("Tenant A Live");
    });
  });

  describe("10. Zero Solid 2.0 Dev Warnings Verification", () => {
    it("confirms Solid 2.0 dev diagnostics channel is active and emits zero warnings across all primitives", async () => {
      expect(OBSERVE).toBeDefined();
      expect(typeof OBSERVE?.diagnostics.subscribe).toBe("function");

      const schema = createTestSchema();
      const db = createStartDbFromSchema(schema);
      const postCardView = db.view("post", { id: true, title: true });
      await db.a.post.create({
        id: "p1",
        authorId: "u1",
        page: 0,
        title: "Clean Solid 2.0",
        likes: 0,
        secret: "hidden",
      });

      const App = () => {
        const pending = useDbPending();
        const submissions = useDbSubmissions();
        const status = useDbStatus();
        const live = createDbLiveQuery(() => db.q.post.byId("p1").as(postCardView));
        const liveState = createDbLiveQueryState(() => db.q.post.byId("p1").as(postCardView));
        const asyncPost = createDbAsyncQuery(() => db.q.post.byId("p1").as(postCardView));
        const runner = createDbAction(db.a.post.patch);

        return el(
          "div",
          () =>
            `${live()?.title ?? ""}|${liveState().status}|${asyncPost()?.title ?? ""}|${pending.any()}|${submissions.all("post.patch").length}|${status.isLoading}|${runner.status()}`,
        );
      };

      const container = document.createElement("div");
      const dispose = render(
        () =>
          createComponent(DbProvider, {
            db,
            get children() {
              return createComponent(Loading, {
                fallback: el("span", "loading"),
                get children() {
                  return createComponent(App, {});
                },
              });
            },
          }),
        container,
      );
      flush();

      await waitFor(
        () =>
          container.textContent?.startsWith(
            "Clean Solid 2.0|ready|Clean Solid 2.0|false|0|false|idle",
          ) ?? false,
      );
      await db.a.post.patch({ id: "p1", changes: { title: "Still Clean" } });
      await waitFor(
        () =>
          container.textContent?.startsWith("Still Clean|ready|Still Clean|false|1|false|idle") ??
          false,
      );
      dispose();
    });
  });
});
