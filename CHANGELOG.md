# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-22

### Added

- **First-class SolidJS 2.0 & TanStack Start Solid support** (`./solid`, `./testing/solid`, `./devtools/solid`):
  - Context & reactive tracking: `DbContext`, `DbProvider`, `useDb`, `useDbCollections`, `useDbPending`, `useDbSubmissions`, `useDbStatus`.
  - Reactive query primitives: `createDbLiveQuery`, `createDbLiveQueryState`, `createDbAsyncQuery` (integrated with Solid 2.0 `<Loading>` / `<Errored>`), and `createDbLiveInfiniteQuery`.
  - Collection & action helpers: keyed fine-grained `createListView` (`createStore` + `reconcile`), `createRefetchPaginated`, `createLiveCollection`, and `createDbAction`.
  - Prop-reactivity-preserving `createDbComponent` (using Solid 2.0 `merge`), shared `createDbFileRouteFactory` for `@tanstack/solid-router`, and `renderDbSolidComponent` in `./testing/solid`.
- **Read-only, push-driven Devtools** (`./devtools`, `./devtools/react`, `./devtools/solid`):
  - Framework-neutral `inspectDb`, `subscribeDbDevtools`, and `createDbDevtoolsController` backed by a zero-overhead non-enumerable telemetry hook.
  - Collapsible `<DbDevtools />` panels for both React 18/19 and SolidJS 2.0.
- **TanStack Start server-function helpers** (`./server`):
  - `createDbServerHandler` (options-object overload), `createDbServerAction`, and `createDbServerQuery` with per-request `getDb`, Standard Schema v1 / function `input` validation, `authorize` gating, optional `"confirmed-only"` snapshot capture (`includeSnapshot`), and `AbortSignal` support.
  - Lossless error transport helpers: `serializeDbError`, `deserializeDbError`, and `isDbServerFnErrorPayload`.
- **Typed Router `$param` inference**:
  - `ExtractRouteParams` / `RouteParams` literal `$param` inference, typed `validateSearch` / `beforeLoad` / `loaderDeps`, and typed `BuiltDbFileRoute` return types on both React and Solid route builders.
- **Core DX & lifecycle ergonomics**:
  - Reactive `ActionTracker.subscribe` / `notify` and `StartDb.subscribe`, wiring reactive `useDbPending` / `useDbSubmissions` in React and Solid 2.0.
  - Bounded `ActionTracker` submission history (`maxSubmissionsPerAction`, default `50`) and `ActionDefinition.onHookError` / `ActionTrackerOptions.onHookError`.
  - `AbortSignal` support across queries, bundles, `preloadDb`, `preloadDbRoute`, actions, and server handlers, plus `[Symbol.dispose]()` on `DbInfiniteQuerySpec`, `LiveEventBus`, and `LiveClient`.
  - `Prettify<T>` clean hover types, `interface`-declared entity support (`NormalizeObject`), literal `EntityKey` inference without `as const`, direct Standard Schema v1 support in `action.input(...)`, and `isDbNotFoundError` alias.
  - `LivePubSubAdapter` for horizontal SSE scaling with origin deduplication, `LiveEventBus` lifecycle hooks (`onConnect`, `onDisconnect`, `onSubscribe`, `onUnsubscribe`, `onError`), and `LiveClient` `onStatusChange` / `subscribeStatus` + `maxReconnectAttempts`.
- **Documentation & verification suites**:
  - Added `docs/solid.md`, `docs/devtools.md`, and `docs/live-transport.md`; modernized `README.md`, `docs/README.md`, `docs/pagination.md`, `docs/design.md`, `docs/optimistic-conflict-offline.md`, `docs/views.md`, and `docs/authorization.md`.
  - Added export-contract (`tests/exports-contract.test.ts`), framework-neutrality (`tests/framework-neutral-core.test.ts`), full-stack React/Solid/realtime SSE integration suites (`tests/integration-*.test.ts`), and compile-time `.test-d.ts` suites.

### Changed

