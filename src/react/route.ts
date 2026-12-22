import { createElement, useContext, useEffect, type ReactNode } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { dehydrateDb } from "../hydrate.ts";
import {
  buildRouteActionAliases,
  createDbRouteFragment,
  createRoutePending,
  createRouteSubmissions,
  disposeDeferredMap,
  emptyStatus,
  ensurePayloadHydrated,
  executeRouteLoad,
  getRouteFragmentStages,
  getRouteStatus,
  hydrateDbRoutePayload,
  isDbRouteLoaderPayload,
  loadRouteData,
  routePayloadMeta,
  type AnyStartDb,
  type DbRouteBeforeLoadHandler,
  type DbRouteCoreState,
  type DbRouteDefaults,
  type DbRouteFragment,
  type DbRouteLoaderDepsHandler,
  type DbRouteLoaderPayload,
  type DbRouteSearchValidator,
  type DbStatus,
  type QueryData,
  type QueryMap,
  type RouteParams,
} from "../route-core.ts";
import { DbContext, DbStatusContext } from "./context.ts";

export interface DbRoutePlugin {
  readonly name: string;
}

/**
 * Typed surface of the `@tanstack/react-router` route returned by
 * `DbRouteBuilder.build()`. Exposes typed `options`, `useLoaderData()`, and
 * `useParams()` without falling back to `unknown`.
 */
export interface BuiltDbFileRoute<
  Data extends Record<string, unknown> = Record<string, unknown>,
  Path extends string = string,
> {
  readonly id?: string;
  readonly path?: Path;
  readonly options: {
    readonly ssr?: boolean;
    readonly validateSearch?: unknown;
    readonly beforeLoad?: unknown;
    readonly loaderDeps?: unknown;
    readonly loader: {
      (options: {
        readonly params: RouteParams<Path>;
        readonly context?: unknown;
      }): Promise<Data | DbRouteLoaderPayload>;
      (options: {
        readonly params: Record<string, string>;
        readonly context?: unknown;
      }): Promise<unknown>;
    };
    readonly pendingComponent?: () => unknown;
    readonly errorComponent?: (props: { readonly error: unknown }) => unknown;
    readonly notFoundComponent?: () => unknown;
    readonly component?: () => ReactNode;
    readonly [key: string]: unknown;
  };
  useLoaderData(): Data | DbRouteLoaderPayload;
  useParams(): RouteParams<Path>;
}

/**
 * The route builder returned by `createDbFileRouteFactory(path)`. The
 * fluent API composes a TanStack Router file route from your DB's
 * queries, actions, and a render component.
 *
 * - `validateSearch`, `beforeLoad`, `loaderDeps`, `options` —
 *   forwarded to `@tanstack/react-router`'s `createFileRoute`.
 * - `queries` / `views` — append a loader stage sourcing data from the
 *   DB. `views` is an alias for `queries` that exists for readability.
 *   Later stages can use `data` resolved by earlier stages.
 * - `actions` — derive a per-route action map from `a`, `data`, and
 *   `q`. Expose canonical actions directly, alias them for the page, or
 *   partially bind inputs already known from route data.
 * - `component`, `pendingComponent`, `errorComponent`,
 *   `notFoundComponent` — the React components to render.
 * - `load` — run the loader directly. Returns the resolved data.
 * - `hydrate` — apply a server payload to the client DB.
 * - `dispose` — release deferred resources (call this on unmount).
 * - `build` — return the underlying TanStack Router route.
 * - `useData`, `useActions`, `usePending`, `useStatus`,
 *   `useSubmissions`, `useDb`, `useCollections`, `useQuery` —
 *   React hooks that read from the route's bound state.
 *
 * @typeParam Db - the DB type, inferred from `createDbFileRouteFactory`.
 * @typeParam Data - the loader's data shape, derived from `queries`.
 * @typeParam Actions - the route's action map, derived from `actions`.
 */
export interface DbRouteBuilder<
  Db extends AnyStartDb,
  Data extends Record<string, unknown> = Record<string, never>,
  Actions extends Record<string, unknown> = Record<string, never>,
  Path extends string = string,
