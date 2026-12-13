import { applyEvidence, canonicalUrl, isIndependent, possibleTextDependence } from "../citations";
import { inferClaimType } from "../classify";
import { aggregateScore, type ScoreSegment } from "../score";
import { agreement, precisionRecall, type MetricReport } from "./metrics";
import { CLASS_CASES, GATE_CASES, PROVENANCE_CASES, type GateCase } from "./cases";

export interface EvalReport {
  classification: MetricReport;
  gate: MetricReport;
  provenance: MetricReport;
  agreement: number;
  factCheckCounts: Record<string, Record<string, number>>;
}

function segment(label: ScoreSegment["label"], hasValidSource = true): ScoreSegment {
  return { label, confidence: 1, hasValidSource, tone: 100 };
}

function gateLabel(row: GateCase): string {
  const explanation = row.quote ? `The check says "${row.quote}".` : "The recorded page bears on the claim.";
  const applied = applyEvidence({
    label: row.modelLabel,
    confidence: 0.8,
    explanation,
    claimText: row.claim,
    sourceUrls: [row.evidenceUrl],
    evidence: [{ url: row.evidenceUrl, title: row.evidenceTitle, snippet: row.evidenceSnippet }],
    relevance: row.relevant === undefined ? undefined : { [canonicalUrl(row.evidenceUrl)]: row.relevant },
    searchEnabled: true,
    uiLanguage: row.lang,
  });
  return applied.label;
}

function provenanceLabel(row: (typeof PROVENANCE_CASES)[number]): string {
  const independent = isIndependent(
    { url: row.url, title: row.title, snippet: row.snippet },
    {
      articleDomain: row.articleDomain,
      articleTitle: row.articleTitle,
      articleText: row.articleText,
      claimText: row.snippet,
    },
  );
  const dependence = possibleTextDependence(
    { url: row.url, title: row.title, snippet: row.snippet },
    row.articleTitle,
    row.articleText,
    row.snippet,
  );
  return `${independent ? "independent" : "dependent"}:${dependence ? "flagged" : "clear"}`;
}

/** Runs the offline checks twice. Agreement is 1 when nothing is random. */
export function evaluateAll(): EvalReport {
  const classRows = CLASS_CASES.map((row) => ({ gold: row.gold, predicted: inferClaimType(row.text) }));
  const gateRows = GATE_CASES.map((row) => ({ gold: row.gold, predicted: gateLabel(row) }));
  const provenanceRows = PROVENANCE_CASES.map((row) => ({
    gold: `${row.independent ? "independent" : "dependent"}:${row.possibleDependence ? "flagged" : "clear"}`,
    predicted: provenanceLabel(row),
  }));
  const counts: Record<string, Record<string, number>> = {};
  for (const row of GATE_CASES) {
    if (row.origin !== "fact-check") continue;
    counts[row.lang] ??= {};
    counts[row.lang][row.gold] = (counts[row.lang][row.gold] ?? 0) + 1;
  }
  return {
    classification: precisionRecall(classRows),
    gate: precisionRecall(gateRows),
    provenance: precisionRecall(provenanceRows),
    agreement: agreement(
      [...classRows, ...gateRows, ...provenanceRows].map((row) => row.predicted),
      [...classRows, ...gateRows, ...provenanceRows].map((row) => row.predicted),
    ),
    factCheckCounts: counts,
  };
}

/**
 * The five score examples from the review, measured on the current formula.
 * Before this change they were 96, 81, 100, 53 provisional, and 70 not provisional.
 */
export function reviewScoreExamples(): { id: string; assessment: string; overall: number | null }[] {
  const headlineGap = aggregateScore(
    [...Array.from({ length: 11 }, () => segment("True")), { ...segment("Unverifiable", false), keyClaim: true }],
    { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
  );
  const headlineFalse = aggregateScore(
    [...Array.from({ length: 11 }, () => segment("True")), { ...segment("False"), keyClaim: true }],
    { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
  );
  const unchecked = aggregateScore(
    [
      ...Array.from({ length: 12 }, () => segment("True")),
      { ...segment("Not checked", false), inCoverage: false, countsAsGap: true, countsTowardScore: false },
    ],
    { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
  );
  const allUnknown = aggregateScore(
    Array.from({ length: 12 }, () => segment("Unverifiable", false)),
    { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
  );
  const citedUnknown = aggregateScore(
    Array.from({ length: 4 }, () => segment("Unverifiable", true)),
    { contradictionCount: 0, searchEnabled: true, uiLanguage: "en" },
  );
  return [headlineGap, headlineFalse, unchecked, allUnknown, citedUnknown].map((score, index) => ({
    id: ["headline-gap", "headline-false", "unchecked", "all-unknown", "cited-unknown"][index],
    assessment: score.assessment,
    overall: score.overall,
  }));
}
