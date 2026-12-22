import type { Collection } from "@tanstack/db";
import type { EntityId } from "../collection.ts";
import { stripVirtualPropsShallow } from "./sanitize.ts";

/**
 * Extract confirmed (non-optimistic) rows from a TanStack DB `Collection`.
 *
 * Uses `syncedData` when exposed so updated rows retain their pre-overlay
 * confirmed snapshot rather than disappearing; otherwise falls back to
 * `engine.toArray` filtered by TanStack DB 1.0's public `$hasPendingWrites`
 * virtual property.
 */
export function readConfirmedValues<Value extends Record<string, unknown>>(
  engine: Collection<Value, EntityId>,
): ReadonlyArray<Value> | undefined {
  try {
    const syncedData = (
      engine as unknown as {
        readonly _state?: { readonly syncedData?: { values(): IterableIterator<Value> } };
      }
    )._state?.syncedData;
    if (syncedData && typeof syncedData.values === "function") {
      return [...syncedData.values()].map((value) => stripVirtualPropsShallow(value));
    }
    const arr = engine.toArray as unknown as ReadonlyArray<Value> | undefined;
    if (!Array.isArray(arr)) return undefined;
    return arr
      .filter((row) => {
        const meta = row as Record<string, unknown>;
        if (meta["$hasPendingWrites"] === true) return false;
        if (meta["$synced"] === false) return false;
        return true;
      })
      .map((value) => stripVirtualPropsShallow(value));
  } catch {
    return undefined;
  }
}

/**
 * Extract all currently visible rows (including pending optimistic overlays)
 * for debug snapshots (`snapshot: "include-pending-for-debug"`).
 */
export function readDebugValues<Value extends Record<string, unknown>>(
  engine: Collection<Value, EntityId>,
): ReadonlyArray<Value> | undefined {
  try {
    const arr = engine.toArray as unknown as ReadonlyArray<Value> | undefined;
    if (!Array.isArray(arr)) return undefined;
    return arr.map((value) => stripVirtualPropsShallow(value));
  } catch {
    return undefined;
  }
}
