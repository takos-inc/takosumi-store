import { describe, expect, test } from "bun:test";
import type { Env } from "../src/backend/types.ts";
import { isPublisherAllowedForOrigin } from "../src/backend/lib/staging-grant.ts";

const stagingOrigin = "https://store-staging.takosumi.com";

function envWithGrant(check?: (subject: string) => Promise<boolean>): Env {
  return {
    FEDERATED_GRANT_STATUS: check
      ? {
          isStagingAccountAllowed: ({ subject }: { subject: string }) =>
            check(subject),
        }
      : undefined,
  } as unknown as Env;
}

describe("shared staging publisher grant check", () => {
  test("sends only the subject to the grant status RPC", async () => {
    const calls: string[] = [];
    const allowed = await isPublisherAllowedForOrigin(
      envWithGrant(async (subject) => {
        calls.push(subject);
        return true;
      }),
      stagingOrigin,
      "fixture-subject",
    );
    expect(allowed).toBe(true);
    expect(calls).toEqual(["fixture-subject"]);
  });

  test("denies an invalid canonical origin before resolving grants", async () => {
    expect(
      await isPublisherAllowedForOrigin(
        envWithGrant(async () => true),
        "invalid origin",
        "fixture-subject",
      ),
    ).toBe(false);
  });

  test("denies missing, false, and failed staging grant checks", async () => {
    expect(
      await isPublisherAllowedForOrigin(
        envWithGrant(),
        stagingOrigin,
        "fixture-subject",
      ),
    ).toBe(false);
    expect(
      await isPublisherAllowedForOrigin(
        envWithGrant(async () => false),
        stagingOrigin,
        "fixture-subject",
      ),
    ).toBe(false);
    expect(
      await isPublisherAllowedForOrigin(
        envWithGrant(async () => {
          throw new Error("unavailable");
        }),
        stagingOrigin,
        "fixture-subject",
      ),
    ).toBe(false);
  });

  test("times out closed and skips the binding outside shared staging", async () => {
    expect(
      await isPublisherAllowedForOrigin(
        envWithGrant(() => new Promise<boolean>(() => {})),
        stagingOrigin,
        "fixture-subject",
        5,
      ),
    ).toBe(false);
    expect(
      await isPublisherAllowedForOrigin(
        envWithGrant(),
        "https://store.example.net",
        "fixture-subject",
      ),
    ).toBe(true);
  });
});
