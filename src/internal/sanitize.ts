/**
 * Shared key-sanitization and TanStack DB virtual-property stripping utilities.
 * Single source of truth used by `collection.ts`, `query.ts`, `view.ts`,
 * `sync-collection.ts`, and `local-storage-collection.ts`.
 */

export const DANGEROUS_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export const TANSTACK_VIRTUAL_KEYS: ReadonlySet<string> = new Set([
  "$collectionId",
  "$key",
  "$origin",
  "$synced",
  "$hasPendingWrites",
]);

export function isSafeKey(key: string): boolean {
  return !DANGEROUS_KEYS.has(key);
}

export function isVirtualKey(key: string): boolean {
  return TANSTACK_VIRTUAL_KEYS.has(key);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const EMPTY_VIRTUAL_ROW = Symbol("tanstackstart-db.empty-virtual-row");

function stripVirtualPropsDeepInner(value: unknown): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const stripped = stripVirtualPropsDeepInner(item);
      if (stripped !== EMPTY_VIRTUAL_ROW) out.push(stripped);
    }
    return out;
  }
  if (!isPlainObject(value)) {
    // Preserve Date, Map, Set, RegExp, URL, Uint8Array, class instances, and primitives intact.
    return value;
  }
  const entries = Object.entries(value);
  const result: Record<string, unknown> = {};
  let sawVirtualKey = false;
  for (const [key, nested] of entries) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (TANSTACK_VIRTUAL_KEYS.has(key)) {
      sawVirtualKey = true;
      continue;
    }
    const stripped = stripVirtualPropsDeepInner(nested);
    if (stripped === EMPTY_VIRTUAL_ROW) continue;
    if (stripped !== undefined) result[key] = stripped;
  }
  // An object consisting solely of TanStack DB virtual keys (e.g. an unmatched left-join row)
  // collapses to EMPTY_VIRTUAL_ROW -> undefined (or omitted from join result arrays).
  if (sawVirtualKey && Object.keys(result).length === 0) return EMPTY_VIRTUAL_ROW;
  return result;
}

/**
 * Recursively strip known TanStack DB virtual keys and dangerous prototype keys
 * from plain objects while preserving `Date`, `Map`, `Set`, `RegExp`, class instances,
 * and domain `$`-prefixed fields.
 */
export function stripVirtualPropsDeep(value: unknown): unknown {
  const stripped = stripVirtualPropsDeepInner(value);
  return stripped === EMPTY_VIRTUAL_ROW ? undefined : stripped;
}

/**
 * Shallowly strip known TanStack DB virtual keys, dangerous keys, and `undefined`
 * values from a single entity record.
 */
export function stripVirtualPropsShallow<Value extends Record<string, unknown>>(
  value: Value,
): Value {
  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (!isSafeKey(key) || isVirtualKey(key) || nested === undefined) continue;
    result[key] = nested;
  }
  return result as Value;
}

/**
 * Replace all own non-virtual fields of a TanStack DB Immer-like draft object
 * with `next`, setting removed keys to `undefined` so TanStack DB's change tracker
 * detects removed fields while skipping dangerous prototype keys.
 */
export function replaceDraft(draft: Record<string, unknown>, next: Record<string, unknown>): void {
  for (const key of Object.keys(draft)) {
    if (isSafeKey(key) && !isVirtualKey(key) && !Object.prototype.hasOwnProperty.call(next, key)) {
      draft[key] = undefined;
    }
  }
  for (const [key, value] of Object.entries(next)) {
    if (!isSafeKey(key) || isVirtualKey(key)) continue;
    draft[key] = value;
  }
}
