import type { StartDb } from "./db.ts";
import { getRegisteredRouteFactoryCreator } from "./internal/framework-hooks.ts";
import { queryBundleStagesKey, queryBundleStagesSymbol } from "./internal/symbols.ts";
import type { DbQuerySpec } from "./query.ts";
import type { DbRouteBuilder, DbRouteDefaults } from "./react.ts";

export type QuerySpecMap = Record<string, DbQuerySpec>;

export type QueryBundleData<Queries extends QuerySpecMap> = {
  readonly [Name in keyof Queries]: Awaited<ReturnType<Queries[Name]["execute"]>>;
};

export type DbQueryBundleContext<
  Q = unknown,
  Data extends Record<string, unknown> = Record<string, never>,
> = {
  readonly q: Q;
  readonly data: Data;
  readonly params: Record<string, string>;
  readonly context?: unknown;
};

export type DbQueryBundleStage = (context: DbQueryBundleContext) => QuerySpecMap;

/**
 * A reusable bundle of named query specs. Bundles are callable so they can be
 * passed directly to route `.queries(...)` / `.views(...)`, and they also expose
 * `.execute()` / `.preload()` for scripts, tests, and non-route code.
 *
 * A bundle does not introduce a new cache layer. It is just a stable named set
 * of {@link DbQuerySpec}s.
 */
export interface DbQueryBundle<Queries extends QuerySpecMap = QuerySpecMap, Q = unknown> {
  (context?: Partial<DbQueryBundleContext>): Queries;
  readonly [queryBundleStagesKey]?: ReadonlyArray<DbQueryBundleStage>;
  readonly [queryBundleStagesSymbol]?: ReadonlyArray<DbQueryBundleStage>;
  readonly queries: Queries;
  keys(options?: { readonly params?: Record<string, string>; readonly context?: unknown }): {
    readonly [Name in keyof Queries]: ReturnType<Queries[Name]["key"]>;
  };
  execute(options?: {
    readonly params?: Record<string, string>;
    readonly context?: unknown;
    readonly signal?: AbortSignal;
  }): Promise<QueryBundleData<Queries>>;
  preload(options?: {
    readonly params?: Record<string, string>;
    readonly context?: unknown;
    readonly signal?: AbortSignal;
  }): Promise<void>;
  extend<NextQueries extends QuerySpecMap>(
    factory: (context: DbQueryBundleContext<Q, QueryBundleData<Queries>>) => NextQueries,
  ): DbQueryBundle<Queries & NextQueries, Q>;
  route(path: string, options?: DbRouteDefaults): DbRouteBuilder<StartDb<any, any>>;
}

interface RouteBuilderLike {
  views(factory: unknown): RouteBuilderLike;
  options(options: DbRouteDefaults): RouteBuilderLike;
}

export function createQueryBundle<Queries extends QuerySpecMap, Q>(
  q: Q,
  stages: ReadonlyArray<DbQueryBundleStage>,
  db: unknown,
): DbQueryBundle<Queries, Q> {
  const buildContext = (
    options: Partial<DbQueryBundleContext> = {},
    data: Record<string, unknown> = {},
  ): DbQueryBundleContext => ({
    q,
    data: data as never,
    params: options.params ?? {},
    context: options.context,
  });
  const build = (options: Partial<DbQueryBundleContext> = {}): Queries => {
    if (stages.length > 1) {
      throw new Error(
        "Staged query bundles cannot be inspected synchronously. Use execute(), preload(), or pass the bundle to a route builder.",
      );
    }
    const data: Record<string, unknown> = {};
    for (const stage of stages) {
      const queries = stage(buildContext(options, data));
      Object.assign(data, queries);
    }
    return data as unknown as Queries;
  };
  const getAbortError = (signal: AbortSignal): unknown =>
    signal.reason !== undefined ? signal.reason : new DOMException("Aborted", "AbortError");
  const throwIfAborted = (signal: AbortSignal | undefined): void => {
    if (signal?.aborted) {
      throw getAbortError(signal);
    }
  };
  const executeStages = async (
    options: {
      readonly params?: Record<string, string>;
      readonly context?: unknown;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<QueryBundleData<Queries>> => {
    const signal = options.signal;
    throwIfAborted(signal);
    const data: Record<string, unknown> = {};
    for (const stage of stages) {
      throwIfAborted(signal);
      const queries = stage(buildContext(options, data));
      const entries = await Promise.all(
        Object.entries(queries).map(async ([name, query]) => [
          name,
          await query.execute(signal ? { signal } : undefined),
        ]),
      );
      throwIfAborted(signal);
      Object.assign(data, Object.fromEntries(entries));
    }
    return data as QueryBundleData<Queries>;
  };
  const bundle = ((context?: Partial<DbQueryBundleContext>) => {
    if (context && "q" in context) {
      return stages.at(-1)?.(context as DbQueryBundleContext) ?? {};
    }
    return build(context);
  }) as DbQueryBundle<Queries, Q>;
  Object.defineProperties(bundle, {
    [queryBundleStagesKey]: { value: stages },
    [queryBundleStagesSymbol]: { value: stages },
    queries: { get: () => build(), enumerable: true },
    keys: {
      value: (
        options: { readonly params?: Record<string, string>; readonly context?: unknown } = {},
      ) => {
        const queries = build(options);
        return Object.fromEntries(
          Object.entries(queries).map(([name, query]) => [name, query.key()]),
        ) as {
          readonly [Name in keyof Queries]: ReturnType<Queries[Name]["key"]>;
        };
      },
    },
    execute: {
      value: executeStages,
    },
    preload: {
      value: async (
        options: {
          readonly params?: Record<string, string>;
          readonly context?: unknown;
          readonly signal?: AbortSignal;
        } = {},
      ) => {
        await executeStages(options);
      },
    },
    extend: {
      value: <NextQueries extends QuerySpecMap>(
        factory: (context: DbQueryBundleContext<Q, QueryBundleData<Queries>>) => NextQueries,
      ) =>
        createQueryBundle<Queries & NextQueries, Q>(
          q,
          [...stages, factory as unknown as DbQueryBundleStage],
          db,
        ),
    },
    route: {
      value: (path: string, options?: DbRouteDefaults) => {
        const createRouteFactory = getRegisteredRouteFactoryCreator();
        if (!createRouteFactory) {
          throw new Error(
            'bundle.route(...) requires a UI adapter. Import "@doeixd/tanstackstart-db/react" or "@doeixd/tanstackstart-db/solid" before calling bundle.route(...).',
          );
        }
        const routeFactory = createRouteFactory({ db }) as (path: string) => RouteBuilderLike;
        const route = routeFactory(path).views(bundle);
        return (options ? route.options(options) : route) as unknown as DbRouteBuilder<
          StartDb<any, any>
        >;
      },
    },
  });
  return bundle;
}
