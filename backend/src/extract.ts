import { cleanupArticle, proseScore } from "../../shared/articleText";
import { looksLikeOpinionSection, opinionCueFromHtml } from "../../shared/classify";
import type { UiLanguage } from "../../shared/labels";
import { notArticleMessage, pageUnreadMessage } from "../../shared/messages";
import { truncateAtBoundary } from "../../shared/sentences";
import { isBudgetExhausted } from "./budget";
import { fetchSignal, isDeadline, raceAbort } from "./deadline";
import type { RequestQueue } from "./firecrawl";
import { scrapeArticle, type CacheCharge, type ProviderGate } from "./firecrawl";
import { LIMITS } from "./limits";
import { HttpError } from "./errors";
import { logEvent } from "./log";
import { assertPublicHttpUrl } from "./ssrf";
import { isCreditDenied } from "./rateLimit";
import { extractTavily, type TavilyGate, type TavilySpend } from "./tavily";

const PAGE_TIMEOUT_MS = 14_000;
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface ExtractedArticle {
  title: string | null;
  text: string;
  publishedAt: string | null;
  /** Author or byline when the page states one. */
  byline: string | null;
  /** Publisher name from og:site_name when present. */
  siteName: string | null;
  finalUrl: string;
  via: "firecrawl" | "local" | "direct" | "tavily";
  fromPreferred?: boolean;
  opinionSection?: boolean;
  ignoredLines: number;
  /** True when the text was cut at the character cap. */
  truncated: boolean;
  /** Character length before that cap. */
  originalLength: number;
}

const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "svg",
  "iframe",
  "canvas",
  "template",
  "nav",
  "header",
  "footer",
  "form",
  "button",
  "aside",
  "figcaption",
]);

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "br",
  "blockquote",
  "section",
  "tr",
  "article",
  "main",
  "figcaption",
]);

const ARTICLE_CLASS =
  /article|story-body|post-content|entry-content|article-body|post-body|RichTextStoryBody|text-block/i;

/**
 * A whole class or id token. "sidebar" and "k-read-more-wrapper" match.
 * "right-sidebar" does not: the hyphen is inside the token, not a boundary.
 */
const JUNK_TOKEN =
  /^(?:cookie|consent|newsletter|subscribe|paywall|modal|sharebar|share-bar|promo|related(?:-stories|-articles|-content|-posts|-links|-coverage)?|read-more|read-next|k-read-more|also-read|more-items|more-stories|more-on-this|most-read|most-popular|top-stories|recommended|recirc|onward|story-package|app-promo|sidebar|nx-sidebar|nx-popular|popular|nav|menu|banner)(?:$|[-_])/i;

/** A lead or a wall, not a full article. Cookie chrome beside a real story does not count. */
const TEASER_MAX_CHARS = 800;

const PAYWALL_MARKER =
  /subscribe to (?:continue|read|unlock)|subscription required|subscribers only|for subscribers|already a subscriber|sign in to (?:read|continue|view)|log in to (?:read|continue)|to continue reading|continue reading this article|this (?:article|story|content) is (?:available|reserved) (?:to|for) subscribers|behind a paywall|για συνδρομητ|μόνο για συνδρομητ|αποκλειστικά για συνδρομητ|γίνετε συνδρομητ|αποκτήστε συνδρομ|για να συνεχίσετε την ανάγνωση|συνδεθείτε για να (?:διαβάσετε|συνεχίσετε)|εγγραφείτε για να/iu;

const CONSENT_MARKER =
  /we use cookies|cookie consent|cookie policy|accept all cookies|accept cookies|manage(?: your)? consent|consent preferences|your privacy choices|χρησιμοποιούμε cookies|πολιτική cookies|αποδοχή cookies|διαχείριση cookies|αποδοχή όλων/iu;

