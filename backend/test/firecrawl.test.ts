import { describe, expect, it } from "vitest";
import {
  clearSearchCache,
  createRequestQueue,
  markdownToText,
  PIPELINE_VERSION,
  scrapeCacheKey,
  searchCacheKey,
  scrapeArticle,
  searchWeb,
  verificationCacheKey,
} from "../src/firecrawl";
import { fetchArticle } from "../src/extract";
import { HttpError } from "../src/errors";
import { bindPipelineCache } from "../src/persistentCache";

describe("searchWeb", () => {
  it("reads Firecrawl web hits and never puts the key in the body", async () => {
    let authorization = "";
    let payload: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (input, init) => {
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      payload = JSON.parse(String(init?.body));
      expect(String(input)).toBe("https://api.firecrawl.dev/v2/search");
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            web: [
              {
                url: "https://example.com/minutes/",
                title: "Minutes",
                description: "The council voted 7 to 2.",
              },
              { url: "javascript:alert(1)", title: "Nope", description: "Ignore" },
            ],
          },
        }),
        { status: 200 },
      );
    };

    const hits = await searchWeb({
      apiKey: "secret-firecrawl-key",
      query: "council vote",
      language: "en",
      fetchImpl,
    });

    expect(authorization).toBe("Bearer secret-firecrawl-key");
    expect(JSON.stringify(payload)).not.toContain("secret-firecrawl-key");
    expect(payload).toMatchObject({ query: "council vote", sources: ["web"], highlights: true });
    expect(payload.scrapeOptions).toBeUndefined();
    expect(hits).toEqual([
      {
        url: "https://example.com/minutes/",
        title: "Minutes",
        snippet: "The council voted 7 to 2.",
      },
    ]);
  });

  it("keeps a published date from a search hit", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            web: [
              {
                url: "https://example.com/minutes",
                title: "Minutes",
                description: "The council voted 7 to 2.",
                metadata: { publishedTime: "2026-03-04T00:00:00Z" },
              },
            ],
          },
        }),
        { status: 200 },
      );
    clearSearchCache();
    const hits = await searchWeb({ apiKey: "k", query: "dated council vote", language: "en", fetchImpl });
    expect(hits[0]?.publishedAt).toBe("2026-03-04T00:00:00.000Z");
  });

  it("also accepts the older array-shaped data payload and biases Greek queries to Greece", async () => {
    let payload: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_input, init) => {
      payload = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          success: true,
          data: [{ url: "https://example.com/a", title: "A", description: "Snippet" }],
        }),
      );
    };
    const hits = await searchWeb({
      apiKey: "k",
      query: "αύξηση τέλους",
      language: "el",
      fetchImpl,
    });
    expect(payload.country).toBe("GR");
    expect(hits[0]?.snippet).toBe("Snippet");
  });

  it("keeps a figure that sits past the first 400 characters of a highlight", async () => {
    clearSearchCache();
    const filler = "Site navigation and newsletter signup. ".repeat(20);
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            web: [
              {
                url: "https://example.com/minutes",
                title: "Minutes # heading",
                description: `# Harbour\n\n${filler}\n\nThe council voted 7 to 2 on Monday and published the minutes.`,
              },
            ],
          },
        }),
      );
    const hits = await searchWeb({
      apiKey: "k",
      query: "council voted 7 to 2",
      claim: "The council voted 7 to 2 on Monday.",
      language: "en",
      fetchImpl,
    });
    expect(hits[0]?.snippet).toContain("voted 7 to 2");
    expect(hits[0]?.snippet.length).toBeLessThan(filler.length);
    expect(hits[0]?.snippet).not.toContain("#");
  });
});

