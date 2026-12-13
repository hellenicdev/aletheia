import type { ClaimType, Label } from "../labels";

/**
 * Short excerpts from published fact checks, plus a few constructed sentences
 * for the citation rules the review named. Each fact-check row cites its source.
 * Do not expand these into full articles.
 *
 * The model-in-the-loop half is not run here. To run it later, send each case's
 * claim and evidence to the verifier with the prompts in backend/src/prompts.ts
 * and compare the model's label to `gold`. That needs network access and a key,
 * so CI stays on the recorded evidence below.
 */
export type EvalOrigin = "fact-check" | "constructed";

export interface ClassCase {
  id: string;
  lang: "en" | "el";
  origin: EvalOrigin;
  text: string;
  gold: ClaimType;
  sourceUrl?: string;
  sourceName?: string;
}

export interface GateCase {
  id: string;
  lang: "en" | "el";
  origin: EvalOrigin;
  gold: Label;
  /** Label a recorded check would hand the citation gate. */
  modelLabel: Label;
  claim: string;
  evidenceUrl: string;
  evidenceTitle: string;
  evidenceSnippet: string;
  /** Quoted span the False gate looks for. Omitted when the label is not False. */
  quote?: string;
  relevant?: boolean;
  sourceUrl: string;
  sourceName: string;
}

export interface ProvenanceCase {
  id: string;
  lang: "en" | "el";
  origin: EvalOrigin;
  articleTitle: string;
  articleText: string;
  articleDomain: string;
  url: string;
  title: string;
  snippet: string;
  independent: boolean;
  possibleDependence: boolean;
  sourceUrl: string;
  sourceName: string;
}

export interface ScoreCase {
  id: string;
  gold: "final" | "provisional" | "cannot-assess";
  maxOverall?: number;
  note: string;
}

