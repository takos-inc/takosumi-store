/**
 * The Store asks the sign-in service again whether this browser is signed in.
 * A real issuer over HTTP, the whole Store app and one simulated browser.
 */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { StoreDb } from "../src/backend/db/client.ts";
import { sessions } from "../src/backend/db/schema.ts";
import { insertListingsIgnoreConflict } from "../src/backend/db/listings-store.ts";
import { buildApp } from "../src/backend/index.ts";
import type { Env } from "../src/backend/types.ts";
import { TEST_LISTINGS } from "./fixtures/listings.ts";
import { TEST_SALT } from "./helpers/login.ts";
import { createTestDb } from "./helpers/test-db.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const STORE = "https://store.test";
const START = Date.parse("2027-01-02T09:00:00.000Z");
const b64 = (value: Uint8Array | string) =>
  Buffer.from(value).toString("base64url");

let db: StoreDb;
let now: number;
let env: Env;
let app: ReturnType<typeof buildApp>;
let issuer: Awaited<ReturnType<typeof startIssuer>>;

/** The sign-in service. `person` is who is signed in to it in this browser. */
async function startIssuer() {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const codes = new Map<string, { nonce: string; person: string }>();
  const state = {
    person: "anna" as string | null,
    broken: null as null | "down" | "token" | "jwks" | "no-sign-out",
    requests: 0,
    origin: "",
    stop: () => server.stop(true),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      state.requests += 1;
      const url = new URL(request.url);
      const { broken, person } = state;
      if (broken === "down") return new Response(null, { status: 503 });
      if (url.pathname === "/.well-known/openid-configuration")
        return Response.json({ issuer: state.origin });
      if (url.pathname === "/sign-out")
        return new Response("signed out", {
          status: broken === "no-sign-out" ? 404 : 200,
        });
      if (url.pathname === "/oauth/authorize") {
        if (!person) return new Response("Issuer sign-in");
        const code = crypto.randomUUID();
        codes.set(code, { nonce: url.searchParams.get("nonce")!, person });
        const back = new URL(url.searchParams.get("redirect_uri")!);
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state")!);
        return Response.redirect(back.href, 302);
      }
      if (url.pathname === "/oauth/jwks")
        return broken === "jwks"
          ? new Response(null, { status: 502 })
          : Response.json({ keys: [{ ...jwk, kid: "k", use: "sig" }] });
      if (url.pathname !== "/oauth/token")
        return new Response(null, { status: 404 });
      if (broken === "token") return new Response(null, { status: 502 });
      const form = new URLSearchParams(await request.text());
      const code = codes.get(form.get("code") ?? "");
      if (!code) return Response.json({ error: "invalid" }, { status: 400 });
      const body = [
        { alg: "ES256", kid: "k", typ: "JWT" },
        {
          sub: code.person,
          iss: state.origin,
          aud: "store",
          exp: Math.floor(Date.now() / 1000) + 300,
          nonce: code.nonce,
          email: `${code.person}@example.test`,
        },
      ]
        .map((part) => b64(JSON.stringify(part)))
        .join(".");
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        new TextEncoder().encode(body),
      );
      return Response.json({
        id_token: `${body}.${b64(new Uint8Array(signature))}`,
      });
    },
  });
  state.origin = server.url.origin;
  return state;
}

