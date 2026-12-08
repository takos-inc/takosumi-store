const VISITS_KEY = "visits";
const decoder = new TextDecoder();

function decodeKvText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return decoder.decode(value);
  }
  return null;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function readVisits(kv) {
  if (!kv) return 0;
  const raw = decodeKvText(await kv.get(VISITS_KEY));
  if (raw === null) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

async function incrementVisits(kv) {
  const next = (await readVisits(kv)) + 1;
  if (kv) {
    await kv.put(VISITS_KEY, String(next));
  }
  return next;
}

function renderHtml({ greeting, appUrl, visits }) {
  const safeGreeting = escapeHtml(greeting);
  const safeUrl = escapeHtml(appUrl);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${safeGreeting}</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #0f1115;
        --card: #171a21;
        --fg: #f3f5f8;
        --muted: #9aa4b2;
        --accent: #e04f33;
        --accent-hover: #f06043;
        --border: rgba(255, 255, 255, 0.12);
      }
      @media (prefers-color-scheme: light) {
        :root {
          --bg: #f6f7f9;
          --card: #ffffff;
          --fg: #14171f;
          --muted: #5a6472;
          --border: rgba(20, 23, 31, 0.12);
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100dvh;
        display: grid;
        place-items: center;
        padding: 24px;
        background: var(--bg);
        color: var(--fg);
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      main {
        width: 100%;
        max-width: 520px;
        padding: 32px;
        border-radius: 16px;
        background: var(--card);
        border: 1px solid var(--border);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.16);
      }
      .pill {
        display: inline-block;
        padding: 4px 10px;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 600;
        letter-spacing: 0.02em;
        border: 1px solid var(--border);
        color: var(--muted);
      }
      h1 {
        margin: 14px 0 8px;
        font-size: 28px;
        line-height: 1.25;
      }
      p {
        margin: 0 0 20px;
        color: var(--muted);
        line-height: 1.6;
      }
      .counter-box {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 16px 20px;
        border-radius: 12px;
        border: 1px solid var(--border);
        margin-bottom: 20px;
      }
      .count {
        font-size: 36px;
        font-weight: 750;
        font-variant-numeric: tabular-nums;
      }
      button {
        padding: 10px 18px;
        border-radius: 10px;
        border: 0;
        background: var(--accent);
        color: #fff;
        font: inherit;
        font-weight: 650;
        cursor: pointer;
      }
      button:hover:not(:disabled) { background: var(--accent-hover); }
      button:disabled { opacity: 0.6; cursor: wait; }
      .meta {
        font-size: 13px;
        color: var(--muted);
        word-break: break-all;
      }
      code {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 12px;
      }
    </style>
  </head>
  <body>
    <main>
      <span class="pill">takos-inc/edge 1.0.0 · Starter App</span>
      <h1>${safeGreeting}</h1>
      <p>
        This portable Edge Worker runs on Takoserver with a persistent
        <code>edge_kv_namespace</code> counter and zero external dependencies.
      </p>
      <div class="counter-box">
        <div>
          <div style="font-size:12px;color:var(--muted)">Saved count</div>
          <div id="visits" class="count">${visits}</div>
        </div>
        <button id="inc" type="button">+1 Count</button>
      </div>
      <div class="meta">
        <div>Origin: <code>${safeUrl}</code></div>
        <div>API: <code>GET /api/visits</code> · <code>POST /api/visits</code> · <code>GET /healthz</code></div>
      </div>
    </main>
    <script>
      const button = document.getElementById("inc");
      const counter = document.getElementById("visits");
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          const res = await fetch("/api/visits", { method: "POST" });
          if (res.ok) {
            const data = await res.json();
            counter.textContent = String(data.visits);
          }
        } finally {
          button.disabled = false;
        }
      });
    </script>
  </body>
</html>
`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const greeting =
      typeof env?.GREETING === "string" && env.GREETING.trim()
        ? env.GREETING.trim()
        : "Hello from Takos Edge!";
    const appUrl =
      typeof env?.APP_URL === "string" && env.APP_URL.trim()
        ? env.APP_URL.trim()
        : url.origin;

    if (url.pathname === "/healthz") {
      return Response.json(
        { status: "ok", app: "edge-starter", appUrl },
        { headers: { "cache-control": "no-store" } },
      );
    }

    if (url.pathname === "/api/visits") {
      if (request.method === "GET") {
        const visits = await readVisits(env?.COUNTER);
        return Response.json(
          { visits, greeting, appUrl },
          { headers: { "cache-control": "no-store" } },
        );
      }
      if (request.method === "POST") {
        const visits = await incrementVisits(env?.COUNTER);
        return Response.json(
          { visits, greeting, appUrl },
          { headers: { "cache-control": "no-store" } },
        );
      }
      return Response.json(
        { error: "method_not_allowed" },
        { status: 405, headers: { allow: "GET, POST" } },
      );
    }

    if (url.pathname === "/" && request.method === "GET") {
      const visits = await readVisits(env?.COUNTER);
      return new Response(renderHtml({ greeting, appUrl, visits }), {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  },
};
