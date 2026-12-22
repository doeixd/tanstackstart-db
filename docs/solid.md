# SolidJS 2.0 & TanStack Start Solid

`@doeixd/tanstackstart-db/solid` and `@doeixd/tanstackstart-db/testing/solid`
provide first-class **SolidJS 2.0** and **TanStack Start Solid** integration on
top of the same framework-neutral `StartDb` core used by React.

All primitives are built natively for SolidJS 2.0's reactivity model:

- Split-phase `createEffect(compute, apply)` for live subscriptions and
  collection sync.
- Async reactive graph (`createMemo(async () => ...)`) integrated with
  `<Loading>` and `<Errored>` boundaries.
- Fine-grained store reconciliation (`createStore` + `reconcile`) for stable
  keyed rows under `<For>`.
- `<Context value={...}>` syntax (no `.Provider`), `merge(...)` prop
  preservation, and identical SSR/client owner graphs.
- Zero SolidJS 2.0 dev warnings (`OBSERVE.diagnostics` clean).

---

## 1. Installation & peer dependencies

Install the core package alongside SolidJS 2.0 and TanStack Solid Router:

```bash
pnpm add @doeixd/tanstackstart-db @tanstack/db solid-js@^2.0.1 @solidjs/web@^2.0.1 @tanstack/solid-router
```

Supported peer dependency ranges (all optional in `package.json` so React-only
or core-only projects do not pull in Solid):

| Peer dependency          | Version range    | Required by                                      |
| ------------------------ | ---------------- | ------------------------------------------------ |
| `solid-js`               | `>=2.0.1 <3.0.0` | `./solid`, `./devtools/solid`, `./testing/solid` |
| `@solidjs/web`           | `>=2.0.1 <3.0.0` | `./solid`, `./devtools/solid`, `./testing/solid` |
| `@tanstack/solid-router` | `>=2.0.0-rc.0`   | `./solid` (`createDbFileRouteFactory`)           |

> **Note:** Importing `@doeixd/tanstackstart-db/solid` automatically registers
> the Solid adapter with the framework-neutral core, so `db.component(view)`
> works with Solid components when `./solid` is loaded.

---

## 2. Context & providers

Wrap your root layout in `<DbProvider db={db}>` (or use `<DbContext value={db}>`
directly):

```tsx
import { DbProvider, useDb, useDbCollections, useDbStatus } from "@doeixd/tanstackstart-db/solid";
import { db } from "./db";

export function App(props: { children?: unknown }) {
  return <DbProvider db={db}>{props.children}</DbProvider>;
}
```

- **`DbContext`** — `createContext<AnyStartDb | null>(null)` using Solid 2.0's
  `null` sentinel and `<DbContext value={db}>` JSX syntax.
- **`DbStatusContext`** — `createContext<DbStatus | null>(null)` carrying
  route loading, hydration, and deferred-query status.
- **`DbProvider`** — accepts `{ db, status?, children? }`. When `status` is
  omitted, any enclosing `DbStatusContext` is preserved rather than shadowed.
- **`useDb(db?)`** — reads the active `StartDb` from an explicit `db` argument
  or the nearest `<DbProvider>`. Throws if neither is available.
- **`useDbCollections(db?)`** — shorthand for `useDb(db).collections`.
- **`useDbStatus()`** — reads `DbStatusContext`, falling back to `emptyStatus`.

### Reactive pending & submission tracking

`useDbPending(db?)` and `useDbSubmissions(db?)` subscribe reactively to
`db.subscribe(...)` inside a split-phase effect so reading any predicate inside
JSX, a `createMemo`, or a `createEffect` compute phase re-runs automatically
when mutations start, persist, succeed, or fail:

```tsx
import { useDbPending, useDbSubmissions } from "@doeixd/tanstackstart-db/solid";

function SaveIndicator(props: { post: { id: string } }) {
  const pending = useDbPending();
  const submissions = useDbSubmissions();

  return (
    <div>
      <span>{pending.field(props.post, "likes") ? "Saving likes…" : "Saved"}</span>
      <span>{submissions.latest("post.patch")?.status ?? "idle"}</span>
    </div>
  );
}
```

Both hooks keep the SSR and client owner graphs identical by registering the
split-phase effect unconditionally and short-circuiting on `isServer` inside
the apply phase.

---

## 3. Live queries

