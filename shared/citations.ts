import type { EvidenceMode, Label, UiLanguage } from "./labels";
import { inferClaimType, isAttributedClaim, isPersonalAccount } from "./classify";
import { anecdoteExplanation, opinionExplanation, rhetoricalExplanation, unverifiableExplanation } from "./messages";
import { tokenOverlap } from "./rank";
import { hostOf, isBlockedEvidenceHost, isSocialHost, sameOutlet } from "./reputation";
import type { SourceCitation, UnverifiableReason } from "./types";

export interface EvidenceItem {
  url: string;
  title: string;
  snippet: string;
  /** Present when the search provider returned one. Used to prefer fresh evidence. */
  publishedAt?: string | null;
}

export function canonicalUrl(url: string): string {
  try {
    const parsed = new URL(url.trim());
    parsed.hash = "";
    let serialized = parsed.toString();
    if (serialized.endsWith("/")) serialized = serialized.slice(0, -1);
    return serialized;
  } catch {
    return url.trim();
  }
}

export interface AppliedEvidence {
  label: Label;
  confidence: number;
  explanation: string;
  sources: SourceCitation[];
  evidenceMode: EvidenceMode;
  unverifiableReason: UnverifiableReason | null;
  /** Set when a kept page overlaps this article but is not a known republication. */
  possibleDependence?: boolean;
}

const DECIDED = new Set<Label>(["True", "False", "Misleading"]);

/**
 * Keep only URLs that were actually retrieved. A firm factual label without
 * a surviving citation is downgraded to Unverifiable. With search disabled,
 * sources are always empty and recent or numeric claims are not treated as verified.
 */
export function independentEvidence(
  items: EvidenceItem[],
  options: {
    articleDomain?: string | null;
    articleText?: string;
    articleTitle?: string | null;
    claimText: string;
  },
): EvidenceItem[] {
  return items.filter((item) => isIndependent(item, options));
}

export function isIndependent(
  item: EvidenceItem,
  options: {
    articleDomain?: string | null;
    articleText?: string;
    articleTitle?: string | null;
    claimText: string;
  },
): boolean {
  if (sameOutlet(item.url, options.articleDomain ?? null)) return false;
  if (isSocialHost(item.url)) return false;
  if (isBlockedEvidenceHost(item.url)) return false;
  if (isWireCopy(item.url)) return false;
  if (
    isSyndicatedCopy(
      item,
      options.articleTitle ?? null,
      options.articleText ?? "",
      options.articleDomain ?? null,
      options.claimText,
    )
  ) {
    return false;
  }
  if (isEcho(item.snippet, options.claimText, options.articleText ?? "", item.url)) return false;
  return true;
}

const WIRE_BYLINE =
  /\bassociated press\b|\(\s*ap\s*\)|(?:^|[\s—–|])ap\s*[—–|-]|[—–|-]\s*ap\s*$|\bvia the associated press\b/i;

const AP_CREDIT = /\bassociated press\b|\(\s*ap\s*\)/i;

/** A byline credit for a wire, ignored when the page is that wire's own site. */
const FOREIGN_WIRE_CREDITS: { pattern: RegExp; origins: string[] }[] = [
  { pattern: WIRE_BYLINE, origins: ["apnews.com"] },
  {
    pattern: /\bagence france-presse\b|\(\s*afp\s*\)|(?:^|[\s—–|])afp\s*[—–|-]|[—–|-]\s*afp\b/i,
    origins: ["afp.com"],
  },
  {
    pattern: /\(\s*reuters\s*\)|(?:^|[\s—–|])reuters\s*[—–:-]|[—–|-]\s*reuters\b|\bvia reuters\b/i,
    origins: ["reuters.com"],
  },
];

function articleIsAp(domain: string | null | undefined, title: string | null, text: string): boolean {
  const host = (domain ?? "").replace(/^www\./, "").toLowerCase();
  if (host === "apnews.com" || host.endsWith(".apnews.com")) return true;
  return WIRE_BYLINE.test(`${title ?? ""} ${text.slice(0, 700)}`);
}

/** A reprint of this article, or a page that credits a wire, is not a second source. */
export function isSyndicatedCopy(
  item: { url?: string; title?: string; snippet?: string },
  articleTitle: string | null,
  articleText: string,
  articleDomain?: string | null,
  claimText = "",
): boolean {
  const title = (item.title ?? "").replace(/\s+/g, " ").trim();
  const snippet = (item.snippet ?? "").replace(/\s+/g, " ").trim();
  const surface = `${title} ${snippet}`;
  if (creditsForeignWire(surface, item.url)) return true;
  if (articleIsAp(articleDomain, articleTitle, articleText) && AP_CREDIT.test(surface)) return true;
  const lead = articleText.replace(/\s+/g, " ").trim().slice(0, 500);
  // A matching headline is only a possible dependence. A verbatim stretch of
  // this article, or a long paraphrase of its lead, is a republication.
  // A one-sentence paste has no surrounding article to reprint.
  if (!articleIsTheClaim(articleText, claimText)) {
    if (snippet.length >= 48 && lead.length >= 48) {
      const window = snippet.slice(0, 48).toLowerCase();
      const claimNorm = claimText.toLowerCase();
      const quotesOnlyTheClaim = claimNorm.length >= 48 && claimNorm.includes(window);
      if (lead.toLowerCase().includes(window) && !quotesOnlyTheClaim) return true;
    }
    if (rewordedBody(lead, snippet, claimText)) return true;
    if (repeatsArticle(snippet, articleText, 8, claimText)) return true;
    if (repeatsArticle(title, articleText, 8, claimText)) return true;
  }
  if (
    isKnownSyndicator(item.url) &&
    (repeatsArticle(snippet, articleText, 5, claimText) ||
      repeatsArticle(title, articleText, 5, claimText) ||
      AP_CREDIT.test(surface) ||
      creditsForeignWire(surface, item.url))
  ) {
    return true;
  }
  if (creditsSharedAgency(surface, articleDomain, articleText)) return true;
  if (sameByline(articleText, surface)) return true;
  return false;
}

