import type { Label, UiLanguage } from "./labels";
import { LABELS } from "./labels";
import { degradedClaimsSentence } from "./messages";
import type { OutletKind } from "./reputation";
import type { Assessment, ScoreResult, SearchState } from "./types";

/**
 * Accuracy only. Tone is reported beside the number and is not mixed in.
 * When the consistency check did not finish, its weight is dropped and the
 * other two are rescaled.
 */
export const WEIGHTS = {
  factual: 0.72,
  sourcing: 0.16,
  consistency: 0.12,
} as const;

export const FACT_POINTS = {
  True: 100,
  Misleading: 35,
  False: 0,
} as const;

const FALSE_PENALTY = 14;
const MISLEADING_PENALTY = 6;
const MAX_PENALTY = 36;
const SEARCH_OFF_CAP = 68;
const COMMENTARY_CAP = 64;
const LOW_COVERAGE_CAP = 70;
const LOW_COVERAGE_THRESHOLD = 0.25;
const OPINION_CAP = 65;
const SATIRE_CAP = 42;
/** A listed satire outlet, not a model guess, is capped lower. */
const CONFIDENT_SATIRE_CAP = 25;
const LOW_CREDIBILITY_CAP = 44;
const SOURCING_CAP_NO_SEARCH = 30;
const CONTRADICTION_PENALTY = 15;
const CONTRADICTION_CAP = 30;
const NEUTRAL_FACTUAL = 50;
const COMMENTARY_FACTUAL = 60;
/** A thin or failed search is blended toward this prior so one cached hit cannot read as a confident score. */
const SCORE_PRIOR = NEUTRAL_FACTUAL;
/**
 * Confirmed or refuted claims below this share of the assessment pool, a search
 * that is not ok, or any material claim left unchecked, make a number provisional.
 * Citations on Unverifiable claims do not count.
 */
export const PROVISIONAL_COVERAGE = 0.4;
/** Any sourced False stays out of the high band. A False headline or lede is low. */
const FALSE_BAND_CAP = 74;
const FALSE_KEY_CAP = 44;
/** A Not-checked or otherwise unsearched material claim cannot read as a finished high score. */
const UNCHECKED_CAP = 70;
/** A large share of unknown claims cannot read as high. */
const UNKNOWN_SHARE_CAP = 74;
const UNKNOWN_SHARE_THRESHOLD = 0.25;
const CHECKABLE = ["True", "False", "Misleading", "Unverifiable"] as const;

export interface ScoreSegment {
  label: Label;
  confidence: number;
  hasValidSource: boolean;
  tone?: number;
  /**
   * From claimImportance. Omitted means an ordinary sentence (weight 1).
   * Headline and lede claims are also marked keyClaim and weigh at least 6.
   */
  importance?: number;
  /** Headline, or the first checkable claim when it is the lede. */
  keyClaim?: boolean;
  /**
   * Unverifiable claims left outside the search budget are still shown, but they
   * stay in the score as unknown. Omitted means the claim was selected.
   * A claim whose only evidence is a copy of the article stays in the ratio
   * as uncovered, so a handful of sourced claims cannot score as full coverage.
   */
  inCoverage?: boolean;
  /**
   * An omitted claim that was never selected. False when it was omitted because
   * the only pages were the article itself. Omitted means it counts as unknown.
   */
  countsAsGap?: boolean;
  /**
   * A claim the run could not finish (budget, deadline, or an error) is shown
   * as Unverifiable. It stays out of the score unless it is a key claim, which
   * blocks a number.
   */
  countsTowardScore?: boolean;
  /**
   * True or Misleading kept from model knowledge, with no cited source.
   * Shown on the claim, and left out of the score.
   */
  modelKnowledge?: boolean;
}

