import { expect, test } from "vite-plus/test";
import { QueryClient } from "@tanstack/query-core";
import {
  createInfiniteQuery,
  createStartDbFromSchema,
  isDbInfiniteQuerySpec,
  queryFactory,
} from "../src/index.ts";
import {
  type DbDeferredValue,
  composeDbRouteFragments,
  createDbFileRouteFactory,
  createDbRouteFragment,
} from "../src/react.ts";
import { defineDbSchema, entity } from "../src/schema.ts";
import { queryCollection as queryDbCollection } from "../src/query-collection.ts";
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

test("passes reusable DB query bundles to route views", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const postCard = db.view("post", { id: true, title: true });
  const createDbFileRoute = createDbFileRouteFactory({ db });
  const postPage = db.request(({ q }) => ({
    post: q.post.byId("post_1").as(postCard).required(),
  }));

  const route = createDbFileRoute("/posts/$postId").views(postPage);

  await expect(route.load({ params: { postId: "post_1" } })).resolves.toEqual({
    post: { id: "post_1", title: "Hello" },
  });
});

test("runs staged DB query bundles with params and earlier data", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  await db.a.post.create({ id: "post_2", title: "Other", likes: 1, secret: "y" });
  const postCard = db.entity("post").pick("id", "title");
  const postPage = db
    .request(({ params, q }) => ({
      post: q.post.require(params.postId).as(postCard),
    }))
    .extend(({ data, q }) => ({
      samePost: q.post.require(data.post.id).as(postCard),
    }));

  await expect(postPage.execute({ params: { postId: "post_1" } })).resolves.toEqual({
    post: { id: "post_1", title: "Hello" },
    samePost: { id: "post_1", title: "Hello" },
  });
  expect(() => postPage.keys({ params: { postId: "post_1" } })).toThrow(
    "Staged query bundles cannot be inspected synchronously",
  );

  const route = postPage.route("/posts/$postId");
  await expect(route.load({ params: { postId: "post_2" } })).resolves.toEqual({
    post: { id: "post_2", title: "Other" },
    samePost: { id: "post_2", title: "Other" },
  });
});

test("route builder forwards snapshot: 'include-pending-for-debug' into the SSR payload", async () => {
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

  const createDbFileRoute = createDbFileRouteFactory({
    db,
    defaults: { hydrate: "route", snapshot: "include-pending-for-debug" },
  });
  const route = createDbFileRoute("/posts/$postId")
    .queries(({ params, q }) => ({
      post: q.post.byId(params.postId),
    }))
    .build();

  const submission = db.a.post.like({ postId: "post_1" });
  await Promise.resolve();
  await Promise.resolve();

  // Drive the route loader directly to capture the SSR payload.
  // Since the loader is async, we wrap in a small async helper.
  const loadPromise = (async () => {
    const result = await (
      route as unknown as { options: { loader: (opts: unknown) => Promise<unknown> } }
    ).options.loader({ params: { postId: "post_1" }, context: undefined });
    return result as {
      data: { post: unknown };
      snapshot: { collections: { post?: Array<{ likes: number }> } };
    };
  })();
  const payload = await loadPromise;
  expect(payload.data.post).toMatchObject({ id: "post_1" });
  expect(payload.snapshot.collections.post?.[0]?.likes).toBe(1);

  finish();
  await submission.persisted;
});

test("derives route refetch and stale status from official Query Collection adapters", async () => {
  const posts = [{ id: "post_1", title: "Remote", likes: 0, secret: "x" }];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let calls = 0;
  let finishRefetch = () => {};
  const db = createStartDbFromSchema(appSchema, {
    collections: () => ({
      post: queryDbCollection("post", {
        queryClient,
        queryKey: ["posts"],
        queryFn: async () => {
          calls += 1;
          if (calls === 1) return posts;
          return new Promise<typeof posts>((resolve) => {
            finishRefetch = () => resolve(posts);
          });
        },
        staleTime: Number.POSITIVE_INFINITY,
      }),
    }),
  });
  const route = createDbFileRouteFactory({ db })("/posts");
  await db.collections.post.engine?.preload();

  expect(route.useStatus().isLoading).toBe(false);
  expect(route.useStatus().isStale).toBe(false);

  queryClient
    .getQueryCache()
    .find({ queryKey: ["posts"] })
    ?.invalidate();
  expect(route.useStatus().isStale).toBe(true);

  const refetch = db.collections.post.engine?.utils.refetch?.();
  await Promise.resolve();
  expect(route.useStatus().isRefetching).toBe(true);

  finishRefetch();
  await refetch;
  expect(route.useStatus().isRefetching).toBe(false);
});

