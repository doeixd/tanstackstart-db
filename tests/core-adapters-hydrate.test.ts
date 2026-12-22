import { expect, test } from "vite-plus/test";
import { createCollection, localOnlyCollectionOptions } from "@tanstack/db";
import { QueryClient } from "@tanstack/query-core";
import {
  MemoryCollection,
  createStartDbFromSchema,
  dehydrateDb,
  hydrateDb,
  isDbHydrationError,
  isDbPreloadError,
  nativeCollection,
  preloadDb,
} from "../src/index.ts";
import { defineDbSchema, entity } from "../src/schema.ts";
import {
  queryCollection as queryDbCollection,
  queryCollectionFromApi,
} from "../src/query-collection.ts";
import { syncCollection } from "../src/sync-collection.ts";

/// <reference lib="dom" />

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
    keys: () => [...data.keys()],
  };
}

function createNoOpStorageEventApi() {
  const listeners = new Set<(event: StorageEvent) => void>();
  return {
    addEventListener: (_type: "storage", listener: (event: StorageEvent) => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: "storage", listener: (event: StorageEvent) => void) => {
      listeners.delete(listener);
    },
  };
}

const passthroughSchema = <Value>() => ({
  "~standard": {
    version: 1 as const,
    vendor: "test",
    validate: (value: unknown) => ({ value: value as Value }),
    types: undefined as unknown as { input: Value; output: Value },
  },
});

const appSchema = defineDbSchema({
  entities: {
    post: entity(
      passthroughSchema<{
        id: string;
        title: string;
        likes: number;
        secret: string;
      }>(),
      { key: "id", indexes: ["title"] },
    ),
  },
});

test("hydrates snapshots", async () => {
  const source = createStartDbFromSchema(appSchema);
  await source.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const target = createStartDbFromSchema(appSchema);

  hydrateDb(target, dehydrateDb(source));

  expect(await target.q.post.byId("post_1").execute()).toMatchObject({ id: "post_1" });
});

test("dehydrates confirmed state without pending optimistic overlays", async () => {
  const base = createStartDbFromSchema(appSchema);
  await base.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const db = base.extendActions(({ action }) => ({
    post: {
      like: action<{ postId: string }, void>({
        optimistic: ({ input, cache }) => {
          cache.post(input.postId).patch({
            likes: (likes: unknown) => Number(likes) + 1,
          });
        },
        run: () => waiting,
      }),
    },
  }));

  const submission = db.a.post.like({ postId: "post_1" });
  await Promise.resolve();
  await Promise.resolve();

  expect((await db.q.post.byId("post_1").execute())?.likes).toBe(1);
  expect(dehydrateDb(db).collections.post?.[0]?.likes).toBe(0);

  finish();
  await submission.persisted;
  expect(dehydrateDb(db).collections.post?.[0]?.likes).toBe(1);
});

test("dehydrateDb snapshot: 'include-pending-for-debug' preserves in-flight optimistic overlays", async () => {
  const base = createStartDbFromSchema(appSchema);
  await base.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const db = base.extendActions(({ action }) => ({
    post: {
      like: action<{ postId: string }, void>({
        optimistic: ({ input, cache }) => {
          cache.post(input.postId).patch({
            likes: (likes: unknown) => Number(likes) + 1,
          });
        },
        run: () => waiting,
      }),
    },
  }));

  const submission = db.a.post.like({ postId: "post_1" });
  await Promise.resolve();
  await Promise.resolve();

  // While the action is parked, the optimistic overlay is visible to
  // the live query but the default (confirmed-only) snapshot still
  // excludes it.
  expect((await db.q.post.byId("post_1").execute())?.likes).toBe(1);
  expect(dehydrateDb(db).collections.post?.[0]?.likes).toBe(0);

  // `include-pending-for-debug` keeps the in-flight overlay in the
  // snapshot so SSR or localStorage debugging can see what the user
  // sees before the action commits.
  expect(
    dehydrateDb(db, { snapshot: "include-pending-for-debug" }).collections.post?.[0]?.likes,
  ).toBe(1);

  // Release the action; both modes now agree.
  finish();
  await submission.persisted;
  expect(dehydrateDb(db).collections.post?.[0]?.likes).toBe(1);
  expect(
    dehydrateDb(db, { snapshot: "include-pending-for-debug" }).collections.post?.[0]?.likes,
  ).toBe(1);
});

test("accepts external collection adapters", async () => {
  const posts = new MemoryCollection<Record<string, unknown>>("id");
  const db = createStartDbFromSchema(appSchema, {
    collections: ({ queryCollection }) => ({
      post: queryCollection("post", { collection: posts }),
    }),
  });

  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  expect(posts.get("post_1")).toMatchObject({ title: "Hello" });
});

