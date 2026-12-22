import type { StandardSchemaV1 } from "../schema.ts";

/**
 * WeakSet of entity output objects already validated (and potentially transformed
 * or asynchronously validated) by generated CRUD actions. Allows collection-level
 * synchronous Standard Schema validation to still protect direct `collection.insert`
 * / `collection.update` calls while preventing double-validation failures on
 * `Input !== Output` transforms or async schemas.
 */
const validatedOutputs = new WeakSet<object>();

export function markSchemaValidated<T extends object>(value: T): T {
  validatedOutputs.add(value);
  return value;
}

export function wrapSchemaForCollection<Input, Output>(
  schema: StandardSchemaV1<Input, Output> | undefined,
): StandardSchemaV1<Input, Output> | undefined {
  if (!schema) return undefined;
  return {
    "~standard": {
      ...schema["~standard"],
      validate: (value: unknown) => {
        if (typeof value === "object" && value !== null && validatedOutputs.has(value)) {
          return { value: value as Output };
        }
        return schema["~standard"].validate(value);
      },
    },
  };
}
