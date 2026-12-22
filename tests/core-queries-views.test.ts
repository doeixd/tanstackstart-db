import { expect, test } from "vite-plus/test";
import { eq } from "@tanstack/db";
import {
  MemoryCollection,
  createActionTracker,
  createStartDbFromSchema,
  freezeView,
  isDbNotFound,
  pickView,
} from "../src/index.ts";
import { defineDbSchema, entity, many } from "../src/schema.ts";
import { createMemoryStartDb } from "../src/testing.ts";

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

test("executes reusable DB query bundles", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const postCard = db.view("post", { id: true, title: true });

  const postPage = db.request(({ q }) => ({
    post: q.post.byId("post_1").as(postCard).required(),
    posts: q.post.all().as(postCard),
  }));

  expect(postPage.keys()).toEqual({
    post: ["post", "byId", "post_1"],
    posts: ["post", "all"],
  });
  await postPage.preload();
  await expect(postPage.execute()).resolves.toEqual({
    post: { id: "post_1", title: "Hello" },
    posts: [{ id: "post_1", title: "Hello" }],
  });
});

test("masks entities with views", () => {
  const db = createStartDbFromSchema(appSchema);
  const postCard = db.view("post", { id: true, title: true });

  expect(pickView(postCard, { id: "post_1", title: "Hello", likes: 0, secret: "x" })).toEqual({
    id: "post_1",
    title: "Hello",
  });
});

test("generates concise index and relationship query helpers", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(passthroughSchema<{ id: string; authorId: string; title: string }>(), {
        key: "id",
        indexes: ["authorId"],
        relationships: () => ({
          comments: many("comment", { local: "id", foreign: "postId" }),
        }),
      }),
      comment: entity(passthroughSchema<{ id: string; postId: string; body: string }>(), {
        key: "id",
        indexes: ["postId"],
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.post.create({ id: "post_1", authorId: "user_1", title: "Hello" });
  await db.a.comment.create({ id: "comment_1", postId: "post_1", body: "First" });

  expect(await db.q.comment.byPost("post_1").execute()).toHaveLength(1);
  expect(await db.q.post.comments("post_1").execute()).toHaveLength(1);
});

test("uses the declared entity key for generated native lookups and relationships", async () => {
  const schema = defineDbSchema({
    entities: {
      team: entity(
        passthroughSchema<{
          slug: string;
          name: string;
        }>(),
        { key: "slug" },
      ),
      member: entity(
        passthroughSchema<{
          slug: string;
          teamSlug: string;
          name: string;
        }>(),
        {
          key: "slug",
          relationships: (api) => ({
            team: api.one("team", { local: "teamSlug", foreign: "slug" }),
          }),
        },
      ),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.team.create({ slug: "core", name: "Core" });
  await db.a.member.create({ slug: "ada", teamSlug: "core", name: "Ada" });

  expect(await db.q.member.byId("ada").execute()).toMatchObject({ name: "Ada" });
  expect(await db.q.member.team("ada").execute()).toMatchObject({ name: "Core" });
});

test("uses distinct native join aliases for multiple relationships to the same entity", async () => {
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
      post: entity(
        passthroughSchema<{ id: string; authorId: string; editorId: string; title: string }>(),
        {
          key: "id",
          relationships: (api) => ({
            author: api.one("user", { local: "authorId", foreign: "id" }),
            editor: api.one("user", { local: "editorId", foreign: "id" }),
          }),
        },
      ),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.user.create({ id: "user_1", name: "Author" });
  await db.a.user.create({ id: "user_2", name: "Editor" });
  await db.a.post.create({
    id: "post_1",
    authorId: "user_1",
    editorId: "user_2",
    title: "Hello",
  });
  const userCard = db.view("user", { name: true });
  const postCard = db.view("post", { title: true, author: userCard, editor: userCard });

  expect(await db.q.post.byId("post_1").as(postCard).execute()).toEqual({
    title: "Hello",
    author: { name: "Author" },
    editor: { name: "Editor" },
  });
});

test("compiles q.* specs to native TanStack DB query-builder functions", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 1, secret: "x" });
  await db.a.post.create({ id: "post_2", title: "World", likes: 2, secret: "y" });

  const byId = db.q.post.byId("post_1");
  const all = db.q.post.all();
  const byTitle = db.q.post.byTitle("Hello");

  expect(typeof byId.queryBuilder).toBe("function");
  expect(typeof all.queryBuilder).toBe("function");
  expect(typeof byTitle.queryBuilder).toBe("function");

  expect(await byId.execute()).toMatchObject({ id: "post_1", title: "Hello" });
  expect(await all.execute()).toHaveLength(2);
  expect(await byTitle.execute()).toHaveLength(1);
});

test("executes and subscribes to native q.raw query builders", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 1, secret: "x" });
  const spec = db.q.raw<{ id: string; title: string } | undefined>({
    key: ["raw", "post", "post_1"],
    query: (q) =>
      q
        .from({ post: db.collections.post.engine! })
        .where(({ post }) => eq(post.id, "post_1"))
        .select(({ post }) => ({ id: post.id, title: post.title }))
        .findOne(),
  });

  expect(await spec.execute()).toEqual({ id: "post_1", title: "Hello" });

  const observed: Array<unknown> = [];
  const unsubscribe = spec.subscribe((value) => {
    observed.push(value);
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  await db.a.post.patch({ id: "post_1", changes: { title: "Updated" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.at(-1)).toEqual({ id: "post_1", title: "Updated" });

  unsubscribe();
});

test("executes native byId through the @tanstack/db queryOnce pipeline", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 1, secret: "x" });

  const spec = db.q.post.byId("post_1");
  const result = await spec.execute();

  expect(result).toMatchObject({ id: "post_1", title: "Hello", likes: 1 });
  expect((result as Record<string, unknown>).secret).toBe("x");
});

