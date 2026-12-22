import { createOptimisticCache, type OptimisticCache } from "./cache.ts";
import type { DbCollections } from "./collection.ts";
import { DbActionError, DbAuthError, isDbActionError } from "./errors.ts";
import type { StandardSchemaResult, StandardSchemaV1 } from "./schema.ts";
import {
  awaitTransactionSettled,
  createDbActionSubmission,
  type DbActionSubmission,
} from "./transaction.ts";
import { createOptimisticAction, type Transaction } from "@tanstack/db";

export { DbActionError, isDbActionError };

type StandardSchemaOutput<Schema extends StandardSchemaV1> =
  NonNullable<Schema["~standard"]["types"]> extends { readonly output: infer Output }
    ? Output
    : unknown;

/**
 * Input validator accepted by {@link ActionDefinition.input} and
 * {@link DbAction.input}: either a `(input) => input` validator function or a
 * Standard Schema v1 object (Zod, Valibot, ArkType, `passthrough()`, etc.).
 */
export type ActionInputValidator<Input> =
  | ((input: Input) => Input)
  | StandardSchemaV1<unknown, Input>;

/**
 * The context passed to every action lifecycle hook (`optimistic`, `run`,
 * `invalidate`, `authorize`, `onSuccess`, `onError`, `onSettled`).
 *
 * - `input` is the parsed input, after the `input` validator ran.
 * - `cache` is the {@link OptimisticCache} for memory-adapter entities.
 *   Native collection mutations should go through `db.collections.*.update(...)`
 *   instead of `cache`, so the underlying TanStack DB transaction can be
 *   surfaced on the submission.
 * - `setTransaction` should be called by the `run` callback when it
 *   produces a TanStack DB transaction, so the submission's `transaction`
 *   field can reflect it.
 *
 * @typeParam Input - the action's parsed input type.
 */
export interface ActionHookErrorInfo {
  readonly hook: "onSuccess" | "onError" | "onSettled";
  readonly actionName?: string;
}

export type ActionHookErrorHandler = (error: unknown, info: ActionHookErrorInfo) => void;

export interface ActionCallOptions {
  readonly signal?: AbortSignal;
}

export interface ActionContext<Input> {
  readonly input: Input;
  readonly cache: OptimisticCache;
  readonly signal?: AbortSignal;
  setTransaction(transaction: Transaction | undefined): void;
}

/**
 * A composable action definition. Pass one to `createAction(...)` to obtain
 * a callable {@link DbAction}. Every field is optional except `run`.
 *
 * @typeParam Input - the action input type. Inferred from the validator or
 *   the `run` callback.
 * @typeParam Result - the action result type. Inferred from the `run`
 *   callback.
 *
 * @example
 * ```ts
 * const likePost: ActionDefinition<{ postId: string }, number> = {
 *   authorize: ({ input }) => input.postId.startsWith("post_"),
 *   run: ({ input, setTransaction }) => {
 *     const result = db.collections.post.update(input.postId, (current) => ({
 *       ...current,
 *       likes: current.likes + 1,
 *     }));
 *     setTransaction(result.transaction);
 *     return result.value.likes;
 *   },
 *   onSuccess: (likes) => console.log("likes is now", likes),
 * };
 * ```
 */
