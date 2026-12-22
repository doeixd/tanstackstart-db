/**
 * Shared internal symbols used across core, views, infinite queries, query bundles,
 * and framework adapters (React & Solid).
 */

export const dbViewSymbol = Symbol.for("tanstackstart-db.view");
export const dbInfiniteSymbol = Symbol.for("tanstackstart-db.infinite");
export const dbRouteFragmentStages = Symbol.for("tanstackstart-db.route-fragment-stages");
export const queryBundleStagesSymbol = Symbol.for("tanstackstart-db.query-bundle-stages");
export const queryBundleStagesKey = "__tanstackstartDbQueryBundleStages";
export const dbTrackerSymbol = Symbol.for("tanstackstart-db.tracker");
