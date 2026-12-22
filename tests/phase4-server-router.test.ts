import { describe, expect, it } from "vite-plus/test";
import {
  DbActionError,
  DbAuthError,
  DbConflictError,
  DbHydrationError,
  DbNotFoundError,
  DbOfflineError,
  DbPreloadError,
  DbRouteError,
  createStartDbFromSchema,
  isDbActionError,
  isDbAuthError,
  isDbConflictError,
  isDbHydrationError,
  isDbNotFoundError,
  isDbOfflineError,
  isDbPreloadError,
  isDbRouteError,
  queryFactory,
} from "../src/index.ts";
import {
  composeDbRouteFragments as composeReactFragments,
  createDbFileRouteFactory as createReactFileRouteFactory,
} from "../src/react.ts";
import { defineDbSchema, entity, passthrough, type StandardSchemaV1 } from "../src/schema.ts";
import {
  createDbServerAction,
  createDbServerFn,
  createDbServerHandler,
  createDbServerQuery,
  deserializeDbError,
  hydrateDbRoute,
  isDbServerFnErrorPayload,
  preloadDbRoute,
  serializeDbError,
} from "../src/server.ts";
import {
  composeDbRouteFragments as composeSolidFragments,
  createDbFileRouteFactory as createSolidFileRouteFactory,
} from "../src/solid.ts";

interface User {
  readonly id: string;
  readonly name: string;
  readonly secret: string;
}

interface Post {
  readonly id: string;
  readonly authorId: string;
  readonly title: string;
  readonly likes: number;
  readonly secret: string;
}

interface Comment {
  readonly id: string;
  readonly postId: string;
  readonly body: string;
}

function createSchema() {
  return defineDbSchema({
    entities: {
      user: entity(passthrough<User>(), { key: "id" }),
      post: entity(passthrough<Post>(), {
        key: "id",
        indexes: ["authorId"],
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
          comments: api.many("comment", { local: "id", foreign: "postId" }),
        }),
      }),
      comment: entity(passthrough<Comment>(), {
        key: "id",
        indexes: ["postId"],
      }),
    },
  });
}

function createSyncInputSchema(): StandardSchemaV1<
  { readonly title: string; readonly authorId: string },
  { readonly title: string; readonly authorId: string; readonly normalized: true }
> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (raw) => {
        if (typeof raw !== "object" || raw === null) {
          return { issues: [{ message: "Expected an object." }] };
        }
        const record = raw as Record<string, unknown>;
        if (typeof record.title !== "string" || record.title.trim().length === 0) {
          return { issues: [{ message: "title must be a non-empty string." }] };
        }
        if (typeof record.authorId !== "string" || record.authorId.length === 0) {
          return { issues: [{ message: "authorId is required." }] };
        }
        return {
          value: {
            title: record.title.trim(),
            authorId: record.authorId,
            normalized: true,
          },
        };
      },
    },
  };
}

function createAsyncInputSchema(): StandardSchemaV1<
  { readonly id: string },
  { readonly id: string }
> {
  return {
    "~standard": {
      version: 1,
      vendor: "test-async",
      validate: async (raw) => {
        await Promise.resolve();
        if (
          typeof raw !== "object" ||
          raw === null ||
          typeof (raw as { id?: unknown }).id !== "string" ||
          !(raw as { id: string }).id.startsWith("p")
        ) {
          return { issues: [{ message: "id must start with 'p'." }] };
        }
        return { value: { id: (raw as { id: string }).id } };
      },
    },
  };
}

