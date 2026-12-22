# Upgrade & Modernization Roadmap

This document is the authoritative, phased upgrade plan for `@doeixd/tanstackstart-db`.
It incorporates the full codebase audit (v0.0.4 + uncommitted working-tree state), the
transition to **@tanstack/db 1.0**, and the expansion to first-class **SolidJS 2.0** and
**TanStack Start Solid** (`@tanstack/solid-router` / `@tanstack/solid-start`) support
alongside React.

> **For incoming agents:** Read [`AGENTS.md`](./AGENTS.md), [`CURRENT_PROGRESS.md`](./CURRENT_PROGRESS.md),
> and this file before making changes. Execute phases in order unless the user directs otherwise,
> and check off items + update `CURRENT_PROGRESS.md` as each slice lands with passing `vp check`,
> `vp test`, and `vp run build`.

---

## Codebase Provenance & Zero-Trust Quality Standard

Much of the `0.0.1`–`0.0.4` codebase was generated rapidly by earlier, weaker agents. Our
2026-12-22 audit confirmed pervasive **reward-hacking, half-implemented stubs, mock-diverging
tests, doc hallucinations, and type-system bypasses**.

**Incoming agents MUST treat existing code, JSDoc, and passing tests with zero trust.**
Do not assume a feature works because a test passes or a doc describes it. Every module touched
during this upgrade must be audited against the following **Anti-Slop / Anti-Reward-Hacking
Checklist**:

### 1. Kill or Properly Implement Every Fake / No-Op Stub

- [ ] `src/db.ts` built-in `queryCollection` stub: accepts `queryKey`/`queryFn` in types/docs, silently ignores them and creates an empty local collection → **remove stub or delegate/fail loudly**.
- [ ] `src/action.ts` `.returns(View)`: currently a no-op returning `derive(definition)` unchanged → **either implement view-masked return narrowing + runtime masking, or remove from public API**.
- [ ] `src/cache.ts` `insertIntoList(_query, value)` & `cache.transaction(handler)`: ignore `_query` / have no rollback savepoint → **implement real savepoint rollback (or delegate to TanStack DB `createTransaction`) and remove fake list-insertion illusion**.
- [ ] `src/schema.ts` `field()`, `ref()`, `index()`, `unique()`: four identical unbranded `(name) => name` identity stubs → **either brand/use them meaningfully or remove dead API surface**.
- [ ] `src/query.ts` `.infinite(options)`: legacy disconnected stub → **reconcile with the unified pagination/infinite story or remove**.
- [ ] `src/server.ts` `createDbServerFn` / `createDbServerHandler`: 1-line `async (input) => handler(input)` identity wrappers → **implement real schema validation, auth/context hooks, and TanStack Start (`@tanstack/react-start` / `@tanstack/solid-start`) integration**.
- [ ] `src/live-server.ts` fake "bounded queue" (`eventsSent` counter that never decrements) & missing SSE `id:` headers → **implement real backpressure and real `id:` framing**.
- [ ] `src/react.ts` non-reactive `useDbPending` / `useDbSubmissions` / `useDbStatus` and non-suspending `useDbLiveInfiniteSuspenseQuery` → **implement real subscriptions and real suspension**.

### 2. Replace Rubber-Stamped / Mock-Diverging Tests with Real Behavioral Verification

- [ ] **Never mock away the wire or framework boundary under test**:
  - Replace hand-rolled EventSource mocks that emit `"message"` instead of `"connected"` with real byte-stream tests piping `createLiveSseHandler` output directly into `createLiveClient`.
  - Test React hooks inside real React `<StrictMode>` + real `<Suspense fallback>` + real `ErrorBoundary` rendering, asserting that fallbacks actually render and live updates survive StrictMode double-mount.
  - Test Solid 2.0 primitives inside real `solid-js` 2.0 reactive roots + `<Loading>` / `<Errored>` + `@solidjs/web` SSR (`renderToStringAsync`), verifying zero Solid 2.0 dev reactivity warnings.
- [ ] **Real compile-time type tests (`.test-d.ts`)**:
  - Replace fake "type-level" runtime tests with Vitest `expectTypeOf` + `@ts-expect-error` negative tests (proving invalid view fields, wrong entity views on `.as(view)`, invalid CRUD inputs with `passthrough<T>()`, and invalid route params fail to type-check!).
- [ ] **Audit every existing test in `tests/`** when touching a module: delete or rewrite tautological assertions (`toBeDefined()` / `toBeTruthy()` without behavioral checks) and verify each test actually fails when the feature under test is broken.

### 3. Burn Down Type Escapes & Silent Error Swallowing

- [ ] **Type-escape burn-down** (baseline: **83** `as never` / `as any` / `as unknown as` casts across `src/`, led by `db.ts` (21), `react.ts` (18), `live-client.ts` (8), `sync-collection.ts` (6), `query.ts` (5)):
  - Eliminate unsafe casts in public APIs and generics; isolate any genuinely unavoidable library-interop cast behind a tiny, documented internal helper with runtime invariants.
- [ ] **No silent `.catch(() => {})` or bare `catch {}` swallowing**:
  - Every caught error must be either surfaced to a rejection/error state, routed to a documented error hook, or explicitly narrowed (e.g., `DuplicateKeyError` only — never swallowing validation errors).

### 4. Reconcile Hallucinated Docs & JSDoc

- [ ] Verify every code snippet in `README.md`, `docs/*.md`, and JSDoc comments actually compiles against the real exported types (remove nonexistent `.page(cursor, 20)`, nonexistent `createDbFileRouteFactory(db).build("/path")`, wrong `"tanstackstart-db"` import specifiers, and false feature claims).

