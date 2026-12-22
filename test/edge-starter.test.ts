import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  EDGE_STARTER_DEFAULT_BASE_URL,
  EDGE_STARTER_FORM_URL,
  syncEdgeStarterArtifacts,
} from "../scripts/prepare-edge-starter-artifacts.ts";
import { t, type StringKey } from "../web/src/lib/i18n.ts";
import {
  DEFAULT_TAKOSUMI_ORIGIN,
  defaultTakosOrigin,
  effectiveTakosOrigin,
  getTakosOrigin,
  normalizeTakosOrigin,
  safeRepoUrl,
  setTakosOrigin,
} from "../web/src/lib/takos-origin.ts";

const root = resolve(import.meta.dir, "..");

type StarterWorker = {
  fetch(
    request: Request,
    env?: {
      COUNTER?: ReturnType<typeof makePortableEdgeKv>;
      GREETING?: string;
      APP_URL?: string;
    },
  ): Promise<Response>;
};

async function loadStarterWorker(): Promise<StarterWorker> {
  const url = pathToFileURL(
    resolve(root, "examples/edge-starter/src/index.mjs"),
  ).href;
  const mod = (await import(url)) as { default: StarterWorker };
  return mod.default;
}

function makePortableEdgeKv() {
  const store = new Map<string, Uint8Array>();
  const encoder = new TextEncoder();
  return {
    async get(key: string): Promise<ArrayBuffer | null> {
      const value = store.get(key);
      if (!value) return null;
      return value.buffer.slice(
        value.byteOffset,
        value.byteOffset + value.byteLength,
      ) as ArrayBuffer;
    },
    async put(key: string, value: string | ArrayBuffer | ArrayBufferView) {
      if (typeof value === "string") {
        store.set(key, encoder.encode(value));
      } else if (value instanceof ArrayBuffer) {
        store.set(key, new Uint8Array(value));
      } else {
        store.set(
          key,
          new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
        );
      }
    },
  };
}

describe("Edge 1.0.0 Starter App", () => {
  test("checked-in public artifacts and OpenTofu defaults stay aligned with WorkerBundle/1.0.0", async () => {
    const built = await syncEdgeStarterArtifacts({ check: true });
    expect(built.form).toBe(EDGE_STARTER_FORM_URL);
    expect(built.manifestUrl).toBe(
      `${EDGE_STARTER_DEFAULT_BASE_URL}worker-manifest.json`,
    );

    const variablesTf = await readFile(
      resolve(root, "examples/edge-starter/variables.tf"),
      "utf8",
    );
    expect(variablesTf).toContain(built.manifestUrl);
    expect(variablesTf).toContain(built.manifestSha256);

    const mainTf = await readFile(
      resolve(root, "examples/edge-starter/main.tf"),
      "utf8",
    );
    expect(mainTf).toMatch(
      /resource\s+"edge_worker_endpoint"\s+"app"\s*\{[\s\S]*?depends_on\s*=\s*\[edge_worker_deployment\.app\]/u,
    );
    expect(mainTf).not.toContain("edge_worker_endpoint.app.url");

    const manifest = JSON.parse(
      await readFile(resolve(root, ".well-known/takosumi.json"), "utf8"),
    ) as {
      apiVersion: string;
      kind: string;
      install: {
        modules: Record<
          string,
          {
            inputs: { name: string }[];
            interfaces: {
              spec: { inputs: { url: { outputName: string } } };
            }[];
          }
        >;
      };
    };
    expect(manifest.apiVersion).toBe("takosumi.com/v2.4");
    expect(manifest.kind).toBe("Repository");
    const mod = manifest.install.modules["examples/edge-starter"];
    expect(mod).toBeDefined();
    expect(mod!.inputs.map((i) => i.name)).toEqual([
      "project_name",
      "greeting",
      "worker_manifest_url",
      "worker_manifest_sha256",
    ]);
    expect(mod!.interfaces[0]?.spec.inputs.url.outputName).toBe("launch_url");

    const readme = await readFile(
      resolve(root, "examples/edge-starter/README.md"),
      "utf8",
    );
    expect(readme.toLowerCase()).not.toContain("free tier");
    expect(readme.toLowerCase()).not.toContain("free credit");
    expect(readme).not.toContain("$1.50");
  });

  test("worker handles portable ArrayBuffer edge.kv reads/writes, API, healthz, url.origin fallback, and HTML escaping", async () => {
    const starterWorker = await loadStarterWorker();
    const kv = makePortableEdgeKv();
    const env = {
      COUNTER: kv,
      GREETING: 'Hello <Edge> & "Friends"',
    };

    const health = await starterWorker.fetch(
      new Request("https://v1-starter.apps.takoserver.com/healthz"),
      env,
    );
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: "ok",
      app: "edge-starter",
      appUrl: "https://v1-starter.apps.takoserver.com",
    });

    const initial = await starterWorker.fetch(
      new Request("https://v1-starter.apps.takoserver.com/api/visits"),
      env,
    );
    expect(await initial.json()).toMatchObject({ visits: 0 });

    const firstPost = await starterWorker.fetch(
      new Request("https://v1-starter.apps.takoserver.com/api/visits", {
        method: "POST",
      }),
      env,
    );
    expect(await firstPost.json()).toMatchObject({ visits: 1 });

    const secondPost = await starterWorker.fetch(
      new Request("https://v1-starter.apps.takoserver.com/api/visits", {
        method: "POST",
      }),
      env,
    );
    expect(await secondPost.json()).toMatchObject({ visits: 2 });

    const page = await starterWorker.fetch(
      new Request("https://v1-starter.apps.takoserver.com/"),
      env,
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Hello &lt;Edge&gt; &amp; &quot;Friends&quot;");
    expect(html).toContain('<div id="visits" class="count">2</div>');
  });
});

