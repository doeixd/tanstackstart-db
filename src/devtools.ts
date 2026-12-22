import type { ActionTracker, Submission } from "./action.ts";
import type { DbCollection, DbCollectionStatus } from "./collection.ts";
import { dbTrackerSymbol } from "./internal/symbols.ts";
import type { AnyStartDb } from "./route-core.ts";
import type { EntityDefinition } from "./schema.ts";
import type { DbActionSubmission } from "./transaction.ts";

/**
 * Default maximum number of rows returned per collection when
 * {@link InspectDbOptions.includeRows} is enabled.
 */
export const DEFAULT_MAX_ROWS_PER_COLLECTION = 50;

/**
 * Default maximum number of action submissions returned by {@link inspectDb}.
 */
export const DEFAULT_MAX_SUBMISSIONS = 50;

/**
 * Read-only summary of a single entity collection inside a {@link StartDb}.
 */
export interface DbDevtoolsCollectionSummary {
  readonly name: string;
  readonly key: string;
  readonly rowCount: number;
  readonly confirmedCount: number;
  readonly status: DbCollectionStatus;
  readonly rows: ReadonlyArray<Record<string, unknown>>;
}

/**
 * Read-only summary of an action submission tracked by a {@link StartDb}.
 */
export interface DbDevtoolsSubmissionSummary {
  readonly actionName: string;
  readonly status: DbActionSubmission<unknown, unknown>["status"];
  readonly input: unknown;
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly error?: unknown;
  readonly pending: boolean;
}

/**
 * Read-only summary of a declared relationship on a schema entity.
 */
export interface DbDevtoolsRelationshipSummary {
  readonly name: string;
  readonly type: string;
  readonly target: string;
  readonly local: string;
  readonly foreign: string;
}

/**
 * Read-only summary of a single entity's schema metadata.
 */
export interface DbDevtoolsEntitySchemaSummary {
  readonly name: string;
  readonly key: string;
  readonly indexes: ReadonlyArray<string>;
  readonly relationships: ReadonlyArray<DbDevtoolsRelationshipSummary>;
}

/**
 * Point-in-time read-only telemetry snapshot of a {@link StartDb}.
 */
export interface DbDevtoolsSnapshot {
  readonly timestamp: number;
  readonly pendingCount: number;
  readonly hasPending: boolean;
  readonly activeLiveQueries: number;
  readonly collections: ReadonlyArray<DbDevtoolsCollectionSummary>;
  readonly submissions: ReadonlyArray<DbDevtoolsSubmissionSummary>;
  readonly schema: ReadonlyArray<DbDevtoolsEntitySchemaSummary>;
}

/**
 * Options controlling how {@link inspectDb}, {@link subscribeDbDevtools}, and
 * {@link createDbDevtoolsController} capture snapshots.
 */
export interface InspectDbOptions {
  readonly includeRows?: boolean;
  readonly maxRowsPerCollection?: number;
  readonly maxSubmissions?: number;
}

/**
 * Framework-neutral push-driven devtools controller with explicit disposal.
 */
export interface DbDevtoolsController {
  getSnapshot(): DbDevtoolsSnapshot;
  subscribe(listener: (snapshot: DbDevtoolsSnapshot) => void): () => void;
  refresh(): DbDevtoolsSnapshot;
  dispose(): void;
  [Symbol.dispose](): void;
}

function isActionTracker(value: unknown): value is ActionTracker {
  return (
    typeof value === "object" &&
    value !== null &&
    "pending" in value &&
    "submissions" in value &&
    "liveQueries" in value &&
    "subscribe" in value &&
    typeof value.subscribe === "function"
  );
}