export function extractArticle(
  html: string,
  pageUrl: string,
): Omit<ExtractedArticle, "finalUrl" | "via"> {
  const metas = collectMeta(html);
  const jsonLd = collectJsonLd(html);
  const walked = walkHtml(html, pageUrl);

  const title =
    cleanInline(metas["og:title"] || "") ||
    cleanInline(walked.title || "") ||
    cleanInline(jsonLd.headline || "") ||
    cleanInline(walked.h1 || "") ||
    null;
  const byline = readableName(metaAuthor(metas)) || readableName(jsonLd.author || "") || null;
  const siteName = readableName(metas["og:site_name"] || "") || readableName(jsonLd.publisher || "") || null;

  const publishedAt =
    normalizeDate(metas["article:published_time"]) ||
    normalizeDate(jsonLd.datePublished) ||
    normalizeDate(metas["pubdate"]) ||
    normalizeDate(walked.time) ||
    null;

  const preferred = cleanupArticle(cleanupText(walked.preferred));
  const article = cleanupArticle(cleanupText(walked.article));
  const cluster = cleanupArticle(cleanupText(walked.cluster));
  const body = cleanupArticle(cleanupText(walked.body));
  const jsonBody = cleanupArticle(cleanupText(plainText(jsonLd.articleBody || "")));
  const usable = (value: string) => value.length >= LIMITS.minArticleChars && proseScore(value) >= 12;
  const fromPreferred = usable(preferred.text);
  let chosen = fromPreferred
    ? preferred
    : usable(article.text)
      ? article
      : usable(cluster.text)
        ? cluster
        : body;
  if (usable(jsonBody.text) && !fromPreferred && !usable(article.text) && !usable(cluster.text)) {
    chosen = jsonBody;
  }
  if (
    usable(jsonBody.text) &&
    isNotArticlePage(html, chosen.text) &&
    jsonBody.text.length > chosen.text.length + 200
  ) {
    chosen = jsonBody;
  }

  if (isInterstitial(html)) {
    throw new HttpError(422, "The page returned a browser check instead of the article. Paste the text instead.");
  }
  if (isNotArticlePage(html, chosen.text)) {
    throw new HttpError(422, notArticleMessage("en"), { reason: "not_article" });
  }
  if (chosen.text.length < LIMITS.minArticleChars) {
    throw new HttpError(
      422,
      "Could not find enough article text on that page. Paste the text instead.",
    );
  }

  const capped = truncateAtBoundary(chosen.text, LIMITS.maxArticleChars);
  return {
    title,
    text: capped.text,
    publishedAt,
    byline,
    siteName,
    fromPreferred: chosen === preferred,
    opinionSection: looksLikeOpinionSection(pageUrl, title, capped.text) || opinionCueFromHtml(html),
    ignoredLines: chosen.ignoredLines + walked.skippedLines,
    truncated: capped.truncated,
    originalLength: capped.originalLength,
  };
}

/**
 * Prefer Firecrawl scrape (markdown, main content only). A failed or empty
 * scrape is read from the page itself. With no key, that direct read is the
 * only path and is marked local. If the direct read also fails and a Tavily
 * key is set, Tavily Extract is the last try before the paste-text error.
 */
