import { Hono } from "hono";
import type { Env, Variables } from "../types.ts";
import { jsonError, type TcsContext } from "../lib/http.ts";
import {
  defaultResolveDb,
  isSecureRequest,
  originOf,
  type DbResolver,
} from "../lib/db-context.ts";
import { accountNotice } from "../lib/account-notice.ts";
import { IssuerUnavailableError } from "../lib/oidc-id-token.ts";
import {
  buildAuthorizeUrl,
  exchangeAndVerify,
  getOidcConfig,
  issuerAnswers,
  issuerSignOutUrl,
  pkceChallenge,
  randomToken,
} from "../lib/oidc.ts";
import {
  bindingCookie,
  matchesBrowserBinding,
  OIDC_STATE_TTL_SECONDS,
  readBrowserBinding,
  readOidcState,
  sanitizeLoginReturn,
  validOidcStateId,
  type OidcState,
} from "../lib/oidc-state.ts";
import {
  buildSessionCookie,
  clearSessionCookies,
  confirmSession,
  createSession,
  deleteSession,
  parseSessionCookie,
} from "../lib/session.ts";
import {
  currentSession,
  effectivePublisherRole,
  isModeratorSub,
  requirePublisher,
  sessionSalt,
} from "../lib/auth.ts";
import { isPublisherAllowedForOrigin } from "../lib/staging-grant.ts";
import {
  getPublisherById,
  setPublisherHandle,
  upsertPublisherBySub,
  type Publisher,
} from "../db/publishers-store.ts";

function publicPublisher(p: Publisher, env: Env) {
  return {
    id: p.id,
    handle: p.handle,
    displayName: p.displayName,
    email: p.email,
    role: effectivePublisherRole(env, p),
  };
}

