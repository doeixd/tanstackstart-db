import { expect, test } from "vite-plus/test";
import {
  createInfiniteQuery,
  createStartDbFromSchema,
  isDbInfiniteQuerySpec,
  queryFactory,
} from "../src/index.ts";
import { defineDbSchema, entity } from "../src/schema.ts";
import { flushMicrotasks, waitFor } from "../src/testing.ts";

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

test("static subscriptions emit once and infinite queries expose their initial page", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });
  const values: unknown[] = [];
  const unsubscribe = db.q.post
    .all()
    .static()
    .subscribe((value) => values.push(value));

  await waitFor(() => values.length === 1);
  await db.a.post.create({ id: "post_2", title: "Second", likes: 0, secret: "y" });
  await flushMicrotasks(2);

  expect(values).toHaveLength(1);
  unsubscribe();

  const infinite = queryFactory.many({
    key: ["posts"],
    execute: () => ["first", "second"],
  });
  expect(await infinite.infinite({ pageSize: 20 }).execute()).toEqual({
    pages: [["first", "second"]],
  });
});

test("createInfiniteQuery exposes the first page as a live subscription", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });
  await db.a.post.create({ id: "post_2", title: "Second", likes: 0, secret: "y" });

  const spec = createInfiniteQuery<readonly string[], string | undefined>({
    pageSpec: (cursor) =>
      queryFactory.many({
        key: ["post", "infinite", cursor ?? "start"],
        execute: () =>
          db.q.post
            .all()
            .execute()
            .then((rows) => (rows ?? []).map((r) => r.id)),
      }),
    initialPageParam: undefined,
    getNextPageParam: (lastPage) =>
      lastPage.length === 0 ? undefined : lastPage[lastPage.length - 1],
  });

  expect(isDbInfiniteQuerySpec(spec)).toBe(true);

  const states: Array<{
    status: string;
    pages: ReadonlyArray<readonly string[]>;
    hasNextPage: boolean;
  }> = [];
  const unsubscribe = spec.subscribe((state) => {
    if (state.status === "ready") {
      states.push({ status: state.status, pages: state.pages, hasNextPage: state.hasNextPage });
    }
  });

  await waitFor(() => states.length >= 1);
  expect(states[0]).toEqual({
    status: "ready",
    pages: [["post_1", "post_2"]],
    hasNextPage: true,
  });

  unsubscribe();
  spec.dispose();
});

test("createInfiniteQuery treats getNextPageParam returning null on the first page as end of pagination", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });

  const spec = createInfiniteQuery<readonly string[], number | null>({
    pageSpec: (cursor) =>
      queryFactory.many({
        key: ["post", "null-end", cursor ?? "start"],
        execute: () =>
          db.q.post
            .all()
            .execute()
            .then((rows) => (rows ?? []).map((r) => r.id)),
      }),
    initialPageParam: 0,
    getNextPageParam: () => null,
  });

  await new Promise<void>((resolve) => {
    const unsubscribe = spec.subscribe((state) => {
      if (state.status === "ready" && state.pages.length >= 1) {
        unsubscribe();
        resolve();
      }
    });
  });

  expect(spec.current).toMatchObject({
    status: "ready",
    hasNextPage: false,
    pages: [["post_1"]],
  });

  spec.dispose();
});

test("createInfiniteQuery loadMore appends pages until getNextPageParam returns undefined", async () => {
  const db = createStartDbFromSchema(appSchema);
  for (let i = 0; i < 6; i += 1) {
    await db.a.post.create({ id: `post_${i}`, title: `T${i}`, likes: i, secret: "x" });
  }

  const PAGE_SIZE = 2;
  const allIds = (): Promise<string[]> =>
    db.q.post
      .all()
      .execute()
      .then((rows) => (rows ?? []).map((r) => r.id));

  const spec = createInfiniteQuery<readonly string[], number | null>({
    pageSpec: (cursor) =>
      queryFactory.many({
        key: ["post", "paged", cursor ?? -1],
        execute: async () => {
          if (cursor === null) return [] as string[];
          const ids = await allIds();
          return ids.slice(cursor, cursor + PAGE_SIZE);
        },
      }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      if (lastPage.length < PAGE_SIZE) return null;
      const loadedSoFar = allPages.reduce((sum, page) => sum + page.length, 0);
      return loadedSoFar;
    },
  });

  // Drain the first emission
  await new Promise<void>((resolve) => {
    const unsubscribe = spec.subscribe((state) => {
      if (state.status === "ready" && state.pages.length >= 1) {
        unsubscribe();
        resolve();
      }
    });
  });

  await spec.loadMore();
  expect(spec.current).toMatchObject({
    status: "ready",
    hasNextPage: true,
    pages: [
      ["post_0", "post_1"],
      ["post_2", "post_3"],
    ],
  });

  await spec.loadMore();
  expect(spec.current).toMatchObject({
    status: "ready",
    hasNextPage: true,
    pages: [
      ["post_0", "post_1"],
      ["post_2", "post_3"],
      ["post_4", "post_5"],
    ],
  });

  // Final loadMore: page returns [], getNextPageParam returns null, hasNextPage flips to false
  await spec.loadMore();
  expect(spec.current).toMatchObject({
    status: "ready",
    hasNextPage: false,
    pages: [["post_0", "post_1"], ["post_2", "post_3"], ["post_4", "post_5"], []],
  });

  // No more pages — loadMore is a no-op
  if (spec.current.status === "ready") {
    const before = spec.current.pages.length;
    await spec.loadMore();
    expect(spec.current).toMatchObject({
      status: "ready",
      hasNextPage: false,
      pages: [["post_0", "post_1"], ["post_2", "post_3"], ["post_4", "post_5"], []],
    });
    if (spec.current.status === "ready") {
      expect(spec.current.pages.length).toBe(before);
    }
  }

  spec.dispose();
});

test("useDbLiveInfiniteQuery deduplicates concurrent loadMore calls", async () => {
  const db = createStartDbFromSchema(appSchema);
  for (let i = 0; i < 4; i += 1) {
    await db.a.post.create({
      id: `post_${i}`,
      title: `Post ${i}`,
      likes: i,
      secret: "x",
    });
  }

  const spec = createInfiniteQuery<readonly string[], number | null>({
    pageSpec: (cursor) =>
      queryFactory.many({
        key: ["post", "dedupe", cursor ?? -1],
        execute: async () => {
          if (cursor === null) return [] as string[];
          const ids = await db.q.post
            .all()
            .execute()
            .then((rows) => (rows ?? []).map((r) => r.id));
          return ids.slice(cursor, cursor + 1);
        },
      }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      if (lastPage.length === 0) return null;
      return allPages.reduce((sum, page) => sum + page.length, 0);
    },
  });

  const unsubscribe = spec.subscribe(() => {});
  await waitFor(() => spec.current.status === "ready");
  const first = spec.loadMore();
  const second = spec.loadMore();
  await Promise.all([first, second]);
  expect(spec.current).toMatchObject({
    status: "ready",
    pages: [["post_0"], ["post_1"]],
  });
  expect(spec.current).toMatchObject({ status: "ready", isLoadingNext: false });

  unsubscribe();
  spec.dispose();
});
