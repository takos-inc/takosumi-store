import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { readCors, signalEventsCors } from "../src/backend/lib/cors.ts";

function appWithCors() {
  const app = new Hono();
  app.use("/tcs/v2/listings/:scope/:slug/events", signalEventsCors as never);
  app.use("/tcs/*", readCors as never);
  app.get("/tcs/v1/listings", (c) => c.json({ items: [] }));
  app.post("/tcs/v2/listings/:scope/:slug/events", (c) =>
    c.json({ ok: true, recorded: true }, 202),
  );
  return app;
}

describe("read CORS", () => {
  test("GET responses allow any origin", async () => {
    const res = await appWithCors().fetch(
      new Request("https://store.test/tcs/v1/listings"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("OPTIONS preflight short-circuits with CORS headers", async () => {
    const res = await appWithCors().fetch(
      new Request("https://store.test/tcs/v1/listings", { method: "OPTIONS" }),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toContain("GET");
  });

  test("signal events endpoint allows cross-origin POST and OPTIONS preflight", async () => {
    const preflight = await appWithCors().fetch(
      new Request("https://store.test/tcs/v2/listings/takos/yurucommu/events", {
        method: "OPTIONS",
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-methods")).toContain(
      "POST",
    );

    const posted = await appWithCors().fetch(
      new Request("https://store.test/tcs/v2/listings/takos/yurucommu/events", {
        method: "POST",
        headers: {
          origin: "https://app-staging.takosumi.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ event: "view" }),
      }),
    );
    expect(posted.status).toBe(202);
    expect(posted.headers.get("access-control-allow-origin")).toBe("*");
  });
});
