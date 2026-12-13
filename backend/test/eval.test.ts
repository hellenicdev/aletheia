import { describe, expect, it } from "vitest";
import { evaluateAll, reviewScoreExamples } from "../../shared/eval/evaluate";

/**
 * Offline labelled evaluation. It does not call a model or a search provider.
 * To run the model against the same cases later, use the claim and evidence
 * fields in shared/eval/cases.ts with the verifier prompt. That step is manual
 * and is not part of CI.
 */
describe("labelled offline evaluation", () => {
  it("matches the recorded fact-check labels", () => {
    const report = evaluateAll();
    expect(report.classification.accuracy).toBe(1);
    expect(report.gate.accuracy).toBe(1);
    expect(report.provenance.accuracy).toBe(1);
    expect(report.agreement).toBe(1);
    expect(report.factCheckCounts.en.False).toBeGreaterThan(0);
    expect(report.factCheckCounts.el.False).toBeGreaterThan(0);
    const examples = reviewScoreExamples();
    expect(examples[0].assessment).toBe("cannot-assess");
    expect(examples[1].overall).toBeLessThanOrEqual(44);
    expect(examples[2].assessment).toBe("provisional");
  });
});
