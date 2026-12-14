import { registrableHost } from "../../shared/reputation";
import type { AnalysisResult } from "../../shared/types";
import { currentPipelineCache, type ResultCache } from "./persistentCache";
import { PIPELINE_VERSION } from "./version";

/** A finished report can be replayed for a day. */
export const COMPLETE_CACHE_TTL_SECONDS = 24 * 60 * 60;
/**
 * An unfinished report is replayed only long enough to absorb a reload burst.
 * After this, a share link and the X bot run the analysis again.
 */
export const PARTIAL_CACHE_TTL_SECONDS = 5 * 60;
/** Checking a finished report again waits out this window so a loop cannot drain credits. */
export const COMPLETE_REFRESH_COOLDOWN_MS = 60 * 60 * 1000;

const TTL_SECONDS = COMPLETE_CACHE_TTL_SECONDS;

export interface AnalysisCache {
  get(pageUrl: string, language?: string): Promise<AnalysisResult | null>;
  put(pageUrl: string, result: AnalysisResult, language?: string, ttlSeconds?: number): Promise<void>;
  getText?(text: string, language: string): Promise<AnalysisResult | null>;
  putText?(text: string, language: string, result: AnalysisResult, ttlSeconds?: number): Promise<void>;
}

/** Fields the cache decision reads. Older stored rows may omit most of them. */
export interface CacheableAnalysis {
  degraded?: boolean;
  provisional?: boolean;
  analyzedAt?: string;
  segments?: { sources?: readonly unknown[]; unverifiableReason?: string | null }[];
  meta?: {
    searchDegraded?: boolean;
    creditLimit?: string | null;
    consistencyFailed?: boolean;
    searchStatus?: { state?: string; reason?: string | null };
  };
}

/**
 * A finished report is cached for a day. A cut-short, provisional, or
 * consistency-failed report is cached for a few minutes. Unavailable and
 * out-of-credits reports are not cached, so a retry after recovery runs again.
 */
export function isCompleteAnalysis(result: CacheableAnalysis): boolean {
  if (result.degraded === true) return false;
  if (result.provisional === true) return false;
  if (result.meta?.consistencyFailed === true) return false;
  if (result.meta?.searchDegraded === true) return false;
  if (result.meta?.creditLimit) return false;
  const status = result.meta?.searchStatus;
  if (!status || status.state !== "ok" || status.reason) return false;
  return !result.segments?.some((segment) => segment.unverifiableReason === "check_failed");
}

function isJudgedAnalysis(result: CacheableAnalysis): boolean {
  return (
    Boolean(result.meta?.searchStatus) ||
    typeof result.degraded === "boolean" ||
    typeof result.provisional === "boolean"
  );
}

export function analysisCacheTtlSeconds(result: CacheableAnalysis): number | null {
  const status = result.meta?.searchStatus;
  if (result.meta?.creditLimit) return null;
  if (status?.state === "unavailable" || status?.reason === "out_of_credits") return null;
  if (!isJudgedAnalysis(result)) return null;
  return isCompleteAnalysis(result) ? COMPLETE_CACHE_TTL_SECONDS : PARTIAL_CACHE_TTL_SECONDS;
}

export function shouldCacheAnalysis(result: CacheableAnalysis): boolean {
  return analysisCacheTtlSeconds(result) !== null;
}

/**
 * A stored row may be served. Unfinished rows are served only inside the
 * short TTL, and a legacy unfinished row with no timestamp is not served.
 * A row from before these fields existed, with no verdict, keeps its entry.
 */
export function usableCachedAnalysis(result: CacheableAnalysis, now: number): boolean {
  if (!isJudgedAnalysis(result)) return true;
  if (isCompleteAnalysis(result)) return true;
  const at = Date.parse(result.analyzedAt ?? "");
  if (!Number.isFinite(at)) return false;
  const age = now - at;
  return age >= 0 && age < PARTIAL_CACHE_TTL_SECONDS * 1000;
}

/** Writes a finished analysis when the search result is safe to replay. */
export function storeAnalysis(
  cache: AnalysisCache,
  input: { url?: string; text?: string },
  language: "en" | "el",
  result: AnalysisResult,
): Promise<void> | undefined {
  const ttl = analysisCacheTtlSeconds(result);
  if (ttl === null) return undefined;
  const writes: Promise<void>[] = [];
  if (input.url) {
    writes.push(cache.put(input.url, result, language, ttl));
    const canonical = result.article?.sourceUrl;
    if (
      typeof canonical === "string" &&
      canonical.trim().length > 0 &&
      normaliseAnalysisUrl(canonical) !== normaliseAnalysisUrl(input.url) &&
      sameRegistrableSite(input.url, canonical)
    ) {
      // A redirect on the same site can still hit this report. Another site's URL cannot.
      writes.push(cache.put(canonical, result, language, ttl));
    }
  } else if (input.text && cache.putText) {
    writes.push(cache.putText(input.text, language, result, ttl));
  }
  if (writes.length === 0) return undefined;
  return Promise.all(writes).then(() => undefined);
}