> {
  readonly path: Path;
  readonly db: Db;
  validateSearch<Search = Record<string, unknown>>(
    validator: DbRouteSearchValidator<Search>,
  ): DbRouteBuilder<Db, Data, Actions, Path>;
  beforeLoad<Result = unknown>(
    handler: DbRouteBeforeLoadHandler<
      Path,
      Record<string, unknown>,
      Record<string, unknown>,
      Result
    >,
  ): DbRouteBuilder<Db, Data, Actions, Path>;
  loaderDeps<Deps = Record<string, unknown>>(
    handler: DbRouteLoaderDepsHandler<Record<string, unknown>, Deps>,
  ): DbRouteBuilder<Db, Data, Actions, Path>;
  queries<Queries extends QueryMap>(
    factory: DbRouteFragment<Db, Data, Queries, RouteParams<Path>>,
  ): DbRouteBuilder<Db, Data & QueryData<Queries>, Actions, Path>;
  views<Queries extends QueryMap>(
    factory: DbRouteFragment<Db, Data, Queries, RouteParams<Path>>,
  ): DbRouteBuilder<Db, Data & QueryData<Queries>, Actions, Path>;
  actions<NextActions extends Record<string, unknown>>(
    factory: (context: {
      readonly a: Db["a"];
      readonly data: Data;
      readonly q: Db["q"];
    }) => NextActions,
  ): DbRouteBuilder<Db, Data, NextActions, Path>;
  component(
    component: (
      props: Data & {
        readonly actions: Actions;
        readonly pending: Db["pending"];
        readonly submissions: Db["submissions"];
        readonly status: DbStatus;
      },
    ) => unknown,
  ): DbRouteBuilder<Db, Data, Actions, Path>;
  pendingComponent(component: () => unknown): DbRouteBuilder<Db, Data, Actions, Path>;
  errorComponent(component: (error: unknown) => unknown): DbRouteBuilder<Db, Data, Actions, Path>;
  notFoundComponent(component: () => unknown): DbRouteBuilder<Db, Data, Actions, Path>;
  options(options: DbRouteDefaults): DbRouteBuilder<Db, Data, Actions, Path>;
  load(options: { readonly params?: RouteParams<Path>; readonly context?: unknown }): Promise<Data>;
  hydrate(payload: DbRouteLoaderPayload, context?: unknown): Data;
  dispose(): void;
  build(): BuiltDbFileRoute<Data, Path>;
  useData(): Data;
  useActions(): Actions;
  usePending(): Db["pending"];
  useStatus(): DbStatus;
  useSubmissions(): Db["submissions"];
  useDb(): Db;
  useCollections(): Db["collections"];
  useQuery<Name extends keyof Data>(name: Name): Data[Name];
}

interface DbRouteBuilderState<Db extends AnyStartDb> extends DbRouteCoreState<Db> {
  routerOptions: Record<string, unknown>;
  component?: (props: Record<string, unknown>) => unknown;
  pendingComponent?: () => unknown;
  errorComponent?: (error: unknown) => unknown;
  notFoundComponent?: () => unknown;
  route?: {
    readonly useLoaderData: () => Record<string, unknown>;
  };
}

