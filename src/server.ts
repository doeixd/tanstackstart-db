import {
  DbActionError,
  DbAuthError,
  DbConflictError,
  DbHydrationError,
  DbNotFoundError,
  DbOfflineError,
  DbPreloadError,
  DbRouteError,
} from "./errors.ts";
import { dehydrateDb, hydrateDb, type DbSnapshot, type DbSnapshotMode } from "./hydrate.ts";
import { isDbInfiniteQuerySpec, type DbInfiniteQuerySpec } from "./infinite.ts";
import {
  getRouteFragmentStages,
  type AnyStartDb,
  type DbRouteFragment,
  type QueryData,
  type QueryMap,
} from "./route-core.ts";
import type { StandardSchemaV1 } from "./schema.ts";

/**
 * Options for the object-form {@link preloadDbRoute} overload.
 */
export interface PreloadDbRouteOptions<
  Db extends AnyStartDb,
  Queries extends QueryMap,
  Params extends Record<string, string> = Record<string, string>,
> {
  readonly db: Db;
  readonly queries: DbRouteFragment<Db, Record<string, never>, Queries, Params>;
  readonly params?: Params;
  readonly snapshot?: DbSnapshotMode;
  readonly requireViews?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Options for the positional {@link preloadDbRoute} overload
 * (`preloadDbRoute(db, queries, options)`).
 */
export interface PreloadDbRoutePositionalOptions<
  Params extends Record<string, string> = Record<string, string>,
> {
  readonly params?: Params;
  readonly snapshot?: DbSnapshotMode;
  readonly requireViews?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Result returned by {@link preloadDbRoute}: resolved query data alongside the
 * captured {@link DbSnapshot} ready for {@link hydrateDbRoute}.
 */
export interface PreloadDbRouteResult<Queries extends QueryMap> {
  readonly data: QueryData<Queries>;
  readonly snapshot: DbSnapshot;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
}

/**
 * Run a set of queries (including staged {@link DbRouteFragment}s composed via
 * `composeDbRouteFragments` and `DbQueryBundle`s) on a server-side DB and
 * capture a hydration snapshot.
 *
 * Preserves the full `StartDb<Schema, Actions>` generics so `q.*` helpers and
 * bound views infer end-to-end without manual annotations.
 *
 * Supports `.defer()`, `.preloadOnly()`, `snapshot` mode (`"confirmed-only"`
 * default or `"include-pending-for-debug"`), `requireViews`, and `AbortSignal`
 * cancellation.
 *
 * @example
 * ```ts
 * export const loader = async ({ params }) =>
 *   preloadDbRoute({
 *     db,
 *     params,
 *     queries: ({ q, params }) => ({
 *       post: q.post.byId(params.postId).as(postCardView).required(),
 *     }),
 *   });
 * ```
 */
export async function preloadDbRoute<
  Db extends AnyStartDb,
  Queries extends QueryMap,
  Params extends Record<string, string> = Record<string, string>,
>(options: PreloadDbRouteOptions<Db, Queries, Params>): Promise<PreloadDbRouteResult<Queries>>;
export async function preloadDbRoute<
  Db extends AnyStartDb,
  Queries extends QueryMap,
  Params extends Record<string, string> = Record<string, string>,
>(
  db: Db,
  queries: DbRouteFragment<Db, Record<string, never>, Queries, Params>,
  options?: PreloadDbRoutePositionalOptions<Params>,
): Promise<PreloadDbRouteResult<Queries>>;
export async function preloadDbRoute<
  Db extends AnyStartDb,
  Queries extends QueryMap,
  Params extends Record<string, string> = Record<string, string>,
>(
  dbOrOptions: Db | PreloadDbRouteOptions<Db, Queries, Params>,
  queriesArg?: DbRouteFragment<Db, Record<string, never>, Queries, Params>,
  positionalOptions?: PreloadDbRoutePositionalOptions<Params>,
): Promise<PreloadDbRouteResult<Queries>> {
  const isObjectForm =
    queriesArg === undefined &&
    typeof dbOrOptions === "object" &&
    dbOrOptions !== null &&
    "db" in dbOrOptions &&
    "queries" in dbOrOptions;

  const db = isObjectForm
    ? (dbOrOptions as PreloadDbRouteOptions<Db, Queries, Params>).db
    : (dbOrOptions as Db);
  const queries = isObjectForm
    ? (dbOrOptions as PreloadDbRouteOptions<Db, Queries, Params>).queries
    : queriesArg!;
  const params =
    (isObjectForm
      ? (dbOrOptions as PreloadDbRouteOptions<Db, Queries, Params>).params
      : positionalOptions?.params) ?? ({} as Params);
  const snapshotMode = isObjectForm
    ? (dbOrOptions as PreloadDbRouteOptions<Db, Queries, Params>).snapshot
    : positionalOptions?.snapshot;
  const requireViews = isObjectForm
    ? (dbOrOptions as PreloadDbRouteOptions<Db, Queries, Params>).requireViews
    : positionalOptions?.requireViews;
  const signal = isObjectForm
    ? (dbOrOptions as PreloadDbRouteOptions<Db, Queries, Params>).signal
    : positionalOptions?.signal;

  throwIfAborted(signal);

  const stages = getRouteFragmentStages(queries);
  const data: Record<string, unknown> = {};

  for (const stage of stages) {
    throwIfAborted(signal);
    const stageQueries = stage({ params, q: db.q, data });
    const entries = await Promise.all(
      Object.entries(stageQueries).map(async ([name, spec]) => {
        if (isDbInfiniteQuerySpec<unknown, unknown>(spec)) {
          const infiniteSpec = spec as DbInfiniteQuerySpec<unknown, unknown>;
          await infiniteSpec.firstPage();
          return [name, infiniteSpec] as const;
        }
        if (requireViews && !spec.view) {
          throw new DbRouteError(`Route query "${name}" requires a view.`);
        }
        if (spec.metadata.preloadOnly) {
          await spec.execute();
          return undefined;
        }
        if (spec.metadata.deferred) {
          return [name, spec.execute()] as const;
        }
        return [name, await spec.execute()] as const;
      }),
    );
    throwIfAborted(signal);
    Object.assign(data, Object.fromEntries(entries.filter((entry) => entry !== undefined)));
  }

  throwIfAborted(signal);

  return {
    data: data as QueryData<Queries>,
    snapshot: dehydrateDb(db, { snapshot: snapshotMode ?? "confirmed-only" }),
  };
}

/** Alias of {@link dehydrateDb}. Captured in the route loader payload
 * so the client can seed its DB before rendering. */
export const dehydrateDbRoute = dehydrateDb;
/** Alias of {@link hydrateDb}. Apply a loader payload to a client DB
 * before the UI tree reads from it. */
export const hydrateDbRoute = hydrateDb;

/**
 * Discriminant identifying a serialized DB error class in
 * {@link DbServerFnErrorPayload}.
 */
export type DbServerFnErrorKind =
  | "DbAuthError"
  | "DbActionError"
  | "DbNotFoundError"
  | "DbRouteError"
  | "DbHydrationError"
  | "DbPreloadError"
  | "DbConflictError"
  | "DbOfflineError"
  | "Error";

/**
 * Structured JSON-serializable representation of a DB error for lossless
 * transport across TanStack Start server-function boundaries.
 */
export interface DbServerFnErrorPayload {
  readonly __tanstackStartDbError: true;
  readonly kind: DbServerFnErrorKind;
  readonly name: string;
  readonly message: string;
  readonly cause?: unknown;
  readonly stack?: string;
}

/** Type-guard for {@link DbServerFnErrorPayload}. */
export function isDbServerFnErrorPayload(value: unknown): value is DbServerFnErrorPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly __tanstackStartDbError?: unknown }).__tanstackStartDbError === true &&
    typeof (value as { readonly kind?: unknown }).kind === "string" &&
    typeof (value as { readonly message?: unknown }).message === "string"
  );
}