function getActionTracker(db: AnyStartDb): ActionTracker | undefined {
  const candidate: unknown = Reflect.get(db, dbTrackerSymbol);
  return isActionTracker(candidate) ? candidate : undefined;
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function summarizeCollection(
  name: string,
  collection: DbCollection<Record<string, unknown>>,
  includeRows: boolean,
  maxRowsPerCollection: number,
): DbDevtoolsCollectionSummary {
  const values = collection.values();
  const confirmed = collection.confirmedValues?.() ?? collection.dehydrate?.() ?? values;
  const status = collection.status?.() ?? {};
  const rows =
    includeRows && maxRowsPerCollection > 0
      ? values.slice(0, maxRowsPerCollection).map((row) => ({ ...row }))
      : [];

  return {
    name,
    key: collection.key,
    rowCount: values.length,
    confirmedCount: confirmed.length,
    status: { ...status },
    rows,
  };
}

function summarizeSubmissions(
  tracker: ActionTracker | undefined,
  maxSubmissions: number,
): ReadonlyArray<DbDevtoolsSubmissionSummary> {
  if (!tracker || maxSubmissions <= 0) return [];

  const collected: Array<{
    readonly order: number;
    readonly summary: DbDevtoolsSubmissionSummary;
  }> = [];
  const seen = new Set<Submission>();
  let order = 0;

  const pushSubmission = (fallbackName: string, submission: Submission): void => {
    if (seen.has(submission)) return;
    seen.add(submission);
    const summary: DbDevtoolsSubmissionSummary = {
      actionName: submission.actionName ?? fallbackName,
      status: submission.status,
      input: submission.input,
      startedAt: submission.startedAt,
      ...(submission.completedAt !== undefined ? { completedAt: submission.completedAt } : {}),
      ...(submission.error !== undefined ? { error: submission.error } : {}),
      pending: tracker.pending.has(submission),
    };
    collected.push({ order: order++, summary });
  };

  for (const [actionName, list] of tracker.submissions.entries()) {
    for (const submission of list) {
      pushSubmission(actionName, submission);
    }
  }

  for (const submission of tracker.pending) {
    pushSubmission("<anonymous>", submission);
  }

  collected.sort((a, b) => {
    const timeDiff = b.summary.startedAt - a.summary.startedAt;
    return timeDiff !== 0 ? timeDiff : b.order - a.order;
  });

  return collected.slice(0, maxSubmissions).map((entry) => entry.summary);
}

function summarizeSchema(db: AnyStartDb): ReadonlyArray<DbDevtoolsEntitySchemaSummary> {
  const entities = db.schema.entities as Record<string, EntityDefinition>;
  return Object.entries(entities).map(([name, definition]) => ({
    name,
    key: definition.key,
    indexes: [...(definition.indexes ?? [])],
    relationships: Object.entries(definition.relationships ?? {}).map(([relName, rel]) => ({
      name: relName,
      type: rel.kind,
      target: rel.entity,
      local: rel.local,
      foreign: rel.foreign,
    })),
  }));
}

/**
 * Capture a read-only point-in-time telemetry snapshot of a {@link StartDb}.
 *
 * Inspects every collection (`values()`, confirmed/dehydrated count, and
 * `status()`), schema entity metadata (keys, indexes, relationships), active
 * live-query count, pending action count, and submission history without
 * mutating `db` or any collection.
 */
export function inspectDb(db: AnyStartDb, options: InspectDbOptions = {}): DbDevtoolsSnapshot {
  const includeRows = options.includeRows ?? false;
  const maxRowsPerCollection = normalizeLimit(
    options.maxRowsPerCollection,
    DEFAULT_MAX_ROWS_PER_COLLECTION,
  );
  const maxSubmissions = normalizeLimit(options.maxSubmissions, DEFAULT_MAX_SUBMISSIONS);
  const tracker = getActionTracker(db);

  const collections = Object.entries(
    db.collections as Record<string, DbCollection<Record<string, unknown>>>,
  ).map(([name, collection]) =>
    summarizeCollection(name, collection, includeRows, maxRowsPerCollection),
  );

  const pendingCount = tracker ? tracker.pending.size : 0;
  const activeLiveQueries = tracker ? tracker.liveQueries.size() : 0;
  const submissions = summarizeSubmissions(tracker, maxSubmissions);
  const schema = summarizeSchema(db);

  return {
    timestamp: Date.now(),
    pendingCount,
    hasPending: pendingCount > 0,
    activeLiveQueries,
    collections,
    submissions,
    schema,
  };
}

function hasSubscribeChanges(source: unknown): source is {
  readonly subscribeChanges: (listener: () => void) => unknown;
} {
  return (
    typeof source === "object" &&
    source !== null &&
    "subscribeChanges" in source &&
    typeof source.subscribeChanges === "function"
  );
}

function subscribeToChangeSource(source: unknown, onChange: () => void): (() => void) | undefined {
  if (!hasSubscribeChanges(source)) {
    return undefined;
  }
  const handle = source.subscribeChanges(() => {
    onChange();
  });
  if (typeof handle === "function") {
    return () => {
      handle();
    };
  }
  if (
    typeof handle === "object" &&
    handle !== null &&
    "unsubscribe" in handle &&
    typeof handle.unsubscribe === "function"
  ) {
    const sub = handle;
    const unsubscribe = handle.unsubscribe;
    return () => {
      unsubscribe.call(sub);
    };
  }
  return undefined;
}

/**
 * Push-subscribe to telemetry changes on a {@link StartDb}.
 *
 * Attaches listeners to `db.subscribe(...)` (actions, submissions, and live
 * queries) as well as every collection's `subscribeChanges(...)` hook (either
 * directly on the collection or on its underlying TanStack DB `engine`),
 * invoking `listener` with a fresh {@link DbDevtoolsSnapshot} whenever state
 * changes. Returns an idempotent unsubscribe function that detaches every
 * underlying listener.
 */
export function subscribeDbDevtools(
  db: AnyStartDb,
  listener: (snapshot: DbDevtoolsSnapshot) => void,
  options: InspectDbOptions = {},
): () => void {
  let active = true;
  const cleanups: Array<() => void> = [];
  const subscribedEngines = new Set<object>();

  const emit = (): void => {
    if (!active) return;
    listener(inspectDb(db, options));
  };

  if (typeof db.subscribe === "function") {
    cleanups.push(db.subscribe(emit));
  }

  for (const collection of Object.values(
    db.collections as Record<string, DbCollection<Record<string, unknown>>>,
  )) {
    const directCleanup = subscribeToChangeSource(collection, emit);
    if (directCleanup) {
      cleanups.push(directCleanup);
      continue;
    }

    const engine = collection.engine;
    if (engine && !subscribedEngines.has(engine)) {
      subscribedEngines.add(engine);
      const engineCleanup = subscribeToChangeSource(engine, emit);
      if (engineCleanup) {
        cleanups.push(engineCleanup);
      }
    }
  }

  return () => {
    if (!active) return;
    active = false;
    for (const cleanup of cleanups) {
      cleanup();
    }
    cleanups.length = 0;
  };
}

/**
 * Create a framework-neutral devtools controller that caches the latest
 * {@link DbDevtoolsSnapshot}, lazily attaches a single shared DB subscription
 * while listeners are present, supports explicit `refresh()`, and cleans up
 * on `dispose()` or `using` (`[Symbol.dispose]`).
 */
export function createDbDevtoolsController(
  db: AnyStartDb,
  options: InspectDbOptions = {},
): DbDevtoolsController {
  let disposed = false;
  let currentSnapshot = inspectDb(db, options);
  let unsubscribeSource: (() => void) | undefined;
  let hasAttachedOnce = false;
  const listeners = new Set<(snapshot: DbDevtoolsSnapshot) => void>();

  const notifyListeners = (): void => {
    for (const listener of Array.from(listeners)) {
      listener(currentSnapshot);
    }
  };

  const attachSource = (): void => {
    if (disposed || unsubscribeSource) return;
    if (hasAttachedOnce) {
      currentSnapshot = inspectDb(db, options);
    }
    hasAttachedOnce = true;
    unsubscribeSource = subscribeDbDevtools(
      db,
      (nextSnapshot) => {
        if (disposed) return;
        currentSnapshot = nextSnapshot;
        notifyListeners();
      },
      options,
    );
  };

  const detachSource = (): void => {
    if (!unsubscribeSource) return;
    const teardown = unsubscribeSource;
    unsubscribeSource = undefined;
    teardown();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    detachSource();
    listeners.clear();
  };

  return {
    getSnapshot: () => currentSnapshot,
    subscribe: (listener) => {
      if (disposed) return () => {};
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty) {
        attachSource();
      }
      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0) {
          detachSource();
        }
      };
    },
    refresh: () => {
      currentSnapshot = inspectDb(db, options);
      if (!disposed) {
        notifyListeners();
      }
      return currentSnapshot;
    },
    dispose,
    [Symbol.dispose]: dispose,
  };
}
