import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createTestDb } from "./helpers/test-db.ts";
import { jreq } from "./helpers/http.ts";
import { login } from "./helpers/login.ts";
import type { StoreDb } from "../src/backend/db/client.ts";
import type { Env } from "../src/backend/types.ts";
import { createPublishRoutes } from "../src/backend/routes/publish.ts";
import { createReadRoutes } from "../src/backend/routes/spec-read.ts";
import { listings, publishers } from "../src/backend/db/schema.ts";

function body(over: Record<string, unknown> = {}) {
  return {
    source: { git: "https://github.com/o/r.git", path: "mod" },
    kind: "worker",
    surface: "service",
    provider: "cloudflare",
    category: "social",
    suggestedName: "my-app",
    name: { ja: "アプリ", en: "App" },
    description: { ja: "", en: "An app" },
    badge: { ja: "", en: "App" },
    ...over,
  };
}

function bodyV2(over: Record<string, unknown> = {}) {
  return {
    source: { git: "https://github.com/o/v2-app.git" },
    category: "social",
    tags: ["social"],
    suggestedName: "v2-app",
    name: { ja: "V2 アプリ", en: "V2 App" },
    description: { ja: "", en: "A v2 app" },
    badge: { ja: "", en: "App" },
    ...over,
  };
}

let db: StoreDb;
let pub: ReturnType<typeof createPublishRoutes>;
let read: ReturnType<typeof createReadRoutes>;

beforeEach(async () => {
  db = await createTestDb();
  pub = createPublishRoutes(() => db);
  read = createReadRoutes(() => db);
});

