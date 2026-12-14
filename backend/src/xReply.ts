import type { Label } from "../../shared/labels";
import { KOFI_PAGE_URL } from "../../shared/kofiPage";
import { scoreBand, type ScoreBand } from "../../shared/scoreBand";
import type { AnalysisResult } from "../../shared/types";

const SCALE = 100;
const URL_UNITS = 23 * SCALE;
const URL_PATTERN = /https?:\/\/[^\s]+/gi;
const CLAIM_URL = /\b(?:https?:\/\/|www\.)\S+/gi;
const CLAIM_MENTION = /@[A-Za-z0-9_]+/g;

/** twitter-text v3: most BMP text is 1, the rest is 2, and each URL is 23. */
export function weightedLength(text: string): number {
  let units = 0;
  let cursor = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const index = match.index ?? 0;
    units += textUnits(text.slice(cursor, index));
    units += URL_UNITS;
    cursor = index + match[0].length;
  }
  units += textUnits(text.slice(cursor));
  return Math.ceil(units / SCALE);
}

function textUnits(text: string): number {
  let units = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    units += codeWeight(code);
  }
  return units;
}

function codeWeight(code: number): number {
  if (code <= 4351) return 100;
  if (code >= 8192 && code <= 8205) return 100;
  if (code >= 8208 && code <= 8223) return 100;
  if (code >= 8242 && code <= 8247) return 100;
  return 200;
}

export function reportUrl(articleUrl: string, lang: "en" | "el"): string {
  const base = lang === "el" ? "https://hellenicdev.eu/aletheia/el/" : "https://hellenicdev.eu/aletheia/";
  return `${base}?url=${encodeURIComponent(articleUrl)}`;
}

/**
 * Drops @handles and links from any claim-derived text so a reply cannot tag
 * someone or repeat an article URL. The report link is added separately.
 */
export function neutraliseClaimText(text: string): string {
  return text.replace(CLAIM_URL, " ").replace(CLAIM_MENTION, " ").replace(/\s+/g, " ").trim();
}

const BAND_LABEL: Record<"en" | "el", Record<ScoreBand, string>> = {
  en: {
    high: "High",
    mid: "Mixed",
    low: "Low",
    provisional: "Provisional",
    "cannot-assess": "Cannot assess",
  },
  el: {
    high: "Υψηλή",
    mid: "Μεικτή",
    low: "Χαμηλή",
    provisional: "Προσωρινή",
    "cannot-assess": "Χωρίς αξιολόγηση",
  },
};

const COUNT_LABEL: Record<"en" | "el", Record<"True" | "False" | "Misleading" | "Unverifiable", [string, string]>> = {
  en: {
    True: ["true", "true"],
    False: ["false", "false"],
    Misleading: ["misleading", "misleading"],
    Unverifiable: ["unverifiable", "unverifiable"],
  },
  el: {
    True: ["αληθής", "αληθείς"],
    False: ["ψευδής", "ψευδείς"],
    Misleading: ["παραπλανητικός", "παραπλανητικοί"],
    Unverifiable: ["μη επαληθεύσιμος", "μη επαληθεύσιμοι"],
  },
};

const DISCLOSURE = {
  en: "AI bot · reply stop to opt out",
  el: "AI bot · απάντησε σταμάτα για εξαίρεση",
} as const;

export const MADE_BY_URL = "https://hellenicdev.eu?utm_source=aletheia_bot";

export function optOutFooter(lang: "en" | "el"): string {
  return DISCLOSURE[lang];
}

/**
 * Verdict line plus a count of labels. Article sentences are not copied.
 * The only article link is the Aletheia report URL in the tail.
 */
export function formatMentionReply(result: AnalysisResult, articleUrl: string, lang: "en" | "el"): string {
  const summary = neutraliseClaimText(countSummary(result, lang));
  const head = verdictLine(result, lang);
  const body = summary ? `${head}\n${summary}` : head;
  return clipMentionText(body, replyTail(articleUrl, lang));
}

/** Shortens the summary. The tail (report link, credits, and disclosure) is kept whole. */
export function clipMentionText(summary: string, tail: string, limit = 280): string {
  const fits = (body: string) => weightedLength(body) <= limit;
  if (fits(joinReply(summary, tail))) return joinReply(summary, tail);
  const chars = [...summary];
  let low = 0;
  let high = chars.length;
  let best = tail;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const cut = chars.slice(0, mid).join("").trimEnd();
    const candidate = cut ? `${cut}…\n${tail}` : tail;
    if (fits(candidate)) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

export function stopReply(lang: "en" | "el"): string {
  return lang === "el"
    ? "Έγινε, δεν θα απαντήσω ξανά. Απάντησε start για αναίρεση."
    : "Done, I won't reply to you again. Reply start to undo.";
}

export function failedAnalysisReply(lang: "en" | "el"): string {
  return lang === "el" ? "Δεν μπόρεσα να το αναλύσω." : "Couldn't analyse this.";
}

function replyTail(articleUrl: string, lang: "en" | "el"): string {
  const report = lang === "el" ? "Πλήρης αναφορά" : "Full report";
  return [
    `${report}: ${reportUrl(articleUrl, lang)}`,
    `Made by HellenicDev ${MADE_BY_URL}`,
    `Support me ${KOFI_PAGE_URL}`,
    DISCLOSURE[lang],
  ].join("\n");
}

function joinReply(summary: string, tail: string): string {
  return summary ? `${summary}\n${tail}` : tail;
}

function verdictLine(result: AnalysisResult, lang: "en" | "el"): string {
  const overall = result.score.overall;
  const assessment = result.score.assessment;
  const cannot = assessment === "cannot-assess" || overall == null;
  // Either flag wins. A provisional 60+ must not fall through to a positive band.
  const provisional = !cannot && (assessment === "provisional" || result.provisional === true);
  const band = scoreBand(cannot ? null : overall, provisional);
  const label = BAND_LABEL[lang][band];
  if (band === "cannot-assess" || overall == null) return label;
  return `${label}, ${overall}/100`;
}

function countSummary(result: AnalysisResult, lang: "en" | "el"): string {
  const counts = verdictCounts(result);
  const parts: string[] = [];
  for (const label of ["True", "False", "Misleading", "Unverifiable"] as const) {
    const count = counts[label];
    if (!count) continue;
    const [one, many] = COUNT_LABEL[lang][label];
    parts.push(`${count} ${count === 1 ? one : many}`);
  }
  return parts.join(", ");
}

function verdictCounts(result: AnalysisResult): Record<Label, number> {
  const segments = (result.segments ?? []).filter((segment) => {
    if (segment.label === "Not checked") return false;
    return neutraliseClaimText(segment.text ?? "").length > 0;
  });
  if (segments.length > 0) {
    const counts = { ...(result.score.counts ?? {}) } as Record<Label, number>;
    for (const label of Object.keys(counts) as Label[]) counts[label] = 0;
    for (const segment of segments) counts[segment.label] = (counts[segment.label] ?? 0) + 1;
    return counts;
  }
  return result.score.counts ?? ({} as Record<Label, number>);
}