test("loads fluent DB route queries and compiles an official Router file route", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const createDbFileRoute = createDbFileRouteFactory({ db });
  const validateSearch = (search: unknown) => search;
  const beforeLoad = () => ({});
  const loaderDeps = () => ({});
  const builder = createDbFileRoute("/posts/$postId")
    .validateSearch(validateSearch)
    .beforeLoad(beforeLoad)
    .loaderDeps(loaderDeps)
    .views(({ params, q }) => ({
      post: q.post.byId(params.postId!).required(),
    }));

  expect(await builder.load({ params: { postId: "post_1" } })).toEqual({
    post: expect.objectContaining({ id: "post_1", title: "Hello" }),
  });

  const route = builder.build() as {
    readonly options: {
      readonly loader: (options: {
        readonly params: Record<string, string>;
        readonly context: unknown;
      }) => Promise<unknown>;
      readonly validateSearch: unknown;
      readonly beforeLoad: unknown;
      readonly loaderDeps: unknown;
    };
  };
  expect(route.options.loader).toBeTypeOf("function");
  expect(route.options.validateSearch).toBe(validateSearch);
  expect(route.options.beforeLoad).toBe(beforeLoad);
  expect(route.options.loaderDeps).toBe(loaderDeps);
  expect(await route.options.loader({ params: { postId: "post_1" }, context: {} })).toEqual({
    post: expect.objectContaining({ id: "post_1", title: "Hello" }),
  });
});

test("runs composed route fragments as stages inside one file-route loader request", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  let clientCalls = 0;
  const createDbFileRoute = createDbFileRouteFactory({
    db,
    getClient: () => {
      clientCalls += 1;
      return db;
    },
  });
  const postFragment = createDbFileRoute.fragment(({ params, q }) => ({
    post: q.post.byId(params.postId!).required(),
  }));
  const route = createDbFileRoute("/posts/$postId").views(
    composeDbRouteFragments(postFragment, ({ data, q }) => ({
      samePost: q.post.byId(data.post.id).required(),
    })),
  );
  const built = route.build() as {
    readonly options: {
      readonly loader: (options: {
        readonly params: Record<string, string>;
        readonly context: unknown;
      }) => Promise<Record<string, unknown>>;
    };
  };

  expect(await built.options.loader({ params: { postId: "post_1" }, context: {} })).toEqual({
    post: expect.objectContaining({ id: "post_1", title: "Hello" }),
    samePost: expect.objectContaining({ id: "post_1", title: "Hello" }),
  });
  expect(clientCalls).toBe(1);
});

test("lets multiple route specs read through one Query Collection fetch", async () => {
  const posts = [
    { id: "post_1", title: "Hello", likes: 0, secret: "x" },
    { id: "post_2", title: "Second", likes: 0, secret: "y" },
  ];
  let fetches = 0;
  const db = createStartDbFromSchema(appSchema, {
    collections: () => ({
      post: queryDbCollection("post", {
        queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
        queryKey: ["route-posts"],
        queryFn: async () => {
          fetches += 1;
          return posts;
        },
      }),
    }),
  });
  const route = createDbFileRouteFactory({ db })("/posts/$postId").queries(({ params, q }) => ({
    post: q.post.byId(params.postId!).required(),
    posts: q.post.all(),
    matchingTitle: q.post.byTitle("Hello"),
  }));

  expect(await route.load({ params: { postId: "post_1" } })).toMatchObject({
    post: { id: "post_1" },
    posts: [{ id: "post_1" }, { id: "post_2" }],
    matchingTitle: [{ id: "post_1" }],
  });
  expect(fetches).toBe(1);
});

