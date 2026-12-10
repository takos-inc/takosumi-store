import type {
  ExecutionContext,
  ScheduledController,
} from "@cloudflare/workers-types";
import { Hono } from "hono";
import type { Env, Variables } from "./types.ts";
import { createD1Db, type StoreDb } from "./db/client.ts";
import { listSitemapEntries } from "./db/listings-store.ts";
import { pruneStaleReportRateLimits } from "./db/reports-store.ts";
import {
  pruneStaleSignalDaily,
  pruneStaleSignalDedup,
  pruneStaleSignalRateLimits,
} from "./db/signals-store.ts";
import { isBackendPath } from "./lib/backend-paths.ts";
import {
  defaultResolveDb,
  originOf,
  type DbResolver,
} from "./lib/db-context.ts";
import {
  jsonError,
  newRequestId,
  tcsError,
  tcsErrorResponse,
  type TcsContext,
} from "./lib/http.ts";
import { readCors, signalEventsCors } from "./lib/cors.ts";
import { pruneExpiredSessions } from "./lib/session.ts";
import {
  createReadRoutes,
  type ReadRoutesOptions,
} from "./routes/spec-read.ts";
import { createAccountRoutes } from "./routes/account.ts";
import { createPublishRoutes } from "./routes/publish.ts";
import { createModerationRoutes } from "./routes/moderation.ts";
import { STORE_SOFTWARE_NAME, STORE_VERSION } from "./version.ts";

type StoreApp = Hono<{ Bindings: Env; Variables: Variables }>;

export const CRON_PRUNE_LIMIT = 500;

export const BASELINE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'self'",
].join("; ");