test("returns undefined from a missing native byId", async () => {
  const db = createStartDbFromSchema(appSchema);
  const result = await db.q.post.byId("missing").execute();
  expect(result).toBeUndefined();
});

test("throws DbNotFoundError for missing required query results", async () => {
  const db = createStartDbFromSchema(appSchema);

  await expect(db.q.post.byId("missing").required().execute()).rejects.toSatisfy(isDbNotFound);
});

test("compiles relationship queries to native join queries", async () => {
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string }>(), {
        key: "id",
      }),
      post: entity(passthroughSchema<{ id: string; authorId: string; title: string }>(), {
        key: "id",
        indexes: ["authorId"],
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
          comments: api.many("comment", { local: "id", foreign: "postId" }),
        }),
      }),
      comment: entity(passthroughSchema<{ id: string; postId: string; body: string }>(), {
        key: "id",
        indexes: ["postId"],
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.user.create({ id: "user_1", name: "Alice" });
  await db.a.post.create({ id: "post_1", authorId: "user_1", title: "Hello" });
  await db.a.comment.create({ id: "comment_1", postId: "post_1", body: "First" });
  await db.a.comment.create({ id: "comment_2", postId: "post_1", body: "Second" });

  expect(typeof db.q.post.author("post_1").queryBuilder).toBe("function");
  expect(typeof db.q.post.comments("post_1").queryBuilder).toBe("function");

  const author = await db.q.post.author("post_1").execute();
  expect(author).toMatchObject({ id: "user_1", name: "Alice" });

  const comments = await db.q.post.comments("post_1").execute();
  expect(comments).toHaveLength(2);
  expect(comments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "comment_1", body: "First" }),
      expect.objectContaining({ id: "comment_2", body: "Second" }),
    ]),
  );
});

test("masks native query results with a view at execute time", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 1, secret: "x" });
  const postCard = db.view("post", { id: true, title: true });

  const masked = await db.q.post.byId("post_1").as(postCard).execute();
  expect(masked).toEqual({ id: "post_1", title: "Hello" });
});