- **`@tanstack/db` 1.0 RC alignment**:
  - Upgraded to `@tanstack/db` `^1.0.0-rc.1` and `@tanstack/query-db-collection` `1.5.5`.
  - Migrated `transaction.isPersisted.promise` to `transaction.when("settled")` via `awaitTransactionSettled`.
  - Centralized confirmed-state extraction around `$hasPendingWrites`, mapped collection status/crashed/error states, and aligned `queryCollection` with explicit post-mutation `utils.refetch()` (with `{ refetch: false }` opt-out).
  - Eliminated double Standard Schema validation so transforming (`Input !== Output`) and async Standard Schemas work cleanly alongside collection-level validation.
- **Framework-neutral core decoupling**:
  - Removed all runtime imports of `react`, `react-dom`, `solid-js`, `@solidjs/web`, `@tanstack/react-router`, and `@tanstack/solid-router` from core and non-UI subpaths (`.`, `./schema`, `./server`, `./pagination`, `./live-client`, `./live-server`, `./testing`, `./devtools`, and collection adapters).
  - Extracted shared `src/route-core.ts` used by both React and Solid 2.0 route builders and decomposed monolithic core/React files into focused modules.
- **Generic `preloadDbRoute`**: Preserves full `StartDb<Schema, Actions>` generics and supports staged route fragments, bundles, `.defer()`, `.preloadOnly()`, `requireViews`, `snapshot` modes, and `AbortSignal`.
- **Hardened `OptimisticCache<Schema>`**: Typed against `Schema`, exception-safe LIFO full-unwind `rollback()` (aggregating multiple errors into `AggregateError`), stricter numeric `increment` validation, and hardened native `upsert`.
- **Packaging modernization**: Explicit `{ types, import }` conditional `exports` across all 17 subpaths, moved `react` / `@types/react` to `devDependencies`, marked all framework and query peer dependencies optional (`peerDependenciesMeta`), and updated `prepublishOnly` to `vp check && vp pack && vp test run`.
- **Error hierarchy standardization**: Consolidated `DbActionError` / `isDbActionError` into `src/errors.ts`, forwarded `{ cause }` to `super(message, { cause })`, and set explicit `.name` on every DB error class.

### Fixed

- **React SSR, `<StrictMode>`, Suspense & route hydration**:
  - Isolated per-request route loader metadata (`db`, `status`, `deferredResources`) in a `WeakMap` to eliminate cross-request SSR data leaks.
  - Fixed `useDbLiveInfiniteSuspenseQuery` to properly suspend by throwing `resource.promise` / `state.error`.
  - Fixed `useDbAction` `mountedRef` and `<StrictMode>` / concurrent-render subscription leaks across `useDbLiveSuspenseQuery`, `useDbOwnedQueries`, `useDbLiveInfiniteQuery`, and `useDbLiveInfiniteSuspenseQuery`.
  - Wired automatic idempotent client-side hydration of `DbRouteLoaderPayload` snapshots on route component render, mounted React route components via `createElement` inside `DbStatusContext.Provider` so `useDbStatus()` works inside route component bodies, and kept Solid 2.0 route hydration strictly inside split-phase `createEffect` `apply` to avoid owned-scope reactive writes on route navigation.
- **Core actions, queries, views & schemas**:
  - Fixed lifecycle ordering so `onSuccess` / `onError` await before `onSettled`, scoped `acceptNativeMutations` to collections touched by the transaction, removed double `cache.rollback()`, and prevented unhandled rejection traps in `createDbActionSubmission`.
  - Fixed `EntityInput` / `EntityOutput` / `SchemaOutput` (`NonNullable<...["types"]>`) and `passthrough<Value>()` inference for Standard Schema v1 libraries.
  - Fixed `stripVirtualProps` to preserve `Date`, `Map`, `Set`, `RegExp`, class instances, and domain `$*` fields while stripping only known TanStack DB virtual keys (`$collectionId`, `$key`, `$origin`, `$hasPendingWrites`, `$synced`).
  - Fixed `DbQuerySpec.as(view)` entity-name enforcement, array cardinality & nullability preservation, `.many()` / `.list()` idempotency, and `MemoryCollection` list & nested relationship support; fixed `pickView` nullish/array handling, non-mutating `freezeView`, optional-FK `undefined === undefined` false matches, and O(N+M) `materializeView` indexing.
  - Fixed `pending.field` custom key lookup + nullish safety, `db.extendActions(...)` chaining, generated query helper name collisions, enabled eager `BasicIndex` auto-indexing on `TanStackCollection` for native joins, and fixed `createInfiniteQuery` lazy start, non-native `firstPage()`, multi-page live updates, and `dispose()`.
