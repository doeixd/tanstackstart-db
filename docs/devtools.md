# Devtools

`@doeixd/tanstackstart-db` ships an opt-in, **read-only**, push-driven Devtools
surface split across three entrypoints:

- **`@doeixd/tanstackstart-db/devtools`** — framework-neutral inspection API
  (`inspectDb`, `subscribeDbDevtools`, `createDbDevtoolsController`).
- **`@doeixd/tanstackstart-db/devtools/react`** — collapsible `<DbDevtools />`
  panel for React 18 / 19 apps.
- **`@doeixd/tanstackstart-db/devtools/solid`** — collapsible `<DbDevtools />`
  panel for SolidJS 2.0 apps.

Because Devtools is decoupled from the main runtime entrypoint, production
builds that do not import `./devtools*` incur **zero bundle or runtime
overhead**, and the inspection surface never mutates collections or actions.

---

## 1. Framework-neutral telemetry (`@doeixd/tanstackstart-db/devtools`)

### `inspectDb(db, options?)`

Capture a point-in-time read-only `DbDevtoolsSnapshot` of a `StartDb` without
mutating `db` or any collection:

```ts
import { inspectDb } from "@doeixd/tanstackstart-db/devtools";

const snapshot = inspectDb(db, {
  includeRows: true,
  maxRowsPerCollection: 25,
  maxSubmissions: 50,
});

console.log(snapshot.pendingCount, snapshot.activeLiveQueries);
console.log(snapshot.collections);
console.log(snapshot.submissions);
console.log(snapshot.schema);
```

Options (`InspectDbOptions`):

| Option                 | Default | Description                                                              |
| ---------------------- | ------- | ------------------------------------------------------------------------ |
| `includeRows`          | `false` | When `true`, copies up to `maxRowsPerCollection` rows per collection.    |
| `maxRowsPerCollection` | `50`    | Cap on rows returned per collection (`DEFAULT_MAX_ROWS_PER_COLLECTION`). |
| `maxSubmissions`       | `50`    | Cap on recent submissions returned (`DEFAULT_MAX_SUBMISSIONS`).          |

### `subscribeDbDevtools(db, listener, options?)`

Push-subscribe to state changes on `db` without polling. Attaches listeners to
`db.subscribe(...)` (pending actions, submission transitions, active live
queries) and every collection's `subscribeChanges(...)` hook (or its underlying
TanStack DB `engine`), invoking `listener(snapshot)` whenever state changes:

```ts
import { subscribeDbDevtools } from "@doeixd/tanstackstart-db/devtools";

const unsubscribe = subscribeDbDevtools(
  db,
  (snapshot) => {
    console.log("updated snapshot:", snapshot.timestamp, snapshot.pendingCount);
  },
  { includeRows: false },
);

// Idempotent teardown of every underlying listener
unsubscribe();
```

### `createDbDevtoolsController(db, options?)`

Create a reusable controller that caches the latest `DbDevtoolsSnapshot`,
lazily attaches a single shared DB subscription only while listeners are
present, detaches automatically when the last listener unsubscribes, and
supports manual `refresh()` and explicit disposal:

```ts
import { createDbDevtoolsController } from "@doeixd/tanstackstart-db/devtools";

const controller = createDbDevtoolsController(db, { includeRows: true });

const current = controller.getSnapshot();
const stop = controller.subscribe((next) => {
  renderCustomInspector(next);
});

// Force a fresh capture on demand
controller.refresh();

stop();
controller.dispose(); // or use `using controller = createDbDevtoolsController(db)`
```

Controller interface (`DbDevtoolsController`):

- `getSnapshot(): DbDevtoolsSnapshot`
- `subscribe(listener: (snapshot: DbDevtoolsSnapshot) => void): () => void`
- `refresh(): DbDevtoolsSnapshot`
- `dispose(): void`
- `[Symbol.dispose](): void`

### Snapshot types