export const CLASS_CASES: ClassCase[] = [
  {
    id: "en-margarine",
    lang: "en",
    origin: "fact-check",
    text: "Margarine is one molecule away from plastic.",
    gold: "checkable_factual",
    sourceUrl: "https://fullfact.org/health/margarine-plastic-paint-ingredients/",
    sourceName: "Full Fact",
  },
  {
    id: "en-welfare",
    lang: "en",
    origin: "fact-check",
    text: "Immigrant welfare costs £500 billion a year.",
    gold: "checkable_factual",
    sourceUrl: "https://fullfact.org/online/immigration-welfare-system-cost/",
    sourceName: "Full Fact",
  },
  {
    id: "en-pension",
    lang: "en",
    origin: "fact-check",
    text: "Sir Keir Starmer is going to means test pensions.",
    gold: "checkable_factual",
    sourceUrl: "https://fullfact.org/economy/state-pension-means-testing/",
    sourceName: "Full Fact",
  },
  {
    id: "en-smokers-killed",
    lang: "en",
    origin: "fact-check",
    text: "Smoking will kill two in three young smokers.",
    gold: "checkable_factual",
    sourceUrl: "https://fullfact.org/health/wes-streeting-smoking-quit-success/",
    sourceName: "Full Fact",
  },
  {
    id: "en-former-smokers",
    lang: "en",
    origin: "fact-check",
    text: "In 2023, 71% of adults who had regularly smoked were not smoking.",
    gold: "checkable_factual",
    sourceUrl: "https://fullfact.org/health/wes-streeting-smoking-quit-success/",
    sourceName: "Full Fact",
  },
  {
    id: "en-opinion",
    lang: "en",
    origin: "constructed",
    text: "I think the fee vote is a failure of compassion.",
    gold: "opinion",
  },
  {
    id: "en-personal",
    lang: "en",
    origin: "constructed",
    text: "At 33, she started sailing at university.",
    gold: "personal",
  },
  {
    id: "el-mosquitoes",
    lang: "el",
    origin: "fact-check",
    text: "Ελικόπτερο ψεκάζει κατοικημένες περιοχές με κουνούπια.",
    gold: "checkable_factual",
    sourceUrl: "https://www.ellinikahoaxes.gr/2023/09/15/psevdis-ischyrismos-gia-elikoptera-ta-opoia-psekazoun-katoikimenes-perioches-me-kounoupia/",
    sourceName: "Ellinika Hoaxes",
  },
  {
    id: "el-doctor",
    lang: "el",
    origin: "fact-check",
    text: "Ο Γιώργος Καστής πέθανε στις 28 Αυγούστου 2021.",
    gold: "checkable_factual",
    sourceUrl: "https://www.ellinikahoaxes.gr/2021/10/12/vaccines-cause-of-death-doctors-chios-island-misinformation/",
    sourceName: "Ellinika Hoaxes",
  },
  {
    id: "el-long-covid",
    lang: "el",
    origin: "fact-check",
    text: "Αυστραλιανή μελέτη απέδειξε ότι η long COVID δεν υπάρχει.",
    gold: "checkable_factual",
    sourceUrl: "https://www.ellinikahoaxes.gr/2024/04/19/paraplanitikoi-oi-ischyrismoi-oti-den-yparchei-long-covid-me-aformi-adimosiefti-afstraliani-meleti-tou-queensland-health/",
    sourceName: "Ellinika Hoaxes",
  },
  {
    id: "el-aircraft",
    lang: "el",
    origin: "fact-check",
    text: "Μόνο πέντε ελικόπτερα επιχειρούσαν στη φωτιά της Αττικής.",
    gold: "checkable_factual",
    sourceUrl: "https://factcheck.afp.com/doc.afp.com.36E33X2",
    sourceName: "AFP Fact Check",
  },
  {
    id: "el-ukraine",
    lang: "el",
    origin: "fact-check",
    text: "Η Ελλάδα δεσμεύτηκε να δώσει 260 εκατομμύρια ευρώ στην Ουκρανία.",
    gold: "checkable_factual",
    sourceUrl: "https://factcheck.afp.com/doc.afp.com.339Q27Y",
    sourceName: "AFP Fact Check",
  },
  {
    id: "el-opinion",
    lang: "el",
    origin: "constructed",
    text: "Νομίζω ότι η αύξηση των τελών είναι άδικη.",
    gold: "opinion",
  },
  {
    id: "el-personal",
    lang: "el",
    origin: "constructed",
    text: "Μια γυναίκα 33 ετών είπε ότι άρχισε να καπνίζει στο πανεπιστήμιο.",
    gold: "personal",
  },
];

