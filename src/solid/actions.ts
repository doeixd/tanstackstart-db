import { createMemo, createSignal, getOwner, onCleanup, type Accessor } from "solid-js";
import type { DbAction } from "../action.ts";

/**
 * UI lifecycle status tracked by {@link createDbAction}.
 */
export type DbActionStatus = "idle" | "pending" | "success" | "error";

/**
 * Reactive SolidJS 2.0 handle for invoking a {@link DbAction} and observing
 * its latest submission, status, result, and error.
 *
 * @typeParam Input - the action's input type.
 * @typeParam Result - the action's result type.
 */
export interface SolidDbActionRunner<Input, Result> {
  readonly pending: Accessor<boolean>;
  readonly status: Accessor<DbActionStatus>;
  readonly result: Accessor<Result | undefined>;
  readonly latest: Accessor<ReturnType<DbAction<Input, Result>> | undefined>;
  readonly error: Accessor<unknown>;
  run(input: Input): ReturnType<DbAction<Input, Result>>;
  reset(): void;
}

/**
 * Wrap a {@link DbAction} for SolidJS 2.0 components. Calling `run(input)`
 * returns the underlying {@link DbActionSubmission} immediately while tracking
 * `pending`, `status`, `result`, `latest`, and `error` reactively.
 *
 * Guards against out-of-order completions and post-disposal updates via a
 * monotonic run counter and owner cleanup.
 *
 * @typeParam Input - the action's input type, inferred from `action`.
 * @typeParam Result - the action's result type, inferred from `action`.
 */
export function createDbAction<Input, Result>(
  action: DbAction<Input, Result>,
): SolidDbActionRunner<Input, Result> {
  type ActionSubmission = ReturnType<DbAction<Input, Result>>;

  const [status, setStatus] = createSignal<DbActionStatus>("idle");
  const [result, setResult] = createSignal<Result | undefined>(undefined);
  const [latest, setLatest] = createSignal<ActionSubmission | undefined>(undefined);
  const [error, setError] = createSignal<unknown>(undefined);
  const pending = createMemo(() => status() === "pending");

  let disposed = false;
  let runId = 0;

  if (getOwner()) {
    onCleanup(() => {
      disposed = true;
    });
  }

  const run = (input: Input): ActionSubmission => {
    const currentRunId = ++runId;
    let submission: ActionSubmission;
    try {
      submission = action(input);
    } catch (nextError) {
      if (!disposed && runId === currentRunId) {
        setError(() => nextError);
        setStatus("error");
      }
      throw nextError;
    }

    if (!disposed && runId === currentRunId) {
      setLatest(() => submission);
      setError(() => undefined);
      setStatus("pending");
    }

    const promise: PromiseLike<Result> = submission.result ?? submission;
    void Promise.resolve(promise).then(
      (value) => {
        if (disposed || runId !== currentRunId) return;
        setResult(() => value);
        setStatus("success");
      },
      (nextError: unknown) => {
        if (disposed || runId !== currentRunId) return;
        setError(() => nextError);
        setStatus("error");
      },
    );

    return submission;
  };

  const reset = (): void => {
    if (disposed) return;
    runId += 1;
    setStatus("idle");
    setResult(() => undefined);
    setLatest(() => undefined);
    setError(() => undefined);
  };

  return {
    pending,
    status,
    result,
    latest,
    error,
    run,
    reset,
  };
}
