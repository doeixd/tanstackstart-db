import { describe, expectTypeOf, it } from "vite-plus/test";
import { createCollection } from "@tanstack/db";
import type { InferDbActionInput, InferDbActionResult } from "../src/action.ts";
import { createStartDbFromSchema } from "../src/db.ts";
import { createLiveClient, liveCollectionOptions } from "../src/live-client.ts";
import {
  paginatedCollectionOptions,
  type PaginationLoadResult,
  type PaginationState,
} from "../src/pagination.ts";
import type { DbQuerySpec, InferDbQueryResult } from "../src/query.ts";
import { useListView, useLiveCollection } from "../src/react.ts";
import {
  defineDbSchema,
  entity,
  passthrough,
  type EntityInput,
  type EntityOutput,
  type InferEntity,
  type InferEntityInput,
  type InferEntityOutput,
  type StandardSchemaV1,
} from "../src/schema.ts";
import { pickView, type InferView, type InferViewEntity } from "../src/view.ts";

type User = {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly role: "admin" | "member";
};

type PostInput = {
  readonly id: string;
  readonly authorId: string;
  readonly title: string;
  readonly likes?: number;
  readonly published?: boolean;
};

type PostOutput = {
  readonly id: string;
  readonly authorId: string;
  readonly title: string;
  readonly likes: number;
  readonly published: boolean;
};

type Comment = {
  readonly id: string;
  readonly postId: string;
  readonly body: string;
};

// Standard Schema v1 where `types?` is optional and Input !== Output (defaults fill optional fields).
const postStandardSchema: StandardSchemaV1<PostInput, PostOutput> = {
  "~standard": {
    version: 1,
    vendor: "test-standard-schema",
    validate: (value: unknown) => {
      const input = value as PostInput;
      return {
        value: {
          id: input.id,
          authorId: input.authorId,
          title: input.title,
          likes: input.likes ?? 0,
          published: input.published ?? false,
        },
      };
    },
  },
};

const userEntity = entity(passthrough<User>(), {
  key: "id",
  indexes: ["role"],
  relationships: (api) => ({
    posts: api.many("post", { local: "id", foreign: "authorId" }),
  }),
});

const postEntity = entity(postStandardSchema, {
  key: "id",
  indexes: ["authorId"],
  relationships: (api) => ({
    author: api.one("user", { local: "authorId", foreign: "id" }),
    comments: api.many("comment", { local: "id", foreign: "postId" }),
  }),
});

const commentEntity = entity(passthrough<Comment>(), {
  key: "id",
  indexes: ["postId"],
});

const schema = defineDbSchema({
  entities: {
    user: userEntity,
    post: postEntity,
    comment: commentEntity,
  },
});

const db = createStartDbFromSchema(schema);

const userCardView = db.view("user", { id: true, name: true });
const commentSummaryView = db.view("comment", { id: true, body: true });
const postCardView = db.view("post", { id: true, title: true, likes: true });
const postDetailView = db.view("post", {
  id: true,
  title: true,
  author: userCardView,
  comments: commentSummaryView,
});

describe("schema & Standard Schema v1 type contracts", () => {
  it("preserves exact types for passthrough<T>() and distinct Input vs Output for Standard Schema v1", () => {
    expectTypeOf<EntityInput<typeof userEntity>>().toEqualTypeOf<User>();
    expectTypeOf<EntityOutput<typeof userEntity>>().toEqualTypeOf<User>();
    expectTypeOf<InferEntity<typeof userEntity>>().toEqualTypeOf<User>();

    expectTypeOf<InferEntityInput<typeof postEntity>>().toEqualTypeOf<PostInput>();
    expectTypeOf<InferEntityOutput<typeof postEntity>>().toEqualTypeOf<PostOutput>();
    expectTypeOf<InferEntity<typeof postEntity>>().toEqualTypeOf<PostOutput>();

    const checkCreateAndOutput = () => {
      // Optional defaulted fields (`likes?`, `published?`) may be omitted on create.
      const submission = db.a.post.create({
        id: "p1",
        authorId: "u1",
        title: "Hello",
      });
      expectTypeOf(submission.result).toEqualTypeOf<Promise<PostOutput>>();

      // Query outputs have required `likes: number` and `published: boolean`.
      const queried = db.q.post.byId("p1").execute();
      expectTypeOf(queried).toEqualTypeOf<Promise<PostOutput | undefined>>();

      // @ts-expect-error - missing required `authorId` field on PostInput
      void db.a.post.create({ id: "p2", title: "Missing author" });

      // @ts-expect-error - `likes` must be a number when provided
      void db.a.post.create({ id: "p3", authorId: "u1", title: "Bad likes", likes: "ten" });
    };
    void checkCreateAndOutput;
  });
});