function serializeErrorCause(cause: unknown): unknown {
  if (cause === undefined) return undefined;
  if (cause instanceof Error) return serializeDbError(cause);
  return cause;
}

function deserializeErrorCause(cause: unknown): unknown {
  if (isDbServerFnErrorPayload(cause)) {
    return deserializeDbError(cause);
  }
  return cause;
}

/**
 * Serialize a DB error (or any thrown error value) into a JSON-safe
 * {@link DbServerFnErrorPayload} so it can cross TanStack Start server-function
 * boundaries without losing its error class or `cause`.
 */
export function serializeDbError(error: unknown): DbServerFnErrorPayload {
  let kind: DbServerFnErrorKind = "Error";
  if (error instanceof DbAuthError) {
    kind = "DbAuthError";
  } else if (error instanceof DbActionError) {
    kind = "DbActionError";
  } else if (error instanceof DbNotFoundError) {
    kind = "DbNotFoundError";
  } else if (error instanceof DbRouteError) {
    kind = "DbRouteError";
  } else if (error instanceof DbHydrationError) {
    kind = "DbHydrationError";
  } else if (error instanceof DbPreloadError) {
    kind = "DbPreloadError";
  } else if (error instanceof DbConflictError) {
    kind = "DbConflictError";
  } else if (error instanceof DbOfflineError) {
    kind = "DbOfflineError";
  }

  if (error instanceof Error) {
    const rawCause = (error as Error & { readonly cause?: unknown }).cause;
    const payload: {
      __tanstackStartDbError: true;
      kind: DbServerFnErrorKind;
      name: string;
      message: string;
      cause?: unknown;
      stack?: string;
    } = {
      __tanstackStartDbError: true,
      kind,
      name: error.name,
      message: error.message,
    };
    if (rawCause !== undefined) {
      payload.cause = serializeErrorCause(rawCause);
    }
    if (typeof error.stack === "string") {
      payload.stack = error.stack;
    }
    return payload;
  }

  return {
    __tanstackStartDbError: true,
    kind: "Error",
    name: "Error",
    message: typeof error === "string" ? error : String(error),
  };
}