All Solid query primitives accept `MaybeAccessor<Spec>` — either a direct
`DbQuerySpec` or a reactive accessor `() => DbQuerySpec` so switching IDs or
filters re-subscribes cleanly without recreating the component.

### `createDbLiveQuery` & `createDbLiveQueryState`

`createDbLiveQueryState(spec)` returns `Accessor<DbLiveQueryState<Result>>`,
where `DbLiveQueryState<Result>` is:

```ts
type DbLiveQueryState<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly value: T }
  | { readonly status: "error"; readonly error: unknown };
```

`createDbLiveQuery(spec)` is a convenience wrapper that returns
`Accessor<Result | undefined>` (`undefined` while loading or errored):

```tsx
import { createSignal } from "solid-js";
import { createDbLiveQuery, createDbLiveQueryState } from "@doeixd/tanstackstart-db/solid";
import { db } from "./db";

function PostViewer() {
  const [postId, setPostId] = createSignal("post_1");

  // Reactive accessor switching: resubscribes only when scope, cacheKey(), or metadata changes
  const post = createDbLiveQuery(() => db.q.post.byId(postId()));
  const state = createDbLiveQueryState(() => db.q.post.byId(postId()).required());

  return (
    <section>
      <button onClick={() => setPostId("post_2")}>Next post</button>
      <h2>{post()?.title ?? "Loading…"}</h2>
      {state().status === "error" && <p>Failed: {String(state().error)}</p>}
    </section>
  );
}
```

Recreating an equivalent spec inside `() => db.q.post.byId(postId())` does
**not** tear down and resubscribe when `spec.scope`, `spec.cacheKey()`, and
`spec.metadata` are unchanged.

### `createDbAsyncQuery` with `<Loading>` and `<Errored>`

`createDbAsyncQuery(spec)` integrates directly with SolidJS 2.0's native async
graph:

1. The initial read runs inside `createMemo(async () => id.spec.execute())`,
   suspending enclosing `<Loading>` boundaries and surfacing initial errors to
   `<Errored>`.
2. On the client, a split-phase `createEffect` subscribes to live collection
   updates (unless `spec.metadata.mode === "static"` or the spec has no native
   `queryBuilder`) and pushes incremental changes **without re-suspending**.

```tsx
import { Errored, Loading } from "solid-js";
import { createDbAsyncQuery } from "@doeixd/tanstackstart-db/solid";
import { db, postCard } from "./db";

function PostBody(props: { postId: string }) {
  const post = createDbAsyncQuery(() => db.q.post.byId(props.postId).as(postCard).required());

  return (
    <article>
      <h1>{post().title}</h1>
      <p>{post().likes} likes</p>
    </article>
  );
}

export function PostPanel(props: { postId: string }) {
  return (
    <Errored fallback={(err, reset) => <button onClick={reset}>Error: {String(err())}</button>}>
      <Loading fallback={<p>Loading post…</p>}>
        <PostBody postId={props.postId} />
      </Loading>
    </Errored>
  );
}
```

### `createDbLiveInfiniteQuery`

`createDbLiveInfiniteQuery(spec)` subscribes to a framework-neutral
`DbInfiniteQuerySpec` (from `createInfiniteQuery`) and returns fine-grained
accessors plus an imperative `loadMore()` function:

```tsx
import { For, Show } from "solid-js";
import { createDbLiveInfiniteQuery } from "@doeixd/tanstackstart-db/solid";
import type { DbInfiniteQuerySpec } from "@doeixd/tanstackstart-db";

function PostFeed(props: { feed: DbInfiniteQuerySpec<ReadonlyArray<PostCard>, number> }) {
  const query = createDbLiveInfiniteQuery(() => props.feed);

  return (
    <div>
      <Show when={query.status() === "ready"} fallback={<p>Loading feed…</p>}>
        <For each={query.pages()}>
          {(page) => <For each={page}>{(post) => <p>{post.title}</p>}</For>}
        </For>
        <Show when={query.hasNextPage()}>
          <button onClick={() => void query.loadMore()} disabled={query.isLoadingNext()}>
            {query.isLoadingNext() ? "Loading…" : "Load more"}
          </button>
        </Show>
      </Show>
    </div>
  );
}
```

Returned shape (`SolidLiveInfiniteQueryResult<Page, Param>`):

