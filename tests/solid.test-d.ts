import { describe, expectTypeOf, it } from "vite-plus/test";
import { createCollection } from "@tanstack/db";
import type { Accessor, Element as SolidElement } from "solid-js";
import { createInfiniteQuery, createStartDbFromSchema } from "../src/index.ts";
import { createLiveClient, liveCollectionOptions } from "../src/live-client.ts";
import {
  paginatedCollectionOptions,
  type PaginationLoadResult,
  type PaginationState,
} from "../src/pagination.ts";
import { defineDbSchema, entity, passthrough } from "../src/schema.ts";
import {
  createDbAction,
  createDbAsyncQuery,
  createDbComponent,
  createDbFileRouteFactory,
  createDbLiveInfiniteQuery,
  createDbLiveQuery,
  createDbLiveQueryState,
  createListView,
  createLiveCollection,
  type DbActionStatus,
  type DbLiveQueryState,
  type InferDbRouteActions,
  type InferDbRouteComponentProps,
  type InferDbRouteData,
  type SolidLiveInfiniteQueryResult,
} from "../src/solid.ts";
import type { InferView } from "../src/view.ts";

type User = {
  readonly id: string;
  readonly name: string;
  readonly secret: string;
};

type Post = {
  readonly id: string;
  readonly authorId: string;
  readonly title: string;
  readonly likes: number;
  readonly secret: string;
};

const schema = defineDbSchema({
  entities: {
    user: entity(passthrough<User>(), { key: "id" }),
    post: entity(passthrough<Post>(), {
      key: "id",
      indexes: ["authorId"],
      relationships: (api) => ({
        author: api.one("user", { local: "authorId", foreign: "id" }),
      }),
    }),
  },
});

const db = createStartDbFromSchema(schema).extendActions(({ action }) => ({
  post: {
    like: action<{ readonly id: string; readonly delta: number }, number>({
      run: ({ input }) => input.delta,
    }),
  },
}));

const postCardView = db.view("post", { id: true, title: true, likes: true });
const userCardView = db.view("user", { id: true, name: true });

describe("SolidJS 2.0 query primitives type contracts", () => {
  it("types createDbLiveQuery, createDbLiveQueryState, createDbAsyncQuery, and createDbLiveInfiniteQuery", () => {
    const checkQueries = () => {
      const livePost = createDbLiveQuery(() => db.q.post.byId("p1").as(postCardView));
      expectTypeOf(livePost).toEqualTypeOf<Accessor<InferView<typeof postCardView> | undefined>>();

      const livePostState = createDbLiveQueryState(() => db.q.post.byId("p1").as(postCardView));
      expectTypeOf(livePostState).toEqualTypeOf<
        Accessor<DbLiveQueryState<InferView<typeof postCardView> | undefined>>
      >();

      const asyncPost = createDbAsyncQuery(() => db.q.post.byId("p1").as(postCardView).required());
      expectTypeOf(asyncPost).toEqualTypeOf<Accessor<InferView<typeof postCardView>>>();

      const infSpec = createInfiniteQuery({
        pageSpec: (_cursor: number) => db.q.post.all().as(postCardView),
        initialPageParam: 0,
        getNextPageParam: (_last, all) => (all.length < 3 ? all.length : undefined),
      });
      const inf = createDbLiveInfiniteQuery(infSpec);
      expectTypeOf(inf).toEqualTypeOf<
        SolidLiveInfiniteQueryResult<ReadonlyArray<InferView<typeof postCardView>>, number>
      >();

      // Negative cases: hidden `secret` field is stripped from view-projected queries
      const maybePost = livePost();
      if (maybePost) {
        expectTypeOf(maybePost.title).toEqualTypeOf<string>();
        // @ts-expect-error - hidden field `secret` is not on postCardView
        void maybePost.secret;
      }

      const readyPost = asyncPost();
      expectTypeOf(readyPost.likes).toEqualTypeOf<number>();
      // @ts-expect-error - hidden field `secret` is not on postCardView
      void readyPost.secret;
    };
    void checkQueries;
  });
});

describe("SolidJS 2.0 collection primitives type contracts", () => {
  it("types createListView and createLiveCollection (with and without view) and masks hidden fields", () => {
    const checkCollections = () => {
      const paginatedPosts = createCollection(
        paginatedCollectionOptions<Post>({
          id: "solid-typed-paginated",
          getKey: (item) => item.id,
          pageSize: 10,
          cursor: "id",
          fetchPage: async () => ({ items: [], hasNextPage: false }),
        }),
      );

      const listView = createListView({
        collection: paginatedPosts,
        view: postCardView,
      });

      expectTypeOf(listView.items).toEqualTypeOf<
        Accessor<ReadonlyArray<InferView<typeof postCardView>>>
      >();
      expectTypeOf(listView.state).toEqualTypeOf<Accessor<PaginationState>>();
      expectTypeOf(listView.loadNext).toEqualTypeOf<
        Accessor<(() => Promise<PaginationLoadResult>) | undefined>
      >();
      expectTypeOf(listView.loadPrevious).toEqualTypeOf<
        Accessor<(() => Promise<PaginationLoadResult>) | undefined>
      >();
      expectTypeOf(listView.refetch).toEqualTypeOf<() => Promise<PaginationLoadResult>>();

      const listFirst = listView.items()[0];
      if (listFirst) {
        expectTypeOf(listFirst.title).toEqualTypeOf<string>();
        // @ts-expect-error - hidden field `secret` is stripped by createListView view projection
        void listFirst.secret;
      }

      const live = createLiveClient({ url: "/api/live" });
      const livePosts = createCollection(
        liveCollectionOptions<Post>({
          id: "solid-typed-live",
          entity: "post",
          live,
        }),
      );

      const rawLive = createLiveCollection({ collection: livePosts });
      expectTypeOf(rawLive).toMatchTypeOf<Accessor<ReadonlyArray<Post>>>();
      const rawFirst = rawLive()[0];
      if (rawFirst) {
        expectTypeOf(rawFirst.title).toEqualTypeOf<string>();
        expectTypeOf(rawFirst.secret).toEqualTypeOf<string>();
      }

      const projectedLive = createLiveCollection({
        collection: livePosts,
        view: postCardView,
      });
      expectTypeOf(projectedLive).toEqualTypeOf<
        Accessor<ReadonlyArray<InferView<typeof postCardView>>>
      >();
      const projectedFirst = projectedLive()[0];
      if (projectedFirst) {
        expectTypeOf(projectedFirst.title).toEqualTypeOf<string>();
        // @ts-expect-error - hidden field `secret` is stripped by createLiveCollection view projection
        void projectedFirst.secret;
      }
    };
    void checkCollections;
  });
});