export async function fetchArticle(
  rawUrl: string,
  fetchImpl: typeof fetch,
  apiKey?: string,
  signal?: AbortSignal,
  canSpend?: () => boolean,
  charge?: CacheCharge,
  uiLanguage: UiLanguage = "en",
  gate?: ProviderGate,
  tavilyKey?: string,
  tavilyGate?: TavilyGate,
  spend?: TavilySpend,
  queue?: RequestQueue,
  scrapeTimeoutMs?: number,
): Promise<ExtractedArticle> {
  assertPublicHttpUrl(rawUrl);
  const key = apiKey?.trim();
  let scrapeNote = "";
  if (key) {
    try {
      const scraped = await scrapeArticle({
        url: rawUrl,
        apiKey: key,
        fetchImpl,
        signal,
        timeoutMs: scrapeTimeoutMs ?? 20_000,
        canSpend,
        charge,
        gate,
        queue,
      });
      const fromHtml = htmlBody(scraped.rawHtml, scraped.finalUrl);
      const text =
        fromHtml?.fromPreferred
          ? fromHtml.text
          : fromHtml &&
              proseScore(fromHtml.text) > proseScore(scraped.text) * 1.25 &&
              proseScore(fromHtml.text) > proseScore(scraped.text) + 40
            ? fromHtml.text
            : scraped.text;
      const picked = fromHtml && text === fromHtml.text ? fromHtml : null;
      if (text.length >= LIMITS.minArticleChars && !isNotArticlePage(scraped.rawHtml ?? text, text)) {
        return {
          title: scraped.title,
          text,
          publishedAt: scraped.publishedAt,
          byline: scraped.byline,
          siteName: scraped.siteName,
          finalUrl: scraped.finalUrl,
          via: "firecrawl",
          fromPreferred: fromHtml?.fromPreferred,
          ignoredLines: picked ? picked.ignoredLines : scraped.ignoredLines,
          truncated: picked ? picked.truncated : scraped.truncated,
          originalLength: picked ? picked.originalLength : scraped.originalLength,
          opinionSection:
            looksLikeOpinionSection(scraped.finalUrl, scraped.title, text) ||
            opinionCueFromHtml(scraped.rawHtml ?? ""),
        };
      }
      scrapeNote = "scrape returned no article text";
      logEvent("extract_failed", { provider: "firecrawl", reason: "empty" });
    } catch (error) {
      if (isDeadline(error) || isBudgetExhausted(error) || isNotArticle(error)) throw error;
      scrapeNote = error instanceof Error ? error.message : "scrape failed";
      logEvent("extract_failed", { provider: "firecrawl", reason: "rejected" });
    }
  }

  let directError: unknown = null;
  try {
    const direct = await fetchArticleDirect(rawUrl, fetchImpl, signal);
    return { ...direct, via: key ? "direct" : "local" };
  } catch (error) {
    // A direct-fetch failure, including a size cap, a block, a short page, or
    // its own timeout, must still try Tavily. A paywall or consent wall is not
    // an article, so it is not sent on to another provider. Only the analysis
    // deadline and the subrequest budget stop the chain otherwise.
    if (isDeadline(error) || isBudgetExhausted(error)) throw error;
    if (isNotArticle(error)) throw localizedNotArticle(error, uiLanguage, key ? "direct" : "local");
    directError = error;
  }

  const tavily = tavilyKey?.trim();
  if (tavily && !tavilyGate?.block && (!canSpend || canSpend())) {
    try {
      const extracted = await extractTavily({
        apiKey: tavily,
        url: rawUrl,
        fetchImpl,
        signal,
        timeoutMs: 20_000,
        gate: tavilyGate,
        spend,
      });
      const fromHtml = /<(?:article|p|div|main)\b/i.test(extracted.raw)
        ? htmlBody(
            /<html[\s>]/i.test(extracted.raw) ? extracted.raw : `<html><body>${extracted.raw}</body></html>`,
            extracted.finalUrl,
          )
        : null;
      const text = fromHtml && fromHtml.text.length >= LIMITS.minArticleChars ? fromHtml.text : extracted.text;
      const picked = fromHtml && text === fromHtml.text ? fromHtml : null;
      const ignoredLines = picked ? picked.ignoredLines : extracted.ignoredLines;
      if (isNotArticlePage(extracted.raw, text)) {
        throw new HttpError(422, notArticleMessage(uiLanguage), { extraction: "direct", reason: "not_article" });
      }
      if (text.length >= LIMITS.minArticleChars) {
        const capped = truncateAtBoundary(text, LIMITS.maxArticleChars);
        return {
          title: extracted.title,
          text: capped.text,
          publishedAt: null,
          byline: null,
          siteName: null,
          finalUrl: extracted.finalUrl,
          via: "tavily",
          ignoredLines,
          truncated: capped.truncated || picked?.truncated === true,
          originalLength: capped.truncated ? capped.originalLength : picked?.originalLength ?? text.length,
          opinionSection: looksLikeOpinionSection(extracted.finalUrl, extracted.title, text),
        };
      }
      logEvent("extract_failed", { provider: "tavily", reason: "empty" });
    } catch (error) {
      if (isDeadline(error) || isBudgetExhausted(error) || isCreditDenied(error) || isNotArticle(error)) throw error;
      logEvent("extract_failed", { provider: "tavily", reason: "rejected" });
    }
  }

  if (!key && !tavily && directError) throw directError;
  if (directError) {
    const reason = directFailureReason(directError, scrapeNote);
    logEvent("extract_failed", { provider: "direct", reason: "unread" });
    throw new HttpError(422, pageUnreadMessage(uiLanguage), { extraction: "direct", reason });
  }
  throw new HttpError(422, pageUnreadMessage(uiLanguage));
}

