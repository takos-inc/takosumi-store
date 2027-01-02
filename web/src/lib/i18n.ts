import type { LocalizedText } from "../../../spec/listing.ts";
import type { Locale, ListSort } from "../../../spec/api.ts";
import type { ListingKind } from "../../../spec/listing.ts";

export function pick(text: LocalizedText, locale: Locale): string {
  return (locale === "ja" ? text.ja : text.en) || text.en || text.ja;
}

type Dict = Record<Locale, string>;
const S = {
  appName: { ja: "Takosumi Store", en: "Takosumi Store" },
  storeSubtitle: {
    ja: "複数のストアからアプリを探し、Takosumi で導入条件を確認できます。",
    en: "Discover apps across stores and check compatibility in Takosumi.",
  },
  skipToContent: { ja: "本文へスキップ", en: "Skip to content" },
  primaryNav: { ja: "主なメニュー", en: "Primary navigation" },
  tagFilters: { ja: "タグで絞り込み", en: "Filter by tag" },
  searchPlaceholder: {
    ja: "アプリ名・説明・タグで検索…",
    en: "Search apps, descriptions, or tags…",
  },
  searchLabel: { ja: "アプリを検索", en: "Search apps" },
  clearSearch: { ja: "検索をクリア", en: "Clear search" },
  resetFilters: { ja: "絞り込みを解除", en: "Clear filters" },
  sortLabel: { ja: "並び順", en: "Sort order" },
  sortUpdated: { ja: "更新順", en: "Recently updated" },
  sortName: { ja: "名前順", en: "Name" },
  resultsCount: { ja: "件表示", en: "shown" },
  all: { ja: "すべて", en: "All" },
  apps: { ja: "アプリ", en: "Apps" },
  allApps: { ja: "すべてのアプリ", en: "All apps" },
  recentlyAdded: { ja: "新着・更新", en: "Recently updated" },
  loadMore: { ja: "もっと見る", en: "Load more" },
  loadMoreMatches: {
    ja: "さらに読み込んで検索",
    en: "Load more to search",
  },
  partialResultsHint: {
    ja: "読み込み済みのアプリから表示しています。",
    en: "Showing matches from loaded apps so far.",
  },
  loadMoreFailed: {
    ja: "続きを読み込めませんでした。",
    en: "Couldn’t load more apps.",
  },
  loading: { ja: "読み込み中…", en: "Loading…" },
  noResults: {
    ja: "該当するアプリがありません",
    en: "No matching apps",
  },
  noResultsHint: {
    ja: "検索語やタグを変えて探してみてください。",
    en: "Try a different search term or tag.",
  },
  errorTitle: { ja: "読み込めませんでした", en: "Couldn’t load" },
  errorHint: {
    ja: "接続を確認して、もう一度お試しください。",
    en: "Check your connection and try again.",
  },
  retry: { ja: "再試行", en: "Retry" },
  back: { ja: "戻る", en: "Back" },
  // detail
  about: { ja: "概要", en: "About" },
  developer: { ja: "提供", en: "Developer" },
  source: { ja: "ソース", en: "Source" },
  modulePath: { ja: "モジュール", en: "Module" },
  updatedAt: { ja: "更新日", en: "Updated" },
  openRepo: { ja: "リポジトリを開く", en: "Open repository" },
  alsoOnStores: {
    ja: "他のストアにもあります",
    en: "Also on other stores",
  },
  // install
  install: { ja: "追加", en: "Add" },
  openInTakos: {
    ja: "保存先で確認",
    en: "Open saved destination",
  },
  openDefaultTakosumi: {
    ja: "標準の Takosumi",
    en: "Standard Takosumi",
  },
  savedTarget: { ja: "保存済みの導入先", en: "Saved destination" },
  copySavedLink: {
    ja: "保存先のリンクをコピー",
    en: "Copy saved destination link",
  },
  onceHint: {
    ja: "保存した URL を開きます。接続先を確認してください。標準の Takosumi を開いても保存先は変わりません。",
    en: "Opens the saved URL. Check that you trust the destination. Opening standard Takosumi does not change it.",
  },
  openInTakosumi: { ja: "Takosumi で確認", en: "Open Takosumi" },
  openInStaging: {
    ja: "Takosumi ステージングで確認",
    en: "Open Takosumi staging",
  },
  edgeModuleHint: {
    ja: "この設定には Takoform Edge 対応の接続が必要です。Takosumi で追加できます。",
    en: "This configuration needs a Takoform Edge connection. You can add one in Takosumi.",
  },
  compatibilityHint: {
    ja: "このストアでは接続先の対応状況は未確認です。Takosumi でアプリのバージョンと利用できる接続を確認してください。",
    en: "This store has not verified your environment. Check the app version and available connections in Takosumi.",
  },
  installHint: {
    ja: "移動先で設定と実行内容を確認できます。",
    en: "Review the settings and planned changes in Takosumi before installing.",
  },
  installTarget: { ja: "移動先", en: "Opens in" },
  whereInstall: {
    ja: "セルフホスト Takosumi の URL（任意）",
    en: "Custom self-hosted Takosumi URL (optional)",
  },
  customOriginHint: {
    ja: "入力した URL を開きます。信頼できる Takosumi の接続先か確認してください。",
    en: "This opens the URL you enter. Make sure you trust that Takosumi destination.",
  },
  useDefaultTakosumi: {
    ja: "標準の Takosumi に戻す",
    en: "Use default Takosumi",
  },
  takosOriginPlaceholder: {
    ja: "https://takosumi.example.com",
    en: "https://takosumi.example.com",
  },
  inDevelopment: { ja: "開発中", en: "In development" },
  inDevelopmentHint: {
    ja: "このアプリは現在開発中のため、ストアからのインストールは無効化されています。リポジトリで詳細を確認できます。",
    en: "This app is currently in development, so installation from the store is disabled. You can inspect its progress in the repository.",
  },
  invalidOriginError: {
    ja: "https:// または http:// から始まる有効な URL を入力してください。",
    en: "Enter a valid URL starting with https:// or http://.",
  },
  change: { ja: "変更", en: "Change" },
  cancel: { ja: "キャンセル", en: "Cancel" },
  save: { ja: "保存", en: "Save" },
  copyLink: { ja: "リンクをコピー", en: "Copy link" },
  copyCode: { ja: "コピー", en: "Copy" },
  copyCodeLabel: { ja: "コードをコピー", en: "Copy code" },
  copyGitUrl: { ja: "Git URL をコピー", en: "Copy Git URL" },
  copied: { ja: "コピーしました", en: "Copied" },
  copyFailed: {
    ja: "クリップボードにコピーできませんでした",
    en: "Could not copy to clipboard",
  },
  scrollPrev: { ja: "前へスクロール", en: "Scroll previous" },
  scrollNext: { ja: "次へスクロール", en: "Scroll next" },
  // account / publish
  servers: { ja: "ストアサーバー", en: "Store servers" },
  signIn: { ja: "ログイン", en: "Sign in" },
  signOut: { ja: "ログアウト", en: "Sign out" },
  signInRemains: {
    ja: "このストアからログアウトしました。ログインに使うサービスには、まだログインしたままの場合があります。",
    en: "You are signed out of this store. You may still be signed in to the service that you sign in with.",
  },
  publish: { ja: "公開", en: "Publish" },
  publishApp: { ja: "リポジトリを共有", en: "Share repository" },
  publishAction: { ja: "共有する", en: "Share" },
  gitUrl: { ja: "Git URL", en: "Git URL" },
  displayName: { ja: "名前", en: "Name" },
  displayNamePlaceholder: { ja: "（repo 名から自動）", en: "(auto from repo)" },
  logoUrl: { ja: "ロゴ画像 URL", en: "Logo image URL" },
  advanced: { ja: "詳細設定", en: "Advanced" },
  kindField: { ja: "種別", en: "Kind" },
  tagsField: { ja: "タグ", en: "Tags" },
  tagsHint: {
    ja: "Enter かカンマで追加。自由に付けられます。",
    en: "Press Enter or comma to add. Free-form.",
  },
  tagsLimitReached: {
    ja: "タグは最大 8 件まで追加できます。",
    en: "Up to 8 tags maximum.",
  },
  tagsNonAsciiHint: {
    ja: "タグは半角英数字（a-z, 0-9）で入力してください。",
    en: "Tags use ASCII letters and numbers (a–z, 0–9).",
  },
  tagsDuplicateHint: {
    ja: "そのタグはすでに追加されています。",
    en: "That tag is already added.",
  },
  tagsPlaceholder: {
    ja: "例: social, activitypub",
    en: "e.g. social, activitypub",
  },
  removeTag: { ja: "タグを削除", en: "Remove tag" },
  descriptionField: { ja: "説明", en: "Description" },
  scopeSubtitle: {
    ja: "この発行者が共有したリポジトリ",
    en: "Repositories shared by this publisher",
  },
  scopeCountSingle: { ja: "1 件のリポジトリ", en: "1 repository" },
  scopeCountPlural: { ja: "件のリポジトリ", en: "repositories" },
  scopeEmpty: {
    ja: "このスコープにリポジトリはありません",
    en: "No repositories in this scope",
  },
  livePreview: { ja: "カード表示プレビュー", en: "Listing card preview" },
  previewFallbackName: { ja: "アプリ名", en: "App name" },
  previewFallbackDesc: {
    ja: "説明文を入力するとここに表示されます。",
    en: "Your description will appear here.",
  },
  gitUrlRequired: {
    ja: "Git リポジトリの URL を入力してください。",
    en: "Enter a Git repository URL.",
  },
  gitUrlInvalid: {
    ja: "https:// から始まる公開 Git リポジトリ URL を入力してください（クエリや # は使えません）。",
    en: "Enter a valid public HTTPS Git URL starting with https:// (no query or fragment).",
  },
  logoUrlInvalid: {
    ja: "ロゴ画像は https:// から始まる有効な URL を入力してください。",
    en: "Enter a valid HTTPS image URL starting with https://.",
  },
  slugInvalid: {
    ja: "スラッグは半角小文字英数字とハイフン（1〜48文字）で入力してください。",
    en: "Use lowercase letters, numbers, and hyphens (1–48 characters).",
  },
  slugRequiredAscii: {
    ja: "名前やリポジトリ名に半角英数字が含まれないため、スラッグを半角小文字英数字で入力してください。",
    en: "Enter a lowercase ASCII slug when the name and repository have no ASCII letters.",
  },
  nameTooLong: {
    ja: "名前は 120 文字以内で入力してください。",
    en: "Name must be 120 characters or fewer.",
  },
  descriptionTooLong: {
    ja: "説明は 2000 文字以内で入力してください。",
    en: "Description must be 2000 characters or fewer.",
  },
  bilingualHeading: {
    ja: "英語表示（任意）",
    en: "Japanese localization (optional)",
  },
  bilingualHint: {
    ja: "空欄のままにすると、日本語の入力内容が英語表示にも使われます。",
    en: "Leave blank to use your English text for Japanese visitors as well.",
  },
  altNameField: {
    ja: "英語の名前",
    en: "Japanese name",
  },
  altDescriptionField: {
    ja: "英語の説明",
    en: "Japanese description",
  },
  handleRequired: {
    ja: "ハンドルを入力してください。",
    en: "Enter a handle.",
  },
  handleInvalid: {
    ja: "ハンドルは半角英数字で始まり、2〜32文字（英数字・ハイフン・アンダースコア）で入力してください。",
    en: "Start with a letter or number and use 2–32 lowercase letters, numbers, hyphens, or underscores.",
  },
  handleReserved: {
    ja: "このハンドルは予約されているため使用できません。",
    en: "That handle is reserved and cannot be used.",
  },
  handleHint: {
    ja: "公開 URL のスコープ（handle/slug）になります。半角英数字・ハイフン・アンダースコア（2〜32文字）。",
    en: "Becomes your public scope in URLs (handle/slug). 2–32 letters, numbers, hyphens, or underscores.",
  },
  slug: { ja: "スラッグ（URL 名・任意）", en: "Slug (URL name, optional)" },
  slugPlaceholder: { ja: "名前から自動生成", en: "auto from the name" },
  publicId: { ja: "公開 ID", en: "Public id" },
  publicIdHint: {
    ja: "スコープはあなたのハンドルです。URL は scope/slug になります。",
    en: "The scope is your handle. The URL will be scope/slug.",
  },
  publicIdLockedHint: {
    ja: "公開 ID（scope/slug）は公開後に変更できません。",
    en: "The public ID (scope/slug) cannot be changed after publishing.",
  },
  networkError: {
    ja: "通信エラーが発生しました。接続を確認して、もう一度お試しください。",
    en: "Network error. Check your connection and try again.",
  },
  quota: { ja: "公開枠", en: "Listing quota" },
  quotaReached: {
    ja: "公開枠の上限に達しました",
    en: "You've reached your listing quota",
  },
  setHandle: { ja: "ハンドルを設定", en: "Set a handle" },
  handlePlaceholder: { ja: "ハンドル名", en: "handle" },
  close: { ja: "閉じる", en: "Close" },
  // manage / publisher dashboard
  manage: { ja: "管理", en: "Manage" },
  myListings: { ja: "共有中のリポジトリ", en: "Your shared repositories" },
  manageSubtitle: {
    ja: "共有したリポジトリの表示情報・公開状態・削除を管理できます。",
    en: "Edit display information, visibility, or delete repositories you've shared.",
  },
  noListings: {
    ja: "まだリポジトリを共有していません。",
    en: "You haven't shared any repositories yet.",
  },
  publishFirst: {
    ja: "最初のリポジトリを共有",
    en: "Share your first repository",
  },
  edit: { ja: "編集", en: "Edit" },
  editApp: { ja: "リポジトリ表示を編集", en: "Edit repository listing" },
  updateAction: { ja: "更新する", en: "Save changes" },
  refreshVersion: { ja: "最新コミットに更新", en: "Update to latest commit" },
  refreshing: { ja: "更新中…", en: "Updating…" },
  unpublishing: { ja: "非公開にしています…", en: "Unpublishing…" },
  republishing: { ja: "公開しています…", en: "Republishing…" },
  deleting: { ja: "削除中…", en: "Deleting…" },
  refreshed: { ja: "更新しました", en: "Updated" },
  unpublished: { ja: "非公開にしました", en: "Unlisted" },
  republished: { ja: "公開しました", en: "Published" },
  deleted: { ja: "削除しました", en: "Deleted" },
  unpublish: { ja: "非公開にする", en: "Unpublish" },
  republish: { ja: "公開する", en: "Republish" },
  deleteAction: { ja: "削除", en: "Delete" },
  confirmDeleteTitle: {
    ja: "リポジトリ表示を削除しますか？",
    en: "Delete repository listing?",
  },
  confirmDelete: {
    ja: "このリポジトリ表示を完全に削除します。よろしいですか？",
    en: "Permanently delete this repository listing. Are you sure?",
  },
  statusVisible: { ja: "公開中", en: "Public" },
  statusHidden: { ja: "非公開", en: "Unlisted" },
  statusModerated: {
    ja: "モデレーションにより非公開",
    en: "Hidden by moderation",
  },
  moderatedLockedHint: {
    ja: "モデレーションにより非公開のため、編集・再公開・削除はできません。",
    en: "Hidden by a moderator. Editing, republishing, and deleting are disabled.",
  },
  version: { ja: "バージョン", en: "Version" },
  readme: { ja: "README", en: "README" },
  readmeFrom: { ja: "リポジトリの README", en: "From the repository README" },
  actionFailed: { ja: "操作に失敗しました", en: "That action failed" },
  // theme selector (menu + legacy target labels)
  themeLabel: { ja: "テーマ設定", en: "Theme" },
  themeMenuLabel: { ja: "テーマを変更", en: "Change theme" },
  themeSystem: { ja: "システム設定", en: "System" },
  themeLight: { ja: "ライト", en: "Light" },
  themeDark: { ja: "ダーク", en: "Dark" },
  switchToLight: {
    ja: "ライトモードに切り替え",
    en: "Switch to light mode",
  },
  switchToDark: {
    ja: "ダークモードに切り替え",
    en: "Switch to dark mode",
  },
  // language switcher (label is shown in the *target* language)
  switchLanguage: { ja: "English", en: "日本語" },
  switchLanguageLabel: {
    ja: "Switch language to English",
    en: "表示言語を日本語に切り替え",
  },
  // not found / empty catalog / signed-out notices
  notFoundTitle: {
    ja: "ページが見つかりません",
    en: "Page not found",
  },
  notFoundHint: {
    ja: "URL が間違っているか、ページが移動・削除された可能性があります。",
    en: "The URL may be wrong, or the page was moved or removed.",
  },
  listingNotFoundTitle: {
    ja: "アプリが見つかりません",
    en: "App not found",
  },
  listingNotFoundHint: {
    ja: "非公開・削除されたか、URL が間違っている可能性があります。",
    en: "It may have been unlisted or removed, or the URL is wrong.",
  },
  editNotFoundTitle: {
    ja: "編集対象のリポジトリが見つかりません",
    en: "Repository listing not found",
  },
  editNotFoundHint: {
    ja: "削除されたか、このアカウントで管理できないリポジトリです。",
    en: "It may have been deleted or doesn’t belong to this account.",
  },
  backToManage: { ja: "管理一覧へ戻る", en: "Back to Manage" },
  browseCatalog: { ja: "アプリ一覧へ", en: "Browse apps" },
  emptyCatalogTitle: {
    ja: "まだアプリが公開されていません",
    en: "No apps published yet",
  },
  emptyCatalogHint: {
    ja: "リポジトリが共有されると、ここに表示されます。",
    en: "Shared repositories will appear here.",
  },
  signInToPublish: {
    ja: "リポジトリを共有するには、Takosumi Accounts でログインしてください。",
    en: "Sign in with Takosumi Accounts to share a repository.",
  },
  signInAgainToPublish: {
    ja: "もう一度ログインしてください。まだ何も送信されていません。入力した内容は、ログインした後も残ります。",
    en: "Sign in again. Nothing has been sent yet, and what you entered will still be here.",
  },
  signInAgainToManage: {
    ja: "もう一度ログインしてください。",
    en: "Sign in again.",
  },
  signInToManage: {
    ja: "共有したリポジトリを管理するには、Takosumi Accounts でログインしてください。",
    en: "Sign in with Takosumi Accounts to manage your shared repositories.",
  },
  readOnlyPublish: {
    ja: "このストアは現在 読み取り専用です（公開は無効）。",
    en: "This store is currently read-only (publishing disabled).",
  },
  readOnly: {
    ja: "このストアは現在 読み取り専用です。",
    en: "This store is currently read-only.",
  },
  // footer & moderation report
  footerNav: { ja: "フッターリンク", en: "Footer links" },
  footerTerms: { ja: "利用規約", en: "Terms" },
  footerPrivacy: { ja: "プライバシーポリシー", en: "Privacy" },
  footerSupport: { ja: "サポート", en: "Support" },
  reportListing: { ja: "このアプリを報告", en: "Report this app" },
  reportListingTitle: { ja: "問題を報告", en: "Report an issue" },
  reportReasonLabel: { ja: "報告内容", en: "Reason" },
  reportReasonPlaceholder: {
    ja: "壊れたリポジトリ、スパム、不正利用などの詳細を入力してください。",
    en: "Describe the issue (broken repository, spam, abuse, or security concern).",
  },
  reportReasonRequired: {
    ja: "報告内容を入力してください。",
    en: "Please enter a reason for your report.",
  },
  reportReasonTooLong: {
    ja: "報告内容は 1000 文字以内で入力してください。",
    en: "Report reason must be 1000 characters or fewer.",
  },
  reportSubmit: { ja: "報告を送信", en: "Submit report" },
  reportSubmitting: { ja: "送信中…", en: "Submitting…" },
  reportSubmitted: {
    ja: "ご報告ありがとうございます。内容を確認します。",
    en: "Thank you for reporting. We will review this listing.",
  },
  reportDeduplicated: {
    ja: "同じ内容の報告はすでに受け付けています。",
    en: "We have already received this report.",
  },
  reportRateLimited: {
    ja: "報告の送信上限に達しました。しばらく経ってから再度お試しください。",
    en: "You have reached the report rate limit. Please try again later.",
  },
  reportUnavailable: {
    ja: "現在、報告機能を利用できません。サポートからご連絡ください。",
    en: "Reporting is currently unavailable. Please contact Support.",
  },
  reportFailed: {
    ja: "報告を送信できませんでした。時間をおいて再度お試しください。",
    en: "Couldn’t submit the report. Please try again.",
  },
} satisfies Record<string, Dict>;

