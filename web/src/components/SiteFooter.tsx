import type { Component } from "solid-js";
import { locale } from "../appstate.ts";
import { t } from "../lib/i18n.ts";
import { SITE_FOOTER_LINKS } from "../lib/footer-links.ts";

export const SiteFooter: Component = () => (
  <footer class="site-footer">
    <div class="container site-footer-inner">
      <span class="site-footer-brand">{t("appName", locale())}</span>
      <nav class="site-footer-links" aria-label={t("footerNav", locale())}>
        {SITE_FOOTER_LINKS.map((item) => (
          <a
            class="site-footer-link"
            href={item.href}
            target="_blank"
            rel="noreferrer noopener"
          >
            {t(item.key, locale())}
          </a>
        ))}
      </nav>
    </div>
  </footer>
);