export interface ActionDefinition<Input, Result> {
  /** Optional input validator. Accepts either a `(input) => input` function
   * or a Standard Schema v1 object (`StandardSchemaV1`). */
  readonly input?: ActionInputValidator<Input>;
  /** Optional list of queries affected by this action. Used by the route
   * builder to mark dependent specs as pending while the action runs. */
  readonly affects?: (context: ActionContext<Input> & { readonly q: unknown }) => unknown;
  /** Optional optimistic overlay for native collections. Runs synchronously
   * inside the TanStack DB transaction. */
  readonly optimistic?: (context: ActionContext<Input>) => void;
  /** Optional optimistic overlay for the memory adapter. Use this when you
   * want optimistic state to fall back to the in-memory cache on
   * `localOnlyCollectionOptions`-backed entities. */
  readonly optimisticLocal?: (context: ActionContext<Input>) => void;
  /** The action's main work. May be async. */
  readonly run: (context: ActionContext<Input>) => Result | Promise<Result>;
  /** Optional post-success invalidation hook. */
  readonly invalidate?: (context: ActionContext<Input>) => unknown;
  /** Optional authorization gate. Returning `false` (or a promise
   * resolving to `false`) throws a {@link DbAuthError} (a subclass of
   * {@link DbActionError}). */
  readonly authorize?: (context: ActionContext<Input>) => boolean | Promise<boolean>;
  /** Optional post-success hook. Receives the resolved result. */
  readonly onSuccess?: (result: Result, context: ActionContext<Input>) => void | Promise<void>;
  /** Optional post-error hook. Receives the thrown error. */
  readonly onError?: (error: unknown, context: ActionContext<Input>) => void | Promise<void>;
  /** Optional post-settled hook. Runs after `onSuccess` or `onError`. */
  readonly onSettled?: (context: ActionContext<Input>) => void | Promise<void>;
  /** Optional error reporter for errors thrown inside `onSuccess`, `onError`,
   * or `onSettled`. Never corrupts the action's own `result` promise. */
  readonly onHookError?: ActionHookErrorHandler;
}

/**
 * A submission record stored in {@link ActionTracker.submissions}. Extends
 * {@link DbActionSubmission} with internal timing and metadata used by
 * `db.pending` and `db.submissions`.
 *
 * @typeParam Input - the action input type.
 * @typeParam Result - the action result type.
 */
export interface Submission<Input = unknown, Result = unknown> extends DbActionSubmission<
  Input,
  Result
> {
  readonly startedAt: number;
  readonly actionName?: string;
  affected?: unknown;
  completedAt?: number;
  error?: unknown;
}

/**
 * A registry of live-query loading predicates. Each registered predicate
 * reports whether its native collection is still loading its first result.
 * `pending.query(name)` returns `true` while any registered predicate whose
 * key includes `name` reports `true`.
 */
export interface LiveQueryTracker {
  /** Register a loading predicate for a query key. Returns an unregister
   * function the caller must invoke when the subscription tears down. */
  register(key: ReadonlyArray<unknown>, isLoading: () => boolean): () => void;
  /** `true` if any registered predicate whose key includes `name` is
   * currently loading. */
  isLoading(name: string): boolean;
  /** The total number of registered predicates across all keys. */
  size(): number;
  /** Notify subscribers that a registered query's loading state changed. */
  notify?: () => void;
}

export interface ActionTrackerOptions {
  readonly maxSubmissionsPerAction?: number;
  readonly onHookError?: ActionHookErrorHandler;
}

export const DEFAULT_MAX_SUBMISSIONS_PER_ACTION = 50;

/**
 * The internal tracker that backs `db.pending` and `db.submissions`. Holds
 * the in-flight submission set, the per-action-name submission history,
 * the {@link LiveQueryTracker} registry, and a change subscription hook for
 * reactive UI adapters (React & Solid 2.0).
 */
export interface ActionTracker {
  readonly pending: Set<Submission>;
  readonly submissions: Map<string, Submission[]>;
  readonly liveQueries: LiveQueryTracker;
  readonly maxSubmissionsPerAction?: number;
  readonly onHookError?: ActionHookErrorHandler;
  /** Subscribe to any change in pending submissions, submission history, or
   * registered live-query loading state. */
  subscribe(listener: () => void): () => void;
  /** Notify all registered listeners of a state change. */
  notify(): void;
}

/**
 * Create a fresh {@link ActionTracker}. Used internally by
 * `createStartDb(...)`; tests can also use this to drive `db.pending` and
 * `db.submissions` against hand-built submissions.
 */
