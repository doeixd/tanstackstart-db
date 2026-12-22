import { expect, test } from "vite-plus/test";
import { createElement } from "react";
import { createStartDbFromSchema, isDbActionSubmission } from "../src/index.ts";
import { defineDbSchema, entity } from "../src/schema.ts";
import {
  createMemoryStartDb,
  fixture,
  flushMicrotasks,
  listFixture,
  mockDbAction,
  seedCollections,
  waitFor,
} from "../src/testing.ts";
import { renderDbComponent } from "../src/testing-react.ts";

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

test("creates engine-free memory DBs for testing fallbacks", async () => {
  const db = createMemoryStartDb(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });

  expect(db.collections.post.engine).toBeUndefined();
  expect(db.q.post.byId("post_1").queryBuilder).toBeUndefined();
  expect(await db.q.post.byId("post_1").execute()).toMatchObject({ title: "Hello" });
});

test("createMemoryStartDb seeds the in-memory executor and supports query/execute", async () => {
  const db = createMemoryStartDb(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const post = await db.q.post.byId("post_1").execute();
  expect(post).toMatchObject({ id: "post_1", title: "Hello" });
  const all = await db.q.post.all().execute();
  expect(all).toHaveLength(1);
});

test("seedCollections bulk-inserts rows into the named collections", () => {
  const db = createMemoryStartDb(appSchema);
  seedCollections(db, {
    post: [
      { id: "post_1", title: "Hello", likes: 0, secret: "x" },
      { id: "post_2", title: "World", likes: 0, secret: "y" },
    ],
  });
  expect(db.collections.post.values()).toHaveLength(2);
  expect(db.collections.post.get("post_2")).toMatchObject({ title: "World" });
});

test("fixture and listFixture shape their return type to the view's projection", () => {
  const db = createStartDbFromSchema(appSchema);
  const postCard = db.view("post", { id: true, title: true });
  const single = fixture(postCard, { id: "p1", title: "Hello" });
  expect(single).toEqual({ id: "p1", title: "Hello" });
  const list = listFixture(postCard, 2, (i) => ({ id: `p${i}`, title: `Post ${i}` }));
  expect(list).toEqual([
    { id: "p0", title: "Post 0" },
    { id: "p1", title: "Post 1" },
  ]);
});

test("mockDbAction returns a thenable submission that resolves with the handler's return value", async () => {
  const likePost = mockDbAction<{ postId: string }, { postId: string; likes: number }>(
    async ({ postId }) => ({ postId, likes: 1 }),
  );
  const submission = likePost({ postId: "p1" });
  expect(isDbActionSubmission(submission)).toBe(true);
  const result = await submission;
  expect(result).toEqual({ postId: "p1", likes: 1 });
});

test("renderDbComponent renders a component factory to its HTML string", async () => {
  const Greeting = (props: { name: string }) => createElement("h1", null, `Hello, ${props.name}!`);
  const { html, props } = await renderDbComponent(Greeting, { name: "world" });
  expect(html).toBe("<h1>Hello, world!</h1>");
  expect(props).toEqual({ name: "world" });
});

test("waitFor resolves once a predicate is true and times out otherwise", async () => {
  let count = 0;
  const id = setInterval(() => {
    count += 1;
  }, 5);
  try {
    await waitFor(() => count >= 3, { intervalMs: 5, timeoutMs: 500 });
    expect(count).toBeGreaterThanOrEqual(3);
  } finally {
    clearInterval(id);
  }
  await expect(waitFor(() => false, { intervalMs: 5, timeoutMs: 20 })).rejects.toThrowError(
    /timed out/,
  );
});

test("flushMicrotasks advances the microtask queue the requested number of times", async () => {
  let observed = 0;
  void Promise.resolve().then(() => {
    observed += 1;
  });
  void Promise.resolve().then(() => {
    observed += 1;
  });
  expect(observed).toBe(0);
  await flushMicrotasks(1);
  expect(observed).toBe(2);
});

test("type-level: InferEntity, InferView, and InferDbQueryResult narrow correctly", async () => {
  const db = createStartDbFromSchema(appSchema);
  await db.a.post.create({ id: "post_1", title: "Hello", likes: 0, secret: "x" });
  const postCard = db.view("post", { id: true, title: true });
  const result = await db.q.post.byId("post_1").as(postCard).execute();
  if (!result) throw new Error("expected post");
  const id: string = result.id;
  const title: string = result.title;
  expect(typeof id).toBe("string");
  expect(typeof title).toBe("string");
});

test("type-level: generated helpers preserve schema input, index, relationship, and view types", async () => {
  const schema = defineDbSchema({
    entities: {
      post: entity(
        {
          "~standard": {
            version: 1 as const,
            vendor: "test",
            validate: (value: unknown) => {
              const post = value as { id: string; authorId: string; likes?: number };
              return { value: { ...post, likes: post.likes ?? 0 } };
            },
            types: undefined as unknown as {
              input: { id: string; authorId: string; likes?: number };
              output: { id: string; authorId: string; likes: number };
            },
          },
        },
        {
          key: "id",
          indexes: ["authorId"],
          relationships: (api) => ({
            comments: api.many("comment", { local: "id", foreign: "postId" }),
          }),
        },
      ),
      comment: entity(passthroughSchema<{ id: string; postId: string; body: string }>(), {
        key: "id",
      }),
    },
  });
  const db = createStartDbFromSchema(schema);
  await db.a.post.create({ id: "post_1", authorId: "user_1" });
  const indexed: ReadonlyArray<{ id: string; authorId: string; likes: number }> = await db.q.post
    .byAuthor("user_1")
    .execute();
  const related: ReadonlyArray<{ id: string; postId: string; body: string }> = await db.q.post
    .comments("post_1")
    .execute();
  const commentCard = db.view("comment", { body: true });
  db.view("post", { comments: commentCard });

  const typeCheckOnly = () => {
    // @ts-expect-error authorId index values are strings
    db.q.post.byAuthor(123);
    const postCard = db.view("post", { id: true });
    // @ts-expect-error comments targets comment views
    db.view("post", { comments: postCard });
    // @ts-expect-error entity keys must exist on schema output
    entity(passthroughSchema<{ id: string }>(), { key: "missing" });
    // @ts-expect-error indexes must exist on schema output
    entity(passthroughSchema<{ id: string }>(), { key: "id", indexes: ["missing"] });
    entity(passthroughSchema<{ id: string }>(), {
      key: "id",
      relationships: (api) => ({
        // @ts-expect-error local relationship fields must exist on schema output
        comments: api.many("comment", { local: "missing", foreign: "postId" }),
      }),
    });
  };
  void typeCheckOnly;

  expect(indexed).toHaveLength(1);
  expect(related).toEqual([]);
});
