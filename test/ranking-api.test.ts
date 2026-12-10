import { beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { createTestDb } from "./helpers/test-db.ts";
import { insertTestListings, TEST_LISTINGS } from "./fixtures/listings.ts";
import type { StoreDb } from "../src/backend/db/client.ts";
import {
  listings,
  listingSignalDaily,
  listingSignalDedup,
  listingSignalRateLimits,
} from "../src/backend/db/schema.ts";
import { buildApp } from "../src/backend/index.ts";
import { encodeCursor } from "../src/backend/lib/cursor.ts";
import type { Env } from "../src/backend/types.ts";

let db: StoreDb;
let now = new Date("2026-12-10T12:00:00.000Z");
let app: ReturnType<typeof buildApp>;

const SALT_ENV = {
  APP_URL: "https://store.test",
  SESSION_HASH_SALT: "test-ranking-session-salt",
} as unknown as Env;

const REPORT_SALT_ENV = {
  APP_URL: "https://store.test",
  REPORT_HASH_SALT: "test-ranking-report-salt",
} as unknown as Env;

async function postEvent(
  path: string,
  body: string | Record<string, unknown>,
  opts: {
    ip?: string;
    ua?: string;
    origin?: string;
    env?: Env;
    appInstance?: ReturnType<typeof buildApp>;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cf-connecting-ip": opts.ip ?? "203.0.113.10",
    "user-agent": opts.ua ?? "TakosumiTestBrowser/1.0",
  };
  if (opts.origin !== undefined) headers.origin = opts.origin;
  const targetApp = opts.appInstance ?? app;
  return targetApp.fetch(
    new Request(`https://store.test${path}`, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    opts.env ?? SALT_ENV,
  );
}

beforeEach(async () => {
  db = await createTestDb();
  await insertTestListings(db);
  now = new Date("2026-12-10T12:00:00.000Z");
  app = buildApp(() => db, { clock: () => now });
});

describe("TCS v2 algorithmic ranking & signal ingestion API", () => {
  test("server-info advertises sort.recommended alongside sort.updated and sort.created", async () => {
    const res = await app.fetch(
      new Request("https://store.test/tcs/v2/server-info"),
      SALT_ENV,
    );
    expect(res.status).toBe(200);
    const info = await res.json();
    expect(info.spec.capabilities).toContain("sort.updated");
    expect(info.spec.capabilities).toContain("sort.created");
    expect(info.spec.capabilities).toContain("sort.recommended");
  });

  test("POST /tcs/v2/listings/:scope/:slug/events deduplicates per (listing, event, utc_day, salted_viewer_hash) without storing raw PII", async () => {
    const rawIp = "198.51.100.42";
    const rawUa = "Mozilla/5.0 UniqueAgentString-PrivacyCheck";

    // First view records with Cache-Control: no-store.
    const first = await postEvent(
      "/tcs/v2/listings/takos/takos-office/events",
      { event: "view" },
      { ip: rawIp, ua: rawUa },
    );
    expect(first.status).toBe(202);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.json()).toEqual({ ok: true, recorded: true });

    // Duplicate view from same IP on same UTC day is ignored even if User-Agent rotates.
    const duplicate = await postEvent(
      "/tcs/v2/listings/takos/takos-office/events",
      { event: "view" },
      { ip: rawIp, ua: "RotatedBotAgent/9.9" },
    );
    expect(duplicate.status).toBe(202);
    expect(duplicate.headers.get("cache-control")).toBe("no-store");
    expect(await duplicate.json()).toEqual({ ok: true, recorded: false });

    // Different event type (`install_start`) from same viewer on same day records.
    const installStart = await postEvent(
      "/tcs/v2/listings/takos/takos-office/events",
      { event: "install_start" },
      { ip: rawIp, ua: rawUa },
    );
    expect(installStart.status).toBe(202);
    expect(await installStart.json()).toEqual({ ok: true, recorded: true });

    // Different viewer (different IP) on same UTC day records.
    const secondViewer = await postEvent(
      "/tcs/v2/listings/takos/takos-office/events",
      { event: "view" },
      { ip: "198.51.100.99", ua: rawUa },
    );
    expect(secondViewer.status).toBe(202);
    expect(await secondViewer.json()).toEqual({ ok: true, recorded: true });

    // Same viewer on the NEXT UTC day records again.
    now = new Date("2026-12-11T00:05:00.000Z");
    const nextDay = await postEvent(
      "/tcs/v2/listings/takos/takos-office/events",
      { event: "view" },
      { ip: rawIp, ua: rawUa },
    );
    expect(nextDay.status).toBe(202);
    expect(await nextDay.json()).toEqual({ ok: true, recorded: true });

    // Verify daily counts directly.
    const dailyRows = await db.select().from(listingSignalDaily);
    const day1 = dailyRows.find(
      (r) => r.listingId === "takos/takos-office" && r.dayUtc === "2026-12-10",
    );
    const day2 = dailyRows.find(
      (r) => r.listingId === "takos/takos-office" && r.dayUtc === "2026-12-11",
    );
    expect(day1).toMatchObject({ views: 2, installStarts: 1 });
    expect(day2).toMatchObject({ views: 1, installStarts: 0 });

    // Privacy check: raw IP and raw User-Agent never appear in any signal table.
    const dedupRows = await db.select().from(listingSignalDedup);
    const limitRows = await db.select().from(listingSignalRateLimits);
    const serialized = JSON.stringify({ dailyRows, dedupRows, limitRows });
    expect(serialized).not.toContain(rawIp);
    expect(serialized).not.toContain(rawUa);
    expect(serialized).not.toContain("UniqueAgentString");
  });

  test("accepts REPORT_HASH_SALT, fails closed without any salt, and enforces burst rate limiting", async () => {
    // REPORT_HASH_SALT works even without SESSION_HASH_SALT.
    const withReportSalt = await postEvent(
      "/tcs/v2/listings/takos/yurucommu/events",
      { event: "view" },
      { env: REPORT_SALT_ENV },
    );
    expect(withReportSalt.status).toBe(202);
    expect(await withReportSalt.json()).toEqual({ ok: true, recorded: true });

    // Missing both salts fails closed with 503 for both existing and nonexistent
    // listings (no 404-vs-503 existence oracle when unconfigured).
    for (const target of [
      "/tcs/v2/listings/takos/yurucommu/events",
      "/tcs/v2/listings/takos/does-not-exist/events",
    ]) {
      const noSalt = await postEvent(
        target,
        { event: "view" },
        { env: { APP_URL: "https://store.test" } as unknown as Env },
      );
      expect(noSalt.status).toBe(503);
      expect((await noSalt.json()).error.code).toBe("failed_precondition");
    }

    // Burst rate limit is IP-only: rotating User-Agent from the same IP still
    // triggers 429 resource_exhausted, and throttles even nonexistent targets
    // before touching listing rows.
    const tightApp = buildApp(() => db, {
      clock: () => now,
      maxSignalEventsPerHour: 2,
    });
    expect(
      (
        await postEvent(
          "/tcs/v2/listings/takos/takos/events",
          { event: "view" },
          { ip: "203.0.113.55", ua: "Agent-A/1.0", appInstance: tightApp },
        )
      ).status,
    ).toBe(202);
    expect(
      (
        await postEvent(
          "/tcs/v2/listings/takos/takos/events",
          { event: "install_start" },
          { ip: "203.0.113.55", ua: "Agent-B/2.0", appInstance: tightApp },
        )
      ).status,
    ).toBe(202);
    const limited = await postEvent(
      "/tcs/v2/listings/takos/yurucommu/events",
      { event: "view" },
      { ip: "203.0.113.55", ua: "Agent-C/3.0", appInstance: tightApp },
    );
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe("resource_exhausted");
    expect(limited.headers.get("access-control-allow-origin")).toBe("*");

    const limitedProbe = await postEvent(
      "/tcs/v2/listings/takos/does-not-exist/events",
      { event: "view" },
      { ip: "203.0.113.55", ua: "Agent-D/4.0", appInstance: tightApp },
    );
    expect(limitedProbe.status).toBe(429);
    expect((await limitedProbe.json()).error.code).toBe("resource_exhausted");
  });

  test("distinguishes oversized payload from invalid UTF-8 body with 400", async () => {
    const oversized = await postEvent(
      "/tcs/v2/listings/takos/yurucommu/events",
      JSON.stringify({ event: "view", padding: "x".repeat(2048) }),
    );
    expect(oversized.status).toBe(400);
    expect((await oversized.json()).error).toMatchObject({
      code: "invalid_argument",
      message: "event body too large",
    });

    const invalidUtf8 = await app.fetch(
      new Request("https://store.test/tcs/v2/listings/takos/yurucommu/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.77",
        },
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      }),
      SALT_ENV,
    );
    expect(invalidUtf8.status).toBe(400);
    expect((await invalidUtf8.json()).error).toMatchObject({
      code: "invalid_argument",
      message: "invalid UTF-8 body",
    });
  });

  test("rejects invalid event types / oversized payloads with 400 and hidden / in_development / missing listings with 404", async () => {
    // Invalid event payloads -> 400.
    for (const payload of [
      { event: "click" },
      { event: "" },
      { event: 123 },
      {},
      "not-json",
      "[]",
      JSON.stringify({ event: "view", padding: "x".repeat(2048) }),
    ]) {
      const res = await postEvent(
        "/tcs/v2/listings/takos/yurucommu/events",
        payload,
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("invalid_argument");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    }

    // Missing listing -> 404.
    const missing = await postEvent(
      "/tcs/v2/listings/takos/does-not-exist/events",
      { event: "view" },
    );
    expect(missing.status).toBe(404);
    expect((await missing.json()).error.code).toBe("not_found");
    expect(missing.headers.get("access-control-allow-origin")).toBe("*");

    // Hidden and in_development listings -> 404.
    await db
      .update(listings)
      .set({ status: "hidden" })
      .where(eq(listings.id, "takos/takos-office"));
    await db
      .update(listings)
      .set({ status: "in_development" })
      .where(eq(listings.id, "takos/takos-computer"));

    expect(
      (
        await postEvent("/tcs/v2/listings/takos/takos-office/events", {
          event: "view",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await postEvent("/tcs/v2/listings/takos/takos-computer/events", {
          event: "install_start",
        })
      ).status,
    ).toBe(404);
  });

  test("opportunistically prunes stale dedup keys older than 2 UTC days when recording new events", async () => {
    await db.run(sql`
      INSERT INTO listing_signal_dedup (dedup_key, day_utc)
      VALUES
        ('old-key-1', '2026-12-07'),
        ('old-key-2', '2026-11-30'),
        ('recent-key', '2026-12-09')
    `);

    const res = await postEvent("/tcs/v2/listings/takos/yurucommu/events", {
      event: "view",
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, recorded: true });

    const remaining = (await db.select().from(listingSignalDedup)).map(
      (row) => row.dedupKey,
    );
    expect(remaining).not.toContain("old-key-1");
    expect(remaining).not.toContain("old-key-2");
    expect(remaining).toContain("recent-key");

    // Transient failure during best-effort hot-path dedup pruning must not fail
    // an already-committed signal write.
    const flakyDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "all") {
          return async (...args: unknown[]) => {
            const first = args[0] as { queryChunks?: unknown[] } | undefined;
            const sqlText = JSON.stringify(first ?? "");
            if (sqlText.includes("DELETE FROM listing_signal_dedup")) {
              throw new Error("simulated transient prune failure");
            }
            return await (target.all as (...a: unknown[]) => Promise<unknown>)(
              ...args,
            );
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const flakyApp = buildApp(() => flakyDb, { clock: () => now });
    const resilient = await postEvent(
      "/tcs/v2/listings/takos/takos/events",
      { event: "install_start" },
      { ip: "203.0.113.88", appInstance: flakyApp },
    );
    expect(resilient.status).toBe(202);
    expect(await resilient.json()).toEqual({ ok: true, recorded: true });
  });

  test("GET /tcs/v2/listings?sort=recommended ranks by real engagement signals and supports opaque cursor pagination", async () => {
    // Give `takos/takos-computer` (normally oldest/lowest updatedAt in fixtures)
    // strong real install_start signals from distinct viewers so it rises to #1.
    for (let i = 0; i < 6; i += 1) {
      const res = await postEvent(
        "/tcs/v2/listings/takos/takos-computer/events",
        { event: "install_start" },
        { ip: `203.0.113.${100 + i}` },
      );
      expect(res.status).toBe(202);
    }

    // Default `sort` remains `updated` (takos/takos first, NOT takos-computer).
    const defaultRes = await app.fetch(
      new Request("https://store.test/tcs/v2/listings?limit=10"),
      SALT_ENV,
    );
    expect(defaultRes.status).toBe(200);
    const defaultIds = (await defaultRes.json()).items.map(
      (item: { id: string }) => item.id,
    );
    expect(defaultIds[0]).toBe("takos/takos");

    // `sort=recommended` promotes `takos/takos-computer` to #1.
    const fullRes = await app.fetch(
      new Request(
        "https://store.test/tcs/v2/listings?sort=recommended&limit=10",
      ),
      SALT_ENV,
    );
    expect(fullRes.status).toBe(200);
    const fullPage = await fullRes.json();
    expect(fullPage.items.map((item: { id: string }) => item.id)[0]).toBe(
      "takos/takos-computer",
    );
    expect(fullPage.nextCursor).toBeUndefined();

    // Cursor pagination (`limit=2`) walks the exact same order without gaps/duplicates.
    const pagedIds: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const url = cursor
        ? `https://store.test/tcs/v2/listings?sort=recommended&limit=2&cursor=${encodeURIComponent(cursor)}`
        : "https://store.test/tcs/v2/listings?sort=recommended&limit=2";
      const pageRes = await app.fetch(new Request(url), SALT_ENV);
      expect(pageRes.status).toBe(200);
      const page = await pageRes.json();
      pagedIds.push(...page.items.map((item: { id: string }) => item.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(pagedIds).toEqual(
      fullPage.items.map((item: { id: string }) => item.id),
    );
    expect(pagedIds).toHaveLength(TEST_LISTINGS.length);
    expect(new Set(pagedIds).size).toBe(TEST_LISTINGS.length);

    // Malformed, non-canonical, wrong-mode, and out-of-range cursors return 400.
    for (const badCursor of [
      "!!!not-base64!!!",
      encodeCursor({ k: "2026-12-10T00:00:00.000Z", id: "takos/takos" }),
      encodeCursor({ k: "rec:-1", id: "takos/takos" }),
      encodeCursor({ k: "rec:01", id: "takos/takos" }),
      encodeCursor({ k: "rec:1.5", id: "takos/takos" }),
      encodeCursor({ k: "rec:500", id: "takos/takos" }),
      encodeCursor({ k: "rec:99999999", id: "takos/takos" }),
    ]) {
      const bad = await app.fetch(
        new Request(
          `https://store.test/tcs/v2/listings?sort=recommended&cursor=${encodeURIComponent(badCursor)}`,
        ),
        SALT_ENV,
      );
      expect(bad.status).toBe(400);
      expect((await bad.json()).error.code).toBe("invalid_argument");
    }

    // `rec:` cursors are also rejected on non-recommended v2 and v1 sorts.
    const recCursor = encodeCursor({ k: "rec:2", id: "takos/takos" });
    for (const url of [
      `https://store.test/tcs/v2/listings?sort=updated&cursor=${encodeURIComponent(recCursor)}`,
      `https://store.test/tcs/v2/listings?sort=created&cursor=${encodeURIComponent(recCursor)}`,
      `https://store.test/tcs/v1/listings?cursor=${encodeURIComponent(recCursor)}`,
    ]) {
      const rejected = await app.fetch(new Request(url), SALT_ENV);
      expect(rejected.status).toBe(400);
      expect((await rejected.json()).error.code).toBe("invalid_argument");
    }

    // Category filter composes cleanly with sort=recommended.
    const filtered = await app.fetch(
      new Request(
        "https://store.test/tcs/v2/listings?sort=recommended&category=social",
      ),
      SALT_ENV,
    );
    expect(filtered.status).toBe(200);
    const filteredPage = await filtered.json();
    expect(filteredPage.items.length).toBeGreaterThan(0);
    for (const item of filteredPage.items) {
      expect(item.category).toBe("social");
    }
  });

  test("sort=recommended&include=in_development always ranks visible listings ahead of in_development listings", async () => {
    // Give `takos/takos-computer` maximum freshness + featured/official badges,
    // then mark it `in_development`: it must still rank strictly after all
    // installable (`visible`) listings.
    await db
      .update(listings)
      .set({
        status: "in_development",
        badges: JSON.stringify(["featured", "official"]),
        createdAt: "2026-12-10T12:00:00.000Z",
        updatedAt: "2026-12-10T12:00:00.000Z",
      })
      .where(eq(listings.id, "takos/takos-computer"));

    const res = await app.fetch(
      new Request(
        "https://store.test/tcs/v2/listings?sort=recommended&include=in_development&limit=20",
      ),
      SALT_ENV,
    );
    expect(res.status).toBe(200);
    const page = await res.json();
    const ids = page.items.map((item: { id: string }) => item.id);
    expect(ids).toHaveLength(TEST_LISTINGS.length);
    expect(ids[ids.length - 1]).toBe("takos/takos-computer");

    // Pagination across the visible -> in_development boundary preserves exact order.
    const pagedIds: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const url = cursor
        ? `https://store.test/tcs/v2/listings?sort=recommended&include=in_development&limit=2&cursor=${encodeURIComponent(cursor)}`
        : "https://store.test/tcs/v2/listings?sort=recommended&include=in_development&limit=2";
      const pageRes = await app.fetch(new Request(url), SALT_ENV);
      expect(pageRes.status).toBe(200);
      const nextPage = await pageRes.json();
      pagedIds.push(...nextPage.items.map((item: { id: string }) => item.id));
      if (!nextPage.nextCursor) break;
      cursor = nextPage.nextCursor;
    }
    expect(pagedIds).toEqual(ids);
  });

  test("CORS preflight and cross-origin POST succeed from app-staging.takosumi.com", async () => {
    const preflight = await app.fetch(
      new Request("https://store.test/tcs/v2/listings/takos/yurucommu/events", {
        method: "OPTIONS",
        headers: {
          origin: "https://app-staging.takosumi.com",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      }),
      SALT_ENV,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-methods")).toContain(
      "POST",
    );
    expect(preflight.headers.get("access-control-allow-methods")).toContain(
      "OPTIONS",
    );
    expect(preflight.headers.get("access-control-allow-headers")).toContain(
      "content-type",
    );

    const crossOriginPost = await postEvent(
      "/tcs/v2/listings/takos/yurucommu/events",
      { event: "install_start" },
      { origin: "https://app-staging.takosumi.com" },
    );
    expect(crossOriginPost.status).toBe(202);
    expect(crossOriginPost.headers.get("access-control-allow-origin")).toBe(
      "*",
    );
    expect(await crossOriginPost.json()).toEqual({ ok: true, recorded: true });

    // Read routes keep GET-only preflight methods.
    const readPreflight = await app.fetch(
      new Request("https://store.test/tcs/v2/listings", {
        method: "OPTIONS",
        headers: { origin: "https://app-staging.takosumi.com" },
      }),
      SALT_ENV,
    );
    expect(readPreflight.status).toBe(204);
    expect(readPreflight.headers.get("access-control-allow-methods")).toBe(
      "GET, OPTIONS",
    );
  });
});
