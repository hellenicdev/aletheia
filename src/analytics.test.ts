import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CONSENT_ANALYTICS,
  CONSENT_DENIED,
  GTAG_IDLE_TIMEOUT_MS,
  analyticsPage,
  applyConsentChoice,
  bootstrapConsent,
  denyAnalytics,
  grantAnalytics,
  readConsent,
  reopenConsentTool,
  trackAnalyzeStarted,
  trackPageView,
  trackShare,
} from "./analytics";

describe("analytics", () => {
  it("sends a content-free analyze_started event", () => {
    const calls: unknown[][] = [];
    trackAnalyzeStarted((...args) => {
      calls.push(args);
    });
    expect(calls).toEqual([["event", "analyze_started"]]);
    trackAnalyzeStarted(undefined);
    expect(calls).toHaveLength(1);
  });

  it("records a share event with the channel and without the article URL", () => {
    const calls: unknown[][] = [];
    trackShare((...args) => {
      calls.push(args);
    }, "copy");
    trackShare(undefined, "web_share");
    expect(calls).toEqual([["event", "share", { method: "copy" }]]);
    expect(JSON.stringify(calls)).not.toContain("http");
  });

  it("grants analytics only and never grants ads", () => {
    const calls: unknown[][] = [];
    const gtag = (...args: unknown[]) => {
      calls.push(args);
    };
    grantAnalytics(gtag);
    trackPageView(gtag, "https://hellenicdev.eu/aletheia/el/?url=https%3A%2F%2Fnews.example%2Fa&text=pasted+claim#section");
    denyAnalytics(gtag);
    expect(calls[0]).toEqual(["consent", "update", CONSENT_ANALYTICS]);
    expect(calls[1]).toEqual([
      "event",
      "page_view",
      { page_location: "https://hellenicdev.eu/aletheia/el/", page_path: "/aletheia/el/" },
    ]);
    expect(JSON.stringify(calls[1])).not.toContain("news.example");
    expect(JSON.stringify(calls[1])).not.toContain("pasted");
    expect(calls[2]).toEqual(["consent", "update", CONSENT_DENIED]);
    expect(readConsent({ getItem: () => "accepted" })).toBe("accepted");
    expect(readConsent({ getItem: () => "declined" })).toBe("declined");
    expect(readConsent({ getItem: () => null })).toBeNull();
    expect(readConsent(null)).toBeNull();
    expect(CONSENT_ANALYTICS.analytics_storage).toBe("granted");
    for (const state of [CONSENT_DENIED, CONSENT_ANALYTICS]) {
      expect(state.ad_storage).toBe("denied");
      expect(state.ad_user_data).toBe("denied");
      expect(state.ad_personalization).toBe("denied");
    }
  });

  it("sets consent defaults before gtag config and does not load gtag.js in the document", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const consent = html.indexOf("gtag('consent', 'default'");
    const config = html.indexOf("gtag('config'");
    expect(consent).toBeGreaterThan(-1);
    expect(config).toBeGreaterThan(consent);
    expect(html).toContain("analytics_storage: 'denied'");
    expect(html).toContain("ad_storage: 'denied'");
    expect(html).toContain("ad_user_data: 'denied'");
    expect(html).toContain("ad_personalization: 'denied'");
    expect(html).toContain("allow_google_signals: false");
    expect(html).toContain("allow_ad_personalization_signals: false");
    expect(html).toContain("send_page_view: false");
    expect(html).not.toContain("googletagmanager.com/gtag/js");
    expect(html.indexOf("gtag('consent', 'update'")).toBeLessThan(config);
    const pageView = html.indexOf("gtag('event', 'page_view'");
    expect(pageView).toBeGreaterThan(config);
    expect(html.indexOf("aletheiaConsent === 'accepted'")).toBeLessThan(pageView);
    expect(html).toContain("aletheiaPage.hash = ''");
    expect(html).toContain("aletheiaPage.search = ''");
    expect(html).toContain("page_location: aletheiaPage.toString()");
    expect(html).toContain("page_path: aletheiaPage.pathname");
    expect(html).not.toContain("storage.ko-fi.com");
    expect(html).not.toContain("googletagmanager.com/gtag/js");
    expect(GTAG_IDLE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(GTAG_IDLE_TIMEOUT_MS).toBeLessThanOrEqual(1_500);
  });

  it("strips the article URL, pasted text, and hash from analytics page fields", () => {
    const page = analyticsPage(
      "https://hellenicdev.eu/aletheia/?url=https://www.reuters.com/world/story&text=The%20council%20voted&claim=fee#results",
    );
    expect(page).toEqual({
      page_location: "https://hellenicdev.eu/aletheia/",
      page_path: "/aletheia/",
    });
    expect(JSON.stringify(page)).not.toContain("reuters");
    expect(JSON.stringify(page)).not.toContain("council");
    expect(analyticsPage("not a url")).toEqual({ page_location: "not a url", page_path: "/" });
  });

  it("loads analytics and Ko-fi only after accept", () => {
    expect(bootstrapConsent(null)).toEqual({ showBanner: true, analytics: false, kofi: false });
    expect(bootstrapConsent("declined")).toEqual({ showBanner: false, analytics: false, kofi: false });
    expect(bootstrapConsent("accepted")).toEqual({ showBanner: false, analytics: true, kofi: true });
    const calls: string[] = [];
    const effects = {
      grant: () => calls.push("grant"),
      deny: () => calls.push("deny"),
      loadAnalytics: () => calls.push("ga"),
      loadKofi: () => calls.push("kofi"),
      unloadKofi: () => calls.push("unload"),
    };
    applyConsentChoice("declined", effects);
    expect(calls).toEqual(["deny", "unload"]);
    calls.length = 0;
    applyConsentChoice("accepted", effects);
    expect(calls).toEqual(["grant", "ga", "kofi"]);
  });

  it("reopens Cookiebot when that tool is on the page", () => {
    let renewed = 0;
    expect(reopenConsentTool({})).toBe(false);
    expect(
      reopenConsentTool({
        Cookiebot: {
          renew() {
            renewed += 1;
          },
        },
      }),
    ).toBe(true);
    expect(renewed).toBe(1);
  });
});
