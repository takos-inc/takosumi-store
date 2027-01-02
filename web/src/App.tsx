import {
  createEffect,
  createSignal,
  lazy,
  on,
  onCleanup,
  onMount,
  type Component,
  type ParentComponent,
} from "solid-js";
import { Route, Router, useBeforeLeave, useLocation } from "@solidjs/router";
import { TopBar } from "./components/TopBar.tsx";
import { SiteFooter } from "./components/SiteFooter.tsx";
import { HomePage } from "./pages/HomePage.tsx";
import { AppDetailPage } from "./pages/AppDetailPage.tsx";
import { ScopePage } from "./pages/ScopePage.tsx";
import { NotFoundPage } from "./pages/NotFoundPage.tsx";
import {
  loadAccount,
  locale,
  openAccountPage,
  refreshAccount,
  restoreAccount,
  syncSystemTheme,
  theme,
  themeOverride,
} from "./appstate.ts";
import { t } from "./lib/i18n.ts";
import { applyThemeToDocument } from "./lib/theme.ts";
import {
  focusMainAfterNavigation,
  navTracker,
  routeAnnouncer,
} from "./lib/nav-history.ts";

const PublishPage = lazy(async () => ({
  default: (await import("./pages/PublishPage.tsx")).PublishPage,
}));
const ManagePage = lazy(async () => ({
  default: (await import("./pages/ManagePage.tsx")).ManagePage,
}));

const accountPage =
  (Page: Component): Component =>
  () => {
    const route = useLocation();
    onCleanup(openAccountPage(route.pathname + route.search + route.hash));
    return <Page />;
  };

const Layout: ParentComponent = (props) => {
  const location = useLocation();
  const [routeAnnouncement, setRouteAnnouncement] = createSignal("");
  let cancelFocus: (() => void) | undefined;
  let announceFrame: number | undefined;

  navTracker.reset(location.pathname + location.search + location.hash);
  useBeforeLeave((e) => {
    navTracker.onBeforeLeave(e);
  });

  const unsubscribeAnnouncer = routeAnnouncer.subscribe((text) => {
    if (announceFrame !== undefined) {
      cancelAnimationFrame(announceFrame);
      announceFrame = undefined;
    }
    if (!text) {
      setRouteAnnouncement("");
      return;
    }
    // Clear first and write on the next frame so screen readers always detect
    // the live-region update even when two routes share the same title.
    setRouteAnnouncement("");
    announceFrame = requestAnimationFrame(() => {
      announceFrame = undefined;
      setRouteAnnouncement(text);
    });
  });

  onMount(() => {
    loadAccount();
    // The session may have ended while this page was out of sight.
    const onReturn = () => {
      if (!document.hidden) void refreshAccount();
    };
    const onRestore = (e: PageTransitionEvent) => {
      if (e.persisted) restoreAccount();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("pageshow", onRestore);
    onCleanup(() => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("pageshow", onRestore);
    });
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function"
    ) {
      const mq = window.matchMedia("(prefers-color-scheme: light)");
      syncSystemTheme(mq.matches);
      const onThemeChange = (e: MediaQueryListEvent) =>
        syncSystemTheme(e.matches);
      mq.addEventListener("change", onThemeChange);
      onCleanup(() => mq.removeEventListener("change", onThemeChange));
    }
  });
  onCleanup(() => {
    unsubscribeAnnouncer();
    cancelFocus?.();
    if (announceFrame !== undefined) cancelAnimationFrame(announceFrame);
  });

  createEffect(() => {
    document.documentElement.lang = locale();
  });

  createEffect(() => {
    applyThemeToDocument(themeOverride(), theme());
  });

  // On client-side route changes (not query-only filter updates), move focus to
  // the new page's <main> and arm the route announcer so it reads the settled
  // page title once the route (including lazy chunks and async fetches) loads.
  createEffect(
    on(
      () => location.pathname,
      () => {
        cancelFocus?.();
        cancelFocus = focusMainAfterNavigation();
        routeAnnouncer.beginNavigation();
        void refreshAccount();
      },
      { defer: true },
    ),
  );

  return (
    <div class="app">
      <a href="#main" class="skip-link">
        {t("skipToContent", locale())}
      </a>
      <TopBar />
      {props.children}
      <SiteFooter />
      <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {routeAnnouncement()}
      </div>
    </div>
  );
};

const App: Component = () => (
  <Router root={Layout}>
    <Route path="/" component={HomePage} />
    <Route path="/publish" component={accountPage(PublishPage)} />
    <Route path="/manage" component={accountPage(ManagePage)} />
    <Route path="/:scope/:slug" component={AppDetailPage} />
    <Route path="/:scope" component={ScopePage} />
    <Route path="*" component={NotFoundPage} />
  </Router>
);

export default App;
