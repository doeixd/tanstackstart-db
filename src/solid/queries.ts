import { isServer } from "@solidjs/web";
import { createEffect, createMemo, createSignal, untrack, type Accessor } from "solid-js";
import type { DbInfiniteQuerySpec, DbInfiniteState } from "../infinite.ts";
import type { DbQuerySpec } from "../query.ts";
import type { QueryData, QueryMap } from "../route-core.ts";

/**
 * Either a direct value `T` or a reactive SolidJS accessor `() => T`.
 */
export type MaybeAccessor<T> = T | Accessor<T>;

function resolveAccessor<T>(value: MaybeAccessor<T>): T {
  return typeof value === "function" ? (value as Accessor<T>)() : value;
}

/**
 * Discriminated union representing a live query subscription state.
 * - `"loading"` — the initial load has not completed yet.
 * - `"ready"` — the latest value is `value`.
 * - `"error"` — the query or its projection threw; the error is in `error`.
 */
export type DbLiveQueryState<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly value: T }
  | { readonly status: "error"; readonly error: unknown };

interface SpecIdentity<Result> {
  readonly spec: DbQuerySpec<Result>;
  readonly key: string;
}

function createSpecIdentity<Result>(
  spec: MaybeAccessor<DbQuerySpec<Result>>,
): Accessor<SpecIdentity<Result>> {
  return createMemo(
    () => {
      const resolved = resolveAccessor(spec);
      return {
        spec: resolved,
        key: JSON.stringify([resolved.cacheKey(), resolved.metadata]),
      };
    },
    {
      equals: (prev, next) => prev.spec.scope === next.spec.scope && prev.key === next.key,
    },
  );
}

/**
 * Subscribe to a {@link DbQuerySpec} and return an accessor of its live
 * {@link DbLiveQueryState}. Recreating an equivalent spec inside an accessor
 * does not tear down and resubscribe when `scope`, `cacheKey()`, and
 * `metadata` are unchanged.
 *
 * @typeParam Result - the spec's result type, inferred from `spec`.
 */
export function createDbLiveQueryState<Result>(
  spec: MaybeAccessor<DbQuerySpec<Result>>,
): Accessor<DbLiveQueryState<Result>> {
  const specIdentity = createSpecIdentity(spec);
  const [state, setState] = createSignal<DbLiveQueryState<Result>>({ status: "loading" });
  let hasRun = false;

  createEffect(
    () => specIdentity(),
    (id) => {
      if (hasRun) {
        setState({ status: "loading" });
      }
      hasRun = true;
      if (isServer) return;

      let active = true;
      if (!id.spec.queryBuilder) {
        void id.spec.execute().then(
          (value) => {
            if (active) setState({ status: "ready", value });
          },
          (error: unknown) => {
            if (active) setState({ status: "error", error });
          },
        );
        return () => {
          active = false;
        };
      }

      const unsubscribe = id.spec.subscribe(
        (value) => {
          if (active) setState({ status: "ready", value });
        },
        (error) => {
          if (active) setState({ status: "error", error });
        },
      );
      return () => {
        active = false;
        unsubscribe();
      };
    },
  );

  return state;
}

/**
 * Subscribe to a {@link DbQuerySpec} and return an accessor of its latest
 * ready value, or `undefined` while loading or errored. Use
 * {@link createDbLiveQueryState} or {@link createDbAsyncQuery} to observe
 * errors explicitly.
 *
 * @typeParam Result - the spec's result type, inferred from `spec`.
 */
export function createDbLiveQuery<Result>(
  spec: MaybeAccessor<DbQuerySpec<Result>>,
): Accessor<Result | undefined> {
  const state = createDbLiveQueryState(spec);
  return createMemo(() => {
    const current = state();
    return current.status === "ready" ? current.value : undefined;
  });
}

/**
 * SolidJS 2.0 async live query primitive.
 *
 * Reads suspend through enclosing `<Loading>` boundaries during initial load
 * (via `createMemo(async () => ...)`), surface failures through `<Errored>`,
 * and stay live on the client without re-suspending when underlying TanStack
 * DB collections mutate.
 *
 * @typeParam Result - the spec's result type, inferred from `spec`.
 */