describe("generated query type contracts", () => {
  it("types byId, get, require, all, list, indexes, and relationships accurately", () => {
    const byIdSpec = db.q.user.byId("u1");
    const getSpec = db.q.user.get("u1");
    const requireSpec = db.q.user.require("u1");
    const allSpec = db.q.post.all();
    const listSpec = db.q.post.list();
    const byAuthorSpec = db.q.post.byAuthor("u1");
    const byRoleSpec = db.q.user.byRole("admin");
    const authorSpec = db.q.post.author("p1");
    const commentsSpec = db.q.post.comments("p1");
    const userPostsSpec = db.q.user.posts("u1");

    expectTypeOf(byIdSpec).toEqualTypeOf<DbQuerySpec<User | undefined, "user">>();
    expectTypeOf(getSpec).toEqualTypeOf<DbQuerySpec<User | undefined, "user">>();
    expectTypeOf(requireSpec).toEqualTypeOf<DbQuerySpec<User, "user">>();
    expectTypeOf(allSpec).toEqualTypeOf<DbQuerySpec<ReadonlyArray<PostOutput>, "post">>();
    expectTypeOf(listSpec).toEqualTypeOf<DbQuerySpec<ReadonlyArray<PostOutput>, "post">>();
    expectTypeOf(byAuthorSpec).toEqualTypeOf<DbQuerySpec<ReadonlyArray<PostOutput>, "post">>();
    expectTypeOf(byRoleSpec).toEqualTypeOf<DbQuerySpec<ReadonlyArray<User>, "user">>();
    expectTypeOf(authorSpec).toEqualTypeOf<DbQuerySpec<User | undefined, "user">>();
    expectTypeOf(commentsSpec).toEqualTypeOf<DbQuerySpec<ReadonlyArray<Comment>, "comment">>();
    expectTypeOf(userPostsSpec).toEqualTypeOf<DbQuerySpec<ReadonlyArray<PostOutput>, "post">>();

    expectTypeOf<InferDbQueryResult<typeof byIdSpec>>().toEqualTypeOf<User | undefined>();
    expectTypeOf<InferDbQueryResult<typeof requireSpec>>().toEqualTypeOf<User>();
    expectTypeOf<InferDbQueryResult<typeof listSpec>>().toEqualTypeOf<ReadonlyArray<PostOutput>>();

    const checkInvalidIndexArgs = () => {
      // @ts-expect-error - authorId index expects string, not number
      void db.q.post.byAuthor(123);

      // @ts-expect-error - role index expects "admin" | "member"
      void db.q.user.byRole("guest");
    };
    void checkInvalidIndexArgs;
  });
});

