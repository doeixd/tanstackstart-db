import { type Collection, DuplicateKeyError, DuplicateKeySyncError } from "@tanstack/db";
import { nativeCollection, type EntityId } from "./collection.ts";
import {
  queryCollection as defineQueryCollection,
  type QueryCollectionDefinition,
} from "./collection-definition.ts";
import { readConfirmedValues, readDebugValues } from "./internal/confirmed-state.ts";
import { replaceDraft } from "./internal/sanitize.ts";

/** Options for {@link syncCollection}. Pass a pre-built TanStack DB
 * `Collection<Value, TKey>` (Electric, PowerSync, custom sync, etc.)
 * and the helper wraps it as a {@link QueryCollectionDefinition} so it
 * can be plugged into `createStartDbFromSchema(...)`.
 *
 * - `key` defaults to the schema entity's declared key.
 * - `dehydrate` defaults to reading `engine._state.syncedData.values()`.
 * - `hydrate` defaults to inserting missing rows and updating existing
 *   ones. Race conditions where a concurrent sync inserts the same key
 *   between our existence check and insert are recovered by falling
 *   through to an `update`. Any other error (e.g. schema validation,
 *   missing key) is re-thrown so the caller can surface it. */
export type SyncDbCollectionOptions<
  Value extends Record<string, unknown>,
  TKey extends string | number = string | number,
> = {
  readonly engine: Collection<Value, TKey>;
  readonly key?: string;
  readonly dehydrate?: (engine: Collection<Value, TKey>) => ReadonlyArray<Value> | undefined;
  readonly hydrate?: (engine: Collection<Value, TKey>, values: ReadonlyArray<Value>) => void;
};

function defaultDehydrate<Value extends Record<string, unknown>>(
  engine: Collection<Value, EntityId>,
): ReadonlyArray<Value> | undefined {
  return readConfirmedValues(engine);
}

function defaultDehydrateDebug<Value extends Record<string, unknown>>(
  engine: Collection<Value, EntityId>,
): ReadonlyArray<Value> | undefined {
  return readDebugValues(engine);
}

function defaultHydrate<Value extends Record<string, unknown>>(
  engine: Collection<Value, EntityId>,
  values: ReadonlyArray<Value>,
  key: string,
): void {
  for (const value of values) {
    const rawId = value[key];
    if (rawId === undefined || rawId === null) {
      throw new Error(`[tanstackstart-db] defaultHydrate: value is missing key "${key}".`);
    }
    const id = rawId as EntityId;
    if (engine.get(id)) {
      engine.update(id, (draft) => {
        replaceDraft(draft, value);
      });
      continue;
    }
    try {
      engine.insert(value);
    } catch (error) {
      if (error instanceof DuplicateKeyError || error instanceof DuplicateKeySyncError) {
        // Best-effort: a concurrent sync may have inserted this row
        // between our `engine.get(id)` check and the `insert` call. Fall
        // through to an `update` so the snapshot row wins.
        if (!engine.get(id)) throw error;
        engine.update(id, (draft) => {
          replaceDraft(draft, value);
        });
        continue;
      }
      throw error;
    }
  }
}

/**
 * Build a {@link QueryCollectionDefinition} for an entity backed by a
 * pre-existing TanStack DB `Collection<Value, TKey>`. Use this when you
 * have a custom sync engine (Electric, PowerSync, a long-poll, etc.)
 * and want the optimistic cache, view projection, and `dehydrate`/
 * `hydrate` plumbing to ride on top of it.
 *
 * The default `dehydrate` reads the engine's confirmed state, and the
 * default `hydrate` upserts (insert if missing, update if present) while
 * tolerating concurrent inserts of the same key. Pass overrides if your
 * engine exposes a richer surface (e.g. a `writeUpsert` utility).
 *
 * @typeParam Value - the entity row shape.
 * @typeParam TKey - the engine's key type. Defaults to `string | number`.
 *
 * @example
 * ```ts
 * import { electricCollectionOptions } from "@tanstack/electric-db-collection";
 * import { syncCollection } from "@doeixd/tanstackstart-db/sync-collection";
 *
 * const posts = syncCollection<Post>("post", {
 *   engine: createCollection(electricCollectionOptions({
 *     id: "post",
 *     shapeOptions: { url: "/api/posts/stream" },
 *     getKey: (p) => p.id,
 *   })),
 *   key: "id",
 *   dehydrate: (engine) => [...engine._state.syncedData.values()],
 * });
 * ```
 */
export function syncCollection<Value extends Record<string, unknown>>(
  entityName: string,
  options: SyncDbCollectionOptions<Value>,
): QueryCollectionDefinition<Value> {
  const { engine, dehydrate: customDehydrate, hydrate: customHydrate } = options;
  return defineQueryCollection<Value>(entityName, {
    createCollection: ({ key }) =>
      nativeCollection<Value>(options.key ?? key, engine, {
        dehydrate: customDehydrate ? () => customDehydrate(engine) : defaultDehydrate,
        dehydrateDebug: customDehydrate ? () => customDehydrate(engine) : defaultDehydrateDebug,
        hydrate: customHydrate
          ? (_target, values) => customHydrate(engine, values)
          : (target, values) => defaultHydrate(target, values, options.key ?? key),
      }),
  });
}
