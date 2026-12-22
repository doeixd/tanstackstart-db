# Pagination

`@doeixd/tanstackstart-db` provides **two** framework-neutral pagination
primitives, each tailored to a different data model and backed by first-class
hooks for both **React** (`@doeixd/tanstackstart-db/react`) and **SolidJS 2.0**
(`@doeixd/tanstackstart-db/solid`):

| Primitive                        | Entrypoint                            | Data shape                                                             | Best for                                                                                                                           |
| -------------------------------- | ------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **`createInfiniteQuery`**        | `@doeixd/tanstackstart-db`            | `pages: ReadonlyArray<Page>` (array of per-page `DbQuerySpec` results) | Page-array infinite feeds, SSR first-page route warming, combining arbitrary `DbQuerySpec`s per page                               |
| **`paginatedCollectionOptions`** | `@doeixd/tanstackstart-db/pagination` | Deduplicated TanStack DB `Collection` (`collection.toArray`)           | Cursor-paginated server lists (`after` / `before`), bidirectional pagination, view projection, `AbortController`-backed refetching |

For related query-key and cache-invalidation patterns, see
[`docs/query-keys.md`](./query-keys.md).

---

## Part 1: `createInfiniteQuery` (Page-Array Infinite Queries)

`createInfiniteQuery(...)` composes any per-page `DbQuerySpec<Page>` into a
reactive, cursor-driven infinite query spec (`DbInfiniteQuerySpec<Page, Param>`).

### 1.1 Defining an infinite query

Pass a `pageSpec(param)` callback returning any valid `DbQuerySpec` — for
example an indexed query helper like `db.q.post.byPage(cursor)` or a custom
`db.q.raw(...)` query:

```ts
import { createInfiniteQuery, isDbInfiniteQuerySpec } from "@doeixd/tanstackstart-db";

// Example A: using a schema index (`indexes: ["page"]` -> `byPage`)
const recentPosts = createInfiniteQuery({
  pageSpec: (page: number) => db.q.post.byPage(page).as(postCard),
  initialPageParam: 0,
  getNextPageParam: (lastPage, allPages) => (lastPage.length < 20 ? null : allPages.length),
});

// Example B: using `db.q.raw(...)` with a server cursor fetcher
const serverPosts = createInfiniteQuery({
  pageSpec: (cursor: string | undefined) =>
    db.q
      .raw<ReadonlyArray<Post>>({
        key: ["posts", "cursor", cursor ?? null],
        execute: async ({ signal }) => {
          const qs = cursor ? `?after=${encodeURIComponent(cursor)}&limit=20` : "?limit=20";
          const res = await fetch(`/api/posts${qs}`, { signal });
          return res.json();
        },
      })
      .many()
      .as(postCard),
  initialPageParam: undefined as string | undefined,
  getNextPageParam: (lastPage) => (lastPage.length < 20 ? null : lastPage[lastPage.length - 1]?.id),
});
```

The three required options (`InfiniteOptions<Page, Param>`):

- **`pageSpec(param)`** — returns a `DbQuerySpec<Page>` for the given cursor.
  The page type `Page` is inferred from the spec's result type; `Param` is
  inferred from `initialPageParam` and `getNextPageParam`.
- **`initialPageParam`** — cursor for the first page.
- **`getNextPageParam(lastPage, allPages)`** — extracts the next cursor from
  the last loaded page. Return `null` or `undefined` to terminate pagination
  (the runtime checks `nextParam != null`, treating both identically).

`isDbInfiniteQuerySpec(value)` is the runtime type-guard for
`DbInfiniteQuerySpec` values.

### 1.2 State machine & instance API

A `DbInfiniteQuerySpec` exposes `current: DbInfiniteState<Page, Param>`:

```ts
type DbInfiniteState<Page, Param> =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly pages: ReadonlyArray<Page>;
      readonly pageParams: ReadonlyArray<Param>;
      readonly hasNextPage: boolean;
      readonly isLoadingNext: boolean;
      readonly error?: unknown;
    }
  | { readonly status: "error"; readonly error: unknown };
```

Instance methods:

- **`loadMore(): Promise<void>`** — loads the next page if `hasNextPage` is
  `true` and no load is currently in flight. Live updates to earlier pages are
  merged in place without being overwritten by in-flight `loadMore()` calls.
  Rejects if disposed or called before the first page resolves.
- **`subscribe(onChange, onError?): () => void`** — starts the query lazily on
  first subscriber and emits every state transition. Returns a teardown function.
- **`firstPage(): Promise<Page>`** — resolves page 0 via `.execute()`. If the
  spec is still `"loading"`, transitions state to `"ready"` with that first
  page; used by route loaders for SSR warming.
- **`dispose(): void`** & **`[Symbol.dispose]()`** — tears down all retained
  per-page subscriptions and rejects any pending `loadMore()` promises. Safe to
  call multiple times.

### 1.3 React hooks (`@doeixd/tanstackstart-db/react`)

#### `useDbLiveInfiniteQuery(spec)`

Subscribes to the spec and returns `{ status, pages, pageParams, hasNextPage, isLoadingNext, error, loadMore }`:

