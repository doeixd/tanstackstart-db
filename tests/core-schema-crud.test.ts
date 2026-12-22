import { expect, test } from "vite-plus/test";
import {
  createStartDbFromSchema,
  DbConflictError,
  DbOfflineError,
  isDbActionSubmission,
  isDbConflictError,
  isDbOfflineError,
} from "../src/index.ts";
import { createDbFileRouteFactory } from "../src/react.ts";
import { defineDbSchema, defineEntity, entity, passthrough } from "../src/schema.ts";

const passthroughSchema = <Value>() => ({
  "~standard": {
    version: 1 as const,
    vendor: "test",
    validate: (value: unknown) => ({ value: value as Value }),
    types: undefined as unknown as { input: Value; output: Value },
  },
});

const appSchema = defineDbSchema({
  entities: {
    post: entity(
      passthroughSchema<{
        id: string;
        title: string;
        likes: number;
        secret: string;
      }>(),
      { key: "id", indexes: ["title"] },
    ),
  },
});

test("creates schema-generated CRUD actions and queries", async () => {
  const db = createStartDbFromSchema(appSchema);

  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  expect(await db.q.post.byId("post_1").execute()).toMatchObject({ title: "Hello" });

  await db.a.post.patch({ id: "post_1", changes: { likes: 1 } });
  expect((await db.q.post.byId("post_1").execute())?.likes).toBe(1);
});

test("exposes ergonomic query aliases, entity views, and standalone actions", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const postTitle = db.entity("post").view({ id: true, title: true });
  const bump = db.action<{ id: string }, number>("post.bump", {
    optimistic: ({ input, cache }) => {
      cache.post(input.id).increment("likes");
    },
    run: ({ input }) => {
      return Number(db.collections.post.get(input.id)?.likes ?? 0);
    },
  });

  expect(await db.q.post.get("post_1").as(postTitle).execute()).toEqual({
    id: "post_1",
    title: "Hello",
  });
  expect(await db.q.post.require("post_1").execute()).toMatchObject({ id: "post_1" });
  expect(await db.q.post.list().execute()).toHaveLength(1);
  await bump({ id: "post_1" });
  expect((await db.q.post.require("post_1").execute()).likes).toBe(1);
});

test("returns observable action submissions with native CRUD transactions", async () => {
  const db = createStartDbFromSchema(appSchema);
  const submission = db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  expect(isDbActionSubmission(submission)).toBe(true);
  expect(submission.status).toBe("pending");
  expect(db.submissions.latest("post.create")).toBe(submission);

  await submission.persisted;

  expect(submission.transaction).toBeDefined();
  expect(submission.transaction?.state).toBe("completed");
  expect(submission.status).toBe("completed");
  expect(await submission).toMatchObject({ id: "post_1", title: "Hello" });
});

test("rolls optimistic writes back when custom action fails", async () => {
  const base = createStartDbFromSchema(appSchema);
  await base.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const db = base.extendActions(({ action }) => ({
    post: {
      like: action<{ postId: string }, void>({
        optimistic: ({ input, cache }) => {
          cache.post(input.postId).patch({
            likes: (likes: unknown) => Number(likes) + 1,
          });
        },
        run: () => {
          throw new Error("nope");
        },
      }),
    },
  }));

  await expect(db.a.post.like({ postId: "post_1" })).rejects.toThrow("Action failed");
  expect((await db.q.post.byId("post_1").execute())?.likes).toBe(0);
});

test("exposes native transactions for reusable custom optimistic actions", async () => {
  const base = createStartDbFromSchema(appSchema);
  await base.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const db = base.extendActions(({ action }) => ({
    post: {
      like: action<{ postId: string }, void>({
        optimistic: ({ input, cache }) => {
          cache.post(input.postId).patch({
            likes: (likes: unknown) => Number(likes) + 1,
          });
        },
        run: () => waiting,
      }),
    },
  }));

  const submission = db.a.post.like({ postId: "post_1" });
  await Promise.resolve();
  await Promise.resolve();

  expect(submission.transaction).toBeDefined();
  expect(submission.transaction?.state).toBe("persisting");
  expect((await db.q.post.byId("post_1").execute())?.likes).toBe(1);

  finish();
  await submission.persisted;

  expect(submission.transaction?.state).toBe("completed");
  expect((await db.q.post.byId("post_1").execute())?.likes).toBe(1);
});

