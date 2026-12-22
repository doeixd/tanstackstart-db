import {
  createAction,
  createActionTracker,
  type ActionDefinition,
  type ActionHookErrorHandler,
  type DbAction,
} from "./action.ts";
import {
  createQueryBundle,
  type DbQueryBundle,
  type DbQueryBundleContext,
  type DbQueryBundleStage,
  type QuerySpecMap,
} from "./bundle.ts";
import {
  queryCollection,
  type QueryCollectionDefinition,
  type QueryCollectionOptions,
} from "./collection-definition.ts";
import { TanStackCollection, type DbCollection, type DbCollections } from "./collection.ts";
import {
  buildGeneratedActions,
  mergeActionNamespaces,
  type GeneratedActions,
  type GeneratedEntityActions,
} from "./crud-actions.ts";
import { getRegisteredComponentFactory } from "./internal/framework-hooks.ts";
import { dbTrackerSymbol } from "./internal/symbols.ts";
import { localStorageCollection as defineLocalStorageCollection } from "./local-storage-collection.ts";
import {
  buildGeneratedQueries,
  type GeneratedEntityQueries,
  type GeneratedQueries,
} from "./query-compiler.ts";
import type { DbComponentBuilder } from "./react.ts";
import type {
  DbSchema,
  EntityDefinition,
  EntityName,
  EntityOutput,
  StandardSchemaV1,
} from "./schema.ts";
import { syncCollection as defineSyncCollection } from "./sync-collection.ts";
import {
  createPendingApi,
  createSubmissionsApi,
  type PendingApi,
  type SubmissionsApi,
} from "./tracker-api.ts";
import {
  defineView,
  defineViewFragment,
  type DbView,
  type SelectionResult,
  type ViewSelection,
} from "./view.ts";

export { queryCollection, type QueryCollectionDefinition, type QueryCollectionOptions };
export type {
  DbQueryBundle,
  DbQueryBundleContext,
  DbQueryBundleStage,
  GeneratedEntityActions,
  GeneratedEntityQueries,
  PendingApi,
  SubmissionsApi,
};

type EntityRecord<Entity extends EntityDefinition> =
  EntityOutput<Entity> extends Record<string, unknown>
    ? EntityOutput<Entity>
    : Record<string, unknown>;

/** Internal: map every entity in `Schema` to its {@link DbCollection}. */
type SchemaCollections<Schema extends DbSchema> = {
  readonly [Name in EntityName<Schema>]: DbCollection<EntityRecord<Schema["entities"][Name]>>;
};

/** Internal: map every entity in `Schema` to its
 * {@link QueryCollectionDefinition}. The untyped `Record<string, unknown>`
 * branch exists so callers can pass a more permissive definition
 * (e.g. an Electric collection that doesn't yet narrow to the entity
 * shape). */
type SchemaCollectionDefinitions<Schema extends DbSchema> = {
  readonly [Name in EntityName<Schema>]:
    | QueryCollectionDefinition<EntityRecord<Schema["entities"][Name]>>
    | QueryCollectionDefinition<Record<string, unknown>>;
};

/**
 * The DB object returned by {@link createStartDb} and
 * {@link createStartDbFromSchema}. Carries the schema, the typed
 * collections, the generated `q.<entity>.*` query helpers, the
 * generated `a.<entity>.create/patch/update/delete` actions, and the
 * {@link PendingApi} / {@link SubmissionsApi} surfaces.
 *
 * - `view(entityName, selection)` — build a {@link DbView} from a
 *   {@link ViewSelection}.
 * - `viewFragment` — re-export of {@link defineViewFragment} for
 *   inline use.
 * - `extendActions(factory)` — return a new DB with extra action
 *   namespaces merged into `a`. Useful for adding application-level
 *   actions on top of the generated CRUD.
 *
 * @typeParam Schema - the DB's schema, inferred from `createStartDb`.
 * @typeParam Actions - the DB's action map; defaults to the generated
 *   CRUD for every entity in `Schema`.
 */
export interface StartDb<
  Schema extends DbSchema = DbSchema,
  Actions extends Record<string, unknown> = GeneratedActions<Schema>,
