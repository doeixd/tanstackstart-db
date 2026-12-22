import { insert, isServer } from "@solidjs/web";
import {
  Show,
  createComponent,
  createEffect,
  createMemo,
  createSignal,
  untrack,
  type Element as SolidElement,
} from "solid-js";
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
import type { AnyStartDb } from "./route-core.ts";
import { useDb } from "./solid/context.ts";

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
 * Props accepted by the SolidJS 2.0 {@link DbDevtools} component.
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

function applyContainerPosition(
  element: HTMLElement,
  position: NonNullable<DbDevtoolsProps["position"]>,
): void {
  element.style.fontFamily = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
  element.style.fontSize = "12px";
  element.style.color = "#e2e8f0";

  if (position === "inline") {
    element.style.position = "relative";
    element.style.bottom = "";
    element.style.left = "";
    element.style.right = "";
    element.style.zIndex = "";
    return;
  }

  element.style.position = "fixed";
  element.style.bottom = "12px";
  element.style.zIndex = "99999";
  if (position === "bottom-left") {
    element.style.left = "12px";
    element.style.right = "";
  } else {
    element.style.right = "12px";
    element.style.left = "";
  }
}

function buildCollectionsSection(
  collections: ReadonlyArray<DbDevtoolsCollectionSummary>,
  includeRows: boolean,
): HTMLElement {
  const section = document.createElement("section");
  section.setAttribute("data-testid", "db-devtools-section-collections");
  section.style.marginBottom = "10px";

  const heading = document.createElement("h4");
  heading.style.margin = "0 0 6px 0";
  heading.style.fontSize = "12px";
  heading.style.color = "#93c5fd";
  heading.textContent = `Collections (${collections.length})`;
  section.appendChild(heading);

  if (collections.length === 0) {
    const empty = document.createElement("div");
    empty.style.color = "#94a3b8";
    empty.textContent = "No collections registered.";
    section.appendChild(empty);
    return section;
  }

  const list = document.createElement("ul");
  list.style.listStyle = "none";
  list.style.margin = "0";
  list.style.padding = "0";

  for (const col of collections) {
    const item = document.createElement("li");
    item.setAttribute("data-testid", `db-devtools-collection-${col.name}`);
    item.style.padding = "4px 6px";
    item.style.marginBottom = "4px";
    item.style.background = "#1e293b";
    item.style.borderRadius = "4px";

    const flags: Array<string> = [];
    if (col.status.isLoading) flags.push("loading");
    if (col.status.isRefetching) flags.push("refetching");
    if (col.status.isStale) flags.push("stale");
    if (col.status.error !== undefined) {
      flags.push(`error: ${safeFormatValue(col.status.error)}`);
    }

    const line = document.createElement("div");
    const strong = document.createElement("strong");
    strong.textContent = col.name;
    line.appendChild(strong);
    line.appendChild(
      document.createTextNode(
        ` (key: ${col.key}) — ${col.rowCount} ${col.rowCount === 1 ? "row" : "rows"} (${col.confirmedCount} confirmed)${flags.length > 0 ? ` [${flags.join(", ")}]` : ""}`,
      ),
    );
    item.appendChild(line);

    if (includeRows && col.rows.length > 0) {
      const pre = document.createElement("pre");
      pre.style.margin = "4px 0 0 0";
      pre.style.padding = "4px";
      pre.style.background = "#0f172a";
      pre.style.overflowX = "auto";
      pre.style.fontSize = "11px";
      pre.textContent = safeFormatValue(col.rows);
      item.appendChild(pre);
    }

    list.appendChild(item);
  }

  section.appendChild(list);
  return section;
}

