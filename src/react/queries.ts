import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { DbInfiniteQuerySpec, DbInfiniteState } from "../infinite.ts";
import type { DbQuerySpec } from "../query.ts";
import type { QueryData, QueryMap } from "../route-core.ts";

/**
 * Discriminated union representing a live query subscription state.
 * - `"loading"` — the initial preload has not completed yet.
 * - `"ready"` — the latest value is `value`.
 * - `"error"` — the query or its projection threw; the error is in `error`.
 */
export type DbLiveQueryState<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly value: T }
  | { readonly status: "error"; readonly error: unknown };

/**
 * Subscribe a component to a {@link DbQuerySpec} and return the
 * live state. The state never goes "back" to loading once it
 * becomes ready; subsequent updates re-emit with the new value.
 *
 * @typeParam Result - the spec's result type. Inferred from `spec`.
 */
export function useDbLiveQueryState<Result>(spec: DbQuerySpec<Result>): DbLiveQueryState<Result> {
  const specKey = JSON.stringify(spec.cacheKey());
  const specRef = useRef(spec);
  const identityRef = useRef({ scope: spec.scope, key: specKey });
  const stateRef = useRef<DbLiveQueryState<Result>>({ status: "loading" });
  if (identityRef.current.scope !== spec.scope || identityRef.current.key !== specKey) {
    identityRef.current = { scope: spec.scope, key: specKey };
    stateRef.current = { status: "loading" };
  }
  specRef.current = spec;
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      return specRef.current.subscribe(
        (value) => {
          const current = stateRef.current;
          if (current.status === "ready" && current.value === value) {
            onStoreChange();
            return;
          }
          stateRef.current = { status: "ready", value };
          onStoreChange();
        },
        (error) => {
          stateRef.current = { status: "error", error };
          onStoreChange();
        },
      );
    },
    [spec.scope, specKey],
  );
  const getSnapshot = useCallback(() => stateRef.current, []);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Subscribe a component to a {@link DbQuerySpec} and return the
 * current value, or `undefined` while the initial preload is in
 * flight. Errors are swallowed (use {@link useDbLiveQueryState}
 * if you need them).
 *
 * @typeParam Result - the spec's result type. Inferred from `spec`.
 */
export function useDbLiveQuery<Result>(spec: DbQuerySpec<Result>): Result | undefined {
  const state = useDbLiveQueryState(spec);
  return state.status === "ready" ? state.value : undefined;
}

interface SuspenseResource<Result> {
  readonly key: string;
  readonly scope: object;
  promise: Promise<void>;
  readonly listeners: Set<() => void>;
  retain(): void;
  release(): void;
  state: DbLiveQueryState<Result>;
  retainCount: number;
  disposed: boolean;
}

const suspenseResources = new WeakMap<object, Map<string, SuspenseResource<unknown>>>();
const UNCOMMITTED_RESOURCE_TTL_MS = 5_000;

