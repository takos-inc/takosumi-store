import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { R2Bucket } from "@cloudflare/workers-types";
import { sql } from "drizzle-orm";
import { createTestDb } from "./helpers/test-db.ts";
import { login, TEST_SALT } from "./helpers/login.ts";
import {
  BASELINE_CSP,
  buildApp,
  runScheduledCleanup,
  sanitizeLogMessage,
} from "../src/backend/index.ts";
import {
  buildSessionCookie,
  clearSessionCookies,
  createSession,
  lookupSessionPublisherId,
  parseSessionCookie,
  pruneExpiredSessions,
  SESSION_IDLE_TTL_MS,
  SESSION_TTL_MS,
} from "../src/backend/lib/session.ts";
import {
  rehostListingIcon,
  validateListingIconBytes,
} from "../src/backend/lib/icon-rehost.ts";
import { upsertPublisherBySub } from "../src/backend/db/publishers-store.ts";
import {
  insertListingsIgnoreConflict,
  setListingStatus,
} from "../src/backend/db/listings-store.ts";
import {
  pruneStaleReportRateLimits,
  reserveReportRateLimit,
} from "../src/backend/db/reports-store.ts";
import {
  pruneStaleSignalDaily,
  pruneStaleSignalDedup,
  pruneStaleSignalRateLimits,
  reserveSignalRateLimit,
} from "../src/backend/db/signals-store.ts";
import { listings, sessions } from "../src/backend/db/schema.ts";
import { TEST_LISTINGS } from "./fixtures/listings.ts";
import {
  MAX_REPORT_REASON_CHARS,
  submitListingReport,
} from "../web/src/lib/moderation-client.ts";
import { SITE_FOOTER_LINKS } from "../web/src/components/SiteFooter.tsx";
import { t, type StringKey } from "../web/src/lib/i18n.ts";

const repoRoot = resolve(import.meta.dir, "..");

