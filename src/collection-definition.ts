import type { DbCollection, EntityId } from "./collection.ts";
import type { StandardSchemaV1 } from "./schema.ts";

/**
 * The full set of options an entity's collection adapter can be built
 * with. Either pass a fully built `DbCollection` via `collection`, a
 * factory via `createCollection`, or a plain `initialValues` array. The
 * `mutations` field forwards `insert`/`update`/`delete` payloads to the
 * generated CRUD actions; the per-entity sugar
 * ({@link queryCollection}, `localStorageCollection`, `syncCollection`)
 * wraps these into a one-liner.
 *
 * @typeParam Value - the entity row shape.
 */
export interface QueryCollectionOptions<Value extends Record<string, unknown>> {
  readonly collection?: DbCollection<Value> | DbCollection<Record<string, unknown>>;
  readonly createCollection?: (options: {
    readonly key: string;
    readonly schema: StandardSchemaV1<unknown, Value>;
  }) => DbCollection<Value> | DbCollection<Record<string, unknown>>;
  readonly initialValues?: ReadonlyArray<Value>;
  readonly queryKey?: ReadonlyArray<unknown>;
  readonly queryFn?: () => ReadonlyArray<Value> | Promise<ReadonlyArray<Value>>;
  readonly mutations?: {
    readonly insert?: (value: Value) => unknown;
    readonly update?: (value: Value) => unknown;
    readonly delete?: (id: EntityId) => unknown;
  };
}

/**
 * The definition object produced by {@link queryCollection},
 * `localStorageCollection`, and `syncCollection`. Carries the
 * {@link QueryCollectionOptions} so `createStartDbFromSchema` can wire
 * the collection, validate inputs, and forward mutations to generated
 * CRUD actions.
 *
 * @typeParam Value - the entity row shape.
 */
export interface QueryCollectionDefinition<Value extends Record<string, unknown>> {
  readonly options: QueryCollectionOptions<Value>;
}

/**
 * Bare-bones {@link QueryCollectionDefinition} builder. Prefer the
 * higher-level entrypoints in `@doeixd/tanstackstart-db/query-collection`,
 * `@doeixd/tanstackstart-db/local-storage-collection`, and
 * `@doeixd/tanstackstart-db/sync-collection` for most cases. This form is
 * exposed for callers that want to pre-construct the collection themselves
 * and pass it in via `options.collection` or `options.createCollection`.
 *
 * @typeParam Value - the entity row shape.
 */
export function queryCollection<Value extends Record<string, unknown>>(
  entityName: string,
  options: QueryCollectionOptions<Value>,
): QueryCollectionDefinition<Value> {
  if (
    (options.queryKey !== undefined || options.queryFn !== undefined) &&
    !options.collection &&
    !options.createCollection
  ) {
    throw new Error(
      `queryCollection("${entityName}") from "@doeixd/tanstackstart-db" does not execute queryKey/queryFn. Import \`queryCollection\` from "@doeixd/tanstackstart-db/query-collection" (with \`queryClient\`) or pass \`collection\` / \`createCollection\`.`,
    );
  }
  return { options };
}