```tsx
import { useDbLiveInfiniteQuery } from "@doeixd/tanstackstart-db/react";

function RecentPosts() {
  const { status, pages, hasNextPage, isLoadingNext, loadMore, error } =
    useDbLiveInfiniteQuery(recentPosts);

  if (status === "loading") return <p>Loading…</p>;
  if (status === "error") return <p>Error: {String(error)}</p>;

  return (
    <>
      {pages.map((page, i) => (
        <PostList key={i} posts={page} />
      ))}
      {hasNextPage && (
        <button onClick={loadMore} disabled={isLoadingNext}>
          {isLoadingNext ? "Loading…" : "Load more"}
        </button>
      )}
    </>
  );
}
```

#### `useDbLiveInfiniteSuspenseQuery(spec)`

Suspends enclosing `<Suspense>` boundaries until the first page resolves and
throws initial errors to error boundaries; subsequent pages stream in without
re-suspending:

```tsx
import { useDbLiveInfiniteSuspenseQuery } from "@doeixd/tanstackstart-db/react";

function RecentPostsSuspense() {
  const { pages, hasNextPage, loadMore, isLoadingNext } =
    useDbLiveInfiniteSuspenseQuery(recentPosts);

  return (
    <>
      {pages.map((page, i) => (
        <PostList key={i} posts={page} />
      ))}
      {hasNextPage && (
        <button onClick={loadMore} disabled={isLoadingNext}>
          Load more
        </button>
      )}
    </>
  );
}
```

### 1.4 SolidJS 2.0 primitive (`@doeixd/tanstackstart-db/solid`)

`createDbLiveInfiniteQuery(spec)` accepts a `MaybeAccessor<DbInfiniteQuerySpec>`
and exposes fine-grained accessors plus `loadMore`:

```tsx
import { For, Show } from "solid-js";
import { createDbLiveInfiniteQuery } from "@doeixd/tanstackstart-db/solid";

function RecentPosts() {
  const feed = createDbLiveInfiniteQuery(recentPosts);

  return (
    <Show when={feed.status() === "ready"} fallback={<p>Loading…</p>}>
      <For each={feed.pages()}>
        {(page) => <For each={page}>{(post) => <p>{post.title}</p>}</For>}
      </For>
      <Show when={feed.hasNextPage()}>
        <button onClick={() => void feed.loadMore()} disabled={feed.isLoadingNext()}>
          {feed.isLoadingNext() ? "Loading…" : "Load more"}
        </button>
      </Show>
    </Show>
  );
}
```

### 1.5 Route integration & SSR warming

Both the React and SolidJS 2.0 route builders (and `preloadDbRoute` in
`@doeixd/tanstackstart-db/server`) detect infinite specs via
`isDbInfiniteQuerySpec`:

```ts
export const Route = createDbFileRoute("/posts/recent")
  .views(({ q }) => ({
    recentPosts: createInfiniteQuery({
      pageSpec: (page: number) => q.post.byPage(page).as(postCard),
      initialPageParam: 0,
      getNextPageParam: (lastPage, allPages) => (lastPage.length < 20 ? null : allPages.length),
    }),
  }))
  .build();
```

During loader execution, the runtime calls `spec.firstPage()` to warm page 0
for SSR and attaches the `DbInfiniteQuerySpec` instance itself to
`data.recentPosts`. The route component then passes that spec to
`useDbLiveInfiniteQuery` / `useDbLiveInfiniteSuspenseQuery` (React) or
`createDbLiveInfiniteQuery` (Solid). Retained subscriptions are disposed
automatically when the compiled route component unmounts (or when calling
`routeBuilder.dispose()`).

---

## Part 2: `paginatedCollectionOptions` (Cursor-Paginated Collections)

`@doeixd/tanstackstart-db/pagination` builds a native TanStack DB collection
config that loads pages incrementally into a single deduplicated collection,
tracks forward/backward cursors, and cancels superseded requests with
`AbortController`.

### 2.1 Defining a paginated collection

```ts
import { createCollection } from "@tanstack/db";
import { paginatedCollectionOptions } from "@doeixd/tanstackstart-db/pagination";

interface Comment {
  readonly id: string;
  readonly body: string;
  readonly createdAt: string;
}

export const commentsCollection = createCollection(
  paginatedCollectionOptions<Comment>({
    id: "post-comments",
    getKey: (comment) => comment.id,
    pageSize: 20, // positive integer in [1, 1000]
    cursor: "id",
    direction: "both", // "forward" (default) | "backward" | "both"
    fetchPage: async ({ after, before, limit, isInitial, signal }) => {
      const params = new URLSearchParams({ limit: String(limit) });
      if (after !== undefined) params.set("after", String(after));
      if (before !== undefined) params.set("before", String(before));
      if (isInitial) params.set("initial", "1");

      const response = await fetch(`/api/comments?${params}`, { signal });
      return response.json(); // { items, hasNextPage?, hasPreviousPage?, totalCount? }
    },
  }),
);
```

### 2.2 Options, state & `collection.utils`

Configuration (`PaginatedCollectionConfig<TItem>`):

