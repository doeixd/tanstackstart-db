# Current Progress

Last updated: 2026-12-22

## Snapshot of Current State

- **Version in `package.json`**: `0.2.0` (release-prepped; ready to commit, tag `v0.2.0`, and publish)
- **Latest commit**: `aef76d2` (working tree contains completed **Phases 0–5** upgrades, ready for review/release!)
- **Authoritative roadmap**: [`ROADMAP.md`](./ROADMAP.md)
  - **Phase 0 (Baseline Hygiene & P0 Fixes)**: ✅ **COMPLETED**
  - **Phase 1 (Core Decoupling, Modularity & Packaging)**: ✅ **COMPLETED**
  - **Phase 2 (`@tanstack/db` 1.0 RC & Adapter Hardening)**: ✅ **COMPLETED**
  - **Phase 3 (First-Class SolidJS 2.0 & TanStack Start Solid)**: ✅ **COMPLETED**
  - **Phase 4 (Security, Reactive Tracking, Core DX & Start Server Fns)**: ✅ **COMPLETED**
  - **Phase 5 (Devtools, Packaging Verification, Test Decomposition, Integration Suites & Docs Overhaul)**: ✅ **COMPLETED** (`vp check` 0 warnings/errors across 82 files, `vp run build` 51 dist files across 17 subpaths, `vp test run` **300/300 passing** across 24 suites with zero React `act(...)`, Solid 2.0 dev/diagnostic, or TanStack DB unindexed-join warnings)
- **Dependencies**: Installed via `vp install` (`node_modules/` present).

---

## Completed Milestones

### Phase 5 — Devtools, Packaging Verification & Documentation Polish (2026-12-22) ✅

- [x] **Devtools (`./devtools`, `./devtools/react`, `./devtools/solid`)**:
  - Added non-enumerable `dbTrackerSymbol` telemetry hook in [`src/internal/symbols.ts`](./src/internal/symbols.ts) & [`src/db.ts`](./src/db.ts) (zero runtime overhead when unused).
  - Implemented framework-neutral [`src/devtools.ts`](./src/devtools.ts) (`inspectDb`, `subscribeDbDevtools`, `createDbDevtoolsController`), React `<DbDevtools />` ([`src/devtools-react.ts`](./src/devtools-react.ts)), and SolidJS 2.0 `<DbDevtools />` ([`src/devtools-solid.ts`](./src/devtools-solid.ts)), verified in [`tests/devtools.test.ts`](./tests/devtools.test.ts) (6/6 passing, zero Solid 2.0 dev/diagnostic warnings).
- [x] **Export-Contract & CI Verification**:
  - Added [`tests/exports-contract.test.ts`](./tests/exports-contract.test.ts) (8/8 passing) validating all 17 `package.json` subpath exports against `vite.config.ts` `pack.entry` and built `dist/*.mjs` + `dist/*.d.mts` files (conditional key order, optional peer deps, zero bundled peers, zero broken relative imports), and updated [`.github/workflows/ci.yml`](./.github/workflows/ci.yml).
- [x] **Documentation Overhaul**:
  - Modernized [`README.md`](./README.md) (React + SolidJS 2.0 quick-start + 17-subpath exports table), [`docs/README.md`](./docs/README.md), [`docs/devtools.md`](./docs/devtools.md), and [`docs/pagination.md`](./docs/pagination.md) (fixed `.page(...)` drift and documented both `createInfiniteQuery` and `paginatedCollectionOptions`), and added [`docs/solid.md`](./docs/solid.md) and [`docs/live-transport.md`](./docs/live-transport.md).