test("appends repeated route fragments and binds route actions from loaded fragment data", async () => {
  const base = createStartDbFromSchema(appSchema);
  await base.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const db = base.extendActions(({ action }) => ({
    post: {
      publish: action<{ postId: string; title: string }, void>({
        run: () => waiting,
      }),
    },
  }));
  const createDbFileRoute = createDbFileRouteFactory({ db });
  const postFragment = createDbFileRoute.fragment(({ params, q }) => ({
    post: q.post.byId(params.postId!).required(),
  }));
  const route = createDbFileRoute("/posts/$postId")
    .views(postFragment)
    .views(({ data, q }) => ({
      postAgain: q.post.byId(data.post.id).required(),
    }))
    .actions(({ a, data }) => ({
      publishPost: a.post.publish.with({ postId: data.post.id }),
    }));

  expect(await route.load({ params: { postId: "post_1" } })).toMatchObject({
    post: { id: "post_1", title: "Hello" },
    postAgain: { id: "post_1", title: "Hello" },
  });
  const submission = route.useActions().publishPost({ title: "Published" });
  await Promise.resolve();

  expect(route.usePending().action("publishPost")).toBe(true);
  expect(route.useSubmissions().latest("publishPost")).toBe(submission);

  finish();
  await submission;
  expect(route.usePending().action("publishPost")).toBe(false);
});

test("resolves route-bound actions against the per-request DB client", async () => {
  const defaultDb = createStartDbFromSchema(appSchema);
  const requestDb = createStartDbFromSchema(appSchema);
  await defaultDb.a.post.create({ id: "post_1", title: "Default", likes: 0, secret: "x" });
  await requestDb.a.post.create({ id: "post_1", title: "Request", likes: 0, secret: "y" });
  const route = createDbFileRouteFactory({
    db: defaultDb,
    getClient: () => requestDb,
  })("/posts/$postId")
    .views(({ params, q }) => ({
      post: q.post.byId(params.postId!).required(),
    }))
    .actions(({ a, data }) => ({
      renamePost: a.post.patch.with({ id: data.post.id }),
    }));

  expect(await route.load({ params: { postId: "post_1" }, context: {} })).toMatchObject({
    post: { title: "Request" },
  });
  await route.useActions().renamePost({ changes: { title: "Updated request" } });

  expect(await requestDb.q.post.byId("post_1").execute()).toMatchObject({
    title: "Updated request",
  });
  expect(await defaultDb.q.post.byId("post_1").execute()).toMatchObject({ title: "Default" });
});

test("createDbRouteFragment keeps explicitly typed standalone fragments reusable", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const fragment = createDbRouteFragment<
    typeof db,
    Record<string, never>,
    { readonly posts: ReturnType<typeof db.q.post.all> }
  >(({ q }) => ({
    posts: q.post.all(),
  }));
  const route = createDbFileRouteFactory({ db })("/posts").views(fragment);

  expect(await route.load({})).toMatchObject({
    posts: [{ id: "post_1", title: "Hello" }],
  });
});

test("returns deferred promises and confirmed snapshots from route hydration loaders", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  let finish = () => {};
  const waiting = new Promise<string>((resolve) => {
    finish = () => resolve("related");
  });
  let preloaded = false;
  const createDbFileRoute = createDbFileRouteFactory({
    db,
    defaults: { hydrate: "route" },
  });
  const builder = createDbFileRoute("/posts/$postId").views(({ params, q }) => ({
    post: q.post.byId(params.postId!).required(),
    related: q.raw({ key: ["related"], execute: () => waiting }).defer(),
    preload: q
      .raw({
        key: ["preload"],
        execute: () => {
          preloaded = true;
        },
      })
      .preloadOnly(),
  }));
  const route = builder.build() as {
    readonly options: {
      readonly loader: (options: {
        readonly params: Record<string, string>;
        readonly context: unknown;
      }) => Promise<{
        readonly data: Record<string, unknown>;
        readonly snapshot: {
          readonly collections: Record<string, ReadonlyArray<Record<string, unknown>>>;
        };
      }>;
    };
  };

  const loaded = await route.options.loader({ params: { postId: "post_1" }, context: {} });

  expect(preloaded).toBe(true);
  expect(loaded.data.post).toMatchObject({ id: "post_1", title: "Hello" });
  expect(loaded.data.related).toBeInstanceOf(Promise);
  expect(loaded.data).not.toHaveProperty("preload");
  expect(loaded.snapshot.collections.post).toHaveLength(1);
  expect(builder.useStatus().deferred.related?.isLoading).toBe(true);

  finish();
  await expect(loaded.data.related).resolves.toBe("related");
  expect(builder.useStatus().deferred.related?.isLoading).toBe(false);
});

