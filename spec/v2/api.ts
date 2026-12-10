/** TCS 2.0 read API request and response types. */

import type { Page } from "../pagination.ts";
import type { ListingV2 } from "./listing.ts";
import { TCS_V2_API_PREFIX } from "./version.ts";

export { TCS_V2_API_PREFIX } from "./version.ts";

export type ListListingsV2Sort = "updated" | "created" | "recommended";

export type ListListingsV2Query = {
  readonly limit?: number;
  readonly cursor?: string;
  readonly category?: string;
  readonly scope?: string;
  readonly sort?: ListListingsV2Sort;
  readonly locale?: "ja" | "en";
  readonly include?: "in_development";
};
export type ListingsPageV2 = Page<ListingV2>;

export type ListingSignalEventV2 = "view" | "install_start";

export interface ListingSignalEventRequestV2 {
  readonly event: ListingSignalEventV2;
}

export interface ListingSignalEventResponseV2 {
  readonly ok: true;
  readonly recorded: boolean;
}

/** Canonical v2 paths. IDs may also be addressed as `scope/slug`. */
export const TCS_V2_LISTINGS_PATH = `${TCS_V2_API_PREFIX}/listings` as const;
export const TCS_V2_SEARCH_PATH = `${TCS_V2_LISTINGS_PATH}/search` as const;