class Browser {
  readonly jar = new Map<string, string>();
  constructor(
    readonly origin = STORE,
    readonly takesCookies = true,
  ) {}
  get cookie() {
    return [...this.jar].map((pair) => pair.join("=")).join("; ");
  }
  get session() {
    return this.jar.get("__Host-tcs_session");
  }
  async send(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookie) headers.set("cookie", this.cookie);
    if (init.method && init.method !== "GET")
      headers.set("origin", this.origin);
    const response = await app.fetch(
      new Request(new URL(path, this.origin), { ...init, headers }),
      env,
    );
    for (const cookie of this.takesCookies
      ? response.headers.getSetCookie()
      : []) {
      const [name, value] = cookie.split(";", 1)[0]!.split("=", 2);
      if (/Max-Age=0(?:;|$)/u.test(cookie)) this.jar.delete(name!);
      else this.jar.set(name!, value!);
    }
    return response;
  }
  /** A visit, through every redirect. Returns where it ended. */
  async visit(path: string): Promise<{ url: string; page: Response }> {
    let url = new URL(path, this.origin);
    for (let hop = 0; hop < 8; hop += 1) {
      const page =
        url.origin === this.origin
          ? await this.send(url.href, { headers: { accept: "text/html" } })
          : await fetch(url, { redirect: "manual" });
      const next = page.headers.get("location");
      if (!next) return { url: url.href, page };
      url = new URL(next, url);
    }
    throw new Error("redirect loop");
  }
  signIn(returnTo = "/manage") {
    return this.visit(`/account/login?return=${encodeURIComponent(returnTo)}`);
  }
  async me() {
    const response = await this.send("/account/me");
    return { status: response.status, body: await response.json() };
  }
  post(path: string, body: unknown = {}, method = "POST") {
    return this.send(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
}

const later = (ms: number) => {
  now += ms;
  setSystemTime(new Date(now));
};
const rows = async () => await db.select().from(sessions);

beforeEach(async () => {
  now = START;
  setSystemTime(new Date(now));
  db = await createTestDb();
  await insertListingsIgnoreConflict(db, TEST_LISTINGS);
  app = buildApp(() => db);
  issuer = await startIssuer();
  const kv = new Map<string, string>();
  env = {
    TAKOSUMI_ACCOUNTS_ISSUER_URL: issuer.origin,
    TAKOSUMI_ACCOUNTS_CLIENT_ID: "store",
    SESSION_HASH_SALT: TEST_SALT,
    TCS_MODERATOR_SUBS: "anna",
    KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
    },
    ASSETS: { fetch: async () => new Response("the Store page") },
  } as unknown as Env;
});
afterEach(() => {
  issuer.stop();
  setSystemTime();
});

test("an account page asks again after five minutes, and the same session goes on", async () => {
  const browser = new Browser();
  await browser.signIn();
  const token = browser.session!;
  later(5 * MINUTE - 1);
  expect((await browser.me()).body).toMatchObject({ confirm: false });
  later(1);
  expect(await browser.me()).toMatchObject({
    status: 200,
    body: { confirm: true },
  });
  const begun = (await rows())[0]!.createdAt;
  // Nobody is asked anything: the visit ends on the page that it came from.
  expect((await browser.signIn("/publish?edit=a%2Fb")).url).toBe(
    `${STORE}/publish?edit=a%2Fb`,
  );
  expect((await browser.me()).body).toMatchObject({ confirm: false });
  expect(browser.session).toBe(token);
  expect(await rows()).toHaveLength(1);
  expect((await rows())[0]!.createdAt).toBe(begun);
});

test("after thirty minutes nothing accepts the session until it is confirmed", async () => {
  const browser = new Browser();
  await browser.signIn();
  expect((await browser.post("/account/handle", { handle: "anna" })).status) //
    .toBe(200);
  // Every route that needs a person, so that a new one is covered too.
  const open = [
    "POST /moderation/reports",
    "GET /account/config",
    "GET /account/login",
    "GET /account/callback",
    "GET /account/me",
    "POST /account/logout",
  ];
  const calls = [
    ...new Set(
      app.routes
        .filter(
          ({ method, path }) =>
            method !== "ALL" &&
            /^\/(?:publish|moderation|account)\//u.test(path),
        )
        .map(({ method, path }) => `${method} ${path}`),
    ),
  ]
    .filter((call) => !open.includes(call))
    .map(
      (call) => call.replace(/:\w+/gu, "anna").split(" ") as [string, string],
    );
  expect(calls.length).toBeGreaterThanOrEqual(17);
  const refused = async () => {
    const out: string[] = [];
    for (const [method, path] of calls) {
      const response =
        method === "GET"
          ? await browser.send(path)
          : await browser.post(path, {}, method);
      if (response.status === 401) out.push(`${method} ${path}`);
    }
    return out;
  };
  // A form that took twenty nine minutes still goes through.
  later(30 * MINUTE - 1);
  expect(await refused()).toEqual([]);
  later(1);
  const all = calls.map((call) => call.join(" "));
  expect(await refused()).toEqual(all);
  const { status, body } = await browser.me();
  expect(status).toBe(401);
  expect(body.error.details).toEqual({ confirm: true });
  expect(JSON.stringify(body)).not.toContain("anna");
  await browser.signIn();
  expect(await refused()).toEqual([]);
});

