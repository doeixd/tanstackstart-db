import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { emptyStatus, type AnyStartDb, type DbStatus } from "../route-core.ts";

export const DbContext = createContext<unknown>(undefined);
export const DbStatusContext = createContext<DbStatus | undefined>(undefined);

/**
 * Provide a {@link StartDb} to the React tree. Wrap your root layout
 * (or any subtree that needs `useDb()`) with `<DbProvider db={db}>`.
 * An optional `status` value can be passed to override the value
 * surfaced by `useDbStatus` (otherwise the route builder's status
 * wins).
 *
 * @typeParam Db - the DB type, inferred from `props.db`.
 */
export function DbProvider<Db>(props: {
  readonly db: Db;
  readonly status?: DbStatus;
  readonly children?: ReactNode;
}): ReactNode {
  const children =
    props.status === undefined
      ? props.children
      : createElement(DbStatusContext.Provider, { value: props.status }, props.children);
  return createElement(DbContext.Provider, { value: props.db }, children);
}

/**
 * Read the {@link StartDb} from the nearest {@link DbProvider} (or
 * from the explicit `db` argument, if you prefer to bind a DB
 * directly to a hook). Throws if no DB is reachable.
 *
 * @typeParam Db - the DB type. Inferred from the explicit `db`
 *   argument, or from the provider's value.
 */
export function useDb<Db extends AnyStartDb = AnyStartDb>(db?: Db): Db {
  const context = useContext(DbContext);
  const resolved = db ?? (context as Db | undefined);
  if (!resolved) {
    throw new Error("useDb() requires a DbProvider or an explicit db argument.");
  }
  return resolved as Db;
}

function useDbTrackerSubscription(db: AnyStartDb): void {
  const versionRef = useMemo(() => ({ current: 0 }), [db]);
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      db.subscribe(() => {
        versionRef.current += 1;
        onStoreChange();
      }),
    [db, versionRef],
  );
  const getSnapshot = useCallback(() => versionRef.current, [versionRef]);
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Read the typed `collections` map from a {@link StartDb}. The
 * returned object is the same as `useDb(db).collections`.
 *
 * @typeParam Db - the DB type, inferred from `db` or the provider.
 */
export const useDbCollections = <Db extends AnyStartDb = AnyStartDb>(db?: Db) =>
  useDb(db).collections;

/**
 * Read the {@link PendingApi} from the current {@link StartDb}, subscribing
 * the component to pending-state transitions.
 *
 * @typeParam Db - the DB type, inferred from `db` or the provider.
 */
export function useDbPending<Db extends AnyStartDb = AnyStartDb>(db?: Db): Db["pending"] {
  const resolved = useDb(db);
  useDbTrackerSubscription(resolved);
  return resolved.pending;
}

/**
 * Read the current {@link DbStatus}. If no route builder is bound
 * to the current context, the empty status is returned.
 */
export const useDbStatus = (): DbStatus => useContext(DbStatusContext) ?? emptyStatus;

/**
 * Read the {@link SubmissionsApi} from the current {@link StartDb},
 * subscribing the component to submission lifecycle updates.
 *
 * @typeParam Db - the DB type, inferred from `db` or the provider.
 */
export function useDbSubmissions<Db extends AnyStartDb = AnyStartDb>(db?: Db): Db["submissions"] {
  const resolved = useDb(db);
  useDbTrackerSubscription(resolved);
  return resolved.submissions;
}
