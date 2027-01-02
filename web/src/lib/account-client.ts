export interface Me {
  readonly id: string;
  readonly handle: string | null;
  readonly displayName: string | null;
  readonly email: string | null;
  readonly role: "publisher" | "moderator";
}

export async function fetchAccountConfig(): Promise<{
  oidc: boolean;
  providerName: string;
}> {
  try {
    const res = await fetch("/account/config", { credentials: "same-origin" });
    if (!res.ok) return { oidc: false, providerName: "Takosumi Accounts" };
    return (await res.json()) as { oidc: boolean; providerName: string };
  } catch {
    return { oidc: false, providerName: "Takosumi Accounts" };
  }
}

/** `confirm`: a page of the account goes through the sign-in service first. */
export type Account =
  | { readonly state: "in"; readonly me: Me; readonly confirm: boolean }
  | { readonly state: "out"; readonly confirm: boolean }
  | { readonly state: "unknown" };

export async function fetchAccount(): Promise<Account> {
  try {
    const res = await fetch("/account/me", { credentials: "same-origin" });
    const body = (await res.json()) as {
      publisher?: Me;
      confirm?: boolean;
      error?: { details?: { confirm?: boolean } };
    };
    if (res.status === 401)
      return { state: "out", confirm: body.error?.details?.confirm === true };
    if (!res.ok || !body.publisher) return { state: "unknown" };
    return {
      state: "in",
      me: body.publisher,
      confirm: body.confirm === true,
    };
  } catch {
    return { state: "unknown" };
  }
}

export async function setHandle(
  handle: string,
): Promise<{ ok: true; me: Me } | { ok: false; message: string }> {
  let res: Response;
  try {
    res = await fetch("/account/handle", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ handle }),
    });
  } catch {
    return { ok: false, message: "Network error" };
  }
  if (res.ok) {
    return {
      ok: true,
      me: ((await res.json()) as { publisher: Me }).publisher,
    };
  }
  const body = (await res.json().catch(() => null)) as {
    error?: { message?: string };
  } | null;
  return { ok: false, message: body?.error?.message ?? `error ${res.status}` };
}

/**
 * End the session of this Store. Null when that failed. `signOutUrl` is the page
 * that ends the sign-in itself, or null when the sign-in service offers none.
 */
export async function logout(): Promise<{
  readonly signOutUrl: string | null;
} | null> {
  try {
    const res = await fetch("/account/logout", {
      method: "POST",
      credentials: "same-origin",
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { signOutUrl?: string | null };
    return { signOutUrl: body.signOutUrl ?? null };
  } catch {
    return null;
  }
}

export function loginUrl(returnTo: string): string {
  return `/account/login?return=${encodeURIComponent(returnTo)}`;
}
