import { describe, expect, test } from "bun:test";
import {
  assertSelfHostTarget,
  selfHostDeployFailure,
} from "../scripts/self-host-deploy";

describe("self-host deploy target guard", () => {
  test.each([
    "https://STORE.TAKOSUMI.COM",
    "https://store.takosumi.com.:443/anything?from=setup",
    "https://console.store.takosumi.com/path",
  ])("rejects official APP_URL variants: %s", (appUrl) => {
    expect(() =>
      assertSelfHostTarget({ vars: { APP_URL: appUrl }, name: "my-store" }),
    ).toThrow("Official Store targets are forbidden in self-host deployments.");
  });

  test.each([
    "*.STORE.TAKOSUMI.COM.:443/*",
    { pattern: "https://console.store.takosumi.com/path" },
  ])("rejects official route variants", (route) => {
    expect(() =>
      assertSelfHostTarget({
        route,
        name: "my-store",
        vars: { APP_URL: "https://my-store.example" },
      }),
    ).toThrow("Official Store targets are forbidden in self-host deployments.");
  });

  test.each([
    "*.takosumi.com/*",
    "*store.takosumi.com/*",
    "https://*.takosumi.com.:443/content/*",
    "https://*takosumi.com/*",
    "https://api.*.store.takosumi.com/*",
  ])("rejects wildcard routes that include the official Store: %s", (route) => {
    expect(() =>
      assertSelfHostTarget({
        route,
        name: "my-store",
        vars: { APP_URL: "https://my-store.example" },
      }),
    ).toThrow("Official Store targets are forbidden in self-host deployments.");
  });

  test.each([
    "*.example.com/*",
    "https://takosumi.com/store/*",
    "store.takosumi.com.example.org/*",
    "*.evil.takosumi.com/*",
  ])("allows unrelated routes: %s", (route) => {
    expect(() =>
      assertSelfHostTarget({
        route,
        name: "my-store",
        vars: { APP_URL: "https://my-store.example" },
      }),
    ).not.toThrow();
  });

  test("allows unrelated hosts, including lookalike suffixes", () => {
    expect(() =>
      assertSelfHostTarget({
        route: "*.apps.store.takosumi.com.evil.example/*",
        name: "independent-store",
        vars: { APP_URL: "https://takosumi.com.evil.example/store" },
      }),
    ).not.toThrow();
  });
});

describe("self-host deploy failure classification", () => {
  test("treats a Wrangler launch error as not started", () => {
    expect(
      selfHostDeployFailure({
        error: new Error("spawn failed"),
        status: null,
        signal: null,
      }),
    ).toBe("Wrangler could not start. No deployment was sent.");
  });

  test("keeps an error from an identified process indeterminate", () => {
    expect(
      selfHostDeployFailure({
        error: new Error("process error"),
        pid: 123,
        status: null,
        signal: null,
      }),
    ).toBe(
      "Deployment result is indeterminate. Wrangler may have uploaded to Cloudflare. Check the target and deployed Worker Version before retrying.",
    );
  });

  test("does not accept a zero status when process error information is present", () => {
    expect(
      selfHostDeployFailure({
        error: new Error("process error"),
        pid: 123,
        status: 0,
        signal: null,
      }),
    ).toBe(
      "Deployment result is indeterminate. Wrangler may have uploaded to Cloudflare. Check the target and deployed Worker Version before retrying.",
    );
  });

  test("keeps a zero status without process identity indeterminate when an error exists", () => {
    expect(
      selfHostDeployFailure({
        error: new Error("process error"),
        status: 0,
        signal: null,
      }),
    ).toBe(
      "Deployment result is indeterminate. Wrangler may have uploaded to Cloudflare. Check the target and deployed Worker Version before retrying.",
    );
  });

  test.each([
    { status: 1, signal: null },
    { status: null, signal: "SIGTERM" as const },
    { status: null, signal: null },
  ])("marks an unsuccessful started deployment indeterminate: %o", (result) => {
    expect(selfHostDeployFailure(result)).toBe(
      "Deployment result is indeterminate. Wrangler may have uploaded to Cloudflare. Check the target and deployed Worker Version before retrying.",
    );
  });

  test("accepts a successful Wrangler exit", () => {
    expect(selfHostDeployFailure({ status: 0, signal: null })).toBeNull();
  });
});