function getSuspenseResource<Result>(spec: DbQuerySpec<Result>): SuspenseResource<Result> {
  const key = JSON.stringify([spec.cacheKey(), spec.metadata]);
  let scopedResources = suspenseResources.get(spec.scope);
  if (!scopedResources) {
    scopedResources = new Map();
    suspenseResources.set(spec.scope, scopedResources);
  }
  const existing = scopedResources.get(key);
  if (existing && !existing.disposed) return existing as SuspenseResource<Result>;

  let wake = () => {};
  let unsubscribe = () => {};
  let releaseScheduled = false;
  let uncommittedTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const subscribeSpec = () => {
    resource.disposed = false;
    unsubscribe = spec.subscribe(
      (value) => {
        resource.state = { status: "ready", value };
        wake();
        notify();
      },
      (error) => {
        resource.state = { status: "error", error };
        wake();
        notify();
      },
    );
  };

  const disposeNow = () => {
    if (resource.disposed) return;
    resource.disposed = true;
    if (uncommittedTimer !== null) {
      clearTimeout(uncommittedTimer);
      uncommittedTimer = null;
    }
    unsubscribe();
    unsubscribe = () => {};
    if (scopedResources?.get(key) === (resource as SuspenseResource<unknown>)) {
      scopedResources.delete(key);
    }
  };

  const resource: SuspenseResource<Result> = {
    key,
    scope: spec.scope,
    promise: new Promise<void>((resolve) => {
      wake = resolve;
    }),
    listeners,
    state: { status: "loading" },
    retainCount: 0,
    disposed: false,
    retain() {
      releaseScheduled = false;
      if (uncommittedTimer !== null) {
        clearTimeout(uncommittedTimer);
        uncommittedTimer = null;
      }
      if (resource.disposed) {
        resource.promise = new Promise<void>((resolve) => {
          wake = resolve;
        });
        resource.state = { status: "loading" };
        scopedResources?.set(key, resource as SuspenseResource<unknown>);
        subscribeSpec();
      }
      resource.retainCount += 1;
    },
    release() {
      resource.retainCount = Math.max(0, resource.retainCount - 1);
      if (resource.retainCount === 0 && !releaseScheduled) {
        releaseScheduled = true;
        // Defer disposal across the current microtask so React StrictMode's
        // synchronous unmount -> remount cycle keeps the live subscription alive.
        queueMicrotask(() => {
          releaseScheduled = false;
          if (resource.retainCount === 0) {
            disposeNow();
          }
        });
      }
    },
  };

  subscribeSpec();
  // Guard against abandoned concurrent renders that suspend and never commit.
  uncommittedTimer = setTimeout(() => {
    uncommittedTimer = null;
    if (resource.retainCount === 0) {
      disposeNow();
    }
  }, UNCOMMITTED_RESOURCE_TTL_MS);
  if (typeof uncommittedTimer === "object" && "unref" in uncommittedTimer) {
    uncommittedTimer.unref();
  }

  scopedResources.set(key, resource as SuspenseResource<unknown>);
  return resource;
}

/**
 * Subscribe a component to a {@link DbQuerySpec} and suspend until the
 * initial value resolves. Internally shares subscriptions across
 * components via a `WeakMap<scope, Map<key, Resource>>` cache, so two
 * components that ask for the same spec will share a single
 * underlying subscription. Throws the loading promise while loading
 * and the error if the query fails; returns the value once ready.
 *
 * @typeParam Result - the spec's result type. Inferred from `spec`.
 */
export function useDbLiveSuspenseQuery<Result>(spec: DbQuerySpec<Result>): Result {
  const resource = getSuspenseResource(spec);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      resource.listeners.add(onStoreChange);
      return () => resource.listeners.delete(onStoreChange);
    },
    [resource],
  );
  const getSnapshot = useCallback(() => resource.state, [resource]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    resource.retain();
    return () => {
      resource.release();
    };
  }, [resource]);

  if (state.status === "loading") throw resource.promise;
  if (state.status === "error") throw state.error;
  return state.value;
}

interface InfiniteResource<Page, Param> {
  readonly listeners: Set<() => void>;
  retain(): void;
  release(): void;
  state: DbInfiniteState<Page, Param>;
  retainCount: number;
  disposed: boolean;
}

const infiniteResources = new WeakMap<object, InfiniteResource<unknown, unknown>>();

function getInfiniteResource<Page, Param>(
  spec: DbInfiniteQuerySpec<Page, Param>,
): InfiniteResource<Page, Param> {
  const existing = infiniteResources.get(spec);
  if (existing && !existing.disposed) return existing as InfiniteResource<Page, Param>;
  const listeners = new Set<() => void>();
  let unsubscribe = () => {};
  let releaseScheduled = false;
  let uncommittedTimer: ReturnType<typeof setTimeout> | null = null;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const subscribeSpec = () => {
    resource.disposed = false;
    resource.state = spec.current;
    unsubscribe = spec.subscribe(
      (state) => {
        resource.state = state;
        notify();
      },
      (error: unknown) => {
        resource.state = { status: "error", error };
        notify();
      },
    );
  };

  const disposeNow = () => {
    if (resource.disposed) return;
    resource.disposed = true;
    if (uncommittedTimer !== null) {
      clearTimeout(uncommittedTimer);
      uncommittedTimer = null;
    }
    unsubscribe();
    unsubscribe = () => {};
    if (infiniteResources.get(spec) === (resource as InfiniteResource<unknown, unknown>)) {
      infiniteResources.delete(spec);
    }
  };

  const resource: InfiniteResource<Page, Param> = {
    listeners,
    state: spec.current,
    retainCount: 0,
    disposed: false,
    retain() {
      releaseScheduled = false;
      if (uncommittedTimer !== null) {
        clearTimeout(uncommittedTimer);
        uncommittedTimer = null;
      }
      if (resource.disposed) {
        infiniteResources.set(spec, resource as InfiniteResource<unknown, unknown>);
        subscribeSpec();
      }
      resource.retainCount += 1;
    },
    release() {
      resource.retainCount = Math.max(0, resource.retainCount - 1);
      if (resource.retainCount === 0 && !releaseScheduled) {
        releaseScheduled = true;
        queueMicrotask(() => {
          releaseScheduled = false;
          if (resource.retainCount === 0) disposeNow();
        });
      }
    },
  };

  subscribeSpec();
  uncommittedTimer = setTimeout(() => {
    uncommittedTimer = null;
    if (resource.retainCount === 0) disposeNow();
  }, UNCOMMITTED_RESOURCE_TTL_MS);
  if (typeof uncommittedTimer === "object" && "unref" in uncommittedTimer) {
    uncommittedTimer.unref();
  }
  infiniteResources.set(spec, resource as InfiniteResource<unknown, unknown>);
  return resource;
}

