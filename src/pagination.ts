import type { Collection, CollectionConfig, UtilsRecord } from "@tanstack/db";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { StandardSchemaV1 } from "./schema.ts";
import type { DbView, InferView } from "./index.ts";
import { pickView } from "./view.ts";

/**
 * Parameters passed to the `fetchPage` callback. The runtime fills in the
 * cursor fields based on the pagination direction and current state.
 */
export interface FetchPageParams {
  /** Load items with a cursor greater than this value. */
  readonly after?: string | number;
  /** Load items with a cursor less than this value. */
  readonly before?: string | number;
  /** Maximum number of items to return. */
  readonly limit: number;
  /** Whether this is the initial page load. */
  readonly isInitial?: boolean;
  /**
   * AbortSignal that fires when the collection is disposed or the
   * in-flight fetch is superseded by a newer one (e.g. `refetchFirstPage`).
   * Forward to `fetch` if you use it directly; check `signal.aborted`
   * to short-circuit custom fetchers.
   */
  readonly signal?: AbortSignal;
}

/**
 * Result returned by the `fetchPage` callback.
 *
 * @typeParam TItem - the item type being paginated.
 */
export interface FetchPageResult<TItem extends object> {
  /** The items for this page. */
  readonly items: ReadonlyArray<TItem>;
  /**
   * Whether more pages are available after this one. Strongly recommended:
   * if omitted and the page is full, the runtime assumes more pages exist.
   * Pass `false` on the final page so the consumer does not issue redundant
   * requests.
   */
  readonly hasNextPage?: boolean;
  /**
   * Whether more pages are available before this one. Only relevant for
   * backward pagination. If omitted for `direction: "both"`, the runtime
   * will not infer it (forward pages do not indicate backward availability).
   */
  readonly hasPreviousPage?: boolean;
  /** Total number of items across all pages. Optional. */
  readonly totalCount?: number;
}

/**
 * Discriminated result returned by `loadNextPage` / `loadPreviousPage` /
 * `refetchFirstPage` so callers can distinguish the various non-success
 * outcomes.
 */
export type PaginationLoadResult =
  | { readonly kind: "ok" }
  | { readonly kind: "no-more" }
  | { readonly kind: "in-flight" }
  | { readonly kind: "exhausted" }
  | { readonly kind: "unsupported" }
  | { readonly kind: "superseded" };

const OK: PaginationLoadResult = { kind: "ok" };
const NO_MORE: PaginationLoadResult = { kind: "no-more" };
const IN_FLIGHT: PaginationLoadResult = { kind: "in-flight" };
const EXHAUSTED: PaginationLoadResult = { kind: "exhausted" };
const UNSUPPORTED: PaginationLoadResult = { kind: "unsupported" };
const SUPERSEDED: PaginationLoadResult = { kind: "superseded" };

/**
 * Configuration for a paginated collection.
 *
 * The collection syncs data page-by-page, growing incrementally as pages
 * are loaded. Items are deduplicated by `getKey`, so calling
 * `loadNextPage` twice with the same cursor is safe.
 *
 * @typeParam TItem - the item type stored in the collection.
 */
export interface PaginatedCollectionConfig<TItem extends object> {
  /** Optional collection ID. If omitted, the collection is anonymous. */
  readonly id?: string;
  /** Function to extract the unique key from an item. Used for deduplication. */
  readonly getKey: (item: TItem) => string | number;
  /** Optional schema for validation. */
  readonly schema?: StandardSchemaV1;
  /**
   * Number of items per page. Must be a positive integer in the range
   * `[1, 1000]`. Larger values risk server-side timeouts and unbounded
   * client memory growth.
   */
  readonly pageSize: number;
  /** Field name to use as the cursor. Must be a string or number field on `TItem`. */
  readonly cursor: keyof TItem & string;
  /** Direction of pagination. Defaults to `"forward"` only. */
  readonly direction?: "forward" | "backward" | "both";
  /**
   * Fetch a page of items. Called for the initial page and every
   * subsequent `loadNextPage` / `loadPreviousPage` call.
   *
   * The runtime passes cursor parameters based on the current state and
   * the requested direction. Return `{ items, hasNextPage?, hasPreviousPage?, totalCount? }`.
   *
   * The runtime passes an `AbortSignal` so you can cancel in-flight
   * requests on `refetchFirstPage` or collection disposal.
   */
  readonly fetchPage: (params: FetchPageParams) => Promise<FetchPageResult<TItem>>;
}