| Property        | Type                                        |
| --------------- | ------------------------------------------- |
| `status`        | `Accessor<"loading" \| "ready" \| "error">` |
| `pages`         | `Accessor<ReadonlyArray<Page>>`             |
| `pageParams`    | `Accessor<ReadonlyArray<Param>>`            |
| `hasNextPage`   | `Accessor<boolean>`                         |
| `isLoadingNext` | `Accessor<boolean>`                         |
| `error`         | `Accessor<unknown>`                         |
| `loadMore`      | `() => Promise<void>`                       |

---

## 4. Paginated & live collection primitives

### `createListView` & `createRefetchPaginated`

Consume cursor-paginated collections created with `paginatedCollectionOptions`
from `@doeixd/tanstackstart-db/pagination`:

```tsx
import { For, Show } from "solid-js";
import { createListView, createRefetchPaginated } from "@doeixd/tanstackstart-db/solid";

function CommentList() {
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

`createListView` projects rows through `view` and reconciles them into an
internal Solid 2.0 `createStore` via `reconcile(...)`, so surviving items keep
stable identity under `<For>`. Both `collection` and `view` accept
`MaybeAccessor<...>`.

Returned shape (`SolidListViewResult<View>`):

- `items: Accessor<ReadonlyArray<InferView<View>>>`
- `state: Accessor<SolidListViewState>` (`PaginationState`)
- `loadNext: Accessor<(() => Promise<PaginationLoadResult>) | undefined>`
- `loadPrevious: Accessor<(() => Promise<PaginationLoadResult>) | undefined>`
- `refetch: () => Promise<PaginationLoadResult>`

### `createLiveCollection`

Reactively read all rows from an SSE-backed live collection (created with
`liveCollectionOptions` from `@doeixd/tanstackstart-db/live-client`), with
optional view projection:

```tsx
import { For } from "solid-js";
import { createLiveCollection } from "@doeixd/tanstackstart-db/solid";

function LivePostList() {
  const posts = createLiveCollection({
    collection: livePosts,
    view: postCard,
  });

  return (
    <ul>
      <For each={posts()}>{(post) => <li>{post.title}</li>}</For>
    </ul>
  );
}
```

When `view` is omitted, `createLiveCollection({ collection })` returns
`Accessor<ReadonlyArray<TItem>>`. Both `collection` and `view` accept
`MaybeAccessor<...>`.

---

## 5. Actions (`createDbAction`)

`createDbAction(action)` wraps any `DbAction<Input, Result>` (generated CRUD,
custom `extendActions`, or bound `.with(...)` alias) and exposes reactive
lifecycle signals:

```tsx
import { createDbAction } from "@doeixd/tanstackstart-db/solid";
import { db } from "./db";

function LikeButton(props: { postId: string; likes: number }) {
  const patchPost = createDbAction(db.a.post.patch);

  return (
    <button
      disabled={patchPost.pending()}
      onClick={() =>
        void patchPost.run({
          id: props.postId,
          changes: { likes: props.likes + 1 },
        })
      }
    >
      {patchPost.pending() ? "Liking…" : `Like (${props.likes})`}
    </button>
  );
}
```

Returned shape (`SolidDbActionRunner<Input, Result>`):

| Member    | Type                                                       | Description                                                         |
| --------- | ---------------------------------------------------------- | ------------------------------------------------------------------- |
| `pending` | `Accessor<boolean>`                                        | `true` while `status() === "pending"`.                              |
| `status`  | `Accessor<"idle" \| "pending" \| "success" \| "error">`    | Current lifecycle status (`DbActionStatus`).                        |
| `result`  | `Accessor<Result \| undefined>`                            | Resolved result of the latest run.                                  |
| `latest`  | `Accessor<DbActionSubmission<Input, Result> \| undefined>` | Latest `DbActionSubmission` returned by `run(input)`.               |
| `error`   | `Accessor<unknown>`                                        | Latest rejection/throw error, cleared on the next `run` or `reset`. |
| `run`     | `(input: Input) => DbActionSubmission<Input, Result>`      | Triggers the action and returns its awaitable submission.           |
| `reset`   | `() => void`                                               | Resets `status`, `result`, `latest`, and `error` back to `"idle"`.  |

`createDbAction` tracks a monotonic run counter and registers `onCleanup` when
created inside an owner, preventing stale out-of-order completions or
post-disposal updates from overwriting state.

---

## 6. DB-bound components (`createDbComponent`)

`createDbComponent` has three overloads and uses Solid 2.0's `merge(...)` so
reactive props passed to the component stay fine-grained (never destructured
eagerly):

### View-bound component

```tsx
import { createDbComponent } from "@doeixd/tanstackstart-db/solid";
import { postCard } from "./views";

