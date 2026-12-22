import type { ActionTracker, Submission } from "./action.ts";
import { DbQuerySpec } from "./query.ts";
import type { DbSchema } from "./schema.ts";

/**
 * Reactive surface for tracking in-flight actions and queries. The
 * `useDbPending` / `useDbSubmissions` hooks read from the same tracker.
 *
 * - `any()` — `true` if any action submission is currently pending.
 * - `action(name, input?)` — `true` if a submission for the given
 *   action is pending; `input` narrows the match to a specific
 *   payload (compared via deep structural equality).
 * - `field(entity, field)` — `true` if any affected query is tagged
 *   with the given `field` (`.field("x")` on the spec). If `entity`
 *   is `{ id }`, only the queries whose `key()` includes that id are
 *   considered.
 * - `query(name)` — `true` if a query whose `key()` includes `name`
 *   is currently loading (initial live preload, or touched by a
 *   pending action).
 */
export interface PendingApi {
  any(): boolean;
  action(name: string, input?: unknown): boolean;
  field(entity: unknown, field: string): boolean;
  query(_name: string): boolean;
}

/**
 * Submission browser. Every successful or failed action call records a
 * {@link Submission} on the tracker, scoped by action name.
 *
 * - `latest(name)` — the most recent submission, if any.
 * - `all(name)` — every submission recorded for the action.
 * - `forInput(name, input)` — every submission whose `input` matches
 *   the given payload (compared via deep structural equality).
 */
export interface SubmissionsApi {
  latest(name: string): Submission | undefined;
  all(name: string): ReadonlyArray<Submission>;
  forInput(name: string, input: unknown): ReadonlyArray<Submission>;
}

function deepEqualInternal(left: unknown, right: unknown, seen: Map<object, Set<object>>): boolean {
  if (left === right) return true;
  if (typeof left === "number" && typeof right === "number") {
    return Number.isNaN(left) && Number.isNaN(right);
  }
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }

  let seenForLeft = seen.get(left);
  if (seenForLeft?.has(right)) return true;
  if (!seenForLeft) {
    seenForLeft = new Set();
    seen.set(left, seenForLeft);
  }
  seenForLeft.add(right);

  if (left instanceof Date || right instanceof Date) {
    if (!(left instanceof Date && right instanceof Date)) return false;
    const leftTime = left.getTime();
    const rightTime = right.getTime();
    return leftTime === rightTime || (Number.isNaN(leftTime) && Number.isNaN(rightTime));
  }

  if (left instanceof RegExp || right instanceof RegExp) {
    if (!(left instanceof RegExp && right instanceof RegExp)) return false;
    return left.source === right.source && left.flags === right.flags;
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!(Array.isArray(left) && Array.isArray(right))) return false;
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!deepEqualInternal(left[i], right[i], seen)) return false;
    }
    return true;
  }

  if (left instanceof Map || right instanceof Map) {
    if (!(left instanceof Map && right instanceof Map) || left.size !== right.size) return false;
    for (const [key, value] of left.entries()) {
      if (!right.has(key) || !deepEqualInternal(value, right.get(key), seen)) return false;
    }
    return true;
  }

  if (left instanceof Set || right instanceof Set) {
    if (!(left instanceof Set && right instanceof Set) || left.size !== right.size) return false;
    for (const value of left.values()) {
      if (!right.has(value)) return false;
    }
    return true;
  }

  const leftProto = Object.getPrototypeOf(left);
  const rightProto = Object.getPrototypeOf(right);
  const bothPlain =
    (leftProto === Object.prototype || leftProto === null) &&
    (rightProto === Object.prototype || rightProto === null);
  if (!bothPlain && leftProto !== rightProto) return false;

  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;

  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) return false;
    if (!deepEqualInternal(leftRecord[key], rightRecord[key], seen)) return false;
  }
  return true;
}

/**
 * Safe deep structural equality helper.
 *
 * Handles key-order independence for plain objects, `Date`, `RegExp`, `BigInt`,
 * `NaN`, primitives, arrays, `Map`, `Set`, and circular references without
 * throwing.
 */
export function deepEqual(left: unknown, right: unknown): boolean {
  return deepEqualInternal(left, right, new Map());
}

/** Compare a recorded submission input against an optional filter payload. */
export function inputMatches(left: unknown, right: unknown): boolean {
  if (right === undefined) return true;
  return deepEqual(left, right);
}

export function createPendingApi(tracker: ActionTracker, schema?: DbSchema): PendingApi {
  const affectedQueries = () =>
    [...tracker.pending].flatMap((submission) =>
      Array.isArray(submission.affected) ? submission.affected : [],
    );
  return {
    any: () => tracker.pending.size > 0,
    action: (name, input) =>
      [...tracker.pending].some(
        (submission) =>
          (submission.actionName === name || tracker.submissions.get(name)?.includes(submission)) &&
          inputMatches(submission.input, input),
      ),
    field: (entity, field) => {
      if (typeof entity !== "object" || entity === null) {
        return false;
      }
      const record = entity as Record<string, unknown>;
      return affectedQueries().some((affected) => {
        if (!(affected instanceof DbQuerySpec) || affected.metadata.field !== field) {
          return false;
        }
        const key = affected.key();
        const entityName = typeof key[0] === "string" ? key[0] : undefined;
        const keyField = (entityName && schema?.entities[entityName]?.key) || "id";
        if (!Object.prototype.hasOwnProperty.call(record, keyField)) {
          return false;
        }
        const entityId = record[keyField];
        if (entityId === undefined || entityId === null) {
          return false;
        }
        return key.includes(entityId);
      });
    },
    query: (name) =>
      affectedQueries().some(
        (affected) => affected instanceof DbQuerySpec && affected.key().includes(name),
      ) || tracker.liveQueries.isLoading(name),
  };
}

export function createSubmissionsApi(tracker: ActionTracker): SubmissionsApi {
  return {
    latest: (name) => tracker.submissions.get(name)?.at(-1),
    all: (name) => tracker.submissions.get(name) ?? [],
    forInput: (name, input) =>
      (tracker.submissions.get(name) ?? []).filter((submission) =>
        inputMatches(submission.input, input),
      ),
  };
}