> {
  readonly schema: Schema;
  readonly collections: SchemaCollections<Schema>;
  readonly q: GeneratedQueries<Schema>;
  readonly a: Actions;
  readonly pending: PendingApi;
  readonly submissions: SubmissionsApi;
  /** Subscribe to changes in pending actions, submission history, or live-query
   * loading state. Used by reactive UI adapters (React & Solid 2.0). */
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Build a {@link DbView} by selecting fields and relationships from
   * `entityName`. The selection is type-checked against the entity's
   * declared `relationships` so unknown names are rejected.
   *
   * @example
   * ```ts
   * const userCard = db.view("user", {
   *   id: true,
   *   name: true,
   *   posts: { id: true, title: true },
   * });
   * ```
   */
  view<
    Name extends EntityName<Schema>,
    const Selection extends ViewSelection<
      EntityRecord<Schema["entities"][Name]>,
      Schema["entities"][Name]["relationships"]
    >,
  >(
    entityName: Name,
    selection: Selection,
  ): DbView<
    EntityRecord<Schema["entities"][Name]>,
    SelectionResult<
      EntityRecord<Schema["entities"][Name]>,
      Selection,
      Schema["entities"][Name]["relationships"]
    >,
    Name
  >;
  viewFragment: typeof defineViewFragment;
  entity<Name extends EntityName<Schema>>(
    entityName: Name,
  ): {
    view<
      const Selection extends ViewSelection<
        EntityRecord<Schema["entities"][Name]>,
        Schema["entities"][Name]["relationships"]
      >,
    >(
      selection: Selection,
    ): DbView<
      EntityRecord<Schema["entities"][Name]>,
      SelectionResult<
        EntityRecord<Schema["entities"][Name]>,
        Selection,
        Schema["entities"][Name]["relationships"]
      >,
      Name
    >;
    pick<const Fields extends ReadonlyArray<keyof EntityRecord<Schema["entities"][Name]> & string>>(
      ...fields: Fields
    ): DbView<
      EntityRecord<Schema["entities"][Name]>,
      Pick<EntityRecord<Schema["entities"][Name]>, Fields[number]>,
      Name
    >;
  };
  /**
   * Build a render-bound component for a {@link DbView}. Mirrors the
   * `createDbComponent` view-bound overload but reads the DB from the
   * call site rather than as an argument, so the render callback only
   * needs to receive the projected row.
   *
   * @example
   * ```ts
   * const PostCard = db.component(PostCardView)(({ post }) => (
   *   <article>
   *     <h2>{post.title}</h2>
   *     <p>{post.likes} likes</p>
   *   </article>
   * ));
   * ```
   */
  component<View extends DbView>(view: View): DbComponentBuilder<View>;
  /**
   * Build a reusable bundle of named query specs. The returned bundle can be
   * executed directly or passed to a route builder:
   *
   * @example
   * ```ts
   * const postPage = db.request(({ q }) => ({
   *   post: q.post.byId("post_1").required(),
   *   comments: q.comment.byPost("post_1"),
   * }));
   *
   * const data = await postPage.execute();
   * createDbFileRoute("/posts/$postId").views(postPage);
   * ```
   */
  request<Queries extends QuerySpecMap>(
    factory: (context: DbQueryBundleContext<GeneratedQueries<Schema>>) => Queries,
  ): DbQueryBundle<Queries, GeneratedQueries<Schema>>;
  action<Input, Result>(
    name: string,
    definition: ActionDefinition<Input, Result>,
  ): DbAction<Input, Result>;
  /**
   * Build a new {@link StartDb} with extra action namespaces merged
   * into `a`. The factory receives the current `a`, an `action(definition)`
   * helper to build new actions, the typed collections `c`, and the
   * generated queries `q`. Return an object whose keys are nested
   * namespaces (e.g. `{ workflow: { approve, reject } }`); the result
   * is deep-merged into the existing `a` tree.
   *
   * @example
   * ```ts
   * const db2 = db.extendActions(({ action, c, q }) => ({
   *   workflow: {
   *     approve: action({
   *       run: async ({ input }) => {
   *         await c.post.update(input.id, (p) => ({ ...p, approved: true }));
   *         return q.post.byId(input.id);
   *       },
   *     }),
   *   },
   * }));
   * db2.a.workflow.approve({ id: "p1" });
   * ```
   */
  extendActions<Extended extends Record<string, unknown>>(
    factory: (context: {
      readonly a: Actions;
      readonly action: <Input, Result>(
        definition: ActionDefinition<Input, Result>,
      ) => DbAction<Input, Result>;
      readonly c: SchemaCollections<Schema>;
      readonly q: GeneratedQueries<Schema>;
    }) => Extended,
  ): StartDb<Schema, Actions & Extended>;
}

/**
 * Build a {@link StartDb} from a {@link DbSchema}. The `collections`
 * factory receives a `queryCollection` / `localStorageCollection` /
 * `syncCollection` helper triplet; return a map of
 * {@link QueryCollectionDefinition}s for the entities you want to
 * customize. Entities without a custom definition are backed by a
 * {@link TanStackCollection} created from the entity's schema.
 *
 * @typeParam Schema - the schema, inferred from the argument.
 *
 * @example
 * ```ts
 * const db = createStartDbFromSchema(schema, {
 *   collections: ({ queryCollection }) => ({
 *     post: queryCollection("post", {
 *       queryKey: ["post"],
 *       queryFn: async () => api.posts.list(),
 *       queryClient,
 *     }),
 *   }),
 * });
 *
 * await db.a.post.create({ id: "p1", title: "Hello", likes: 0, secret: "x" });
 * const post = await db.q.post.byId("p1");
 * ```
 */