---

## Strategic Goals

1. **Zero-compromise correctness**: Fix all P0/P1 runtime bugs, SSE wire mismatches, SSR cross-request state leaks, React `<StrictMode>` subscription bugs, and type-safety holes.
2. **Best-in-class TypeScript DX, inference & safety**: Make end-to-end type inference feel effortless and rock-solid — zero manual generics from schema → collections → queries → views → actions → route loaders → React/Solid components → server functions, with readable IDE hover types (`Prettify`), strict compile-time guards (entity/field/relationship/param checking), full `interface` compatibility, near-zero unsafe casts, and a `.test-d.ts` suite with `@ts-expect-error` negative assertions.
3. **True framework-neutral core**: Guarantee `@doeixd/tanstackstart-db` (and its schema, query, view, action, cache, hydration, pagination-core, and live-transport-core primitives) has **zero runtime dependency** on React, Solid, or any router.
4. **Dual first-class framework adapters**: Support both **React 18/19 + TanStack Start React** and **SolidJS 2.0 + TanStack Start Solid** with idiomatic primitives for each framework (not lowest-common-denominator wrappers).
5. **Modern ecosystem alignment**: Upgrade cleanly to `@tanstack/db` 1.0, `@tanstack/query-db-collection` 1.5+, `@tanstack/react-router` / `@tanstack/solid-router` 2.0, Standard Schema v1 (`@standard-schema/spec`), ES2022 `Error.cause`, `AbortSignal`, and Explicit Resource Management (`Symbol.dispose`).
6. **Production-grade reliability & DX**: Modular codebase (no 50KB monoliths), hardened SSE server (auth, CSRF, streaming body cap, clean shutdown, pub/sub adapter), strict packaging (`exports` with `types`, `publint`, `attw`, CI), comprehensive tests (including type tests, StrictMode, real SSE wire E2E, Solid 2.0 SSR/hydration), and accurate docs.

---

## TypeScript DX, Inference & Safety Standard (Cross-Cutting Pillar)

Type safety and ergonomic inference are core selling points of `@doeixd/tanstackstart-db`. Every phase must advance and protect these guarantees:

- [ ] **Zero-annotation inference pipeline**: Defining a schema flows automatically into `db.collections.*`, `db.q.*`, `db.a.*`, `db.view(...)`, `createDbComponent(...)`, `createDbFileRoute(...)`, `preloadDbRoute(...)`, `useListView(...)`, and `useLiveCollection(...)` / `createLiveCollection(...)` without manual type annotations or casts.
- [ ] **Full Standard Schema v1 compatibility**: Extract `Input` and `Output` safely via `NonNullable<Schema["~standard"]["types"]>` so Zod, Valibot, ArkType, and `passthrough<T>()` all preserve distinct `Input` vs `Output` types (defaults, transforms, optional fields).
- [ ] **`interface` entity support**: Relax `extends Record<string, unknown>` constraints across `schema.ts`, `view.ts`, `collection.ts`, and `db.ts` so TypeScript `interface User { id: string; name: string }` works identically to `type User = { ... }` without degrading to `never`.
- [ ] **Compile-time relationship, key & view guards**:
  - Preserve literal `EntityKey<Entity>` (actual key field name, not union of all keys).
  - Validate relationship `entity`, `local`, and `foreign` field names at compile time inside `defineDbSchema`.
  - Enforce matching entity names on `DbQuerySpec.as(view)` while preserving array cardinality (`ReadonlyArray<...>`) and nullability (`| undefined`), and making `.many()`/`.list()` idempotent on arrays.
- [ ] **Action & Cache type safety**:
  - Fix `InferDbActionInput` / `InferDbActionResult` (`DbAction<any, any>`).
  - Make `action.with(bound)` omit bound keys AND allow 0-arg invocation `actions.likePost()` when all keys are bound.
  - Parameterize `OptimisticCache<Schema>` by schema so `cache.post(id).patch(...)` is fully typed per entity (no untyped `Record<string, unknown>`).
  - Preserve full DB action types inside `createDbComponent(view).actions(...)` (eliminate `AnyStartDb["a"]` erasure).
- [ ] **Typed TanStack Router / Start flow (React & Solid)**:
  - Infer route `params` from literal path strings (e.g. `"/posts/$postId"` → `{ postId: string }`) instead of `Record<string, string>`.
  - Flow `validateSearch`, `beforeLoad` context, and `loaderDeps` types into `.queries()`, `.views()`, `.actions()`, and `.component()`.
  - Return the real typed `FileRoute` from `.build()` instead of `unknown`.
- [ ] **Readable IDE hover types**: Apply a `Prettify<T>` utility at public boundaries (views, route component props, action inputs/results) so editors display clean flat object types instead of deeply nested conditional/intersection noise.
- [ ] **Compile-time `.test-d.ts` regression suite + `attw`**:
  - Maintain a dedicated `.test-d.ts` suite using `expectTypeOf` + `@ts-expect-error` negative tests for every public contract.
  - Verify published `.d.mts` declarations across `node16`, `nodenext`, and `bundler` moduleResolution via `@arethetypeswrong/cli` (`attw --pack`) in CI.
  - Burn down the baseline **83** `as never`/`as any`/`as unknown as` casts in `src/` toward near-zero.

---

## Target Package Architecture & Entrypoints

