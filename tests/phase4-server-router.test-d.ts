import { describe, expectTypeOf, it } from "vite-plus/test";
import { createStartDbFromSchema, type DbSnapshot, type InferView } from "../src/index.ts";
import {
  createDbFileRouteFactory as createReactFileRouteFactory,
  type BuiltDbFileRoute as ReactBuiltDbFileRoute,
  type InferDbRouteParams as InferReactRouteParams,
} from "../src/react/route.ts";
import {
  composeDbRouteFragments as composeReactFragments,
  type ExtractRouteParams,
  type RouteParams,
} from "../src/route-core.ts";
import { defineDbSchema, entity, passthrough, type StandardSchemaV1 } from "../src/schema.ts";
import {
  createDbServerAction,
  createDbServerHandler,
  createDbServerQuery,
  preloadDbRoute,
} from "../src/server.ts";
import {
  createDbFileRouteFactory as createSolidFileRouteFactory,
  type BuiltDbFileRoute as SolidBuiltDbFileRoute,
  type InferDbRouteParams as InferSolidRouteParams,
} from "../src/solid/route.ts";

interface User {
  readonly id: string;
  readonly name: string;
  readonly secret: string;
}

interface Post {
  readonly id: string;
  readonly authorId: string;
  readonly title: string;
  readonly likes: number;
  readonly secret: string;
}

interface Comment {
  readonly id: string;
  readonly postId: string;
  readonly body: string;
}

const schema = defineDbSchema({
  entities: {
    user: entity(passthrough<User>(), { key: "id" }),
    post: entity(passthrough<Post>(), {
      key: "id",
      indexes: ["authorId"],
      relationships: (api) => ({
        author: api.one("user", { local: "authorId", foreign: "id" }),
        comments: api.many("comment", { local: "id", foreign: "postId" }),
      }),
    }),
    comment: entity(passthrough<Comment>(), {
      key: "id",
      indexes: ["postId"],
    }),
  },
});

const db = createStartDbFromSchema(schema);
const postCardView = db.view("post", { id: true, title: true, authorId: true });
const userCardView = db.view("user", { id: true, name: true });

describe("Phase 4.3: RouteParams & ExtractRouteParams type contracts", () => {
  it("extracts literal $param segments and falls back to Record<string, string> for static or dynamic paths", () => {
    expectTypeOf<ExtractRouteParams<"/posts/$postId">>().toEqualTypeOf<{
      readonly postId: string;
    }>();
    expectTypeOf<RouteParams<"/posts/$postId/comments/$commentId">>().toEqualTypeOf<{
      readonly postId: string;
      readonly commentId: string;
    }>();
    expectTypeOf<RouteParams<"/posts/$postId/edit">>().toEqualTypeOf<{
      readonly postId: string;
    }>();
    expectTypeOf<RouteParams<"/about">>().toEqualTypeOf<Record<string, string>>();
    expectTypeOf<RouteParams<string>>().toEqualTypeOf<Record<string, string>>();
  });
});

describe("Phase 4.3: React & Solid route builder typed params & build() contracts", () => {
  it("infers strict $param keys on React routes and rejects nonexistent param access", () => {
    const createDbFileRoute = createReactFileRouteFactory({ db });

    const route = createDbFileRoute("/posts/$postId/comments/$commentId")
      .validateSearch((search) => ({
        tab: typeof search.tab === "string" ? search.tab : "all",
      }))
      .beforeLoad(({ params }) => {
        expectTypeOf(params).toEqualTypeOf<{
          readonly postId: string;
          readonly commentId: string;
        }>();
        // @ts-expect-error - nonExistent is not a param in "/posts/$postId/comments/$commentId"
        void params.nonExistent;
        return {};
      })
      .loaderDeps(({ search }) => ({ tab: search.tab }))
      .queries(({ params, q }) => {
        expectTypeOf(params).toEqualTypeOf<{
          readonly postId: string;
          readonly commentId: string;
        }>();
        // @ts-expect-error - nonExistent is not a param in "/posts/$postId/comments/$commentId"
        void params.nonExistent;
        return {
          post: q.post.byId(params.postId).as(postCardView).required(),
          comment: q.comment.byId(params.commentId).required(),
        };
      });

    expectTypeOf<InferReactRouteParams<typeof route>>().toEqualTypeOf<{
      readonly postId: string;
      readonly commentId: string;
    }>();

    const built = route.build();
    expectTypeOf(built).toMatchTypeOf<
      ReactBuiltDbFileRoute<
        {
          readonly post: InferView<typeof postCardView>;
          readonly comment: Comment;
        },
        "/posts/$postId/comments/$commentId"
      >
    >();
    expectTypeOf(built.useParams()).toEqualTypeOf<{
      readonly postId: string;
      readonly commentId: string;
    }>();

    const checkLoadParams = async () => {
      await route.load({ params: { postId: "p1", commentId: "c1" } });
      // @ts-expect-error - missing required `commentId` param
      await route.load({ params: { postId: "p1" } });
    };
    void checkLoadParams;
  });

  it("infers strict $param keys on Solid routes and rejects nonexistent param access", () => {
    const createDbFileRoute = createSolidFileRouteFactory({ db });

    const route = createDbFileRoute("/posts/$postId/comments/$commentId")
      .validateSearch((search) => ({
        sort: typeof search.sort === "string" ? search.sort : "asc",
      }))
      .beforeLoad(({ params }) => {
        expectTypeOf(params).toEqualTypeOf<{
          readonly postId: string;
          readonly commentId: string;
        }>();
        // @ts-expect-error - nonExistent is not a param in "/posts/$postId/comments/$commentId"
        void params.nonExistent;
        return {};
      })
      .loaderDeps(({ search }) => ({ sort: search.sort }))
      .queries(({ params, q }) => {
        expectTypeOf(params).toEqualTypeOf<{
          readonly postId: string;
          readonly commentId: string;
        }>();
        // @ts-expect-error - nonExistent is not a param in "/posts/$postId/comments/$commentId"
        void params.nonExistent;
        return {
          post: q.post.byId(params.postId).as(postCardView).required(),
          comment: q.comment.byId(params.commentId).required(),
        };
      });

    expectTypeOf<InferSolidRouteParams<typeof route>>().toEqualTypeOf<{
      readonly postId: string;
      readonly commentId: string;
    }>();

    const built = route.build();
    expectTypeOf(built).toMatchTypeOf<
      SolidBuiltDbFileRoute<
        {
          readonly post: InferView<typeof postCardView>;
          readonly comment: Comment;
        },
        "/posts/$postId/comments/$commentId"
      >
    >();
    expectTypeOf(built.useParams()()).toEqualTypeOf<{
      readonly postId: string;
      readonly commentId: string;
    }>();

    const checkLoadParams = async () => {
      await route.load({ params: { postId: "p1", commentId: "c1" } });
      // @ts-expect-error - unknown param key
      await route.load({ params: { postId: "p1", wrongKey: "c1" } });
    };
    void checkLoadParams;
  });
});