describe("session cookie prefix and idle/absolute TTL hardening", () => {
  test("uses __Host-tcs_session on HTTPS, ignores legacy unprefixed cookies, and rejects duplicates", () => {
    const httpsCookie = buildSessionCookie("tok-123", { secure: true });
    expect(httpsCookie).toMatch(/^__Host-tcs_session=tok-123;/u);
    expect(httpsCookie).toContain("Path=/");
    expect(httpsCookie).toContain("HttpOnly");
    expect(httpsCookie).toContain("SameSite=Lax");
    expect(httpsCookie).toContain("Secure");
    expect(httpsCookie).not.toContain("Domain=");

    const httpCookie = buildSessionCookie("tok-123", { secure: false });
    expect(httpCookie).toMatch(/^tcs_session=tok-123;/u);
    expect(httpCookie).not.toContain("Secure");

    expect(
      parseSessionCookie("__Host-tcs_session=tok-123; tcs_session=forged", {
        secure: true,
      }),
    ).toBe("tok-123");
    expect(
      parseSessionCookie("tcs_session=forged", { secure: true }),
    ).toBeNull();
    expect(
      parseSessionCookie("__Host-tcs_session=a; __Host-tcs_session=b", {
        secure: true,
      }),
    ).toBeNull();
    expect(
      parseSessionCookie("__Host-tcs_session=%E0%A4%A", { secure: true }),
    ).toBeNull();

    const cleared = clearSessionCookies({ secure: true });
    expect(cleared).toHaveLength(2);
    expect(cleared[0]).toContain("__Host-tcs_session=");
    expect(cleared[0]).toContain("Max-Age=0");
    expect(cleared[1]).toContain("tcs_session=");
    expect(cleared[1]).toContain("Max-Age=0");
  });

  test("enforces 7-day sliding idle timeout and 30-day absolute max lifetime", async () => {
    const db = await createTestDb();
    const start = new Date("2026-12-01T00:00:00.000Z");
    const pub = await upsertPublisherBySub(db, {
      id: "pub-ttl",
      sub: "sub-ttl",
      now: start,
    });

    // Idle session expires right after 7 days without activity.
    await createSession(db, {
      publisherId: pub.id,
      token: "idle-tok",
      salt: TEST_SALT,
      now: start,
    });
    expect(
      await lookupSessionPublisherId(db, {
        token: "idle-tok",
        salt: TEST_SALT,
        now: new Date(start.getTime() + SESSION_IDLE_TTL_MS + 1000),
      }),
    ).toBeNull();

    // Active session slides past day 7, then stops strictly at day 30.
    await createSession(db, {
      publisherId: pub.id,
      token: "active-tok",
      salt: TEST_SALT,
      now: start,
    });
    const day5 = new Date(start.getTime() + 5 * 24 * 60 * 60 * 1000);
    expect(
      await lookupSessionPublisherId(db, {
        token: "active-tok",
        salt: TEST_SALT,
        now: day5,
      }),
    ).toBe(pub.id);

    const day10 = new Date(start.getTime() + 10 * 24 * 60 * 60 * 1000);
    expect(
      await lookupSessionPublisherId(db, {
        token: "active-tok",
        salt: TEST_SALT,
        now: day10,
      }),
    ).toBe(pub.id);

    const day16 = new Date(start.getTime() + 16 * 24 * 60 * 60 * 1000);
    expect(
      await lookupSessionPublisherId(db, {
        token: "active-tok",
        salt: TEST_SALT,
        now: day16,
      }),
    ).toBe(pub.id);

    const day22 = new Date(start.getTime() + 22 * 24 * 60 * 60 * 1000);
    expect(
      await lookupSessionPublisherId(db, {
        token: "active-tok",
        salt: TEST_SALT,
        now: day22,
      }),
    ).toBe(pub.id);

    const day28 = new Date(start.getTime() + 28 * 24 * 60 * 60 * 1000);
    expect(
      await lookupSessionPublisherId(db, {
        token: "active-tok",
        salt: TEST_SALT,
        now: day28,
      }),
    ).toBe(pub.id);

    const pastMax = new Date(start.getTime() + SESSION_TTL_MS + 1000);
    expect(
      await lookupSessionPublisherId(db, {
        token: "active-tok",
        salt: TEST_SALT,
        now: pastMax,
      }),
    ).toBeNull();
  });
});

