import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vite-plus/test";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const FRAMEWORK_NEUTRAL_SOURCE_FILES = [
  "src/index.ts",
  "src/schema.ts",
  "src/view.ts",
  "src/query.ts",
  "src/action.ts",
  "src/cache.ts",
  "src/collection.ts",
  "src/collection-definition.ts",
  "src/hydrate.ts",
  "src/errors.ts",
  "src/db.ts",
  "src/server.ts",
  "src/pagination.ts",
  "src/live-client.ts",
  "src/live-server.ts",
  "src/testing.ts",
  "src/devtools.ts",
  "src/route-core.ts",
  "src/query-collection.ts",
  "src/local-storage-collection.ts",
  "src/sync-collection.ts",
] as const;

const FORBIDDEN_SOURCE_SPECIFIERS = [
  "react",
  "react-dom",
  "solid-js",
  "@solidjs/web",
  "@tanstack/react-router",
  "@tanstack/solid-router",
  "./react",
  "./react.ts",
  "./solid",
  "./solid.ts",
] as const;

const REACT_ONLY_FORBIDDEN_SPECIFIERS = [
  "solid-js",
  "@solidjs/web",
  "@tanstack/solid-router",
  "./solid",
  "./solid.ts",
  "../solid",
  "../solid.ts",
] as const;

const SOLID_ONLY_FORBIDDEN_SPECIFIERS = [
  "react",
  "react-dom",
  "@tanstack/react-router",
  "./react",
  "./react.ts",
  "../react",
  "../react.ts",
] as const;

const FRAMEWORK_NEUTRAL_DIST_ENTRIES = [
  "index.mjs",
  "schema.mjs",
  "server.mjs",
  "pagination.mjs",
  "live-client.mjs",
  "live-server.mjs",
  "testing.mjs",
  "devtools.mjs",
  "query-collection.mjs",
  "local-storage-collection.mjs",
  "sync-collection.mjs",
] as const;

const FORBIDDEN_DIST_PACKAGES = [
  "react",
  "react-dom",
  "@tanstack/react-router",
  "solid-js",
  "@solidjs/web",
  "@tanstack/solid-router",
] as const;

function matchesForbiddenSpecifier(
  specifier: string,
  forbiddenList: ReadonlyArray<string>,
): boolean {
  for (const forbidden of forbiddenList) {
    if (specifier === forbidden) return true;
    if (specifier.startsWith(`${forbidden}/`)) return true;
  }
  return false;
}

function isTypeOnlyImportDeclaration(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  if (!clause.namedBindings) return false;
  if (ts.isNamespaceImport(clause.namedBindings)) return false;
  return (
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((el) => el.isTypeOnly)
  );
}

function isTypeOnlyExportDeclaration(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) return false;
  return (
    node.exportClause.elements.length > 0 && node.exportClause.elements.every((el) => el.isTypeOnly)
  );
}

/**
 * Parse a TS/JS file with TypeScript's AST parser and extract every runtime
 * module specifier (static runtime `import`, runtime `export ... from`,
 * dynamic `import("...")`, and `require("...")`). Type-only `import type` and
 * `export type` declarations are excluded.
 */
