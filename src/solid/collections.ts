import { isServer } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  reconcile,
  untrack,
  type Accessor,
} from "solid-js";
import type { LiveCollectionLike } from "../live-client.ts";
import type {
  PaginatedCollectionLike,
  PaginationLoadResult,
  PaginationState,
} from "../pagination.ts";
import { pickView, type DbView, type InferView, type InferViewEntity } from "../view.ts";
import type { MaybeAccessor } from "./queries.ts";

function resolveAccessor<T>(value: MaybeAccessor<T>): T {
  return typeof value === "function" ? (value as Accessor<T>)() : value;
}

/**
 * Options for {@link createListView}.
 *
 * @typeParam TItem - the item type in the paginated collection.
 * @typeParam View - the view type to project items through.
 */
export interface CreateListViewOptions<TItem extends object, View extends DbView> {
  /** The paginated collection instance (or a reactive accessor returning it). */
  readonly collection: MaybeAccessor<PaginatedCollectionLike<TItem>>;
  /** The view (or accessor) to project items through. */
  readonly view: MaybeAccessor<View>;
}

/**
 * Pagination state exposed by {@link createListView}.
 */
export type SolidListViewState = PaginationState;

/**
 * Reactive SolidJS 2.0 handle returned by {@link createListView}.
 *
 * `items` is backed by a reconciled Solid 2.0 store so surviving rows keep
 * stable fine-grained identity under `<For>`.
 *
 * @typeParam View - the view type projecting each row.
 */
export interface SolidListViewResult<View extends DbView> {
  readonly items: Accessor<ReadonlyArray<InferView<View>>>;
  readonly state: Accessor<SolidListViewState>;
  readonly loadNext: Accessor<(() => Promise<PaginationLoadResult>) | undefined>;
  readonly loadPrevious: Accessor<(() => Promise<PaginationLoadResult>) | undefined>;
  readonly refetch: () => Promise<PaginationLoadResult>;
}

/**
 * SolidJS 2.0 primitive for cursor-paginated list views backed by
 * `paginatedCollectionOptions`.
 *
 * Projects rows through `view`, reconciles updates into a Solid 2.0 store via
 * `reconcile` so keyed rows preserve identity under `<For>`, and tracks both
 * pagination state and collection changes cleanly inside split-phase effects.
 *
 * @typeParam TItem - the item type in the collection.
 * @typeParam View - the view type to project items through.
 */
export function createListView<TItem extends object, View extends DbView>(
  options: CreateListViewOptions<TItem, View>,
): SolidListViewResult<View> {
  const resolvedCollection = createMemo(() => resolveAccessor(options.collection));
  const resolvedView = createMemo(() => resolveAccessor(options.view));

  const [stateVersion, setStateVersion] = createSignal(0);
  const [collectionVersion, setCollectionVersion] = createSignal(0);

  createEffect(
    () => resolvedCollection(),
    (collection) => {
      if (isServer) return;
      const unsubscribeState = collection.utils.subscribe(() => {
        setStateVersion((v) => v + 1);
      });
      const changesSubscription = collection.subscribeChanges(() => {
        setCollectionVersion((v) => v + 1);
      });
      return () => {
        unsubscribeState();
        changesSubscription.unsubscribe();
      };
    },
  );

  const state = createMemo<SolidListViewState>(() => {
    stateVersion();
    return resolvedCollection().utils.getState();
  });

  const projectedItems = createMemo<Array<InferView<View>>>(() => {
    collectionVersion();
    const collection = resolvedCollection();
    const view = resolvedView();
    const rawItems = collection.toArray;
    if (rawItems.length === 0) return [];
    return rawItems.map((item) => pickView(view, item as InferViewEntity<View>));
  });

  const [itemsStore, setItemsStore] = createStore<{
    items: Array<InferView<View>>;
  }>({ items: [] });
  const [hasReconciled, setHasReconciled] = createSignal(false);

  createEffect(
    () => projectedItems(),
    (nextItems) => {
      if (isServer) return;
      setItemsStore(reconcile({ items: nextItems }));
      setHasReconciled(true);
    },
  );

  const items: Accessor<ReadonlyArray<InferView<View>>> = () =>
    hasReconciled() ? itemsStore.items : projectedItems();

  const loadNext = createMemo<(() => Promise<PaginationLoadResult>) | undefined>(() => {
    const currentState = state();
    const collection = resolvedCollection();
    if (!currentState.hasNextPage) return undefined;
    if (currentState.isLoadingNext) return undefined;
    return collection.utils.loadNextPage;
  });

  const loadPrevious = createMemo<(() => Promise<PaginationLoadResult>) | undefined>(() => {
    const currentState = state();
    const collection = resolvedCollection();
    if (!collection.utils.loadPreviousPage) return undefined;
    if (!currentState.hasPreviousPage) return undefined;
    if (currentState.isLoadingPrevious) return undefined;
    return collection.utils.loadPreviousPage;
  });

  const refetch = (): Promise<PaginationLoadResult> =>
    untrack(() => resolvedCollection()).utils.refetchFirstPage();

  return {
    items,
    state,
    loadNext,
    loadPrevious,
    refetch,
  };
}

