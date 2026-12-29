import {
  createEffect,
  createSignal,
  onCleanup,
  Show,
  type Component,
} from "solid-js";
import type { ListingV2 } from "../../../spec/v2/listing.ts";
import type { Locale } from "../../../spec/api.ts";
import { t } from "../lib/i18n.ts";
import { buildInstallUrl, installHintKey } from "../lib/install-link.ts";
import {
  clearTakosOrigin,
  defaultTakosOrigin,
  DEFAULT_TAKOSUMI_ORIGIN,
  effectiveTakosOrigin,
  getTakosOrigin,
  safeRepoUrl,
  setTakosOrigin,
} from "../lib/takos-origin.ts";

/**
 * The install call-to-action. The store never installs anything itself — it
 * opens the matching dashboard or a saved self-hosted destination.
 * Listings marked `in_development`
 * disable the install CTA while keeping the repository link available.
 */
export const InstallPanel: Component<{
  listing: ListingV2;
  locale: Locale;
  refreshing: boolean;
}> = (props) => {
  const defaultOrigin = defaultTakosOrigin();
  const defaultLabel = () =>
    t(
      defaultOrigin === DEFAULT_TAKOSUMI_ORIGIN
        ? "openInTakosumi"
        : "openInStaging",
      props.locale,
    );
  const [customOrigin, setCustomOrigin] = createSignal(getTakosOrigin());
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal(effectiveTakosOrigin(customOrigin()));
  const [originErr, setOriginErr] = createSignal(false);
  const [copyStatus, setCopyStatus] = createSignal<"" | "copied" | "failed">(
    "",
  );
  let originInputRef: HTMLInputElement | undefined;
  let openLinkRef: HTMLAnchorElement | undefined;
  let changeBtnRef: HTMLButtonElement | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const isInDevelopment = () =>
    Boolean(props.listing.badges?.includes("in_development"));

  const targetOrigin = () => effectiveTakosOrigin(customOrigin());
  const isCustomOrigin = () =>
    Boolean(customOrigin() && customOrigin() !== defaultOrigin);

  let copyAttempt = 0;
  const clearCopyStatus = () => {
    copyAttempt++;
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = undefined;
    }
    setCopyStatus("");
  };
  createEffect(() => {
    void props.listing.id;
    clearCopyStatus();
  });
  onCleanup(() => {
    clearCopyStatus();
  });

  const installUrl = () =>
    props.refreshing
      ? undefined
      : buildInstallUrl(
          targetOrigin(),
          props.listing,
          new URL(window.location.href),
        );

  const cancelEdit = () => {
    setDraft(targetOrigin());
    setOriginErr(false);
    setEditing(false);
    queueMicrotask(() => changeBtnRef?.focus());
  };

  const resetToDefault = () => {
    clearCopyStatus();
    clearTakosOrigin();
    setCustomOrigin("");
    setDraft(defaultOrigin);
    setOriginErr(false);
    setEditing(false);
    queueMicrotask(() => openLinkRef?.focus());
  };

  const saveOrigin = (e: Event) => {
    e.preventDefault();
    const raw = draft().trim();
    if (!raw) {
      resetToDefault();
      return;
    }
    const normalized = setTakosOrigin(raw);
    if (normalized) {
      clearCopyStatus();
      setCustomOrigin(normalized === defaultOrigin ? "" : normalized);
      setDraft(normalized);
      setOriginErr(false);
      setEditing(false);
      queueMicrotask(() => openLinkRef?.focus());
    } else {
      setOriginErr(true);
      queueMicrotask(() => originInputRef?.focus());
    }
  };

  const copyLabel = () =>
    copyStatus() === "copied"
      ? t("copied", props.locale)
      : t(isCustomOrigin() ? "copySavedLink" : "copyLink", props.locale);

  const copy = async () => {
    const url = installUrl();
    if (!url) return;
    clearCopyStatus();
    const attempt = copyAttempt;
    try {
      await navigator.clipboard.writeText(url);
      if (attempt !== copyAttempt) return;
      setCopyStatus("copied");
      copyTimer = setTimeout(() => setCopyStatus(""), 2000);
    } catch {
      if (attempt !== copyAttempt) return;
      setCopyStatus("failed");
      copyTimer = setTimeout(() => setCopyStatus(""), 3000);
    }
  };

  return (
    <div class="install-panel">
      <Show
        when={!isInDevelopment()}
        fallback={
          <div class="install-dev-notice">
            <div class="install-dev-head">
              <span class="chip chip-dev">
                {t("inDevelopment", props.locale)}
              </span>
            </div>
            <div class="install-actions">
              <button
                type="button"
                class="btn btn-primary btn-lg"
                disabled
                aria-disabled="true"
              >
                {defaultLabel()}
              </button>
              <Show when={safeRepoUrl(props.listing.source.git)}>
                {(href) => (
                  <a
                    class="btn btn-secondary"
                    href={href()}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    {t("openRepo", props.locale)} ↗
                  </a>
                )}
              </Show>
            </div>
            <p class="install-hint">{t("inDevelopmentHint", props.locale)}</p>
          </div>
        }
      >
        <p class="install-hint">
          {t(installHintKey(props.listing.source), props.locale)}
        </p>
        <Show
          when={!editing()}
          fallback={
            <form
              class="install-origin"
              onSubmit={saveOrigin}
              noValidate
              onKeyDown={(e) => {
                if (e.isComposing || e.keyCode === 229) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  cancelEdit();
                }
              }}
            >
              <label for="takos-origin">
                {t("whereInstall", props.locale)}
              </label>
              <div class="install-origin-row">
                <input
                  ref={originInputRef}
                  id="takos-origin"
                  type="url"
                  value={draft()}
                  aria-invalid={originErr() || undefined}
                  aria-describedby={
                    originErr() ? "takos-origin-error" : "takos-origin-hint"
                  }
                  onInput={(e) => {
                    setDraft(e.currentTarget.value);
                    if (originErr()) setOriginErr(false);
                  }}
                  placeholder={t("takosOriginPlaceholder", props.locale)}
                  autocomplete="url"
                />
                <div class="install-origin-buttons">
                  <button type="submit" class="btn btn-primary">
                    {t("save", props.locale)}
                  </button>
                  <Show when={isCustomOrigin()}>
                    <button
                      type="button"
                      class="btn btn-secondary"
                      onClick={resetToDefault}
                    >
                      {t("useDefaultTakosumi", props.locale)}
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="btn btn-ghost"
                    onClick={cancelEdit}
                  >
                    {t("cancel", props.locale)}
                  </button>
                </div>
              </div>
              <Show when={originErr()}>
                <p
                  id="takos-origin-error"
                  class="field-error install-error"
                  role="alert"
                >
                  {t("invalidOriginError", props.locale)}
                </p>
              </Show>
              <p id="takos-origin-hint" class="install-hint">
                {t("customOriginHint", props.locale)}
              </p>
            </form>
          }
        >
          <div class="install-target-row">
            <span class="install-target-label">
              {t(
                isCustomOrigin() ? "savedTarget" : "installTarget",
                props.locale,
              )}
            </span>
            <span id="install-target-origin" class="install-target-origin mono">
              {targetOrigin()}
            </span>
            <button
              ref={changeBtnRef}
              type="button"
              class="btn btn-ghost btn-sm install-change-btn"
              onClick={() => {
                clearCopyStatus();
                setDraft(targetOrigin());
                setOriginErr(false);
                setEditing(true);
                queueMicrotask(() => {
                  originInputRef?.focus();
                  originInputRef?.select();
                });
              }}
            >
              {t("change", props.locale)}
            </button>
          </div>
          <div
            class="install-actions"
            classList={{ "install-standard": !isCustomOrigin() }}
          >
            <a
              ref={openLinkRef}
              class="btn btn-primary btn-lg"
              aria-disabled={props.refreshing || undefined}
              aria-describedby="install-target-origin install-handoff-hint"
              href={installUrl()}
              target="_blank"
              rel="noreferrer noopener"
            >
              <span class="install-action-text">
                {isCustomOrigin()
                  ? t("openInTakos", props.locale)
                  : defaultLabel()}
              </span>
              <span class="install-action-mark" aria-hidden="true">
                ↗
              </span>
            </a>
            <Show when={isCustomOrigin() && !props.refreshing}>
              <a
                class="btn btn-secondary"
                href={buildInstallUrl(
                  defaultOrigin,
                  props.listing,
                  new URL(window.location.href),
                )}
                target="_blank"
                rel="noreferrer noopener"
              >
                <span class="install-other-destination">
                  <span>{t("openDefaultTakosumi", props.locale)}</span>
                  <span class="install-other-origin">
                    {new URL(defaultOrigin).host}
                  </span>
                </span>
                <span class="install-action-mark" aria-hidden="true">
                  ↗
                </span>
              </a>
            </Show>
            <button
              type="button"
              class="btn btn-ghost install-copy"
              disabled={props.refreshing}
              onClick={copy}
              title={copyLabel()}
              aria-label={copyLabel()}
              aria-describedby="install-target-origin"
            >
              <svg
                viewBox="0 0 24 24"
                width="19"
                height="19"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <Show
                  when={copyStatus() === "copied"}
                  fallback={
                    <>
                      <rect x="8" y="8" width="12" height="13" rx="2" />
                      <path d="M15 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2" />
                    </>
                  }
                >
                  <path d="m4 12 5 5L20 6" />
                </Show>
              </svg>
              <span>{copyLabel()}</span>
            </button>
          </div>
          <Show when={copyStatus() === "failed"}>
            <p class="field-error install-error" role="alert">
              {t("copyFailed", props.locale)}
            </p>
          </Show>
          <span class="sr-only" aria-live="polite">
            {copyStatus() === "copied" ? t("copied", props.locale) : ""}
          </span>
          <p
            id="install-handoff-hint"
            class={isCustomOrigin() ? "install-hint" : "sr-only"}
          >
            {isCustomOrigin()
              ? t("onceHint", props.locale)
              : t("installHint", props.locale)}
          </p>
        </Show>
      </Show>
    </div>
  );
};
