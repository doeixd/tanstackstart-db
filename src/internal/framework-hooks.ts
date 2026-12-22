/**
 * Framework-neutral adapter registry so core (`src/db.ts`) never imports
 * React, Solid, or any router package at runtime.
 *
 * Framework entrypoints (`@doeixd/tanstackstart-db/react`,
 * `@doeixd/tanstackstart-db/solid`) register their component and route-factory
 * builders when imported so convenience methods like `db.component(view)` and
 * `bundle.route(path)` remain ergonomic without polluting the core bundle.
 */

export type RegisteredComponentFactory = (view: unknown) => unknown;
export type RegisteredRouteFactoryCreator = (options: { readonly db: unknown }) => unknown;

let componentFactory: RegisteredComponentFactory | undefined;
let routeFactoryCreator: RegisteredRouteFactoryCreator | undefined;

export function registerFrameworkAdapter(adapter: {
  readonly createComponent?: RegisteredComponentFactory;
  readonly createFileRouteFactory?: RegisteredRouteFactoryCreator;
}): void {
  if (adapter.createComponent) componentFactory = adapter.createComponent;
  if (adapter.createFileRouteFactory) routeFactoryCreator = adapter.createFileRouteFactory;
}

export function getRegisteredComponentFactory(): RegisteredComponentFactory {
  if (!componentFactory) {
    throw new Error(
      'db.component(...) requires a UI adapter. Import "@doeixd/tanstackstart-db/react" (or "@doeixd/tanstackstart-db/solid") before calling db.component(...).',
    );
  }
  return componentFactory;
}

export function getRegisteredRouteFactoryCreator(): RegisteredRouteFactoryCreator | undefined {
  return routeFactoryCreator;
}
