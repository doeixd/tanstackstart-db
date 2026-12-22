import type { PendingApi, StartDb, SubmissionsApi } from "./db.ts";
import { hydrateDb, type DbSnapshot, type DbSnapshotMode } from "./hydrate.ts";
import { isDbInfiniteQuerySpec, type DbInfiniteQuerySpec } from "./infinite.ts";
import {
  dbRouteFragmentStages,
  queryBundleStagesKey,
  queryBundleStagesSymbol,
} from "./internal/symbols.ts";
import type { DbQuerySpec, InferDbQueryResult } from "./query.ts";
import type { StandardSchemaV1 } from "./schema.ts";

export type QueryMap = Record<string, DbQuerySpec>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyStartDb = StartDb<any, any>;
export type QueryData<Queries extends QueryMap> = {
  readonly [Key in keyof Queries]: InferDbQueryResult<Queries[Key]>;
};

type NormalizeParamName<Param extends string> = Param extends "" ? "_splat" : Param;

type ExtractParamNames<Path extends string> = Path extends `${string}/$${infer Param}/${infer Rest}`
  ? NormalizeParamName<Param> | ExtractParamNames<`/${Rest}`>
  : Path extends `${string}/$${infer Param}`
    ? NormalizeParamName<Param>
    : Path extends `$${infer Param}/${infer Rest}`
      ? NormalizeParamName<Param> | ExtractParamNames<`/${Rest}`>
      : Path extends `$${infer Param}`
        ? NormalizeParamName<Param>
        : never;

/**
 * Extract typed `$param` segments from a TanStack Router file-route path.
 *
 * - Literal paths with `$param` segments produce a strict readonly record
 *   (e.g. `"/posts/$postId/comments/$commentId"` →
 *   `{ readonly postId: string; readonly commentId: string }`).
 * - Dynamic `string` paths or static paths without `$param` segments fall back
 *   to `Record<string, string>` for backward compatibility.
 */
export type ExtractRouteParams<Path extends string> = string extends Path
  ? Record<string, string>
  : [ExtractParamNames<Path>] extends [never]
    ? Record<string, string>
    : { readonly [K in ExtractParamNames<Path>]: string };

/** Alias of {@link ExtractRouteParams}. */
export type RouteParams<Path extends string> = ExtractRouteParams<Path>;

/**
 * Search-parameter validator accepted by `DbRouteBuilder.validateSearch(...)`.
 * Supports plain `(search) => ...` functions, Standard Schema v1 objects
 * (Zod, Valibot, ArkType, etc.), and TanStack Router `{ parse }` adapters.
 */
export type DbRouteSearchValidator<Search = Record<string, unknown>> =
  | ((search: Record<string, unknown>) => Search)
  | StandardSchemaV1<unknown, Search>
  | { readonly parse: (input: Record<string, unknown>) => Search };

/** Context passed to `DbRouteBuilder.beforeLoad(...)`. */
export interface DbRouteBeforeLoadContext<
  Path extends string = string,
  Search = Record<string, unknown>,
  Context = Record<string, unknown>,
> {
  readonly params: RouteParams<Path>;
  readonly search: Search;
  readonly context: Context;
  readonly preload: boolean;
  readonly abortController: AbortController;
  readonly cause: "enter" | "stay" | "preload";
  readonly location: {
    readonly href: string;
    readonly pathname: string;
    readonly searchStr: string;
    readonly hash: string;
  };
  readonly [key: string]: unknown;
}

/** Handler accepted by `DbRouteBuilder.beforeLoad(...)`. */
export type DbRouteBeforeLoadHandler<
  Path extends string = string,
  Search = Record<string, unknown>,
  Context = Record<string, unknown>,
  Result = unknown,
> = (context: DbRouteBeforeLoadContext<Path, Search, Context>) => Result | Promise<Result>;

/** Context passed to `DbRouteBuilder.loaderDeps(...)`. */
export interface DbRouteLoaderDepsContext<Search = Record<string, unknown>> {
  readonly search: Search;
}

/** Handler accepted by `DbRouteBuilder.loaderDeps(...)`. */
export type DbRouteLoaderDepsHandler<
  Search = Record<string, unknown>,
  Deps = Record<string, unknown>,
> = (context: DbRouteLoaderDepsContext<Search>) => Deps;

export interface DbRouteQueryContext<
  Db extends AnyStartDb,
  Data extends Record<string, unknown> = Record<string, never>,
  Params extends Record<string, string> = Record<string, string>,