describe("fail-closed CSRF sameOrigin guard and baseline security headers", () => {
  test("fails closed when Origin is missing, null, cross-origin, or scheme-mismatched", async () => {
    const db = await createTestDb();
    const app = buildApp(() => db);
    const { cookie } = await login(db, { handle: "alice" });

    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const missing = await app.fetch(
        new Request("https://store.test/account/logout", {
          method,
          headers: { cookie },
        }),
        {} as never,
      );
      expect(missing.status).toBe(403);
    }

    const rejectedHeaderCases: Record<string, string>[] = [
      { cookie, origin: "https://evil.test" },
      { cookie, origin: "http://store.test" },
      { cookie, origin: "null" },
      { cookie, origin: "" },
      {
        cookie,
        "sec-fetch-site": "cross-site",
        referer: "https://store.test/manage",
      },
      { cookie, "sec-fetch-site": "same-site" },
      { cookie, referer: "https://evil.test/manage" },
    ];
    for (const headers of rejectedHeaderCases) {
      const rejected = await app.fetch(
        new Request("https://store.test/account/logout", {
          method: "POST",
          headers,
        }),
        {} as never,
      );
      expect(rejected.status).toBe(403);
    }

    // Matching Origin passes CSRF and preserves multiple Set-Cookie headers through security-header middleware.
    const withOrigin = await app.fetch(
      new Request("https://store.test/account/logout", {
        method: "POST",
        headers: { cookie, origin: "https://store.test" },
      }),
      {} as never,
    );
    expect(withOrigin.status).toBe(200);
    const logoutCookies = withOrigin.headers.getSetCookie();
    expect(logoutCookies).toHaveLength(2);
    expect(logoutCookies[0]).toContain("__Host-tcs_session=");
    expect(logoutCookies[1]).toContain("tcs_session=");

    // Missing Origin + Sec-Fetch-Site: same-origin passes CSRF.
    const withFetchMeta = await app.fetch(
      new Request("https://store.test/account/logout", {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin" },
      }),
      {} as never,
    );
    expect(withFetchMeta.status).toBe(200);

    // Missing Origin + missing Sec-Fetch-Site + matching Referer passes CSRF.
    const withReferer = await app.fetch(
      new Request("https://store.test/account/logout", {
        method: "POST",
        headers: { referer: "https://store.test/manage" },
      }),
      {} as never,
    );
    expect(withReferer.status).toBe(200);
  });

  test("attaches baseline security headers to API, SPA ASSETS (immutable Response), and error responses while preserving strict /icons CSP", async () => {
    const db = await createTestDb();
    const app = buildApp(() => db);

    const assertSecurityHeaders = (
      res: Response,
      expectedCsp = BASELINE_CSP,
    ) => {
      expect(res.headers.get("strict-transport-security")).toBe(
        "max-age=31536000; includeSubDomains",
      );
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe(
        "strict-origin-when-cross-origin",
      );
      expect(res.headers.get("content-security-policy")).toBe(expectedCsp);
    };

    const health = await app.request("https://store.test/healthz");
    expect(health.status).toBe(200);
    assertSecurityHeaders(health);
    expect(BASELINE_CSP).toContain("script-src 'self'");
    expect(BASELINE_CSP).not.toMatch(/script-src[^;]*unsafe-inline/u);
    expect(BASELINE_CSP).toContain("frame-ancestors 'none'");
    expect(BASELINE_CSP).toContain("base-uri 'self'");
    expect(BASELINE_CSP).toContain("object-src 'none'");

    // Simulate Cloudflare ASSETS.fetch returning an immutable Response.
    const immutableAssets = {
      fetch: async () => {
        const res = new Response("<!doctype html><title>Store</title>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
        Object.defineProperty(res, "headers", {
          value: new Proxy(res.headers, {
            get(target, prop, receiver) {
              if (prop === "set" || prop === "append" || prop === "delete") {
                return () => {
                  throw new TypeError("Can't modify immutable headers");
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        });
        return res;
      },
    };
    const html = await app.fetch(new Request("https://store.test/"), {
      ASSETS: immutableAssets,
    } as never);
    expect(html.status).toBe(200);
    assertSecurityHeaders(html);

    // /icons/:key keeps its stricter sandbox CSP.
    const digest = "a".repeat(64);
    const icon = await app.fetch(
      new Request(`https://store.test/icons/${digest}`),
      {
        ICONS: {
          get: async () => ({
            body: "<svg xmlns='http://www.w3.org/2000/svg'/>",
            httpMetadata: { contentType: "image/svg+xml" },
          }),
        },
      } as never,
    );
    expect(icon.status).toBe(200);
    assertSecurityHeaders(icon, "default-src 'none'; sandbox");
  });

  test("logs structured sanitized error metadata on unhandled errors without leaking secrets", async () => {
    const bareJwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.sig_secret_999";
    for (const [sample, forbidden] of [
      [
        "Authorization: Bearer super_secret_jwt_12345",
        "super_secret_jwt_12345",
      ],
      ['{"Authorization":"Bearer nested_secret_777"}', "nested_secret_777"],
      ['{"access_token":"my_secret"}', "my_secret"],
      ['token="my_quoted_secret"', "my_quoted_secret"],
      [
        "callback failed at /account/callback?code=auth_code_123&state=ok",
        "auth_code_123",
      ],
      [`invalid token ${bareJwt}`, "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"],
      [`invalid token ${bareJwt}`, "sig_secret_999"],
      ["Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
      ["Cookie: a=1; __Host-tcs_session=sess_secret_42", "sess_secret_42"],
    ] as const) {
      const cleaned = sanitizeLogMessage(sample);
      expect(cleaned).not.toContain(forbidden);
      expect(cleaned).toContain("[redacted]");
    }

    const app = buildApp();
    const logged: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      const res = await app.fetch(
        new Request("https://store.test/tcs/v1/listings"),
        {
          DB: {
            prepare: () => {
              throw new Error(
                `Authorization: Bearer super_secret_jwt_12345 {"access_token":"my_secret"} ?code=auth_code_123 ${bareJwt}`,
              );
            },
          },
        } as never,
      );
      expect(res.status).toBe(500);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      const body = await res.json();
      expect(body.error.code).toBe("internal_error");
      expect(logged).toHaveLength(1);
      const record = JSON.parse(logged[0]!) as Record<string, unknown>;
      expect(record).toMatchObject({
        level: "error",
        event: "unhandled_error",
        requestId: body.error.requestId,
        method: "GET",
        path: "/tcs/v1/listings",
        errorName: "Error",
      });
      for (const secret of [
        "super_secret_jwt_12345",
        "my_secret",
        "auth_code_123",
        "sig_secret_999",
      ]) {
        expect(String(record.errorMessage)).not.toContain(secret);
      }
      expect(record).not.toHaveProperty("stack");
    } finally {
      console.error = origError;
    }
  });
});

describe("scheduled cron garbage collection and wrangler config", () => {
  test("prunes expired sessions and stale report_rate_limits in bounded batches", async () => {
    const db = await createTestDb();
    const base = new Date("2026-12-10T12:00:00.000Z");
    const pub = await upsertPublisherBySub(db, {
      id: "pub-gc",
      sub: "sub-gc",
      now: base,
    });

    // 3 expired sessions + 1 active session.
    const oldTime = new Date(base.getTime() - 10 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 3; i += 1) {
      await createSession(db, {
        publisherId: pub.id,
        token: `expired-${i}`,
        salt: TEST_SALT,
        now: oldTime,
      });
    }
    await createSession(db, {
      publisherId: pub.id,
      token: "fresh-session",
      salt: TEST_SALT,
      now: base,
    });

    // 3 stale rate-limit buckets (>24h old) + 1 fresh bucket.
    const staleBucketTime = new Date(base.getTime() - 36 * 60 * 60 * 1000);
    for (let i = 0; i < 3; i += 1) {
      await reserveReportRateLimit(
        db,
        `stale-reporter-${i}`,
        staleBucketTime,
        5,
      );
      await reserveSignalRateLimit(
        db,
        `stale-viewer-${i}`,
        staleBucketTime,
        60,
      );
    }
    await reserveReportRateLimit(db, "fresh-reporter", base, 5);
    await reserveSignalRateLimit(db, "fresh-viewer", base, 60);

    // 3 stale signal daily rows (>45 UTC days old) + 1 fresh daily row.
    await db.run(sql`
      INSERT INTO listing_signal_daily (listing_id, day_utc, views, install_starts)
      VALUES
        ('takos/takos', '2026-10-25', 5, 1),
        ('takos/takos', '2026-10-20', 3, 0),
        ('takos/yurucommu', '2026-10-01', 2, 1),
        ('takos/takos', '2026-12-01', 10, 4)
    `);

    // 3 stale signal dedup rows (>2 UTC days old) + 1 fresh dedup row.
    await db.run(sql`
      INSERT INTO listing_signal_dedup (dedup_key, day_utc)
      VALUES
        ('stale-dedup-0', '2026-12-07'),
        ('stale-dedup-1', '2026-12-06'),
        ('stale-dedup-2', '2026-12-01'),
        ('fresh-dedup', '2026-12-10')
    `);

    // Bounded pass with limit=2 removes strictly 2 per table.
    const firstPass = await runScheduledCleanup(db, base, 2);
    expect(firstPass).toEqual({
      prunedSessions: 2,
      prunedReportRateLimits: 2,
      prunedSignalDaily: 2,
      prunedSignalDedup: 2,
      prunedSignalRateLimits: 2,
    });

    // Second pass drains the remaining 1 expired row per table and preserves live rows.
    const secondPass = await runScheduledCleanup(db, base, 500);
    expect(secondPass).toEqual({
      prunedSessions: 1,
      prunedReportRateLimits: 1,
      prunedSignalDaily: 1,
      prunedSignalDedup: 1,
      prunedSignalRateLimits: 1,
    });

    // Third pass is a clean no-op.
    expect(await pruneExpiredSessions(db, base, 500)).toBe(0);
    expect(await pruneStaleReportRateLimits(db, base, 500)).toBe(0);
    expect(await pruneStaleSignalDaily(db, base, 500)).toBe(0);
    expect(await pruneStaleSignalDedup(db, base, 500)).toBe(0);
    expect(await pruneStaleSignalRateLimits(db, base, 500)).toBe(0);

    const remainingSessions = await db.select().from(sessions);
    expect(remainingSessions).toHaveLength(1);
    expect(
      await lookupSessionPublisherId(db, {
        token: "fresh-session",
        salt: TEST_SALT,
        now: base,
      }),
    ).toBe(pub.id);

    const remainingBuckets = await db.all<{ count: number }>(
      sql`SELECT count(*) AS count FROM report_rate_limits`,
    );
    expect(Number(remainingBuckets[0]?.count ?? 0)).toBe(1);

    const remainingDaily = await db.all<{ count: number }>(
      sql`SELECT count(*) AS count FROM listing_signal_daily`,
    );
    expect(Number(remainingDaily[0]?.count ?? 0)).toBe(1);

    const remainingDedup = await db.all<{ count: number }>(
      sql`SELECT count(*) AS count FROM listing_signal_dedup`,
    );
    expect(Number(remainingDedup[0]?.count ?? 0)).toBe(1);

    const remainingSignalBuckets = await db.all<{ count: number }>(
      sql`SELECT count(*) AS count FROM listing_signal_rate_limits`,
    );
    expect(Number(remainingSignalBuckets[0]?.count ?? 0)).toBe(1);
  });

  test("wrangler.toml enables observability and hourly cron cleanup", () => {
    const wrangler = readFileSync(resolve(repoRoot, "wrangler.toml"), "utf8");
    expect(wrangler).toContain("[observability]");
    expect(wrangler).toContain("enabled = true");
    expect(wrangler).toContain("head_sampling_rate = 1");
    expect(wrangler).toContain("[triggers]");
    expect(wrangler).toContain('crons = ["17 * * * *"]');
  });
});

describe("dynamic sitemap.xml and robots.txt", () => {
  test("lists root and only visible listings as valid XML", async () => {
    const db = await createTestDb();
    await insertListingsIgnoreConflict(db, TEST_LISTINGS);
    await setListingStatus(db, TEST_LISTINGS[1]!.id, "hidden");
    await setListingStatus(db, TEST_LISTINGS[2]!.id, "in_development");
    // Simulate a legacy row with empty scope/slug — must not emit `${origin}//`.
    await db.run(sql`
      INSERT INTO listings (
        id, scope, slug, git, git_identity, path, kind, surface, provider,
        category, tags, suggested_name, name_ja, name_en, description_ja,
        description_en, badge_ja, badge_en, status, created_at, updated_at
      ) VALUES (
        'legacy-empty', '', '', 'https://github.com/takos-inc/legacy-empty',
        'https://github.com/takos-inc/legacy-empty', '.', 'worker', 'service',
        'cloudflare', 'tools', '[]', 'legacy', 'Legacy', 'Legacy', '', '',
        '', '', 'visible', '2026-06-24T00:00:00.000Z', '2026-06-24T00:00:00.000Z'
      )
    `);
    const app = buildApp(() => db);

    const robots = await app.fetch(
      new Request("https://store.test/robots.txt"),
      { APP_URL: "https://store.takosumi.com" } as never,
    );
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain(
      "Sitemap: https://store.takosumi.com/sitemap.xml",
    );

    const sitemap = await app.fetch(
      new Request("https://store.test/sitemap.xml"),
      { APP_URL: "https://store.takosumi.com" } as never,
    );
    expect(sitemap.status).toBe(200);
    expect(sitemap.headers.get("content-type")).toBe(
      "application/xml; charset=utf-8",
    );
    const xml = await sitemap.text();
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain("<loc>https://store.takosumi.com/</loc>");
    const visible = TEST_LISTINGS[0]!;
    const hidden = TEST_LISTINGS[1]!;
    const inDev = TEST_LISTINGS[2]!;
    expect(xml).toContain(
      `<loc>https://store.takosumi.com/${visible.scope}/${visible.slug}</loc>`,
    );
    expect(xml).not.toContain(`/${hidden.scope}/${hidden.slug}`);
    expect(xml).not.toContain(`/${inDev.scope}/${inDev.slug}`);
    expect(xml).not.toContain("<loc>https://store.takosumi.com//</loc>");
    expect(xml).toContain(`<lastmod>${visible.updatedAt}</lastmod>`);

    const countRows = await db.select().from(listings);
    expect(countRows.length).toBeGreaterThanOrEqual(3);
  });
});

describe("moderation report client, footer links, OGP/HTML/copy polish, and edge-starter icon", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("submitListingReport handles validation, success, deduplication, rate limits, and errors", async () => {
    expect(await submitListingReport("tako/edge-starter", "   ")).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(
      await submitListingReport(
        "tako/edge-starter",
        "x".repeat(MAX_REPORT_REASON_CHARS + 1),
      ),
    ).toEqual({
      ok: false,
      reason: "invalid",
    });

    globalThis.fetch = (async () =>
      Response.json({ ok: true })) as unknown as typeof fetch;
    expect(await submitListingReport("tako/edge-starter", "broken")).toEqual({
      ok: true,
      deduplicated: false,
    });

    globalThis.fetch = (async () =>
      Response.json({
        ok: true,
        deduplicated: true,
      })) as unknown as typeof fetch;
    expect(await submitListingReport("tako/edge-starter", "broken")).toEqual({
      ok: true,
      deduplicated: true,
    });

    globalThis.fetch = (async () =>
      new Response("{}", { status: 429 })) as unknown as typeof fetch;
    expect(await submitListingReport("tako/edge-starter", "broken")).toEqual({
      ok: false,
      reason: "rate_limited",
    });

    globalThis.fetch = (async () =>
      new Response("{}", { status: 503 })) as unknown as typeof fetch;
    expect(await submitListingReport("tako/edge-starter", "broken")).toEqual({
      ok: false,
      reason: "unavailable",
    });

    globalThis.fetch = (async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    expect(await submitListingReport("tako/edge-starter", "broken")).toEqual({
      ok: false,
      reason: "error",
    });
  });

  test("footer links and report/footer copy exist in both ja and en", () => {
    expect(SITE_FOOTER_LINKS.map((l) => l.href)).toEqual([
      "https://takosumi.com/terms",
      "https://takosumi.com/privacy",
      "https://support.takosumi.com/",
    ]);
    const keys: StringKey[] = [
      "footerNav",
      "footerTerms",
      "footerPrivacy",
      "footerSupport",
      "reportListing",
      "reportListingTitle",
      "reportReasonLabel",
      "reportReasonPlaceholder",
      "reportReasonRequired",
      "reportReasonTooLong",
      "reportSubmit",
      "reportSubmitting",
      "reportSubmitted",
      "reportDeduplicated",
      "reportRateLimited",
      "reportUnavailable",
      "reportFailed",
    ];
    for (const key of keys) {
      expect(t(key, "ja").trim()).not.toBe("");
      expect(t(key, "en").trim()).not.toBe("");
    }
  });

  test("removes Capsule jargon, inline scripts, and UI em-dashes while documenting edge ~> 2.0 Allowance creation", () => {
    const html = readFileSync(resolve(repoRoot, "web/index.html"), "utf8");
    expect(html).not.toMatch(/capsule/iu);
    expect(html).toContain('<script src="/theme-init.js"></script>');
    expect(html).not.toMatch(/<script>\s*\(function/u);

    const ogSvg = readFileSync(resolve(repoRoot, "web/public/og.svg"), "utf8");
    expect(ogSvg).not.toMatch(/capsule/iu);
    expect(ogSvg).toContain("Catalog for Takosumi Apps");

    const ogPng = readFileSync(resolve(repoRoot, "web/public/og.png"));
    expect([...ogPng.subarray(0, 8)]).toEqual([
      137, 80, 78, 71, 13, 10, 26, 10,
    ]);

    for (const page of [
      "web/src/pages/AppDetailPage.tsx",
      "web/src/pages/ManagePage.tsx",
      "web/src/pages/NotFoundPage.tsx",
      "web/src/pages/PublishPage.tsx",
      "web/src/pages/ScopePage.tsx",
      "examples/edge-starter/README.md",
    ]) {
      const text = readFileSync(resolve(repoRoot, page), "utf8");
      // Check code/UI copy lines (excluding comments) have no em-dash.
      const nonCommentLines = text
        .split("\n")
        .filter(
          (line) =>
            !line.trimStart().startsWith("//") &&
            !line.trimStart().startsWith("/*") &&
            !line.trimStart().startsWith("*"),
        );
      expect(nonCommentLines.join("\n")).not.toContain("—");
    }

    const starterReadme = readFileSync(
      resolve(repoRoot, "examples/edge-starter/README.md"),
      "utf8",
    );
    expect(starterReadme).toContain("~> 2.0");
    expect(starterReadme).toContain("/takoform/v1/allowances");
    expect(starterReadme).toContain(
      "https://takoserver.com/payment-methods/org-wallet/1.0.0",
    );
  });

  test("edge-starter custom SVG brand icon passes safeSvg validation and tcs.json rehosting discovery", async () => {
    const tcsBytes = readFileSync(resolve(repoRoot, ".well-known/tcs.json"));
    const iconBytes = readFileSync(
      resolve(repoRoot, "examples/edge-starter/icon.svg"),
    );
    expect(validateListingIconBytes("image/svg+xml", iconBytes)).toBe(
      "image/svg+xml",
    );

    const puts: string[] = [];
    const bucket = {
      put: async (key: string) => {
        puts.push(key);
        return {};
      },
    } as unknown as R2Bucket;
    const commit = "b".repeat(40);
    const rehosted = await rehostListingIcon({
      bucket,
      origin: "https://store.takosumi.com",
      source: { git: "https://github.com/takos-inc/takosumi-store.git" },
      discoverWhenMissing: true,
      fetcher: async (url) => {
        if (url.endsWith("/commits/HEAD")) {
          return {
            status: 200,
            contentType: "application/json",
            bytes: new TextEncoder().encode(JSON.stringify({ sha: commit })),
          };
        }
        if (url.endsWith(`/${commit}/.well-known/tcs.json`)) {
          return {
            status: 200,
            contentType: "application/json",
            bytes: new Uint8Array(tcsBytes),
          };
        }
        if (url.endsWith(`/${commit}/examples/edge-starter/icon.svg`)) {
          return {
            status: 200,
            contentType: "image/svg+xml",
            bytes: new Uint8Array(iconBytes),
          };
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    });
    expect(rehosted).toMatch(
      /^https:\/\/store\.takosumi\.com\/icons\/[a-f0-9]{64}$/u,
    );
    expect(puts).toHaveLength(1);
  });
});
