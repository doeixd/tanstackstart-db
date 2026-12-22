import { createComponent, flush, type Element as SolidElement } from "solid-js";
import { isServer, render, renderToString } from "@solidjs/web";
import type { AnyStartDb, DbStatus } from "./route-core.ts";
import { DbProvider } from "./solid/context.ts";

export * from "./testing.ts";

export interface RenderDbSolidComponentOptions {
  readonly db?: AnyStartDb;
  readonly status?: DbStatus;
}

export interface RenderDbSolidComponentResult<Props extends Record<string, unknown>> {
  readonly html: string;
  readonly container: HTMLElement | undefined;
  readonly props: Props;
  readonly dispose: () => void;
}

/**
 * Render a SolidJS 2.0 component for testing.
 *
 * - In DOM environments (client build with `document` present), mounts into a
 *   detached `<div>`, flushes Solid's reactive queue, and exposes a live `html`
 *   getter alongside `container` and `dispose()`.
 * - In server / non-DOM environments, falls back to `@solidjs/web`'s
 *   `renderToString`.
 * - When `options.db` is supplied, wraps the component in `<DbProvider>`.
 */
export async function renderDbSolidComponent<Props extends Record<string, unknown>>(
  component: (props: Props) => SolidElement,
  props: Props,
  options?: RenderDbSolidComponentOptions,
): Promise<RenderDbSolidComponentResult<Props>> {
  const renderTree = (): SolidElement => {
    if (options?.db) {
      return createComponent(DbProvider, {
        db: options.db,
        status: options.status,
        get children() {
          return createComponent(component, props);
        },
      });
    }
    return createComponent(component, props);
  };

  if (!isServer && typeof document !== "undefined") {
    const container = document.createElement("div");
    const dispose = render(renderTree, container);
    flush();
    return {
      get html() {
        return container.innerHTML;
      },
      container,
      props,
      dispose,
    };
  }

  return {
    html: renderToString(renderTree),
    container: undefined,
    props,
    dispose: () => {},
  };
}