> {
  readonly params: Params;
  readonly q: Db["q"];
  readonly data: Data;
}

export type DbRouteFragmentStage<
  Db extends AnyStartDb = AnyStartDb,
  Params extends Record<string, string> = Record<string, string>,
> = (context: DbRouteQueryContext<Db, Record<string, unknown>, Params>) => QueryMap;

/**
 * A reusable route-data contract. Fragments are ordinary query factories with
 * hidden stage metadata so {@link composeDbRouteFragments} can run dependent
 * fragments in order inside one Router loader execution.
 */
export interface DbRouteFragment<
  Db extends AnyStartDb,
  InputData extends Record<string, unknown>,
  Queries extends QueryMap,
  Params extends Record<string, string> = Record<string, string>,
> {
  (context: DbRouteQueryContext<Db, InputData, Params>): Queries;
  readonly [dbRouteFragmentStages]?: ReadonlyArray<DbRouteFragmentStage<Db, Params>>;
}

/**
 * The payload a route loader returns. `data` is the resolved query
 * result, and `snapshot` is the {@link DbSnapshot} captured at load
 * time. The client uses `snapshot` to seed its DB before reading
 * `data` so the first render is consistent with the server.
 */
export interface DbRouteLoaderPayload {
  readonly data: Record<string, unknown>;
  readonly snapshot: DbSnapshot;
}

/**
 * A deferred value that resolves when the live query first emits.
 * Implements `Promise<Value>` so it can be awaited inside an async
 * component; also exposes a synchronous `current` snapshot and a
 * `dispose()` teardown for the underlying subscription.
 *
 * @typeParam Value - the resolved value type.
 */
export interface DbDeferredValue<Value> extends Promise<Value> {
  readonly current: Value | undefined;
  readonly error: unknown;
  dispose(): void;
}

/**
 * Strategy for how a route's SSR loader exposes its DB snapshot to the
 * client.
 *
 * - `"route"` (default) — the route's loader wraps its resolved data
 *   in a {@link DbRouteLoaderPayload} so the client can hydrate the
 *   DB on mount. The simplest choice when the root layout is purely
 *   structural.
 * - `"root"` — the route's loader returns its raw data only. A
 *   parent layout (or root provider) is expected to capture the
 *   snapshot and hydrate the DB once, then every child route sees
 *   the hydrated state without re-sending the snapshot.
 * - `"manual"` — the route's loader returns its raw data only and
 *   does not produce a snapshot. The application is responsible
 *   for calling `hydrateDb(db, snapshot)` at the appropriate point
 *   (e.g. inside a custom route guard, after authentication, or
 *   when loading from `localStorage`).
 */
export type DbRouteHydrateStrategy = "route" | "root" | "manual";

/**
 * Route-wide defaults passed to `createDbFileRouteFactory({ defaults })`
 * or to `builder.options(defaults)`. Each option tunes how the route
 * builder behaves during SSR and on the client.
 *
 * - `ssr` — `false` to skip the SSR `loader` entirely.
 * - `live` — `false` to force the queries into `static` mode on the
 *   client (no live updates).
 * - `hydrate` — strategy for how the SSR loader hands the DB
 *   snapshot to the client. See {@link DbRouteHydrateStrategy}.
 * - `snapshot` — strategy for what state to capture in the
 *   hydration snapshot. `"confirmed-only"` (default) excludes
 *   pending optimistic overlays; `"include-pending-for-debug"`
 *   keeps them for SSR debugging. The route's `hydrate` strategy
 *   must be `"route"` for the snapshot to actually be sent to the
 *   client.
 * - `requireViews` — `true` rejects specs that are not bound to a
 *   view.
 */
export interface DbRouteDefaults {
  readonly ssr?: boolean;
  readonly live?: boolean;
  readonly hydrate?: DbRouteHydrateStrategy;
  readonly snapshot?: DbSnapshotMode;
  readonly requireViews?: boolean;
}

/**
 * Surface returned by `useDbStatus()`. Aggregates the route's loader
 * state with each collection's `status()` and exposes deferred
 * per-query loading indicators.
 *
 * - `isLoading` — `true` while the initial loader is in flight.
 * - `isHydrating` — `true` while applying a server payload.
 * - `isRefetching` — `true` if any collection is currently
 *   refetching.
 * - `isStale` — `true` if any collection is marked stale.
 * - `error` — the first error from the loader or any collection.
 * - `deferred` — per-deferred-query loading state.
 */