describe("Store Web UI launch UX copy", () => {
  test("replaces Capsule jargon with app terminology and defaults to app.takosumi.com", () => {
    const keys: StringKey[] = [
      "storeSubtitle",
      "noResults",
      "listingNotFoundTitle",
      "emptyCatalogTitle",
      "openInTakosumi",
      "whereInstall",
      "inDevelopment",
      "inDevelopmentHint",
    ];
    for (const key of keys) {
      expect(t(key, "ja")).not.toContain("Capsule");
      expect(t(key, "en")).not.toContain("Capsule");
    }
    expect(DEFAULT_TAKOSUMI_ORIGIN).toBe("https://app.takosumi.com");
    expect(effectiveTakosOrigin("")).toBe("https://app.takosumi.com");
    expect(effectiveTakosOrigin("https://self-hosted.example.com")).toBe(
      "https://self-hosted.example.com",
    );
    expect(t("openInTakosumi", "ja")).toContain("app.takosumi.com");
    expect(t("openInTakosumi", "en")).toContain("app.takosumi.com");
  });

  test("the official staging Store opens staging while saved destinations stay explicit", () => {
    const staging = "https://store-staging.takosumi.com";
    const dashboard = "https://app-staging.takosumi.com";
    expect(defaultTakosOrigin(staging)).toBe(dashboard);
    expect(effectiveTakosOrigin("", staging)).toBe(dashboard);
    expect(effectiveTakosOrigin("invalid", staging)).toBe(dashboard);
    expect(effectiveTakosOrigin("https://own.example/", staging)).toBe(
      "https://own.example",
    );
    for (const origin of [
      "https://store.takosumi.com",
      staging + ".example",
      staging + ":8080",
      "http://store-staging.takosumi.com",
    ]) {
      expect(defaultTakosOrigin(origin)).toBe(DEFAULT_TAKOSUMI_ORIGIN);
    }
  });

  test("hardens localStorage origin reads and repository URLs against unsafe schemes and corrupt values", () => {
    for (const bad of [
      "javascript:alert(1)?",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "not-a-valid-url",
      "://corrupt",
      "",
      "   ",
    ]) {
      expect(normalizeTakosOrigin(bad)).toBeNull();
      expect(effectiveTakosOrigin(bad)).toBe(DEFAULT_TAKOSUMI_ORIGIN);
      expect(setTakosOrigin(bad)).toBeNull();
      expect(safeRepoUrl(bad)).toBeNull();
    }

    expect(normalizeTakosOrigin("https://takosumi.example.com/some/path")).toBe(
      "https://takosumi.example.com",
    );
    expect(safeRepoUrl("https://github.com/takos-inc/yurucommu.git")).toBe(
      "https://github.com/takos-inc/yurucommu",
    );

    const prevStorage = globalThis.localStorage;
    try {
      const store = new Map<string, string>();
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => {
            store.set(key, value);
          },
          removeItem: (key: string) => {
            store.delete(key);
          },
        },
      });
      store.set("tcs.takosOrigin", "javascript:alert(1)?");
      expect(getTakosOrigin()).toBe("");
      expect(effectiveTakosOrigin()).toBe(DEFAULT_TAKOSUMI_ORIGIN);

      store.set("tcs.takosOrigin", "://broken-url");
      expect(getTakosOrigin()).toBe("");
      expect(effectiveTakosOrigin()).toBe(DEFAULT_TAKOSUMI_ORIGIN);

      store.set("tcs.takosOrigin", "https://self.example.com/install");
      expect(getTakosOrigin()).toBe("https://self.example.com");
      expect(effectiveTakosOrigin()).toBe("https://self.example.com");
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: prevStorage,
      });
    }
  });
});
