import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createTestDb } from "./helpers/test-db.ts";
import { jreq } from "./helpers/http.ts";
import { login } from "./helpers/login.ts";
import type { StoreDb } from "../src/backend/db/client.ts";
import { listings } from "../src/backend/db/schema.ts";
import { getListingRow } from "../src/backend/db/listings-store.ts";
import { createPublishRoutes } from "../src/backend/routes/publish.ts";
import { createModerationRoutes } from "../src/backend/routes/moderation.ts";
import { createReadRoutes } from "../src/backend/routes/spec-read.ts";

const listingBody = {
  source: { git: "https://github.com/o/r.git", path: "" },
  kind: "worker",
  surface: "service",
  provider: "cloudflare",
  category: "social",
  suggestedName: "app",
  name: { ja: "アプリ", en: "App" },
  description: { ja: "", en: "An app" },
  badge: { ja: "", en: "App" },
};

let db: StoreDb;
let pub: ReturnType<typeof createPublishRoutes>;
let mod: ReturnType<typeof createModerationRoutes>;
let read: ReturnType<typeof createReadRoutes>;

async function publishOne(cookie: string): Promise<string> {
  const res = await jreq(pub, "/publish/listings", {
    cookie,
    body: listingBody,
  });
  return (await res.json()).listing.id as string;
}

const moderationEnv = {
  SESSION_HASH_SALT: "test-moderation-salt",
};

beforeEach(async () => {
  db = await createTestDb();
  pub = createPublishRoutes(() => db);
  mod = createModerationRoutes(() => db);
  read = createReadRoutes(() => db);
});