test("compiles a simple view into a native TanStack DB select projection", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 1, secret: "x" });
  await db.a.post.create({ id: "post_2", title: "World", likes: 2, secret: "y" });
  const postCard = db.view("post", { id: true, title: true });

  const one = await db.q.post.byId("post_1").as(postCard).execute();
  expect(one).toEqual({ id: "post_1", title: "Hello" });

  const many = await db.q.post.all().as(postCard).execute();
  expect(many).toEqual([
    { id: "post_1", title: "Hello" },
    { id: "post_2", title: "World" },
  ]);

  const indexed = await db.q.post.byTitle("Hello").as(postCard).execute();
  expect(indexed).toEqual([{ id: "post_1", title: "Hello" }]);
});

test("compiles a view into a native select for relationship queries", async () => {
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string; email: string }>(), {
        key: "id",
      }),
      post: entity(passthroughSchema<{ id: string; authorId: string; title: string }>(), {
        key: "id",
        indexes: ["authorId"],
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
        }),
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.user.create({ id: "user_1", name: "Alice", email: "alice@example.com" });
  await db.a.post.create({ id: "post_1", authorId: "user_1", title: "Hello" });
  const userCard = db.view("user", { id: true, name: true });

  const author = await db.q.post.author("post_1").as(userCard).execute();
  expect(author).toEqual({ id: "user_1", name: "Alice" });
});

test("materializes nested one and many relationship views", async () => {
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string; email: string }>(), {
        key: "id",
      }),
      post: entity(passthroughSchema<{ id: string; authorId: string; title: string }>(), {
        key: "id",
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
          comments: api.many("comment", { local: "id", foreign: "postId" }),
        }),
      }),
      comment: entity(passthroughSchema<{ id: string; postId: string; body: string }>(), {
        key: "id",
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.user.create({ id: "user_1", name: "Alice", email: "alice@example.com" });
  await db.a.post.create({ id: "post_1", authorId: "user_1", title: "Hello" });
  await db.a.comment.create({ id: "comment_1", postId: "post_1", body: "First" });
  await db.a.comment.create({ id: "comment_2", postId: "post_1", body: "Second" });

  const userCard = db.view("user", { id: true, name: true });
  const commentCard = db.view("comment", { id: true, body: true });
  const postPage = db.view("post", {
    id: true,
    title: true,
    author: userCard,
    comments: commentCard,
  });

  expect(await db.q.post.byId("post_1").as(postPage).execute()).toEqual({
    id: "post_1",
    title: "Hello",
    author: { id: "user_1", name: "Alice" },
    comments: [
      { id: "comment_1", body: "First" },
      { id: "comment_2", body: "Second" },
    ],
  });
});

test("rejects nested views for unknown or mismatched relationships", () => {
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
      post: entity(passthroughSchema<{ id: string; authorId: string }>(), {
        key: "id",
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
        }),
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  const userCard = db.view("user", { id: true });
  const postCard = db.view("post", { id: true });

  expect(() => db.view("post", { missing: userCard } as never)).toThrow(
    'View relationship "missing" is not defined.',
  );
  expect(() => db.view("post", { author: postCard } as never)).toThrow(
    'View relationship "author" targets "user", not "post".',
  );
});