export type DbLiveInfiniteQueryResult<Page, Param> = Omit<
  Extract<DbInfiniteState<Page, Param>, { status: "ready" }>,
  "isLoadingNext" | "error"
> & {
  readonly status: DbInfiniteState<Page, Param>["status"];
  readonly isLoadingNext: boolean;
  readonly error?: unknown;
  readonly loadMore: () => void;
};

/**
 * Subscribe a component to a {@link DbInfiniteQuerySpec} and return the
 * live pagination state plus a `loadMore` trigger. The state never
 * reverts to `"loading"` after the first page resolves; subsequent
 * updates re-emit with the next page appended.
 *
 * @typeParam Page - per-page result type. Inferred from `spec`.
 * @typeParam Param - cursor type. Inferred from `spec`.
 */
export function useDbLiveInfiniteQuery<Page, Param>(
  spec: DbInfiniteQuerySpec<Page, Param>,
): DbLiveInfiniteQueryResult<Page, Param> {
  const resource = getInfiniteResource(spec);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      resource.listeners.add(onStoreChange);
      return () => resource.listeners.delete(onStoreChange);
    },
    [resource],
  );
  const getSnapshot = useCallback(() => resource.state, [resource]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    resource.retain();
    return () => {
      resource.release();
    };
  }, [resource]);

  const loadMore = useCallback(() => {
    // Errors are surfaced through the subscription's error channel,
    // which updates `resource.state.error` (see `getInfiniteResource`).
    void spec.loadMore().catch(() => {});
  }, [spec]);

  if (state.status === "loading") {
    return {
      status: "loading",
      pages: [] as ReadonlyArray<Page>,
      pageParams: [] as ReadonlyArray<Param>,
      hasNextPage: false,
      isLoadingNext: false,
      loadMore,
    } as unknown as DbLiveInfiniteQueryResult<Page, Param>;
  }
  if (state.status === "error") {
    return {
      status: "error",
      pages: [] as ReadonlyArray<Page>,
      pageParams: [] as ReadonlyArray<Param>,
      hasNextPage: false,
      isLoadingNext: false,
      error: state.error,
      loadMore,
    } as unknown as DbLiveInfiniteQueryResult<Page, Param>;
  }
  return {
    status: "ready",
    pages: state.pages,
    pageParams: state.pageParams,
    hasNextPage: state.hasNextPage,
    isLoadingNext: state.isLoadingNext,
    error: state.error,
    loadMore,
  };
}

interface InfiniteSuspenseResource<Page, Param> {
  promise: Promise<void>;
  readonly listeners: Set<() => void>;
  retain(): void;
  release(): void;
  state: DbInfiniteState<Page, Param>;
  retainCount: number;
  disposed: boolean;
}

const infiniteSuspenseResources = new WeakMap<object, InfiniteSuspenseResource<unknown, unknown>>();