- **Hydration & storage**:
  - Restored `"confirmed-only"` snapshot safety so pending optimistic overlays are never serialized by default, added `dehydrateDebug`, hardened `hydrateDb` shape/array validation, and hardened `localStorageCollection` SSR storage lookup and draft-mutation hydration.
- **Live SSE transport & pagination**:
  - Added named `"connected"` and `"__dropped"` EventSource listeners, replaced monotonic `eventsSent`/`bytes` bricking with drain-window + `ReadableStream` `desiredSize` backpressure (exempting `__dropped`/`connected` control frames) and real SSE `id:` lines, and handled partial field-only updates and connection-scoped invalidations.
  - Removed duplicate `liveCollectionOptions` subscription, populated `getItems()` on `initialFetch`/`refetch`, and fixed `refetch()` updating existing keys.
  - Replaced broken `collection.toArray()` method calls with `collection.toArray` getter reads across `./pagination` and live collection hooks, wired `AbortController` cancellation in `paginatedCollectionOptions`, and preserved existing rows when `refetchFirstPage()` fails.
  - Hardened `LiveClient` with full-jitter exponential reconnect backoff and complete listener detachment on reconnect/disconnect.

### Security

- **Hardened `./live-server` SSE & control endpoints**:
  - Added `authenticate` (`401`), `authorizeSubscribe` (`403`), connection-to-principal ownership binding with `matchPrincipal` (`403`), `POST`-only enforcement (`405`), `application/json` enforcement (`415`), `allowedOrigins` / `requireOrigin` CSRF checks (`403`), streaming UTF-8 byte-count body cap (`413`), and `maxSubscriptions` enforcement (`429`).
  - Added SSE `event` / `id` / `data` newline and NUL sanitization and immediate dead-stream cleanup on enqueue, heartbeat, abort, and cancel errors.
- **Prototype-pollution guards**: Blocked `__proto__`, `constructor`, and `prototype` keys across `stripVirtualProps`, `replaceDraft`, `OptimisticCache`, `hydrateDb`, and view materialization.

### Breaking Changes

- **React hooks moved out of framework-neutral subpaths**:
  - `useListView` and `useRefetchPaginated` moved from `@doeixd/tanstackstart-db/pagination` to `@doeixd/tanstackstart-db/react`.
  - `useLiveCollection` moved from `@doeixd/tanstackstart-db/live-client` to `@doeixd/tanstackstart-db/react`.
  - `renderDbComponent` moved from `@doeixd/tanstackstart-db/testing` to `@doeixd/tanstackstart-db/testing/react`.
- **Dependency requirements**: Upgraded `@tanstack/db` dependency to `^1.0.0-rc.1` (optional peers: `@tanstack/query-db-collection` `^1.5.0`, `solid-js` and `@solidjs/web` `>=2.0.1 <3.0.0`, `@tanstack/solid-router` `>=2.0.0-rc.0`).
- **`DbAuthError` inheritance**: `DbAuthError` now extends `DbActionError` directly. A denied `authorize` hook rejects with `DbAuthError` directly (so both `isDbAuthError(err)` and `isDbActionError(err)` are `true`) instead of wrapping `DbAuthError` as the `cause` of an outer `DbActionError`.
- **`queryCollection` strictness & mutation sync**: Passing `queryKey` / `queryFn` to bare `queryCollection` now throws an explicit error instead of silently ignoring options, and mutations perform explicit `utils.refetch()` unless `{ refetch: false }` is configured.