function createRouteBuilder<Db extends AnyStartDb, Path extends string = string>(
  state: DbRouteBuilderState<Db>,
): DbRouteBuilder<Db, Record<string, never>, Record<string, never>, Path> {
  const getData = () => {
    const loaded = state.route?.useLoaderData() ?? state.data;
    return isDbRouteLoaderPayload(loaded) ? loaded.data : loaded;
  };
  const getActions = () => {
    const data = getData();
    const db = state.statusDb ?? state.db;
    return state.actionFactory?.({ a: db.a, data, q: db.q }) ?? {};
  };
  const getPending = () =>
    createRoutePending((state.statusDb ?? state.db).pending, buildRouteActionAliases(getActions()));
  const getSubmissions = () =>
    createRouteSubmissions(
      (state.statusDb ?? state.db).submissions,
      buildRouteActionAliases(getActions()),
    );
  const builder = {
    path: state.path,
    db: state.db,
    validateSearch: (validator: unknown) => {
      state.routerOptions.validateSearch = validator;
      return builder;
    },
    beforeLoad: (handler: unknown) => {
      state.routerOptions.beforeLoad = handler;
      return builder;
    },
    loaderDeps: (handler: unknown) => {
      state.routerOptions.loaderDeps = handler;
      return builder;
    },
    queries: (factory: DbRouteFragment<Db, Record<string, unknown>, QueryMap>) => {
      state.queryStages.push(...getRouteFragmentStages(factory));
      return builder;
    },
    views: (factory: DbRouteFragment<Db, Record<string, unknown>, QueryMap>) => {
      state.queryStages.push(...getRouteFragmentStages(factory));
      return builder;
    },
    actions: (factory: DbRouteBuilderState<Db>["actionFactory"]) => {
      state.actionFactory = factory;
      return builder;
    },
    component: (component: DbRouteBuilderState<Db>["component"]) => {
      state.component = component;
      return builder;
    },
    pendingComponent: (component: DbRouteBuilderState<Db>["pendingComponent"]) => {
      state.pendingComponent = component;
      return builder;
    },
    errorComponent: (component: DbRouteBuilderState<Db>["errorComponent"]) => {
      state.errorComponent = component;
      return builder;
    },
    notFoundComponent: (component: DbRouteBuilderState<Db>["notFoundComponent"]) => {
      state.notFoundComponent = component;
      return builder;
    },
    options: (options: DbRouteDefaults) => {
      state.defaults = { ...state.defaults, ...options };
      return builder;
    },
    load: (options: { readonly params?: Record<string, string>; readonly context?: unknown }) =>
      loadRouteData(state, options),
    hydrate: (payload: DbRouteLoaderPayload, context?: unknown) => {
      state.status.isHydrating = true;
      try {
        const db = state.getClient?.(context) ?? state.db;
        state.statusDb = db;
        return hydrateDbRoutePayload(db, payload);
      } finally {
        state.status.isHydrating = false;
      }
    },
    dispose: () => disposeDeferredMap(state.deferredResources),
    build: () => {
      if (state.route) return state.route;
      const route = createFileRoute(state.path as never)({
        ...state.routerOptions,
        ssr: state.defaults.ssr,
        loader: async ({
          params,
          context,
        }: {
          readonly params: Record<string, string>;
          readonly context: unknown;
        }) => {
          // Execute in isolation per request so concurrent SSR loaders never
          // overwrite each other's data, status, DB, or deferred subscriptions.
          const { data, meta } = await executeRouteLoad(state, { params, context });
          // Update fallback status pointer for direct `builder.useStatus()` callers
          // outside a router render without clobbering concurrent request payloads.
          state.status = meta.status;
          state.statusDb = meta.db;
          if (state.defaults.hydrate !== "route") {
            routePayloadMeta.set(data, meta);
            return data;
          }
          const payload: DbRouteLoaderPayload = {
            data,
            snapshot: dehydrateDb(meta.db, { snapshot: state.defaults.snapshot }),
          };
          routePayloadMeta.set(payload, meta);
          return payload;
        },
        pendingComponent: state.pendingComponent,
        errorComponent: state.errorComponent
          ? ({ error }: { readonly error: unknown }) => state.errorComponent?.(error)
          : undefined,
        notFoundComponent: state.notFoundComponent,
        component: state.component
          ? (() => {
              const RouteComponent = state.component as (
                props: Record<string, unknown>,
              ) => ReactNode;
              return function DbFileRouteComponent() {
                const loaded = state.route?.useLoaderData() ?? state.data;
                const meta =
                  loaded && typeof loaded === "object" ? routePayloadMeta.get(loaded) : undefined;
                const contextDb = useContext(DbContext) as Db | undefined;
                const activeDb =
                  contextDb ?? (meta?.db as Db | undefined) ?? state.statusDb ?? state.db;

                if (isDbRouteLoaderPayload(loaded)) {
                  ensurePayloadHydrated(activeDb, loaded);
                }

                const data = isDbRouteLoaderPayload(loaded) ? loaded.data : loaded;
                const actions = state.actionFactory?.({ a: activeDb.a, data, q: activeDb.q }) ?? {};
                const aliases = buildRouteActionAliases(actions);
                const pending = createRoutePending(activeDb.pending, aliases);
                const submissions = createRouteSubmissions(activeDb.submissions, aliases);
                const status = getRouteStatus(state, {
                  db: activeDb,
                  status: meta?.status,
                });

                useEffect(
                  () => () => {
                    if (meta) {
                      disposeDeferredMap(meta.deferredResources);
                    } else {
                      disposeDeferredMap(state.deferredResources);
                    }
                  },
                  [meta],
                );

                return createElement(
                  DbStatusContext.Provider,
                  { value: status },
                  createElement(RouteComponent, {
                    ...data,
                    actions,
                    pending,
                    submissions,
                    status,
                  }),
                );
              };
            })()
          : undefined,
      } as never);
      state.route = route as unknown as DbRouteBuilderState<Db>["route"];
      return route;
    },
    useData: getData,
    useActions: getActions,
    usePending: getPending,
    useStatus: () => getRouteStatus(state),
    useSubmissions: getSubmissions,
    useDb: () => state.statusDb ?? state.db,
    useCollections: () => (state.statusDb ?? state.db).collections,
    useQuery: (name: string) => getData()[name],
  };
  return builder as unknown as DbRouteBuilder<
    Db,
    Record<string, never>,
    Record<string, never>,
    Path
  >;
}