export interface DbStatus {
  readonly isLoading: boolean;
  readonly isHydrating: boolean;
  readonly isRefetching: boolean;
  readonly isStale: boolean;
  readonly error?: unknown;
  readonly deferred: Readonly<
    Record<string, { readonly isLoading: boolean; readonly error?: unknown }>
  >;
}

export interface MutableDbStatus {
  isLoading: boolean;
  isHydrating: boolean;
  isRefetching: boolean;
  isStale: boolean;
  error?: unknown;
  deferred: Record<string, { isLoading: boolean; error?: unknown }>;
}

export const emptyStatus: DbStatus = {
  isLoading: false,
  isHydrating: false,
  isRefetching: false,
  isStale: false,
  deferred: {},
};

export interface DbRouteCoreState<Db extends AnyStartDb> {
  readonly db: Db;
  readonly path: string;
  readonly getClient?: (context: unknown) => Db;
  statusDb?: Db;
  defaults: DbRouteDefaults;
  queryStages: Array<DbRouteFragmentStage<Db>>;
  actionFactory?: (context: {
    readonly a: Db["a"];
    readonly data: Record<string, unknown>;
    readonly q: Db["q"];
  }) => Record<string, unknown>;
  status: MutableDbStatus;
  deferredResources: Map<string, DbDeferredValue<unknown>>;
  data: Record<string, unknown>;
}

export interface RouteLoadMeta<Db extends AnyStartDb> {
  readonly db: Db;
  readonly status: MutableDbStatus;
  readonly deferredResources: Map<string, DbDeferredValue<unknown>>;
}

export const routePayloadMeta = new WeakMap<object, RouteLoadMeta<AnyStartDb>>();
const hydratedSnapshots = new WeakMap<object, WeakSet<object>>();

/**
 * Apply a server-rendered {@link DbRouteLoaderPayload} to a DB. Hydrates
 * the snapshot (so the collections are seeded with the rows the server
 * confirmed) and returns the route data for the client to consume.
 *
 * @typeParam Db - the DB type, inferred from `db`.
 */
export function hydrateDbRoutePayload<Db extends AnyStartDb>(
  db: Db,
  payload: DbRouteLoaderPayload,
): Record<string, unknown> {
  hydrateDb(db, payload.snapshot);
  return payload.data;
}

export function ensurePayloadHydrated(db: AnyStartDb, payload: DbRouteLoaderPayload): void {
  let seen = hydratedSnapshots.get(db);
  if (!seen) {
    seen = new WeakSet();
    hydratedSnapshots.set(db, seen);
  }
  if (seen.has(payload.snapshot)) return;
  seen.add(payload.snapshot);
  hydrateDb(db, payload.snapshot);
}

export function isDbRouteLoaderPayload(value: unknown): value is DbRouteLoaderPayload {
  return typeof value === "object" && value !== null && "data" in value && "snapshot" in value;
}

/**
 * Identity helper for a route's `queries`/`views` factory. Exists so
 * route fragments can be written as standalone functions and re-used
 * across routes without wrapping them by hand.
 */
export function createDbRouteFragment<
  Db extends AnyStartDb,
  InputData extends Record<string, unknown> = Record<string, never>,
  Queries extends QueryMap = QueryMap,
  Params extends Record<string, string> = Record<string, string>,
>(
  factory: DbRouteFragment<Db, InputData, Queries, Params>,
): DbRouteFragment<Db, InputData, Queries, Params> {
  return factory;
}

/**
 * Compose two route fragments into one staged route-data contract. The
 * second fragment receives the first fragment's resolved results through
 * `data`, while both remain inside the same Router loader execution.
 */
export function composeDbRouteFragments<
  Db extends AnyStartDb,
  InputData extends Record<string, unknown>,
  FirstQueries extends QueryMap,
  SecondQueries extends QueryMap,
  Params extends Record<string, string> = Record<string, string>,
>(
  first: DbRouteFragment<Db, InputData, FirstQueries, Params>,
  second: DbRouteFragment<Db, InputData & QueryData<FirstQueries>, SecondQueries, Params>,
): DbRouteFragment<Db, InputData, FirstQueries & SecondQueries, Params> {
  const stages = [...getRouteFragmentStages(first), ...getRouteFragmentStages(second)];
  const fragment = ((context: DbRouteQueryContext<Db, InputData, Params>) => ({
    ...first(context),
    ...second(context as DbRouteQueryContext<Db, InputData & QueryData<FirstQueries>, Params>),
  })) as DbRouteFragment<Db, InputData, FirstQueries & SecondQueries, Params>;
  Object.defineProperty(fragment, dbRouteFragmentStages, { value: stages });
  return fragment;
}

