# `@doeixd/tanstackstart-db` docs

Detailed guides for the framework-neutral runtime, React and SolidJS 2.0
integrations, route builders, SSE live transport, pagination, and Devtools.
The `README.md` at the repo root is a high-level overview; the files in this
folder are the deep-dives.

## Topics

| Document                                                             | What it covers                                                                                                    |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [`tutorial.md`](./tutorial.md)                                       | A progressive refactor from a normal posts route with a like button into schema-backed DB routes and actions.     |
| [`design.md`](./design.md)                                           | Positioning, "not Fate", relationship to TanStack DB, escape hatches, and the rationale for the API choices.      |
| [`views.md`](./views.md)                                             | Defining views, field selection, nested relationship projections, deep-freeze, and view-aware query specs.        |
| [`requests.md`](./requests.md)                                       | Query specs, route data contracts, request keys, cache modes, collection lifetime, SSR, and hydration.            |
| [`relationships.md`](./relationships.md)                             | `api.one` / `api.many` declarations, generated helpers, foldable joins, and post-execute materialization.         |
| [`solid.md`](./solid.md)                                             | SolidJS 2.0 & TanStack Start Solid: `<DbProvider>`, `createDbAsyncQuery`, `createDbAction`, file routes, testing. |
| [`pagination.md`](./pagination.md)                                   | Both `createInfiniteQuery` and `paginatedCollectionOptions` across React and SolidJS 2.0, plus SSR warming.       |
| [`live-transport.md`](./live-transport.md)                           | Hardened SSE push + POST control plane, auth & CSRF security, `LivePubSubAdapter` scaling, and live collections.  |
| [`authorization.md`](./authorization.md)                             | The `authorize` hook, `DbAuthError`, shared gates, and ordering relative to optimistic / run.                     |
| [`optimistic-conflict-offline.md`](./optimistic-conflict-offline.md) | Optimistic overlays, rollback, `DbConflictError`, `DbOfflineError`, and recovery patterns.                        |
| [`action-aliases.md`](./action-aliases.md)                           | `.with(...)`, `.extend(...)`, route-level aliasing, `actionName` preservation, and generated CRUD auto-affects.   |
| [`query-keys.md`](./query-keys.md)                                   | Default key shapes, explicit keys, view bindings, resource cache dedup, and action-side invalidation.             |
| [`actions-live-views.md`](./actions-live-views.md)                   | Project-native equivalents for actions, optimistic writes, live queries, pagination, and view composition.        |
| [`devtools.md`](./devtools.md)                                       | Framework-neutral `inspectDb` / controller telemetry plus opt-in React and SolidJS 2.0 `<DbDevtools />` panels.   |

## Reading order

If you are new to the package, the suggested reading order is:

1. [`design.md`](./design.md) — positioning and rationale for the API.
2. [`tutorial.md`](./tutorial.md) — practical adoption path from a normal route.
3. [`views.md`](./views.md) — the view contract is the first thing most users touch.
4. [`requests.md`](./requests.md) — how reads, route data, and hydration work.
5. [`relationships.md`](./relationships.md) — schema declarations that views depend on.
6. [`solid.md`](./solid.md) — if you are building with SolidJS 2.0 / TanStack Start Solid.
7. [`query-keys.md`](./query-keys.md) — how the runtime identifies a query.
8. [`pagination.md`](./pagination.md) — infinite queries and cursor-paginated collections.
9. [`live-transport.md`](./live-transport.md) — real-time SSE streaming and horizontal scaling.
10. [`action-aliases.md`](./action-aliases.md) — the action chain and route-level aliasing.
11. [`authorization.md`](./authorization.md) — the per-action gate.
12. [`optimistic-conflict-offline.md`](./optimistic-conflict-offline.md) — failure modes and recovery.
13. [`actions-live-views.md`](./actions-live-views.md) — a cross-topic map of common app patterns.
14. [`devtools.md`](./devtools.md) — read-only inspection and React / SolidJS 2.0 `<DbDevtools />` panels.

## Status

- The package is **pre-release (`0.x`)**. The API may evolve before `1.0`.
- Both **React (TanStack Start React)** and **SolidJS 2.0 (TanStack Start Solid)**
  are first-class targets on top of `@tanstack/db` 1.0 RC.
