/**
 * Operator loader for the official first-party Takos-ecosystem listings.
 *
 * Store rows are repository discovery pointers plus browse presentation. They
 * must not become install authority: setup inputs, installExperience, and
 * output policy are not read from `.well-known/tcs.json`. An app may separately
 * propose Takosumi install UX in `.well-known/takosumi.json`, but only the
 * installer reads that optional file from its selected source snapshot; this
 * Store loader never reads, returns, or overrides it.
 *
 * It emits idempotent `INSERT ... ON CONFLICT(id) DO UPDATE` SQL to stdout.
 * Retired official aliases are deleted first so the source-identity unique
 * index cannot keep stale presentation IDs alive:
 *
 *   bun run scripts/load-official-listings.ts > /tmp/official.sql
 *   bunx wrangler d1 execute takosumi-store-db --remote --config wrangler.toml --file /tmp/official.sql
 */
import { getTableColumns } from "drizzle-orm";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { R2Bucket } from "@cloudflare/workers-types";
import { listings } from "../src/backend/db/schema.ts";
import { rehostListingIcon } from "../src/backend/lib/icon-rehost.ts";
import { validatePublishInput } from "../src/backend/lib/listing-validate.ts";
import type { Listing, LocalizedText } from "../spec/listing.ts";
import {
  officialListingMetadataOverrides,
  officialListingSource,
  officialListingToInsert,
  type OfficialAvailability,
  type OfficialListing,
} from "./official-listing-source.ts";

const t = (ja: string, en: string): LocalizedText => ({ ja, en });
const NOW = "2026-07-07T00:00:00.000Z";
const publisher = { handle: "tako", displayName: "Takos" } as const;
const RETIRED_OFFICIAL_IDS = ["tako/office", "tako/computer"] as const;

type ListingDisplay = Pick<
  Listing,
  | "kind"
  | "surface"
  | "provider"
  | "category"
  | "tags"
  | "suggestedName"
  | "name"
  | "description"
  | "badge"
> & {
  readonly iconUrl?: string;
};

export interface OfficialSource {
  readonly scope: "tako";
  readonly slug: string;
  readonly git: string;
  readonly path: string;
  readonly availability: OfficialAvailability;
  readonly display: ListingDisplay;
}

