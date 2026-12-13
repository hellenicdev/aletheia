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
  /** Present when the search provider returned one. Citation checks ignore it. */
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
  const ours = (articleTitle ?? "").replace(/\s+/g, " ").trim();
  const lead = articleText.replace(/\s+/g, " ").trim().slice(0, 500);
  if (nearlyIdenticalTitle(ours, title)) return true;
  // A one-sentence paste has no surrounding article to reprint. A page that
  // restates that sentence is the evidence, not a syndicated copy.
  if (!articleIsTheClaim(articleText, claimText)) {
    if (nearCopy(ours, snippet, 24, 40)) return true;
    if (looseReprint(ours, snippet)) return true;
    if (nearCopy(lead, title, 40, 24)) return true;
    if (looseReprint(lead, title)) return true;
    if (snippet.length >= 48 && lead.length >= 48) {
      const window = snippet.slice(0, 64).toLowerCase();
      if (lead.toLowerCase().includes(window.slice(0, 48))) return true;
    }
    if (nearCopy(lead, snippet, 40, 40)) return true;
    if (looseReprint(lead, snippet)) return true;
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
  return false;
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
  /(?<![\p{L}\p{N}_])(?:not|no|never|denied|denies|incorrect|wrong|false|instead|rather|wasn't|isn't|aren't|didn't|don't|cannot|can't|without|unlike|δεν|όχι|αντί|ούτε)(?![\p{L}\p{N}_])/iu;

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
  const rateBacked = isStatisticalClaim(claim) && /(?:%|percent|per cent)/i.test(surface);
  if (!rateBacked) {
    for (const quantity of coreQuantityTokens(claim)) {
      if (!surfaceQty.has(quantity)) return true;
    }
  }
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

function spanContradicts(claim: string, span: string): boolean {
  if (NEGATION.test(span)) return true;
  const claimQuantities = quantityTokens(claim);
  if (claimQuantities.size === 0) return false;
  for (const quantity of quantityTokens(span)) {
    if (!claimQuantities.has(quantity)) return true;
  }
  return false;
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
  for (const url of input.sourceUrls) {
    const key = canonicalUrl(url);
    const item = byUrl.get(key);
    if (!item || seen.has(key)) continue;
    const statesCore = isRelevantEvidence(input.claimText, item) && !missingSpecificDetail(input.claimText, [item]);
    if (
      input.relevance &&
      input.relevance[key] === false &&
      !(isStatisticalClaim(input.claimText) && isRelevantEvidence(input.claimText, item)) &&
      !statesCore
    ) {
      continue;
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
