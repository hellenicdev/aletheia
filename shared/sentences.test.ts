import { describe, expect, it } from "vitest";
import { alignSegments, splitPastedTitle, splitSentences, truncateAtBoundary } from "./sentences";

describe("splitSentences", () => {
  it("keeps abbreviations and decimals intact", () => {
    const text = "The U.S. economy grew by 2.5 percent. Later it slowed.";
    const parts = splitSentences(text).map((span) => span.text);
    expect(parts).toEqual(["The U.S. economy grew by 2.5 percent.", "Later it slowed."]);
  });

  it("splits Greek sentences including a Greek question mark", () => {
    const text = "Ο κ. Παπαδόπουλος μίλησε χθες. Είναι δίκαιη αυτή η αύξηση;";
    const parts = splitSentences(text).map((span) => span.text);
    expect(parts).toEqual([
      "Ο κ. Παπαδόπουλος μίλησε χθες.",
      "Είναι δίκαιη αυτή η αύξηση;",
    ]);
  });

  it("does not split domains, ranks, or abbreviations", () => {
    const text =
      "Read more at kathimerini.gr today. Coast Guard Lt. Santiago Tamburini led the rescue. See https://www.bbc.com/news later.";
    const parts = splitSentences(text).map((span) => span.text);
    expect(parts).toEqual([
      "Read more at kathimerini.gr today.",
      "Coast Guard Lt. Santiago Tamburini led the rescue.",
      "See https://www.bbc.com/news later.",
    ]);
  });

  it("splits a standfirst from the anecdote on the next line", () => {
    const text =
      "Now a million non-smokers are vaping\nWhen vaping first took off at Gracey Mungulu's school, the habit looked like a fad.";
    const parts = splitSentences(text);
    expect(parts.map((span) => span.text)).toEqual([
      "Now a million non-smokers are vaping",
      "When vaping first took off at Gracey Mungulu's school, the habit looked like a fad.",
    ]);
    for (const span of parts) expect(text.slice(span.start, span.end)).toBe(span.text);
  });

  it("keeps a lowercase wrap and a digit continuation in one sentence", () => {
    const wrapped = "The council voted\nseven to two on Monday and published the minutes.";
    expect(splitSentences(wrapped).map((span) => span.text)).toEqual([
      "The council voted\nseven to two on Monday and published the minutes.",
    ]);
    const digits = "The council voted\n7 to 2 on Monday and published the minutes.";
    expect(splitSentences(digits)).toHaveLength(1);
  });

  it("keeps month abbreviations, Greek units, and splits after US.", () => {
    const english = "The council met on Sept. 30 and published the minutes. Residents read them the next day.";
    expect(splitSentences(english).map((span) => span.text)).toEqual([
      "The council met on Sept. 30 and published the minutes.",
      "Residents read them the next day.",
    ]);

    const dotted = "The U.S. economy grew by 2.5 percent. Dr. Smith briefed Mr. Jones afterwards.";
    expect(splitSentences(dotted).map((span) => span.text)).toEqual([
      "The U.S. economy grew by 2.5 percent.",
      "Dr. Smith briefed Mr. Jones afterwards.",
    ]);

    const summit = "The summit was held in the US. Officials later confirmed the deal on Monday.";
    expect(splitSentences(summit).map((span) => span.text)).toEqual([
      "The summit was held in the US.",
      "Officials later confirmed the deal on Monday.",
    ]);

    const greek =
      "Το κόστος έφτασε τα 1,5 δισ. ευρώ πέρυσι. Η δαπάνη είναι 3 εκατ. ευρώ και 200 χιλ. τόνοι σήμερα.";
    expect(splitSentences(greek).map((span) => span.text)).toEqual([
      "Το κόστος έφτασε τα 1,5 δισ. ευρώ πέρυσι.",
      "Η δαπάνη είναι 3 εκατ. ευρώ και 200 χιλ. τόνοι σήμερα.",
    ]);

    const abbrev = "Ισχύει κ.λπ. και για τα υπόλοιπα σημεία. Δείτε π.χ. τον πίνακα που ακολουθεί σήμερα.";
    expect(splitSentences(abbrev).map((span) => span.text)).toEqual([
      "Ισχύει κ.λπ. και για τα υπόλοιπα σημεία.",
      "Δείτε π.χ. τον πίνακα που ακολουθεί σήμερα.",
    ]);
  });

  it("truncates at a sentence or word boundary and keeps the original length", () => {
    const text = "First sentence is long enough to stand on its own. Second sentence continues past the cut and should drop.";
    const cut = truncateAtBoundary(text, 70);
    expect(cut.truncated).toBe(true);
    expect(cut.originalLength).toBe(text.length);
    expect(cut.text).toBe("First sentence is long enough to stand on its own.");
    expect(text.startsWith(cut.text)).toBe(true);

    const words = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
    const wordCut = truncateAtBoundary(words, 24);
    expect(wordCut.truncated).toBe(true);
    expect(wordCut.originalLength).toBe(words.length);
    expect(wordCut.text).toBe("alpha beta gamma delta");
    expect(wordCut.text.endsWith("del")).toBe(false);
    expect(truncateAtBoundary(words, words.length)).toEqual({
      text: words,
      truncated: false,
      originalLength: words.length,
    });
  });

  it("returns offsets that match the source", () => {
    const text = "First claim here. Second claim here.";
    for (const span of splitSentences(text)) {
      expect(text.slice(span.start, span.end)).toBe(span.text);
    }
  });
});

describe("alignSegments", () => {
  it("places exact excerpts and ignores invented wording", () => {
    const article = "Alpha happened on Monday. Beta did not.";
    const aligned = alignSegments(article, [
      { text: "Alpha happened on Monday." },
      { text: "This sentence was rewritten." },
      { text: "Beta did not." },
    ]);
    expect(aligned.map((span) => span.text)).toEqual([
      "Alpha happened on Monday.",
      "Beta did not.",
    ]);
  });

  it("falls back to sentences when the model misses the article", () => {
    const article = "One real sentence stands alone. Another follows it closely.";
    const aligned = alignSegments(article, [{ text: "Completely different wording from a model." }]);
    expect(aligned.length).toBe(2);
  });
});

describe("splitPastedTitle", () => {
  it("lifts a short heading separated by a blank line", () => {
    const split = splitPastedTitle("Harbour lights\n\nThe council voted last night and published the minutes.");
    expect(split.title).toBe("Harbour lights");
    expect(split.body.startsWith("The council")).toBe(true);
  });

  it("leaves a normal paragraph alone", () => {
    const text = "The council voted last night. The minutes were published the next morning for residents.";
    expect(splitPastedTitle(text)).toEqual({ title: null, body: text });
  });
});
