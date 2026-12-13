import type { ClaimType } from "./labels";

const FACTUAL =
  /(?<![\p{L}\p{N}_])(?:located|completed|voted|according|percent|million|billion|capital|rescued|killed|issued|announced)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:ψήφισ|ανακοίνωσ|σκοτώ|διασώ)\p{L}*/iu;
const FACTUAL_FIGURE = /\b(?:1[89]|20)\d{2}\b|\d+(?:[.,]\d+)?\s*(?:%|€|\$|£)/;
const DATE_FILLER =
  /(?<![\p{L}\p{N}_])(?:check|look at|mark) the calendar(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])it is (?:now |already )?(?:19|20)\d{2}(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])the year is (?:19|20)\d{2}(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])as of (?:19|20)\d{2}(?![\p{L}\p{N}_])|ημερολόγι\p{L}*|είναι(?:\s+\p{L}+){0,2}\s+(?:το\s+)?(?:19|20)\d{2}/iu;
const RHETORICAL =
  /(?<![\p{L}\p{N}_])without (?:a )?doubt(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])undoubtedly(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])breathtaking(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:fuck(?:ing)?|shit(?:ty)?|bastards?|pricks?|snivel(?:ing|ling)?|assholes?)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])χωρίς αμφιβολία(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])αναμφίβολα(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])συγκλονιστικ|(?<![\p{L}\p{N}_])(?:γαμ\p{L}*|σκατ\p{L}*|μαλακ\p{L}*)/iu;
