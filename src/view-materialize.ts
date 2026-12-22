import type { Collection } from "@tanstack/db";
import type { DbCollection, EntityId } from "./collection.ts";
import type { DbSchema, EntityDefinition, EntityName, EntityOutput } from "./schema.ts";
import type { DbView } from "./view.ts";

type EntityRecord<Entity extends EntityDefinition> =
  EntityOutput<Entity> extends Record<string, unknown>
    ? EntityOutput<Entity>
    : Record<string, unknown>;

type SchemaCollections<Schema extends DbSchema> = {
  readonly [Name in EntityName<Schema>]: DbCollection<EntityRecord<Schema["entities"][Name]>>;
};

export function materializeView<Schema extends DbSchema>(
  schema: Schema,
  collections: SchemaCollections<Schema>,
  view: DbView,
  value: unknown,
  indexCache = new Map<string, Map<unknown, Array<Record<string, unknown>>>>(),
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => materializeView(schema, collections, view, item, indexCache));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }

  const getRelatedIndex = (
    entityName: string,
    foreignField: string,
    relatedCollection: { values(): ReadonlyArray<Record<string, unknown>> },
  ): Map<unknown, Array<Record<string, unknown>>> => {
    const cacheKey = `${entityName}\0${foreignField}`;
    let index = indexCache.get(cacheKey);
    if (!index) {
      index = new Map();
      for (const row of relatedCollection.values()) {
        const key = row[foreignField];
        if (key === undefined || key === null) continue;
        let bucket = index.get(key);
        if (!bucket) {
          bucket = [];
          index.set(key, bucket);
        }
        bucket.push(row);
      }
      indexCache.set(cacheKey, index);
    }
    return index;
  };

  const source = value as Record<string, unknown>;
  const definition = schema.entities[view.entity];
  const result: Record<string, unknown> = {};
  for (const [name, nested] of Object.entries(view.selection)) {
    if (nested === true) {
      result[name] = source[name];
      continue;
    }
    const relationship = definition?.relationships[name];
    const relatedCollection = relationship && collections[relationship.entity];
    if (!relationship || !relatedCollection) {
      result[name] = relationship?.kind === "many" ? [] : undefined;
      continue;
    }
    if (relationship.kind === "one") {
      const joined = source[name];
      if (typeof joined === "object" && joined !== null && !Array.isArray(joined)) {
        result[name] = materializeView(schema, collections, nested, joined, indexCache);
        continue;
      }
      const localValue = source[relationship.local];
      if (localValue === undefined || localValue === null) {
        result[name] = undefined;
        continue;
      }
      const index = getRelatedIndex(relationship.entity, relationship.foreign, relatedCollection);
      const firstMatch = index.get(localValue)?.[0];
      result[name] = materializeView(schema, collections, nested, firstMatch, indexCache);
      continue;
    }
    const localValue = source[relationship.local];
    if (localValue === undefined || localValue === null) {
      result[name] = [];
      continue;
    }
    const index = getRelatedIndex(relationship.entity, relationship.foreign, relatedCollection);
    const related = index.get(localValue) ?? [];
    result[name] = materializeView(schema, collections, nested, related, indexCache);
  }
  return result;
}

export function subscribeViewRelationships<Schema extends DbSchema>(
  schema: Schema,
  collections: SchemaCollections<Schema>,
  view: DbView,
  onChange: () => void,
): () => void {
  const engines = new Set<Collection<Record<string, unknown>, EntityId>>();
  collectViewRelationshipEngines(schema, collections, view, engines);
  const subscriptions = [...engines].map((engine) => engine.subscribeChanges(onChange));
  return () => {
    for (const subscription of subscriptions) {
      subscription.unsubscribe();
    }
  };
}

export function collectViewRelationshipEngines<Schema extends DbSchema>(
  schema: Schema,
  collections: SchemaCollections<Schema>,
  view: DbView,
  engines: Set<Collection<Record<string, unknown>, EntityId>>,
): void {
  const definition = schema.entities[view.entity];
  for (const [name, nested] of Object.entries(view.selection)) {
    if (nested === true) continue;
    const relationship = definition?.relationships[name];
    const engine = relationship && collections[relationship.entity]?.engine;
    if (engine) {
      engines.add(engine as unknown as Collection<Record<string, unknown>, EntityId>);
    }
    collectViewRelationshipEngines(schema, collections, nested, engines);
  }
}