- [x] **End-to-End Integration Suites & Discovered Bug Fixes**:
  - Added [`tests/integration-react-fullstack.test.ts`](./tests/integration-react-fullstack.test.ts) (4 E2E tests), [`tests/integration-solid-fullstack.test.ts`](./tests/integration-solid-fullstack.test.ts) (4 E2E tests), and [`tests/integration-realtime-e2e.test.ts`](./tests/integration-realtime-e2e.test.ts) (3 E2E tests) covering full SSR -> confirmed-only hydration -> optimistic actions/rollback -> live nested views -> Devtools -> multi-node authenticated SSE wire -> simultaneous React + Solid 2.0 consumption.
  - Fixed 4 real bugs surfaced by the integration tests: removed owned-scope `ensurePayloadHydrated` inside `createMemo` in [`src/solid/route.ts`](./src/solid/route.ts), enabled eager `BasicIndex` auto-indexing on `TanStackCollection` in [`src/collection.ts`](./src/collection.ts), mounted route components via `createElement(RouteComponent, ...)` inside `DbStatusContext.Provider` in [`src/react/route.ts`](./src/react/route.ts), and bypassed `desiredSize <= 0` drops for SSE `__dropped`/`connected` control frames in [`src/live-server.ts`](./src/live-server.ts).
- [x] **Test Suite Decomposition, Cast Burndown & Changelog**:
  - Split monolithic `tests/index.test.ts` (3,955 lines, 126 tests) into 7 domain suites (`core-schema-crud`, `core-queries-views`, `core-adapters-hydrate`, `core-infinite`, `react-hooks-components`, `react-routes`, `testing-helpers`) with zero React `act(...)` warnings.
  - Eliminated all 30 avoidable type casts (`30 → 0`) across `local-storage-collection.ts`, `sync-collection.ts`, `query-collection.ts`, `collection.ts`, `testing.ts`, and `devtools.ts`.
  - Added `[Unreleased]` section to [`CHANGELOG.md`](./CHANGELOG.md) and reconciled remaining TanStack DB 1.0 / devtools references in [`docs/design.md`](./docs/design.md), [`docs/optimistic-conflict-offline.md`](./docs/optimistic-conflict-offline.md), [`docs/views.md`](./docs/views.md), and [`docs/authorization.md`](./docs/authorization.md).

### Phase 4 — Robustness, Security, Reactive Tracking & Unified APIs (2026-12-22) ✅

- [x] **Core Lifecycle, Cache & DX** ([`src/action.ts`](./src/action.ts), [`src/transaction.ts`](./src/transaction.ts), [`src/cache.ts`](./src/cache.ts), [`src/tracker-api.ts`](./src/tracker-api.ts), [`src/schema.ts`](./src/schema.ts), [`src/query-compiler.ts`](./src/query-compiler.ts), [`src/query.ts`](./src/query.ts), [`src/bundle.ts`](./src/bundle.ts), [`src/hydrate.ts`](./src/hydrate.ts), [`src/infinite.ts`](./src/infinite.ts), [`src/db.ts`](./src/db.ts)):
  - Capped `ActionTracker` submission history (`maxSubmissionsPerAction`, default `50`), fixed lifecycle ordering so `onSuccess`/`onError` await before `onSettled`, added `onHookError`, scoped `acceptNativeMutations` to touched collections, removed double `cache.rollback()`, fixed `createDbActionSubmission` unhandled rejection trap, and added `AbortSignal` support across queries, bundles, `preloadDb`, and actions + `[Symbol.dispose]()` on `DbInfiniteQuerySpec`.
  - Parameterized `OptimisticCache<Schema>`, guarded prototype keys, made `rollback()` exception-safe (LIFO full unwind + `AggregateError`), tightened `increment` numeric checks, and hardened native `upsert`.
  - Fixed `pending.field` custom key lookup + nullish safety, added `Prettify<T>`, supported `interface`-declared entity types (`NormalizeObject`) + literal `EntityKey` inference without `as const`, and guarded generated query helper name collisions.
  - Verified with 20 tests in [`tests/phase4-core-hardening.test.ts`](./tests/phase4-core-hardening.test.ts).