function getInfiniteSuspenseResource<Page, Param>(
  spec: DbInfiniteQuerySpec<Page, Param>,
): InfiniteSuspenseResource<Page, Param> {
  const existing = infiniteSuspenseResources.get(spec);
  if (existing && !existing.disposed) return existing as InfiniteSuspenseResource<Page, Param>;
  let wake = () => {};
  let unsubscribe = () => {};
  let releaseScheduled = false;
  let uncommittedTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const subscribeSpec = () => {
    resource.disposed = false;
    resource.state = spec.current;
    if (resource.state.status !== "loading") wake();
    unsubscribe = spec.subscribe(
      (state) => {
        if (state.status === "ready" || state.status === "error") {
          resource.state = state;
          wake();
        }
        notify();
      },
      (error: unknown) => {
        if (resource.state.status !== "error") {
          resource.state = { status: "error", error };
        }
        wake();
        notify();
      },
    );
  };

  const disposeNow = () => {
    if (resource.disposed) return;
    resource.disposed = true;
    if (uncommittedTimer !== null) {
      clearTimeout(uncommittedTimer);
      uncommittedTimer = null;
    }
    unsubscribe();
    unsubscribe = () => {};
    if (
      infiniteSuspenseResources.get(spec) ===
      (resource as InfiniteSuspenseResource<unknown, unknown>)
    ) {
      infiniteSuspenseResources.delete(spec);
    }
  };

  const resource: InfiniteSuspenseResource<Page, Param> = {
    listeners,
    state: spec.current,
    promise: new Promise<void>((resolve) => {
      wake = resolve;
    }),
    retainCount: 0,
    disposed: false,
    retain() {
      releaseScheduled = false;
      if (uncommittedTimer !== null) {
        clearTimeout(uncommittedTimer);
        uncommittedTimer = null;
      }
      if (resource.disposed) {
        resource.promise = new Promise<void>((resolve) => {
          wake = resolve;
        });
        infiniteSuspenseResources.set(spec, resource as InfiniteSuspenseResource<unknown, unknown>);
        subscribeSpec();
      }
      resource.retainCount += 1;
    },
    release() {
      resource.retainCount = Math.max(0, resource.retainCount - 1);
      if (resource.retainCount === 0 && !releaseScheduled) {
        releaseScheduled = true;
        queueMicrotask(() => {
          releaseScheduled = false;
          if (resource.retainCount === 0) disposeNow();
        });
      }
    },
  };

  subscribeSpec();
  uncommittedTimer = setTimeout(() => {
    uncommittedTimer = null;
    if (resource.retainCount === 0) disposeNow();
  }, UNCOMMITTED_RESOURCE_TTL_MS);
  if (typeof uncommittedTimer === "object" && "unref" in uncommittedTimer) {
    uncommittedTimer.unref();
  }
  infiniteSuspenseResources.set(spec, resource as InfiniteSuspenseResource<unknown, unknown>);
  return resource;
}

/**
 * Subscribe a component to a {@link DbInfiniteQuerySpec} and suspend
 * until the first page resolves. Subsequent pages stream in without
 * suspending. Throws the loading promise while loading and throws
 * the error on initial load failure so React `<Suspense>` and error
 * boundaries handle them.
 *
 * @typeParam Page - per-page result type. Inferred from `spec`.
 * @typeParam Param - cursor type. Inferred from `spec`.
 */
export function useDbLiveInfiniteSuspenseQuery<Page, Param>(
  spec: DbInfiniteQuerySpec<Page, Param>,
): DbLiveInfiniteQueryResult<Page, Param> {
  const resource = getInfiniteSuspenseResource(spec);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      resource.listeners.add(onStoreChange);
      return () => resource.listeners.delete(onStoreChange);
    },
    [resource],
  );
  const getSnapshot = useCallback(() => resource.state, [resource]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    resource.retain();
    return () => {
      resource.release();
    };
  }, [resource]);

  const loadMore = useCallback(() => {
    void spec.loadMore().catch(() => {});
  }, [spec]);

  if (state.status === "loading") throw resource.promise;
  if (state.status === "error") throw state.error;

  return {
    status: "ready",
    pages: state.pages,
    pageParams: state.pageParams,
    hasNextPage: state.hasNextPage,
    isLoadingNext: state.isLoadingNext,
    error: state.error,
    loadMore,
  };
}