/**
 * Headline and lead overlap that is not, by itself, a republication.
 * Two newsrooms can print the same headline. The caller keeps the page and
 * records the flag. A wire credit, a sister domain, a shared byline, or a
 * verbatim stretch is decided in isSyndicatedCopy and is not returned here.
 */
export function possibleTextDependence(
  item: { url?: string; title?: string; snippet?: string },
  articleTitle: string | null,
  articleText: string,
  claimText = "",
): boolean {
  if (isSyndicatedCopy(item, articleTitle, articleText, undefined, claimText)) return false;
  const title = (item.title ?? "").replace(/\s+/g, " ").trim();
  const snippet = (item.snippet ?? "").replace(/\s+/g, " ").trim();
  const ours = (articleTitle ?? "").replace(/\s+/g, " ").trim();
  const lead = articleText.replace(/\s+/g, " ").trim().slice(0, 500);
  if (nearlyIdenticalTitle(ours, title)) return true;
  if (nearCopy(ours, title, 24, 24)) return true;
  if (looseReprint(ours, title)) return true;
  if (nearCopy(lead, title, 40, 24)) return true;
  if (looseReprint(lead, title)) return true;
  if (nearCopy(ours, snippet, 24, 40)) return true;
  if (looseReprint(ours, snippet)) return true;
  if (lead.length >= 80 && snippet.length >= 80) {
    const overlap = Math.min(tokenOverlap(lead, snippet), tokenOverlap(snippet, lead));
    if (overlap >= 0.35 && overlap < 0.55) return true;
  }
  return false;
}

/** A rewritten paragraph of this article, not a shared headline. */
function rewordedBody(lead: string, snippet: string, claimText = ""): boolean {
  if (lead.length < 80 || snippet.length < 80) return false;
  const claim = claimText.replace(/\s+/g, " ").trim().toLowerCase();
  const snippetNorm = snippet.replace(/\s+/g, " ").trim().toLowerCase();
  if (claim.length >= 40 && (claim.includes(snippetNorm) || snippetNorm.includes(claim))) return false;
  const overlap = Math.min(tokenOverlap(lead, snippet), tokenOverlap(snippet, lead));
  return overlap >= 0.55;
}

function bylineName(text: string): string | null {
  const match =
    text.match(/(?:^|[^\p{L}])by\s+([\p{Lu}][\p{L}'’-]{2,}(?:\s+[\p{Lu}][\p{L}'’-]{2,})?)/iu) ??
    text.match(/γράφει\s+(?:ο|η)\s+([\p{Lu}][\p{L}'’-]{2,}(?:\s+[\p{Lu}][\p{L}'’-]{2,})?)/u);
  return match?.[1]?.toLowerCase() ?? null;
}

/** The same author byline on another domain is the author's own copy, not a second source. */
function sameByline(articleText: string, surface: string): boolean {
  const author = bylineName(articleText.slice(0, 600));
  if (!author) return false;
  return bylineName(surface) === author;
}

const SYNDICATOR_HOSTS = ["mymotherlode.com", "alfavita.gr", "liberal.gr"];

function isKnownSyndicator(url?: string): boolean {
  if (!url) return false;
  const host = hostOf(url) ?? "";
  return SYNDICATOR_HOSTS.some((item) => host === item || host.endsWith(`.${item}`));
}

/**
 * A long verbatim stretch of the snippet already appears in the source article.
 * A short shared fact is not enough. A copied quote or paragraph is.
 */
export function repeatsArticle(
  snippet: string,
  articleText: string,
  minWords = 8,
  claimText = "",
): boolean {
  const article = normalizeCopy(articleText);
  const source = normalizeCopy(snippet);
  const claim = normalizeCopy(claimText);
  if (!article || !source) return false;
  const words = source.split(" ").filter(Boolean);
  const need = Math.max(4, minWords);
  const minChars = minWords >= 8 ? 36 : 24;
  if (words.length < need) {
    return source.length >= 42 && article.includes(source) && !coveredByClaim(claim, source);
  }
  for (let size = Math.min(words.length, 16); size >= need; size -= 1) {
    for (let index = 0; index + size <= words.length; index += 1) {
      const window = words.slice(index, index + size).join(" ");
      if (window.length < minChars || !article.includes(window)) continue;
      // The same sentence in an independent report is corroboration.
      // A copy is a stretch of the article that is not just this claim.
      if (coveredByClaim(claim, window)) continue;
      return true;
    }
  }
  return false;
}

function coveredByClaim(claim: string, window: string): boolean {
  return claim.length > 0 && claim.includes(window);
}

const GREEK_AGENCY =
  /απε[-\s]?μπε|ana[-\s]?mpa|αθηναϊκ\p{L}*\s+πρακτορε\p{L}*|καθημερινή|kathimerini/iu;

function creditsSharedAgency(
  surface: string,
  articleDomain: string | null | undefined,
  articleText: string,
): boolean {
  if (!GREEK_AGENCY.test(surface)) return false;
  const host = (articleDomain ?? "").replace(/^www\./, "").toLowerCase();
  if (host.includes("kathimerini") || host.includes("amna")) return true;
  return GREEK_AGENCY.test(articleText.slice(0, 900));
}

