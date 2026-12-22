import {
  createElement,
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  createDbDevtoolsController,
  inspectDb,
  subscribeDbDevtools,
  type DbDevtoolsCollectionSummary,
  type DbDevtoolsController,
  type DbDevtoolsEntitySchemaSummary,
  type DbDevtoolsRelationshipSummary,
  type DbDevtoolsSnapshot,
  type DbDevtoolsSubmissionSummary,
  type InspectDbOptions,
} from "./devtools.ts";
import { useDb } from "./react/context.ts";
import type { AnyStartDb } from "./route-core.ts";

export {
  createDbDevtoolsController,
  inspectDb,
  subscribeDbDevtools,
  type DbDevtoolsCollectionSummary,
  type DbDevtoolsController,
  type DbDevtoolsEntitySchemaSummary,
  type DbDevtoolsRelationshipSummary,
  type DbDevtoolsSnapshot,
  type DbDevtoolsSubmissionSummary,
  type InspectDbOptions,
};

/**
 * Props accepted by the React {@link DbDevtools} component.
 */
export interface DbDevtoolsProps {
  readonly db?: AnyStartDb;
  readonly initialOpen?: boolean;
  readonly includeRows?: boolean;
  readonly maxRowsPerCollection?: number;
  readonly position?: "bottom-right" | "bottom-left" | "inline";
  readonly title?: string;
}

type DevtoolsTab = "all" | "collections" | "submissions" | "schema";

function safeFormatValue(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
  try {
    return JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "bigint" ? item.toString() : item,
    );
  } catch {
    return "[unserializable]";
  }
}

function getContainerStyle(position: NonNullable<DbDevtoolsProps["position"]>): CSSProperties {
  if (position === "inline") {
    return {
      position: "relative",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: "12px",
      color: "#e2e8f0",
    };
  }
  return {
    position: "fixed",
    bottom: "12px",
    ...(position === "bottom-left" ? { left: "12px" } : { right: "12px" }),
    zIndex: 99999,
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    fontSize: "12px",
    color: "#e2e8f0",
  };
}

function renderCollectionsSection(
  collections: ReadonlyArray<DbDevtoolsCollectionSummary>,
  includeRows: boolean,
): ReactNode {
  return createElement(
    "section",
    { "data-testid": "db-devtools-section-collections", style: { marginBottom: "10px" } },
    createElement(
      "h4",
      { style: { margin: "0 0 6px 0", fontSize: "12px", color: "#93c5fd" } },
      `Collections (${collections.length})`,
    ),
    collections.length === 0
      ? createElement("div", { style: { color: "#94a3b8" } }, "No collections registered.")
      : createElement(
          "ul",
          { style: { listStyle: "none", margin: 0, padding: 0 } },
          ...collections.map((col) => {
            const flags: Array<string> = [];
            if (col.status.isLoading) flags.push("loading");
            if (col.status.isRefetching) flags.push("refetching");
            if (col.status.isStale) flags.push("stale");
            if (col.status.error !== undefined) {
              flags.push(`error: ${safeFormatValue(col.status.error)}`);
            }
            return createElement(
              "li",
              {
                key: col.name,
                "data-testid": `db-devtools-collection-${col.name}`,
                style: {
                  padding: "4px 6px",
                  marginBottom: "4px",
                  background: "#1e293b",
                  borderRadius: "4px",
                },
              },
              createElement(
                "div",
                null,
                createElement("strong", null, col.name),
                ` (key: ${col.key}) — ${col.rowCount} ${col.rowCount === 1 ? "row" : "rows"} (${col.confirmedCount} confirmed)`,
                flags.length > 0 ? ` [${flags.join(", ")}]` : "",
              ),
              includeRows && col.rows.length > 0
                ? createElement(
                    "pre",
                    {
                      style: {
                        margin: "4px 0 0 0",
                        padding: "4px",
                        background: "#0f172a",
                        overflowX: "auto",
                        fontSize: "11px",
                      },
                    },
                    safeFormatValue(col.rows),
                  )
                : null,
            );
          }),
        ),
  );
}

