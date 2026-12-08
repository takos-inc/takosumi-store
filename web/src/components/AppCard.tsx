import { Show, type Component } from "solid-js";
import { A } from "@solidjs/router";
import type { ListingV2 } from "../../../spec/v2/listing.ts";
import type { Locale } from "../../../spec/api.ts";
import { pick, t, tagLabel } from "../lib/i18n.ts";
import { IconTile } from "./IconTile.tsx";

/**
 * One app in the grid or a shelf. Icon-forward (Google Play style); the whole
 * card is a link to the detail page. `compact` shelf cards drop the description.
 */
export const AppCard: Component<{
  listing: ListingV2;
  locale: Locale;
  compact?: boolean;
}> = (props) => {
  const l = () => props.listing;
  // Prefer the publisher's tags; fall back to the generic category facet.
  const sub = () => {
    const tags = l().tags ?? [];
    if (tags.length > 0) {
      return tags
        .slice(0, 3)
        .map((x) => tagLabel(x, props.locale))
        .join(" · ");
    }
    return l().category ?? "";
  };
  return (
    <A
      href={`/${encodeURIComponent(l().scope)}/${encodeURIComponent(l().slug)}`}
      class="app-card"
      classList={{ "app-card-compact": props.compact }}
    >
      <IconTile
        label={pick(l().name, props.locale)}
        seed={l().id}
        iconUrl={l().iconUrl}
        size={props.compact ? 52 : 60}
      />
      <div class="app-card-text">
        <span class="app-card-head">
          <span class="app-card-name">{pick(l().name, props.locale)}</span>
          <Show when={l().badges?.includes("in_development")}>
            <span class="chip chip-dev chip-dev-sm">
              {t("inDevelopment", props.locale)}
            </span>
          </Show>
        </span>
        <span class="app-card-sub">{sub()}</span>
        <Show
          when={!props.compact && pick(l().description, props.locale).trim()}
        >
          <span class="app-card-desc">
            {pick(l().description, props.locale)}
          </span>
        </Show>
      </div>
    </A>
  );
};