describe("Phase 4.3: preloadDbRoute & server-function type contracts", () => {
  it("preserves exact StartDb query and view result types through preloadDbRoute", () => {
    const checkPreload = async () => {
      const res = await preloadDbRoute({
        db,
        params: { postId: "p1" },
        queries: ({ q, params }) => ({
          post: q.post.byId(params.postId).as(postCardView).required(),
          author: q.user.byId("u1").as(userCardView),
        }),
      });

      expectTypeOf(res.data.post).toEqualTypeOf<InferView<typeof postCardView>>();
      expectTypeOf(res.data.author).toEqualTypeOf<InferView<typeof userCardView> | undefined>();
      expectTypeOf(res.snapshot).toEqualTypeOf<DbSnapshot>();

      // @ts-expect-error - `secret` is masked out by `postCardView`
      void res.data.post.secret;

      const stage1 = ({
        q,
        params,
      }: {
        readonly q: typeof db.q;
        readonly params: { readonly postId: string };
        readonly data: Record<string, never>;
      }) => ({
        post: q.post.byId(params.postId).as(postCardView).required(),
      });
      const stagedRes = await preloadDbRoute(
        db,
        composeReactFragments(stage1, ({ q, data }) => ({
          author: q.user.byId(data.post.authorId).as(userCardView).required(),
        })),
        { params: { postId: "p1" } },
      );
      expectTypeOf(stagedRes.data.post).toEqualTypeOf<InferView<typeof postCardView>>();
      expectTypeOf(stagedRes.data.author).toEqualTypeOf<InferView<typeof userCardView>>();
    };
    void checkPreload;
  });

  it("infers Input, Result, RequestContext, and includeSnapshot end-to-end on createDbServerAction / createDbServerQuery / createDbServerHandler", () => {
    const createPostInput: StandardSchemaV1<
      { readonly title: string; readonly authorId: string },
      { readonly title: string; readonly authorId: string; readonly slug: string }
    > = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (v) => ({
          value: { ...(v as { title: string; authorId: string }), slug: "slug" },
        }),
      },
    };

    const createPost = createDbServerAction({
      getDb: (ctx: {
        readonly data: unknown;
        readonly context?: { readonly tenantId: string };
      }) => {
        void ctx.context?.tenantId;
        return db;
      },
      input: createPostInput,
      authorize: ({ input, context }) => {
        expectTypeOf(input).toEqualTypeOf<{
          readonly title: string;
          readonly authorId: string;
          readonly slug: string;
        }>();
        expectTypeOf(context).toEqualTypeOf<{ readonly tenantId: string } | undefined>();
        return true;
      },
      includeSnapshot: true,
      handler: async ({ a, input }) => {
        expectTypeOf(input.slug).toEqualTypeOf<string>();
        const created = await a.post.create({
          id: "p1",
          authorId: input.authorId,
          title: input.title,
          likes: 0,
          secret: "s",
        });
        return { id: created.id, slug: input.slug };
      },
    });

    const getPost = createDbServerQuery({
      db,
      input: (raw: { readonly id: string }) => ({ id: raw.id.trim() }),
      handler: async ({ q, input }) => q.post.byId(input.id).as(postCardView).required().execute(),
    });

    const listAll = createDbServerHandler({
      db,
      handler: async ({ q }) => q.post.all().as(postCardView).execute(),
    });

    const checkCalls = async () => {
      const created = await createPost({
        data: { title: "Hi", authorId: "u1" },
        context: { tenantId: "t1" },
      });
      expectTypeOf(created).toEqualTypeOf<{
        readonly data: { id: string; slug: string };
        readonly snapshot: DbSnapshot;
      }>();

      // @ts-expect-error - wrong input shape for Standard Schema action
      await createPost({ data: { title: 123, authorId: "u1" } });

      const fetched = await getPost({ data: { id: "p1" } });
      expectTypeOf(fetched).toEqualTypeOf<InferView<typeof postCardView>>();

      // @ts-expect-error - wrong input shape for function-validated query
      await getPost({ data: { id: 42 } });
      // @ts-expect-error - `secret` is masked out by `postCardView`
      void fetched.secret;

      const all = await listAll();
      expectTypeOf(all).toEqualTypeOf<ReadonlyArray<InferView<typeof postCardView>>>();
    };
    void checkCalls;
  });
});
