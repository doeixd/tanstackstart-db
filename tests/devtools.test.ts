import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { StrictMode, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { OBSERVE, createComponent, createSignal, flush } from "solid-js";
import { render as renderSolid } from "@solidjs/web";
import {
  createDbDevtoolsController,
  inspectDb,
  subscribeDbDevtools,
  type DbDevtoolsSnapshot,
} from "../src/devtools.ts";
import { DbDevtools as ReactDbDevtools } from "../src/devtools-react.ts";
import { DbDevtools as SolidDbDevtools } from "../src/devtools-solid.ts";
import { createStartDbFromSchema } from "../src/db.ts";
import { DbProvider as ReactDbProvider } from "../src/react/context.ts";
import { defineDbSchema, entity, passthrough } from "../src/schema.ts";
import { DbProvider as SolidDbProvider } from "../src/solid/context.ts";
import { waitFor } from "../src/testing.ts";

interface User {
  readonly id: string;
  readonly name: string;
  readonly role: string;
}

interface Post {
  readonly id: string;
  readonly authorId: string;
  readonly title: string;
  readonly likes: number;
}

function createDevtoolsTestSchema() {
  return defineDbSchema({
    entities: {
      user: entity(passthrough<User>(), {
        key: "id",
        indexes: ["role"],
        relationships: (api) => ({
          posts: api.many("post", { local: "id", foreign: "authorId" }),
        }),
      }),
      post: entity(passthrough<Post>(), {
        key: "id",
        indexes: ["authorId"],
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
        }),
      }),
    },
  });
}

