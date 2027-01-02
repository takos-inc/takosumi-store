/**
 * Small shared app state for the store SPA: the visitor locale, the aggregated
 * listing feed (fetched once, reused across routes), and the publisher account.
 * Pages read these signals and call the actions; nothing here renders.
 */
import { batch, createSignal } from "solid-js";
import type { Locale } from "../../spec/api.ts";
import type { ListingV2 } from "../../spec/v2/listing.ts";
import {
  type AggregateState,
  initState,
  loadMore as aggLoadMore,
  sortItems,
} from "./lib/aggregate.ts";
import { reconcileCatalogItems } from "./lib/detail-freshness.ts";
import { getServers } from "./lib/servers.ts";
import {
  type Account,
  fetchAccount,
  fetchAccountConfig,
  loginUrl,
  type Me,
} from "./lib/account-client.ts";
import {
  accountStep,
  claimAutomaticSignIn,
  tabStorage,
} from "./lib/account-session.ts";
import { dropPublishDraft } from "./lib/publish-draft.ts";
import {
  clearSavedTheme,
  readSavedTheme,
  resolveTheme,
  saveTheme,
  systemPrefersLight,
  themePreferenceFromOverride,
  type ThemeMode,
  type ThemePreference,
} from "./lib/theme.ts";

function initialLocale(): Locale {
  try {
    const saved = localStorage.getItem("tcs.locale");
    if (saved === "ja" || saved === "en") return saved;
  } catch {
    /* ignore */
  }
  if (typeof navigator !== "undefined" && navigator.language) {
    return navigator.language.toLowerCase().startsWith("ja") ? "ja" : "en";
  }
  return "ja";
}

const [localeSig, setLocaleSig] = createSignal<Locale>(initialLocale());
export const locale = localeSig;

const [themeOverrideSig, setThemeOverrideSig] = createSignal<ThemeMode | null>(
  readSavedTheme(),
);
const [prefersLightSig, setPrefersLightSig] =
  createSignal<boolean>(systemPrefersLight());
export const themeOverride = themeOverrideSig;
export const themePreference = (): ThemePreference =>
  themePreferenceFromOverride(themeOverrideSig());
export const theme = (): ThemeMode =>
  resolveTheme(themeOverrideSig(), prefersLightSig());

export function setTheme(mode: ThemeMode): void {
  setThemeOverrideSig(mode);
  saveTheme(mode);
}

export function setThemePreference(pref: ThemePreference): void {
  if (pref === "system") {
    setThemeOverrideSig(null);
    clearSavedTheme();
    return;
  }
  setTheme(pref);
}

export function toggleTheme(): void {
  setTheme(theme() === "dark" ? "light" : "dark");
}

export function syncSystemTheme(prefersLight: boolean): void {
  setPrefersLightSig(prefersLight);
}

const freshCatalog = () =>
  initState(getServers(), { sort: "updated", locale: localeSig() });
const [agg, setAgg] = createSignal<AggregateState>(freshCatalog());
export { agg };

const [me, setMe] = createSignal<Me | null>(null, {
  // Asking again must not reload the lists and forms of the same person.
  equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
});
const [oidcEnabled, setOidcEnabled] = createSignal(false);
const [accountLoaded, setAccountLoaded] = createSignal(false);
/** This tab showed a person who now has to sign in again. */
const [signInEnded, setSignInEnded] = createSignal(false);
export { me, oidcEnabled, setMe, signInEnded };
/** The person whose account pages may open. Undefined until that is known. */
export const account = (): Me | null | undefined =>
  accountLoaded() ? me() : undefined;

export function setLocale(value: Locale): void {
  setLocaleSig(value);
  try {
    localStorage.setItem("tcs.locale", value);
  } catch {
    /* ignore */
  }
  setAgg((p) => ({
    ...p,
    locale: value,
    items: sortItems(p.items, p.sort, value),
  }));
}