```txt
@doeixd/tanstackstart-db                  # Framework-neutral core (ZERO React/Solid/Router imports)
@doeixd/tanstackstart-db/schema           # Standard Schema v1 entity/relationship definitions
@doeixd/tanstackstart-db/server           # Framework-neutral preload/hydrate + Start server-fn helpers
@doeixd/tanstackstart-db/query-collection # TanStack Query collection adapter
@doeixd/tanstackstart-db/local-storage-collection
@doeixd/tanstackstart-db/sync-collection
@doeixd/tanstackstart-db/pagination       # Framework-neutral paginatedCollectionOptions + cursor core
@doeixd/tanstackstart-db/live-client      # Framework-neutral LiveClient + liveCollectionOptions
@doeixd/tanstackstart-db/live-server      # SSE event bus, handlers, auth & pub/sub hooks
@doeixd/tanstackstart-db/react            # React 18/19 hooks, DbProvider, component & TanStack React Router builders
@doeixd/tanstackstart-db/solid            # SolidJS 2.0 primitives, DbContext, component & TanStack Solid Router builders
@doeixd/tanstackstart-db/testing          # Framework-neutral memory DB, fixtures, mocks, waitFor
@doeixd/tanstackstart-db/testing/react    # React SSR/component/route test render helpers
@doeixd/tanstackstart-db/testing/solid    # Solid 2.0 SSR/component/route test render helpers
@doeixd/tanstackstart-db/devtools         # (Phase 5) Framework-neutral telemetry + React/Solid panels
```

_(Note on backwards compatibility: `./pagination` and `./live-client` currently export React hooks `useListView`, `useRefetchPaginated`, and `useLiveCollection`. Move those hooks to `./react` (and matching Solid primitives to `./solid`) with optional `./pagination/react` and `./live-client/react` shims if needed, or document cleanly as a pre-1.0 breaking change.)_

---

## Phase 0 — Baseline Hygiene & Critical (P0) Runtime Fixes ✅

Goal: Stabilize the existing codebase and eliminate every broken runtime path before refactoring.

### 0.1 Environment & Uncommitted Work Reconciliation

- [x] Run `vp install` to restore project-local `node_modules` and verify baseline `vp check` / `vp test` / `vp run build`.
- [x] Reconcile uncommitted changes in `src/react.ts`, `src/sync-collection.ts`, and `tests/audit-regressions.test.ts`:
  - Fix mismatched assertions in `tests/audit-regressions.test.ts` (`.kind` vs `.status`, `MAX_PAGE_SIZE` regex, `getState().loadedCount` vs `.items`, `bus.stats.dropped` accounting) and replace fake assertions with real behavioral tests.
  - Revert/fix `src/sync-collection.ts` `defaultDehydrate` regression (restore `"confirmed-only"` snapshot invariant + add `dehydrateDebug`).

### 0.2 Live SSE Transport P0 Fixes (`src/live-client.ts`, `src/live-server.ts`)

- [x] Attach `addEventListener("connected", ...)` (and `"__dropped"`) in `src/live-client.ts` (named SSE `event: connected` never triggers `onmessage` in browsers).
- [x] Fix `src/live-server.ts` backpressure accounting: replaced monotonic `eventsSent`/`bytes` with drain-window backpressure + `ReadableStream` `desiredSize` check + `onClose` teardown on `bus.close()`.
- [x] Emit SSE `id: <eventId>\n` header lines in `src/live-server.ts` so browser `Last-Event-ID` resumption actually works.
- [x] Handle partial field-only updates (`bus.update(entity, id, { changed })` without full `value`) and connection-scoped invalidations (`{ type: "invalid" }` without `entity`) cleanly on the client.
- [x] Fix `liveCollectionOptions` duplicate subscriptions (removed eager second `itemsCache` subscription), populated `getItems()` consistently, fixed `refetch()` updating existing keys instead of skipping `DuplicateKeySyncError`, and handled `event.type === "invalid"` by refetching.

### 0.3 Collection `toArray` Getter & Pagination P0 Fixes (`src/pagination.ts`, `src/live-client.ts`)

- [x] Replace broken `collection.toArray()` function calls with `collection.toArray` getter reads in `src/pagination.ts` and `src/live-client.ts` (and fix `CollectionConfig` `TUtils` generics + `useLiveCollection` overloads).
- [x] Fix `getCollection()` in `src/pagination.ts` returning a fresh object literal with stale `size` and detached methods.
- [x] Wire `AbortController` in `src/pagination.ts` so `refetchFirstPage()` and `dispose()` actually abort in-flight fetches; avoid wiping existing items before a refetch succeeds.

### 0.4 Core Runtime & Type-Safety P0 Fixes (`src/query.ts`, `src/schema.ts`, `src/db.ts`, `src/view.ts`, `src/infinite.ts`)

- [x] Fix `stripVirtualProps` (`src/query.ts`, `src/collection.ts`): preserve `Date`, `Map`, `Set`, `RegExp`, `URL`, `Uint8Array`, and class instances (recurse only on plain objects); strip only known TanStack DB virtual keys instead of arbitrary user `$*` fields; stop dropping array elements.
- [x] Fix `passthrough<Value>()` and `EntityInput`/`EntityOutput`/`SchemaOutput` (`src/schema.ts`) via `NonNullable<...["types"]>` so Standard Schema v1 libraries and `passthrough<Value>()` strongly type CRUD inputs and outputs.
- [x] Fix `DbQuerySpec.as(view)` (`src/query.ts`, `src/db.ts`, `src/view.ts`):
  - Preserve array cardinality (`ReadonlyArray<InferView<View>>`) and nullability (`InferView<View> | undefined`) in types, and make `.many()`/`.list()` idempotent on arrays.
  - Enforce entity-name compatibility between query and view at the type level.
  - Pass `resolveView` on non-native (`MemoryCollection`) queries and support top-level arrays + nullish passthrough in `pickView`.
