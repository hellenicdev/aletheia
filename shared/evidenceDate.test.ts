import { describe, expect, it } from "vitest";
import { isStaleEvidence, orderEvidence } from "./evidenceDate";

describe("evidence dates", () => {
  it("prefers evidence near or after the claim date and flags older pages", () => {
    const claim = "The council voted 7 to 2 on 3 March 2026.";
    const items = [
      { url: "https://example.com/old", publishedAt: "2019-01-01T00:00:00.000Z" },
      { url: "https://example.com/none" },
      { url: "https://example.com/new", publishedAt: "2026-03-04T00:00:00.000Z" },
    ];
    expect(orderEvidence(items, claim, null, () => 1).map((item) => item.url)).toEqual([
      "https://example.com/new",
      "https://example.com/none",
      "https://example.com/old",
    ]);
    expect(isStaleEvidence("2019-01-01T00:00:00.000Z", claim, null)).toBe(true);
    expect(isStaleEvidence("2026-03-04T00:00:00.000Z", claim, null)).toBe(false);
    expect(isStaleEvidence("2026-02-01T00:00:00.000Z", claim, null)).toBe(false);
  });

  it("uses the article date when the claim states none", () => {
    const claim = "The council voted 7 to 2 on Monday.";
    expect(isStaleEvidence("2019-01-01T00:00:00.000Z", claim, "2026-03-03T00:00:00.000Z")).toBe(true);
    expect(isStaleEvidence("2026-03-01T00:00:00.000Z", claim, "2026-03-03T00:00:00.000Z")).toBe(false);
    expect(isStaleEvidence(null, claim, "2026-03-03T00:00:00.000Z")).toBe(false);
  });
});