test("creates official Query Collection adapters through the optional entrypoint", async () => {
  const posts = [{ id: "post_1", title: "Remote", likes: 0, secret: "x" }];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let insertCalls = 0;
  const db = createStartDbFromSchema(appSchema, {
    collections: () => ({
      post: queryDbCollection("post", {
        queryClient,
        queryKey: ["posts"],
        queryFn: async () => [...posts],
        mutations: {
          insert: async (values) => {
            insertCalls += 1;
            posts.push(...values);
          },
        },
      }),
    }),
  });

  await db.collections.post.engine?.preload();
  expect(await db.q.post.byId("post_1").execute()).toMatchObject({ title: "Remote" });

  const submission = db.a.post.create({ id: "post_2", title: "Local", likes: 0, secret: "y" });
  await submission.persisted;

  expect(insertCalls).toBe(1);
  expect(await db.q.post.byId("post_2").execute()).toMatchObject({ title: "Local" });
});

test("creates Query Collection adapters from API presets", async () => {
  const posts = [{ id: "post_1", title: "Remote", likes: 0, secret: "x" }];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const updates: Array<{
    readonly id: string | number;
    readonly changes: Partial<(typeof posts)[number]>;
  }> = [];
  const db = createStartDbFromSchema(appSchema, {
    collections: () => ({
      post: queryCollectionFromApi("post", {
        queryClient,
        queryKey: ["posts"],
        list: async () => posts,
        update: (values) => updates.push(...values),
      }),
    }),
  });

  await db.collections.post.engine?.preload();
  await db.a.post.patch({ id: "post_1", changes: { title: "Updated" } });

  expect(updates).toEqual([{ id: "post_1", changes: { title: "Updated" } }]);
});

test("dehydrates and hydrates official Query Collection adapters", async () => {
  type Post = { id: string; title: string; likes: number; secret: string };
  const createDb = (posts: ReadonlyArray<Post>) =>
    createStartDbFromSchema(appSchema, {
      collections: () => ({
        post: queryDbCollection("post", {
          queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
          queryKey: ["posts"],
          queryFn: async () => [...posts],
        }),
      }),
    });
  const source = createDb([{ id: "post_1", title: "Remote", likes: 0, secret: "x" }]);
  await source.collections.post.engine?.preload();
  const target = createDb([]);
  await target.collections.post.engine?.preload();

  hydrateDb(target, dehydrateDb(source));

  expect(await target.q.post.byId("post_1").execute()).toMatchObject({ title: "Remote" });
});

test("wraps pre-created native TanStack collections without forcing local-only creation", async () => {
  const engine = createCollection(
    localOnlyCollectionOptions<{ id: string; title: string; likes: number; secret: string }>({
      getKey: (post) => post.id,
    }),
  );
  const db = createStartDbFromSchema(appSchema, {
    collections: ({ queryCollection }) => ({
      post: queryCollection("post", { collection: nativeCollection("id", engine) }),
    }),
  });

  const submission = db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  await submission.persisted;

  expect(submission.transaction).toBeDefined();
  expect(await db.q.post.byId("post_1").execute()).toMatchObject({ title: "Hello" });
  expect(dehydrateDb(db).collections).toEqual({});
});

test("supports explicit hydration hooks for external native collection adapters", async () => {
  const createAdapter = () => {
    const engine = createCollection(
      localOnlyCollectionOptions<{ id: string; title: string; likes: number; secret: string }>({
        getKey: (post) => post.id,
      }),
    );
    return nativeCollection("id", engine, {
      dehydrate: (collection) => [...collection._state.syncedData.values()],
      hydrate: (collection, values) => {
        for (const value of values) collection.insert(value);
      },
    });
  };
  const source = createStartDbFromSchema(appSchema, {
    collections: ({ queryCollection }) => ({
      post: queryCollection("post", { collection: createAdapter() }),
    }),
  });
  await source.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const target = createStartDbFromSchema(appSchema, {
    collections: ({ queryCollection }) => ({
      post: queryCollection("post", { collection: createAdapter() }),
    }),
  });

  hydrateDb(target, dehydrateDb(source));

  expect(await target.q.post.byId("post_1").execute()).toMatchObject({ title: "Hello" });
});

