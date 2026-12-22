import { defineConfig } from "vite-plus";

export default defineConfig({
  resolve: process.env.VITEST
    ? {
        conditions: ["development", "browser"],
      }
    : undefined,
  staged: {
    "*": "vp check --fix",
  },
  pack: {
    entry: [
      "src/index.ts",
      "src/schema.ts",
      "src/react.ts",
      "src/solid.ts",
      "src/server.ts",
      "src/devtools.ts",
      "src/devtools-react.ts",
      "src/devtools-solid.ts",
      "src/testing.ts",
      "src/testing-react.ts",
      "src/testing-solid.ts",
      "src/query-collection.ts",
      "src/local-storage-collection.ts",
      "src/sync-collection.ts",
      "src/pagination.ts",
      "src/live-client.ts",
      "src/live-server.ts",
    ],
    dts: {
      tsgo: true,
    },
    exports: false,
    deps: {
      neverBundle: [
        "react",
        "react-dom",
        "react-dom/server",
        "solid-js",
        "@solidjs/web",
        "@tanstack/react-router",
        "@tanstack/solid-router",
        "@tanstack/query-core",
        "@tanstack/query-db-collection",
      ],
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["tests/setup.ts"],
    server: {
      deps: {
        inline: [/solid-js/, /@solidjs\/web/, /@tanstack\/solid-router/],
      },
    },
    environmentOptions: {
      jsdom: {
        url: "http://localhost/",
      },
    },
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {},
});