/**
 * Reconstruct a typed DB error instance from a {@link DbServerFnErrorPayload}
 * produced by {@link serializeDbError}.
 */
export function deserializeDbError(payload: DbServerFnErrorPayload): Error {
  const cause = deserializeErrorCause(payload.cause);
  let error: Error;
  switch (payload.kind) {
    case "DbAuthError":
      error = new DbAuthError(payload.message, cause);
      break;
    case "DbActionError":
      error = new DbActionError(payload.message, cause);
      break;
    case "DbNotFoundError":
      error = new DbNotFoundError(payload.message, cause !== undefined ? { cause } : undefined);
      break;
    case "DbRouteError":
      error = new DbRouteError(payload.message, cause !== undefined ? { cause } : undefined);
      break;
    case "DbHydrationError":
      error = new DbHydrationError(payload.message, cause);
      break;
    case "DbPreloadError":
      error = new DbPreloadError(payload.message, cause);
      break;
    case "DbConflictError":
      error = new DbConflictError(payload.message, cause);
      break;
    case "DbOfflineError":
      error = new DbOfflineError(payload.message, cause);
      break;
    default: {
      error = new Error(payload.message, cause !== undefined ? { cause } : undefined);
      if (payload.name && payload.name !== "Error") {
        error.name = payload.name;
      }
      break;
    }
  }
  if (typeof payload.stack === "string") {
    error.stack = payload.stack;
  }
  return error;
}

type StandardSchemaInputOf<Schema extends StandardSchemaV1> =
  NonNullable<Schema["~standard"]["types"]> extends { readonly input: infer Input }
    ? Input
    : unknown;

type StandardSchemaOutputOf<Schema extends StandardSchemaV1> =
  NonNullable<Schema["~standard"]["types"]> extends { readonly output: infer Output }
    ? Output
    : unknown;

/**
 * Context passed into TanStack Start server-function handlers created by
 * {@link createDbServerHandler}, {@link createDbServerAction}, and
 * {@link createDbServerQuery}. Matches the `{ data, context, signal }` shape
 * used by both `@tanstack/react-start` and `@tanstack/solid-start`.
 */
