import { describe, expect, it } from "vitest";
import { aggregateScore, coverageOf, isProvisionalScore, PROVISIONAL_COVERAGE, type ScoreSegment } from "./score";

function segment(
  label: ScoreSegment["label"],
  confidence = 1,
  hasValidSource = true,
): ScoreSegment {
  return { label, confidence, hasValidSource };
}

describe("aggregateScore", () => {
  it("scores fully supported claims at 100", () => {
    const score = aggregateScore(
      [segment("True"), segment("True"), segment("True")],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.overall).toBe(100);
    expect(score.factualAccuracy).toBe(100);
    expect(score.sourcing).toBe(100);
    expect(score.toneNeutrality).toBe(100);
    expect(score.logicalConsistency).toBe(100);
    expect(score.verdict).toContain("100/100");
    expect(score.verdict).toContain("3 of 3");
  });

  it("punishes contradicted claims", () => {
    const score = aggregateScore(
      [segment("False"), segment("False")],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.factualAccuracy).toBe(0);
    expect(score.overall).toBe(0);
    expect(score.verdict).toContain("2 of 2");
    expect(score.verdict).toContain("2 false");
  });

  it("weights a single false claim below a clean report", () => {
    const score = aggregateScore(
      [segment("True"), segment("True"), segment("False")],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.factualAccuracy).toBe(67);
    expect(score.overall).toBe(62);
    expect(score.verdict).toContain("3 of 3");
    expect(score.verdict).toContain("1 false");
  });

  it("caps commentary that has no checkable claims", () => {
    const score = aggregateScore(
      [segment("Opinion", 0.8, false), segment("Opinion", 0.8, false), segment("Opinion", 0.8, false)],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.factualBasis).toBe("commentary");
    expect(score.factualAccuracy).toBeNull();
    expect(score.overall).toBe(62);
    expect(score.verdict).toContain("opinion or commentary");
  });

  it("caps the score when live search is off and says so", () => {
    const score = aggregateScore(
      [segment("True"), segment("True")],
      { contradictionCount: 0, searchEnabled: false, uiLanguage: "en" },
    );
    expect(score.sourcing).toBe(30);
    expect(score.overall).toBe(68);
    expect(score.verdict).toContain("model-knowledge-only");
  });

  it("lowers logical consistency a little for one contradiction and keeps it high when unsure", () => {
    const none = aggregateScore(
      [segment("True"), segment("True")],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(none.logicalConsistency).toBe(100);
    const score = aggregateScore(
      [segment("True"), segment("True")],
      { contradictionCount: 1, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.logicalConsistency).toBe(85);
    expect(score.overall).toBe(98);
    const several = aggregateScore(
      [segment("True"), segment("True")],
      { contradictionCount: 3, searchEnabled: true, uiLanguage: "en" },
    );
    expect(several.logicalConsistency).toBe(70);
    expect(several.overall).toBe(96);
  });

  it("does not treat an all-unverifiable piece as confirmed", () => {
    const score = aggregateScore(
      [segment("Unverifiable", 0.4, false), segment("Unverifiable", 0.4, false)],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "el" },
    );
    expect(score.factualBasis).toBe("uncertain");
    expect(score.assessment).toBe("cannot-assess");
    expect(score.overall).toBeNull();
    expect(score.factualAccuracy).toBeNull();
    expect(score.sourcing).toBeNull();
    expect(score.verdict).toContain("δεν μπορεί να αξιολογηθεί");
    expect(score.verdict).toMatch(/[\u0370-\u03FF]/);
    expect(score.verdict).toContain("0 από 2");
  });

  it("does not let a cut-short run drag the score of the claims that were checked", () => {
    const checked = [
      ...Array.from({ length: 3 }, () => segment("True")),
      ...Array.from({ length: 9 }, () => ({ ...segment("Unverifiable", 0.3, false), countsTowardScore: false })),
    ];
    const score = aggregateScore(checked, {
      contradictionCount: 0,
      searchEnabled: true,
      searchDegraded: true,
      uiLanguage: "en",
      degraded: true,
      claimsVerified: 3,
      claimsTotal: 12,
    });
    expect(score.overall).toBe(100);
    expect(score.factualAccuracy).toBe(100);
    expect(score.sourcing).toBe(100);
    expect(score.verdict).toContain(
      "Only 3 of 12 claims could be verified (3 true, 0 false, 0 misleading, 0 unverifiable).",
    );
    expect(score.verdict).not.toContain("factual claims were checked");
    expect(score.counts.Unverifiable).toBe(9);
    const greek = aggregateScore(checked, {
      contradictionCount: 0,
      searchEnabled: true,
      searchDegraded: true,
      uiLanguage: "el",
      degraded: true,
      claimsVerified: 3,
      claimsTotal: 12,
    });
    expect(greek.verdict).toContain(
      "Επαληθεύτηκαν μόνο 3 από 12 ισχυρισμούς (3 αληθείς, 0 ψευδείς, 0 παραπλανητικοί, 0 μη επαληθεύσιμοι).",
    );
    expect(greek.verdict).not.toContain("Ελέγχθηκαν");
    expect(greek.overall).toBe(100);
  });

  it("scores a run where nothing could be verified as uncertain rather than a failed search pool", () => {
    const score = aggregateScore(
      Array.from({ length: 12 }, () => ({ ...segment("Unverifiable", 0.3, false), countsTowardScore: false })),
      {
        contradictionCount: 0,
        searchEnabled: true,
        searchDegraded: true,
        uiLanguage: "en",
        degraded: true,
        claimsVerified: 0,
        claimsTotal: 12,
      },
    );
    expect(score.factualAccuracy).toBeNull();
    expect(score.sourcing).toBeNull();
    expect(score.factualBasis).toBe("uncertain");
    expect(score.overall).toBe(54);
    expect(score.verdict).toContain(
      "Only 0 of 12 claims could be verified (0 true, 0 false, 0 misleading, 0 unverifiable).",
    );
    expect(score.verdict).not.toContain("factual claims were checked");
    expect(score.verdict).toContain("live search failed");
    expect(score.verdict).not.toContain("mostly opinion");
    expect(score.verdict).not.toContain("opinion or commentary");
  });

  it("pulls a thin provisional score toward a neutral prior and hides factual figures", () => {
    const shown = aggregateScore(
      [segment("True"), segment("True")],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    const covered = aggregateScore(
      [segment("True"), segment("True")],
      {
        contradictionCount: 0,
        searchEnabled: true,
        uiLanguage: "en",
        provisional: true,
        claimsVerified: 2,
        claimsTotal: 2,
      },
    );
    expect(shown.factualAccuracy).toBe(100);
    expect(shown.overall).toBe(100);
    expect(covered.overall).toBe(shown.overall);
    expect(covered.factualAccuracy).toBeNull();
    expect(covered.sourcing).toBeNull();

    const thin = aggregateScore(
      [
        segment("True"),
        ...Array.from({ length: 11 }, () => ({
          ...segment("Unverifiable", 0.3, false),
          countsTowardScore: false,
        })),
      ],
      {
        contradictionCount: 0,
        searchEnabled: true,
        uiLanguage: "en",
        provisional: true,
        claimsVerified: 1,
        claimsTotal: 12,
      },
    );
    expect(thin.factualAccuracy).toBeNull();
    expect(thin.sourcing).toBeNull();
    expect(thin.overall).toBe(83);
    expect(thin.verdict).toContain("83/100");
  });

  it("does not let a provisional blend lift a satire or low-credibility cap", () => {
    const satire = aggregateScore([segment("True")], {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
      outlet: "satire",
      provisional: true,
      claimsVerified: 0,
      claimsTotal: 9,
    });
    const low = aggregateScore([segment("True")], {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
      outlet: "low-credibility",
      provisional: true,
      claimsVerified: 0,
      claimsTotal: 9,
    });
    expect(satire.overall).toBeLessThanOrEqual(42);
    expect(low.overall).toBeLessThanOrEqual(44);
    const listed = aggregateScore(
      Array.from({ length: 6 }, () => segment("True")),
      {
        contradictionCount: 0,
        searchEnabled: true,
        uiLanguage: "en",
        outlet: "satire",
        confidentSatire: true,
      },
    );
    expect(listed.overall).toBe(25);
  });

  it("uses one rule for provisional coverage and a search that is not ok", () => {
    expect(
      isProvisionalScore({ searchEnabled: false, searchState: "ok", claimsVerified: 0, claimsTotal: 2 }),
    ).toBe(false);
    expect(
      isProvisionalScore({ searchEnabled: true, searchState: "ok", claimsVerified: 12, claimsTotal: 12 }),
    ).toBe(false);
    expect(
      isProvisionalScore({ searchEnabled: true, searchState: "ok", claimsVerified: 6, claimsTotal: 12 }),
    ).toBe(false);
    expect(
      isProvisionalScore({ searchEnabled: true, searchState: "ok", claimsVerified: 4, claimsTotal: 9 }),
    ).toBe(false);
    expect(
      isProvisionalScore({ searchEnabled: true, searchState: "ok", claimsVerified: 3, claimsTotal: 9 }),
    ).toBe(true);
    expect(
      isProvisionalScore({ searchEnabled: true, searchState: "ok", claimsVerified: 1, claimsTotal: 12 }),
    ).toBe(true);
    expect(
      isProvisionalScore({ searchEnabled: true, searchState: "partial", claimsVerified: 1, claimsTotal: 12 }),
    ).toBe(true);
    expect(
      isProvisionalScore({ searchEnabled: true, searchState: "partial", claimsVerified: 1, claimsTotal: 9 }),
    ).toBe(true);
    expect(
      isProvisionalScore({ searchEnabled: true, searchState: "unavailable", claimsVerified: 0, claimsTotal: 12 }),
    ).toBe(true);
    expect(
      isProvisionalScore({ searchEnabled: true, searchState: "ok", claimsVerified: 0, claimsTotal: 0 }),
    ).toBe(false);
  });

  it("returns a zero score for an empty article", () => {
    const score = aggregateScore([], {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(score.overall).toBeNull();
    expect(score.assessment).toBe("cannot-assess");
    expect(score.counts.True).toBe(0);
  });

  it("pulls a mostly unchecked article below a fully checked one", () => {
    const thin = aggregateScore(
      [
        ...Array.from({ length: 5 }, () => segment("True")),
        ...Array.from({ length: 15 }, () => segment("Unverifiable", 0.3, false)),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    const solid = aggregateScore(
      Array.from({ length: 8 }, () => segment("True")),
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(thin.factualAccuracy).toBeLessThan(80);
    expect(thin.overall).toBeLessThanOrEqual(70);
    expect(thin.verdict).toContain("5 of 20");
    expect(solid.overall).toBeGreaterThan(70);
    expect(thin.verdict).not.toBe(solid.verdict);
  });

  it("caps satire and low-credibility outlets under 50", () => {
    const supported = Array.from({ length: 6 }, () => segment("True"));
    const satire = aggregateScore(supported, {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
      outlet: "satire",
    });
    const low = aggregateScore(supported, {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
      outlet: "low-credibility",
    });
    expect(satire.overall).toBeLessThan(50);
    expect(satire.verdict).toContain("satire");
    expect(low.overall).toBeLessThan(50);
    expect(low.verdict).toContain("unreliable");
  });

  it("lets loaded language lower tone without erasing a true label", () => {
    const score = aggregateScore(
      [segment("True", 1, true), { ...segment("True"), tone: 20 }],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.toneNeutrality).toBeLessThan(90);
  });

  it("keeps Not checked claims out of the unverifiable count and the score", () => {
    const checked = aggregateScore([segment("True")], {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
    });
    const withSkipped = aggregateScore(
      [segment("True"), { ...segment("Not checked", 0, false), tone: 0 }],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(withSkipped.assessment).toBe("provisional");
    expect(withSkipped.overall).toBeLessThanOrEqual(70);
    expect(withSkipped.overall).not.toBe(checked.overall);
    expect(withSkipped.toneNeutrality).toBe(checked.toneNeutrality);
    expect(withSkipped.counts["Not checked"]).toBe(1);
    expect(withSkipped.counts.Unverifiable).toBe(0);
    expect(withSkipped.verdict).toContain("1 claim was not checked, to save search credits.");
    expect(withSkipped.verdict).toContain("0 unverifiable");
    const greek = aggregateScore(
      [segment("True"), segment("Not checked", 0, false)],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "el" },
    );
    expect(greek.verdict).toContain("1 ισχυρισμός δεν ελέγχθηκε");
    expect(coverageOf([segment("True"), segment("Not checked", 0, false)])).toEqual({
      verified: 1,
      covered: 1,
      total: 2,
      unchecked: 1,
    });
  });

  it("scores selected claims and ignores factual claims that were not searched", () => {
    const checked = aggregateScore(
      [
        ...Array.from({ length: 8 }, () => segment("True")),
        ...Array.from({ length: 12 }, () => ({ ...segment("Unverifiable", 0.3, false), inCoverage: false })),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(checked.overall).toBeLessThanOrEqual(70);
    expect(checked.assessment).toBe("provisional");
    expect(checked.verdict).toContain("8 of 20");
    expect(checked.verdict).toContain("outside this search");
    expect(checked.verdict).toContain("count as unknown");
    expect(checked.counts.Unverifiable).toBe(12);
  });

  it("keeps an echo-only claim in the coverage denominator as uncovered", () => {
    const segments = [
      segment("True"),
      segment("Unverifiable", 0.4, true),
      segment("Unverifiable", 0.3, false),
    ];
    expect(coverageOf(segments)).toEqual({ verified: 1, covered: 2, total: 3, unchecked: 0 });
    const score = aggregateScore(segments, {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(score.verdict).toContain("1 of 3");
    expect(score.verdict).not.toContain("outside this search");
    const dropped = aggregateScore(segments.slice(0, 2), {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(score.overall ?? 0).toBeLessThan(dropped.overall ?? 0);
  });

  it("marks a handful of sourced claims provisional when copies stay in the total", () => {
    const sourced = [
      segment("True"),
      segment("True"),
      segment("True"),
      segment("Unverifiable", 0.8, true),
    ];
    const copies = Array.from({ length: 8 }, () => segment("Unverifiable", 0.35, false));
    expect(coverageOf([...sourced, ...copies])).toEqual({ verified: 3, covered: 4, total: 12, unchecked: 0 });
    expect(
      isProvisionalScore({ searchEnabled: true, searchState: "ok", claimsVerified: 4, claimsTotal: 12 }),
    ).toBe(true);
    const score = aggregateScore([...sourced, ...copies], {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
      claimsVerified: 3,
      claimsTotal: 12,
      provisional: true,
    });
    expect(score.overall).toBe(58);
    expect(score.assessment).toBe("provisional");
  });

  it("uses singular grammar when one claim was outside the search", () => {
    const score = aggregateScore(
      [segment("True"), { ...segment("Unverifiable", 0.3, false), inCoverage: false }],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.verdict).toContain("1 further claim was outside this search and counts as unknown");
    expect(score.verdict).not.toContain("and do not count");
    const greek = aggregateScore(
      [segment("True"), { ...segment("Unverifiable", 0.3, false), inCoverage: false }],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "el" },
    );
    expect(greek.verdict).toContain("μετρά ως άγνωστος");
    expect(greek.verdict).not.toContain("δεν μετρούν");
  });

  it("describes an opinion outlet as mostly opinion and caps the score", () => {
    const score = aggregateScore([segment("True"), segment("True")], {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
      outlet: "opinion",
    });
    expect(score.verdict).toContain("mostly opinion");
    expect(score.overall).toBeLessThanOrEqual(65);
  });

  it("caps coverage only when fewer than a quarter of the selected claims were decided", () => {
    const sparse = aggregateScore(
      [segment("True"), ...Array.from({ length: 7 }, () => segment("Unverifiable", 0.4, true))],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    const half = aggregateScore(
      [
        ...Array.from({ length: 4 }, () => segment("True")),
        ...Array.from({ length: 4 }, () => segment("Unverifiable", 0.4, true)),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(sparse.overall).toBeLessThanOrEqual(70);
    expect(half.overall).toBeGreaterThan(70);
  });

  it("calls a piece mostly opinion only when opinion passages are a majority", () => {
    const minority = aggregateScore(
      [
        ...Array.from({ length: 3 }, () => segment("Opinion", 0.8, false)),
        ...Array.from({ length: 12 }, () => segment("True")),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(minority.verdict).not.toContain("mostly opinion");
    expect(minority.overall).toBeGreaterThan(65);
    const majority = aggregateScore(
      [
        ...Array.from({ length: 4 }, () => segment("Opinion", 0.8, false)),
        segment("True"),
        segment("True"),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "el" },
    );
    expect(majority.verdict).toContain("κυρίως γνώμη");
    expect(majority.overall).toBeLessThanOrEqual(65);
  });

  it("labels a column with many opinion passages as mostly opinion and scores it below straight news", () => {
    const column = aggregateScore(
      [
        ...Array.from({ length: 4 }, () => segment("Opinion", 0.8, false)),
        segment("True"),
        segment("True"),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    const news = aggregateScore(
      Array.from({ length: 6 }, () => segment("True")),
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(column.verdict).toContain("mostly opinion");
    expect(column.overall).toBeLessThanOrEqual(65);
    expect(column.overall ?? 0).toBeLessThan(news.overall ?? 0);
    const greek = aggregateScore(
      [
        ...Array.from({ length: 4 }, () => segment("Opinion", 0.8, false)),
        segment("True"),
        segment("True"),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "el" },
    );
    expect(greek.verdict).toContain("κυρίως γνώμη");
  });

  it("caps a mostly-opinion column at 65, below an all-true news score", () => {
    const column = aggregateScore(
      Array.from({ length: 6 }, () => segment("True")),
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en", outlet: "opinion" },
    );
    expect(column.verdict).toContain("mostly opinion");
    expect(column.overall).toBe(65);
  });

  it("says a thin page had too little text instead of zero-of-one", () => {
    const score = aggregateScore([segment("Unverifiable", 0.3, false)], {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(score.verdict).toContain("too little article text");
    expect(score.verdict).not.toContain("0 of 1");
  });

  it("says pasted text has an unknown outlet and does not add a reputation bonus", () => {
    const score = aggregateScore(
      [segment("True"), segment("True"), segment("True")],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en", outlet: "unknown" },
    );
    expect(score.overall).toBe(100);
    expect(score.verdict).toContain("outlet is unknown");
    expect(score.verdict).toContain("not a reputation judgement");
  });

  it("leaves model-knowledge labels out of the score", () => {
    const sourcedFalse = aggregateScore([segment("False")], {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
    });
    const withMemory = aggregateScore(
      [segment("False"), { ...segment("True", 0.55, false), modelKnowledge: true }],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(withMemory.factualAccuracy).toBe(sourcedFalse.factualAccuracy);
    expect(withMemory.overall).toBe(sourcedFalse.overall);
    expect(withMemory.verdict).toContain("1 claim is labelled from model knowledge");
    expect(withMemory.verdict).toContain("not included in the score");
    const rememberedFalse = aggregateScore(
      [segment("True"), { ...segment("False", 0.9, false), modelKnowledge: true }],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    const clean = aggregateScore([segment("True")], {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
    });
    expect(rememberedFalse.overall).toBe(clean.overall);
    expect(rememberedFalse.verdict).not.toContain("1 false");
    const greek = aggregateScore(
      [{ ...segment("True", 0.55, false), modelKnowledge: true }, segment("Unverifiable", 0.4, false)],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "el" },
    );
    expect(greek.verdict).toContain("γνώση του μοντέλου");
    expect(greek.verdict).toContain("δεν μετρά στον βαθμό");
  });

  it("gives false claims more influence than a low confidence would erase", () => {
    const score = aggregateScore(
      [segment("True", 1), segment("False", 0.5)],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.factualAccuracy).toBe(67);
  });
});

describe("demo-set reconstructions", () => {
  function toned(
    label: ScoreSegment["label"],
    tone: number,
    hasValidSource = true,
  ): ScoreSegment {
    return { label, confidence: 1, hasValidSource, tone };
  }

  it("does not call a news feature with personal accounts mostly opinion", () => {
    const segments = [
      ...Array.from({ length: 5 }, () => toned("True", 87)),
      ...Array.from({ length: 4 }, () => toned("Unverifiable", 87, false)),
      ...Array.from({ length: 5 }, () => toned("Personal", 87, false)),
    ];
    const tally = coverageOf(segments);
    expect(tally).toEqual({ verified: 5, covered: 5, total: 9, unchecked: 0 });
    expect(
      isProvisionalScore({
        searchEnabled: true,
        searchState: "ok",
        claimsVerified: tally.covered,
        claimsTotal: tally.total,
      }),
    ).toBe(false);
    const score = aggregateScore(segments, {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
      outlet: "news",
      claimsVerified: tally.verified,
      claimsTotal: tally.total,
    });
    expect(score.assessment).toBe("final");
    expect(score.overall).toBeLessThan(100);
    expect(score.verdict).not.toContain("mostly opinion");
    expect(score.verdict).toContain("5 of 9 claims confirmed or refuted");
    expect(score.verdict).toContain("personal account");
  });

  it("caps a real opinion column at 65, below the news feature", () => {
    const news = aggregateScore(
      [
        ...Array.from({ length: 5 }, () => toned("True", 87)),
        ...Array.from({ length: 4 }, () => toned("Unverifiable", 87, false)),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en", outlet: "news" },
    );
    const column = aggregateScore(
      [
        ...Array.from({ length: 5 }, () => toned("True", 76)),
        ...Array.from({ length: 6 }, () => toned("Unverifiable", 76, false)),
        ...Array.from({ length: 4 }, () => toned("Opinion", 76, false)),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en", outlet: "opinion" },
    );
    expect(column.verdict).toContain("mostly opinion");
    expect(column.overall).toBeLessThanOrEqual(65);
    expect(column.overall ?? 0).toBeLessThan(news.overall ?? 0);
  });

  it("does not treat unverifiable citations as confirmed coverage", () => {
    const clean = aggregateScore(
      [
        ...Array.from({ length: 4 }, () => toned("True", 94)),
        ...Array.from({ length: 4 }, () => toned("Unverifiable", 94, false)),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en", outlet: "news" },
    );
    const tally = coverageOf([
      ...Array.from({ length: 3 }, () => toned("True", 94)),
      ...Array.from({ length: 5 }, () => toned("Unverifiable", 94, true)),
    ]);
    expect(tally.covered / tally.total).toBeGreaterThanOrEqual(0.4);
    expect(tally.verified / tally.total).toBeLessThan(PROVISIONAL_COVERAGE);
    const withDetail = aggregateScore(
      [
        ...Array.from({ length: 3 }, () => toned("True", 94)),
        ...Array.from({ length: 5 }, () => toned("Unverifiable", 94, true)),
      ],
      {
        contradictionCount: 0,
        searchEnabled: true,
        uiLanguage: "en",
        outlet: "news",
        provisional: false,
        claimsVerified: tally.verified,
        claimsTotal: tally.total,
      },
    );
    expect(clean.overall).toBeLessThan(100);
    expect(withDetail.overall).toBeLessThan(clean.overall ?? 0);
    expect(withDetail.verdict).toContain("3 of 8 claims confirmed or refuted");
  });

  it("names the misleading count in a Greek news mix", () => {
    const segments = [
      ...Array.from({ length: 5 }, () => toned("True", 87)),
      toned("Misleading", 87),
      ...Array.from({ length: 2 }, () => toned("Unverifiable", 87, true)),
      ...Array.from({ length: 4 }, () => toned("Unverifiable", 87, false)),
    ];
    const tally = coverageOf(segments);
    expect(tally.covered / tally.total).toBeGreaterThanOrEqual(0.4);
    expect(
      isProvisionalScore({
        searchEnabled: true,
        searchState: "ok",
        claimsVerified: tally.covered,
        claimsTotal: tally.total,
      }),
    ).toBe(false);
    const score = aggregateScore(segments, {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "el",
      outlet: "news",
      claimsVerified: tally.verified,
      claimsTotal: tally.total,
    });
    expect(score.overall).toBeLessThan(100);
    expect(score.verdict).toContain("παραπλανητικ");
    expect(score.verdict).toContain(`${tally.verified} από ${tally.total}`);
  });

  it("keeps a known satire outlet at or under 25", () => {
    const score = aggregateScore(Array.from({ length: 6 }, () => toned("True", 63)), {
      contradictionCount: 0,
      searchEnabled: true,
      uiLanguage: "en",
      outlet: "satire",
      confidentSatire: true,
    });
    expect(score.overall).toBeLessThanOrEqual(25);
  });

  it("does not let personal accounts trigger or dilute mostly opinion", () => {
    const anecdotes = aggregateScore(
      [
        ...Array.from({ length: 5 }, () => toned("Personal", 90, false)),
        ...Array.from({ length: 2 }, () => toned("Opinion", 90, false)),
        ...Array.from({ length: 8 }, () => toned("True", 90)),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(anecdotes.verdict).not.toContain("mostly opinion");
    const column = aggregateScore(
      [
        ...Array.from({ length: 5 }, () => toned("Personal", 90, false)),
        ...Array.from({ length: 5 }, () => toned("Opinion", 90, false)),
        ...Array.from({ length: 2 }, () => toned("True", 90)),
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(column.verdict).toContain("mostly opinion");
    expect(column.overall).toBeLessThanOrEqual(65);
  });
});

describe("review examples", () => {
  it("cannot assess an invented headline that has no source", () => {
    const score = aggregateScore(
      [
        ...Array.from({ length: 11 }, () => segment("True")),
        { ...segment("Unverifiable", 0.4, false), keyClaim: true },
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.assessment).toBe("cannot-assess");
    expect(score.overall).toBeNull();
    expect(score.verdict).toContain("cannot be assessed");
    expect(score.toneNeutrality).toBe(100);
  });

  it("caps a sourced false headline out of the high band", () => {
    const score = aggregateScore(
      [
        ...Array.from({ length: 11 }, () => segment("True")),
        { ...segment("False"), keyClaim: true },
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.assessment).toBe("final");
    expect(score.overall).toBeLessThanOrEqual(44);
    expect(score.overall).toBe(44);
  });

  it("keeps an unchecked allegation in the score instead of scoring 100", () => {
    const score = aggregateScore(
      [
        ...Array.from({ length: 12 }, () => segment("True")),
        { ...segment("Not checked", 0, false), inCoverage: false, countsAsGap: true, countsTowardScore: false },
      ],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(score.assessment).toBe("provisional");
    expect(score.overall).toBeLessThanOrEqual(70);
    expect(score.overall).not.toBe(100);
    expect(score.verdict).toContain("not checked");
  });

  it("cannot assess when every claim is unverifiable, including ones that cite a page", () => {
    const bare = aggregateScore(
      Array.from({ length: 12 }, () => segment("Unverifiable", 0.4, false)),
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    const cited = aggregateScore(
      Array.from({ length: 4 }, () => segment("Unverifiable", 0.8, true)),
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(bare.assessment).toBe("cannot-assess");
    expect(bare.overall).toBeNull();
    expect(cited.assessment).toBe("cannot-assess");
    expect(cited.overall).toBeNull();
    expect(cited.sourcing).toBeNull();
  });

  it("reports tone separately and does not score a failed consistency check as 100", () => {
    const calm = aggregateScore(
      [segment("True"), segment("Unverifiable", 0.4, false)],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    const harsh = aggregateScore(
      [{ ...segment("True"), tone: 20 }, { ...segment("Unverifiable", 0.4, false), tone: 20 }],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
    );
    expect(calm.overall).toBe(harsh.overall);
    expect(calm.toneNeutrality).toBeGreaterThan(harsh.toneNeutrality ?? 0);
    const failed = aggregateScore(
      [segment("True"), segment("Unverifiable", 0.4, false)],
      { contradictionCount: 0, searchEnabled: true, uiLanguage: "en", consistencyChecked: false },
    );
    expect(failed.logicalConsistency).toBeNull();
    expect(failed.verdict).toContain("did not finish");
    expect(failed.overall).not.toBe(calm.overall);
  });
});