test("a sign-out at the sign-in service ends at its sign-in page", async () => {
  const browser = new Browser();
  await browser.signIn();
  issuer.person = null;
  later(6 * MINUTE);
  expect((await browser.me()).body).toMatchObject({ confirm: true });
  const { url, page } = await browser.signIn();
  expect(url).toStartWith(`${issuer.origin}/oauth/authorize?`);
  expect(await page.text()).toBe("Issuer sign-in");
  // Nobody confirmed it, so it still ends on time.
  later(24 * MINUTE);
  expect((await browser.me()).status).toBe(401);
});

test("another person's sign-in ends the earlier session", async () => {
  const browser = new Browser();
  await browser.signIn();
  const anna = new Browser();
  anna.jar.set("__Host-tcs_session", browser.session!);
  issuer.person = "ben";
  await browser.signIn();
  expect((await browser.me()).body.publisher.role).toBe("publisher");
  expect(browser.session).not.toBe(anna.session);
  expect(await rows()).toHaveLength(1);
  expect(await anna.me()).toMatchObject({
    status: 401,
    body: { error: { message: "not signed in" } },
  });
});

test("a person who may not use the Store also ends the earlier session", async () => {
  const origin = "https://store-staging.takosumi.com";
  env = {
    ...env,
    FEDERATED_GRANT_STATUS: {
      isStagingAccountAllowed: async ({ subject }: { subject: string }) =>
        subject === "anna",
    },
  };
  const browser = new Browser(origin);
  await browser.signIn();
  expect((await browser.me()).status).toBe(200);
  issuer.person = "ben";
  const { page } = await browser.signIn();
  expect(page.status).toBe(401);
  expect(browser.cookie).toBe("");
  expect(await rows()).toHaveLength(0);
});

test("a confirmation never moves the last day of a session", async () => {
  const browser = new Browser();
  await browser.signIn();
  const first = browser.session;
  for (let day = 1; day < 30; day += 1) {
    later(DAY);
    await browser.signIn();
    expect(browser.session).toBe(first);
  }
  later(DAY);
  expect((await browser.me()).body).toMatchObject({
    error: { message: "not signed in" },
  });
  await browser.signIn();
  expect(browser.session).not.toBe(first);
  expect(await rows()).toHaveLength(1);
  // Seven days without one end it, also when it is used within them.
  const second = browser.session;
  later(6 * DAY);
  await browser.me();
  later(DAY);
  expect((await browser.me()).body.error.details).toBeUndefined();
  await browser.signIn();
  expect(browser.session).not.toBe(second);
});

test("one confirmation writes one row, and using the session none", async () => {
  const browser = new Browser();
  await browser.signIn();
  await db.run(sql`CREATE TABLE written (what TEXT)`);
  for (const table of ["sessions", "publishers"])
    for (const event of ["INSERT", "UPDATE", "DELETE"])
      await db.run(
        sql.raw(
          `CREATE TRIGGER ${table}_${event} AFTER ${event} ON ${table} BEGIN INSERT INTO written VALUES ('${event} ${table}'); END`,
        ),
      );
  const written = async () =>
    (await db.all<{ what: string }>(sql`SELECT what FROM written`)).map(
      ({ what }) => what,
    );
  for (let minute = 0; minute < 29; minute += 1) {
    later(MINUTE);
    await browser.me();
    await browser.send("/publish/v2/listings");
  }
  expect(await written()).toEqual([]);
  await browser.signIn();
  expect(await written()).toEqual(["UPDATE sessions"]);
});

