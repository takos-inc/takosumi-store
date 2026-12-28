import { and, eq, isNull, sql } from "drizzle-orm";
import type { StoreDb } from "./client.ts";
import { publishers, type PublisherRow } from "./schema.ts";

export interface Publisher {
  readonly id: string;
  readonly oidcSub: string;
  readonly handle: string | null;
  readonly displayName: string | null;
  readonly email: string | null;
  readonly role: "publisher" | "moderator";
  readonly followedServers: readonly string[];
}

export function rowToPublisher(row: PublisherRow): Publisher {
  let followed: string[] = [];
  try {
    const parsed = JSON.parse(row.followedServers) as unknown;
    if (Array.isArray(parsed))
      followed = parsed.filter((s) => typeof s === "string");
  } catch {
    /* ignore */
  }
  return {
    id: row.id,
    oidcSub: row.oidcSub,
    handle: row.handle,
    displayName: row.displayName,
    email: row.email,
    role: row.role === "moderator" ? "moderator" : "publisher",
    followedServers: followed,
  };
}

export async function getPublisherById(
  db: StoreDb,
  id: string,
): Promise<Publisher | null> {
  const rows = (await db
    .select()
    .from(publishers)
    .where(eq(publishers.id, id))
    .limit(1)) as PublisherRow[];
  return rows[0] ? rowToPublisher(rows[0]) : null;
}

export async function getPublisherBySub(
  db: StoreDb,
  sub: string,
): Promise<Publisher | null> {
  const rows = (await db
    .select()
    .from(publishers)
    .where(eq(publishers.oidcSub, sub))
    .limit(1)) as PublisherRow[];
  return rows[0] ? rowToPublisher(rows[0]) : null;
}

export async function getPublisherByHandle(
  db: StoreDb,
  handle: string,
): Promise<Publisher | null> {
  const rows = (await db
    .select()
    .from(publishers)
    .where(eq(publishers.handle, handle))
    .limit(1)) as PublisherRow[];
  return rows[0] ? rowToPublisher(rows[0]) : null;
}

/** Get-or-create a publisher row for an OIDC subject and sync moderator role. */
export async function upsertPublisherBySub(
  db: StoreDb,
  input: {
    id: string;
    sub: string;
    name?: string;
    email?: string;
    now: Date;
    isModerator?: boolean;
    firstIsModerator?: boolean;
  },
): Promise<Publisher> {
  const hasRoleSync =
    input.isModerator !== undefined || input.firstIsModerator !== undefined;
  const desiredRole: "moderator" | "publisher" =
    (input.isModerator ?? input.firstIsModerator) ? "moderator" : "publisher";
  const iso = input.now.toISOString();
  const existing = await getPublisherBySub(db, input.sub);
  if (existing) {
    if (hasRoleSync && existing.role !== desiredRole) {
      await db
        .update(publishers)
        .set({ role: desiredRole, updatedAt: iso })
        .where(eq(publishers.id, existing.id));
      return { ...existing, role: desiredRole };
    }
    return existing;
  }
  await db.insert(publishers).values({
    id: input.id,
    oidcSub: input.sub,
    handle: null,
    displayName: input.name ?? null,
    email: input.email ?? null,
    role: desiredRole,
    followedServers: "[]",
    createdAt: iso,
    updatedAt: iso,
  });
  const created = await getPublisherBySub(db, input.sub);
  if (!created) throw new Error("failed to create publisher");
  return created;
}

const HANDLE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

/**
 * Official and route/asset-prefix handles that third-party publishers must
 * never claim via `/account/handle` or publish into. Mirrored in
 * `web/src/lib/publish-validation.ts`.
 */
export const RESERVED_PUBLISHER_HANDLES: ReadonlySet<string> = new Set([
  "tako",
  "publish",
  "manage",
  "account",
  "moderation",
  "tcs",
  "icons",
  "healthz",
  "readyz",
  "assets",
  "brand",
  "artifacts",
]);

export function isReservedPublisherHandle(handle: string): boolean {
  return RESERVED_PUBLISHER_HANDLES.has(handle.trim().toLowerCase());
}

export type SetPublisherHandleResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "invalid" | "reserved" | "already_set" | "taken";
    };

function isUniqueConstraintError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current instanceof Error) {
      const code =
        (current as { code?: unknown; extendedCode?: unknown }).extendedCode ??
        (current as { code?: unknown }).code;
      if (typeof code === "string" && /sqlite_constraint|unique/iu.test(code)) {
        return true;
      }
      if (/unique constraint|sqlite_constraint/iu.test(current.message)) {
        return true;
      }
      current = (current as { cause?: unknown }).cause;
      continue;
    }
    if (typeof current === "string") {
      return /unique constraint|sqlite_constraint/iu.test(current);
    }
    break;
  }
  return false;
}

export async function setPublisherHandle(
  db: StoreDb,
  input: { id: string; handle: string; now: Date },
): Promise<SetPublisherHandleResult> {
  const handle = input.handle.trim().toLowerCase();
  if (!HANDLE.test(handle)) return { ok: false, reason: "invalid" };
  if (isReservedPublisherHandle(handle)) {
    return { ok: false, reason: "reserved" };
  }
  const existing = await getPublisherById(db, input.id);
  if (!existing) return { ok: false, reason: "invalid" };
  if (existing.handle !== null) {
    return { ok: false, reason: "already_set" };
  }
  try {
    const changed = await db
      .update(publishers)
      .set({ handle, updatedAt: input.now.toISOString() })
      .where(
        and(
          eq(publishers.id, input.id),
          isNull(publishers.handle),
          sql`NOT EXISTS (
            SELECT 1 FROM publishers taken
            WHERE taken.handle = ${handle}
          )`,
          sql`NOT EXISTS (
            SELECT 1 FROM listings
            WHERE scope = ${handle}
              AND (publisher_id IS NULL OR publisher_id != ${input.id})
          )`,
        ),
      )
      .returning({ id: publishers.id });
    if (changed.length === 1) return { ok: true };
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return { ok: false, reason: "taken" };
    }
    throw error;
  }
  const after = await getPublisherById(db, input.id);
  if (after && after.handle !== null) {
    return { ok: false, reason: "already_set" };
  }
  return { ok: false, reason: "taken" };
}