const MAX_PAGE_SIZE = 1000;

/**
 * Pagination state exposed via collection utilities.
 */
export interface PaginationState {
  /** Whether more pages are available after the current set. */
  readonly hasNextPage: boolean;
  /** Whether more pages are available before the current set. */
  readonly hasPreviousPage: boolean;
  /** Whether a `loadNextPage` call is in flight. */
  readonly isLoadingNext: boolean;
  /** Whether a `loadPreviousPage` call is in flight. */
  readonly isLoadingPrevious: boolean;
  /** The last error from a `loadNextPage` or `loadPreviousPage` call. Cleared on next attempt. */
  readonly error?: unknown;
  /** Total number of items across all pages, if reported by the server. */
  readonly totalCount?: number;
  /** Number of items currently loaded in the collection. */
  readonly loadedCount: number;
}

/**
 * Read-only view over a paginated collection's underlying TanStack DB
 * `Collection`. Returned by `getCollection()`. Most callers should use the
 * higher-level pagination utilities instead of reaching for this directly.
 */
export interface PaginatedCollectionRef<TItem extends object> {
  readonly toArray: () => ReadonlyArray<TItem>;
  readonly size: number;
  readonly has: (key: string | number) => boolean;
  readonly get: (key: string | number) => TItem | undefined;
  readonly subscribeChanges: (callback: () => void) => { unsubscribe: () => void };
}

/**
 * Pagination utilities exposed via `collection.utils`.
 *
 * @typeParam TItem - the item type stored in the collection.
 */
export interface PaginationUtils<TItem extends object> extends UtilsRecord {
  /**
   * Load the next page of items. Returns a {@link PaginationLoadResult}
   * so callers can distinguish "no more pages" from "another load is
   * already in flight" from "ok". The promise resolves once the load
   * completes (with the result) or once the in-flight guard decides
   * not to start.
   */
  readonly loadNextPage: () => Promise<PaginationLoadResult>;
  /**
   * Load the previous page of items. `undefined` when `direction` is not
   * `"backward"` or `"both"`. Otherwise returns a `PaginationLoadResult`.
   */
  readonly loadPreviousPage: (() => Promise<PaginationLoadResult>) | undefined;
  /**
   * Refetch the first page, clearing all previously loaded data. Useful
   * for refresh buttons. In-flight `loadNextPage`/`loadPreviousPage`
   * calls are superseded (their pending fetch is dropped) and the new
   * first page is fetched. Returns a `PaginationLoadResult`.
   */
  readonly refetchFirstPage: () => Promise<PaginationLoadResult>;
  /** Subscribe to pagination state changes. Returns a teardown function. */
  readonly subscribe: (callback: () => void) => () => void;
  /** Get the current pagination state snapshot. Cached and stable until the next state change. */
  readonly getState: () => PaginationState;
  /**
   * Get a read-only view over the underlying collection. `undefined`
   * until the first sync has run.
   */
  readonly getCollection: () => PaginatedCollectionRef<TItem> | undefined;
  /** Tear down the pagination state. Called automatically when the collection is GC'd. */
  readonly dispose: () => void;
}

type SyncCollection<TItem extends object, TKey extends string | number> = {
  readonly toArray: () => Array<TItem>;
  readonly size: number;
  readonly has: (key: TKey) => boolean;
  readonly get: (key: TKey) => TItem | undefined;
  readonly subscribeChanges: (callback: () => void) => { unsubscribe: () => void };
};

type SyncWriteMessage<TItem extends object, TKey extends string | number> =
  | { readonly type: "insert"; readonly value: TItem }
  | { readonly type: "delete"; readonly key: TKey };

type SyncPrimitives<TItem extends object, TKey extends string | number> = {
  readonly begin: () => void;
  readonly write: (message: SyncWriteMessage<TItem, TKey>) => void;
  readonly commit: () => void;
  readonly markReady: () => void;
};