export function createAccountRoutes(
  resolveDb: DbResolver = defaultResolveDb,
): Hono<{ Bindings: Env; Variables: Variables }> {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();

  app.get("/account/config", (c: TcsContext) =>
    c.json({
      oidc: Boolean(getOidcConfig(c.env)),
      providerName: "Takosumi Accounts",
    }),
  );

  app.get("/account/login", async (c: TcsContext) => {
    const cfg = getOidcConfig(c.env);
    if (!cfg) return jsonError(c, 404, "not_found", "login is not configured");
    const returnTo = sanitizeLoginReturn(c.req.query("return"));
    if (!(await issuerAnswers(cfg)))
      return accountNotice(c, "unavailable", returnTo);
    const state = randomToken();
    const verifier = randomToken(48);
    const nonce = randomToken();
    const browserBinding = randomToken();
    const challenge = await pkceChallenge(verifier);
    const redirectUri = `${originOf(c)}/account/callback`;
    const browserBindingHash = await pkceChallenge(browserBinding);
    const stored: OidcState = {
      version: 1,
      verifier,
      nonce,
      returnTo,
      browserBindingHash,
      expiresAt: Date.now() + OIDC_STATE_TTL_SECONDS * 1000,
    };
    await c.env.KV.put(`oidc_state:${state}`, JSON.stringify(stored), {
      expirationTtl: OIDC_STATE_TTL_SECONDS,
    });
    c.header(
      "Set-Cookie",
      bindingCookie(state, browserBinding, isSecureRequest(c)),
    );
    const url = buildAuthorizeUrl(cfg, {
      redirectUri,
      state,
      codeChallenge: challenge,
      nonce,
    });
    return c.redirect(url, 302);
  });

  app.get("/account/callback", async (c: TcsContext) => {
    const cfg = getOidcConfig(c.env);
    if (!cfg) return jsonError(c, 404, "not_found", "login is not configured");
    const code = c.req.query("code");
    const state = c.req.query("state");
    if (!state || !validOidcStateId(state)) {
      return accountNotice(c, "incomplete", "/", "missing code/state");
    }
    const secure = isSecureRequest(c);
    const clearedBinding = bindingCookie(state, "", secure);
    c.header("Set-Cookie", clearedBinding, { append: true });
    const reject = (
      kind: Parameters<typeof accountNotice>[1],
      message?: string,
      returnTo = "/",
    ) => {
      // accountNotice returns a standalone Response, without Hono's prepared
      // headers. Attach cleanup to that actual failure response as well.
      const response = accountNotice(c, kind, returnTo, message);
      response.headers.append("Set-Cookie", clearedBinding);
      return response;
    };
    if (!code) {
      return reject("incomplete", "missing code/state");
    }
    const browserBinding = readBrowserBinding(
      c.req.header("cookie"),
      state,
      secure,
    );
    if (!browserBinding) {
      return reject("incomplete", "invalid browser state");
    }
    const raw = await c.env.KV.get(`oidc_state:${state}`);
    const stored = readOidcState(raw, Date.now());
    if (
      !stored ||
      !(await matchesBrowserBinding(
        stored.browserBindingHash,
        browserBinding,
      )) ||
      stored.expiresAt <= Date.now()
    ) {
      return reject("incomplete", "invalid or expired state");
    }
    // Keep the existing KV consume-before-exchange ordering. KV get/delete is
    // not a globally atomic compare-and-consume operation.
    await c.env.KV.delete(`oidc_state:${state}`);
    if (stored.expiresAt <= Date.now())
      return reject("incomplete", "invalid or expired state");
    const { verifier, nonce } = stored;
    const returnTo = sanitizeLoginReturn(stored.returnTo);
    const redirectUri = `${originOf(c)}/account/callback`;
    let identity;
    try {
      identity = await exchangeAndVerify(cfg, {
        code,
        redirectUri,
        codeVerifier: verifier,
        expectedNonce: nonce,
      });
    } catch (error) {
      return reject(
        error instanceof IssuerUnavailableError ? "unavailable" : "refused",
        undefined,
        returnTo,
      );
    }

    const db = resolveDb(c);
    const salt = sessionSalt(c);
    const earlier = parseSessionCookie(c.req.header("cookie") ?? null, {
      secure,
    });
    if (
      !(await isPublisherAllowedForOrigin(c.env, originOf(c), identity.sub))
    ) {
      const response = reject("refused", undefined, returnTo);
      // Whoever used this browser before is no longer the one who uses it.
      if (earlier) {
        await deleteSession(db, { token: earlier, salt });
        for (const cookie of clearSessionCookies({ secure }))
          response.headers.append("Set-Cookie", cookie);
      }
      return response;
    }

    const now = new Date();
    const publisher = await upsertPublisherBySub(db, {
      id: `pub-${crypto.randomUUID()}`,
      sub: identity.sub,
      ...(identity.name ? { name: identity.name } : {}),
      ...(identity.email ? { email: identity.email } : {}),
      now,
      isModerator: isModeratorSub(c.env, identity.sub),
    });
    const publisherId = publisher.id;
    if (
      !earlier ||
      !(await confirmSession(db, { publisherId, token: earlier, salt, now }))
    ) {
      // Another person signed in, or the earlier session has ended.
      if (earlier) await deleteSession(db, { token: earlier, salt });
      const token = randomToken();
      await createSession(db, { publisherId, token, salt, now });
      c.header("Set-Cookie", buildSessionCookie(token, { secure }), {
        append: true,
      });
    }
    return c.redirect(returnTo, 302);
  });

  app.get("/account/me", async (c: TcsContext) => {
    const session = await currentSession(c, resolveDb(c));
    if (!session) return jsonError(c, 401, "unauthenticated", "not signed in");
    // `confirm` tells a page of the account to go through /account/login first.
    if (session.refused)
      return jsonError(
        c,
        401,
        "unauthenticated",
        "the sign-in must be confirmed again",
        { confirm: true },
      );
    return c.json({
      publisher: publicPublisher(session.publisher, c.env),
      confirm: session.pageMustConfirm,
    });
  });

  app.post("/account/handle", async (c: TcsContext) => {
    const db = resolveDb(c);
    const auth = await requirePublisher(c, db);
    if (!auth.ok) return auth.response;
    const body = (await c.req.json().catch(() => null)) as {
      handle?: unknown;
    } | null;
    const handle = typeof body?.handle === "string" ? body.handle : "";
    const r = await setPublisherHandle(db, {
      id: auth.publisher.id,
      handle,
      now: new Date(),
    });
    if (!r.ok) {
      if (r.reason === "already_set") {
        return jsonError(
          c,
          409,
          "conflict",
          "handle is already set and cannot be changed",
        );
      }
      if (r.reason === "taken") {
        return jsonError(c, 409, "conflict", "handle already taken");
      }
      if (r.reason === "reserved") {
        return jsonError(c, 400, "invalid_argument", "handle is reserved");
      }
      return jsonError(c, 400, "invalid_argument", "invalid handle");
    }
    const updated = await getPublisherById(db, auth.publisher.id);
    return c.json({
      publisher: updated ? publicPublisher(updated, c.env) : null,
    });
  });

  app.post("/account/logout", async (c: TcsContext) => {
    const secure = isSecureRequest(c);
    const token = parseSessionCookie(c.req.header("cookie") ?? null, {
      secure,
    });
    if (token) {
      await deleteSession(resolveDb(c), { token, salt: sessionSalt(c) });
    }
    for (const cookie of clearSessionCookies({ secure })) {
      c.header("Set-Cookie", cookie, { append: true });
    }
    // The issuer keeps its own sign-in, and only its own page can end that.
    const cfg = getOidcConfig(c.env);
    return c.json({
      ok: true,
      signOutUrl: cfg ? await issuerSignOutUrl(cfg, originOf(c)) : null,
    });
  });

  return app;
}