export const GATE_CASES: GateCase[] = [
  {
    id: "en-margarine-false",
    lang: "en",
    origin: "fact-check",
    gold: "False",
    modelLabel: "False",
    claim: "Margarine is one molecule away from plastic.",
    evidenceUrl: "https://fullfact.org/health/margarine-plastic-paint-ingredients/",
    evidenceTitle: "Margarine and plastic",
    evidenceSnippet: "Plastics are polymers and completely unrelated to margarine.",
    quote: "Plastics are polymers and completely unrelated to margarine.",
    sourceUrl: "https://fullfact.org/health/margarine-plastic-paint-ingredients/",
    sourceName: "Full Fact",
  },
  {
    id: "en-welfare-false",
    lang: "en",
    origin: "fact-check",
    gold: "False",
    modelLabel: "False",
    claim: "Immigrant welfare costs £500 billion a year.",
    evidenceUrl: "https://fullfact.org/online/immigration-welfare-system-cost/",
    evidenceTitle: "Welfare spending",
    evidenceSnippet: "Immigrant welfare does not cost £500 billion; total spending is £276.8 billion.",
    quote: "Immigrant welfare does not cost £500 billion; total spending is £276.8 billion.",
    sourceUrl: "https://fullfact.org/online/immigration-welfare-system-cost/",
    sourceName: "Full Fact",
  },
  {
    id: "en-pension-false",
    lang: "en",
    origin: "fact-check",
    gold: "False",
    modelLabel: "False",
    claim: "Sir Keir Starmer is going to means test pensions.",
    evidenceUrl: "https://fullfact.org/economy/state-pension-means-testing/",
    evidenceTitle: "State pension",
    evidenceSnippet: "There are no plans for Sir Keir Starmer to means test pensions.",
    quote: "There are no plans for Sir Keir Starmer to means test pensions.",
    sourceUrl: "https://fullfact.org/economy/state-pension-means-testing/",
    sourceName: "Full Fact",
  },
  {
    id: "en-smokers-misleading",
    lang: "en",
    origin: "fact-check",
    gold: "Misleading",
    modelLabel: "Misleading",
    claim: "Smoking will kill two in three young smokers.",
    evidenceUrl: "https://fullfact.org/health/wes-streeting-smoking-quit-success/",
    evidenceTitle: "Smoking deaths",
    evidenceSnippet: "Up to two-thirds of deaths among current smokers can be attributed to smoking.",
    sourceUrl: "https://fullfact.org/health/wes-streeting-smoking-quit-success/",
    sourceName: "Full Fact",
  },
  {
    id: "en-former-smokers-true",
    lang: "en",
    origin: "fact-check",
    gold: "True",
    modelLabel: "True",
    claim: "In 2023, 71% of adults who had regularly smoked were not smoking.",
    evidenceUrl: "https://fullfact.org/health/wes-streeting-smoking-quit-success/",
    evidenceTitle: "ONS smoking",
    evidenceSnippet: "In 2023, 71% of over-16s who had regularly smoked were not smoking.",
    sourceUrl: "https://fullfact.org/health/wes-streeting-smoking-quit-success/",
    sourceName: "Full Fact",
  },
  {
    id: "en-immigrants-misleading",
    lang: "en",
    origin: "fact-check",
    gold: "Misleading",
    modelLabel: "Misleading",
    claim: "Since 1997 over 12 million immigrants have entered Britain.",
    evidenceUrl: "https://fullfact.org/online/immigration-welfare-system-cost/",
    evidenceTitle: "Immigration total",
    evidenceSnippet: "About 13.5 million immigrants entered Britain between 1997 and 2022, more than the claim of 12 million.",
    sourceUrl: "https://fullfact.org/online/immigration-welfare-system-cost/",
    sourceName: "Full Fact",
  },
  {
    id: "en-rate-without-denominator",
    lang: "en",
    origin: "constructed",
    gold: "Unverifiable",
    modelLabel: "True",
    claim: "490 million adults in Britain smoke.",
    evidenceUrl: "https://fullfact.org/health/wes-streeting-smoking-quit-success/",
    evidenceTitle: "Adult smoking",
    evidenceSnippet: "9.8% of adults in Britain smoke.",
    relevant: true,
    sourceUrl: "https://fullfact.org/health/wes-streeting-smoking-quit-success/",
    sourceName: "Full Fact",
  },
  {
    id: "en-different-predicate",
    lang: "en",
    origin: "constructed",
    gold: "Unverifiable",
    modelLabel: "False",
    claim: "The council voted 7 to 2.",
    evidenceUrl: "https://example.com/minutes",
    evidenceTitle: "Council minutes",
    evidenceSnippet: "The meeting lasted 90 minutes before the members left.",
    quote: "The meeting lasted 90 minutes before the members left",
    sourceUrl: "https://example.com/minutes",
    sourceName: "Constructed counterexample",
  },
  {
    id: "el-mosquitoes-false",
    lang: "el",
    origin: "fact-check",
    gold: "False",
    modelLabel: "False",
    claim: "Ελικόπτερο ψεκάζει κατοικημένες περιοχές με κουνούπια.",
    evidenceUrl: "https://www.ellinikahoaxes.gr/2023/09/15/psevdis-ischyrismos-gia-elikoptera-ta-opoia-psekazoun-katoikimenes-perioches-me-kounoupia/",
    evidenceTitle: "Ελικόπτερο",
    evidenceSnippet: "Το ελικόπτερο δεν ψεκάζει κουνούπια· αυτό που πέφτει είναι καπνός.",
    quote: "Το ελικόπτερο δεν ψεκάζει κουνούπια· αυτό που πέφτει είναι καπνός.",
    sourceUrl: "https://www.ellinikahoaxes.gr/2023/09/15/psevdis-ischyrismos-gia-elikoptera-ta-opoia-psekazoun-katoikimenes-perioches-me-kounoupia/",
    sourceName: "Ellinika Hoaxes",
  },
  {
    id: "el-doctor-false",
    lang: "el",
    origin: "fact-check",
    gold: "False",
    modelLabel: "False",
    claim: "Ο Γιώργος Καστής πέθανε στις 28 Αυγούστου 2021.",
    evidenceUrl: "https://www.ellinikahoaxes.gr/2021/10/12/vaccines-cause-of-death-doctors-chios-island-misinformation/",
    evidenceTitle: "Γιώργος Καστής",
    evidenceSnippet: "Ο Γιώργος Καστής πέθανε στις 28 Αυγούστου 2020.",
    quote: "Ο Γιώργος Καστής πέθανε στις 28 Αυγούστου 2020.",
    sourceUrl: "https://www.ellinikahoaxes.gr/2021/10/12/vaccines-cause-of-death-doctors-chios-island-misinformation/",
    sourceName: "Ellinika Hoaxes",
  },
  {
    id: "el-long-covid-misleading",
    lang: "el",
    origin: "fact-check",
    gold: "Misleading",
    modelLabel: "Misleading",
    claim: "Αυστραλιανή μελέτη απέδειξε ότι η long COVID δεν υπάρχει.",
    evidenceUrl: "https://www.ellinikahoaxes.gr/2024/04/19/paraplanitikoi-oi-ischyrismoi-oti-den-yparchei-long-covid-me-aformi-adimosiefti-afstraliani-meleti-tou-queensland-health/",
    evidenceTitle: "Long COVID",
    evidenceSnippet: "Η μελέτη για τη long COVID βρήκε ότι το 16% είχε συνεχιζόμενα συμπτώματα.",
    sourceUrl: "https://www.ellinikahoaxes.gr/2024/04/19/paraplanitikoi-oi-ischyrismoi-oti-den-yparchei-long-covid-me-aformi-adimosiefti-afstraliani-meleti-tou-queensland-health/",
    sourceName: "Ellinika Hoaxes",
  },
  {
    id: "el-symptoms-true",
    lang: "el",
    origin: "fact-check",
    gold: "True",
    modelLabel: "True",
    claim: "Το 16% του δείγματος ανέφερε συνεχιζόμενα συμπτώματα ένα χρόνο αργότερα.",
    evidenceUrl: "https://www.ellinikahoaxes.gr/2024/04/19/paraplanitikoi-oi-ischyrismoi-oti-den-yparchei-long-covid-me-aformi-adimosiefti-afstraliani-meleti-tou-queensland-health/",
    evidenceTitle: "Long COVID",
    evidenceSnippet: "Το 16% του δείγματος ανέφερε συνεχιζόμενα συμπτώματα ένα χρόνο αργότερα.",
    sourceUrl: "https://www.ellinikahoaxes.gr/2024/04/19/paraplanitikoi-oi-ischyrismoi-oti-den-yparchei-long-covid-me-aformi-adimosiefti-afstraliani-meleti-tou-queensland-health/",
    sourceName: "Ellinika Hoaxes",
  },
  {
    id: "el-aircraft-misleading",
    lang: "el",
    origin: "fact-check",
    gold: "Misleading",
    modelLabel: "Misleading",
    claim: "Μόνο πέντε ελικόπτερα επιχειρούσαν στη φωτιά της Αττικής.",
    evidenceUrl: "https://factcheck.afp.com/doc.afp.com.36E33X2",
    evidenceTitle: "Φωτιά στην Αττική",
    evidenceSnippet: "Η πυροσβεστική ανακοίνωσε ότι επιχειρούσαν 35 ελικόπτερα και αεροσκάφη.",
    sourceUrl: "https://factcheck.afp.com/doc.afp.com.36E33X2",
    sourceName: "AFP Fact Check",
  },
  {
    id: "el-aircraft-true",
    lang: "el",
    origin: "fact-check",
    gold: "True",
    modelLabel: "True",
    claim: "Η πυροσβεστική ανακοίνωσε ότι επιχειρούσαν 35 ελικόπτερα.",
    evidenceUrl: "https://factcheck.afp.com/doc.afp.com.36E33X2",
    evidenceTitle: "Φωτιά στην Αττική",
    evidenceSnippet: "Η πυροσβεστική ανακοίνωσε ότι επιχειρούσαν 35 ελικόπτερα.",
    sourceUrl: "https://factcheck.afp.com/doc.afp.com.36E33X2",
    sourceName: "AFP Fact Check",
  },
  {
    id: "el-ukraine-false",
    lang: "el",
    origin: "fact-check",
    gold: "False",
    modelLabel: "False",
    claim: "Η Ελλάδα δεσμεύτηκε για 260 εκατομμύρια ευρώ και η Γαλλία για 16 εκατομμύρια.",
    evidenceUrl: "https://factcheck.afp.com/doc.afp.com.339Q27Y",
    evidenceTitle: "Βοήθεια στην Ουκρανία",
    evidenceSnippet: "Η Ελλάδα δεσμεύτηκε για 680 εκατομμύρια ευρώ, όχι για 260, και η Γαλλία για πολύ περισσότερα.",
    quote: "Η Ελλάδα δεσμεύτηκε για 680 εκατομμύρια ευρώ, όχι για 260, και η Γαλλία για πολύ περισσότερα.",
    sourceUrl: "https://factcheck.afp.com/doc.afp.com.339Q27Y",
    sourceName: "AFP Fact Check",
  },
  {
    id: "el-gunfire-unverifiable",
    lang: "el",
    origin: "fact-check",
    gold: "Unverifiable",
    modelLabel: "Unverifiable",
    claim: "Είκοσι μετανάστες συνελήφθησαν έξω από την Αλεξανδρούπολη μετά από ανταλλαγή πυρών.",
    evidenceUrl: "https://factcheck.afp.com/doc.afp.com.33TW822",
    evidenceTitle: "Evros",
    evidenceSnippet: "Authorities denied the gunfire claim and it could not be confirmed.",
    sourceUrl: "https://factcheck.afp.com/doc.afp.com.33TW822",
    sourceName: "AFP Fact Check",
  },
];