/**
 * Create a stable imperative refetch trigger for a paginated collection.
 * Calls `collection.utils.refetchFirstPage()`.
 *
 * @typeParam TItem - the item type in the collection.
 */
export function createRefetchPaginated<TItem extends object>(
  collection: MaybeAccessor<PaginatedCollectionLike<TItem>>,
): () => Promise<PaginationLoadResult> {
  return () => untrack(() => resolveAccessor(collection)).utils.refetchFirstPage();
}

/**
 * Options for {@link createLiveCollection}.
 *
 * @typeParam TItem - the item type stored in the collection.
 * @typeParam View - optional view type to project items through.
 */
export interface CreateLiveCollectionOptions<
  TItem extends object,
  View extends DbView | undefined = undefined,
> {
  /** The live collection to read from (or a reactive accessor returning it). */
  readonly collection: MaybeAccessor<LiveCollectionLike<TItem>>;
  /** Optional view (or accessor) to project items through. */
  readonly view?: MaybeAccessor<View>;
}

/**
 * Reactively read all items from a live collection, optionally projected
 * through a view. Updates automatically when the live bus pushes events into
 * the collection.
 *
 * @typeParam TItem - the item type in the collection.
 * @typeParam View - the view type to project items through.
 */
export function createLiveCollection<TItem extends object, View extends DbView>(options: {
  readonly collection: MaybeAccessor<LiveCollectionLike<TItem>>;
  readonly view: MaybeAccessor<View>;
}): Accessor<ReadonlyArray<InferView<View>>>;
export function createLiveCollection<TItem extends object>(options: {
  readonly collection: MaybeAccessor<LiveCollectionLike<TItem>>;
  readonly view?: undefined;
}): Accessor<ReadonlyArray<TItem>>;
export function createLiveCollection<
  TItem extends object,
  View extends DbView | undefined = undefined,
>(
  options: CreateLiveCollectionOptions<TItem, View>,
): Accessor<ReadonlyArray<View extends DbView ? InferView<View> : TItem>>;
export function createLiveCollection<
  TItem extends object,
  View extends DbView | undefined = undefined,
>(options: CreateLiveCollectionOptions<TItem, View>): Accessor<ReadonlyArray<unknown>> {
  const resolvedCollection = createMemo(() => resolveAccessor(options.collection));
  const resolvedView = createMemo(() =>
    options.view === undefined ? undefined : resolveAccessor(options.view),
  );
  const [version, setVersion] = createSignal(0);

  createEffect(
    () => resolvedCollection(),
    (collection) => {
      if (isServer) return;
      const subscription = collection.subscribeChanges(() => {
        setVersion((v) => v + 1);
      });
      return () => {
        subscription.unsubscribe();
      };
    },
  );

  return createMemo<ReadonlyArray<unknown>>(() => {
    version();
    const collection = resolvedCollection();
    const view = resolvedView();
    const rawItems = collection.toArray;
    if (!view) return rawItems;
    const activeView: DbView = view;
    return rawItems.map((item) => pickView(activeView, item));
  });
}