```ts
export interface DbDevtoolsSnapshot {
  readonly timestamp: number;
  readonly pendingCount: number;
  readonly hasPending: boolean;
  readonly activeLiveQueries: number;
  readonly collections: ReadonlyArray<DbDevtoolsCollectionSummary>;
  readonly submissions: ReadonlyArray<DbDevtoolsSubmissionSummary>;
  readonly schema: ReadonlyArray<DbDevtoolsEntitySchemaSummary>;
}

export interface DbDevtoolsCollectionSummary {
  readonly name: string;
  readonly key: string;
  readonly rowCount: number;
  readonly confirmedCount: number;
  readonly status: DbCollectionStatus;
  readonly rows: ReadonlyArray<Record<string, unknown>>;
}

export interface DbDevtoolsSubmissionSummary {
  readonly actionName: string;
  readonly status: "pending" | "persisting" | "completed" | "failed";
  readonly input: unknown;
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly error?: unknown;
  readonly pending: boolean;
}

export interface DbDevtoolsRelationshipSummary {
  readonly name: string;
  readonly type: string;
  readonly target: string;
  readonly local: string;
  readonly foreign: string;
}

export interface DbDevtoolsEntitySchemaSummary {
  readonly name: string;
  readonly key: string;
  readonly indexes: ReadonlyArray<string>;
  readonly relationships: ReadonlyArray<DbDevtoolsRelationshipSummary>;
}
```

---

## 2. React panel (`@doeixd/tanstackstart-db/devtools/react`)

`@doeixd/tanstackstart-db/devtools/react` exports `<DbDevtools />` (plus
re-exports of `inspectDb`, `subscribeDbDevtools`, `createDbDevtoolsController`,
and all snapshot types).

It reads `db` from `props.db` or the nearest `<DbProvider>` via `useDb(props.db)`
and subscribes with React's `useSyncExternalStore` backed by
`createDbDevtoolsController` (zero polling):

```tsx
import { DbProvider } from "@doeixd/tanstackstart-db/react";
import { DbDevtools } from "@doeixd/tanstackstart-db/devtools/react";
import { db } from "./db";

export function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <DbProvider db={db}>
      {children}
      {import.meta.env.DEV && <DbDevtools position="bottom-right" includeRows />}
    </DbProvider>
  );
}
```

### Props (`DbDevtoolsProps`)

| Prop                   | Type                                          | Default              | Description                                                       |
| ---------------------- | --------------------------------------------- | -------------------- | ----------------------------------------------------------------- |
| `db`                   | `AnyStartDb`                                  | Nearest `DbProvider` | Explicit DB instance to inspect (optional inside `<DbProvider>`). |
| `initialOpen`          | `boolean`                                     | `false`              | Whether the inspector panel starts expanded.                      |
| `includeRows`          | `boolean`                                     | `false`              | Show serialized row previews under each collection entry.         |
| `maxRowsPerCollection` | `number`                                      | `50`                 | Maximum rows included per collection when `includeRows` is true.  |
| `position`             | `"bottom-right" \| "bottom-left" \| "inline"` | `"bottom-right"`     | Fixed floating corner or inline layout.                           |
| `title`                | `string`                                      | `"StartDB Devtools"` | Header and toggle button label.                                   |

The panel includes filter tabs (**All**, **Collections**, **Submissions**,
**Schema**), live query and pending action counters, confirmed vs. total row
counts, collection status flags (`loading`, `refetching`, `stale`, `error`),
and an on-demand **Refresh** button.

---

## 3. SolidJS 2.0 panel (`@doeixd/tanstackstart-db/devtools/solid`)

`@doeixd/tanstackstart-db/devtools/solid` exports the SolidJS 2.0
`<DbDevtools />` component with the exact same `DbDevtoolsProps` API (and
re-exports the core inspection utilities and types).

Under the hood, it uses SolidJS 2.0 split-phase `createEffect` backed by
`subscribeDbDevtools` (push-driven, zero polling, zero dev diagnostics) and
returns `null` during SSR while keeping SSR and client owner graphs identical:

```tsx
import { DbProvider } from "@doeixd/tanstackstart-db/solid";
import { DbDevtools } from "@doeixd/tanstackstart-db/devtools/solid";
import { db } from "./db";

export function RootLayout(props: { children?: unknown }) {
  return (
    <DbProvider db={db}>
      {props.children}
      {import.meta.env.DEV && <DbDevtools position="bottom-right" includeRows />}
    </DbProvider>
  );
}
```

You can also pass `db` explicitly without a provider (for example in an inline
debug page):

```tsx
<DbDevtools db={db} position="inline" initialOpen includeRows maxRowsPerCollection={20} />
```