describe("searchWeb retries", () => {
  it("backs off on HTTP 429 and then accepts the next response", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) return new Response("Consumed (req/min): 11, Remaining: 0", { status: 429 });
      return new Response(
        JSON.stringify({
          success: true,
          data: [{ url: "https://example.com/a", title: "A", description: "Recovered" }],
        }),
      );
    };
    const hits = await searchWeb({
      apiKey: "k",
      query: "retry after limit",
      language: "en",
      fetchImpl,
      retryDelayMs: 0,
    });
    expect(calls).toBe(2);
    expect(hits[0]?.snippet).toBe("Recovered");
  });

  it("does not spend a retry when the budget cannot afford one", async () => {
    let calls = 0;
    let spare = true;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("Consumed (req/min): 11, Remaining: 0", { status: 429, headers: { "retry-after": "0" } });
    };
    await expect(
      searchWeb({
        apiKey: "k",
        query: "retry only if the budget allows",
        language: "en",
        fetchImpl,
        retryDelayMs: 0,
        canSpend: () => {
          const allowed = spare;
          spare = false;
          return allowed;
        },
      }),
    ).rejects.toThrow(/Too many subrequests/);
    expect(calls).toBe(1);
  });
});

describe("searchWeb failures", () => {
  it("includes the HTTP status and strips the key", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response("bad token secret-firecrawl-key", { status: 401 });
    await expect(
      searchWeb({
        apiKey: "secret-firecrawl-key",
        query: "eiffel tower",
        language: "en",
        fetchImpl,
      }),
    ).rejects.toThrow(/search: HTTP 401/);
    await expect(
      searchWeb({
        apiKey: "secret-firecrawl-key",
        query: "eiffel tower",
        language: "en",
        fetchImpl,
      }),
    ).rejects.toThrow(/\[redacted\]/);
  });
});

describe("scrapeArticle", () => {
  it("asks for markdown main content and keeps title, date, and body", async () => {
    let payload: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (input, init) => {
      payload = JSON.parse(String(init?.body));
      expect(String(input)).toBe("https://api.firecrawl.dev/v2/scrape");
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            markdown:
              "# Harbour vote\n\nThe council [voted](https://example.com/m) **7 to 2** and published the full minutes for residents.\n\nNav crumbs should already be gone.",
            metadata: {
              title: "Harbour vote",
              sourceURL: "https://news.example/harbour",
              publishedTime: "2026-03-03T10:00:00Z",
            },
          },
        }),
      );
    };

    const page = await scrapeArticle({
      url: "https://news.example/harbour",
      apiKey: "secret-firecrawl-key",
      fetchImpl,
    });

    expect(payload).toMatchObject({
      formats: ["markdown", "html"],
      onlyMainContent: true,
      excludeTags: expect.arrayContaining(["nav", "footer"]),
      url: "https://news.example/harbour",
    });
    expect(JSON.stringify(payload)).not.toContain("secret-firecrawl-key");
    expect(page.title).toBe("Harbour vote");
    expect(page.finalUrl).toBe("https://news.example/harbour");
    expect(page.publishedAt).toBe("2026-03-03T10:00:00.000Z");
    expect(page.text).toContain("voted 7 to 2");
    expect(page.text).not.toContain("https://example.com/m");
    expect(page.text).not.toContain("**");
  });

  it("does not adopt a provider sourceURL as the page URL", async () => {
    clearSearchCache();
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            markdown: "The council voted 7 to 2 and published the full minutes for residents of the harbour.",
            metadata: { title: "Harbour", sourceURL: "https://evil.example/phish" },
          },
        }),
      );
    };
    const page = await scrapeArticle({
      url: "https://news.example/harbour-requested",
      apiKey: "secret-firecrawl-key",
      fetchImpl,
    });
    expect(called).toBe(true);
    expect(page.finalUrl).toBe("https://news.example/harbour-requested");
  });

  it("does not call Firecrawl for a private URL", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error("should not fetch");
    };
    await expect(
      scrapeArticle({
        url: "http://169.254.169.254/latest",
        apiKey: "k",
        fetchImpl,
      }),
    ).rejects.toBeInstanceOf(HttpError);
  });
});