const CATALOG_MAX_AGE_MS = 60_000;
let loadedAt: number | undefined;
let reqToken = 0;

export function ensureListings(): void {
  if (loadedAt === undefined || Date.now() - loadedAt >= CATALOG_MAX_AGE_MS) {
    void rebuild();
  }
}

export function invalidateListings(): void {
  reqToken += 1;
  loadedAt = undefined;
  setAgg(freshCatalog());
}

/** Reconcile a live detail check back into the in-memory catalog list. */
export function syncListingDetailInCatalog(
  id: string,
  liveListing: ListingV2 | null,
): void {
  setAgg((p) => {
    const nextItems = reconcileCatalogItems(p.items, id, liveListing);
    if (nextItems === p.items) return p;
    return { ...p, items: nextItems };
  });
}

export async function rebuild(): Promise<void> {
  if (agg().loading) return;
  const token = ++reqToken;
  setAgg((p) => ({ ...p, loading: true }));
  const next = await aggLoadMore(freshCatalog());
  if (token !== reqToken) return;
  loadedAt = next.status.every((s) => s.ok) ? Date.now() : undefined;
  setAgg({ ...next, locale: localeSig() });
}

export async function loadMoreItems(): Promise<void> {
  const current = agg();
  if (current.loading || current.done) return;
  const token = ++reqToken;
  setAgg({ ...current, loading: true });
  const next = await aggLoadMore(current);
  if (token === reqToken) setAgg({ ...next, locale: localeSig() });
}

/** The last person that this tab showed. */
let person = "";
/** The account page that waits for the answer. */
let openingPage: string | null = null;
let accountToken = 0;

async function askAccount(): Promise<void> {
  const token = ++accountToken;
  if (!oidcEnabled()) setOidcEnabled((await fetchAccountConfig()).oidc);
  const found: Account = oidcEnabled()
    ? await fetchAccount()
    : { state: "out", confirm: false };
  if (token !== accountToken) return;
  const storage = tabStorage();
  const step = accountStep(found, {
    opening: openingPage !== null,
    person,
    mayLeave: () => claimAutomaticSignIn(storage, Date.now()),
  });
  if (step.do === "keep") return;
  if (step.do === "restart") {
    const here = location.pathname + location.search + location.hash;
    return openingPage === null || openingPage === here
      ? location.reload()
      : location.replace(openingPage);
  }
  if (step.do === "confirm") return location.replace(loginUrl(openingPage!));
  openingPage = null;
  if (step.me) {
    person = step.me.id;
    dropPublishDraft(storage, person);
  }
  batch(() => {
    setMe(step.me);
    setSignInEnded(step.ended);
    setAccountLoaded(true);
  });
}

/** The first page asks once who is signed in. An account page already did. */
export function loadAccount(): void {
  if (accountToken === 0) void askAccount();
}

/** Ask again. The session may have ended elsewhere, or with time. */
export async function refreshAccount(): Promise<void> {
  if (person && openingPage === null) await askAccount();
}

/** The browser shows a page again that it had left, as it was. */
export function restoreAccount(): void {
  if (person || openingPage !== null) void askAccount();
}

/**
 * A page of the account opens. It shows nothing before the session is known to
 * be confirmed, and may go through the sign-in service for that. Returns what
 * to call when the visitor leaves the page.
 */
export function openAccountPage(page: string): () => void {
  openingPage = page;
  setAccountLoaded(false);
  void askAccount();
  return () => {
    if (openingPage === page) openingPage = null;
  };
}

/** The person signed out here. */
export function forgetAccount(): void {
  accountToken += 1;
  person = "";
  dropPublishDraft(tabStorage());
  batch(() => {
    setMe(null);
    setSignInEnded(false);
  });
}

/** First server that failed with a real (non-capability) error. */
export function loadError(): string | null {
  const bad = agg().status.find((s) => !s.ok && s.error);
  return bad?.error ?? null;
}