export const PROVENANCE_CASES: ProvenanceCase[] = [
  {
    id: "en-same-headline",
    lang: "en",
    origin: "constructed",
    articleTitle: "Harbour board raises berth fees from 800 to 880 euros",
    articleText: "The harbour board voted on Monday to raise annual berth fees. The chair said the change takes effect in May after a separate consultation.",
    articleDomain: "apnews.com",
    url: "https://www.reuters.com/world/harbour-fees",
    title: "Harbour board raises berth fees from 800 to 880 euros",
    snippet: "Reuters reported that the board published the fee vote in its own minutes and gave boat owners until May.",
    independent: true,
    possibleDependence: true,
    sourceUrl: "https://www.reuters.com/world/harbour-fees",
    sourceName: "Constructed pair of newsrooms",
  },
  {
    id: "en-wire-credit",
    lang: "en",
    origin: "constructed",
    articleTitle: "Harbour board raises berth fees",
    articleText: "An original Associated Press story about the harbour board and the fee vote.",
    articleDomain: "apnews.com",
    url: "https://www.newsday.com/news/harbour",
    title: "Harbour fees",
    snippet: "Editors noted that the dispatch came via the Associated Press.",
    independent: false,
    possibleDependence: false,
    sourceUrl: "https://www.newsday.com/news/harbour",
    sourceName: "Constructed wire credit",
  },
  {
    id: "en-same-byline",
    lang: "en",
    origin: "constructed",
    articleTitle: "Harbour board raises berth fees",
    articleText: "By Elena Varga. The harbour board voted on Monday to raise annual berth fees after a long meeting.",
    articleDomain: "example.com",
    url: "https://notes.example.net/harbour",
    title: "Fees rise in May",
    snippet: "By Elena Varga. The board's decision was described again for a second site.",
    independent: false,
    possibleDependence: false,
    sourceUrl: "https://notes.example.net/harbour",
    sourceName: "Constructed second domain",
  },
];