test("localStorageCollection persists generated CRUD through the storage API", async () => {
  const storage = createMemoryStorage();
  const inserted: Array<Record<string, unknown>> = [];
  const updated: Array<{ id: string; changes: Record<string, unknown> }> = [];
  const deleted: Array<string> = [];

  const db = createStartDbFromSchema(appSchema, {
    collections: ({ localStorageCollection: ls }) => ({
      post: ls("post", {
        storageKey: "test.posts",
        storage,
        storageEventApi: createNoOpStorageEventApi(),
        mutations: {
          insert: (values) => {
            for (const value of values) inserted.push(value);
          },
          update: (values) => {
            for (const value of values) updated.push(value as never);
          },
          delete: (ids) => {
            for (const id of ids) deleted.push(String(id));
          },
        },
      }),
    }),
  });

  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  expect(inserted).toEqual([{ id: "post_1", title: "Hello", likes: 0, secret: "x" }]);
  expect(await db.q.post.byId("post_1").execute()).toMatchObject({ title: "Hello" });

  const stored = JSON.parse(storage.getItem("test.posts") ?? "{}") as Record<
    string,
    { data: Record<string, unknown> }
  >;
  expect(stored["s:post_1"]?.data).toMatchObject({ id: "post_1", title: "Hello" });

  await db.a.post.patch({ id: "post_1", changes: { title: "Updated" } });
  expect(updated).toEqual([{ id: "post_1", changes: { title: "Updated" } }]);
  expect((await db.q.post.byId("post_1").execute())?.title).toBe("Updated");

  await db.a.post.delete({ id: "post_1" });
  expect(deleted).toEqual(["post_1"]);
  expect(await db.q.post.byId("post_1").execute()).toBeUndefined();
});

test("localStorageCollection dehydrate returns the confirmed engine state", async () => {
  const storage = createMemoryStorage();
  const db = createStartDbFromSchema(appSchema, {
    collections: ({ localStorageCollection: ls }) => ({
      post: ls("post", {
        storageKey: "test.posts.dehydrate",
        storage,
        storageEventApi: createNoOpStorageEventApi(),
      }),
    }),
  });

  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  expect(dehydrateDb(db)).toMatchObject({
    collections: { post: [{ id: "post_1", title: "Hello" }] },
  });
});

test("syncCollection wraps an external engine and supports custom dehydrate/hydrate", async () => {
  const engine = createCollection(
    localOnlyCollectionOptions<{ id: string; title: string; likes: number; secret: string }>({
      getKey: (post) => post.id,
    }),
  ) as unknown as Parameters<typeof syncCollection>[1]["engine"];
  const customDehydrateCalls: Array<unknown> = [];
  const customHydrateCalls: Array<unknown> = [];

  const db = createStartDbFromSchema(appSchema, {
    collections: ({ syncCollection: sc }) => ({
      post: sc("post", {
        engine,
        key: "id",
        dehydrate: (target) => {
          customDehydrateCalls.push(target);
          return [
            ...(target as unknown as { values: () => Iterable<Record<string, unknown>> }).values(),
          ] as ReadonlyArray<Record<string, unknown>>;
        },
        hydrate: (target, values) => {
          customHydrateCalls.push({ target, values });
          for (const value of values) {
            (target as unknown as { insert: (value: unknown) => void }).insert(value);
          }
        },
      }),
    }),
  });

  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  expect(await db.q.post.byId("post_1").execute()).toMatchObject({ title: "Hello" });
  expect(customDehydrateCalls).toHaveLength(0);

  const snapshot = dehydrateDb(db);
  expect(customDehydrateCalls).toHaveLength(1);
  expect(snapshot).toMatchObject({
    collections: { post: [{ id: "post_1", title: "Hello" }] },
  });

  const other = createStartDbFromSchema(appSchema, {
    collections: ({ syncCollection: sc }) => ({
      post: sc("post", {
        engine: createCollection(
          localOnlyCollectionOptions({ getKey: (post: { id: string }) => post.id }),
        ) as unknown as Parameters<typeof syncCollection>[1]["engine"],
        hydrate: (target, values) => {
          customHydrateCalls.push({ target, values });
          for (const value of values) {
            (target as unknown as { insert: (value: unknown) => void }).insert(value);
          }
        },
      }),
    }),
  });
  hydrateDb(other, snapshot);
  expect(customHydrateCalls).toHaveLength(1);
  expect(await other.q.post.byId("post_1").execute()).toMatchObject({ title: "Hello" });
});

test("syncCollection inherits non-id schema keys and refreshes existing rows during hydration", async () => {
  const schema = defineDbSchema({
    entities: {
      widget: entity(passthroughSchema<{ slug: string; title: string }>(), { key: "slug" }),
    },
  });
  const createDb = () => {
    const engine = createCollection(
      localOnlyCollectionOptions<{ slug: string; title: string }>({
        getKey: (widget) => widget.slug,
      }),
    ) as unknown as Parameters<typeof syncCollection<{ slug: string; title: string }>>[1]["engine"];
    return createStartDbFromSchema(schema, {
      collections: ({ syncCollection: sc }) => ({
        widget: sc("widget", { engine }),
      }),
    });
  };
  const source = createDb();
  const target = createDb();
  await source.a.widget.create({ slug: "main", title: "New" });
  await target.a.widget.create({ slug: "main", title: "Old" });

  hydrateDb(target, dehydrateDb(source));

  expect(await target.q.widget.byId("main").execute()).toEqual({ slug: "main", title: "New" });
});

