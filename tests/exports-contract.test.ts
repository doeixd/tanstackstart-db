import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vite-plus/test";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_JSON_PATH = resolve(REPO_ROOT, "package.json");
const VITE_CONFIG_PATH = resolve(REPO_ROOT, "vite.config.ts");
const DIST_DIR = resolve(REPO_ROOT, "dist");

const EXPECTED_OPTIONAL_PEERS = [
  "react",
  "react-dom",
  "solid-js",
  "@solidjs/web",
  "@tanstack/react-router",
  "@tanstack/solid-router",
  "@tanstack/query-core",
  "@tanstack/query-db-collection",
] as const;

const FORBIDDEN_DEPENDENCIES = [
  "react",
  "react-dom",
  "solid-js",
  "@solidjs/web",
  "@tanstack/react-router",
  "@tanstack/solid-router",
] as const;

const BUNDLED_PEER_SIGNATURES = [
  "node_modules/react/",
  "node_modules/react-dom/",
  "node_modules/solid-js/",
  "node_modules/@solidjs/web/",
  "node_modules/@tanstack/react-router/",
  "node_modules/@tanstack/solid-router/",
  "node_modules/@tanstack/query-core/",
  "node_modules/@tanstack/query-db-collection/",
  'Symbol.for("react.element")',
  'Symbol.for("react.transitional.element")',
  "react.production",
  "react.development",
  "react-dom-server",
] as const;

interface PackageExportCondition {
  readonly types?: unknown;
  readonly import?: unknown;
  readonly [key: string]: unknown;
}

interface PackageJson {
  readonly name?: string;
  readonly type?: string;
  readonly sideEffects?: unknown;
  readonly files?: ReadonlyArray<string>;
  readonly exports?: Record<string, string | PackageExportCondition>;
  readonly dependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>;
}

function readPackageJson(): PackageJson {
  return JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")) as PackageJson;
}

function getPropertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function getObjectProperty(
  objectLiteral: ts.ObjectLiteralExpression,
  propertyName: string,
): ts.Expression | undefined {
  for (const prop of objectLiteral.properties) {
    if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === propertyName) {
      return prop.initializer;
    }
  }
  return undefined;
}

function extractStringArrayLiteral(expr: ts.Expression | undefined, label: string): Array<string> {
  if (!expr || !ts.isArrayLiteralExpression(expr)) {
    throw new Error(`Expected array literal for ${label} in vite.config.ts`);
  }
  const values: Array<string> = [];
  for (const element of expr.elements) {
    if (!ts.isStringLiteralLike(element)) {
      throw new Error(`Expected string literal element in ${label} in vite.config.ts`);
    }
    values.push(element.text);
  }
  return values;
}

function readVitePackConfig(): {
  readonly entries: Array<string>;
  readonly neverBundle: Array<string>;
} {
  const sourceText = readFileSync(VITE_CONFIG_PATH, "utf8");
  const sourceFile = ts.createSourceFile(
    VITE_CONFIG_PATH,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );

  let configObject: ts.ObjectLiteralExpression | undefined;

  const visit = (node: ts.Node): void => {
    if (configObject) return;
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "defineConfig" &&
      node.arguments.length >= 1
    ) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
        configObject = firstArg;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  if (!configObject) {
    throw new Error("Could not locate defineConfig({ ... }) object literal in vite.config.ts");
  }

  const packExpr = getObjectProperty(configObject, "pack");
  if (!packExpr || !ts.isObjectLiteralExpression(packExpr)) {
    throw new Error("Could not locate pack object literal in vite.config.ts");
  }

  const entries = extractStringArrayLiteral(getObjectProperty(packExpr, "entry"), "pack.entry");

  const depsExpr = getObjectProperty(packExpr, "deps");
  if (!depsExpr || !ts.isObjectLiteralExpression(depsExpr)) {
    throw new Error("Could not locate pack.deps object literal in vite.config.ts");
  }

  const neverBundle = extractStringArrayLiteral(
    getObjectProperty(depsExpr, "neverBundle"),
    "pack.deps.neverBundle",
  );

  return { entries, neverBundle };
}