describe("SolidJS 2.0 action primitive type contracts", () => {
  it("types createDbAction runner accessors and rejects invalid run inputs", () => {
    const checkAction = () => {
      const runner = createDbAction(db.a.post.like);
      expectTypeOf(runner.pending).toEqualTypeOf<Accessor<boolean>>();
      expectTypeOf(runner.status).toEqualTypeOf<Accessor<DbActionStatus>>();
      expectTypeOf(runner.result).toEqualTypeOf<Accessor<number | undefined>>();
      expectTypeOf(runner.error).toEqualTypeOf<Accessor<unknown>>();

      void runner.run({ id: "p1", delta: 1 });

      // @ts-expect-error - `delta` must be a number, not string
      void runner.run({ id: "p1", delta: "one" });

      // @ts-expect-error - missing required `delta` property
      void runner.run({ id: "p1" });
    };
    void checkAction;
  });
});

describe("SolidJS 2.0 createDbComponent overloads type contracts", () => {
  it("types view-bound, bound-db, and provider-based overloads accurately", () => {
    const checkComponents = () => {
      // Overload 1: view-bound
      const ViewBound = createDbComponent(postCardView)((props) => {
        expectTypeOf(props.post).toEqualTypeOf<InferView<typeof postCardView>>();
        // @ts-expect-error - hidden field `secret` is stripped on view-bound component props
        void props.post.secret;
        return props.post.title as SolidElement;
      });
      expectTypeOf(ViewBound).toEqualTypeOf<
        (props: { readonly post: InferView<typeof postCardView> }) => SolidElement
      >();

      // Overload 2: bound-db
      const BoundDbComp = createDbComponent(db)
        .props<{ readonly postId: string }>()
        .views(({ props, q }) => ({
          post: q.post.byId(props.postId).as(postCardView),
        }))
        .render((props) => {
          expectTypeOf(props.postId).toEqualTypeOf<string>();
          expectTypeOf(props.post).toEqualTypeOf<InferView<typeof postCardView> | undefined>();
          return (props.post?.title ?? "") as SolidElement;
        });

      expectTypeOf(BoundDbComp).toEqualTypeOf<
        (props: { readonly postId: string }) => SolidElement
      >();

      void BoundDbComp({ postId: "p1" });

      // @ts-expect-error - `postId` must be a string, not number
      void BoundDbComp({ postId: 42 });

      // @ts-expect-error - missing required `postId` prop
      void BoundDbComp({});

      // Overload 3: provider-based
      const ProviderComp = createDbComponent<{ readonly userId: string }>()
        .views(({ props, q }) => ({
          user: q.user.byId(props.userId).as(userCardView),
        }))
        .render((props) => {
          expectTypeOf(props.userId).toEqualTypeOf<string>();
          return props.userId as SolidElement;
        });

      expectTypeOf(ProviderComp).toEqualTypeOf<
        (props: { readonly userId: string }) => SolidElement
      >();

      // @ts-expect-error - `userId` must be a string, not boolean
      void ProviderComp({ userId: true });
    };
    void checkComponents;
  });
});

describe("TanStack Start Solid route builder type contracts", () => {
  it("infers route data, actions, and component props cleanly", () => {
    const createDbFileRoute = createDbFileRouteFactory({ db });

    const route = createDbFileRoute("/posts/$postId")
      .queries(({ params, q }) => ({
        post: q.post.byId(params.postId!).as(postCardView).required(),
      }))
      .views(({ data, q }) => ({
        author: q.user.byId(data.post.id).as(userCardView),
      }))
      .actions(({ a }) => ({
        like: a.post.like,
      }));

    type Data = InferDbRouteData<typeof route>;
    type Actions = InferDbRouteActions<typeof route>;
    type ComponentProps = InferDbRouteComponentProps<typeof route>;

    expectTypeOf<Data["post"]>().toEqualTypeOf<InferView<typeof postCardView>>();
    expectTypeOf<Data["author"]>().toEqualTypeOf<InferView<typeof userCardView> | undefined>();
    expectTypeOf<Actions["like"]>().toEqualTypeOf<typeof db.a.post.like>();
    expectTypeOf<ComponentProps["post"]>().toEqualTypeOf<InferView<typeof postCardView>>();
    expectTypeOf<ComponentProps["actions"]["like"]>().toEqualTypeOf<typeof db.a.post.like>();

    const checkRouteProps = (props: ComponentProps) => {
      // @ts-expect-error - hidden field `secret` is masked out on route data
      void props.post.secret;
      // @ts-expect-error - invalid input type on route action
      void props.actions.like({ id: "p1", delta: "bad" });
    };
    void checkRouteProps;
  });
});