describe("DbQuerySpec.as(view) & cardinality combinators", () => {
  it("preserves list cardinality, nullability, required narrowing, idempotency, and entity matching", () => {
    const listAsView = db.q.post.list().as(postCardView);
    const byIdAsView = db.q.post.byId("p1").as(postCardView);
    const requiredAfterAs = db.q.post.byId("p1").as(postCardView).required();
    const asAfterRequired = db.q.post.byId("p1").required().as(postCardView);
    const idempotentList = db.q.post.list().list();
    const idempotentMany = db.q.post.list().many();
    const idempotentViewList = db.q.post.list().as(postCardView).list();
    const idempotentViewMany = db.q.post.list().as(postCardView).many();
    const relAuthorView = db.q.post.author("p1").as(userCardView);

    expectTypeOf(listAsView).toEqualTypeOf<
      DbQuerySpec<ReadonlyArray<InferView<typeof postCardView>>, "post">
    >();
    expectTypeOf(listAsView.execute()).toEqualTypeOf<
      Promise<ReadonlyArray<InferView<typeof postCardView>>>
    >();
    expectTypeOf(byIdAsView).toEqualTypeOf<
      DbQuerySpec<InferView<typeof postCardView> | undefined, "post">
    >();
    expectTypeOf(requiredAfterAs).toEqualTypeOf<
      DbQuerySpec<InferView<typeof postCardView>, "post">
    >();
    expectTypeOf(asAfterRequired).toEqualTypeOf<
      DbQuerySpec<InferView<typeof postCardView>, "post">
    >();
    expectTypeOf(idempotentList).toEqualTypeOf<DbQuerySpec<ReadonlyArray<PostOutput>, "post">>();
    expectTypeOf(idempotentMany).toEqualTypeOf<DbQuerySpec<ReadonlyArray<PostOutput>, "post">>();
    expectTypeOf(idempotentViewList).toEqualTypeOf<
      DbQuerySpec<ReadonlyArray<InferView<typeof postCardView>>, "post">
    >();
    expectTypeOf(idempotentViewMany).toEqualTypeOf<
      DbQuerySpec<ReadonlyArray<InferView<typeof postCardView>>, "post">
    >();
    expectTypeOf(relAuthorView).toEqualTypeOf<
      DbQuerySpec<InferView<typeof userCardView> | undefined, "user">
    >();

    const checkWrongEntityView = () => {
      // @ts-expect-error - cannot apply a "user" view to a "post" byId query
      void db.q.post.byId("p1").as(userCardView);

      // @ts-expect-error - cannot apply a "user" view to a "post" list query
      void db.q.post.list().as(userCardView);

      // @ts-expect-error - relationship query targets "user", not "post"
      void db.q.post.author("p1").as(postCardView);
    };
    void checkWrongEntityView;
  });
});

describe("DbView masking & nested relationship projections", () => {
  it("projects exact field types, hides unselected fields, and types nested one/many views", () => {
    expectTypeOf<InferViewEntity<typeof postCardView>>().toEqualTypeOf<PostOutput>();
    expectTypeOf<InferView<typeof userCardView>>().toEqualTypeOf<
      Readonly<{ id: string; name: string }>
    >();

    const checkProjectedShapes = (
      userCard: InferView<typeof userCardView>,
      postCard: InferView<typeof postCardView>,
      postDetail: InferView<typeof postDetailView>,
      rawPost: PostOutput,
    ) => {
      expectTypeOf(userCard.id).toEqualTypeOf<string>();
      expectTypeOf(userCard.name).toEqualTypeOf<string>();

      // @ts-expect-error - unselected field `email` is masked out
      void userCard.email;
      // @ts-expect-error - unselected field `role` is masked out
      void userCard.role;

      expectTypeOf(postCard.id).toEqualTypeOf<string>();
      expectTypeOf(postCard.title).toEqualTypeOf<string>();
      expectTypeOf(postCard.likes).toEqualTypeOf<number>();

      // @ts-expect-error - unselected field `published` is masked out
      void postCard.published;

      expectTypeOf(postDetail.author).toEqualTypeOf<InferView<typeof userCardView> | undefined>();
      expectTypeOf(postDetail.comments).toEqualTypeOf<
        ReadonlyArray<InferView<typeof commentSummaryView>>
      >();

      // @ts-expect-error - unselected field `likes` is not on postDetailView
      void postDetail.likes;
      // @ts-expect-error - nested userCardView masks out `email`
      void postDetail.author?.email;

      const picked = pickView(postCardView, rawPost);
      expectTypeOf(picked).toEqualTypeOf<InferView<typeof postCardView>>();

      // @ts-expect-error - unknown selection field with no keys in common with User
      void db.view("user", { unknownField: true });

      // @ts-expect-error - `author` relationship targets "user", not "comment"
      void db.view("post", { id: true, author: commentSummaryView });
    };
    void checkProjectedShapes;
  });
});

