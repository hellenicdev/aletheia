const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** Evidence published longer before the event than this is stale. */
const STALE_BEFORE_MS = 180 * 24 * 60 * 60 * 1000;

export type EvidenceFreshness = "fresh" | "undated" | "stale";

/**
 * The date the claim is about. A date written in the claim wins. Otherwise
 * the article's publish time is the event. Returns UTC milliseconds.
 */
export function claimEventTime(claim: string, articlePublishedAt: string | null): number | null {
  const iso = claim.match(/\b((?:19|20)\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) {
    const time = Date.parse(`${iso[1]}-${iso[2]}-${iso[3]}T00:00:00Z`);
    if (!Number.isNaN(time)) return time;
  }
  const dayFirst = claim.match(
    new RegExp(`\\b(\\d{1,2})\\s+(${MONTHS.join("|")})\\s+((?:19|20)\\d{2})\\b`, "i"),
  );
  if (dayFirst) {
    const time = monthTime(dayFirst[2], Number(dayFirst[1]), Number(dayFirst[3]));
    if (time != null) return time;
  }
  const monthFirst = claim.match(
    new RegExp(`\\b(${MONTHS.join("|")})\\s+(\\d{1,2}),?\\s+((?:19|20)\\d{2})\\b`, "i"),
  );
  if (monthFirst) {
    const time = monthTime(monthFirst[1], Number(monthFirst[2]), Number(monthFirst[3]));
    if (time != null) return time;
  }
  const monthYear = claim.match(new RegExp(`\\b(${MONTHS.join("|")})\\s+((?:19|20)\\d{2})\\b`, "i"));
  if (monthYear) {
    const time = monthTime(monthYear[1], 1, Number(monthYear[2]));
    if (time != null) return time;
  }
  const year = claim.match(/\b(?:19|20)\d{2}\b/);
  if (year) return Date.UTC(Number(year[0]), 0, 1);
  if (articlePublishedAt) {
    const time = Date.parse(articlePublishedAt);
    if (!Number.isNaN(time)) return time;
  }
  return null;
}

function monthTime(month: string, day: number, year: number): number | null {
  const index = MONTHS.indexOf(month.toLowerCase());
  if (index < 0 || day < 1 || day > 31) return null;
  return Date.UTC(year, index, day);
}

/**
 * Fresh evidence is published near the event or after it. Stale evidence is
 * much older. A missing date is neither.
 */
export function evidenceFreshness(
  publishedAt: string | null | undefined,
  eventMs: number | null,
): EvidenceFreshness {
  if (!publishedAt || eventMs == null) return "undated";
  const published = Date.parse(publishedAt);
  if (Number.isNaN(published)) return "undated";
  if (published < eventMs - STALE_BEFORE_MS) return "stale";
  return "fresh";
}

export function isStaleEvidence(
  publishedAt: string | null | undefined,
  claim: string,
  articlePublishedAt: string | null,
): boolean {
  return evidenceFreshness(publishedAt, claimEventTime(claim, articlePublishedAt)) === "stale";
}

const FRESHNESS_RANK: Record<EvidenceFreshness, number> = { fresh: 0, undated: 1, stale: 2 };

/** Fresh pages first, then undated, then stale. Source rank breaks ties. */
export function orderEvidence<T extends { url: string; publishedAt?: string | null }>(
  items: T[],
  claim: string,
  articlePublishedAt: string | null,
  sourceRank: (url: string) => number,
): T[] {
  const event = claimEventTime(claim, articlePublishedAt);
  return [...items].sort((left, right) => {
    const gap =
      FRESHNESS_RANK[evidenceFreshness(left.publishedAt, event)] -
      FRESHNESS_RANK[evidenceFreshness(right.publishedAt, event)];
    if (gap !== 0) return gap;
    return sourceRank(left.url) - sourceRank(right.url);
  });
}
