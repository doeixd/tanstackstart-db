import type { ReactNode } from "react";
import type { PendingApi, SubmissionsApi } from "../db.ts";
import type { AnyStartDb, DbStatus, QueryData, QueryMap } from "../route-core.ts";
import type { DbView, InferView } from "../view.ts";
import { useDb, useDbStatus } from "./context.ts";
import { useDbOwnedQueries } from "./queries.ts";

type DbComponentViewProps<View extends DbView> = {
  readonly [Name in View["entity"]]: InferView<View>;
};

export interface DbComponentBuilder<View extends DbView> {
  readonly view: View;
  (
    render: (props: DbComponentViewProps<View>) => ReactNode,
  ): (props: DbComponentViewProps<View>) => ReactNode;
  actions<Actions extends Record<string, unknown>>(
    factory: (context: { readonly a: AnyStartDb["a"] }) => Actions,
  ): {
    render(
      render: (
        props: DbComponentViewProps<View> & {
          readonly actions: Actions;
          readonly pending: PendingApi;
          readonly status: DbStatus;
          readonly submissions: SubmissionsApi;
        },
      ) => ReactNode,
    ): (props: DbComponentViewProps<View>) => ReactNode;
  };
}

interface DbLocalComponentBuilder<Db extends AnyStartDb, Props extends Record<string, unknown>> {
  props<NextProps extends Record<string, unknown>>(): DbLocalComponentBuilder<Db, NextProps>;
  views<Queries extends QueryMap>(
    factory: (context: { readonly props: Props; readonly q: Db["q"] }) => Queries,
  ): {
    render(render: (props: Props & QueryData<Queries>) => ReactNode): (props: Props) => ReactNode;
  };
}

/**
 * Build a render-bound component for a {@link DbView}. The view's
 * output type is inferred from the view's selection, and the
 * rendered component receives the projected row plus a (optional)
 * `actions` map.
 *
 * Three overloads:
 * - `createDbComponent<Props>()` — the no-db flavour: call `.views(...).render(...)`
 *   to read queries from a {@link DbProvider} at the top of the tree.
 * - `createDbComponent(db)` — the bound-db flavour: `.views(...).render(...)`
 *   reads queries from `db` directly (no provider needed).
 * - `createDbComponent(view)` — the view-bound flavour: the render
 *   callback receives the view's projected row.
 *
 * @typeParam View - the view's type, inferred from the argument.
 * @typeParam Props - the component's props type, inferred from the
 *   builder's `props<NextProps>()` chain.
 */
export function createDbComponent<
  Props extends Record<string, unknown> = Record<string, never>,
>(): DbLocalComponentBuilder<AnyStartDb, Props>;
export function createDbComponent<
  Db extends AnyStartDb,
  Props extends Record<string, unknown> = Record<string, never>,
>(db: Db): DbLocalComponentBuilder<Db, Props>;
export function createDbComponent<View extends DbView>(view: View): DbComponentBuilder<View>;
export function createDbComponent<View extends DbView>(
  viewOrDb?: View | AnyStartDb,
): DbComponentBuilder<View> | DbLocalComponentBuilder<AnyStartDb, Record<string, unknown>> {
  if (!viewOrDb || ("q" in viewOrDb && "a" in viewOrDb)) {
    const boundDb = viewOrDb as AnyStartDb | undefined;
    return {
      props: () => createDbComponent(boundDb as AnyStartDb),
      views: <Props extends Record<string, unknown>, Queries extends QueryMap>(
        factory: (context: { readonly props: Props; readonly q: AnyStartDb["q"] }) => Queries,
      ) =>
        ({
          render: (render: (props: Props & QueryData<Queries>) => ReactNode) => (props: Props) => {
            const db = useDb(boundDb);
            const data = useDbOwnedQueries(db, factory({ props, q: db.q }));
            return render({ ...props, ...data });
          },
        }) as const,
    };
  }
  const view = viewOrDb;
  const builder = (render: (props: DbComponentViewProps<View>) => ReactNode) => render;
  builder.view = view;
  builder.actions = <Actions extends Record<string, unknown>>(
    factory: (context: { readonly a: AnyStartDb["a"] }) => Actions,
  ) => ({
    render:
      (
        render: (
          props: DbComponentViewProps<View> & {
            readonly actions: Actions;
            readonly pending: PendingApi;
            readonly status: DbStatus;
            readonly submissions: SubmissionsApi;
          },
        ) => ReactNode,
      ) =>
      (props: DbComponentViewProps<View>) => {
        const db = useDb();
        return render({
          ...props,
          actions: factory({ a: db.a }),
          pending: db.pending,
          status: useDbStatus(),
          submissions: db.submissions,
        });
      },
  });
  return builder;
}

/**
 * Identity helper for a route's `actions` factory. Use this to give a
 * group of actions a label in the type system (and for readability
 * in code review) without wrapping them.
 *
 * @typeParam Actions - the action map type. Returned unchanged.
 */
export function createDbActionGroup<Actions>(actions: Actions): Actions {
  return actions;
}