- [x] Fix `freezeView` (`src/view.ts`) so it clones/does not freeze nested objects inside the original source row; harden `satisfiesView` (own-property checks + nested view validation) and validate `dbViewSymbol`.
- [x] Fix `createStartDbFromSchema`'s built-in `queryCollection` stub (`src/db.ts`) to throw loudly with clear guidance if `queryKey`/`queryFn` is passed without an adapter.
- [x] Fix `db.extendActions(...).extendActions(...)` (`src/db.ts`) losing earlier extensions by binding `extendActions` and `request` to the newly extended DB.
- [x] Fix native left-join view folding (`src/db.ts`) dropping `local` FK columns needed for un-folded relationships, optimize `materializeView` to O(N+M) index maps, and prevent `undefined === undefined` false relationship matches on optional foreign keys.
- [x] Fix `createInfiniteQuery` (`src/infinite.ts`): lazy start on subscribe (no eager leak), `firstPage()` using `.execute()` + warming `state`, live updates on pages ≥ 1 without stale-closure overwrites, reject in-flight `loadMore()` on `dispose()`, recompute `hasNextPage` on page 0 updates.

### 0.5 React SSR & StrictMode P0 Fixes (`src/react.ts`)

- [x] Eliminate the module-level mutable `state` singleton in `createRouteBuilder` (scope loader data, status, DB, and deferred resources per request via `WeakMap<object, RouteLoadMeta>` to stop cross-request SSR data leaks).
- [x] Fix `useDbLiveInfiniteSuspenseQuery` so it actually throws `resource.promise` while loading and `state.error` on error.
- [x] Fix `useDbAction` `mountedRef` bug under React 18/19 `<StrictMode>` (reset `mountedRef.current = true` inside `useEffect` + memoized `run`).
- [x] Fix `<StrictMode>` & concurrent-render subscription leaks/deaths in `useDbLiveSuspenseQuery`, `useDbOwnedQueries`, `useDbLiveInfiniteQuery`, and `useDbLiveInfiniteSuspenseQuery` (microtask-deferred release + re-subscribe on re-retain + uncommitted render GC timer).
- [x] Wire automatic client-side hydration of `DbRouteLoaderPayload` snapshots on route component render (`ensurePayloadHydrated`).

---

## Phase 1 — Core Decoupling, Modular Architecture & Packaging Modernization ✅

Goal: Make the package genuinely framework-agnostic, cleanly structured, and publish-ready.

### 1.1 Sever Core-to-Framework Runtime Coupling

- [x] Remove all runtime imports of `./react.ts` from `src/db.ts` (`db.component(...)` and `bundle.route(...)` delegate through `src/internal/framework-hooks.ts` registered lazily by framework entrypoints; core `StartDb` stays 100% framework-free).
- [x] Break circular module imports between `src/db.ts` <-> `src/local-storage-collection.ts` / `src/sync-collection.ts` / `src/query-collection.ts` / `src/react.ts` via `src/collection-definition.ts`.
- [x] Remove top-level `react` imports from `src/pagination.ts`, `src/live-client.ts`, and `src/testing.ts`:
  - Moved `useListView` / `useRefetchPaginated` out of `src/pagination.ts` into `src/react/collections.ts`.
  - Moved `useLiveCollection` out of `src/live-client.ts` into `src/react/collections.ts`.
  - Split `src/testing.ts` into framework-neutral `./testing` + `./testing/react` (`src/testing-react.ts`).
- [x] Verified with static TypeScript AST + runtime + built `dist/*.mjs` smoke tests (`tests/framework-neutral-core.test.ts`) that all non-UI entrypoints contain ZERO runtime imports of `react`, `react-dom`, `solid-js`, `@solidjs/web`, `@tanstack/react-router`, or `@tanstack/solid-router`.

### 1.2 Decompose Monoliths into Clean Module DAGs

- [x] Split `src/db.ts` (48 KB / 1,378 lines → ~315-line orchestrator) into focused internal modules:
  - `src/internal/sanitize.ts` (shared `DANGEROUS_KEYS`, `TANSTACK_VIRTUAL_KEYS`, `replaceDraft`, plain-object `stripVirtualPropsDeep`/`stripVirtualPropsShallow`)
  - `src/internal/symbols.ts` (shared symbols for view, infinite, route fragments, bundle stages)
  - `src/internal/framework-hooks.ts` (framework-neutral adapter registry)
  - `src/collection-definition.ts` (shared `queryCollection`, `QueryCollectionDefinition`, `QueryCollectionOptions`)
  - `src/query-compiler.ts` (native join/select compilation + generated query builders)
  - `src/view-materialize.ts` (O(N+M) indexed `materializeView` + relationship subscriptions)
  - `src/crud-actions.ts` (generated CRUD actions + namespace deep-merge)
  - `src/bundle.ts` (multi-stage `DbQueryBundle`)
  - `src/tracker-api.ts` (`PendingApi`, `SubmissionsApi`, deep structural `deepEqual` `inputMatches`)
  - `src/db.ts` (slim `createStartDb` / `createStartDbFromSchema` orchestrator)
- [x] Split `src/react.ts` (56 KB) into `src/react/`:
  - `src/react/context.ts` (`DbContext`, `DbStatusContext`, `DbProvider`, `useDb`, `useDbCollections`, `useDbPending`, `useDbSubmissions`, `useDbStatus`)
  - `src/react/queries.ts` (`useDbLiveQuery`, `useDbLiveQueryState`, `useDbLiveSuspenseQuery`, `useDbLiveInfiniteQuery`, `useDbLiveInfiniteSuspenseQuery`, `useDbOwnedQueries`)
  - `src/react/collections.ts` (`useListView`, `useRefetchPaginated`, `useLiveCollection`)
  - `src/react/actions.ts` (`useDbAction`)
  - `src/react/components.ts` (`createDbComponent`, `createDbActionGroup`)
  - `src/react/route.ts` (`createDbFileRouteFactory`, `DbRouteBuilder`, `DbFileRouteFactory`)
  - `src/react/index.ts` (public barrel + framework adapter registration)
