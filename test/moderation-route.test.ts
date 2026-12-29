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
import { createAccountRoutes } from "../src/backend/routes/account.ts";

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
let acct: ReturnType<typeof createAccountRoutes>;

async function publishOne(cookie: string): Promise<string> {
  const res = await jreq(pub, "/publish/listings", {
    cookie,
    body: listingBody,
  });
  return (await res.json()).listing.id as string;
}

const moderationEnv = {
  SESSION_HASH_SALT: "tcs-dev-salt",
};

function envWithMods(...subs: string[]) {
  return {
    TCS_MODERATOR_SUBS: subs.join(","),
  };
}

beforeEach(async () => {
  db = await createTestDb();
  pub = createPublishRoutes(() => db);
  mod = createModerationRoutes(() => db);
  read = createReadRoutes(() => db);
  acct = createAccountRoutes(() => db);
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
    const modEnv = envWithMods(m.oidcSub);
    expect(
      (
        await jreq(mod, `/moderation/listings/${id}/hide`, {
          method: "POST",
          cookie: m.cookie,
          env: modEnv,
        })
      ).status,
    ).toBe(200);
    expect((await jreq(read, `/tcs/v1/listings/${id}`)).status).toBe(404); // hidden

    expect(
      (
        await jreq(mod, `/moderation/listings/${id}/show`, {
          method: "POST",
          cookie: m.cookie,
          env: modEnv,
        })
      ).status,
    ).toBe(200);
    expect((await jreq(read, `/tcs/v1/listings/${id}`)).status).toBe(200); // visible again

    await jreq(mod, `/moderation/listings/${id}/badges`, {
      method: "POST",
      cookie: m.cookie,
      body: { badges: ["verified", "bogus"] },
      env: modEnv,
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
      env: envWithMods(m.oidcSub),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).reports.length).toBe(1);
  });

  test("deduplicates reports and rate-limits all anonymous attempts", async () => {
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

    for (let i = 1; i < 4; i += 1) {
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
      body: { listingId: ids[4], reason: "one too many" },
      env: moderationEnv,
    });
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe("resource_exhausted");
  });

  test("public development listings remain reportable; hidden targets match absent targets", async () => {
    const alice = await login(db, { handle: "alice" });
    const id = await publishOne(alice.cookie);
    await db
      .update(listings)
      .set({ status: "in_development" })
      .where(eq(listings.id, id));
    expect(
      (
        await jreq(mod, "/moderation/reports", {
          body: { listingId: id, reason: "development report" },
          cookie: alice.cookie,
          env: moderationEnv,
        })
      ).status,
    ).toBe(200);

    const missing = await jreq(mod, "/moderation/reports", {
      body: { listingId: "missing/listing", reason: "missing" },
      env: moderationEnv,
    });
    expect(missing.status).toBe(404);
    const missingBody = await missing.json();
    for (const status of [
      "hidden",
      "hidden_in_development",
      "moderated_hidden",
      "moderated_hidden_in_development",
    ]) {
      await db.update(listings).set({ status }).where(eq(listings.id, id));
      const response = await jreq(mod, "/moderation/reports", {
        body: { listingId: id, reason: `hidden ${status}` },
        env: moderationEnv,
      });
      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body.error.code).toBe(missingBody.error.code);
      expect(body.error.message).toBe(missingBody.error.message);
    }

    // The sixth anonymous attempt is rejected before any listing lookup, even
    // for a valid public target. The earlier development report remains valid.
    await db
      .update(listings)
      .set({ status: "visible" })
      .where(eq(listings.id, id));
    const limited = await jreq(mod, "/moderation/reports", {
      body: { listingId: id, reason: "after limit" },
      env: moderationEnv,
    });
    expect(limited.status).toBe(429);
    const moderator = await login(db, { handle: "mod", role: "moderator" });
    const reports = await jreq(mod, "/moderation/reports", {
      method: "GET",
      cookie: moderator.cookie,
      env: envWithMods(moderator.oidcSub),
    });
    expect((await reports.json()).reports).toHaveLength(1);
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
    const modEnv = envWithMods(moderator.oidcSub);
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
    expect(ownedV2.listings[0].moderated).toBe(false);

    const ownedV1 = await (
      await jreq(pub, "/publish/listings", {
        method: "GET",
        cookie: alice.cookie,
      })
    ).json();
    expect(ownedV1.listings).toHaveLength(1);
    expect(ownedV1.listings[0].status).toBe("in_development");
    expect(ownedV1.listings[0].moderated).toBe(false);

    // Direct /show on an in_development listing must not promote it to visible.
    const directShow = await jreq(mod, `/moderation/listings/${id}/show`, {
      method: "POST",
      cookie: moderator.cookie,
      env: modEnv,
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

    // Hide -> listing disappears even from ?include=in_development, and owner sees "hidden" + moderated=true.
    const hideRes = await jreq(mod, `/moderation/listings/${id}/hide`, {
      method: "POST",
      cookie: moderator.cookie,
      env: modEnv,
    });
    expect(hideRes.status).toBe(200);
    expect(await hideRes.json()).toEqual({ ok: true, status: "hidden" });
    expect((await getListingRow(db, id))?.status).toBe(
      "moderated_hidden_in_development",
    );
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
    expect(ownedHidden.listings[0].moderated).toBe(true);

    // Publisher cannot self-promote a moderated_hidden_in_development listing to visible.
    const ownerPromote = await jreq(pub, `/publish/v2/listings/${id}/status`, {
      cookie: alice.cookie,
      body: { status: "visible" },
    });
    expect(ownerPromote.status).toBe(409);
    expect((await getListingRow(db, id))?.status).toBe(
      "moderated_hidden_in_development",
    );

    // Re-showing restores in_development — never promotes to visible.
    const reshowRes = await jreq(mod, `/moderation/listings/${id}/show`, {
      method: "POST",
      cookie: moderator.cookie,
      env: modEnv,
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
        env: modEnv,
      },
    );
    expect(explicitPromote.status).toBe(200);
    expect(await explicitPromote.json()).toEqual({
      ok: true,
      status: "visible",
    });
    expect((await jreq(read, `/tcs/v2/listings/${id}`)).status).toBe(200);
  });

  test("publisher cannot reverse moderator takedown via status toggle, soft/hard delete, or PATCH, and regains control only after moderator restore", async () => {
    const alice = await login(db, { handle: "alice" });
    const moderator = await login(db, { handle: "mod", role: "moderator" });
    const modEnv = envWithMods(moderator.oidcSub);
    const id = await publishOne(alice.cookie);

    // Moderator takes down listing via /hide (also verify /status hidden below).
    expect(
      (
        await jreq(mod, `/moderation/listings/${id}/hide`, {
          method: "POST",
          cookie: moderator.cookie,
          env: modEnv,
        })
      ).status,
    ).toBe(200);
    expect((await getListingRow(db, id))?.status).toBe("moderated_hidden");

    const ownedV2 = await (
      await jreq(pub, "/publish/v2/listings", {
        method: "GET",
        cookie: alice.cookie,
      })
    ).json();
    expect(ownedV2.listings[0].status).toBe("hidden");
    expect(ownedV2.listings[0].moderated).toBe(true);

    // Reject all owner self-republish, downgrade-hide, hard-delete, and PATCH attempts across v2 and v1.
    for (const prefix of ["/publish/v2/listings", "/publish/listings"]) {
      for (const status of ["visible", "hidden"] as const) {
        const res = await jreq(pub, `${prefix}/${id}/status`, {
          cookie: alice.cookie,
          body: { status },
        });
        expect(res.status).toBe(409);
        expect((await getListingRow(db, id))?.status).toBe("moderated_hidden");
      }
      expect(
        (
          await jreq(pub, `${prefix}/${id}`, {
            method: "DELETE",
            cookie: alice.cookie,
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await jreq(pub, `${prefix}/${id}?hard=true`, {
            method: "DELETE",
            cookie: alice.cookie,
          })
        ).status,
      ).toBe(409);
      const patchBody =
        prefix === "/publish/v2/listings"
          ? {
              source: { git: "https://github.com/o/decoy.git" },
              category: "social",
              tags: ["social"],
              suggestedName: "app",
              name: { ja: "アプリ", en: "App" },
              description: { ja: "", en: "An app" },
              badge: { ja: "", en: "App" },
            }
          : {
              ...listingBody,
              source: { git: "https://github.com/o/decoy.git", path: "" },
            };
      const patchRes = await jreq(pub, `${prefix}/${id}`, {
        method: "PATCH",
        cookie: alice.cookie,
        body: patchBody,
      });
      expect(patchRes.status).toBe(409);
      expect((await getListingRow(db, id))?.gitIdentity).toBe(
        "https://github.com/o/r",
      );
    }
    expect((await jreq(read, `/tcs/v2/listings/${id}`)).status).toBe(404);

    // Moderator /status hidden also locks an already owner-hidden listing.
    expect(
      (
        await jreq(mod, `/moderation/listings/${id}/show`, {
          method: "POST",
          cookie: moderator.cookie,
          env: modEnv,
        })
      ).status,
    ).toBe(200);
    expect((await getListingRow(db, id))?.status).toBe("visible");

    // Positive control: once restored by a moderator, owner can self-hide and self-republish again.
    expect(
      (
        await jreq(pub, `/publish/v2/listings/${id}/status`, {
          cookie: alice.cookie,
          body: { status: "hidden" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await jreq(pub, `/publish/v2/listings/${id}/status`, {
          cookie: alice.cookie,
          body: { status: "visible" },
        })
      ).status,
    ).toBe(200);

    // Moderator /status with {"status":"hidden"} locks the listing identically to /hide.
    expect(
      (
        await jreq(mod, `/moderation/listings/${id}/status`, {
          cookie: moderator.cookie,
          body: { status: "hidden" },
          env: modEnv,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await jreq(pub, `/publish/v2/listings/${id}/status`, {
          cookie: alice.cookie,
          body: { status: "visible" },
        })
      ).status,
    ).toBe(409);
  });

  test("in_development listings reject owner hard-delete and git_identity swap while allowing metadata PATCH", async () => {
    const alice = await login(db, { handle: "alice" });
    const moderator = await login(db, { handle: "mod", role: "moderator" });
    const modEnv = envWithMods(moderator.oidcSub);
    const id = await publishOne(alice.cookie);

    expect(
      (
        await jreq(mod, `/moderation/listings/${id}/status`, {
          cookie: moderator.cookie,
          body: { status: "in_development" },
          env: modEnv,
        })
      ).status,
    ).toBe(200);

    for (const prefix of ["/publish/v2/listings", "/publish/listings"]) {
      // Cannot hard-delete an in_development listing to re-publish it as visible.
      expect(
        (
          await jreq(pub, `${prefix}/${id}?hard=true`, {
            method: "DELETE",
            cookie: alice.cookie,
          })
        ).status,
      ).toBe(409);
      // Cannot swap source.git to free git_identity for visible re-publication.
      const swapBody =
        prefix === "/publish/v2/listings"
          ? {
              source: { git: "https://github.com/o/swapped.git" },
              category: "social",
              tags: ["social"],
              suggestedName: "app",
              name: { ja: "アプリ", en: "App" },
              description: { ja: "", en: "An app" },
              badge: { ja: "", en: "App" },
            }
          : {
              ...listingBody,
              source: { git: "https://github.com/o/swapped.git", path: "" },
            };
      expect(
        (
          await jreq(pub, `${prefix}/${id}`, {
            method: "PATCH",
            cookie: alice.cookie,
            body: swapBody,
          })
        ).status,
      ).toBe(409);
    }

    // Positive control: owner can still update display metadata while keeping source.git intact.
    const metadataPatch = await jreq(pub, `/publish/v2/listings/${id}`, {
      method: "PATCH",
      cookie: alice.cookie,
      body: {
        source: { git: listingBody.source.git },
        category: "social",
        tags: ["social"],
        suggestedName: "app",
        name: { ja: "アプリ", en: "App" },
        description: { ja: "更新済み", en: "Updated while in_development" },
        badge: { ja: "", en: "App" },
      },
    });
    expect(metadataPatch.status).toBe(200);
    expect((await getListingRow(db, id))?.status).toBe("in_development");
    expect((await getListingRow(db, id))?.descriptionEn).toBe(
      "Updated while in_development",
    );

    // Owner self-hiding an in_development listing -> hidden_in_development still blocks hard-delete and git swap.
    expect(
      (
        await jreq(pub, `/publish/v2/listings/${id}/status`, {
          cookie: alice.cookie,
          body: { status: "hidden" },
        })
      ).status,
    ).toBe(200);
    expect((await getListingRow(db, id))?.status).toBe("hidden_in_development");
    expect(
      (
        await jreq(pub, `/publish/v2/listings/${id}?hard=true`, {
          method: "DELETE",
          cookie: alice.cookie,
        })
      ).status,
    ).toBe(409);
  });

  test("removing a subject from TCS_MODERATOR_SUBS immediately revokes all moderator endpoints and /account/me role on active sessions", async () => {
    const alice = await login(db, { handle: "alice" });
    const id = await publishOne(alice.cookie);
    await jreq(mod, "/moderation/reports", {
      body: { listingId: id, reason: "spam" },
      env: moderationEnv,
    });

    const m = await login(db, { handle: "mod", role: "moderator" });
    const activeEnv = envWithMods(m.oidcSub);

    // Positive control: active moderator listed in TCS_MODERATOR_SUBS can read reports & sees role="moderator".
    const reportsOk = await jreq(mod, "/moderation/reports", {
      method: "GET",
      cookie: m.cookie,
      env: activeEnv,
    });
    expect(reportsOk.status).toBe(200);
    const reportId = ((await reportsOk.json()).reports[0] as { id: string }).id;
    const meMod = await jreq(acct, "/account/me", {
      method: "GET",
      cookie: m.cookie,
      env: activeEnv,
    });
    expect(meMod.status).toBe(200);
    expect((await meMod.json()).publisher.role).toBe("moderator");

    // Revoke by removing m.oidcSub from TCS_MODERATOR_SUBS (both empty and non-matching allowlists).
    for (const revokedEnv of [{}, envWithMods("some-other-moderator-sub")]) {
      const meRevoked = await jreq(acct, "/account/me", {
        method: "GET",
        cookie: m.cookie,
        env: revokedEnv,
      });
      expect(meRevoked.status).toBe(200);
      expect((await meRevoked.json()).publisher.role).toBe("publisher");

      expect(
        (
          await jreq(mod, "/moderation/reports", {
            method: "GET",
            cookie: m.cookie,
            env: revokedEnv,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await jreq(mod, `/moderation/reports/${reportId}/resolve`, {
            method: "POST",
            cookie: m.cookie,
            env: revokedEnv,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await jreq(mod, `/moderation/listings/${id}/hide`, {
            method: "POST",
            cookie: m.cookie,
            env: revokedEnv,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await jreq(mod, `/moderation/listings/${id}/show`, {
            method: "POST",
            cookie: m.cookie,
            env: revokedEnv,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await jreq(mod, `/moderation/listings/${id}/status`, {
            method: "POST",
            cookie: m.cookie,
            body: { status: "hidden" },
            env: revokedEnv,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await jreq(mod, `/moderation/listings/${id}/badges`, {
            method: "POST",
            cookie: m.cookie,
            body: { badges: ["verified"] },
            env: revokedEnv,
          })
        ).status,
      ).toBe(403);
    }
  });
});