function directFailureReason(error: unknown, scrapeNote: string): string {
  const message = error instanceof Error ? error.message : "request failed";
  let why = message.replace(/\s+/g, " ").trim().slice(0, 120) || "request failed";
  if (/browser check|just a moment|cloudflare|enable javascript/i.test(message)) why = "cloudflare challenge";
  else {
    const status = message.match(/status (\d+)/i);
    if (status) why = `HTTP ${status[1]}`;
    else if (/not enough article text|could not find enough/i.test(message)) why = "not enough article text";
    else if (/too large/i.test(message)) why = "too large";
    else if (/timed out|aborted/i.test(message)) why = "timed out";
  }
  const scrapeStatus = scrapeNote.match(/\((\d{3})\)/)?.[1];
  const scrape = scrapeStatus ? `scrape HTTP ${scrapeStatus}` : "";
  const direct = `direct fetch failed: ${why}`;
  return scrape ? `${scrape}; ${direct}` : direct;
}

function localizedNotArticle(error: unknown, uiLanguage: UiLanguage, extraction: "direct" | "local"): HttpError {
  if (error instanceof HttpError && error.message === notArticleMessage(uiLanguage)) return error;
  return new HttpError(422, notArticleMessage(uiLanguage), { extraction, reason: "not_article" });
}

function isNotArticle(error: unknown): boolean {
  return error instanceof HttpError && error.reason === "not_article";
}

function htmlBody(
  html: string | null,
  pageUrl: string,
): { text: string; fromPreferred: boolean; ignoredLines: number; truncated: boolean; originalLength: number } | null {
  if (!html) return null;
  try {
    const extracted = extractArticle(html, pageUrl);
    return {
      text: extracted.text,
      fromPreferred: extracted.fromPreferred === true,
      ignoredLines: extracted.ignoredLines,
      truncated: extracted.truncated,
      originalLength: extracted.originalLength,
    };
  } catch {
    return null;
  }
}

async function fetchArticleDirect(
  rawUrl: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Omit<ExtractedArticle, "via">> {
  let current = assertPublicHttpUrl(rawUrl);
  let response: Response | null = null;

  for (let hop = 0; hop <= LIMITS.maxRedirects; hop++) {
    const timeoutSignal = fetchSignal(PAGE_TIMEOUT_MS);
    response = await raceAbort(
      fetchImpl(current.toString(), {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en,el;q=0.8",
          "User-Agent": BROWSER_UA,
        },
        signal: timeoutSignal,
      }),
      signal,
    );

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new HttpError(422, "The page redirected without a destination.");
      current = assertPublicHttpUrl(new URL(location, current).toString());
      continue;
    }
    break;
  }

  if (!response) throw new HttpError(422, "The page could not be fetched.");
  if (response.status >= 300 && response.status < 400) {
    throw new HttpError(422, "The page redirected too many times.");
  }
  if (!response.ok) {
    throw new HttpError(422, `The page responded with status ${response.status}.`);
  }

  const type = response.headers.get("content-type") || "";
  if (type && !/html|xml|text\/plain/i.test(type)) {
    throw new HttpError(422, "Only HTML articles can be fetched. Paste the text instead.");
  }

  const bytes = await readLimitedBytes(response, LIMITS.maxPageBytes);
  const html = stripHeavyMarkup(decodeHtmlBytes(bytes, type));
  const extracted = extractArticle(html, current.toString());
  return { ...extracted, finalUrl: current.toString() };
}