/**
 * Create a paginated collection options object.
 *
 * The returned object is a valid `CollectionConfig` that can be passed to
 * TanStack DB's `createCollection`. The collection syncs data page-by-page:
 * - On mount, the first page is fetched and inserted.
 * - `loadNextPage()` / `loadPreviousPage()` fetch subsequent pages and
 *   append / prepend items to the collection.
 * - Items are deduplicated by `getKey`, so duplicate fetches are safe.
 * - If a `fetchPage` returns a page where every item is already loaded,
 *   the runtime infers `hasNextPage` / `hasPreviousPage = false` so the
 *   consumer does not issue redundant requests on the same cursor.
 * - In-flight fetches are tracked with a generation counter so a later
 *   `refetchFirstPage` cannot corrupt state with stale data.
 *
 * @typeParam TItem - the item type stored in the collection.
 */
export function paginatedCollectionOptions<TItem extends object>(
  config: PaginatedCollectionConfig<TItem>,
): CollectionConfig<TItem> & { utils: PaginationUtils<TItem> } {
  if (!Number.isInteger(config.pageSize) || config.pageSize <= 0) {
    throw new Error(
      `paginatedCollectionOptions: pageSize must be a positive integer, got ${config.pageSize} (${typeof config.pageSize})`,
    );
  }
  if (config.pageSize > MAX_PAGE_SIZE) {
    throw new Error(
      `paginatedCollectionOptions: pageSize must not exceed ${MAX_PAGE_SIZE}, got ${config.pageSize}`,
    );
  }

  const direction = config.direction ?? "forward";
  const supportsBackward = direction === "backward" || direction === "both";

  // Mutable state tracked across the lifetime of the collection
  let nextCursor: string | number | undefined;
  let previousCursor: string | number | undefined;
  let hasNextPage = true;
  let hasPreviousPage = supportsBackward;
  let isLoadingNext = false;
  let isLoadingPrevious = false;
  let error: unknown;
  let totalCount: number | undefined;
  let collectionRef: SyncCollection<TItem, string | number> | undefined;
  let syncPrimitives: SyncPrimitives<TItem, string | number> | undefined;
  let isDisposed = false;
  let refetchInProgress = false;

  const subscribers = new Set<() => void>();
  const loadedKeys = new Set<string | number>();
  let loadGeneration = 0;
  let cachedState: PaginationState | undefined;

  const notify = (): void => {
    if (isDisposed) return;
    cachedState = undefined;
    if (subscribers.size === 0) return;
    const snapshot = Array.from(subscribers);
    for (const callback of snapshot) {
      try {
        callback();
      } catch {
        // Swallow subscriber errors; they should not break other subscribers.
      }
    }
  };

  const isFiniteCursor = (value: unknown): value is string | number => {
    if (typeof value === "string") return value.length > 0;
    if (typeof value === "number") return Number.isFinite(value);
    return false;
  };

  const extractCursor = (item: TItem): string | number | undefined => {
    const value = item[config.cursor];
    return isFiniteCursor(value) ? value : undefined;
  };

  const applyInserts = (newItems: ReadonlyArray<TItem>): void => {
    if (!syncPrimitives) return;
    if (newItems.length === 0) return;
    syncPrimitives.begin();
    for (const item of newItems) {
      syncPrimitives.write({ type: "insert", value: item });
    }
    syncPrimitives.commit();
  };

  const applyDeletes = (keys: Iterable<string | number>): void => {
    if (!syncPrimitives) return;
    const keysArr = Array.from(keys);
    if (keysArr.length === 0) return;
    syncPrimitives.begin();
    for (const key of keysArr) {
      syncPrimitives.write({ type: "delete", key });
    }
    syncPrimitives.commit();
  };

  const consumePage = (
    items: ReadonlyArray<TItem>,
    params: FetchPageParams,
    result: FetchPageResult<TItem>,
  ): PaginationLoadResult => {
    // Deduplicate by key - skip items already loaded
    const newItems: Array<TItem> = [];
    for (const item of items) {
      const key = config.getKey(item);
      if (loadedKeys.has(key)) continue;
      loadedKeys.add(key);
      newItems.push(item);
    }

    if (newItems.length === 0) {
      // No new items. The cursor is exhausted at this point.
      if (params.after !== undefined) {
        hasNextPage = false;
      } else if (params.before !== undefined) {
        hasPreviousPage = false;
      } else {
        // Initial fetch returned nothing — no more pages in either direction.
        hasNextPage = false;
        if (supportsBackward) hasPreviousPage = false;
      }
      return EXHAUSTED;
    }

    applyInserts(newItems);

    // Update cursors based on fetched items.
    const lastItem = newItems[newItems.length - 1];
    const firstItem = newItems[0];
    const newNext = extractCursor(lastItem);
    const newPrev = extractCursor(firstItem);
    if (params.after !== undefined && newNext !== undefined) {
      nextCursor = newNext;
    } else if (params.before !== undefined && newPrev !== undefined) {
      previousCursor = newPrev;
    } else if (params.after === undefined && params.before === undefined) {
      // Initial / refetch
      if (newNext !== undefined) nextCursor = newNext;
      if (newPrev !== undefined) previousCursor = newPrev;
    }

    if (result.hasNextPage !== undefined) {
      hasNextPage = result.hasNextPage;
    } else if (params.after !== undefined) {
      hasNextPage = newItems.length >= config.pageSize;
    }
    // Never infer hasNextPage from an initial fetch (no `after` param);
    // the server must supply the signal.

    if (result.hasPreviousPage !== undefined) {
      hasPreviousPage = result.hasPreviousPage;
    }
    // Never infer hasPreviousPage from a forward page.

    if (result.totalCount !== undefined) {
      totalCount = result.totalCount;
    }

    return OK;
  };

  const fetchAndApplyPage = async (
    params: FetchPageParams,
    generation: number,
  ): Promise<PaginationLoadResult> => {
    const ac = new AbortController();
    const result = await config.fetchPage({ ...params, signal: ac.signal });
    if (isDisposed) return SUPERSEDED;
    if (generation !== loadGeneration) {
      // A newer refetch/load superseded this one; drop the result.
      return SUPERSEDED;
    }
    return consumePage(result.items, params, result);
  };

  const sync = async (params: {
    readonly collection: SyncCollection<TItem, string | number>;
    readonly begin: () => void;
    readonly write: (message: SyncWriteMessage<TItem, string | number>) => void;
    readonly commit: () => void;
    readonly markReady: () => void;
  }) => {
    const { begin, write, commit, markReady, collection } = params;
    collectionRef = collection;
    syncPrimitives = { begin, write, commit, markReady };

    try {
      const result = await config.fetchPage({
        limit: config.pageSize,
        isInitial: true,
      });

      if (isDisposed) return;

      const r = consumePage(result.items, { limit: config.pageSize, isInitial: true }, result);

      // For the initial fetch, infer hasNextPage from page fullness ONLY
      // if the page actually contained new items. An empty initial fetch
      // has no more pages.
      if (result.hasNextPage !== undefined) {
        hasNextPage = result.hasNextPage;
      } else if (r === EXHAUSTED) {
        hasNextPage = false;
      } else {
        hasNextPage = loadedKeys.size >= config.pageSize;
      }
      if (supportsBackward) {
        if (result.hasPreviousPage !== undefined) {
          hasPreviousPage = result.hasPreviousPage;
        } else {
          // The first page can never have a previous page unless the
          // server explicitly says so. Do not infer it.
          hasPreviousPage = false;
        }
      }

      markReady();
      notify();
    } catch (err) {
      error = err;
      markReady();
      notify();
    }
  };

  const loadNextPage = async (): Promise<PaginationLoadResult> => {
    if (isDisposed) return SUPERSEDED;
    if (refetchInProgress) return SUPERSEDED;
    if (!hasNextPage) return NO_MORE;
    if (isLoadingNext) return IN_FLIGHT;
    if (nextCursor === undefined) {
      // Cursor not yet known — treat as exhausted.
      hasNextPage = false;
      notify();
      return NO_MORE;
    }

    isLoadingNext = true;
    error = undefined;
    notify();

    const myGeneration = ++loadGeneration;
    try {
      return await fetchAndApplyPage({ after: nextCursor, limit: config.pageSize }, myGeneration);
    } catch (err) {
      error = err;
      throw err;
    } finally {
      isLoadingNext = false;
      notify();
    }
  };

  const loadPreviousPage = async (): Promise<PaginationLoadResult> => {
    if (isDisposed) return SUPERSEDED;
    if (!supportsBackward) return UNSUPPORTED;
    if (refetchInProgress) return SUPERSEDED;
    if (!hasPreviousPage) return NO_MORE;
    if (isLoadingPrevious) return IN_FLIGHT;
    if (previousCursor === undefined) {
      hasPreviousPage = false;
      notify();
      return NO_MORE;
    }

    isLoadingPrevious = true;
    error = undefined;
    notify();

    const myGeneration = ++loadGeneration;
    try {
      return await fetchAndApplyPage(
        { before: previousCursor, limit: config.pageSize },
        myGeneration,
      );
    } catch (err) {
      error = err;
      throw err;
    } finally {
      isLoadingPrevious = false;
      notify();
    }
  };

  const refetchFirstPage = async (): Promise<PaginationLoadResult> => {
    if (isDisposed) return SUPERSEDED;
    if (refetchInProgress) return IN_FLIGHT;
    if (!syncPrimitives) return SUPERSEDED;

    refetchInProgress = true;
    const myGeneration = ++loadGeneration;

    // Delete all existing items via sync primitives
    applyDeletes(loadedKeys);
    loadedKeys.clear();

    // Reset cursors
    nextCursor = undefined;
    previousCursor = undefined;
    hasNextPage = true;
    hasPreviousPage = supportsBackward;
    totalCount = undefined;
    error = undefined;

    isLoadingNext = true;
    notify();

    try {
      const result = await config.fetchPage({
        limit: config.pageSize,
        isInitial: true,
      });

      if (isDisposed || myGeneration !== loadGeneration) return SUPERSEDED;

      const r = consumePage(result.items, { limit: config.pageSize, isInitial: true }, result);

      if (result.hasNextPage !== undefined) {
        hasNextPage = result.hasNextPage;
      } else if (r === EXHAUSTED) {
        hasNextPage = false;
      } else {
        hasNextPage = loadedKeys.size >= config.pageSize;
      }
      if (supportsBackward) {
        if (result.hasPreviousPage !== undefined) {
          hasPreviousPage = result.hasPreviousPage;
        } else {
          hasPreviousPage = false;
        }
      }

      return OK;
    } catch (err) {
      error = err;
      throw err;
    } finally {
      isLoadingNext = false;
      refetchInProgress = false;
      notify();
    }
  };

  const subscribe = (callback: () => void): (() => void) => {
    if (isDisposed) return () => {};
    subscribers.add(callback);
    return () => {
      subscribers.delete(callback);
    };
  };

  const getState = (): PaginationState => {
    if (cachedState) return cachedState;
    cachedState = {
      hasNextPage,
      hasPreviousPage,
      isLoadingNext,
      isLoadingPrevious,
      error,
      totalCount,
      loadedCount: loadedKeys.size,
    };
    return cachedState;
  };

  const getCollection = (): PaginatedCollectionRef<TItem> | undefined => {
    if (!collectionRef) return undefined;
    return {
      toArray: collectionRef.toArray,
      size: collectionRef.size,
      has: collectionRef.has,
      get: collectionRef.get,
      subscribeChanges: collectionRef.subscribeChanges,
    };
  };

  const dispose = (): void => {
    if (isDisposed) return;
    isDisposed = true;
    subscribers.clear();
    cachedState = undefined;
    collectionRef = undefined;
    syncPrimitives = undefined;
    loadedKeys.clear();
    refetchInProgress = false;
  };

  return {
    id: config.id,
    getKey: config.getKey,
    schema: config.schema as never,
    startSync: true,
    sync: {
      sync: sync as never,
    },
    utils: {
      loadNextPage,
      loadPreviousPage: supportsBackward ? loadPreviousPage : undefined,
      refetchFirstPage,
      subscribe,
      getState,
      getCollection,
      dispose,
    },
  };
}

