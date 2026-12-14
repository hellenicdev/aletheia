import { describe, expect, it } from "vitest";
import { analysisDateLine, formatAnalyzedAt } from "./analyzedAt";

describe("formatAnalyzedAt", () => {
  it("prints a UTC date for the report and the share line", () => {
    expect(formatAnalyzedAt("2026-03-12T09:30:00.000Z", "en")).toBe("12 Mar 2026, 09:30 UTC");
    expect(formatAnalyzedAt("2026-03-12T09:30:00.000Z", "el")).toBe("12 Μαρ 2026, 09:30 UTC");
  });

  it("ignores a missing or broken timestamp", () => {
    expect(formatAnalyzedAt("", "en")).toBeNull();
    expect(formatAnalyzedAt("yesterday", "el")).toBeNull();
  });

  it("marks a cache hit with its date and still shows a date on a fresh report", () => {
    const templates = {
      fresh: "Checked {when}",
      cached: "Cached result · checked {when}",
      cachedOnly: "Cached result",
    };
    expect(analysisDateLine("2026-03-12T09:30:00.000Z", false, "en", templates)).toBe(
      "Checked 12 Mar 2026, 09:30 UTC",
    );
    expect(analysisDateLine("2026-03-12T09:30:00.000Z", true, "el", templates)).toBe(
      "Cached result · checked 12 Μαρ 2026, 09:30 UTC",
    );
    expect(analysisDateLine(undefined, true, "en", templates)).toBe("Cached result");
    expect(analysisDateLine("not-a-date", false, "en", templates)).toBeNull();
  });
});
