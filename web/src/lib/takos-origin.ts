/**
 * Target Takosumi dashboard origin for `/install` handoff links.
 * Defaults to the official hosted Takosumi dashboard (`https://app.takosumi.com`)
 * so visitors can open the add flow in one click, while allowing self-hosted
 * operators to override it with their own origin in localStorage.
 */
const LS_KEY = "tcs.takosOrigin";

export const DEFAULT_TAKOSUMI_ORIGIN = "https://app.takosumi.com";

/** Validate and normalize an http(s) origin; returns null on invalid/non-http(s) input. */
export function normalizeTakosOrigin(raw: string): string | null {
  const value = raw.trim().replace(/\/+$/, "");
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.origin;
}

/** Validate an http(s) repository URL; returns null on unsafe schemes (e.g. javascript:/data:). */
export function safeRepoUrl(git: string): string | null {
  const value = git.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return value.replace(/\.git$/i, "");
}

export function getTakosOrigin(): string {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return "";
    return normalizeTakosOrigin(raw) ?? "";
  } catch {
    return "";
  }
}

export function effectiveTakosOrigin(savedOrigin = getTakosOrigin()): string {
  return normalizeTakosOrigin(savedOrigin) ?? DEFAULT_TAKOSUMI_ORIGIN;
}

/** Validate + persist a custom Takosumi origin; returns the normalized origin or null. */
export function setTakosOrigin(raw: string): string | null {
  const origin = normalizeTakosOrigin(raw);
  if (!origin) return null;
  try {
    if (origin === DEFAULT_TAKOSUMI_ORIGIN) {
      localStorage.removeItem(LS_KEY);
    } else {
      localStorage.setItem(LS_KEY, origin);
    }
  } catch {
    /* ignore */
  }
  return origin;
}

/** Reset back to the default hosted Takosumi origin. */
export function clearTakosOrigin(): void {
  try {
    localStorage.removeItem(LS_KEY);
  } catch {
    /* ignore */
  }
}