test("subscribes to live query results from a native live collection", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  const observed: Array<unknown> = [];
  const unsubscribe = db.q.post.byId("post_1").subscribe((value) => {
    observed.push(value);
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.length).toBeGreaterThanOrEqual(1);
  expect(observed.at(-1)).toMatchObject({ id: "post_1", title: "Hello" });

  await db.a.post.patch({ id: "post_1", changes: { title: "Updated" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const lastWithUpdate = observed.at(-1);
  expect(lastWithUpdate).toMatchObject({ id: "post_1", title: "Updated" });

  unsubscribe();
});

test("re-emits nested live views when a related collection changes", async () => {
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
      post: entity(passthroughSchema<{ id: string; authorId: string; title: string }>(), {
        key: "id",
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
        }),
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.user.create({ id: "user_1", name: "Alice" });
  await db.a.post.create({ id: "post_1", authorId: "user_1", title: "Hello" });
  const userCard = db.view("user", { id: true, name: true });
  const postCard = db.view("post", { id: true, author: userCard });
  const observed: Array<unknown> = [];
  const unsubscribe = db.q.post
    .byId("post_1")
    .as(postCard)
    .subscribe((value) => {
      observed.push(value);
    });

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.at(-1)).toEqual({ id: "post_1", author: { id: "user_1", name: "Alice" } });

  await db.a.user.patch({ id: "user_1", changes: { name: "Alicia" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.at(-1)).toEqual({ id: "post_1", author: { id: "user_1", name: "Alicia" } });

  unsubscribe();
});

test("folds nested one relationship views into native joins while resolving many views post-execute", async () => {
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string; email: string }>(), {
        key: "id",
      }),
      post: entity(passthroughSchema<{ id: string; authorId: string; title: string }>(), {
        key: "id",
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
          comments: api.many("comment", { local: "id", foreign: "postId" }),
        }),
      }),
      comment: entity(passthroughSchema<{ id: string; postId: string; body: string }>(), {
        key: "id",
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.user.create({ id: "user_1", name: "Alice", email: "alice@example.com" });
  await db.a.post.create({ id: "post_1", authorId: "user_1", title: "Hello" });
  await db.a.comment.create({ id: "comment_1", postId: "post_1", body: "First" });
  await db.a.comment.create({ id: "comment_2", postId: "post_1", body: "Second" });

  const userCard = db.view("user", { id: true, name: true });
  const commentCard = db.view("comment", { id: true, body: true });
  const postPage = db.view("post", {
    id: true,
    title: true,
    author: userCard,
    comments: commentCard,
  });
  const postIndex = db.view("post", { id: true, title: true, author: userCard });

  expect(await db.q.post.byId("post_1").as(postPage).execute()).toEqual({
    id: "post_1",
    title: "Hello",
    author: { id: "user_1", name: "Alice" },
    comments: [
      { id: "comment_1", body: "First" },
      { id: "comment_2", body: "Second" },
    ],
  });

  const all = await db.q.post.all().as(postIndex).execute();
  expect(all).toEqual([{ id: "post_1", title: "Hello", author: { id: "user_1", name: "Alice" } }]);

  const observed: Array<unknown> = [];
  const unsubscribe = db.q.post
    .byId("post_1")
    .as(postPage)
    .subscribe((value) => {
      observed.push(value);
    });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.at(-1)).toEqual({
    id: "post_1",
    title: "Hello",
    author: { id: "user_1", name: "Alice" },
    comments: [
      { id: "comment_1", body: "First" },
      { id: "comment_2", body: "Second" },
    ],
  });

  await db.a.user.patch({ id: "user_1", changes: { name: "Alicia" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.at(-1)).toEqual({
    id: "post_1",
    title: "Hello",
    author: { id: "user_1", name: "Alicia" },
    comments: [
      { id: "comment_1", body: "First" },
      { id: "comment_2", body: "Second" },
    ],
  });

  await db.a.comment.create({ id: "comment_3", postId: "post_1", body: "Third" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.at(-1)).toEqual({
    id: "post_1",
    title: "Hello",
    author: { id: "user_1", name: "Alicia" },
    comments: [
      { id: "comment_1", body: "First" },
      { id: "comment_2", body: "Second" },
      { id: "comment_3", body: "Third" },
    ],
  });

  unsubscribe();
});

test("falls back to post-execute materialization for one relationships whose related collection has no engine", async () => {
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
      post: entity(passthroughSchema<{ id: string; authorId: string; title: string }>(), {
        key: "id",
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
        }),
      }),
    },
  });
  const userCollection = new MemoryCollection<{ id: string; name: string }>("id");
  userCollection.insert({ id: "user_1", name: "Alice" });
  const db = createStartDbFromSchema(schema, {
    collections: () => ({
      user: { options: { collection: userCollection } },
    }),
  });
  await db.a.post.create({ id: "post_1", authorId: "user_1", title: "Hello" });
  const userCard = db.view("user", { id: true, name: true });
  const postCard = db.view("post", { id: true, title: true, author: userCard });

  expect(await db.q.post.byId("post_1").as(postCard).execute()).toEqual({
    id: "post_1",
    title: "Hello",
    author: { id: "user_1", name: "Alice" },
  });
});

