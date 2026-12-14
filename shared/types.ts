import type {
  DetectedLanguage,
  EvidenceMode,
  Label,
  UiLanguage,
} from "./labels";
import type { OutletKind } from "./reputation";

export interface SourceCitation {
  url: string;
  title: string;
  snippet: string;
}

/**
 * Which step produced an Unverifiable label. Absent or null on every other label.
 * A live report can be grouped by this field without reading the explanation.
 */
export type UnverifiableReason =
  | "not_searched_cap"
  | "search_failed"
  | "check_failed"
  | "no_results"
  | "evidence_filtered_irrelevant"
  | "evidence_filtered_copy"
  | "model_unverifiable"
  | "downgraded_missing_detail"
  | "downgraded_uncited"
  | "downgraded_not_contradiction"
  | "downgraded_entity_mismatch"
  | "model_only";

export interface SegmentResult {
  id: string;
  text: string;
  start: number;
  end: number;
  label: Label;
  confidence: number;
  explanation: string;
  sources: SourceCitation[];
  evidenceMode: EvidenceMode;
  /** Machine-readable cause. Null when the label is not Unverifiable. */
  unverifiableReason?: UnverifiableReason | null;
  /**
   * A cited page overlaps this article's wording. It can still corroborate.
   * Provenance, not this flag, is what rejects a copy.
   */
  possibleDependence?: boolean;
}

/**
 * `final` is an accuracy number. `provisional` is a faded number.
 * `cannot-assess` means a key claim, or every checkable claim, has no
 * confirmed or refuted source, so the gauge has no number.
 */
export type Assessment = "final" | "provisional" | "cannot-assess";

export interface SubScores {
  factualAccuracy: number | null;
  factualBasis: "measured" | "uncertain" | "commentary";
  sourcing: number | null;
  toneNeutrality: number | null;
  /** Null when the contradiction check did not finish. That is not a score of 100. */
  logicalConsistency: number | null;
}

export interface ScoreResult extends SubScores {
  /** Null when the article cannot be assessed. Tone stays on toneNeutrality. */
  overall: number | null;
  assessment: Assessment;
  verdict: string;
  counts: Record<Label, number>;
}

export interface Contradiction {
  a: string;
  b: string;
  explanation: string;
}

export interface AnalysisArticle {
  title: string | null;
  text: string;
  sourceDomain: string | null;
  sourceUrl: string | null;
  publishedAt: string | null;
  detectedLanguage: DetectedLanguage;
}

export interface SubrequestCounts {
  ingest: number;
  segment: number;
  evidence: number;
  verify: number;
  score: number;
  total: number;
}

export type SearchState = "ok" | "partial" | "unavailable";

export type SearchOutageReason =
  | "out_of_credits"
  | "unauthorized"
  | "rate_limited"
  | "upstream_error"
  | "failed";

export type SearchProviderName = "firecrawl" | "tavily";

export interface SearchStatus {
  state: SearchState;
  reason: SearchOutageReason | null;
  /** Provider that supplied the evidence. Null when search did not succeed. */
  provider: SearchProviderName | null;
}

export interface AnalysisResult {
  article: AnalysisArticle;
  segments: SegmentResult[];
  score: ScoreResult;
  contradictions: Contradiction[];
  truncated: boolean;
  /** True when budget, the deadline, or an error left some selected claims unchecked. */
  degraded: boolean;
  /** When this report was produced. Absent on results cached before this field existed. */
  analyzedAt?: string;
  /**
   * Selected claims labelled True, False, or Misleading that have at least one
   * relevant cited source. The verdict sentence uses this count and says
   * "confirmed or refuted". The provisional flag uses it too.
   */
  claimsVerified: number;
  /**
   * Selected checkable claims that cite a relevant independent page, whatever
   * the label. A citation on an Unverifiable claim is counted here and is not
   * a confirmed or refuted claim. The provisional flag uses claimsVerified.
   */
  claimsCovered: number;
  /**
   * Selected checkable claims in the coverage total. A personal account is not
   * selected, and a claim whose only pages are the article or a copy of it is left out.
   */
  claimsTotal: number;
  /**
   * True when live search is not ok, fewer than 40% of the coverage claims are
   * confirmed or refuted, or a material claim was left unchecked. The gauge is
   * provisional and the factual and sourcing figures are hidden. A key claim
   * with no confirmed or refuted source is cannot-assess instead, and this
   * flag stays false.
   */
  provisional: boolean;
  meta: {
    searchEnabled: boolean;
    searchDegraded: boolean;
    searchStatus: SearchStatus;
    model: string;
    uiLanguage: UiLanguage;
    requestId: string;
    extraction: "pasted" | "firecrawl" | "local" | "direct" | "tavily";
    warnings: string[];
    outlet: OutletKind;
    subrequests: SubrequestCounts;
    /** Lines removed as page navigation or related headlines. Absent on older payloads. */
    ignoredLines?: number;
    /**
     * True when the article text was cut at the character cap.
     * Absent on reports produced before this field existed.
     */
    articleTruncated?: boolean;
    /** Character length of the article text before that cap. */
    originalLength?: number;
    /**
     * True when the contradiction check did not finish. Absent on older payloads.
     * A finished check is false.
     */
    consistencyFailed?: boolean;
    /**
     * Set when the Tavily credit gate stopped further searches.
     * Absent on reports produced before this field existed.
     */
    creditLimit?: "tavily_daily" | "tavily_monthly" | null;
  };
}

export interface ArticlePreview {
  title: string | null;
  text: string;
  sourceUrl: string | null;
  publishedAt: string | null;
}

export type StageName = "ingest" | "segment" | "evidence" | "verify" | "score";

export interface StageEvent {
  stage: StageName;
  status: "start" | "done" | "progress";
  done?: number;
  total?: number;
}