describe("publish routes", () => {
  test("v2 publishing enforces Git identity and keeps the reviewed module", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const created = await jreq(pub, "/publish/v2/listings", {
      cookie,
      body: bodyV2(),
    });
    expect(created.status).toBe(201);
    const response = await created.json();
    expect(response.listing.source).toEqual({
      git: "https://github.com/o/v2-app",
    });
    expect(response.listing).not.toHaveProperty("path");
    expect(response.listing).not.toHaveProperty("provider");
    expect(response.listing).not.toHaveProperty("kind");
    expect(response.listing).not.toHaveProperty("surface");

    const withPath = await jreq(pub, "/publish/v2/listings", {
      cookie,
      body: bodyV2({
        source: { git: "https://github.com/o/other.git", path: "module" },
      }),
    });
    expect(withPath.status).toBe(201);
    expect((await withPath.json()).listing.source).toEqual({
      git: "https://github.com/o/other",
      path: "module",
    });

    const duplicate = await jreq(pub, "/publish/v2/listings", {
      cookie,
      body: bodyV2({
        source: { git: "https://github.com/o/v2-app" },
        suggestedName: "other",
      }),
    });
    expect(duplicate.status).toBe(409);

    const duplicateSpelling = await jreq(pub, "/publish/v2/listings", {
      cookie,
      body: bodyV2({
        source: { git: "https://GitHub.com:443/o/v2-app.git/" },
        suggestedName: "other-spelling",
      }),
    });
    expect(duplicateSpelling.status).toBe(409);
  });

  test("401 without a session", async () => {
    expect(
      (await jreq(pub, "/publish/listings", { body: body() })).status,
    ).toBe(401);
  });

  test("400 when the publisher has no handle yet", async () => {
    const { cookie } = await login(db); // no handle
    const res = await jreq(pub, "/publish/listings", { cookie, body: body() });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("failed_precondition");
  });

  test("publish → 201, appears in read API, attributed to publisher", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const res = await jreq(pub, "/publish/listings", { cookie, body: body() });
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created.listing.publisher.handle).toBe("alice");
    expect(created.listing.source).toEqual({
      git: "https://github.com/o/r",
      path: "mod",
    });

    const got = await jreq(read, `/tcs/v1/listings/${created.listing.id}`);
    expect(got.status).toBe(200);
    expect((await got.json()).suggestedName).toBe("my-app");
  });

  test("relative repository icon is passed to the managed re-hoster", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const requests: unknown[] = [];
    pub = createPublishRoutes(
      () => db,
      async (request) => {
        requests.push(request);
        return "https://store.test/icons/" + "a".repeat(64);
      },
    );
    const res = await jreq(pub, "/publish/listings", {
      cookie,
      body: body({ iconUrl: "assets/icon.png" }),
    });
    expect(res.status).toBe(201);
    expect((await res.json()).listing.iconUrl).toBe(
      "https://store.test/icons/" + "a".repeat(64),
    );
    expect(requests).toEqual([
      {
        bucket: undefined,
        origin: "https://store.test",
        source: { git: "https://github.com/o/r", path: "mod" },
        reference: "assets/icon.png",
        discoverWhenMissing: false,
      },
    ]);
  });

  test("invalid or failed icon processing never blocks publication", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    pub = createPublishRoutes(
      () => db,
      async () => undefined,
    );
    const res = await jreq(pub, "/publish/listings", {
      cookie,
      body: body({ iconUrl: "file:///etc/passwd" }),
    });
    expect(res.status).toBe(201);
    const response = await res.json();
    expect(response.listing.iconUrl).toBeUndefined();
    expect(response.warnings).toEqual([
      "iconUrl was unsafe and will be omitted",
    ]);
  });

  test("deletes a managed icon only after its final listing reference is removed", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const digest = "a".repeat(64);
    pub = createPublishRoutes(
      () => db,
      async () => `https://store.test/icons/${digest}`,
    );
    const deleted: string[] = [];
    const env = {
      ICONS: {
        delete: async (key: string) => {
          deleted.push(key);
        },
      },
    } as unknown as Partial<Env>;
    const first = await (
      await jreq(pub, "/publish/listings", {
        cookie,
        body: body({ iconUrl: "icon.png" }),
        env,
      })
    ).json();
    const second = await (
      await jreq(pub, "/publish/listings", {
        cookie,
        body: body({
          iconUrl: "icon.png",
          source: { git: "https://github.com/o/r2.git", path: "" },
          suggestedName: "second",
        }),
        env,
      })
    ).json();

    expect(
      (
        await jreq(pub, `/publish/listings/${first.listing.id}?hard=true`, {
          method: "DELETE",
          cookie,
          env,
        })
      ).status,
    ).toBe(200);
    expect(deleted).toEqual([]);
    expect(
      (
        await jreq(pub, `/publish/listings/${second.listing.id}?hard=true`, {
          method: "DELETE",
          cookie,
          env,
        })
      ).status,
    ).toBe(200);
    expect(deleted).toEqual([`icons/${digest}`]);
  });

  test("duplicate (git,path) → 409", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    expect(
      (await jreq(pub, "/publish/listings", { cookie, body: body() })).status,
    ).toBe(201);
    const dup = await jreq(pub, "/publish/listings", { cookie, body: body() });
    expect(dup.status).toBe(409);
  });

  test("only the owner can PATCH/DELETE; delete hides from reads", async () => {
    const alice = await login(db, { handle: "alice" });
    const created = await (
      await jreq(pub, "/publish/listings", {
        cookie: alice.cookie,
        body: body(),
      })
    ).json();
    const id = created.listing.id;

    const bob = await login(db, { handle: "bob" });
    const patchByBob = await jreq(pub, `/publish/listings/${id}`, {
      method: "PATCH",
      cookie: bob.cookie,
      body: body({ category: "tools" }),
    });
    expect(patchByBob.status).toBe(403);

    const patch = await jreq(pub, `/publish/listings/${id}`, {
      method: "PATCH",
      cookie: alice.cookie,
      body: body({ category: "tools" }),
    });
    expect(patch.status).toBe(200);
    expect((await patch.json()).listing.category).toBe("tools");

    const del = await jreq(pub, `/publish/listings/${id}`, {
      method: "DELETE",
      cookie: alice.cookie,
    });
    expect(del.status).toBe(200);
    expect((await jreq(read, `/tcs/v1/listings/${id}`)).status).toBe(404);
  });

  test("id is scope/slug and resolves via /tcs/v1/listings/:scope/:slug", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const created = await (
      await jreq(pub, "/publish/listings", { cookie, body: body() })
    ).json();
    expect(created.listing.scope).toBe("alice");
    expect(created.listing.slug).toBe("my-app");
    expect(created.listing.id).toBe("alice/my-app");
    expect((await jreq(read, "/tcs/v1/listings/alice/my-app")).status).toBe(
      200,
    );
  });

  test("tags are normalized, stored, and derive the category", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const res = await jreq(pub, "/publish/listings", {
      cookie,
      body: body({
        category: undefined,
        tags: ["Social", "Dev Tools", "social"],
      }),
    });
    expect(res.status).toBe(201);
    const { listing } = await res.json();
    expect(listing.tags).toEqual(["social", "dev-tools"]);
    expect(listing.category).toBe("social");
  });

  test("?tag= filters the read API", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    await jreq(pub, "/publish/listings", {
      cookie,
      body: body({ tags: ["social"] }),
    });
    await jreq(pub, "/publish/listings", {
      cookie,
      body: body({
        tags: ["tools"],
        source: { git: "https://github.com/o/r2.git", path: "" },
      }),
    });
    const page = await (
      await jreq(read, "/tcs/v1/listings?tag=social&limit=100")
    ).json();
    expect(page.items.length).toBe(1);
    expect(page.items[0].tags).toContain("social");
  });

  test("slug auto-dedupes within a scope", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    await jreq(pub, "/publish/listings", { cookie, body: body() });
    const second = await (
      await jreq(pub, "/publish/listings", {
        cookie,
        body: body({
          source: { git: "https://github.com/o/r2.git", path: "" },
        }),
      })
    ).json();
    expect(second.listing.slug).toBe("my-app-2");
    expect(second.listing.id).toBe("alice/my-app-2");
  });

  test("explicit slug; collision within a scope → 409", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const first = await (
      await jreq(pub, "/publish/listings", {
        cookie,
        body: body({ slug: "custom" }),
      })
    ).json();
    expect(first.listing.id).toBe("alice/custom");
    const dup = await jreq(pub, "/publish/listings", {
      cookie,
      body: body({
        slug: "custom",
        source: { git: "https://github.com/o/r2.git", path: "" },
      }),
    });
    expect(dup.status).toBe(409);
  });

  test("per-scope quota → 429 resource_exhausted", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const env = { TCS_MAX_LISTINGS_PER_SCOPE: "1" };
    expect(
      (await jreq(pub, "/publish/listings", { cookie, body: body(), env }))
        .status,
    ).toBe(201);
    const over = await jreq(pub, "/publish/listings", {
      cookie,
      body: body({
        source: { git: "https://github.com/o/r2.git", path: "" },
      }),
      env,
    });
    expect(over.status).toBe(429);
    expect((await over.json()).error.code).toBe("resource_exhausted");
  });

  test("hidden listings still consume quota", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const env = { TCS_MAX_LISTINGS_PER_SCOPE: "1" };
    const first = await (
      await jreq(pub, "/publish/listings", { cookie, body: body(), env })
    ).json();
    expect(
      (
        await jreq(pub, `/publish/listings/${first.listing.id}/status`, {
          cookie,
          body: { status: "hidden" },
          env,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await jreq(pub, "/publish/listings", {
          cookie,
          body: body({
            source: { git: "https://github.com/o/r2.git", path: "" },
          }),
          env,
        })
      ).status,
    ).toBe(429);
  });

  test("quota check and insert are one atomic statement", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const env = { TCS_MAX_LISTINGS_PER_SCOPE: "1" };
    const responses = await Promise.all([
      jreq(pub, "/publish/listings", {
        cookie,
        body: body({
          source: { git: "https://github.com/o/one.git", path: "" },
          suggestedName: "one",
        }),
        env,
      }),
      jreq(pub, "/publish/listings", {
        cookie,
        body: body({
          source: { git: "https://github.com/o/two.git", path: "" },
          suggestedName: "two",
        }),
        env,
      }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 429,
    ]);
  });

  test("persists one canonical git and module path tuple", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const first = await jreq(pub, "/publish/listings", {
      cookie,
      body: body({
        source: {
          git: "https://GitHub.com/o/r.git/",
          path: "./modules/app/",
        },
      }),
    });
    expect(first.status).toBe(201);
    expect((await first.json()).listing.source).toEqual({
      git: "https://github.com/o/r",
      path: "modules/app",
    });

    const duplicate = await jreq(pub, "/publish/listings", {
      cookie,
      body: body({
        source: {
          git: "https://github.com/o/r",
          path: "modules/app",
        },
      }),
    });
    expect(duplicate.status).toBe(409);
  });

  test("emits dot for a canonical root module while retaining source uniqueness", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const first = await jreq(pub, "/publish/listings", {
      cookie,
      body: body({
        source: {
          git: "https://github.com/o/root.git",
          path: "",
        },
      }),
    });
    expect(first.status).toBe(201);
    expect((await first.json()).listing.source).toEqual({
      git: "https://github.com/o/root",
      path: ".",
    });

    await db
      .update(listings)
      .set({ path: "." })
      .where(eq(listings.gitIdentity, "https://github.com/o/root"));

    for (const path of ["", "."]) {
      const duplicate = await jreq(pub, "/publish/listings", {
        cookie,
        body: body({
          source: {
            git: "https://github.com/o/root",
            path,
          },
        }),
      });
      expect(duplicate.status).toBe(409);
    }
  });

  test("status toggle unpublishes (hidden) and republishes (visible)", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const created = await (
      await jreq(pub, "/publish/listings", { cookie, body: body() })
    ).json();
    const id: string = created.listing.id;
    expect((await jreq(read, `/tcs/v1/listings/${id}`)).status).toBe(200);

    const hide = await jreq(pub, `/publish/listings/${id}/status`, {
      cookie,
      body: { status: "hidden" },
    });
    expect(hide.status).toBe(200);
    // Hidden listings drop out of the public read API.
    expect((await jreq(read, `/tcs/v1/listings/${id}`)).status).toBe(404);

    const show = await jreq(pub, `/publish/listings/${id}/status`, {
      cookie,
      body: { status: "visible" },
    });
    expect(show.status).toBe(200);
    expect((await jreq(read, `/tcs/v1/listings/${id}`)).status).toBe(200);
  });

  test("status rejects bad values and non-owners", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const created = await (
      await jreq(pub, "/publish/listings", { cookie, body: body() })
    ).json();
    const id: string = created.listing.id;

    expect(
      (
        await jreq(pub, `/publish/listings/${id}/status`, {
          cookie,
          body: { status: "banana" },
        })
      ).status,
    ).toBe(400);

    const other = await login(db, { handle: "mallory" });
    expect(
      (
        await jreq(pub, `/publish/listings/${id}/status`, {
          cookie: other.cookie,
          body: { status: "hidden" },
        })
      ).status,
    ).toBe(403);
  });

  test("readme route 404s for unknown listings and unsupported hosts", async () => {
    expect(
      (await jreq(read, "/tcs/v1/listings/nobody/nothing/readme")).status,
    ).toBe(404);

    const { cookie } = await login(db, { handle: "alice" });
    // A non-forge host has no known raw-content base → no README (no network).
    const created = await (
      await jreq(pub, "/publish/listings", {
        cookie,
        body: body({
          source: { git: "https://example.com/o/r.git", path: "" },
        }),
      })
    ).json();
    const res = await jreq(
      read,
      `/tcs/v1/listings/${created.listing.id}/readme`,
    );
    expect(res.status).toBe(404);
  });

  test("listing quota is enforced by immutable publisher_id even if historical rows exist under a prior handle", async () => {
    const alice = await login(db, { handle: "alice-old" });
    const env = { TCS_MAX_LISTINGS_PER_SCOPE: "1" };

    expect(
      (
        await jreq(pub, "/publish/v2/listings", {
          cookie: alice.cookie,
          body: bodyV2(),
          env,
        })
      ).status,
    ).toBe(201);

    // Simulate a publisher who rotated handles prior to handle immutability.
    await db
      .update(publishers)
      .set({ handle: "alice-new" })
      .where(eq(publishers.id, alice.publisherId));

    // Both v2 and v1 publish routes still enforce the per-publisher quota across scopes.
    const overV2 = await jreq(pub, "/publish/v2/listings", {
      cookie: alice.cookie,
      body: bodyV2({
        source: { git: "https://github.com/o/second-v2.git" },
        suggestedName: "second-v2",
      }),
      env,
    });
    expect(overV2.status).toBe(429);
    expect((await overV2.json()).error.code).toBe("resource_exhausted");

    const overV1 = await jreq(pub, "/publish/listings", {
      cookie: alice.cookie,
      body: body({
        source: { git: "https://github.com/o/second-v1.git", path: "" },
        suggestedName: "second-v1",
      }),
      env,
    });
    expect(overV1.status).toBe(429);
    expect((await overV1.json()).error.code).toBe("resource_exhausted");

    // Positive control: a distinct publisher still gets their own quota.
    const bob = await login(db, { handle: "bob" });
    expect(
      (
        await jreq(pub, "/publish/v2/listings", {
          cookie: bob.cookie,
          body: bodyV2({
            source: { git: "https://github.com/o/bob-app.git" },
            suggestedName: "bob-app",
          }),
          env,
        })
      ).status,
    ).toBe(201);
  });

  test("another publisher's hidden listing answers exactly like one that does not exist", async () => {
    const alice = await login(db, { handle: "alice" });
    const bob = await login(db, { handle: "bob" });
    const created = await jreq(pub, "/publish/v2/listings", {
      cookie: alice.cookie,
      body: bodyV2(),
    });
    expect(created.status).toBe(201);
    const id = (await created.json()).listing.id as string;

    const routes = [
      ["PATCH", "/publish/v2/listings/", "", bodyV2()],
      ["DELETE", "/publish/v2/listings/", "", undefined],
      ["DELETE", "/publish/v2/listings/", "?hard=true", undefined],
      ["POST", "/publish/v2/listings/", "/status", { status: "visible" }],
      ["PATCH", "/publish/listings/", "", body()],
      ["DELETE", "/publish/listings/", "", undefined],
      ["DELETE", "/publish/listings/", "?hard=true", undefined],
      ["POST", "/publish/listings/", "/status", { status: "visible" }],
    ] as const;
    const answers = async (target: string) => {
      const all = [];
      for (const [method, prefix, suffix, payload] of routes) {
        const response = await jreq(pub, `${prefix}${target}${suffix}`, {
          method,
          cookie: bob.cookie,
          body: payload,
        });
        const { error } = await response.json();
        expect(typeof error.requestId).toBe("string");
        const headers = [...response.headers.keys()].sort();
        all.push({
          status: response.status,
          headers,
          error: { ...error, requestId: "" },
        });
      }
      return all;
    };

    const missing = await answers("alice/no-such-listing");
    for (const answer of missing) {
      expect(answer.status).toBe(404);
      expect(answer.error.code).toBe("not_found");
    }
    const row = async () =>
      (await db.select().from(listings).where(eq(listings.id, id)))[0];

    // An official listing has no publisher at all.
    for (const publisherId of [alice.publisherId, null]) {
      for (const status of [
        "hidden",
        "hidden_in_development",
        "moderated_hidden",
        "moderated_hidden_in_development",
      ]) {
        await db
          .update(listings)
          .set({ status, publisherId })
          .where(eq(listings.id, id));
        const before = await row();
        expect(await answers(id)).toEqual(missing);
        expect(await row()).toEqual(before);
      }
      // Everybody can read these, so the refusal may say why.
      for (const status of ["visible", "in_development"]) {
        await db
          .update(listings)
          .set({ status, publisherId })
          .where(eq(listings.id, id));
        const before = await row();
        for (const answer of await answers(id)) {
          expect(answer.status).toBe(403);
          expect(answer.error.code).toBe("permission_denied");
        }
        expect(await row()).toEqual(before);
      }
    }

    // The owner still reaches a listing that is hidden.
    await db
      .update(listings)
      .set({ status: "hidden", publisherId: alice.publisherId })
      .where(eq(listings.id, id));
    for (const path of ["/publish/v2/listings/", "/publish/listings/"]) {
      const shown = await jreq(pub, `${path}${id}/status`, {
        cookie: alice.cookie,
        body: { status: "hidden" },
      });
      expect(shown.status).toBe(200);
    }
  });

  test("publish routes refuse reserved handles and foreign-owned scopes as defense in depth", async () => {
    const squatter = await login(db, { handle: "squatter-temp" });
    await db
      .update(publishers)
      .set({ handle: "tako" })
      .where(eq(publishers.id, squatter.publisherId));

    for (const [path, payload] of [
      ["/publish/v2/listings", bodyV2()],
      ["/publish/listings", body()],
    ] as const) {
      const res = await jreq(pub, path, {
        cookie: squatter.cookie,
        body: payload,
      });
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe("permission_denied");
    }

    // Also block publishing into a non-reserved scope that already has rows owned by another publisher.
    const victim = await login(db, { handle: "victim-scope" });
    expect(
      (
        await jreq(pub, "/publish/v2/listings", {
          cookie: victim.cookie,
          body: bodyV2({
            source: { git: "https://github.com/victim/app.git" },
            suggestedName: "victim-app",
          }),
        })
      ).status,
    ).toBe(201);
    await db
      .update(publishers)
      .set({ handle: "victim-moved" })
      .where(eq(publishers.id, victim.publisherId));
    await db
      .update(publishers)
      .set({ handle: "victim-scope" })
      .where(eq(publishers.id, squatter.publisherId));

    const spoofedV2 = await jreq(pub, "/publish/v2/listings", {
      cookie: squatter.cookie,
      body: bodyV2({
        source: { git: "https://github.com/attacker/spoof.git" },
        suggestedName: "spoof",
      }),
    });
    expect(spoofedV2.status).toBe(409);

    const spoofedV1 = await jreq(pub, "/publish/listings", {
      cookie: squatter.cookie,
      body: body({
        source: { git: "https://github.com/attacker/spoof-v1.git", path: "" },
        suggestedName: "spoof-v1",
      }),
    });
    expect(spoofedV1.status).toBe(409);
  });
});
