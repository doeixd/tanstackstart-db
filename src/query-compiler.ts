import type { Collection } from "@tanstack/db";
import { eq } from "@tanstack/db";
import type { ActionTracker } from "./action.ts";
import type { DbCollection, EntityId } from "./collection.ts";
import {
  DbQuerySpec,
  compileQueryFn,
  queryFactory,
  type DbQueryOptions,
  type QueryBuild,
  type QueryFactory,
} from "./query.ts";
import type { DbSchema, EntityDefinition, EntityName, EntityOutput } from "./schema.ts";
import { compileViewSelect, hasNestedViews, type DbView } from "./view.ts";
import { materializeView, subscribeViewRelationships } from "./view-materialize.ts";

type EntityRecord<Entity extends EntityDefinition> =
  EntityOutput<Entity> extends Record<string, unknown>
    ? EntityOutput<Entity>
    : Record<string, unknown>;

const RESERVED_ENTITY_QUERY_HELPERS: ReadonlySet<string> = new Set([
  "byId",
  "byIds",
  "get",
  "require",
  "all",
  "list",
  "where",
  "raw",
]);

type SchemaCollections<Schema extends DbSchema> = {
  readonly [Name in EntityName<Schema>]: DbCollection<EntityRecord<Schema["entities"][Name]>>;
};

/** Internal: strip the trailing `Id` from an index name so
 * `byAuthorId` becomes `byAuthor`. */
type StripId<Name extends string> = Name extends `${infer Prefix}Id` ? Prefix : Name;

/** Internal: per-index query helpers. `byAuthor(authorId)` returns a
 * list of rows where the `authorId` column matches the argument. */
type IndexedQueryHelpers<Entity extends EntityDefinition, Name extends string = string> = {
  [IndexName in Entity["indexes"][number] as `by${Capitalize<StripId<IndexName>>}`]: (
    value: IndexName extends keyof EntityOutput<Entity> ? EntityOutput<Entity>[IndexName] : unknown,
  ) => DbQuerySpec<ReadonlyArray<EntityOutput<Entity>>, Name>;
};

/** Internal: per-relationship query helpers. `posts(authorId)` returns
 * the related rows (one or many, depending on the relationship's
 * `kind`). */
type RelationshipQueryResult<
  Schema extends DbSchema,
  Relationship extends { readonly entity: string; readonly kind: string },
> =
  Relationship["entity"] extends EntityName<Schema>
    ? Relationship["kind"] extends "many"
      ? ReadonlyArray<EntityOutput<Schema["entities"][Relationship["entity"]]>>
      : EntityOutput<Schema["entities"][Relationship["entity"]]> | undefined
    : unknown;

type RelationshipQueryHelpers<Schema extends DbSchema, Entity extends EntityDefinition> = {
  [Name in keyof Entity["relationships"]]: (
    id: EntityId,
  ) => DbQuerySpec<
    RelationshipQueryResult<Schema, Entity["relationships"][Name]>,
    Entity["relationships"][Name]["entity"]
  >;
};

export type GeneratedEntityQueries<
  Entity extends EntityDefinition,
  Schema extends DbSchema = DbSchema,
  Name extends string = string,
> = {
  byId(id: EntityId): DbQuerySpec<EntityOutput<Entity> | undefined, Name>;
  get(id: EntityId): DbQuerySpec<EntityOutput<Entity> | undefined, Name>;
  require(id: EntityId): DbQuerySpec<NonNullable<EntityOutput<Entity>>, Name>;
  all(): DbQuerySpec<ReadonlyArray<EntityOutput<Entity>>, Name>;
  list(): DbQuerySpec<ReadonlyArray<EntityOutput<Entity>>, Name>;
} & IndexedQueryHelpers<Entity, Name> &
  RelationshipQueryHelpers<Schema, Entity>;

/** Map every entity in `Schema` to its {@link GeneratedEntityQueries}, plus a `raw` query factory. */
export type GeneratedQueries<Schema extends DbSchema> = {
  readonly [Name in EntityName<Schema>]: GeneratedEntityQueries<
    Schema["entities"][Name],
    Schema,
    Name
  >;
} & {
  raw: QueryFactory["raw"];
};