describe("DbAction inference, .with() binding & CRUD validation", () => {
  it("infers non-void action inputs/results, omits bound keys, and rejects invalid passthrough CRUD inputs", () => {
    expectTypeOf<InferDbActionInput<typeof db.a.post.create>>().toEqualTypeOf<PostInput>();
    expectTypeOf<InferDbActionResult<typeof db.a.post.create>>().toEqualTypeOf<PostOutput>();
    expectTypeOf<InferDbActionResult<typeof db.a.post.delete>>().toEqualTypeOf<
      PostOutput | undefined
    >();

    const renamePost = db.action("post.rename", {
      run: ({ input }: { readonly input: { readonly id: string; readonly title: string } }) => ({
        id: input.id,
        title: input.title,
        renamed: true as const,
      }),
    });

    expectTypeOf<InferDbActionInput<typeof renamePost>>().toEqualTypeOf<{
      readonly id: string;
      readonly title: string;
    }>();
    expectTypeOf<InferDbActionResult<typeof renamePost>>().toEqualTypeOf<{
      id: string;
      title: string;
      renamed: true;
    }>();

    const renameSpecificPost = renamePost.with({ id: "p1" });
    expectTypeOf<InferDbActionInput<typeof renameSpecificPost>>().toEqualTypeOf<{
      readonly title: string;
    }>();
    expectTypeOf<InferDbActionResult<typeof renameSpecificPost>>().toEqualTypeOf<{
      id: string;
      title: string;
      renamed: true;
    }>();

    const checkActionCalls = () => {
      void renameSpecificPost({ title: "New Title" });

      // @ts-expect-error - `title` is still required after binding `id`
      void renameSpecificPost({});

      // @ts-expect-error - `id` was bound and omitted from required input
      void renameSpecificPost({ id: "p1", title: "New Title" });

      // Valid passthrough CRUD create
      void db.a.user.create({
        id: "u1",
        name: "Alice",
        email: "alice@example.com",
        role: "admin",
      });

      // @ts-expect-error - missing required `email` and `role` on passthrough<User>()
      void db.a.user.create({ id: "u2", name: "Bob" });

      void db.a.user.create({
        id: "u3",
        name: "Carol",
        email: "carol@example.com",
        // @ts-expect-error - invalid `role` union member on passthrough<User>()
        role: "owner",
      });

      // @ts-expect-error - wrong field type in patch changes
      void db.a.user.patch({ id: "u1", changes: { name: 42 } });

      // @ts-expect-error - update value missing required fields
      void db.a.user.update({ id: "u1", value: { id: "u1", name: "Alice" } });

      // @ts-expect-error - delete requires `id`
      void db.a.user.delete({});
    };
    void checkActionCalls;
  });
});

describe("React live & paginated collection hooks without casts", () => {
  it("types useLiveCollection (with and without view) and useListView cleanly", () => {
    const checkHooks = () => {
      const live = createLiveClient({ url: "/api/live" });
      const livePosts = createCollection(
        liveCollectionOptions<PostOutput>({
          id: "typed-live-posts",
          entity: "post",
          live,
        }),
      );

      const rawItems = useLiveCollection({ collection: livePosts });
      expectTypeOf(rawItems).toMatchTypeOf<ReadonlyArray<PostOutput>>();
      expectTypeOf(rawItems[0].title).toEqualTypeOf<string>();

      const projectedItems = useLiveCollection({
        collection: livePosts,
        view: postCardView,
      });
      expectTypeOf(projectedItems).toEqualTypeOf<ReadonlyArray<InferView<typeof postCardView>>>();

      const paginatedPosts = createCollection(
        paginatedCollectionOptions<PostOutput>({
          id: "typed-paginated-posts",
          getKey: (item) => item.id,
          pageSize: 20,
          cursor: "id",
          fetchPage: async () => ({ items: [], hasNextPage: false }),
        }),
      );

      const [items, loadNext, loadPrevious, state] = useListView({
        collection: paginatedPosts,
        view: postCardView,
      });

      expectTypeOf(items).toEqualTypeOf<ReadonlyArray<InferView<typeof postCardView>>>();
      expectTypeOf(loadNext).toEqualTypeOf<(() => Promise<PaginationLoadResult>) | undefined>();
      expectTypeOf(loadPrevious).toEqualTypeOf<(() => Promise<PaginationLoadResult>) | undefined>();
      expectTypeOf(state).toMatchTypeOf<PaginationState>();
    };
    void checkHooks;
  });
});