describe("moderation routes", () => {
  test("anyone can report an existing listing", async () => {
    const alice = await login(db, { handle: "alice" });
    const id = await publishOne(alice.cookie);
    const res = await jreq(mod, "/moderation/reports", {
      body: { listingId: id, reason: "spam" },
      env: moderationEnv,
    });
    expect(res.status).toBe(200);
    expect(
      (
        await jreq(mod, "/moderation/reports", {
          body: { listingId: "nope", reason: "x" },
          env: moderationEnv,
        })
      ).status,
    ).toBe(404);
  });

  test("non-moderator cannot hide; moderator can hide/show/badge", async () => {
    const alice = await login(db, { handle: "alice" });
    const id = await publishOne(alice.cookie);

    const hideByAlice = await jreq(mod, `/moderation/listings/${id}/hide`, {
      method: "POST",
      cookie: alice.cookie,
    });
    expect(hideByAlice.status).toBe(403);

    const m = await login(db, { handle: "mod", role: "moderator" });
    expect(
      (
        await jreq(mod, `/moderation/listings/${id}/hide`, {
          method: "POST",
          cookie: m.cookie,
        })
      ).status,
    ).toBe(200);
    expect((await jreq(read, `/tcs/v1/listings/${id}`)).status).toBe(404); // hidden

    expect(
      (
        await jreq(mod, `/moderation/listings/${id}/show`, {
          method: "POST",
          cookie: m.cookie,
        })
      ).status,
    ).toBe(200);
    expect((await jreq(read, `/tcs/v1/listings/${id}`)).status).toBe(200); // visible again

    await jreq(mod, `/moderation/listings/${id}/badges`, {
      method: "POST",
      cookie: m.cookie,
      body: { badges: ["verified", "bogus"] },
    });
    const listing = await (await jreq(read, `/tcs/v1/listings/${id}`)).json();
    expect(listing.badges).toEqual(["verified"]); // bogus filtered out
  });

  test("moderator can list open reports", async () => {
    const alice = await login(db, { handle: "alice" });
    const id = await publishOne(alice.cookie);
    await jreq(mod, "/moderation/reports", {
      body: { listingId: id, reason: "spam" },
      env: moderationEnv,
    });
    const m = await login(db, { handle: "mod", role: "moderator" });
    const res = await jreq(mod, "/moderation/reports", {
      method: "GET",
      cookie: m.cookie,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).reports.length).toBe(1);
  });

  test("deduplicates reports and rate-limits an anonymous reporter", async () => {
    const alice = await login(db, { handle: "alice" });
    const ids: string[] = [];
    ids.push(await publishOne(alice.cookie));
    for (let i = 1; i < 7; i += 1) {
      const response = await jreq(pub, "/publish/listings", {
        cookie: alice.cookie,
        body: {
          ...listingBody,
          source: { git: `https://github.com/o/r${i}.git`, path: "" },
          suggestedName: `app-${i}`,
        },
      });
      ids.push((await response.json()).listing.id as string);
    }

    const first = await jreq(mod, "/moderation/reports", {
      body: { listingId: ids[0], reason: "same spam" },
      env: moderationEnv,
    });
    expect(first.status).toBe(200);
    const duplicate = await jreq(mod, "/moderation/reports", {
      body: { listingId: ids[0], reason: "same spam" },
      env: moderationEnv,
    });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ ok: true, deduplicated: true });

    for (let i = 1; i < 5; i += 1) {
      expect(
        (
          await jreq(mod, "/moderation/reports", {
            body: { listingId: ids[i], reason: `reason-${i}` },
            env: moderationEnv,
          })
        ).status,
      ).toBe(200);
    }
    const limited = await jreq(mod, "/moderation/reports", {
      body: { listingId: ids[5], reason: "one too many" },
      env: moderationEnv,
    });
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe("resource_exhausted");
  });

  test("rejects oversized reports and fails closed without a hashing salt", async () => {
    const alice = await login(db, { handle: "alice" });
    const id = await publishOne(alice.cookie);
    expect(
      (
        await jreq(mod, "/moderation/reports", {
          body: { listingId: id, reason: "x".repeat(1001) },
          env: moderationEnv,
        })
      ).status,
    ).toBe(400);
    const unavailable = await jreq(mod, "/moderation/reports", {
      body: { listingId: id, reason: "spam" },
    });
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json()).error.code).toBe("failed_precondition");
  });

  test("hiding and re-showing an in_development listing never promotes it to visible and surfaces accurate publisher status", async () => {
    const alice = await login(db, { handle: "alice" });
    const moderator = await login(db, { handle: "mod", role: "moderator" });
    const id = await publishOne(alice.cookie);

    await db
      .update(listings)
      .set({ status: "in_development" })
      .where(eq(listings.id, id));

    // Publisher-facing reads (v1 and v2) accurately report in_development instead of visible.
    const ownedV2 = await (
      await jreq(pub, "/publish/v2/listings", {
        method: "GET",
        cookie: alice.cookie,
      })
    ).json();
    expect(ownedV2.listings).toHaveLength(1);
    expect(ownedV2.listings[0].status).toBe("in_development");

    const ownedV1 = await (
      await jreq(pub, "/publish/listings", {
        method: "GET",
        cookie: alice.cookie,
      })
    ).json();
    expect(ownedV1.listings).toHaveLength(1);
    expect(ownedV1.listings[0].status).toBe("in_development");

    // Direct /show on an in_development listing must not promote it to visible.
    const directShow = await jreq(mod, `/moderation/listings/${id}/show`, {
      method: "POST",
      cookie: moderator.cookie,
    });
    expect(directShow.status).toBe(200);
    expect(await directShow.json()).toEqual({
      ok: true,
      status: "in_development",
    });
    expect((await getListingRow(db, id))?.status).toBe("in_development");
    expect((await jreq(read, `/tcs/v2/listings/${id}`)).status).toBe(404);
    expect(
      (await jreq(read, `/tcs/v2/listings/${id}?include=in_development`))
        .status,
    ).toBe(200);

    // Hide -> listing disappears even from ?include=in_development, and owner sees "hidden".
    const hideRes = await jreq(mod, `/moderation/listings/${id}/hide`, {
      method: "POST",
      cookie: moderator.cookie,
    });
    expect(hideRes.status).toBe(200);
    expect(await hideRes.json()).toEqual({ ok: true, status: "hidden" });
    expect((await getListingRow(db, id))?.status).toBe("hidden_in_development");
    expect((await jreq(read, `/tcs/v2/listings/${id}`)).status).toBe(404);
    expect(
      (await jreq(read, `/tcs/v2/listings/${id}?include=in_development`))
        .status,
    ).toBe(404);
    const ownedHidden = await (
      await jreq(pub, "/publish/v2/listings", {
        method: "GET",
        cookie: alice.cookie,
      })
    ).json();
    expect(ownedHidden.listings[0].status).toBe("hidden");

    // Publisher cannot self-promote a hidden_in_development listing to visible.
    const ownerPromote = await jreq(pub, `/publish/v2/listings/${id}/status`, {
      cookie: alice.cookie,
      body: { status: "visible" },
    });
    expect(ownerPromote.status).toBe(409);
    expect((await getListingRow(db, id))?.status).toBe("hidden_in_development");

    // Re-showing restores in_development — never promotes to visible.
    const reshowRes = await jreq(mod, `/moderation/listings/${id}/show`, {
      method: "POST",
      cookie: moderator.cookie,
    });
    expect(reshowRes.status).toBe(200);
    expect(await reshowRes.json()).toEqual({
      ok: true,
      status: "in_development",
    });
    expect((await getListingRow(db, id))?.status).toBe("in_development");
    expect((await jreq(read, `/tcs/v2/listings/${id}`)).status).toBe(404);
    expect(
      (await jreq(read, `/tcs/v2/listings/${id}?include=in_development`))
        .status,
    ).toBe(200);

    // Explicit /status change is required to promote an in_development listing to visible.
    const explicitPromote = await jreq(
      mod,
      `/moderation/listings/${id}/status`,
      {
        cookie: moderator.cookie,
        body: { status: "visible" },
      },
    );
    expect(explicitPromote.status).toBe(200);
    expect(await explicitPromote.json()).toEqual({
      ok: true,
      status: "visible",
    });
    expect((await jreq(read, `/tcs/v2/listings/${id}`)).status).toBe(200);
  });
});
