import { describe, expect, it } from "vitest";
import { evaluateAll, reviewScoreExamples } from "./evaluate";

describe("labelled offline evaluation", () => {
  const report = evaluateAll();

  it("classifies the labelled sentences", () => {
    expect(report.classification.accuracy).toBe(1);
  });

  it("keeps the citation gate on the recorded fact-check labels", () => {
    expect(report.gate.accuracy).toBe(1);
    for (const label of report.gate.labels) {
      expect(label.precision).toBe(1);
      expect(label.recall).toBe(1);
    }
  });

  it("separates provenance from headline similarity", () => {
    expect(report.provenance.accuracy).toBe(1);
  });

  it("agrees with itself, because these checks are deterministic", () => {
    expect(report.agreement).toBe(1);
  });

  it("recomputes the review's score examples", () => {
    const examples = reviewScoreExamples();
    expect(examples.map((row) => row.assessment)).toEqual([
      "cannot-assess",
      "final",
      "provisional",
      "cannot-assess",
      "cannot-assess",
    ]);
    expect(examples[1].overall).toBeLessThanOrEqual(44);
    expect(examples[2].overall).toBeLessThanOrEqual(70);
    expect(examples[0].overall).toBeNull();
    expect(examples[3].overall).toBeNull();
    expect(examples[4].overall).toBeNull();
  });
});
