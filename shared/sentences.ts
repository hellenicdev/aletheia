export interface TextSpan {
  text: string;
  start: number;
  end: number;
}

const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "st",
  "gen",
  "sen",
  "rep",
  "gov",
  "lt",
  "col",
  "sgt",
  "capt",
  "cmdr",
  "adm",
  "rev",
  "hon",
  "pres",
  "vs",
  "etc",
  "eg",
  "ie",
  "e.g",
  "i.e",
  "us",
  "uk",
  "u.s",
  "u.k",
  "no",
  "vol",
  "fig",
  "al",
  "ed",
  "inc",
  "ltd",
  "co",
  "corp",
  "dept",
  "jan",
  "feb",
  "mar",
  "apr",
  "jun",
  "jul",
  "aug",
  "sep",
  "sept",
  "oct",
  "nov",
  "dec",
  "κ",
  "κα",
  "κος",
  "δρ",
  "πχ",
  "κλπ",
  "δηλ",
  "βλ",
  "αρ",
  "π.χ",
  "κ.λπ",
  "κ.ά",
  "κ.α",
  "δισ",
  "εκατ",
  "χιλ",
  "ιαν",
  "φεβ",
  "μαρ",
  "απρ",
  "ιουν",
  "ιουλ",
  "αυγ",
  "σεπ",
  "σεπτ",
  "οκτ",
  "νοε",
  "δεκ",
]);

function tokenBeforePeriod(text: string, periodIndex: number): string {
  return text.slice(0, periodIndex).match(/[\p{L}.]+$/u)?.[0]?.toLowerCase() ?? "";
}

function isAbbreviation(text: string, periodIndex: number): boolean {
  const token = tokenBeforePeriod(text, periodIndex);
  if (!token) return false;
  if (token.replace(/\./g, "").length === 1) return true;
  if (ABBREVIATIONS.has(token.replace(/\.$/, ""))) return true;
  if (/^([a-zα-ω]\.)+[a-zα-ω]$/iu.test(token)) return true;
  return false;
}

/**
 * "US." and "UK." end a sentence when the next word is capitalised.
 * "U.S." and "Mr. Smith" do not: the dotted form and the title stay inside the sentence.
 */
function bareAcronymEndsSentence(text: string, periodIndex: number): boolean {
  const token = tokenBeforePeriod(text, periodIndex);
  if (!token || token.includes(".")) return false;
  if (token !== "us" && token !== "uk") return false;
  return nextWordIsCapital(text, periodIndex);
}

function nextWordIsCapital(text: string, periodIndex: number): boolean {
  let cursor = periodIndex + 1;
  while (cursor < text.length && "\"'”’)]".includes(text[cursor])) cursor += 1;
  while (cursor < text.length && /\s/u.test(text[cursor])) cursor += 1;
  if (cursor >= text.length) return false;
  return /\p{Lu}/u.test(text[cursor]);
}

/** Deterministic sentence spans. The model classifies these; it does not copy the article. */
export function splitSentences(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  let start = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n" && isLineBoundary(text, i, start)) {
      pushSpan(text, spans, start, i);
      start = i + 1;
      continue;
    }
    if (ch === "." && text[i + 1] === ".") {
      while (text[i + 1] === ".") i += 1;
      if (!followedByBreak(text, i)) continue;
      pushSpan(text, spans, start, i + 1);
      start = i + 1;
      continue;
    }
    if (!isBoundary(text, i)) continue;
    const end = i + 1;
    pushSpan(text, spans, start, end);
    start = end;
  }

  pushSpan(text, spans, start, text.length);
  return mergeFragments(text, spans.filter((span) => span.text.trim().length > 0));
}

/**
 * A blank line always starts a new span. A single newline does too when the
 * line above has no sentence ending and the next line opens with a capital,
 * so a standfirst is not glued to the anecdote under it. A lowercase
 * continuation, or a line that starts with a digit, stays in the same span.
 */
function isLineBoundary(text: string, index: number, spanStart: number): boolean {
  if (index > 0 && text[index - 1] === "\n") return true;
  let after = index + 1;
  while (after < text.length && (text[after] === " " || text[after] === "\t" || text[after] === "\r")) after += 1;
  if (after < text.length && text[after] === "\n") return true;

  const line = text.slice(spanStart, index).trim();
  if (!line || /[.!?…\u037E]$/.test(line)) return false;
  let next = index + 1;
  while (next < text.length && (text[next] === " " || text[next] === "\t" || text[next] === "\r")) next += 1;
  if (next >= text.length || text[next] === "\n") return false;
  const nextCh = text[next];
  if (/\d/.test(nextCh)) return false;
  return /\p{Lu}/u.test(nextCh);
}