function extractRuntimeModuleSpecifiers(
  filePath: string,
  scriptKind: ts.ScriptKind,
): Array<string> {
  const content = readFileSync(filePath, "utf8");
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    false,
    scriptKind,
  );
  const specifiers: Array<string> = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (!isTypeOnlyImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
    } else if (ts.isExportDeclaration(node)) {
      if (
        !isTypeOnlyExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        specifiers.push(node.moduleSpecifier.text);
      }
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteralLike(firstArg)) {
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequireCall =
          ts.isIdentifier(node.expression) && node.expression.text === "require";
        if (isDynamicImport || isRequireCall) {
          specifiers.push(firstArg.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return specifiers;
}

describe("framework-neutral core guarantees", () => {
  it("source modules (and transitive local runtime imports) have zero runtime imports of React, Solid, or router packages", () => {
    const violations: Array<string> = [];
    const visited = new Set<string>();
    const queue: Array<string> = [];

    for (const relPath of FRAMEWORK_NEUTRAL_SOURCE_FILES) {
      const absPath = resolve(REPO_ROOT, relPath);
      expect(existsSync(absPath), `Expected framework-neutral module to exist: ${relPath}`).toBe(
        true,
      );
      queue.push(absPath);
    }

    while (queue.length > 0) {
      const currentPath = queue.shift()!;
      if (visited.has(currentPath)) continue;
      visited.add(currentPath);

      const relCurrent = relative(REPO_ROOT, currentPath).replaceAll("\\", "/");
      const specifiers = extractRuntimeModuleSpecifiers(currentPath, ts.ScriptKind.TS);

      for (const specifier of specifiers) {
        if (matchesForbiddenSpecifier(specifier, FORBIDDEN_SOURCE_SPECIFIERS)) {
          violations.push(`${relCurrent} -> "${specifier}"`);
          continue;
        }
        if (specifier.startsWith(".")) {
          const targetPath = resolve(dirname(currentPath), specifier);
          if (existsSync(targetPath) && !visited.has(targetPath)) {
            queue.push(targetPath);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("all framework-neutral core modules load and execute cleanly at runtime", async () => {
    const [
      coreMod,
      schemaMod,
      serverMod,
      paginationMod,
      liveClientMod,
      liveServerMod,
      testingMod,
      routeCoreMod,
      queryCollectionMod,
      localStorageCollectionMod,
      syncCollectionMod,
    ] = await Promise.all([
      import("../src/index.ts"),
      import("../src/schema.ts"),
      import("../src/server.ts"),
      import("../src/pagination.ts"),
      import("../src/live-client.ts"),
      import("../src/live-server.ts"),
      import("../src/testing.ts"),
      import("../src/route-core.ts"),
      import("../src/query-collection.ts"),
      import("../src/local-storage-collection.ts"),
      import("../src/sync-collection.ts"),
    ]);

    expect(typeof coreMod.createStartDbFromSchema).toBe("function");
    expect(typeof schemaMod.defineDbSchema).toBe("function");
    expect(typeof serverMod.preloadDbRoute).toBe("function");
    expect(typeof paginationMod.paginatedCollectionOptions).toBe("function");
    expect(typeof liveClientMod.createLiveClient).toBe("function");
    expect(typeof liveServerMod.createLiveEventBus).toBe("function");
    expect(typeof testingMod.createMemoryStartDb).toBe("function");
    expect(routeCoreMod).toBeTypeOf("object");
    expect(typeof queryCollectionMod.queryCollection).toBe("function");
    expect(typeof localStorageCollectionMod.localStorageCollection).toBe("function");
    expect(typeof syncCollectionMod.syncCollection).toBe("function");

    // Verify framework-specific hooks were removed from framework-neutral modules.
    expect("useLiveCollection" in liveClientMod).toBe(false);
    expect("useListView" in paginationMod).toBe(false);
    expect("useRefetchPaginated" in paginationMod).toBe(false);
    expect("renderDbComponent" in testingMod).toBe(false);

    // End-to-end runtime smoke check with pure framework-neutral core.
    const schema = schemaMod.defineDbSchema({
      entities: {
        todo: schemaMod.entity(schemaMod.passthrough<{ id: string; title: string }>(), {
          key: "id",
        }),
      },
    });
    const db = testingMod.createMemoryStartDb(schema);
    const todoView = db.view("todo", { id: true, title: true });
    await db.a.todo.create({ id: "t1", title: "Stay framework-neutral" });
    const row = await db.q.todo.byId("t1").as(todoView).required().execute();
    expect(row).toEqual({ id: "t1", title: "Stay framework-neutral" });

    const snapshot = coreMod.dehydrateDb(db);
    const hydratedDb = testingMod.createMemoryStartDb(schema);
    coreMod.hydrateDb(hydratedDb, snapshot);
    expect(await hydratedDb.q.todo.byId("t1").execute()).toEqual({
      id: "t1",
      title: "Stay framework-neutral",
    });
  });

  it("built dist/*.mjs framework-neutral entrypoints and transitive chunks have zero React/Solid/router references", () => {
    const distDir = resolve(REPO_ROOT, "dist");
    if (!existsSync(distDir)) {
      return;
    }

    const violations: Array<string> = [];

    for (const entryName of FRAMEWORK_NEUTRAL_DIST_ENTRIES) {
      const entryPath = resolve(distDir, entryName);
      if (!existsSync(entryPath)) continue;

      const visited = new Set<string>();
      const queue: Array<string> = [entryPath];

      while (queue.length > 0) {
        const currentPath = queue.shift()!;
        if (visited.has(currentPath)) continue;
        visited.add(currentPath);

        const specifiers = extractRuntimeModuleSpecifiers(currentPath, ts.ScriptKind.JS);
        const relCurrent = relative(REPO_ROOT, currentPath).replaceAll("\\", "/");

        for (const specifier of specifiers) {
          if (matchesForbiddenSpecifier(specifier, FORBIDDEN_DIST_PACKAGES)) {
            violations.push(`${entryName} -> ${relCurrent} imports "${specifier}"`);
            continue;
          }
          if (specifier.startsWith(".")) {
            const targetPath = resolve(dirname(currentPath), specifier);
            if (existsSync(targetPath) && !visited.has(targetPath)) {
              queue.push(targetPath);
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("React and Solid adapter source and dist bundles stay strictly isolated from each other", () => {
    const checkSourceTree = (
      entries: ReadonlyArray<string>,
      forbidden: ReadonlyArray<string>,
    ): Array<string> => {
      const violations: Array<string> = [];
      const visited = new Set<string>();
      const queue = entries.map((rel) => resolve(REPO_ROOT, rel));

      while (queue.length > 0) {
        const currentPath = queue.shift()!;
        if (visited.has(currentPath) || !existsSync(currentPath)) continue;
        visited.add(currentPath);

        const relCurrent = relative(REPO_ROOT, currentPath).replaceAll("\\", "/");
        for (const specifier of extractRuntimeModuleSpecifiers(currentPath, ts.ScriptKind.TS)) {
          if (matchesForbiddenSpecifier(specifier, forbidden)) {
            violations.push(`${relCurrent} -> "${specifier}"`);
            continue;
          }
          if (specifier.startsWith(".")) {
            const targetPath = resolve(dirname(currentPath), specifier);
            if (existsSync(targetPath) && !visited.has(targetPath)) {
              queue.push(targetPath);
            }
          }
        }
      }
      return violations;
    };

    const checkDistTree = (
      entries: ReadonlyArray<string>,
      forbidden: ReadonlyArray<string>,
    ): Array<string> => {
      const distDir = resolve(REPO_ROOT, "dist");
      if (!existsSync(distDir)) return [];
      const violations: Array<string> = [];

      for (const entryName of entries) {
        const entryPath = resolve(distDir, entryName);
        if (!existsSync(entryPath)) continue;
        const visited = new Set<string>();
        const queue = [entryPath];

        while (queue.length > 0) {
          const currentPath = queue.shift()!;
          if (visited.has(currentPath)) continue;
          visited.add(currentPath);

          const relCurrent = relative(REPO_ROOT, currentPath).replaceAll("\\", "/");
          for (const specifier of extractRuntimeModuleSpecifiers(currentPath, ts.ScriptKind.JS)) {
            if (matchesForbiddenSpecifier(specifier, forbidden)) {
              violations.push(`${entryName} -> ${relCurrent} imports "${specifier}"`);
              continue;
            }
            if (specifier.startsWith(".")) {
              const targetPath = resolve(dirname(currentPath), specifier);
              if (existsSync(targetPath) && !visited.has(targetPath)) {
                queue.push(targetPath);
              }
            }
          }
        }
      }
      return violations;
    };

    expect(
      checkSourceTree(
        ["src/react.ts", "src/testing-react.ts", "src/devtools-react.ts"],
        REACT_ONLY_FORBIDDEN_SPECIFIERS,
      ),
    ).toEqual([]);
    expect(
      checkSourceTree(
        ["src/solid.ts", "src/testing-solid.ts", "src/devtools-solid.ts"],
        SOLID_ONLY_FORBIDDEN_SPECIFIERS,
      ),
    ).toEqual([]);
    expect(
      checkDistTree(
        ["react.mjs", "testing-react.mjs", "devtools-react.mjs"],
        ["solid-js", "@solidjs/web", "@tanstack/solid-router"],
      ),
    ).toEqual([]);
    expect(
      checkDistTree(
        ["solid.mjs", "testing-solid.mjs", "devtools-solid.mjs"],
        ["react", "react-dom", "@tanstack/react-router"],
      ),
    ).toEqual([]);
  });
});