interface OwnedQueriesResource {
  readonly key: string;
  readonly scope: object;
  promise: Promise<void>;
  readonly listeners: Set<() => void>;
  retain(): void;
  release(): void;
  state:
    | { readonly status: "loading" }
    | { readonly status: "ready"; readonly data: Record<string, unknown> }
    | { readonly status: "error"; readonly error: unknown };
  retainCount: number;
  disposed: boolean;
}

const ownedQueriesResources = new WeakMap<object, Map<string, OwnedQueriesResource>>();

function getOwnedQueriesResource(scope: object, queries: QueryMap): OwnedQueriesResource {
  const key = JSON.stringify(
    Object.keys(queries)
      .sort()
      .map((name) => [name, queries[name]!.cacheKey(), queries[name]!.metadata]),
  );
  let scopedResources = ownedQueriesResources.get(scope);
  if (!scopedResources) {
    scopedResources = new Map();
    ownedQueriesResources.set(scope, scopedResources);
  }
  const existing = scopedResources.get(key);
  if (existing && !existing.disposed) return existing;

  let wake = () => {};
  let releaseScheduled = false;
  let uncommittedTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  let cleanups: Array<() => void> = [];

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const subscribeAll = () => {
    resource.disposed = false;
    cleanups = [];
    const values: Record<string, unknown> = {};
    const loading = new Set(Object.keys(queries));
    const update = (name: string, value: unknown) => {
      values[name] = value;
      loading.delete(name);
      if (loading.size === 0) {
        resource.state = { status: "ready", data: { ...values } };
        wake();
        notify();
      }
    };
    const fail = (error: unknown) => {
      resource.state = { status: "error", error };
      wake();
      notify();
    };
    for (const [name, query] of Object.entries(queries)) {
      if (query.queryBuilder) {
        cleanups.push(query.subscribe((value) => update(name, value), fail));
      } else {
        void query.execute().then((value) => update(name, value), fail);
      }
    }
    if (loading.size === 0) {
      resource.state = { status: "ready", data: {} };
      wake();
    }
  };

  const disposeNow = () => {
    if (resource.disposed) return;
    resource.disposed = true;
    if (uncommittedTimer !== null) {
      clearTimeout(uncommittedTimer);
      uncommittedTimer = null;
    }
    for (const cleanup of cleanups) cleanup();
    cleanups = [];
    if (scopedResources?.get(key) === resource) {
      scopedResources.delete(key);
    }
  };

  const resource: OwnedQueriesResource = {
    key,
    scope,
    promise: new Promise<void>((resolve) => {
      wake = resolve;
    }),
    listeners,
    state: { status: "loading" },
    retainCount: 0,
    disposed: false,
    retain() {
      releaseScheduled = false;
      if (uncommittedTimer !== null) {
        clearTimeout(uncommittedTimer);
        uncommittedTimer = null;
      }
      if (resource.disposed) {
        resource.promise = new Promise<void>((resolve) => {
          wake = resolve;
        });
        resource.state = { status: "loading" };
        scopedResources?.set(key, resource);
        subscribeAll();
      }
      resource.retainCount += 1;
    },
    release() {
      resource.retainCount = Math.max(0, resource.retainCount - 1);
      if (resource.retainCount === 0 && !releaseScheduled) {
        releaseScheduled = true;
        queueMicrotask(() => {
          releaseScheduled = false;
          if (resource.retainCount === 0) disposeNow();
        });
      }
    },
  };

  subscribeAll();
  uncommittedTimer = setTimeout(() => {
    uncommittedTimer = null;
    if (resource.retainCount === 0) disposeNow();
  }, UNCOMMITTED_RESOURCE_TTL_MS);
  if (typeof uncommittedTimer === "object" && "unref" in uncommittedTimer) {
    uncommittedTimer.unref();
  }
  scopedResources.set(key, resource);
  return resource;
}

export function useDbOwnedQueries<Queries extends QueryMap>(
  scope: object,
  queries: Queries,
): QueryData<Queries> {
  const resource = getOwnedQueriesResource(scope, queries);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      resource.listeners.add(onStoreChange);
      return () => resource.listeners.delete(onStoreChange);
    },
    [resource],
  );
  const getSnapshot = useCallback(() => resource.state, [resource]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    resource.retain();
    return () => {
      resource.release();
    };
  }, [resource]);

  if (state.status === "loading") throw resource.promise;
  if (state.status === "error") throw state.error;
  return state.data as QueryData<Queries>;
}