export function getRouteFragmentStages<
  Db extends AnyStartDb,
  InputData extends Record<string, unknown>,
  Queries extends QueryMap,
  Params extends Record<string, string> = Record<string, string>,
>(
  factory: DbRouteFragment<Db, InputData, Queries, Params> | undefined,
): ReadonlyArray<DbRouteFragmentStage<Db, Params>> {
  if (!factory) return [];
  const bundleLike = factory as unknown as {
    readonly [queryBundleStagesSymbol]?: ReadonlyArray<DbRouteFragmentStage<Db, Params>>;
    readonly [queryBundleStagesKey]?: ReadonlyArray<DbRouteFragmentStage<Db, Params>>;
  };
  if (bundleLike[queryBundleStagesSymbol]) return bundleLike[queryBundleStagesSymbol];
  if (bundleLike[queryBundleStagesKey]) return bundleLike[queryBundleStagesKey];
  return factory[dbRouteFragmentStages] ?? [factory as unknown as DbRouteFragmentStage<Db, Params>];
}

export function createDeferredValue<Result>(
  query: DbQuerySpec<Result>,
  status: { isLoading: boolean; error?: unknown },
): DbDeferredValue<Result> {
  let current: Result | undefined;
  let error: unknown;
  let settle: ((value: Result) => void) | undefined;
  let reject: ((error: unknown) => void) | undefined;
  let settled = false;
  let unsubscribe = () => {};
  const promise = new Promise<Result>((resolve, rejectPromise) => {
    settle = resolve;
    reject = rejectPromise;
  }) as DbDeferredValue<Result>;
  void Object.defineProperties(promise, {
    current: { get: () => current },
    error: { get: () => error },
    dispose: {
      value: () => {
        unsubscribe();
        unsubscribe = () => {};
      },
    },
  });
  unsubscribe = query.subscribe(
    (value) => {
      current = value;
      status.isLoading = false;
      if (!settled) {
        settled = true;
        settle?.(value);
      }
    },
    (nextError) => {
      error = nextError;
      status.isLoading = false;
      status.error = nextError;
      if (!settled) {
        settled = true;
        reject?.(nextError);
      }
    },
  );
  return promise;
}

export function disposeDeferredMap(resources: Map<string, DbDeferredValue<unknown>>): void {
  for (const resource of resources.values()) resource.dispose();
  resources.clear();
}

export async function executeRouteLoad<Db extends AnyStartDb>(
  state: DbRouteCoreState<Db>,
  options: { readonly params?: Record<string, string>; readonly context?: unknown },
): Promise<{ readonly data: Record<string, unknown>; readonly meta: RouteLoadMeta<Db> }> {
  const db = state.getClient?.(options.context) ?? state.db;
  const status: MutableDbStatus = {
    isLoading: true,
    isHydrating: false,
    isRefetching: false,
    isStale: false,
    error: undefined,
    deferred: {},
  };
  const deferredResources = new Map<string, DbDeferredValue<unknown>>();
  try {
    const params = options.params ?? {};
    const data: Record<string, unknown> = {};
    for (const stage of state.queryStages) {
      const queries = stage({ params, q: db.q, data });
      const entries = await Promise.all(
        Object.entries(queries).map(async ([name, initialQuery]) => {
          if (isDbInfiniteQuerySpec<unknown, unknown>(initialQuery)) {
            const infiniteSpec = initialQuery as DbInfiniteQuerySpec<unknown, unknown>;
            const deferredStatus = { isLoading: true } as {
              isLoading: boolean;
              error?: unknown;
            };
            status.deferred[name] = deferredStatus;
            void infiniteSpec.firstPage().then(
              () => {
                deferredStatus.isLoading = false;
              },
              (error: unknown) => {
                deferredStatus.isLoading = false;
                deferredStatus.error = error;
              },
            );
            return [name, infiniteSpec] as const;
          }
          if (state.defaults.requireViews && !initialQuery.view) {
            throw new Error(`Route query "${name}" requires a view.`);
          }
          const query = state.defaults.live === false ? initialQuery.static() : initialQuery;
          if (query.metadata.preloadOnly) {
            await query.execute();
            return undefined;
          }
          if (query.metadata.deferred) {
            const deferredStatus = { isLoading: true } as {
              isLoading: boolean;
              error?: unknown;
            };
            status.deferred[name] = deferredStatus;
            if (query.metadata.mode === "live" && query.queryBuilder) {
              const deferred = createDeferredValue(query, deferredStatus);
              deferredResources.set(name, deferred);
              return [name, deferred] as const;
            }
            const result = query.execute();
            void result.then(
              () => {
                deferredStatus.isLoading = false;
              },
              (error: unknown) => {
                deferredStatus.isLoading = false;
                deferredStatus.error = error;
              },
            );
            return [name, result] as const;
          }
          return [name, await query.execute()] as const;
        }),
      );
      Object.assign(data, Object.fromEntries(entries.filter((entry) => entry !== undefined)));
    }
    return { data, meta: { db, status, deferredResources } };
  } catch (error) {
    disposeDeferredMap(deferredResources);
    status.error = error;
    throw error;
  } finally {
    status.isLoading = false;
  }
}

