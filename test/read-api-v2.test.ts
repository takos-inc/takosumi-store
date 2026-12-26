import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createTestDb } from "./helpers/test-db.ts";
import type { StoreDb } from "../src/backend/db/client.ts";
import { listings } from "../src/backend/db/schema.ts";
import {
  createReadRoutes,
  readmeV2CacheKey,
} from "../src/backend/routes/spec-read.ts";
import { insertTestListings } from "./fixtures/listings.ts";
import type { Env } from "../src/backend/types.ts";

let db: StoreDb;
let app: ReturnType<typeof createReadRoutes>;
const ENV = { APP_URL: "https://store.test" } as unknown as Env;

async function get(path: string): Promise<Response> {
  return app.fetch(new Request(`https://store.test${path}`), ENV);
}

beforeEach(async () => {
  db = await createTestDb();
  await insertTestListings(db);
  app = createReadRoutes(() => db);
});

describe("TCS 2.0 read API", () => {
  test("server-info advertises the canonical v2 contract", async () => {
    const res = await get("/tcs/v2/server-info");
    expect(res.status).toBe(200);
    const info = await res.json();
    expect(info.spec.version).toBe("2.0");
    expect(info.spec.compatibleVersions).toContain("1.0");
    expect(info.spec.capabilities).not.toContain("search");
    expect(info.spec.capabilities).toContain("filter.scope");
    expect(info.server.baseUrl).toBe("https://store.test");
    expect(info).not.toHaveProperty("kinds");
    expect(info).not.toHaveProperty("providers");
  });

  test("well-known v1 info advertises both versions additively", async () => {
    const res = await get("/.well-known/tcs");
    const info = await res.json();
    expect(info.spec.version).toBe("1.0");
    expect(info.spec.versions).toEqual(["1.0", "2.0"]);
  });

  test("list returns presentation metadata and the reviewed module", async () => {
    const res = await get("/tcs/v2/listings?limit=2");
    expect(res.status).toBe(200);
    const page = await res.json();
    expect(page.items).toHaveLength(2);
    // A row that reviewed a non-root module says so; everything else about the
    // listing is still presentation-only.
    expect(page.items.map((item: { source: unknown }) => item.source)).toEqual([
      {
        git: "https://github.com/takos-inc/takos",
        path: "deploy/opentofu/cloudflare",
      },
      {
        git: "https://github.com/takos-inc/yurucommu",
        path: "deploy/takoform",
      },
    ]);
    for (const item of page.items) {
      expect(item).not.toHaveProperty("path");
      expect(item).not.toHaveProperty("provider");
      expect(item).not.toHaveProperty("kind");
      expect(item).not.toHaveProperty("surface");
    }
  });

  test("list continues keyset pagination without duplicates or omissions", async () => {
    const ids: string[] = [];
    let cursor: string | undefined;
    let pages = 0;

    while (pages < 10) {
      const query = new URLSearchParams({ limit: "2" });
      if (cursor) query.set("cursor", cursor);
      const res = await get(`/tcs/v2/listings?${query}`);
      expect(res.status).toBe(200);

      const page = await res.json();
      ids.push(...page.items.map((item: { id: string }) => item.id));
      cursor = page.nextCursor;
      pages += 1;
      if (!cursor) break;
    }

    expect(cursor).toBeUndefined();
    expect(pages).toBe(2);
    expect(ids).toEqual([
      "takos/takos",
      "takos/yurucommu",
      "takos/takos-office",
      "takos/takos-computer",
    ]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("list rejects malformed cursors with the TCS error envelope", async () => {
    const encodeJson = (json: string) =>
      btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const malformedCursors = [
      { label: "invalid base64url", cursor: "@@bad@@" },
      { label: "base64url that is not JSON", cursor: "bm90LWpzb24" },
      { label: "JSON with the wrong shape", cursor: encodeJson("[]") },
      {
        label: "JSON without an id",
        cursor: encodeJson('{"k":"2026-01-01"}'),
      },
      {
        label: "JSON with a non-string sort key",
        cursor: encodeJson('{"k":1,"id":"takos/example"}'),
      },
    ];

    for (const { label, cursor } of malformedCursors) {
      const query = new URLSearchParams({ cursor });
      const res = await get(`/tcs/v2/listings?${query}`);
      expect(res.status, label).toBe(400);
      expect(res.headers.get("content-type"), label).toContain(
        "application/json",
      );

      const body = await res.json();
      expect(Object.keys(body), label).toEqual(["error"]);
      expect(body.error.code, label).toBe("invalid_argument");
      expect(typeof body.error.message, label).toBe("string");
      expect(typeof body.error.requestId, label).toBe("string");
      expect(body.error.requestId.length, label).toBeGreaterThan(0);
      expect(body).not.toHaveProperty("items");
      expect(body).not.toHaveProperty("nextCursor");
    }
  });

  test("a blank root path keeps the repository-only source tuple", async () => {
    const res = await get("/tcs/v2/listings/takos/takos-office");
    expect(res.status).toBe(200);
    const listing = await res.json();
    expect(listing.source).toEqual({
      git: "https://github.com/takos-inc/takos-office",
    });
  });

  test("an explicitly stored reviewed root module includes path dot", async () => {
    await db
      .update(listings)
      .set({ path: "." })
      .where(eq(listings.id, "takos/takos-office"));

    const reviewed = await get("/tcs/v2/listings/takos/takos-office");
    expect(reviewed.status).toBe(200);
    expect((await reviewed.json()).source).toEqual({
      git: "https://github.com/takos-inc/takos-office",
      path: ".",
    });

    const page = await get("/tcs/v2/listings?limit=100");
    const office = (await page.json()).items.find(
      (item: { id: string }) => item.id === "takos/takos-office",
    );
    expect(office.source).toEqual({
      git: "https://github.com/takos-inc/takos-office",
      path: ".",
    });

    const repositoryOnly = await get("/tcs/v2/listings/takos/takos-computer");
    expect(repositoryOnly.status).toBe(200);
    expect((await repositoryOnly.json()).source).toEqual({
      git: "https://github.com/takos-inc/takos-computer",
    });
  });

  test("search is explicitly unsupported and scope detail uses the v2 source shape", async () => {
    const search = await get("/tcs/v2/listings/search?q=office");
    expect(search.status).toBe(501);
    expect((await search.json()).error.code).toBe("not_implemented");

    const detail = await get("/tcs/v2/listings/takos/yurucommu");
    expect(detail.status).toBe(200);
    const listing = await detail.json();
    expect(listing.source).toEqual({
      git: "https://github.com/takos-inc/yurucommu",
      path: "deploy/takoform",
    });
    expect(listing).not.toHaveProperty("path");

    const takosDetail = await get("/tcs/v2/listings/takos/takos");
    expect(takosDetail.status).toBe(200);
    expect((await takosDetail.json()).source).toEqual({
      git: "https://github.com/takos-inc/takos",
      path: "deploy/opentofu/cloudflare",
    });
  });

  test("v2 rejects execution-looking legacy facets", async () => {
    const res = await get("/tcs/v2/listings?provider=cloudflare");
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid_argument");
  });

  test("v2 rejects unbounded search and tag predicates", async () => {
    for (const query of ["q=office", "tag=tools"]) {
      const res = await get(`/tcs/v2/listings?${query}`);
      expect(res.status).toBe(501);
      expect((await res.json()).error.code).toBe("not_implemented");
    }
  });

  test("v2 rejects the unindexed category plus scope combination", async () => {
    const res = await get("/tcs/v2/listings?category=tools&scope=takos");
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid_argument");
  });

  test("v1 remains an explicit path-bearing compatibility adapter", async () => {
    const res = await get("/tcs/v1/listings/takos/yurucommu");
    expect(res.status).toBe(200);
    const listing = await res.json();
    expect(listing.source.path).toBe("deploy/takoform");
  });

  test("in_development listings are omitted by default and surfaced only with ?include=in_development", async () => {
    await db
      .update(listings)
      .set({ status: "in_development" })
      .where(eq(listings.id, "takos/takos-computer"));
    await db
      .update(listings)
      .set({ status: "hidden" })
      .where(eq(listings.id, "takos/takos-office"));

    // Default v2 list, v2 detail, v2 facets, and v1 read exclude both in_development and hidden.
    const defaultList = await (await get("/tcs/v2/listings?limit=100")).json();
    const defaultIds = defaultList.items.map((item: { id: string }) => item.id);
    expect(defaultIds).not.toContain("takos/takos-computer");
    expect(defaultIds).not.toContain("takos/takos-office");
    expect((await get("/tcs/v2/listings/takos/takos-computer")).status).toBe(
      404,
    );
    expect((await get("/tcs/v1/listings/takos/takos-computer")).status).toBe(
      404,
    );
    const serverInfo = await (await get("/tcs/v2/server-info")).json();
    expect(serverInfo.listings.count).toBe(defaultIds.length);

    // ?include=in_development surfaces in_development rows with projected badge + badges, never hidden rows.
    const withDev = await get(
      "/tcs/v2/listings?limit=100&include=in_development",
    );
    expect(withDev.status).toBe(200);
    const withDevPage = await withDev.json();
    const devItem = withDevPage.items.find(
      (item: { id: string }) => item.id === "takos/takos-computer",
    );
    expect(devItem).toBeDefined();
    expect(devItem.badges).toContain("in_development");
    expect(devItem.badge).toEqual({ ja: "開発中", en: "In development" });
    expect(
      withDevPage.items.some(
        (item: { id: string }) => item.id === "takos/takos-office",
      ),
    ).toBe(false);

    // Detail lookup with ?include=in_development returns the in_development row, never hidden.
    const devDetail = await get(
      "/tcs/v2/listings/takos/takos-computer?include=in_development",
    );
    expect(devDetail.status).toBe(200);
    expect((await devDetail.json()).badges).toContain("in_development");
    expect(
      (await get("/tcs/v2/listings/takos/takos-office?include=in_development"))
        .status,
    ).toBe(404);

    // Unsupported include values are rejected cleanly.
    const badInclude = await get("/tcs/v2/listings?include=hidden");
    expect(badInclude.status).toBe(400);
    expect((await badInclude.json()).error.code).toBe("invalid_argument");
  });

  describe("v2 README cache key includes source.path", () => {
    const realFetch = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = realFetch;
    });

    test("separates KV cache entries when a listing switches module path in the same repo", async () => {
      expect(
        readmeV2CacheKey({
          git: "https://github.com/takos-inc/yurucommu",
          path: "deploy/takoform",
        }),
      ).toBe(
        "readme:v2:https://github.com/takos-inc/yurucommu#deploy/takoform",
      );
      expect(
        readmeV2CacheKey({
          git: "https://github.com/takos-inc/yurucommu",
          path: "deploy/takoform-edge-v1",
        }),
      ).toBe(
        "readme:v2:https://github.com/takos-inc/yurucommu#deploy/takoform-edge-v1",
      );
      expect(
        readmeV2CacheKey({ git: "https://github.com/takos-inc/takos-git" }),
      ).toBe("readme:v2:https://github.com/takos-inc/takos-git#.");
      for (const rootPath of [undefined, "", "   ", ".", "./", "/"]) {
        expect(
          readmeV2CacheKey({
            git: "https://github.com/takos-inc/takos-git",
            ...(rootPath === undefined ? {} : { path: rootPath }),
          }),
        ).toBe("readme:v2:https://github.com/takos-inc/takos-git#.");
      }
      for (const dirPath of [
        "dir",
        "./dir/",
        "/dir/",
        "  ./dir/  ",
        "dir///",
      ]) {
        expect(
          readmeV2CacheKey({
            git: "https://github.com/takos-inc/takos-git",
            path: dirPath,
          }),
        ).toBe("readme:v2:https://github.com/takos-inc/takos-git#dir");
      }

      const kvStore = new Map<string, string>();
      const kvEnv = {
        APP_URL: "https://store.test",
        KV: {
          get: async (key: string) => kvStore.get(key) ?? null,
          put: async (key: string, value: string) => {
            kvStore.set(key, value);
          },
        },
      } as unknown as Env;

      const requestedUrls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith("/commits/HEAD")) {
          return new Response(JSON.stringify({ sha: "a".repeat(40) }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/deploy/takoform/README.md")) {
          return new Response("# Legacy Takoform README\n", { status: 200 });
        }
        if (url.endsWith("/deploy/takoform-edge-v1/README.md")) {
          return new Response("# Edge v1 README\n", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      // Initial path (deploy/takoform) fetches and caches under its path-scoped key.
      const first = await app.fetch(
        new Request(
          "https://store.test/tcs/v2/listings/takos/yurucommu/readme",
        ),
        kvEnv,
      );
      expect(first.status).toBe(200);
      expect((await first.json()).markdown).toBe("# Legacy Takoform README\n");
      expect(requestedUrls).toHaveLength(2);

      // Second read for the same path hits KV without another upstream fetch.
      const cached = await app.fetch(
        new Request(
          "https://store.test/tcs/v2/listings/takos/yurucommu/readme",
        ),
        kvEnv,
      );
      expect(cached.status).toBe(200);
      expect((await cached.json()).markdown).toBe("# Legacy Takoform README\n");
      expect(requestedUrls).toHaveLength(2);

      // Switching source.path within the same repo must not serve the stale cached README.
      await db
        .update(listings)
        .set({ path: "deploy/takoform-edge-v1" })
        .where(eq(listings.id, "takos/yurucommu"));

      const switched = await app.fetch(
        new Request(
          "https://store.test/tcs/v2/listings/takos/yurucommu/readme",
        ),
        kvEnv,
      );
      expect(switched.status).toBe(200);
      expect((await switched.json()).markdown).toBe("# Edge v1 README\n");
      expect(requestedUrls).toHaveLength(4);
      expect(
        kvStore.has(
          "readme:v2:https://github.com/takos-inc/yurucommu#deploy/takoform",
        ),
      ).toBe(true);
      expect(
        kvStore.has(
          "readme:v2:https://github.com/takos-inc/yurucommu#deploy/takoform-edge-v1",
        ),
      ).toBe(true);
    });
  });
});