function articleIsTheClaim(articleText: string, claimText: string): boolean {
  const article = normalizeCopy(articleText);
  const claim = normalizeCopy(claimText);
  if (!article || !claim || claim.length < 24) return false;
  if (!article.includes(claim) && tokenOverlap(article, claim) < 0.8) return false;
  const outside = article.replace(claim, " ").replace(/\s+/g, " ").trim();
  return outside.length < 48;
}

function normalizeCopy(text: string): string {
  return text
    .toLowerCase()
    .replace(/[«»“”„"'’]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function creditsForeignWire(surface: string, url?: string): boolean {
  const host = url ? (hostOf(url) ?? "") : "";
  return FOREIGN_WIRE_CREDITS.some((wire) => {
    if (!wire.pattern.test(surface)) return false;
    if (!host) return true;
    return !wire.origins.some((origin) => host === origin || host.endsWith(`.${origin}`));
  });
}

/**
 * The same headline, or a shortened reprint of it. Two newsrooms covering one
 * event share the name and a few words and often land near 0.55. That overlap
 * is corroboration. A reprint keeps about 0.7 of the words in both directions,
 * or one headline whose words are almost all contained in the other.
 */
function nearlyIdenticalTitle(articleTitle: string, resultTitle: string): boolean {
  if (articleTitle.length < 24 || resultTitle.length < 24) return false;
  const forward = tokenOverlap(articleTitle, resultTitle);
  const backward = tokenOverlap(resultTitle, articleTitle);
  const min = Math.min(forward, backward);
  const max = Math.max(forward, backward);
  if (min >= 0.68) return true;
  return max >= 0.85 && min >= 0.45;
}

/** Token overlap above ~0.6 in both directions means the result repeats this article. */
function nearCopy(articlePart: string, resultPart: string, minArticle: number, minResult: number): boolean {
  if (articlePart.length < minArticle || resultPart.length < minResult) return false;
  const overlap = Math.min(tokenOverlap(articlePart, resultPart), tokenOverlap(resultPart, articlePart));
  return overlap >= 0.6;
}

/**
 * A reprint headline or snippet is often shorter than the original and has no byline.
 * High overlap in either direction, on a different domain, is the same story.
 */
function looseReprint(articlePart: string, resultPart: string): boolean {
  const article = articlePart.replace(/\s+/g, " ").trim();
  const result = resultPart.replace(/\s+/g, " ").trim();
  if (article.length < 24 || result.length < 24) return false;
  // A two- or three-word confirmation is a source, not a reprint of the article.
  if (contentTokenCount(result) < 5) return false;
  const forward = tokenOverlap(article, result);
  const backward = tokenOverlap(result, article);
  const min = Math.min(forward, backward);
  const max = Math.max(forward, backward);
  if (min >= 0.45) return true;
  return max >= 0.75 && min >= 0.28;
}

function contentTokenCount(text: string): number {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((token) => token.length > 3),
  ).size;
}

const SYNDICATORS = ["yahoo.com", "inkl.com", "msn.com", "apple.news", "flipboard.com", "smartnews.com", "news.google.com"];

/** Local papers and wire hubs that reprint AP or Reuters rather than reporting the story themselves. */
const WIRE_REPRINT_HOSTS = [
  "usnews.com",
  "cbs17.com",
  "hjnews.com",
  "whio.com",
  "wkyc.com",
  "wfmz.com",
  "clickondetroit.com",
  "manisteenews.com",
];

export function isWireCopy(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (
    /wirestory|\/wire\/|associated-press|associatedpress|\/ap-news\/|\/from-ap\/|\/ap-top-news\/|\/reuters-wire\/|\/from-reuters\/|(?:^|\/)ap(?:\/|$)/.test(
      path,
    )
  ) {
    return true;
  }
  if (host === "aol.com" || host.endsWith(".aol.com") || host.startsWith("aol.")) return true;
  return WIRE_REPRINT_HOSTS.some((item) => host === item || host.endsWith(`.${item}`));
}

const ENTITY_STOP = new Set([
  "the", "this", "that", "these", "those",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "mayor", "president", "minister", "governor", "senator", "representative", "secretary", "chief", "officer", "director",
  "said", "says", "according", "mister", "after", "before", "during", "however", "meanwhile",
  "new", "north", "south", "east", "west",
  "mount", "lake", "river", "city", "island", "gulf", "ocean", "sea",
]);

/** Capitalised names that identify a person, place, or event. Empty means there is nothing to mismatch. */
export function namedEntities(text: string): string[] {
  const found: string[] = [];
  const pattern = /[\p{Lu}][\p{L}\p{M}'’-]{2,}(?:\s+[\p{Lu}][\p{L}\p{M}'’-]{2,})*/gu;
  for (const match of text.matchAll(pattern)) {
    const tokens = match[0]
      .split(/\s+/)
      .map((token) => token.toLowerCase())
      .filter((token) => token.length >= 4 && !ENTITY_STOP.has(token));
    if (tokens.length === 0) continue;
    found.push(tokens.join(" "));
  }
  return found;
}

const RELEVANCE_STOP = new Set([
  "this", "that", "with", "from", "have", "been", "were", "they", "their", "about", "after",
  "before", "which", "would", "could", "should", "there", "these", "those", "into", "over",
  "under", "than", "then", "also", "just", "only", "more", "most", "some", "such", "when",
  "where", "what", "while", "check", "calendar", "today", "year", "date", "time", "says",
  "said", "will", "been", "αλλά", "είναι", "έτος", "σήμερα", "ημερολόγιο",
]);

const WORD_NUMBER: Record<string, string> = {
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7",
  eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12", thirteen: "13", fourteen: "14",
  fifteen: "15", sixteen: "16", seventeen: "17", eighteen: "18", nineteen: "19", twenty: "20",
  thirty: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90",
  hundred: "100",
  μηδέν: "0", ένα: "1", μία: "1", δυο: "2", δύο: "2", τρία: "3", τέσσερα: "4", πέντε: "5",
  δεκαέξι: "16", είκοσι: "20",
};

