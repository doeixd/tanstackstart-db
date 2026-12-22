import { createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";

export * from "./testing.ts";

/**
 * Render a React component factory to its HTML string. The factory is called
 * with the provided `props`. Returns the rendered markup and the props
 * for further assertion.
 *
 * @typeParam Props - the component's props type. Inferred from `component`.
 *
 * @example
 * ```ts
 * const PostTitle = createDbComponent(db)
 *   .props<{ postId: string }>()
 *   .views(({ props, q }) => ({ post: q.post.byId(props.postId) }))
 *   .render(({ post }) => createElement("h2", null, post.title));
 *
 * const { html } = await renderDbComponent(PostTitle, { postId: "p1" });
 * expect(html).toContain("Hello");
 * ```
 */
export async function renderDbComponent<Props extends Record<string, unknown>>(
  component: (props: Props) => ReactNode,
  props: Props,
): Promise<{ readonly html: string; readonly props: Props }> {
  return {
    html: renderToString(createElement(component, props)),
    props,
  };
}
