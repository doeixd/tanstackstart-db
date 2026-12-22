import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { LiveCollectionLike } from "../live-client.ts";
import type {
  PaginatedCollectionLike,
  PaginationLoadResult,
  PaginationState,
} from "../pagination.ts";
import { pickView, type DbView, type InferView, type InferViewEntity } from "../view.ts";

/**
 * Options for {@link useListView}.
 *
 * @typeParam TItem - the item type in the collection.
 * @typeParam View - the view type to project items through.
 */
export interface UseListViewOptions<TItem extends object, View extends DbView> {
  /** The paginated collection instance. */
  readonly collection: PaginatedCollectionLike<TItem>;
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
export type ListViewState = PaginationState;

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

  const subscribeChanges = useCallback(
    (callback: () => void) => {
      const subscription = collection.subscribeChanges(() => {
        versionRef.current += 1;
        callback();
      });
      return () => subscription.unsubscribe();
    },
    [collection, versionRef],
  );
  const getVersion = useCallback(() => versionRef.current, [versionRef]);

  const version = useSyncExternalStore(subscribeChanges, getVersion, getVersion);

  const rawItems = useMemo<ReadonlyArray<TItem>>(() => {
    void version;
    return collection.toArray;
  }, [collection, version]);

  const items = useMemo<ReadonlyArray<InferView<View>>>(() => {
    if (rawItems.length === 0) return [];
    return rawItems.map((item) => pickView(view, item as InferViewEntity<View>));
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
  collection: PaginatedCollectionLike<TItem>,
): () => Promise<PaginationLoadResult> {
  return useCallback(() => collection.utils.refetchFirstPage(), [collection]);
}

/**
 * Options for {@link useLiveCollection}.
 *
 * @typeParam TItem - the item type stored in the collection.
 * @typeParam View - optional view type to project items through.
 */
export interface UseLiveCollectionOptions<
  TItem extends object,
  View extends DbView | undefined = undefined,
> {
  /** The live collection to read from. */
  readonly collection: LiveCollectionLike<TItem>;
  /** Optional view to project items through. */
  readonly view?: View;
}

/**
 * Reactively read all items from a live collection, optionally
 * projected through a view. Re-renders when the collection changes
 * (which happens automatically when the live bus pushes events).
 *
 * @typeParam TItem - the item type in the collection.
 * @typeParam View - the view type to project items through.
 *
 * @example
 * ```ts
 * const items = useLiveCollection({ collection: posts, view: PostView });
 * ```
 */
export function useLiveCollection<TItem extends object, View extends DbView>(options: {
  readonly collection: LiveCollectionLike<TItem>;
  readonly view: View;
}): ReadonlyArray<InferView<View>>;
export function useLiveCollection<TItem extends object>(options: {
  readonly collection: LiveCollectionLike<TItem>;
  readonly view?: undefined;
}): ReadonlyArray<TItem>;
export function useLiveCollection<
  TItem extends object,
  View extends DbView | undefined = undefined,
>(
  options: UseLiveCollectionOptions<TItem, View>,
): ReadonlyArray<View extends DbView ? InferView<View> : TItem>;
export function useLiveCollection<
  TItem extends object,
  View extends DbView | undefined = undefined,
>(options: UseLiveCollectionOptions<TItem, View>): ReadonlyArray<unknown> {
  const { collection, view } = options;

  const versionRef = useMemo(() => ({ current: 0 }), [collection]);

  const subscribeChanges = useCallback(
    (callback: () => void) => {
      const sub = collection.subscribeChanges(() => {
        versionRef.current += 1;
        callback();
      });
      return () => sub.unsubscribe();
    },
    [collection, versionRef],
  );
  const getVersion = useCallback(() => versionRef.current, [versionRef]);

  const version = useSyncExternalStore(subscribeChanges, getVersion, getVersion);

  const rawItems = useMemo<ReadonlyArray<TItem>>(() => {
    void version;
    return collection.toArray;
  }, [collection, version]);

  return useMemo(() => {
    if (!view) return rawItems;
    const activeView: DbView = view;
    return rawItems.map((item) => pickView(activeView, item));
  }, [rawItems, view]);
}
