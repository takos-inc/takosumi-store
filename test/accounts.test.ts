import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createTestDb } from "./helpers/test-db.ts";
import { jreq } from "./helpers/http.ts";
import { login, TEST_SALT } from "./helpers/login.ts";
import type { StoreDb } from "../src/backend/db/client.ts";
import { createAccountRoutes } from "../src/backend/routes/account.ts";
import { insertListingsIgnoreConflict } from "../src/backend/db/listings-store.ts";
import { listings, publishers } from "../src/backend/db/schema.ts";
import {
  RESERVED_PUBLISHER_HANDLES,
  getPublisherById,
  setPublisherHandle,
  upsertPublisherBySub,
} from "../src/backend/db/publishers-store.ts";
import { TEST_LISTINGS } from "./fixtures/listings.ts";
import {
  createSession,
  deleteSession,
  hashToken,
  lookupSession,
  parseSessionCookie,
} from "../src/backend/lib/session.ts";

let db: StoreDb;
let app: ReturnType<typeof createAccountRoutes>;

beforeEach(async () => {
  db = await createTestDb();
  app = createAccountRoutes(() => db);
});

describe("publishers + sessions", () => {
  test("upsert by sub is idempotent", async () => {
    const now = new Date();
    const a = await upsertPublisherBySub(db, { id: "p1", sub: "s1", now });
    const b = await upsertPublisherBySub(db, { id: "p2", sub: "s1", now });
    expect(a.id).toBe(b.id);
  });

  test("setPublisherHandle: invalid, taken, ok", async () => {
    const now = new Date();
    const a = await upsertPublisherBySub(db, { id: "p1", sub: "s1", now });
    const b = await upsertPublisherBySub(db, { id: "p2", sub: "s2", now });
    expect(
      (await setPublisherHandle(db, { id: a.id, handle: "A!", now })).ok,
    ).toBe(false);
    expect(
      (await setPublisherHandle(db, { id: a.id, handle: "alice", now })).ok,
    ).toBe(true);
    const taken = await setPublisherHandle(db, {
      id: b.id,
      handle: "alice",
      now,
    });
    expect(taken.ok).toBe(false);
    if (!taken.ok) expect(taken.reason).toBe("taken");
  });

  test("session create / lookup / delete; cookie hashing is stable", async () => {
    const now = new Date();
    const p = await upsertPublisherBySub(db, { id: "p1", sub: "s1", now });
    await createSession(db, {
      publisherId: p.id,
      token: "tok",
      salt: TEST_SALT,
      now,
    });
    expect(
      await lookupSession(db, {
        token: "tok",
        salt: TEST_SALT,
        now,
      }),
    ).toEqual({ publisherId: p.id, confirmedAt: now.getTime() });
    expect(await hashToken("tok", TEST_SALT)).toBe(
      await hashToken("tok", TEST_SALT),
    );
    await deleteSession(db, { token: "tok", salt: TEST_SALT });
    expect(
      await lookupSession(db, {
        token: "tok",
        salt: TEST_SALT,
        now,
      }),
    ).toBeNull();
    expect(parseSessionCookie("tcs_session=abc; x=1")).toBe("abc");
  });
});

