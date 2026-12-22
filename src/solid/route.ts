import {
  createComponent,
  createEffect,
  createMemo,
  getOwner,
  merge,
  useContext,
  type Element as SolidElement,
} from "solid-js";
import { createFileRoute } from "@tanstack/solid-router";
import type { PendingApi, SubmissionsApi } from "../db.ts";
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
import { DbContext, DbStatusContext, createReactiveTrackerVersion } from "./context.ts";

export interface DbRoutePlugin {
  readonly name: string;
}

/**
 * Typed surface of the `@tanstack/solid-router` route returned by
 * `DbRouteBuilder.build()`. Exposes typed `options`, Solid accessor-returning
 * `useLoaderData()`, and `useParams()` without falling back to `unknown`.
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
    readonly component?: () => SolidElement;
    readonly [key: string]: unknown;
  };
  useLoaderData(): () => Data | DbRouteLoaderPayload;
  useParams(): () => RouteParams<Path>;
}

/**
 * Fluent route builder returned by `createDbFileRouteFactory(options)(path)`
 * targeting `@tanstack/solid-router` 2.0 and SolidJS 2.0.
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
    readonly useLoaderData: () => Record<string, unknown> | (() => Record<string, unknown>);
  };
}

function createReactiveStatusProxy(readStatus: () => DbStatus): DbStatus {
  return {
    get isLoading() {
      return readStatus().isLoading;
    },
    get isHydrating() {
      return readStatus().isHydrating;
    },
    get isRefetching() {
      return readStatus().isRefetching;
    },
    get isStale() {
      return readStatus().isStale;
    },
    get error() {
      return readStatus().error;
    },
    get deferred() {
      return readStatus().deferred;
    },
  };
}

function createRouteBuilder<Db extends AnyStartDb, Path extends string = string>(
  state: DbRouteBuilderState<Db>,
): DbRouteBuilder<Db, Record<string, never>, Record<string, never>, Path> {
  const readRawLoaderData = (): Record<string, unknown> => {
    const raw = state.route?.useLoaderData();
    const loaded = typeof raw === "function" ? (raw as () => Record<string, unknown>)() : raw;
    return (loaded ?? state.data) as Record<string, unknown>;
  };

  const getData = (): Record<string, unknown> => {
    const loaded = readRawLoaderData();
    return isDbRouteLoaderPayload(loaded) ? loaded.data : loaded;
  };

  const getActions = (): Record<string, unknown> => {
    const data = getData();
    const db = state.statusDb ?? state.db;
    return state.actionFactory?.({ a: db.a, data, q: db.q }) ?? {};
  };

  const getPending = (): PendingApi => {
    const db = state.statusDb ?? state.db;
    if (!getOwner()) {
      return createRoutePending(db.pending, buildRouteActionAliases(getActions()));
    }
    const version = createReactiveTrackerVersion(db);
    return {
      any: () => {
        version();
        return createRoutePending(
          (state.statusDb ?? state.db).pending,
          buildRouteActionAliases(getActions()),
        ).any();
      },
      action: (name, input) => {
        version();
        return createRoutePending(
          (state.statusDb ?? state.db).pending,
          buildRouteActionAliases(getActions()),
        ).action(name, input);
      },
      field: (entity, field) => {
        version();
        return createRoutePending(
          (state.statusDb ?? state.db).pending,
          buildRouteActionAliases(getActions()),
        ).field(entity, field);
      },
      query: (name) => {
        version();
        return createRoutePending(
          (state.statusDb ?? state.db).pending,
          buildRouteActionAliases(getActions()),
        ).query(name);
      },
    };
  };

  const getSubmissions = (): SubmissionsApi => {
    const db = state.statusDb ?? state.db;
    if (!getOwner()) {
      return createRouteSubmissions(db.submissions, buildRouteActionAliases(getActions()));
    }
    const version = createReactiveTrackerVersion(db);
    return {
      latest: (name) => {
        version();
        return createRouteSubmissions(
          (state.statusDb ?? state.db).submissions,
          buildRouteActionAliases(getActions()),
        ).latest(name);
      },
      all: (name) => {
        version();
        return createRouteSubmissions(
          (state.statusDb ?? state.db).submissions,
          buildRouteActionAliases(getActions()),
        ).all(name);
      },
      forInput: (name, input) => {
        version();
        return createRouteSubmissions(
          (state.statusDb ?? state.db).submissions,
          buildRouteActionAliases(getActions()),
        ).forInput(name, input);
      },
    };
  };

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
          ? (props: { readonly error: unknown }) => state.errorComponent?.(props.error)
          : undefined,
        notFoundComponent: state.notFoundComponent,
        component: state.component
          ? () => {
              const RouteComponent = state.component as (
                props: Record<string, unknown>,
              ) => SolidElement;
              const contextDb = useContext(DbContext) as Db | null | undefined;
              const rawLoaded = createMemo(() => readRawLoaderData());
              const loadMeta = createMemo(() => {
                const loaded = rawLoaded();
                return loaded && typeof loaded === "object"
                  ? routePayloadMeta.get(loaded)
                  : undefined;
              });
              const activeDb = createMemo(
                () =>
                  (contextDb ??
                    (loadMeta()?.db as Db | undefined) ??
                    state.statusDb ??
                    state.db) as Db,
              );
              const trackerVersion = createReactiveTrackerVersion(activeDb);
              const data = createMemo(() => {
                const loaded = rawLoaded();
                if (isDbRouteLoaderPayload(loaded)) {
                  return loaded.data;
                }
                return loaded;
              });
              const actions = createMemo(() => {
                const db = activeDb();
                return state.actionFactory?.({ a: db.a, data: data(), q: db.q }) ?? {};
              });
              const aliases = createMemo(() => buildRouteActionAliases(actions()));
              const status = createMemo(() =>
                getRouteStatus(state, {
                  db: activeDb(),
                  status: loadMeta()?.status,
                }),
              );
              const resolvedPending = createMemo(() =>
                createRoutePending(activeDb().pending, aliases()),
              );
              const resolvedSubmissions = createMemo(() =>
                createRouteSubmissions(activeDb().submissions, aliases()),
              );
              const pending: PendingApi = {
                any: () => {
                  trackerVersion();
                  return resolvedPending().any();
                },
                action: (name, input) => {
                  trackerVersion();
                  return resolvedPending().action(name, input);
                },
                field: (entity, field) => {
                  trackerVersion();
                  return resolvedPending().field(entity, field);
                },
                query: (name) => {
                  trackerVersion();
                  return resolvedPending().query(name);
                },
              };
              const submissions: SubmissionsApi = {
                latest: (name) => {
                  trackerVersion();
                  return resolvedSubmissions().latest(name);
                },
                all: (name) => {
                  trackerVersion();
                  return resolvedSubmissions().all(name);
                },
                forInput: (name, input) => {
                  trackerVersion();
                  return resolvedSubmissions().forInput(name, input);
                },
              };
              const liveStatus = createReactiveStatusProxy(status);

              createEffect(
                () => {
                  const loaded = rawLoaded();
                  return isDbRouteLoaderPayload(loaded) ? { db: activeDb(), loaded } : undefined;
                },
                (entry) => {
                  if (entry) {
                    ensurePayloadHydrated(entry.db, entry.loaded);
                  }
                },
              );

              createEffect(
                () => loadMeta(),
                (meta) => () => {
                  if (meta) {
                    disposeDeferredMap(meta.deferredResources);
                  } else {
                    disposeDeferredMap(state.deferredResources);
                  }
                },
              );

              const routeProps = merge(data, {
                get actions() {
                  return actions();
                },
                pending,
                submissions,
                status: liveStatus,
              }) as Record<string, unknown>;

              return createComponent(DbStatusContext, {
                value: liveStatus,
                get children() {
                  return createComponent(RouteComponent, routeProps);
                },
              });
            }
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
 * Build a factory for SolidJS 2.0 / TanStack Solid Router {@link DbRouteBuilder}s
 * bound to a specific {@link StartDb}.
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

/** DB-bound file-route factory with typed `fragment(...)` helper. */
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

/** Extract the full component-prop shape from a {@link DbRouteBuilder}. */
export type InferDbRouteComponentProps<Route> = InferDbRouteData<Route> & {
  readonly actions: InferDbRouteActions<Route>;
};
