import { describe, expect, it } from "vitest";
import { claimImportance, compareClaims, pinHeadlineFirst } from "./rank";

describe("compareClaims", () => {
  it("sorts by importance, then position, then text", () => {
    const claims = [
      { importance: 4, start: 20, text: "Zebra claim about the harbour fee tonight." },
      { importance: 4, start: 20, text: "Alpha claim about the harbour fee tonight." },
      { importance: 9, start: 80, text: "Later but more important claim about the vote." },
      { importance: 4, start: 5, text: "Earlier claim about the same harbour fee." },
    ];
    const sorted = [...claims].sort(compareClaims);
    expect(sorted.map((item) => item.text[0])).toEqual(["L", "E", "A", "Z"]);
  });

  it("keeps the headline in the search set when later claims score higher", () => {
    const headline = {
      text: "Ίσως το αρχαιότερο ναυάγιο βρέθηκε στα ανοιχτά της Αττάλειας.",
      start: 0,
      importance: 1,
    };
    const later = Array.from({ length: 12 }, (_, index) => ({
      text: `Claim ${index} cites 1${index} million drachmas in a later paragraph of the dispatch.`,
      start: 200 + index,
      importance: 12,
    }));
    const pinned = pinHeadlineFirst([headline, ...later], headline.text, 12);
    expect(pinned).toHaveLength(12);
    expect(pinned[0]?.text).toBe(headline.text);
  });
});

describe("claimImportance", () => {
  it("scores Greek names and amounts, and does not treat The as a name", () => {
    const englishName = claimImportance("Mitsotakis met Erdogan in Ankara.", null, 5);
    const greekName = claimImportance("Ο Μητσοτάκης συναντήθηκε με τον Ερντογάν στην Άγκυρα.", null, 5);
    const theOnly = claimImportance("The council met on Monday in the capital.", null, 5);
    const plain = claimImportance("A council met on Monday in the capital.", null, 5);
    expect(greekName).toBeGreaterThanOrEqual(englishName - 2);
    expect(greekName).toBeGreaterThan(theOnly);
    expect(theOnly).toBe(plain);
    const englishAmount = claimImportance("The fine was 12 million euros.", null, 5);
    const greekAmount = claimImportance("Το πρόστιμο ήταν 12 εκατομμύρια ευρώ.", null, 5);
    expect(greekAmount).toBeGreaterThanOrEqual(englishAmount);
  });
});
