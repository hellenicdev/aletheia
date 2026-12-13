import { describe, expect, it } from "vitest";
import type { AnalysisResult } from "../../shared/types";
import { handleRequest } from "../src/index";
import { parseSseBlock } from "../../shared/sse";

describe("analysis stream encoding", () => {
  it("does not leave U+2028 or U+2029 raw in a cached report", async () => {
    const title = "A\u2028B\u2029C";
    const cached = { article: { title, text: "The council voted." } } as AnalysisResult;
    const response = await handleRequest(
      new Request("https://worker.test/api/analyze", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://hellenicdev.github.io",
          "CF-Connecting-IP": "203.0.113.8",
        },
        body: JSON.stringify({ url: "https://example.com/story", uiLanguage: "en" }),
      }),
      { OPENAI_API_KEY: "test-key" },
      {
        analysisCache: {
          async get() {
            return cached;
          },
          async put() {
            throw new Error("put");
          },
        },
      },
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toContain("\u2028");
    expect(body).not.toContain("\u2029");
    expect(body).toContain("\\u2028");
    expect(body).toContain("\\u2029");
    const parsed = parseSseBlock(body.trimEnd());
    expect(parsed?.event).toBe("result");
    expect((parsed?.data as { article: { title: string } }).article.title).toBe(title);
  });
});