describe("account routes", () => {
  test("config reports oidc disabled when unset", async () => {
    const res = await jreq(app, "/account/config");
    expect((await res.json()).oidc).toBe(false);
  });

  test("/account/me is 401 without a session", async () => {
    expect((await jreq(app, "/account/me")).status).toBe(401);
  });

  test("/account/me returns the publisher with a session cookie", async () => {
    const { cookie, publisherId } = await login(db, { handle: "alice" });
    const res = await jreq(app, "/account/me", { cookie });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.publisher.id).toBe(publisherId);
    expect(body.publisher.handle).toBe("alice");
  });

  test("/account/handle requires auth and sets the handle", async () => {
    expect(
      (await jreq(app, "/account/handle", { body: { handle: "x" } })).status,
    ).toBe(401);
    const { cookie, publisherId } = await login(db);
    const res = await jreq(app, "/account/handle", {
      cookie,
      body: { handle: "bob" },
    });
    expect(res.status).toBe(200);
    expect((await getPublisherById(db, publisherId))?.handle).toBe("bob");
  });

  test("/account/logout clears the cookie", async () => {
    const { cookie } = await login(db, { handle: "alice" });
    const res = await jreq(app, "/account/logout", { cookie, method: "POST" });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
  });

  test("upsertPublisherBySub syncs moderator promotion and revocation on subsequent logins", async () => {
    const now = new Date();
    const initial = await upsertPublisherBySub(db, {
      id: "p-mod",
      sub: "sub-mod",
      now,
      isModerator: true,
    });
    expect(initial.role).toBe("moderator");

    const demoted = await upsertPublisherBySub(db, {
      id: "p-mod-2",
      sub: "sub-mod",
      now,
      isModerator: false,
    });
    expect(demoted.id).toBe(initial.id);
    expect(demoted.role).toBe("publisher");
    expect((await getPublisherById(db, initial.id))?.role).toBe("publisher");

    const repromoted = await upsertPublisherBySub(db, {
      id: "p-mod-3",
      sub: "sub-mod",
      now,
      isModerator: true,
    });
    expect(repromoted.role).toBe("moderator");
    expect((await getPublisherById(db, initial.id))?.role).toBe("moderator");
  });

  test("/account/handle rejects handle rotation (sequential and concurrent), reserved handles, and scopes with existing foreign or official listings", async () => {
    const user = await login(db);

    // Reject every reserved official and route-prefix handle.
    for (const reserved of RESERVED_PUBLISHER_HANDLES) {
      const res = await jreq(app, "/account/handle", {
        cookie: user.cookie,
        body: { handle: reserved },
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("invalid_argument");
    }

    // Reject claiming a scope with existing official/seeded rows (publisher_id IS NULL).
    await insertListingsIgnoreConflict(db, [TEST_LISTINGS[0]!]);
    const officialScopeClaim = await jreq(app, "/account/handle", {
      cookie: user.cookie,
      body: { handle: TEST_LISTINGS[0]!.scope },
    });
    expect(officialScopeClaim.status).toBe(409);
    expect((await officialScopeClaim.json()).error.code).toBe("conflict");

    // Reject claiming a historically renamed publisher's active listing scope.
    const victim = await login(db, { handle: "victim" });
    await db.insert(listings).values({
      id: "victim/legacy-app",
      scope: "victim",
      slug: "legacy-app",
      git: "https://github.com/victim/legacy-app",
      gitIdentity: "https://github.com/victim/legacy-app",
      path: "",
      kind: "worker",
      surface: "service",
      provider: "catalog",
      category: "tools",
      tags: '["tools"]',
      suggestedName: "legacy-app",
      nameJa: "Legacy",
      nameEn: "Legacy",
      descriptionJa: "",
      descriptionEn: "",
      badgeJa: "",
      badgeEn: "",
      iconUrl: null,
      publisherId: victim.publisherId,
      publisherHandle: "victim",
      publisherDisplayName: null,
      badges: null,
      status: "visible",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    await db
      .update(publishers)
      .set({ handle: "victim-new" })
      .where(eq(publishers.id, victim.publisherId));

    const hijackedScope = await jreq(app, "/account/handle", {
      cookie: user.cookie,
      body: { handle: "victim" },
    });
    expect(hijackedScope.status).toBe(409);

    // Concurrent first-time handle set allows at most one handle and refuses subsequent changes.
    const [r1, r2] = await Promise.all([
      jreq(app, "/account/handle", {
        cookie: user.cookie,
        body: { handle: "valid-user-1" },
      }),
      jreq(app, "/account/handle", {
        cookie: user.cookie,
        body: { handle: "valid-user-2" },
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const assigned = (await getPublisherById(db, user.publisherId))?.handle;
    expect(assigned === "valid-user-1" || assigned === "valid-user-2").toBe(
      true,
    );

    const rotate = await jreq(app, "/account/handle", {
      cookie: user.cookie,
      body: { handle: "rotated-handle" },
    });
    expect(rotate.status).toBe(409);
    expect((await rotate.json()).error.code).toBe("conflict");
    expect((await getPublisherById(db, user.publisherId))?.handle).toBe(
      assigned,
    );
  });
});