const OPINION =
  /(?<![\p{L}\p{N}_])(?:i think|i believe|in my (?:view|opinion)|we should|they should|it seems to me|willingness to|ought to|deserves?|debilitating|it(?:'s| is) time to|the right thing|dump(?:ed|ing)? a|at a time of weakness)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:νομίζω|πιστεύω|θεωρώ|οφείλ\p{L}*)(?![\p{L}\p{N}_])|κατά τη γνώμη|θα έπρεπε|είναι καιρός/iu;
/** First-person judgement. Broad cues such as "failure of" or "deserves" do not override the model. */
const OPINION_PRECISE =
  /(?<![\p{L}\p{N}_])(?:i think|i believe|in my (?:view|opinion)|we should|they should|it seems to me|ought to|it(?:'s| is) time to)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:νομίζω|πιστεύω|θεωρώ)(?![\p{L}\p{N}_])|κατά τη γνώμη|θα έπρεπε|είναι καιρός/iu;

/**
 * Used only when the model did not classify a sentence. Factual anchors win
 * over tone, so a dated claim is not treated as rhetoric.
 */
const ATTRIBUTED =
  /(?:^|[^\p{L}])(?:said|says|told|according to|reported that|wrote that|είπε|δήλωσε|ανέφερε|σύμφωνα με)(?=$|[^\p{L}])/iu;

/** A reported quote is the speaker's claim, not the author's opinion. */
export function isAttributedClaim(text: string): boolean {
  const value = text.replace(/\s+/g, " ").trim();
  if (ATTRIBUTED.test(value)) return true;
  const quoted = value.match(/["“«]([^"”»]{12,})["”»]/);
  return Boolean(quoted && quoted[1].length >= value.length * 0.45);
}

const AGE_ANECDOTE =
  /(?<![\p{L}\p{N}_])\d{1,2}[-\s]?year[-\s]?old(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])\d{1,2}\s*(?:ετών|χρονών)(?![\p{L}\p{N}_])|\d{1,2}χρον/iu;
const PUBLIC_EVENT =
  /(?<![\p{L}\p{N}_])(?:shot dead|was killed|were killed|found dead|died|convicted|sentenced to|found guilty|pleaded guilty|nobel)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:police|court|prosecutor)(?![\p{L}\p{N}_]).{0,70}(?<![\p{L}\p{N}_])(?:said|announced|arrested|charged|shot|killed)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:shot|killed|arrested|charged|announced)(?![\p{L}\p{N}_]).{0,70}(?<![\p{L}\p{N}_])(?:police|court|prosecutor)(?![\p{L}\p{N}_])|νόμπελ|βραβείο|σκοτώθηκ|πυροβολήθηκε|πέθανε|δολοφονήθηκ|καταδίκ|φυλακίστ|αστυνομ\p{L}*.{0,70}(?:ανακοίνωσ|συνέλαβ|πυροβόλ)|(?:ανακοίνωσ|συνέλαβ|πυροβόλ)\p{L}*.{0,50}αστυνομ/iu;

/** An award, a conviction, a death, or an institutional action stays checkable at any age. */
export function isPublicEvent(text: string): boolean {
  return PUBLIC_EVENT.test(text);
}
const AGE_AT = /\bat\s+\d{1,2}\b(?!\s*(?:%|percent|per cent))/i;
const AGE_PRONOUN = /\b(?:she|he|they|her|his|hers)\b/i;
const AGE_RANGE = /\b(?:she|he)\b[^.]{0,80}\bage range\b|\bage range\b[^.]{0,80}\b(?:she|he)\b/i;
const PRIVATE_NARRATIVE =
  /\b[\p{Lu}][\p{L}'’-]{2,}'s\s+(?:school|home|family|flat|house|mum|dad|mother|father)\b/u;
const WHO_EXPERIENCE = /\bwho (?:has |had |have )?(?:been |started |used |smoked |vaped |quit )/i;
const FIRST_PERSON =
  /(?<![\p{L}\p{N}_])(?:i|i've|i’ve|i'm|i’m|i am|i was|i had|i have|i'd|i’d|my|we|we've|we're|our|εγώ|μου|έχω|είμαι|ήμουν)(?![\p{L}\p{N}_])/iu;
const INDIVIDUAL_FIRST =
  /(?<![\p{L}\p{N}_])(?:i|i've|i’ve|i'm|i’m|i am|i was|i had|i have|i'd|i’d|my|εγώ|μου|έχω|είμαι|ήμουν)(?![\p{L}\p{N}_])/iu;
const PRIVATE_ROLE =
  /(?<![\p{L}\p{N}_])(?:teacher|student|pupil|nurse|mother|father|mum|dad|resident|smoker|vaper|woman|man|girl|boy|teenager|pensioner|δάσκαλος|μαθητ\p{L}*|μητέρα|πατέρας)(?![\p{L}\p{N}_])/iu;

const PUBLIC_ROLE =
  /(?<![\p{L}\p{N}_])(?:chief|administrator|spokesperson|spokesman|spokeswoman|minister|secretary|professor|archaeologist|scientists?|experts?|officials?|directors?|agenc(?:y|ies)|mayor|governor|president|senator|commissioner|regulator|researcher|historian|EPA)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:υπουργ\p{L}*|αρχαιολόγ\p{L}*|εκπρόσωπ\p{L}*|καθηγητ\p{L}*|ερευνητ\p{L}*|δήμαρχ\p{L}*)/iu;

/** Officials, experts, and spokespeople stay checkable. Personal is only a private individual. */
function isPublicRole(text: string): boolean {
  return PUBLIC_ROLE.test(text);
}

/**
 * Personal testimony or a private individual's story.
 * These are not selected for search. A quote from an official, expert, or spokesperson is not one of these.
 */
export function isPersonalAccount(text: string): boolean {
  const value = text.replace(/\s+/g, " ").trim();
  if (isPublicEvent(value) || isPublicRole(value)) return false;
  if (AGE_ANECDOTE.test(value)) return true;
  if (AGE_AT.test(value) && AGE_PRONOUN.test(value)) return true;
  if (AGE_RANGE.test(value)) return true;
  if (PRIVATE_NARRATIVE.test(value)) return true;
  if (WHO_EXPERIENCE.test(value)) return true;
  const quoted = [...value.matchAll(/["“«]([^"”»]{8,})["”»]/g)].map((match) => match[1]);
  // "I've been vaping" is a private story. "We will cover the losses" is the
  // company or the official speaking, and it stays checkable.
  if (quoted.some((span) => INDIVIDUAL_FIRST.test(span))) return true;
  if (
    ATTRIBUTED.test(value) &&
    PRIVATE_ROLE.test(value) &&
    (quoted.length > 0 || FIRST_PERSON.test(value))
  ) {
    return true;
  }
  return false;
}

/**
 * A calendar aside or a sentence whose only fact is the year. "But check the
 * calendar and it is 2026" is not a news claim.
 */
export function isDateFiller(text: string): boolean {
  const value = text.replace(/\s+/g, " ").trim();
  if (!DATE_FILLER.test(value) && !/^\W*(?:it is|it's|today is|the year is)\b/i.test(value)) return false;
  const stripped = value
    .replace(DATE_FILLER, " ")
    .replace(/\b(?:19|20)\d{2}\b/g, " ")
    .replace(/(?<![\p{L}\p{N}_])(?:it|is|the|and|but|now|already|year|today|check|calendar|look|at|date|time|είναι|το|και|αλλά|ήδη|έτος|σήμερα|ημερολόγιο)(?![\p{L}\p{N}_])/giu, " ");
  const words = stripped
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((token) => token.length > 3);
  return words.length <= 2;
}

export function inferClaimType(text: string): ClaimType {
  const value = text.replace(/\s+/g, " ").trim();
  if (isDateFiller(value)) return "rhetorical";
  if (isPersonalAccount(value)) return "personal";
  const factual = FACTUAL.test(value) || FACTUAL_FIGURE.test(value);
  const rhetorical = RHETORICAL.test(value);
  const opinion = OPINION.test(value) && !isAttributedClaim(value);
  if (isAttributedClaim(value)) {
    if (rhetorical && !factual) return "rhetorical";
    return "checkable_factual";
  }
  if ((rhetorical || opinion) && factual) return "mixed";
  if (rhetorical) return "rhetorical";
  if (opinion) return "opinion";
  return "checkable_factual";
}

export interface ClaimTypeDisagreement {
  model: ClaimType;
  local: ClaimType;
  kept: ClaimType;
}

/**
 * The model's label wins. A local regex overrides it only when the pattern is
 * precise: a calendar aside, a private anecdote, a first-person judgement, or
 * an insult. Awards, convictions, deaths, and institutional actions stay
 * checkable even when the sentence names an age.
 */
export function reconcileClaimType(
  text: string,
  model: ClaimType,
  onDisagreement?: (info: ClaimTypeDisagreement) => void,
): ClaimType {
  const local = inferClaimType(text);
  const kept = reconciled(text, model);
  if (local !== model) onDisagreement?.({ model, local, kept });
  return kept;
}

function reconciled(text: string, model: ClaimType): ClaimType {
  const value = text.replace(/\s+/g, " ").trim();
  if (isDateFiller(value)) return "rhetorical";
  if (isPublicEvent(value)) {
    if (OPINION_PRECISE.test(value) && !isAttributedClaim(value)) {
      return FACTUAL.test(value) || FACTUAL_FIGURE.test(value) ? "mixed" : "opinion";
    }
    if (model === "personal") return "checkable_factual";
    return model;
  }
  if (isPersonalAccount(value)) return "personal";
  if (isPublicRole(value) && model === "personal") return "checkable_factual";
  if (isAttributedClaim(value) && model === "opinion") return "checkable_factual";
  if (RHETORICAL.test(value) && !isAttributedClaim(value) && model === "checkable_factual") return "rhetorical";
  if (OPINION_PRECISE.test(value) && !isAttributedClaim(value) && model === "checkable_factual") {
    return FACTUAL.test(value) || FACTUAL_FIGURE.test(value) ? "mixed" : "opinion";
  }
  return model;
}

const OPINION_PATH =
  /\/(?:opinions?|commentisfree|comments?|columns|columnists|op-eds?|oped|apopseis|apopsi|gnomes|gnomi|sxolio|sxolia|dimosio-vima|arthrografia|απόψεις|αποψεις|άποψη|αποψη|γνώμες|γνωμες|σχόλιο|σχολιο)(?:\/|$)/iu;

const OPINION_KICKER =
  /(?:^|[\n|:—–])\s*(?:opinions?|commentisfree|columns|columnists|op-eds?|oped|apopseis|gnomes|απόψεις|αποψεις|άποψη|αποψη|γνώμες|γνωμες|σχόλιο|σχολιο|δημόσιο\s+βήμα|δημοσιο\s+βημα|αρθρογραφία|αρθρογραφια|γράφει\s+(?:ο|η)|γραφει\s+(?:ο|η))(?=$|[\n|:—–.,\s])/iu;

/** URL path or a section kicker, in English or Greek. A mention of "opinion" mid-sentence does not count. */
export function looksLikeOpinionSection(url: string | null, title: string | null, text: string): boolean {
  let path = "";
  if (url) {
    try {
      path = decodeURIComponent(new URL(url).pathname);
    } catch {
      path = url;
    }
  }
  if (OPINION_PATH.test(`/${path}`)) return true;
  const head = text.split("\n").slice(0, 4).join("\n").slice(0, 400);
  return OPINION_KICKER.test(`${title ?? ""}\n${head}`);
}

const OPINION_SECTION =
  /αποψεις|αποψη|σχολιο|γνωμες|δημοσιο\s*βημα|αρθρογραφια|(?<![\p{L}\p{N}_])(?:opinions?|apopseis|gnomes?|commentisfree|columns?)(?![\p{L}\p{N}_])/u;

function withoutMarks(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Article-scoped category markup. A site-wide menu link to Απόψεις does not count. */
export function opinionCueFromHtml(html: string): boolean {
  const section = html.match(/"articleSection"\s*:\s*(\[[\s\S]*?\]|"[^"]*")/);
  if (section && OPINION_SECTION.test(withoutMarks(section[1]))) return true;
  for (const hit of html.matchAll(/class\s*=\s*["']([^"']+)["']/gi)) {
    const cls = hit[1];
    if (/\bmenu-item\b/.test(cls)) continue;
    if (
      /\bcategory-(?:apopseis|apopsi|dimosio-vima|arthrografia|opinions?|commentisfree|gnomes?|gnomi|sxolio|columns?)\b/i.test(
        cls,
      )
    ) {
      return true;
    }
  }
  return false;
}

/** A column, not a news story that quotes a few people. Needs several evaluative sentences. */
export function evaluativeDensity(texts: string[]): boolean {
  if (texts.length < 4) return false;
  const evaluative = texts.filter((text) => {
    const kind = inferClaimType(text);
    return kind === "opinion" || kind === "rhetorical";
  }).length;
  return evaluative >= 4 && evaluative / texts.length >= 0.4;
}