export type StringKey = keyof typeof S;
export function t(key: StringKey, locale: Locale): string {
  return S[key][locale];
}

export const SORTS: readonly ListSort[] = ["updated", "name"];

/** Human label for a listing kind. */
export function kindLabel(kind: ListingKind, locale: Locale): string {
  const map: Record<ListingKind, Dict> = {
    worker: { ja: "Webアプリ", en: "Web app" },
    site: { ja: "Webサイト", en: "Website" },
    storage: { ja: "ストレージ", en: "Storage" },
  };
  return map[kind][locale];
}

/** Human label for a (free-string) store category facet. */
const CATEGORY_LABELS: Record<string, Dict> = {
  workspace: { ja: "ワークスペース", en: "Workspace" },
  social: { ja: "ソーシャル", en: "Social" },
  community: { ja: "コミュニティ", en: "Community" },
  productivity: { ja: "仕事効率化", en: "Productivity" },
  tools: { ja: "ツール", en: "Tools" },
  storage: { ja: "ストレージ", en: "Storage" },
  starter: { ja: "スターター", en: "Starter" },
  personal: { ja: "パーソナル", en: "Personal" },
  developer: { ja: "開発者向け", en: "Developer" },
  design: { ja: "デザイン", en: "Design" },
  security: { ja: "セキュリティ", en: "Security" },
  media: { ja: "メディア", en: "Media" },
};
export function categoryLabel(category: string, locale: Locale): string {
  const found = CATEGORY_LABELS[category.toLowerCase()];
  if (found) return found[locale];
  return category.charAt(0).toUpperCase() + category.slice(1);
}

