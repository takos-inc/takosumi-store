/**
 * What a publisher typed, kept in this tab while they sign in again. Only the
 * person who typed it gets it back, on the same form.
 */
import type { SessionStore } from "./account-session.ts";
import type { LocalizedDraft } from "./publish-localized.ts";

export interface PublishDraft {
  readonly handle: string;
  readonly git: string;
  readonly iconUrl: string;
  readonly slug: string;
  readonly tags: readonly string[];
  readonly tagDraft: string;
  readonly name: LocalizedDraft;
  readonly description: LocalizedDraft;
}

const KEY = "tcs.publish-draft.v1";

interface Kept {
  readonly person: string;
  /** The listing that the form edits, or "" for a new one. */
  readonly edit: string;
  readonly draft: PublishDraft;
}

export function keepPublishDraft(
  storage: SessionStore | null,
  kept: Kept,
): void {
  try {
    storage?.setItem(KEY, JSON.stringify(kept));
  } catch {
    /* ignore */
  }
}

/** Take the draft out. One that belongs to another person or form is dropped. */
export function takePublishDraft(
  storage: SessionStore | null,
  person: string,
  edit: string,
): PublishDraft | null {
  try {
    const kept = JSON.parse(storage?.getItem(KEY) ?? "null") as Kept | null;
    storage?.removeItem(KEY);
    return kept?.person === person && kept.edit === edit ? kept.draft : null;
  } catch {
    return null;
  }
}

/** Drop what another person, or anyone if no person is named, left here. */
export function dropPublishDraft(
  storage: SessionStore | null,
  except?: string,
): void {
  try {
    const kept = JSON.parse(storage?.getItem(KEY) ?? "null") as Kept | null;
    if (kept && kept.person !== except) storage?.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