test("tracks pending query refresh state for live query subscriptions", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(
        passthroughSchema<{ id: string; title: string; likes: number; secret: string }>(),
        {
          key: "id",
        },
      ),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  let pendingInsideCallback: boolean | undefined;
  const unsubscribe = db.q.post.byId("post_1").subscribe(() => {
    pendingInsideCallback = db.pending.query("post");
  });
  expect(db.pending.query("post")).toBe(true);

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(pendingInsideCallback).toBe(false);
  expect(db.pending.query("post")).toBe(false);

  unsubscribe();
  expect(db.pending.query("post")).toBe(false);
});

test("tracks pending query state across multiple subscriptions to the same spec", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(
        passthroughSchema<{ id: string; title: string; likes: number; secret: string }>(),
        { key: "id" },
      ),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  const unsubscribers: Array<() => void> = [];
  unsubscribers.push(db.q.post.byId("post_1").subscribe(() => {}));
  expect(db.pending.query("post")).toBe(true);

  unsubscribers.push(db.q.post.byId("post_1").subscribe(() => {}));
  expect(db.pending.query("post")).toBe(true);

  unsubscribers[0]!();
  unsubscribers[1]!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(db.pending.query("post")).toBe(false);
});

test("does not emit query values after the subscription is unsubscribed", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(
        passthroughSchema<{ id: string; title: string; likes: number; secret: string }>(),
        { key: "id" },
      ),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  const observed: Array<unknown> = [];
  const unsubscribe = db.q.post.byId("post_1").subscribe((value) => {
    observed.push(value);
  });
  unsubscribe();

  await db.a.post.patch({ id: "post_1", changes: { title: "Updated" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed).toEqual([]);
});

test("materializes a one relationship with a non-object joined value by falling back to the related collection", async () => {
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
      post: entity(passthroughSchema<{ id: string; authorId: string; title: string }>(), {
        key: "id",
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
        }),
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.user.create({ id: "user_1", name: "Alice" });
  await db.a.post.create({ id: "post_1", authorId: "user_1", title: "Hello" });
  const userCard = db.view("user", { id: true, name: true });
  const postCard = db.view("post", { id: true, title: true, author: userCard });

  expect(await db.q.post.byId("post_1").as(postCard).execute()).toEqual({
    id: "post_1",
    title: "Hello",
    author: { id: "user_1", name: "Alice" },
  });
});

test("LiveQueryTracker aggregates loading state across multiple predicates per key", () => {
  const tracker = createActionTracker();
  let loading1 = true;
  let loading2 = true;
  const unregister1 = tracker.liveQueries.register(["post", "byId", "post_1"], () => loading1);
  const unregister2 = tracker.liveQueries.register(["post", "byId", "post_1"], () => loading2);
  expect(tracker.liveQueries.size()).toBe(2);
  expect(tracker.liveQueries.isLoading("post")).toBe(true);

  loading1 = false;
  expect(tracker.liveQueries.isLoading("post")).toBe(true);

  unregister1();
  expect(tracker.liveQueries.size()).toBe(1);
  expect(tracker.liveQueries.isLoading("post")).toBe(true);

  loading2 = false;
  unregister2();
  expect(tracker.liveQueries.size()).toBe(0);
  expect(tracker.liveQueries.isLoading("post")).toBe(false);
});

test("applies select() once on native and in-memory execute paths", async () => {
  const nativeDb = createStartDbFromSchema(appSchema);
  await nativeDb.a.post.create({ id: "post_1", title: "Hello", likes: 1, secret: "x" });

  const nativeSpec = nativeDb.q.post
    .byId("post_1")
    .select((post) => ({ ...post!, titleLength: post!.title.length }));
  expect(await nativeSpec.execute()).toEqual({
    id: "post_1",
    title: "Hello",
    likes: 1,
    secret: "x",
    titleLength: 5,
  });

  const memoryDb = createMemoryStartDb(appSchema);
  await memoryDb.a.post.create({ id: "post_1", title: "Hello", likes: 1, secret: "x" });
  const memorySpec = memoryDb.q.post
    .byId("post_1")
    .select((post) => ({ ...post!, titleLength: post!.title.length }));
  expect(await memorySpec.execute()).toEqual({
    id: "post_1",
    title: "Hello",
    likes: 1,
    secret: "x",
    titleLength: 5,
  });
});

test("chains select() after as(view) and re-emits when related collection changes", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 1, secret: "x" });
  const postCard = db.view("post", { id: true, title: true });

  const observed: Array<unknown> = [];
  const unsubscribe = db.q.post
    .byId("post_1")
    .as(postCard)
    .select((post) => ({ slug: post?.title.toLowerCase() ?? "" }))
    .subscribe((value) => {
      observed.push(value);
    });

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.at(-1)).toEqual({ slug: "hello" });

  await db.a.post.patch({ id: "post_1", changes: { title: "Updated" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.at(-1)).toEqual({ slug: "updated" });

  unsubscribe();
});

