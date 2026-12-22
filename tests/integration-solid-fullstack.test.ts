import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createCollection } from "@tanstack/db";
import {
  Errored,
  For,
  Loading,
  OBSERVE,
  Show,
  createComponent,
  createEffect,
  createMemo,
  createSignal,
  flush,
  type Element as SolidElement,
} from "solid-js";
import { insert, isServer, render } from "@solidjs/web";
import { DbDevtools } from "../src/devtools-solid.ts";
import { DbActionError, DbAuthError, isDbAuthError, isDbNotFoundError } from "../src/errors.ts";
import {
  createInfiniteQuery,
  createStartDbFromSchema,
  hydrateDb,
  queryFactory,
} from "../src/index.ts";
import { paginatedCollectionOptions } from "../src/pagination.ts";
import { defineDbSchema, entity, passthrough, type StandardSchemaV1 } from "../src/schema.ts";
import {
  createDbServerAction,
  createDbServerQuery,
  deserializeDbError,
  isDbServerFnErrorPayload,
  serializeDbError,
} from "../src/server.ts";
import {
  DbProvider,
  composeDbRouteFragments,
  createDbAsyncQuery,
  createDbComponent,
  createDbFileRouteFactory,
  createDbLiveInfiniteQuery,
  createDbLiveQuery,
  createListView,
  createRefetchPaginated,
  useDb,
  useDbPending,
  useDbSubmissions,
  type DbDeferredValue,
  type DbRouteLoaderPayload,
} from "../src/solid.ts";
import { renderDbSolidComponent, waitFor } from "../src/testing-solid.ts";

interface Author {
  readonly slug: string;
  readonly name: string;
  readonly secretEmail: string;
}

interface Post {
  readonly id: string;
  readonly authorSlug: string;
  readonly page: number;
  readonly title: string;
  readonly likes: number;
  readonly secretNote: string;
}

interface Comment {
  readonly id: string;
  readonly postId: string;
  readonly body: string;
  readonly secretIp: string;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createBlogSchema() {
  return defineDbSchema({
    entities: {
      author: entity(passthrough<Author>(), {
        key: "slug",
        relationships: (api) => ({
          posts: api.many("post", { local: "slug", foreign: "authorSlug" }),
        }),
      }),
      post: entity(passthrough<Post>(), {
        key: "id",
        indexes: ["authorSlug", "page"],
        relationships: (api) => ({
          author: api.one("author", { local: "authorSlug", foreign: "slug" }),
          comments: api.many("comment", { local: "id", foreign: "postId" }),
        }),
      }),
      comment: entity(passthrough<Comment>(), {
        key: "id",
        indexes: ["postId"],
        relationships: (api) => ({
          post: api.one("post", { local: "postId", foreign: "id" }),
        }),
      }),
    },
  });
}

function createBlogDb() {
  const schema = createBlogSchema();
  const likeGates: Array<Deferred<number>> = [];
  const draftGates: Array<Deferred<Post>> = [];

  const db = createStartDbFromSchema(schema).extendActions(({ action, c }) => ({
    post: {
      like: action<{ id: string }, number>({
        optimistic: ({ input }) => {
          c.post.update(input.id, (current) => ({
            ...current,
            likes: current.likes + 1,
          }));
        },
        run: () => {
          const gate = createDeferred<number>();
          likeGates.push(gate);
          return gate.promise;
        },
      }),
      createOptimisticDraft: action<Post, Post>({
        optimistic: ({ input }) => {
          c.post.insert(input);
        },
        run: () => {
          const gate = createDeferred<Post>();
          draftGates.push(gate);
          return gate.promise;
        },
      }),
    },
  }));

  const AuthorPublicView = db.view("author", {
    slug: true,
    name: true,
  });
  const CommentPublicView = db.view("comment", {
    id: true,
    postId: true,
    body: true,
  });
  const PostCardView = db.view("post", {
    id: true,
    title: true,
    likes: true,
  });
  const PostDetailView = db.view("post", {
    id: true,
    title: true,
    likes: true,
    author: AuthorPublicView,
    comments: CommentPublicView,
  });

  return {
    db,
    likeGates,
    draftGates,
    views: {
      AuthorPublicView,
      CommentPublicView,
      PostCardView,
      PostDetailView,
    },
  };
}

type BlogDb = ReturnType<typeof createBlogDb>["db"];

function el(
  tag: string,
  content?: (() => unknown) | string | Node,
  attrs?: Record<string, string>,
): HTMLElement {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, value);
    }
  }
  if (typeof content === "function") {
    insert(node, content as () => SolidElement);
  } else if (typeof content === "string") {
    node.textContent = content;
  } else if (content !== undefined) {
    node.appendChild(content);
  }
  return node;
}

