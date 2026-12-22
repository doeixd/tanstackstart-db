import { merge, type Element as SolidElement } from "solid-js";
import type { PendingApi, SubmissionsApi } from "../db.ts";
import type { AnyStartDb, DbStatus, QueryData, QueryMap } from "../route-core.ts";
import type { DbView, InferView } from "../view.ts";
import { useDb, useDbPending, useDbStatus, useDbSubmissions } from "./context.ts";
import { createDbOwnedQueries } from "./queries.ts";

export type DbComponentViewProps<View extends DbView> = {
  readonly [Name in View["entity"]]: InferView<View>;
};

export interface SolidDbComponentBuilder<View extends DbView> {
  readonly view: View;
  (
    render: (props: DbComponentViewProps<View>) => SolidElement,
  ): (props: DbComponentViewProps<View>) => SolidElement;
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
      ) => SolidElement,
    ): (props: DbComponentViewProps<View>) => SolidElement;
  };
}

export interface SolidDbLocalComponentBuilder<
  Db extends AnyStartDb,
  Props extends Record<string, unknown>,
> {
  props<NextProps extends Record<string, unknown>>(): SolidDbLocalComponentBuilder<Db, NextProps>;
  views<Queries extends QueryMap>(
    factory: (context: { readonly props: Props; readonly q: Db["q"] }) => Queries,
  ): {
    render(
      render: (props: Props & QueryData<Queries>) => SolidElement,
    ): (props: Props) => SolidElement;
  };
}

/**
 * Build a SolidJS 2.0 component bound to a {@link DbView} or local DB
 * queries while preserving fine-grained reactive props.
 *
 * Three overloads:
 * - `createDbComponent<Props>()` — reads the DB from the nearest {@link DbProvider}.
 * - `createDbComponent(db)` — binds queries directly to `db` without a provider.
 * - `createDbComponent(view)` — binds props to the projected view row, with an
 *   optional `.actions(...)` chain for reactive pending/submission/status state.
 */
export function createDbComponent<
  Props extends Record<string, unknown> = Record<string, never>,
>(): SolidDbLocalComponentBuilder<AnyStartDb, Props>;
export function createDbComponent<
  Db extends AnyStartDb,
  Props extends Record<string, unknown> = Record<string, never>,
>(db: Db): SolidDbLocalComponentBuilder<Db, Props>;
export function createDbComponent<View extends DbView>(view: View): SolidDbComponentBuilder<View>;
export function createDbComponent<View extends DbView>(
  viewOrDb?: View | AnyStartDb,
):
  | SolidDbComponentBuilder<View>
  | SolidDbLocalComponentBuilder<AnyStartDb, Record<string, unknown>> {
  if (!viewOrDb || ("q" in viewOrDb && "a" in viewOrDb)) {
    const boundDb = viewOrDb as AnyStartDb | undefined;
    const createLocalBuilder = <
      Props extends Record<string, unknown> = Record<string, unknown>,
    >(): SolidDbLocalComponentBuilder<AnyStartDb, Props> => ({
      props: <NextProps extends Record<string, unknown>>() => createLocalBuilder<NextProps>(),
      views: <Queries extends QueryMap>(
        factory: (context: { readonly props: Props; readonly q: AnyStartDb["q"] }) => Queries,
      ) =>
        ({
          render:
            (render: (props: Props & QueryData<Queries>) => SolidElement) =>
            (props: Props): SolidElement => {
              const db = useDb(boundDb);
              const data = createDbOwnedQueries(db, () => factory({ props, q: db.q }));
              const mergedProps = merge(props, data) as unknown as Props & QueryData<Queries>;
              return render(mergedProps);
            },
        }) as const,
    });
    return createLocalBuilder();
  }

  const view = viewOrDb;
  const builder = (render: (props: DbComponentViewProps<View>) => SolidElement) => render;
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
        ) => SolidElement,
      ) =>
      (props: DbComponentViewProps<View>): SolidElement => {
        const db = useDb();
        const actions = factory({ a: db.a });
        const pending = useDbPending(db);
        const status = useDbStatus();
        const submissions = useDbSubmissions(db);
        const mergedProps = merge(props, {
          actions,
          pending,
          status,
          submissions,
        }) as unknown as DbComponentViewProps<View> & {
          readonly actions: Actions;
          readonly pending: PendingApi;
          readonly status: DbStatus;
          readonly submissions: SubmissionsApi;
        };
        return render(mergedProps);
      },
  });
  return builder;
}

/**
 * Identity helper for a route's `actions` factory. Use this to group
 * related actions with full type inference and zero runtime overhead.
 */
export function createDbActionGroup<Actions>(actions: Actions): Actions {
  return actions;
}