export function createDbAsyncQuery<Result>(
  spec: MaybeAccessor<DbQuerySpec<Result>>,
): Accessor<Result> {
  const specIdentity = createSpecIdentity(spec);
  const asyncInitial = createMemo(async () => {
    const id = specIdentity();
    return id.spec.execute();
  });

  const [liveOverride, setLiveOverride] = createSignal<
    | {
        readonly identity: SpecIdentity<Result>;
        readonly state: DbLiveQueryState<Result>;
      }
    | undefined
  >(undefined);

  createEffect(
    () => specIdentity(),
    (id) => {
      if (isServer || id.spec.metadata.mode === "static" || !id.spec.queryBuilder) {
        return;
      }
      let active = true;
      const unsubscribe = id.spec.subscribe(
        (value) => {
          if (active) {
            setLiveOverride({ identity: id, state: { status: "ready", value } });
          }
        },
        (error) => {
          if (active) {
            setLiveOverride({ identity: id, state: { status: "error", error } });
          }
        },
      );
      return () => {
        active = false;
        unsubscribe();
      };
    },
  );

  return createMemo(() => {
    const id = specIdentity();
    const initial = asyncInitial();
    const live = liveOverride();
    if (live && live.identity === id) {
      if (live.state.status === "error") throw live.state.error;
      if (live.state.status === "ready") return live.state.value;
    }
    return initial;
  });
}

/**
 * Reactive SolidJS 2.0 handle for a {@link DbInfiniteQuerySpec}.
 *
 * @typeParam Page - per-page result type.
 * @typeParam Param - cursor type.
 */
export interface SolidLiveInfiniteQueryResult<Page, Param> {
  readonly status: Accessor<DbInfiniteState<Page, Param>["status"]>;
  readonly pages: Accessor<ReadonlyArray<Page>>;
  readonly pageParams: Accessor<ReadonlyArray<Param>>;
  readonly hasNextPage: Accessor<boolean>;
  readonly isLoadingNext: Accessor<boolean>;
  readonly error: Accessor<unknown>;
  readonly loadMore: () => Promise<void>;
}

const EMPTY_LIST: ReadonlyArray<never> = [];

/**
 * Subscribe to a {@link DbInfiniteQuerySpec} and expose fine-grained reactive
 * accessors for its pagination state plus an imperative `loadMore()` trigger.
 *
 * @typeParam Page - per-page result type, inferred from `spec`.
 * @typeParam Param - cursor type, inferred from `spec`.
 */
export function createDbLiveInfiniteQuery<Page, Param>(
  spec: MaybeAccessor<DbInfiniteQuerySpec<Page, Param>>,
): SolidLiveInfiniteQueryResult<Page, Param> {
  const resolvedSpec = createMemo(() => resolveAccessor(spec));
  const [liveState, setLiveState] = createSignal<
    | {
        readonly spec: DbInfiniteQuerySpec<Page, Param>;
        readonly state: DbInfiniteState<Page, Param>;
      }
    | undefined
  >(undefined);

  createEffect(
    () => resolvedSpec(),
    (currentSpec) => {
      if (isServer) return;
      let active = true;
      setLiveState({ spec: currentSpec, state: currentSpec.current });
      const unsubscribe = currentSpec.subscribe((next) => {
        if (active) {
          setLiveState({ spec: currentSpec, state: next });
        }
      });
      return () => {
        active = false;
        unsubscribe();
      };
    },
  );

  const state = createMemo<DbInfiniteState<Page, Param>>(() => {
    const currentSpec = resolvedSpec();
    const live = liveState();
    if (live && live.spec === currentSpec) {
      return live.state;
    }
    return currentSpec.current;
  });

  const status = createMemo(() => state().status);
  const pages = createMemo<ReadonlyArray<Page>>(() => {
    const current = state();
    return current.status === "ready" ? current.pages : EMPTY_LIST;
  });
  const pageParams = createMemo<ReadonlyArray<Param>>(() => {
    const current = state();
    return current.status === "ready" ? current.pageParams : EMPTY_LIST;
  });
  const hasNextPage = createMemo(() => {
    const current = state();
    return current.status === "ready" ? current.hasNextPage : false;
  });
  const isLoadingNext = createMemo(() => {
    const current = state();
    return current.status === "ready" ? current.isLoadingNext : false;
  });
  const error = createMemo<unknown>(() => {
    const current = state();
    if (current.status === "error" || current.status === "ready") {
      return current.error;
    }
    return undefined;
  });
  const loadMore = (): Promise<void> => untrack(() => resolvedSpec()).loadMore();

  return {
    status,
    pages,
    pageParams,
    hasNextPage,
    isLoadingNext,
    error,
    loadMore,
  };
}