describe("SolidJS 2.0 + TanStack Start Solid full-stack integration", () => {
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

  it("1. runs full Solid 2.0 SSR route ($postId) -> confirmed-only auto-hydration -> live nested view -> reactive pending/submissions -> Solid <DbDevtools /> -> route param navigation", async () => {
    expect(isServer).toBe(false);
    expect(typeof OBSERVE?.diagnostics?.subscribe).toBe("function");

    const serverEnv = createBlogDb();
    const { db: serverDb, views } = serverEnv;

    await serverDb.a.author.create({
      slug: "alice",
      name: "Alice Writer",
      secretEmail: "alice@private.internal",
    });
    await serverDb.a.post.create({
      id: "post_1",
      authorSlug: "alice",
      page: 1,
      title: "Solid 2.0 Architecture",
      likes: 10,
      secretNote: "server-only-secret-p1",
    });
    await serverDb.a.comment.create({
      id: "c_1",
      postId: "post_1",
      body: "First comment",
      secretIp: "10.0.0.1",
    });

    // Start two real in-flight optimistic writes on serverDb BEFORE running the SSR loader:
    // 1. An uncommitted optimistic like bump on post_1 (10 -> 11)
    // 2. An uncommitted optimistic insert of post_uncommitted
    const inflightServerLike = serverDb.a.post.like({ id: "post_1" });
    const inflightServerDraft = serverDb.a.post.createOptimisticDraft({
      id: "post_uncommitted",
      authorSlug: "alice",
      page: 1,
      title: "Uncommitted Optimistic Draft",
      likes: 0,
      secretNote: "draft-secret",
    });

    // Confirm the optimistic overlays really ARE active in serverDb's live view
    await waitFor(
      () =>
        serverDb.collections.post.get("post_1")?.likes === 11 &&
        serverDb.collections.post.get("post_uncommitted")?.title === "Uncommitted Optimistic Draft",
    );

    const createDbFileRoute = createDbFileRouteFactory({
      db: serverDb,
      getClient: (ctx) => (ctx as { readonly db?: BlogDb } | undefined)?.db ?? serverDb,
      defaults: { hydrate: "route", snapshot: "confirmed-only" },
    });

    let triggerRouteLike!: () => PromiseLike<number>;
    const observedDeferredRefs: Array<
      DbDeferredValue<ReadonlyArray<{ readonly id: string; readonly body: string }>>
    > = [];

    const routeBuilder = createDbFileRoute("/posts/$postId")
      .queries(({ params, q }) => ({
        post: q.post.byId(params.postId).as(views.PostDetailView).required(),
        deferredComments: q.comment.byPost(params.postId).as(views.CommentPublicView).defer(),
      }))
      .actions(({ a }) => ({
        like: a.post.like,
      }))
      .component((props) => {
        const db = useDb();
        const livePost = createDbLiveQuery(() =>
          db.q.post.byId(props.post.id).as(views.PostDetailView),
        );
        const currentPost = createMemo(() => livePost() ?? props.post);

        triggerRouteLike = () => props.actions.like({ id: currentPost().id });

        createEffect(
          () => props.deferredComments,
          (deferred) => {
            observedDeferredRefs.push(
              deferred as unknown as DbDeferredValue<
                ReadonlyArray<{ readonly id: string; readonly body: string }>
              >,
            );
          },
        );

        const article = document.createElement("article");
        article.setAttribute("data-testid", "route-post-detail");

        article.appendChild(
          el("h1", () => currentPost().title, { "data-testid": "route-post-title" }),
        );
        article.appendChild(
          el("div", () => `author:${currentPost().author?.name ?? "unknown"}`, {
            "data-testid": "route-post-author",
          }),
        );
        article.appendChild(
          el("div", () => `likes:${currentPost().likes}`, {
            "data-testid": "route-post-likes",
          }),
        );
        article.appendChild(
          el(
            "div",
            () =>
              `routePending=${props.pending.action("like")}|routeSub=${props.submissions.latest("like")?.status ?? "none"}`,
            { "data-testid": "route-action-state" },
          ),
        );

        const commentList = document.createElement("ul");
        commentList.setAttribute("data-testid", "route-comments");
        insert(
          commentList,
          createComponent(For, {
            get each() {
              return currentPost().comments;
            },
            keyed: (comment) => comment.id,
            children: (comment) =>
              el("li", () => `${comment().id}:${comment().body}`) as unknown as SolidElement,
          }),
        );
        article.appendChild(commentList);

        return article as unknown as SolidElement;
      });

    const built = routeBuilder.build();

    // Run SSR loader while serverDb has uncommitted optimistic overlays
    const payload1 = (await built.options.loader({
      params: { postId: "post_1" },
      context: { db: serverDb },
    })) as DbRouteLoaderPayload;

    // 1) Snapshot MUST exclude uncommitted optimistic overlay (confirmed-only)
    const snapshotPosts = payload1.snapshot.collections.post ?? [];
    expect(snapshotPosts).toHaveLength(1);
    expect(snapshotPosts[0]).toMatchObject({
      id: "post_1",
      title: "Solid 2.0 Architecture",
      likes: 10,
    });
    expect(snapshotPosts.some((row) => row.id === "post_uncommitted")).toBe(false);

    // 2) View masking MUST strip secretNote, secretEmail, and secretIp
    const loadedPost1 = payload1.data.post as Record<string, unknown>;
    expect("secretNote" in loadedPost1).toBe(false);
    const loadedAuthor1 = loadedPost1.author as Record<string, unknown>;
    expect(loadedAuthor1).toEqual({ slug: "alice", name: "Alice Writer" });
    expect("secretEmail" in loadedAuthor1).toBe(false);
    const loadedComments1 = loadedPost1.comments as ReadonlyArray<Record<string, unknown>>;
    expect(loadedComments1).toEqual([{ id: "c_1", postId: "post_1", body: "First comment" }]);
    expect("secretIp" in loadedComments1[0]!).toBe(false);

    // Wait for payload1's deferred query to settle
    const deferred1 = payload1.data.deferredComments as DbDeferredValue<
      ReadonlyArray<{ readonly id: string; readonly postId: string; readonly body: string }>
    >;
    expect(await deferred1).toEqual([{ id: "c_1", postId: "post_1", body: "First comment" }]);

    // Cleanly fail/rollback the server's in-flight optimistic actions
    await waitFor(() => serverEnv.likeGates.length === 1 && serverEnv.draftGates.length === 1);
    serverEnv.likeGates[0]!.reject(new Error("server-cancelled-like"));
    serverEnv.draftGates[0]!.reject(new Error("server-cancelled-draft"));
    await expect(inflightServerLike).rejects.toThrow("Action failed.");
    await expect(inflightServerDraft).rejects.toThrow("Action failed.");
    expect(serverDb.collections.post.get("post_1")?.likes).toBe(10);
    expect(serverDb.collections.post.get("post_uncommitted")).toBeUndefined();

    // Mount compiled Solid route + external useDbPending/useDbSubmissions reader + Solid <DbDevtools />
    const clientEnv = createBlogDb();
    const { db: clientDb } = clientEnv;
    expect(clientDb.collections.post.get("post_1")).toBeUndefined();

    const [loaderData, setLoaderData] = createSignal<DbRouteLoaderPayload>(payload1);
    built.useLoaderData = () => loaderData;

    const observedPendingHistory: Array<string> = [];

    const ExternalTrackerReader = () => {
      const pending = useDbPending();
      const submissions = useDbSubmissions();
      const summary = createMemo(
        () =>
          `any=${pending.any()}|like=${pending.action("post.like")}|status=${submissions.latest("post.like")?.status ?? "none"}|count=${submissions.all("post.like").length}`,
      );
      createEffect(
        () => summary(),
        (val) => {
          observedPendingHistory.push(val);
        },
      );
      return el("div", summary, { "data-testid": "external-tracker" }) as unknown as SolidElement;
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const dispose = render(
      () =>
        createComponent(DbProvider, {
          db: clientDb,
          get children() {
            const shell = document.createElement("div");
            insert(shell, createComponent(built.options.component!, {}));
            insert(shell, createComponent(ExternalTrackerReader, {}));
            insert(
              shell,
              createComponent(DbDevtools, {
                initialOpen: true,
                includeRows: true,
                position: "inline",
              }),
            );
            return shell as unknown as SolidElement;
          },
        }),
      container,
    );
    flush();

    try {
      // Auto-hydration populated clientDb from confirmed-only snapshot (likes: 10, no draft)
      expect(clientDb.collections.post.get("post_1")).toMatchObject({
        id: "post_1",
        likes: 10,
      });
      expect(clientDb.collections.post.get("post_uncommitted")).toBeUndefined();
      expect(clientDb.collections.author.get("alice")?.name).toBe("Alice Writer");
      expect(clientDb.collections.comment.get("c_1")?.body).toBe("First comment");

      // Wait for live nested view to sync with hydrated clientDb (confirmed likes: 10)
      await waitFor(
        () =>
          container.querySelector('[data-testid="route-post-title"]')?.textContent ===
            "Solid 2.0 Architecture" &&
          container.querySelector('[data-testid="route-post-author"]')?.textContent ===
            "author:Alice Writer" &&
          container.querySelector('[data-testid="route-post-likes"]')?.textContent === "likes:10" &&
          container.querySelector('[data-testid="route-comments"]')?.textContent ===
            "c_1:First comment",
      );

      // Idempotent auto-hydration: local client mutation is NOT overwritten if the same payload re-emits
      clientDb.collections.post.update("post_1", (row) => ({
        ...row,
        title: "Solid 2.0 Architecture (Local)",
      }));
      await waitFor(
        () =>
          container.querySelector('[data-testid="route-post-title"]')?.textContent ===
          "Solid 2.0 Architecture (Local)",
      );
      setLoaderData(payload1);
      flush();
      expect(clientDb.collections.post.get("post_1")?.title).toBe("Solid 2.0 Architecture (Local)");

      // Solid <DbDevtools /> is open and reports live collection counts (1 author + 1 post + 1 comment = 3 rows)
      const devtoolsToggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="db-devtools-toggle"]',
      )!;
      const devtoolsPanel = container.querySelector<HTMLElement>(
        '[data-testid="db-devtools-panel"]',
      )!;
      expect(devtoolsToggle).not.toBeNull();
      expect(devtoolsPanel).not.toBeNull();
      await waitFor(() => {
        flush();
        return (
          (devtoolsToggle.textContent ?? "").includes("3 rows") &&
          (devtoolsToggle.textContent ?? "").includes("0 pending")
        );
      });
      expect(
        container.querySelector('[data-testid="db-devtools-collection-post"]')?.textContent,
      ).toContain("1 row");
      expect(
        container.querySelector('[data-testid="db-devtools-collection-author"]')?.textContent,
      ).toContain("key: slug");
      expect(
        container.querySelector('[data-testid="db-devtools-collection-comment"]')?.textContent,
      ).toContain("1 row");

      // Route-bound async optimistic action (`like`) transitions pending false -> true -> false
      expect(container.querySelector('[data-testid="external-tracker"]')?.textContent).toBe(
        "any=false|like=false|status=none|count=0",
      );
      expect(container.querySelector('[data-testid="route-action-state"]')?.textContent).toBe(
        "routePending=false|routeSub=none",
      );

      const likeSubmission = triggerRouteLike();
      flush();

      await waitFor(() => {
        flush();
        return (
          container.querySelector('[data-testid="route-post-likes"]')?.textContent === "likes:11" &&
          container.querySelector('[data-testid="route-action-state"]')?.textContent ===
            "routePending=true|routeSub=pending" &&
          container.querySelector('[data-testid="external-tracker"]')?.textContent ===
            "any=true|like=true|status=pending|count=1" &&
          (devtoolsToggle.textContent ?? "").includes("1 pending")
        );
      });
      expect(devtoolsPanel.textContent).toContain("post.like");

      // Settle the optimistic like action
      await waitFor(() => clientEnv.likeGates.length === 1);
      clientEnv.likeGates[0]!.resolve(11);
      expect(await likeSubmission).toBe(11);
      flush();

      await waitFor(() => {
        flush();
        return (
          container.querySelector('[data-testid="route-action-state"]')?.textContent ===
            "routePending=false|routeSub=completed" &&
          container.querySelector('[data-testid="external-tracker"]')?.textContent ===
            "any=false|like=false|status=completed|count=1" &&
          (devtoolsToggle.textContent ?? "").includes("0 pending")
        );
      });
      expect(observedPendingHistory).toEqual([
        "any=false|like=false|status=none|count=0",
        "any=true|like=true|status=pending|count=1",
        "any=false|like=false|status=completed|count=1",
      ]);
      expect(devtoolsPanel.textContent).toContain("completed");

      // Adding a comment updates BOTH the live nested PostDetailView AND <DbDevtools /> live
      await clientDb.a.comment.create({
        id: "c_2",
        postId: "post_1",
        body: "Live Second Comment",
        secretIp: "10.0.0.2",
      });
      await waitFor(() => {
        flush();
        const commentsText =
          container.querySelector('[data-testid="route-comments"]')?.textContent ?? "";
        const devtoolsCommentText =
          container.querySelector('[data-testid="db-devtools-collection-comment"]')?.textContent ??
          "";
        return (
          commentsText.includes("c_1:First comment") &&
          commentsText.includes("c_2:Live Second Comment") &&
          !commentsText.includes("10.0.0.2") &&
          devtoolsCommentText.includes("2 rows") &&
          (devtoolsToggle.textContent ?? "").includes("4 rows")
        );
      });

      // Verify payload1's deferred resource is live BEFORE route navigation
      await serverDb.a.comment.create({
        id: "c_1_live",
        postId: "post_1",
        body: "Before Nav Live",
        secretIp: "10.0.0.3",
      });
      await waitFor(() => deferred1.current?.some((item) => item.id === "c_1_live") ?? false);

      // Route param navigation: seed Post 2 on serverDb, load /posts/post_2, and update loaderData signal
      await serverDb.a.author.create({
        slug: "bob",
        name: "Bob Editor",
        secretEmail: "bob@private.internal",
      });
      await serverDb.a.post.create({
        id: "post_2",
        authorSlug: "bob",
        page: 1,
        title: "Second Route Post",
        likes: 25,
        secretNote: "server-only-secret-p2",
      });
      await serverDb.a.comment.create({
        id: "c_p2",
        postId: "post_2",
        body: "Comment on Post 2",
        secretIp: "10.0.0.9",
      });

      const payload2 = (await built.options.loader({
        params: { postId: "post_2" },
        context: { db: serverDb },
      })) as DbRouteLoaderPayload;

      const deferred2 = payload2.data.deferredComments as DbDeferredValue<
        ReadonlyArray<{ readonly id: string; readonly postId: string; readonly body: string }>
      >;
      expect(await deferred2).toEqual([
        { id: "c_p2", postId: "post_2", body: "Comment on Post 2" },
      ]);

      // Before navigation, clientDb does not have post_2 or bob
      expect(clientDb.collections.post.get("post_2")).toBeUndefined();
      expect(clientDb.collections.author.get("bob")).toBeUndefined();

      setLoaderData(payload2);
      flush();

      // Client DB auto-hydrates Post 2 and DOM updates cleanly to Post 2
      expect(clientDb.collections.post.get("post_2")?.title).toBe("Second Route Post");
      expect(clientDb.collections.author.get("bob")?.name).toBe("Bob Editor");

      await waitFor(() => {
        flush();
        return (
          container.querySelector('[data-testid="route-post-title"]')?.textContent ===
            "Second Route Post" &&
          container.querySelector('[data-testid="route-post-author"]')?.textContent ===
            "author:Bob Editor" &&
          container.querySelector('[data-testid="route-post-likes"]')?.textContent === "likes:25" &&
          container.querySelector('[data-testid="route-comments"]')?.textContent ===
            "c_p2:Comment on Post 2"
        );
      });
      expect(observedDeferredRefs.length).toBeGreaterThanOrEqual(2);

      // Post 1's deferred resource MUST have been disposed when navigating away from payload1!
      const deferred1Snapshot = [...(deferred1.current ?? [])];
      await serverDb.a.comment.create({
        id: "c_1_after_nav",
        postId: "post_1",
        body: "Should Not Reach Disposed Deferred 1",
        secretIp: "10.0.0.4",
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(deferred1.current).toEqual(deferred1Snapshot);

      // Meanwhile Post 2's deferred resource IS still active before unmount
      await serverDb.a.comment.create({
        id: "c_p2_live",
        postId: "post_2",
        body: "Live On Post 2",
        secretIp: "10.0.0.10",
      });
      await waitFor(() => deferred2.current?.some((item) => item.id === "c_p2_live") ?? false);

      // Unmount disposes Post 2's deferred resource cleanly
      dispose();
      const deferred2Snapshot = [...(deferred2.current ?? [])];
      await serverDb.a.comment.create({
        id: "c_p2_after_unmount",
        postId: "post_2",
        body: "Should Not Reach Disposed Deferred 2",
        secretIp: "10.0.0.11",
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(deferred2.current).toEqual(deferred2Snapshot);
    } finally {
      dispose();
      container.remove();
    }
  });

  it("2. handles Solid 2.0 <Loading> + <Errored> + createDbAsyncQuery + reactive $postId switching and error recovery", async () => {
    const { db, views } = createBlogDb();
    await db.a.author.create({
      slug: "alice",
      name: "Alice",
      secretEmail: "alice@secret.test",
    });
    await db.a.post.create({
      id: "post_1",
      authorSlug: "alice",
      page: 1,
      title: "Async Post One",
      likes: 3,
      secretNote: "hidden-1",
    });
    await db.a.post.create({
      id: "post_2",
      authorSlug: "alice",
      page: 1,
      title: "Async Post Two",
      likes: 7,
      secretNote: "hidden-2",
    });

    // Gate the very first execute() of post_1 so <Loading> fallback is deterministically observed
    const initialLoadGate = createDeferred<void>();
    let gatedFirstLoad = true;
    const makeAsyncSpec = (id: string) => {
      const baseSpec = db.q.post.byId(id).as(views.PostCardView).required();
      if (id === "post_1" && gatedFirstLoad) {
        gatedFirstLoad = false;
        const origExecute = baseSpec.execute.bind(baseSpec);
        baseSpec.execute = async (opts) => {
          await initialLoadGate.promise;
          return origExecute(opts);
        };
      }
      return baseSpec;
    };

    let setPostId!: (next: string) => void;
    let triggerReset!: () => void;
    let caughtBoundaryError: unknown;
    let loadingFallbackMounts = 0;
    const post1SeenValues: Array<string> = [];

    const PostReader = (props: { readonly postId: () => string }) => {
      const post = createDbAsyncQuery(() => makeAsyncSpec(props.postId()));
      const label = createMemo(() => {
        const value = post();
        expect("secretNote" in value).toBe(false);
        return `${value.id}:${value.title}:${value.likes}`;
      });
      createEffect(
        () => label(),
        (val) => {
          post1SeenValues.push(val);
        },
      );
      return el("div", label, { "data-testid": "async-post" }) as unknown as SolidElement;
    };

    const App = () => {
      const [postId, _setPostId] = createSignal("post_1");
      setPostId = _setPostId;

      return createComponent(Errored, {
        fallback: (err, reset) => {
          triggerReset = reset;
          return el(
            "div",
            () => {
              caughtBoundaryError = err();
              const message =
                caughtBoundaryError instanceof Error
                  ? caughtBoundaryError.message
                  : String(caughtBoundaryError);
              return `error:${message}`;
            },
            { "data-testid": "error-fallback" },
          ) as unknown as SolidElement;
        },
        get children() {
          return createComponent(Loading, {
            get fallback() {
              loadingFallbackMounts += 1;
              return el("div", "loading-post", {
                "data-testid": "loading-fallback",
              }) as unknown as SolidElement;
            },
            get children() {
              return createComponent(PostReader, { postId });
            },
          });
        },
      });
    };

    const container = document.createElement("div");
    const dispose = render(() => createComponent(App, {}), container);
    flush();

    try {
      // Initial delayed load displays <Loading> fallback
      expect(container.querySelector('[data-testid="loading-fallback"]')?.textContent).toBe(
        "loading-post",
      );
      expect(loadingFallbackMounts).toBe(1);

      // Release initial load gate -> resolves to Post 1
      initialLoadGate.resolve();
      await waitFor(
        () =>
          container.querySelector('[data-testid="async-post"]')?.textContent ===
          "post_1:Async Post One:3",
      );
      const fallbacksAfterInitial = loadingFallbackMounts;

      // Live mutation on Post 1 updates DOM WITHOUT re-showing <Loading> fallback
      await db.a.post.patch({
        id: "post_1",
        changes: { title: "Async Post One Live", likes: 4 },
      });
      await waitFor(
        () =>
          container.querySelector('[data-testid="async-post"]')?.textContent ===
          "post_1:Async Post One Live:4",
      );
      expect(loadingFallbackMounts).toBe(fallbacksAfterInitial);

      // Reactive param switch: post_1 -> post_2
      setPostId("post_2");
      flush();
      await waitFor(
        () =>
          container.querySelector('[data-testid="async-post"]')?.textContent ===
          "post_2:Async Post Two:7",
      );

      // Mutating old post_1 MUST be ignored while viewing post_2
      const seenCountOnPost2 = post1SeenValues.length;
      await db.a.post.patch({
        id: "post_1",
        changes: { title: "Post One Edited While Viewing Two", likes: 99 },
      });
      await new Promise((r) => setTimeout(r, 30));
      flush();
      expect(container.querySelector('[data-testid="async-post"]')?.textContent).toBe(
        "post_2:Async Post Two:7",
      );
      expect(post1SeenValues.length).toBe(seenCountOnPost2);

      // Mutating active post_2 updates DOM live
      await db.a.post.patch({
        id: "post_2",
        changes: { title: "Async Post Two Live", likes: 8 },
      });
      await waitFor(
        () =>
          container.querySelector('[data-testid="async-post"]')?.textContent ===
          "post_2:Async Post Two Live:8",
      );

      // Switch to nonexistent ID -> required() rejects with DbNotFoundError -> caught by <Errored>
      setPostId("nonexistent");
      flush();
      await waitFor(
        () =>
          container
            .querySelector('[data-testid="error-fallback"]')
            ?.textContent?.startsWith("error:") ?? false,
      );
      expect(isDbNotFoundError(caughtBoundaryError)).toBe(true);
      expect(typeof triggerReset).toBe("function");

      // Recover cleanly: switch back to post_1 + invoke reset()
      setPostId("post_1");
      triggerReset();
      flush();
      await waitFor(
        () =>
          container.querySelector('[data-testid="async-post"]')?.textContent ===
          "post_1:Post One Edited While Viewing Two:99",
      );

      // Verify live reactivity still works after recovery
      await db.a.post.patch({
        id: "post_1",
        changes: { title: "Post One Recovered Live", likes: 100 },
      });
      await waitFor(
        () =>
          container.querySelector('[data-testid="async-post"]')?.textContent ===
          "post_1:Post One Recovered Live:100",
      );
    } finally {
      dispose();
    }
  });

  it("3. integrates createDbServerQuery/createDbServerAction + createListView + createDbLiveInfiniteQuery + createDbComponent via renderDbSolidComponent", async () => {
    const serverEnv = createBlogDb();
    const { db: serverDb, views } = serverEnv;
    const clientEnv = createBlogDb();
    const { db: clientDb } = clientEnv;

    await serverDb.a.author.create({
      slug: "alice",
      name: "Alice",
      secretEmail: "alice@secret.dev",
    });
    await serverDb.a.post.create({
      id: "post_1",
      authorSlug: "alice",
      page: 1,
      title: "Page 1 Post A",
      likes: 1,
      secretNote: "secret-1",
    });
    await serverDb.a.post.create({
      id: "post_2",
      authorSlug: "alice",
      page: 2,
      title: "Page 2 Post B",
      likes: 2,
      secretNote: "secret-2",
    });
    await serverDb.a.comment.create({
      id: "c_1",
      postId: "post_1",
      body: "Initial comment",
      secretIp: "127.0.0.1",
    });

    interface RequestContext {
      readonly db: BlogDb;
      readonly role: "viewer" | "editor";
    }

    // 3a. createDbServerQuery (includeSnapshot: true -> hydrateDb)
    const fetchPostsServerFn = createDbServerQuery({
      getDb: ({ context }: { readonly context?: RequestContext }) => context!.db,
      includeSnapshot: true,
      handler: ({ q }) => q.post.all().as(views.PostCardView).execute(),
    });

    const queryResult = await fetchPostsServerFn({
      data: undefined,
      context: { db: serverDb, role: "viewer" },
    });
    expect(queryResult.data).toHaveLength(2);
    for (const row of queryResult.data) {
      expect("secretNote" in row).toBe(false);
    }
    hydrateDb(clientDb, queryResult.snapshot);
    expect(clientDb.collections.post.values()).toHaveLength(2);
    expect(clientDb.collections.author.get("alice")?.name).toBe("Alice");
    expect(clientDb.collections.comment.get("c_1")?.body).toBe("Initial comment");

    // 3b. createDbServerAction with Standard Schema v1 validation + authorize + lossless error serialization
    const createPostSchema: StandardSchemaV1<Post, Post> = {
      "~standard": {
        version: 1,
        vendor: "test-validator",
        validate: (raw) => {
          const input = raw as Post;
          const trimmed = typeof input?.title === "string" ? input.title.trim() : "";
          if (trimmed.length === 0) {
            return { issues: [{ message: "Post title must be non-empty" }] };
          }
          return {
            value: {
              ...input,
              title: trimmed,
            },
          };
        },
      },
    };

    const createPostServerFn = createDbServerAction({
      getDb: ({ context }: { readonly context?: RequestContext }) => context!.db,
      input: createPostSchema,
      authorize: ({ context }) => context?.role === "editor",
      includeSnapshot: true,
      handler: async ({ a, input }) => await a.post.create(input),
    });

    // Validation failure throws DbActionError
    await expect(
      createPostServerFn({
        data: {
          id: "post_bad",
          authorSlug: "alice",
          page: 2,
          title: "   ",
          likes: 0,
          secretNote: "nope",
        },
        context: { db: serverDb, role: "editor" },
      }),
    ).rejects.toThrow(DbActionError);

    // Authorization failure throws DbAuthError and round-trips losslessly through serializeDbError/deserializeDbError
    let caughtAuthError: unknown;
    try {
      await createPostServerFn({
        data: {
          id: "post_denied",
          authorSlug: "alice",
          page: 2,
          title: "Unauthorized Post",
          likes: 0,
          secretNote: "nope",
        },
        context: { db: serverDb, role: "viewer" },
      });
    } catch (error) {
      caughtAuthError = error;
    }
    expect(isDbAuthError(caughtAuthError)).toBe(true);
    const wirePayload = JSON.parse(JSON.stringify(serializeDbError(caughtAuthError))) as unknown;
    expect(isDbServerFnErrorPayload(wirePayload)).toBe(true);
    if (!isDbServerFnErrorPayload(wirePayload)) {
      throw new Error("Expected serialized DB error payload");
    }
    expect(wirePayload.kind).toBe("DbAuthError");
    const restoredError = deserializeDbError(wirePayload);
    expect(restoredError).toBeInstanceOf(DbAuthError);
    expect(isDbAuthError(restoredError)).toBe(true);
    expect(restoredError.message).toBe((caughtAuthError as Error).message);

    // Authorized valid server action succeeds and snapshot hydrates clientDb
    const createdResult = await createPostServerFn({
      data: {
        id: "post_3",
        authorSlug: "alice",
        page: 2,
        title: "  Page 2 Post C  ",
        likes: 5,
        secretNote: "secret-3",
      },
      context: { db: serverDb, role: "editor" },
    });
    expect(createdResult.data.title).toBe("Page 2 Post C");
    hydrateDb(clientDb, createdResult.snapshot);
    expect(clientDb.collections.post.get("post_3")?.title).toBe("Page 2 Post C");

    // 3c. createListView over real paginatedCollectionOptions + createRefetchPaginated
    let backendVersion = 1;
    const paginatedPosts = createCollection(
      paginatedCollectionOptions<Post>({
        id: "fullstack-paginated-posts",
        getKey: (item) => item.id,
        pageSize: 2,
        cursor: "id",
        fetchPage: async ({ after, isInitial }) => {
          if (isInitial || !after) {
            return {
              items: [
                {
                  id: "p1",
                  authorSlug: "alice",
                  page: 1,
                  title: `ListItem1-v${backendVersion}`,
                  likes: 1,
                  secretNote: "hidden-list-1",
                },
                {
                  id: "p2",
                  authorSlug: "alice",
                  page: 1,
                  title: `ListItem2-v${backendVersion}`,
                  likes: 2,
                  secretNote: "hidden-list-2",
                },
              ],
              hasNextPage: true,
            };
          }
          return {
            items: [
              {
                id: "p3",
                authorSlug: "alice",
                page: 2,
                title: `ListItem3-v${backendVersion}`,
                likes: 3,
                secretNote: "hidden-list-3",
              },
            ],
            hasNextPage: false,
          };
        },
      }),
    );

    let listView!: ReturnType<typeof createListView<Post, typeof views.PostCardView>>;
    let refetchPaginated!: () => Promise<unknown>;

    const listContainer = document.createElement("div");
    const disposeList = render(() => {
      listView = createListView({
        collection: paginatedPosts,
        view: views.PostCardView,
      });
      refetchPaginated = createRefetchPaginated(paginatedPosts);

      const ul = document.createElement("ul");
      insert(
        ul,
        createComponent(For, {
          get each() {
            return listView.items();
          },
          keyed: (item) => item.id,
          children: (item) =>
            el("li", () => `${item().id}:${item().title}`) as unknown as SolidElement,
        }),
      );
      return ul as unknown as SolidElement;
    }, listContainer);
    flush();

    try {
      await waitFor(() => listContainer.textContent === "p1:ListItem1-v1p2:ListItem2-v1");
      expect(listView.state().hasNextPage).toBe(true);
      for (const item of listView.items()) {
        expect("secretNote" in item).toBe(false);
        expect("authorSlug" in item).toBe(false);
      }

      const loadNext = listView.loadNext();
      expect(loadNext).toBeTypeOf("function");
      await loadNext!();
      flush();
      await waitFor(
        () => listContainer.textContent === "p1:ListItem1-v1p2:ListItem2-v1p3:ListItem3-v1",
      );
      expect(listView.state().hasNextPage).toBe(false);
      expect(listView.loadNext()).toBeUndefined();
      for (const item of listView.items()) {
        expect("secretNote" in item).toBe(false);
      }

      backendVersion = 2;
      await refetchPaginated();
      flush();
      await waitFor(
        () =>
          (listContainer.textContent?.includes("p1:ListItem1-v2") ?? false) &&
          (listContainer.textContent?.includes("p2:ListItem2-v2") ?? false),
      );
    } finally {
      disposeList();
    }

    // 3d. createDbLiveInfiniteQuery (loadMore() + live mutation on page 2)
    const infiniteSpec = createInfiniteQuery({
      pageSpec: (page: number) => clientDb.q.post.byPage(page).as(views.PostCardView),
      initialPageParam: 1,
      getNextPageParam: (_last, all) => (all.length < 2 ? all.length + 1 : undefined),
    });

    let infiniteHandle!: ReturnType<
      typeof createDbLiveInfiniteQuery<
        ReadonlyArray<{ readonly id: string; readonly title: string; readonly likes: number }>,
        number
      >
    >;

    const infiniteContainer = document.createElement("div");
    const disposeInfinite = render(() => {
      infiniteHandle = createDbLiveInfiniteQuery(infiniteSpec);
      return el(
        "div",
        () =>
          `${infiniteHandle.status()}|params=${infiniteHandle.pageParams().join(",")}|next=${infiniteHandle.hasNextPage()}|items=${infiniteHandle
            .pages()
            .flat()
            .map((p) => p.title)
            .join(",")}`,
      ) as unknown as SolidElement;
    }, infiniteContainer);
    flush();

    try {
      await waitFor(
        () => infiniteContainer.textContent === "ready|params=1|next=true|items=Page 1 Post A",
      );

      await infiniteHandle.loadMore();
      flush();
      await waitFor(() => {
        const text = infiniteContainer.textContent ?? "";
        return (
          text.startsWith("ready|params=1,2|next=false|items=") &&
          text.includes("Page 1 Post A") &&
          text.includes("Page 2 Post B") &&
          text.includes("Page 2 Post C")
        );
      });

      // Verify hidden fields are masked on all infinite pages
      for (const item of infiniteHandle.pages().flat()) {
        expect("secretNote" in item).toBe(false);
      }

      // Live mutation on page 2 updates DOM reactively
      await clientDb.a.post.patch({
        id: "post_2",
        changes: { title: "Page 2 Post B Live" },
      });
      await waitFor(() => infiniteContainer.textContent?.includes("Page 2 Post B Live") ?? false);
    } finally {
      disposeInfinite();
      infiniteSpec.dispose();
    }

    // 3e. createDbComponent(db).props<{ postId: string }>().views(...).render(...) via renderDbSolidComponent
    const PostDetailCard = createDbComponent(clientDb)
      .props<{ postId: string }>()
      .views(({ props, q }) => ({
        post: q.post.byId(props.postId).as(views.PostDetailView).required(),
      }))
      .render((props) => {
        const card = document.createElement("section");
        insert(
          card,
          () =>
            `${props.postId}|${props.post.title}|by:${props.post.author?.name ?? "none"}|comments:${props.post.comments.map((c) => c.body).join(",")}`,
        );
        return card as unknown as SolidElement;
      });

    const WrappedDetailCard = (props: { postId: string }) =>
      createComponent(Loading, {
        fallback: el("span", "loading-detail") as unknown as SolidElement,
        get children() {
          return createComponent(PostDetailCard, props);
        },
      });

    const rendered = await renderDbSolidComponent(WrappedDetailCard, { postId: "post_1" });
    try {
      await waitFor(
        () =>
          rendered.html ===
          "<section>post_1|Page 1 Post A|by:Alice|comments:Initial comment</section>",
      );
      expect(rendered.html).not.toContain("secret-1");
      expect(rendered.html).not.toContain("127.0.0.1");

      // Live mutation on post + related comment updates rendered.html
      await clientDb.a.post.patch({
        id: "post_1",
        changes: { title: "Page 1 Post A Edited" },
      });
      await clientDb.a.comment.create({
        id: "c_live_comp",
        postId: "post_1",
        body: "Live Component Comment",
        secretIp: "10.9.9.9",
      });
      await waitFor(
        () =>
          rendered.html.includes("post_1|Page 1 Post A Edited|by:Alice|comments:") &&
          rendered.html.includes("Initial comment") &&
          rendered.html.includes("Live Component Comment"),
      );
    } finally {
      rendered.dispose();
    }
  });

  it("4. enforces concurrent multi-tenant Solid SSR loader isolation with out-of-order resolution and clean deferred disposal", async () => {
    const tenantAEnv = createBlogDb();
    const tenantBEnv = createBlogDb();
    const { db: tenantADb, views } = tenantAEnv;
    const { db: tenantBDb } = tenantBEnv;

    await tenantADb.a.author.create({
      slug: "lead",
      name: "Tenant A Author",
      secretEmail: "a@tenant-a.internal",
    });
    await tenantADb.a.post.create({
      id: "post_1",
      authorSlug: "lead",
      page: 1,
      title: "Tenant A Post",
      likes: 11,
      secretNote: "tenant-a-secret",
    });
    await tenantADb.a.comment.create({
      id: "c_1",
      postId: "post_1",
      body: "Tenant A Comment",
      secretIp: "10.1.0.1",
    });

    await tenantBDb.a.author.create({
      slug: "lead",
      name: "Tenant B Author",
      secretEmail: "b@tenant-b.internal",
    });
    await tenantBDb.a.post.create({
      id: "post_1",
      authorSlug: "lead",
      page: 1,
      title: "Tenant B Post",
      likes: 22,
      secretNote: "tenant-b-secret",
    });
    await tenantBDb.a.comment.create({
      id: "c_1",
      postId: "post_1",
      body: "Tenant B Comment",
      secretIp: "10.2.0.1",
    });

    // Gate Tenant A's stage so Tenant B finishes FIRST while Tenant A is still in-flight
    const tenantAGate = createDeferred<string>();
    const tenantBGate = createDeferred<string>();
    const completionOrder: Array<string> = [];

    const createDbFileRoute = createDbFileRouteFactory({
      db: tenantADb,
      getClient: (ctx) => (ctx as { readonly db?: BlogDb } | undefined)?.db ?? tenantADb,
      defaults: { hydrate: "route", snapshot: "confirmed-only" },
    });

    const stageOne = createDbFileRoute.fragment(({ params, q }) => ({
      post: q.post.byId(params.postId!).as(views.PostDetailView).required(),
      tenantGate: queryFactory.one<string>({
        key: ["tenant-gate", params.postId],
        execute: async () => {
          const post = await q.post.byId(params.postId!).execute();
          const label = post?.title.includes("Tenant A") ? "A" : "B";
          const result = await (label === "A" ? tenantAGate.promise : tenantBGate.promise);
          completionOrder.push(label);
          return result;
        },
      }),
    }));

    const stageTwo = createDbFileRoute.fragment(({ params, q }) => ({
      deferredComments: q.comment.byPost(params.postId!).as(views.CommentPublicView).defer(),
    }));

    const routeBuilder = createDbFileRoute("/posts/$postId")
      .queries(composeDbRouteFragments(stageOne, stageTwo))
      .component((props) => {
        const db = useDb();
        const livePost = createDbLiveQuery(() =>
          db.q.post.byId(props.post.id).as(views.PostDetailView),
        );
        const currentPost = createMemo(() => livePost() ?? props.post);
        return el(
          "div",
          () =>
            `${props.tenantGate}|${currentPost().title}|${currentPost().author?.name ?? "none"}|${currentPost()
              .comments.map((c) => c.body)
              .join(",")}`,
          { "data-testid": "tenant-view" },
        ) as unknown as SolidElement;
      });

    const built = routeBuilder.build();

    // Launch both tenant SSR loaders concurrently and resolve B BEFORE A
    const loaderPromiseA = built.options.loader({
      params: { postId: "post_1" },
      context: { db: tenantADb },
    }) as Promise<DbRouteLoaderPayload>;
    const loaderPromiseB = built.options.loader({
      params: { postId: "post_1" },
      context: { db: tenantBDb },
    }) as Promise<DbRouteLoaderPayload>;

    tenantBGate.resolve("tenant-B-ok");
    const payloadB = await loaderPromiseB;
    tenantAGate.resolve("tenant-A-ok");
    const payloadA = await loaderPromiseA;

    expect(completionOrder).toEqual(["B", "A"]);

    // Assert zero cross-tenant leakage in loader data
    expect(payloadA.data.tenantGate).toBe("tenant-A-ok");
    expect(payloadA.data.post).toEqual({
      id: "post_1",
      title: "Tenant A Post",
      likes: 11,
      author: { slug: "lead", name: "Tenant A Author" },
      comments: [{ id: "c_1", postId: "post_1", body: "Tenant A Comment" }],
    });
    expect(payloadB.data.tenantGate).toBe("tenant-B-ok");
    expect(payloadB.data.post).toEqual({
      id: "post_1",
      title: "Tenant B Post",
      likes: 22,
      author: { slug: "lead", name: "Tenant B Author" },
      comments: [{ id: "c_1", postId: "post_1", body: "Tenant B Comment" }],
    });

    // Assert zero cross-tenant leakage in snapshots
    expect(payloadA.snapshot.collections.post).toHaveLength(1);
    expect(payloadA.snapshot.collections.post?.[0]).toMatchObject({ title: "Tenant A Post" });
    expect(payloadA.snapshot.collections.author?.[0]).toMatchObject({ name: "Tenant A Author" });

    expect(payloadB.snapshot.collections.post).toHaveLength(1);
    expect(payloadB.snapshot.collections.post?.[0]).toMatchObject({ title: "Tenant B Post" });
    expect(payloadB.snapshot.collections.author?.[0]).toMatchObject({ name: "Tenant B Author" });

    // Assert deferred live subscriptions are completely isolated per tenant
    const deferredA = payloadA.data.deferredComments as DbDeferredValue<
      ReadonlyArray<{ readonly id: string; readonly postId: string; readonly body: string }>
    >;
    const deferredB = payloadB.data.deferredComments as DbDeferredValue<
      ReadonlyArray<{ readonly id: string; readonly postId: string; readonly body: string }>
    >;
    expect(await deferredA).toEqual([{ id: "c_1", postId: "post_1", body: "Tenant A Comment" }]);
    expect(await deferredB).toEqual([{ id: "c_1", postId: "post_1", body: "Tenant B Comment" }]);

    // Live mutation on Tenant A must ONLY reach deferredA, NEVER deferredB
    await tenantADb.a.comment.create({
      id: "c_a_only",
      postId: "post_1",
      body: "Only Tenant A",
      secretIp: "10.1.0.2",
    });
    await waitFor(() => deferredA.current?.some((c) => c.id === "c_a_only") ?? false);
    await new Promise((r) => setTimeout(r, 25));
    expect(deferredB.current?.some((c) => c.id === "c_a_only")).toBe(false);

    // Live mutation on Tenant B must ONLY reach deferredB, NEVER deferredA
    await tenantBDb.a.comment.create({
      id: "c_b_only",
      postId: "post_1",
      body: "Only Tenant B",
      secretIp: "10.2.0.2",
    });
    await waitFor(() => deferredB.current?.some((c) => c.id === "c_b_only") ?? false);
    await new Promise((r) => setTimeout(r, 25));
    expect(deferredA.current?.some((c) => c.id === "c_b_only")).toBe(false);

    // Mount Tenant A on its own isolated clientDb, verify rendering + clean disposal on unmount
    const clientA = createBlogDb().db;
    const [loaderSignalA] = createSignal<DbRouteLoaderPayload>(payloadA);
    built.useLoaderData = () => loaderSignalA;

    const containerA = document.createElement("div");
    const disposeA = render(
      () =>
        createComponent(DbProvider, {
          db: clientA,
          get children() {
            return createComponent(built.options.component!, {});
          },
        }),
      containerA,
    );
    flush();

    try {
      await waitFor(
        () =>
          containerA.querySelector('[data-testid="tenant-view"]')?.textContent ===
          "tenant-A-ok|Tenant A Post|Tenant A Author|Tenant A Comment",
      );
      expect(clientA.collections.post.get("post_1")?.title).toBe("Tenant A Post");
      expect(containerA.textContent).not.toContain("Tenant B");
    } finally {
      disposeA();
    }

    // After unmounting Tenant A, deferredA MUST be disposed while deferredB remains alive!
    const deferredASnapshot = [...(deferredA.current ?? [])];
    await tenantADb.a.comment.create({
      id: "c_a_post_unmount",
      postId: "post_1",
      body: "After Unmount A",
      secretIp: "10.1.0.3",
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(deferredA.current).toEqual(deferredASnapshot);

    // Mount Tenant B on its own isolated clientDb, verify rendering + clean disposal on unmount
    const clientB = createBlogDb().db;
    const [loaderSignalB] = createSignal<DbRouteLoaderPayload>(payloadB);
    built.useLoaderData = () => loaderSignalB;

    const containerB = document.createElement("div");
    const disposeB = render(
      () =>
        createComponent(DbProvider, {
          db: clientB,
          get children() {
            return createComponent(built.options.component!, {});
          },
        }),
      containerB,
    );
    flush();

    try {
      await waitFor(
        () =>
          containerB.querySelector('[data-testid="tenant-view"]')?.textContent ===
          "tenant-B-ok|Tenant B Post|Tenant B Author|Tenant B Comment",
      );
      expect(clientB.collections.post.get("post_1")?.title).toBe("Tenant B Post");
      expect(containerB.textContent).not.toContain("Tenant A");

      // Show conditional toggle works cleanly too
      const [showExtra, setShowExtra] = createSignal(false);
      const extraHost = document.createElement("div");
      const disposeExtra = render(
        () =>
          createComponent(Show, {
            get when() {
              return showExtra();
            },
            children: () => el("span", "extra-shown") as unknown as SolidElement,
          }),
        extraHost,
      );
      flush();
      expect(extraHost.textContent).toBe("");
      setShowExtra(true);
      flush();
      expect(extraHost.textContent).toBe("extra-shown");
      disposeExtra();
    } finally {
      disposeB();
    }

    // After unmounting Tenant B, deferredB MUST be disposed too
    const deferredBSnapshot = [...(deferredB.current ?? [])];
    await tenantBDb.a.comment.create({
      id: "c_b_post_unmount",
      postId: "post_1",
      body: "After Unmount B",
      secretIp: "10.2.0.3",
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(deferredB.current).toEqual(deferredBSnapshot);
  });
});
