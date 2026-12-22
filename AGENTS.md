<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

# Project Orientation for Agents

`@doeixd/tanstackstart-db` is a schema-first application data-contract library layered on top of
[TanStack DB](https://tanstack.com/db). It provides typed entities, view masking, generated
queries & optimistic CRUD actions, hydration snapshots, pagination, SSE live transport, and
framework integrations for **React (TanStack Start React)** and **SolidJS 2.0 (TanStack Start Solid)**.

## Read First (Handoff Docs)

1. **[`ROADMAP.md`](./ROADMAP.md)** — Authoritative phased upgrade & modernization plan (Phases 0–5), including all audited bugs, packaging fixes, `@tanstack/db` 1.0 RC migration, and SolidJS 2.0 / TanStack Start Solid architecture.
2. **[`CURRENT_PROGRESS.md`](./CURRENT_PROGRESS.md)** — Current repository state, completed milestones, uncommitted working-tree notes, and exact next-step pickup instructions.
3. **[`GOAL.md`](./GOAL.md)** — Product design reference and API contract philosophy (Section 18 covers v0.2+ modernization and multi-framework React + Solid 2.0 architecture).

## Architectural Invariants (Do Not Violate)

1. **Framework-neutral core**: Core modules (`index.ts`, `schema.ts`, `view.ts`, `query.ts`, `action.ts`, `cache.ts`, `collection.ts`, `hydrate.ts`, `errors.ts`, `db.ts`, `server.ts`, `live-server.ts`, plus core `pagination` / `live-client` / `testing`) MUST NOT have runtime imports of `react`, `react-dom`, `solid-js`, `@solidjs/web`, `@tanstack/react-router`, or `@tanstack/solid-router`.
2. **Contracts over TanStack DB, never a second engine**: Always delegate reactivity, differential queries, transactions, and sync adapters to `@tanstack/db`. Keep escape hatches (`db.q.raw`, `db.collections`, `nativeCollection`) first-class.
3. **TanStack DB API realities**:
   - `collection.toArray` is a **getter** returning an array, NOT a function (`collection.toArray()` throws `TypeError`).
   - In `@tanstack/db` 1.0 RC+, `$synced` is replaced by `$hasPendingWrites` (opposite boolean semantics). Avoid relying on private internals like `engine._state.syncedData`.
   - `@tanstack/query-db-collection` stays on `1.x` latest (not `@rc`) even when `@tanstack/db` is on `1.0.0-rc`.
4. **SolidJS 2.0 idioms** (when working on `./solid` or `./testing/solid`):
   - Target `solid-js >= 2.0.1`, `@solidjs/web >= 2.0.1`, `@tanstack/solid-router >= 2.0.0-rc`, and `@tanstack/solid-start >= 2.0.0-rc`.
   - Use **2.0 primitives**: split-phase `createEffect(compute, apply)`, `createMemo(async () => ...)` + `<Loading>` / `<Errored>`, `isPending` / `latest` / `refresh`, draft-first `createStore` / `createProjection` from `solid-js`, `<Context value={...}>` (no `Context.Provider`), `onSettled` (no `onMount`), `<For keyed={false}>` (no `Index`), `merge` / `omit` / `snapshot`.
   - Never read reactive props/signals at top-level component setup without `untrack`, and never write signals inside owned reactive scopes.
   - Keep owner graphs identical on SSR and client (branch inside effect apply, never `if (!isServer) createEffect(...)`).
5. **React 18/19 SSR & `<StrictMode>` safety**:
   - Never store request-scoped route data/DB/deferred resources in module-level singletons.
   - All hooks must survive `<StrictMode>` double-invocation and concurrent aborted renders without leaking or killing live subscriptions.
6. **Hydration safety**: `"confirmed-only"` snapshots must never serialize pending optimistic overlays.
7. **TypeScript DX, inference & safety**: Preserve effortless zero-annotation end-to-end type inference from schema → queries → views → actions → routes → components (React & Solid). Keep hover types clean (`Prettify`), support `interface` entity types, use `NonNullable<Schema["~standard"]["types"]>` for Standard Schema v1 compatibility, and guard every public type contract with `.test-d.ts` (`expectTypeOf` + `@ts-expect-error` negative cases).
8. **Zero-trust / Anti-reward-hacking discipline**: Much of v0.0.1–v0.0.4 was written by weaker agents and contains stubs, mock-diverging tests, doc hallucinations, and 83+ unsafe type casts (`as never`/`as any`/`as unknown as`). When touching any module:
   - **Never trust existing code, JSDoc, or passing tests as proof a feature works** — inspect the actual implementation and test assertions critically.
   - **Never ship no-op stubs or fake wrappers** to check off a feature; either implement the real behavior end-to-end or explicitly remove/defer the API.
   - **Never mock away the contract being tested** (e.g., SSE tests must test real server SSE frames, React Suspense/StrictMode tests must render real `<Suspense>`/`<StrictMode>`, Solid 2.0 tests must run real Solid 2.0 reactivity with zero dev warnings, and type contracts need `.test-d.ts` with `@ts-expect-error` negative cases).
   - **Burn down type escapes & silent catches**: Do not add new `as never`/`as any` casts to silence TypeScript errors, and never hide failures with empty `.catch(() => {})` / `catch {}`.
   - **Always verify**: Run `vp check`, `vp test`, and `vp run build` after changes; never commit unverified tests.
9. **Always keep handoff docs fresh**: Whenever you complete a phase or slice, check off items in `ROADMAP.md` and update `CURRENT_PROGRESS.md` before finishing.