export function createStartDbFromSchema<Schema extends DbSchema>(
  schema: Schema,
  options: {
    readonly collections?: (helpers: {
      readonly queryCollection: typeof queryCollection;
      readonly localStorageCollection: typeof defineLocalStorageCollection;
      readonly syncCollection: typeof defineSyncCollection;
    }) => Partial<SchemaCollectionDefinitions<Schema>>;
    readonly maxSubmissionsPerAction?: number;
    readonly onHookError?: ActionHookErrorHandler;
  } = {},
): StartDb<Schema> {
  const configuredCollections = (options.collections?.({
    queryCollection,
    localStorageCollection: defineLocalStorageCollection,
    syncCollection: defineSyncCollection,
  }) ?? {}) as unknown as Partial<
    Record<EntityName<Schema>, QueryCollectionDefinition<Record<string, unknown>>>
  >;
  const collections = Object.fromEntries(
    Object.entries(schema.entities).map(([name, definition]) => [
      name,
      configuredCollections[name as EntityName<Schema>]?.options.collection ??
        configuredCollections[name as EntityName<Schema>]?.options.createCollection?.({
          key: definition.key,
          schema: definition.schema as StandardSchemaV1<unknown, Record<string, unknown>>,
        }) ??
        new TanStackCollection(
          definition.key,
          configuredCollections[name as EntityName<Schema>]?.options.initialValues,
          definition.schema as StandardSchemaV1<unknown, Record<string, unknown>>,
        ),
    ]),
  ) as unknown as SchemaCollections<Schema>;
  const tracker = createActionTracker({
    maxSubmissionsPerAction: options.maxSubmissionsPerAction,
    onHookError: options.onHookError,
  });
  const q = buildGeneratedQueries(schema, collections, tracker);
  const a = buildGeneratedActions(schema, collections, tracker, q, configuredCollections);

  const createDbHandle = <Actions extends Record<string, unknown>>(
    currentActions: Actions,
  ): StartDb<Schema, Actions> => {
    const instance: StartDb<Schema, Actions> = {
      schema,
      collections,
      q,
      a: currentActions,
      pending: createPendingApi(tracker, schema),
      submissions: createSubmissionsApi(tracker),
      subscribe: (listener) => tracker.subscribe(listener),
      view: (entityName, selection) => defineView(schema, entityName, selection) as never,
      viewFragment: defineViewFragment,
      entity: (entityName) => ({
        view: (selection) => defineView(schema, entityName, selection) as never,
        pick: (...fields) =>
          defineView(
            schema,
            entityName,
            Object.fromEntries(fields.map((field) => [field, true])) as never,
          ) as never,
      }),
      component: <View extends DbView>(view: View): DbComponentBuilder<View> =>
        getRegisteredComponentFactory()(view) as DbComponentBuilder<View>,
      request: (factory) =>
        createQueryBundle(q, [factory as unknown as DbQueryBundleStage], instance),
      action: (name, definition) =>
        createAction(definition, {
          collections: collections as DbCollections,
          tracker,
          name,
          q,
          onHookError: options.onHookError,
        }),
      extendActions: (factory) => {
        const extended = factory({
          a: instance.a,
          c: collections,
          q,
          action: (definition) =>
            createAction(definition, {
              collections: collections as DbCollections,
              tracker,
              q,
              onHookError: options.onHookError,
            }),
        });
        const merged = mergeActionNamespaces(instance.a, extended) as Actions & typeof extended;
        return createDbHandle(merged);
      },
    };
    Object.defineProperty(instance, dbTrackerSymbol, {
      value: tracker,
      enumerable: false,
      configurable: false,
    });
    return instance;
  };

  return createDbHandle(a);
}

/**
 * Same as {@link createStartDbFromSchema}, but takes the schema as a
 * property of the `options` argument. Useful when destructuring schema
 * and collections from a single config object.
 *
 * @typeParam Schema - the schema, inferred from `options.schema`.
 *
 * @example
 * ```ts
 * const config = { schema, collections: ({ queryCollection }) => ({ ... }) };
 * const db = createStartDb(config);
 * ```
 */
export function createStartDb<Schema extends DbSchema>(
  options: Parameters<typeof createStartDbFromSchema<Schema>>[1] & {
    readonly schema: Schema;
  },
): StartDb<Schema> {
  return createStartDbFromSchema(options.schema, options);
}

/** Loose shape for an action map. Use this when writing helpers that
 * accept a `StartDb<...>["a"]` and want a permissive argument type. */
export type DbActions = Record<string, unknown>;