function buildSubmissionsSection(
  submissions: ReadonlyArray<DbDevtoolsSubmissionSummary>,
): HTMLElement {
  const section = document.createElement("section");
  section.setAttribute("data-testid", "db-devtools-section-submissions");
  section.style.marginBottom = "10px";

  const heading = document.createElement("h4");
  heading.style.margin = "0 0 6px 0";
  heading.style.fontSize = "12px";
  heading.style.color = "#93c5fd";
  heading.textContent = `Submissions (${submissions.length})`;
  section.appendChild(heading);

  if (submissions.length === 0) {
    const empty = document.createElement("div");
    empty.style.color = "#94a3b8";
    empty.textContent = "No action submissions recorded.";
    section.appendChild(empty);
    return section;
  }

  const list = document.createElement("ul");
  list.style.listStyle = "none";
  list.style.margin = "0";
  list.style.padding = "0";

  for (const sub of submissions) {
    const item = document.createElement("li");
    item.setAttribute("data-testid", `db-devtools-submission-${sub.actionName}`);
    item.style.padding = "4px 6px";
    item.style.marginBottom = "4px";
    item.style.background = "#1e293b";
    item.style.borderRadius = "4px";

    const line = document.createElement("div");
    const strong = document.createElement("strong");
    strong.textContent = sub.actionName;
    line.appendChild(strong);
    line.appendChild(
      document.createTextNode(
        ` · ${sub.status}${sub.pending ? " (pending)" : ""}${sub.error !== undefined ? ` · error: ${safeFormatValue(sub.error)}` : ""}`,
      ),
    );
    item.appendChild(line);
    list.appendChild(item);
  }

  section.appendChild(list);
  return section;
}

function buildSchemaSection(schema: ReadonlyArray<DbDevtoolsEntitySchemaSummary>): HTMLElement {
  const section = document.createElement("section");
  section.setAttribute("data-testid", "db-devtools-section-schema");

  const heading = document.createElement("h4");
  heading.style.margin = "0 0 6px 0";
  heading.style.fontSize = "12px";
  heading.style.color = "#93c5fd";
  heading.textContent = `Schema (${schema.length})`;
  section.appendChild(heading);

  if (schema.length === 0) {
    const empty = document.createElement("div");
    empty.style.color = "#94a3b8";
    empty.textContent = "No entities defined.";
    section.appendChild(empty);
    return section;
  }

  const list = document.createElement("ul");
  list.style.listStyle = "none";
  list.style.margin = "0";
  list.style.padding = "0";

  for (const entity of schema) {
    const item = document.createElement("li");
    item.setAttribute("data-testid", `db-devtools-schema-${entity.name}`);
    item.style.padding = "4px 6px";
    item.style.marginBottom = "4px";
    item.style.background = "#1e293b";
    item.style.borderRadius = "4px";

    const titleLine = document.createElement("div");
    const strong = document.createElement("strong");
    strong.textContent = entity.name;
    titleLine.appendChild(strong);
    titleLine.appendChild(document.createTextNode(` (key: ${entity.key})`));
    item.appendChild(titleLine);

    if (entity.indexes.length > 0) {
      const idxLine = document.createElement("div");
      idxLine.style.color = "#cbd5e1";
      idxLine.textContent = `indexes: ${entity.indexes.join(", ")}`;
      item.appendChild(idxLine);
    }

    if (entity.relationships.length > 0) {
      const relLine = document.createElement("div");
      relLine.style.color = "#cbd5e1";
      relLine.textContent = `relationships: ${entity.relationships
        .map((rel) => `${rel.name} (${rel.type} -> ${rel.target} via ${rel.local}=${rel.foreign})`)
        .join("; ")}`;
      item.appendChild(relLine);
    }

    list.appendChild(item);
  }

  section.appendChild(list);
  return section;
}

/**
 * Read-only SolidJS 2.0 devtools panel for inspecting a {@link StartDb} in real
 * time.
 *
 * Uses `useDb(props.db)` (safely via `untrack` + reactive memo), split-phase
 * `createEffect` backed by {@link subscribeDbDevtools} (push-driven, zero
 * polling), and returns `null` during SSR while preserving identical owner
 * graphs between server and client.
 */
