import { and, eq, gt, sql } from "drizzle-orm";
import type { StoreDb } from "../db/client.ts";
import { sessions } from "../db/schema.ts";

export const SESSION_COOKIE = "tcs_session";
export const HOST_SESSION_COOKIE = "__Host-tcs_session";
export const SESSION_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// The sign-in service may have signed this browser out. A page of the account
// asks it again after five minutes. Forms and programs cannot be led there, so
// they have thirty.
export const PAGE_CONFIRMATION_MS = 5 * 60 * 1000;
export const SESSION_CONFIRMATION_MS = 30 * 60 * 1000;

export function sessionCookieName(secure: boolean): string {
  return secure ? HOST_SESSION_COOKIE : SESSION_COOKIE;
}

async function sha256hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Session id = salted hash of the opaque cookie token (raw token never stored). */
export function hashToken(token: string, salt: string): Promise<string> {
  return sha256hex(`${salt}:${token}`);
}

export async function createSession(
  db: StoreDb,
  input: { publisherId: string; token: string; salt: string; now: Date },
): Promise<void> {
  const id = await hashToken(input.token, input.salt);
  await db.insert(sessions).values({
    id,
    publisherId: input.publisherId,
    expiresAt: new Date(
      input.now.getTime() + SESSION_IDLE_TTL_MS,
    ).toISOString(),
    createdAt: input.now.toISOString(),
  });
}

/**
 * A session ends seven days after the sign-in service last confirmed it, and
 * thirty days after it began. So `expires_at` also says when that confirmation
 * was. Only `createSession` and `confirmSession` may set it.
 */
export async function lookupSession(
  db: StoreDb,
  input: { token: string; salt: string; now: Date },
): Promise<{ publisherId: string; confirmedAt: number } | null> {
  const id = await hashToken(input.token, input.salt);
  const rows = (await db
    .select({
      publisherId: sessions.publisherId,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .where(and(eq(sessions.id, id), notEnded(input.now)))
    .limit(1)) as { publisherId: string; expiresAt: string }[];
  const confirmedAt =
    Date.parse(rows[0]?.expiresAt ?? "") - SESSION_IDLE_TTL_MS;
  return rows[0] && Number.isFinite(confirmedAt)
    ? { publisherId: rows[0].publisherId, confirmedAt }
    : null;
}

/**
 * The same person signed in again in this browser. The session goes on with its
 * token, and its last day does not move. Returns false when the session is
 * another person's or has ended.
 */
export async function confirmSession(
  db: StoreDb,
  input: { publisherId: string; token: string; salt: string; now: Date },
): Promise<boolean> {
  const confirmed = await db
    .update(sessions)
    .set({
      expiresAt: new Date(
        input.now.getTime() + SESSION_IDLE_TTL_MS,
      ).toISOString(),
    })
    .where(
      and(
        eq(sessions.id, await hashToken(input.token, input.salt)),
        eq(sessions.publisherId, input.publisherId),
        notEnded(input.now),
      ),
    )
    .returning({ id: sessions.id });
  return confirmed.length === 1;
}

function notEnded(now: Date) {
  return and(
    gt(sessions.expiresAt, now.toISOString()),
    gt(
      sessions.createdAt,
      new Date(now.getTime() - SESSION_TTL_MS).toISOString(),
    ),
  );
}

export async function deleteSession(
  db: StoreDb,
  input: { token: string; salt: string },
): Promise<void> {
  const id = await hashToken(input.token, input.salt);
  await db.delete(sessions).where(eq(sessions.id, id));
}

/** Prune idle-expired and max-TTL-expired sessions in bounded D1-safe batches. */
export async function pruneExpiredSessions(
  db: StoreDb,
  now: Date,
  limit = 500,
): Promise<number> {
  const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const nowIso = now.toISOString();
  const maxCreatedCutoff = new Date(
    now.getTime() - SESSION_TTL_MS,
  ).toISOString();
  const deleted = await db.all<{ id: string }>(sql`
    DELETE FROM sessions
    WHERE id IN (
      SELECT id FROM sessions
      WHERE expires_at <= ${nowIso} OR created_at <= ${maxCreatedCutoff}
      LIMIT ${boundedLimit}
    )
    RETURNING id
  `);
  return deleted.length;
}

export function parseSessionCookie(
  cookieHeader: string | null,
  opts: { secure?: boolean } = {},
): string | null {
  if (!cookieHeader) return null;
  const expectedName = sessionCookieName(opts.secure ?? false);
  let found: string | null = null;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    if (name !== expectedName) continue;
    if (found !== null) return null;
    const rawValue = part.slice(separator + 1).trim();
    if (!rawValue) return null;
    try {
      found = decodeURIComponent(rawValue);
    } catch {
      return null;
    }
  }
  return found;
}

export function buildSessionCookie(
  token: string,
  opts: { secure: boolean; maxAgeSec?: number },
): string {
  const attrs = [
    `${sessionCookieName(opts.secure)}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${opts.maxAgeSec ?? Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (opts.secure) attrs.push("Secure");
  return attrs.join("; ");
}

export function clearSessionCookie(opts: { secure: boolean }): string {
  const attrs = [
    `${sessionCookieName(opts.secure)}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (opts.secure) attrs.push("Secure");
  return attrs.join("; ");
}

/** Clear the active session cookie and, on HTTPS, any legacy unprefixed cookie. */
export function clearSessionCookies(opts: { secure: boolean }): string[] {
  const cookies = [clearSessionCookie(opts)];
  if (opts.secure) {
    cookies.push(
      `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`,
    );
  }
  return cookies;
}
