const MONTHS = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  el: ["Ιαν", "Φεβ", "Μαρ", "Απρ", "Μαΐ", "Ιουν", "Ιουλ", "Αυγ", "Σεπ", "Οκτ", "Νοε", "Δεκ"],
} as const;

/** UTC stamp for the report and the share text. Null when the value is not a time. */
export function formatAnalyzedAt(iso: string, lang: "en" | "el"): string | null {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const date = new Date(at);
  const day = date.getUTCDate();
  const month = MONTHS[lang][date.getUTCMonth()] ?? MONTHS.en[date.getUTCMonth()];
  const year = date.getUTCFullYear();
  const hour = String(date.getUTCHours()).padStart(2, "0");
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  return `${day} ${month} ${year}, ${hour}:${minute} UTC`;
}

/**
 * The date line for a report, a share, or an Open Graph description.
 * A cache hit says so. A missing timestamp still marks the hit as cached.
 */
export function analysisDateLine(
  iso: string | null | undefined,
  cached: boolean,
  lang: "en" | "el",
  templates: { fresh: string; cached: string; cachedOnly: string },
): string | null {
  const when = iso ? formatAnalyzedAt(iso, lang) : null;
  if (cached && when) return templates.cached.replaceAll("{when}", when);
  if (when) return templates.fresh.replaceAll("{when}", when);
  if (cached) return templates.cachedOnly;
  return null;
}