/** Drop script and style blocks. JSON-LD stays so the article fields can be read. */
export function stripHeavyMarkup(html: string): string {
  return html
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, (full, attrs: string) =>
      /type\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json)/i.test(attrs) ? full : " ",
    )
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
}

/** Content-Type charset, then a meta charset, then UTF-8. */
export function decodeHtmlBytes(bytes: Uint8Array, contentType?: string | null): string {
  const label = charsetFromContentType(contentType) || sniffMetaCharset(bytes) || "utf-8";
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function charsetFromContentType(header: string | null | undefined): string | null {
  if (!header) return null;
  const match = header.match(/charset\s*=\s*"?([A-Za-z0-9._:-]+)"?/i);
  const label = match?.[1]?.trim().toLowerCase();
  return label || null;
}

function sniffMetaCharset(bytes: Uint8Array): string | null {
  const head = bytes.subarray(0, Math.min(bytes.length, 2048));
  const ascii = new TextDecoder("iso-8859-1").decode(head);
  const match = ascii.match(/<meta\b[^>]*\bcharset\s*=\s*["']?\s*([A-Za-z0-9._:-]+)/i);
  const label = match?.[1]?.trim().toLowerCase();
  return label || null;
}

/**
 * Read at most `maxBytes`. A longer body is cut there and still returned:
 * the article text sits near the top, ahead of the scripts and widgets.
 */
async function readLimitedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let received = 0;
  while (received < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    const room = maxBytes - received;
    if (value.byteLength > room) {
      chunks.push(value.subarray(0, room));
      received += room;
      break;
    }
    chunks.push(value);
    received += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

interface Walked {
  article: string;
  body: string;
  preferred: string;
  skippedLines: number;
  cluster: string;
  title: string;
  h1: string;
  time: string;
}

interface Frame {
  tag: string;
  skip: boolean;
  article: boolean;
  preferred: boolean;
  title: boolean;
  h1: boolean;
  time: boolean;
  paragraph: boolean;
}

function walkHtml(html: string, pageUrl: string): Walked {
  const stack: Frame[] = [];
  let title = "";
  let h1 = "";
  let time = "";
  let article = "";
  let body = "";
  let preferred = "";
  let skippedLines = 0;
  let paragraphBuf = "";
  let currentCluster: string[] = [];
  const clusters: string[] = [];

  const closeCluster = () => {
    const pending = paragraphBuf.replace(/\s+/g, " ").trim();
    paragraphBuf = "";
    if (pending) currentCluster.push(pending);
    if (currentCluster.length === 0) return;
    clusters.push(currentCluster.join("\n"));
    currentCluster = [];
  };

  const token = /<!--[\s\S]*?-->|<\/?([a-zA-Z][\w:-]*)\b([^>]*)>|[^<]+/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(html))) {
    const raw = match[0];
    if (raw.startsWith("<!--")) continue;
    if (raw.startsWith("<")) {
      const name = match[1].toLowerCase();
      const closing = raw.startsWith("</");
      const attributes = attrs(match[2] || "");
      const selfClosing = raw.endsWith("/>") || VOID_TAGS.has(name);

      if (closing || selfClosing) {
        if (name === "p" && !inSkip(stack)) {
          const line = paragraphBuf.replace(/\s+/g, " ").trim();
          paragraphBuf = "";
          if (line) currentCluster.push(line);
        }
        if (BLOCK_TAGS.has(name) && !inSkip(stack)) {
          if (inPreferred(stack)) preferred += "\n";
          if (inArticle(stack)) article += "\n";
          body += "\n";
        }
        if (!selfClosing || stack[stack.length - 1]?.tag === name) popTag(stack, name);
        continue;
      }

      const parent = stack[stack.length - 1];
      const structural = name === "html" || name === "body" || name === "main" || name === "article";
      const ownJunk =
        !structural &&
        (attributes.role === "navigation" || attributes.role === "banner" || hasJunkToken(attributes));
      const skip = SKIP_TAGS.has(name) || parent?.skip === true || ownJunk;
      const insideArticle = stack.some((frame) => frame.article);
      const captureTime = name === "time" && !time && insideArticle && !parent?.skip && !ownJunk;
      if (captureTime && attributes.datetime) time = attributes.datetime;
      if (skip && !parent?.skip) closeCluster();
      const articleRegion =
        !skip &&
        (name === "article" ||
          name === "main" ||
          /articleBody/i.test(attributes.itemprop || "") ||
          isArticleContainer(name, attributes) ||
          parent?.article === true);
      const preferredRegion = !skip && (sitePrefers(pageUrl, name, attributes) || parent?.preferred === true);
      stack.push({
        tag: name,
        skip,
        article: articleRegion,
        preferred: preferredRegion,
        title: name === "title" && !skip,
        h1: name === "h1" && !skip,
        time: captureTime && !attributes.datetime,
        paragraph: name === "p" && !skip,
      });
      if (name === "p" && !skip) paragraphBuf = "";
      if (BLOCK_TAGS.has(name) && !skip) {
        if (preferredRegion) preferred += "\n";
        if (articleRegion) article += "\n";
        body += "\n";
      }
      continue;
    }

    if (inSkip(stack)) {
      const countable = stack.some(
        (frame) => frame.skip && !["script", "style", "noscript", "svg", "iframe", "canvas", "template"].includes(frame.tag),
      );
      if (countable && decodeEntities(raw).trim()) skippedLines += 1;
      continue;
    }
    const text = decodeEntities(raw);
    if (!text.trim()) continue;
    if (stack.some((frame) => frame.paragraph)) paragraphBuf += text;
    if (stack.some((frame) => frame.title)) title += text;
    if (stack.some((frame) => frame.h1)) h1 += text;
    if (!time && stack.some((frame) => frame.time)) time += text;
    if (inPreferred(stack)) preferred += text;
    if (inArticle(stack)) article += text;
    body += text;
  }

  closeCluster();
  const cluster = clusters.reduce((best, item) => (item.length > best.length ? item : best), "");
  return { article, body, preferred, cluster, title, h1, time, skippedLines };
}

function isInterstitial(html: string): boolean {
  return /just a moment/i.test(html) && /enable javascript|cf-browser-verification|challenge-platform|cf-challenge/i.test(html);
}

function hasJunkToken(attributes: Record<string, string>): boolean {
  const raw = `${attributes.class || ""} ${attributes.id || ""}`;
  for (const token of raw.split(/\s+/)) {
    if (token && JUNK_TOKEN.test(token)) return true;
  }
  return false;
}

/**
 * A short body plus a paywall phrase, in the text or the page, is not an article.
 * A consent wall counts when the extracted text is the wall, or when nothing else was left.
 */
function isNotArticlePage(html: string, text: string): boolean {
  if (text.length >= TEASER_MAX_CHARS) return false;
  if (PAYWALL_MARKER.test(text) || PAYWALL_MARKER.test(html)) return true;
  if (CONSENT_MARKER.test(text)) return true;
  return CONSENT_MARKER.test(html) && text.length < LIMITS.minArticleChars;
}

function plainText(value: string): string {
  return value.replace(/<[^>]+>/g, " ");
}

function inPreferred(stack: Frame[]): boolean {
  return stack.some((frame) => frame.preferred);
}

function sitePrefers(pageUrl: string, name: string, attributes: Record<string, string>): boolean {
  let host = "";
  try {
    host = new URL(pageUrl).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return false;
  }
  const marker = `${attributes.class || ""} ${attributes.id || ""} ${attributes["data-component"] || ""} ${attributes["data-testid"] || ""} ${attributes.itemprop || ""}`;
  if (/articleBody/i.test(attributes.itemprop || "")) return true;
  if (
    /RichTextStoryBody|entry-content|post-content|td-post-content|article__body|article-body|story-body|story-content|c-article__content|hentry/i.test(
      marker,
    )
  ) {
    return true;
  }
  if (host.endsWith("apnews.com")) return /RichTextStoryBody|Article/i.test(marker);
  if (host.endsWith("theonion.com")) return /entry-content|article__body|post-content/i.test(marker);
  if (host.endsWith("bbc.com") || host.endsWith("bbc.co.uk")) {
    return attributes["data-component"] === "text-block" || /article__body|ssrcss/i.test(marker);
  }
  if (host.endsWith("theguardian.com")) {
    return /article-body|content__article-body|article-body-commercial|dcr-/i.test(marker);
  }
  if (host.endsWith("kathimerini.gr")) return name === "article" || /entry-content|article__body|story-body|post-content/i.test(marker);
  if (host.endsWith("ertnews.gr") || host === "ert.gr" || host.endsWith(".ert.gr")) {
    return name === "article" || /entry-content|article-content|post-content|story-body/i.test(marker);
  }
  return false;
}

function inSkip(stack: Frame[]): boolean {
  return stack.some((frame) => frame.skip);
}

function inArticle(stack: Frame[]): boolean {
  return stack.some((frame) => frame.article);
}

function popTag(stack: Frame[], name: string): void {
  for (let index = stack.length - 1; index >= 0; index--) {
    if (stack[index].tag === name) {
      stack.splice(index);
      return;
    }
  }
}

function isArticleContainer(name: string, attributes: Record<string, string>): boolean {
  if (name !== "div" && name !== "section") return false;
  const marker = `${attributes.class || ""} ${attributes.id || ""}`;
  return ARTICLE_CLASS.test(marker);
}

function attrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const pattern = /([:@\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw))) {
    out[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
  }
  return out;
}

function collectMeta(html: string): Record<string, string> {
  const found: Record<string, string> = {};
  const pattern = /<meta\b([^>]+)>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html))) {
    const attributes = attrs(match[1]);
    const key = (attributes.property || attributes.name || attributes.itemprop || "").toLowerCase();
    const content = attributes.content || "";
    if (key && content && !found[key]) found[key] = decodeEntities(content);
  }
  return found;
}