test("retains native deferred live queries until the route builder is disposed", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });
  const builder = createDbFileRouteFactory({ db })("/posts").queries(({ q }) => ({
    posts: q.post.all().defer(),
  }));

  const loaded = (await builder.load({})) as unknown as {
    readonly posts: DbDeferredValue<ReadonlyArray<{ id: string; title: string }>>;
  };
  await expect(loaded.posts).resolves.toHaveLength(1);
  expect(loaded.posts.current).toEqual([expect.objectContaining({ id: "post_1", title: "First" })]);

  await db.a.post.create({ id: "post_2", title: "Second", likes: 0, secret: "y" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(loaded.posts.current).toHaveLength(2);

  builder.dispose();
  await db.a.post.create({ id: "post_3", title: "Third", likes: 0, secret: "z" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(loaded.posts.current).toHaveLength(2);
});

test("tracks critical route loading and hydrates route payload snapshots on the client", async () => {
  const source = createStartDbFromSchema(appSchema);
  await source.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const sourceRoute = createDbFileRouteFactory({
    db: source,
    defaults: { hydrate: "route" },
  })("/posts").queries(({ q }) => ({
    preload: q.raw({ key: ["wait"], execute: () => waiting }).preloadOnly(),
    posts: q.post.all(),
  }));
  const loading = sourceRoute.load({});

  expect(sourceRoute.useStatus().isLoading).toBe(true);
  finish();
  await loading;
  expect(sourceRoute.useStatus().isLoading).toBe(false);

  const built = sourceRoute.build() as {
    readonly options: {
      readonly loader: (options: {
        readonly params: Record<string, string>;
        readonly context: unknown;
      }) => Promise<{
        readonly data: Record<string, unknown>;
        readonly snapshot: {
          readonly collections: Record<string, ReadonlyArray<Record<string, unknown>>>;
        };
      }>;
    };
  };
  const payload = await built.options.loader({ params: {}, context: {} });
  const target = createStartDbFromSchema(appSchema);
  const targetRoute = createDbFileRouteFactory({ db: target })("/posts");

  expect(target.collections.post.values()).toEqual([]);
  expect(targetRoute.hydrate(payload)).toEqual(payload.data);
  expect(targetRoute.useStatus().isHydrating).toBe(false);
  expect(await target.q.post.byId("post_1").execute()).toMatchObject({ title: "Hello" });
});

test("route defaults enforce views, disable retained live defers, and forward SSR configuration", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const postCard = db.view("post", { id: true, title: true });
  const missingView = createDbFileRouteFactory({
    db,
    defaults: { requireViews: true },
  })("/posts").queries(({ q }) => ({
    posts: q.post.all(),
  }));
  await expect(missingView.load({})).rejects.toThrow('Route query "posts" requires a view');

  const route = createDbFileRouteFactory({
    db,
    defaults: { live: false, requireViews: true, ssr: false },
  })("/posts").queries(({ q }) => ({
    posts: q.post.all().as(postCard).defer(),
  }));
  const data = await route.load({});
  expect(data.posts).toBeInstanceOf(Promise);
  expect(route.useStatus().deferred.posts?.isLoading).toBe(true);
  await expect(data.posts).resolves.toEqual([{ id: "post_1", title: "Hello" }]);
  expect(route.useStatus().deferred.posts?.isLoading).toBe(false);
  expect(
    (
      route.build() as {
        readonly options: { readonly ssr?: boolean };
      }
    ).options.ssr,
  ).toBe(false);
});

test("resolves route action aliases for pending state and submissions", async () => {
  const base = createStartDbFromSchema(appSchema);
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const db = base.extendActions(({ action }) => ({
    post: {
      like: action<{ postId: string }, void>({
        run: () => waiting,
      }),
    },
  }));
  const route = createDbFileRouteFactory({ db })("/posts/$postId").actions(({ a }) => ({
    likePost: a.post.like,
  }));

  const submission = db.a.post.like({ postId: "post_1" });
  await Promise.resolve();

  expect(route.usePending().action("likePost")).toBe(true);
  expect(route.useSubmissions().latest("likePost")).toBe(submission);

  finish();
  await submission.persisted;
  expect(route.usePending().action("likePost")).toBe(false);
});

test("route builder attaches a DbInfiniteQuerySpec to data and warms the first page during SSR", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  const createDbFileRoute = createDbFileRouteFactory({ db });
  const spec = createInfiniteQuery<readonly string[], string | undefined>({
    pageSpec: (cursor) =>
      queryFactory.many({
        key: ["post", "route-infinite", cursor ?? "start"],
        execute: () =>
          db.q.post
            .all()
            .execute()
            .then((rows) => (rows ?? []).map((r) => r.id)),
      }),
    initialPageParam: undefined,
    getNextPageParam: () => undefined,
  });

  const builder = createDbFileRoute("/infinite").views(({ q }) => ({
    posts: spec as unknown as ReturnType<typeof q.post.all>,
  }));

  const data = await builder.load({ params: {} });
  expect(isDbInfiniteQuerySpec(data.posts)).toBe(true);
  await waitFor(() => spec.current.status === "ready");
  expect(spec.current).toMatchObject({ status: "ready", pages: [["post_1"]] });
  builder.dispose();
});