test("validates and persists generated CRUD actions", async () => {
  const inserted: Array<Record<string, unknown>> = [];
  const db = createStartDbFromSchema(appSchema, {
    collections: ({ queryCollection }) => ({
      post: queryCollection("post", {
        mutations: {
          insert: (value) => inserted.push(value),
        },
      }),
    }),
  });

  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  expect(inserted).toEqual([{ id: "post_1", title: "Hello", likes: 0, secret: "x" }]);
});

test("rejects invalid schema input", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(
        {
          "~standard": {
            version: 1 as const,
            vendor: "test",
            validate: () => ({ issues: [{ message: "invalid post" }] }),
            types: undefined as unknown as {
              input: { id: string };
              output: { id: string };
            },
          },
        },
        { key: "id" },
      ),
    },
  });
  const db = createStartDbFromSchema(schema);

  await expect(db.a.post.create({ id: "post_1" })).rejects.toThrow("Action failed");
  expect(db.collections.post.values()).toEqual([]);
});

test("defineEntity supports object-form entity declarations", async () => {
  const schema = defineDbSchema({
    entities: {
      post: defineEntity({
        schema: passthroughSchema<{ id: string; title: string }>(),
        key: "id",
      }),
    },
  });
  const db = createStartDbFromSchema(schema);

  await db.a.post.create({ id: "post_1", title: "Hello" });

  expect(await db.q.post.require("post_1").execute()).toEqual({ id: "post_1", title: "Hello" });
});

test("passes entity schemas through to generated TanStack collections", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(
        {
          "~standard": {
            version: 1 as const,
            vendor: "test",
            validate: (value: unknown) => {
              const post = value as { id: string; title: string; likes?: number };
              return { value: { ...post, likes: post.likes ?? 0 } };
            },
            types: undefined as unknown as {
              input: { id: string; title: string; likes?: number };
              output: { id: string; title: string; likes: number };
            },
          },
        },
        { key: "id" },
      ),
    },
  });
  const db = createStartDbFromSchema(schema);

  const transaction = db.collections.post.engine!.insert({ id: "post_1", title: "Hello" } as never);
  await transaction.when("settled");

  expect(db.collections.post.get("post_1")).toEqual({ id: "post_1", title: "Hello", likes: 0 });
});

test("evaluates reusable action metadata", async () => {
  const base = createStartDbFromSchema(appSchema);
  const events: string[] = [];
  const db = base.extendActions(({ action }) => ({
    post: {
      inspect: action<{ postId: string }, void>({
        affects: ({ input }) => [`post:${input.postId}`],
        invalidate: ({ input }) => events.push(`invalidate:${input.postId}`),
        run: ({ input }) => {
          events.push(`run:${input.postId}`);
        },
      }),
    },
  }));

  await db.a.post.inspect({ postId: "post_1" });

  expect(events).toEqual(["run:post_1", "invalidate:post_1"]);
  expect(db.submissions.latest("post.inspect")?.affected).toEqual(["post:post_1"]);
  expect(db.a.post.create).toBeTypeOf("function");
});

test("tracks pending fields from affected query specs", async () => {
  const base = createStartDbFromSchema(appSchema);
  await base.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const db = base.extendActions(({ action }) => ({
    post: {
      like: action<{ postId: string }, void>({
        affects: ({ input }) => [base.q.post.byId(input.postId).field("likes")],
        run: () => waiting,
      }),
    },
  }));

  const result = db.a.post.like({ postId: "post_1" });
  await Promise.resolve();

  expect(db.pending.field({ id: "post_1" }, "likes")).toBe(true);
  expect(db.pending.field({ id: "post_1" }, "title")).toBe(false);

  finish();
  await result;
  expect(db.pending.field({ id: "post_1" }, "likes")).toBe(false);
});

