import { and, eq, gt, sql } from "drizzle-orm";
import type { StoreDb } from "../db/client.ts";
import { sessions } from "../db/schema.ts";

export const SESSION_COOKIE = "tcs_session";
export const HOST_SESSION_COOKIE = "__Host-tcs_session";
export const SESSION_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_REFRESH_THRESHOLD_MS = 60 * 60 * 1000;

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

export async function lookupSessionPublisherId(
  db: StoreDb,
  input: { token: string; salt: string; now: Date },
): Promise<string | null> {
  const id = await hashToken(input.token, input.salt);
  const nowMs = input.now.getTime();
  const nowIso = input.now.toISOString();
  const rows = (await db
    .select({
      publisherId: sessions.publisherId,
      createdAt: sessions.createdAt,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .where(and(eq(sessions.id, id), gt(sessions.expiresAt, nowIso)))
    .limit(1)) as {
    publisherId: string;
    createdAt: string;
    expiresAt: string;
  }[];
  const row = rows[0];
  if (!row) return null;

  const createdAtMs = Date.parse(row.createdAt);
  const expiresAtMs = Date.parse(row.expiresAt);
  if (!Number.isFinite(createdAtMs) || !Number.isFinite(expiresAtMs)) {
    return null;
  }
  const maxExpiresMs = createdAtMs + SESSION_TTL_MS;
  if (nowMs >= expiresAtMs || nowMs >= maxExpiresMs) {
    return null;
  }

  // Slide the 7-day idle window forward while respecting the 30-day absolute cap.
  const targetExpiresMs = Math.min(nowMs + SESSION_IDLE_TTL_MS, maxExpiresMs);
  if (targetExpiresMs - expiresAtMs >= SESSION_REFRESH_THRESHOLD_MS) {
    await db
      .update(sessions)
      .set({ expiresAt: new Date(targetExpiresMs).toISOString() })
      .where(and(eq(sessions.id, id), eq(sessions.expiresAt, row.expiresAt)));
  }

  return row.publisherId;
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