export function createActionTracker(options: ActionTrackerOptions = {}): ActionTracker {
  const maxSubmissionsPerAction =
    options.maxSubmissionsPerAction ?? DEFAULT_MAX_SUBMISSIONS_PER_ACTION;
  const registry = new Map<ReadonlyArray<unknown>, Set<() => boolean>>();
  const listeners = new Set<() => void>();
  let predicateCount = 0;

  const notify = (): void => {
    for (const listener of Array.from(listeners)) {
      listener();
    }
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const liveQueries: LiveQueryTracker = {
    register: (key, isLoading) => {
      let set = registry.get(key);
      if (!set) {
        set = new Set();
        registry.set(key, set);
      }
      set.add(isLoading);
      predicateCount += 1;
      notify();
      return () => {
        if (set && set.delete(isLoading)) {
          predicateCount -= 1;
          if (set.size === 0) {
            registry.delete(key);
          }
          notify();
        }
      };
    },
    isLoading: (name) => {
      for (const [key, set] of registry) {
        if (!key.includes(name)) continue;
        for (const isLoading of set) {
          if (isLoading()) return true;
        }
      }
      return false;
    },
    size: () => predicateCount,
    notify,
  };
  return {
    pending: new Set(),
    submissions: new Map(),
    liveQueries,
    maxSubmissionsPerAction,
    onHookError: options.onHookError,
    subscribe,
    notify,
  };
}

/**
 * A composable, callable action. The function call returns a
 * {@link DbActionSubmission} immediately and runs the action asynchronously.
 * The chainable methods (`.with(...)`, `.affects(...)`, `.optimistic(...)`,
 * etc.) return a new action with the additional field set, leaving the
 * original untouched.
 *
 * @typeParam Input - the action input type. Defaults to `void` for actions
 *   that take no input.
 * @typeParam Result - the action result type. Defaults to `void`.
 *
 * @example
 * ```ts
 * const likePost = createAction(
 *   {
 *     run: ({ input, setTransaction }) => {
 *       const result = db.collections.post.update(input.postId, (current) => ({
 *         ...current,
 *         likes: current.likes + 1,
 *       }));
 *       setTransaction(result.transaction);
 *       return result.value;
 *     },
 *   },
 *   { collections: db.collections, tracker: db.tracker, name: "post.like" },
 * );
 *
 * const submission = likePost({ postId: "post_1" });
 * await submission.persisted;
 * ```
 */
export interface DbAction<Input = void, Result = void> {
  (input: Input, options?: ActionCallOptions): DbActionSubmission<Input, Result>;
  /** The stable action name (e.g. `"post.like"`). Set by the route
   * builder or by `__setActionName(...)`. */
  readonly actionName?: string;
  __setActionName(name: string): void;
  /** Bind a subset of the input. Returns a new action whose required input
   * is the keys of `Input` minus the bound keys. */
  with<Bound extends Partial<Input>>(input: Bound): DbAction<Omit<Input, keyof Bound>, Result>;
  /** Merge additional {@link ActionDefinition} fields into a new action. */
  extend(extension: Partial<ActionDefinition<Input, Result>>): DbAction<Input, Result>;
  /** Replace the input validator. Accepts a Standard Schema v1 object or a
   * `(input) => input` validator function. The new validator's output type
   * becomes the new action's `Input`. */
  input<Schema extends StandardSchemaV1>(
    schema: Schema,
  ): DbAction<StandardSchemaOutput<Schema>, Result>;
  input<NextInput>(validator: (input: NextInput) => NextInput): DbAction<NextInput, Result>;
  /** Set the `affects` factory. */
  affects(
    factory: NonNullable<ActionDefinition<Input, Result>["affects"]>,
  ): DbAction<Input, Result>;
  /** Set the `optimistic` overlay. */
  optimistic(
    handler: NonNullable<ActionDefinition<Input, Result>["optimistic"]>,
  ): DbAction<Input, Result>;
  /** Reserved for future view-typed return narrowing. Currently returns
   * the same action. */
  returns<View>(_view: View): DbAction<Input, Result>;
  /** Set the `invalidate` hook. */
  invalidate(
    factory: NonNullable<ActionDefinition<Input, Result>["invalidate"]>,
  ): DbAction<Input, Result>;
  /** Set the `authorize` gate. */
  authorize(
    handler: NonNullable<ActionDefinition<Input, Result>["authorize"]>,
  ): DbAction<Input, Result>;
  /** Set the `onSuccess` hook. */
  onSuccess(
    handler: NonNullable<ActionDefinition<Input, Result>["onSuccess"]>,
  ): DbAction<Input, Result>;
  /** Set the `onError` hook. */
  onError(
    handler: NonNullable<ActionDefinition<Input, Result>["onError"]>,
  ): DbAction<Input, Result>;
  /** Set the `onSettled` hook. */
  onSettled(
    handler: NonNullable<ActionDefinition<Input, Result>["onSettled"]>,
  ): DbAction<Input, Result>;
}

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

function isPromiseLike<Value>(value: unknown): value is PromiseLike<Value> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

function unwrapStandardSchemaResult<Input>(result: StandardSchemaResult<Input>): Input {
  if (result.issues) {
    throw new Error(
      result.issues.map((issue) => issue.message).join(", ") || "Action input validation failed.",
    );
  }
  return result.value;
}

type InputValidationOutcome<Input> =
  | { readonly kind: "sync"; readonly value: Input }
  | { readonly kind: "async"; readonly promise: Promise<Input> }
  | { readonly kind: "error"; readonly error: unknown };

function validateActionInput<Input>(
  validator: ActionInputValidator<Input> | undefined,
  mergedInput: Input,
): InputValidationOutcome<Input> {
  if (!validator) {
    return { kind: "sync", value: mergedInput };
  }
  try {
    if (isStandardSchema(validator)) {
      const result = validator["~standard"].validate(mergedInput);
      if (isPromiseLike<StandardSchemaResult<unknown>>(result)) {
        const promise = Promise.resolve(result).then((resolved) =>
          unwrapStandardSchemaResult(resolved as StandardSchemaResult<Input>),
        );
        // Prevent unhandled rejection warnings before `run()` awaits `promise`.
        void promise.catch(() => {});
        return { kind: "async", promise };
      }
      return {
        kind: "sync",
        value: unwrapStandardSchemaResult(result as StandardSchemaResult<Input>),
      };
    }
    return { kind: "sync", value: validator(mergedInput) };
  } catch (error) {
    return { kind: "error", error };
  }
}

function getAbortError(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw getAbortError(signal);
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(getAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(getAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createAction<Input, Result>(
  definition: ActionDefinition<Input, Result>,
  options: {
    readonly collections: DbCollections;
    readonly tracker: ActionTracker;
    name?: string;
    readonly boundInput?: Partial<Input>;
    readonly q?: unknown;
    readonly onHookError?: ActionHookErrorHandler;
  },
): DbAction<Input, Result> {
  const invoke = (
    providedInput: Input,
    callOptions?: ActionCallOptions,
  ): DbActionSubmission<Input, Result> => {
    const signal = callOptions?.signal;
    const mergedInput =
      options.boundInput === undefined
        ? providedInput
        : ({
            ...options.boundInput,
            ...(typeof providedInput === "object" && providedInput !== null ? providedInput : {}),
          } as Input);
    const inputValidation = validateActionInput(definition.input, mergedInput);
    let parsedInput: Input = inputValidation.kind === "sync" ? inputValidation.value : mergedInput;
    const cache = createOptimisticCache(options.collections);
    let transaction: Transaction | undefined;
    const context: ActionContext<Input> = {
      get input() {
        return parsedInput;
      },
      cache,
      signal,
      setTransaction: (nextTransaction) => {
        transaction = nextTransaction;
      },
    };
    let submissionAffected =
      !signal?.aborted && inputValidation.kind === "sync"
        ? definition.affects?.({
            ...context,
            q: options.q,
          })
        : undefined;
    const startedAt = Date.now();
    let submissionCompletedAt: number | undefined;
    let submissionError: unknown;
    let rolledBack = false;

    const rollbackOnce = (): void => {
      if (rolledBack) return;
      rolledBack = true;
      cache.rollback();
    };

    const reportHookError = (hook: ActionHookErrorInfo["hook"], hookError: unknown): void => {
      const handler = definition.onHookError ?? options.onHookError ?? options.tracker.onHookError;
      handler?.(hookError, { hook, actionName: options.name });
    };

    const wrapActionError = (error: unknown): unknown => {
      if (signal?.aborted && error === getAbortError(signal)) {
        return error;
      }
      return error instanceof DbActionError ? error : new DbActionError("Action failed.", error);
    };

    let submission: Submission<Input, Result>;
    const executeRun = async (acceptMutations?: () => void): Promise<Result> => {
      try {
        throwIfAborted(signal);
        const result = await raceWithAbort(Promise.resolve(definition.run(context)), signal);
        throwIfAborted(signal);
        if (definition.invalidate) {
          await raceWithAbort(Promise.resolve(definition.invalidate(context)), signal);
        }
        throwIfAborted(signal);
        acceptMutations?.();
        cache.commit();
        return result;
      } catch (error) {
        rollbackOnce();
        throw wrapActionError(error);
      }
    };

    const dbSubmission = createDbActionSubmission<Input, Result>({
      input: parsedInput,
      getTransaction: () => transaction,
      run: async () => {
        try {
          throwIfAborted(signal);
          if (inputValidation.kind === "error") {
            throw inputValidation.error;
          }
          if (inputValidation.kind === "async") {
            parsedInput = await raceWithAbort(inputValidation.promise, signal);
            throwIfAborted(signal);
            if (definition.affects) {
              submissionAffected = definition.affects({
                ...context,
                q: options.q,
              });
            }
          }
          if (definition.authorize) {
            const allowed = await raceWithAbort(
              Promise.resolve(definition.authorize(context)),
              signal,
            );
            throwIfAborted(signal);
            if (!allowed) {
              throw new DbAuthError("Action authorization failed.");
            }
          }
          if (
            hasNativeCollection(options.collections) &&
            (definition.optimistic || definition.optimisticLocal)
          ) {
            let result: Result | undefined;
            const mutate = createOptimisticAction<Input>({
              onMutate: () => {
                definition.optimistic?.(context);
                definition.optimisticLocal?.(context);
              },
              mutationFn: async (_input, { transaction: nativeTransaction }) => {
                result = await executeRun(() =>
                  acceptNativeMutations(options.collections, nativeTransaction),
                );
              },
            });
            const nativeTransaction = mutate(parsedInput);
            context.setTransaction(nativeTransaction);
            await awaitTransactionSettled(nativeTransaction);
            return result as Result;
          }
          definition.optimistic?.(context);
          definition.optimisticLocal?.(context);
          return await executeRun();
        } catch (error) {
          rollbackOnce();
          throw wrapActionError(error);
        }
      },
      onSuccess: async (result) => {
        if (!definition.onSuccess) return;
        try {
          await definition.onSuccess(result, context);
        } catch (hookError) {
          reportHookError("onSuccess", hookError);
        }
      },
      onError: async (error) => {
        submissionError = error;
        options.tracker.notify();
        if (!definition.onError) return;
        try {
          await definition.onError(error, context);
        } catch (hookError) {
          reportHookError("onError", hookError);
        }
      },
      onSettled: async () => {
        submissionCompletedAt = Date.now();
        options.tracker.pending.delete(submission);
        options.tracker.notify();
        if (!definition.onSettled) return;
        try {
          await definition.onSettled(context);
        } catch (hookError) {
          reportHookError("onSettled", hookError);
        }
      },
    });

    submission = Object.defineProperties(dbSubmission, {
      startedAt: { value: startedAt, enumerable: true },
      actionName: { value: options.name, enumerable: true },
      affected: {
        get: () => submissionAffected,
        set: (value: unknown) => {
          submissionAffected = value;
        },
        enumerable: true,
      },
      completedAt: {
        get: () => submissionCompletedAt,
        enumerable: true,
      },
      error: {
        get: () => submissionError,
        enumerable: true,
      },
    }) as Submission<Input, Result>;

    options.tracker.pending.add(submission);
    if (options.name) {
      const maxSubmissions =
        options.tracker.maxSubmissionsPerAction ?? DEFAULT_MAX_SUBMISSIONS_PER_ACTION;
      if (maxSubmissions > 0) {
        const submissions = options.tracker.submissions.get(options.name) ?? [];
        submissions.push(submission);
        if (submissions.length > maxSubmissions) {
          submissions.splice(0, submissions.length - maxSubmissions);
        }
        options.tracker.submissions.set(options.name, submissions);
      }
    }
    options.tracker.notify();

    return dbSubmission;
  };

  const derive = <NextInput, NextResult>(
    nextDefinition: ActionDefinition<NextInput, NextResult>,
    extra: { readonly boundInput?: Partial<NextInput> } = {},
  ) =>
    createAction(nextDefinition, {
      collections: options.collections,
      tracker: options.tracker,
      name: options.name,
      boundInput: options.boundInput as Partial<NextInput> | undefined,
      q: options.q,
      onHookError: options.onHookError,
      ...extra,
    });

  const action = Object.assign(invoke, {
    __setActionName: (name: string) => {
      options.name = name;
    },
    with: <Bound extends Partial<Input>>(input: Bound) =>
      derive(definition, {
        boundInput: { ...options.boundInput, ...input },
      }) as unknown as DbAction<Omit<Input, keyof Bound>, Result>,
    extend: (extension: Partial<ActionDefinition<Input, Result>>) =>
      derive({ ...definition, ...extension }),
    input: <NextInput>(validator: ActionInputValidator<NextInput>) =>
      derive({ ...definition, input: validator } as unknown as ActionDefinition<NextInput, Result>),
    affects: (affects: NonNullable<ActionDefinition<Input, Result>["affects"]>) =>
      derive({ ...definition, affects }),
    optimistic: (optimistic: NonNullable<ActionDefinition<Input, Result>["optimistic"]>) =>
      derive({ ...definition, optimistic }),
    returns: <View>(_view: View) => derive(definition),
    invalidate: (invalidate: NonNullable<ActionDefinition<Input, Result>["invalidate"]>) =>
      derive({ ...definition, invalidate }),
    authorize: (authorize: NonNullable<ActionDefinition<Input, Result>["authorize"]>) =>
      derive({ ...definition, authorize }),
    onSuccess: (onSuccess: NonNullable<ActionDefinition<Input, Result>["onSuccess"]>) =>
      derive({ ...definition, onSuccess }),
    onError: (onError: NonNullable<ActionDefinition<Input, Result>["onError"]>) =>
      derive({ ...definition, onError }),
    onSettled: (onSettled: NonNullable<ActionDefinition<Input, Result>["onSettled"]>) =>
      derive({ ...definition, onSettled }),
  }) as unknown as DbAction<Input, Result>;
  Object.defineProperty(action, "actionName", {
    get: () => options.name,
  });
  return action;
}

function hasNativeCollection(collections: DbCollections): boolean {
  return Object.values(collections).some((collection) => collection.engine);
}

function acceptNativeMutations(collections: DbCollections, transaction: Transaction): void {
  const mutations = Array.isArray(transaction.mutations) ? transaction.mutations : [];
  const touchedCollections = new Set<object>();
  for (const mutation of mutations) {
    if (
      mutation &&
      typeof mutation === "object" &&
      "collection" in mutation &&
      mutation.collection
    ) {
      touchedCollections.add(mutation.collection as object);
    }
  }
  const hasScopedTargets = touchedCollections.size > 0;
  const accepted = new Set<object>();
  for (const collection of Object.values(collections)) {
    const engine = collection.engine;
    if (!engine || accepted.has(engine)) continue;
    if (hasScopedTargets && !touchedCollections.has(engine)) continue;
    accepted.add(engine);
    const acceptMutations = (
      engine.utils as { acceptMutations?: (transaction: Transaction) => void }
    ).acceptMutations;
    acceptMutations?.(transaction);
  }
}

export type InferDbActionInput<Action extends DbAction<any, any>> =
  Action extends DbAction<infer Input, any> ? Input : never;

export type InferDbActionResult<Action extends DbAction<any, any>> =
  Action extends DbAction<any, infer Result> ? Result : never;
