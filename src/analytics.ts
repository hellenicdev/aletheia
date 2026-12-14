/** Page views come from the standard gtag config. This event carries no article text or URL. */
export const GA_MEASUREMENT_ID = "G-9FWQFZME3Z";
export const CONSENT_STORAGE_KEY = "aletheia-consent";

/** Consent Mode v2. Advertising stays denied even after the visitor accepts analytics. */
export const CONSENT_DENIED = {
  analytics_storage: "denied",
  ad_storage: "denied",
  ad_user_data: "denied",
  ad_personalization: "denied",
} as const;

export const CONSENT_ANALYTICS = {
  analytics_storage: "granted",
  ad_storage: "denied",
  ad_user_data: "denied",
  ad_personalization: "denied",
} as const;

export function trackAnalyzeStarted(gtag?: (...args: unknown[]) => void): void {
  gtag?.("event", "analyze_started");
}

/** Recommended `share` event. The method is the channel. The article URL stays out. */
export function trackShare(gtag: ((...args: unknown[]) => void) | undefined, method: string): void {
  gtag?.("event", "share", { method });
}

export function grantAnalytics(gtag?: (...args: unknown[]) => void): void {
  gtag?.("consent", "update", { ...CONSENT_ANALYTICS });
}

export function denyAnalytics(gtag?: (...args: unknown[]) => void): void {
  gtag?.("consent", "update", { ...CONSENT_DENIED });
}

/**
 * Page view fields with no article URL, pasted text, or claim text.
 * The query string and hash are dropped, which removes `url` and any other
 * analysed-article parameter. The path is the pathname alone.
 */
export function analyticsPage(href: string): { page_location: string; page_path: string } {
  try {
    const url = new URL(href);
    url.hash = "";
    url.search = "";
    return { page_location: url.toString(), page_path: url.pathname };
  } catch {
    const bare = href.split(/[?#]/)[0] ?? href;
    return { page_location: bare, page_path: "/" };
  }
}

/** Sent only after analytics consent is granted, so the hit is not a denied ping. */
export function trackPageView(gtag?: (...args: unknown[]) => void, href?: string): void {
  const page = analyticsPage(href ?? (typeof location === "undefined" ? "http://localhost/" : location.href));
  gtag?.("event", "page_view", { page_location: page.page_location, page_path: page.page_path });
}

/** Analytics and Ko-fi both wait for Accept. Decline loads neither. */
export function consentLoads(choice: "accepted" | "declined" | null): { analytics: boolean; kofi: boolean } {
  const allowed = choice === "accepted";
  return { analytics: allowed, kofi: allowed };
}

export function bootstrapConsent(choice: "accepted" | "declined" | null): {
  showBanner: boolean;
  analytics: boolean;
  kofi: boolean;
} {
  if (!choice) return { showBanner: true, analytics: false, kofi: false };
  return { showBanner: false, ...consentLoads(choice) };
}

export interface ConsentEffects {
  grant: () => void;
  deny: () => void;
  loadAnalytics: () => void;
  loadKofi: () => void;
  unloadKofi: () => void;
}

/** Accept turns analytics and Ko-fi on. Decline turns both off. */
export function applyConsentChoice(choice: "accepted" | "declined", effects: ConsentEffects): void {
  const loads = consentLoads(choice);
  if (loads.analytics) {
    effects.grant();
    effects.loadAnalytics();
  } else {
    effects.deny();
  }
  if (loads.kofi) effects.loadKofi();
  else effects.unloadKofi();
}

export interface ConsentHost {
  Cookiebot?: { renew?: () => void };
}

/** Cookiebot.renew() when that tool is present. Otherwise the page shows its own banner. */
export function reopenConsentTool(host: ConsentHost): boolean {
  const renew = host.Cookiebot?.renew;
  if (typeof renew !== "function") return false;
  renew.call(host.Cookiebot);
  return true;
}

export function readConsent(storage: Pick<Storage, "getItem"> | null): "accepted" | "declined" | null {
  try {
    const value = storage?.getItem(CONSENT_STORAGE_KEY);
    return value === "accepted" || value === "declined" ? value : null;
  } catch {
    return null;
  }
}

/**
 * gtag.js loads only after Accept. A return visit schedules it on idle, or
 * after this timeout, so a short visit is still measured. The library stays
 * off the first view, which is what Lighthouse records.
 */
export const GTAG_IDLE_TIMEOUT_MS = 1_500;

export function scheduleGtag(target: Window = window): void {
  const run = () => injectGtag(target.document);
  const idle = target.requestIdleCallback?.bind(target);
  if (idle) idle(run, { timeout: GTAG_IDLE_TIMEOUT_MS });
  else target.setTimeout(run, GTAG_IDLE_TIMEOUT_MS);
}

export function injectGtag(doc: Document, id = GA_MEASUREMENT_ID): void {
  if (doc.querySelector("script[data-ga='gtag']")) return;
  const script = doc.createElement("script");
  script.src = `https://www.googletagmanager.com/gtag/js?id=${id}`;
  script.async = true;
  script.dataset.ga = "gtag";
  doc.head.append(script);
}

declare global {
  interface Window {
    gtag?: (...args: unknown[]) => void;
    Cookiebot?: { renew?: () => void };
  }
}