export interface DbServerFnContext<Input = unknown, RequestContext = unknown> {
  readonly data: Input;
  readonly context?: RequestContext;
  readonly signal?: AbortSignal;
}

/**
 * Context passed to the `authorize` hook in {@link createDbServerHandler}.
 */
export interface DbServerAuthorizeContext<
  Db extends AnyStartDb,
  Input = unknown,
  RequestContext = unknown,
> {
  readonly db: Db;
  readonly input: Input;
  readonly context?: RequestContext;
  readonly signal?: AbortSignal;
}

/**
 * Context passed to the `handler` callback in {@link createDbServerHandler}.
 */
export interface DbServerHandlerExecutionContext<
  Db extends AnyStartDb,
  Input = unknown,
  RequestContext = unknown,
> {
  readonly db: Db;
  readonly input: Input;
  readonly q: Db["q"];
  readonly a: Db["a"];
  readonly collections: Db["collections"];
  readonly context?: RequestContext;
  readonly signal?: AbortSignal;
}

/**
 * Wrapper returned by {@link createDbServerHandler} when `includeSnapshot: true`.
 */
export interface DbServerHandlerSnapshotResult<Result> {
  readonly data: Result;
  readonly snapshot: DbSnapshot;
}

type DbServerHandlerReturn<Result, IncludeSnapshot extends boolean> = IncludeSnapshot extends true
  ? DbServerHandlerSnapshotResult<Result>
  : Result;

type DbServerDbSource<Db extends AnyStartDb, RequestContext = unknown> =
  | {
      readonly db: Db;
      readonly getDb?: undefined;
    }
  | {
      readonly db?: undefined;
      readonly getDb: (ctx: DbServerFnContext<unknown, RequestContext>) => Db | Promise<Db>;
    };

/**
 * Typed callable server-function handler compatible with TanStack Start's
 * `createServerFn(...).handler(fn)` as well as direct invocation in tests/RPCs.
 */
export type DbServerHandlerFn<Input, Result, RequestContext = unknown> = [Input] extends [
  undefined | void,
]
  ? (ctx?: DbServerFnContext<Input, RequestContext>) => Promise<Result>
  : (ctx: DbServerFnContext<Input, RequestContext>) => Promise<Result>;

/**
 * Input validator accepted by {@link createDbServerHandler}: either a
 * Standard Schema v1 object or a sync/async `(input) => parsed` function.
 */
export type DbServerInputValidator<RawInput = unknown, ParsedInput = RawInput> =
  | StandardSchemaV1<RawInput, ParsedInput>
  | ((input: RawInput) => ParsedInput | Promise<ParsedInput>);

function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "~standard" in value &&
    typeof (value as { readonly "~standard"?: unknown })["~standard"] === "object" &&
    (value as { readonly "~standard"?: unknown })["~standard"] !== null &&
    typeof (value as { readonly "~standard": { readonly validate?: unknown } })["~standard"]
      .validate === "function"
  );
}

interface InternalDbServerHandlerOptions {
  readonly db?: AnyStartDb;
  readonly getDb?: (ctx: DbServerFnContext<unknown, unknown>) => AnyStartDb | Promise<AnyStartDb>;
  readonly input?: DbServerInputValidator<unknown, unknown>;
  readonly authorize?: (
    ctx: DbServerAuthorizeContext<AnyStartDb, unknown, unknown>,
  ) => boolean | Promise<boolean>;
  readonly handler: (ctx: DbServerHandlerExecutionContext<AnyStartDb, unknown, unknown>) => unknown;
  readonly includeSnapshot?: boolean;
  readonly snapshot?: DbSnapshotMode;
}

