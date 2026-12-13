import { describe, expect, it } from "vitest";
import {
  applyEvidence,
  missingSpecificDetail,
  canonicalUrl,
  hasContradictingSpan,
  isRelevantEvidence,
  isStatisticalClaim,
  isSyndicatedCopy,
  isWireCopy,
  possibleTextDependence,
} from "./citations";

const minutes = {
  url: "https://example.com/minutes/",
  title: "Minutes",
  snippet: "The council voted 7 to 2.",
};

describe("applyEvidence", () => {
  it("drops citations that were not retrieved and keeps the rest", () => {
    const applied = applyEvidence({
      label: "True",
      confidence: 0.91,
      explanation: "The minutes record the vote.",
      claimText: "The council voted 7 to 2.",
      sourceUrls: ["https://evil.example/phish", "https://example.com/minutes"],
      evidence: [minutes],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("True");
    expect(applied.sources.map((source) => source.url)).toEqual([minutes.url]);
    expect(applied.evidenceMode).toBe("web-search");
  });

  it("downgrades a firm label that cites nothing we retrieved", () => {
    const applied = applyEvidence({
      label: "False",
      confidence: 0.8,
      explanation: "A blog I imagined says otherwise.",
      claimText: "The fee doubled.",
      sourceUrls: ["https://evil.example/phish"],
      evidence: [minutes],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("Unverifiable");
    expect(applied.sources).toEqual([]);
    expect(applied.explanation).toContain("unverified");
    expect(applied.explanation).not.toContain("imagined");
  });

  it("keeps a stable model-only fact and strips every source", () => {
    const applied = applyEvidence({
      label: "True",
      confidence: 0.99,
      explanation: "Paris is the capital of France.",
      claimText: "Paris is the capital of France and has been for generations.",
      sourceUrls: ["https://example.com/paris"],
      evidence: [],
      searchEnabled: false,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("True");
    expect(applied.sources).toEqual([]);
    expect(applied.confidence).toBeLessThanOrEqual(0.55);
    expect(applied.evidenceMode).toBe("model-knowledge-only");
  });

  it("refuses to verify numeric news from model memory", () => {
    const applied = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "The fee changed in 2024.",
      claimText: "The marina fee doubled in 2024.",
      sourceUrls: [],
      evidence: [],
      searchEnabled: false,
      uiLanguage: "el",
    });
    expect(applied.label).toBe("Unverifiable");
    expect(applied.sources).toEqual([]);
    expect(applied.explanation).toMatch(/[\u0370-\u03FF]/);
  });
});

describe("independent evidence", () => {
  it("rejects the article's own domain, social copies, and echoed snippets", () => {
    const claim = "Sixteen people were rescued off the coast before dawn.";
    const echo = applyEvidence({
      label: "True",
      confidence: 0.95,
      explanation: "The page repeats the sentence.",
      claimText: claim,
      sourceUrls: ["https://www.theonion.com/story"],
      evidence: [
        {
          url: "https://www.theonion.com/story",
          title: "Satire",
          snippet: "Sixteen people were rescued off the coast before dawn.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "theonion.com",
      articleText: claim,
    });
    expect(echo.label).toBe("Unverifiable");
    expect(echo.explanation).toContain("not independently verified");

    const wire = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "A separate newsroom reported the rescue.",
      claimText: claim,
      sourceUrls: ["https://www.reuters.com/world/rescue"],
      evidence: [
        {
          url: "https://www.reuters.com/world/rescue",
          title: "Reuters",
          snippet: "Coast guard crews brought sixteen people ashore after a night search.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleText: "A longer original article about the rescue operation and the crew.",
    });
    expect(wire.label).toBe("True");
    expect(wire.sources).toHaveLength(1);
  });
});

describe("wire reprints and entity match", () => {
  it("does not treat an AP wire copy as independent evidence", () => {
    const claim = "The coastal plant received a one billion dollar loan.";
    const wire = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "A partner site carried the same wire.",
      claimText: claim,
      sourceUrls: ["https://abcnews.go.com/US/wireStory/coastal-loan"],
      evidence: [
        {
          url: "https://abcnews.go.com/US/wireStory/coastal-loan",
          title: "ABC",
          snippet: "Congress discussed a separate energy loan during the hearing.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleText: "An original AP story about the coastal plant and its financing.",
    });
    expect(isWireCopy("https://abcnews.go.com/US/wireStory/coastal-loan")).toBe(true);
    expect(isWireCopy("https://www.usnews.com/news/national/articles/loan")).toBe(true);
    expect(isWireCopy("https://www.clickondetroit.com/news/story")).toBe(true);
    expect(isWireCopy("https://www.wral.com/news/ap/story")).toBe(true);
    expect(isWireCopy("https://www.manisteenews.com/news/article")).toBe(true);
    expect(isWireCopy("https://www.aol.co.uk/articles/story")).toBe(true);
    expect(isWireCopy("https://apnews.com/article/coastal-loan")).toBe(false);
    expect(isWireCopy("https://www.reuters.com/world/energy")).toBe(false);
    expect(wire.label).toBe("Unverifiable");
    expect(wire.explanation).toContain("not independently verified");

    const titled = "Coast Guard rescues sixteen people off the Baja coast";
    expect(
      isSyndicatedCopy(
        {
          title: titled,
          snippet: "Stations carried the same wire story about the rescue.",
        },
        titled,
        "An original report about the rescue and the crew that stayed out overnight.",
      ),
    ).toBe(false);
    expect(
      possibleTextDependence(
        {
          title: titled,
          snippet: "Stations carried the same wire story about the rescue.",
        },
        titled,
        "An original report about the rescue and the crew that stayed out overnight.",
      ),
    ).toBe(true);
    const copy = applyEvidence({
      label: "True",
      confidence: 0.8,
      explanation: "A local station carried the wire.",
      claimText: claim,
      sourceUrls: ["https://www.opb.org/article/rescue"],
      evidence: [
        {
          url: "https://www.opb.org/article/rescue",
          title: titled,
          snippet: "WASHINGTON (AP) — The coastal plant received financing for the restart.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleTitle: titled,
      articleText: "An original AP story about the coastal plant and its financing.",
    });
    expect(copy.label).toBe("Unverifiable");
    const reuters = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "A separate newsroom reported the loan.",
      claimText: claim,
      sourceUrls: ["https://www.reuters.com/world/energy"],
      evidence: [
        {
          url: "https://www.reuters.com/world/energy",
          title: "Energy loan",
          snippet: "Officials described a one billion dollar federal loan for the coastal plant after a separate review.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleTitle: titled,
      articleText: "An original AP story about the coastal plant and its financing.",
    });
    expect(reuters.label).toBe("True");

    expect(
      isSyndicatedCopy(
        {
          title: "Federal coast guard rescues sailors after baja delay notice extra",
          snippet: "A local station carried a shortened version of the same rescue report.",
        },
        "Federal coast guard rescues sailors after baja storm warning",
        "An original report about the rescue and the crew that stayed out overnight.",
        "apnews.com",
      ),
    ).toBe(false);
    expect(
      isSyndicatedCopy(
        {
          title: "Energy ministers debate a separate grid plan",
          snippet: "Officials described a federal loan for the coastal plant after a separate review.",
        },
        "Federal coast guard rescues sailors after baja storm warning",
        "An original report about the rescue and the crew that stayed out overnight.",
        "apnews.com",
      ),
    ).toBe(false);
    const credited = applyEvidence({
      label: "True",
      confidence: 0.8,
      explanation: "A partner site carried the wire.",
      claimText: claim,
      sourceUrls: ["https://www.newsday.com/news/nation/coast-guard"],
      evidence: [
        {
          url: "https://www.newsday.com/news/nation/coast-guard",
          title: "Coast Guard stop",
          snippet: "Editors appended a note that the dispatch came via the Associated Press.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleTitle: "Federal coast guard rescues sailors after baja storm warning",
      articleText: "An original AP story about the coastal plant and its financing.",
    });
    expect(credited.label).toBe("Unverifiable");

    const articleTitle = "Coast Guard intercepts vessel off the California coast after a late night chase involving agencies";
    const opb = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "A local station reported the same intercept.",
      claimText: claim,
      sourceUrls: ["https://www.opb.org/article/coast-guard"],
      evidence: [
        {
          url: "https://www.opb.org/article/coast-guard",
          title: "Coast Guard intercepts vessel off California",
          snippet: "The station posted the story without a fresh byline.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleTitle,
      articleText: "An original AP story about the intercept and the crew that stayed out overnight.",
    });
    expect(opb.label).toBe("Unverifiable");
    const arabnews = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "A partner site carried the wire.",
      claimText: claim,
      sourceUrls: ["https://www.arabnews.com/node/coast-guard"],
      evidence: [
        {
          url: "https://www.arabnews.com/node/coast-guard",
          title: "Rescue at sea",
          snippet: "WASHINGTON (Reuters) — Crews stopped the boat off the California coast.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleTitle,
      articleText: "An original AP story about the intercept and the crew that stayed out overnight.",
    });
    expect(arabnews.label).toBe("Unverifiable");
    const ownWire = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "Reuters reported the intercept itself.",
      claimText: claim,
      sourceUrls: ["https://www.reuters.com/world/us/coast-guard"],
      evidence: [
        {
          url: "https://www.reuters.com/world/us/coast-guard",
          title: "Coast Guard intercepts vessel off California",
          snippet: "Reuters — The coastal plant received a one billion dollar loan after a separate review.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleTitle: "Energy ministers debate a separate grid plan",
      articleText: "An original AP story about a different financing vote.",
    });
    expect(ownWire.label).toBe("True");
    const shortened = "Coast Guard rescues sailors after Baja storm warning";
    const originalTitle = "Coast Guard rescues sailors after a storm warning delayed the Baja crossing";
    const originalLede =
      "The Coast Guard rescued sixteen sailors off Baja California on Monday after a storm warning delayed their crossing and the crew stayed out overnight.";
    expect(
      isSyndicatedCopy(
        {
          url: "https://www.opb.org/article/coast-guard-baja",
          title: shortened,
          snippet: "The station posted the story without a byline or wire credit.",
        },
        originalTitle,
        originalLede,
        "apnews.com",
      ),
    ).toBe(false);
    expect(
      possibleTextDependence(
        {
          url: "https://www.opb.org/article/coast-guard-baja",
          title: shortened,
          snippet: "The station posted the story without a byline or wire credit.",
        },
        originalTitle,
        originalLede,
      ),
    ).toBe(true);
    expect(
      isSyndicatedCopy(
        {
          url: "https://www.arabnews.com/node/coast-guard-baja",
          title: "Rescue at sea",
          snippet: originalLede,
        },
        originalTitle,
        originalLede,
        "apnews.com",
      ),
    ).toBe(true);
    const shortenedCopy = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "A partner site carried the same rescue.",
      claimText: claim,
      sourceUrls: ["https://www.opb.org/article/coast-guard-baja"],
      evidence: [
        {
          url: "https://www.opb.org/article/coast-guard-baja",
          title: shortened,
          snippet: "The station posted the story without a byline or wire credit.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleTitle: originalTitle,
      articleText: originalLede,
    });
    expect(shortenedCopy.label).toBe("Unverifiable");
    expect(shortenedCopy.possibleDependence).toBe(true);
    expect(isSyndicatedCopy(
      {
        url: "https://www.opb.org/article/coast-guard-baja",
        title: shortened,
        snippet: "The station posted the story without a byline or wire credit.",
      },
      originalTitle,
      originalLede,
      "apnews.com",
    )).toBe(false);
    expect(
      isSyndicatedCopy(
        { url: "https://example.com/minutes", title: "The council voted 7 to 2.", snippet: "Residents can read the minutes." },
        "Harbour lights council publishes the berth fee vote",
        "The council voted 7 to 2 on Monday and published the full minutes for residents of the harbour district.",
        "example.com",
      ),
    ).toBe(false);

    const sameFamily = applyEvidence({
      label: "True",
      confidence: 0.8,
      explanation: "The UK edition repeated the BBC story.",
      claimText: claim,
      sourceUrls: ["https://www.bbc.co.uk/news/vaping"],
      evidence: [
        {
          url: "https://www.bbc.co.uk/news/vaping",
          title: "BBC",
          snippet: "A separate count of vaping among people who do not smoke.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "bbc.com",
      articleText: "An original BBC story about vaping rates.",
    });
    expect(sameFamily.label).toBe("Unverifiable");

    const weak = applyEvidence({
      label: "True",
      confidence: 0.7,
      explanation: "A newsletter and a policy journal agreed.",
      claimText: claim,
      sourceUrls: ["https://foo.substack.com/p/x", "https://publichealthpolicyjournal.com/story"],
      evidence: [
        {
          url: "https://foo.substack.com/p/x",
          title: "Newsletter",
          snippet: "The coastal plant received financing for the restart.",
        },
        {
          url: "https://publichealthpolicyjournal.com/story",
          title: "Journal",
          snippet: "The coastal plant received financing for the restart.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "naturalnews.com",
      articleText: "A long original post about the plant.",
    });
    expect(weak.label).toBe("Unverifiable");
  });

  it("does not fact-check a value judgement as True", () => {
    const applied = applyEvidence({
      label: "True",
      confidence: 0.7,
      explanation: "The record shows a change of policy.",
      claimText: "the White House's willingness to dump a client at a time of weakness",
      sourceUrls: ["https://www.reuters.com/world/policy"],
      evidence: [
        {
          url: "https://www.reuters.com/world/policy",
          title: "Reuters",
          snippet: "Washington changed its public line on the partnership during the talks.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "aljazeera.com",
      articleText: "A column about the partnership and the talks that followed.",
    });
    expect(applied.label).toBe("Opinion");
    expect(applied.sources).toEqual([]);
    expect(applied.evidenceMode).toBe("not-applicable");
  });

  it("refuses False when the evidence names a different plant", () => {
    const claim = "The Palisades nuclear plant received a $1 billion loan.";
    const mismatch = applyEvidence({
      label: "False",
      confidence: 0.86,
      explanation: "Another plant received a larger loan.",
      claimText: claim,
      sourceUrls: ["https://www.reuters.com/business/energy/duane"],
      evidence: [
        {
          url: "https://www.reuters.com/business/energy/duane",
          title: "Duane Arnold loan",
          snippet: "The Duane Arnold plant received a $1.9 billion loan.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(mismatch.label).toBe("Unverifiable");
    expect(mismatch.sources).toEqual([]);
    expect(mismatch.explanation.toLowerCase()).toContain("unverified");

    const samePlant = applyEvidence({
      label: "False",
      confidence: 0.9,
      explanation: 'The report says "Palisades received a $1.9 billion loan, not $1 billion."',
      claimText: claim,
      sourceUrls: ["https://www.reuters.com/business/energy/palisades"],
      evidence: [
        {
          url: "https://www.reuters.com/business/energy/palisades",
          title: "Palisades",
          snippet: "Palisades received a $1.9 billion loan, not $1 billion.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(samePlant.label).toBe("False");
    expect(samePlant.sources).toHaveLength(1);
  });

  it("never labels False from model memory when nothing was cited", () => {
    const english = "Mitsotakis met Erdogan in Ankara last week.";
    const greek = "Ο Μητσοτάκης συναντήθηκε με τον Ερντογάν στην Άγκυρα την περασμένη εβδομάδα.";
    const rumour = "The harbour vaccine deposits secret light codes that depopulate the marina.";
    for (const claimText of [english, greek, rumour]) {
      const applied = applyEvidence({
        label: "False",
        confidence: 0.92,
        explanation: "Training data says this meeting did not happen.",
        claimText,
        sourceUrls: [],
        evidence: [],
        searchEnabled: true,
        allowModelKnowledge: true,
        uiLanguage: claimText === greek ? "el" : "en",
      });
      expect(applied.label).toBe("Unverifiable");
      expect(applied.sources).toEqual([]);
      expect(applied.evidenceMode).not.toBe("model-knowledge-only");
      expect(applied.explanation.toLowerCase()).toMatch(/false|ψευδ/);
    }

    const searchOff = applyEvidence({
      label: "False",
      confidence: 0.8,
      explanation: "The meeting did not happen.",
      claimText: english,
      sourceUrls: [],
      evidence: [],
      searchEnabled: false,
      uiLanguage: "en",
    });
    expect(searchOff.label).toBe("Unverifiable");
    expect(searchOff.explanation.toLowerCase()).toContain("false");
  });

  it("keeps a stable fact from model knowledge when search returns nothing", () => {
    const stable = applyEvidence({
      label: "True",
      confidence: 0.8,
      explanation: "Paris is the capital of France.",
      claimText: "Paris is the capital of France and has been for generations.",
      sourceUrls: [],
      evidence: [],
      searchEnabled: true,
      allowModelKnowledge: true,
      uiLanguage: "en",
    });
    expect(stable.label).toBe("True");
    expect(stable.confidence).toBeLessThanOrEqual(0.55);
    expect(stable.evidenceMode).toBe("model-knowledge-only");

    const news = applyEvidence({
      label: "True",
      confidence: 0.8,
      explanation: "The fee changed in 2024.",
      claimText: "The marina fee doubled in 2024.",
      sourceUrls: [],
      evidence: [],
      searchEnabled: true,
      allowModelKnowledge: true,
      uiLanguage: "en",
    });
    expect(news.label).toBe("Unverifiable");
  });
});

describe("relevance and contradiction", () => {
  it("does not mark False from a different detail that does not deny the claim", () => {
    const claim = "Two were in critical condition.";
    const quote = "the survivors were treated for cold exposure";
    const evidence = [
      {
        url: "https://www.cbc.ca/news/coast-guard",
        title: "Coast Guard survivors",
        snippet: `Two survivors were ${quote} and their condition was monitored.`,
      },
    ];
    expect(hasContradictingSpan(claim, `The CBC report says "${quote}".`, evidence)).toBe(false);
    const applied = applyEvidence({
      label: "False",
      confidence: 0.9,
      explanation: `The CBC report says "${quote}".`,
      claimText: claim,
      sourceUrls: [evidence[0].url],
      evidence,
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("Unverifiable");
    expect(applied.explanation.toLowerCase()).toContain("does not");
    expect(applied.sources).toEqual([]);
  });

  it("drops a source that does not share the claim's key name", () => {
    const claim = "A guide reached the summit of Kilimanjaro at dawn.";
    const crash = {
      url: "https://www.dw.com/en/helicopter-crash",
      title: "Helicopter crash",
      snippet: "A rescue helicopter crashed in the Alps during a training flight, DW reported.",
    };
    expect(isRelevantEvidence(claim, crash)).toBe(false);
    const applied = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "Reports confirm the climb.",
      claimText: claim,
      sourceUrls: [crash.url],
      evidence: [crash],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("Unverifiable");
    expect(applied.sources).toEqual([]);
    expect(
      isRelevantEvidence(claim, {
        title: "Kilimanjaro summit",
        snippet: "A guide reached the summit of Kilimanjaro at dawn, park staff said.",
      }),
    ).toBe(true);
  });

  it("accepts a surname when the claim's longest token is a given name", () => {
    const macron = "Emmanuel Macron signed the defence bill.";
    const page = {
      url: "https://www.reuters.com/world/europe/macron-bill",
      title: "Macron signs defence bill",
      snippet: "Macron signed the defence bill after the cabinet meeting, Reuters reported.",
    };
    expect(isRelevantEvidence(macron, page)).toBe(true);
    expect(
      isRelevantEvidence("Donald Trump signed the bill.", {
        title: "Donald Tusk in Brussels",
        snippet: "Donald Tusk visited Brussels for budget talks.",
      }),
    ).toBe(false);
    const applied = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "Reuters reports that Macron signed the bill.",
      claimText: macron,
      sourceUrls: [page.url],
      evidence: [page],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("True");
    expect(applied.sources).toHaveLength(1);

    const zelensky = "Volodymyr Zelensky met allied leaders in Kyiv.";
    expect(
      isRelevantEvidence(zelensky, {
        title: "Zelenskyy in Kyiv",
        snippet: "Zelenskyy met allied leaders in Kyiv on Tuesday.",
      }),
    ).toBe(true);
  });

  it("treats died as killed and wounded as injured, and not died as drowned", () => {
    const killed = "The driver was killed in the crash.";
    const died = {
      url: "https://apnews.com/article/crash",
      title: "Fatal crash",
      snippet: "The driver died in the crash, police said.",
    };
    expect(missingSpecificDetail(killed, [died])).toBe(false);
    const applied = applyEvidence({
      label: "True",
      confidence: 0.88,
      explanation: "Police said the driver died in the crash.",
      claimText: killed,
      sourceUrls: [died.url],
      evidence: [died],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("True");

    const injured = "Two passengers were injured.";
    expect(
      missingSpecificDetail(injured, [
        { title: "Collision", snippet: "Two passengers were wounded and taken for treatment." },
      ]),
    ).toBe(false);
    expect(
      missingSpecificDetail("The sailor drowned after the boat capsized.", [
        { title: "Capsized boat", snippet: "The sailor died after the boat capsized." },
      ]),
    ).toBe(true);
  });

  it("drops a page the model marked irrelevant even when that page states the core fact", () => {
    const claim = "Emmanuel Macron signed the defence bill.";
    const page = {
      url: "https://www.reuters.com/world/europe/macron-bill",
      title: "Macron signs defence bill",
      snippet: "Macron signed the defence bill after the cabinet meeting.",
    };
    const applied = applyEvidence({
      label: "True",
      confidence: 0.84,
      explanation: "The report says Macron signed the bill.",
      claimText: claim,
      sourceUrls: [page.url],
      evidence: [page],
      relevance: { [canonicalUrl(page.url)]: false },
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("Unverifiable");
    expect(applied.sources).toHaveLength(0);
  });

  it("drops an off-topic page and a page the verifier marked irrelevant", () => {
    const claim = "Disposable vapes will be banned across Britain next year.";
    expect(
      isRelevantEvidence(claim, {
        title: "Cosmetology catalogue",
        snippet: "Grayson College lists courses in colour and salon management.",
      }),
    ).toBe(false);
    const minutes = "https://example.com/minutes";
    const shop = "https://shopping.example/advent";
    const applied = applyEvidence({
      label: "True",
      confidence: 0.8,
      explanation: "The minutes record the vote.",
      claimText: "The council voted 7 to 2 on Monday.",
      sourceUrls: [minutes, shop],
      evidence: [
        {
          url: minutes,
          title: "Council minutes",
          snippet: "The council voted 7 to 2 on Monday.",
        },
        {
          url: shop,
          title: "Council Bluffs advent calendar",
          snippet: "The council gift shop lists an advent calendar for the holiday.",
        },
      ],
      relevance: { [canonicalUrl(shop)]: false, [canonicalUrl(minutes)]: true },
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.sources.map((source) => source.url)).toEqual([minutes]);
  });

  it("does not let a rate stand in for a count, and a relevant:false flag is a veto", () => {
    const claim = "4.9 million adults in the UK smoke.";
    const page = {
      url: "https://www.ons.gov.uk/peoplepopulationandcommunity/healthandsocialcare/drugusealcoholandsmoking",
      title: "Adult smoking habits in the UK",
      snippet: "ONS figures show 9.8% of adults in the UK smoke.",
    };
    expect(isStatisticalClaim(claim)).toBe(true);
    expect(isRelevantEvidence(claim, page)).toBe(true);
    const applied = applyEvidence({
      label: "True",
      confidence: 0.8,
      explanation: "The survey reports the same adult smoking rate.",
      claimText: claim,
      sourceUrls: [page.url],
      evidence: [page],
      relevance: { [canonicalUrl(page.url)]: false },
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("Unverifiable");
    expect(applied.sources).toHaveLength(0);
    const withPopulation = {
      ...page,
      snippet: "ONS figures show 9.8% of 50 million adults in the UK smoke.",
    };
    const converted = applyEvidence({
      label: "True",
      confidence: 0.8,
      explanation: "9.8% of 50 million adults is 4.9 million.",
      claimText: claim,
      sourceUrls: [withPopulation.url],
      evidence: [withPopulation],
      relevance: { [canonicalUrl(withPopulation.url)]: true },
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(missingSpecificDetail(claim, [withPopulation])).toBe(false);
    expect(converted.label).toBe("True");
  });

  it("does not treat a different predicate as a contradiction", () => {
    const claim = "The council voted 7 to 2.";
    const quote = "The meeting lasted 90 minutes";
    const evidence = [
      {
        url: "https://example.com/minutes",
        title: "Council minutes",
        snippet: "The meeting lasted 90 minutes before the members left.",
      },
    ];
    expect(hasContradictingSpan(claim, `The minutes say "${quote} before the members left."`, evidence)).toBe(false);
    const applied = applyEvidence({
      label: "False",
      confidence: 0.9,
      explanation: `The minutes say "${quote} before the members left."`,
      claimText: claim,
      sourceUrls: [evidence[0].url],
      evidence,
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("Unverifiable");
  });

  it("does not mark True when the citation misses the claim's specific condition", () => {
    const claim = "Two people were bitten and two were in critical condition.";
    const page = {
      url: "https://apnews.com/article/shark-bite",
      title: "Shark bite",
      snippet: "A shark bit two people near the beach.",
    };
    expect(missingSpecificDetail(claim, [page])).toBe(true);
    const applied = applyEvidence({
      label: "True",
      confidence: 0.86,
      explanation: "Reports confirm the shark bite.",
      claimText: claim,
      sourceUrls: [page.url],
      evidence: [page],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("Unverifiable");
    expect(applied.explanation.toLowerCase()).toContain("specific detail");
    expect(applied.sources.map((source) => source.url)).toEqual([page.url]);
    const greek = applyEvidence({
      ...{
        label: "True" as const,
        confidence: 0.86,
        explanation: "Reports confirm the shark bite.",
        claimText: claim,
        sourceUrls: [page.url],
        evidence: [page],
        searchEnabled: true,
        uiLanguage: "el" as const,
      },
    });
    expect(greek.explanation).toContain("συγκεκριμένη λεπτομέρεια");
  });

  it("keeps True when the rescue count is confirmed and a secondary detail is absent", () => {
    const claim = "Sixteen people were rescued after sending a mayday on Friday.";
    const page = {
      url: "https://apnews.com/article/coast-guard",
      title: "Coast Guard rescue",
      snippet: "Sixteen people were rescued west of Ensenada, the Coast Guard said.",
    };
    expect(missingSpecificDetail(claim, [page])).toBe(false);
    const applied = applyEvidence({
      label: "True",
      confidence: 0.86,
      explanation: "Reports confirm the rescue.",
      claimText: claim,
      sourceUrls: [page.url],
      evidence: [page],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("True");
  });

  it("keeps True when outlets confirm the distance and place", () => {
    const claim = "The boat was 140 miles west of Ensenada.";
    const page = {
      url: "https://apnews.com/article/ensenada",
      title: "Rescue west of Ensenada",
      snippet: "The vessel was 140 miles west of Ensenada when the crew was found.",
    };
    expect(missingSpecificDetail(claim, [page])).toBe(false);
    const applied = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "The Coast Guard reported the position.",
      claimText: claim,
      sourceUrls: [page.url],
      evidence: [page],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("True");
    const different = {
      ...page,
      snippet: "The vessel was 40 miles west of Ensenada when the crew was found.",
    };
    expect(missingSpecificDetail(claim, [different])).toBe(true);
  });

  it("keeps the main vaping figure when the age bound is missing from the page", () => {
    const claim = "5.4 million people aged 16 and over vape in Britain.";
    const page = {
      url: "https://www.ons.gov.uk/vaping",
      title: "Adult vaping",
      snippet: "An estimated 5.4 million people vape in Britain, the survey said.",
    };
    expect(missingSpecificDetail(claim, [page])).toBe(false);
    expect(
      missingSpecificDetail(claim, [
        { title: "Vaping ages", snippet: "People aged 16 and over were asked about vaping." },
      ]),
    ).toBe(true);
  });

  it("keeps True when the cited snippet contains the council figures", () => {
    const applied = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "The minutes record the vote.",
      claimText: "The council voted 7 to 2 on Monday.",
      sourceUrls: [minutes.url],
      evidence: [minutes],
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(applied.label).toBe("True");
  });
});

describe("syndicated copies", () => {
  const rescue =
    "Sixteen people were rescued from a panga 140 miles west of Ensenada after the vessel began taking on water in heavy seas.";

  it("does not treat a paraphrase of a one-sentence paste as a reprint", () => {
    const claim = "Emmanuel Macron said the driver was killed in the crash.";
    expect(
      isSyndicatedCopy(
        {
          url: "https://www.reuters.com/world/europe/macron-crash",
          title: "Macron on the crash",
          snippet: "Macron said the driver died in the crash outside Paris.",
        },
        null,
        claim,
        null,
        claim,
      ),
    ).toBe(false);
  });

  it("treats a republished paragraph as a copy, including on a known syndicator", () => {
    expect(
      isSyndicatedCopy(
        {
          url: "https://www.mymotherlode.com/news/local/rescue",
          title: "Coast Guard rescue",
          snippet: rescue,
        },
        "Coast Guard rescue",
        `${rescue} The search continued until dawn.`,
        "apnews.com",
      ),
    ).toBe(true);
    const cited = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "A local site reported the rescue.",
      claimText: "Sixteen people were rescued 140 miles west of Ensenada.",
      sourceUrls: ["https://www.mymotherlode.com/news/local/rescue"],
      evidence: [
        {
          url: "https://www.mymotherlode.com/news/local/rescue",
          title: "Coast Guard rescue",
          snippet: rescue,
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleTitle: "Coast Guard rescue",
      articleText: `${rescue} The search continued until dawn.`,
    });
    expect(cited.label).toBe("Unverifiable");
    expect(cited.sources).toEqual([]);
  });

  it("does not confirm a quote that a Greek rewrite repeats", () => {
    const article =
      "Η αρχαιολόγος είπε ότι είμαστε οι πρώτοι άνθρωποι που αγγίζουμε αυτά τα αντικείμενα μετά από χιλιάδες χρόνια στη θάλασσα.";
    const quote =
      "Είμαστε οι πρώτοι άνθρωποι που αγγίζουμε αυτά τα αντικείμενα μετά από χιλιάδες χρόνια στη θάλασσα.";
    const copy = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "Another site repeated the archaeologist.",
      claimText: quote,
      sourceUrls: ["https://www.alfavita.gr/koinonia/navagio"],
      evidence: [
        {
          url: "https://www.alfavita.gr/koinonia/navagio",
          title: "Ναυάγιο",
          snippet: `${quote} αναφέρει η Καθημερινή.`,
        },
      ],
      searchEnabled: true,
      uiLanguage: "el",
      articleDomain: "kathimerini.gr",
      articleTitle: "Ναυάγιο στην Αττάλεια",
      articleText: article,
    });
    expect(copy.label).toBe("Unverifiable");
    expect(copy.sources).toEqual([]);
    const liberal = applyEvidence({
      label: "True",
      confidence: 0.8,
      explanation: "A rewrite carried the agency copy.",
      claimText: quote,
      sourceUrls: ["https://www.liberal.gr/news/navagio"],
      evidence: [
        {
          url: "https://www.liberal.gr/news/navagio",
          title: "Το ναυάγιο",
          snippet: "Το δημοσίευμα της Καθημερινής μεταφέρει τη δήλωση χωρίς νέα στοιχεία από το πρακτορείο.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "el",
      articleDomain: "kathimerini.gr",
      articleTitle: "Ναυάγιο στην Αττάλεια",
      articleText: "Καθημερινή. Η ανασκαφή συνεχίστηκε την Τρίτη με την ομάδα στο πεδίο.",
    });
    expect(liberal.label).toBe("Unverifiable");
  });

  it("keeps another newsroom's account of the same Binance hack", () => {
    const title = "Crypto giant Binance hit by hack suspected to be largest in history";
    const claim =
      "Cryptocurrency giant Binance said on Thursday that $6.3bn (£4.7bn) of digital assets have been impacted by what is thought to be the biggest crypto hack on record.";
    const article = `${claim} The world's biggest crypto exchange said about half of those assets had been frozen.`;
    const reuters = {
      url: "https://www.reuters.com/technology/binance-hack-2026-10-30/",
      title: "Binance says $6.3 billion crypto hack may be the largest on record",
      snippet:
        "Binance said $6.3 billion of digital assets were affected in a hack it described as possibly the largest crypto theft on record. About half of the assets were frozen.",
    };
    expect(isRelevantEvidence(claim, reuters)).toBe(true);
    expect(isSyndicatedCopy(reuters, title, article, "bbc.com", claim)).toBe(false);
    const applied = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "Reuters reports the same $6.3 billion figure for the Binance hack.",
      claimText: claim,
      sourceUrls: [reuters.url],
      evidence: [reuters],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "bbc.com",
      articleTitle: title,
      articleText: article,
    });
    expect(applied.label).toBe("True");
    expect(applied.unverifiableReason).toBeNull();
    expect(applied.sources.map((source) => source.url)).toEqual([reuters.url]);

    const sameHeadline = {
      url: "https://news.sky.com/story/binance-hack-13450001",
      title,
      snippet: claim,
    };
    expect(isSyndicatedCopy(sameHeadline, title, article, "bbc.com", claim)).toBe(false);
    expect(possibleTextDependence(sameHeadline, title, article, claim)).toBe(true);

    const greekClaim = "Κρυπτονομίσματα όπως η Binance έχασαν 6,3 δισ. δολάρια σε χάκερ.";
    const greekPage = {
      url: "https://www.kathimerini.gr/economy/binance-hacker/",
      title: "Η Binance δέχθηκε χάκερ που μπορεί να είναι το μεγαλύτερο στην ιστορία",
      snippet: "Η Binance ανακοίνωσε απώλειες 6,3 δισ. δολαρίων από χάκερ.",
    };
    expect(isRelevantEvidence(greekClaim, greekPage)).toBe(true);
    expect(
      isSyndicatedCopy(
        greekPage,
        "Χάκερ στη Binance: το μεγαλύτερο πλήγμα στην ιστορία των κρυπτονομισμάτων",
        `${greekClaim} Η εταιρεία είπε ότι πάγωσε περίπου τα μισά κεφάλαια.`,
        "bbc.com",
        greekClaim,
      ),
    ).toBe(false);
  });

  it("keeps an independent account that does not repeat the article", () => {
    const applied = applyEvidence({
      label: "True",
      confidence: 0.9,
      explanation: "The Los Angeles Times reported the rescue.",
      claimText: "Sixteen people were rescued 140 miles west of Ensenada.",
      sourceUrls: ["https://www.latimes.com/california/rescue"],
      evidence: [
        {
          url: "https://www.latimes.com/california/rescue",
          title: "Coast Guard reaches a boat off Ensenada",
          snippet:
            "Local officials said the crew brought sixteen people ashore about 140 miles from the Baja coast.",
        },
      ],
      searchEnabled: true,
      uiLanguage: "en",
      articleDomain: "apnews.com",
      articleTitle: "Sixteen people rescued off Ensenada",
      articleText: `${rescue} The search continued until dawn.`,
    });
    expect(applied.label).toBe("True");
    expect(applied.sources.map((source) => source.url)).toEqual(["https://www.latimes.com/california/rescue"]);
  });
});

describe("canonicalUrl", () => {
  it("ignores a trailing slash and fragment", () => {
    expect(canonicalUrl("https://example.com/minutes/#vote")).toBe(
      "https://example.com/minutes",
    );
  });
});
