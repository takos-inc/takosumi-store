/**
 * What the Store shows after it asked who is signed in.
 *
 * The sign-in service can sign this browser out without telling the Store. So a
 * page of the account goes through it when the last confirmation is more than
 * five minutes old. The server decides that (`confirm`). Public pages never do.
 */
import type { Account, Me } from "./account-client.ts";

/** What this tab knows before the answer arrives. */
export interface AccountContext {
  /** An account page is opening. Otherwise the answer only refreshes the page. */
  readonly opening: boolean;
  /** The last person that this tab showed, or "". */
  readonly person: string;
  /** Claims the one automatic visit to the sign-in service. */
  readonly mayLeave: () => boolean;
}

export type AccountStep =
  /** Go through the sign-in service before anything is shown. */
  | { readonly do: "confirm" }
  /** Another person uses this browser now. Start the page again for them. */
  | { readonly do: "restart" }
  /** Nothing new is known. Leave the page as it is. */
  | { readonly do: "keep" }
  /** `ended`: this tab showed a person who now has to sign in again. */
  | { readonly do: "show"; readonly me: Me | null; readonly ended: boolean };

export function accountStep(
  found: Account,
  context: AccountContext,
): AccountStep {
  const { opening, person } = context;
  if (found.state === "unknown" && !opening) return { do: "keep" };
  if (found.state === "in" && person && found.me.id !== person)
    return { do: "restart" };
  const confirm = opening && found.state !== "unknown" && found.confirm;
  if (confirm && context.mayLeave()) return { do: "confirm" };
  // An unconfirmed page offers the sign-in instead of showing what is theirs.
  const me = found.state === "in" && !confirm ? found.me : null;
  return { do: "show", me, ended: !me && person !== "" };
}

export interface SessionStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The storage of this tab. Null when the browser denies it. */
export function tabStorage(): SessionStore | null {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

const LEFT_KEY = "tcs.confirming";
const LEAVE_AGAIN_MS = 60_000;

/**
 * Whether a page may go to the sign-in service on its own. Not twice within a
 * minute, and not when that cannot be remembered: then it would never end.
 */
export function claimAutomaticSignIn(
  storage: SessionStore | null,
  now: number,
): boolean {
  try {
    const last = Number(storage!.getItem(LEFT_KEY) ?? 0);
    if (Math.abs(now - last) < LEAVE_AGAIN_MS) return false;
    storage!.setItem(LEFT_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}