const PostCard = createDbComponent(postCard)((props) => (
  <article>
    <h2>{props.post.title}</h2>
    <p>{props.post.likes} likes</p>
  </article>
));
```

### View-bound component with actions

```tsx
const InteractivePostCard = createDbComponent(postCard)
  .actions(({ a }) => ({
    patch: a.post.patch,
  }))
  .render((props) => (
    <article>
      <h2>{props.post.title}</h2>
      <button
        disabled={props.pending.field(props.post, "likes")}
        onClick={() =>
          void props.actions.patch({
            id: props.post.id,
            changes: { likes: props.post.likes + 1 },
          })
        }
      >
        {props.post.likes}
      </button>
    </article>
  ));
```

### Component-owned queries

Use `createDbComponent(db)` (explicit DB) or `createDbComponent()` (reads from
`<DbProvider>`) to declare queries owned by the component. Owned queries execute
via `createDbOwnedQueries` — suspending `<Loading>` on initial load and
staying live via split-phase `createEffect` afterwards:

```tsx
const PostTitle = createDbComponent(db)
  .props<{ readonly postId: string }>()
  .views(({ props, q }) => ({
    post: q.post.byId(props.postId).as(postCard).required(),
  }))
  .render((props) => <h2>{props.post.title}</h2>);
```

`createDbActionGroup(actions)` is also exported as a zero-overhead identity
helper for grouping typed route/component actions.

---

## 7. File routes (`createDbFileRouteFactory`)

`createDbFileRouteFactory` compiles a fluent DB route contract into an official
`@tanstack/solid-router` `createFileRoute(path)(options)` route. It shares the
framework-neutral loading, staging, and hydration engine (`route-core.ts`) with
React.

```tsx
import {
  composeDbRouteFragments,
  createDbFileRouteFactory,
  type InferDbRouteActions,
  type InferDbRouteComponentProps,
  type InferDbRouteData,
} from "@doeixd/tanstackstart-db/solid";
import { db, postCard, commentCard } from "./db";

const createDbFileRoute = createDbFileRouteFactory({
  db,
  defaults: { hydrate: "route" },
});

// Reusable fragment
const postFragment = createDbFileRoute.fragment(({ params, q }) => ({
  post: q.post.byId(params.postId).as(postCard).required(),
}));

const postWithComments = composeDbRouteFragments(postFragment, ({ data, q }) => ({
  comments: q.comment.byPost(data.post.id).as(commentCard),
}));

// Literal `$postId` is inferred automatically as `{ readonly postId: string }`
const postRoute = createDbFileRoute("/posts/$postId")
  .validateSearch((search) => ({ tab: String(search.tab ?? "overview") }))
  .views(postWithComments)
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
  ));

export const Route = postRoute.build();

