import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import { createAction, createActionTracker, type ActionHookErrorInfo } from "../src/action.ts";
import { createOptimisticCache, type OptimisticCache } from "../src/cache.ts";
import { MemoryCollection, TanStackCollection } from "../src/collection.ts";
import { createStartDb, createStartDbFromSchema } from "../src/db.ts";
import { DbActionError, DbPreloadError } from "../src/errors.ts";
import { preloadDb } from "../src/hydrate.ts";
import { createInfiniteQuery } from "../src/infinite.ts";
import { DbQuerySpec } from "../src/query.ts";
import {
  defineDbSchema,
  entity,
  passthrough,
  type EntityKey,
  type InferEntityOutput,
  type Prettify,
} from "../src/schema.ts";
import { createDbActionSubmission } from "../src/transaction.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Phase 4.1: Core Lifecycle, Cache, Tracker, DX, AbortSignal & Symbol.dispose", () => {
  describe("1. ActionTracker bounded history, lifecycle ordering & onHookError", () => {
    it("caps per-action submission history to maxSubmissionsPerAction (dropping oldest)", async () => {
      const schema = defineDbSchema({
        entities: {
          item: entity(passthrough<{ id: string; value: number }>(), { key: "id" }),
        },
      });
      const db = createStartDbFromSchema(schema, { maxSubmissionsPerAction: 3 });
      const record = db.action("item.record", {
        run: ({ input }: { readonly input: { readonly n: number } }) => input.n,
      });

      for (let i = 1; i <= 5; i += 1) {
        await record({ n: i });
      }

      const history = db.submissions.all("item.record");
      expect(history).toHaveLength(3);
      expect(history.map((s) => (s.input as { n: number }).n)).toEqual([3, 4, 5]);
      expect((db.submissions.latest("item.record")?.input as { n: number } | undefined)?.n).toBe(5);
    });

    it("defaults ActionTracker history cap to 50 and tracks concurrent pending actions even past cap", async () => {
      const defaultTracker = createActionTracker();
      expect(defaultTracker.maxSubmissionsPerAction).toBe(50);

      const schema = defineDbSchema({
        entities: {
          item: entity(passthrough<{ id: string }>(), { key: "id" }),
        },
      });
      const db = createStartDbFromSchema(schema, { maxSubmissionsPerAction: 2 });
      const resolvers: Array<() => void> = [];
      const slow = db.action("item.slow", {
        run: ({ input }: { readonly input: { readonly tag: string } }) =>
          new Promise<string>((resolve) => {
            resolvers.push(() => resolve(input.tag));
          }),
      });

      const s1 = slow({ tag: "first" });
      const s2 = slow({ tag: "second" });
      const s3 = slow({ tag: "third" });

      // History retains only latest 2, but pending.action still knows "first" is in-flight.
      expect(db.submissions.all("item.slow")).toHaveLength(2);
      expect(db.pending.action("item.slow", { tag: "first" })).toBe(true);
      expect(db.pending.action("item.slow", { tag: "third" })).toBe(true);

      await delay(5);
      for (const resolve of resolvers) resolve();
      await Promise.all([s1, s2, s3]);
      expect(db.pending.any()).toBe(false);
    });

    it("awaits async onSuccess strictly before onSettled and routes hook errors to onHookError without corrupting result", async () => {
      const schema = defineDbSchema({
        entities: {
          post: entity(passthrough<{ id: string; title: string }>(), { key: "id" }),
        },
      });
      const dbHookErrors: Array<{ error: unknown; info: ActionHookErrorInfo }> = [];
      const db = createStartDb({
        schema,
        onHookError: (error, info) => {
          dbHookErrors.push({ error, info });
        },
      });

      const events: string[] = [];
      const succeed = db.action("post.succeed", {
        run: async ({ input }: { readonly input: { readonly id: string } }) => {
          events.push("run");
          return { ok: input.id };
        },
        onSuccess: async (result) => {
          events.push(`onSuccess:start:${result.ok}`);
          await delay(20);
          events.push("onSuccess:end");
          throw new Error("onSuccess boom");
        },
        onSettled: async () => {
          events.push("onSettled:start");
          await delay(5);
          events.push("onSettled:end");
          throw new Error("onSettled boom");
        },
      });

      const result = await succeed({ id: "p1" });
      expect(result).toEqual({ ok: "p1" });
      expect(events).toEqual([
        "run",
        "onSuccess:start:p1",
        "onSuccess:end",
        "onSettled:start",
        "onSettled:end",
      ]);
      expect(dbHookErrors).toHaveLength(2);
      expect(dbHookErrors[0]?.info).toEqual({ hook: "onSuccess", actionName: "post.succeed" });
      expect((dbHookErrors[0]?.error as Error | undefined)?.message).toBe("onSuccess boom");
      expect(dbHookErrors[1]?.info).toEqual({ hook: "onSettled", actionName: "post.succeed" });
      expect((dbHookErrors[1]?.error as Error | undefined)?.message).toBe("onSettled boom");
    });

    it("awaits async onError strictly before onSettled and preserves original rejection when hooks throw", async () => {
      const schema = defineDbSchema({
        entities: {
          post: entity(passthrough<{ id: string }>(), { key: "id" }),
        },
      });
      const db = createStartDbFromSchema(schema);
      const hookErrors: Array<{ error: unknown; info: ActionHookErrorInfo }> = [];
      const events: string[] = [];

      const failAction = db.action("post.fail", {
        run: async () => {
          events.push("run");
          throw new Error("primary failure");
        },
        onError: async () => {
          events.push("onError:start");
          await delay(20);
          events.push("onError:end");
          throw new Error("onError hook boom");
        },
        onSettled: async () => {
          events.push("onSettled");
          throw new Error("onSettled hook boom");
        },
        onHookError: (error, info) => {
          hookErrors.push({ error, info });
        },
      });

      let caught: unknown;
      try {
        await failAction(undefined);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DbActionError);
      expect(((caught as DbActionError).cause as Error).message).toBe("primary failure");
      expect(events).toEqual(["run", "onError:start", "onError:end", "onSettled"]);
      expect(hookErrors).toHaveLength(2);
      expect(hookErrors[0]?.info).toEqual({ hook: "onError", actionName: "post.fail" });
      expect(hookErrors[1]?.info).toEqual({ hook: "onSettled", actionName: "post.fail" });
    });

    it("scopes acceptNativeMutations only to collections touched by transaction.mutations", async () => {
      const schema = defineDbSchema({
        entities: {
          post: entity(passthrough<{ id: string; title: string; likes: number }>(), { key: "id" }),
          user: entity(passthrough<{ id: string; name: string }>(), { key: "id" }),
        },
      });
      const db = createStartDbFromSchema(schema);
      await db.a.post.create({ id: "p1", title: "Hello", likes: 0 });
      await db.a.user.create({ id: "u1", name: "Alice" });

      const postAcceptSpy = vi.spyOn(
        db.collections.post.engine!.utils as { acceptMutations: (tx: unknown) => void },
        "acceptMutations",
      );
      const userAcceptSpy = vi.spyOn(
        db.collections.user.engine!.utils as { acceptMutations: (tx: unknown) => void },
        "acceptMutations",
      );

      const likePost = db.action("post.like", {
        optimistic: ({
          input,
          cache,
        }: {
          readonly input: { readonly id: string };
          readonly cache: OptimisticCache;
        }) => {
          cache.post(input.id).increment("likes", 1);
        },
        run: async ({ input }) => {
          return input.id;
        },
      });

      await likePost({ id: "p1" });

      expect(postAcceptSpy).toHaveBeenCalledTimes(1);
      expect(userAcceptSpy).not.toHaveBeenCalled();
      expect(db.collections.post.get("p1")?.likes).toBe(1);
    });

    it("rolls back optimistic cache at most once when an action fails", async () => {
      const memPosts = new MemoryCollection<{ id: string; title: string }>("id", [
        { id: "p1", title: "Original" },
      ]);
      const updateSpy = vi.spyOn(memPosts, "update");
      const tracker = createActionTracker();

      const failPatch = createAction(
        {
          optimisticLocal: ({ cache }) => {
            cache.post("p1").patch({ title: "Optimistic" });
          },
          run: async () => {
            throw new Error("server rejected");
          },
        },
        {
          collections: { post: memPosts },
          tracker,
          name: "post.failPatch",
        },
      );

      await expect(failPatch(undefined)).rejects.toThrow(DbActionError);
      // 1 update for optimistic patch + 1 update for single rollback (NOT 2 rollbacks).
      expect(updateSpy).toHaveBeenCalledTimes(2);
      expect(memPosts.get("p1")?.title).toBe("Original");
    });

    it("emits zero unhandled rejections when awaiting only submission, only .result, only .persisted, or neither", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        // Case 1: await only submission
        const sub1 = createDbActionSubmission({
          input: 1,
          run: async () => {
            throw new Error("fail-1");
          },
        });
        await expect(sub1).rejects.toThrow("fail-1");

        // Case 2: await only submission.result
        const sub2 = createDbActionSubmission({
          input: 2,
          run: async () => {
            throw new Error("fail-2");
          },
        });
        await expect(sub2.result).rejects.toThrow("fail-2");

        // Case 3: await only submission.persisted
        const sub3 = createDbActionSubmission({
          input: 3,
          run: async () => {
            throw new Error("fail-3");
          },
        });
        await expect(sub3.persisted).rejects.toThrow("fail-3");

        // Case 4: fire-and-forget (await neither)
        createDbActionSubmission({
          input: 4,
          run: async () => {
            throw new Error("fail-4");
          },
        });

        await delay(25);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  describe("2. OptimisticCache hardening", () => {
    it("guards prototype keys in applyPatch", () => {
      const posts = new MemoryCollection<Record<string, unknown>>("id", [
        { id: "p1", title: "Safe" },
      ]);
      const cache = createOptimisticCache({ post: posts });
      const maliciousPatch = JSON.parse(
        '{"title":"Updated","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"evil":1}}',
      ) as Record<string, unknown>;

      const updated = cache.post("p1").patch(maliciousPatch);
      expect(updated.title).toBe("Updated");
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(updated, "__proto__")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(updated, "constructor")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(updated, "prototype")).toBe(false);
    });

    it("unwinds ALL remaining rollbacks in LIFO order even when one throws, and clears stack", () => {
      const order: string[] = [];
      const col = new MemoryCollection<{ id: string; title: string }>("id", [
        { id: "p1", title: "v0" },
        { id: "p2", title: "v0" },
        { id: "p3", title: "v0" },
      ]);

      const origUpdate = col.update.bind(col);
      let failP2 = false;
      vi.spyOn(col, "update").mockImplementation((id, updater) => {
        if (failP2) {
          order.push(String(id));
          if (id === "p2") {
            throw new Error("p2 rollback failed");
          }
        }
        return origUpdate(id, updater);
      });

      const cache = createOptimisticCache({ post: col });
      cache.post("p1").patch({ title: "v1" });
      cache.post("p2").patch({ title: "v1" });
      cache.post("p3").patch({ title: "v1" });

      failP2 = true;
      expect(() => cache.rollback()).toThrow("p2 rollback failed");
      // LIFO order: p3 -> p2 (throws) -> p1 (still executed!)
      expect(order).toEqual(["p3", "p2", "p1"]);
      expect(col.get("p3")?.title).toBe("v0");
      expect(col.get("p1")?.title).toBe("v0");
      // Stack was cleared so calling rollback again does not re-run anything.
      expect(() => cache.rollback()).not.toThrow();
    });

    it("throws AggregateError when multiple rollbacks fail", () => {
      const col = new MemoryCollection<{ id: string; title: string }>("id", [
        { id: "p1", title: "v0" },
        { id: "p2", title: "v0" },
      ]);
      const origUpdate = col.update.bind(col);
      let failAll = false;
      vi.spyOn(col, "update").mockImplementation((id, updater) => {
        if (failAll) throw new Error(`rollback-${String(id)}`);
        return origUpdate(id, updater);
      });

      const cache = createOptimisticCache({ post: col });
      cache.post("p1").patch({ title: "v1" });
      cache.post("p2").patch({ title: "v1" });

      failAll = true;
      let caught: unknown;
      try {
        cache.rollback();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AggregateError);
      expect((caught as AggregateError).errors).toHaveLength(2);
    });

    it("rejects non-finite deltas and non-numeric fields in increment() with TypeError", () => {
      const col = new MemoryCollection<Record<string, unknown>>("id", [
        { id: "p1", likes: 5, title: "Hello", empty: undefined },
      ]);
      const cache = createOptimisticCache({ post: col });

      expect(() => cache.post("p1").increment("likes", Number.NaN)).toThrow(TypeError);
      expect(() => cache.post("p1").increment("likes", Number.POSITIVE_INFINITY)).toThrow(
        TypeError,
      );
      expect(() => cache.post("p1").increment("likes", Number.NEGATIVE_INFINITY)).toThrow(
        TypeError,
      );
      expect(() => cache.post("p1").increment("title", 1)).toThrow(TypeError);
      expect(() => cache.post("p1").increment("empty", 1)).toThrow(TypeError);
      expect(() => cache.post("p1").increment("__proto__", 1)).toThrow(TypeError);

      expect(cache.post("p1").increment("likes", 3).likes).toBe(8);
    });

    it("supports safe upsert() for both insert and update on MemoryCollection and native TanStackCollection", () => {
      // MemoryCollection with rollback
      const mem = new MemoryCollection<{ id: string; title: string }>("id", [
        { id: "p1", title: "Original" },
      ]);
      const memCache = createOptimisticCache({ post: mem });
      memCache.post.upsert({ id: "p1", title: "Replaced" });
      memCache.post.upsert({ id: "p2", title: "Inserted" });
      expect(mem.get("p1")?.title).toBe("Replaced");
      expect(mem.get("p2")?.title).toBe("Inserted");

      memCache.rollback();
      expect(mem.get("p1")?.title).toBe("Original");
      expect(mem.get("p2")).toBeUndefined();

      // Native TanStackCollection (no DuplicateKeyError on existing key!)
      const native = new TanStackCollection<{ id: string; title: string }>("id", [
        { id: "p1", title: "NativeOriginal" },
      ]);
      const nativeCache = createOptimisticCache({ post: native });
      nativeCache.post.upsert({ id: "p1", title: "NativeUpdated" });
      nativeCache.post.upsert({ id: "p2", title: "NativeInserted" });
      expect(native.get("p1")?.title).toBe("NativeUpdated");
      expect(native.get("p2")?.title).toBe("NativeInserted");
    });
  });

  describe("3. Tracker API: pending.field with custom entity key & nullish safety", () => {
    it("resolves custom entity key (slug) and safely returns false for nullish or non-object inputs", async () => {
      interface Article {
        slug: string;
        title: string;
        body: string;
      }
      const schema = defineDbSchema({
        entities: {
          article: entity(passthrough<Article>(), { key: "slug" }),
        },
      });
      let releaseUpdate!: () => void;
      const db = createStartDbFromSchema(schema, {
        collections: ({ queryCollection }) => ({
          article: queryCollection("article", {
            initialValues: [
              { slug: "hello-world", title: "Hello", body: "Body" },
              { slug: "other-post", title: "Other", body: "Other body" },
            ],
            mutations: {
              update: () =>
                new Promise<void>((resolve) => {
                  releaseUpdate = resolve;
                }),
            },
          }),
        }),
      });

      const sub = db.a.article.patch({
        id: "hello-world",
        changes: { title: "Updated Title" },
      });

      expect(db.pending.field({ slug: "hello-world", title: "Hello" }, "title")).toBe(true);
      expect(db.pending.field({ slug: "other-post", title: "Other" }, "title")).toBe(false);
      expect(db.pending.field({ slug: "hello-world" }, "body")).toBe(false);
      expect(db.pending.field(null, "title")).toBe(false);
      expect(db.pending.field(undefined, "title")).toBe(false);
      expect(db.pending.field("hello-world", "title")).toBe(false);
      expect(db.pending.field({}, "title")).toBe(false);

      await delay(5);
      releaseUpdate();
      await sub;

      expect(db.pending.field({ slug: "hello-world" }, "title")).toBe(false);
    });
  });

  describe("4. TypeScript DX & Safety: interface entities, literal EntityKey, Prettify & query collisions", () => {
    it("supports interface-declared entities with passthrough<T>() and infers literal EntityKey without as const", async () => {
      interface Article {
        slug: string;
        title: string;
        views: number;
      }

      const articleEntity = entity(passthrough<Article>(), {
        key: "slug",
        indexes: ["title"],
      });
      expectTypeOf<EntityKey<typeof articleEntity>>().toEqualTypeOf<"slug">();
      expectTypeOf(articleEntity.key).toEqualTypeOf<"slug">();
      expectTypeOf<InferEntityOutput<typeof articleEntity>>().toMatchTypeOf<Article>();

      type Combined = Prettify<{ a: string } & { b: number }>;
      expectTypeOf<Combined>().toEqualTypeOf<{ a: string; b: number }>();

      const schema = defineDbSchema({
        entities: {
          article: articleEntity,
        },
      });
      const db = createStartDbFromSchema(schema);
      const articleCard = db.view("article", { slug: true, title: true });

      const typedCache: OptimisticCache<typeof schema> = createOptimisticCache(db.collections);
      void typedCache;

      await db.a.article.create({ slug: "intro", title: "Intro", views: 10 });
      const fetched = await db.q.article.byId("intro").as(articleCard).execute();
      expect(fetched).toEqual({ slug: "intro", title: "Intro" });

      const byTitle = await db.q.article.byTitle("Intro").execute();
      expect(byTitle).toHaveLength(1);
      expect(byTitle[0]?.slug).toBe("intro");
    });

    it("throws clear errors when indexes, relationships, or entities collide with built-in query helpers", () => {
      const indexCollisionSchema = defineDbSchema({
        entities: {
          post: entity(passthrough<{ id: string; title: string }>(), {
            key: "id",
            indexes: ["id"],
          }),
        },
      });
      expect(() => createStartDbFromSchema(indexCollisionSchema)).toThrow(/byId.*collides/i);

      const relCollisionSchema = defineDbSchema({
        entities: {
          user: entity(passthrough<{ id: string }>(), { key: "id" }),
          post: entity(passthrough<{ id: string; authorId: string }>(), {
            key: "id",
            relationships: (api) => ({
              list: api.one("user", { local: "authorId", foreign: "id" }),
            }),
          }),
        },
      });
      expect(() => createStartDbFromSchema(relCollisionSchema)).toThrow(/list.*collides/i);

      const rawEntitySchema = defineDbSchema({
        entities: {
          raw: entity(passthrough<{ id: string }>(), { key: "id" }),
        },
      });
      expect(() => createStartDbFromSchema(rawEntitySchema)).toThrow(/"raw".*collides/i);
    });
  });

  describe("5. AbortSignal & [Symbol.dispose]()", () => {
    it("aborts DbQuerySpec.execute() before and during execution", async () => {
      const execSpy = vi.fn(async () => {
        await delay(50);
        return "value";
      });
      const spec = new DbQuerySpec({ key: ["slow"], execute: execSpy });

      // Pre-aborted signal: executor never runs
      const preController = new AbortController();
      preController.abort(new Error("already cancelled"));
      await expect(spec.execute({ signal: preController.signal })).rejects.toThrow(
        "already cancelled",
      );
      expect(execSpy).not.toHaveBeenCalled();

      // Aborted mid-flight
      const liveController = new AbortController();
      const pending = spec.execute({ signal: liveController.signal });
      liveController.abort(new Error("mid-flight cancel"));
      await expect(pending).rejects.toThrow("mid-flight cancel");
      expect(execSpy).toHaveBeenCalledTimes(1);
    });

    it("aborts DbQueryBundle.execute() before and between stages", async () => {
      const schema = defineDbSchema({
        entities: {
          post: entity(passthrough<{ id: string; title: string }>(), { key: "id" }),
        },
      });
      const db = createStartDbFromSchema(schema);
      const stage2Spy = vi.fn();

      const bundle = db
        .request(() => ({
          first: new DbQuerySpec({
            key: ["stage1"],
            execute: async () => {
              await delay(25);
              return "stage1-done";
            },
          }),
        }))
        .extend(() => {
          stage2Spy();
          return {
            second: new DbQuerySpec({
              key: ["stage2"],
              execute: async () => "stage2-done",
            }),
          };
        });

      const controller = new AbortController();
      const running = bundle.execute({ signal: controller.signal });
      controller.abort(new Error("bundle aborted"));
      await expect(running).rejects.toThrow("bundle aborted");
      expect(stage2Spy).not.toHaveBeenCalled();
    });

    it("aborts preloadDb() with abort reason while still wrapping normal errors in DbPreloadError", async () => {
      const execSpy = vi.fn(async () => {
        await delay(40);
        return "ok";
      });
      const spec = new DbQuerySpec({ key: ["preload-slow"], execute: execSpy });

      // Pre-aborted
      const c1 = new AbortController();
      c1.abort(new Error("preload pre-abort"));
      await expect(preloadDb([spec], { signal: c1.signal })).rejects.toThrow("preload pre-abort");
      expect(execSpy).not.toHaveBeenCalled();

      // Mid-flight abort
      const c2 = new AbortController();
      const running = preloadDb([spec], { signal: c2.signal });
      c2.abort(new Error("preload mid-abort"));
      await expect(running).rejects.toThrow("preload mid-abort");

      // Normal failure still throws DbPreloadError
      await expect(
        preloadDb([
          {
            execute: async () => {
              throw new Error("boom");
            },
          },
        ]),
      ).rejects.toThrow(DbPreloadError);
    });

    it("aborts DbAction before running and mid-flight, exposing context.signal and rolling back optimistic cache", async () => {
      const memPosts = new MemoryCollection<{ id: string; title: string }>("id", [
        { id: "p1", title: "Original" },
      ]);
      const tracker = createActionTracker();
      const runSpy = vi.fn(async ({ signal }: { readonly signal?: AbortSignal }) => {
        expect(signal).toBeInstanceOf(AbortSignal);
        await delay(40);
        return "done";
      });

      const action = createAction<{ id: string }, string>(
        {
          optimisticLocal: ({ input, cache }) => {
            cache.post(input.id).patch({ title: "Optimistic" });
          },
          run: runSpy,
        },
        { collections: { post: memPosts }, tracker, name: "post.abortable" },
      );

      // Pre-aborted: neither optimistic nor run executes
      const pre = new AbortController();
      pre.abort(new Error("pre-aborted action"));
      await expect(action({ id: "p1" }, { signal: pre.signal })).rejects.toThrow(
        "pre-aborted action",
      );
      expect(runSpy).not.toHaveBeenCalled();
      expect(memPosts.get("p1")?.title).toBe("Original");

      // Mid-flight abort: rolls back optimistic cache and rejects with abort reason
      const mid = new AbortController();
      const submission = action({ id: "p1" }, { signal: mid.signal });
      await delay(5);
      expect(memPosts.get("p1")?.title).toBe("Optimistic");
      mid.abort(new Error("mid-aborted action"));
      await expect(submission).rejects.toThrow("mid-aborted action");
      expect(memPosts.get("p1")?.title).toBe("Original");
    });

    it("implements [Symbol.dispose]() on DbInfiniteQuerySpec", async () => {
      const inf = createInfiniteQuery({
        pageSpec: (page: number) =>
          new DbQuerySpec({
            key: ["page", page],
            execute: async () => [page],
          }),
        initialPageParam: 1,
        getNextPageParam: (lastPage) => (lastPage[0]! < 3 ? lastPage[0]! + 1 : null),
      });

      const observed: Array<string> = [];
      inf.subscribe((state) => {
        observed.push(state.status);
      });
      await delay(10);
      expect(inf.current.status).toBe("ready");

      inf[Symbol.dispose]();

      await expect(inf.loadMore()).rejects.toThrow(/disposed/i);
      await expect(inf.firstPage()).rejects.toThrow(/disposed/i);
    });
  });
});
