import { registerFrameworkAdapter } from "../internal/framework-hooks.ts";
import { createDbComponent } from "./components.ts";
import { createDbFileRouteFactory } from "./route.ts";

registerFrameworkAdapter({
  createComponent: createDbComponent as never,
  createFileRouteFactory: createDbFileRouteFactory as never,
});

export {
  composeDbRouteFragments,
  createDbRouteFragment,
  hydrateDbRoutePayload,
  type DbDeferredValue,
  type DbRouteDefaults,
  type DbRouteFragment,
  type DbRouteHydrateStrategy,
  type DbRouteLoaderPayload,
  type DbRouteQueryContext,
  type DbStatus,
} from "../route-core.ts";

export {
  DbContext,
  DbProvider,
  DbStatusContext,
  useDb,
  useDbCollections,
  useDbPending,
  useDbStatus,
  useDbSubmissions,
} from "./context.ts";

export {
  useDbLiveInfiniteQuery,
  useDbLiveInfiniteSuspenseQuery,
  useDbLiveQuery,
  useDbLiveQueryState,
  useDbLiveSuspenseQuery,
  type DbLiveInfiniteQueryResult,
  type DbLiveQueryState,
} from "./queries.ts";

export {
  useListView,
  useLiveCollection,
  useRefetchPaginated,
  type ListViewState,
  type UseListViewOptions,
  type UseLiveCollectionOptions,
} from "./collections.ts";

export { useDbAction, type DbActionRunner } from "./actions.ts";

export { createDbActionGroup, createDbComponent, type DbComponentBuilder } from "./components.ts";

export {
  createDbFileRouteFactory,
  type DbFileRouteFactory,
  type DbRouteBuilder,
  type DbRoutePlugin,
  type InferDbRouteActions,
  type InferDbRouteComponentProps,
  type InferDbRouteData,
} from "./route.ts";
