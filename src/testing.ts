import { createAction, createActionTracker, type DbAction } from "./action.ts";
import { MemoryCollection } from "./collection.ts";
import { queryCollection, type QueryCollectionDefinition } from "./collection-definition.ts";
import { createStartDbFromSchema, type StartDb } from "./db.ts";
import type { DbSchema, EntityName, StandardSchemaV1 } from "./schema.ts";
import { createDbActionSubmission, type DbActionSubmission } from "./transaction.ts";
import type { DbView, InferView } from "./view.ts";

/**
 * Create a {@link StartDb} whose entities are all backed by
 * {@link MemoryCollection} adapters. Useful for tests that want to drive
 * the in-memory executor and undo paths without going through TanStack DB.
 *
 * @typeParam Schema - the schema to instantiate. Inferred from the argument.
 *
 * @example
 * ```ts
 * const db = createMemoryStartDb(schema);
 * await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
 * expect(db.q.post.byId("post_1").queryBuilder).toBeUndefined(); // in-memory fallback
 * ```
 */
export function createMemoryStartDb<Schema extends DbSchema>(schema: Schema): StartDb<Schema> {
  return createStartDbFromSchema(schema, {
    collections: () => {
      const definitions: Partial<
        Record<EntityName<Schema>, QueryCollectionDefinition<Record<string, unknown>>>
      > = {};
      for (const name of Object.keys(schema.entities) as Array<EntityName<Schema>>) {
        const definition = schema.entities[name];
        if (!definition) continue;
        definitions[name] = queryCollection(name, {
          collection: new MemoryCollection(definition.key),
        });
      }
      return definitions;
    },
  });
}

/**
 * Bulk-insert fixture values into the named collections. Each entry's
 * shape is untyped by design — pass `Partial<EntityOutput<...>>` or the
 * full row. Skips collections that do not exist on the DB.
 *
 * @typeParam Schema - the DB's schema, inferred from `db`.
 * @typeParam Actions - the DB's action map, inferred from `db`.
 *
 * @example
 * ```ts
 * seedCollections(db, {
 *   user: [{ id: "u1", name: "Alice", email: "a@x" }],
 *   post: [{ id: "p1", authorId: "u1", title: "Hello", likes: 0 }],
 * });
 * ```
 */
function isInsertableCollection(
  value: unknown,
): value is { readonly insert: (value: Record<string, unknown>) => unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "insert" in value &&
    typeof value.insert === "function"
  );
}

export function seedCollections<Schema extends DbSchema, Actions extends Record<string, unknown>>(
  db: StartDb<Schema, Actions>,
  values: Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>>,
): void {
  for (const [name, entities] of Object.entries(values)) {
    if (!Object.prototype.hasOwnProperty.call(db.collections, name)) continue;
    const collection: unknown = Reflect.get(db.collections, name);
    if (!isInsertableCollection(collection)) continue;
    for (const entity of entities) {
      collection.insert(entity);
    }
  }
}

/**
 * Build a single fixture row shaped to match a view. Useful in tests where
 * the assertion cares about the projected shape and the underlying row's
 * extra fields would just be noise.
 *
 * @typeParam View - the view the fixture is shaped against; the return
 *   type is `InferView<View>`.
 *
 * @example
 * ```ts
 * const card = db.view("user", { id: true, name: true });
 * const row = fixture(card, { id: "u1", name: "Alice" });
 * ```
 */
export function fixture<View extends DbView>(
  _view: View,
  value: Partial<InferView<View>> = {},
): InferView<View> {
  return value as InferView<View>;
}

/**
 * Build a list of `count` fixture rows, invoking `create(index)` to seed
 * each one. Default `create` produces empty `Partial<InferView<View>>`s.
 *
 * @typeParam View - the view the fixtures are shaped against.
 *
 * @example
 * ```ts
 * const cards = listFixture(userCard, 3, (i) => ({ id: `u${i}`, name: `User ${i}` }));
 * ```
 */
export function listFixture<View extends DbView>(
  view: View,
  count: number,
  create: (index: number) => Partial<InferView<View>> = () => ({}),
): ReadonlyArray<InferView<View>> {
  return Array.from({ length: count }, (_, index) => fixture(view, create(index)));
}

/**
 * Wrap a plain async handler as a {@link DbAction}. Use this to mock a
 * single action in unit tests without going through `createAction(...)` and
 * the surrounding tracker machinery. The returned function produces a
 * real {@link DbActionSubmission} on each call, so `isDbActionSubmission`
 * will return `true` and `await action(input)` will resolve with the
 * handler's return value.
 *
 * @typeParam Input - the handler input type. Inferred from `handler`.
 * @typeParam Result - the handler result type. Inferred from `handler`.
 *
 * @example
 * ```ts
 * const likePost = mockDbAction(async ({ postId }: { postId: string }) => {
 *   return { postId, likes: 1 };
 * });
 * const submission = likePost({ postId: "p1" });
 * expect(isDbActionSubmission(submission)).toBe(true);
 * expect(await submission).toEqual({ postId: "p1", likes: 1 });
 * ```
 */