export async function loadRouteData<Db extends AnyStartDb>(
  state: DbRouteCoreState<Db>,
  options: { readonly params?: Record<string, string>; readonly context?: unknown },
): Promise<Record<string, unknown>> {
  state.status.isLoading = true;
  state.status.error = undefined;
  disposeDeferredMap(state.deferredResources);
  try {
    const { data, meta } = await executeRouteLoad(state, options);
    state.statusDb = meta.db;
    state.status = meta.status;
    state.deferredResources = meta.deferredResources;
    state.data = data;
    routePayloadMeta.set(data, meta);
    return data;
  } catch (error) {
    state.status.error = error;
    state.status.isLoading = false;
    throw error;
  }
}

export function getRouteStatus<Db extends AnyStartDb>(
  state: DbRouteCoreState<Db>,
  override?: { readonly db?: Db; readonly status?: MutableDbStatus },
): DbStatus {
  const targetDb = override?.db ?? state.statusDb ?? state.db;
  const targetStatus = override?.status ?? state.status;
  const collectionStatuses = Object.values(targetDb.collections).map(
    (collection) => collection.status?.() ?? {},
  );
  return {
    ...targetStatus,
    isLoading: targetStatus.isLoading || collectionStatuses.some((status) => status.isLoading),
    isRefetching: collectionStatuses.some((status) => status.isRefetching),
    isStale: collectionStatuses.some((status) => status.isStale),
    error: targetStatus.error ?? collectionStatuses.find((status) => status.error)?.error,
  };
}

export function flattenActionAliases(
  actions: Record<string, unknown>,
  path: ReadonlyArray<string> = [],
  accumulator: Map<string, string> = new Map(),
): Map<string, string> {
  for (const [name, value] of Object.entries(actions)) {
    const nextPath = [...path, name];
    if (
      typeof value === "function" &&
      "actionName" in value &&
      typeof (value as { actionName?: unknown }).actionName === "string"
    ) {
      const canonical = (value as { actionName: string }).actionName;
      const dotted = nextPath.join(".");
      accumulator.set(name, canonical);
      if (dotted !== name) accumulator.set(dotted, canonical);
    } else if (typeof value === "object" && value !== null) {
      flattenActionAliases(value as Record<string, unknown>, nextPath, accumulator);
    }
  }
  return accumulator;
}

export function resolveRouteActionName(
  aliases: ReadonlyMap<string, string>,
  alias: string,
): string {
  return aliases.get(alias) ?? alias;
}

export function buildRouteActionAliases(
  actions: Record<string, unknown>,
): ReadonlyMap<string, string> {
  return flattenActionAliases(actions);
}

export function createRoutePending(
  pending: PendingApi,
  aliases: ReadonlyMap<string, string>,
): PendingApi {
  return {
    any: () => pending.any(),
    action: (name, input) => pending.action(resolveRouteActionName(aliases, name), input),
    field: (entity, field) => pending.field(entity, field),
    query: (name) => pending.query(name),
  };
}

export function createRouteSubmissions(
  submissions: SubmissionsApi,
  aliases: ReadonlyMap<string, string>,
): SubmissionsApi {
  return {
    latest: (name) => submissions.latest(resolveRouteActionName(aliases, name)),
    all: (name) => submissions.all(resolveRouteActionName(aliases, name)),
    forInput: (name, input) => submissions.forInput(resolveRouteActionName(aliases, name), input),
  };
}
