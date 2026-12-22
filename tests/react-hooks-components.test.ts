import { expect, test } from "vite-plus/test";
import { act, createElement, Suspense, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createInfiniteQuery,
  createStartDbFromSchema,
  isDbActionSubmission,
  queryFactory,
} from "../src/index.ts";
import {
  DbProvider,
  createDbComponent,
  useDb,
  useDbCollections,
  useDbLiveInfiniteQuery,
  useDbLiveInfiniteSuspenseQuery,
  useDbLiveQuery,
  useDbLiveQueryState,
  useDbLiveSuspenseQuery,
  useDbPending,
  useDbStatus,
  useDbSubmissions,
  useDbAction,
} from "../src/react.ts";
import { defineDbSchema, entity } from "../src/schema.ts";
import { flushMicrotasks, waitFor } from "../src/testing.ts";
import { renderDbComponent } from "../src/testing-react.ts";

/// <reference lib="dom" />

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Rendered {
  readonly root: Root;
  readonly container: HTMLDivElement;
  readonly unmount: () => void;
}

function render(element: ReactNode): Rendered {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    root,
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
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

test("useDbLiveQueryState emits a ready state with the current value", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  let latest: unknown = null;
  const rendered = render(
    createElement(function ReadHook() {
      latest = useDbLiveQueryState(db.q.post.byId("post_1"));
      return null;
    }),
  );

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const latestReady = latest as { status: "ready"; value: { id: string; title: string } };
  expect(latestReady.status).toBe("ready");
  expect(latestReady.value).toMatchObject({ id: "post_1", title: "Hello" });

  await act(async () => {
    await db.a.post.patch({ id: "post_1", changes: { title: "Updated" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  const latestUpdated = latest as { status: "ready"; value: { title: string } };
  expect(latestUpdated.status).toBe("ready");
  expect(latestUpdated.value.title).toBe("Updated");

  rendered.unmount();
});

test("useDbLiveQuery returns the current value (or undefined while loading)", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  let observed: { id: string; title: string } | undefined;
  const rendered = render(
    createElement(function ReadHook() {
      observed = useDbLiveQuery(db.q.post.byId("post_1")) as { id: string; title: string };
      return null;
    }),
  );

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(observed).toMatchObject({ id: "post_1", title: "Hello" });

  rendered.unmount();
});

test("useDbLiveQuery resubscribes when its query key changes", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });
  await db.a.post.create({ id: "post_2", title: "Second", likes: 0, secret: "y" });
  let observed: { id: string; title: string } | undefined;
  const ReadHook = ({ postId }: { postId: string }) => {
    observed = useDbLiveQuery(db.q.post.byId(postId));
    return null;
  };
  const rendered = render(createElement(ReadHook, { postId: "post_1" }));

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(observed).toMatchObject({ id: "post_1", title: "First" });

  act(() => {
    rendered.root.render(createElement(ReadHook, { postId: "post_2" }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(observed).toMatchObject({ id: "post_2", title: "Second" });

  rendered.unmount();
});

test("useDbLiveQueryState supports server rendering", async () => {
  const db = createStartDbFromSchema(appSchema);

  await expect(
    renderDbComponent(() => {
      useDbLiveQueryState(db.q.post.byId("post_1"));
      return createElement("div");
    }, {}),
  ).resolves.toMatchObject({ html: "<div></div>" });
});

test("resolves DB hooks through DbProvider context", () => {
  const db = createStartDbFromSchema(appSchema);
  const status = {
    isLoading: false,
    isHydrating: false,
    isRefetching: true,
    isStale: true,
    deferred: {},
  };
  let resolved: unknown;
  const rendered = render(
    createElement(
      DbProvider,
      { db, status },
      createElement(function ReadContext() {
        resolved = {
          db: useDb(),
          collections: useDbCollections(),
          pending: useDbPending(),
          status: useDbStatus(),
          submissions: useDbSubmissions(),
        };
        return null;
      }),
    ),
  );

  expect(resolved).toEqual({
    db,
    collections: db.collections,
    pending: db.pending,
    status,
    submissions: db.submissions,
  });
  rendered.unmount();
});

test("DbProvider preserves an outer status when no override is passed", () => {
  const db = createStartDbFromSchema(appSchema);
  const status = {
    isLoading: false,
    isHydrating: false,
    isRefetching: true,
    isStale: true,
    deferred: {},
  };
  let resolved: unknown;
  const rendered = render(
    createElement(
      DbProvider,
      { db, status },
      createElement(
        DbProvider,
        { db },
        createElement(function ReadStatus() {
          resolved = useDbStatus();
          return null;
        }),
      ),
    ),
  );

  expect(resolved).toBe(status);
  rendered.unmount();
});

test("creates typed static and action-aware DB view components", () => {
  const db = createStartDbFromSchema(appSchema);
  const postCard = db.view("post", { id: true, title: true });
  const post = { id: "post_1", title: "Hello" };
  const StaticPost = createDbComponent(postCard)(({ post }) =>
    createElement("span", null, post.title),
  );
  const renderedStatic = render(createElement(StaticPost, { post }));

  expect(renderedStatic.container.textContent).toBe("Hello");
  renderedStatic.unmount();

  let observed: unknown;
  const ActionPost = createDbComponent(postCard)
    .actions(({ a }) => ({ createPost: a.post.create }))
    .render((props) => {
      observed = props;
      return null;
    });
  const status = {
    isLoading: false,
    isHydrating: false,
    isRefetching: true,
    isStale: true,
    deferred: {},
  };
  const renderedAction = render(
    createElement(DbProvider, { db, status }, createElement(ActionPost, { post })),
  );

  expect(observed).toMatchObject({
    post,
    actions: { createPost: db.a.post.create },
    pending: db.pending,
    status,
    submissions: db.submissions,
  });
  renderedAction.unmount();
});

test("creates component-owned local views with retained live updates", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const LocalPost = createDbComponent(db)
    .props<{ postId: string }>()
    .views(({ props, q }) => ({
      post: q.post.byId(props.postId).required(),
    }))
    .render(({ post }) => createElement("span", null, post.title));
  const rendered = render(
    createElement(
      DbProvider,
      { db },
      createElement(
        Suspense,
        { fallback: createElement("span", null, "Loading") },
        createElement(LocalPost, { postId: "post_1" }),
      ),
    ),
  );

  expect(rendered.container.textContent).toBe("Loading");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(rendered.container.textContent).toBe("Hello");

  await act(async () => {
    await db.a.post.patch({ id: "post_1", changes: { title: "Updated" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(rendered.container.textContent).toBe("Updated");
  rendered.unmount();
});

test("useDbLiveSuspenseQuery wakes a Suspense boundary and returns live values", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  const rendered = render(
    createElement(
      Suspense,
      { fallback: createElement("span", null, "Loading") },
      createElement(function ReadHook() {
        const post = useDbLiveSuspenseQuery(db.q.post.byId("post_1"));
        return createElement("span", null, post?.title);
      }),
    ),
  );

  expect(rendered.container.textContent).toBe("Loading");

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(rendered.container.textContent).toBe("Hello");

  await act(async () => {
    await db.a.post.patch({ id: "post_1", changes: { title: "Updated" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(rendered.container.textContent).toBe("Updated");

  rendered.unmount();
});

test("useDbLiveSuspenseQuery isolates different views of the same query", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "hidden" });
  const titleView = db.view("post", { title: true });
  const secretView = db.view("post", { secret: true });

  const rendered = render(
    createElement(
      Suspense,
      { fallback: createElement("span", null, "Loading") },
      createElement(function ReadViews() {
        const title = useDbLiveSuspenseQuery(db.q.post.byId("post_1").as(titleView));
        const secret = useDbLiveSuspenseQuery(db.q.post.byId("post_1").as(secretView));
        return createElement("span", null, `${title?.title}:${secret?.secret}`);
      }),
    ),
  );

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(rendered.container.textContent).toBe("Hello:hidden");

  rendered.unmount();
});

test("useDbLiveSuspenseQuery isolates identical keys from different DB instances", async () => {
  const firstDb = createStartDbFromSchema(appSchema);
  const secondDb = createStartDbFromSchema(appSchema);
  await firstDb.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });
  await secondDb.a.post.create({ id: "post_1", title: "Second", likes: 0, secret: "y" });

  const rendered = render(
    createElement(
      Suspense,
      { fallback: createElement("span", null, "Loading") },
      createElement(function ReadHooks() {
        const first = useDbLiveSuspenseQuery(firstDb.q.post.byId("post_1"));
        const second = useDbLiveSuspenseQuery(secondDb.q.post.byId("post_1"));
        return createElement("span", null, `${first?.title}:${second?.title}`);
      }),
    ),
  );

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(rendered.container.textContent).toBe("First:Second");

  rendered.unmount();
});

test("useDbLiveInfiniteQuery returns pages and loadMore from a mounted React tree", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });
  await db.a.post.create({ id: "post_2", title: "Second", likes: 0, secret: "y" });

  const spec = createInfiniteQuery<readonly string[], string | undefined>({
    pageSpec: (cursor) =>
      queryFactory.many({
        key: ["post", "react-infinite", cursor ?? "start"],
        execute: () =>
          db.q.post
            .all()
            .execute()
            .then((rows) => (rows ?? []).map((r) => r.id)),
      }),
    initialPageParam: undefined,
    getNextPageParam: () => undefined,
  });

  const container = document.createElement("div");
  const root = createRoot(container);
  let captured: {
    status: string;
    pages: ReadonlyArray<readonly string[]>;
    hasNextPage: boolean;
  } | null = null;
  function Page() {
    const inf = useDbLiveInfiniteQuery(spec);
    captured = { status: inf.status, pages: inf.pages, hasNextPage: inf.hasNextPage };
    return null;
  }

  await act(async () => {
    root.render(createElement(DbProvider, { db }, createElement(Page)));
  });

  await waitFor(() => captured?.status === "ready");
  expect(captured).toEqual({
    status: "ready",
    pages: [["post_1", "post_2"]],
    hasNextPage: false,
  });

  await act(async () => {
    root.unmount();
  });
  spec.dispose();
});

test("useDbLiveInfiniteSuspenseQuery suspends until the first page resolves", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });

  const spec = createInfiniteQuery<readonly string[], string | undefined>({
    pageSpec: (cursor) =>
      queryFactory.many({
        key: ["post", "react-suspense", cursor ?? "start"],
        execute: () =>
          db.q.post
            .all()
            .execute()
            .then((rows) => (rows ?? []).map((r) => r.id)),
      }),
    initialPageParam: undefined,
    getNextPageParam: () => undefined,
  });

  const container = document.createElement("div");
  const root = createRoot(container);
  let captured: { status: string; pages: ReadonlyArray<readonly string[]> } | null = null;
  function Page() {
    const inf = useDbLiveInfiniteSuspenseQuery(spec);
    captured = { status: inf.status, pages: inf.pages };
    return null;
  }

  await act(async () => {
    root.render(
      createElement(
        DbProvider,
        { db },
        createElement(Suspense, { fallback: null }, createElement(Page)),
      ),
    );
  });

  await waitFor(() => captured?.status === "ready");
  expect(captured).toEqual({ status: "ready", pages: [["post_1"]] });

  await act(async () => {
    root.unmount();
  });
  spec.dispose();
});

test("db.component(View) is the flagship component API and mirrors createDbComponent(View)", () => {
  const db = createStartDbFromSchema(appSchema);
  const postCard = db.view("post", { id: true, title: true });
  const post = { id: "post_1", title: "Hello" };

  // Simple form: db.component(View)(render) returns a component.
  const PostCard = db.component(postCard)(({ post: row }) =>
    createElement("span", null, row.title),
  );
  const renderedStatic = render(createElement(PostCard, { post }));
  expect(renderedStatic.container.textContent).toBe("Hello");
  renderedStatic.unmount();

  // Action-aware form: db.component(View).actions(...).render(...) returns
  // a component that receives actions, pending, status, submissions.
  let observed: unknown;
  const ActionPost = db
    .component(postCard)
    .actions(({ a }) => ({ createPost: a.post.create }))
    .render((props) => {
      observed = props;
      return null;
    });
  const status = {
    isLoading: false,
    isHydrating: false,
    isRefetching: true,
    isStale: true,
    deferred: {},
  };
  const renderedAction = render(
    createElement(DbProvider, { db, status }, createElement(ActionPost, { post })),
  );

  expect(observed).toMatchObject({
    post,
    actions: { createPost: db.a.post.create },
    pending: db.pending,
    status,
    submissions: db.submissions,
  });
  renderedAction.unmount();
});

test("useDbAction tracks latest submission, pending state, and errors", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  let observed: { pending: boolean; error: unknown; latest: unknown } | undefined;
  function Button() {
    const like = useDbAction(db.a.post.patch);
    observed = { pending: like.pending, error: like.error, latest: like.latest };
    return createElement(
      "button",
      {
        onClick: () =>
          like.run({
            id: "post_1",
            changes: { likes: 1 },
          }),
      },
      String(like.pending),
    );
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(Button));
  });
  expect(observed).toMatchObject({ pending: false, error: undefined, latest: undefined });

  await act(async () => {
    container.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushMicrotasks(3);
  });

  expect(observed?.pending).toBe(false);
  expect(isDbActionSubmission(observed?.latest)).toBe(true);
  expect((await db.q.post.require("post_1").execute()).likes).toBe(1);
  await act(async () => {
    root.unmount();
  });
});

test("useDbLiveQuery re-subscribes when the spec identity changes", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });
  await db.a.post.create({ id: "post_2", title: "Second", likes: 0, secret: "y" });

  let observed: { id: string; title: string } | undefined;
  function Reader({ postId }: { postId: string }) {
    const post = useDbLiveQuery(
      db.q.post.byId(postId).as(db.view("post", { id: true, title: true })),
    );
    if (post) observed = post;
    return null;
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(DbProvider, { db }, createElement(Reader, { postId: "post_1" })));
  });
  expect(observed).toEqual({ id: "post_1", title: "First" });

  await act(async () => {
    root.render(createElement(DbProvider, { db }, createElement(Reader, { postId: "post_2" })));
  });
  expect(observed).toEqual({ id: "post_2", title: "Second" });

  await act(async () => {
    root.unmount();
  });
});
