import {
  createAction,
  type ActionDefinition,
  type ActionTracker,
  type DbAction,
} from "./action.ts";
import type { QueryCollectionDefinition } from "./collection-definition.ts";
import type { DbCollection, DbCollections, DbMutationResult, EntityId } from "./collection.ts";
import { markSchemaValidated } from "./internal/validation.ts";
import { awaitTransactionSettled } from "./transaction.ts";
import type { GeneratedQueries } from "./query-compiler.ts";
import type {
  DbSchema,
  EntityDefinition,
  EntityInput,
  EntityName,
  EntityOutput,
  StandardSchemaResult,
  StandardSchemaV1,
} from "./schema.ts";

type EntityRecord<Entity extends EntityDefinition> =
  EntityOutput<Entity> extends Record<string, unknown>
    ? EntityOutput<Entity>
    : Record<string, unknown>;

type EntityInputRecord<Entity extends EntityDefinition> =
  EntityInput<Entity> extends Record<string, unknown>
    ? EntityInput<Entity>
    : Record<string, unknown>;

type SchemaCollections<Schema extends DbSchema> = {
  readonly [Name in EntityName<Schema>]: DbCollection<EntityRecord<Schema["entities"][Name]>>;
};

/**
 * The four generated CRUD actions for an entity. Each is a
 * {@link DbAction} that validates the input against the entity's
 * `StandardSchema`, calls the configured `mutations.insert/update/delete`
 * if any, and finally applies the change to the underlying collection
 * (recording the transaction on the resulting {@link DbActionSubmission}).
 *
 * - `create(value)` — insert a new row.
 * - `patch({ id, changes })` — read-modify-write a row by id.
 * - `update({ id, value })` — replace a row by id with the full new
 *   value.
 * - `delete({ id })` — remove a row by id; returns the prior value
 *   or `undefined` if the row was missing.
 *
 * @typeParam Input - the entity's accepted input shape.
 * @typeParam Output - the entity's validated output row shape.
 */
export interface GeneratedEntityActions<
  Input extends Record<string, unknown> = Record<string, unknown>,
  Output extends Record<string, unknown> = Input,
> {
  readonly create: DbAction<Input, Output>;
  readonly patch: DbAction<{ readonly id: EntityId; readonly changes: Partial<Input> }, Output>;
  readonly update: DbAction<{ readonly id: EntityId; readonly value: Input }, Output>;
  readonly delete: DbAction<{ readonly id: EntityId }, Output | undefined>;
}

/** Map every entity in `Schema` to its {@link GeneratedEntityActions}. */
export type GeneratedActions<Schema extends DbSchema> = {
  readonly [Name in EntityName<Schema>]: GeneratedEntityActions<
    EntityInputRecord<Schema["entities"][Name]>,
    EntityRecord<Schema["entities"][Name]>
  >;
};

export async function validateEntityValue(
  entityName: string,
  schema: StandardSchemaV1<unknown, unknown>,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = (await schema["~standard"].validate(input)) as StandardSchemaResult<
    Record<string, unknown>
  >;
  if (result.issues) {
    throw new Error(
      result.issues.map((issue) => issue.message).join(", ") ||
        `Validation failed for "${entityName}".`,
    );
  }
  return markSchemaValidated(result.value);
}

export function mergeActionNamespaces(
  base: Record<string, unknown>,
  extension: Record<string, unknown>,
  path: ReadonlyArray<string> = [],
): Record<string, unknown> {
  const merged = { ...base };
  for (const [name, value] of Object.entries(extension)) {
    const nextPath = [...path, name];
    if (typeof value === "function" && "__setActionName" in value) {
      (value as DbAction<unknown, unknown>).__setActionName(nextPath.join("."));
      merged[name] = value;
    } else if (typeof value === "object" && value !== null) {
      merged[name] = mergeActionNamespaces(
        (merged[name] as Record<string, unknown> | undefined) ?? {},
        value as Record<string, unknown>,
        nextPath,
      );
    } else {
      merged[name] = value;
    }
  }
  return merged;
}