export interface ScoreOptions {
  contradictionCount: number;
  searchEnabled: boolean;
  uiLanguage: UiLanguage;
  searchDegraded?: boolean;
  outlet?: OutletKind;
  degraded?: boolean;
  /**
   * True, False, or Misleading with a relevant source. The verdict sentence
   * and the provisional flag use this count.
   */
  claimsVerified?: number;
  /**
   * Any checkable label with a relevant independent source, Unverifiable included.
   * Kept for the report. It does not decide the provisional flag or sourcing.
   */
  claimsCovered?: number;
  claimsTotal?: number;
  /**
   * Hide factual and sourcing figures and pull the overall toward a neutral prior.
   * Set from isProvisionalScore. A cannot-assess result ignores it.
   */
  provisional?: boolean;
  /** The article's domain is a known satire outlet, so the lower satire cap applies. */
  confidentSatire?: boolean;
  /**
   * False when the contradiction check timed out, failed, or was skipped.
   * Omitted means the check finished. A failed check is not scored as 100.
   */
  consistencyChecked?: boolean;
}

/**
 * Provisional when search is on and not ok, when confirmed-or-refuted claims
 * are under 40% of the pool, or when a material claim was left unchecked.
 * An Unverifiable claim that merely cites a page does not count as verified.
 */
export function isProvisionalScore(input: {
  searchEnabled: boolean;
  searchState: SearchState;
  claimsVerified: number;
  claimsTotal: number;
  uncheckedMaterial?: number;
}): boolean {
  if (!input.searchEnabled) return false;
  if (input.searchState !== "ok") return true;
  if ((input.uncheckedMaterial ?? 0) > 0) return true;
  if (input.claimsTotal <= 0) return false;
  return input.claimsVerified / input.claimsTotal < PROVISIONAL_COVERAGE;
}

/** Importance weight. A headline or lede claim is never lighter than six ordinary sentences. */
export function claimWeight(segment: ScoreSegment): number {
  const shifted = Math.max(1, (segment.importance ?? 0) + 1);
  return segment.keyClaim ? Math.max(6, shifted) : shifted;
}

function isConfirmed(segment: ScoreSegment): boolean {
  return (
    (segment.label === "True" || segment.label === "False" || segment.label === "Misleading") &&
    segment.hasValidSource &&
    segment.modelKnowledge !== true &&
    segment.countsTowardScore !== false
  );
}

function isCheckableLabel(label: Label): boolean {
  return (CHECKABLE as readonly string[]).includes(label);
}

/**
 * Claims that occupy the accuracy denominator. Not-checked and unsearched
 * material claims stay here as unknown. A cut-short claim stays out unless
 * the caller marked it a key claim, which blocks a number separately.
 */
function inAssessment(segment: ScoreSegment): boolean {
  if (segment.modelKnowledge) return false;
  if (segment.label === "Not checked") return segment.countsAsGap !== false;
  if (segment.countsTowardScore === false) return false;
  if (!isCheckableLabel(segment.label)) return false;
  if (segment.inCoverage === false) return segment.countsAsGap !== false;
  return true;
}

/**
 * `verified` is True, False, or Misleading with a relevant source.
 * `covered` is any checkable label with such a source, Unverifiable included.
 * `unchecked` is material claims left out of search. They are part of `total`.
 * Personal accounts are not checkable. A cut-short claim stays in the total
 * and is not verified, so a short run can still say how much was finished.
 */
export function coverageOf(segments: ScoreSegment[]): {
  verified: number;
  covered: number;
  total: number;
  unchecked: number;
} {
  let verified = 0;
  let covered = 0;
  let total = 0;
  let unchecked = 0;
  for (const segment of segments) {
    if (segment.modelKnowledge) continue;
    if (segment.label === "Not checked") {
      if (segment.countsAsGap === false) continue;
      total += 1;
      unchecked += 1;
      continue;
    }
    if (!isCheckableLabel(segment.label)) continue;
    if (segment.inCoverage === false) {
      if (segment.countsAsGap === false || segment.countsTowardScore === false) continue;
      total += 1;
      unchecked += 1;
      continue;
    }
    total += 1;
    if (segment.countsTowardScore === false) continue;
    if (segment.hasValidSource) covered += 1;
    if (isConfirmed(segment)) verified += 1;
  }
  return { verified, covered, total, unchecked };
}

export function emptyCounts(): Record<Label, number> {
  return {
    True: 0,
    False: 0,
    Misleading: 0,
    Unverifiable: 0,
    "Not checked": 0,
    Opinion: 0,
    Personal: 0,
    Rhetorical: 0,
  };
}

