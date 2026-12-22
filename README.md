# tanstackstart-db

Schema-first application data helpers for [TanStack DB](https://tanstack.com/db)
1.0 RC, built with a framework-neutral core and first-class integrations for
**React (TanStack Start React)** and **SolidJS 2.0 (TanStack Start Solid)**.

`@doeixd/tanstackstart-db` turns a small entity schema into a typed application
data layer: collections, query helpers, optimistic CRUD actions, reusable views,
live React hooks and SolidJS 2.0 primitives, typed file-route builders,
TanStack Start server-function helpers, cursor pagination, hardened SSE live
transport, read-only Devtools, hydration snapshots, and testing utilities.
It keeps TanStack DB as the data engine and adds the application-level contracts
needed to use that engine consistently across a TanStack Start app.

> **Status**: Pre-release (`0.x`). The API may change between minor versions.
> See [GOAL.md](./GOAL.md) for design direction and
> [docs/](./docs/README.md) for deep-dive topics.

## Why use it?

TanStack DB provides reactive client-side collections, live queries, and
optimistic mutations. Building an application still requires decisions about
schema ownership, query naming, view projection, action conventions, SSR
hydration, route loading, server functions, real-time transport, and testing.

This package makes those decisions once:

- **Framework-neutral core.** Schema, views, queries, optimistic actions,
  hydration, pagination, live SSE client/server, server helpers, and devtools
  telemetry have zero runtime imports of React, Solid, or Router.
- **Define entities once.** Standard Schema-compatible validators drive runtime
  validation and TypeScript inference (including `interface`-declared entities).
- **Get a useful API immediately.** Every entity receives typed `q.*` query
  helpers and `a.*` CRUD actions.
- **Keep optimistic writes observable.** Actions return awaitable submissions
  with transaction, persistence, result, and reactive status state.
- **Shape data at component boundaries.** Reusable views select fields and
  materialize declared relationships.
- **Use the right collection engine per entity.** Start local, connect TanStack
  Query, persist to `localStorage`, stream over SSE, paginate by cursor, or
  wrap an existing sync engine such as Electric or PowerSync.
- **First-class React & SolidJS 2.0.** Idiomatic React 18/19 hooks & Suspense
  resources (`./react`) alongside native SolidJS 2.0 split-phase effects,
  async `<Loading>` / `<Errored>` queries, and fine-grained stores (`./solid`).
- **Describe a page in one place.** DB file routes collect page views, reusable
  fragments, literal `$param` inference, action aliases, pending state,
  boundaries, and confirmed-state hydration into one typed TanStack Router
  contract for either React or Solid.

## Positioning

This package is **TanStack DB with application-level contracts** — not a
replacement for TanStack DB and not a Fate-clone. The relationship is:

- **Use raw TanStack DB** when you want the un-augmented engine: live
  queries, differential dataflow, sync adapters, optimistic mutations,
  schema validation. Nothing in this package hides those primitives.
- **Use this package** when you want app-level contracts on top of the
  same engine: typed schema → query/action generation, view masking,
  route loaders, action aliases, hydration snapshots, and React / SolidJS 2.0
  component builders.

The two are the same data engine. This package layers **contracts**
(schema-to-CRUD generation, view masking, action aliases, route loader
contracts) on top of TanStack DB. It does not introduce a second
normalized cache, transport, or query planner.

Every abstraction has an escape hatch back to the engine:

- `db.q.raw({ ... })` builds a `DbQuerySpec` from a hand-written
  native TanStack DB query-builder closure or custom async executor.
- `db.collections` and `useDbCollections()` return the typed adapter
  map; you can read or write rows directly.
- `useDb()` returns the `StartDb` so React and Solid components can reach the
  generated queries and actions.
- `nativeCollection(key, engine)` wraps a pre-existing TanStack DB
  `Collection` (Electric, PowerSync, Query, custom sync engines).
- `route.useDb()` and `route.useCollections()` expose the route's
  bound DB to the component for direct access.

## Three levels

The package is structured so you can adopt it one slice at a time. Most
apps will land in Level 2; the deeper patterns are there when you
reach for them.

### Level 1: schema to CRUD

Define entities, get a DB, read and write immediately. No views, no
routes, no UI framework. Useful for scripts, server-side rendering helpers,
or the first hour of an app.

```ts
import { defineDbSchema, entity, passthrough } from "@doeixd/tanstackstart-db/schema";
import { createStartDbFromSchema } from "@doeixd/tanstackstart-db";

const schema = defineDbSchema({
  entities: {
    post: entity(passthrough<{ id: string; title: string; likes: number }>(), { key: "id" }),
  },
});

const db = createStartDbFromSchema(schema);

await db.a.post.create({ id: "post_1", title: "Hello", likes: 0 });
const post = await db.q.post.byId("post_1").execute();
await db.a.post.patch({ id: "post_1", changes: { likes: 1 } });
```

### Level 2: views, components, and routes

Add view masking, typed component builders, and Router route
contracts (available for both React and SolidJS 2.0). This is the level most
apps spend their time in.

```tsx
const postCard = db.view("post", { id: true, title: true, likes: true });

const PostCard = db.component(postCard)(({ post }) => (
  <article>
    <h2>{post.title}</h2>
    <p>{post.likes} likes</p>
  </article>
));

export const Route = createDbFileRoute("/posts/$postId")
  .views(({ params, q }) => ({
    // `params.postId` is inferred as `string` from the literal route path
    post: q.post.byId(params.postId).as(postCard).required(),
  }))
  .actions(({ a, data }) => ({
    like: a.post.patch.with({ id: data.post.id }),
  }))
  .build();
```

### Level 3: custom actions, relationships, adapters, live SSE, devtools

Add custom action definitions, schema relationships with native joins,
collection adapters for sync engines, TanStack Start server-function helpers,
hardened SSE live transport, and opt-in read-only `<DbDevtools />` panels.

```ts
const appDb = db.extendActions(({ action, c }) => ({
  post: {
    like: action<{ id: string }, void>({
      optimistic: ({ input, cache }) => {
        cache.post(input.id).patch({ likes: (n: unknown) => Number(n) + 1 });
      },
      run: ({ input, setTransaction }) => {
        const result = c.post.update(input.id, (post) => ({
          ...post,
          likes: post.likes + 1,
        }));
        setTransaction(result.transaction);
      },
    }),
  },
}));
```

## At a glance

| Concern        | What the package provides                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core & Schema  | Framework-neutral Standard Schema v1 entities, indexes, `one` / `many` relationships, and `@tanstack/db` 1.0 RC integration                                                                             |
| Queries        | Generated `byId`, `all`, indexed, and relationship helpers; native TanStack DB execution; live subscriptions; `AbortSignal`; `db.q.raw` escape hatch                                                    |
| Views          | Typed field masks and nested relationship projections, compiled into native selects and joins where possible                                                                                            |
| Actions        | Generated optimistic CRUD, reusable custom actions, reactive pending/submission tracking, authorization, and rollback behavior                                                                          |
| Collections    | Local TanStack DB collections, Query Collection, `localStorage`, cursor-paginated collections, live SSE collections, and generic sync-engine adapters                                                   |
| React          | Provider-backed hooks, live queries, Suspense resources, DB-bound components, `useListView` / `useLiveCollection`, and TanStack React Router file routes                                                |
| SolidJS 2.0    | `<DbProvider>`, split-phase live queries, `createDbAsyncQuery` (`<Loading>` / `<Errored>`), `createDbAction`, `createListView` / `createLiveCollection`, and TanStack Solid Router file routes          |
| Server         | `preloadDbRoute`, `dehydrateDbRoute`, `hydrateDbRoute`, plus `createDbServerHandler` / `createDbServerAction` / `createDbServerQuery` & lossless DB error serialization for TanStack Start              |
| Pagination     | `createInfiniteQuery` (page-array infinite feeds + SSR warming) and `./pagination` (`paginatedCollectionOptions` cursor collections with `AbortController`)                                             |
| Live Transport | Hardened SSE push (`./live-server`) with auth/CSRF/ownership checks + `LivePubSubAdapter` scaling, and reconnecting `./live-client`                                                                     |
| Devtools       | Framework-neutral `inspectDb` / `subscribeDbDevtools` / `createDbDevtoolsController` (`./devtools`) plus opt-in React (`./devtools/react`) and SolidJS 2.0 (`./devtools/solid`) `<DbDevtools />` panels |
| Testing        | Framework-neutral `./testing` (`createMemoryStartDb`, seeding, fixtures, mocks, route loader harness) plus `./testing/react` and `./testing/solid` component renderers                                  |

## Quick start

Install the package and TanStack DB:

```bash
pnpm add @doeixd/tanstackstart-db @tanstack/db
```

Define the entities your application works with. Any Standard Schema-compatible
library can be used in place of `passthrough`.

```ts
import { defineDbSchema, entity, passthrough } from "@doeixd/tanstackstart-db/schema";

export const schema = defineDbSchema({
  entities: {
    user: entity(passthrough<{ id: string; name: string }>(), {
      key: "id",
    }),
    post: entity(passthrough<{ id: string; authorId: string; title: string; likes: number }>(), {
      key: "id",
      indexes: ["authorId"],
      relationships: (api) => ({
        author: api.one("user", { local: "authorId", foreign: "id" }),
      }),
    }),
  },
});
```

Create the DB. With no collection configuration, entities use local TanStack DB
collections and already support generated actions and queries.

```ts
import { createStartDbFromSchema } from "@doeixd/tanstackstart-db";
import { schema } from "./schema";

export const db = createStartDbFromSchema(schema);

await db.a.user.create({ id: "user_1", name: "Ada" });
await db.a.post.create({
  id: "post_1",
  authorId: "user_1",
  title: "Hello",
  likes: 0,
});

const post = await db.q.post.byId("post_1").execute();
const byAuthor = await db.q.post.byAuthor("user_1").execute();
```

Schema indexes generate concise helpers such as `authorId -> byAuthor(...)`.
Relationships generate named query helpers and can also be selected in views.

## Views

Views describe the shape a component or route needs without leaking the full
entity. Nested views are checked against declared relationships.

```ts
const userCard = db.view("user", { id: true, name: true });
const postCard = db.view("post", {
  id: true,
  title: true,
  likes: true,
  author: userCard,
});

const post = await db.q.post.byId("post_1").as(postCard).execute();
// { id, title, likes, author: { id, name } }
```

Simple projections are compiled into native TanStack DB `select` operations.
Eligible `one` relationships are folded into native joins. Other nested
relationships are materialized from their related collections after execution
and remain reactive for live queries. See
[`docs/views.md`](./docs/views.md) for the full view contract and
[`docs/relationships.md`](./docs/relationships.md) for the schema declarations
that views depend on.

## Actions and optimistic state

Generated actions expose `create`, `patch`, `update`, and `delete` for each
entity. An action call immediately returns a `DbActionSubmission`: a thenable
object that can be awaited like a promise while also exposing mutation state.

```ts
const submission = db.a.post.patch({
  id: "post_1",
  changes: { likes: 1 },
});

submission.status; // "pending" | "persisting" | "completed" | "failed"
submission.transaction; // native TanStack DB transaction when available

await submission.persisted;
const updated = await submission;
```

Use the DB tracker (or reactive `useDbPending` / `useDbSubmissions` in React
and SolidJS 2.0) to drive granular UI feedback:

```ts
db.pending.any();
db.pending.action("post.patch", { id: "post_1", changes: { likes: 1 } });
db.pending.field({ id: "post_1" }, "likes");
db.pending.query("post");
db.submissions.latest("post.patch");
```

Application-specific actions can extend the generated namespace. The action
pipeline supports optimistic work, authorization, affected-query metadata,
invalidation, success/error hooks, and rollback behavior. See
[`docs/action-aliases.md`](./docs/action-aliases.md) for `.with(...)`,
`.extend(...)`, and route-level aliasing;
[`docs/authorization.md`](./docs/authorization.md) for the `authorize` gate
and `DbAuthError`; and
[`docs/optimistic-conflict-offline.md`](./docs/optimistic-conflict-offline.md)
for the optimistic / conflict / offline failure modes and recovery.

```ts
const appDb = db.extendActions(({ action, c, q }) => ({
  post: {
    like: action<{ id: string }, void>({
      affects: ({ input }) => [q.post.byId(input.id).field("likes")],
      run: ({ input, setTransaction }) => {
        const result = c.post.update(input.id, (post) => ({
          ...post,
          likes: post.likes + 1,
        }));
        setTransaction(result.transaction);
      },
    }),
  },
}));

await appDb.a.post.like({ id: "post_1" });
```

## Collection adapters

Each entity can choose its own TanStack DB collection engine. The schema key and
validator are forwarded to adapters so generated actions and direct native
mutations share the same rules.

### TanStack Query

Use the optional Query Collection entrypoint for server-backed entities:

```ts
import { QueryClient } from "@tanstack/query-core";
import { queryCollection } from "@doeixd/tanstackstart-db/query-collection";

const queryClient = new QueryClient();

const db = createStartDbFromSchema(schema, {
  collections: () => ({
    post: queryCollection("post", {
      queryClient,
      queryKey: ["posts"],
      queryFn: () => api.posts.list(),
      mutations: {
        insert: (rows) => api.posts.create(rows),
        update: (updates) => api.posts.update(updates),
        delete: (ids) => api.posts.delete(ids),
      },
    }),
  }),
});
```

### Local storage

Use `localStorageCollection` for browser-persisted entities. Its storage API is
configurable, which also makes it straightforward to test.

```ts
import { localStorageCollection } from "@doeixd/tanstackstart-db/local-storage-collection";

const db = createStartDbFromSchema(schema, {
  collections: () => ({
    post: localStorageCollection("post", {
      storageKey: "app.posts",
    }),
  }),
});
```

### Existing sync engines

Use `syncCollection` to wrap an existing TanStack DB `Collection`, including
collections created for Electric, PowerSync, or a custom synchronization layer.

```ts
import { syncCollection } from "@doeixd/tanstackstart-db/sync-collection";

const db = createStartDbFromSchema(schema, {
  collections: () => ({
    post: syncCollection("post", {
      engine: electricEngine,
      key: "id",
    }),
  }),
});
```

For lower-level integration, `nativeCollection(key, engine, options?)` wraps any
pre-created official TanStack DB collection directly.

## Hydration

Snapshots contain confirmed collection state. Pending optimistic overlays are
excluded by default so SSR payloads and client rehydration do not accidentally
promote unconfirmed writes.

```ts
import { dehydrateDb, hydrateDb } from "@doeixd/tanstackstart-db";

const snapshot = dehydrateDb(db);
hydrateDb(db, snapshot);
```

### Snapshot strategies

`dehydrateDb` accepts a `snapshot` option to control what state is captured:

- `"confirmed-only"` (default) — only rows that have been persisted to the
  collection's confirmed store. Pending optimistic overlays are excluded.
- `"include-pending-for-debug"` — keep in-flight optimistic overlays in
  the snapshot. Useful when debugging optimistic-rollback regressions, but
  never ship this to production SSR or storage because the overlay may
  never persist.

```ts
// Default — exclude pending overlays
const snapshot = dehydrateDb(db);

// Debug — preserve in-flight optimistic state
const debugSnapshot = dehydrateDb(db, { snapshot: "include-pending-for-debug" });
```

The route builder forwards `defaults.snapshot` to the loader, so a route
declared with `defaults: { hydrate: "route", snapshot: "include-pending-for-debug" }`
will include pending overlays in the SSR payload.

### Hydration strategies

`DbRouteDefaults.hydrate` chooses how the route's SSR loader exposes the
DB snapshot to the client:

- `"route"` (default) — the loader returns `{ data, snapshot }` and the
  client hydrates the DB automatically on mount. The simplest choice when the
  root layout is purely structural.
- `"root"` — the loader returns the raw data only. A parent layout is
  expected to capture the snapshot and hydrate the DB once, so every
  child route sees the hydrated state without re-sending the snapshot.
- `"manual"` — the loader returns the raw data only. The application is
  responsible for calling `hydrateDb(db, snapshot)` at the appropriate
  point (custom route guard, post-auth, `localStorage` reload, etc.).

External native adapters are excluded from snapshots by default unless they
provide adapter-specific `dehydrate` and `hydrate` behavior. The built-in Query
Collection, `localStorage`, and generic sync helpers provide suitable defaults.

## React

`@doeixd/tanstackstart-db/react` provides context-backed live-query hooks,
Suspense resources, reactive pending/submission hooks, collection hooks,
component builders, and TanStack React Router file-route builders.

```tsx
import { DbProvider, useDbLiveQuery } from "@doeixd/tanstackstart-db/react";

function App() {
  return (
    <DbProvider db={db}>
      <PostTitle postId="post_1" />
    </DbProvider>
  );
}

function PostTitle({ postId }: { postId: string }) {
  const post = useDbLiveQuery(db.q.post.byId(postId));
  return <h2>{post?.title}</h2>;
}
```

For Suspense-driven rendering, use `useDbLiveSuspenseQuery(spec)`. Identical
query keys share a retained subscription within the same DB scope and continue
to emit as the underlying data changes.

### View-bound components

For components that receive a view-projected row, `db.component(View)` is
the flagship builder. The render callback receives the projected row plus
(optional) `actions`, `pending`, `status`, and `submissions`:

```tsx
const PostCard = db.component(postCard)(({ post }) => (
  <article>
    <h2>{post.title}</h2>
    <p>{post.likes} likes</p>
  </article>
));

const LikeButton = db
  .component(postCard)
  .actions(({ a }) => ({ like: a.post.patch }))
  .render(({ post, actions, pending }) => (
    <button
      disabled={pending.field(post, "likes")}
      onClick={() => actions.like({ id: post.id, changes: { likes: post.likes + 1 } })}
    >
      {post.likes}
    </button>
  ));
```

The action-aware form threads `actions`, `pending`, `status`, and
`submissions` through automatically; the component just renders. The DB
is read from the nearest `DbProvider` at render time, so the same
component can run against any DB.

### Component-owned queries

For components that own their query definitions (i.e. don't receive a
view-projected row), use `createDbComponent(db).props<Props>().views(...).render(...)`:

```tsx
import { createDbComponent } from "@doeixd/tanstackstart-db/react";

const PostTitle = createDbComponent(db)
  .props<{ postId: string }>()
  .views(({ props, q }) => ({
    post: q.post.byId(props.postId).required(),
  }))
  .render(({ post }) => <h2>{post.title}</h2>);
```

## SolidJS 2.0 & TanStack Start Solid

`@doeixd/tanstackstart-db/solid` targets **SolidJS 2.0** (`solid-js >= 2.0.1`,
`@solidjs/web >= 2.0.1`) and **TanStack Solid Router** (`>= 2.0.0-rc`) with
native Solid 2.0 primitives: `<DbProvider>` (`<DbContext value={db}>`),
split-phase `createEffect` live queries, async `createDbAsyncQuery` integrated
with `<Loading>` and `<Errored>`, `createDbAction`, fine-grained `createListView`
/ `createLiveCollection`, and typed file routes with `$param` inference.

```tsx
import { Errored, Loading } from "solid-js";
import {
  DbProvider,
  createDbAction,
  createDbAsyncQuery,
  createDbFileRouteFactory,
} from "@doeixd/tanstackstart-db/solid";
import { db, postCard } from "./db";

// 1. Async live query with SolidJS 2.0 <Loading> and <Errored> boundaries + createDbAction
function PostDetails(props: { postId: string }) {
  const post = createDbAsyncQuery(() => db.q.post.byId(props.postId).as(postCard).required());
  const patchPost = createDbAction(db.a.post.patch);

  return (
    <article>
      <h1>{post().title}</h1>
      <button
        disabled={patchPost.pending()}
        onClick={() =>
          void patchPost.run({
            id: post().id,
            changes: { likes: post().likes + 1 },
          })
        }
      >
        {post().likes} likes
      </button>
    </article>
  );
}

export function App() {
  return (
    <DbProvider db={db}>
      <Errored fallback={(err) => <p>Error: {String(err())}</p>}>
        <Loading fallback={<p>Loading post…</p>}>
          <PostDetails postId="post_1" />
        </Loading>
      </Errored>
    </DbProvider>
  );
}

// 2. Typed TanStack Solid Router file route with literal `$postId` inference
const createDbFileRoute = createDbFileRouteFactory({
  db,
  defaults: { hydrate: "route" },
});

export const Route = createDbFileRoute("/posts/$postId")
  .views(({ params, q }) => ({
    post: q.post.byId(params.postId).as(postCard).required(),
  }))
  .actions(({ a, data }) => ({
    rename: a.post.patch.with({ id: data.post.id }),
  }))
  .component((props) => (
    <main>
      <h1>{props.post.title}</h1>
      <button
        disabled={props.pending.action("rename")}
        onClick={() => void props.actions.rename({ changes: { title: "Updated" } })}
      >
        Rename
      </button>
    </main>
  ))
  .build();
```

See [`docs/solid.md`](./docs/solid.md) for the complete SolidJS 2.0 & TanStack
Start Solid guide.

## Pagination

Two framework-neutral pagination primitives are available (see
[`docs/pagination.md`](./docs/pagination.md) for a side-by-side comparison):

1. **`createInfiniteQuery`** (`@doeixd/tanstackstart-db`) — page-array infinite
   feeds (`pages: ReadonlyArray<Page>`) with SSR first-page route warming,
   consumed via `useDbLiveInfiniteQuery` / `useDbLiveInfiniteSuspenseQuery`
   (`./react`) or `createDbLiveInfiniteQuery` (`./solid`).
2. **`paginatedCollectionOptions`** (`@doeixd/tanstackstart-db/pagination`) —
   cursor-paginated TanStack DB collections (`after` / `before`,
   `"forward" | "backward" | "both"`, `AbortController`-backed
   `refetchFirstPage()`), consumed via `useListView` / `useRefetchPaginated`
   (`./react`) or `createListView` / `createRefetchPaginated` (`./solid`).

```tsx
import { createCollection } from "@tanstack/db";
import { paginatedCollectionOptions } from "@doeixd/tanstackstart-db/pagination";
import { useListView, useRefetchPaginated } from "@doeixd/tanstackstart-db/react";

const CommentView = db.view("comment", { id: true, body: true, createdAt: true });

const comments = createCollection(
  paginatedCollectionOptions({
    id: "post-comments",
    getKey: (c) => c.id,
    pageSize: 10,
    cursor: "id",
    direction: "both",
    fetchPage: async ({ after, before, limit, signal }) => {
      const params = new URLSearchParams({ limit: String(limit) });
      if (after !== undefined) params.set("after", String(after));
      if (before !== undefined) params.set("before", String(before));
      const response = await fetch(`/api/comments?${params}`, { signal });
      return response.json();
    },
  }),
);

function PostComments() {
  const [items, loadNext, loadPrevious, state] = useListView({
    collection: comments,
    view: CommentView,
  });
  const refetch = useRefetchPaginated(comments);

  return (
    <div>
      <button onClick={() => void refetch()}>Refresh</button>
      {loadPrevious && (
        <button onClick={() => void loadPrevious()} disabled={state.isLoadingPrevious}>
          Load older
        </button>
      )}
      {items.map((comment) => (
        <CommentCard key={comment.id} comment={comment} />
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

## Live transport (SSE)

`@doeixd/tanstackstart-db/live-server` and `@doeixd/tanstackstart-db/live-client`
provide a hardened client/server transport for streaming entity updates over
Server-Sent Events with authentication, per-subscription authorization,
connection ownership binding, Origin/CSRF checks, streaming body limits,
`LivePubSubAdapter` horizontal scaling, and jittered client reconnection.

```ts
// Server (e.g. TanStack Start API routes)
import {
  createLiveEventBus,
  createLiveSseHandler,
  createLiveControlHandler,
} from "@doeixd/tanstackstart-db/live-server";

const bus = createLiveEventBus();

export const GET = createLiveSseHandler(bus, {
  authenticate: (request) => getSessionUser(request),
});
export const POST = createLiveControlHandler(bus, {
  authenticate: (request) => getSessionUser(request),
  authorizeSubscribe: ({ principal, entity }) => Boolean(principal && entity),
});

// Push a server-side event
bus.update("Post", "1", { changed: ["likes"], value: { id: "1", likes: 99 } });
```

```tsx
// Client (React — or use `createLiveCollection` from `@doeixd/tanstackstart-db/solid`)
import { createCollection } from "@tanstack/db";
import { createLiveClient, liveCollectionOptions } from "@doeixd/tanstackstart-db/live-client";
import { useLiveCollection } from "@doeixd/tanstackstart-db/react";

const live = createLiveClient({ url: "/api/live" });

const posts = createCollection(
  liveCollectionOptions<Post>({
    id: "posts",
    entity: "Post",
    live,
    initialFetch: () => fetch("/api/posts").then((r) => r.json()),
  }),
);

function PostList() {
  const list = useLiveCollection({ collection: posts, view: PostView });
  return (
    <ul>
      {list.map((p) => (
        <li key={p.id}>{p.title}</li>
      ))}
    </ul>
  );
}
```

See [`docs/live-transport.md`](./docs/live-transport.md) for the full wire
protocol, security reference, and Redis/Postgres `LivePubSubAdapter` scaling
guide.

## DB file routes

Both `@doeixd/tanstackstart-db/react` and `@doeixd/tanstackstart-db/solid`
export `createDbFileRouteFactory`, compiling a typed page contract into an
official TanStack Router `createFileRoute(path)(options)` route.

Instead of scattering page reads and mutation wiring across loader functions,
components, and hooks, the route declares:

- the data and views the page needs (with literal `$param` inference from the
  route path);
- reusable fragments shared with other routes;
- actions the page exposes, including route-bound inputs;
- reactive pending, submission, refetch, and hydration state;
- Router search validation, `beforeLoad`, `loaderDeps`, and boundaries.

```ts
import { createDbFileRouteFactory } from "@doeixd/tanstackstart-db/react";

const createDbFileRoute = createDbFileRouteFactory({
  db,
  defaults: { hydrate: "route" },
});

export const Route = createDbFileRoute("/posts/$postId")
  .views(({ params, q }) => ({
    post: q.post.byId(params.postId).as(postCard).required(),
    recentPosts: q.post.all().defer(),
  }))
  .actions(({ a, data }) => ({
    renamePost: a.post.patch.with({ id: data.post.id }),
  }))
  .build();
```

Use `.queries(...)` for raw entity results and `.views(...)` when the route is
exposing masked page contracts. Both methods accept the same typed query specs.

### One route loader request

All route specs run inside the one Router loader produced by `.build()`.
Independent specs in each fragment stage are awaited together with
`Promise.all`; dependent stages run in order; deferred specs are returned as
promises; preload-only specs warm collections without becoming component data.
When `hydrate: "route"` is enabled, the same loader response also includes a
confirmed-state snapshot for idempotent client hydration.

This means one navigation invokes one route loader request. It does **not**
promise that arbitrary adapter code makes only one backend HTTP call: that is
owned by the configured TanStack DB collection engine. For example, a Query
Collection can fetch a collection once and let several route specs query the
result locally.

### Route fragments

Fragments turn repeated page data into reusable contracts. Use the DB-bound
`createDbFileRoute.fragment(...)` helper so the callback receives the same typed
`q` API as the routes that consume it:

```ts
const postPageFragment = createDbFileRoute.fragment(({ params, q }) => ({
  post: q.post.byId(params.postId).as(postCard).required(),
  recentPosts: q.post.all().as(postCard).defer(),
}));

export const Route = createDbFileRoute("/posts/$postId").views(postPageFragment).build();
```

Repeated `.queries(...)` and `.views(...)` calls append stages rather than
replacing earlier declarations. A later stage can use the data resolved by an
earlier fragment, or compose fragments into a reusable contract with
`composeDbRouteFragments(...)`:

```ts
import { composeDbRouteFragments } from "@doeixd/tanstackstart-db/react";

const postWithComments = composeDbRouteFragments(postPageFragment, ({ data, q }) => ({
  comments: q.comment.byPost(data.post.id).as(commentCard),
}));

export const Route = createDbFileRoute("/posts/$postId").views(postWithComments).build();
```

Both `./react` and `./solid` also export `createDbRouteFragment(...)` for
standalone fragment modules.

### Route actions

Actions define mutation behavior once at the DB layer: input validation,
optimistic changes, persistence, affected fields and queries, invalidation,
authorization, and lifecycle hooks. Routes normally expose those actions,
optionally rename them, and bind values already known from route data.

```tsx
const postRoute = createDbFileRoute("/posts/$postId")
  .views(postPageFragment)
  .actions(({ a, data }) => ({
    renamePost: a.post.patch.with({ id: data.post.id }),
    deletePost: a.post.delete.with({ id: data.post.id }),
  }))
  .component(({ post, actions, pending, submissions }) => (
    <PostPage
      post={post}
      renaming={pending.action("renamePost")}
      lastRename={submissions.latest("renamePost")}
      onRename={(title) => actions.renamePost({ changes: { title } })}
      onDelete={() => actions.deletePost({})}
    />
  ));

export const Route = postRoute.build();
```

The route alias remains connected to the underlying action submission. That
means `pending.action("renamePost")` and `submissions.latest("renamePost")`
work even though the canonical action is `post.patch`, and the component only
supplies the input that was not already bound from route data.

### Route hooks and loading modes

Before `.build()`, the builder is also a testable route contract:

```ts
await postRoute.load({ params: { postId: "post_1" } });
postRoute.useData();
postRoute.useActions();
postRoute.usePending();
postRoute.useSubmissions();
postRoute.useStatus();
postRoute.useQuery("post");
```

Query specs can opt into `.required()`, `.defer()`, and `.preloadOnly()`.
Factory defaults support `hydrate: "route" | "root" | "manual"`,
`snapshot: "confirmed-only" | "include-pending-for-debug"`, `requireViews`,
`live`, and Router `ssr` forwarding.

Deferred native route queries retain a live subscription after their first
value resolves. Compiled route components release those subscriptions on
unmount. Loader-only consumers should call `builder.dispose()` when retained
route data is no longer needed.

## Server helpers (TanStack Start)

`@doeixd/tanstackstart-db/server` is framework-neutral and integrates with both
`@tanstack/react-start` and `@tanstack/solid-start`:

- **`preloadDbRoute`**, **`dehydrateDbRoute`**, **`hydrateDbRoute`** — run
  staged route fragments/bundles with full `StartDb` generic inference,
  `.defer()`, `.preloadOnly()`, `requireViews`, `snapshot` modes, and
  `AbortSignal`.
- **`createDbServerHandler`**, **`createDbServerAction`**,
  **`createDbServerQuery`** — typed handlers compatible with TanStack Start's
  `createServerFn(...).handler(...)`, supporting per-request `getDb(ctx)`,
  Standard Schema v1 or function `input` validation, `authorize` gates,
  `AbortSignal`, and optional `includeSnapshot: true`.
- **`serializeDbError`** / **`deserializeDbError`** /
  **`isDbServerFnErrorPayload`** — lossless JSON transport of typed DB errors
  (`DbAuthError`, `DbConflictError`, `DbNotFoundError`, etc.) across server
  function boundaries.

```ts
import { createDbServerAction, preloadDbRoute } from "@doeixd/tanstackstart-db/server";
import { db, postCard } from "./db";

export const likePostHandler = createDbServerAction({
  getDb: () => createRequestDb(),
  authorize: ({ context }) => Boolean(context),
  includeSnapshot: true,
  handler: async ({ a, input }: { a: typeof db.a; input: { id: string; likes: number } }) =>
    a.post.patch({ id: input.id, changes: { likes: input.likes } }),
});

export const loadPostPage = (postId: string) =>
  preloadDbRoute({
    db,
    params: { postId },
    queries: ({ params, q }) => ({
      post: q.post.byId(params.postId).as(postCard).required(),
    }),
  });
```

## Devtools

Opt-in, read-only, push-driven Devtools with zero overhead when unused:

- **`@doeixd/tanstackstart-db/devtools`** — `inspectDb`, `subscribeDbDevtools`,
  `createDbDevtoolsController`.
- **`@doeixd/tanstackstart-db/devtools/react`** — `<DbDevtools />` for React.
- **`@doeixd/tanstackstart-db/devtools/solid`** — `<DbDevtools />` for SolidJS 2.0.

```tsx
import { DbDevtools } from "@doeixd/tanstackstart-db/devtools/react";
// or "@doeixd/tanstackstart-db/devtools/solid"

<DbDevtools position="bottom-right" includeRows />;
```

See [`docs/devtools.md`](./docs/devtools.md) for snapshot types, controller
usage, and component props.

## Type inference

Runtime schema, view, query, action, and route values carry their projected
TypeScript types end to end:

```ts
import type { InferDbQueryResult, InferView } from "@doeixd/tanstackstart-db";
import type { InferEntity } from "@doeixd/tanstackstart-db/schema";

type Post = InferEntity<typeof schema.entities.post>;
type PostCard = InferView<typeof postCard>;
type PostResult = InferDbQueryResult<ReturnType<typeof db.q.post.byId>>;
```

## Testing

Testing utilities are split into a framework-neutral core plus React and
SolidJS 2.0 component renderers:

```ts
import {
  createMemoryStartDb,
  fixture,
  renderDbRoute,
  seedCollections,
} from "@doeixd/tanstackstart-db/testing";

const db = createMemoryStartDb(schema);
seedCollections(db, {
  user: [{ id: "user_1", name: "Ada" }],
});

const userCard = db.view("user", { id: true, name: true });
const user = fixture(userCard, { id: "user_1", name: "Ada" });

const { data } = await renderDbRoute(postRoute, {
  params: { postId: "post_1" },
});
```

- `@doeixd/tanstackstart-db/testing` — `createMemoryStartDb`, `seedCollections`,
  `fixture`, `listFixture`, `mockDbAction`, `renderDbRoute`, `waitFor`,
  `flushMicrotasks`.
- `@doeixd/tanstackstart-db/testing/react` — re-exports `./testing` plus
  `renderDbComponent` (React SSR renderer).
- `@doeixd/tanstackstart-db/testing/solid` — re-exports `./testing` plus
  `renderDbSolidComponent` (SolidJS 2.0 DOM/SSR renderer with `<DbProvider>`
  wrapping).

## Subpath exports

Every public entrypoint in `package.json` ships conditional `{ types, import }`
ESM exports (`sideEffects: false`), and all framework/adapter peer dependencies
are optional:

| Subpath                                             | Purpose                                                                                                                          | Optional Peer Dependencies                              |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `@doeixd/tanstackstart-db`                          | Core DB, views, queries, actions, optimistic cache, hydration, infinite queries, errors                                          | _(none — `@tanstack/db` is a direct dependency)_        |
| `@doeixd/tanstackstart-db/schema`                   | `defineDbSchema`, `defineEntity`, `entity`, `passthrough`, Standard Schema v1 types                                              | _(none)_                                                |
| `@doeixd/tanstackstart-db/react`                    | React 18/19 hooks, Suspense queries, `useListView`, `useLiveCollection`, components, file routes                                 | `react`, `@tanstack/react-router`                       |
| `@doeixd/tanstackstart-db/solid`                    | SolidJS 2.0 primitives, `<Loading>`/`<Errored>` async queries, `createListView`, `createLiveCollection`, components, file routes | `solid-js`, `@solidjs/web`, `@tanstack/solid-router`    |
| `@doeixd/tanstackstart-db/server`                   | `preloadDbRoute`, `createDbServerHandler`/`Action`/`Query`, `serializeDbError`/`deserializeDbError`, route hydration             | _(none)_                                                |
| `@doeixd/tanstackstart-db/query-collection`         | TanStack Query collection adapter (`queryCollection`)                                                                            | `@tanstack/query-core`, `@tanstack/query-db-collection` |
| `@doeixd/tanstackstart-db/local-storage-collection` | Browser/custom-storage persisted collection adapter (`localStorageCollection`)                                                   | _(none)_                                                |
| `@doeixd/tanstackstart-db/sync-collection`          | Generic adapter for Electric, PowerSync, or custom TanStack DB collections (`syncCollection`)                                    | _(none)_                                                |
| `@doeixd/tanstackstart-db/pagination`               | Cursor-paginated TanStack DB collection config (`paginatedCollectionOptions`)                                                    | _(none)_                                                |
| `@doeixd/tanstackstart-db/live-client`              | Reconnecting SSE `LiveClient` and `liveCollectionOptions`                                                                        | _(none)_                                                |
| `@doeixd/tanstackstart-db/live-server`              | Hardened `LiveEventBus`, `createLiveSseHandler`, `createLiveControlHandler`, `LivePubSubAdapter`                                 | _(none)_                                                |
| `@doeixd/tanstackstart-db/devtools`                 | Framework-neutral `inspectDb`, `subscribeDbDevtools`, `createDbDevtoolsController`                                               | _(none)_                                                |
| `@doeixd/tanstackstart-db/devtools/react`           | React `<DbDevtools />` inspector panel                                                                                           | `react`                                                 |
| `@doeixd/tanstackstart-db/devtools/solid`           | SolidJS 2.0 `<DbDevtools />` inspector panel                                                                                     | `solid-js`, `@solidjs/web`                              |
| `@doeixd/tanstackstart-db/testing`                  | Framework-neutral memory DB, seeding, fixtures, action mocks, route loader harness                                               | _(none)_                                                |
| `@doeixd/tanstackstart-db/testing/react`            | `./testing` + `renderDbComponent` for React                                                                                      | `react`, `react-dom`                                    |
| `@doeixd/tanstackstart-db/testing/solid`            | `./testing` + `renderDbSolidComponent` for SolidJS 2.0                                                                           | `solid-js`, `@solidjs/web`                              |

## Development

This repository uses [Vite+](https://viteplus.dev/guide/):

```bash
vp install
vp check
vp test
vp run build
```