function renderSubmissionsSection(
  submissions: ReadonlyArray<DbDevtoolsSubmissionSummary>,
): ReactNode {
  return createElement(
    "section",
    { "data-testid": "db-devtools-section-submissions", style: { marginBottom: "10px" } },
    createElement(
      "h4",
      { style: { margin: "0 0 6px 0", fontSize: "12px", color: "#93c5fd" } },
      `Submissions (${submissions.length})`,
    ),
    submissions.length === 0
      ? createElement("div", { style: { color: "#94a3b8" } }, "No action submissions recorded.")
      : createElement(
          "ul",
          { style: { listStyle: "none", margin: 0, padding: 0 } },
          ...submissions.map((sub, index) =>
            createElement(
              "li",
              {
                key: `${sub.actionName}-${sub.startedAt}-${index}`,
                "data-testid": `db-devtools-submission-${sub.actionName}`,
                style: {
                  padding: "4px 6px",
                  marginBottom: "4px",
                  background: "#1e293b",
                  borderRadius: "4px",
                },
              },
              createElement(
                "div",
                null,
                createElement("strong", null, sub.actionName),
                ` · ${sub.status}`,
                sub.pending ? " (pending)" : "",
                sub.error !== undefined ? ` · error: ${safeFormatValue(sub.error)}` : "",
              ),
            ),
          ),
        ),
  );
}

function renderSchemaSection(schema: ReadonlyArray<DbDevtoolsEntitySchemaSummary>): ReactNode {
  return createElement(
    "section",
    { "data-testid": "db-devtools-section-schema" },
    createElement(
      "h4",
      { style: { margin: "0 0 6px 0", fontSize: "12px", color: "#93c5fd" } },
      `Schema (${schema.length})`,
    ),
    schema.length === 0
      ? createElement("div", { style: { color: "#94a3b8" } }, "No entities defined.")
      : createElement(
          "ul",
          { style: { listStyle: "none", margin: 0, padding: 0 } },
          ...schema.map((entity) =>
            createElement(
              "li",
              {
                key: entity.name,
                "data-testid": `db-devtools-schema-${entity.name}`,
                style: {
                  padding: "4px 6px",
                  marginBottom: "4px",
                  background: "#1e293b",
                  borderRadius: "4px",
                },
              },
              createElement(
                "div",
                null,
                createElement("strong", null, entity.name),
                ` (key: ${entity.key})`,
              ),
              entity.indexes.length > 0
                ? createElement(
                    "div",
                    { style: { color: "#cbd5e1" } },
                    `indexes: ${entity.indexes.join(", ")}`,
                  )
                : null,
              entity.relationships.length > 0
                ? createElement(
                    "div",
                    { style: { color: "#cbd5e1" } },
                    `relationships: ${entity.relationships
                      .map(
                        (rel) =>
                          `${rel.name} (${rel.type} -> ${rel.target} via ${rel.local}=${rel.foreign})`,
                      )
                      .join("; ")}`,
                  )
                : null,
            ),
          ),
        ),
  );
}

/**
 * Read-only React devtools panel for inspecting a {@link StartDb} in real time.
 *
 * Uses `useDb(props.db)` and React's `useSyncExternalStore` backed by
 * {@link subscribeDbDevtools} (push-driven, zero polling) to display live
 * collections, pending/completed action submissions, active live query counts,
 * and schema metadata.
 */
