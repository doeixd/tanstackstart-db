import { describe, it, expect } from "vite-plus/test";
import { act, createElement, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import {
  createInfiniteQuery,
  createStartDbFromSchema,
  freezeView,
  pickView,
  queryCollection,
  queryFactory,
  satisfiesView,
} from "../src/index.ts";
import {
  createDbFileRouteFactory,
  DbProvider,
  useDbAction,
  useDbLiveInfiniteSuspenseQuery,
  useDbLiveSuspenseQuery,
} from "../src/react.ts";
import { defineDbSchema, entity, passthrough } from "../src/schema.ts";
import { createMemoryStartDb, waitFor } from "../src/testing.ts";

describe("Phase 0 P0 runtime & type-safety fixes", () => {
  describe("stripVirtualProps preserves rich values and domain $-fields", () => {
    it("preserves Date, Map, Set, RegExp, and $-prefixed user fields through native queries", async () => {
      type Doc = {
        id: string;
        createdAt: Date;
        tags: Set<string>;
        meta: Map<string, number>;
        pattern: RegExp;
        $price: number;
        items: ReadonlyArray<string | undefined>;
      };
      const schema = defineDbSchema({
        entities: {
          doc: entity(passthrough<Doc>(), { key: "id" }),
        },
      });
      const db = createStartDbFromSchema(schema);
      const createdAt = new Date("2026-06-01T12:00:00Z");
      const tags = new Set(["solid", "react"]);
      const meta = new Map([["score", 10]]);
      const pattern = /hello/i;

      await db.a.doc.create({
        id: "d1",
        createdAt,
        tags,
        meta,
        pattern,
        $price: 1999,
        items: ["a", undefined, "b"],
      });

      const found = await db.q.doc.byId("d1").execute();
      expect(found).toBeDefined();
      expect(found!.createdAt).toBeInstanceOf(Date);
      expect(found!.createdAt.getTime()).toBe(createdAt.getTime());
      expect(found!.tags).toBeInstanceOf(Set);
      expect([...found!.tags]).toEqual(["solid", "react"]);
      expect(found!.meta).toBeInstanceOf(Map);
      expect(found!.meta.get("score")).toBe(10);
      expect(found!.pattern).toBeInstanceOf(RegExp);
      expect(found!.pattern.source).toBe("hello");
      expect(found!.$price).toBe(1999);
      expect(found!.items).toEqual(["a", undefined, "b"]);
    });
  });

  describe("passthrough<Value>() and DbQuerySpec.as(view) type & runtime contracts", () => {
    it("enforces passthrough CRUD input types and view entity compatibility at compile time", async () => {
      const schema = defineDbSchema({
        entities: {
          user: entity(passthrough<{ id: string; name: string }>(), { key: "id" }),
          post: entity(
            passthrough<{ id: string; authorId?: string; title: string; secret: string }>(),
            {
              key: "id",
              relationships: (api) => ({
                author: api.one("user", { local: "authorId", foreign: "id" }),
              }),
            },
          ),
        },
      });

      const db = createStartDbFromSchema(schema);
      const userView = db.view("user", { id: true, name: true });
      const postView = db.view("post", { id: true, title: true, author: userView });

      await db.a.user.create({ id: "u1", name: "Ada" });
      await db.a.post.create({ id: "p1", authorId: "u1", title: "Hi", secret: "shh" });

      // Verify compile-time checks (will fail `vp check` if passthrough or .as() regresses):
      if (false as boolean) {
        // @ts-expect-error passthrough<Value>() must reject wrong CRUD input shape
        db.a.user.create({ id: 123, wrongField: true });
        // @ts-expect-error .as(view) must reject a view for a different entity
        db.q.post.byId("p1").as(userView);
      }

      // Verify array cardinality is preserved in types AND runtime on native DB:
      const posts = await db.q.post.all().as(postView).execute();
      const titles: string[] = posts.map((p) => p.title);
      expect(titles).toEqual(["Hi"]);

      // Verify .as(view) works on MemoryCollection for lists AND nested relationships:
      const memDb = createMemoryStartDb(schema);
      await memDb.a.user.create({ id: "u1", name: "Grace" });
      await memDb.a.post.create({ id: "p1", authorId: "u1", title: "Mem", secret: "shh" });
      await memDb.a.post.create({ id: "p2", title: "Orphan", secret: "shh" });

      const memList = await memDb.q.post.all().as(postView).execute();
      expect(memList).toEqual([
        { id: "p1", title: "Mem", author: { id: "u1", name: "Grace" } },
        { id: "p2", title: "Orphan", author: undefined },
      ]);
    });
  });

  describe("view helpers: pickView, freezeView, satisfiesView", () => {
    it("pickView passes nullish values through, freezeView does not freeze source, satisfiesView checks own props & nested views", () => {
      const schema = defineDbSchema({
        entities: {
          user: entity(passthrough<{ id: string; name: string }>(), { key: "id" }),
          post: entity(
            passthrough<{
              id: string;
              authorId: string;
              title: string;
              meta: { tag: string };
            }>(),
            {
              key: "id",
              relationships: (api) => ({
                author: api.one("user", { local: "authorId", foreign: "id" }),
              }),
            },
          ),
        },
      });
      const db = createStartDbFromSchema(schema);
      const userCard = db.view("user", { id: true, name: true });
      const postCard = db.view("post", { id: true, title: true, meta: true, author: userCard });

      expect(pickView(userCard, null as never)).toBeNull();
      expect(pickView(userCard, undefined as never)).toBeUndefined();

      const source = {
        id: "p1",
        authorId: "u1",
        title: "Hello",
        meta: { tag: "v1" },
        author: { id: "u1", name: "Ada" },
      };
      const frozen = freezeView(postCard, source);
      expect(Object.isFrozen(frozen)).toBe(true);
      expect(Object.isFrozen(frozen.meta)).toBe(true);
      // Original source nested objects MUST remain mutable (not frozen in place!)
      expect(Object.isFrozen(source)).toBe(false);
      expect(Object.isFrozen(source.meta)).toBe(false);
      source.meta.tag = "v2";
      expect(frozen.meta.tag).toBe("v1");

      // satisfiesView must reject prototype properties and invalid nested views
      expect(satisfiesView(userCard, { id: "u1", name: "Ada" })).toBe(true);
      expect(
        satisfiesView(postCard, { id: "p1", title: "T", meta: { tag: "a" }, author: { id: "u1" } }),
      ).toBe(false);
      expect(
        satisfiesView(postCard, {
          id: "p1",
          title: "T",
          meta: { tag: "a" },
          author: { id: "u1", name: "Ada" },
        }),
      ).toBe(true);
    });
  });

  describe("db.extendActions chaining, queryCollection stub, and native join local-FK preservation", () => {
    it("chains multiple db.extendActions(...) calls without dropping earlier actions", async () => {
      const schema = defineDbSchema({
        entities: {
          counter: entity(passthrough<{ id: string; count: number }>(), { key: "id" }),
        },
      });
      const db = createStartDbFromSchema(schema)
        .extendActions(({ action, c }) => ({
          counter: {
            inc: action<{ id: string }, number>({
              run: ({ input }) =>
                c.counter.update(input.id, (row) => ({ ...row, count: row.count + 1 })).value.count,
            }),
          },
        }))
        .extendActions(({ action, c }) => ({
          counter: {
            dec: action<{ id: string }, number>({
              run: ({ input }) =>
                c.counter.update(input.id, (row) => ({ ...row, count: row.count - 1 })).value.count,
            }),
          },
        }));

      await db.a.counter.create({ id: "c1", count: 10 });
      expect(await db.a.counter.inc({ id: "c1" })).toBe(11);
      expect(await db.a.counter.dec({ id: "c1" })).toBe(10);
    });

    it("throws loudly if bare queryCollection receives queryKey/queryFn without an adapter", () => {
      expect(() =>
        queryCollection("post", {
          queryKey: ["posts"],
          queryFn: async () => [],
        }),
      ).toThrow(/@doeixd\/tanstackstart-db\/query-collection/);
    });

    it("preserves local FK columns when folding a `one` join alongside an un-folded `many` relationship", async () => {
      const schema = defineDbSchema({
        entities: {
          user: entity(passthrough<{ id: string; name: string }>(), { key: "id" }),
          post: entity(passthrough<{ id: string; authorId?: string; title: string }>(), {
            key: "id",
            relationships: (api) => ({
              author: api.one("user", { local: "authorId", foreign: "id" }),
              comments: api.many("comment", { local: "id", foreign: "postId" }),
            }),
          }),
          comment: entity(passthrough<{ id: string; postId?: string; body: string }>(), {
            key: "id",
          }),
        },
      });
      const db = createStartDbFromSchema(schema);
      await db.a.user.create({ id: "u1", name: "Ada" });
      await db.a.post.create({ id: "p1", authorId: "u1", title: "Folded" });
      await db.a.comment.create({ id: "c1", postId: "p1", body: "Great post" });
      // Unrelated comment with undefined postId must NOT match a post with undefined key
      await db.a.comment.create({ id: "c_orphan", body: "Orphan" });

      const userCard = db.view("user", { name: true });
      const commentCard = db.view("comment", { body: true });
      // Deliberately omit `id: true` on `post`: `comments` still needs `post.id`!
      const postSummary = db.view("post", {
        title: true,
        author: userCard,
        comments: commentCard,
      });

      const result = await db.q.post.byId("p1").as(postSummary).execute();
      expect(result).toEqual({
        title: "Folded",
        author: { name: "Ada" },
        comments: [{ body: "Great post" }],
      });
    });
  });

  describe("createInfiniteQuery fixes", () => {
    it("firstPage() works on MemoryCollection, live updates survive concurrent loadMore, and dispose rejects pending loadMore", async () => {
      const schema = defineDbSchema({
        entities: {
          post: entity(passthrough<{ id: string; page: number; title: string }>(), {
            key: "id",
            indexes: ["page"],
          }),
        },
      });
      // Non-native MemoryCollection test for firstPage()
      const memDb = createMemoryStartDb(schema);
      await memDb.a.post.create({ id: "p1", page: 0, title: "MemPage0" });
      const memInf = createInfiniteQuery({
        pageSpec: (page: number) => memDb.q.post.byPage(page),
        initialPageParam: 0,
        getNextPageParam: () => undefined,
      });
      expect(await memInf.firstPage()).toEqual([{ id: "p1", page: 0, title: "MemPage0" }]);
      memInf.dispose();

      // Native live updates on page 0 & page 1
      const db = createStartDbFromSchema(schema);
      await db.a.post.create({ id: "p0", page: 0, title: "Page0-v1" });
      await db.a.post.create({ id: "p1", page: 1, title: "Page1-v1" });

      const inf = createInfiniteQuery({
        pageSpec: (page: number) => db.q.post.byPage(page),
        initialPageParam: 0,
        getNextPageParam: (_last, all) => (all.length < 2 ? all.length : undefined),
      });
      const unsub = inf.subscribe(() => {});
      await waitFor(() => inf.current.status === "ready");
      await inf.loadMore();
      expect(inf.current.status).toBe("ready");
      if (inf.current.status === "ready") {
        expect(inf.current.pages).toHaveLength(2);
      }

      // Mutate page 1 and verify page 1 live-updates!
      await db.a.post.patch({ id: "p1", changes: { title: "Page1-v2" } });
      await waitFor(
        () => inf.current.status === "ready" && inf.current.pages[1]?.[0]?.title === "Page1-v2",
      );
      unsub();
      inf.dispose();

      // dispose() during in-flight loadMore() rejects instead of hanging forever
      let resolveSecond!: (v: readonly string[]) => void;
      const hangInf = createInfiniteQuery<readonly string[], number>({
        pageSpec: (page) =>
          queryFactory.many({
            key: ["hang", page],
            execute: () =>
              page === 0
                ? Promise.resolve(["a"])
                : new Promise<readonly string[]>((resolve) => {
                    resolveSecond = resolve;
                  }),
          }),
        initialPageParam: 0,
        getNextPageParam: (_last, all) => (all.length < 2 ? 1 : undefined),
      });
      hangInf.subscribe(() => {});
      await waitFor(() => hangInf.current.status === "ready");
      const pendingLoad = hangInf.loadMore();
      hangInf.dispose();
      await expect(pendingLoad).rejects.toThrow(/disposed/);
      resolveSecond?.(["b"]);
    });
  });

  describe("React StrictMode, real Suspense, SSR isolation, and route auto-hydration", () => {
    it("useDbAction settles pending state properly inside React <StrictMode>", async () => {
      const schema = defineDbSchema({
        entities: {
          post: entity(passthrough<{ id: string; title: string }>(), { key: "id" }),
        },
      });
      const db = createStartDbFromSchema(schema);
      let trigger!: () => void;
      const container = document.createElement("div");
      const root = createRoot(container);

      function Comp() {
        const runner = useDbAction(db.a.post.create);
        trigger = () => {
          void runner.run({ id: "p1", title: "Strict" });
        };
        return createElement("span", null, runner.pending ? "pending" : "idle");
      }

      await act(async () => {
        root.render(createElement(StrictMode, null, createElement(Comp)));
      });
      expect(container.textContent).toBe("idle");

      await act(async () => {
        trigger();
      });
      await waitFor(() => container.textContent === "idle");
      expect(await db.q.post.byId("p1").execute()).toEqual({ id: "p1", title: "Strict" });

      await act(async () => {
        root.unmount();
      });
    });

    it("useDbLiveSuspenseQuery survives React <StrictMode> and keeps receiving live updates", async () => {
      const schema = defineDbSchema({
        entities: {
          post: entity(passthrough<{ id: string; title: string }>(), { key: "id" }),
        },
      });
      const db = createStartDbFromSchema(schema);
      await db.a.post.create({ id: "p1", title: "Before" });

      const container = document.createElement("div");
      const root = createRoot(container);

      function PostTitle() {
        const post = useDbLiveSuspenseQuery(db.q.post.byId("p1"));
        return createElement("span", null, post?.title ?? "missing");
      }

      await act(async () => {
        root.render(
          createElement(
            StrictMode,
            null,
            createElement(
              Suspense,
              { fallback: createElement("span", null, "loading") },
              createElement(PostTitle),
            ),
          ),
        );
      });
      await waitFor(() => container.textContent === "Before");

      // Mutate AFTER StrictMode mount/unmount/remount: live subscription must still be alive!
      await act(async () => {
        await db.a.post.patch({ id: "p1", changes: { title: "After" } });
      });
      await waitFor(() => container.textContent === "After");

      await act(async () => {
        root.unmount();
      });
    });

    it("useDbLiveInfiniteSuspenseQuery actually suspends and renders <Suspense fallback> while loading", async () => {
      let resolveFirst!: (v: readonly string[]) => void;
      const spec = createInfiniteQuery<readonly string[], number>({
        pageSpec: (page) =>
          queryFactory.many({
            key: ["suspense-real", page],
            execute: () =>
              new Promise<readonly string[]>((resolve) => {
                resolveFirst = resolve;
              }),
          }),
        initialPageParam: 0,
        getNextPageParam: () => undefined,
      });

      const container = document.createElement("div");
      const root = createRoot(container);

      function List() {
        const { pages } = useDbLiveInfiniteSuspenseQuery(spec);
        return createElement("span", null, pages.flat().join(","));
      }

      await act(async () => {
        root.render(
          createElement(
            Suspense,
            { fallback: createElement("span", null, "loading-infinite") },
            createElement(List),
          ),
        );
      });
      // Must have ACTUALLY suspended and rendered the fallback!
      expect(container.textContent).toBe("loading-infinite");

      await act(async () => {
        resolveFirst(["a", "b"]);
      });
      await waitFor(() => container.textContent === "a,b");

      await act(async () => {
        root.unmount();
      });
      spec.dispose();
    });

    it("isolates concurrent SSR route loads and auto-hydrates route snapshots on mount", async () => {
      const schema = defineDbSchema({
        entities: {
          post: entity(passthrough<{ id: string; title: string }>(), { key: "id" }),
        },
      });
      const dbA = createStartDbFromSchema(schema);
      const dbB = createStartDbFromSchema(schema);
      await dbA.a.post.create({ id: "p1", title: "Tenant A" });
      await dbB.a.post.create({ id: "p1", title: "Tenant B" });

      const createDbFileRoute = createDbFileRouteFactory({
        db: dbA,
        getClient: (ctx) => (ctx as { db?: typeof dbA } | undefined)?.db ?? dbA,
        defaults: { hydrate: "route" },
      });

      const routeBuilder = createDbFileRoute("/posts/$postId")
        .queries(({ params, q }) => ({
          post: q.post.byId(params.postId),
        }))
        .component(({ post }) => createElement("span", null, (post as { title: string }).title));

      const built = routeBuilder.build() as {
        options: {
          loader: (opts: { params: Record<string, string>; context: unknown }) => Promise<{
            data: Record<string, unknown>;
            snapshot: { collections: Record<string, unknown[]> };
          }>;
          component: () => ReturnType<typeof createElement>;
        };
        useLoaderData: () => unknown;
      };

      // Run two concurrent SSR loads for different tenants
      const [payloadA, payloadB] = await Promise.all([
        built.options.loader({ params: { postId: "p1" }, context: { db: dbA } }),
        built.options.loader({ params: { postId: "p1" }, context: { db: dbB } }),
      ]);

      expect(payloadA.data.post).toEqual({ id: "p1", title: "Tenant A" });
      expect(payloadB.data.post).toEqual({ id: "p1", title: "Tenant B" });
      expect(payloadA.snapshot.collections.post).toEqual([{ id: "p1", title: "Tenant A" }]);
      expect(payloadB.snapshot.collections.post).toEqual([{ id: "p1", title: "Tenant B" }]);

      // Client mount with fresh empty clientDb must auto-hydrate from payloadA.snapshot!
      const clientDb = createStartDbFromSchema(schema);
      expect(await clientDb.q.post.byId("p1").execute()).toBeUndefined();
      built.useLoaderData = () => payloadA;

      const container = document.createElement("div");
      const root = createRoot(container);
      await act(async () => {
        root.render(
          createElement(DbProvider, { db: clientDb }, createElement(built.options.component)),
        );
      });
      expect(container.textContent).toBe("Tenant A");
      expect(await clientDb.q.post.byId("p1").execute()).toEqual({ id: "p1", title: "Tenant A" });

      await act(async () => {
        root.unmount();
      });
    });
  });
});