test("the public catalog is the same for everybody, also without the sign-in service", async () => {
  const browser = new Browser();
  await browser.signIn();
  const paths = [
    "/tcs/v2/listings",
    "/tcs/v2/listings?sort=recommended",
    `/tcs/v2/listings/${TEST_LISTINGS[0]!.id}`,
    "/tcs/v1/listings",
    "/.well-known/tcs",
    "/sitemap.xml",
    "/",
    "/manage",
    `/${TEST_LISTINGS[0]!.id}`,
  ];
  const read = async (visitor: Browser) =>
    await Promise.all(
      paths.map(async (path) => {
        const { url, page } = await visitor.visit(path);
        return [url, page.status, await page.text()];
      }),
    );
  const anonymous = await read(new Browser());
  expect(anonymous.map(([, status]) => status)).toEqual(paths.map(() => 200));
  later(31 * MINUTE);
  issuer.broken = "down";
  issuer.requests = 0;
  expect(await read(browser)).toEqual(anonymous);
  expect(issuer.requests).toBe(0);
});

test("a sign-in service that is down is named, and the session stays", async () => {
  const browser = new Browser();
  await browser.signIn();
  const token = browser.session;
  later(6 * MINUTE);
  for (const broken of ["down", "token", "jwks"] as const) {
    issuer.broken = broken;
    const { url, page } = await browser.signIn("/publish?edit=a%2Fb");
    expect([new URL(url).origin, page.status]).toEqual([STORE, 503]);
    expect(page.headers.get("retry-after")).toBe("60");
    // The page leads back to the same form.
    expect(await page.text()).toContain(
      'href="/account/login?return=%2Fpublish%3Fedit%3Da%252Fb"',
    );
    expect(browser.session).toBe(token);
    expect((await browser.me()).status).toBe(200);
  }
  issuer.stop();
  const program = await browser.send("/account/login");
  expect([program.status, (await program.json()).error.code]).toEqual([
    503,
    "unavailable",
  ]);
});

test("a browser that refuses cookies gets a page and no loop", async () => {
  const browser = new Browser(STORE, false);
  const { url, page } = await browser.signIn();
  expect(url).toStartWith(`${STORE}/account/callback?`);
  expect(page.status).toBe(400);
  expect(await page.text()).toContain("Cookie");
});

test("a clock that stepped back does not keep a session confirmed", async () => {
  const browser = new Browser();
  await browser.signIn();
  later(-6 * MINUTE);
  expect((await browser.me()).body).toMatchObject({ confirm: true });
  later(-25 * MINUTE);
  expect((await browser.me()).status).toBe(401);
});

test("signing out ends the session and names the page that ends the sign-in", async () => {
  for (const [broken, signOutUrl] of [
    [
      null,
      `${issuer.origin}/sign-out?return=${encodeURIComponent("https://store.test")}`,
    ],
    // Another issuer, or one that is older than its page.
    ["no-sign-out", null],
    ["down", null],
  ] as const) {
    issuer.broken = null;
    const browser = new Browser();
    await browser.signIn();
    const held = new Browser();
    held.jar.set("__Host-tcs_session", browser.session!);
    // Also when nobody confirmed the session for long.
    later(40 * MINUTE);
    issuer.broken = broken;
    const response = await browser.post("/account/logout");
    expect([response.status, await response.json()]).toEqual([
      200,
      { ok: true, signOutUrl },
    ]);
    expect(browser.cookie).toBe("");
    expect(await rows()).toHaveLength(0);
    expect((await held.me()).status).toBe(401);
  }
  // A session that was ended elsewhere is not taken up again.
  issuer.broken = null;
  const browser = new Browser();
  await browser.signIn();
  const ended = browser.session;
  await db.delete(sessions);
  await browser.signIn();
  expect(browser.session).not.toBe(ended);
  expect(await rows()).toHaveLength(1);
});