function buildDbServerHandler(
  options: InternalDbServerHandlerOptions,
): (ctx?: unknown) => Promise<unknown> {
  return async (rawCtx?: unknown) => {
    const ctx = (rawCtx ?? { data: undefined }) as DbServerFnContext<unknown, unknown>;
    throwIfAborted(ctx.signal);

    const db = options.getDb ? await options.getDb(ctx) : options.db;
    if (!db) {
      throw new DbActionError(
        "Server handler requires either `db` or `getDb` to resolve a StartDb instance.",
      );
    }
    throwIfAborted(ctx.signal);

    let parsedInput: unknown = ctx.data;
    if (options.input) {
      if (isStandardSchema(options.input)) {
        const validation = await options.input["~standard"].validate(ctx.data);
        if (validation.issues) {
          throw new DbActionError(
            validation.issues.map((issue) => issue.message).join(", ") ||
              "Server handler input validation failed.",
            validation.issues,
          );
        }
        parsedInput = validation.value;
      } else {
        parsedInput = await options.input(ctx.data);
      }
      throwIfAborted(ctx.signal);
    }

    if (options.authorize) {
      const allowed = await options.authorize({
        db,
        input: parsedInput,
        context: ctx.context,
        signal: ctx.signal,
      });
      if (!allowed) {
        throw new DbAuthError("Server handler authorization failed.");
      }
      throwIfAborted(ctx.signal);
    }

    const result = await options.handler({
      db,
      input: parsedInput,
      q: db.q,
      a: db.a,
      collections: db.collections,
      context: ctx.context,
      signal: ctx.signal,
    });
    throwIfAborted(ctx.signal);

    if (options.includeSnapshot) {
      return {
        data: result,
        snapshot: dehydrateDb(db, { snapshot: options.snapshot ?? "confirmed-only" }),
      };
    }

    return result;
  };
}

/**
 * Wrap a server-side handler with a typed async signature. This is a
 * thin wrapper intended for tests, scripts, and environments that
 * already have a `StartDb` in scope. For production TanStack Start
 * routes, prefer `createServerFn(...).handler(createDbServerAction(...))` or
 * `createServerFn(...).handler(createDbServerQuery(...))`.
 */
export function createDbServerFn<Input, Result>(
  handler: (input: Input) => Result | Promise<Result>,
): (input: Input) => Promise<Result> {
  return async (input) => handler(input);
}

/**
 * Build a typed, framework-neutral TanStack Start server-function handler
 * compatible with both `@tanstack/react-start` and `@tanstack/solid-start`'s
 * `createServerFn(...).handler(...)`.
 *
 * Execution pipeline:
 * 1. Resolve a per-request `db` via `options.getDb(ctx)` (or `options.db`).
 * 2. Validate `ctx.data` via an optional Standard Schema v1 object or
 *    `(input) => parsed` validator (`options.input`).
 * 3. Run an optional `options.authorize({ db, input, context, signal })` gate
 *    (throwing {@link DbAuthError} if falsy).
 * 4. Execute `options.handler({ db, input, q, a, collections, context, signal })`.
 * 5. When `options.includeSnapshot` is `true`, return `{ data, snapshot }`
 *    using `"confirmed-only"` dehydration by default.
 *
 * Also retains the legacy single-function overload `createDbServerHandler(fn)`
 * for backward compatibility.
 */
export function createDbServerHandler<
  Db extends AnyStartDb,
  Schema extends StandardSchemaV1,
  Result,
  RequestContext = unknown,
  IncludeSnapshot extends boolean = false,
>(
  options: DbServerDbSource<Db, RequestContext> & {
    readonly input: Schema;
    readonly authorize?: (
      ctx: DbServerAuthorizeContext<Db, StandardSchemaOutputOf<Schema>, RequestContext>,
    ) => boolean | Promise<boolean>;
    readonly handler: (
      ctx: DbServerHandlerExecutionContext<Db, StandardSchemaOutputOf<Schema>, RequestContext>,
    ) => Result | Promise<Result>;
    readonly includeSnapshot?: IncludeSnapshot;
    readonly snapshot?: DbSnapshotMode;
  },
): DbServerHandlerFn<
  StandardSchemaInputOf<Schema>,
  DbServerHandlerReturn<Result, IncludeSnapshot>,
  RequestContext
>;
export function createDbServerHandler<
  Db extends AnyStartDb,
  Input,
  Result,
  ParsedInput = Input,
  RequestContext = unknown,
  IncludeSnapshot extends boolean = false,
