import type { ListingV2 } from "../../../spec/v2/listing.ts";

export interface PublishBody {
  source: { git: string; path?: string };
  /** Optional explicit slug; defaults to one derived from suggestedName. */
  slug?: string;
  /** Free-form browse tags; the server derives `category` from tags[0]. */
  tags?: string[];
  /** Legacy single facet; optional now that `tags` is the publisher taxonomy. */
  category?: string;
  suggestedName: string;
  name: { ja: string; en: string };
  description: { ja: string; en: string };
  badge: { ja: string; en: string };
  iconUrl?: string;
}

/** A publisher's own listing as returned by GET /publish/v2/listings. */
export type OwnedListing = ListingV2 & {
  status: "visible" | "in_development" | "hidden";
  moderated?: boolean;
};

/** Rebuild the publish body from a listing (for PATCH; setup lives in Git). */
export function bodyFromListing(l: ListingV2): PublishBody {
  return {
    source: {
      git: l.source.git,
      ...(l.source.path ? { path: l.source.path } : {}),
    },
    ...(l.tags ? { tags: [...l.tags] } : {}),
    ...(l.category ? { category: l.category } : {}),
    suggestedName: l.suggestedName,
    name: { ...l.name },
    description: { ...l.description },
    badge: { ...l.badge },
    ...(l.iconUrl ? { iconUrl: l.iconUrl } : {}),
  };
}

export type PublishResult =
  | { ok: true; listing: ListingV2; warnings: string[] }
  | { ok: false; status: number; message: string; errors?: string[] };

export async function createListing(body: PublishBody): Promise<PublishResult> {
  let res: Response;
  try {
    res = await fetch("/publish/v2/listings", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: 0, message: "Network error" };
  }
  if (res.status === 201) {
    const data = (await res.json()) as {
      listing: ListingV2;
      warnings?: string[];
    };
    return { ok: true, listing: data.listing, warnings: data.warnings ?? [] };
  }
  const data = (await res.json().catch(() => null)) as {
    error?: { message?: string; details?: unknown };
  } | null;
  const details = data?.error?.details;
  return {
    ok: false,
    status: res.status,
    message: data?.error?.message ?? `error ${res.status}`,
    ...(Array.isArray(details) ? { errors: details as string[] } : {}),
  };
}

/**
 * The signed-in publisher's own listings. A signed-out session (401) is an
 * empty list; any other failure throws so the dashboard shows a retryable
 * error instead of a misleading "you haven't shared anything yet".
 */
export async function listMine(): Promise<OwnedListing[]> {
  const res = await fetch("/publish/v2/listings", {
    credentials: "same-origin",
  });
  if (res.status === 401) return [];
  if (!res.ok) throw new Error(`publish listings ${res.status}`);
  return ((await res.json()) as { listings: OwnedListing[] }).listings;
}

/** Path form for the 2-segment owner routes (`/publish/listings/:scope/:slug`). */
function ownerPath(id: string): string {
  return id
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

/** Update (PATCH) an existing listing; setup and version selection stay in Git/Takosumi. */
export async function updateListing(
  id: string,
  body: PublishBody,
): Promise<PublishResult> {
  let res: Response;
  try {
    res = await fetch(`/publish/v2/listings/${ownerPath(id)}`, {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: 0, message: "Network error" };
  }
  if (res.ok) {
    const data = (await res.json()) as { listing: ListingV2 };
    return { ok: true, listing: data.listing, warnings: [] };
  }
  const data = (await res.json().catch(() => null)) as {
    error?: { message?: string; details?: unknown };
  } | null;
  const details = data?.error?.details;
  return {
    ok: false,
    status: res.status,
    message: data?.error?.message ?? `error ${res.status}`,
    ...(Array.isArray(details) ? { errors: details as string[] } : {}),
  };
}

/** Toggle a listing between public (visible) and unlisted (hidden). */
export async function setVisibility(
  id: string,
  status: "visible" | "hidden",
): Promise<boolean> {
  try {
    const res = await fetch(`/publish/v2/listings/${ownerPath(id)}/status`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Hard-delete a listing (`?hard=true`) or soft-hide it (default). */
export async function deleteListing(
  id: string,
  hard = false,
): Promise<boolean> {
  try {
    const res = await fetch(
      `/publish/v2/listings/${ownerPath(id)}${hard ? "?hard=true" : ""}`,
      { method: "DELETE", credentials: "same-origin" },
    );
    return res.ok;
  } catch {
    return false;
  }
}