- [x] Extracted framework-agnostic route-loading core (`src/route-core.ts`) ready to be shared by both React Router and Solid Router 2.0 (Phase 3).

### 1.3 Packaging, Type Contracts & CI/CD

- [x] Fixed `package.json`:
  - Moved `@types/react` from `dependencies` to `devDependencies`; added `react` to `devDependencies`.
  - Marked `@tanstack/react-router`, `react`, `react-dom`, `@tanstack/query-core`, `@tanstack/query-db-collection` as optional `peerDependencies` (`peerDependenciesMeta`).
  - Added explicit conditional `exports`: `{ "types": "./dist/<entry>.d.mts", "import": "./dist/<entry>.mjs" }` for every subpath (including `./testing/react`) and set `pack.exports: false` in `vite.config.ts`.
  - Updated `prepublishOnly` to `vp check && vp test run && vp run build`.
- [x] Allowed Standard Schema objects directly in `action.input(schema)` (with sync & async validation) and fixed `InferDbActionInput` / `InferDbActionResult` constraints (`DbAction<any, any>`).
- [x] Standardized `src/errors.ts`: moved `DbActionError` & `isDbActionError` here, set `readonly name` on `DbRouteError` & `DbNotFoundError`, forwarded `{ cause }` to `super(message, { cause })`, added `isDbNotFoundError` alias, and made `DbAuthError extends DbActionError` so `authorize` rejections satisfy both `isDbAuthError` and `isDbActionError`.
- [x] Added `.gitattributes` (`* text=auto eol=lf`).
- [x] Added GitHub Actions CI (`.github/workflows/ci.yml`).
- [x] Added dedicated compile-time type-test suite (`tests/types.test-d.ts` with `expectTypeOf` + `@ts-expect-error` negative cases).
- [ ] _(Follow-up in Phase 4/5)_ Add `@standard-schema/spec`, `publint` + `@arethetypeswrong/cli` (`attw --pack`) in CI, and Vitest coverage thresholds.

---

## Phase 2 — Ecosystem Upgrade (`@tanstack/db` 1.0 RC & Adapter Hardening) ✅

Goal: Align cleanly with the current TanStack DB 1.0 release line and remove private internal hacks.

- [x] Upgrade core & adapter dependencies:
  - `@tanstack/db`: `^0.6.7` → `^1.0.0-rc.1` (resolved `1.0.0-rc.1.10`)
  - `@tanstack/query-db-collection`: `^1.0.38` → `^1.5.5` (kept on `1.x` latest, not `@rc`)
  - `@tanstack/query-core`: `^5.100.14` → `^5.108.9`
  - `@tanstack/react-router`: `^1.170.10` → `^1.171.0`
- [x] Adapt to `@tanstack/db` 1.0 breaking changes:
  - Migrated `transaction.isPersisted.promise` → `transaction.when("settled")` via `awaitTransactionSettled(...)` in `src/transaction.ts`, `src/action.ts`, and `src/crud-actions.ts`.
  - Updated virtual-prop handling for `$hasPendingWrites` (replacing removed `$synced`).
  - Centralized confirmed-state & debug snapshot reading into `src/internal/confirmed-state.ts` (`readConfirmedValues` / `readDebugValues`, removing scattered `_state.syncedData` access across `collection.ts`, `query-collection.ts`, and `sync-collection.ts`).
  - Updated `src/query-collection.ts` to match `@tanstack/query-db-collection@1.5.5`'s explicit-sync model (auto-calling `collection.utils.refetch()` after convenience `mutations.{insert,update,delete}` unless `{ refetch: false }` is returned, handling async `writeUpsert`, guarding functional `queryKey`, adding `dehydrateDebug`).
  - Mapped collection `status` (`loading`, `error`, `crashed`, `isLoadingError`, `isCrashed`) in `src/collection.ts`.
- [x] Fixed double Standard Schema validation in generated CRUD actions (`src/internal/validation.ts` + `src/crud-actions.ts` + `src/collection.ts` + `src/query-collection.ts` + `src/local-storage-collection.ts`) via a `WeakSet` validated-output guard so transforming (`Input !== Output`) and async Standard Schemas work cleanly while preserving direct collection-level validation & defaults.
- [x] Hardened adapters & hydration:
  - `src/local-storage-collection.ts`: SSR-safe `getDefaultLocalStorage()`, draft-mutation `hydrate`, `onInsert`/`onUpdate`/`onDelete` overrides, and `dehydrateDebug`.
  - `src/sync-collection.ts`: centralized confirmed-state `dehydrate` + `dehydrateDebug`.
  - `src/collection.ts`: `dehydrateDebug` on `NativeCollectionOptions`, `status()` on `TanStackCollection`.
  - `src/hydrate.ts`: validated `snapshot?.collections` shape & array entries (`DbHydrationError`) and `Object.hasOwn` prototype-key guard.
- [x] Added `tests/phase2-db1-adapters.test.ts` verifying transforming & async Standard Schemas, `{ refetch: false }`, `localStorageCollection` hydration & overrides, and `hydrateDb` safety.

---

## Phase 3 — First-Class SolidJS 2.0 & TanStack Start Solid Support ✅

