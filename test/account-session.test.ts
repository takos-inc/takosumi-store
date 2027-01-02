import { describe, expect, test } from "bun:test";
import type { Account, Me } from "../web/src/lib/account-client.ts";
import {
  accountStep,
  claimAutomaticSignIn,
  type SessionStore,
} from "../web/src/lib/account-session.ts";
import {
  dropPublishDraft,
  keepPublishDraft,
  takePublishDraft,
  type PublishDraft,
} from "../web/src/lib/publish-draft.ts";

const person = (id: string): Me => ({
  id,
  handle: id,
  displayName: null,
  email: null,
  role: "publisher",
});
const anna = person("anna");
const signedIn = (confirm: boolean): Account => ({
  state: "in",
  me: anna,
  confirm,
});
const signedOut = (confirm: boolean): Account => ({ state: "out", confirm });
const unknown: Account = { state: "unknown" };

function memory(): SessionStore {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}
const denied: SessionStore = {
  getItem: () => {
    throw new Error("denied");
  },
  setItem: () => {
    throw new Error("denied");
  },
  removeItem: () => {
    throw new Error("denied");
  },
};

describe("what the Store shows after it asked who is signed in", () => {
  const step = (
    found: Account,
    opening: boolean,
    known = "",
    mayLeave = true,
  ) => accountStep(found, { opening, person: known, mayLeave: () => mayLeave });
  const show = (me: Me | null, ended: boolean) =>
    ({ do: "show", me, ended }) as const;

  test("only an account page goes through the sign-in service", () => {
    for (const found of [signedIn(true), signedOut(true)]) {
      expect(step(found, true)).toEqual({ do: "confirm" });
      expect(step(found, true, "anna")).toEqual({ do: "confirm" });
      expect(step(found, false).do).toBe("show");
    }
    expect(step(signedIn(true), false)).toEqual(show(anna, false));
    // Nobody signed in here, so the page offers it and goes nowhere.
    expect(step(signedOut(false), true)).toEqual(show(null, false));
    expect(step(signedIn(false), true)).toEqual(show(anna, false));
  });

  test("an account page that could not be confirmed shows nothing of the person", () => {
    expect(step(signedIn(true), true, "", false)).toEqual(show(null, false));
    expect(step(signedOut(true), true, "", false)).toEqual(show(null, false));
    expect(step(unknown, true, "anna")).toEqual(show(null, true));
  });

  test("a page that stays open follows the session", () => {
    expect(step(signedOut(true), false, "anna")).toEqual(show(null, true));
    expect(step(signedOut(false), false, "anna")).toEqual(show(null, true));
    expect(step(unknown, false, "anna")).toEqual({ do: "keep" });
    for (const opening of [true, false])
      expect(step(signedIn(true), opening, "ben")).toEqual({ do: "restart" });
  });

  test("a page leaves on its own once a minute, and never without a memory", () => {
    const storage = memory();
    const at = Date.now();
    expect(claimAutomaticSignIn(storage, at)).toBe(true);
    expect(claimAutomaticSignIn(storage, at + 59_999)).toBe(false);
    expect(claimAutomaticSignIn(storage, at - 59_999)).toBe(false);
    expect(claimAutomaticSignIn(storage, at + 60_000)).toBe(true);
    expect(claimAutomaticSignIn(denied, at)).toBe(false);
    expect(claimAutomaticSignIn(null, at)).toBe(false);
  });
});

describe("a publish form during a new sign-in", () => {
  const draft: PublishDraft = {
    handle: "",
    git: "https://github.com/anna/app.git",
    iconUrl: "https://example.test/icon.png",
    slug: "app",
    tags: ["tools"],
    tagDraft: "ga",
    name: { ja: "アプリ", en: "App", split: true },
    description: { ja: "説明", en: "Text", split: true },
  };

  test("comes back once, to the same person on the same form", () => {
    const storage = memory();
    keepPublishDraft(storage, { person: "anna", edit: "", draft });
    expect(takePublishDraft(storage, "anna", "")).toEqual(draft);
    expect(takePublishDraft(storage, "anna", "")).toBeNull();
    for (const [who, edit] of [
      ["ben", "anna/app"],
      ["anna", ""],
      ["anna", "anna/other"],
    ] as const) {
      keepPublishDraft(storage, { person: "anna", edit: "anna/app", draft });
      expect(takePublishDraft(storage, who, edit)).toBeNull();
      expect(takePublishDraft(storage, "anna", "anna/app")).toBeNull();
    }
  });

  test("is dropped when another person is signed in, or at a sign-out", () => {
    const storage = memory();
    keepPublishDraft(storage, { person: "anna", edit: "", draft });
    dropPublishDraft(storage, "anna");
    expect(takePublishDraft(storage, "anna", "")).toEqual(draft);
    for (const except of ["ben", undefined]) {
      keepPublishDraft(storage, { person: "anna", edit: "", draft });
      dropPublishDraft(storage, except);
      expect(takePublishDraft(storage, "anna", "")).toBeNull();
    }
  });

  test("a browser that denies storage only loses the draft", () => {
    for (const storage of [denied, null]) {
      keepPublishDraft(storage, { person: "anna", edit: "", draft });
      expect(takePublishDraft(storage, "anna", "")).toBeNull();
      dropPublishDraft(storage);
    }
  });
});