test("exposes a passthrough Standard Schema helper for unvalidated entities", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(passthrough<{ id: string; title: string; likes: number; secret: string }>(), {
        key: "id",
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  const submission = db.a.post.create({
    id: "post_1",
    title: "Hello",
    likes: 0,
    secret: "x",
  });
  expect(isDbActionSubmission(submission)).toBe(true);
  const value = await submission;
  expect(value).toMatchObject({ id: "post_1", title: "Hello" });
  expect(await db.q.post.byId("post_1").execute()).toMatchObject({ title: "Hello" });
});

test("rejects schema relationships that target unknown entities", () => {
  expect(() =>
    defineDbSchema({
      entities: {
        post: entity(passthroughSchema<{ id: string }>(), {
          key: "id",
          relationships: (api) => ({
            comments: api.many("missing", { local: "id", foreign: "postId" }),
          }),
        }),
      },
    }),
  ).toThrow('relationship "comments" targets unknown entity "missing"');
});

test("full native updates remove fields omitted from the replacement value", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(passthroughSchema<{ id: string; title: string; note?: string }>(), {
        key: "id",
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.post.create({ id: "post_1", title: "First", note: "remove me" });

  await db.a.post.update({ id: "post_1", value: { id: "post_1", title: "Second" } });

  expect(await db.q.post.byId("post_1").execute()).toEqual({ id: "post_1", title: "Second" });
});

test("generated updates reject attempts to change an entity key", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "First", likes: 0, secret: "x" });

  await expect(
    db.a.post.update({
      id: "post_1",
      value: { id: "post_2", title: "Second", likes: 0, secret: "x" },
    }),
  ).rejects.toMatchObject({
    cause: expect.objectContaining({ message: expect.stringContaining("Collection key") }),
  });
  expect(await db.q.post.byId("post_1").execute()).toMatchObject({ title: "First" });
  expect(await db.q.post.byId("post_2").execute()).toBeUndefined();
});

test("preserves primitive custom-action inputs and matches falsy pending inputs exactly", async () => {
  const base = createStartDbFromSchema(appSchema);
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let received: boolean | undefined;
  const db = base.extendActions(({ action }) => ({
    flag: {
      inspect: action<boolean, void>({
        run: async ({ input }) => {
          received = input;
          await waiting;
        },
      }),
    },
  }));

  const submission = db.a.flag.inspect(false);
  await Promise.resolve();

  expect(received).toBe(false);
  expect(db.pending.action("flag.inspect", false)).toBe(true);
  expect(db.pending.action("flag.inspect", true)).toBe(false);

  finish();
  await submission;
});

test("DbConflictError and DbOfflineError are exported with stable type guards", () => {
  const conflict = new Error("server revision");
  const offline = new Error("network down");
  expect(isDbConflictError(conflict)).toBe(false);
  expect(isDbOfflineError(offline)).toBe(false);
  expect(isDbConflictError(new DbConflictError("server revision"))).toBe(true);
  expect(isDbOfflineError(new DbOfflineError("network down"))).toBe(true);
  expect(new DbConflictError("x").name).toBe("DbConflictError");
  expect(new DbOfflineError("x").name).toBe("DbOfflineError");
});

test("DbAction.actionName is preserved through with, extend, and route-level aliases", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  // Bound action keeps canonical name.
  const likePost = db.a.post.patch.with({ id: "post_1" });
  expect(likePost.actionName).toBe("post.patch");

  // `extend` keeps canonical name. The `run` callback can return `void`,
  // a value, or a Promise of either.
  const extended = likePost.extend({
    run: (({ input }: { input: unknown }) => {
      void input;
      return undefined;
    }) as never,
  });
  expect(extended.actionName).toBe("post.patch");

  // Re-binding is type-system-rejected here: after `.with({ id })`, `id`
  // is removed from the required input, so a second `.with({ id })` is
  // a compile error. The contract is that `actionName` is set on the
  // action chain itself, not on the bound input, so re-binding does not
  // rename the action.
  expect(likePost.actionName).toBe("post.patch");

  // Route-level alias resolves to the canonical name through the
  // route's action factory: the bound action returned to the component
  // keeps the canonical `actionName` even when the route exposes it
  // under a different alias key.
  const createDbFileRoute = createDbFileRouteFactory({ db });
  const builder = createDbFileRoute("/posts/$postId")
    .views(({ q, params }) => ({
      post: q.post.byId(params.postId),
    }))
    .actions(({ a, data }) => ({
      rename: a.post.patch.with({ id: (data as { post: { id: string } }).post.id }),
    }));

  await builder.load({ params: { postId: "post_1" } });
  const actions = (
    builder as unknown as {
      useActions: () => Record<string, { actionName?: string }>;
    }
  ).useActions();
  expect(actions.rename.actionName).toBe("post.patch");

  builder.dispose();
});