/**
 * Build a factory for {@link DbRouteBuilder}s bound to a specific
 * {@link StartDb}. Call the factory with a TanStack Router path (e.g.
 * `"/posts/$postId"`) to start composing a route.
 *
 * - `db` is the default DB used by the route's loader. If you need a
 *   per-request client DB, pass `getClient(context)`. The context
 *   is whatever the TanStack Router loader passes through
 *   (`{ request, ... }` in SSR; `undefined` on the client).
 * - `defaults` are {@link DbRouteDefaults} that apply to every
 *   builder returned by the factory.
 *
 * @typeParam Db - the DB type, inferred from `options.db`.
 */
export function createDbFileRouteFactory<Db extends AnyStartDb>(options: {
  readonly db: Db;
  readonly getClient?: (context: unknown) => Db;
  readonly defaults?: DbRouteDefaults;
}): DbFileRouteFactory<Db> {
  const factory = <const Path extends string>(path: Path) =>
    createRouteBuilder<Db, Path>({
      db: options.db,
      path,
      getClient: options.getClient,
      defaults: options.defaults ?? {},
      routerOptions: {},
      queryStages: [],
      status: {
        ...emptyStatus,
        deferred: {},
      },
      deferredResources: new Map(),
      data: {},
    });
  return Object.assign(factory, {
    fragment: <
      Queries extends QueryMap,
      Params extends Record<string, string> = Record<string, string>,
    >(
      fragment: DbRouteFragment<Db, Record<string, never>, Queries, Params>,
    ) => createDbRouteFragment(fragment),
  });
}

/** DB-bound file-route factory. Besides creating route builders, it exposes
 * `fragment(...)` so reusable route data contracts receive the same typed
 * `q` surface as the routes that consume them. */
export interface DbFileRouteFactory<Db extends AnyStartDb> {
  <const Path extends string>(
    path: Path,
  ): DbRouteBuilder<Db, Record<string, never>, Record<string, never>, Path>;
  fragment<
    Queries extends QueryMap,
    Params extends Record<string, string> = Record<string, string>,
  >(
    factory: DbRouteFragment<Db, Record<string, never>, Queries, Params>,
  ): DbRouteFragment<Db, Record<string, never>, Queries, Params>;
}

/** Extract the loader's data shape from a {@link DbRouteBuilder}. */
export type InferDbRouteData<Route> =
  Route extends DbRouteBuilder<infer _Db, infer Data, infer _Actions, infer _Path> ? Data : never;

/** Extract the actions map from a {@link DbRouteBuilder}. */
export type InferDbRouteActions<Route> =
  Route extends DbRouteBuilder<infer _Db, infer _Data, infer Actions, infer _Path>
    ? Actions
    : never;

/** Extract the typed path params from a {@link DbRouteBuilder}. */
export type InferDbRouteParams<Route> =
  Route extends DbRouteBuilder<infer _Db, infer _Data, infer _Actions, infer Path>
    ? RouteParams<Path>
    : never;

/** Extract the full component-prop shape from a {@link DbRouteBuilder}.
 * Equivalent to `InferDbRouteData<Route> & { actions: InferDbRouteActions<Route> }`. */
export type InferDbRouteComponentProps<Route> = InferDbRouteData<Route> & {
  readonly actions: InferDbRouteActions<Route>;
};
