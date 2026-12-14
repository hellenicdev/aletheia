import { describe, expect, it, vi, afterEach } from "vitest";
import { ANALYSIS_STALL_MS, AnalysisError, analyzeArticle, checkRemainingClaims, fetchCachedAnalysis, STALL_MESSAGE } from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("analyzeArticle stall watchdog", () => {
  it("keeps the retry wait from a 429", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "limited", code: "ip_burst", retryAfter: 125 }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "125" },
        }),
      ),
    );
    const error = await analyzeArticle({ text: "x".repeat(80), uiLanguage: "en" }, () => {}).catch((caught) => caught);
    expect(error).toBeInstanceOf(AnalysisError);
    expect(error.code).toBe("ip_burst");
    expect(error.status).toBe(429);
    expect(error.retryAfterSeconds).toBe(125);
  });

  it("rejects when the stream sends nothing for 45 seconds", async () => {
    vi.useFakeTimers();
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('event: stage\ndata: {"stage":"evidence","status":"progress","done":6,"total":12}\n\n'),
        );
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })),
    );
    const pending = analyzeArticle({ text: "x".repeat(80), uiLanguage: "en" }, () => {});
    const assertion = expect(pending).rejects.toThrow(STALL_MESSAGE);
    await vi.advanceTimersByTimeAsync(ANALYSIS_STALL_MS);
    await assertion;
  });

  it("returns a result when events keep arriving", async () => {
    const encoder = new TextEncoder();
    const payload = {
      article: { title: "Harbour", text: "The council voted.", sourceDomain: null, sourceUrl: null, publishedAt: null, detectedLanguage: "en" },
      segments: [],
      score: {
        factualAccuracy: 100,
        factualBasis: "measured",
        sourcing: 100,
        toneNeutrality: 100,
        logicalConsistency: 100,
        overall: 100,
        assessment: "final",
        verdict: "1 of 1",
        counts: { True: 1, False: 0, Misleading: 0, Unverifiable: 0, "Not checked": 0, Opinion: 0, Personal: 0, Rhetorical: 0 },
      },
      contradictions: [],
      truncated: false,
      degraded: false,
      claimsVerified: 1,
      claimsCovered: 1,
      claimsTotal: 1,
      provisional: false,
      meta: {
        searchEnabled: true,
        searchDegraded: false,
        searchStatus: { state: "ok", reason: null, provider: "tavily" },
        model: "test",
        uiLanguage: "en",
        requestId: "r",
        extraction: "pasted",
        warnings: [],
        outlet: "news",
        subrequests: { ingest: 0, segment: 0, evidence: 0, verify: 0, score: 0, total: 0 },
      },
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`: ping\n\n`));
        controller.enqueue(encoder.encode(`event: result\ndata: ${JSON.stringify(payload)}\n\n`));
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })),
    );
    const result = await analyzeArticle({ text: "x".repeat(80), uiLanguage: "en" }, () => {});
    expect(result.claimsVerified).toBe(1);
    expect(result.score.verdict).toBe("1 of 1");
  });

  it("keeps a Word line separator inside the report", async () => {
    const encoder = new TextEncoder();
    const title = "Pasted\u2028from\u2029Word";
    const payload = {
      article: { title, text: title, sourceDomain: null, sourceUrl: null, publishedAt: null, detectedLanguage: "en" },
      segments: [],
      score: { overall: 10, verdict: "shown", counts: {} },
    };
    const raw = `event: result\ndata: ${JSON.stringify(payload)}\n\n`;
    expect(raw).toContain("\u2028");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(raw));
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })),
    );
    const result = await analyzeArticle({ text: "x".repeat(80), uiLanguage: "en" }, () => {});
    expect(result.article.title).toBe(title);
  });

  it("surfaces a data field that is not JSON", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("event: result\ndata: {not json\n\n"));
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })),
    );
    await expect(analyzeArticle({ text: "x".repeat(80), uiLanguage: "en" }, () => {})).rejects.toThrow(
      /could not be read/,
    );
  });
});

describe("check remaining claims", () => {
  it("keeps the retry wait from a stream error", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('event: error\ndata: {"message":"later","code":"tavily_daily","retryAfter":4000}\n\n'),
        );
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })),
    );
    const error = await checkRemainingClaims({ segments: [] } as never, "en").catch((caught) => caught);
    expect(error).toBeInstanceOf(AnalysisError);
    expect(error.code).toBe("tavily_daily");
    expect(error.retryAfterSeconds).toBe(4000);
  });

  it("posts the saved report and keeps a 429 code", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const href = String(input);
      expect(href).toContain("/api/analyze/remaining");
      const body = JSON.parse(String(init?.body)) as { uiLanguage: string; result: { segments: { label: string }[] } };
      expect(body.uiLanguage).toBe("el");
      expect(body.result.segments[0]?.label).toBe("Not checked");
      return new Response(JSON.stringify({ error: "later", code: "tavily_daily", retryAfter: 3600 }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "3600" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const error = await checkRemainingClaims(
      { segments: [{ label: "Not checked" }] } as never,
      "el",
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(AnalysisError);
    expect(error.code).toBe("tavily_daily");
    expect(error.retryAfterSeconds).toBe(3600);
  });
});

describe("refresh", () => {
  it("asks the worker to skip the cache", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { refresh?: boolean; url?: string };
      expect(body.refresh).toBe(true);
      expect(body.url).toBe("https://example.com/story");
      return new Response(JSON.stringify({ error: "later", code: "refresh_cooldown", retryAfter: 600 }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "600" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const error = await analyzeArticle(
      { url: "https://example.com/story", uiLanguage: "en", refresh: true },
      () => {},
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(AnalysisError);
    expect(error.code).toBe("refresh_cooldown");
    expect(error.retryAfterSeconds).toBe(600);
  });
});

describe("cached report lookup", () => {
  it("reads a shared report from the cache and does not start an analysis", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      expect(href).toContain("/api/cached?");
      expect(href).not.toContain("/api/analyze");
      expect(href).not.toContain("probe=1");
      const url = new URL(href);
      expect(url.searchParams.get("url")).toBe("https://www.reuters.com/world/story");
      expect(url.searchParams.get("lang")).toBe("el");
      return new Response(JSON.stringify({ cached: true, result: { score: { overall: 70 } } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await fetchCachedAnalysis("https://www.reuters.com/world/story", "el");
    expect(result).toMatchObject({ score: { overall: 70 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("tells the caller when the analysis stream was a cache hit", async () => {
    const encoder = new TextEncoder();
    const payload = { article: { title: "Cached", text: "x".repeat(80) }, segments: [], score: { overall: 70, verdict: "cached" } };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`event: result\ndata: ${JSON.stringify(payload)}\n\n`));
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200, headers: { "x-aletheia-cache": "hit" } })),
    );
    let hit = false;
    const result = await analyzeArticle({ text: "x".repeat(80), uiLanguage: "en" }, () => {}, undefined, undefined, (value) => {
      hit = value;
    });
    expect(hit).toBe(true);
    expect(result.score.verdict).toBe("cached");
  });

  it("returns null on a cache miss", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ cached: false }), { status: 200 })));
    expect(await fetchCachedAnalysis("https://example.com/missing", "en")).toBeNull();
  });
});