export function buildGeneratedActions<Schema extends DbSchema>(
  schema: Schema,
  collections: SchemaCollections<Schema>,
  tracker: ActionTracker,
  q: GeneratedQueries<Schema>,
  configuredCollections: Partial<
    Record<EntityName<Schema>, QueryCollectionDefinition<Record<string, unknown>>>
  >,
): GeneratedActions<Schema> {
  const actions: Record<string, GeneratedEntityActions> = {};
  const runtimeCollections = collections as unknown as DbCollections;

  for (const entityName of Object.keys(schema.entities)) {
    const collection = runtimeCollections[entityName]!;
    const definition = schema.entities[entityName]!;
    const entityNameTyped = entityName as EntityName<Schema>;
    const entityQueries = q[entityNameTyped];
    const mutations = configuredCollections[entityNameTyped]?.options.mutations;
    const assertKey = (value: Record<string, unknown>, expected?: EntityId): void => {
      const key = value[definition.key];
      if (typeof key !== "string" && typeof key !== "number") {
        throw new Error(`Collection value is missing key "${definition.key}".`);
      }
      if (expected !== undefined && key !== expected) {
        throw new Error(`Collection key "${definition.key}" cannot be changed.`);
      }
    };
    const validate = (input: Record<string, unknown>): Promise<Record<string, unknown>> =>
      validateEntityValue(entityName, definition.schema, input);
    const action = <Input, Result>(name: string, actionDef: ActionDefinition<Input, Result>) =>
      createAction(actionDef, {
        collections: runtimeCollections,
        tracker,
        name: `${entityName}.${name}`,
        q,
      });
    const returnPersisted = async <Value>(
      mutation: DbMutationResult<Value>,
      setTransaction: (transaction: typeof mutation.transaction) => void,
    ): Promise<Value> => {
      setTransaction(mutation.transaction);
      await awaitTransactionSettled(mutation.transaction);
      return mutation.value as Value;
    };

    actions[entityName] = {
      create: action("create", {
        affects: () => [entityQueries.all()],
        run: async (context) => {
          const value = await validate(context.input);
          assertKey(value);
          await mutations?.insert?.(value);
          return returnPersisted<Record<string, unknown>>(collection.insert(value), (transaction) =>
            context.setTransaction(transaction),
          );
        },
      }),
      patch: action("patch", {
        affects: ({ input }) => {
          const fields = Object.keys(input.changes);
          if (fields.length === 0) return [];
          return fields.map((field) => entityQueries.byId(input.id).field(field));
        },
        run: async (context) => {
          const { input } = context;
          const current = collection.get(input.id);
          if (!current) {
            throw new Error(`Collection value "${String(input.id)}" was not found.`);
          }
          const value = await validate({ ...current, ...input.changes });
          assertKey(value, input.id);
          await mutations?.update?.(value);
          return returnPersisted<Record<string, unknown>>(
            collection.update(input.id, () => value),
            (transaction) => context.setTransaction(transaction),
          );
        },
      }),
      update: action("update", {
        affects: ({ input }) => [entityQueries.byId(input.id)],
        run: async (context) => {
          const { input } = context;
          const value = await validate(input.value);
          assertKey(value, input.id);
          await mutations?.update?.(value);
          return returnPersisted<Record<string, unknown>>(
            collection.update(input.id, () => value),
            (transaction) => context.setTransaction(transaction),
          );
        },
      }),
      delete: action("delete", {
        affects: ({ input }) => [entityQueries.byId(input.id)],
        run: async (context) => {
          const { input } = context;
          await mutations?.delete?.(input.id);
          return returnPersisted<Record<string, unknown> | undefined>(
            collection.delete(input.id),
            (transaction) => context.setTransaction(transaction),
          );
        },
      }),
    };
  }

  return actions as unknown as GeneratedActions<Schema>;
}
