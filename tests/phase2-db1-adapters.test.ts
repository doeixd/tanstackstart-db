import { describe, it, expect, vi } from "vite-plus/test";
import { QueryClient } from "@tanstack/query-core";
import {
  createStartDbFromSchema,
  dehydrateDb,
  hydrateDb,
  isDbHydrationError,
} from "../src/index.ts";
import { queryCollection } from "../src/query-collection.ts";
import { localStorageCollection } from "../src/local-storage-collection.ts";
import { defineDbSchema, entity, passthrough, type StandardSchemaV1 } from "../src/schema.ts";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
}

describe("Phase 2: TanStack DB 1.0 RC & adapter hardening", () => {
  it("supports transforming Standard Schemas (Input !== Output) without double-validation errors", async () => {
    type RawEvent = { id: string; count: string; occurredAt: string };
    type ParsedEvent = { id: string; count: number; occurredAt: Date };

    const eventSchema: StandardSchemaV1<RawEvent, ParsedEvent> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => {
          const obj = value as Record<string, unknown>;
          // Strict input check: MUST be string on input (fails if double-validated on Output!)
          if (typeof obj.count !== "string" || typeof obj.occurredAt !== "string") {
            return {
              issues: [{ message: "Expected raw string inputs (double validation detected)" }],
            };
          }
          return {
            value: {
              id: String(obj.id),
              count: Number(obj.count),
              occurredAt: new Date(obj.occurredAt),
            },
          };
        },
        types: undefined as unknown as { readonly input: RawEvent; readonly output: ParsedEvent },
      },
    };

    const schema = defineDbSchema({
      entities: {
        event: entity(eventSchema, { key: "id" }),
      },
    });
    const db = createStartDbFromSchema(schema);

    const created = await db.a.event.create({
      id: "e1",
      count: "42",
      occurredAt: "2026-12-22T00:00:00.000Z",
    });
    expect(created.count).toBe(42);
    expect(created.occurredAt).toBeInstanceOf(Date);

    const found = await db.q.event.byId("e1").execute();
    expect(found?.count).toBe(42);
    expect(found?.occurredAt).toBeInstanceOf(Date);

    // Direct engine mutation still runs the real schema validator!
    const directTx = db.collections.event.engine!.insert({
      id: "e2",
      count: "7",
      occurredAt: "2026-12-22T00:00:00.000Z",
    } as never);
    await directTx.when("settled");
    const directFound = await db.q.event.byId("e2").execute();
    expect(directFound?.count).toBe(7);
  });

  it("supports async Standard Schemas in generated CRUD actions", async () => {
    type User = { id: string; name: string };
    const asyncUserSchema: StandardSchemaV1<User, User> = {
      "~standard": {
        version: 1,
        vendor: "test-async",
        validate: async (value) => {
          await Promise.resolve();
          const obj = value as User;
          if (!obj?.name || obj.name.trim().length === 0) {
            return { issues: [{ message: "name required" }] };
          }
          return { value: { id: obj.id, name: obj.name.trim() } };
        },
        types: undefined as unknown as { readonly input: User; readonly output: User },
      },
    };

    const schema = defineDbSchema({
      entities: {
        user: entity(asyncUserSchema, { key: "id" }),
      },
    });
    const db = createStartDbFromSchema(schema);
    const created = await db.a.user.create({ id: "u1", name: "  Ada  " });
    expect(created).toEqual({ id: "u1", name: "Ada" });
    expect(await db.q.user.byId("u1").execute()).toEqual({ id: "u1", name: "Ada" });
  });

  it("forwards `{ refetch: false }` return value from queryCollection mutations", async () => {
    type Post = { id: string; title: string };
    const schema = defineDbSchema({
      entities: {
        post: entity(passthrough<Post>(), { key: "id" }),
      },
    });
    const queryClient = new QueryClient();
    const listSpy = vi.fn(async (): Promise<Post[]> => [{ id: "p1", title: "Initial" }]);
    const insertSpy = vi.fn(async () => ({ refetch: false }));

    const db = createStartDbFromSchema(schema, {
      collections: () => ({
        post: queryCollection<Post>("post", {
          queryKey: ["posts-refetch-opt"],
          queryFn: listSpy,
          queryClient,
          mutations: {
            insert: insertSpy,
          },
        }),
      }),
    });

    await db.collections.post.engine!.preload();
    const initialCalls = listSpy.mock.calls.length;
    await db.a.post.create({ id: "p2", title: "No Refetch" });
    expect(insertSpy).toHaveBeenCalledTimes(1);
    expect(listSpy.mock.calls.length).toBe(initialCalls);
  });

  it("localStorageCollection hydrates existing rows cleanly and supports onInsert override", async () => {
    type Note = { id: string; text: string; tag?: string };
    const schema = defineDbSchema({
      entities: {
        note: entity(passthrough<Note>(), { key: "id" }),
      },
    });
    const storage = createMemoryStorage();
    const onInsertSpy = vi.fn(async () => {});
    const noOpEventApi = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const db = createStartDbFromSchema(schema, {
      collections: () => ({
        note: localStorageCollection<Note>("note", {
          storageKey: "phase2.notes",
          storage,
          storageEventApi: noOpEventApi,
          onInsert: onInsertSpy,
        }),
      }),
    });

    await db.a.note.create({ id: "n1", text: "v1", tag: "old" });
    expect(onInsertSpy).toHaveBeenCalledTimes(1);

    // Hydrate an updated version of n1 (omitting `tag`) and a new row n2
    hydrateDb(db, {
      collections: {
        note: [
          { id: "n1", text: "v2" },
          { id: "n2", text: "second" },
        ],
      },
    });

    expect(await db.q.note.byId("n1").execute()).toEqual({ id: "n1", text: "v2" });
    expect(await db.q.note.byId("n2").execute()).toEqual({ id: "n2", text: "second" });
    expect(
      dehydrateDb(db, { snapshot: "include-pending-for-debug" }).collections.note,
    ).toHaveLength(2);
  });

  it("hydrateDb rejects malformed snapshots and ignores prototype keys with DbHydrationError", () => {
    const schema = defineDbSchema({
      entities: {
        item: entity(passthrough<{ id: string }>(), { key: "id" }),
      },
    });
    const db = createStartDbFromSchema(schema);

    expect(() => hydrateDb(db, null as never)).toThrow();
    try {
      hydrateDb(db, { collections: { item: "not-an-array" as never } });
      expect.unreachable("expected DbHydrationError");
    } catch (error) {
      expect(isDbHydrationError(error)).toBe(true);
    }

    // Prototype key (`toString`) in untrusted snapshot must be ignored safely
    expect(() => hydrateDb(db, { collections: { toString: [{ id: "bad" }] } })).not.toThrow();
  });
});