type PostRouteData = InferDbRouteData<typeof postRoute>;
type PostRouteActions = InferDbRouteActions<typeof postRoute>;
type PostRouteProps = InferDbRouteComponentProps<typeof postRoute>;
```

Key behaviors:

- **Typed `$param` inference**: Passing a string literal like
  `"/posts/$postId/comments/$commentId"` narrows `params` in `.beforeLoad()`,
  `.queries()`, `.views()`, `.load()`, and `Route.useParams()` to
  `{ readonly postId: string; readonly commentId: string }`.
- **Solid Router accessor unwrapping**: `@tanstack/solid-router`'s
  `route.useLoaderData()` returns a Solid accessor `() => Data`. The compiled
  route component tracks it reactively inside `createMemo` and passes a
  `merge(...)`-composed props object to your component.
- **Concurrent SSR isolation**: Each `loader` execution runs in isolated
  per-request metadata (`WeakMap`) so concurrent SSR requests never overwrite
  each other's `db`, `status`, or deferred subscriptions.
- **Idempotent auto-hydration**: With `hydrate: "route"` (default), the loader
  returns `{ data, snapshot }` (confirmed-only by default) and the compiled
  route component hydrates the client DB idempotently via `ensurePayloadHydrated`
  before rendering and inside a split-phase `createEffect`.
- **Automatic cleanup**: Retained deferred/infinite subscriptions are disposed
  when the route component cleans up. Loader-only callers can invoke
  `postRoute.dispose()`.

Builder methods:

- Router forwarding: `.validateSearch(validator)`, `.beforeLoad(handler)`,
  `.loaderDeps(handler)`, `.pendingComponent(fn)`, `.errorComponent(fn)`,
  `.notFoundComponent(fn)`, `.options(defaults)`.
- Data & actions: `.queries(fragment)`, `.views(fragment)`, `.actions(factory)`,
  `.component(fn)`.
- Execution & hooks: `.load({ params, context })`, `.hydrate(payload, context)`,
  `.dispose()`, `.build()`, `.useData()`, `.useActions()`, `.usePending()`,
  `.useSubmissions()`, `.useStatus()`, `.useDb()`, `.useCollections()`,
  `.useQuery(name)`.

---

## 8. Testing SolidJS 2.0 components

`@doeixd/tanstackstart-db/testing/solid` re-exports everything from
`@doeixd/tanstackstart-db/testing` (`createMemoryStartDb`, `seedCollections`,
`fixture`, `listFixture`, `mockDbAction`, `renderDbRoute`, `waitFor`,
`flushMicrotasks`) and adds `renderDbSolidComponent`:

```ts
import { flush } from "solid-js";
import {
  createMemoryStartDb,
  renderDbSolidComponent,
  seedCollections,
} from "@doeixd/tanstackstart-db/testing/solid";
import { DbProvider, createDbLiveQuery } from "@doeixd/tanstackstart-db/solid";

const db = createMemoryStartDb(schema);
seedCollections(db, {
  post: [{ id: "post_1", title: "Hello Solid 2", likes: 0 }],
});

const rendered = await renderDbSolidComponent(
  PostCard,
  { post: { id: "post_1", title: "Hello Solid 2", likes: 0 } },
  { db },
);

expect(rendered.html).toContain("Hello Solid 2");

// After reactive updates in DOM tests:
flush();
rendered.dispose();
```

`renderDbSolidComponent(component, props, options?)`:

- In DOM environments (`!isServer && typeof document !== "undefined"`), mounts
  into a detached `<div>` via `@solidjs/web`'s `render`, calls `flush()`, and
  returns `{ html (live getter), container, props, dispose }`.
- In server / non-DOM environments, renders via `@solidjs/web`'s
  `renderToString`.
- Passing `{ db, status? }` automatically wraps the component in `<DbProvider>`.

---

## 9. SolidJS 2.0 best practices

When building apps with `@doeixd/tanstackstart-db/solid`:

1. **Preserve prop reactivity**: Read `props.post.title` inside JSX or a
   `createMemo`, never destructure `({ post })` at component setup time.
2. **Use `() => spec` for reactive queries**: Pass an accessor
   `createDbLiveQuery(() => db.q.post.byId(props.postId))` whenever query
   inputs depend on signals or props.
3. **Avoid top-level reactive reads & owned-scope writes**: SolidJS 2.0 emits
   dev diagnostics (`OBSERVE.diagnostics`) if reactive signals/props are read
   untracked at component setup or if signals are written inside a reactive
   computation. Use `untrack(...)` when reading once, and write signals inside
   event handlers or the apply phase of split-phase `createEffect(compute, apply)`.
4. **Account for microtask batching in tests**: SolidJS 2.0 batches signal
   updates asynchronously in microtasks. Call `flush()` from `solid-js` (or
   `await waitFor(...)` / `await flushMicrotasks()`) when asserting DOM or
   memo updates synchronously in tests.
5. **Keep SSR and client owner graphs identical**: Never wrap `createEffect` in
   `if (!isServer)`. Branch inside the apply callback instead (every primitive
   in `./solid` follows this rule).
6. **Use Solid 2.0 JSX idioms**: `<DbContext value={db}>` (no `.Provider`),
   `<Loading>` / `<Errored>`, `<For>` (and `<For keyed={false}>` instead of
   removed `Index`), `onSettled` (instead of removed `onMount`), and `merge` /
   `omit` / `snapshot` from `solid-js`.