- `id?` — optional collection ID.
- `getKey(item)` — extracts a unique `string | number` key used for
  deduplication across pages.
- `schema?` — optional Standard Schema v1 validator forwarded to TanStack DB.
- `pageSize` — positive integer in `[1, 1000]`.
- `cursor` — key of `TItem` holding a non-empty `string` or finite `number`
  cursor.
- `direction?` — `"forward"` (default), `"backward"`, or `"both"`.
- `fetchPage(params)` — receives `{ after?, before?, limit, isInitial?, signal? }`
  and returns `{ items, hasNextPage?, hasPreviousPage?, totalCount? }`.

Utilities exposed on `collection.utils` (`PaginationUtils<TItem>`):

- `loadNextPage(): Promise<PaginationLoadResult>`
- `loadPreviousPage: (() => Promise<PaginationLoadResult>) | undefined`
  (`undefined` when `direction === "forward"`)
- `refetchFirstPage(): Promise<PaginationLoadResult>` — aborts all in-flight
  page fetches via `AbortController`, increments the generation counter so
  stale responses are dropped, fetches a fresh page 1, and replaces existing
  rows **only after** the new page succeeds (so a failed refetch never wipes
  the user's current list).
- `subscribe(callback): () => void` — subscribes to pagination state changes.
- `getState(): PaginationState` — cached snapshot containing `hasNextPage`,
  `hasPreviousPage`, `isLoadingNext`, `isLoadingPrevious`, `error`,
  `totalCount`, and `loadedCount`.
- `getCollection(): PaginatedCollectionRef<TItem> | undefined` — read-only
  view over the underlying collection (`toArray()`, `size`, `has`, `get`,
  `subscribeChanges`).
- `dispose(): void` — aborts in-flight requests and releases internal state.

Every load method resolves to a discriminated `PaginationLoadResult`:

```ts
type PaginationLoadResult =
  | { readonly kind: "ok" }
  | { readonly kind: "no-more" }
  | { readonly kind: "in-flight" }
  | { readonly kind: "exhausted" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "superseded" };
```

### 2.3 React hooks (`@doeixd/tanstackstart-db/react`)

`useListView` returns a 4-tuple `[items, loadNext, loadPrevious, state]`, and
`useRefetchPaginated` returns a stable refetch callback:

```tsx
import { useListView, useRefetchPaginated } from "@doeixd/tanstackstart-db/react";
import { commentsCollection } from "./comments-collection";
import { commentCard } from "./views";

function PostComments() {
  const [items, loadNext, loadPrevious, state] = useListView({
    collection: commentsCollection,
    view: commentCard,
  });
  const refetch = useRefetchPaginated(commentsCollection);

  return (
    <div>
      <button onClick={() => void refetch()}>Refresh</button>
      {loadPrevious && (
        <button onClick={() => void loadPrevious()} disabled={state.isLoadingPrevious}>
          Load older
        </button>
      )}
      {items.map((comment) => (
        <p key={comment.id}>{comment.body}</p>
      ))}
      {loadNext && (
        <button onClick={() => void loadNext()} disabled={state.isLoadingNext}>
          Load newer
        </button>
      )}
    </div>
  );
}
```

### 2.4 SolidJS 2.0 primitives (`@doeixd/tanstackstart-db/solid`)

`createListView` reconciles projected rows into a Solid 2.0 `createStore` so
surviving rows keep stable identity under `<For>`, and `createRefetchPaginated`
exposes the refetch trigger:

```tsx
import { For, Show } from "solid-js";
import { createListView, createRefetchPaginated } from "@doeixd/tanstackstart-db/solid";
import { commentsCollection } from "./comments-collection";
import { commentCard } from "./views";

function PostComments() {
  const list = createListView({
    collection: commentsCollection,
    view: commentCard,
  });
  const refetch = createRefetchPaginated(commentsCollection);

  return (
    <div>
      <button onClick={() => void refetch()}>Refresh</button>
      <Show when={list.loadPrevious()}>
        {(loadPrev) => (
          <button onClick={() => void loadPrev()} disabled={list.state().isLoadingPrevious}>
            Load older
          </button>
        )}
      </Show>
      <For each={list.items()}>{(comment) => <p>{comment.body}</p>}</For>
      <Show when={list.loadNext()}>
        {(loadNext) => (
          <button onClick={() => void loadNext()} disabled={list.state().isLoadingNext}>
            Load newer
          </button>
        )}
      </Show>
    </div>
  );
}
```

---

## Common pitfalls

- **Creating a new `createInfiniteQuery` spec on every render.** Hoist the spec
  outside render, create it in a route loader, or memoize it (`useMemo` in
  React; module scope or `createMemo` in Solid).
- **Calling `loadMore()` during render.** Always trigger `loadMore()` /
  `loadNext()` from an event handler or intersection-observer effect.
- **Passing unstable views to `useListView`.** Always pass a stable `db.view(...)`
  reference so memoized view projection is not invalidated on every render.
- **Omitting `hasNextPage` on the final page.** For `paginatedCollectionOptions`,
  return explicit `hasNextPage: false` on the final page so the client does not
  issue an extra probe request when the final page happens to equal `pageSize`.