export interface ViewSelectWithJoins {
  readonly joins: ReadonlyArray<{
    readonly source: Record<string, Collection<Record<string, unknown>, EntityId>>;
    readonly on: (refs: Record<string, unknown>) => unknown;
    readonly type: "left";
  }>;
  readonly select: (refs: Record<string, unknown>) => Record<string, unknown>;
}

export function buildViewSelectWithJoins<Schema extends DbSchema>(
  schema: Schema,
  collections: SchemaCollections<Schema>,
  view: DbView,
  sourceAlias: string,
): ViewSelectWithJoins | undefined {
  const definition = schema.entities[view.entity];
  const joins: Array<{
    readonly source: Record<string, Collection<Record<string, unknown>, EntityId>>;
    readonly on: (refs: Record<string, unknown>) => unknown;
    readonly type: "left";
  }> = [];
  const foldableAliases = new Map<string, string>();
  const requiredLocalFields = new Set<string>();
  for (const [name, nested] of Object.entries(view.selection)) {
    if (nested === true) continue;
    const relationship = definition?.relationships[name];
    if (!relationship) continue;
    const relatedCollection = collections[relationship.entity];
    const relatedEngine = relatedCollection?.engine;
    if (relationship.kind !== "one" || !relatedEngine) {
      // Un-folded relationship (many or non-native one): preserve the local FK column
      // on the projected row so `materializeView` can still resolve it post-execute.
      requiredLocalFields.add(relationship.local);
      continue;
    }
    const relatedAlias = `${sourceAlias}__${name}`;
    const relatedCast = relatedEngine as unknown as Collection<Record<string, unknown>, EntityId>;
    joins.push({
      source: { [relatedAlias]: relatedCast },
      on: (refs: Record<string, unknown>) =>
        eq(
          (refs[relatedAlias] as Record<string, unknown>)[relationship.foreign],
          (refs[sourceAlias] as Record<string, unknown>)[relationship.local],
        ),
      type: "left",
    });
    foldableAliases.set(name, relatedAlias);
  }
  if (joins.length === 0) return undefined;
  const select = (refs: Record<string, unknown>) => {
    const row = refs[sourceAlias] as Record<string, unknown> | undefined;
    const result: Record<string, unknown> = {};
    for (const localField of requiredLocalFields) {
      result[localField] = row ? row[localField] : undefined;
    }
    for (const [name, nested] of Object.entries(view.selection)) {
      if (nested === true) {
        result[name] = row ? row[name] : undefined;
        continue;
      }
      const relatedAlias = foldableAliases.get(name);
      if (relatedAlias) {
        const related = refs[relatedAlias];
        result[name] = related == null ? undefined : related;
        continue;
      }
      result[name] = undefined;
    }
    return result;
  };
  return { joins, select };
}

