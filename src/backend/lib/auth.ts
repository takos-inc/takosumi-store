import type { StoreDb } from "../db/client.ts";
import { getPublisherById, type Publisher } from "../db/publishers-store.ts";
import type { Env } from "../types.ts";
import { isSecureRequest, originOf } from "./db-context.ts";
import {
  lookupSession,
  PAGE_CONFIRMATION_MS,
  parseSessionCookie,
  SESSION_CONFIRMATION_MS,
} from "./session.ts";
import { isPublisherAllowedForOrigin } from "./staging-grant.ts";
import { jsonError, type TcsContext } from "./http.ts";

/** Parse the operator-configured moderator OIDC subject allowlist. */
export function moderatorSubs(env: Pick<Env, "TCS_MODERATOR_SUBS">): string[] {
  return (env.TCS_MODERATOR_SUBS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** True when an OIDC subject is currently listed in `TCS_MODERATOR_SUBS`. */
export function isModeratorSub(
  env: Pick<Env, "TCS_MODERATOR_SUBS">,
  sub: string,
): boolean {
  return Boolean(sub) && moderatorSubs(env).includes(sub);
}

/** Derive live publisher role from `TCS_MODERATOR_SUBS` (fail closed). */
export function effectivePublisherRole(
  env: Pick<Env, "TCS_MODERATOR_SUBS">,
  publisher: Pick<Publisher, "oidcSub">,
): "publisher" | "moderator" {
  return isModeratorSub(env, publisher.oidcSub) ? "moderator" : "publisher";
}

/** Salt for session-token hashing (a dev fallback keeps local login working). */
export function sessionSalt(c: TcsContext): string {
  return c.env.SESSION_HASH_SALT?.trim() || "tcs-dev-salt";
}

/** The person of this browser, and how long ago the sign-in service said so. */
export interface StoreSession {
  readonly publisher: Publisher;
  /** A page of the account asks the sign-in service again before it opens. */
  readonly pageMustConfirm: boolean;
  /** Nothing else accepts this session before that. */
  readonly refused: boolean;
}

/** Resolve the session from its cookie. It may still have to be confirmed. */
export async function currentSession(
  c: TcsContext,
  db: StoreDb,
): Promise<StoreSession | null> {
  const token = parseSessionCookie(c.req.header("cookie") ?? null, {
    secure: isSecureRequest(c),
  });
  if (!token) return null;
  const now = new Date();
  const session = await lookupSession(db, { token, salt: sessionSalt(c), now });
  if (!session) return null;
  const publisher = await getPublisherById(db, session.publisherId);
  if (!publisher) return null;
  if (
    !(await isPublisherAllowedForOrigin(c.env, originOf(c), publisher.oidcSub))
  ) {
    return null;
  }
  // A clock that stepped back counts like one that went on.
  const age = Math.abs(now.getTime() - session.confirmedAt);
  return {
    publisher,
    pageMustConfirm: age >= PAGE_CONFIRMATION_MS,
    refused: age >= SESSION_CONFIRMATION_MS,
  };
}

/** Resolve the logged-in publisher from the session cookie, or null. */
export async function currentPublisher(
  c: TcsContext,
  db: StoreDb,
): Promise<Publisher | null> {
  const session = await currentSession(c, db);
  return session && !session.refused ? session.publisher : null;
}

export type RequireResult =
  { ok: true; publisher: Publisher } | { ok: false; response: Response };

/** Gate a handler on a logged-in publisher (401 otherwise). */
export async function requirePublisher(
  c: TcsContext,
  db: StoreDb,
): Promise<RequireResult> {
  const publisher = await currentPublisher(c, db);
  if (!publisher) {
    return {
      ok: false,
      response: jsonError(c, 401, "unauthenticated", "authentication required"),
    };
  }
  return { ok: true, publisher };
}
