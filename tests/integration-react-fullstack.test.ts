import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { act, createElement, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { createCollection } from "@tanstack/db";
import { QueryClient } from "@tanstack/query-core";
import {
  createInfiniteQuery,
  createStartDbFromSchema,
  dehydrateDb,
  hydrateDb,
  isDbActionError,
  isDbAuthError,
  queryFactory,
} from "../src/index.ts";
import { DbDevtools } from "../src/devtools-react.ts";
import { localStorageCollection } from "../src/local-storage-collection.ts";
import { paginatedCollectionOptions } from "../src/pagination.ts";
import { queryCollection } from "../src/query-collection.ts";
import {
  composeDbRouteFragments,
  createDbFileRouteFactory,
  DbProvider,
  useDb,
  useDbLiveInfiniteSuspenseQuery,
  useDbLiveQuery,
  useDbPending,
  useDbStatus,
  useDbSubmissions,
  useListView,
  useRefetchPaginated,
  type DbRouteLoaderPayload,
} from "../src/react.ts";
import { defineDbSchema, entity, passthrough, type StandardSchemaV1 } from "../src/schema.ts";
import {
  createDbServerAction,
  createDbServerQuery,
  deserializeDbError,
  isDbServerFnErrorPayload,
  preloadDbRoute,
  serializeDbError,
} from "../src/server.ts";
import { waitFor } from "../src/testing.ts";

interface User {
  readonly id: string;
  readonly name: string;
}

interface RawPostInput {
  readonly id: string;
  readonly authorId: string;
  readonly title: string;
  readonly likes: number;
  readonly secretNote: string;
}

interface Post {
  readonly id: string;
  readonly authorId: string;
  readonly title: string;
  readonly likes: number;
  readonly secretNote: string;
}

interface Comment {
  readonly id: string;
  readonly postId: string;
  readonly body: string;
}

function createTrimmingPostSchema(): StandardSchemaV1<RawPostInput, Post> {
  return {
    "~standard": {
      version: 1,
      vendor: "integration-test",
      validate: (raw) => {
        if (typeof raw !== "object" || raw === null) {
          return { issues: [{ message: "Post must be an object." }] };
        }
        const record = raw as Record<string, unknown>;
        if (typeof record.id !== "string" || record.id.length === 0) {
          return { issues: [{ message: "Post id must be a non-empty string." }] };
        }
        if (typeof record.authorId !== "string" || record.authorId.length === 0) {
          return { issues: [{ message: "Post authorId must be a non-empty string." }] };
        }
        if (typeof record.title !== "string" || record.title.trim().length === 0) {
          return { issues: [{ message: "Post title must be a non-empty string." }] };
        }
        if (typeof record.likes !== "number" || !Number.isFinite(record.likes)) {
          return { issues: [{ message: "Post likes must be a finite number." }] };
        }
        if (typeof record.secretNote !== "string") {
          return { issues: [{ message: "Post secretNote must be a string." }] };
        }
        return {
          value: {
            id: record.id,
            authorId: record.authorId,
            title: record.title.trim(),
            likes: record.likes,
            secretNote: record.secretNote,
          },
        };
      },
      types: undefined as unknown as {
        readonly input: RawPostInput;
        readonly output: Post;
      },
    },
  };
}

function createBlogSchema() {
  return defineDbSchema({
    entities: {
      user: entity(passthrough<User>(), { key: "id" }),
      post: entity(createTrimmingPostSchema(), {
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

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createNoOpStorageEventApi() {
  return {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

describe("React 19 + TanStack Start React full-stack integration", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      // Preserve visibility for any genuine unexpected errors while letting afterEach assert zero act() warnings.
      process.stderr.write(`${args.map(String).join(" ")}\n`);
    });
  });

  afterEach(() => {
    const errorCalls: Array<string> = consoleErrorSpy.mock.calls.map(
      (args: ReadonlyArray<unknown>) => args.map(String).join(" "),
    );
    consoleErrorSpy.mockRestore();
    const actWarnings = errorCalls.filter((msg) => /act\(\.\.\.\)|not wrapped in act/i.test(msg));
    expect(actWarnings, `Unexpected React act() warnings: ${actWarnings.join(" | ")}`).toEqual([]);
  });

  it("1. Full SSR -> Route Hydration -> Optimistic Action -> Live Nested View -> Devtools Flow", async () => {
    const schema = createBlogSchema();

    // Server DB with a deferred optimistic write to prove confirmed-only snapshot isolation
    const serverOptimisticGate = createDeferred<void>();
    const serverDb = createStartDbFromSchema(schema).extendActions(({ action, c }) => ({
      post: {
        optimisticRetitle: action<{ readonly id: string; readonly title: string }, void>({
          optimistic: ({ input }) => {
            c.post.update(input.id, (row) => ({ ...row, title: input.title }));
          },
          run: async () => {
            await serverOptimisticGate.promise;
          },
        }),
      },
    }));

    // Seed initial confirmed server data (post title has leading/trailing whitespace trimmed by Standard Schema)
    await serverDb.a.user.create({ id: "u1", name: "Ada Lovelace" });
    const createdPost = await serverDb.a.post.create({
      id: "p1",
      authorId: "u1",
      title: "   Analytical Engine Notes   ",
      likes: 2,
      secretNote: "TOP-SECRET-SERVER-NOTE",
    });
    expect(createdPost.title).toBe("Analytical Engine Notes");
    await serverDb.a.comment.create({
      id: "c1",
      postId: "p1",
      body: "Brilliant writeup!",
    });

    // Trigger an in-flight uncommitted optimistic write on serverDb
    const uncommittedServerSub = serverDb.a.post.optimisticRetitle({
      id: "p1",
      title: "UNCOMMITTED-OPTIMISTIC-DRAFT",
    });
    await waitFor(
      () => serverDb.collections.post.get("p1")?.title === "UNCOMMITTED-OPTIMISTIC-DRAFT",
    );

    // Define nested views
    const UserCardView = serverDb.view("user", { id: true, name: true });
    const CommentCardView = serverDb.view("comment", { id: true, body: true });
    const PostDetailView = serverDb.view("post", {
      id: true,
      title: true,
      likes: true,
      author: UserCardView,
      comments: CommentCardView,
    });
    const PostSummaryView = serverDb.view("post", { id: true, title: true });

    // Real server action with `authorize` returning false to test wire error serialization & rollback
    const serverRestrictedDelete = createDbServerAction({
      db: serverDb,
      input: (raw: { readonly id: string }) => raw,
      authorize: async () => false,
      handler: async ({ a, input }) => {
        await a.post.delete({ id: input.id });
        return { deletedId: input.id };
      },
    });

    // Controllable gate for client optimistic `like` action
    const likeGate = createDeferred<number>();

    const buildClientDb = () =>
      createStartDbFromSchema(schema).extendActions(({ action, c }) => ({
        post: {
          like: action<{ readonly id: string }, number>({
            optimistic: ({ input }) => {
              c.post.update(input.id, (row) => ({ ...row, likes: row.likes + 1 }));
            },
            run: async () => likeGate.promise,
          }),
          restrictedDelete: action<{ readonly id: string }, { readonly deletedId: string }>({
            optimistic: ({ input }) => {
              c.post.delete(input.id);
            },
            run: async ({ input }) => {
              try {
                return await serverRestrictedDelete({ data: input });
              } catch (serverError) {
                // Simulate TanStack Start server-function wire boundary
                const serialized = serializeDbError(serverError);
                const wirePayload: unknown = JSON.parse(JSON.stringify(serialized));
                expect(isDbServerFnErrorPayload(wirePayload)).toBe(true);
                if (!isDbServerFnErrorPayload(wirePayload)) {
                  throw serverError;
                }
                throw deserializeDbError(wirePayload);
              }
            },
          }),
        },
      }));

    const clientDb = buildClientDb();

    // Shared route factory: server loader runs on serverDb, client render runs inside <DbProvider db={clientDb}>
    let lastFailedError: unknown;
    const createDbFileRoute = createDbFileRouteFactory({
      db: clientDb,
      getClient: (ctx) => (ctx as { readonly db?: typeof clientDb } | undefined)?.db ?? clientDb,
      defaults: {
        hydrate: "route",
        snapshot: "confirmed-only",
      },
    });

    const routeBuilder = createDbFileRoute("/posts/$postId")
      .views(({ params, q }) => ({
        post: q.post.byId(params.postId).as(PostDetailView).required(),
      }))
      .views(({ data, q }) => ({
        authorPosts: q.post.byAuthor(data.post.author!.id).as(PostSummaryView),
      }))
      .actions(({ a, data }) => ({
        likePost: a.post.like.with({ id: data.post.id }),
        addComment: a.comment.create,
        restrictedDelete: a.post.restrictedDelete.with({ id: data.post.id }),
      }))
      .component(function PostDetailRoute({ post: initialPost, authorPosts, actions }) {
        const db = useDb<typeof clientDb>();
        const livePost = useDbLiveQuery(db.q.post.byId(initialPost.id).as(PostDetailView));
        const pending = useDbPending<typeof clientDb>();
        const submissions = useDbSubmissions<typeof clientDb>();

        const displayPost = livePost ?? initialPost;
        const likeSubmission = submissions.latest("post.like");
        const deleteSubmission = submissions.latest("post.restrictedDelete");

        return createElement(
          "main",
          { "data-testid": "post-route" },
          createElement("h1", { "data-testid": "post-title" }, displayPost.title),
          createElement("span", { "data-testid": "post-likes" }, String(displayPost.likes)),
          createElement(
            "span",
            { "data-testid": "post-author" },
            displayPost.author?.name ?? "Unknown",
          ),
          createElement("span", { "data-testid": "author-post-count" }, String(authorPosts.length)),
          createElement("span", { "data-testid": "pending-any" }, pending.any() ? "true" : "false"),
          createElement(
            "span",
            { "data-testid": "pending-like" },
            pending.action("post.like") ? "true" : "false",
          ),
          createElement(
            "span",
            { "data-testid": "like-submission-status" },
            likeSubmission?.status ?? "none",
          ),
          createElement(
            "span",
            { "data-testid": "delete-submission-status" },
            deleteSubmission?.status ?? "none",
          ),
          createElement(
            "ul",
            { "data-testid": "comment-list" },
            ...displayPost.comments.map((c) =>
              createElement("li", { key: c.id, "data-testid": `comment-${c.id}` }, c.body),
            ),
          ),
          createElement(
            "button",
            {
              type: "button",
              "data-testid": "btn-like",
              onClick: () => {
                void actions.likePost({});
              },
            },
            "Like",
          ),
          createElement(
            "button",
            {
              type: "button",
              "data-testid": "btn-add-comment",
              onClick: () => {
                void actions.addComment({
                  id: "c2",
                  postId: initialPost.id,
                  body: "Second live comment",
                });
              },
            },
            "Add Comment",
          ),
          createElement(
            "button",
            {
              type: "button",
              "data-testid": "btn-restricted-delete",
              onClick: () => {
                void actions.restrictedDelete({}).result.catch((err: unknown) => {
                  lastFailedError = err;
                });
              },
            },
            "Delete",
          ),
        );
      });

    const builtRoute = routeBuilder.build();

    // Run SSR loader against serverDb while uncommitted optimistic write is STILL in flight
    const ssrPayload = (await builtRoute.options.loader({
      params: { postId: "p1" },
      context: { db: serverDb as unknown as typeof clientDb },
    })) as DbRouteLoaderPayload;

    // 1) Snapshot MUST contain ONLY confirmed state (never leaks uncommitted optimistic write)
    expect(ssrPayload.snapshot.collections.post).toEqual([
      {
        id: "p1",
        authorId: "u1",
        title: "Analytical Engine Notes",
        likes: 2,
        secretNote: "TOP-SECRET-SERVER-NOTE",
      },
    ]);
    expect(ssrPayload.snapshot.collections.user).toEqual([{ id: "u1", name: "Ada Lovelace" }]);
    expect(ssrPayload.snapshot.collections.comment).toEqual([
      { id: "c1", postId: "p1", body: "Brilliant writeup!" },
    ]);

    // 2) View result hides `secretNote`
    const ssrPost = ssrPayload.data.post as Record<string, unknown>;
    expect("secretNote" in ssrPost).toBe(false);
    expect(ssrPost.author).toEqual({ id: "u1", name: "Ada Lovelace" });
    expect(ssrPost.comments).toEqual([{ id: "c1", body: "Brilliant writeup!" }]);

    // Cleanly settle the server-side deferred optimistic action now that SSR snapshot is captured
    serverOptimisticGate.resolve();
    await uncommittedServerSub.persisted;

    // Fresh client DB must start completely empty before mount
    expect(await clientDb.q.post.byId("p1").execute()).toBeUndefined();
    expect(await clientDb.q.user.byId("u1").execute()).toBeUndefined();
    expect(await clientDb.q.comment.byId("c1").execute()).toBeUndefined();

    // Wire SSR payload to built route and render inside <StrictMode> + <DbProvider> + <DbDevtools />
    (builtRoute as { useLoaderData: () => DbRouteLoaderPayload }).useLoaderData = () => ssrPayload;
    const RouteComponent = builtRoute.options.component!;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(
            StrictMode,
            null,
            createElement(
              DbProvider,
              { db: clientDb },
              createElement(RouteComponent),
              createElement(DbDevtools, { initialOpen: true, position: "inline" }),
            ),
          ),
        );
      });

      // Wait for live nested view subscription to settle on hydrated client DB
      await waitFor(
        () =>
          container.querySelector('[data-testid="post-title"]')?.textContent ===
          "Analytical Engine Notes",
      );

      // Client DB was automatically hydrated idempotently (even under <StrictMode> double render)
      expect(await clientDb.q.post.byId("p1").execute()).toEqual({
        id: "p1",
        authorId: "u1",
        title: "Analytical Engine Notes",
        likes: 2,
        secretNote: "TOP-SECRET-SERVER-NOTE",
      });
      expect(container.querySelector('[data-testid="post-likes"]')?.textContent).toBe("2");
      expect(container.querySelector('[data-testid="post-author"]')?.textContent).toBe(
        "Ada Lovelace",
      );
      expect(container.querySelector('[data-testid="author-post-count"]')?.textContent).toBe("1");
      expect(container.querySelector('[data-testid="comment-c1"]')?.textContent).toBe(
        "Brilliant writeup!",
      );
      expect(container.querySelector('[data-testid="post-route"]')?.textContent).not.toContain(
        "TOP-SECRET-SERVER-NOTE",
      );
      expect(container.querySelector('[data-testid="pending-any"]')?.textContent).toBe("false");
      expect(container.querySelector('[data-testid="pending-like"]')?.textContent).toBe("false");
      expect(container.querySelector('[data-testid="like-submission-status"]')?.textContent).toBe(
        "none",
      );

      // <DbDevtools initialOpen={true} /> renders live collection counts
      const devtoolsPanel = container.querySelector('[data-testid="db-devtools-panel"]');
      expect(devtoolsPanel).not.toBeNull();
      expect(
        container.querySelector('[data-testid="db-devtools-collection-user"]')?.textContent,
      ).toContain("1 row (1 confirmed)");
      expect(
        container.querySelector('[data-testid="db-devtools-collection-post"]')?.textContent,
      ).toContain("1 row (1 confirmed)");
      expect(
        container.querySelector('[data-testid="db-devtools-collection-comment"]')?.textContent,
      ).toContain("1 row (1 confirmed)");

      // Trigger optimistic `like` action -> verify pending: false -> true -> false, live likes, and submissions
      const likeBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-like"]')!;
      await act(async () => {
        likeBtn.click();
      });

      await waitFor(
        () =>
          container.querySelector('[data-testid="post-likes"]')?.textContent === "3" &&
          container.querySelector('[data-testid="pending-any"]')?.textContent === "true" &&
          container.querySelector('[data-testid="pending-like"]')?.textContent === "true",
      );
      expect(
        ["pending", "persisting"].includes(
          container.querySelector('[data-testid="like-submission-status"]')?.textContent ?? "",
        ),
      ).toBe(true);
      expect(container.querySelector('[data-testid="db-devtools-toggle"]')?.textContent).toContain(
        "1 pending",
      );

      // Resolve the optimistic `like` action -> pending returns to false and status is completed
      await act(async () => {
        likeGate.resolve(3);
        await Promise.resolve();
      });

      await waitFor(
        () =>
          container.querySelector('[data-testid="pending-any"]')?.textContent === "false" &&
          container.querySelector('[data-testid="pending-like"]')?.textContent === "false" &&
          container.querySelector('[data-testid="like-submission-status"]')?.textContent ===
            "completed",
      );
      expect(container.querySelector('[data-testid="post-likes"]')?.textContent).toBe("3");
      expect(container.querySelector('[data-testid="db-devtools-toggle"]')?.textContent).toContain(
        "0 pending",
      );

      // Insert a new comment -> BOTH nested live view AND <DbDevtools /> update reactively
      const addCommentBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="btn-add-comment"]',
      )!;
      await act(async () => {
        addCommentBtn.click();
      });

      await waitFor(
        () =>
          container.querySelector('[data-testid="comment-c2"]')?.textContent ===
            "Second live comment" &&
          (
            container.querySelector('[data-testid="db-devtools-collection-comment"]')
              ?.textContent ?? ""
          ).includes("2 rows (2 confirmed)"),
      );
      expect(container.querySelectorAll('[data-testid="comment-list"] li')).toHaveLength(2);

      // Trigger failing optimistic action backed by createDbServerAction (authorize: false)
      const deleteBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="btn-restricted-delete"]',
      )!;
      await act(async () => {
        deleteBtn.click();
      });

      await waitFor(
        () =>
          lastFailedError !== undefined &&
          container.querySelector('[data-testid="delete-submission-status"]')?.textContent ===
            "failed" &&
          container.querySelector('[data-testid="pending-any"]')?.textContent === "false",
      );

      // Error preserved exact DbAuthError & DbActionError identity across wire serialization
      expect(isDbAuthError(lastFailedError)).toBe(true);
      expect(isDbActionError(lastFailedError)).toBe(true);

      // Optimistic delete rolled back cleanly in BOTH DB and live DOM
      expect(await clientDb.q.post.byId("p1").execute()).toMatchObject({
        id: "p1",
        title: "Analytical Engine Notes",
        likes: 3,
      });
      expect(container.querySelector('[data-testid="post-title"]')?.textContent).toBe(
        "Analytical Engine Notes",
      );
      expect(container.querySelector('[data-testid="post-likes"]')?.textContent).toBe("3");
      expect(
        container.querySelector('[data-testid="db-devtools-collection-post"]')?.textContent,
      ).toContain("1 row (1 confirmed)");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("2. Concurrent Multi-Tenant SSR Isolation + <StrictMode> <Suspense> Infinite Feed", async () => {
    type FeedPost = {
      readonly id: string;
      readonly page: number;
      readonly title: string;
      readonly tenant: string;
    };

    const feedSchema = defineDbSchema({
      entities: {
        post: entity(passthrough<FeedPost>(), {
          key: "id",
          indexes: ["page"],
        }),
      },
    });

    // Two distinct tenant DBs where Tenant A's query resolves AFTER Tenant B's
    const tenantAGate = createDeferred<ReadonlyArray<FeedPost>>();
    const tenantBGate = createDeferred<ReadonlyArray<FeedPost>>();
    const tenantADeferredNote = createDeferred<string>();
    const tenantBDeferredNote = createDeferred<string>();

    const tenantADb = createStartDbFromSchema(feedSchema, {
      collections: () => ({
        post: queryCollection<FeedPost>("post", {
          queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
          queryKey: ["tenant-a", "posts"],
          queryFn: () => tenantAGate.promise,
        }),
      }),
    });

    const tenantBDb = createStartDbFromSchema(feedSchema, {
      collections: () => ({
        post: queryCollection<FeedPost>("post", {
          queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
          queryKey: ["tenant-b", "posts"],
          queryFn: () => tenantBGate.promise,
        }),
      }),
    });

    type TenantRouteContext = { readonly db: typeof tenantADb; readonly tenantId: "A" | "B" };

    const createTenantRoute = createDbFileRouteFactory({
      db: tenantADb,
      getClient: (ctx) => (ctx as TenantRouteContext).db,
      defaults: { hydrate: "route", snapshot: "confirmed-only" },
    });

    const tenantRouteBuilder = createTenantRoute("/tenants/$postId")
      .queries(({ params, q }) => ({
        post: q.post.byId(params.postId).required(),
        deferredNote: queryFactory
          .one({
            key: ["deferred-note", params.postId],
            execute: async () => {
              const post = await q.post.byId(params.postId).execute();
              return post?.tenant === "A"
                ? tenantADeferredNote.promise
                : tenantBDeferredNote.promise;
            },
          })
          .defer(),
      }))
      .component(function TenantStatusReader({ post, status }) {
        function ChildStatusReader() {
          const ctxStatus = useDbStatus();
          return createElement(
            "span",
            { "data-testid": "ctx-deferred-loading" },
            String(ctxStatus.deferred.deferredNote?.isLoading),
          );
        }
        return createElement(
          "div",
          { "data-testid": `tenant-${post.tenant}` },
          `${post.title}|propDeferredLoading=${String(status.deferred.deferredNote?.isLoading)}|ctxDeferredLoading=`,
          createElement(ChildStatusReader),
        );
      });

    const builtTenantRoute = tenantRouteBuilder.build();

    // Launch overlapping SSR loaders for Tenant A and Tenant B
    let tenantAResolved = false;
    const loadAPromise = builtTenantRoute.options
      .loader({
        params: { postId: "p1" },
        context: { db: tenantADb, tenantId: "A" } satisfies TenantRouteContext,
      })
      .then((res) => {
        tenantAResolved = true;
        return res as DbRouteLoaderPayload;
      });

    const loadBPromise = builtTenantRoute.options.loader({
      params: { postId: "p1" },
      context: { db: tenantBDb, tenantId: "B" } satisfies TenantRouteContext,
    }) as Promise<DbRouteLoaderPayload>;

    // Resolve Tenant B FIRST while Tenant A is still blocked
    tenantBGate.resolve([{ id: "p1", page: 0, title: "Tenant B Exclusive", tenant: "B" }]);
    tenantBDeferredNote.resolve("B-deferred-ready");

    const payloadB = await loadBPromise;
    await (payloadB.data.deferredNote as Promise<string>);
    expect(tenantAResolved).toBe(false);

    // Now resolve Tenant A's main query (leaving Tenant A's deferred note pending!)
    tenantAGate.resolve([{ id: "p1", page: 0, title: "Tenant A Exclusive", tenant: "A" }]);
    const payloadA = await loadAPromise;

    // Assert zero cross-tenant data or snapshot leakage
    expect(payloadA.data.post).toEqual({
      id: "p1",
      page: 0,
      title: "Tenant A Exclusive",
      tenant: "A",
    });
    expect(payloadB.data.post).toEqual({
      id: "p1",
      page: 0,
      title: "Tenant B Exclusive",
      tenant: "B",
    });
    expect(payloadA.snapshot.collections.post).toEqual([
      { id: "p1", page: 0, title: "Tenant A Exclusive", tenant: "A" },
    ]);
    expect(payloadB.snapshot.collections.post).toEqual([
      { id: "p1", page: 0, title: "Tenant B Exclusive", tenant: "B" },
    ]);

    // Verify per-request deferred status is isolated (Tenant B finished, Tenant A still loading)
    const statusContainer = document.createElement("div");
    const statusRoot = createRoot(statusContainer);
    const TenantComponent = builtTenantRoute.options.component!;
    try {
      (builtTenantRoute as { useLoaderData: () => DbRouteLoaderPayload }).useLoaderData = () =>
        payloadB;
      await act(async () => {
        statusRoot.render(createElement(TenantComponent));
      });
      expect(statusContainer.textContent).toBe(
        "Tenant B Exclusive|propDeferredLoading=false|ctxDeferredLoading=false",
      );

      (builtTenantRoute as { useLoaderData: () => DbRouteLoaderPayload }).useLoaderData = () =>
        payloadA;
      await act(async () => {
        statusRoot.render(createElement(TenantComponent));
      });
      expect(statusContainer.textContent).toBe(
        "Tenant A Exclusive|propDeferredLoading=true|ctxDeferredLoading=true",
      );

      tenantADeferredNote.resolve("A-deferred-ready");
      await expect(payloadA.data.deferredNote as Promise<string>).resolves.toBe("A-deferred-ready");
    } finally {
      await act(async () => {
        statusRoot.unmount();
      });
    }

    // Now test <StrictMode> + <Suspense fallback="Loading feed..."> + useDbLiveInfiniteSuspenseQuery
    let feedServerPosts: Array<FeedPost> = [
      { id: "fp1", page: 0, title: "Page 1 - Alpha", tenant: "feed" },
      { id: "fp2", page: 0, title: "Page 1 - Beta", tenant: "feed" },
      { id: "fp3", page: 1, title: "Page 2 - Gamma", tenant: "feed" },
      { id: "fp4", page: 1, title: "Page 2 - Delta", tenant: "feed" },
    ];
    const feedInitialGate = createDeferred<void>();
    let initialFeedReleased = false;
    const feedDb = createStartDbFromSchema(feedSchema, {
      collections: () => ({
        post: queryCollection<FeedPost>("post", {
          queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
          queryKey: ["infinite-feed-posts"],
          queryFn: async () => {
            if (!initialFeedReleased) {
              await feedInitialGate.promise;
              initialFeedReleased = true;
            }
            return feedServerPosts.map((p) => ({ ...p }));
          },
          mutations: {
            update: async (updates) => {
              for (const u of updates) {
                feedServerPosts = feedServerPosts.map((row) =>
                  row.id === u.id ? { ...row, ...u.changes } : row,
                );
              }
            },
          },
        }),
      }),
    });

    const infiniteFeedSpec = createInfiniteQuery({
      pageSpec: (page: number) => feedDb.q.post.byPage(page),
      initialPageParam: 0,
      getNextPageParam: (_lastPage, allPages) =>
        allPages.length < 2 ? allPages.length : undefined,
    });

    function InfiniteFeed() {
      const { pages, hasNextPage, loadMore } = useDbLiveInfiniteSuspenseQuery(infiniteFeedSpec);
      const items = pages.flat();
      return createElement(
        "section",
        { "data-testid": "infinite-feed" },
        createElement(
          "ul",
          { "data-testid": "feed-items" },
          ...items.map((item) =>
            createElement("li", { key: item.id, "data-testid": `feed-${item.id}` }, item.title),
          ),
        ),
        hasNextPage
          ? createElement(
              "button",
              {
                type: "button",
                "data-testid": "btn-load-more",
                onClick: () => loadMore(),
              },
              "Load More",
            )
          : createElement("span", { "data-testid": "feed-end" }, "No more posts"),
      );
    }

    const feedContainer = document.createElement("div");
    document.body.appendChild(feedContainer);
    const feedRoot = createRoot(feedContainer);

    try {
      await act(async () => {
        feedRoot.render(
          createElement(
            StrictMode,
            null,
            createElement(
              Suspense,
              {
                fallback: createElement(
                  "div",
                  { "data-testid": "feed-fallback" },
                  "Loading feed...",
                ),
              },
              createElement(InfiniteFeed),
            ),
          ),
        );
      });

      // Fallback MUST display while page 1 is loading
      expect(feedContainer.querySelector('[data-testid="feed-fallback"]')?.textContent).toBe(
        "Loading feed...",
      );

      // Resolve initial server fetch with 2 pages of posts
      await act(async () => {
        feedInitialGate.resolve();
      });

      await waitFor(
        () =>
          feedContainer.querySelector('[data-testid="feed-fp1"]')?.textContent ===
            "Page 1 - Alpha" &&
          feedContainer.querySelector('[data-testid="feed-fp2"]')?.textContent === "Page 1 - Beta",
      );
      expect(feedContainer.querySelector('[data-testid="feed-fp3"]')).toBeNull();
      expect(feedContainer.querySelector('[data-testid="btn-load-more"]')).not.toBeNull();

      // Click "Load More" to append page 2
      const loadMoreBtn = feedContainer.querySelector<HTMLButtonElement>(
        '[data-testid="btn-load-more"]',
      )!;
      await act(async () => {
        loadMoreBtn.click();
      });

      await waitFor(
        () =>
          feedContainer.querySelector('[data-testid="feed-fp3"]')?.textContent ===
            "Page 2 - Gamma" &&
          feedContainer.querySelector('[data-testid="feed-fp4"]')?.textContent ===
            "Page 2 - Delta" &&
          feedContainer.querySelector('[data-testid="feed-end"]')?.textContent === "No more posts",
      );

      // Mutate a post on page 2 and verify live DOM updates automatically!
      await act(async () => {
        await feedDb.a.post.patch({
          id: "fp3",
          changes: { title: "Page 2 - Gamma (Edited Live)" },
        });
      });

      await waitFor(
        () =>
          feedContainer.querySelector('[data-testid="feed-fp3"]')?.textContent ===
          "Page 2 - Gamma (Edited Live)",
      );
    } finally {
      await act(async () => {
        feedRoot.unmount();
      });
      infiniteFeedSpec.dispose();
      feedContainer.remove();
    }
  });

  it("3. Multi-Adapter Persistence (queryCollection + localStorageCollection + paginatedCollectionOptions + useListView)", async () => {
    type AdapterPost = {
      readonly id: string;
      readonly cursor: number;
      readonly title: string;
      readonly secretNote: string;
    };

    type DraftItem = {
      readonly id: string;
      readonly body: string;
    };

    type UserPref = {
      readonly id: string;
      readonly theme: "light" | "dark";
      readonly filter: string;
    };

    const multiSchema = defineDbSchema({
      entities: {
        post: entity(passthrough<AdapterPost>(), { key: "id" }),
        draft: entity(passthrough<DraftItem>(), { key: "id" }),
        pref: entity(passthrough<UserPref>(), { key: "id" }),
      },
    });

    const storageKey = "integration.react.prefs";
    const freshStorageKey = "integration.react.prefs.fresh";
    localStorage.removeItem(storageKey);
    localStorage.removeItem(freshStorageKey);

    // Server backing store for queryCollection (post auto-refetches; draft opts out with { refetch: false })
    let serverPosts: Array<AdapterPost> = [
      { id: "p1", cursor: 1, title: "First Server Post", secretNote: "HIDDEN-1" },
      { id: "p2", cursor: 2, title: "Second Server Post", secretNote: "HIDDEN-2" },
    ];
    let serverDrafts: Array<DraftItem> = [{ id: "d1", body: "Initial Draft" }];

    const postListSpy = vi.fn(
      async (): Promise<ReadonlyArray<AdapterPost>> => serverPosts.map((p) => ({ ...p })),
    );
    const draftListSpy = vi.fn(
      async (): Promise<ReadonlyArray<DraftItem>> => serverDrafts.map((d) => ({ ...d })),
    );

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const db = createStartDbFromSchema(multiSchema, {
      collections: () => ({
        post: queryCollection<AdapterPost>("post", {
          queryClient,
          queryKey: ["multi", "posts"],
          queryFn: postListSpy,
          mutations: {
            update: async (updates) => {
              for (const u of updates) {
                serverPosts = serverPosts.map((row) =>
                  row.id === u.id
                    ? { ...row, ...u.changes, title: `${u.changes.title ?? row.title} [confirmed]` }
                    : row,
                );
              }
            },
          },
        }),
        draft: queryCollection<DraftItem>("draft", {
          queryClient,
          queryKey: ["multi", "drafts"],
          queryFn: draftListSpy,
          mutations: {
            update: async (updates) => {
              for (const u of updates) {
                serverDrafts = serverDrafts.map((row) =>
                  row.id === u.id ? { ...row, ...u.changes } : row,
                );
              }
              return { refetch: false };
            },
          },
        }),
        pref: localStorageCollection<UserPref>("pref", {
          storageKey,
          storageEventApi: createNoOpStorageEventApi(),
        }),
      }),
    });

    await db.collections.post.engine!.preload();
    await db.collections.draft.engine!.preload();

    // 1) queryCollection: mutations.update triggers automatic refetch & pulls server-confirmed data
    const postCallsBefore = postListSpy.mock.calls.length;
    await db.a.post.patch({ id: "p1", changes: { title: "Edited Post" } });
    expect(postListSpy.mock.calls.length).toBeGreaterThan(postCallsBefore);
    expect(await db.q.post.byId("p1").execute()).toEqual({
      id: "p1",
      cursor: 1,
      title: "Edited Post [confirmed]",
      secretNote: "HIDDEN-1",
    });

    // 2) queryCollection: { refetch: false } skips automatic refetch (server store updated, queryFn NOT re-invoked)
    const draftCallsBefore = draftListSpy.mock.calls.length;
    await db.a.draft.patch({ id: "d1", changes: { body: "Updated Draft Without Refetch" } });
    expect(draftListSpy.mock.calls.length).toBe(draftCallsBefore);
    expect(serverDrafts).toEqual([{ id: "d1", body: "Updated Draft Without Refetch" }]);
    // Because refetch was skipped, local confirmed cache still holds the prior queryFn result until explicitly refetched
    expect(await db.q.draft.byId("d1").execute()).toEqual({
      id: "d1",
      body: "Initial Draft",
    });

    // 3) localStorageCollection persists theme/filter state into real localStorage
    await db.a.pref.create({ id: "ui", theme: "dark", filter: "published" });
    await db.a.pref.patch({ id: "ui", changes: { filter: "featured" } });
    const rawStored = localStorage.getItem(storageKey);
    expect(rawStored).not.toBeNull();
    expect(rawStored).toContain("dark");
    expect(rawStored).toContain("featured");

    // 4) Real createCollection(paginatedCollectionOptions(...)) + useListView + useRefetchPaginated under <StrictMode>
    const PostSummaryView = db.view("post", { id: true, cursor: true, title: true });
    let paginatedSource: Array<AdapterPost> = [
      { id: "pg1", cursor: 1, title: "Paginated 1", secretNote: "MASKED-1" },
      { id: "pg2", cursor: 2, title: "Paginated 2", secretNote: "MASKED-2" },
      { id: "pg3", cursor: 3, title: "Paginated 3", secretNote: "MASKED-3" },
      { id: "pg4", cursor: 4, title: "Paginated 4", secretNote: "MASKED-4" },
    ];
    let failNextFetch = false;

    const paginatedCol = createCollection(
      paginatedCollectionOptions<AdapterPost>({
        id: "paginated-posts",
        getKey: (item) => item.id,
        cursor: "cursor",
        pageSize: 2,
        fetchPage: async ({ after, limit }) => {
          if (failNextFetch) {
            failNextFetch = false;
            throw new Error("Simulated transient network failure");
          }
          const filtered =
            after === undefined
              ? paginatedSource
              : paginatedSource.filter((row) => row.cursor > Number(after));
          const pageItems = filtered.slice(0, limit);
          return {
            items: pageItems,
            hasNextPage: filtered.length > limit,
            totalCount: paginatedSource.length,
          };
        },
      }),
    );

    let lastRenderedItems: ReadonlyArray<Record<string, unknown>> = [];
    let lastRefetchError: unknown;

    function PaginatedList() {
      const [items, loadNext, _loadPrev, state] = useListView({
        collection: paginatedCol,
        view: PostSummaryView,
      });
      const refetch = useRefetchPaginated(paginatedCol);
      lastRenderedItems = items as ReadonlyArray<Record<string, unknown>>;

      return createElement(
        "section",
        { "data-testid": "paginated-section" },
        createElement("span", { "data-testid": "paginated-count" }, String(items.length)),
        createElement("span", { "data-testid": "paginated-has-next" }, String(state.hasNextPage)),
        createElement(
          "ul",
          { "data-testid": "paginated-list" },
          ...items.map((item) =>
            createElement("li", { key: item.id, "data-testid": `pg-${item.id}` }, item.title),
          ),
        ),
        createElement(
          "button",
          {
            type: "button",
            "data-testid": "btn-pg-next",
            disabled: !loadNext,
            onClick: () => {
              void loadNext?.();
            },
          },
          "Next Page",
        ),
        createElement(
          "button",
          {
            type: "button",
            "data-testid": "btn-pg-refetch",
            onClick: () => {
              void refetch().catch((err: unknown) => {
                lastRefetchError = err;
              });
            },
          },
          "Refetch",
        ),
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(createElement(StrictMode, null, createElement(PaginatedList)));
      });

      // Wait for page 1 to load and verify hidden `secretNote` is masked
      await waitFor(
        () =>
          container.querySelector('[data-testid="paginated-count"]')?.textContent === "2" &&
          container.querySelector('[data-testid="pg-pg1"]')?.textContent === "Paginated 1" &&
          container.querySelector('[data-testid="pg-pg2"]')?.textContent === "Paginated 2",
      );
      expect(container.querySelector('[data-testid="paginated-has-next"]')?.textContent).toBe(
        "true",
      );
      for (const item of lastRenderedItems) {
        expect("secretNote" in item).toBe(false);
      }
      expect(container.textContent).not.toContain("MASKED-");

      // Load page 2 via loadNext()
      const nextBtn = container.querySelector<HTMLButtonElement>('[data-testid="btn-pg-next"]')!;
      await act(async () => {
        nextBtn.click();
      });

      await waitFor(
        () =>
          container.querySelector('[data-testid="paginated-count"]')?.textContent === "4" &&
          container.querySelector('[data-testid="pg-pg3"]')?.textContent === "Paginated 3" &&
          container.querySelector('[data-testid="pg-pg4"]')?.textContent === "Paginated 4" &&
          container.querySelector('[data-testid="paginated-has-next"]')?.textContent === "false",
      );

      // Failing refetch must NOT lose existing loaded rows
      failNextFetch = true;
      const refetchBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="btn-pg-refetch"]',
      )!;
      await act(async () => {
        refetchBtn.click();
      });

      await waitFor(() => lastRefetchError instanceof Error);
      expect((lastRefetchError as Error).message).toBe("Simulated transient network failure");
      expect(container.querySelector('[data-testid="paginated-count"]')?.textContent).toBe("4");
      expect(container.querySelector('[data-testid="pg-pg1"]')?.textContent).toBe("Paginated 1");
      expect(container.querySelector('[data-testid="pg-pg4"]')?.textContent).toBe("Paginated 4");

      // Successful refetch replaces page 1 with fresh server data
      paginatedSource = [
        { id: "pg1", cursor: 1, title: "Paginated 1 (Refreshed)", secretNote: "MASKED-NEW-1" },
        { id: "pg2", cursor: 2, title: "Paginated 2 (Refreshed)", secretNote: "MASKED-NEW-2" },
        { id: "pg3", cursor: 3, title: "Paginated 3", secretNote: "MASKED-3" },
      ];
      await act(async () => {
        refetchBtn.click();
      });

      await waitFor(
        () =>
          container.querySelector('[data-testid="paginated-count"]')?.textContent === "2" &&
          container.querySelector('[data-testid="pg-pg1"]')?.textContent ===
            "Paginated 1 (Refreshed)" &&
          container.querySelector('[data-testid="pg-pg2"]')?.textContent ===
            "Paginated 2 (Refreshed)" &&
          container.querySelector('[data-testid="paginated-has-next"]')?.textContent === "true",
      );
      for (const item of lastRenderedItems) {
        expect("secretNote" in item).toBe(false);
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      paginatedCol.utils.dispose();
      container.remove();
    }

    // 5) dehydrateDb / hydrateDb round-trip across BOTH queryCollection AND localStorageCollection
    const snapshot = JSON.parse(JSON.stringify(dehydrateDb(db))) as ReturnType<typeof dehydrateDb>;
    expect(snapshot.collections.post).toHaveLength(2);
    expect(snapshot.collections.pref).toEqual([{ id: "ui", theme: "dark", filter: "featured" }]);

    const freshDb = createStartDbFromSchema(multiSchema, {
      collections: () => ({
        post: queryCollection<AdapterPost>("post", {
          queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
          queryKey: ["multi", "posts", "fresh"],
          queryFn: async () => [],
        }),
        draft: queryCollection<DraftItem>("draft", {
          queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }),
          queryKey: ["multi", "drafts", "fresh"],
          queryFn: async () => [],
        }),
        pref: localStorageCollection<UserPref>("pref", {
          storageKey: freshStorageKey,
          storageEventApi: createNoOpStorageEventApi(),
        }),
      }),
    });

    await freshDb.collections.post.engine!.preload();
    await freshDb.collections.draft.engine!.preload();

    expect(await freshDb.q.post.byId("p1").execute()).toBeUndefined();
    expect(await freshDb.q.pref.byId("ui").execute()).toBeUndefined();

    hydrateDb(freshDb, snapshot);

    await waitFor(() => freshDb.collections.post.get("p1") !== undefined);
    expect(await freshDb.q.post.byId("p1").execute()).toEqual({
      id: "p1",
      cursor: 1,
      title: "Edited Post [confirmed]",
      secretNote: "HIDDEN-1",
    });
    expect(await freshDb.q.pref.byId("ui").execute()).toEqual({
      id: "ui",
      theme: "dark",
      filter: "featured",
    });

    localStorage.removeItem(storageKey);
    localStorage.removeItem(freshStorageKey);
  });

  it("4. Server Preload + TanStack Start Server Function Round-Trip", async () => {
    const schema = createBlogSchema();
    const serverDb = createStartDbFromSchema(schema);
    const UserCardView = serverDb.view("user", { id: true, name: true });
    const PostCardView = serverDb.view("post", {
      id: true,
      authorId: true,
      title: true,
      likes: true,
    });

    await serverDb.a.user.create({ id: "u1", name: "Grace Hopper" });
    await serverDb.a.post.create({
      id: "p1",
      authorId: "u1",
      title: "  Compiler Design  ",
      likes: 10,
      secretNote: "SERVER-ONLY",
    });

    // 1) preloadDbRoute with composed fragments + .preloadOnly() + .defer() + AbortSignal
    let warmExecutions = 0;
    const deferredAnalytics = createDeferred<{ readonly views: number }>();

    const createRoute = createDbFileRouteFactory({ db: serverDb });
    const postStage = createRoute.fragment(({ params, q }) => ({
      post: q.post.byId(params.postId!).as(PostCardView).required(),
      warmCache: queryFactory
        .one({
          key: ["warm", params.postId],
          execute: async () => {
            warmExecutions += 1;
            return "warmed";
          },
        })
        .preloadOnly(),
    }));

    const composedFragments = composeDbRouteFragments(postStage, ({ data, q }) => ({
      author: q.user.byId(data.post.authorId).as(UserCardView).required(),
      analytics: queryFactory
        .one({
          key: ["analytics", data.post.id],
          execute: () => deferredAnalytics.promise,
        })
        .defer(),
    }));

    const preloaded = await preloadDbRoute({
      db: serverDb,
      params: { postId: "p1" },
      queries: composedFragments,
    });

    expect(warmExecutions).toBe(1);
    expect("warmCache" in preloaded.data).toBe(false);
    expect(preloaded.data.post).toEqual({
      id: "p1",
      authorId: "u1",
      title: "Compiler Design",
      likes: 10,
    });
    expect("secretNote" in preloaded.data.post).toBe(false);
    expect(preloaded.data.author).toEqual({ id: "u1", name: "Grace Hopper" });
    expect(preloaded.data.analytics).toBeInstanceOf(Promise);

    deferredAnalytics.resolve({ views: 420 });
    await expect(preloaded.data.analytics).resolves.toEqual({ views: 420 });

    // Verify AbortSignal stops composed stages mid-flight
    const midAbortController = new AbortController();
    let stage2Called = false;
    const abortableComposed = composeDbRouteFragments(
      createRoute.fragment(({ params, q }) => ({
        post: q.post.byId(params.postId!).as(PostCardView).required(),
        triggerAbort: queryFactory
          .one({
            key: ["trigger-abort"],
            execute: async () => {
              midAbortController.abort(new Error("Client disconnected"));
              return true;
            },
          })
          .preloadOnly(),
      })),
      ({ data, q }) => {
        stage2Called = true;
        return {
          author: q.user.byId(data.post.authorId).as(UserCardView).required(),
        };
      },
    );

    await expect(
      preloadDbRoute({
        db: serverDb,
        params: { postId: "p1" },
        queries: abortableComposed,
        signal: midAbortController.signal,
      }),
    ).rejects.toThrow("Client disconnected");
    expect(stage2Called).toBe(false);

    // 2) createDbServerAction with Standard Schema validation + authorize
    const createPostInputSchema: StandardSchemaV1<
      { readonly id: string; readonly authorId: string; readonly title: string },
      { readonly id: string; readonly authorId: string; readonly title: string }
    > = {
      "~standard": {
        version: 1,
        vendor: "server-fn-test",
        validate: (raw) => {
          if (typeof raw !== "object" || raw === null) {
            return { issues: [{ message: "Expected payload object." }] };
          }
          const rec = raw as Record<string, unknown>;
          if (typeof rec.id !== "string" || !rec.id.startsWith("p")) {
            return { issues: [{ message: "id must start with 'p'." }] };
          }
          if (typeof rec.authorId !== "string" || rec.authorId.length === 0) {
            return { issues: [{ message: "authorId is required." }] };
          }
          if (typeof rec.title !== "string" || rec.title.trim().length < 3) {
            return { issues: [{ message: "title must be at least 3 non-space characters." }] };
          }
          return {
            value: {
              id: rec.id,
              authorId: rec.authorId,
              title: rec.title.trim(),
            },
          };
        },
        types: undefined as unknown as {
          readonly input: {
            readonly id: string;
            readonly authorId: string;
            readonly title: string;
          };
          readonly output: {
            readonly id: string;
            readonly authorId: string;
            readonly title: string;
          };
        },
      },
    };

    type AuthContext = { readonly role: "admin" | "guest" };

    const publishPostServerFn = createDbServerAction<
      typeof serverDb,
      typeof createPostInputSchema,
      { readonly id: string; readonly title: string },
      AuthContext
    >({
      getDb: () => serverDb,
      input: createPostInputSchema,
      authorize: ({ context }) => context?.role === "admin",
      handler: async ({ a, input }) => {
        const created = await a.post.create({
          id: input.id,
          authorId: input.authorId,
          title: input.title,
          likes: 0,
          secretNote: "INTERNAL-AUDIT",
        });
        return { id: created.id, title: created.title };
      },
    });

    // Invalid input fails Standard Schema validation with DbActionError
    let validationError: unknown;
    try {
      await publishPostServerFn({
        data: { id: "bad", authorId: "u1", title: "  " },
        context: { role: "admin" },
      });
    } catch (err) {
      validationError = err;
    }
    expect(isDbActionError(validationError)).toBe(true);
    expect(isDbAuthError(validationError)).toBe(false);

    // Unauthorized caller fails with DbAuthError (and round-trips through serialize/deserialize)
    let authError: unknown;
    try {
      await publishPostServerFn({
        data: { id: "p2", authorId: "u1", title: "  COBOL Spec  " },
        context: { role: "guest" },
      });
    } catch (err) {
      const roundTripped = deserializeDbError(
        JSON.parse(JSON.stringify(serializeDbError(err))) as ReturnType<typeof serializeDbError>,
      );
      authError = roundTripped;
    }
    expect(isDbAuthError(authError)).toBe(true);
    expect(isDbActionError(authError)).toBe(true);
    expect(await serverDb.q.post.byId("p2").execute()).toBeUndefined();

    // Authorized caller succeeds and persists transformed post on serverDb
    const published = await publishPostServerFn({
      data: { id: "p2", authorId: "u1", title: "  COBOL Spec  " },
      context: { role: "admin" },
    });
    expect(published).toEqual({ id: "p2", title: "COBOL Spec" });

    // 3) createDbServerQuery with includeSnapshot: true -> hydrateDb into fresh client DB
    const fetchAuthorFeedServerFn = createDbServerQuery({
      getDb: () => serverDb,
      input: (raw: { readonly authorId: string }) => raw,
      includeSnapshot: true,
      handler: async ({ q, input }) => ({
        author: await q.user.byId(input.authorId).as(UserCardView).required().execute(),
        posts: await q.post.byAuthor(input.authorId).as(PostCardView).execute(),
      }),
    });

    const queryResult = await fetchAuthorFeedServerFn({
      data: { authorId: "u1" },
    });

    expect(queryResult.data.author).toEqual({ id: "u1", name: "Grace Hopper" });
    expect(queryResult.data.posts).toHaveLength(2);
    expect(queryResult.data.posts.map((p) => p.title).sort()).toEqual([
      "COBOL Spec",
      "Compiler Design",
    ]);
    for (const post of queryResult.data.posts) {
      expect("secretNote" in post).toBe(false);
    }

    // Hydrate the server snapshot into a fresh empty client DB
    const clientDb = createStartDbFromSchema(schema);
    expect(await clientDb.q.post.all().execute()).toEqual([]);

    const wireSnapshot = JSON.parse(
      JSON.stringify(queryResult.snapshot),
    ) as typeof queryResult.snapshot;
    hydrateDb(clientDb, wireSnapshot);

    const hydratedPosts = await clientDb.q.post.byAuthor("u1").execute();
    expect(hydratedPosts.map((p) => p.title).sort()).toEqual(["COBOL Spec", "Compiler Design"]);
    expect(await clientDb.q.user.byId("u1").execute()).toEqual({
      id: "u1",
      name: "Grace Hopper",
    });
  });
});