test("localStorageCollection dehydrates through the browser storage default", async () => {
  localStorage.clear();
  const db = createStartDbFromSchema(appSchema, {
    collections: ({ localStorageCollection: ls }) => ({
      post: ls("post", {
        storageKey: "browser.posts",
        storageEventApi: createNoOpStorageEventApi(),
      }),
    }),
  });
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  expect(dehydrateDb(db)).toMatchObject({
    collections: { post: [{ id: "post_1", title: "Hello" }] },
  });
  localStorage.clear();
});

test("local hydration is idempotent and refreshes existing rows", async () => {
  const source = createStartDbFromSchema(appSchema);
  const target = createStartDbFromSchema(appSchema);
  await source.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });
  const snapshot = dehydrateDb(source);

  hydrateDb(target, snapshot);
  hydrateDb(target, snapshot);
  expect(await target.q.post.byId("post_1").execute()).toMatchObject({ title: "First" });
});

test("wraps adapter hydration and batch preload failures with public error types", async () => {
  const engine = createCollection(
    localOnlyCollectionOptions<{ id: string; title: string; likes: number; secret: string }>({
      getKey: (post) => post.id,
    }),
  );
  const db = createStartDbFromSchema(appSchema, {
    collections: ({ queryCollection }) => ({
      post: queryCollection("post", {
        collection: nativeCollection("id", engine, {
          hydrate: () => {
            throw new Error("hydrate failed");
          },
        }),
      }),
    }),
  });

  expect(() => hydrateDb(db, { collections: { post: [] } })).toThrowError(
    expect.objectContaining({
      name: "DbHydrationError",
      cause: expect.objectContaining({ message: "hydrate failed" }),
    }),
  );
  try {
    hydrateDb(db, { collections: { post: [] } });
  } catch (error) {
    expect(isDbHydrationError(error)).toBe(true);
  }

  await expect(
    preloadDb([
      {
        execute: async () => {
          throw new Error("preload failed");
        },
      },
    ]),
  ).rejects.toMatchObject({
    name: "DbPreloadError",
    cause: expect.objectContaining({ message: "preload failed" }),
  });
  try {
    await preloadDb([{ execute: async () => Promise.reject(new Error("preload failed")) }]);
  } catch (error) {
    expect(isDbPreloadError(error)).toBe(true);
  }
});

test("syncCollection defaultHydrate tolerates concurrent duplicate-key inserts", async () => {
  const schema = defineDbSchema({
    entities: {
      widget: entity(passthroughSchema<{ slug: string; title: string }>(), { key: "slug" }),
    },
  });
  const engine = createCollection(
    localOnlyCollectionOptions<{ slug: string; title: string }>({
      getKey: (widget) => widget.slug,
    }),
  ) as unknown as Parameters<typeof syncCollection>[1]["engine"];
  (engine as unknown as { insert: (value: unknown) => unknown }).insert({
    slug: "main",
    title: "Other",
  });
  const db = createStartDbFromSchema(schema, {
    collections: ({ syncCollection: sc }) => ({
      widget: sc("widget", { engine }),
    }),
  });
  hydrateDb(db, { collections: { widget: [{ slug: "main", title: "New" }] } });
  const widget = await db.q.widget.byId("main").execute();
  expect(widget).toEqual({ slug: "main", title: "New" });
});

test("syncCollection defaultHydrate rethrows non-duplicate-key errors", async () => {
  const schema = defineDbSchema({
    entities: {
      widget: entity(passthroughSchema<{ slug: string; title: string }>(), { key: "slug" }),
    },
  });
  let insertCalls = 0;
  const engine = {
    get: () => undefined,
    insert: () => {
      insertCalls += 1;
      throw new Error("engine rejected: schema mismatch");
    },
    update: () => {
      throw new Error("should not be reached");
    },
  } as unknown as Parameters<typeof syncCollection>[1]["engine"];
  const db = createStartDbFromSchema(schema, {
    collections: ({ syncCollection: sc }) => ({
      widget: sc("widget", { engine }),
    }),
  });
  expect(() =>
    hydrateDb(db, { collections: { widget: [{ slug: "main", title: "New" }] } }),
  ).toThrowError("Failed to hydrate collection");
  expect(insertCalls).toBe(1);
});