function isKeyGap(segment: ScoreSegment): boolean {
  if (!segment.keyClaim || segment.modelKnowledge) return false;
  if (segment.label === "Not checked") return segment.countsAsGap !== false;
  if (!isCheckableLabel(segment.label)) return false;
  return !isConfirmed(segment);
}

export function aggregateScore(segments: ScoreSegment[], options: ScoreOptions): ScoreResult {
  const counts = emptyCounts();
  for (const segment of segments) counts[segment.label] += 1;

  if (segments.length === 0) {
    return {
      factualAccuracy: null,
      factualBasis: "uncertain",
      sourcing: null,
      toneNeutrality: null,
      logicalConsistency: null,
      overall: null,
      assessment: "cannot-assess",
      verdict: options.uiLanguage === "el" ? "Δεν υπάρχει κείμενο προς ανάλυση." : "There is nothing to analyse.",
      counts,
    };
  }

  const countsInScore = (segment: ScoreSegment) =>
    segment.countsTowardScore !== false && segment.modelKnowledge !== true;
  const pool = segments.filter(inAssessment);
  const confirmed = pool.filter(isConfirmed);
  const checkable = segments.filter(
    (segment) => segment.modelKnowledge !== true && isCheckableLabel(segment.label),
  );
  const outsideSearch = checkable.filter(
    (segment) => segment.inCoverage === false && segment.countsAsGap !== false && segment.countsTowardScore !== false,
  ).length;
  const cutShort = checkable.some((segment) => segment.countsTowardScore === false);
  const nothingScored = pool.length === 0 && cutShort;
  const uncheckedMaterial = pool.filter(
    (segment) => segment.label === "Not checked" || segment.inCoverage === false,
  ).length;
  const keyGap = segments.some(isKeyGap);
  const cannotAssess =
    options.searchEnabled && (keyGap || (pool.length > 0 && confirmed.length === 0 && !nothingScored));

  let decidedW = 0;
  let unknownW = 0;
  let points = 0;
  for (const segment of pool) {
    if (isConfirmed(segment)) {
      const confidence = Math.min(1, Math.max(0.25, segment.confidence));
      const weight = claimWeight(segment) * confidence;
      decidedW += weight;
      points += weight * FACT_POINTS[segment.label as keyof typeof FACT_POINTS];
    } else {
      unknownW += claimWeight(segment);
    }
  }
  const totalW = decidedW + unknownW;
  const measured = decidedW > 0 ? points / decidedW : null;
  const factualAccuracy =
    checkable.length === 0 || nothingScored
      ? null
      : round(
          measured === null || totalW === 0
            ? NEUTRAL_FACTUAL
            : (measured * decidedW + NEUTRAL_FACTUAL * unknownW) / totalW,
        );

  let sourcing: number | null = null;
  if (pool.length > 0) {
    const sourced = pool.filter(isConfirmed).reduce((sum, segment) => sum + claimWeight(segment), 0);
    const weight = pool.reduce((sum, segment) => sum + claimWeight(segment), 0);
    sourcing = weight === 0 ? 0 : round((100 * sourced) / weight);
    if (!options.searchEnabled) sourcing = Math.min(sourcing, SOURCING_CAP_NO_SEARCH);
  }

  const toneSource = segments.filter((segment) => countsInScore(segment) && segment.label !== "Not checked");
  const tones = (toneSource.length > 0 ? toneSource : segments).map((segment) => segment.tone ?? 100);
  const averageTone = tones.reduce((sum, value) => sum + value, 0) / tones.length;
  const worstTone = Math.min(...tones);
  const toneNeutrality = round(averageTone * 0.7 + worstTone * 0.3);

  const consistencyKnown = options.consistencyChecked !== false;
  const logicalConsistency = !consistencyKnown
    ? null
    : segments.length < 2 || options.contradictionCount <= 0
      ? 100
      : Math.max(0, 100 - Math.min(CONTRADICTION_CAP, options.contradictionCount * CONTRADICTION_PENALTY));

  const outlet = options.outlet ?? "news";
  const satireCap = options.confidentSatire ? CONFIDENT_SATIRE_CAP : SATIRE_CAP;
  const opinionPiece = !nothingScored && (options.outlet === "opinion" || isMostlyOpinion(counts));
  const modelKnowledgeCount = segments.filter((segment) => segment.modelKnowledge).length;
  const decidedShare = pool.length === 0 ? 1 : confirmed.length / pool.length;
  const factualBasis: ScoreResult["factualBasis"] = nothingScored
    ? "uncertain"
    : checkable.length === 0
      ? modelKnowledgeCount > 0
        ? "uncertain"
        : "commentary"
      : decidedShare < 0.6 || confirmed.length === 0
        ? "uncertain"
        : "measured";

  const factualForMix = factualAccuracy ?? (factualBasis === "commentary" ? COMMENTARY_FACTUAL : NEUTRAL_FACTUAL);
  const sourcingForMix = sourcing ?? 40;

  let falseCount = 0;
  let misleadingCount = 0;
  let keyFalse = false;
  for (const segment of pool) {
    if (!isConfirmed(segment)) continue;
    if (segment.label === "False") {
      falseCount += 1;
      if (segment.keyClaim) keyFalse = true;
    }
    if (segment.label === "Misleading") misleadingCount += 1;
  }
  const penalty = Math.min(MAX_PENALTY, falseCount * FALSE_PENALTY + misleadingCount * MISLEADING_PENALTY);
  const unknownShare = totalW === 0 ? 0 : unknownW / totalW;

  let overall = clamp(round(accuracyOf(factualForMix, sourcingForMix, logicalConsistency) - penalty), 0, 100);
  if (opinionPiece && factualBasis !== "commentary" && outlet !== "satire" && outlet !== "low-credibility") {
    const opinionScore = accuracyOf(factualForMix, sourcingForMix, logicalConsistency, {
      factual: 0.66,
      sourcing: 0.18,
      consistency: logicalConsistency == null ? 0 : 0.16,
    });
    overall = Math.min(OPINION_CAP, clamp(round(opinionScore - penalty), 0, 100));
  }
  if (factualBasis === "commentary") overall = Math.min(overall, COMMENTARY_CAP);
  if (!options.searchEnabled) overall = Math.min(overall, SEARCH_OFF_CAP);
  if (!options.degraded && pool.length >= 4 && decidedShare < LOW_COVERAGE_THRESHOLD) {
    overall = Math.min(overall, LOW_COVERAGE_CAP);
  }
  overall = applyTrustCaps(overall, outlet, satireCap);

  const tally = coverageOf(segments);
  const verifiedForShrink = options.claimsVerified ?? tally.verified;
  const totalForShrink = options.claimsTotal ?? tally.total;
  let provisional =
    !cannotAssess && (options.provisional === true || (options.searchEnabled && uncheckedMaterial > 0));
  if (provisional) {
    const ratio = totalForShrink > 0 ? clamp(verifiedForShrink / totalForShrink, 0, 1) : 0;
    const weight = 0.62 + 0.38 * ratio;
    overall = round(SCORE_PRIOR + (overall - SCORE_PRIOR) * weight);
    overall = applyTrustCaps(overall, outlet, satireCap);
    if (opinionPiece && factualBasis !== "commentary" && outlet !== "satire" && outlet !== "low-credibility") {
      overall = Math.min(overall, OPINION_CAP);
    }
    if (factualBasis === "commentary") overall = Math.min(overall, COMMENTARY_CAP);
  }
  if (!cannotAssess && unknownShare >= UNKNOWN_SHARE_THRESHOLD) overall = Math.min(overall, UNKNOWN_SHARE_CAP);
  if (!cannotAssess && uncheckedMaterial > 0) overall = Math.min(overall, UNCHECKED_CAP);
  if (!cannotAssess && falseCount > 0) overall = Math.min(overall, keyFalse ? FALSE_KEY_CAP : FALSE_BAND_CAP);
  if (!cannotAssess) overall = applyTrustCaps(overall, outlet, satireCap);

  const assessment: Assessment = cannotAssess ? "cannot-assess" : provisional ? "provisional" : "final";
  const poolCounts = emptyCounts();
  for (const segment of pool) if (segment.label !== "Not checked") poolCounts[segment.label] += 1;

  const verdict = buildVerdict(
    {
      overall: cannotAssess ? null : overall,
      cannotAssess,
      counts,
      poolCounts,
      outsideSearch,
      factualBasis,
      searchEnabled: options.searchEnabled,
      searchDegraded: options.searchDegraded === true,
      outlet,
      opinionPiece,
      thin: segments.length <= 1,
      degraded: options.degraded === true,
      claimsVerified: options.claimsTotal !== undefined ? (options.claimsVerified ?? 0) : tally.verified,
      claimsTotal: options.claimsTotal !== undefined ? options.claimsTotal : tally.total,
      modelKnowledge: modelKnowledgeCount,
      consistencyChecked: options.consistencyChecked !== false,
    },
    options.uiLanguage,
  );

  return {
    factualAccuracy: cannotAssess || provisional ? null : factualAccuracy,
    factualBasis,
    sourcing: cannotAssess || provisional ? null : sourcing,
    toneNeutrality,
    logicalConsistency,
    overall: cannotAssess ? null : overall,
    assessment,
    verdict,
    counts,
  };
}

