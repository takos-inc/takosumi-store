export const MAX_REPORT_REASON_CHARS = 1000;

export type ReportListingResult =
  | { readonly ok: true; readonly deduplicated: boolean }
  | {
      readonly ok: false;
      readonly reason:
        "invalid" | "not_found" | "rate_limited" | "unavailable" | "error";
    };

/**
 * Submit an abuse / quality report for a listing to `POST /moderation/reports`.
 * Never throws on network or HTTP failures so the UI can show clear feedback.
 */
export async function submitListingReport(
  listingId: string,
  reason: string,
): Promise<ReportListingResult> {
  const normalizedReason = reason.trim().replace(/\s+/gu, " ");
  if (
    !listingId.trim() ||
    !normalizedReason ||
    normalizedReason.length > MAX_REPORT_REASON_CHARS
  ) {
    return { ok: false, reason: "invalid" };
  }
  let res: Response;
  try {
    res = await fetch("/moderation/reports", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ listingId, reason: normalizedReason }),
    });
  } catch {
    return { ok: false, reason: "error" };
  }
  if (res.ok) {
    const body = (await res.json().catch(() => null)) as {
      deduplicated?: unknown;
    } | null;
    return { ok: true, deduplicated: body?.deduplicated === true };
  }
  if (res.status === 400 || res.status === 413) {
    return { ok: false, reason: "invalid" };
  }
  if (res.status === 404) {
    return { ok: false, reason: "not_found" };
  }
  if (res.status === 429) {
    return { ok: false, reason: "rate_limited" };
  }
  if (res.status === 503) {
    return { ok: false, reason: "unavailable" };
  }
  return { ok: false, reason: "error" };
}
