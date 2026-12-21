import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  onCleanup,
  Show,
  type Component,
} from "solid-js";
import { A, useParams } from "@solidjs/router";
import { agg, locale, syncListingDetailInCatalog } from "../appstate.ts";
import type { ListingV2 } from "../../../spec/v2/listing.ts";
import type { Locale } from "../../../spec/api.ts";
import { pick, t, tagLabel } from "../lib/i18n.ts";
import {
  fetchListingByScopeSlug,
  fetchListingReadme,
} from "../lib/tcs-client.ts";
import {
  createLiveDetailLoader,
  resolveDetailView,
  type LiveDetailResult,
} from "../lib/detail-freshness.ts";
import { homeBase } from "../lib/servers.ts";
import { renderMarkdown } from "../lib/markdown.ts";
import { setPageTitle } from "../lib/nav-history.ts";
import { safeRepoUrl } from "../lib/takos-origin.ts";
import {
  MAX_REPORT_REASON_CHARS,
  submitListingReport,
} from "../lib/moderation-client.ts";
import { BackLink } from "../components/BackLink.tsx";
import { IconTile } from "../components/IconTile.tsx";
import { InstallPanel } from "../components/InstallPanel.tsx";
import { EmptyState, ErrorState } from "../components/states.tsx";

function formatDate(iso: string | undefined, loc: Locale): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  try {
    return new Intl.DateTimeFormat(loc === "ja" ? "ja-JP" : "en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(new Date(ms));
  } catch {
    return iso.slice(0, 10);
  }
}