- [x] **Live SSE Security, Scaling & Client Resilience** ([`src/live-server.ts`](./src/live-server.ts), [`src/live-client.ts`](./src/live-client.ts)):
  - Added `authenticate` (`401`), `authorizeSubscribe` (`403`), connection-to-principal ownership binding with `matchPrincipal` (`403`), `POST`-only (`405`), `application/json` (`415`), `allowedOrigins`/`requireOrigin` CSRF check (`403`), streaming UTF-8 byte-count body cap (`413`), and `maxSubscriptions` (`429`).
  - Added immediate dead-stream cleanup on enqueue/heartbeat/abort/cancel errors, pluggable `LivePubSubAdapter` with origin deduplication, lifecycle hooks (`onConnect`, `onDisconnect`, `onSubscribe`, `onUnsubscribe`, `onError`), and `[Symbol.dispose]()`.
  - Hardened `LiveClient` with full-jitter exponential backoff, `maxReconnectAttempts`, full listener detachment on reconnect/disconnect, reactive `onStatusChange`/`subscribeStatus`, and `[Symbol.dispose]()`.
  - Verified with 19 wire-level tests in [`tests/phase4-live-security.test.ts`](./tests/phase4-live-security.test.ts).
- [x] **TanStack Start Server Helpers & Typed Router `$param` Inference** ([`src/server.ts`](./src/server.ts), [`src/route-core.ts`](./src/route-core.ts), [`src/react/route.ts`](./src/react/route.ts), [`src/solid/route.ts`](./src/solid/route.ts)):
  - Upgraded `preloadDbRoute` to preserve full `StartDb<Schema, Actions>` generics with fragments, bundles, `.defer()`, `.preloadOnly()`, `requireViews`, `snapshot` modes, and `AbortSignal`.
  - Added `createDbServerHandler`, `createDbServerAction`, `createDbServerQuery`, `serializeDbError`, and `deserializeDbError` for `@tanstack/react-start` and `@tanstack/solid-start` `createServerFn`.
  - Added `ExtractRouteParams` / `RouteParams` literal `$param` inference, typed `validateSearch`/`beforeLoad`/`loaderDeps`, and typed `BuiltDbFileRoute` return types on both React and Solid route builders.
  - Verified with [`tests/phase4-server-router.test.ts`](./tests/phase4-server-router.test.ts) and [`tests/phase4-server-router.test-d.ts`](./tests/phase4-server-router.test-d.ts) (**275/275 tests passing**, 0 warnings/errors).

### Phase 3 — First-Class SolidJS 2.0 & TanStack Start Solid (2026-12-22) ✅