describe("Phase 4.3: preloadDbRoute", () => {
  it("runs queries with full StartDb generics in both object and positional forms and hydrates a fresh DB", async () => {
    const schema = createSchema();
    const serverDb = createStartDbFromSchema(schema);
    const postCard = serverDb.view("post", { id: true, title: true, authorId: true });
    const userCard = serverDb.view("user", { id: true, name: true });

    await serverDb.a.user.create({ id: "u1", name: "Ada", secret: "user-secret" });
    await serverDb.a.post.create({
      id: "p1",
      authorId: "u1",
      title: "Hello Server",
      likes: 3,
      secret: "post-secret",
    });

    const objectResult = await preloadDbRoute({
      db: serverDb,
      params: { postId: "p1" },
      queries: ({ q, params }) => ({
        post: q.post.byId(params.postId).as(postCard).required(),
        author: q.user.byId("u1").as(userCard).required(),
      }),
    });

    expect(objectResult.data.post).toEqual({ id: "p1", title: "Hello Server", authorId: "u1" });
    expect("secret" in objectResult.data.post).toBe(false);
    expect(objectResult.data.author).toEqual({ id: "u1", name: "Ada" });
    expect(objectResult.snapshot.collections.post).toHaveLength(1);

    const positionalResult = await preloadDbRoute(
      serverDb,
      ({ q, params }) => ({
        post: q.post.byId(params.postId).as(postCard).required(),
      }),
      { params: { postId: "p1" } },
    );
    expect(positionalResult.data.post).toEqual({ id: "p1", title: "Hello Server", authorId: "u1" });

    // Hydrate into a fresh client DB
    const clientDb = createStartDbFromSchema(schema);
    expect(await clientDb.q.post.byId("p1").execute()).toBeUndefined();
    hydrateDbRoute(clientDb, objectResult.snapshot);
    expect(await clientDb.q.post.byId("p1").execute()).toMatchObject({
      id: "p1",
      title: "Hello Server",
    });
  });

  it("executes staged composed fragments and DbQueryBundles, handling .defer(), .preloadOnly(), and requireViews", async () => {
    const schema = createSchema();
    const db = createStartDbFromSchema(schema);
    const postCard = db.view("post", { id: true, title: true, authorId: true });
    const userCard = db.view("user", { id: true, name: true });

    await db.a.user.create({ id: "u1", name: "Grace", secret: "s" });
    await db.a.post.create({
      id: "p1",
      authorId: "u1",
      title: "Staged Post",
      likes: 1,
      secret: "s",
    });

    let preloadRan = 0;
    let resolveDeferred!: (value: string) => void;
    const deferredGate = new Promise<string>((resolve) => {
      resolveDeferred = resolve;
    });

    const createRoute = createReactFileRouteFactory({ db });
    const stage1 = createRoute.fragment(({ params, q }) => ({
      post: q.post.byId(params.postId!).as(postCard).required(),
      warm: queryFactory
        .one({
          key: ["warm", params.postId],
          execute: async () => {
            preloadRan += 1;
            return "warmed";
          },
        })
        .preloadOnly(),
    }));

    const composed = composeReactFragments(stage1, ({ data, q }) => ({
      author: q.user.byId(data.post.authorId).as(userCard).required(),
      slow: queryFactory.one({ key: ["slow"], execute: () => deferredGate }).defer(),
    }));

    const preloaded = await preloadDbRoute({
      db,
      params: { postId: "p1" },
      queries: composed,
    });

    expect(preloadRan).toBe(1);
    expect(preloaded.data.post).toEqual({ id: "p1", title: "Staged Post", authorId: "u1" });
    expect(preloaded.data.author).toEqual({ id: "u1", name: "Grace" });
    expect("warm" in preloaded.data).toBe(false);
    expect(preloaded.data.slow).toBeInstanceOf(Promise);

    resolveDeferred("deferred-done");
    await expect(preloaded.data.slow).resolves.toBe("deferred-done");

    // Staged DbQueryBundle via db.request(...).extend(...)
    const bundle = db
      .request(({ q, params }) => ({
        post: q.post.byId(params.postId!).as(postCard).required(),
      }))
      .extend(({ data, q }) => ({
        author: q.user.byId(data.post.authorId).as(userCard).required(),
      }));

    const bundleResult = await preloadDbRoute({
      db,
      params: { postId: "p1" },
      queries: bundle,
    });
    expect(bundleResult.data).toEqual({
      post: { id: "p1", title: "Staged Post", authorId: "u1" },
      author: { id: "u1", name: "Grace" },
    });

    // requireViews: true rejects unbound specs with DbRouteError
    await expect(
      preloadDbRoute({
        db,
        requireViews: true,
        queries: ({ q }) => ({
          rawPost: q.post.byId("p1"),
        }),
      }),
    ).rejects.toSatisfy(
      (error: unknown) => isDbRouteError(error) && /requires a view/.test(error.message),
    );

    // requireViews: true succeeds when every spec is view-bound
    const viewOnly = await preloadDbRoute({
      db,
      requireViews: true,
      queries: ({ q }) => ({
        post: q.post.byId("p1").as(postCard),
      }),
    });
    expect(viewOnly.data.post).toEqual({ id: "p1", title: "Staged Post", authorId: "u1" });
  });

  it("respects confirmed-only vs include-pending-for-debug snapshot modes", async () => {
    const schema = createSchema();
    let finishPersist!: () => void;
    const persistGate = new Promise<void>((resolve) => {
      finishPersist = resolve;
    });

    const db = createStartDbFromSchema(schema).extendActions(({ action, c }) => ({
      post: {
        optimisticRetitle: action<{ readonly id: string; readonly title: string }, void>({
          optimistic: ({ input }) => {
            c.post.update(input.id, (row) => ({ ...row, title: input.title }));
          },
          run: async () => {
            await persistGate;
          },
        }),
      },
    }));

    await db.a.post.create({
      id: "p1",
      authorId: "u1",
      title: "Confirmed Title",
      likes: 0,
      secret: "s",
    });

    const pendingSub = db.a.post.optimisticRetitle({ id: "p1", title: "Pending Optimistic" });
    await Promise.resolve();

    const confirmedOnly = await preloadDbRoute({
      db,
      queries: ({ q }) => ({ post: q.post.byId("p1") }),
    });
    expect(confirmedOnly.snapshot.collections.post).toEqual([
      expect.objectContaining({ id: "p1", title: "Confirmed Title" }),
    ]);

    const withPendingDebug = await preloadDbRoute({
      db,
      snapshot: "include-pending-for-debug",
      queries: ({ q }) => ({ post: q.post.byId("p1") }),
    });
    expect(withPendingDebug.snapshot.collections.post).toEqual([
      expect.objectContaining({ id: "p1", title: "Pending Optimistic" }),
    ]);

    finishPersist();
    await pendingSub.persisted;
  });

  it("honors AbortSignal before starting and between query stages", async () => {
    const schema = createSchema();
    const db = createStartDbFromSchema(schema);
    await db.a.post.create({
      id: "p1",
      authorId: "u1",
      title: "Abortable",
      likes: 0,
      secret: "s",
    });

    // Already aborted with custom reason
    const preAborted = new AbortController();
    preAborted.abort(new Error("request cancelled"));
    await expect(
      preloadDbRoute({
        db,
        signal: preAborted.signal,
        queries: ({ q }) => ({ post: q.post.byId("p1") }),
      }),
    ).rejects.toThrow("request cancelled");

    // Aborted with default DOMException AbortError mid-stage
    const midController = new AbortController();
    let stage2Ran = false;
    const stage1 = () => ({
      first: queryFactory.one({
        key: ["stage1"],
        execute: async () => {
          midController.abort();
          return "done";
        },
      }),
    });
    const staged = composeReactFragments(stage1, () => {
      stage2Ran = true;
      return {
        second: queryFactory.one({ key: ["stage2"], execute: async () => "never" }),
      };
    });

    await expect(
      preloadDbRoute({
        db,
        signal: midController.signal,
        queries: staged,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(stage2Ran).toBe(false);
  });
});

describe("Phase 4.3: TanStack Start server-function helpers & error serialization", () => {
  it("validates sync & async Standard Schema inputs, enforces authorize(), isolates per-request getDb, and attaches snapshots", async () => {
    const schema = createSchema();
    const tenantADb = createStartDbFromSchema(schema);
    const tenantBDb = createStartDbFromSchema(schema);
    const postCard = tenantADb.view("post", { id: true, title: true, authorId: true });

    type RequestCtx = {
      readonly db: typeof tenantADb;
      readonly role: "admin" | "guest";
    };

    const createPostAction = createDbServerAction({
      getDb: (ctx: { readonly data: unknown; readonly context?: RequestCtx }) => {
        if (!ctx.context) throw new Error("Missing request context");
        return ctx.context.db;
      },
      input: createSyncInputSchema(),
      authorize: ({ context }) => context?.role === "admin",
      includeSnapshot: true,
      handler: async ({ a, input }) => {
        const created = await a.post.create({
          id: "p_new",
          authorId: input.authorId,
          title: input.title,
          likes: 0,
          secret: "server-only",
        });
        return { id: created.id, title: created.title, normalized: input.normalized };
      },
    });

    // Validation error from Standard Schema
    await expect(
      createPostAction({
        data: { title: "   ", authorId: "u1" },
        context: { db: tenantADb, role: "admin" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isDbActionError(err) && err.message.includes("title must be a non-empty string"),
    );

    // Authorization rejection throws DbAuthError and does NOT mutate DB
    await expect(
      createPostAction({
        data: { title: "Forbidden Post", authorId: "u1" },
        context: { db: tenantADb, role: "guest" },
      }),
    ).rejects.toSatisfy((err: unknown) => isDbAuthError(err));
    expect(await tenantADb.q.post.byId("p_new").execute()).toBeUndefined();

    // Concurrent tenant isolation + confirmed-only snapshot return
    const [resA, resB] = await Promise.all([
      createPostAction({
        data: { title: "  Tenant A Post  ", authorId: "uA" },
        context: { db: tenantADb, role: "admin" },
      }),
      createPostAction({
        data: { title: "Tenant B Post", authorId: "uB" },
        context: { db: tenantBDb, role: "admin" },
      }),
    ]);

    expect(resA.data).toEqual({ id: "p_new", title: "Tenant A Post", normalized: true });
    expect(resB.data).toEqual({ id: "p_new", title: "Tenant B Post", normalized: true });
    expect(resA.snapshot.collections.post).toEqual([
      expect.objectContaining({ id: "p_new", title: "Tenant A Post" }),
    ]);
    expect(resB.snapshot.collections.post).toEqual([
      expect.objectContaining({ id: "p_new", title: "Tenant B Post" }),
    ]);

    // Async Standard Schema validator on createDbServerQuery
    const getPostQuery = createDbServerQuery({
      db: tenantADb,
      input: createAsyncInputSchema(),
      handler: async ({ q, input }) => q.post.byId(input.id).as(postCard).required().execute(),
    });

    await expect(getPostQuery({ data: { id: "bad_id" } })).rejects.toSatisfy(
      (err: unknown) => isDbActionError(err) && err.message.includes("id must start with 'p'"),
    );
    expect(await getPostQuery({ data: { id: "p_new" } })).toEqual({
      id: "p_new",
      title: "Tenant A Post",
      authorId: "uA",
    });

    // Drop-in compatibility with TanStack Start createServerFn({ method }).handler(fn)
    function mockCreateServerFn<Method extends "GET" | "POST">(_opts: { readonly method: Method }) {
      return {
        handler: <Input, Result>(
          fn: (ctx: {
            readonly data: Input;
            readonly context?: unknown;
            readonly signal?: AbortSignal;
          }) => Promise<Result>,
        ) => {
          return (call: { readonly data: Input; readonly signal?: AbortSignal }) =>
            fn({ data: call.data, signal: call.signal });
        },
      };
    }

    const startQueryFn = mockCreateServerFn({ method: "GET" }).handler(getPostQuery);
    expect(await startQueryFn({ data: { id: "p_new" } })).toEqual({
      id: "p_new",
      title: "Tenant A Post",
      authorId: "uA",
    });

    // Legacy single-function overloads remain compatible
    const legacyFn = createDbServerFn(async (n: number) => n * 2);
    const legacyHandler = createDbServerHandler(async (n: number) => n + 1);
    expect(await legacyFn(5)).toBe(10);
    expect(await legacyHandler(5)).toBe(6);
  });

  it("supports function input validators, zero-input handlers, and AbortSignal in createDbServerHandler", async () => {
    const schema = createSchema();
    const db = createStartDbFromSchema(schema);
    await db.a.post.create({ id: "p1", authorId: "u1", title: "One", likes: 0, secret: "s" });

    const countPosts = createDbServerQuery({
      db,
      handler: async ({ q }) => (await q.post.all().execute()).length,
    });
    expect(await countPosts()).toBe(1);

    const renamePost = createDbServerHandler({
      db,
      input: (raw: { readonly id: string; readonly title: string }) => ({
        id: raw.id,
        title: raw.title.toUpperCase(),
      }),
      handler: async ({ a, input }) => {
        const updated = await a.post.patch({ id: input.id, changes: { title: input.title } });
        return updated.title;
      },
    });
    expect(await renamePost({ data: { id: "p1", title: "two" } })).toBe("TWO");

    const controller = new AbortController();
    controller.abort(new Error("aborted-rpc"));
    await expect(countPosts({ data: undefined, signal: controller.signal })).rejects.toThrow(
      "aborted-rpc",
    );
  });

  it("losslessly serializes and deserializes every DB error class across JSON boundaries", () => {
    const cases: ReadonlyArray<{
      readonly error: Error;
      readonly guard: (err: unknown) => boolean;
      readonly expectedKind: string;
    }> = [
      {
        error: new DbAuthError("Not allowed", { role: "guest" }),
        guard: (e) => isDbAuthError(e) && isDbActionError(e),
        expectedKind: "DbAuthError",
      },
      {
        error: new DbNotFoundError("Post p99 not found"),
        guard: isDbNotFoundError,
        expectedKind: "DbNotFoundError",
      },
      {
        error: new DbRouteError("Route query requires a view"),
        guard: isDbRouteError,
        expectedKind: "DbRouteError",
      },
      {
        error: new DbActionError("Mutation failed", new DbNotFoundError("Inner missing row")),
        guard: isDbActionError,
        expectedKind: "DbActionError",
      },
      {
        error: new DbHydrationError("Bad snapshot", { collection: "post" }),
        guard: isDbHydrationError,
        expectedKind: "DbHydrationError",
      },
      {
        error: new DbPreloadError("Preload failed", { count: 2 }),
        guard: isDbPreloadError,
        expectedKind: "DbPreloadError",
      },
      {
        error: new DbConflictError("Version mismatch", { expected: 1, actual: 2 }),
        guard: isDbConflictError,
        expectedKind: "DbConflictError",
      },
      {
        error: new DbOfflineError("No network"),
        guard: isDbOfflineError,
        expectedKind: "DbOfflineError",
      },
    ];

    for (const testCase of cases) {
      const payload = serializeDbError(testCase.error);
      expect(isDbServerFnErrorPayload(payload)).toBe(true);
      expect(payload.kind).toBe(testCase.expectedKind);

      // Round-trip through JSON to verify zero non-JSON artifacts
      const jsonRoundTripped = JSON.parse(JSON.stringify(payload)) as unknown;
      expect(isDbServerFnErrorPayload(jsonRoundTripped)).toBe(true);
      if (!isDbServerFnErrorPayload(jsonRoundTripped)) continue;

      const restored = deserializeDbError(jsonRoundTripped);
      expect(testCase.guard(restored)).toBe(true);
      expect(restored.message).toBe(testCase.error.message);
      expect(restored.name).toBe(testCase.error.name);
    }

    // Verify nested Error cause also round-trips as a real DbNotFoundError instance!
    const nested = new DbActionError("Action failed", new DbNotFoundError("Missing entity"));
    const restoredNested = deserializeDbError(
      JSON.parse(JSON.stringify(serializeDbError(nested))),
    ) as DbActionError;
    expect(isDbActionError(restoredNested)).toBe(true);
    expect(isDbNotFoundError(restoredNested.cause)).toBe(true);
    expect((restoredNested.cause as DbNotFoundError).message).toBe("Missing entity");

    // Non-DB Error and primitive fallback
    const customErr = new TypeError("bad type");
    const restoredCustom = deserializeDbError(
      JSON.parse(JSON.stringify(serializeDbError(customErr))),
    );
    expect(restoredCustom).toBeInstanceOf(Error);
    expect(restoredCustom.name).toBe("TypeError");
    expect(restoredCustom.message).toBe("bad type");

    const fromString = deserializeDbError(serializeDbError("raw failure"));
    expect(fromString).toBeInstanceOf(Error);
    expect(fromString.message).toBe("raw failure");
  });
});

describe("Phase 4.3: React & Solid typed $param route builders & router options", () => {
  it("supports typed $param paths, validateSearch, beforeLoad, loaderDeps, and typed build() on React", async () => {
    const schema = createSchema();
    const db = createStartDbFromSchema(schema);
    await db.a.post.create({ id: "p1", authorId: "u1", title: "Post 1", likes: 0, secret: "s" });
    await db.a.comment.create({ id: "c1", postId: "p1", body: "First comment" });

    const createDbFileRoute = createReactFileRouteFactory({ db });
    const searchValidator = (search: Record<string, unknown>) => ({
      highlight: Boolean(search.highlight),
    });
    const beforeLoad = ({
      params,
    }: {
      readonly params: { readonly postId: string; readonly commentId: string };
    }) => ({
      target: `${params.postId}:${params.commentId}`,
    });
    const loaderDeps = ({ search }: { readonly search: Record<string, unknown> }) => ({
      highlight: search.highlight,
    });

    const routeBuilder = createDbFileRoute("/posts/$postId/comments/$commentId")
      .validateSearch(searchValidator)
      .beforeLoad(beforeLoad)
      .loaderDeps(loaderDeps)
      .queries(({ params, q }) => ({
        post: q.post.byId(params.postId).required(),
        comment: q.comment.byId(params.commentId).required(),
      }));

    const loaded = await routeBuilder.load({ params: { postId: "p1", commentId: "c1" } });
    expect(loaded.post.title).toBe("Post 1");
    expect(loaded.comment.body).toBe("First comment");

    const built = routeBuilder.build();
    expect(built.options.validateSearch).toBe(searchValidator);
    expect(built.options.beforeLoad).toBe(beforeLoad);
    expect(built.options.loaderDeps).toBe(loaderDeps);

    const viaLoader = await built.options.loader({
      params: { postId: "p1", commentId: "c1" },
      context: {},
    });
    expect(viaLoader).toMatchObject({
      post: { id: "p1", title: "Post 1" },
      comment: { id: "c1", body: "First comment" },
    });
  });

  it("supports typed $param paths, validateSearch, beforeLoad, loaderDeps, and typed build() on Solid", async () => {
    const schema = createSchema();
    const db = createStartDbFromSchema(schema);
    await db.a.post.create({
      id: "p1",
      authorId: "u1",
      title: "Solid Post",
      likes: 0,
      secret: "s",
    });
    await db.a.comment.create({ id: "c1", postId: "p1", body: "Solid comment" });

    const createDbFileRoute = createSolidFileRouteFactory({ db });
    const searchSchema: StandardSchemaV1<unknown, { readonly sort: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (v) => {
          const sort = (v as { sort?: unknown })?.sort;
          return { value: { sort: typeof sort === "string" ? sort : "asc" } };
        },
      },
    };
    const beforeLoad = ({
      params,
    }: {
      readonly params: { readonly postId: string; readonly commentId: string };
    }) => ({
      pair: `${params.postId}/${params.commentId}`,
    });
    const loaderDeps = ({ search }: { readonly search: Record<string, unknown> }) => ({
      sort: search.sort,
    });

    const postStage = createDbFileRoute.fragment(({ params, q }) => ({
      post: q.post.byId(params.postId!).required(),
    }));
    const commentStage = createDbFileRoute.fragment(({ params, q }) => ({
      comment: q.comment.byId(params.commentId!).required(),
    }));

    const routeBuilder = createDbFileRoute("/posts/$postId/comments/$commentId")
      .validateSearch(searchSchema)
      .beforeLoad(beforeLoad)
      .loaderDeps(loaderDeps)
      .queries(composeSolidFragments(postStage, commentStage));

    const loaded = await routeBuilder.load({ params: { postId: "p1", commentId: "c1" } });
    expect(loaded.post.title).toBe("Solid Post");
    expect(loaded.comment.body).toBe("Solid comment");

    const built = routeBuilder.build();
    expect(built.options.validateSearch).toBe(searchSchema);
    expect(built.options.beforeLoad).toBe(beforeLoad);
    expect(built.options.loaderDeps).toBe(loaderDeps);

    const viaLoader = await built.options.loader({
      params: { postId: "p1", commentId: "c1" },
      context: {},
    });
    expect(viaLoader).toMatchObject({
      post: { id: "p1", title: "Solid Post" },
      comment: { id: "c1", body: "Solid comment" },
    });
  });
});