test("route builder wires a level-1 bare custom action via a.post.like", async () => {
  const base = createStartDbFromSchema(appSchema);
  await base.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const db = base.extendActions(({ action, c }) => ({
    post: {
      like: action<{ postId: string }, void>({
        run: (context) => {
          const result = c.post.update(context.input.postId, (current) => ({
            ...current,
            likes: current.likes + 1,
          }));
          context.setTransaction(result.transaction);
        },
      }),
    },
  }));

  const createDbFileRoute = createDbFileRouteFactory({ db });
  const route = createDbFileRoute("/posts/$postId")
    .views(({ params, q }) => ({
      post: q.post.byId(params.postId).required(),
    }))
    .actions(({ a }) => ({
      // Level 1: bare — the caller supplies the entire input.
      likePost: a.post.like,
    }));

  const { likePost } = route.useActions();
  expect(likePost.actionName).toBe("post.like");

  const submission = likePost({ postId: "post_1" });
  await submission;

  expect((await db.q.post.byId("post_1").execute())?.likes).toBe(1);
  expect(db.submissions.latest("post.like")).toBe(submission);

  route.dispose();
});

test("route builder wires a level-2 route-bound action via .with({ postId: data.post.id })", async () => {
  const pageSchema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
      post: entity(
        passthroughSchema<{
          id: string;
          authorId: string;
          title: string;
          likes: number;
          category: string;
        }>(),
        {
          key: "id",
          indexes: ["authorId", "category"],
          relationships: (api) => ({
            author: api.one("user", { local: "authorId", foreign: "id" }),
            related: api.many("post", { local: "category", foreign: "category" }),
          }),
        },
      ),
      comment: entity(passthroughSchema<{ id: string; postId: string; body: string }>(), {
        key: "id",
        indexes: ["postId"],
      }),
    },
  });

  const base = createStartDbFromSchema(pageSchema);
  await base.a.post.create({
    id: "post_1",
    authorId: "user_1",
    title: "Hello",
    likes: 0,
    category: "news",
  });
  const db = base.extendActions(({ action, c }) => ({
    comment: {
      add: action<{ postId: string; body: string }, void>({
        run: (context) => {
          const result = c.comment.insert({
            id: `comment_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            postId: context.input.postId,
            body: context.input.body,
          });
          context.setTransaction(result.transaction);
        },
      }),
    },
  }));

  const createDbFileRoute = createDbFileRouteFactory({ db });
  const route = createDbFileRoute("/posts/$postId")
    .views(({ params, q }) => ({
      post: q.post.byId(params.postId).required(),
    }))
    .actions(({ a, data }) => ({
      // Level 2: bound — `postId` is supplied from earlier fragment data.
      addComment: a.comment.add.with({ postId: data.post.id }),
    }));

  await route.load({ params: { postId: "post_1" } });
  const { addComment } = route.useActions();
  expect(addComment.actionName).toBe("comment.add");

  // The bound key is removed from the required input — caller only supplies `body`.
  const submission = addComment({ body: "First!" });
  await submission;

  const stored = await db.q.comment.byPost("post_1").execute();
  expect(stored).toHaveLength(1);
  expect(stored[0]?.body).toBe("First!");
  expect(stored[0]?.postId).toBe("post_1");
  expect(db.submissions.latest("comment.add")).toBe(submission);

  route.dispose();
});

test("route builder wires a level-3 local override via .extend({ optimisticLocal })", async () => {
  const pageSchema = defineDbSchema({
    entities: {
      post: entity(passthroughSchema<{ id: string; title: string }>(), { key: "id" }),
      comment: entity(passthroughSchema<{ id: string; postId: string; body: string }>(), {
        key: "id",
        indexes: ["postId"],
      }),
    },
  });

  const base = createStartDbFromSchema(pageSchema);
  await base.a.post.create({ id: "post_1", title: "Hello" });
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const db = base.extendActions(({ action, c }) => ({
    comment: {
      add: action<{ postId: string; body: string }, void>({
        run: (context) => {
          const result = c.comment.insert({
            id: `comment_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            postId: context.input.postId,
            body: context.input.body,
          });
          context.setTransaction(result.transaction);
          return waiting;
        },
      }),
    },
  }));

  const createDbFileRoute = createDbFileRouteFactory({ db });
  const route = createDbFileRoute("/posts/$postId")
    .views(({ params, q }) => ({
      post: q.post.byId(params.postId).required(),
    }))
    .actions(({ a }) => ({
      // Level 3: local override — `run` is preserved; the optimisticLocal
      // overlay fires before `run` resolves so the UI sees the new comment
      // immediately. Use `cache.<entity>.insert(value)` to mirror the row
      // into the optimistic cache (which forwards the write to the
      // collection synchronously).
      addComment: a.comment.add.extend({
        optimisticLocal: ({ input, cache }) => {
          cache.comment.insert({
            id: `optimistic_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            postId: input.postId,
            body: `[optimistic] ${input.body}`,
          });
        },
      }),
    }));

  const { addComment } = route.useActions();
  expect(addComment.actionName).toBe("comment.add");

  // Optimistic insert lands in the collection BEFORE `run` resolves —
  // `run` is parked on a `waiting` promise to make the race observable.
  const submission = addComment({ postId: "post_1", body: "Race me" });
  await Promise.resolve();
  await Promise.resolve();
  const visibleDuringRun = await db.q.comment.byPost("post_1").execute();
  expect(visibleDuringRun.map((c) => c.body)).toContain("[optimistic] Race me");

  finish();
  await submission;

  // After completion, both the optimistic and the canonical row are
  // present — the optimistic cache does not clean up its own writes.
  const after = await db.q.comment.byPost("post_1").execute();
  expect(after.map((c) => c.body).sort()).toEqual(["Race me", "[optimistic] Race me"]);

  route.dispose();
});

test("end-to-end route example wires views, route-bound actions, deferred queries, and status", async () => {
  const pageSchema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
      post: entity(
        passthroughSchema<{
          id: string;
          authorId: string;
          title: string;
          likes: number;
          category: string;
        }>(),
        {
          key: "id",
          indexes: ["authorId", "category"],
          relationships: (api) => ({
            author: api.one("user", { local: "authorId", foreign: "id" }),
            related: api.many("post", { local: "category", foreign: "category" }),
          }),
        },
      ),
      comment: entity(passthroughSchema<{ id: string; postId: string; body: string }>(), {
        key: "id",
        indexes: ["postId"],
      }),
    },
  });

  const base = createStartDbFromSchema(pageSchema);
  await base.a.user.create({ id: "user_1", name: "Ada" });
  await base.a.post.create({
    id: "post_1",
    authorId: "user_1",
    title: "Hello",
    likes: 0,
    category: "news",
  });
  await base.a.post.create({
    id: "post_2",
    authorId: "user_1",
    title: "Sibling",
    likes: 0,
    category: "news",
  });
  await base.a.post.create({
    id: "post_3",
    authorId: "user_1",
    title: "Other",
    likes: 0,
    category: "music",
  });
  await base.a.comment.create({ id: "comment_existing", postId: "post_1", body: "Hi" });

  const db = base.extendActions(({ action, c }) => ({
    post: {
      like: action<{ postId: string }, void>({
        run: (context) => {
          const result = c.post.update(context.input.postId, (current) => ({
            ...current,
            likes: current.likes + 1,
          }));
          context.setTransaction(result.transaction);
        },
      }),
    },
    comment: {
      add: action<{ postId: string; body: string }, void>({
        run: (context) => {
          const result = c.comment.insert({
            id: `comment_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            postId: context.input.postId,
            body: context.input.body,
          });
          context.setTransaction(result.transaction);
        },
      }),
    },
  }));

  const PostPageView = db.view("post", { id: true, title: true, likes: true });
  const CommentView = db.view("comment", { id: true, postId: true, body: true });
  const PostCardView = db.view("post", { id: true, title: true });

  const createDbFileRoute = createDbFileRouteFactory({ db });
  const route = createDbFileRoute("/posts/$postId")
    .views(({ params, q }) => ({
      post: q.post.byId(params.postId).as(PostPageView).required(),
      comments: q.comment.byPost(params.postId).as(CommentView).list(),
      related: q.post.related(params.postId).as(PostCardView).list().defer(),
    }))
    .actions(({ a, data }) => ({
      likePost: a.post.like,
      addComment: a.comment.add.with({ postId: data.post.id }),
    }));

  const data = await route.load({ params: { postId: "post_1" } });

  // Synchronous views resolve inside the loader.
  expect(data.post).toMatchObject({ id: "post_1", title: "Hello", likes: 0 });
  expect(data.comments).toHaveLength(1);
  expect(data.comments[0]).toMatchObject({ id: "comment_existing", body: "Hi" });

  // `related` is a DbDeferredValue — await it through a cast.
  const relatedRows = (await (data.related as unknown as Promise<
    ReadonlyArray<{ id: string; title: string }>
  >)) as ReadonlyArray<{ id: string; title: string }>;
  const relatedIds = relatedRows.map((r) => r.id).sort();
  expect(relatedIds).toContain("post_1");
  expect(relatedIds).toContain("post_2");
  expect(relatedIds).not.toContain("post_3");

  // Status surfaces the deferred loading state and the canonical isRefetching flag.
  const status = route.useStatus();
  expect(typeof status.isRefetching).toBe("boolean");
  expect(status.deferred.related?.isLoading).toBe(false);

  // Action factory returns the route-bound actions with the right `actionName`s.
  const actions = route.useActions();
  expect(actions.likePost.actionName).toBe("post.like");
  expect(actions.addComment.actionName).toBe("comment.add");

  // Drive both actions through the route-bound `actions` map.
  await actions.likePost({ postId: "post_1" });
  expect((await db.q.post.byId("post_1").execute())?.likes).toBe(1);

  await actions.addComment({ body: "Reply" });
  const after = await db.q.comment.byPost("post_1").execute();
  expect(after).toHaveLength(2);
  expect(after.map((c) => c.body).sort()).toEqual(["Hi", "Reply"]);

  route.dispose();
});

test("route action aliases resolve nested namespaces to the canonical name", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const route = createDbFileRouteFactory({ db })("/posts")
    .views(({ q }) => ({ post: q.post.byId("post_1").required() }))
    .actions(({ a }) => ({
      post: { like: a.post.patch.with({ id: "post_1" }) },
    }));

  await route.load({});
  const { post } = route.useActions();
  const sub = post.like({ changes: { likes: 1 } });
  await flushMicrotasks(2);
  expect(route.usePending().action("post.like")).toBe(true);
  expect(route.usePending().action("like")).toBe(true);
  expect(route.useSubmissions().latest("post.like")).toBe(sub);
  expect(route.useSubmissions().latest("like")).toBe(sub);
  await sub;
  expect(route.usePending().action("post.like")).toBe(false);
  expect(route.usePending().action("like")).toBe(false);
});
