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
  createDbAsyncQuery,
  createDbLiveInfiniteQuery,
  createDbLiveQuery,
  createDbLiveQueryState,
  createDbOwnedQueries,
  type DbLiveQueryState,
  type MaybeAccessor,
  type SolidLiveInfiniteQueryResult,
} from "./queries.ts";

export {
  createListView,
  createLiveCollection,
  createRefetchPaginated,
  type CreateListViewOptions,
  type CreateLiveCollectionOptions,
  type SolidListViewResult,
  type SolidListViewState,
} from "./collections.ts";

export { createDbAction, type DbActionStatus, type SolidDbActionRunner } from "./actions.ts";

export {
  createDbActionGroup,
  createDbComponent,
  type DbComponentViewProps,
  type SolidDbComponentBuilder,
  type SolidDbLocalComponentBuilder,
} from "./components.ts";

export {
  createDbFileRouteFactory,
  type DbFileRouteFactory,
  type DbRouteBuilder,
  type DbRoutePlugin,
  type InferDbRouteActions,
  type InferDbRouteComponentProps,
  type InferDbRouteData,
} from "./route.ts";