/** Same eTLD+1. A provider sourceURL on another site is not a second cache key. */
export function sameRegistrableSite(left: string, right: string): boolean {
  try {
    const a = registrableHost(new URL(left).hostname);
    const b = registrableHost(new URL(right).hostname);
    return a.length > 0 && a === b;
  } catch {
    return false;
  }
}

export function normaliseCachedText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "gclsrc",
  "dclid",
  "gbraid",
  "wbraid",
  "msclkid",
  "yclid",
  "twclid",
  "ttclid",
  "igshid",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
  "srsltid",
  "si",
  "spm",
  "_ga",
  "_gl",
]);

function isTrackingParam(key: string): boolean {
  const name = key.toLowerCase();
  return name.startsWith("utm_") || TRACKING_PARAMS.has(name);
}

/**
 * Stable cache identity for the same article. A clean https URL matches the
 * previous key, so an existing pipeline-version entry still hits. Tracking
 * parameters, a trailing slash, and http are folded onto that key.
 */
export function normaliseAnalysisUrl(pageUrl: string): string {
  try {
    const parsed = new URL(pageUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return pageUrl.trim();
    if (parsed.protocol === "http:") parsed.protocol = "https:";
    if (parsed.port === "80" || parsed.port === "443") parsed.port = "";
    parsed.hash = "";
    parsed.hostname = parsed.hostname.replace(/\.$/, "").toLowerCase();
    if (parsed.pathname.length > 1) parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    const kept = [...parsed.searchParams.entries()]
      .filter(([key]) => !isTrackingParam(key))
      .sort((left, right) => (left[0] === right[0] ? left[1].localeCompare(right[1]) : left[0].localeCompare(right[0])));
    parsed.search = "";
    for (const [key, value] of kept) parsed.searchParams.append(key, value);
    let serialized = parsed.toString();
    if (serialized.endsWith("/")) serialized = serialized.slice(0, -1);
    return serialized;
  } catch {
    return pageUrl.trim();
  }
}

export function analysisCacheUrl(pageUrl: string, language = "en"): string {
  const key = `https://cache.aletheia.internal/analysis/v${PIPELINE_VERSION}/${encodeURIComponent(normaliseAnalysisUrl(pageUrl))}`;
  // English keeps the existing key so a pre-warm still hits. Greek is a suffix.
  return language === "el" ? `${key}/el` : key;
}

export async function textAnalysisCacheUrl(text: string, language: string): Promise<string> {
  const lang = language === "el" ? "el" : "en";
  const material = `v${PIPELINE_VERSION}\n${lang}\n${normaliseCachedText(text)}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `https://cache.aletheia.internal/analysis/v${PIPELINE_VERSION}/text/${lang}/${hex}`;
}

export function cacheApiAnalysisCache(): AnalysisCache {
  return {
    async get(pageUrl, language = "en") {
      const cache = workerCache();
      if (!cache) return null;
      try {
        const hit = await cache.match(new Request(analysisCacheUrl(pageUrl, language)));
        if (!hit) return null;
        return (await hit.json()) as AnalysisResult;
      } catch {
        return null;
      }
    },
    async put(pageUrl, result, language = "en", ttlSeconds = TTL_SECONDS) {
      const cache = workerCache();
      if (!cache) return;
      await cache.put(
        new Request(analysisCacheUrl(pageUrl, language)),
        new Response(JSON.stringify(result), {
          headers: { "Cache-Control": `public, max-age=${ttlSeconds}` },
        }),
      );
    },
    async getText(text, language) {
      const cache = workerCache();
      if (!cache) return null;
      try {
        const hit = await cache.match(new Request(await textAnalysisCacheUrl(text, language)));
        if (!hit) return null;
        return (await hit.json()) as AnalysisResult;
      } catch {
        return null;
      }
    },
    async putText(text, language, result, ttlSeconds = TTL_SECONDS) {
      const cache = workerCache();
      if (!cache) return;
      await cache.put(
        new Request(await textAnalysisCacheUrl(text, language)),
        new Response(JSON.stringify(result), {
          headers: { "Cache-Control": `public, max-age=${ttlSeconds}` },
        }),
      );
    },
  };
}

export function workerCache(): ResultCache | null {
  return currentPipelineCache();
}
