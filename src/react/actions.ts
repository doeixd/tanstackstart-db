import { useCallback, useEffect, useRef, useState } from "react";
import type { DbAction } from "../action.ts";

export interface DbActionRunner<Input, Result> {
  readonly pending: boolean;
  readonly latest: ReturnType<DbAction<Input, Result>> | undefined;
  readonly error: unknown;
  run(input: Input): ReturnType<DbAction<Input, Result>>;
}

/**
 * Wrap a {@link DbAction} for component use. The underlying action still
 * returns its normal submission immediately; the hook just tracks the latest
 * submission, pending state, and error for this component.
 */
export function useDbAction<Input, Result>(
  action: DbAction<Input, Result>,
): DbActionRunner<Input, Result> {
  const [latest, setLatest] = useState<ReturnType<DbAction<Input, Result>> | undefined>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const mountedRef = useRef(true);
  const runIdRef = useRef(0);
  useEffect(() => {
    // Reset to `true` on effect setup so React 18/19 `<StrictMode>`
    // simulated unmount -> remount cycles keep state updates working.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const run = useCallback(
    (input: Input) => {
      const runId = runIdRef.current + 1;
      runIdRef.current = runId;
      let submission: ReturnType<DbAction<Input, Result>>;
      try {
        submission = action(input) as ReturnType<DbAction<Input, Result>>;
      } catch (nextError) {
        setError(nextError);
        setPending(false);
        throw nextError;
      }
      setLatest(submission);
      setPending(true);
      setError(undefined);
      void (submission as unknown as Promise<Result>).then(
        () => {
          if (!mountedRef.current || runIdRef.current !== runId) return;
          setPending(false);
        },
        (nextError: unknown) => {
          if (!mountedRef.current || runIdRef.current !== runId) return;
          setError(nextError);
          setPending(false);
        },
      );
      return submission;
    },
    [action],
  );
  return {
    pending,
    latest,
    error,
    run,
  };
}