const TAG_PROPER_NAMES: Readonly<Record<string, string>> = {
  "3d": "3D",
  ai: "AI",
  activitypub: "ActivityPub",
  api: "API",
  cli: "CLI",
  css: "CSS",
  dns: "DNS",
  git: "Git",
  glb: "GLB",
  gltf: "glTF",
  graphql: "GraphQL",
  http: "HTTP",
  icalendar: "iCalendar",
  ide: "IDE",
  kv: "KV",
  mcp: "MCP",
  ml: "ML",
  oidc: "OIDC",
  oklch: "OKLCH",
  onnx: "ONNX",
  openapi: "OpenAPI",
  opentype: "OpenType",
  oss: "OSS",
  pdf: "PDF",
  rest: "REST",
  revealjs: "Reveal.js",
  rss: "RSS",
  sns: "SNS",
  svg: "SVG",
  threejs: "Three.js",
  ui: "UI",
  uml: "UML",
  webgl: "WebGL",
};

/**
 * Human label for a free-form tag. Reuses the known-category labels, otherwise
 * turns "dev-tools" into "Dev Tools" while preserving common acronyms.
 */
export function tagLabel(tag: string, locale: Locale): string {
  const lower = tag.toLowerCase();
  const found = CATEGORY_LABELS[lower];
  if (found) return found[locale];
  if (TAG_PROPER_NAMES[lower]) return TAG_PROPER_NAMES[lower]!;
  return tag
    .split("-")
    .filter(Boolean)
    .map(
      (w) =>
        TAG_PROPER_NAMES[w.toLowerCase()] ??
        w.charAt(0).toUpperCase() + w.slice(1),
    )
    .join(" ");
}