Goal: Deliver a genuinely idiomatic **SolidJS 2.0** (`solid-js >= 2.0.1`, `@solidjs/web >= 2.0.1`) and **TanStack Start Solid** (`@tanstack/solid-router >= 2.0.0-rc`, `@tanstack/solid-start >= 2.0.0-rc`) experience — NOT a React port.

### 3.1 Solid 2.0 Idiomatic Design Rules (MUST Follow)

- Target **Solid 2.0.x** (`solid-js` 2.0.6+ & `@solidjs/web` 2.0.6+) and **`@tanstack/solid-router@rc` / `@tanstack/solid-start@rc`** (`2.0.0-rc.12+`).
- **Context**: Use context directly as provider (`<DbContext value={db}>`), never `Context.Provider`.
- **Reactivity & Effects**:
  - Use split-phase `createEffect(() => tracked, (value) => { /* subscribe */; return () => cleanup; })`.
  - Never read reactive props/signals at top level of a component setup without `untrack`.
  - Never write signals/stores inside owned tracked scopes (write in event handlers, effect apply functions, `onSettled`, or actions).
  - Account for microtask-based batching (`flush()` in tests when synchronous settling is needed).
  - Keep identical owner graphs on SSR and client (branch inside effect apply, never `if (!isServer) createEffect(...)`).
- **Async & Boundaries**:
  - Use `createMemo(async () => ...)` / Solid 2.0 async graph semantics with `<Loading>` and `<Errored>` (NOT removed 1.x `createResource`, `Suspense`, `ErrorBoundary`, `Index`, `mergeProps`, `splitProps`, `onMount`).
  - Use `isPending`, `latest`, and `refresh` where appropriate for stale-while-refreshing UI.
- **Collections & Lists**:
  - Use `createStore` (from `solid-js`, draft-first) / `createProjection` for keyed fine-grained list projections so unchanged rows keep object identity in `<For>`.
- **Ownership**: Nested `createRoot` is parent-owned by default; detach explicitly via `runWithOwner(null, ...)` only for intentional app-scoped caches.

### 3.2 `./solid` Entrypoint (`src/solid/`)

- [x] `src/solid/context.ts`:
  - `DbContext` / `DbProvider` (`<DbContext value={db}>`), `DbStatusContext`
  - `useDb(db?)`, `useDbCollections(db?)`
  - Truly reactive `useDbPending(db?)`, `useDbSubmissions(db?)`, `useDbStatus()` backed by `ActionTracker` listener subscriptions → Solid signals (no polling!).
- [x] `src/solid/queries.ts`:
  - `createDbLiveQuery(specOrAccessor)` — returns reactive accessor (`() => Result | undefined`) using split `createEffect` to subscribe/cleanup when reactive query specs change (e.g. `() => db.q.post.byId(params().postId)`!).
  - `createDbLiveQueryState(specOrAccessor)` — returns discriminated `{ status: "loading" | "ready" | "error", value?, error? }` accessor.
  - `createDbAsyncQuery(specOrAccessor)` — Solid 2.0 async-graph integration (`createMemo(async () => ...)` + live updates) that integrates seamlessly with `<Loading>`, `<Errored>`, and `isPending`.
  - `createDbLiveInfiniteQuery(specOrAccessor)` — fine-grained reactive pages, `hasNextPage`, `isLoadingNext`, `loadMore`.
- [x] `src/solid/collections.ts`:
  - `createListView({ collection, view })` — Solid 2.0 equivalent of `useListView` for `paginatedCollectionOptions`, returning fine-grained reactive items (via `createStore` + `reconcile`), `loadNext`, `loadPrevious`, `refetch`, and reactive `state`.
  - `createLiveCollection({ collection, view })` — Solid 2.0 equivalent of `useLiveCollection` for `liveCollectionOptions`.
- [x] `src/solid/actions.ts`:
  - `createDbAction(action)` — Solid 2.0 reactive action wrapper exposing callable `run`, reactive `pending()`, `error()`, `result()`, `latest()`, `status()`, and `reset()`.
- [x] `src/solid/components.ts`:
  - `createDbComponent(view)` and `createDbComponent(db).props<Props>().views(...).render(...)` — Solid 2.0 component builders preserving getter/accessor props via Solid 2.0 `merge(...)` (no eager destructuring!) and integrating with `DbContext`.
- [x] `src/solid/route.ts`:
  - `createDbFileRouteFactory` compiled to `@tanstack/solid-router`'s curried `createFileRoute(path)(options)` (sharing `src/route-core.ts` with React!).
  - Full support for `.queries()`, `.views()`, `.actions()`, `.validateSearch()`, `.beforeLoad()`, `.loaderDeps()`, `.pendingComponent()`, `.errorComponent()`, `.notFoundComponent()`, `.component()`, `.defer()`, `.preloadOnly()`, route fragments (`createDbRouteFragment`, `composeDbRouteFragments`), and automatic client hydration (`hydrate: "route" | "root" | "manual"`).
  - Route hooks (`Route.useData()`, `Route.useActions()`, `Route.usePending()`, `Route.useSubmissions()`, `Route.useStatus()`, `Route.useDb()`, `Route.useCollections()`, `Route.useQuery(name)`) unwrapping `@tanstack/solid-router`'s `useLoaderData()` accessor.
- [x] `src/testing-solid.ts` (`./testing/solid`):
  - `renderDbSolidComponent` using `@solidjs/web` (`render` / `renderToString`) and `flush()` test helpers with optional `DbProvider` wrapping.