interface OwnedQueriesIdentity<Queries extends QueryMap> {
  readonly scope: object;
  readonly queries: Queries;
  readonly key: string;
}

/**
 * Execute and live-subscribe a map of named {@link DbQuerySpec}s for
 * component-owned queries (`createDbComponent(db).views(...).render(...)`).
 *
 * Initial execution runs in parallel inside an async `createMemo` so
 * `<Loading>` and `<Errored>` boundaries work natively; live queries remain
 * subscribed via a split-phase `createEffect` and push incremental updates
 * without re-suspending.
 *
 * @typeParam Queries - the query map shape.
 */
export function createDbOwnedQueries<Queries extends QueryMap>(
  scope: object,
  queries: Accessor<Queries>,
): Accessor<QueryData<Queries>> {
  const identity = createMemo<OwnedQueriesIdentity<Queries>>(
    () => {
      const resolved = queries();
      const key = JSON.stringify(
        Object.keys(resolved)
          .sort()
          .map((name) => {
            const spec = resolved[name]!;
            return [name, spec.cacheKey(), spec.metadata];
          }),
      );
      return { scope, queries: resolved, key };
    },
    {
      equals: (prev, next) => prev.scope === next.scope && prev.key === next.key,
    },
  );

  const asyncInitial = createMemo(async () => {
    const current = identity();
    const entries = await Promise.all(
      Object.entries(current.queries).map(
        async ([name, query]) => [name, await query.execute()] as const,
      ),
    );
    return Object.fromEntries(entries) as QueryData<Queries>;
  });

  const [liveOverride, setLiveOverride] = createSignal<
    | {
        readonly identity: OwnedQueriesIdentity<Queries>;
        readonly state:
          | { readonly status: "ready"; readonly data: Partial<Record<string, unknown>> }
          | { readonly status: "error"; readonly error: unknown };
      }
    | undefined
  >(undefined);

  createEffect(
    () => identity(),
    (current) => {
      if (isServer) return;
      const liveEntries = Object.entries(current.queries).filter(
        ([, query]) => Boolean(query.queryBuilder) && query.metadata.mode !== "static",
      );
      if (liveEntries.length === 0) return;

      let active = true;
      const overrides: Record<string, unknown> = {};
      const cleanups: Array<() => void> = [];

      for (const [name, query] of liveEntries) {
        cleanups.push(
          query.subscribe(
            (value) => {
              if (!active) return;
              overrides[name] = value;
              setLiveOverride({
                identity: current,
                state: { status: "ready", data: { ...overrides } },
              });
            },
            (error) => {
              if (!active) return;
              setLiveOverride({
                identity: current,
                state: { status: "error", error },
              });
            },
          ),
        );
      }

      return () => {
        active = false;
        for (const cleanup of cleanups) cleanup();
      };
    },
  );

  return createMemo(() => {
    const current = identity();
    const initial = asyncInitial();
    const live = liveOverride();
    if (live && live.identity === current) {
      if (live.state.status === "error") throw live.state.error;
      return {
        ...initial,
        ...live.state.data,
      } as QueryData<Queries>;
    }
    return initial;
  });
}