>(
  options: DbServerDbSource<Db, RequestContext> & {
    readonly input: (input: Input) => ParsedInput | Promise<ParsedInput>;
    readonly authorize?: (
      ctx: DbServerAuthorizeContext<Db, ParsedInput, RequestContext>,
    ) => boolean | Promise<boolean>;
    readonly handler: (
      ctx: DbServerHandlerExecutionContext<Db, ParsedInput, RequestContext>,
    ) => Result | Promise<Result>;
    readonly includeSnapshot?: IncludeSnapshot;
    readonly snapshot?: DbSnapshotMode;
  },
): DbServerHandlerFn<Input, DbServerHandlerReturn<Result, IncludeSnapshot>, RequestContext>;
export function createDbServerHandler<
  Db extends AnyStartDb,
  Input = undefined,
  Result = unknown,
  RequestContext = unknown,
  IncludeSnapshot extends boolean = false,
>(
  options: DbServerDbSource<Db, RequestContext> & {
    readonly input?: undefined;
    readonly authorize?: (
      ctx: DbServerAuthorizeContext<Db, Input, RequestContext>,
    ) => boolean | Promise<boolean>;
    readonly handler: (
      ctx: DbServerHandlerExecutionContext<Db, Input, RequestContext>,
    ) => Result | Promise<Result>;
    readonly includeSnapshot?: IncludeSnapshot;
    readonly snapshot?: DbSnapshotMode;
  },
): DbServerHandlerFn<Input, DbServerHandlerReturn<Result, IncludeSnapshot>, RequestContext>;
export function createDbServerHandler<Input, Result>(
  handler: (input: Input) => Result | Promise<Result>,
): (input: Input) => Promise<Result>;
export function createDbServerHandler(
  optionsOrHandler: InternalDbServerHandlerOptions | ((input: unknown) => unknown),
): (ctx?: unknown) => Promise<unknown> {
  if (typeof optionsOrHandler === "function") {
    return createDbServerFn(optionsOrHandler);
  }
  return buildDbServerHandler(optionsOrHandler);
}

/**
 * Ergonomic wrapper around {@link createDbServerHandler} for mutating server
 * functions (`createServerFn({ method: "POST" }).handler(createDbServerAction(...))`).
 */
export function createDbServerAction<
  Db extends AnyStartDb,
  Schema extends StandardSchemaV1,
  Result,
  RequestContext = unknown,
  IncludeSnapshot extends boolean = false,
>(
  options: DbServerDbSource<Db, RequestContext> & {
    readonly input: Schema;
    readonly authorize?: (
      ctx: DbServerAuthorizeContext<Db, StandardSchemaOutputOf<Schema>, RequestContext>,
    ) => boolean | Promise<boolean>;
    readonly handler: (
      ctx: DbServerHandlerExecutionContext<Db, StandardSchemaOutputOf<Schema>, RequestContext>,
    ) => Result | Promise<Result>;
    readonly includeSnapshot?: IncludeSnapshot;
    readonly snapshot?: DbSnapshotMode;
  },
): DbServerHandlerFn<
  StandardSchemaInputOf<Schema>,
  DbServerHandlerReturn<Result, IncludeSnapshot>,
  RequestContext
>;
export function createDbServerAction<
  Db extends AnyStartDb,
  Input,
  Result,
  ParsedInput = Input,
  RequestContext = unknown,
  IncludeSnapshot extends boolean = false,
>(
  options: DbServerDbSource<Db, RequestContext> & {
    readonly input: (input: Input) => ParsedInput | Promise<ParsedInput>;
    readonly authorize?: (
      ctx: DbServerAuthorizeContext<Db, ParsedInput, RequestContext>,
    ) => boolean | Promise<boolean>;
    readonly handler: (
      ctx: DbServerHandlerExecutionContext<Db, ParsedInput, RequestContext>,
    ) => Result | Promise<Result>;
    readonly includeSnapshot?: IncludeSnapshot;
    readonly snapshot?: DbSnapshotMode;
  },
): DbServerHandlerFn<Input, DbServerHandlerReturn<Result, IncludeSnapshot>, RequestContext>;
export function createDbServerAction<
  Db extends AnyStartDb,
  Input = undefined,
  Result = unknown,
  RequestContext = unknown,
  IncludeSnapshot extends boolean = false,