describe("devtools (core, React, and Solid 2.0)", () => {
  describe("core framework-neutral telemetry (./devtools)", () => {
    it("inspectDb reports schema, collections, rows, active live queries, pending actions, and completed/failed submissions without mutating db", async () => {
      const schema = createDevtoolsTestSchema();
      let resolveSlow!: (result: string) => void;
      let rejectFailing!: (error: Error) => void;

      const db = createStartDbFromSchema(schema).extendActions(({ action }) => ({
        post: {
          slowPublish: action<{ id: string }, string>({
            run: () =>
              new Promise<string>((resolve) => {
                resolveSlow = resolve;
              }),
          }),
          failingAction: action<{ id: string }, void>({
            run: () =>
              new Promise<void>((_resolve, reject) => {
                rejectFailing = reject;
              }),
          }),
        },
      }));

      await db.a.user.create({ id: "u1", name: "Alice", role: "admin" });
      await db.a.post.create({ id: "p1", authorId: "u1", title: "Hello", likes: 3 });
      await db.a.post.create({ id: "p2", authorId: "u1", title: "World", likes: 7 });

      // Start a real live query subscription so activeLiveQueries > 0.
      const stopLiveQuery = db.q.post.byAuthor("u1").subscribe(() => {});

      // Trigger one pending action and one failing action.
      const slowSub = db.a.post.slowPublish({ id: "p1" });
      const failSub = db.a.post.failingAction({ id: "p2" });

      await waitFor(() => typeof resolveSlow === "function" && typeof rejectFailing === "function");

      const midSnapshot = inspectDb(db);
      expect(midSnapshot.timestamp).toBeGreaterThan(0);
      expect(midSnapshot.pendingCount).toBe(2);
      expect(midSnapshot.hasPending).toBe(true);
      expect(midSnapshot.activeLiveQueries).toBe(1);

      // Schema metadata matches declared entities, keys, indexes, and relationships.
      expect(midSnapshot.schema).toEqual([
        {
          name: "user",
          key: "id",
          indexes: ["role"],
          relationships: [
            {
              name: "posts",
              type: "many",
              target: "post",
              local: "id",
              foreign: "authorId",
            },
          ],
        },
        {
          name: "post",
          key: "id",
          indexes: ["authorId"],
          relationships: [
            {
              name: "author",
              type: "one",
              target: "user",
              local: "authorId",
              foreign: "id",
            },
          ],
        },
      ]);

      // Collections summary (includeRows defaults to false).
      const userCol = midSnapshot.collections.find((c) => c.name === "user");
      const postCol = midSnapshot.collections.find((c) => c.name === "post");
      expect(userCol).toMatchObject({
        name: "user",
        key: "id",
        rowCount: 1,
        confirmedCount: 1,
        rows: [],
      });
      expect(postCol).toMatchObject({
        name: "post",
        key: "id",
        rowCount: 2,
        confirmedCount: 2,
        rows: [],
      });

      // includeRows + maxRowsPerCollection caps row preview and returns copies without mutating db.
      const withRows = inspectDb(db, { includeRows: true, maxRowsPerCollection: 1 });
      const postWithRows = withRows.collections.find((c) => c.name === "post")!;
      expect(postWithRows.rowCount).toBe(2);
      expect(postWithRows.rows).toHaveLength(1);
      (postWithRows.rows[0] as Record<string, unknown>).title = "MUTATED_IN_SNAPSHOT";
      expect(db.collections.post.get(postWithRows.rows[0]!.id as string)?.title).not.toBe(
        "MUTATED_IN_SNAPSHOT",
      );

      // Settle both actions (one succeeds, one fails) and tear down live query.
      resolveSlow("published");
      rejectFailing(new Error("forbidden"));

      expect(await slowSub).toBe("published");
      await expect(failSub).rejects.toThrow("Action failed.");
      stopLiveQuery();

      const settledSnapshot = inspectDb(db);
      expect(settledSnapshot.pendingCount).toBe(0);
      expect(settledSnapshot.hasPending).toBe(false);
      expect(settledSnapshot.activeLiveQueries).toBe(0);

      const slowSummary = settledSnapshot.submissions.find(
        (s) => s.actionName === "post.slowPublish",
      );
      expect(slowSummary).toBeDefined();
      expect(slowSummary!.status).toBe("completed");
      expect(slowSummary!.pending).toBe(false);
      expect(slowSummary!.completedAt).toBeTypeOf("number");
      expect(slowSummary!.input).toEqual({ id: "p1" });

      const failSummary = settledSnapshot.submissions.find(
        (s) => s.actionName === "post.failingAction",
      );
      expect(failSummary).toBeDefined();
      expect(failSummary!.status).toBe("failed");
      expect(failSummary!.pending).toBe(false);
      expect(failSummary!.completedAt).toBeTypeOf("number");
      expect(failSummary!.error).toBeInstanceOf(Error);
    });

    it("subscribeDbDevtools fires reactively on direct collection mutations and action lifecycle, and stops after unsubscribe", async () => {
      const schema = createDevtoolsTestSchema();
      let resolvePublish!: (value: string) => void;
      const db = createStartDbFromSchema(schema).extendActions(({ action }) => ({
        post: {
          publish: action<{ id: string }, string>({
            run: () =>
              new Promise<string>((resolve) => {
                resolvePublish = resolve;
              }),
          }),
        },
      }));

      const snapshots: Array<DbDevtoolsSnapshot> = [];
      const unsubscribe = subscribeDbDevtools(db, (snap) => {
        snapshots.push(snap);
      });

      // Direct collection insert (no action) must still trigger devtools subscription via engine.subscribeChanges!
      db.collections.user.insert({ id: "u1", name: "Alice", role: "editor" });
      await waitFor(() =>
        snapshots.some((s) => s.collections.find((c) => c.name === "user")?.rowCount === 1),
      );

      // Action start -> pendingCount becomes 1
      const sub = db.a.post.publish({ id: "p1" });
      await waitFor(() => snapshots.some((s) => s.pendingCount === 1 && s.hasPending));

      // Action settle -> pendingCount returns to 0 with completed submission
      await waitFor(() => typeof resolvePublish === "function");
      resolvePublish("done");
      await sub;
      await waitFor(() => {
        const latest = snapshots[snapshots.length - 1];
        return (
          latest !== undefined &&
          latest.pendingCount === 0 &&
          latest.submissions.some(
            (item) => item.actionName === "post.publish" && item.status === "completed",
          )
        );
      });

      // Unsubscribe stops all further notifications (both collection mutations and actions).
      const countAtUnsubscribe = snapshots.length;
      unsubscribe();

      db.collections.user.insert({ id: "u2", name: "Bob", role: "viewer" });
      await db.a.post.create({ id: "p9", authorId: "u2", title: "Ignored", likes: 0 });
      await new Promise((r) => setTimeout(r, 25));

      expect(snapshots.length).toBe(countAtUnsubscribe);
    });

    it("createDbDevtoolsController caches snapshots, refreshes on demand, and cleans up via Symbol.dispose", async () => {
      const schema = createDevtoolsTestSchema();
      const db = createStartDbFromSchema(schema);

      const controller = createDbDevtoolsController(db);
      const initial = controller.getSnapshot();
      expect(controller.getSnapshot()).toBe(initial);

      const received: Array<DbDevtoolsSnapshot> = [];
      const unsub = controller.subscribe((snap) => {
        received.push(snap);
      });

      db.collections.user.insert({ id: "u1", name: "Alice", role: "admin" });
      await waitFor(() => received.length > 0);
      expect(controller.getSnapshot().collections.find((c) => c.name === "user")?.rowCount).toBe(1);

      const refreshed = controller.refresh();
      expect(controller.getSnapshot()).toBe(refreshed);

      unsub();
      const countBeforeDispose = received.length;
      controller[Symbol.dispose]();
      db.collections.user.insert({ id: "u2", name: "Bob", role: "user" });
      await new Promise((r) => setTimeout(r, 20));
      expect(received.length).toBe(countBeforeDispose);
    });
  });

  describe("React <DbDevtools /> (./devtools/react)", () => {
    it("renders collapsed toggle, opens panel on click, shows live row counts & submissions, and updates live on DB mutations", async () => {
      const schema = createDevtoolsTestSchema();
      let resolveLike!: (likes: number) => void;
      const db = createStartDbFromSchema(schema).extendActions(({ action }) => ({
        post: {
          like: action<{ id: string }, number>({
            run: () =>
              new Promise<number>((resolve) => {
                resolveLike = resolve;
              }),
          }),
        },
      }));

      await db.a.user.create({ id: "u1", name: "Alice", role: "admin" });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            createElement(
              StrictMode,
              null,
              createElement(
                ReactDbProvider,
                { db },
                createElement(ReactDbDevtools, { includeRows: true }),
              ),
            ),
          );
        });

        const toggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="db-devtools-toggle"]',
        );
        expect(toggle).not.toBeNull();
        expect(toggle!.textContent).toContain("StartDB Devtools");
        expect(toggle!.textContent).toContain("1 row");
        expect(toggle!.textContent).toContain("0 pending");
        expect(container.querySelector('[data-testid="db-devtools-panel"]')).toBeNull();

        // Click toggle to open panel
        await act(async () => {
          toggle!.click();
        });

        const panel = container.querySelector<HTMLElement>('[data-testid="db-devtools-panel"]');
        expect(panel).not.toBeNull();
        expect(panel!.textContent).toContain("user");
        expect(panel!.textContent).toContain("1 row");
        expect(panel!.textContent).toContain("user.create");
        expect(panel!.textContent).toContain("author (one -> user");

        // Mutate DB via direct collection insert & pending action and verify live updates
        let pendingSub!: ReturnType<typeof db.a.post.like>;
        await act(async () => {
          db.collections.post.insert({ id: "p1", authorId: "u1", title: "Live Post", likes: 1 });
          pendingSub = db.a.post.like({ id: "p1" });
        });

        await waitFor(() => {
          const text = toggle!.textContent ?? "";
          return text.includes("2 rows") && text.includes("1 pending");
        });

        expect(panel!.textContent).toContain("post.like");
        expect(panel!.textContent).toContain("Live Post");

        // Settle pending action and verify UI returns to 0 pending + completed
        await waitFor(() => typeof resolveLike === "function");
        await act(async () => {
          resolveLike(2);
          await pendingSub;
        });

        await waitFor(() => (toggle!.textContent ?? "").includes("0 pending"));
        expect(panel!.textContent).toContain("completed");

        // Tab switching focuses only the chosen section
        const schemaTab = container.querySelector<HTMLButtonElement>(
          '[data-testid="db-devtools-tab-schema"]',
        );
        expect(schemaTab).not.toBeNull();
        await act(async () => {
          schemaTab!.click();
        });
        expect(
          container.querySelector('[data-testid="db-devtools-section-schema"]'),
        ).not.toBeNull();
        expect(
          container.querySelector('[data-testid="db-devtools-section-collections"]'),
        ).toBeNull();
      } finally {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      }
    });
  });

  describe("Solid 2.0 <DbDevtools /> (./devtools/solid)", () => {
    let warnSpy: ReturnType<typeof vi.spyOn>;
    let solidDiagnostics: Array<{ code?: string; message?: string; severity?: string }>;
    let stopDiagnostics: (() => void) | undefined;

    beforeEach(() => {
      warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      solidDiagnostics = [];
      if (OBSERVE?.diagnostics?.subscribe) {
        stopDiagnostics = OBSERVE.diagnostics.subscribe((event) => {
          solidDiagnostics.push({
            code: event.code,
            message: event.message,
            severity: event.severity,
          });
        });
      }
    });

    afterEach(() => {
      stopDiagnostics?.();
      stopDiagnostics = undefined;
      const warnCalls = warnSpy.mock.calls.map((args: ReadonlyArray<unknown>) =>
        args.map(String).join(" "),
      );
      warnSpy.mockRestore();
      expect(warnCalls, `Unexpected console.warn calls: ${warnCalls.join(" | ")}`).toEqual([]);
      expect(
        solidDiagnostics,
        `Unexpected Solid 2.0 dev diagnostics: ${JSON.stringify(solidDiagnostics)}`,
      ).toEqual([]);
    });

    it("renders collapsed toggle, opens panel on click, updates live on DB mutations & actions, and emits ZERO Solid 2.0 warnings", async () => {
      const schema = createDevtoolsTestSchema();
      let resolveLike!: (likes: number) => void;
      const db = createStartDbFromSchema(schema).extendActions(({ action }) => ({
        post: {
          like: action<{ id: string }, number>({
            run: () =>
              new Promise<number>((resolve) => {
                resolveLike = resolve;
              }),
          }),
        },
      }));

      await db.a.user.create({ id: "u1", name: "Alice", role: "admin" });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const dispose = renderSolid(
        () =>
          createComponent(SolidDbProvider, {
            db,
            get children() {
              return createComponent(SolidDbDevtools, {
                includeRows: true,
              });
            },
          }),
        container,
      );
      flush();

      try {
        const toggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="db-devtools-toggle"]',
        );
        expect(toggle).not.toBeNull();
        expect(toggle!.textContent).toContain("StartDB Devtools");
        expect(toggle!.textContent).toContain("1 row");
        expect(toggle!.textContent).toContain("0 pending");
        expect(container.querySelector('[data-testid="db-devtools-panel"]')).toBeNull();

        // Click toggle to open panel
        toggle!.click();
        flush();

        const panel = container.querySelector<HTMLElement>('[data-testid="db-devtools-panel"]');
        expect(panel).not.toBeNull();
        expect(panel!.textContent).toContain("user");
        expect(panel!.textContent).toContain("user.create");
        expect(panel!.textContent).toContain("author (one -> user");

        // Mutate DB via direct collection insert & pending action
        db.collections.post.insert({
          id: "p1",
          authorId: "u1",
          title: "Solid Live Post",
          likes: 1,
        });
        const pendingSub = db.a.post.like({ id: "p1" });
        flush();

        await waitFor(() => {
          flush();
          const text = toggle!.textContent ?? "";
          return text.includes("2 rows") && text.includes("1 pending");
        });

        expect(panel!.textContent).toContain("post.like");
        expect(panel!.textContent).toContain("Solid Live Post");

        // Settle action and confirm live panel reflects completion
        await waitFor(() => typeof resolveLike === "function");
        resolveLike(5);
        expect(await pendingSub).toBe(5);
        flush();

        await waitFor(() => {
          flush();
          return (toggle!.textContent ?? "").includes("0 pending");
        });
        expect(panel!.textContent).toContain("completed");

        // Switch tabs to verify fine-grained DOM update without warnings
        const submissionsTab = container.querySelector<HTMLButtonElement>(
          '[data-testid="db-devtools-tab-submissions"]',
        );
        expect(submissionsTab).not.toBeNull();
        submissionsTab!.click();
        flush();
        expect(
          container.querySelector('[data-testid="db-devtools-section-submissions"]'),
        ).not.toBeNull();
        expect(
          container.querySelector('[data-testid="db-devtools-section-collections"]'),
        ).toBeNull();
      } finally {
        dispose();
        container.remove();
      }
    });

    it("accepts reactive getter props without top-level reactive read warnings", async () => {
      const schema = createDevtoolsTestSchema();
      const db1 = createStartDbFromSchema(schema);
      const db2 = createStartDbFromSchema(schema);
      await db1.a.user.create({ id: "u1", name: "One", role: "admin" });
      await db2.a.user.create({ id: "u2", name: "Two", role: "admin" });
      await db2.a.user.create({ id: "u3", name: "Three", role: "user" });

      let setActiveDb!: (next: typeof db1) => void;
      const container = document.createElement("div");
      const dispose = renderSolid(() => {
        const [activeDb, _setActiveDb] = createSignal(db1);
        setActiveDb = _setActiveDb;
        return createComponent(SolidDbDevtools, {
          get db() {
            return activeDb();
          },
          get title() {
            return activeDb() === db1 ? "DB-1" : "DB-2";
          },
          initialOpen: true,
          position: "inline",
        });
      }, container);
      flush();

      try {
        const toggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="db-devtools-toggle"]',
        )!;
        expect(toggle.textContent).toContain("DB-1 · 1 row");

        setActiveDb(db2);
        flush();
        expect(toggle.textContent).toContain("DB-2 · 2 rows");

        db2.collections.user.insert({ id: "u4", name: "Four", role: "guest" });
        await waitFor(() => {
          flush();
          return (toggle.textContent ?? "").includes("DB-2 · 3 rows");
        });
      } finally {
        dispose();
      }
    });
  });
});
