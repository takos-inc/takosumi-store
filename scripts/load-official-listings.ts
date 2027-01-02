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
import { isImmutableGitRef } from "./catalog-conformance.ts";
import {
  officialListingMetadataOverrides,
  officialListingSource,
  officialListingToInsert,
  type OfficialAvailability,
  type OfficialListing,
} from "./official-listing-source.ts";

const t = (ja: string, en: string): LocalizedText => ({ ja, en });
const edgeBadge = t("Takoform Edge 用", "For Takoform Edge");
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
  /**
   * Immutable Git commit SHA (40 lowercase hex chars) verified against the
   * repository's release tag. Stays strictly in the Store operator/conformance
   * manifest and is never emitted on the TCS v1/v2 wire shape (`source: { git, path }`),
   * which forbids `source.ref` so listings never become install authority.
   */
  readonly ref: string;
  /** Human-readable verified SemVer tag corresponding to `ref`. */
  readonly releaseTag: string;
  readonly availability: OfficialAvailability;
  readonly display: ListingDisplay;
}

export const OFFICIAL_SOURCES: readonly OfficialSource[] = [
  {
    scope: "tako",
    slug: "edge-starter",
    git: "https://github.com/takos-inc/takosumi-store.git",
    path: "examples/edge-starter",
    ref: "a5e643479775ab54378c6f2960d72c0279cd0740",
    releaseTag: "v0.2.1",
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
        "Takoform Edge 対応の接続先へ導入できる、KV カウンター付きの最小ポータブル Edge アプリです。",
        "A minimal portable Edge Worker with a persistent KV counter for Takoform Edge connections.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "yurucommu",
    git: "https://github.com/takos-inc/yurucommu.git",
    path: "deploy/takoform-edge-v2",
    ref: "1a3c882b0f89b0751669576fdd8645f87c31eec4",
    releaseTag: "v2.5.13",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "excalidraw",
    git: "https://github.com/takos-inc/excalidraw.git",
    path: "deploy/takoform-edge-v2",
    ref: "0b8b21e784e88e63bbb06d8a395aba40f7142d97",
    releaseTag: "v2.0.0",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "omni-tools",
    git: "https://github.com/takos-inc/omni-tools.git",
    path: "deploy/takoform-edge-v2",
    ref: "3564c7a55ef062f7b86f8f3320487b85b35e0bab",
    releaseTag: "v2.0.0",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "homer",
    git: "https://github.com/takos-inc/homer.git",
    path: "deploy/takoform-edge-v2",
    ref: "005492eaf5670716357d2330549dad9413c1f09c",
    releaseTag: "v2.0.1",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "mermaid-live-editor",
    git: "https://github.com/takos-inc/mermaid-live-editor.git",
    path: "deploy/takoform-edge-v2",
    ref: "34558d01694bea1f8604ed9c88db995f9f61818d",
    releaseTag: "v2.0.1",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "piskel",
    git: "https://github.com/takos-inc/piskel.git",
    path: "deploy/takoform-edge-v2",
    ref: "8e90e09e145ef83113e40ee161fdd1a2d8901995",
    releaseTag: "v2.0.0",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "minipaint",
    git: "https://github.com/takos-inc/miniPaint.git",
    path: "deploy/takoform-edge-v2",
    ref: "670edfbc1fe96433f4a1e9e7bc77ab380b917e60",
    releaseTag: "v2.0.0",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "sqlime",
    git: "https://github.com/takos-inc/sqlime.git",
    path: "deploy/takoform-edge-v2",
    ref: "1e813bd07c32f1311e7a8ef7ce3da53fd29035a3",
    releaseTag: "v2.0.0",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "dashy",
    git: "https://github.com/takos-inc/dashy.git",
    path: "deploy/takoform-edge-v2",
    ref: "9dbff5b910bce422f72b1205a7d63ad449a2a209",
    releaseTag: "v2.0.0",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "json-crack",
    git: "https://github.com/takos-inc/jsoncrack.com.git",
    path: "deploy/takoform-edge-v2",
    ref: "4117884e98758d3cf5c258e2e8cc8ab2ee34f181",
    releaseTag: "v2.0.1",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "keeweb",
    git: "https://github.com/takos-inc/keeweb.git",
    path: "deploy/takoform-edge-v2",
    ref: "c20644fd4cdf14ab9a46b76159ef7fd16de7836b",
    releaseTag: "v2.0.1",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "yurumeet",
    git: "https://github.com/takos-inc/yurumeet.git",
    path: "deploy/takoform-edge-v2",
    ref: "83b7e99a9e3df0c0d93c2d8578b7c1e0427fb7aa",
    releaseTag: "v0.2.10",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos",
    git: "https://github.com/takos-inc/takos.git",
    path: "deploy/takoform-edge-v2",
    ref: "d59ce80192ba6371f4e8bef36928fcc852b50956",
    releaseTag: "v0.12.15",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-office",
    git: "https://github.com/takos-inc/takos-office.git",
    path: "deploy/takoform-edge-v2",
    ref: "d9fe4b68f925adb985f48401ef6015d9b72af1db",
    releaseTag: "v0.3.10",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-storage",
    git: "https://github.com/takos-inc/takos-storage.git",
    path: "deploy/takoform-edge-v2",
    ref: "3a97d2f2b739d457649f08ea57439a3a22c09b91",
    releaseTag: "v0.3.7",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "vyline",
    git: "https://github.com/takos-inc/vyline.git",
    path: "deploy/takoform-edge-v2",
    ref: "87affd48b6df6c11332e2bbb97803877b0494138",
    releaseTag: "v2.2.1",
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
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "cyberchef",
    git: "https://github.com/takos-inc/cyberchef.git",
    path: "deploy/takoform-edge-v2",
    ref: "7d633ec042500df2e569e9b3aae459e9c287fb84",
    releaseTag: "v2.0.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "encoding", "crypto", "security", "utilities"],
      suggestedName: "cyberchef",
      name: t("CyberChef", "CyberChef"),
      description: t(
        "暗号化・エンコード・圧縮・ハッシュ計算・データ解析など数百種類の操作をレシピとして組み合わせてブラウザ内で実行できる多機能データ変換ツールです。",
        "The Cyber Swiss Army Knife for encoding, encryption, compression, hashing, and data parsing in the browser with composable drag-and-drop recipes.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "swagger-editor",
    git: "https://github.com/takos-inc/swagger-editor.git",
    path: "deploy/takoform-edge-v2",
    ref: "17b7beec1fcbc311ecd6972fe26c28c79b893e4e",
    releaseTag: "v2.0.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "openapi", "swagger", "api", "editor"],
      suggestedName: "swagger-editor",
      name: t("Swagger Editor", "Swagger Editor"),
      description: t(
        "OpenAPI・Swagger・AsyncAPI 仕様書を YAML / JSON で編集・検証しながら、リアルタイムに API ドキュメントをプレビューできるブラウザ完結型エディタです。",
        "An interactive browser-based editor and validator for designing OpenAPI, Swagger, and AsyncAPI specifications with live API documentation preview.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "pdfjs",
    git: "https://github.com/takos-inc/pdfjs.git",
    path: "deploy/takoform-edge-v2",
    ref: "021f5124b0cb28fe3d65ed441ea2cb88f8f9d938",
    releaseTag: "v2.0.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "pdf", "viewer", "documents", "annotations"],
      suggestedName: "pdfjs",
      name: t("PDF.js ビューアー", "PDF.js Viewer"),
      description: t(
        "Mozilla 製 PDF.js によるブラウザ完結型 PDF ビューアーです。ローカルの PDF ファイルを開いて閲覧・検索・ハイライト・手描き注釈・保存ができ、日本語 UI にも対応します。",
        "A browser-based PDF viewer and annotator powered by Mozilla PDF.js for opening, searching, highlighting, annotating, and saving local PDF documents.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "regex-vis",
    git: "https://github.com/takos-inc/regex-vis.git",
    path: "deploy/takoform-edge-v2",
    ref: "3c8b2d72b0fc91de4c16fbeea5de91e584c9dea2",
    releaseTag: "v2.0.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "regex", "visualizer", "editor", "testing"],
      suggestedName: "regex-vis",
      name: t("Regex Vis", "Regex Vis"),
      description: t(
        "正規表現の構造を視覚的な図として表示しながら、対話的に編集・テストできるオープンソースの正規表現ビジュアライザ＆エディタです。日本語 UI にも対応します。",
        "An interactive visual regular expression editor and diagram visualizer for understanding, editing, and testing regex patterns in the browser.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "netron",
    git: "https://github.com/takos-inc/netron.git",
    path: "deploy/takoform-edge-v2",
    ref: "857906ae1e2aa0cc08b5675614fa63557e41f71e",
    releaseTag: "v2.0.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "ml", "ai", "onnx", "visualizer"],
      suggestedName: "netron",
      name: t("Netron", "Netron"),
      description: t(
        "ONNX・PyTorch・TensorFlow・CoreML・Safetensors・GGUF などのニューラルネットワーク／機械学習モデル構造をブラウザ内で可視化・検査できるビューアーです。",
        "A browser-based visualizer for inspecting neural network, deep learning, and machine learning models including ONNX, PyTorch, TensorFlow, CoreML, Safetensors, and GGUF.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "svgomg",
    git: "https://github.com/takos-inc/svgomg.git",
    path: "deploy/takoform-edge-v2",
    ref: "dd04aa03a1d2856432db0b896431b03a97d18992",
    releaseTag: "v2.0.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "design",
      tags: ["design", "svg", "optimizer", "graphics", "web"],
      suggestedName: "svgomg",
      name: t("SVGOMG", "SVGOMG"),
      description: t(
        "SVGO をブラウザから直感的に操作できるオープンソースの SVG 最適化・検査ツールです。リアルタイムプレビューやコード比較、gzip 圧縮後のサイズ確認を行いながら SVG を軽量化できます。",
        "An open-source visual SVG optimizer and inspector powered by SVGO, with live preview, markup comparison, gzipped size savings, and fine-grained optimization controls in the browser.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "vega-editor",
    git: "https://github.com/takos-inc/vega-editor.git",
    path: "deploy/takoform-edge-v2",
    ref: "93e0228d44f1f1763b49aadd3ec33e9ee2afe03f",
    releaseTag: "v2.0.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "data-visualization", "charts", "vega", "vega-lite"],
      suggestedName: "vega-editor",
      name: t("Vega Editor", "Vega Editor"),
      description: t(
        "Vega と Vega-Lite の仕様をライブ編集してインタラクティブなデータ可視化グラフを作成・検証できるオープンソース IDE です。サンプルギャラリー、データセット、SVG・PNG 書き出しに対応します。",
        "An open-source interactive IDE for authoring, debugging, and visualizing Vega and Vega-Lite chart specifications in the browser, with curated examples, built-in datasets, and SVG/PNG export.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "super-productivity",
    git: "https://github.com/takos-inc/super-productivity.git",
    path: "deploy/takoform-edge-v2",
    ref: "c1f10dd0480348c1ff866d7b907f5bf63fbe7793",
    releaseTag: "v2.0.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "tasks", "kanban", "time-tracking", "pomodoro"],
      suggestedName: "super-productivity",
      name: t("Super Productivity", "Super Productivity"),
      description: t(
        "タスク管理、カンバンボード、日次プランナー、ポモドーロタイマー、作業時間記録を一つにまとめたオフライン対応のオープンソース生産性アプリです。日本語 UI にも対応します。",
        "An open-source offline-first task manager, Kanban planner, Pomodoro focus timer, and time tracker that runs entirely in the browser with multilingual UI including English and Japanese.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "tiddlywiki",
    git: "https://github.com/takos-inc/tiddlywiki.git",
    path: "deploy/takoform-edge-v2",
    ref: "d0d50fe04c85ce9d17ad2d62d385e3079578e6a5",
    releaseTag: "v2.0.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "wiki", "notes", "markdown", "knowledge-base"],
      suggestedName: "tiddlywiki",
      name: t("TiddlyWiki", "TiddlyWiki"),
      description: t(
        "ブラウザ上で完結する非線形パーソナル Wiki・ノートアプリです。Markdown やコードハイライト、ブラウザ内ローカル保存（localStorage）、単一 HTML ファイルでのバックアップ書き出しに対応します。",
        "An open-source non-linear personal web notebook and wiki built from TiddlyWiki5, preloaded with Markdown support, syntax highlighting, browser localStorage persistence, and single-file HTML export.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "beepbox",
    git: "https://github.com/takos-inc/beepbox.git",
    path: "deploy/takoform-edge-v2",
    ref: "05403aceb4c81df39254204cbad820982f3e8e90",
    releaseTag: "v2.0.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "media",
      tags: ["media", "music", "synthesizer", "chiptune", "audio"],
      suggestedName: "beepbox",
      name: t("BeepBox", "BeepBox"),
      description: t(
        "ブラウザ上でチップチューンやインストゥルメンタル楽曲を直感的に作曲・再生できるオープンソースの音楽シンセサイザー＆シーケンサーです。WAV・MIDI・JSON 書き出しや URL 共有に対応します。",
        "An open-source browser-based instrumental and chiptune music synthesizer and multi-track pattern sequencer powered by Web Audio, supporting WAV, MIDI, and JSON export plus URL sharing.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-notes",
    git: "https://github.com/takos-inc/takos-notes.git",
    path: "deploy/takoform-edge-v2",
    ref: "f82d3686dc0fc952dbc197f01a9436d1b01f520c",
    releaseTag: "v0.3.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "notes", "wiki", "markdown", "mcp"],
      suggestedName: "takos-notes",
      name: t("Takos Notes", "Takos Notes"),
      description: t(
        "SQLite FTS5 全文検索・[[wiki-link]] バックリンク・Streamable-HTTP MCP を備えた Pure-Edge Markdown ノート＆ナレッジ Wiki です。",
        "A pure-edge Markdown notes and knowledge wiki with SQLite FTS5 full-text search, [[wiki-link]] backlinks, and a Streamable-HTTP MCP server.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-links",
    git: "https://github.com/takos-inc/takos-links.git",
    path: "deploy/takoform-edge-v2",
    ref: "1d62aee552fd92bce5a3568e57f2de6abd54ebbb",
    releaseTag: "v0.3.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "bookmarks", "read-later", "short-url", "mcp"],
      suggestedName: "takos-links",
      name: t("Takos Links", "Takos Links"),
      description: t(
        "SQLite FTS5 検索・あとで読む管理・クリック計測付き短縮 URL (/s/:slug)・MCP サーバを備えた Pure-Edge ブックマークアプリです。",
        "A pure-edge bookmarks, read-later manager, and branded short URL service (/s/:slug) with SQLite FTS5 search, Netscape/JSON import-export, and MCP.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-drop",
    git: "https://github.com/takos-inc/takos-drop.git",
    path: "deploy/takoform-edge-v2",
    ref: "b431e3a86fe650e8e8c75f22b6c703b70343f63e",
    releaseTag: "v0.3.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "security",
      tags: ["security", "pastebin", "encrypted", "file-sharing", "mcp"],
      suggestedName: "takos-drop",
      name: t("Takos Drop", "Takos Drop"),
      description: t(
        "ブラウザ側 WebCrypto AES-256-GCM 暗号化（#fragment 鍵保持）・1回限り削除・TTL 自動失効・MCP を備えたゼロ知識ペースト＆ファイル共有アプリです。",
        "A zero-knowledge encrypted pastebin and temporary file drop (up to 10 MiB) using client-side WebCrypto AES-256-GCM with #fragment keys, atomic burn-after-read, TTL cleanup, and MCP.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-tasks",
    git: "https://github.com/takos-inc/takos-tasks.git",
    path: "deploy/takoform-edge-v2",
    ref: "c83ed2e957dce9ea89ef868ed98293cb8c325d84",
    releaseTag: "v0.2.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "tasks", "calendar", "icalendar", "mcp"],
      suggestedName: "takos-tasks",
      name: t("Takos Tasks", "Takos Tasks"),
      description: t(
        "プロジェクト管理・SQLite FTS5 全文検索・期限＆予定ビュー・RFC 5545 .ics カレンダー出力・Streamable-HTTP MCP を備えた Pure-Edge タスク＆スケジュール管理アプリです。",
        "A pure-edge task manager and lightweight schedule tracker with projects, SQLite FTS5 search, RFC 5545 .ics calendar export, and a Streamable-HTTP MCP server.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-forms",
    git: "https://github.com/takos-inc/takos-forms.git",
    path: "deploy/takoform-edge-v2",
    ref: "28ac5f610cdca58631f8091ca2d833f63c3fbdaa",
    releaseTag: "v0.2.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "forms", "surveys", "webhooks", "mcp"],
      suggestedName: "takos-forms",
      name: t("Takos Forms", "Takos Forms"),
      description: t(
        "公開共有フォーム・ハニーポット＆レート制限・CSV/JSON エクスポート・SSRF 対策済み Webhook・Streamable-HTTP MCP を備えた Pure-Edge フォームビルダー＆回答収集アプリです。",
        "A pure-edge form builder and submission collector with public shareable links, honeypot and rate-limit protection, CSV/JSON export, SSRF-safe webhooks, and a Streamable-HTTP MCP server.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-rss",
    git: "https://github.com/takos-inc/takos-rss.git",
    path: "deploy/takoform-edge-v2",
    ref: "6d323fd12f649649ce8486b01678142c8e8fb117",
    releaseTag: "v0.2.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "rss", "atom", "reader", "digest", "mcp"],
      suggestedName: "takos-rss",
      name: t("Takos RSS", "Takos RSS"),
      description: t(
        "RSS 2.0 / Atom 1.0 対応のセルフホスト型 Pure-Edge フィードリーダー。SQLite FTS5 全文検索・XSS 安全レンダリング・AI ダイジェスト MCP・オプトイン定期同期（既定アイドル課金ゼロ）を備えています。",
        "A pure-edge self-hosted RSS 2.0 and Atom 1.0 feed reader with SQLite FTS5 search, XSS-safe rendering, AI digest MCP tools, and opt-in background sync ($0 idle cost by default).",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-analytics",
    git: "https://github.com/takos-inc/takos-analytics.git",
    path: "deploy/takoform-edge-v2",
    ref: "ad3edba32c73d20ea1e29b0143657e61c3ac9f13",
    releaseTag: "v0.2.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "analytics", "privacy", "web-analytics", "mcp"],
      suggestedName: "takos-analytics",
      name: t("Takos Analytics", "Takos Analytics"),
      description: t(
        "Cookie 不使用・日次ローテーション暗号ソルト・2 KB 未満の軽量スクリプト・モノクロダッシュボード・CSV/JSON エクスポート・Streamable-HTTP MCP を備えたプライバシー重視の Pure-Edge Web アナリティクスです。",
        "A cookie-less, privacy-first pure-edge web analytics service with daily rotating cryptographic salts, a < 2 KB embeddable tracker script, a calm monochrome owner dashboard, formula-safe CSV/JSON export, and a Streamable-HTTP MCP server.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "scalar-api",
    git: "https://github.com/takos-inc/scalar-api.git",
    path: "deploy/takoform-edge-v2",
    ref: "77748f7e188314ea4b0339f0abfdcfcbd2c35f55",
    releaseTag: "v2.0.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "openapi", "api", "rest", "documentation"],
      suggestedName: "scalar-api",
      name: t("Scalar API", "Scalar API"),
      description: t(
        "OpenAPI 3.1 / 3.0 や Swagger 仕様書を貼り付け・読み込みして、美しい API リファレンス表示とインタラクティブなリクエスト検証を行えるブラウザ完結型クライアントです。",
        "A self-contained OpenAPI & REST API reference viewer and interactive test client powered by Scalar, supporting YAML/JSON spec editing, multiple themes, and zero external CDN calls.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "graphiql",
    git: "https://github.com/takos-inc/graphiql.git",
    path: "deploy/takoform-edge-v2",
    ref: "7977e7443939f8c2f9fcec6037f8959a04c96aa4",
    releaseTag: "v2.0.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "graphql", "api", "ide", "query"],
      suggestedName: "graphiql",
      name: t("GraphiQL", "GraphiQL"),
      description: t(
        "GraphQL クエリの補完・実行、変数・カスタムヘッダー設定、ドキュメントエクスプローラーを備えたオープンソースの GraphQL IDE です。オフライン練習用スキーマと任意の外部エンドポイント接続に対応します。",
        "The official open-source GraphQL IDE with query autocomplete, variables and HTTP headers editors, schema documentation explorer, built-in offline demo schema, and configurable live endpoint URL.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "diff-studio",
    git: "https://github.com/takos-inc/diff-studio.git",
    path: "deploy/takoform-edge-v2",
    ref: "74db0dbfb657f03ff883d01ba15c5f370389a574",
    releaseTag: "v2.0.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "diff", "git", "patch", "utilities"],
      suggestedName: "diff-studio",
      name: t("Diff Studio", "Diff Studio"),
      description: t(
        "2つのテキストのリアルタイム比較と、git diff / .patch ファイルの複数ファイル差分表示をブラウザ内で完結できる高機能 Diff ビューアです。Side-by-Side / Unified 切替やダーク・ライトテーマに対応します。",
        "A rich offline side-by-side and unified diff viewer powered by diff2html and jsdiff, supporting live text-vs-text comparison and multi-file git diff / .patch inspection with dark and light themes.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "nomnoml",
    git: "https://github.com/takos-inc/nomnoml.git",
    path: "deploy/takoform-edge-v2",
    ref: "8e452e3e3155e2ec2892d9a53d2dbe394a94f9f2",
    releaseTag: "v2.0.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "diagrams", "uml", "architecture", "editor"],
      suggestedName: "nomnoml",
      name: t("nomnoml", "nomnoml"),
      description: t(
        "シンプルなテキスト記法から UML クラス図やアーキテクチャ図を高速に描画できるブラウザ完結型ダイアグラムエディタです。SVG・PNG 出力や複数ファイル管理にも対応します。",
        "A fast browser-based UML and architecture diagram editor that renders sassy diagrams from concise plain-text syntax with instant live preview and SVG/PNG export.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "reveal-studio",
    git: "https://github.com/takos-inc/reveal-studio.git",
    path: "deploy/takoform-edge-v2",
    ref: "43d3bfa59132847afb5cf694f29780e18c184d7f",
    releaseTag: "v2.0.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "presentation", "slides", "markdown", "revealjs"],
      suggestedName: "reveal-studio",
      name: t("Reveal Studio", "Reveal Studio"),
      description: t(
        "Markdown でスライドを作成し、Reveal.js のライブプレビュー・スピーカーノート・フルスクリーン発表・単一 HTML 書き出しまでブラウザ内で完結できるプレゼンテーションスタジオです。",
        "A self-contained Markdown slide deck editor powered by Reveal.js with live slide preview, speaker notes, offline themes, fullscreen presenter mode, and standalone HTML export.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "markmap",
    git: "https://github.com/takos-inc/markmap.git",
    path: "deploy/takoform-edge-v2",
    ref: "392be11b00dc788e65e914a940ee65437531c1cd",
    releaseTag: "v2.0.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "productivity",
      tags: ["productivity", "mindmap", "markdown", "diagrams", "notes"],
      suggestedName: "markmap",
      name: t("Markmap", "Markmap"),
      description: t(
        "Markdown をリアルタイムでズーム・折りたたみ可能なインタラクティブ SVG マインドマップに変換できるオープンソースエディタです。テンプレートや SVG / HTML 書き出しに対応します。",
        "An open-source Markdown-to-mindmap editor powered by markmap/markmap with live split-pane editing, zoomable interactive SVG trees, branch folding, and standalone SVG/HTML export.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "css-grid-studio",
    git: "https://github.com/takos-inc/css-grid-studio.git",
    path: "deploy/takoform-edge-v2",
    ref: "29a8872c0a37495e4c6bc29842dbf3d7134885ec",
    releaseTag: "v2.0.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "design",
      tags: ["design", "css", "grid", "layout", "tailwind", "web"],
      suggestedName: "css-grid-studio",
      name: t("CSS Grid Studio", "CSS Grid Studio"),
      description: t(
        "ドラッグ操作で直感的に CSS Grid レイアウトを設計し、CSS・Tailwind CSS・HTML コードを即時生成できるオープンソースのビジュアルグリッドエディタです。",
        "An open-source visual CSS Grid layout generator based on sdras/cssgridgenerator with click-and-drag region drawing, editable track sizing, presets, and instant CSS Grid & Tailwind CSS export.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "gltf-viewer",
    git: "https://github.com/takos-inc/gltf-viewer.git",
    path: "deploy/takoform-edge-v2",
    ref: "64e2d32e4dac4628c8933cbab6680116f35ae913",
    releaseTag: "v2.0.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "design",
      tags: ["design", "3d", "gltf", "glb", "threejs", "webgl"],
      suggestedName: "gltf-viewer",
      name: t("glTF Viewer", "glTF Viewer"),
      description: t(
        "ブラウザ上で .glb / .gltf 3D モデルをドラッグ＆ドロップして確認・検査できるオープンソースビューアです。ワイヤーフレーム表示、スタジオ照明、アニメーション再生、シーングラフ統計に対応します。",
        "An open-source offline 3D glTF / GLB model viewer and inspector powered by Three.js and inspired by donmccurdy/three-gltf-viewer, with local Draco decoding, lighting rigs, wireframe inspection, animation controls, and scene statistics.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "font-inspector",
    git: "https://github.com/takos-inc/font-inspector.git",
    path: "deploy/takoform-edge-v2",
    ref: "ce7735ac3bb85c0731b1e5d5ad8f8380890a952f",
    releaseTag: "v2.0.0",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "design",
      tags: ["design", "typography", "fonts", "opentype", "glyphs", "svg"],
      suggestedName: "font-inspector",
      name: t("Font Inspector", "Font Inspector"),
      description: t(
        "OpenType / TrueType / WOFF フォントのグリフ構造、ベジェ制御点、メトリクス、カーニング、SFNT テーブルをブラウザ上で検査・SVG 書き出しできるオープンソースツールです。",
        "An open-source OpenType, TrueType, and WOFF font & glyph inspector powered by opentype.js, featuring Bezier control-point anatomy, metric guides, kerning inspection, SFNT tables, and live type waterfalls.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "oklch-studio",
    git: "https://github.com/takos-inc/oklch-studio.git",
    path: "deploy/takoform-edge-v2",
    ref: "f5470be4c6e945fa9a4bfaa1ad241c9f157a8ef5",
    releaseTag: "v2.0.1",
    availability: "visible",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "design",
      tags: [
        "design",
        "color",
        "oklch",
        "palette",
        "contrast",
        "accessibility",
      ],
      suggestedName: "oklch-studio",
      name: t("OKLCH Studio", "OKLCH Studio"),
      description: t(
        "OKLCH・Display P3 の広色域ガマットマップ上で知覚的に均一なカラーパレットを生成し、WCAG 2.1 と APCA コントラスト比を検証して CSS / Tailwind / JSON トークンへ書き出せるオープンソーススタジオです。",
        "An open-source OKLCH & Display P3 color palette generator and WCAG 2.1 / APCA contrast studio powered by colorjs.io, with 2D gamut visualization, 11-step perceptual scales, and CSS/Tailwind/JSON token export.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-git",
    git: "https://github.com/takos-inc/takos-git.git",
    path: "deploy/takoform-edge-v2",
    ref: "9b618e3a5db9aefa8d6415126af2bc70f0e3aa3b",
    releaseTag: "v0.8.2",
    availability: "visible",
    display: {
      kind: "storage",
      surface: "service",
      provider: "edge",
      category: "developer",
      tags: ["developer", "git", "source", "mcp"],
      suggestedName: "git",
      name: t("Takos Git", "Takos Git"),
      description: t(
        "Git Smart HTTP・コードブラウザ・Issue・PR・リリース・Webhook・MCP を備えた、Pure-Edge 構成で動くセルフホスト可能な Git ホスティングサービスです。",
        "A pure-edge collaborative Git hosting service with Git Smart HTTP, code browser, issues, pull requests, releases, webhooks, and a Streamable HTTP MCP server.",
      ),
      badge: edgeBadge,
    },
  },
  {
    scope: "tako",
    slug: "takos-computer",
    git: "https://github.com/takos-inc/takos-computer.git",
    path: "deploy/takoform-edge-v2",
    ref: "8113dd84ad1743e95ec30193dc9bc52d9efbea6b",
    releaseTag: "v2.2.1",
    availability: "in_development",
    display: {
      kind: "worker",
      surface: "service",
      provider: "edge",
      category: "tools",
      tags: ["tools", "agent", "sandbox", "mcp", "container"],
      suggestedName: "takos-computer",
      name: t("Takos Computer", "Takos Computer"),
      description: t(
        "Container/2.0.0 上で scale-to-zero 動作する、AI エージェント向けの Linux サンドボックス実行環境と MCP サーバです。",
        "A scale-to-zero Linux sandbox execution environment and Streamable HTTP MCP server for AI agents targeting Takoform Edge Container/2.0.0.",
      ),
      badge: t("開発中", "In development"),
    },
  },
];

export function rawGithubUrl(source: OfficialSource, filePath: string): string {
  const url = new URL(source.git);
  const parts = url.pathname
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "")
    .split("/")
    .filter(Boolean);
  if (url.hostname !== "github.com" || parts.length < 2) {
    throw new Error(`unsupported official git URL: ${source.git}`);
  }
  if (!isImmutableGitRef(source.ref)) {
    throw new Error(
      `official source ${source.scope}/${source.slug} must pin an immutable git ref (got ${JSON.stringify(source.ref)})`,
    );
  }
  return `https://raw.githubusercontent.com/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}/${encodeURIComponent(source.ref)}/${filePath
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
    source: { git: source.git, ref: source.ref },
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
          ? `status=CASE WHEN listings.status IN ('hidden', 'hidden_in_development', 'moderated_hidden', 'moderated_hidden_in_development') THEN listings.status ELSE excluded.status END`
          : `${sqlColOf(f)}=excluded.${sqlColOf(f)}`,
      );
    out.push(
      `INSERT INTO listings (${cols.join(", ")}) VALUES (${vals.join(", ")})\n` +
        `ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")};`,
    );
  }

  console.log(out.join("\n\n"));
}