function accuracyOf(
  factual: number,
  sourcing: number,
  consistency: number | null,
  weights: { factual: number; sourcing: number; consistency: number } = {
    factual: WEIGHTS.factual,
    sourcing: WEIGHTS.sourcing,
    consistency: consistency == null ? 0 : WEIGHTS.consistency,
  },
): number {
  const consistencyWeight = consistency == null ? 0 : weights.consistency;
  const sum = weights.factual + weights.sourcing + consistencyWeight;
  if (sum === 0) return factual;
  return (
    (weights.factual / sum) * factual +
    (weights.sourcing / sum) * sourcing +
    (consistencyWeight / sum) * (consistency ?? 0)
  );
}

function applyTrustCaps(overall: number, outlet: OutletKind, satireCap: number): number {
  let next = overall;
  if (outlet === "satire") next = Math.min(next, satireCap);
  if (outlet === "low-credibility") next = Math.min(next, LOW_CREDIBILITY_CAP);
  return next;
}

/**
 * Opinion passages must be a strict majority of the passages that are checkable,
 * unverifiable, opinion, or rhetorical. Personal accounts are not in that set.
 * One threshold: more than half. A news story that quotes a few evaluations does not qualify.
 */
const OPINION_MAJORITY = 0.5;

function isMostlyOpinion(counts: Record<Label, number>): boolean {
  const considered =
    counts.True +
    counts.False +
    counts.Misleading +
    counts.Unverifiable +
    counts.Opinion +
    counts.Rhetorical;
  return considered > 0 && counts.Opinion / considered > OPINION_MAJORITY;
}