export function mockDbAction<Input, Result>(
  handler: (input: Input) => Result | Promise<Result>,
): DbAction<Input, Result> {
  let actionName: string | undefined;
  const toFullAction = (): DbAction<Input, Result> =>
    createAction(
      { run: ({ input }) => handler(input) },
      { collections: {}, tracker: createActionTracker(), name: actionName },
    );

  const invoke = (input: Input): DbActionSubmission<Input, Result> =>
    createDbActionSubmission({
      input,
      run: () => handler(input),
    });

  function mockInput<Schema extends StandardSchemaV1>(
    schema: Schema,
  ): DbAction<
    NonNullable<Schema["~standard"]["types"]> extends { readonly output: infer Output }
      ? Output
      : unknown,
    Result
  >;
  function mockInput<NextInput>(
    validator: (input: NextInput) => NextInput,
  ): DbAction<NextInput, Result>;
  function mockInput(
    validator: StandardSchemaV1 | ((input: unknown) => unknown),
  ): DbAction<unknown, Result> {
    const full = toFullAction();
    return typeof validator === "function" ? full.input(validator) : full.input(validator);
  }

  return Object.assign(invoke, {
    get actionName() {
      return actionName;
    },
    __setActionName(name: string) {
      actionName = name;
    },
    with<Bound extends Partial<Input>>(bound: Bound) {
      return toFullAction().with(bound);
    },
    extend(extension: Parameters<DbAction<Input, Result>["extend"]>[0]) {
      return toFullAction().extend(extension);
    },
    input: mockInput,
    affects(factory: Parameters<DbAction<Input, Result>["affects"]>[0]) {
      return toFullAction().affects(factory);
    },
    optimistic(opt: Parameters<DbAction<Input, Result>["optimistic"]>[0]) {
      return toFullAction().optimistic(opt);
    },
    returns<View>(view: View) {
      return toFullAction().returns(view);
    },
    invalidate(factory: Parameters<DbAction<Input, Result>["invalidate"]>[0]) {
      return toFullAction().invalidate(factory);
    },
    authorize(auth: Parameters<DbAction<Input, Result>["authorize"]>[0]) {
      return toFullAction().authorize(auth);
    },
    onSuccess(cb: Parameters<DbAction<Input, Result>["onSuccess"]>[0]) {
      return toFullAction().onSuccess(cb);
    },
    onError(cb: Parameters<DbAction<Input, Result>["onError"]>[0]) {
      return toFullAction().onError(cb);
    },
    onSettled(cb: Parameters<DbAction<Input, Result>["onSettled"]>[0]) {
      return toFullAction().onSettled(cb);
    },
  });
}

/**
 * Drive a route builder's `.load(...)` for tests. Returns the loader data
 * and snapshot so tests can assert on either.
 *
 * The `route` argument is the value returned by `createDbFileRouteFactory`
 * (or any compatible builder exposing `.load({ params, context })` and
 * `.hydrate(payload, context)`). The `options` shape is a subset of what
 * the official Router loader receives.
 *
 * @typeParam Data - the loader's data shape, inferred from the route.
 *
 * @example
 * ```ts
 * const route = createDbFileRouteFactory(db)
 *   .queries((q) => ({ post: q.post.byId("p1") }))
 *   .build("/posts/$postId");
 *
 * const { data, snapshot } = await renderDbRoute(route, {
 *   params: { postId: "p1" },
 * });
 * expect(data.post).toMatchObject({ id: "p1" });
 * ```
 */
export async function renderDbRoute<
  Route extends {
    load(options: {
      readonly params?: Record<string, string>;
      readonly context?: unknown;
    }): Promise<unknown>;
  },
>(
  route: Route,
  options: { readonly params?: Record<string, string>; readonly context?: unknown } = {},
): Promise<{
  readonly route: Route;
  readonly data: Awaited<ReturnType<Route["load"]>>;
}> {
  const data = (await route.load(options)) as Awaited<ReturnType<Route["load"]>>;
  return { route, data };
}

/**
 * Poll a predicate until it returns truthy or the timeout elapses. Uses
 * `setTimeout` between checks; the default interval is 5 ms and the
 * default timeout is 1000 ms.
 *
 * @example
 * ```ts
 * await waitFor(() => observed.length > 0);
 * expect(observed.at(-1)).toMatchObject({ id: "p1" });
 * ```
 */
export async function waitFor(
  predicate: () => unknown,
  options: { readonly intervalMs?: number; readonly timeoutMs?: number } = {},
): Promise<void> {
  const intervalMs = options.intervalMs ?? 5;
  const timeoutMs = options.timeoutMs ?? 1000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms.`);
}

/**
 * Flush `ticks` microtask queues. Useful for settling TanStack DB's
 * `preload()` and other microtask-driven initialization in tests.
 *
 * @example
 * ```ts
 * const submission = db.a.post.create({ id: "p1", title: "Hello", likes: 0, secret: "x" });
 * await flushMicrotasks();
 * expect(submission.status).toBe("persisting");
 * ```
 */
export async function flushMicrotasks(ticks = 1): Promise<void> {
  for (let index = 0; index < ticks; index += 1) {
    await Promise.resolve();
  }
}