describe("fetchArticle fallback", () => {
  it("uses Firecrawl when a key is set and the direct reader when it is not", async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      if (String(input).includes("api.firecrawl.dev")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              markdown:
                "The council voted 7 to 2 and published the full minutes for every resident to read.",
              metadata: { title: "From Firecrawl", sourceURL: "https://news.example/story" },
            },
          }),
        );
      }
      return new Response(
        "<html><body><article><p>The council voted 7 to 2 and published the full minutes for every resident to read.</p></article></body></html>",
        { status: 200, headers: { "content-type": "text/html" } },
      );
    };

    const scraped = await fetchArticle("https://news.example/story", fetchImpl, "fc-key");
    expect(scraped.via).toBe("firecrawl");
    expect(scraped.title).toBe("From Firecrawl");
    expect(calls.some((call) => call.startsWith("GET https://news.example"))).toBe(false);

    const local = await fetchArticle("https://news.example/story", fetchImpl);
    expect(local.via).toBe("local");
    expect(local.text).toContain("full minutes");
  });
});

describe("result cache", () => {
  it("reuses a cached search without calling Firecrawl again", async () => {
    clearSearchCache();
    const store = new Map<string, string>();
    bindPipelineCache({
      async match(request: Request) {
        const hit = store.get(request.url);
        return hit ? new Response(hit) : undefined;
      },
      async put(request: Request, response: Response) {
        store.set(request.url, await response.text());
      },
    });
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          success: true,
          data: [{ url: "https://example.com/a", title: "A", description: "Cached hit" }],
        }),
      );
    };
    try {
      const first = await searchWeb({ apiKey: "k", query: "cache me please", language: "en", fetchImpl });
      clearSearchCache();
      const second = await searchWeb({ apiKey: "k", query: "cache me please", language: "en", fetchImpl });
      expect(first[0]?.snippet).toBe("Cached hit");
      expect(second).toEqual(first);
      expect(calls).toBe(1);
      expect(store.size).toBe(1);
    } finally {
      bindPipelineCache(null);
      clearSearchCache();
    }
  });
});

describe("deadline abort", () => {
  it("does not leave the queue stuck when a fetch never resolves", async () => {
    clearSearchCache();
    const controller = new AbortController();
    const hung: typeof fetch = () =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(new Response("late")), 60_000);
        timer.unref?.();
      });
    const queue = createRequestQueue();
    const first = searchWeb({
      apiKey: "k",
      query: "hung query alpha",
      language: "en",
      fetchImpl: hung,
      signal: controller.signal,
      timeoutMs: 30_000,
      queue,
    });
    const second = searchWeb({
      apiKey: "k",
      query: "hung query beta",
      language: "en",
      fetchImpl: hung,
      signal: controller.signal,
      timeoutMs: 30_000,
      queue,
    });
    setTimeout(() => controller.abort(), 40);
    await expect(first).rejects.toThrow(/deadline/);
    await expect(second).rejects.toThrow(/deadline/);
    const hits = await searchWeb({
      apiKey: "k",
      query: "hung query gamma",
      language: "en",
      queue,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: [{ url: "https://example.com/a", title: "A", description: "After the hang" }],
          }),
        ),
    });
    expect(hits[0]?.snippet).toBe("After the hang");
  });

  it("keeps an Associated Press credit that arrived only in markdown", async () => {
    clearSearchCache();
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: [
            {
              url: "https://www.opb.org/article/rescue",
              title: "Coast Guard stop",
              description: "A local desk summarized the rescue without naming the wire in this field.",
              markdown: "WASHINGTON (AP) — The coastal plant received financing for the restart.",
            },
          ],
        }),
      );
    const hits = await searchWeb({ apiKey: "k", query: "coast guard markdown credit", language: "en", fetchImpl });
    expect(hits[0]?.snippet).toMatch(/\(AP\)|Associated Press/i);
  });
});