>(
  options: DbServerDbSource<Db, RequestContext> & {
    readonly input?: undefined;
    readonly authorize?: (
      ctx: DbServerAuthorizeContext<Db, Input, RequestContext>,
    ) => boolean | Promise<boolean>;
    readonly handler: (
      ctx: DbServerHandlerExecutionContext<Db, Input, RequestContext>,
    ) => Result | Promise<Result>;
    readonly includeSnapshot?: IncludeSnapshot;
    readonly snapshot?: DbSnapshotMode;
  },
): DbServerHandlerFn<Input, DbServerHandlerReturn<Result, IncludeSnapshot>, RequestContext>;
export function createDbServerAction(
  options: InternalDbServerHandlerOptions,
): (ctx?: unknown) => Promise<unknown> {
  return buildDbServerHandler(options);
}

/**
 * Ergonomic wrapper around {@link createDbServerHandler} for read-only server
 * functions (`createServerFn({ method: "GET" }).handler(createDbServerQuery(...))`).
 */
export function createDbServerQuery<
  Db extends AnyStartDb,
  Schema extends StandardSchemaV1,
  Result,
  RequestContext = unknown,
  IncludeSnapshot extends boolean = false,
>(
  options: DbServerDbSource<Db, RequestContext> & {
    readonly input: Schema;
    readonly authorize?: (
      ctx: DbServerAuthorizeContext<Db, StandardSchemaOutputOf<Schema>, RequestContext>,
    ) => boolean | Promise<boolean>;
    readonly handler: (
      ctx: DbServerHandlerExecutionContext<Db, StandardSchemaOutputOf<Schema>, RequestContext>,
    ) => Result | Promise<Result>;
    readonly includeSnapshot?: IncludeSnapshot;
    readonly snapshot?: DbSnapshotMode;
  },
): DbServerHandlerFn<
  StandardSchemaInputOf<Schema>,
  DbServerHandlerReturn<Result, IncludeSnapshot>,
  RequestContext
>;
export function createDbServerQuery<
  Db extends AnyStartDb,
  Input,
  Result,
  ParsedInput = Input,
  RequestContext = unknown,
  IncludeSnapshot extends boolean = false,
>(
  options: DbServerDbSource<Db, RequestContext> & {
    readonly input: (input: Input) => ParsedInput | Promise<ParsedInput>;
    readonly authorize?: (
      ctx: DbServerAuthorizeContext<Db, ParsedInput, RequestContext>,
    ) => boolean | Promise<boolean>;
    readonly handler: (
      ctx: DbServerHandlerExecutionContext<Db, ParsedInput, RequestContext>,
    ) => Result | Promise<Result>;
    readonly includeSnapshot?: IncludeSnapshot;
    readonly snapshot?: DbSnapshotMode;
  },
): DbServerHandlerFn<Input, DbServerHandlerReturn<Result, IncludeSnapshot>, RequestContext>;
export function createDbServerQuery<
  Db extends AnyStartDb,
  Input = undefined,
  Result = unknown,
  RequestContext = unknown,
  IncludeSnapshot extends boolean = false,
>(
  options: DbServerDbSource<Db, RequestContext> & {
    readonly input?: undefined;
    readonly authorize?: (
      ctx: DbServerAuthorizeContext<Db, Input, RequestContext>,
    ) => boolean | Promise<boolean>;
    readonly handler: (
      ctx: DbServerHandlerExecutionContext<Db, Input, RequestContext>,
    ) => Result | Promise<Result>;
    readonly includeSnapshot?: IncludeSnapshot;
    readonly snapshot?: DbSnapshotMode;
  },
): DbServerHandlerFn<Input, DbServerHandlerReturn<Result, IncludeSnapshot>, RequestContext>;
export function createDbServerQuery(
  options: InternalDbServerHandlerOptions,
): (ctx?: unknown) => Promise<unknown> {
  return buildDbServerHandler(options);
}