const NEGATION =
  /(?<![\p{L}\p{N}_])(?:not|no|never|denied|denies|incorrect|wrong|false|unrelated|instead|rather|wasn't|isn't|aren't|didn't|don't|cannot|can't|without|unlike|δεν|όχι|αντί|ούτε|ψευδ\p{L}*)(?![\p{L}\p{N}_])/iu;

function tokenOverlaps(token: string, others: Set<string>): boolean {
  if (others.has(token)) return true;
  if (token.length < 5) return false;
  for (const other of others) {
    if (other.length < 5) continue;
    if (other.startsWith(token) || token.startsWith(other)) return true;
  }
  return false;
}

function contentTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/\b(?:19|20)\d{2}\b/g, " ")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((token) => token.length > 3 && !RELEVANCE_STOP.has(token)),
  );
}

const STATISTIC =
  /(?:%|€|\$|£|(?<![\p{L}\p{N}_])(?:million|billion|thousand|percent|per cent|εκατομμ\p{L}*|δισ\p{L}*|χιλιάδ\p{L}*)(?![\p{L}\p{N}_]))/iu;

/** A count, rate, or percentage. "4.9 million adults smoke" is one of these. */
export function isStatisticalClaim(text: string): boolean {
  return /\d/.test(text) && STATISTIC.test(text);
}

function statisticTokens(text: string): Set<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(/\d+(?:[.,]\d+)?/g)) found.add(match[0].replace(",", "."));
  return found;
}

function containsWord(haystack: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, "iu").test(haystack);
}

/**
 * Given names that are often longer than the surname. A page that says "Macron"
 * or "Trump" is about that person even when it omits "Emmanuel" or "Donald".
 */
const GIVEN_NAMES = new Set([
  "donald", "emmanuel", "volodymyr", "volodimir", "joseph", "christopher", "alexander",
  "alexandra", "nicholas", "elizabeth", "jonathan", "sebastian", "theodore", "victoria",
  "margaret", "patricia", "catherine", "christine", "stephanie", "jennifer", "rodrigo",
  "vladimir", "benjamin", "αλέξανδρος", "βλαντίμιρ", "εμμανουήλ", "νικόλαος",
]);

/**
 * A word matches a name token, including one extra letter such as a plural or
 * Zelensky / Zelenskyy. Shorter tokens stay exact so "trump" is not "trumpet".
 */
function entityTokenIn(surface: string, token: string): boolean {
  const haystack = surface.toLowerCase();
  const needle = token.toLowerCase();
  if (containsWord(haystack, needle)) return true;
  if (needle.length < 6) return false;
  const words = haystack.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.some((word) => {
    if (word === needle) return true;
    const extra = Math.abs(word.length - needle.length);
    if (extra < 1 || extra > 2) return false;
    return word.startsWith(needle) || needle.startsWith(word);
  });
}

/**
 * Names the evidence must share. When the longest token is only a given name
 * and a shorter surname or place remains, that shorter name is the key.
 * Otherwise the longest token stays the key, so an off-topic page still drops.
 */
function keyEntityTokens(claim: string): string[] {
  const tokens = namedEntities(claim)
    .flatMap((entity) => entity.split(" "))
    .filter((token) => token.length >= 4 && !WORD_NUMBER[token]);
  if (tokens.length === 0) return [];
  const longest = Math.max(...tokens.map((token) => token.length));
  const longestTokens = tokens.filter((token) => token.length === longest);
  const shorterDistinctive = tokens.filter((token) => token.length >= 5 && !GIVEN_NAMES.has(token) && token.length < longest);
  if (longestTokens.every((token) => GIVEN_NAMES.has(token)) && shorterDistinctive.length > 0) {
    return shorterDistinctive;
  }
  // "Cryptocurrency giant Binance said..." capitalises a common noun because
  // it is the first word. The name that follows is the entity a page must share.
  const opening = claim.match(/[\p{L}]{4,}/u)?.[0]?.toLowerCase() ?? "";
  if (opening && longestTokens.every((token) => token === opening) && shorterDistinctive.length > 0) {
    return shorterDistinctive;
  }
  return longestTokens;
}

/**
 * A page is relevant when it shares a distinctive word with the claim.
 * A claim that names a person, place, or event must share that name; two
 * generic words are not enough. A shared year, or the word "calendar", is not
 * enough. A statistical claim also matches a page that states a rate for the
 * same subject.
 */
export function isRelevantEvidence(
  claim: string,
  item: { title?: string; snippet?: string },
): boolean {
  const surface = `${item.title ?? ""} ${item.snippet ?? ""}`;
  const claimTokens = contentTokens(claim);
  const evidenceTokens = contentTokens(surface);
  if (claimTokens.size === 0) return false;
  const shared = [...claimTokens].filter((token) => tokenOverlaps(token, evidenceTokens));
  const keys = keyEntityTokens(claim);
  if (keys.length > 0 && !keys.some((token) => entityTokenIn(surface, token))) return false;
  const entities = namedEntities(claim);
  if (entities.length > 0) {
    const haystack = surface.toLowerCase();
    const entityHit = entities.some((entity) =>
      entity.split(" ").some((token) => token.length >= 4 && entityTokenIn(haystack, token)),
    );
    if (entityHit && shared.length > 0) return true;
    if (!entityHit && shared.length === 0 && !statisticalOverlap(claim, surface, shared)) return false;
  }
  const strong = shared.filter((token) => token.length >= 5);
  if (strong.length >= 2) return true;
  if (strong.length === 1 && (claimTokens.size <= 6 || shared.length / claimTokens.size >= 0.2)) return true;
  if (statisticalOverlap(claim, surface, shared)) return true;
  return false;
}