export function DbDevtools(props: DbDevtoolsProps): ReactNode {
  const db = useDb(props.db);
  const includeRows = props.includeRows ?? false;
  const maxRowsPerCollection = props.maxRowsPerCollection;
  const position = props.position ?? "bottom-right";
  const title = props.title ?? "StartDB Devtools";

  const [open, setOpen] = useState<boolean>(props.initialOpen ?? false);
  const [activeTab, setActiveTab] = useState<DevtoolsTab>("all");

  const controller = useMemo(
    () =>
      createDbDevtoolsController(db, {
        includeRows,
        maxRowsPerCollection,
      }),
    [db, includeRows, maxRowsPerCollection],
  );

  const subscribe = useCallback(
    (onStoreChange: () => void) => controller.subscribe(() => onStoreChange()),
    [controller],
  );
  const getSnapshot = useCallback(() => controller.getSnapshot(), [controller]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const totalRows = snapshot.collections.reduce((sum, col) => sum + col.rowCount, 0);
  const toggleLabel = `${title} · ${totalRows} ${totalRows === 1 ? "row" : "rows"} · ${snapshot.pendingCount} pending`;

  const tabButton = (tab: DevtoolsTab, label: string): ReactNode =>
    createElement(
      "button",
      {
        key: tab,
        type: "button",
        "data-testid": `db-devtools-tab-${tab}`,
        "aria-pressed": activeTab === tab,
        onClick: () => setActiveTab(tab),
        style: {
          padding: "3px 8px",
          border: "1px solid #334155",
          borderRadius: "4px",
          background: activeTab === tab ? "#2563eb" : "#1e293b",
          color: "#f8fafc",
          cursor: "pointer",
          fontSize: "11px",
        },
      },
      label,
    );

  return createElement(
    "div",
    {
      "data-testid": "db-devtools",
      style: getContainerStyle(position),
    },
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "db-devtools-toggle",
        "aria-expanded": open,
        onClick: () => setOpen((current) => !current),
        style: {
          padding: "6px 10px",
          border: "1px solid #334155",
          borderRadius: "6px",
          background: "#0f172a",
          color: "#f8fafc",
          cursor: "pointer",
          fontFamily: "inherit",
          fontSize: "12px",
        },
      },
      toggleLabel,
    ),
    open
      ? createElement(
          "div",
          {
            "data-testid": "db-devtools-panel",
            style: {
              marginTop: "6px",
              width: "420px",
              maxWidth: "90vw",
              maxHeight: "65vh",
              overflowY: "auto",
              padding: "10px",
              border: "1px solid #334155",
              borderRadius: "8px",
              background: "#0f172a",
              color: "#e2e8f0",
              boxShadow: "0 8px 24px rgba(0, 0, 0, 0.35)",
            },
          },
          createElement(
            "div",
            {
              style: {
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                marginBottom: "8px",
                paddingBottom: "6px",
                borderBottom: "1px solid #1e293b",
              },
            },
            createElement(
              "span",
              { style: { fontWeight: 600 } },
              `${title} · ${snapshot.activeLiveQueries} live · ${snapshot.pendingCount} pending`,
            ),
            createElement(
              "button",
              {
                type: "button",
                "data-testid": "db-devtools-refresh",
                onClick: () => {
                  controller.refresh();
                },
                style: {
                  padding: "2px 8px",
                  border: "1px solid #334155",
                  borderRadius: "4px",
                  background: "#1e293b",
                  color: "#e2e8f0",
                  cursor: "pointer",
                  fontSize: "11px",
                },
              },
              "Refresh",
            ),
          ),
          createElement(
            "div",
            {
              style: {
                display: "flex",
                gap: "6px",
                flexWrap: "wrap",
                marginBottom: "10px",
              },
            },
            tabButton("all", "All"),
            tabButton("collections", `Collections (${snapshot.collections.length})`),
            tabButton("submissions", `Submissions (${snapshot.submissions.length})`),
            tabButton("schema", `Schema (${snapshot.schema.length})`),
          ),
          activeTab === "all" || activeTab === "collections"
            ? renderCollectionsSection(snapshot.collections, includeRows)
            : null,
          activeTab === "all" || activeTab === "submissions"
            ? renderSubmissionsSection(snapshot.submissions)
            : null,
          activeTab === "all" || activeTab === "schema"
            ? renderSchemaSection(snapshot.schema)
            : null,
        )
      : null,
  );
}