function collectFilesWithExtension(dirPath: string, extension: string): Array<string> {
  const results: Array<string> = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const absPath = resolve(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesWithExtension(absPath, extension));
    } else if (entry.isFile() && entry.name.endsWith(extension)) {
      results.push(absPath);
    }
  }
  return results.sort();
}

function extractModuleSpecifiers(filePath: string, scriptKind: ts.ScriptKind): Array<string> {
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
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specifiers.push(node.argument.literal.text);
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

function resolveRelativeDistTarget(
  fromFile: string,
  specifier: string,
  isDeclarationFile: boolean,
): string | undefined {
  const direct = resolve(dirname(fromFile), specifier);
  if (existsSync(direct)) {
    return direct;
  }
  if (isDeclarationFile) {
    if (specifier.endsWith(".mjs")) {
      const dtsTarget = resolve(dirname(fromFile), `${specifier.slice(0, -4)}.d.mts`);
      if (existsSync(dtsTarget)) return dtsTarget;
    } else if (specifier.endsWith(".js")) {
      const dtsTarget = resolve(dirname(fromFile), `${specifier.slice(0, -3)}.d.ts`);
      if (existsSync(dtsTarget)) return dtsTarget;
    } else if (specifier.endsWith(".cjs")) {
      const dtsTarget = resolve(dirname(fromFile), `${specifier.slice(0, -4)}.d.cts`);
      if (existsSync(dtsTarget)) return dtsTarget;
    }
  }
  return undefined;
}

function collectReachableExternalSpecifiers(
  entryPath: string,
  isDeclarationFile: boolean,
): Set<string> {
  const scriptKind = isDeclarationFile ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const visited = new Set<string>();
  const externalSpecifiers = new Set<string>();
  const queue: Array<string> = [entryPath];

  while (queue.length > 0) {
    const currentPath = queue.shift()!;
    if (visited.has(currentPath) || !existsSync(currentPath)) continue;
    visited.add(currentPath);

    for (const specifier of extractModuleSpecifiers(currentPath, scriptKind)) {
      if (specifier.startsWith(".")) {
        const resolved = resolveRelativeDistTarget(currentPath, specifier, isDeclarationFile);
        if (resolved && !visited.has(resolved)) {
          queue.push(resolved);
        }
      } else {
        externalSpecifiers.add(specifier);
      }
    }
  }

  return externalSpecifiers;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("package.json & vite.config.ts packaging invariants", () => {
  it("declares ESM module type, sideEffects: false, and dist in files", () => {
    const pkg = readPackageJson();

    expect(pkg.type).toBe("module");
    expect(pkg.sideEffects).toBe(false);
    expect(pkg.files).toBeDefined();
    expect(pkg.files).toContain("dist");
  });

  it("keeps runtime dependencies strictly to @tanstack/db without @types/* or framework packages", () => {
    const pkg = readPackageJson();
    const deps = Object.keys(pkg.dependencies ?? {});

    expect(deps).toEqual(["@tanstack/db"]);
    expect(deps.filter((dep) => dep.startsWith("@types/"))).toEqual([]);
    for (const forbidden of FORBIDDEN_DEPENDENCIES) {
      expect(deps).not.toContain(forbidden);
    }
  });

  it("marks all framework and adapter peer dependencies as optional in peerDependenciesMeta", () => {
    const pkg = readPackageJson();
    const peerDeps = pkg.peerDependencies ?? {};
    const peerDepsMeta = pkg.peerDependenciesMeta ?? {};

    for (const peer of EXPECTED_OPTIONAL_PEERS) {
      expect(peerDeps[peer], `Expected "${peer}" in peerDependencies`).toBeTruthy();
      expect(
        peerDepsMeta[peer]?.optional,
        `Expected "${peer}" to have optional: true in peerDependenciesMeta`,
      ).toBe(true);
    }

    for (const peer of Object.keys(peerDeps)) {
      expect(
        peerDepsMeta[peer]?.optional,
        `Expected peerDependency "${peer}" to be marked optional: true`,
      ).toBe(true);
    }
  });

  it("uses explicit { types, import } conditional exports with types ordered before import", () => {
    const pkg = readPackageJson();
    const exportsMap = pkg.exports;

    expect(exportsMap).toBeDefined();
    expect(exportsMap?.["."]).toBeDefined();
    expect(exportsMap?.["./package.json"]).toBe("./package.json");

    const seenDistBasenames = new Set<string>();

    for (const [subpath, target] of Object.entries(exportsMap ?? {})) {
      if (subpath === "./package.json") continue;

      expect(isPlainRecord(target), `Export "${subpath}" must be a conditional export object`).toBe(
        true,
      );
      if (!isPlainRecord(target)) continue;

      const keys = Object.keys(target);
      expect(keys, `Export "${subpath}" must declare ["types", "import"] in exact order`).toEqual([
        "types",
        "import",
      ]);

      const typesTarget = target.types;
      const importTarget = target.import;

      expect(typeof typesTarget, `Export "${subpath}".types must be a string`).toBe("string");
      expect(typeof importTarget, `Export "${subpath}".import must be a string`).toBe("string");

      if (typeof typesTarget !== "string" || typeof importTarget !== "string") continue;

      const typesMatch = /^\.\/dist\/([a-z0-9-]+)\.d\.mts$/.exec(typesTarget);
      const importMatch = /^\.\/dist\/([a-z0-9-]+)\.mjs$/.exec(importTarget);

      expect(
        typesMatch,
        `Export "${subpath}".types ("${typesTarget}") must match ./dist/<name>.d.mts`,
      ).not.toBeNull();
      expect(
        importMatch,
        `Export "${subpath}".import ("${importTarget}") must match ./dist/<name>.mjs`,
      ).not.toBeNull();

      if (typesMatch && importMatch) {
        expect(typesMatch[1], `Export "${subpath}" types/import basenames must match`).toBe(
          importMatch[1],
        );
        expect(
          seenDistBasenames.has(importMatch[1]!),
          `Duplicate dist target basename "${importMatch[1]}" for export "${subpath}"`,
        ).toBe(false);
        seenDistBasenames.add(importMatch[1]!);
      }
    }
  });

  it("matches package.json exports 1-to-1 with vite.config.ts pack.entry and externalizes all peers", () => {
    const pkg = readPackageJson();
    const { entries, neverBundle } = readVitePackConfig();

    const expectedEntriesFromExports: Array<string> = [];
    for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
      if (subpath === "./package.json" || !isPlainRecord(target)) continue;
      if (typeof target.import !== "string") continue;
      const match = /^\.\/dist\/([a-z0-9-]+)\.mjs$/.exec(target.import);
      if (match?.[1]) {
        expectedEntriesFromExports.push(`src/${match[1]}.ts`);
      }
    }

    expect([...entries].sort()).toEqual([...expectedEntriesFromExports].sort());

    for (const peer of [...EXPECTED_OPTIONAL_PEERS, "react-dom/server"]) {
      expect(neverBundle, `Expected "${peer}" in vite.config.ts pack.deps.neverBundle`).toContain(
        peer,
      );
    }
  });
});

describe("built dist/ export & bundle verification", () => {
  it("verifies every import and types target in package.json exports exists on disk and is non-empty", () => {
    if (!existsSync(DIST_DIR)) {
      return;
    }

    const pkg = readPackageJson();
    const issues: Array<string> = [];

    for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
      if (subpath === "./package.json" || !isPlainRecord(target)) continue;

      for (const condition of ["types", "import"] as const) {
        const relTarget = target[condition];
        if (typeof relTarget !== "string") {
          issues.push(`${subpath}.${condition}: not a string`);
          continue;
        }
        const absTarget = resolve(REPO_ROOT, relTarget);
        if (!existsSync(absTarget)) {
          issues.push(`${subpath}.${condition} -> ${relTarget} (missing)`);
          continue;
        }
        if (statSync(absTarget).size === 0) {
          issues.push(`${subpath}.${condition} -> ${relTarget} (empty)`);
        }
      }
    }

    expect(issues).toEqual([]);
  });

  it("verifies no relative import inside any dist/*.mjs or dist/*.d.mts file points to a missing file", () => {
    if (!existsSync(DIST_DIR)) {
      return;
    }

    const mjsFiles = collectFilesWithExtension(DIST_DIR, ".mjs");
    const dmtsFiles = collectFilesWithExtension(DIST_DIR, ".d.mts");

    expect(mjsFiles.length).toBeGreaterThan(0);
    expect(dmtsFiles.length).toBeGreaterThan(0);

    const brokenImports: Array<string> = [];

    for (const filePath of mjsFiles) {
      const relFile = relative(REPO_ROOT, filePath).replaceAll("\\", "/");
      for (const specifier of extractModuleSpecifiers(filePath, ts.ScriptKind.JS)) {
        if (!specifier.startsWith(".")) continue;
        if (!resolveRelativeDistTarget(filePath, specifier, false)) {
          brokenImports.push(`${relFile} -> "${specifier}"`);
        }
      }
    }

    for (const filePath of dmtsFiles) {
      const relFile = relative(REPO_ROOT, filePath).replaceAll("\\", "/");
      for (const specifier of extractModuleSpecifiers(filePath, ts.ScriptKind.TS)) {
        if (!specifier.startsWith(".")) continue;
        if (!resolveRelativeDistTarget(filePath, specifier, true)) {
          brokenImports.push(`${relFile} -> "${specifier}"`);
        }
      }
    }

    expect(brokenImports).toEqual([]);
  });

  it("verifies dist/ never bundles peer dependencies and keeps them as external imports", () => {
    if (!existsSync(DIST_DIR)) {
      return;
    }

    const mjsFiles = collectFilesWithExtension(DIST_DIR, ".mjs");
    const dmtsFiles = collectFilesWithExtension(DIST_DIR, ".d.mts");
    const bundledViolations: Array<string> = [];

    for (const filePath of [...mjsFiles, ...dmtsFiles]) {
      const relFile = relative(REPO_ROOT, filePath).replaceAll("\\", "/");
      const content = readFileSync(filePath, "utf8");

      for (const line of content.split(/\r?\n/)) {
        if (!line.startsWith("//#region")) continue;
        if (line.includes("node_modules")) {
          bundledViolations.push(`${relFile}: bundled region "${line}"`);
          continue;
        }
        for (const peer of EXPECTED_OPTIONAL_PEERS) {
          if (line.includes(` ${peer}/`) || line.endsWith(` ${peer}`)) {
            bundledViolations.push(`${relFile}: bundled peer region "${line}"`);
          }
        }
      }

      if (filePath.endsWith(".mjs")) {
        for (const signature of BUNDLED_PEER_SIGNATURES) {
          if (content.includes(signature)) {
            bundledViolations.push(`${relFile}: contains bundled peer signature "${signature}"`);
          }
        }
      }
    }

    expect(bundledViolations).toEqual([]);

    const expectedExternalRuntimeImports: ReadonlyArray<{
      readonly entry: string;
      readonly peers: ReadonlyArray<string>;
    }> = [
      { entry: "react.mjs", peers: ["react", "@tanstack/react-router"] },
      { entry: "testing-react.mjs", peers: ["react", "react-dom/server"] },
      { entry: "solid.mjs", peers: ["solid-js", "@solidjs/web", "@tanstack/solid-router"] },
      { entry: "testing-solid.mjs", peers: ["solid-js", "@solidjs/web"] },
      { entry: "query-collection.mjs", peers: ["@tanstack/query-db-collection"] },
    ];

    for (const { entry, peers } of expectedExternalRuntimeImports) {
      const absEntry = resolve(DIST_DIR, entry);
      if (!existsSync(absEntry)) continue;
      const externals = collectReachableExternalSpecifiers(absEntry, false);
      for (const peer of peers) {
        expect(
          externals.has(peer),
          `Expected dist/${entry} to retain external import "${peer}" instead of bundling it`,
        ).toBe(true);
      }
    }

    const queryCollectionDts = resolve(DIST_DIR, "query-collection.d.mts");
    if (existsSync(queryCollectionDts)) {
      const dtsExternals = collectReachableExternalSpecifiers(queryCollectionDts, true);
      expect(dtsExternals.has("@tanstack/query-core")).toBe(true);
      expect(dtsExternals.has("@tanstack/query-db-collection")).toBe(true);
    }
  });
});