function buildVerdict(
  input: {
    overall: number | null;
    cannotAssess: boolean;
    counts: Record<Label, number>;
    poolCounts: Record<Label, number>;
    outsideSearch: number;
    factualBasis: ScoreResult["factualBasis"];
    searchEnabled: boolean;
    searchDegraded: boolean;
    outlet: OutletKind;
    opinionPiece: boolean;
    thin: boolean;
    degraded: boolean;
    claimsVerified: number;
    claimsTotal: number;
    modelKnowledge: number;
    consistencyChecked: boolean;
  },
  lang: UiLanguage,
): string {
  const {
    overall,
    cannotAssess,
    counts,
    poolCounts,
    outsideSearch,
    factualBasis,
    searchEnabled,
    searchDegraded,
    outlet,
    opinionPiece,
    thin,
    degraded,
    claimsVerified,
    claimsTotal,
    modelKnowledge,
    consistencyChecked,
  } = input;
  const checked = poolCounts.True + poolCounts.False + poolCounts.Misleading;
  const checkable = checked + poolCounts.Unverifiable;
  const parts: string[] = [];

  if (cannotAssess) {
    if (outlet === "satire") {
      parts.push(
        lang === "el"
          ? "Το κείμενο δεν μπορεί να αξιολογηθεί. Είναι σάτιρα, όχι είδηση."
          : "This article cannot be assessed. It is satire, not news.",
      );
    } else if (outlet === "low-credibility") {
      parts.push(
        lang === "el"
          ? "Το κείμενο δεν μπορεί να αξιολογηθεί. Η πηγή έχει ιστορικό αναξιόπιστων ισχυρισμών."
          : "This article cannot be assessed. The outlet has a record of unreliable claims.",
      );
    } else if (searchDegraded && checked === 0) {
      parts.push(
        lang === "el"
          ? "Το κείμενο δεν μπορεί να αξιολογηθεί: η ζωντανή αναζήτηση απέτυχε."
          : "This article cannot be assessed: live search failed.",
      );
    } else {
      parts.push(
        lang === "el" ? "Το κείμενο δεν μπορεί να αξιολογηθεί." : "This article cannot be assessed.",
      );
    }
  } else if (outlet === "satire") {
    parts.push(
      lang === "el"
        ? `Το κείμενο βαθμολογείται με ${overall}/100 και είναι σάτιρα, όχι είδηση.`
        : `The article scores ${overall}/100 and is satire, not news.`,
    );
  } else if (outlet === "low-credibility") {
    parts.push(
      lang === "el"
        ? `Το κείμενο βαθμολογείται με ${overall}/100. Η πηγή έχει ιστορικό αναξιόπιστων ισχυρισμών.`
        : `The article scores ${overall}/100. The outlet has a record of unreliable claims.`,
    );
  } else if (factualBasis === "commentary") {
    parts.push(
      lang === "el"
        ? `Το κείμενο βαθμολογείται με ${overall}/100 και είναι κυρίως γνώμη ή σχόλιο, όχι σύνολο ελέγξιμων ισχυρισμών.`
        : `The article scores ${overall}/100 and is mostly opinion or commentary, not a set of checkable claims.`,
    );
  } else if (opinionPiece) {
    parts.push(
      lang === "el"
        ? `Το κείμενο βαθμολογείται με ${overall}/100 και είναι κυρίως γνώμη.`
        : `The article scores ${overall}/100 and is mostly opinion.`,
    );
  } else if (searchDegraded && checked === 0) {
    parts.push(
      lang === "el"
        ? `Το κείμενο βαθμολογείται με ${overall}/100, αλλά αυτό δεν είναι κρίση αξιοπιστίας: η ζωντανή αναζήτηση απέτυχε.`
        : `The article scores ${overall}/100, but that is not a credibility judgement: live search failed.`,
    );
  } else {
    parts.push(
      lang === "el" ? `Το κείμενο βαθμολογείται με ${overall}/100.` : `The article scores ${overall}/100.`,
    );
  }

  if (degraded && claimsTotal > 0) {
    parts.push(degradedClaimsSentence(lang, claimsVerified, claimsTotal, poolCounts));
  } else if (thin && checked === 0 && checkable > 0) {
    parts.push(
      lang === "el"
        ? "Η σελίδα είχε πολύ λίγο κείμενο άρθρου για να ελεγχθεί ένας πραγματολογικός ισχυρισμός."
        : "The page had too little article text to check a factual claim.",
    );
  } else if (claimsTotal > 0) {
    parts.push(
      lang === "el"
        ? `Επιβεβαιώθηκαν ή απορρίφθηκαν ${claimsVerified} από ${claimsTotal} ισχυρισμούς: ${elAdj(poolCounts.True, "αληθής", "αληθείς")}, ${elAdj(poolCounts.False, "ψευδής", "ψευδείς")}, ${elAdj(poolCounts.Misleading, "παραπλανητικός", "παραπλανητικοί")} και ${elAdj(poolCounts.Unverifiable, "μη επαληθεύσιμος", "μη επαληθεύσιμοι")}.`
        : `${claimsVerified} of ${claimsTotal} claims confirmed or refuted (${poolCounts.True} true, ${poolCounts.False} false, ${poolCounts.Misleading} misleading, ${poolCounts.Unverifiable} unverifiable).`,
    );
  }
  if (outlet === "unknown") {
    parts.push(
      lang === "el"
        ? "Το κείμενο επικολλήθηκε, οπότε η πηγή είναι άγνωστη και ο βαθμός δεν είναι κρίση φήμης ενός μέσου."
        : "The text was pasted, so the outlet is unknown and this score is not a reputation judgement.",
    );
  }
  if (outsideSearch > 0) {
    parts.push(
      lang === "el"
        ? outsideSearch === 1
          ? "1 ισχυρισμός έμεινε εκτός αναζήτησης και μετρά ως άγνωστος."
          : `${outsideSearch} ισχυρισμοί έμειναν εκτός αναζήτησης και μετρούν ως άγνωστοι.`
        : outsideSearch === 1
          ? "1 further claim was outside this search and counts as unknown."
          : `${outsideSearch} further claims were outside this search and count as unknown.`,
    );
  }
  const notChecked = counts["Not checked"];
  if (notChecked > 0) {
    parts.push(
      lang === "el"
        ? notChecked === 1
          ? "1 ισχυρισμός δεν ελέγχθηκε, για εξοικονόμηση μονάδων αναζήτησης, και μετρά ως άγνωστος."
          : `${notChecked} ισχυρισμοί δεν ελέγχθηκαν, για εξοικονόμηση μονάδων αναζήτησης, και μετρούν ως άγνωστοι.`
        : notChecked === 1
          ? "1 claim was not checked, to save search credits. It counts as unknown."
          : `${notChecked} claims were not checked, to save search credits. They count as unknown.`,
    );
  }
  if (counts.Personal > 0) {
    parts.push(
      lang === "el"
        ? `${counts.Personal} ${counts.Personal === 1 ? "απόσπασμα είναι προσωπική μαρτυρία" : "αποσπάσματα είναι προσωπικές μαρτυρίες"}.`
        : `${counts.Personal} ${counts.Personal === 1 ? "passage is a personal account" : "passages are personal accounts"}.`,
    );
  }
  if (counts.Opinion > 0) {
    parts.push(
      lang === "el"
        ? `${counts.Opinion} ${counts.Opinion === 1 ? "απόσπασμα χαρακτηρίστηκε γνώμη" : "αποσπάσματα χαρακτηρίστηκαν γνώμη"}.`
        : `${counts.Opinion} ${counts.Opinion === 1 ? "passage is labelled opinion" : "passages are labelled opinion"}.`,
    );
  }
  if (counts.Rhetorical > 0) {
    parts.push(
      lang === "el"
        ? `${counts.Rhetorical} ${counts.Rhetorical === 1 ? "απόσπασμα είναι ρητορικό" : "αποσπάσματα είναι ρητορικά"}.`
        : `${counts.Rhetorical} ${counts.Rhetorical === 1 ? "passage is rhetorical" : "passages are rhetorical"}.`,
    );
  }
  if (searchDegraded && checked > 0) {
    parts.push(
      lang === "el"
        ? "Μέρος της αναζήτησης απέτυχε, οπότε οι κενές παραπομπές δεν σημαίνουν επιβεβαίωση."
        : "Part of the search failed, so missing citations are not a confirmation.",
    );
  }
  if (!searchEnabled) {
    parts.push(
      lang === "el"
        ? "Η ζωντανή αναζήτηση δεν ήταν διαθέσιμη, οπότε οι πραγματολογικές ετικέτες στηρίζονται μόνο στη γνώση του μοντέλου και δεν θεωρούνται επαληθευμένες."
        : "Live web search was unavailable, so factual labels are model-knowledge-only and are not treated as verified.",
    );
  } else if (modelKnowledge > 0) {
    parts.push(
      lang === "el"
        ? modelKnowledge === 1
          ? "1 ισχυρισμός έχει ετικέτα μόνο από τη γνώση του μοντέλου και δεν μετρά στον βαθμό."
          : `${modelKnowledge} ισχυρισμοί έχουν ετικέτα μόνο από τη γνώση του μοντέλου και δεν μετρούν στον βαθμό.`
        : modelKnowledge === 1
          ? "1 claim is labelled from model knowledge and is not included in the score."
          : `${modelKnowledge} claims are labelled from model knowledge and are not included in the score.`,
    );
  }
  if (!consistencyChecked && !thin) {
    parts.push(
      lang === "el"
        ? "Ο έλεγχος συνέπειας δεν ολοκληρώθηκε και δεν μετρά ως πλήρης."
        : "The consistency check did not finish, so it is not scored as consistent.",
    );
  }
  return parts.join(" ");
}

function elAdj(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function round(value: number): number {
  return Math.round(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function assertLabelCoverage(counts: Record<Label, number>): void {
  for (const label of LABELS) {
    if (typeof counts[label] !== "number") {
      throw new Error(`missing count for ${label}`);
    }
  }
}