- [x] Solid 2.0 test suites (`tests/solid.test.ts` + `tests/solid.test-d.ts`): real `solid-js@2.0.6` reactivity, split-effect cleanup, `<Loading>`/`<Errored>` boundaries, reactive `spec` accessor switching, `createListView` / `createLiveCollection`, `@tanstack/solid-router@2.0.0-rc.12` route builder + SSR hydration, compile-time type tests, zero dev/diagnostic warnings (`console.warn` + `OBSERVE.diagnostics`), and bidirectional React/Solid bundle isolation in `tests/framework-neutral-core.test.ts`.

---

## Phase 4 — Robustness, Security, Reactive Tracking & Unified APIs ✅

Goal: Harden every edge case for real-world production deployments.

### 4.1 Reactive `ActionTracker`, Lifecycle & Cache Fixes (`src/action.ts`, `src/cache.ts`, `src/transaction.ts`, `src/db.ts`)

- [x] Add lightweight subscriber/event emitter to `ActionTracker` (notifies on submission start, status change, settle, and live-query loading change) so React `useDbPending`/`useDbSubmissions` (via `useSyncExternalStore`) and Solid `useDbPending`/`useDbSubmissions` (via signals) are genuinely reactive.
- [x] Cap `ActionTracker.submissions` history (configurable `maxSubmissionsPerAction`, default 50) to eliminate unbounded memory leaks; track active pending submissions cleanly by `actionName`.
- [x] Fix action lifecycle ordering: run and await `onSuccess` / `onError` **before** `onSettled`; surface hook errors via configurable `onHookError` instead of silent `.catch(() => {})`.
- [x] Fix `authorize` error contract so `isDbAuthError(err)` returns `true` (`DbAuthError extends DbActionError`) and handle synchronous `input` validator throws inside the submission pipeline.
- [x] Scope `acceptNativeMutations` only to collections touched by `transaction.mutations`; remove double `cache.rollback()`.
- [x] Fix `InferDbActionInput` / `InferDbActionResult` constraint (`DbAction<any, any>`).
- [x] Fix `createDbActionSubmission` unhandled rejection trap when only one of `result` or `persisted` is awaited; define internal submission metadata cleanly via property descriptors.
- [x] Fix `OptimisticCache` (`src/cache.ts`): parameterize by schema for typed entity caches, upsert safely on native collections, make `rollback()` exception-safe (LIFO full unwind + `AggregateError`), tighten `increment` numeric checks, guard prototype keys in `applyPatch`.
- [x] Replace `JSON.stringify` in `inputMatches` with safe deep structural equality (handles key order, `Date`, `BigInt`, circular refs); fix `pending.field(entity, field)` to use `definition.key` and reject nullish entities.
- [x] Guard generated query helper name collisions (`byId`, `byIds`, `all`, `list`, `where`, `raw`, index/relationship collisions).
- [x] Optimize `materializeView` nested relationship resolution from O(N × M) to O(N + M) via foreign-key index maps.
- [x] Support `interface`-declared entity types (`NormalizeObject` + relaxed `extends object` constraints) and preserve literal `EntityKey<Entity>` + `Prettify<T>` in `src/schema.ts`.
- [x] Add `AbortSignal` support to `DbQuerySpec.execute`, `preloadDb`, `DbQueryBundle.execute`, and `DbAction`; implement `[Symbol.dispose]()` on disposable handles (`DbInfiniteQuerySpec`, `LiveEventBus`, `LiveClient`).

### 4.2 Harden Live SSE Transport (`src/live-server.ts`, `src/live-client.ts`)

- [x] Security & authorization on `live-server`:
  - `authenticate(request)` hook returning principal/context (reject unauthorized SSE or control requests with 401).
  - `authorizeSubscribe({ principal, entity, id, fields, connectionId, request })` hook (reject with 403).
  - Ownership binding: bind `connectionId` to the authenticated principal (with optional `matchPrincipal`) so one client cannot hijack another connection's subscriptions (403).
  - Enforce `POST` (405), `Content-Type: application/json` (415), configurable `allowedOrigins` / `requireOrigin` CSRF check (403), and streaming UTF-8 byte-count enforcement (413, not trusting `content-length` alone).
  - Per-connection `maxSubscriptions` limit (429).
- [x] Lifecycle & leak fixes on `live-server`:
  - Handle `controller.enqueue` errors immediately so dead connections are removed promptly.
  - Clean up connection + heartbeat timer + `abort` listener on enqueue failure, heartbeat failure, `cancel()`, and `bus.close()`.
  - Add pluggable `LivePubSubAdapter` interface (with per-bus origin deduplication) + lifecycle hooks (`onConnect`, `onDisconnect`, `onSubscribe`, `onUnsubscribe`, `onError`) for Redis/Postgres/NATS horizontal scaling.
- [x] Client hardening on `live-client`:
  - Full-jitter exponential backoff + configurable `maxReconnectAttempts` and `jitter`.
  - Cleanly close & detach all listeners from previous `EventSource` before reopening.
  - Add reactive `onStatusChange(listener)` / `subscribeStatus(listener)` API and `disconnect()` / `[Symbol.dispose]()`.
- [x] Add real end-to-end wire-protocol tests piping `createLiveSseHandler` SSE chunks directly into `createLiveClient` (`tests/audit-regressions.test.ts` & `tests/phase4-live-security.test.ts`).

### 4.3 Reconcile Pagination & TanStack Start Server Functions

- [x] Upgrade `src/server.ts`:
  - Preserve full `StartDb<Schema, Actions>` generics in `preloadDbRoute`, supporting composed fragments, bundles, `defer()`, `preloadOnly()`, `requireViews`, `snapshot` mode, and `AbortSignal`.
  - Provide framework-neutral TanStack Start integration helpers (`createDbServerHandler`, `createDbServerAction`, `createDbServerQuery`, `serializeDbError`, `deserializeDbError`) compatible with both `@tanstack/react-start` and `@tanstack/solid-start` `createServerFn`.