/**
 * Options for {@link useListView}.
 *
 * @typeParam TItem - the item type in the collection.
 * @typeParam View - the view type to project items through.
 */
export interface UseListViewOptions<TItem extends object, View extends DbView> {
  /** The paginated collection instance. */
  readonly collection: Collection<TItem, string | number> & {
    readonly utils: PaginationUtils<TItem>;
  };
  /**
   * The view to project items through. **Must be a stable reference**:
   * passing a fresh object literal on every render will invalidate the
   * memo on every render. The generated `db.view(...)` helpers always
   * return the same reference, so prefer those.
   */
  readonly view: View;
}

/**
 * State returned by {@link useListView}.
 */
export interface ListViewState {
  readonly hasNextPage: boolean;
  readonly hasPreviousPage: boolean;
  readonly isLoadingNext: boolean;
  readonly isLoadingPrevious: boolean;
  readonly error?: unknown;
  readonly totalCount?: number;
  readonly loadedCount: number;
}

/**
 * React hook for paginated list views with cursor-based pagination.
 *
 * Returns a tuple of `[items, loadNext, loadPrevious, state]`.
 */
export function useListView<TItem extends object, View extends DbView>(
  options: UseListViewOptions<TItem, View>,
): [
  items: ReadonlyArray<InferView<View>>,
  loadNext: (() => Promise<PaginationLoadResult>) | undefined,
  loadPrevious: (() => Promise<PaginationLoadResult>) | undefined,
  state: ListViewState,
] {
  const { collection, view } = options;

  const paginationState = useSyncExternalStore(
    collection.utils.subscribe,
    collection.utils.getState,
    collection.utils.getState,
  );

  // Track the collection's identity to re-bind subscriptions when it changes.
  const versionRef = useMemo(() => ({ current: 0 }), [collection]);

  useSyncExternalStore(
    (callback) => {
      const ref = collection.utils.getCollection();
      if (!ref) return () => {};
      const subscription = ref.subscribeChanges(() => {
        versionRef.current += 1;
        callback();
      });
      return () => subscription.unsubscribe();
    },
    () => versionRef.current,
    () => versionRef.current,
  );

  const ref = collection.utils.getCollection();
  const rawItems = useMemo<ReadonlyArray<TItem>>(
    () => (ref ? ref.toArray() : []),
    // ref / versionRef.current changes when the collection changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ref, versionRef.current],
  );

  const items = useMemo<ReadonlyArray<InferView<View>>>(() => {
    if (rawItems.length === 0) return [];
    return rawItems.map((item) => pickView(view, item as never));
  }, [rawItems, view]);

  const loadNext = useMemo<(() => Promise<PaginationLoadResult>) | undefined>(() => {
    if (!paginationState.hasNextPage) return undefined;
    if (paginationState.isLoadingNext) return undefined;
    return collection.utils.loadNextPage;
  }, [paginationState.hasNextPage, paginationState.isLoadingNext, collection.utils.loadNextPage]);

  const loadPrevious = useMemo<(() => Promise<PaginationLoadResult>) | undefined>(() => {
    if (!collection.utils.loadPreviousPage) return undefined;
    if (!paginationState.hasPreviousPage) return undefined;
    if (paginationState.isLoadingPrevious) return undefined;
    return collection.utils.loadPreviousPage;
  }, [
    paginationState.hasPreviousPage,
    paginationState.isLoadingPrevious,
    collection.utils.loadPreviousPage,
  ]);

  return [items, loadNext, loadPrevious, paginationState];
}

/**
 * Imperative refetch function. Calls `collection.utils.refetchFirstPage()`.
 * Useful for refresh buttons.
 */
export function useRefetchPaginated<TItem extends object>(
  collection: Collection<TItem, string | number> & { readonly utils: PaginationUtils<TItem> },
): () => Promise<PaginationLoadResult> {
  return useCallback(() => collection.utils.refetchFirstPage(), [collection]);
}
