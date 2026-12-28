import type { StoreDb } from "../../src/backend/db/client.ts";
import {
  setPublisherHandle,
  upsertPublisherBySub,
} from "../../src/backend/db/publishers-store.ts";
import { createSession } from "../../src/backend/lib/session.ts";

export const TEST_SALT = "tcs-dev-salt";

/** Create a publisher (+ optional handle/role/sub) and a session; return its cookie. */
export async function login(
  db: StoreDb,
  opts: {
    handle?: string;
    role?: "publisher" | "moderator";
    sub?: string;
  } = {},
): Promise<{ publisherId: string; cookie: string; oidcSub: string }> {
  const now = new Date();
  const oidcSub = opts.sub ?? `sub-${crypto.randomUUID()}`;
  const publisher = await upsertPublisherBySub(db, {
    id: `pub-${crypto.randomUUID()}`,
    sub: oidcSub,
    now,
    isModerator: opts.role === "moderator",
  });
  if (opts.handle) {
    const result = await setPublisherHandle(db, {
      id: publisher.id,
      handle: opts.handle,
      now,
    });
    if (!result.ok) {
      throw new Error(
        `test login failed to set handle ${opts.handle}: ${result.reason}`,
      );
    }
  }
  const token = `tok-${crypto.randomUUID()}`;
  await createSession(db, {
    publisherId: publisher.id,
    token,
    salt: TEST_SALT,
    now,
  });
  return {
    publisherId: publisher.id,
    cookie: `__Host-tcs_session=${token}`,
    oidcSub,
  };
}