- [x] Improve TanStack Router type inference in both React and Solid route builders: preserve literal `path` `$param` inference (`ExtractRouteParams`/`RouteParams`), tighten `validateSearch`/`beforeLoad`/`loaderDeps`, and return typed `BuiltDbFileRoute<Data, Path>`.
- [x] Documented `createInfiniteQuery` vs `paginatedCollectionOptions` clearly and removed nonexistent `.page(...)` doc examples in `docs/pagination.md`.

---

## Phase 5 — Devtools, Packaging Verification & Documentation Polish ✅

Goal: Achieve v0.2 / v1.0-candidate polish and maintainability.

- [x] **Devtools (`./devtools`, `./devtools/react`, `./devtools/solid`)**:
  - Zero-overhead read-only telemetry via non-enumerable `dbTrackerSymbol` (`src/devtools.ts`: `inspectDb`, `subscribeDbDevtools`, `createDbDevtoolsController`).
  - Push-driven opt-in `<DbDevtools />` inspection panels for React (`src/devtools-react.ts`) and SolidJS 2.0 (`src/devtools-solid.ts`), verified in `tests/devtools.test.ts` (including zero Solid 2.0 dev/diagnostic warnings and React `<StrictMode>`).
- [x] **Packaging & CI Export-Contract Verification**:
  - Added `tests/exports-contract.test.ts` enforcing `package.json` `exports` (`{ types, import }` key order, 1-to-1 `vite.config.ts` `pack.entry` parity, optional peer deps, zero bundled peers, and zero broken relative imports across all built `dist/*.mjs` & `dist/*.d.mts`).
  - Updated `.github/workflows/ci.yml` to run `vp install --frozen-lockfile`, `vp check`, `vp run build`, and `vp test run` across Node 22 & 24 so CI always verifies fresh `dist/` bundles.
- [x] **Documentation Overhaul**:
  - Modernized `README.md` with React + SolidJS 2.0 positioning, Solid 2.0 quick-start, and complete 17-subpath exports table.
  - Added `docs/solid.md` (SolidJS 2.0 & TanStack Start Solid deep dive) and `docs/live-transport.md` (SSE security, auth/CSRF, `LivePubSubAdapter`, client backoff, React & Solid hooks).
  - Replaced `docs/devtools.md` placeholder with accurate `./devtools` / `./devtools/react` / `./devtools/solid` docs, updated `docs/pagination.md` (fixed `.page(...)` drift and unified `createInfiniteQuery` + `paginatedCollectionOptions`), and updated `docs/README.md`.
- [x] **Test Suite Decomposition & Cleanup**:
  - Split monolithic `tests/index.test.ts` (3,955 lines, 126 tests) into 7 focused domain suites (`tests/core-schema-crud.test.ts`, `tests/core-queries-views.test.ts`, `tests/core-adapters-hydrate.test.ts`, `tests/core-infinite.test.ts`, `tests/react-hooks-components.test.ts`, `tests/react-routes.test.ts`, `tests/testing-helpers.test.ts`) with programmatic 126/126 zero-loss verification and zero React `act(...)` warnings.
  - Eliminated 30 avoidable `as any`/`as never`/`as unknown as` casts (`30 → 0`) across `local-storage-collection.ts`, `sync-collection.ts`, `query-collection.ts`, `collection.ts`, `testing.ts`, and `devtools.ts`.
  - Updated `CHANGELOG.md` (`[Unreleased]`) and reconciled remaining TanStack DB 1.0 / devtools drift in `docs/design.md`, `docs/optimistic-conflict-offline.md`, `docs/views.md`, and `docs/authorization.md`.
- [ ] _(Optional future follow-up)_ Add runnable example workspaces (`examples/tanstack-start-react`, `examples/tanstack-start-solid`).

---

## Target Ecosystem Versions (Verified)

| Package                         | Current in Repo | Target                                 | Notes                                                             |
| ------------------------------- | --------------- | -------------------------------------- | ----------------------------------------------------------------- |
| `@tanstack/db`                  | `^0.6.7`        | `^1.0.0-rc.1` (latest `1.0.0-rc.1.10`) | `$synced` → `$hasPendingWrites`; explicit mutation sync           |
| `@tanstack/query-db-collection` | `^1.0.38`       | `^1.5.5`                               | Stay on `1.x` latest (peer `@tanstack/db: ^1.0.0-rc.0`)           |
| `@tanstack/query-core`          | `^5.100.14`     | `^5.108.9`                             | Optional peer                                                     |
| `@tanstack/react-router`        | `^1.170.10`     | `^1.171.0`                             | Mark optional peer                                                |
| `@tanstack/solid-router`        | _(new)_         | `^2.0.0-rc.12`                         | Targets `solid-js >=2.0.1 <3.0.0` & `@solidjs/web >=2.0.1 <3.0.0` |
| `@tanstack/solid-start`         | _(new)_         | `^2.0.0-rc.12`                         | Targets `solid-js >=2.0.1 <3.0.0` & `@solidjs/web >=2.0.1 <3.0.0` |
| `solid-js`                      | _(new)_         | `^2.0.6`                               | Stable Solid 2.0! Optional peer                                   |
| `@solidjs/web`                  | _(new)_         | `^2.0.6`                               | Stable Solid 2.0 DOM/SSR runtime! Optional peer                   |
| `react` / `react-dom`           | `^18 \|\| ^19`  | `^18.0.0 \|\| ^19.0.0`                 | Optional peers; move `@types/react` to `devDependencies`          |
