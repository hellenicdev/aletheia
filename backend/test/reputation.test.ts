import { describe, expect, it } from "vitest";
import { evidenceSourceRank, resolveOutlet } from "../../shared/reputation";
import { aggregateScore } from "../../shared/score";

describe("evidence source rank", () => {
  it("puts official and academic hosts ahead of news, and shops last", () => {
    const official = evidenceSourceRank("https://www.nih.gov/health/vaping-rates");
    const academic = evidenceSourceRank("https://www.ox.ac.uk/news/harbour-study");
    const news = evidenceSourceRank("https://www.bbc.com/news/articles/vaping");
    const shop = evidenceSourceRank("https://cheap-vape-shop.example/blog/nicotine");
    const coupons = evidenceSourceRank("https://www.retailmenot.com/view/kathimerini");
    const rehab = evidenceSourceRank("https://addictioncenter.com/nicotine");
    expect(official).toBeLessThan(news);
    expect(academic).toBeLessThan(news);
    expect(news).toBeLessThan(shop);
    expect(news).toBeLessThan(coupons);
    expect(news).toBeLessThan(rehab);
    expect(evidenceSourceRank("https://www.bbc.com/news/vaping-rates")).toBe(news);
  });
});

describe("outlet reputation", () => {
  it("prints a track-record sentence only for a listed domain", () => {
    expect(resolveOutlet({ domain: "naturalnews.com", genre: "news", tone: 90 })).toBe("low-credibility");
    expect(resolveOutlet({ domain: "www.infowars.com", genre: "news", tone: 90 })).toBe("low-credibility");
    expect(resolveOutlet({ domain: "theonion.com", genre: "news", tone: 90 })).toBe("satire");
    expect(resolveOutlet({ domain: "bbc.com", genre: "unreliable", tone: 40 })).toBe("news");
    expect(resolveOutlet({ domain: "kathimerini.gr", genre: "unreliable", tone: 50 })).toBe("news");
    expect(resolveOutlet({ domain: null, genre: "unreliable", tone: 40 })).toBe("unknown");
    expect(resolveOutlet({ domain: null, genre: "satire", tone: 40 })).toBe("unknown");
    expect(resolveOutlet({ domain: null, genre: "opinion", tone: 70 })).toBe("opinion");

    const guessed = aggregateScore(
      [{ label: "True", confidence: 1, hasValidSource: true }],
      {
        contradictionCount: 0,
        searchEnabled: true,
        uiLanguage: "en",
        outlet: resolveOutlet({ domain: null, genre: "unreliable", tone: 40 }),
      },
    );
    expect(guessed.verdict).not.toContain("unreliable");
    expect(guessed.verdict).not.toContain("record of");
    expect(guessed.overall).toBeGreaterThan(44);

    const greek = aggregateScore(
      [{ label: "True", confidence: 1, hasValidSource: true }],
      {
        contradictionCount: 0,
        searchEnabled: true,
        uiLanguage: "el",
        outlet: resolveOutlet({ domain: "in.gr", genre: "unreliable", tone: 30 }),
      },
    );
    expect(greek.verdict).not.toContain("αναξιόπιστ");
    const listed = aggregateScore(
      [{ label: "True", confidence: 1, hasValidSource: true }],
      {
        contradictionCount: 0,
        searchEnabled: true,
        uiLanguage: "en",
        outlet: resolveOutlet({ domain: "infowars.com", genre: "news", tone: 95 }),
      },
    );
    expect(listed.verdict).toContain("record of unreliable claims");
    expect(listed.overall).toBeLessThanOrEqual(44);
  });
});