export function DbDevtools(props: DbDevtoolsProps): SolidElement {
  const initialDb = useDb(untrack(() => props.db));
  const resolvedDb = createMemo<AnyStartDb>(() => props.db ?? initialDb);
  const inspectOptions = createMemo<InspectDbOptions>(() => ({
    includeRows: props.includeRows ?? false,
    maxRowsPerCollection: props.maxRowsPerCollection,
  }));
  const title = createMemo(() => props.title ?? "StartDB Devtools");
  const position = createMemo<NonNullable<DbDevtoolsProps["position"]>>(
    () => props.position ?? "bottom-right",
  );

  const [open, setOpen] = createSignal<boolean>(untrack(() => props.initialOpen ?? false));
  const [activeTab, setActiveTab] = createSignal<DevtoolsTab>("all");
  const [liveState, setLiveState] = createSignal<
    | {
        readonly db: AnyStartDb;
        readonly options: InspectDbOptions;
        readonly snapshot: DbDevtoolsSnapshot;
      }
    | undefined
  >(undefined);

  createEffect(
    () => ({ db: resolvedDb(), options: inspectOptions() }),
    ({ db, options }) => {
      if (isServer) return;
      return subscribeDbDevtools(
        db,
        (nextSnapshot) => {
          setLiveState({ db, options, snapshot: nextSnapshot });
        },
        options,
      );
    },
  );

  const snapshot = createMemo<DbDevtoolsSnapshot>(() => {
    const db = resolvedDb();
    const options = inspectOptions();
    const live = liveState();
    if (live && live.db === db && live.options === options) {
      return live.snapshot;
    }
    return inspectDb(db, options);
  });

  const totalRows = createMemo(() =>
    snapshot().collections.reduce((sum, col) => sum + col.rowCount, 0),
  );

  let rootEl: HTMLDivElement | undefined;
  let toggleEl: HTMLButtonElement | undefined;

  createEffect(
    () => position(),
    (nextPosition) => {
      if (isServer || !rootEl) return;
      applyContainerPosition(rootEl, nextPosition);
    },
  );

  createEffect(
    () => open(),
    (isOpen) => {
      if (isServer || !toggleEl) return;
      toggleEl.setAttribute("aria-expanded", String(isOpen));
    },
  );

  if (isServer || typeof document === "undefined") {
    return null;
  }

  rootEl = document.createElement("div");
  rootEl.setAttribute("data-testid", "db-devtools");

  toggleEl = document.createElement("button");
  toggleEl.type = "button";
  toggleEl.setAttribute("data-testid", "db-devtools-toggle");
  toggleEl.style.padding = "6px 10px";
  toggleEl.style.border = "1px solid #334155";
  toggleEl.style.borderRadius = "6px";
  toggleEl.style.background = "#0f172a";
  toggleEl.style.color = "#f8fafc";
  toggleEl.style.cursor = "pointer";
  toggleEl.style.fontFamily = "inherit";
  toggleEl.style.fontSize = "12px";
  toggleEl.addEventListener("click", () => {
    setOpen((current) => !current);
  });

  insert(toggleEl, () => {
    const rows = totalRows();
    const snap = snapshot();
    return `${title()} · ${rows} ${rows === 1 ? "row" : "rows"} · ${snap.pendingCount} pending`;
  });

  rootEl.appendChild(toggleEl);

  const createTabButton = (tab: DevtoolsTab, label: () => string): HTMLButtonElement => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("data-testid", `db-devtools-tab-${tab}`);
    button.style.padding = "3px 8px";
    button.style.border = "1px solid #334155";
    button.style.borderRadius = "4px";
    button.style.color = "#f8fafc";
    button.style.cursor = "pointer";
    button.style.fontSize = "11px";
    button.addEventListener("click", () => {
      setActiveTab(tab);
    });
    createEffect(
      () => activeTab() === tab,
      (isActive) => {
        if (isServer) return;
        button.setAttribute("aria-pressed", String(isActive));
        button.style.background = isActive ? "#2563eb" : "#1e293b";
      },
    );
    insert(button, label);
    return button;
  };

  const buildPanel = (): HTMLDivElement => {
    const panel = document.createElement("div");
    panel.setAttribute("data-testid", "db-devtools-panel");
    panel.style.marginTop = "6px";
    panel.style.width = "420px";
    panel.style.maxWidth = "90vw";
    panel.style.maxHeight = "65vh";
    panel.style.overflowY = "auto";
    panel.style.padding = "10px";
    panel.style.border = "1px solid #334155";
    panel.style.borderRadius = "8px";
    panel.style.background = "#0f172a";
    panel.style.color = "#e2e8f0";
    panel.style.boxShadow = "0 8px 24px rgba(0, 0, 0, 0.35)";

    const header = document.createElement("div");
    header.style.display = "flex";
    header.style.alignItems = "center";
    header.style.justifyContent = "space-between";
    header.style.gap = "8px";
    header.style.marginBottom = "8px";
    header.style.paddingBottom = "6px";
    header.style.borderBottom = "1px solid #1e293b";

    const headerTitle = document.createElement("span");
    headerTitle.style.fontWeight = "600";
    insert(headerTitle, () => {
      const snap = snapshot();
      return `${title()} · ${snap.activeLiveQueries} live · ${snap.pendingCount} pending`;
    });

    const refreshButton = document.createElement("button");
    refreshButton.type = "button";
    refreshButton.setAttribute("data-testid", "db-devtools-refresh");
    refreshButton.textContent = "Refresh";
    refreshButton.style.padding = "2px 8px";
    refreshButton.style.border = "1px solid #334155";
    refreshButton.style.borderRadius = "4px";
    refreshButton.style.background = "#1e293b";
    refreshButton.style.color = "#e2e8f0";
    refreshButton.style.cursor = "pointer";
    refreshButton.style.fontSize = "11px";
    refreshButton.addEventListener("click", () => {
      const db = untrack(resolvedDb);
      const options = untrack(inspectOptions);
      setLiveState({
        db,
        options,
        snapshot: inspectDb(db, options),
      });
    });

    header.appendChild(headerTitle);
    header.appendChild(refreshButton);
    panel.appendChild(header);

    const tabs = document.createElement("div");
    tabs.style.display = "flex";
    tabs.style.gap = "6px";
    tabs.style.flexWrap = "wrap";
    tabs.style.marginBottom = "10px";
    tabs.appendChild(createTabButton("all", () => "All"));
    tabs.appendChild(
      createTabButton("collections", () => `Collections (${snapshot().collections.length})`),
    );
    tabs.appendChild(
      createTabButton("submissions", () => `Submissions (${snapshot().submissions.length})`),
    );
    tabs.appendChild(createTabButton("schema", () => `Schema (${snapshot().schema.length})`));
    panel.appendChild(tabs);

    const body = document.createElement("div");
    insert(body, () => {
      const snap = snapshot();
      const tab = activeTab();
      const includeRows = inspectOptions().includeRows ?? false;
      const nodes: Array<HTMLElement> = [];
      if (tab === "all" || tab === "collections") {
        nodes.push(buildCollectionsSection(snap.collections, includeRows));
      }
      if (tab === "all" || tab === "submissions") {
        nodes.push(buildSubmissionsSection(snap.submissions));
      }
      if (tab === "all" || tab === "schema") {
        nodes.push(buildSchemaSection(snap.schema));
      }
      return nodes;
    });
    panel.appendChild(body);

    return panel;
  };

  insert(
    rootEl,
    createComponent(Show, {
      get when() {
        return open();
      },
      children: () => buildPanel(),
    }),
  );

  return rootEl as unknown as SolidElement;
}