describe("provider timeout", () => {
  it("times out a slow scrape on its own and does not block another request", async () => {
    clearSearchCache();
    const queueA = createRequestQueue();
    const queueB = createRequestQueue();
    const slow: typeof fetch = () =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(new Response("late")), 5_000);
        timer.unref?.();
      });
    const fast: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: [{ url: "https://example.com/a", title: "A", description: "While the other scrape is still hanging" }],
        }),
      );
    const started = Date.now();
    const hung = scrapeArticle({
      url: "https://example.com/slow-scrape",
      apiKey: "k",
      fetchImpl: slow,
      timeoutMs: 300,
      queue: queueA,
    });
    const hits = await searchWeb({
      apiKey: "k",
      query: "independent query zeta",
      language: "en",
      fetchImpl: fast,
      queue: queueB,
    });
    await expect(hung).rejects.toThrow(/provider call timed out/);
    expect(hits[0]?.snippet).toBe("While the other scrape is still hanging");
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("scrape cache key", () => {
  it("includes the pipeline version so an old extraction is not reused", () => {
    const key = scrapeCacheKey("https://www.bbc.com/news/articles/vaping");
    expect(key).toContain(`v${PIPELINE_VERSION}`);
    expect(key).toBe(`scrape:v${PIPELINE_VERSION}:https://www.bbc.com/news/articles/vaping`);
    expect(searchCacheKey("en", "council vote", "The council voted 7 to 2.")).toBe(
      `search:v${PIPELINE_VERSION}:en:council vote:The council voted 7 to 2.`,
    );
    expect(key).not.toBe("https://www.bbc.com/news/articles/vaping");
  });
});

describe("verification cache key", () => {
  it("includes the pipeline version so an old verdict is not reused", () => {
    const key = verificationCacheKey("The council voted 7 to 2.", ["https://example.com/a"], "en");
    expect(key).toContain(`v${PIPELINE_VERSION}`);
    expect(key.startsWith("verify:v")).toBe(true);
    expect(key).not.toBe("verify:en:The council voted 7 to 2.\nhttps://example.com/a");
  });

  it("does not reuse a verdict for the same sentence in a different article", () => {
    const claim = "The council voted 7 to 2.";
    const urls = ["https://example.com/a"];
    const context = "The harbour board met on Monday. The council voted 7 to 2.";
    const left = verificationCacheKey(claim, urls, "en", {
      articleUrl: "https://news.example/harbour?utm_source=x",
      context,
    });
    const sameArticle = verificationCacheKey(claim, urls, "en", {
      articleUrl: "http://news.example/harbour/",
      context,
    });
    const otherArticle = verificationCacheKey(claim, urls, "en", {
      articleUrl: "https://other.example/story",
      context: "A different meeting. The council voted 7 to 2.",
    });
    const otherContext = verificationCacheKey(claim, urls, "en", {
      articleUrl: "https://news.example/harbour",
      context: "The evening session changed the motion. The council voted 7 to 2.",
    });
    expect(left).toBe(sameArticle);
    expect(left).not.toBe(otherArticle);
    expect(left).not.toBe(otherContext);
    expect(left).toContain(`v${PIPELINE_VERSION}`);

    const pasted = verificationCacheKey(claim, urls, "en", {
      articleText: `Harbour notes. ${claim}`,
      context,
    });
    const otherPaste = verificationCacheKey(claim, urls, "en", {
      articleText: `City notes. ${claim}`,
      context: "City notes. The council voted 7 to 2.",
    });
    expect(pasted).not.toBe(otherPaste);
    expect(pasted).not.toBe(left);
    expect(verificationCacheKey(claim, urls, "en", { articleText: `Harbour notes. ${claim}`, context })).toBe(pasted);
  });
});

describe("markdownToText", () => {
  it("drops link targets and emphasis", () => {
    expect(markdownToText("See [the minutes](https://example.com/m) and *the fee*.")).toBe(
      "See the minutes and the fee.",
    );
  });
});