function collectJsonLd(html: string): {
  headline?: string;
  datePublished?: string;
  author?: string;
  publisher?: string;
  articleBody?: string;
} {
  const pattern = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html))) {
    try {
      const parsed = JSON.parse(match[1]);
      const found = findNewsNode(parsed);
      if (found) return found;
    } catch {
      continue;
    }
  }
  return {};
}

function findNewsNode(value: unknown): {
  headline?: string;
  datePublished?: string;
  author?: string;
  publisher?: string;
  articleBody?: string;
} | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findNewsNode(item);
      if (found) return found;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  const type = record["@type"];
  const types = Array.isArray(type) ? type.map(String) : [String(type || "")];
  if (types.some((item) => /Article|NewsArticle|ReportageNewsArticle/i.test(item))) {
    return {
      headline: typeof record.headline === "string" ? record.headline : undefined,
      datePublished: typeof record.datePublished === "string" ? record.datePublished : undefined,
      author: personName(record.author),
      publisher: personName(record.publisher),
      articleBody: typeof record.articleBody === "string" ? record.articleBody : undefined,
    };
  }
  if (record["@graph"]) return findNewsNode(record["@graph"]);
  return null;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => safeCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => safeCodePoint(parseInt(code, 16)));
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

function metaAuthor(metas: Record<string, string>): string {
  const direct = metas.author || metas["article:author"] || "";
  if (readableName(direct)) return direct;
  for (const [key, value] of Object.entries(metas)) {
    if (/author$/i.test(key) && readableName(value)) return value;
  }
  return "";
}

function personName(value: unknown): string | undefined {
  if (typeof value === "string") return readableName(value) ?? undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const name = personName(item);
      if (name) return name;
    }
    return undefined;
  }
  if (value && typeof value === "object" && "name" in value) {
    return personName((value as { name?: unknown }).name);
  }
  return undefined;
}

function readableName(value: string): string | null {
  const cleaned = cleanInline(value);
  if (!cleaned || /^https?:\/\//i.test(cleaned)) return null;
  return cleaned;
}

function cleanInline(value: string): string {
  return decodeEntities(value).replace(/\s+/g, " ").trim();
}

function cleanupText(value: string): string {
  return value
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeDate(value: string | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}