function statisticalOverlap(claim: string, surface: string, shared: string[]): boolean {
  if (!isStatisticalClaim(claim)) return false;
  const strong = shared.filter((token) => token.length >= 5);
  if (strong.length === 0) return false;
  const claimFigures = statisticTokens(claim);
  const evidenceFigures = statisticTokens(surface);
  if ([...claimFigures].some((figure) => evidenceFigures.has(figure))) return true;
  return STATISTIC.test(surface);
}

function normalizeSpan(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function quotedSpans(explanation: string): string[] {
  const spans: string[] = [];
  for (const match of explanation.matchAll(/["“«]([^"”»]{12,})["”»]/g)) {
    spans.push(match[1]);
  }
  return spans;
}

function quantityTokens(text: string): Set<string> {
  const found = new Set<string>();
  for (const match of text.matchAll(/\d+(?:[.,]\d+)?/g)) found.add(match[0].replace(",", "."));
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  for (const word of words) {
    const mapped = WORD_NUMBER[word];
    if (mapped) found.add(mapped);
  }
  return found;
}

const MATERIAL_CONDITION =
  /(?<![\p{L}\p{N}_])(?:critical|died|dead|killed|injured|wounded|hospitali[sz]ed|arrested|missing|drowned|κρίσιμ\p{L}*|πέθαν\p{L}*|νεκρ\p{L}*|σκοτώ\p{L}*|τραυματ\p{L}*|νοσηλεύ\p{L}*|συνελήφ\p{L}*|αγνοούμ\p{L}*|πνίγηκ\p{L}*)/giu;

const MAGNITUDE_UNIT =
  /(?:%|percent|per cent|million|billion|thousand|miles?|kilomet(?:er|re)s?|χλμ|εκατομμ\p{L}*|δισ\p{L}*)/iu;

interface QuantitySpan {
  token: string;
  index: number;
  raw: string;
}

/**
 * True needs the claim's main figure, name, or event. A missing secondary
 * detail does not block it. An unsupported or contradicted core quantity, or a
 * missing material condition such as "critical", does.
 * A statistical claim may still match a rate for the same population.
 */
export function missingSpecificDetail(
  claim: string,
  sources: { title?: string; snippet?: string }[],
): boolean {
  const surface = sources.map((source) => `${source.title ?? ""} ${source.snippet ?? ""}`).join("\n");
  const surfaceQty = quantityTokens(surface);
  const missingCore = [...coreQuantityTokens(claim)].some((quantity) => !surfaceQty.has(quantity));
  // A percentage supports an absolute count only when the page also states the
  // population it was taken from and the product matches the claim.
  if (missingCore && !rateSupportsCount(claim, surface)) return true;
  if (contradictedCore(claim, surface)) return true;
  const surfaceLower = surface.toLowerCase();
  for (const match of claim.matchAll(MATERIAL_CONDITION)) {
    if (!conditionCovered(match[0], surfaceLower)) return true;
  }
  return false;
}

/** Same condition in different words. "Died" covers "killed"; "died" does not cover "drowned". */
const CONDITION_GROUPS: string[][] = [
  ["killed", "died", "dead", "death", "fatal"],
  ["injured", "wounded", "injury", "injuries"],
  ["hospitalized", "hospitalised", "in hospital", "to hospital"],
  ["arrested", "in custody", "into custody"],
  ["critical", "critically"],
  ["drowned", "drowning"],
  ["πέθαν", "νεκρ", "σκοτώ"],
  ["τραυματ"],
  ["κρίσιμ"],
  ["πνίγηκ"],
];

function sameConditionWord(needle: string, word: string): boolean {
  if (needle === word) return true;
  return /[^\u0000-\u007f]/.test(word) && needle.startsWith(word);
}

function conditionCovered(match: string, surfaceLower: string): boolean {
  const needle = match.toLowerCase();
  if (surfaceLower.includes(needle)) return true;
  const group = CONDITION_GROUPS.find((words) => words.some((word) => sameConditionWord(needle, word)));
  if (!group) return false;
  return group.some((word) => (word.length <= 5 ? containsWord(surfaceLower, word) : surfaceLower.includes(word)));
}

function quantitySpans(text: string): QuantitySpan[] {
  const spans: QuantitySpan[] = [];
  for (const match of text.matchAll(/\d+(?:[.,]\d+)?/g)) {
    spans.push({ token: match[0].replace(",", "."), index: match.index ?? 0, raw: match[0] });
  }
  for (const match of text.matchAll(/[\p{L}]+/gu)) {
    const mapped = WORD_NUMBER[match[0].toLowerCase()];
    if (!mapped) continue;
    spans.push({ token: mapped, index: match.index ?? 0, raw: match[0] });
  }
  return spans;
}

function isYearToken(token: string): boolean {
  return /^(?:19|20)\d{2}$/.test(token);
}

function nearby(text: string, index: number, before: number, after: number): string {
  return text.slice(Math.max(0, index - before), index + after).toLowerCase();
}

function isTimeQuantity(text: string, index: number): boolean {
  return /\b(?:a\.?m\.?|p\.?m\.?|o'clock)\b/.test(nearby(text, index, 8, 18));
}

function isAgeQuantity(text: string, index: number): boolean {
  return /\b(?:aged|age|year-old|years old|and over|or older|or over)\b/.test(nearby(text, index, 18, 22));
}

/** The main count, distance, or statistic. Years, clock times, and age bounds are secondary when a main figure exists. */
function coreQuantityTokens(claim: string): Set<string> {
  const spans = quantitySpans(claim);
  const cores = new Set<string>();
  const pair = claim.match(/(\d+(?:[.,]\d+)?)\s+to\s+(\d+(?:[.,]\d+)?)/i);
  if (pair) {
    cores.add(pair[1].replace(",", "."));
    cores.add(pair[2].replace(",", "."));
  }
  for (const span of spans) {
    const window = nearby(claim, span.index, 18, span.raw.length + 28);
    if (MAGNITUDE_UNIT.test(window)) cores.add(span.token);
  }
  if (cores.size > 0) return cores;
  const primary = spans.filter(
    (span) => !isYearToken(span.token) && !isTimeQuantity(claim, span.index) && !isAgeQuantity(claim, span.index),
  );
  const pool = primary.length > 0 ? primary : spans;
  if (pool.length === 0) return cores;
  let best = pool[0];
  for (const span of pool) {
    if (Number(span.token) > Number(best.token)) best = span;
  }
  cores.add(best.token);
  return cores;
}

function magnitudeNumber(text: string): number | null {
  const match = text.match(/(\d+(?:[.,]\d+)?)\s*(billion|million|thousand|δισ\p{L}*|εκατομμ\p{L}*|χιλιάδ\p{L}*)/iu);
  if (!match) return null;
  const value = Number(match[1].replace(",", "."));
  if (!Number.isFinite(value)) return null;
  const unit = match[2].toLowerCase();
  const scale =
    unit.startsWith("billion") || unit.startsWith("δισ")
      ? 1_000_000_000
      : unit.startsWith("thousand") || unit.startsWith("χιλ")
        ? 1_000
        : 1_000_000;
  return value * scale;
}

function percentNumber(text: string): number | null {
  const match = text.match(/(\d+(?:[.,]\d+)?)\s*(?:%|percent|per cent)/i);
  if (!match) return null;
  const value = Number(match[1].replace(",", "."));
  return Number.isFinite(value) ? value : null;
}

/** A rate supports a count only when the page cites the population and the product matches. */
function rateSupportsCount(claim: string, surface: string): boolean {
  const count = magnitudeNumber(claim);
  const rate = percentNumber(surface);
  const population = magnitudeNumber(surface);
  if (count == null || rate == null || population == null || count <= 0 || population <= 0) return false;
  const ratio = (population * (rate / 100)) / count;
  return ratio >= 0.85 && ratio <= 1.15;
}

function contradictedCore(claim: string, surface: string): boolean {
  const claimLower = claim.toLowerCase();
  const surfaceLower = surface.toLowerCase();
  const claimsRescue = /(?<![\p{L}\p{N}_])(?:rescued|διασώ)/u.test(claimLower);
  const surfaceRescue = /(?<![\p{L}\p{N}_])(?:rescued|διασώ)/u.test(surfaceLower);
  if (claimsRescue && /\b(?:died|dead|killed|drowned)\b/.test(surfaceLower) && !surfaceRescue) return true;
  for (const match of claim.matchAll(/(\d+(?:[.,]\d+)?)\s*(miles?|million|billion|percent|%)/gi)) {
    const number = match[1].replace(",", ".");
    const escaped = number.replace(".", "\\.");
    const denied = new RegExp(`\\b(?:not|no|never|only|instead(?:\\s+of)?)\\s+(?:\\w+\\s+){0,4}${escaped}\\b`, "i");
    if (denied.test(surface)) return true;
  }
  return false;
}

const PREDICATE_STOP = new Set([
  "about", "after", "again", "being", "could", "would", "should", "there", "their", "these", "those",
  "other", "which", "while", "where", "people", "adults", "million", "billion", "thousand", "percent",
  "report", "reports", "reported", "according", "condition", "during", "before", "under", "between",
  "είναι", "αυτό", "αυτή", "αυτο", "που", "για", "από", "στον", "στην", "τους", "τις", "των",
]);

function predicateTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((token) => token.length >= 5 && !PREDICATE_STOP.has(token) && !/^\d+$/.test(token)),
  );
}

function sharesPredicate(claim: string, span: string): boolean {
  const claimTokens = predicateTokens(claim);
  const spanTokens = predicateTokens(span);
  for (const token of claimTokens) {
    if (spanTokens.has(token)) return true;
    for (const other of spanTokens) {
      if (token.length >= 5 && other.length >= 5 && (token.startsWith(other) || other.startsWith(token))) return true;
    }
  }
  return false;
}

type QuantityUnit = "percent" | "magnitude" | "distance" | "duration" | "year" | "tally" | "count";

function quantityUnit(text: string, span: QuantitySpan): QuantityUnit {
  if (isYearToken(span.token)) return "year";
  const window = nearby(text, span.index, 16, span.raw.length + 24);
  if (/(?:%|percent|per cent)/i.test(window)) return "percent";
  if (/(?:million|billion|thousand|εκατομμ|δισ|χιλιάδ)/i.test(window)) return "magnitude";
  if (/(?:miles?|kilomet|χλμ)/i.test(window)) return "distance";
  if (/(?:minutes?|hours?|λεπτ)/i.test(window)) return "duration";
  if (new RegExp(`(?:${span.token}|${span.raw})\\s+to\\s+\\d|\\d\\s+to\\s+(?:${span.token}|${span.raw})`, "i").test(text)) {
    return "tally";
  }
  return "count";
}

function measuredQuantities(text: string): { value: string; unit: QuantityUnit }[] {
  return quantitySpans(text).map((span) => ({ value: span.token, unit: quantityUnit(text, span) }));
}

function negationTargetsClaim(claim: string, span: string): boolean {
  if (!NEGATION.test(span)) return false;
  const needles = [...predicateTokens(claim), ...quantityTokens(claim)];
  const lower = span.toLowerCase();
  const flags = new RegExp(NEGATION.source, "giu");
  for (const match of lower.matchAll(flags)) {
    const at = match.index ?? 0;
    const window = lower.slice(Math.max(0, at - 40), at + match[0].length + 48);
    if (needles.some((needle) => window.includes(needle.toLowerCase()))) return true;
  }
  return false;
}

/**
 * A quoted span contradicts the claim only when it is about the same predicate
 * and the same unit. A different number in another unit, or a bare negation
 * about something else, does not. When both sides name a year and the years
 * differ, only the year itself can contradict; a different tally in another
 * year is a different event.
 */
function spanContradicts(claim: string, span: string): boolean {
  if (!sharesPredicate(claim, span)) return false;
  const claimQ = measuredQuantities(claim);
  const spanQ = measuredQuantities(span);
  const claimYears = new Set(claimQ.filter((item) => item.unit === "year").map((item) => item.value));
  const spanYears = new Set(spanQ.filter((item) => item.unit === "year").map((item) => item.value));
  const yearsDiffer =
    claimYears.size > 0 && spanYears.size > 0 && ![...claimYears].some((year) => spanYears.has(year));
  let yearMismatch = false;
  let otherMismatch = false;
  for (const left of claimQ) {
    for (const right of spanQ) {
      if (left.unit !== right.unit || left.value === right.value) continue;
      if (left.unit === "year") yearMismatch = true;
      else otherMismatch = true;
    }
  }
  if (yearsDiffer) return yearMismatch && !otherMismatch;
  if (otherMismatch || yearMismatch) return true;
  return negationTargetsClaim(claim, span);
}

/**
 * False requires a quote, copied from a cited page, that cannot be true
 * together with the claim. A different detail with no denial and no
 * conflicting figure does not count.
 */
export function hasContradictingSpan(
  claim: string,
  explanation: string,
  sources: { title?: string; snippet?: string }[],
): boolean {
  const surfaces = sources.map((source) => normalizeSpan(`${source.title ?? ""} ${source.snippet ?? ""}`));
  for (const span of quotedSpans(explanation)) {
    const normalized = normalizeSpan(span);
    if (normalized.length < 12) continue;
    if (!surfaces.some((surface) => surface.includes(normalized))) continue;
    if (spanContradicts(claim, span)) return true;
  }
  return false;
}

/** False is only allowed when the evidence is about the same named entity, or the claim names nobody. */
export function sharesEntity(claim: string, evidence: { title?: string; snippet?: string }[]): boolean {
  const entities = namedEntities(claim);
  if (entities.length === 0) return true;
  const haystack = evidence
    .map((item) => `${item.title ?? ""} ${item.snippet ?? ""}`)
    .join("\n")
    .toLowerCase();
  return entities.some((entity) => entity.split(" ").some((token) => haystack.includes(token)));
}

/** A snippet copied from this article, or a social/wire repost of the claim, is not independent. */
export function isEcho(snippet: string, claim: string, articleText: string, url = ""): boolean {
  const compact = snippet.replace(/\s+/g, " ").trim();
  if (compact.length >= 48 && articleText.includes(compact.slice(0, 48))) return true;
  const repeatsClaim = tokenOverlap(claim, compact) >= 0.8 && compact.length <= claim.length + 40;
  if (!repeatsClaim || !url) return false;
  return isSocialHost(url) || SYNDICATORS.some((host) => (hostOf(url) ?? "") === host || (hostOf(url) ?? "").endsWith(`.${host}`));
}

export function applyEvidence(input: {
  label: Label;
  confidence: number;
  explanation: string;
  claimText: string;
  sourceUrls: string[];
  evidence: EvidenceItem[];
  searchEnabled: boolean;
  uiLanguage: UiLanguage;
  articleDomain?: string | null;
  articleText?: string;
  articleTitle?: string | null;
  /** When search ran and returned nothing, stable facts may keep a low-confidence model label. */
  allowModelKnowledge?: boolean;
  /**
   * Why the evidence list passed in is empty. Set by the pipeline after it
   * drops copies and off-topic hits, so an Unverifiable label names that step.
   */
  evidenceGap?: "no_results" | "evidence_filtered_irrelevant" | "evidence_filtered_copy" | null;
  /**
   * The verifier's relevance flag, keyed by canonical URL. Absent means the
   * model did not say. A false flag drops the citation even when words overlap.
   */
  relevance?: Record<string, boolean> | null;
}): AppliedEvidence {
  const confidence = clampConfidence(input.confidence);
  const local = inferClaimType(input.claimText);
  if (local === "personal" || isPersonalAccount(input.claimText)) {
    return {
      label: "Personal",
      confidence: Math.min(confidence, 0.75),
      explanation: anecdoteExplanation(input.uiLanguage),
      sources: [],
      evidenceMode: "not-applicable",
      unverifiableReason: null,
    };
  }
  const label = isAttributedClaim(input.claimText) && input.label === "Opinion" ? "Unverifiable" : input.label;
  if (!isAttributedClaim(input.claimText) && (local === "opinion" || local === "rhetorical")) {
    const opinion = local === "opinion";
    return {
      label: opinion ? "Opinion" : "Rhetorical",
      confidence: Math.min(confidence, 0.75),
      explanation: opinion
        ? opinionExplanation(input.uiLanguage)
        : rhetoricalExplanation(input.uiLanguage),
      sources: [],
      evidenceMode: "not-applicable",
      unverifiableReason: null,
    };
  }

  if (!input.searchEnabled) {
    const refusedFalse = label === "False";
    const downgrade = refusedFalse || (DECIDED.has(label) && looksLikeNewsOrFigure(input.claimText));
    return {
      label: downgrade ? "Unverifiable" : label,
      confidence: Math.min(confidence, 0.55),
      explanation: downgrade
        ? unverifiableExplanation(input.uiLanguage, refusedFalse ? "not-contradiction" : "model-only")
        : input.explanation,
      sources: [],
      evidenceMode: "model-knowledge-only",
      unverifiableReason: downgrade ? (refusedFalse ? "downgraded_not_contradiction" : "model_only") : null,
    };
  }

  const independent = independentEvidence(input.evidence, {
    articleDomain: input.articleDomain,
    articleText: input.articleText,
    articleTitle: input.articleTitle,
    claimText: input.claimText,
  });
  const usable = independent.filter((item) => isRelevantEvidence(input.claimText, item));
  const byUrl = new Map(usable.map((item) => [canonicalUrl(item.url), item]));
  const sources: SourceCitation[] = [];
  const seen = new Set<string>();
  let possibleDependence = false;
  for (const url of input.sourceUrls) {
    const key = canonicalUrl(url);
    const item = byUrl.get(key);
    if (!item || seen.has(key)) continue;
    // The model's relevant:false is a veto, including when the page shares words or a rate.
    if (input.relevance && input.relevance[key] === false) continue;
    if (
      possibleTextDependence(
        item,
        input.articleTitle ?? null,
        input.articleText ?? "",
        input.claimText,
      )
    ) {
      possibleDependence = true;
    }
    seen.add(key);
    sources.push({
      url: item.url,
      title: item.title,
      snippet: item.snippet,
    });
  }

  if (label === "False" && sources.length > 0 && !sharesEntity(input.claimText, sources)) {
    return {
      label: "Unverifiable",
      confidence: Math.min(confidence, 0.45),
      explanation: unverifiableExplanation(input.uiLanguage, "entity-mismatch"),
      sources: [],
      evidenceMode: "web-search",
      unverifiableReason: "downgraded_entity_mismatch",
    };
  }

  if (label === "False" && sources.length > 0 && !hasContradictingSpan(input.claimText, input.explanation, sources)) {
    return {
      label: "Unverifiable",
      confidence: Math.min(confidence, 0.45),
      explanation: unverifiableExplanation(input.uiLanguage, "not-contradiction"),
      sources: [],
      evidenceMode: "web-search",
      unverifiableReason: "downgraded_not_contradiction",
    };
  }

  if (DECIDED.has(label) && sources.length === 0) {
    if (
      input.evidence.length === 0 &&
      input.allowModelKnowledge &&
      !looksLikeNewsOrFigure(input.claimText)
    ) {
      if (label === "False") {
        return {
          label: "Unverifiable",
          confidence: Math.min(confidence, 0.45),
          explanation: unverifiableExplanation(input.uiLanguage, "not-contradiction"),
          sources: [],
          evidenceMode: "web-search",
          unverifiableReason: "downgraded_not_contradiction",
        };
      }
      return {
        label,
        confidence: Math.min(confidence, 0.55),
        explanation: input.explanation,
        sources: [],
        evidenceMode: "model-knowledge-only",
        unverifiableReason: null,
      };
    }
    const reason =
      input.evidence.length === 0
        ? "no-evidence"
        : usable.length > 0
          ? "uncited"
          : independent.length > 0
            ? "no-evidence"
            : "not-independent";
    const gap: UnverifiableReason =
      input.evidenceGap ??
      (input.evidence.length === 0
        ? "no_results"
        : usable.length > 0
          ? "downgraded_uncited"
          : independent.length > 0
            ? "evidence_filtered_irrelevant"
            : "evidence_filtered_copy");
    return {
      label: "Unverifiable",
      confidence: Math.min(confidence, 0.45),
      explanation: unverifiableExplanation(input.uiLanguage, reason),
      sources: [],
      evidenceMode: "web-search",
      unverifiableReason: gap,
    };
  }

  if (label === "True" && sources.length > 0 && missingSpecificDetail(input.claimText, sources)) {
    return {
      label: "Unverifiable",
      confidence: Math.min(confidence, 0.45),
      explanation: unverifiableExplanation(input.uiLanguage, "detail-missing"),
      sources,
      evidenceMode: "web-search",
      unverifiableReason: "downgraded_missing_detail",
      ...(possibleDependence ? { possibleDependence: true } : {}),
    };
  }

  if (label === "Unverifiable" && input.label === "Opinion") {
    return {
      label: "Unverifiable",
      confidence: Math.min(confidence, 0.45),
      explanation: unverifiableExplanation(input.uiLanguage, "no-evidence"),
      sources: [],
      evidenceMode: input.searchEnabled ? "web-search" : "model-knowledge-only",
      unverifiableReason: input.evidence.length === 0 ? (input.evidenceGap ?? "no_results") : "model_unverifiable",
    };
  }

  return {
    label,
    confidence,
    explanation: input.explanation,
    sources,
    evidenceMode: "web-search",
    ...(possibleDependence ? { possibleDependence: true } : {}),
    unverifiableReason:
      label === "Unverifiable"
        ? input.evidence.length === 0
          ? (input.evidenceGap ?? "no_results")
          : "model_unverifiable"
        : null,
  };
}

export function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0.4;
  return Math.round(Math.min(1, Math.max(0, value)) * 100) / 100;
}

export function looksLikeNewsOrFigure(text: string): boolean {
  if (/\b20(?:1[5-9]|2\d)\b/.test(text)) return true;
  if (/(?:%|€|\$|£)/.test(text)) return true;
  if (/\b\d+(?:[.,]\d+)?\b/.test(text)) return true;
  return false;
}