export function buildGeneratedQueries<Schema extends DbSchema>(
  schema: Schema,
  collections: SchemaCollections<Schema>,
  tracker: ActionTracker,
): GeneratedQueries<Schema> {
  const q: Record<string, unknown> = {
    raw: <Result>(options: DbQueryOptions<Result>) => queryFactory.raw<Result>(options),
  };

  for (const [entityName, definition] of Object.entries(schema.entities)) {
    if (entityName === "raw") {
      throw new Error('Entity name "raw" collides with built-in query helper "q.raw".');
    }
    const collection = collections[entityName as EntityName<Schema>];
    const nativeEngine = collection.engine;
    const useNative = nativeEngine !== undefined;
    const alias = entityName;
    const sourceCollection = nativeEngine as unknown as
      | Collection<Record<string, unknown>, EntityId>
      | undefined;

    const buildViewSelect = (view: DbView): unknown => compileViewSelect(view, alias) as never;
    const buildJoinView = (view: DbView): ViewSelectWithJoins | undefined =>
      buildViewSelectWithJoins(schema, collections, view, alias);
    const resolveView = (view: DbView, value: unknown): unknown =>
      materializeView(schema, collections, view, value);
    const subscribeView = (view: DbView, onChange: () => void): (() => void) =>
      subscribeViewRelationships(schema, collections, view, onChange);

    const applyViewChain = (chain: unknown, view: DbView | undefined): unknown => {
      if (!view) return chain;
      const joinInfo = buildJoinView(view);
      let next: unknown = chain;
      if (joinInfo) {
        for (const join of joinInfo.joins) {
          next = (
            next as {
              join: (
                source: Record<string, Collection<Record<string, unknown>, EntityId>>,
                on: (refs: Record<string, unknown>) => unknown,
                type: "left",
              ) => typeof next;
            }
          ).join(join.source, join.on, join.type);
        }
        return (
          next as {
            select: (cb: (refs: Record<string, unknown>) => unknown) => unknown;
          }
        ).select(joinInfo.select);
      }
      if (!hasNestedViews(view)) {
        return (
          next as {
            select: (cb: (refs: Record<string, unknown>) => unknown) => unknown;
          }
        ).select(buildViewSelect(view) as (refs: Record<string, unknown>) => unknown);
      }
      return next;
    };

    const byId = (id: EntityId) => {
      if (useNative && sourceCollection) {
        const viewBuild: QueryBuild = (view) => {
          return compileQueryFn(sourceCollection, (q) => {
            const base = q
              .from({ [alias]: sourceCollection })
              .where(({ [alias]: row }: Record<string, unknown>) =>
                eq((row as Record<string, unknown>)[definition.key], id),
              );
            return (
              applyViewChain(base, view) as {
                findOne: () => unknown;
              }
            ).findOne();
          });
        };
        return new DbQuerySpec(
          { key: [entityName, "byId", id], scope: sourceCollection },
          { cardinality: "optional" },
          {
            queryBuilder: viewBuild(),
            viewBuild,
            resolveView,
            subscribeView,
            liveQueryTracker: tracker.liveQueries,
          },
        );
      }
      return new DbQuerySpec(
        {
          key: [entityName, "byId", id],
          execute: () => collection.get(id),
        },
        { cardinality: "optional" },
        { resolveView },
      );
    };
    const all = () => {
      if (useNative && sourceCollection) {
        const viewBuild: QueryBuild = (view) => {
          return compileQueryFn(sourceCollection, (q) => {
            const base = q.from({ [alias]: sourceCollection });
            return applyViewChain(base, view);
          });
        };
        return new DbQuerySpec(
          { key: [entityName, "all"], scope: sourceCollection },
          { cardinality: "many" },
          {
            queryBuilder: viewBuild(),
            viewBuild,
            resolveView,
            subscribeView,
            liveQueryTracker: tracker.liveQueries,
          },
        );
      }
      return new DbQuerySpec(
        {
          key: [entityName, "all"],
          execute: () => collection.values(),
        },
        { cardinality: "many" },
        { resolveView },
      );
    };
    const queries: Record<string, unknown> = {
      byId,
      get: byId,
      require: (id: EntityId) => byId(id).required(),
      all,
      list: all,
    };

    for (const indexName of definition.indexes) {
      const helperName = indexName.endsWith("Id") ? indexName.slice(0, -2) : indexName;
      const methodName = `by${helperName[0]?.toUpperCase() ?? ""}${helperName.slice(1)}`;
      if (
        RESERVED_ENTITY_QUERY_HELPERS.has(methodName) ||
        Object.prototype.hasOwnProperty.call(queries, methodName)
      ) {
        throw new Error(
          `Entity "${entityName}" index "${indexName}" generates query helper "${methodName}" which collides with an existing or built-in query helper.`,
        );
      }
      queries[methodName] = (value: unknown) => {
        if (useNative && sourceCollection) {
          const viewBuild: QueryBuild = (view) => {
            return compileQueryFn(sourceCollection, (q) => {
              const base = q
                .from({ [alias]: sourceCollection })
                .where(({ [alias]: row }: Record<string, unknown>) =>
                  eq((row as Record<string, unknown>)[indexName], value),
                );
              return applyViewChain(base, view);
            });
          };
          return new DbQuerySpec(
            { key: [entityName, methodName, value], scope: sourceCollection },
            { cardinality: "many" },
            {
              queryBuilder: viewBuild(),
              viewBuild,
              resolveView,
              subscribeView,
              liveQueryTracker: tracker.liveQueries,
            },
          );
        }
        return new DbQuerySpec(
          {
            key: [entityName, methodName, value],
            execute: () => collection.values().filter((entity) => entity[indexName] === value),
          },
          { cardinality: "many" },
          { resolveView },
        );
      };
    }

    for (const [relationshipName, relationship] of Object.entries(definition.relationships)) {
      if (
        RESERVED_ENTITY_QUERY_HELPERS.has(relationshipName) ||
        Object.prototype.hasOwnProperty.call(queries, relationshipName)
      ) {
        throw new Error(
          `Entity "${entityName}" relationship "${relationshipName}" collides with an existing or built-in query helper.`,
        );
      }
      const relatedCollection = collections[relationship.entity as EntityName<Schema>];
      if (!relatedCollection) continue;
      const relatedEngine = relatedCollection.engine;
      const relatedCast = relatedEngine as unknown as
        | Collection<Record<string, unknown>, EntityId>
        | undefined;
      const useNativeRelationship =
        useNative && sourceCollection !== undefined && relatedCast !== undefined;
      const relatedAlias = `${entityName}__${relationshipName}`;

      const inMemoryQuery = (innerId: EntityId) =>
        new DbQuerySpec(
          {
            key: [entityName, relationshipName, innerId],
            execute: () => {
              const source = collection.get(innerId);
              if (!source) return relationship.kind === "many" ? [] : undefined;
              const localValue = source[relationship.local];
              if (localValue === undefined || localValue === null) {
                return relationship.kind === "many" ? [] : undefined;
              }
              if (relationship.kind === "one") {
                return relatedCollection
                  .values()
                  .find((entity) => entity[relationship.foreign] === localValue);
              }
              return relatedCollection
                .values()
                .filter((entity) => entity[relationship.foreign] === localValue);
            },
          },
          { cardinality: relationship.kind === "many" ? "many" : "optional" },
          { resolveView },
        );

      if (!useNativeRelationship) {
        queries[relationshipName] = inMemoryQuery;
        continue;
      }

      const localField = relationship.local;
      const foreignField = relationship.foreign;
      const buildRelatedViewSelect = (view: DbView): unknown =>
        compileViewSelect(view, relatedAlias) as never;
      queries[relationshipName] = (id: EntityId) => {
        const viewBuild: QueryBuild = (view) => {
          const selectCb = view && !hasNestedViews(view) ? buildRelatedViewSelect(view) : undefined;
          return (q) => {
            const base = (
              q as unknown as {
                from: (source: Record<string, unknown>) => {
                  where: (cb: (refs: Record<string, unknown>) => unknown) => {
                    join: (
                      source: Record<string, unknown>,
                      on: (refs: Record<string, unknown>) => unknown,
                      kind: "left" | "inner" | "right" | "full",
                    ) => {
                      select: (cb: (refs: Record<string, unknown>) => unknown) => {
                        findOne?: () => unknown;
                      };
                    };
                  };
                };
              }
            ).from({ [alias]: sourceCollection });
            const filtered = base.where(({ [alias]: row }: Record<string, unknown>) =>
              eq((row as Record<string, unknown>)[definition.key], id),
            );
            const joined = filtered.join(
              { [relatedAlias]: relatedCast },
              ({ [relatedAlias]: related, [alias]: row }: Record<string, unknown>) =>
                eq(
                  (related as Record<string, unknown>)[foreignField],
                  (row as Record<string, unknown>)[localField],
                ),
              "left",
            );
            const projected = joined.select(
              (selectCb ?? ((refs: Record<string, unknown>) => refs[relatedAlias])) as never,
            );
            if (relationship.kind === "one") {
              return projected.findOne!();
            }
            return projected;
          };
        };
        return new DbQuerySpec(
          { key: [entityName, relationshipName, id], scope: sourceCollection },
          { cardinality: relationship.kind === "many" ? "many" : "optional" },
          {
            queryBuilder: viewBuild(),
            viewBuild,
            resolveView,
            subscribeView,
            liveQueryTracker: tracker.liveQueries,
          },
        );
      };
    }
    q[entityName] = queries;
  }

  return q as GeneratedQueries<Schema>;
}
