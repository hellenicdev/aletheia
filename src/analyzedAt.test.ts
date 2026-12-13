import { describe, expect, it } from "vitest";
import { formatAnalyzedAt } from "./analyzedAt";

describe("formatAnalyzedAt", () => {
  it("prints a UTC date for the report and the share line", () => {
    expect(formatAnalyzedAt("2026-03-12T09:30:00.000Z", "en")).toBe("12 Mar 2026, 09:30 UTC");
    expect(formatAnalyzedAt("2026-03-12T09:30:00.000Z", "el")).toBe("12 Μαρ 2026, 09:30 UTC");
  });

  it("ignores a missing or broken timestamp", () => {
    expect(formatAnalyzedAt("", "en")).toBeNull();
    expect(formatAnalyzedAt("yesterday", "el")).toBeNull();
  });
});