test("chains as(view) before select() and re-emits when a related collection changes", async () => {
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
      post: entity(
        passthroughSchema<{
          id: string;
          authorId: string;
          title: string;
          likes: number;
          secret: string;
        }>(),
        {
          key: "id",
          indexes: ["authorId"],
          relationships: (api) => ({
            author: api.one("user", { local: "authorId", foreign: "id" }),
          }),
        },
      ),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.user.create({ id: "user_1", name: "Alice" });
  await db.a.post.create({
    id: "post_1",
    authorId: "user_1",
    title: "Hello",
    likes: 0,
    secret: "x",
  });
  const authorCard = db.view("user", { id: true, name: true });
  const postCard = db.view("post", { id: true, title: true, author: authorCard });

  const observed: Array<unknown> = [];
  const unsubscribe = db.q.post
    .byId("post_1")
    .as(postCard)
    .select((post) => ({ id: post!.id, authorName: post!.author?.name ?? "" }))
    .subscribe((value) => {
      observed.push(value);
    });

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.at(-1)).toEqual({ id: "post_1", authorName: "Alice" });

  await db.a.user.patch({ id: "user_1", changes: { name: "Alicia" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(observed.at(-1)).toEqual({ id: "post_1", authorName: "Alicia" });

  unsubscribe();
});

test("freezeView deeply freezes a projected value", () => {
  const userCard = freezeView.bind(null);
  const schema = defineDbSchema({
    entities: {
      user: entity(passthroughSchema<{ id: string; name: string; nested: { tag: string } }>(), {
        key: "id",
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  const card = db.view("user", { id: true, name: true });
  const user = { id: "u1", name: "Alice", email: "x", nested: { tag: "t" } };
  const frozen = freezeView(card, user);
  expect(Object.isFrozen(frozen)).toBe(true);
  expect(() => {
    (frozen as { name: string }).name = "Bob";
  }).toThrow();
  void userCard;
});

test("stripVirtualProps drops __proto__/constructor/prototype keys from inserts", () => {
  const db = createStartDbFromSchema(appSchema);
  const collection = db.collections.post as unknown as {
    insert: (value: Record<string, unknown>) => unknown;
    values: () => ReadonlyArray<Record<string, unknown>>;
  };
  const polluted = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(polluted, "id", { value: "post_1", enumerable: true });
  Object.defineProperty(polluted, "title", { value: "Hello", enumerable: true });
  Object.defineProperty(polluted, "likes", { value: 0, enumerable: true });
  Object.defineProperty(polluted, "secret", { value: "x", enumerable: true });
  Object.defineProperty(polluted, "__proto__", {
    value: { polluted: "yes" },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(polluted, "constructor", {
    value: { polluted: "yes" },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(polluted, "prototype", {
    value: { polluted: "yes" },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  collection.insert(polluted);
  const values = collection.values();
  expect(values).toHaveLength(1);
  expect(values[0]).not.toHaveProperty("__proto__");
  expect(values[0]).not.toHaveProperty("constructor");
  expect(values[0]).not.toHaveProperty("prototype");
  expect(values[0]).toEqual({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  expect(({} as { polluted?: string }).polluted).toBeUndefined();
});

test("replaceDraft drops __proto__/constructor/prototype keys from update payloads", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const polluted = { id: "post_1", title: "Polluted" } as Record<string, unknown>;
  Object.defineProperty(polluted, "__proto__", {
    value: { polluted: "yes" },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(polluted, "constructor", {
    value: { polluted: "yes" },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const collection = db.collections.post as unknown as {
    update: (
      id: string,
      updater: (value: Record<string, unknown>) => Record<string, unknown>,
    ) => unknown;
  };
  collection.update("post_1", () => polluted);
  const updated = await db.q.post.byId("post_1").execute();
  expect(updated).toMatchObject({ id: "post_1", title: "Polluted" });
  expect(Object.prototype.hasOwnProperty.call(updated, "__proto__")).toBe(false);
  expect(Object.prototype.hasOwnProperty.call(updated, "constructor")).toBe(false);
  expect(({} as { polluted?: string }).polluted).toBeUndefined();
});

test("pickView fast path returns only the selected keys for simple views", () => {
  const db = createStartDbFromSchema(appSchema);
  const postCard = db.view("post", { id: true, title: true });
  const result = pickView(postCard, {
    id: "post_1",
    title: "Hello",
    likes: 5,
    secret: "hidden",
  });
  expect(result).toEqual({ id: "post_1", title: "Hello" });
  expect(result).not.toHaveProperty("likes");
  expect(result).not.toHaveProperty("secret");
});

test("pickView recurses through nested views with null and undefined values", () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(passthroughSchema<{ id: string; title: string; authorId: string | null }>(), {
        key: "id",
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
        }),
      }),
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
    },
  });
  const db = createStartDbFromSchema(schema);
  const userCard = db.view("user", { id: true, name: true });
  const postCard = db.view("post", {
    id: true,
    title: true,
    author: userCard,
  });
  const withAuthor = pickView(postCard, {
    id: "p1",
    title: "Hello",
    authorId: "u1",
  });
  expect(withAuthor).toEqual({
    id: "p1",
    title: "Hello",
    author: undefined,
  });
  const withoutAuthor = pickView(postCard, {
    id: "p2",
    title: "World",
    authorId: null,
  });
  expect(withoutAuthor).toEqual({
    id: "p2",
    title: "World",
    author: undefined,
  });
});

test("materializeView resolves a 'one' relationship using the first matching related row", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(passthroughSchema<{ id: string; title: string; authorId: string }>(), {
        key: "id",
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
        }),
      }),
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
    },
  });
  const db = createStartDbFromSchema(schema, {
    collections: () => ({}),
  });
  await db.a.user.create({ id: "u1", name: "Alice" });
  await db.a.user.create({ id: "u2", name: "Bob" });
  await db.a.post.create({ id: "p1", title: "Hello", authorId: "u1" });
  const userCard = db.view("user", { id: true, name: true });
  const postCard = db.view("post", {
    id: true,
    title: true,
    author: userCard,
  });
  const spec = db.q.post.byId("p1").as(postCard);
  const result = await spec.execute();
  expect(result).toEqual({ id: "p1", title: "Hello", author: { id: "u1", name: "Alice" } });
});

test("inMemory relationship query returns a single row for 'one' cardinality", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(passthroughSchema<{ id: string; title: string; authorId: string }>(), {
        key: "id",
        relationships: (api) => ({
          author: api.one("user", { local: "authorId", foreign: "id" }),
        }),
      }),
      user: entity(passthroughSchema<{ id: string; name: string }>(), { key: "id" }),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.user.create({ id: "u1", name: "Alice" });
  await db.a.post.create({ id: "p1", title: "Hello", authorId: "u1" });
  const author = await db.q.post.author("p1").execute();
  expect(author).toEqual({ id: "u1", name: "Alice" });
  const missing = await db.q.post.author("does-not-exist").execute();
  expect(missing).toBeUndefined();
});

test("pickView handles rows with a __proto__ own property without polluting Object.prototype", () => {
  const db = createStartDbFromSchema(appSchema);
  const postCard = db.view("post", { id: true, title: true });
  const source = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(source, "id", { value: "p1", enumerable: true });
  Object.defineProperty(source, "title", { value: "Hello", enumerable: true });
  Object.defineProperty(source, "__proto__", {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const result = pickView(postCard, source as never);
  expect(result).toEqual({ id: "p1", title: "Hello" });
  expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
});