function isBoundary(text: string, index: number): boolean {
  const ch = text[index];
  if (ch === "!" || ch === "?" || ch === "…" || ch === "\u037E") return followedByBreak(text, index);
  if (ch === ".") {
    if (/\d/.test(text[index - 1] ?? "") && /\d/.test(text[index + 1] ?? "")) return false;
    if (!followedByBreak(text, index)) return false;
    if (isAbbreviation(text, index) && !bareAcronymEndsSentence(text, index)) return false;
    return true;
  }
  if ((ch === ";" || ch === "\u037E") && looksLikeGreekQuestion(text, index)) {
    return followedByBreak(text, index);
  }
  return false;
}

/** A period inside kathimerini.gr or https://www.bbc.com is not a sentence end. */
function followedByBreak(text: string, index: number): boolean {
  let cursor = index + 1;
  while (cursor < text.length && "\"'”’)]".includes(text[cursor])) cursor += 1;
  if (cursor >= text.length) return true;
  return /\s/.test(text[cursor]);
}

function looksLikeGreekQuestion(text: string, index: number): boolean {
  const window = text.slice(Math.max(0, index - 40), index);
  return /[\u0370-\u03FF]/.test(window);
}

function mergeFragments(text: string, spans: TextSpan[]): TextSpan[] {
  const merged: TextSpan[] = [];
  for (const span of spans) {
    const previous = merged[merged.length - 1];
    if (previous && isFragment(span.text)) {
      const end = span.end;
      merged[merged.length - 1] = {
        text: text.slice(previous.start, end).trim(),
        start: previous.start,
        end,
      };
      continue;
    }
    if (isFragment(span.text) && !previous) continue;
    merged.push(span);
  }
  return merged.filter((span) => span.text.trim().length >= 8);
}

function isFragment(value: string): boolean {
  const text = value.trim();
  if (text.length < 8) return true;
  if (/^["'“”’)\]]/.test(text) && text.length < 48) return true;
  if (/^(?:https?:\/\/|www\.)/i.test(text)) return true;
  if (/^[\w.-]+\.(?:gr|com|org|net|uk|eu)$/i.test(text)) return true;
  return false;
}

/** True when the character at `index` ends a sentence. */
export function isSentenceBoundary(text: string, index: number): boolean {
  return isBoundary(text, index);
}

/**
 * Cut `text` at the character cap on a sentence end, or on a word break when
 * no sentence end sits in the latter half of the window.
 */
export function truncateAtBoundary(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean; originalLength: number } {
  const originalLength = text.length;
  if (maxChars < 1 || originalLength <= maxChars) {
    return { text, truncated: false, originalLength };
  }
  const window = text.slice(0, maxChars);
  const minKeep = Math.min(window.length, Math.max(40, Math.floor(maxChars * 0.5)));
  let cut = -1;
  for (let index = window.length - 1; index >= minKeep; index -= 1) {
    if (isSentenceBoundary(window, index)) {
      cut = index + 1;
      break;
    }
  }
  if (cut < 0) {
    for (let index = window.length - 1; index >= 0; index -= 1) {
      if (/\s/u.test(window[index])) {
        cut = index;
        break;
      }
    }
  }
  if (cut < 1) cut = window.length;
  const trimmed = window.slice(0, cut).replace(/\s+$/u, "");
  return {
    text: trimmed.length > 0 ? trimmed : window.trimEnd(),
    truncated: true,
    originalLength,
  };
}

function pushSpan(text: string, spans: TextSpan[], start: number, end: number) {
  const raw = text.slice(start, end);
  const leading = raw.match(/^\s*/)?.[0].length ?? 0;
  const trailing = raw.match(/\s*$/)?.[0].length ?? 0;
  const from = start + leading;
  const to = end - trailing;
  if (to > from) spans.push({ text: text.slice(from, to), start: from, end: to });
}

export interface ProposedSegment {
  text: string;
}

/**
 * Align model-proposed excerpts to exact article offsets.
 * Falls back to sentence splits when coverage is too thin.
 */
export function alignSegments(article: string, proposed: ProposedSegment[]): TextSpan[] {
  const aligned: TextSpan[] = [];
  let cursor = 0;

  for (const item of proposed) {
    const needle = item.text.trim();
    if (needle.length < 2) continue;
    let index = article.indexOf(needle, cursor);
    if (index < 0) index = article.indexOf(needle);
    if (index < 0) continue;
    const end = index + needle.length;
    if (aligned.some((span) => index < span.end && end > span.start)) continue;
    aligned.push({ text: article.slice(index, end), start: index, end });
    cursor = end;
  }

  aligned.sort((a, b) => a.start - b.start);
  const covered = aligned.reduce((sum, span) => sum + (span.end - span.start), 0);
  const meaningful = article.replace(/\s/g, "").length;
  if (aligned.length === 0 || covered < meaningful * 0.45) {
    return splitSentences(article);
  }
  return aligned;
}

export function splitPastedTitle(text: string): { title: string | null; body: string } {
  const trimmed = text.trim();
  const match = trimmed.match(/^([^\n]{8,140})\n\n([\s\S]+)$/);
  if (!match) return { title: null, body: trimmed };
  const heading = match[1].trim();
  if (/[.!?;…]$/.test(heading)) return { title: null, body: trimmed };
  return { title: heading, body: match[2].trim() };
}
