import { isServer } from "@solidjs/web";
import {
  createComponent,
  createContext,
  createEffect,
  createSignal,
  useContext,
  type Accessor,
  type Element as SolidElement,
} from "solid-js";
import type { PendingApi, SubmissionsApi } from "../db.ts";
import { emptyStatus, type AnyStartDb, type DbStatus } from "../route-core.ts";
import type { MaybeAccessor } from "./queries.ts";

function resolveAccessor<T>(value: MaybeAccessor<T>): T {
  return typeof value === "function" ? (value as Accessor<T>)() : value;
}

/**
 * Context carrying the active {@link StartDb} instance for a SolidJS 2.0
 * subtree. Uses `null` as the empty sentinel per Solid 2.0 context semantics.
 */
export const DbContext = createContext<AnyStartDb | null>(null);

/**
 * Context carrying the active {@link DbStatus} for a SolidJS 2.0 subtree.
 * Uses `null` as the empty sentinel per Solid 2.0 context semantics.
 */
export const DbStatusContext = createContext<DbStatus | null>(null);

/**
 * Provide a {@link StartDb} (and optional {@link DbStatus}) to a SolidJS 2.0
 * subtree. Wrap your root layout or any subtree that calls `useDb()`.
 *
 * When `props.status` is omitted (`undefined`), an enclosing
 * {@link DbStatusContext} is preserved rather than shadowed.
 *
 * @typeParam Db - the DB type, inferred from `props.db`.
 */
export function DbProvider<Db extends AnyStartDb>(props: {
  readonly db: Db;
  readonly status?: DbStatus;
  readonly children?: SolidElement;
}): SolidElement {
  return createComponent(DbContext, {
    get value() {
      return props.db;
    },
    get children() {
      return props.status === undefined
        ? props.children
        : createComponent(DbStatusContext, {
            get value() {
              return props.status ?? null;
            },
            get children() {
              return props.children;
            },
          });
    },
  });
}

/**
 * Read the {@link StartDb} from the explicit `db` argument or the nearest
 * enclosing {@link DbProvider}. Throws if neither is available.
 *
 * @typeParam Db - the DB type. Inferred from `db` or explicitly specified.
 */
export function useDb<Db extends AnyStartDb = AnyStartDb>(db?: Db): Db {
  if (db !== undefined) {
    return db;
  }
  const context = useContext(DbContext);
  if (!context) {
    throw new Error("useDb() requires a DbProvider or an explicit db argument.");
  }
  return context as Db;
}

/**
 * Read the typed `collections` map from a {@link StartDb}. Equivalent to
 * `useDb(db).collections`.
 *
 * @typeParam Db - the DB type, inferred from `db` or the provider.
 */
export function useDbCollections<Db extends AnyStartDb = AnyStartDb>(db?: Db): Db["collections"] {
  return useDb(db).collections;
}

/**
 * Create a reactive version signal that increments whenever `db`'s action/query
 * tracker emits a state change. Keeps the SSR and client owner graphs identical
 * by creating the split-phase effect unconditionally and short-circuiting on
 * `isServer` inside the apply phase.
 */
export function createReactiveTrackerVersion(db: MaybeAccessor<AnyStartDb>): Accessor<number> {
  const [version, setVersion] = createSignal(0);

  createEffect(
    () => resolveAccessor(db),
    (target) => {
      if (isServer || typeof target.subscribe !== "function") return;
      return target.subscribe(() => {
        setVersion((v) => v + 1);
      });
    },
  );

  return version;
}

/**
 * Read the {@link PendingApi} from the current {@link StartDb}. Calling any
 * method on the returned API inside a tracked Solid scope (memo, effect
 * compute, or JSX expression) subscribes that scope to pending-state updates.
 *
 * @typeParam Db - the DB type, inferred from `db` or the provider.
 */
export function useDbPending<Db extends AnyStartDb = AnyStartDb>(db?: Db): Db["pending"] {
  const resolved = useDb(db);
  const version = createReactiveTrackerVersion(resolved);
  const pending: PendingApi = {
    any: () => {
      version();
      return resolved.pending.any();
    },
    action: (name, input) => {
      version();
      return resolved.pending.action(name, input);
    },
    field: (entity, field) => {
      version();
      return resolved.pending.field(entity, field);
    },
    query: (name) => {
      version();
      return resolved.pending.query(name);
    },
  };
  return pending as Db["pending"];
}

/**
 * Read the {@link SubmissionsApi} from the current {@link StartDb}. Calling
 * any method on the returned API inside a tracked Solid scope subscribes that
 * scope to submission lifecycle transitions.
 *
 * @typeParam Db - the DB type, inferred from `db` or the provider.
 */
export function useDbSubmissions<Db extends AnyStartDb = AnyStartDb>(db?: Db): Db["submissions"] {
  const resolved = useDb(db);
  const version = createReactiveTrackerVersion(resolved);
  const submissions: SubmissionsApi = {
    latest: (name) => {
      version();
      return resolved.submissions.latest(name);
    },
    all: (name) => {
      version();
      return resolved.submissions.all(name);
    },
    forInput: (name, input) => {
      version();
      return resolved.submissions.forInput(name, input);
    },
  };
  return submissions as Db["submissions"];
}

/**
 * Read the current {@link DbStatus} from the nearest {@link DbStatusContext},
 * falling back to `emptyStatus` when no route or provider supplies one.
 */
export function useDbStatus(): DbStatus {
  return useContext(DbStatusContext) ?? emptyStatus;
}