const SECRET_LOG_PATTERNS: readonly RegExp[] = [
  // Authorization headers with scheme + credential (quoted or unquoted), and
  // standalone Bearer/Basic tokens — matched before generic key=value so
  // `Authorization: Bearer <token>` never stops after the scheme word.
  /["']?\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+[^\s;,&"'}\]]+["']?/giu,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/-]+=*/giu,
  // Bare JWTs (header.payload.signature).
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\b/gu,
  // Quoted or unquoted key-value secrets (JSON fields, query params, cookies).
  /(?:["']|\b)(?:access_token|id_token|refresh_token|client_secret|code|token|secret|password|cookie|authorization|(?:__Host-)?tcs_session|(?:__Host-)?tcs_oidc_[A-Za-z0-9_-]+)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;,&"'}\]]+)/giu,
];

export function sanitizeLogMessage(raw: string): string {
  let sanitized = raw.replace(/[\r\n\t\u0000-\u001f\u007f]+/gu, " ");
  for (const pattern of SECRET_LOG_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[redacted]");
  }
  return sanitized.trim().slice(0, 200);
}

function applySecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  if (!headers.has("strict-transport-security")) {
    headers.set(
      "strict-transport-security",
      "max-age=31536000; includeSubDomains",
    );
  }
  if (!headers.has("x-content-type-options")) {
    headers.set("x-content-type-options", "nosniff");
  }
  if (!headers.has("x-frame-options")) {
    headers.set("x-frame-options", "DENY");
  }
  if (!headers.has("referrer-policy")) {
    headers.set("referrer-policy", "strict-origin-when-cross-origin");
  }
  if (!headers.has("content-security-policy")) {
    headers.set("content-security-policy", BASELINE_CSP);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function isSameOriginMutationAllowed(c: TcsContext): boolean {
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(c.req.url).origin;
  } catch {
    return false;
  }
  const origin = c.req.header("origin");
  if (origin !== undefined) {
    try {
      return new URL(origin).origin === expectedOrigin;
    } catch {
      return false;
    }
  }
  const secFetchSite = c.req.header("sec-fetch-site");
  if (secFetchSite !== undefined) {
    return secFetchSite.trim().toLowerCase() === "same-origin";
  }
  const referer = c.req.header("referer");
  if (referer) {
    try {
      return new URL(referer).origin === expectedOrigin;
    } catch {
      return false;
    }
  }
  return false;
}

export function buildApp(
  resolveDb: DbResolver = defaultResolveDb,
  opts: ReadRoutesOptions = {},
): StoreApp {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();

  // Stamp a request id and apply baseline security headers to every response
  // (including immutable Responses returned by Cloudflare ASSETS.fetch).
  app.use("*", async (c, next) => {
    c.set("requestId", newRequestId());
    await next();
    c.res = applySecurityHeaders(c.res);
  });

  // Uncaught errors → structured log (no secrets) + opaque internal_error envelope.
  app.onError((err, c) => {
    const requestId = (c as TcsContext).get("requestId") ?? newRequestId();
    let path = "";
    try {
      path = new URL(c.req.url).pathname;
    } catch {
      path = "";
    }
    console.error(
      JSON.stringify({
        level: "error",
        event: "unhandled_error",
        requestId,
        method: c.req.method,
        path,
        errorName: err instanceof Error ? err.name : "Error",
        errorMessage: sanitizeLogMessage(
          err instanceof Error ? err.message : String(err),
        ),
      }),
    );
    return applySecurityHeaders(
      tcsErrorResponse("internal_error", "internal error", requestId),
    );
  });

  app.get("/healthz", (c) =>
    c.json({
      status: "ok",
      software: STORE_SOFTWARE_NAME,
      version: STORE_VERSION,
    }),
  );

  // /readyz proves every read-surface binding is usable. OIDC remains an
  // optional capability, but it is advertised only with its session salt.
  app.get("/readyz", async (c) => {
    const missing: string[] = [];
    if (!c.env.DB) missing.push("DB");
    if (!c.env.ICONS) missing.push("ICONS");
    if (!c.env.KV) missing.push("KV");
    const oidcConfigured = Boolean(
      c.env.TAKOSUMI_ACCOUNTS_ISSUER_URL &&
      c.env.TAKOSUMI_ACCOUNTS_CLIENT_ID &&
      c.env.SESSION_HASH_SALT,
    );
    if (missing.length > 0) {
      return c.json({ status: "unready", missing }, 503);
    }
    const probes = await Promise.allSettled([
      c.env.DB.prepare("SELECT count(*) AS count FROM listings").first(),
      c.env.ICONS.head("__takosumi_store_readiness__"),
      c.env.KV.get("__takosumi_store_readiness__"),
    ]);
    const names = ["DB_SCHEMA", "ICONS", "KV"] as const;
    const failed = probes.flatMap((probe, index) =>
      probe.status === "rejected" ? [names[index]!] : [],
    );
    if (failed.length > 0) {
      return c.json({ status: "unready", failed }, 503);
    }
    return c.json({
      status: "ready",
      capabilities: { publish: oidcConfigured },
    });
  });

  app.get("/robots.txt", (c) =>
    c.text(
      `User-agent: *\nAllow: /\nSitemap: ${originOf(c as TcsContext)}/sitemap.xml\n`,
      200,
      {
        "content-type": "text/plain; charset=utf-8",
      },
    ),
  );

  app.get("/sitemap.xml", async (c) => {
    const ctx = c as TcsContext;
    if (resolveDb === defaultResolveDb && !ctx.env.DB) {
      return jsonError(
        ctx,
        503,
        "failed_precondition",
        "sitemap database is not configured",
      );
    }
    const origin = originOf(ctx);
    const entries = (await listSitemapEntries(resolveDb(ctx))).filter(
      (entry) => entry.scope.trim().length > 0 && entry.slug.trim().length > 0,
    );
    const urls = [
      `  <url>\n    <loc>${escapeXml(`${origin}/`)}</loc>\n  </url>`,
      ...entries.map((entry) => {
        const loc = `${origin}/${encodeURIComponent(entry.scope)}/${encodeURIComponent(entry.slug)}`;
        const lastmod = Number.isNaN(Date.parse(entry.updatedAt))
          ? ""
          : `\n    <lastmod>${escapeXml(entry.updatedAt)}</lastmod>`;
        return `  <url>\n    <loc>${escapeXml(loc)}</loc>${lastmod}\n  </url>`;
      }),
    ];
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
      `${urls.join("\n")}\n` +
      `</urlset>\n`;
    return c.body(xml, 200, {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=300",
    });
  });

  // Public read surface + cross-origin engagement signal ingestion allow any
  // origin so embedded dashboards (e.g. app.takosumi.com) can fetch listings
  // and emit anonymous view / install_start events.
  app.use("/tcs/v2/listings/:scope/:slug/events", signalEventsCors);
  app.use("/tcs/*", readCors);
  app.use("/.well-known/tcs", readCors);

  // Fail-closed CSRF guard on cookie-authed mutations: require exact matching
  // Origin, or (only when Origin is absent) Sec-Fetch-Site: same-origin or a
  // matching Referer origin.
  const sameOrigin = async (c: TcsContext, next: () => Promise<void>) => {
    const m = c.req.method;
    if (m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE") {
      if (!isSameOriginMutationAllowed(c)) {
        return jsonError(
          c,
          403,
          "permission_denied",
          "cross-origin request refused",
        );
      }
    }
    await next();
  };
  app.use("/publish/*", sameOrigin);
  app.use("/moderation/*", sameOrigin);
  app.use("/account/*", sameOrigin);

  app.route("/", createReadRoutes(resolveDb, opts));
  app.route("/", createAccountRoutes(resolveDb));
  app.route("/", createPublishRoutes(resolveDb));
  app.route("/", createModerationRoutes(resolveDb));

  app.notFound((c) => {
    const pathname = new URL(c.req.url).pathname;
    if (isBackendPath(pathname)) {
      return tcsError(c as TcsContext, "not_found", `no route for ${pathname}`);
    }
    const assets = c.env.ASSETS;
    if (assets) {
      // ASSETS.fetch uses the Cloudflare Request/Response types; bridge to the
      // DOM types Hono's notFound handler is declared with.
      return assets.fetch(c.req.raw as never) as unknown as Response;
    }
    return c.text("Not found", 404);
  });

  return app;
}

export async function runScheduledCleanup(
  db: StoreDb,
  now: Date = new Date(),
  limit = CRON_PRUNE_LIMIT,
): Promise<{
  prunedSessions: number;
  prunedReportRateLimits: number;
  prunedSignalDaily: number;
  prunedSignalDedup: number;
  prunedSignalRateLimits: number;
}> {
  const [
    prunedSessions,
    prunedReportRateLimits,
    prunedSignalDaily,
    prunedSignalDedup,
    prunedSignalRateLimits,
  ] = await Promise.all([
    pruneExpiredSessions(db, now, limit),
    pruneStaleReportRateLimits(db, now, limit),
    pruneStaleSignalDaily(db, now, limit),
    pruneStaleSignalDedup(db, now, limit),
    pruneStaleSignalRateLimits(db, now, limit),
  ]);
  return {
    prunedSessions,
    prunedReportRateLimits,
    prunedSignalDaily,
    prunedSignalDedup,
    prunedSignalRateLimits,
  };
}

export async function scheduled(
  controller: ScheduledController,
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  if (!env.DB) return;
  const db = createD1Db(env.DB);
  const now = new Date(controller.scheduledTime || Date.now());
  try {
    const result = await runScheduledCleanup(db, now, CRON_PRUNE_LIMIT);
    console.log(
      JSON.stringify({
        level: "info",
        event: "scheduled_cleanup",
        cron: controller.cron,
        ...result,
      }),
    );
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "scheduled_cleanup_failed",
        cron: controller.cron,
        errorName: err instanceof Error ? err.name : "Error",
        errorMessage: sanitizeLogMessage(
          err instanceof Error ? err.message : String(err),
        ),
      }),
    );
    throw err;
  }
}

const app = buildApp();

export default {
  fetch: app.fetch,
  scheduled,
};