test("generated CRUD actions populate submission.affected with auto-derived specs", async () => {
  const db = createStartDbFromSchema(appSchema);

  type AffectedSpec = {
    key(): ReadonlyArray<unknown>;
    readonly metadata: { readonly field?: string };
  };
  const readAffected = (submission: unknown): ReadonlyArray<AffectedSpec> =>
    (submission as { affected?: unknown }).affected as ReadonlyArray<AffectedSpec>;

  // create: affects the entity's all() list spec.
  const createSub = db.a.post.create({
    id: "post_1",
    title: "Hello",
    likes: 0,
    secret: "x",
  });
  const createAffected = readAffected(createSub);
  expect(createAffected).toHaveLength(1);
  expect(createAffected[0]!.key()).toEqual(["post", "all"]);
  expect(createAffected[0]!.metadata.field).toBeUndefined();
  await createSub;

  // patch with two fields: affects byId(id).field(name) for each field
  // in `changes`, so pending.field can resolve per-field pending state.
  const patchSub = db.a.post.patch({
    id: "post_1",
    changes: { title: "New", likes: 5 },
  });
  const patchAffected = readAffected(patchSub);
  expect(patchAffected).toHaveLength(2);
  const fields = patchAffected
    .map((a) => a.metadata.field)
    .sort((left, right) => String(left).localeCompare(String(right)));
  expect(fields).toEqual(["likes", "title"]);
  for (const spec of patchAffected) {
    expect(spec.key()[0]).toBe("post");
    expect(spec.key()[1]).toBe("byId");
    expect(spec.key()).toContain("post_1");
  }
  await patchSub;

  // patch with empty `changes` produces no affected specs.
  const emptyPatchSub = db.a.post.patch({ id: "post_1", changes: {} });
  expect(readAffected(emptyPatchSub)).toHaveLength(0);
  await emptyPatchSub;

  // update: affects byId(id) only — `update` replaces the whole row, so
  // there are no per-field specs to mark.
  const updateSub = db.a.post.update({
    id: "post_1",
    value: { id: "post_1", title: "Full", likes: 10, secret: "y" },
  });
  const updateAffected = readAffected(updateSub);
  expect(updateAffected).toHaveLength(1);
  expect(updateAffected[0]!.key()).toEqual(["post", "byId", "post_1"]);
  expect(updateAffected[0]!.metadata.field).toBeUndefined();
  await updateSub;

  // delete: affects byId(id) only.
  const deleteSub = db.a.post.delete({ id: "post_1" });
  const deleteAffected = readAffected(deleteSub);
  expect(deleteAffected).toHaveLength(1);
  expect(deleteAffected[0]!.key()).toEqual(["post", "byId", "post_1"]);
  expect(deleteAffected[0]!.metadata.field).toBeUndefined();
  await deleteSub;
});

test("generated CRUD auto-affects drive pending.field and pending.query in real time", async () => {
  // Park the persistence callback so the action stays in flight while
  // we observe the pending state. The submission's affected specs are
  // what db.pending reads from, so proving they line up also proves
  // pending.field resolves correctly.
  let release: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const db = createStartDbFromSchema(appSchema, {
    collections: ({ queryCollection }) => ({
      post: queryCollection("post", {
        initialValues: [{ id: "post_1", title: "Original", likes: 0, secret: "x" }],
        mutations: {
          update: () => waiting,
        },
      }),
    }),
  });

  const submission = db.a.post.patch({
    id: "post_1",
    changes: { title: "New title" },
  });

  // Yield once so the action's `run` callback reaches `await mutations.update()`.
  await Promise.resolve();
  await Promise.resolve();

  // While parked:
  // - pending.field({ id }, "title") is true (the auto-affects produced
  //   a byId(id).field("title") spec).
  // - pending.field({ id }, "likes") is false (no spec for "likes" was
  //   produced because the patch did not include it).
  // - pending.query("post") is true (any byId spec's key starts with
  //   the entity name).
  expect(db.pending.field({ id: "post_1" }, "title")).toBe(true);
  expect(db.pending.field({ id: "post_1" }, "likes")).toBe(false);
  expect(db.pending.query("post")).toBe(true);

  // Release the action and confirm pending clears.
  release!();
  await submission;

  expect(db.pending.field({ id: "post_1" }, "title")).toBe(false);
  expect(db.pending.query("post")).toBe(false);
});