## [0.0.4] - 2026-06-03

### Added

- First-party SSE live transport (subpath exports `./live-client` and `./live-server`)
  - `createLiveClient({ url, controlUrl?, eventSourceCtor?, fetch?, reconnect?, ... })` — one per-app EventSource with automatic exponential-backoff reconnect
  - `liveCollectionOptions<TItem>({ id?, entity, getKey?, live, initialFetch?, fields?, onDeleteMissing? })` — TanStack DB `Collection` bound to a live stream
  - `useLiveCollection<TItem, View>({ collection, view? })` — reactive hook with view projection
  - Per-connection field-level subscription filters (`fields ∩ changed` intersection)
  - Per-record subscription filters (`subscribe(entity, cb, { id })`)
  - In-memory bounded subscriber queue with `__dropped` accounting
  - Resumable via `Last-Event-ID` (exposed, ready for durable backends)
  - `createLiveEventBus({ maxQueueSize? })` — server-side event multiplexer
  - `createLiveSseHandler(bus)(request)` — `text/event-stream` response with 30s heartbeat
  - `createLiveControlHandler(bus)(request)` — POST JSON for control messages (subscribe/unsubscribe)
  - Per-connection handle for server-pushed edge/invalidate events
- Tests: 41 new tests (16 live-client, 20 live-server, 5 integration) — total 180

## [0.0.3] - 2026-06-03

### Added

- `paginatedCollectionOptions()` for cursor-based paginated TanStack DB collections (`@doeixd/tanstackstart-db/pagination`)
  - Forward, backward, or bidirectional pagination via `direction`
  - `loadNextPage()` / `loadPreviousPage()` / `refetchFirstPage()` utilities
  - Built-in deduplication by `getKey`
  - `useListView()` React hook with reactive `[items, loadNext, loadPrevious, state]` tuple
  - `useRefetchPaginated()` for stable refresh callbacks
  - New subpath export `./pagination` in `package.json`
- Tests: 9 new integration tests for `paginatedCollectionOptions` (initial sync, loadNext, loadPrevious, dedup, refetch, errors, no-op)

## [0.0.2] - 2026-06-03

### Added

- `defineEntity()` object-form alias for `entity()` — named fields for larger schemas
- `DbQueryBundle`, `DbQueryBundleContext`, `DbQueryBundleStage` exports for composable query pipelines
- `EntityCache` and `SelectedEntityCache` type exports for optimistic cache integration
- New docs: `tutorial.md`, `requests.md`, `actions-live-views.md`

### Changed

- Expanded query bundle infrastructure in `db.ts` and `react.ts`
- Query collection adapter improvements

## [0.0.1] - 2026-06-02

### Added

- Initial release
- Schema-first entity definitions with Standard Schema validators
- Generated typed query helpers (`byId`, `all`, indexed, relationships)
- Generated optimistic CRUD actions (`create`, `patch`, `update`, `delete`)
- Custom action extensions via `extendActions`
- View masking with nested relationship projections
- Collection adapters: local, Query Collection, localStorage, sync engines
- React hooks: live queries, Suspense queries, infinite queries, status
- View-bound component builders with action integration
- DB file route builders for TanStack Router
- Route fragments and composition
- Action aliases with nested namespace resolution
- SSR hydration with confirmed-state snapshots
- Testing utilities: memory DBs, fixtures, mocks, render helpers

[0.0.3]: https://github.com/doeixd/tanstackstart-db/releases/tag/v0.0.3
[0.0.2]: https://github.com/doeixd/tanstackstart-db/releases/tag/v0.0.2
[0.0.1]: https://github.com/doeixd/tanstackstart-db/releases/tag/v0.0.1
[0.2.0]: https://github.com/doeixd/tanstackstart-db/releases/tag/v0.2.0
[0.0.4]: https://github.com/doeixd/tanstackstart-db/releases/tag/v0.0.4