- [x] Added reactive `ActionTracker.subscribe`/`notify` + `StartDb.subscribe` ([`src/action.ts`](./src/action.ts), [`src/query.ts`](./src/query.ts), [`src/db.ts`](./src/db.ts)) and wired reactive `useDbPending` / `useDbSubmissions` in both React ([`src/react/context.ts`](./src/react/context.ts)) and Solid 2.0 ([`src/solid/context.ts`](./src/solid/context.ts)).
- [x] Added [`./solid`](./src/solid.ts) (`src/solid/{context,queries,collections,actions,components,route,index}.ts`) targeting `solid-js@2.0.6`, `@solidjs/web@2.0.6`, and `@tanstack/solid-router@2.0.0-rc.12`:
  - `<DbContext value={db}>` / `DbProvider`, `useDb`, `useDbCollections`, reactive `useDbPending` & `useDbSubmissions`, `useDbStatus`.
  - Split-phase `createEffect` live queries (`createDbLiveQuery`, `createDbLiveQueryState`), Solid 2.0 async-graph `createDbAsyncQuery` integrated with `<Loading>` & `<Errored>` + live updates, and `createDbLiveInfiniteQuery`.
  - Keyed fine-grained `createListView` (`createStore` + `reconcile`), `createRefetchPaginated`, `createLiveCollection`, and `createDbAction`.
  - Prop-reactivity-preserving `createDbComponent` (using Solid 2.0 `merge(...)`) and `createDbFileRouteFactory` sharing [`src/route-core.ts`](./src/route-core.ts) with React (concurrent SSR isolation, idempotent auto-hydration, unwrapping Solid Router's `useLoaderData()` accessor).
- [x] Added [`./testing/solid`](./src/testing-solid.ts) (`renderDbSolidComponent`) and updated [`package.json`](./package.json) & [`vite.config.ts`](./vite.config.ts) (`exports`, optional peer deps, `neverBundle`, Vitest browser-condition resolution for Solid 2.0).
- [x] Verified with [`tests/solid.test.ts`](./tests/solid.test.ts) (16/16 tests, zero `console.warn` & zero Solid 2.0 `OBSERVE.diagnostics` warnings), [`tests/solid.test-d.ts`](./tests/solid.test-d.ts) (`expectTypeOf` + `@ts-expect-error`), and bidirectional React/Solid isolation checks in [`tests/framework-neutral-core.test.ts`](./tests/framework-neutral-core.test.ts) (**227/227 tests passing**, 0 warnings/errors).

### Phase 2 — Ecosystem Upgrade (`@tanstack/db` 1.0 RC & Adapter Hardening) (2026-12-22) ✅

- [x] Upgraded to `@tanstack/db@1.0.0-rc.1.10`, `@tanstack/query-db-collection@1.5.5`, `@tanstack/query-core@5.108.9`, and `@tanstack/react-router@1.171.0`.
- [x] Migrated `transaction.isPersisted.promise` → `transaction.when("settled")` via [`awaitTransactionSettled`](./src/transaction.ts) across `action.ts` & `crud-actions.ts`.
- [x] Centralized confirmed/debug state extraction in [`src/internal/confirmed-state.ts`](./src/internal/confirmed-state.ts) (supporting `$hasPendingWrites`), mapped collection status/crashed/error states in [`src/collection.ts`](./src/collection.ts), and updated [`src/query-collection.ts`](./src/query-collection.ts) for explicit post-mutation `utils.refetch()` with `{ refetch: false }` opt-out.
- [x] Fixed double Standard Schema validation via [`src/internal/validation.ts`](./src/internal/validation.ts) so transforming (`Input !== Output`) and async Standard Schemas work cleanly alongside direct collection-level validation.
- [x] Hardened [`src/hydrate.ts`](./src/hydrate.ts) (shape & array validation, `Object.hasOwn` guard) and [`src/local-storage-collection.ts`](./src/local-storage-collection.ts) (`onInsert`/`onUpdate`/`onDelete` overrides, `dehydrateDebug`, SSR storage guard), and verified with [`tests/phase2-db1-adapters.test.ts`](./tests/phase2-db1-adapters.test.ts) (210/210 tests passing).

### Phase 1 — Core Decoupling, Modular Architecture & Packaging Modernization (2026-12-22) ✅

- [x] Severed ALL runtime coupling from core to React/Router:
  - Removed runtime `./react.ts` imports from [`src/db.ts`](./src/db.ts) & [`src/bundle.ts`](./src/bundle.ts) via [`src/internal/framework-hooks.ts`](./src/internal/framework-hooks.ts) (auto-registered when `./react` is imported).
  - Broke circular imports between `db.ts` and collection adapters via [`src/collection-definition.ts`](./src/collection-definition.ts).
  - Removed top-level `react`/`react-dom` imports from [`src/pagination.ts`](./src/pagination.ts), [`src/live-client.ts`](./src/live-client.ts), and [`src/testing.ts`](./src/testing.ts); moved React collection hooks to [`src/react/collections.ts`](./src/react/collections.ts) and React component SSR testing to [`src/testing-react.ts`](./src/testing-react.ts) (`./testing/react`).
- [x] Decomposed monoliths & extracted shared routing core:
  - Split `src/db.ts` (1,378 lines → ~315 lines) into `src/internal/{sanitize,symbols,framework-hooks}.ts`, `src/collection-definition.ts`, `src/tracker-api.ts` (with deep structural `deepEqual` `inputMatches`), `src/bundle.ts`, `src/view-materialize.ts`, `src/query-compiler.ts`, and `src/crud-actions.ts`.
  - Extracted 100% framework-neutral [`src/route-core.ts`](./src/route-core.ts) for sharing across React and Solid 2.0.
  - Split `src/react.ts` (56 KB) into `src/react/{context,queries,collections,actions,components,route,index}.ts` with `src/react.ts` as a thin barrel.
- [x] Standardized errors & actions:
  - Moved `DbActionError` & `isDbActionError` to [`src/errors.ts`](./src/errors.ts), made `DbAuthError extends DbActionError`, forwarded `{ cause }` to `super(message, { cause })`, set `.name` on all error classes, and added `isDbNotFoundError`.
  - Fixed `InferDbActionInput` / `InferDbActionResult` constraints (`DbAction<any, any>`) and added direct Standard Schema v1 support in `action.input(...)`.
- [x] Modernized packaging, CI & tests:
  - Fixed [`package.json`](./package.json) (moved `@types/react` & `react` to `devDependencies`, marked all framework/query peers optional, added explicit `{ types, import }` conditional `exports` for all 12 subpaths, updated `prepublishOnly`) and [`vite.config.ts`](./vite.config.ts) (`exports: false`, `neverBundle`, `src/testing-react.ts` entry).
  - Added [`.gitattributes`](./.gitattributes), [`.github/workflows/ci.yml`](./.github/workflows/ci.yml), [`tests/types.test-d.ts`](./tests/types.test-d.ts) (`expectTypeOf` + `@ts-expect-error`), and [`tests/framework-neutral-core.test.ts`](./tests/framework-neutral-core.test.ts) (AST static + runtime + `dist/*.mjs` verification).

### Phase 0 — Baseline Hygiene & Critical (P0) Runtime Fixes (2026-12-22) ✅

- [x] Restored dependencies (`vp install`), added `tests/setup.ts` (`IS_REACT_ACT_ENVIRONMENT` + Web Storage fallback for Node 25 + jsdom), and verified clean `vp check`, `vp test run` (202/202 passing), and `vp run build`.
- [x] Reconciled prior uncommitted files: rewrote [`tests/audit-regressions.test.ts`](./tests/audit-regressions.test.ts) with real behavioral + wire-format SSE + `useListView`/`useLiveCollection` tests, and restored `"confirmed-only"` snapshot safety + `dehydrateDebug` in [`src/sync-collection.ts`](./src/sync-collection.ts) & [`src/collection.ts`](./src/collection.ts).
- [x] Fixed **Live SSE Transport** ([`src/live-server.ts`](./src/live-server.ts), [`src/live-client.ts`](./src/live-client.ts)):
  - Added named `"connected"` and `"__dropped"` EventSource listeners (unbreaking real-browser connections).
  - Replaced monotonic `eventsSent`/`bytes` bricking with drain-window + `ReadableStream` `desiredSize` backpressure, real SSE `id:` lines, and `onClose` stream/heartbeat/abort cleanup on `bus.close()`.
  - Handled partial field-only updates and connection-scoped invalidations; removed duplicate `liveCollectionOptions` subscription; populated `getItems()` on `initialFetch`/`refetch`; fixed `refetch()` updating existing keys; fixed `useLiveCollection` `collection.toArray` getter + typed overloads.
- [x] Fixed **Pagination** ([`src/pagination.ts`](./src/pagination.ts)):
  - Replaced `collection.toArray()` method calls with `collection.toArray` getter reads; cached `getCollection()` ref with dynamic `size` getter; fixed `CollectionConfig` `TUtils` generic & structural `PaginatedCollectionLike` so `useListView` / `useRefetchPaginated` type-check without casts.
  - Wired real `AbortController` cancellation on `refetchFirstPage()` / `dispose()`, and preserved existing rows if `refetchFirstPage()` fails.
- [x] Fixed **Core Runtime & Type Safety** ([`src/schema.ts`](./src/schema.ts), [`src/query.ts`](./src/query.ts), [`src/view.ts`](./src/view.ts), [`src/db.ts`](./src/db.ts), [`src/infinite.ts`](./src/infinite.ts), [`src/local-storage-collection.ts`](./src/local-storage-collection.ts)):
  - Fixed `EntityInput`/`EntityOutput`/`SchemaOutput` via `NonNullable<...["types"]>` + `passthrough<Value>(): StandardSchemaV1<Value, Value>` so Standard Schema v1 libraries & `passthrough` preserve strict input/output inference.
  - Fixed `stripVirtualProps` to preserve `Date`, `Map`, `Set`, `RegExp`, class instances, domain `$*` fields, and array elements while stripping only known TanStack DB virtual keys.
  - Fixed `DbQuerySpec.as(view)` to enforce matching entity names, preserve array cardinality & nullability, make `.many()`/`.list()` idempotent on arrays, and support `MemoryCollection` lists & nested relationships; fixed `pickView` nullish/array handling, non-mutating `freezeView`, and hardened `satisfiesView`/`validateNestedViews`.
  - Fixed `db.extendActions(...).extendActions(...)` chaining, loud error on bare `queryCollection` receiving `queryKey`/`queryFn`, native left-join preservation of un-folded local FK columns, O(N+M) `materializeView` indexing, and optional-FK `undefined === undefined` false matches.
  - Fixed `createInfiniteQuery` lazy start, non-native `firstPage()` warming, live updates on pages ≥ 1 without stale-closure overwrites, and `dispose()` rejecting pending `loadMore()`.
  - Hardened `localStorageCollection` SSR storage lookup and draft-mutation hydration.
- [x] Fixed **React SSR, `<StrictMode>`, Suspense & Route Hydration** ([`src/react.ts`](./src/react.ts)):
  - Isolated per-request route loader metadata (`db`, `status`, `deferredResources`) via `WeakMap<object, RouteLoadMeta>` to eliminate cross-request SSR data leaks.
  - Fixed `useDbLiveInfiniteSuspenseQuery` to actually throw `resource.promise` / `state.error`.
  - Fixed `useDbAction` `mountedRef` under `<StrictMode>` and memoized `run`.
  - Fixed `<StrictMode>` / concurrent-render subscription deaths & leaks in `useDbLiveSuspenseQuery`, `useDbOwnedQueries`, `useDbLiveInfiniteQuery`, and `useDbLiveInfiniteSuspenseQuery`.
  - Wired automatic idempotent client-side hydration of `DbRouteLoaderPayload` snapshots on route component render.
- [x] Added [`tests/phase0-p0-fixes.test.ts`](./tests/phase0-p0-fixes.test.ts) covering all Phase 0 fixes (including real `<StrictMode>`, real `<Suspense fallback>`, concurrent SSR isolation, client auto-hydration, and `@ts-expect-error` compile-time checks).

### Earlier Milestones (v0.0.1 – v0.0.4)

- [x] **v0.0.1**: Core schema, views, generated queries/actions, local/Query/localStorage/sync adapters, React hooks/routes/components, confirmed-state hydration, testing helpers, deep-dive docs.
- [x] **v0.0.2**: `defineEntity()`, `DbQueryBundle`, `EntityCache`/`SelectedEntityCache`, tutorial & request docs.
- [x] **v0.0.3**: `./pagination` cursor-based `paginatedCollectionOptions`, `useListView`, `useRefetchPaginated`.
- [x] **v0.0.4**: `./live-server` & `./live-client` SSE live transport.

---

## Remaining Work & Next Agent Pickup Instructions

> ⚠️ **Zero-trust reminder:** Much of `0.0.1`–`0.0.4` was produced by earlier, weaker agents.
> Continue enforcing the **Codebase Provenance & Zero-Trust Quality Standard** and the
> **TypeScript DX, Inference & Safety Standard** in [`ROADMAP.md`](./ROADMAP.md).

All roadmap phases (**Phases 0–5**) and end-to-end integration suites are complete and verified (`vp check` 0 warnings/errors across 82 files, `vp run build` 51 dist files across 17 subpaths, `vp test run` **300/300 tests passing** across 24 suites).

Ready for release:

1. Commit the working tree, tag `v0.2.0`, push to origin, and publish (`pnpm publish`).
2. Optionally add runnable example apps (`examples/tanstack-start-react`, `examples/tanstack-start-solid`).