export const OFFICIAL_SOURCES: readonly OfficialSource[] = [
  {
    scope: "tako",
    slug: "edge-starter",
    git: "https://github.com/takos-inc/takosumi-store.git",
    path: "examples/edge-starter",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "example",
      provider: "edge",
      category: "starter",
      tags: ["starter", "edge", "worker"],
      suggestedName: "edge-starter",
      name: t("Edge Counter（スターター）", "Edge Counter (Starter)"),
      description: t(
        "Takoserver の無料枠ですぐ試せる、KV カウンター付きの最小 Edge アプリです。",
        "A minimal portable Edge Worker with a persistent KV counter, ready to try on Takoserver's free tier.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "yurucommu",
    git: "https://github.com/takos-inc/yurucommu.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "social",
      tags: ["social", "activitypub", "community"],
      suggestedName: "yurucommu",
      name: t("yurucommu", "yurucommu"),
      description: t(
        "自分用のコミュニティ / ActivityPub アプリをホストします。",
        "Host a personal community / ActivityPub app.",
      ),
      badge: t("追加候補", "Installable"),
    },
  },
  {
    scope: "tako",
    slug: "excalidraw",
    git: "https://github.com/takos-inc/excalidraw.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "whiteboard", "diagrams", "drawing", "design"],
      suggestedName: "excalidraw",
      name: t("Excalidraw", "Excalidraw"),
      description: t(
        "手書き風の図やワイヤーフレームを素早く描けるオープンソースのホワイトボードアプリです。",
        "Open-source virtual whiteboard for sketching hand-drawn diagrams and wireframes.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "omni-tools",
    git: "https://github.com/takos-inc/omni-tools.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "tools",
      tags: ["tools", "utilities", "pdf", "image"],
      suggestedName: "omni-tools",
      name: t("OmniTools", "OmniTools"),
      description: t(
        "画像・PDF・テキスト・JSONなど70種以上の便利なブラウザ完結ツールをまとめてホストできます。",
        "Self-hosted collection of 70+ fast browser utilities for images, PDFs, text, and data.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "homer",
    git: "https://github.com/takos-inc/homer.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "dashboard", "startpage", "bookmarks", "homepage"],
      suggestedName: "homer",
      name: t("Homer", "Homer"),
      description: t(
        "よく使うアプリやリンクをすっきり整理できる軽量パーソナルスタートページです。",
        "A clean, lightweight personal startpage and dashboard for organizing your apps and links.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "mermaid-live-editor",
    git: "https://github.com/takos-inc/mermaid-live-editor.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "diagrams", "mermaid", "flowchart"],
      suggestedName: "mermaid-live",
      name: t("Mermaid Live Editor", "Mermaid Live Editor"),
      description: t(
        "フローチャート・シーケンス図・ER図をテキストから即座に描ける公式Mermaidエディタです。",
        "Official live editor for creating flowcharts, sequence diagrams, and ER diagrams with Mermaid.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "piskel",
    git: "https://github.com/takos-inc/piskel.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "pixel-art", "sprites", "animation", "graphics"],
      suggestedName: "piskel",
      name: t("Piskel", "Piskel"),
      description: t(
        "ブラウザ上でドット絵やアニメーション付きスプライトを手軽に作成できるオープンソースのピクセルアートエディタです。",
        "Open-source pixel art and animated sprite editor with layers, live animation preview, and GIF or sprite sheet export.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "minipaint",
    git: "https://github.com/takos-inc/miniPaint.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "image-editor", "photo", "layers", "graphics"],
      suggestedName: "minipaint",
      name: t("miniPaint", "miniPaint"),
      description: t(
        "レイヤー編集、各種フィルタ、色調補正、描画ツールを備えたブラウザ完結型のオープンソース画像エディタです。",
        "Open-source browser-based photo and layer image editor with filters, color adjustments, and drawing tools.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "sqlime",
    git: "https://github.com/takos-inc/sqlime.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "sqlite", "sql", "playground"],
      suggestedName: "sqlime",
      name: t("Sqlime", "Sqlime"),
      description: t(
        "ブラウザ内の WebAssembly SQLite エンジンで SQL クエリを実行・デバッグ・共有できる軽量なプレイグラウンドです。",
        "Lightweight browser-based SQLite playground powered by WebAssembly for running, debugging, and sharing SQL queries.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "dashy",
    git: "https://github.com/takos-inc/dashy.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "dashboard", "startpage", "bookmarks"],
      suggestedName: "dashy",
      name: t("Dashy", "Dashy"),
      description: t(
        "よく使うサービスやブックマーク、ウィジェット、検索バーをまとめて整理できるカスタマイズ性の高いオープンソースのスタートページです。",
        "Customizable open-source startpage and dashboard for organizing apps, bookmarks, widgets, and instant web search.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "json-crack",
    git: "https://github.com/takos-inc/jsoncrack.com.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "json", "visualization", "diagrams"],
      suggestedName: "json-crack",
      name: t("JSON Crack", "JSON Crack"),
      description: t(
        "JSON、YAML、XML、CSV などの構造化データをインタラクティブなグラフ図へ即座に可視化・検索・型生成できるオープンソースの開発者ツールです。",
        "Open-source developer tool that transforms JSON, YAML, XML, and CSV data into interactive graphs with search and schema generation.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "keeweb",
    git: "https://github.com/takos-inc/keeweb.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "tools",
      tags: ["tools", "passwords", "keepass", "security"],
      suggestedName: "keeweb",
      name: t("KeeWeb", "KeeWeb"),
      description: t(
        "KeePass 形式（.kdbx）のパスワードデータベースをブラウザ内で安全に閲覧・編集できる、クライアント完結型のオープンソースパスワードマネージャーです。",
        "Client-side open-source password manager compatible with KeePass (.kdbx) databases, running entirely in the browser.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "yurumeet",
    git: "https://github.com/takos-inc/yurumeet.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "social",
      tags: ["social", "video", "meeting", "realtime"],
      suggestedName: "yurumeet",
      name: t("Yurumeet", "Yurumeet"),
      description: t(
        "自分用のオンライン会議・通話・リアルタイム交流アプリをホストします。",
        "Host a personal real-time meeting, voice, and video communication app.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "takos",
    git: "https://github.com/takos-inc/takos.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "workspace",
      tags: ["workspace", "ai", "assistant", "productivity"],
      suggestedName: "takos",
      name: t("Takos", "Takos"),
      description: t(
        "AI ワークスペースを自分の環境にホストします。",
        "Host the Takos AI workspace in your own environment.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "takos-office",
    git: "https://github.com/takos-inc/takos-office.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "office", "docs", "slides", "sheets"],
      suggestedName: "takos-office",
      name: t("Takos Office", "Takos Office"),
      description: t(
        "ドキュメント・スライド・シートを 1 つのアプリで使えるオープンソースのオフィススイートです。",
        "Documents, slides, and spreadsheets unified in one self-hostable office suite.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "takos-storage",
    git: "https://github.com/takos-inc/takos-storage.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "storage",
      surface: "service",
      provider: "edge",
      category: "storage",
      tags: ["storage", "object-storage", "s3", "files"],
      suggestedName: "storage",
      name: t("Takos Storage", "Takos Storage"),
      description: t(
        "HTTP API で使えるオブジェクトストレージサービスをホストします。",
        "Host an object storage service with an HTTP API.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "vyline",
    git: "https://github.com/takos-inc/vyline.git",
    path: "deploy/takoform-edge-v1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "social",
      tags: ["social", "messaging", "line", "edge"],
      suggestedName: "vyline",
      name: t("Vyline", "Vyline"),
      description: t(
        "Edge Worker だけで動く軽量 LINE クライアントです。設定から常駐バックグラウンド同期をいつでも ON/OFF でき、初期設定では待機コストゼロで動作します。",
        "Lightweight pure-Edge LINE client. Toggle background sync ON/OFF anytime from Settings; defaults to OFF for zero idle cost.",
      ),
      badge: t("すぐ試せる", "Quick start"),
    },
  },
  {
    scope: "tako",
    slug: "takos-git",
    git: "https://github.com/takos-inc/takos-git.git",
    path: ".",
    availability: "in_development",
    display: {
      kind: "storage",
      surface: "service",
      provider: "cloudflare",
      category: "developer",
      tags: ["developer", "git", "source"],
      suggestedName: "git",
      name: t("Takos Git", "Takos Git"),
      description: t(
        "Git Smart HTTP で使えるリポジトリサービスをホストします。",
        "Host a repository service over Git Smart HTTP.",
      ),
      badge: t("開発中", "In development"),
    },
  },
  {
    scope: "tako",
    slug: "takos-computer",
    git: "https://github.com/takos-inc/takos-computer.git",
    path: ".",
    availability: "in_development",
    display: {
      kind: "worker",
      surface: "service",
      provider: "cloudflare",
      category: "tools",
      tags: ["tools", "agent", "sandbox"],
      suggestedName: "takos-computer",
      name: t("Takos Computer", "Takos Computer"),
      description: t(
        "AI エージェント向けのコンテナ化サンドボックス実行環境。",
        "A containerized sandbox execution environment for AI agents.",
      ),
      badge: t("開発中", "In development"),
    },
  },
];

function rawGithubUrl(source: OfficialSource, filePath: string): string {
  const url = new URL(source.git);
  const parts = url.pathname
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "")
    .split("/")
    .filter(Boolean);
  if (url.hostname !== "github.com" || parts.length < 2) {
    throw new Error(`unsupported official git URL: ${source.git}`);
  }
  return `https://raw.githubusercontent.com/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}/HEAD/${filePath
    .replace(/^\.?\//u, "")
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

function githubRepoName(source: OfficialSource): string {
  const url = new URL(source.git);
  const parts = url.pathname
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "")
    .split("/")
    .filter(Boolean);
  if (url.hostname !== "github.com" || parts.length < 2) {
    throw new Error(`unsupported official git URL: ${source.git}`);
  }
  return parts[1]!;
}

function localOfficialRepoPath(source: OfficialSource): string | undefined {
  const root = process.env.TAKOSUMI_STORE_OFFICIAL_LOCAL_REPO_ROOT?.trim();
  if (!root) return undefined;
  const repoName = githubRepoName(source);
  for (const candidate of [
    join(root, repoName),
    join(root, "takos", repoName),
    join(root, "takos-apps", repoName),
  ]) {
    if (!existsSync(join(candidate, ".git"))) continue;
    return candidate;
  }
  return undefined;
}

function localRepoMetadata(
  source: OfficialSource,
): Record<string, unknown> | undefined {
  const repoPath = localOfficialRepoPath(source);
  if (!repoPath) return undefined;
  const path = join(repoPath, ".well-known", "tcs.json");
  if (!existsSync(path)) return {};
  const body = record(JSON.parse(readFileSync(path, "utf8")));
  return text(body.schemaVersion) === "tcs.repo/v1" ? body : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function repoMetadata(
  source: OfficialSource,
): Promise<Record<string, unknown>> {
  if (process.env.TAKOSUMI_STORE_OFFICIAL_METADATA_MODE === "manifest-only") {
    return {};
  }
  const local = localRepoMetadata(source);
  if (local) return local;
  const res = await fetch(rawGithubUrl(source, ".well-known/tcs.json"), {
    headers: { accept: "application/json" },
  });
  if (res.status === 404) return {};
  if (!res.ok) {
    console.error(
      `warning: ${source.slug} repo metadata ${res.status}; using listing defaults`,
    );
    return {};
  }
  const json = await res.json();
  const body = record(json);
  return text(body.schemaVersion) === "tcs.repo/v1" ? body : {};
}

function remoteIconBucket(): R2Bucket | undefined {
  if (process.env.TAKOSUMI_STORE_ICON_REHOST !== "remote") return undefined;
  const bucketName =
    process.env.TAKOSUMI_STORE_ICON_BUCKET?.trim() || "takosumi-store-icons";
  const config =
    process.env.TAKOSUMI_STORE_WRANGLER_CONFIG?.trim() || "wrangler.toml";
  return {
    async put(
      key: string,
      value: unknown,
      options?: {
        httpMetadata?: { contentType?: string; cacheControl?: string };
      },
    ) {
      if (!(value instanceof Uint8Array)) {
        throw new Error("official icon uploader requires materialized bytes");
      }
      const dir = mkdtempSync(join(tmpdir(), "takosumi-store-icon-"));
      chmodSync(dir, 0o700);
      const file = join(dir, "icon");
      try {
        writeFileSync(file, value, { mode: 0o600 });
        const contentType = options?.httpMetadata?.contentType;
        const cacheControl = options?.httpMetadata?.cacheControl;
        const args = [
          "x",
          "wrangler",
          "r2",
          "object",
          "put",
          `${bucketName}/${key}`,
          "--remote",
          "--force",
          "--config",
          config,
          "--file",
          file,
          ...(contentType ? ["--content-type", contentType] : []),
          ...(cacheControl ? ["--cache-control", cacheControl] : []),
        ];
        const uploaded = spawnSync(process.execPath, args, {
          cwd: process.cwd(),
          encoding: "utf8",
          stdio: ["ignore", "ignore", "pipe"],
        });
        if (uploaded.status !== 0) {
          throw new Error(uploaded.stderr || "wrangler R2 upload failed");
        }
        return {} as Awaited<ReturnType<R2Bucket["put"]>>;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  } as unknown as R2Bucket;
}

async function officialIconUrl(
  source: OfficialSource,
): Promise<string | undefined> {
  return await rehostListingIcon({
    bucket: remoteIconBucket(),
    origin:
      process.env.TAKOSUMI_STORE_PUBLIC_ORIGIN?.trim() ||
      "https://store.takosumi.com",
    source: { git: source.git },
    discoverWhenMissing: true,
  });
}

async function officialListing(
  source: OfficialSource,
): Promise<OfficialListing> {
  const meta = await repoMetadata(source);
  const overrides = officialListingMetadataOverrides(
    { git: source.git, path: source.path },
    meta,
  );
  const rehostedIconUrl = await officialIconUrl(source);
  const validated = validatePublishInput({
    ...source.display,
    ...(text(overrides.kind) ? { kind: text(overrides.kind) } : {}),
    ...(text(overrides.surface) ? { surface: text(overrides.surface) } : {}),
    ...(text(overrides.provider) ? { provider: text(overrides.provider) } : {}),
    ...(text(overrides.category) ? { category: text(overrides.category) } : {}),
    ...(Array.isArray(overrides.tags) ? { tags: overrides.tags } : {}),
    ...(text(overrides.suggestedName)
      ? { suggestedName: text(overrides.suggestedName) }
      : {}),
    ...(Object.keys(record(overrides.name)).length > 0
      ? { name: overrides.name }
      : {}),
    ...(Object.keys(record(overrides.description)).length > 0
      ? { description: overrides.description }
      : {}),
    ...(Object.keys(record(overrides.badge)).length > 0
      ? { badge: overrides.badge }
      : {}),
    source: officialListingSource({ git: source.git, path: source.path }, meta),
    ...(rehostedIconUrl ? { iconUrl: rehostedIconUrl } : {}),
  });
  if (!validated.ok) {
    throw new Error(
      `${source.slug} listing invalid: ${validated.errors.join(", ")}`,
    );
  }
  const display = validated.value;
  return {
    id: `${source.scope}/${source.slug}`,
    scope: source.scope,
    slug: source.slug,
    source: {
      git: display.source.git,
      path: display.source.path,
    },
    kind: display.kind,
    surface: display.surface,
    provider: display.provider,
    category: display.category,
    tags: display.tags,
    suggestedName: display.suggestedName,
    name: display.name,
    description: display.description,
    badge: display.badge,
    ...(display.iconUrl ? { iconUrl: display.iconUrl } : {}),
    availability: source.availability,
    publisher,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function sqlValue(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
}

const columnMeta = getTableColumns(listings);
const sqlColOf = (field: string): string => {
  const col = (columnMeta as Record<string, { name: string }>)[field];
  if (!col) throw new Error(`unknown column field: ${field}`);
  return col.name;
};

if (import.meta.main) {
  const official = await Promise.all(OFFICIAL_SOURCES.map(officialListing));
  if (process.argv.includes("--expected-json")) {
    process.stdout.write(`${JSON.stringify(official)}\n`);
    process.exit(0);
  }
  const out: string[] = [];
  if (RETIRED_OFFICIAL_IDS.length > 0) {
    out.push(
      `DELETE FROM listings WHERE id IN (${RETIRED_OFFICIAL_IDS.map(sqlValue).join(", ")});`,
    );
  }

  for (const listing of official) {
    const row = officialListingToInsert(listing) as Record<string, unknown>;
    const fields = Object.keys(row);
    const cols = fields.map(sqlColOf);
    const vals = fields.map((f) => sqlValue(row[f]));
    const preserve = new Set([
      "id",
      "createdAt",
      "publisherId",
      "publisherHandle",
      "publisherDisplayName",
      "badges",
      // A manifest-only release is deliberately credentialless and cannot
      // re-host icons. Keep the last validated public icon instead of erasing it.
      ...(listing.iconUrl ? [] : ["iconUrl"]),
    ]);
    const updates = fields
      .filter((f) => !preserve.has(f))
      .map((f) =>
        f === "status"
          ? `status=CASE WHEN listings.status IN ('hidden', 'hidden_in_development') THEN listings.status ELSE excluded.status END`
          : `${sqlColOf(f)}=excluded.${sqlColOf(f)}`,
      );
    out.push(
      `INSERT INTO listings (${cols.join(", ")}) VALUES (${vals.join(", ")})\n` +
        `ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")};`,
    );
  }

  console.log(out.join("\n\n"));
}