export const AppDetailPage: Component = () => {
  const params = useParams();
  const id = () => `${params.scope}/${params.slug}`;
  const fromFeed = () => agg().items.find((l) => l.id === id()) ?? null;

  // Always verify the listing against the live detail API (never trusting
  // only the in-memory catalog cache) so a hidden or `in_development` listing
  // never retains an active install CTA in an existing tab. Superseded or
  // unmounted requests are aborted and fenced by sequence number so stale
  // out-of-order responses cannot clobber or falsely evict catalog items.
  const detailLoader = createLiveDetailLoader({
    fetchDetail: (scope, slug, signal) =>
      fetchListingByScopeSlug(homeBase(), scope, slug, signal),
    onResolved: syncListingDetailInCatalog,
  });

  onCleanup(() => {
    detailLoader.abort();
  });

  const [fetched, { refetch }] = createResource(
    () => [params.scope, params.slug] as readonly [string, string],
    ([scope, slug]): Promise<LiveDetailResult> =>
      detailLoader.load(scope, slug),
  );

  // Re-verify when returning to an existing detail tab so moderation or
  // availability changes take effect without requiring a hard reload, while
  // avoiding duplicate overlapping fetches if one is already in flight.
  createEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState === "visible" && !fetched.loading) {
        void refetch();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    onCleanup(() => {
      document.removeEventListener("visibilitychange", onVisibility);
    });
  });

  const view = createMemo(() =>
    resolveDetailView({
      requestedId: id(),
      loading: fetched.loading,
      error: fetched.error,
      live: fetched.error ? null : (fetched() ?? null),
    }),
  );

  const listing = createMemo<ListingV2 | null>(() => view().listing);
  const seenOn = () => (listing() ? (fromFeed()?.seenOn ?? []) : []);
  const resolving = () => view().resolving;
  const fetchFailed = () => view().fetchFailed;
  const notFound = () => view().notFound;

  createEffect(() => {
    const l = listing();
    const loc = locale();
    const label = l
      ? pick(l.name, loc)
      : notFound()
        ? t("listingNotFoundTitle", loc)
        : fetchFailed()
          ? t("errorTitle", loc)
          : "";
    setPageTitle(
      label ? `${label} - ${t("appName", loc)}` : t("appName", loc),
      resolving(),
    );
  });

  // README from the source repo — registry-grade detail. Fetched lazily once
  // the listing resolves; absent READMEs simply omit the section.
  const [readme] = createResource(
    () =>
      listing()
        ? ([params.scope, params.slug] as readonly [string, string])
        : null,
    ([scope, slug]: readonly [string, string]) =>
      fetchListingReadme(homeBase(), scope, slug),
  );

  const [codeCopyStatus, setCodeCopyStatus] = createSignal("");
  const [gitCopyStatus, setGitCopyStatus] = createSignal<
    "" | "copied" | "failed"
  >("");
  const [reportOpen, setReportOpen] = createSignal(false);
  const [reportReason, setReportReason] = createSignal("");
  const [reportSubmitting, setReportSubmitting] = createSignal(false);
  const [reportFeedback, setReportFeedback] = createSignal<{
    kind: "ok" | "error";
    key:
      | "reportReasonRequired"
      | "reportReasonTooLong"
      | "reportSubmitted"
      | "reportDeduplicated"
      | "reportRateLimited"
      | "reportUnavailable"
      | "reportFailed";
  } | null>(null);
  let mdRef: HTMLDivElement | undefined;
  let reportInputRef: HTMLTextAreaElement | undefined;
  let reportTriggerRef: HTMLButtonElement | undefined;
  let gitCopyTimer: ReturnType<typeof setTimeout> | undefined;
  let pageDisposed = false;

  const clearGitCopyStatus = () => {
    if (gitCopyTimer !== undefined) {
      clearTimeout(gitCopyTimer);
      gitCopyTimer = undefined;
    }
    setGitCopyStatus("");
  };

  createEffect(() => {
    void id();
    clearGitCopyStatus();
    setReportOpen(false);
    setReportReason("");
    setReportSubmitting(false);
    setReportFeedback(null);
  });

  const openReportForm = () => {
    setReportFeedback(null);
    setReportOpen(true);
    queueMicrotask(() => reportInputRef?.focus());
  };

  const closeReportForm = () => {
    setReportOpen(false);
    setReportFeedback(null);
    queueMicrotask(() => reportTriggerRef?.focus());
  };

  const onSubmitReport = async (e: Event) => {
    e.preventDefault();
    const targetListing = listing();
    if (!targetListing || reportSubmitting()) return;
    const normalized = reportReason().trim().replace(/\s+/gu, " ");
    if (!normalized) {
      setReportFeedback({ kind: "error", key: "reportReasonRequired" });
      queueMicrotask(() => reportInputRef?.focus());
      return;
    }
    if (normalized.length > MAX_REPORT_REASON_CHARS) {
      setReportFeedback({ kind: "error", key: "reportReasonTooLong" });
      queueMicrotask(() => reportInputRef?.focus());
      return;
    }
    const targetId = targetListing.id;
    setReportSubmitting(true);
    setReportFeedback(null);
    try {
      const outcome = await submitListingReport(targetId, normalized);
      if (pageDisposed || id() !== targetId) return;
      if (outcome.ok) {
        setReportReason("");
        setReportOpen(false);
        setReportFeedback({
          kind: "ok",
          key: outcome.deduplicated ? "reportDeduplicated" : "reportSubmitted",
        });
        return;
      }
      if (outcome.reason === "rate_limited") {
        setReportFeedback({ kind: "error", key: "reportRateLimited" });
      } else if (outcome.reason === "unavailable") {
        setReportFeedback({ kind: "error", key: "reportUnavailable" });
      } else if (outcome.reason === "invalid") {
        setReportFeedback({ kind: "error", key: "reportReasonTooLong" });
      } else {
        setReportFeedback({ kind: "error", key: "reportFailed" });
      }
    } finally {
      if (!pageDisposed && id() === targetId) {
        setReportSubmitting(false);
      }
    }
  };

  onCleanup(() => {
    pageDisposed = true;
    if (gitCopyTimer !== undefined) clearTimeout(gitCopyTimer);
  });

  const copyGitUrl = async (gitUrl: string) => {
    const targetId = id();
    if (gitCopyTimer !== undefined) {
      clearTimeout(gitCopyTimer);
      gitCopyTimer = undefined;
    }
    try {
      await navigator.clipboard.writeText(gitUrl);
      if (pageDisposed || id() !== targetId) return;
      setGitCopyStatus("copied");
      gitCopyTimer = setTimeout(() => {
        gitCopyTimer = undefined;
        if (!pageDisposed && id() === targetId) setGitCopyStatus("");
      }, 2000);
    } catch {
      if (pageDisposed || id() !== targetId) return;
      setGitCopyStatus("failed");
      gitCopyTimer = setTimeout(() => {
        gitCopyTimer = undefined;
        if (!pageDisposed && id() === targetId) setGitCopyStatus("");
      }, 3000);
    }
  };

  // Enhance rendered README fenced code blocks with accessible copy buttons.
  createEffect(() => {
    const doc = readme();
    const loc = locale();
    const root = mdRef;
    setCodeCopyStatus("");
    if (!doc || !root) return;

    let disposed = false;
    const cleanups: (() => void)[] = [];
    const buttonTimers = new Map<
      HTMLButtonElement,
      ReturnType<typeof setTimeout>
    >();
    const pres = Array.from(
      root.querySelectorAll<HTMLPreElement>("pre.md-code"),
    );
    for (const pre of pres) {
      let wrap = pre.parentElement;
      if (!wrap || !wrap.classList.contains("md-code-block")) {
        wrap = document.createElement("div");
        wrap.className = "md-code-block";
        pre.parentNode?.insertBefore(wrap, pre);
        wrap.appendChild(pre);
      }
      wrap.querySelector(".md-code-head")?.remove();
      wrap.querySelector(".md-code-copy")?.remove();

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "md-code-copy";
      btn.textContent = t("copyCode", loc);
      btn.setAttribute("aria-label", t("copyCodeLabel", loc));

      const onClick = async () => {
        const text =
          pre.querySelector("code")?.textContent ?? pre.textContent ?? "";
        let ok = false;
        try {
          await navigator.clipboard.writeText(text);
          ok = true;
        } catch {
          ok = false;
        }
        if (disposed) return;
        if (ok) {
          btn.textContent = t("copied", loc);
          btn.dataset.copied = "true";
          setCodeCopyStatus(t("copied", loc));
        } else {
          btn.textContent = t("actionFailed", loc);
          delete btn.dataset.copied;
          setCodeCopyStatus(t("copyFailed", loc));
        }
        const existingTimer = buttonTimers.get(btn);
        if (existingTimer !== undefined) clearTimeout(existingTimer);
        const timer = setTimeout(() => {
          buttonTimers.delete(btn);
          if (disposed) return;
          btn.textContent = t("copyCode", loc);
          delete btn.dataset.copied;
          setCodeCopyStatus("");
        }, 2000);
        buttonTimers.set(btn, timer);
      };

      btn.addEventListener("click", onClick);
      const head = document.createElement("div");
      head.className = "md-code-head";
      const lang = pre.getAttribute("data-lang");
      if (lang) {
        const langEl = document.createElement("span");
        langEl.className = "md-code-lang mono";
        langEl.textContent = lang;
        head.appendChild(langEl);
      }
      head.appendChild(btn);
      wrap.insertBefore(head, pre);
      cleanups.push(() => {
        btn.removeEventListener("click", onClick);
      });
    }

    onCleanup(() => {
      disposed = true;
      for (const fn of cleanups) fn();
      for (const timer of buttonTimers.values()) clearTimeout(timer);
      buttonTimers.clear();
    });
  });

  return (
    <main id="main" tabIndex={-1} class="page detail">
      <div class="container container-narrow">
        <BackLink />

        <Show when={resolving()}>
          <div class="detail-skel" aria-busy="true">
            <span class="sr-only" role="status">
              {t("loading", locale())}
            </span>
            <div class="detail-hero" aria-hidden="true">
              <span class="icon-tile skel skel-icon-lg" />
              <div class="detail-hero-text detail-skel-hero">
                <span class="skel skel-line" style={{ width: "55%" }} />
                <span class="skel skel-line" style={{ width: "35%" }} />
              </div>
            </div>
            <div class="install-panel detail-skel-panel" aria-hidden="true">
              <span class="skel skel-line" style={{ width: "30%" }} />
              <span class="skel publish-skel-field" />
            </div>
          </div>
        </Show>

        <Show when={fetchFailed()}>
          <ErrorState
            heading
            title={t("errorTitle", locale())}
            message={t("errorHint", locale())}
            retryLabel={t("retry", locale())}
            onRetry={() => void refetch()}
          />
        </Show>

        <Show when={notFound()}>
          <EmptyState
            heading
            glyph="🧩"
            title={t("listingNotFoundTitle", locale())}
            message={t("listingNotFoundHint", locale())}
            action={
              <A href="/" class="btn btn-primary">
                {t("browseCatalog", locale())}
              </A>
            }
          />
        </Show>

        <Show when={listing()}>
          {(l) => (
            <>
              <header class="detail-hero">
                <IconTile
                  label={pick(l().name, locale())}
                  seed={l().id}
                  iconUrl={l().iconUrl}
                  size={88}
                />
                <div class="detail-hero-text">
                  <h1 class="detail-title">{pick(l().name, locale())}</h1>
                  <p class="detail-developer">
                    <A
                      href={`/${encodeURIComponent(l().scope)}`}
                      class="linklike"
                    >
                      {l().scope}
                    </A>
                    <span class="detail-id-sep">/</span>
                    {l().slug}
                  </p>
                  <Show
                    when={
                      l().badges?.includes("in_development") ||
                      (l().tags ?? []).length > 0
                    }
                  >
                    <div class="detail-chips">
                      <Show when={l().badges?.includes("in_development")}>
                        <span class="chip chip-dev">
                          {t("inDevelopment", locale())}
                        </span>
                      </Show>
                      <For each={l().tags ?? []}>
                        {(tg) => (
                          <A
                            href={`/?tag=${encodeURIComponent(tg)}`}
                            end
                            class="chip chip-solid chip-link"
                          >
                            {tagLabel(tg, locale())}
                          </A>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              </header>

              <InstallPanel
                listing={l()}
                locale={locale()}
                refreshing={fetched.loading}
              />

              <Show when={pick(l().description, locale()).trim()}>
                {(desc) => (
                  <section class="detail-section">
                    <h2>{t("about", locale())}</h2>
                    <p class="detail-desc">{desc()}</p>
                  </section>
                )}
              </Show>

              <Show when={readme()}>
                {(doc) => (
                  <section class="detail-section">
                    <h2>{t("readme", locale())}</h2>
                    <div
                      ref={mdRef}
                      class="md"
                      // Safe: renderMarkdown escapes all input and only emits a
                      // whitelist of tags with scheme-checked link targets.
                      innerHTML={renderMarkdown(
                        doc().markdown,
                        doc().sourceUrl,
                        { headingOffset: 2, locale: locale() },
                      )}
                    />
                    <span class="sr-only" aria-live="polite">
                      {codeCopyStatus()}
                    </span>
                    <p class="muted readme-src">
                      <a
                        class="linklike"
                        href={doc().sourceUrl}
                        target="_blank"
                        rel="noreferrer noopener"
                      >
                        {t("readmeFrom", locale())} ↗
                      </a>
                    </p>
                  </section>
                )}
              </Show>

              <section class="detail-section">
                <h2>{t("source", locale())}</h2>
                <dl class="kv">
                  <dt>{t("gitUrl", locale())}</dt>
                  <dd class="kv-copy-cell">
                    <div class="kv-copy-row">
                      <span class="mono kv-copy-value">{l().source.git}</span>
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm kv-copy-btn"
                        data-copied={
                          gitCopyStatus() === "copied" ? "true" : undefined
                        }
                        aria-label={
                          gitCopyStatus() === "copied"
                            ? t("copied", locale())
                            : t("copyGitUrl", locale())
                        }
                        onClick={() => void copyGitUrl(l().source.git)}
                      >
                        {gitCopyStatus() === "copied"
                          ? t("copied", locale())
                          : t("copyCode", locale())}
                      </button>
                    </div>
                    <Show when={gitCopyStatus() === "failed"}>
                      <p class="field-error kv-copy-error" role="alert">
                        {t("copyFailed", locale())}
                      </p>
                    </Show>
                    <span class="sr-only" aria-live="polite">
                      {gitCopyStatus() === "copied"
                        ? t("copied", locale())
                        : ""}
                    </span>
                  </dd>
                  <Show when={l().source.path}>
                    {(modPath) => (
                      <>
                        <dt>{t("modulePath", locale())}</dt>
                        <dd class="mono">{modPath()}</dd>
                      </>
                    )}
                  </Show>
                  <Show when={formatDate(l().updatedAt, locale())}>
                    {(dateLabel) => (
                      <>
                        <dt>{t("updatedAt", locale())}</dt>
                        <dd>{dateLabel()}</dd>
                      </>
                    )}
                  </Show>
                </dl>
                <Show when={safeRepoUrl(l().source.git)}>
                  {(href) => (
                    <a
                      class="linklike detail-repo-link"
                      href={href()}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      {t("openRepo", locale())} ↗
                    </a>
                  )}
                </Show>
              </section>

              <Show when={seenOn().length > 1}>
                <section class="detail-section">
                  <h2>{t("alsoOnStores", locale())}</h2>
                  <ul class="bare">
                    <For each={seenOn()}>
                      {(base) => <li class="mono muted">{base}</li>}
                    </For>
                  </ul>
                </section>
              </Show>

              <section class="detail-section detail-report">
                <Show
                  when={reportOpen()}
                  fallback={
                    <div class="report-trigger-row">
                      <button
                        ref={reportTriggerRef}
                        type="button"
                        class="btn btn-ghost btn-sm report-trigger"
                        aria-expanded="false"
                        onClick={openReportForm}
                      >
                        {t("reportListing", locale())}
                      </button>
                    </div>
                  }
                >
                  <form
                    class="report-card form"
                    onSubmit={(e) => void onSubmitReport(e)}
                    noValidate
                    onKeyDown={(e) => {
                      if (e.isComposing || e.keyCode === 229) return;
                      if (e.key === "Escape") {
                        e.preventDefault();
                        closeReportForm();
                      }
                    }}
                  >
                    <div class="report-head">
                      <h2 class="report-title">
                        {t("reportListingTitle", locale())}
                      </h2>
                      <span class="report-count mono muted">
                        {reportReason().trim().replace(/\s+/gu, " ").length}/
                        {MAX_REPORT_REASON_CHARS}
                      </span>
                    </div>
                    <label class="field" for="report-reason">
                      <span>{t("reportReasonLabel", locale())}</span>
                      <textarea
                        ref={reportInputRef}
                        id="report-reason"
                        rows={3}
                        maxLength={MAX_REPORT_REASON_CHARS}
                        value={reportReason()}
                        placeholder={t("reportReasonPlaceholder", locale())}
                        aria-invalid={
                          reportFeedback()?.kind === "error" || undefined
                        }
                        onInput={(e) => {
                          setReportReason(e.currentTarget.value);
                          if (reportFeedback()?.kind === "error") {
                            setReportFeedback(null);
                          }
                        }}
                      />
                    </label>
                    <Show
                      when={
                        reportFeedback()?.kind === "error"
                          ? reportFeedback()
                          : undefined
                      }
                    >
                      {(fb) => (
                        <p class="field-error" role="alert">
                          {t(fb().key, locale())}
                        </p>
                      )}
                    </Show>
                    <div class="report-actions">
                      <button
                        type="submit"
                        class="btn btn-secondary btn-sm"
                        disabled={reportSubmitting()}
                      >
                        {reportSubmitting()
                          ? t("reportSubmitting", locale())
                          : t("reportSubmit", locale())}
                      </button>
                      <button
                        type="button"
                        class="btn btn-ghost btn-sm"
                        disabled={reportSubmitting()}
                        onClick={closeReportForm}
                      >
                        {t("cancel", locale())}
                      </button>
                    </div>
                  </form>
                </Show>
                <Show
                  when={
                    reportFeedback()?.kind === "ok"
                      ? reportFeedback()
                      : undefined
                  }
                >
                  {(fb) => (
                    <p class="report-feedback-ok" role="status">
                      {t(fb().key, locale())}
                    </p>
                  )}
                </Show>
              </section>
            </>
          )}
        </Show>
      </div>
    </main>
  );
};
