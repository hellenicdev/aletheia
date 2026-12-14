import { describe, expect, it } from "vitest";
import type { AnalysisResult } from "../../shared/types";
import { analysisCacheUrl, normaliseCachedText, textAnalysisCacheUrl } from "../src/analysisCache";
import { handleRequest } from "../src/index";
import { LIMITS } from "../src/limits";
import { bindPipelineCache, cacheStorageKey } from "../src/persistentCache";
import { clearProbeCache } from "../src/probe";
import { clearTavilyCache } from "../src/tavily";
import {
  CACHE_SWEEP_INTERVAL_MS,
  DurableRateGate,
  IpRateLimiter,
  PipelineCache,
  TavilyCredits,
  isExpiredCacheRow,
} from "../src/rateLimiter";
import { PIPELINE_VERSION } from "../src/version";
import {
  GLOBAL_IN_FLIGHT,
  GLOBAL_PER_MINUTE,
  IN_FLIGHT_MS,
  IP_BURST_LIMIT,
  IP_DAILY_LIMIT,
  MemoryRateGate,
  TAVILY_CREDITS_PER_ANALYSIS,
  TAVILY_CREDITS_PER_CALL,
  TAVILY_DAILY_CREDITS,
  TAVILY_MONTHLY_CREDITS,
  clientLimitKey,
  utcDate,
  utcMonth,
} from "../src/rateLimit";

const env = { OPENAI_API_KEY: "test-key", TAVILY_API_KEY: "tavily-test-key" };

function post(body: unknown, origin = "http://127.0.0.1:5173", ip = "203.0.113.8"): Request {
  return new Request("https://worker.test/api/analyze", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      "CF-Connecting-IP": ip,
    },
    body: JSON.stringify(body),
  });
}

describe("analysis rate gate", () => {
  it("allows 3 analyses in 10 minutes and then names the wait", () => {
    const gate = new MemoryRateGate();
    const now = 1_700_000_000_000;
    for (let i = 0; i < IP_BURST_LIMIT; i += 1) {
      expect(gate.reserve({ ip: "203.0.113.8", now, credits: 0, dailyCreditCap: 30 }).ok).toBe(true);
      gate.release("203.0.113.8", now);
    }
    const blocked = gate.reserve({ ip: "203.0.113.8", now: now + 1_000, credits: 0, dailyCreditCap: 30 });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("ip_burst");
    expect(blocked.retryAfter).toBeGreaterThan(500);
    expect(gate.reserve({ ip: "203.0.113.9", now: now + 1_000, credits: 0, dailyCreditCap: 30 }).ok).toBe(true);
  });

  it("stops a 16th analysis inside a day and a second concurrent one", () => {
    const gate = new MemoryRateGate();
    let now = 1_700_000_000_000;
    for (let i = 0; i < IP_DAILY_LIMIT; i += 1) {
      now += 11 * 60 * 1000;
      const decision = gate.reserve({ ip: "203.0.113.8", now, credits: 0, dailyCreditCap: 30 });
      expect(decision.ok, String(i)).toBe(true);
      gate.release("203.0.113.8", now);
    }
    const daily = gate.reserve({ ip: "203.0.113.8", now: now + 11 * 60 * 1000, credits: 0, dailyCreditCap: 30 });
    expect(daily.code).toBe("ip_daily");

    const fresh = new MemoryRateGate();
    const held = fresh.reserve({ ip: "203.0.113.8", now, credits: 0, dailyCreditCap: 30 });
    expect(held.ok).toBe(true);
    const concurrent = fresh.reserve({ ip: "203.0.113.8", now: now + 1_000, credits: 0, dailyCreditCap: 30 });
    expect(concurrent.code).toBe("ip_concurrent");
    fresh.release("203.0.113.8", now + 1_000);
    expect(fresh.reserve({ ip: "203.0.113.8", now: now + 2_000, credits: 0, dailyCreditCap: 30 }).ok).toBe(true);
  });

  it("counts about 12 Tavily credits per analysis and resets the next UTC day", () => {
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 18, 12, 0, 0);
    let used = 0;
    while (used < TAVILY_DAILY_CREDITS) {
      const decision = gate.reserve({
        ip: `203.0.113.${used}`,
        now,
        credits: TAVILY_CREDITS_PER_ANALYSIS,
        dailyCreditCap: TAVILY_DAILY_CREDITS,
      });
      expect(decision.ok).toBe(true);
      gate.release(`203.0.113.${used}`, now);
      used += TAVILY_CREDITS_PER_ANALYSIS;
    }
    expect(gate.book.creditsUsed).toBe(TAVILY_DAILY_CREDITS);
    const blocked = gate.reserve({
      ip: "203.0.113.50",
      now: now + 1_000,
      credits: TAVILY_CREDITS_PER_ANALYSIS,
      dailyCreditCap: TAVILY_DAILY_CREDITS,
    });
    expect(blocked.code).toBe("tavily_daily");
    const tomorrow = Date.UTC(2026, 9, 19, 0, 5, 0);
    expect(utcDate(tomorrow)).not.toBe(utcDate(now));
    expect(
      gate.reserve({
        ip: "203.0.113.50",
        now: tomorrow,
        credits: TAVILY_CREDITS_PER_ANALYSIS,
        dailyCreditCap: TAVILY_DAILY_CREDITS,
      }).ok,
    ).toBe(true);
  });

  it("stops before a calendar month passes 950 Tavily credits", () => {
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 1, 0, 0, 0);
    let used = 0;
    let i = 0;
    while (used + TAVILY_CREDITS_PER_ANALYSIS <= TAVILY_MONTHLY_CREDITS) {
      const decision = gate.reserve({
        ip: `month-${i}`,
        now,
        credits: TAVILY_CREDITS_PER_ANALYSIS,
        dailyCreditCap: 10_000,
        monthlyCreditCap: TAVILY_MONTHLY_CREDITS,
      });
      expect(decision.ok, String(used)).toBe(true);
      gate.release(`month-${i}`, now);
      used += TAVILY_CREDITS_PER_ANALYSIS;
      i += 1;
    }
    expect(gate.book.creditsMonthUsed).toBe(948);
    const blocked = gate.reserve({
      ip: "month-blocked",
      now,
      credits: TAVILY_CREDITS_PER_ANALYSIS,
      dailyCreditCap: 10_000,
      monthlyCreditCap: TAVILY_MONTHLY_CREDITS,
    });
    expect(blocked.code).toBe("tavily_monthly");
    const nextMonth = Date.UTC(2026, 10, 1, 0, 5, 0);
    expect(
      gate.reserve({
        ip: "month-next",
        now: nextMonth,
        credits: TAVILY_CREDITS_PER_ANALYSIS,
        dailyCreditCap: 10_000,
        monthlyCreditCap: TAVILY_MONTHLY_CREDITS,
      }).ok,
    ).toBe(true);
    expect(gate.book.creditsMonthUsed).toBe(TAVILY_CREDITS_PER_ANALYSIS);
  });

  it("shares one credit ledger and stops at the daily and monthly caps", async () => {
    const credits = new TavilyCredits({ storage: sqliteStore() });
    const now = Date.UTC(2026, 9, 18, 12, 0, 0);
    let used = 0;
    while (used < TAVILY_DAILY_CREDITS) {
      const response = await credits.fetch(creditRequest({ now, credits: TAVILY_CREDITS_PER_ANALYSIS }));
      expect((await response.json()).ok).toBe(true);
      used += TAVILY_CREDITS_PER_ANALYSIS;
    }
    const blocked = await credits.fetch(creditRequest({ now: now + 1_000, credits: TAVILY_CREDITS_PER_ANALYSIS }));
    expect((await blocked.json()).code).toBe("tavily_daily");

    const month = new TavilyCredits({ storage: sqliteStore() });
    const start = Date.UTC(2026, 9, 1, 0, 0, 0);
    let monthUsed = 0;
    while (monthUsed + TAVILY_CREDITS_PER_ANALYSIS <= TAVILY_MONTHLY_CREDITS) {
      const response = await month.fetch(
        creditRequest({ now: start, credits: TAVILY_CREDITS_PER_ANALYSIS, dailyCreditCap: 10_000 }),
      );
      expect((await response.json()).ok).toBe(true);
      monthUsed += TAVILY_CREDITS_PER_ANALYSIS;
    }
    expect(monthUsed).toBe(948);
    const monthBlocked = await month.fetch(
      creditRequest({ now: start, credits: TAVILY_CREDITS_PER_ANALYSIS, dailyCreditCap: 10_000 }),
    );
    expect((await monthBlocked.json()).code).toBe("tavily_monthly");
  });

  it("charges one credit at a time and refunds a call that never reached Tavily", async () => {
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 18, 12, 0, 0);
    expect(gate.reserve({ ip: "203.0.113.8", now, credits: 0, dailyCreditCap: TAVILY_DAILY_CREDITS }).ok).toBe(true);
    expect(gate.book.creditsUsed).toBe(0);
    expect(gate.charge({ now, credits: TAVILY_CREDITS_PER_CALL, dailyCreditCap: TAVILY_DAILY_CREDITS }).ok).toBe(true);
    expect(gate.book.creditsUsed).toBe(1);
    expect(gate.balance({ now, credits: 0, dailyCreditCap: TAVILY_DAILY_CREDITS }).remaining).toBe(TAVILY_DAILY_CREDITS - 1);
    gate.refund({ now, credits: TAVILY_CREDITS_PER_CALL });
    expect(gate.book.creditsUsed).toBe(0);
    expect(gate.book.ips["203.0.113.8"]?.recent).toHaveLength(1);
    gate.book.creditsUsed = 5;
    gate.book.creditsMonthUsed = 5;
    gate.book.creditsDate = "2026-10-17";
    const nextDay = Date.UTC(2026, 9, 18, 1, 0, 0);
    expect(gate.balance({ now: nextDay, credits: 0, dailyCreditCap: TAVILY_DAILY_CREDITS }).remaining).toBe(
      TAVILY_DAILY_CREDITS,
    );
    gate.book.creditsDate = utcDate(now);
    gate.book.creditsMonth = utcMonth(now);
    gate.book.creditsUsed = TAVILY_DAILY_CREDITS;
    gate.book.creditsMonthUsed = TAVILY_DAILY_CREDITS;
    expect(gate.charge({ now, credits: TAVILY_CREDITS_PER_CALL, dailyCreditCap: TAVILY_DAILY_CREDITS }).code).toBe(
      "tavily_daily",
    );
    expect(gate.book.creditsUsed).toBe(TAVILY_DAILY_CREDITS);
  });

  it("refunds through the durable credit ledger and reads the balance", async () => {
    const credits = new TavilyCredits({ storage: sqliteStore() });
    const now = Date.UTC(2026, 9, 18, 12, 0, 0);
    const charged = await credits.fetch(creditRequest({ now, credits: TAVILY_CREDITS_PER_CALL }));
    expect((await charged.json()).ok).toBe(true);
    const balance = await credits.fetch(balanceRequest(now));
    expect((await balance.json()).remaining).toBe(TAVILY_DAILY_CREDITS - 1);
    const refunded = await credits.fetch(
      new Request("https://credits.internal/refund", {
        method: "POST",
        body: JSON.stringify({ now, credits: TAVILY_CREDITS_PER_CALL }),
      }),
    );
    expect(refunded.ok).toBe(true);
    const restored = await credits.fetch(balanceRequest(now));
    expect((await restored.json()).remaining).toBe(TAVILY_DAILY_CREDITS);
  });

  it("returns the IP slot when the credit cap refuses the analysis", async () => {
    const namespaces = durableNamespaces();
    const gate = new DurableRateGate(namespaces.IP_LIMITER, namespaces.TAVILY_CREDITS);
    const start = Date.UTC(2026, 9, 18, 12, 0, 0);
    for (let i = 0; i < 10; i += 1) {
      const now = start + i * 61_000;
      const decision = await gate.reserve({
        ip: `credit-${i}`,
        now,
        credits: TAVILY_CREDITS_PER_ANALYSIS,
        dailyCreditCap: TAVILY_DAILY_CREDITS,
        monthlyCreditCap: TAVILY_MONTHLY_CREDITS,
      });
      expect(decision.ok).toBe(true);
      await gate.release(`credit-${i}`, now);
    }
    const blockedAt = start + 10 * 61_000;
    const blocked = await gate.reserve({
      ip: "203.0.113.8",
      now: blockedAt,
      credits: TAVILY_CREDITS_PER_ANALYSIS,
      dailyCreditCap: TAVILY_DAILY_CREDITS,
      monthlyCreditCap: TAVILY_MONTHLY_CREDITS,
    });
    expect(blocked.code).toBe("tavily_daily");
    for (let i = 0; i < IP_BURST_LIMIT; i += 1) {
      const decision = await gate.reserve({
        ip: "203.0.113.8",
        now: blockedAt + 61_000 + i,
        credits: 0,
        dailyCreditCap: TAVILY_DAILY_CREDITS,
      });
      expect(decision.ok).toBe(true);
      await gate.release("203.0.113.8", blockedAt + 61_000 + i);
    }
  });

  it("expires an in-flight lock and stores a pipeline cache row", async () => {
    const limiter = new IpRateLimiter({ storage: sqliteStore() });
    const now = 1_700_000_000_000;
    expect((await (await limiter.fetch(ipRequest("/reserve", now))).json()).ok).toBe(true);
    expect((await (await limiter.fetch(ipRequest("/reserve", now + 1_000))).json()).code).toBe("ip_concurrent");
    const later = await limiter.fetch(ipRequest("/reserve", now + IN_FLIGHT_MS));
    expect((await later.json()).ok).toBe(true);

    const cache = new PipelineCache({ storage: sqliteStore() });
    const saved = await cache.fetch(
      new Request("https://pipeline-cache.internal/put", {
        method: "POST",
        body: JSON.stringify({ key: "abc", body: "{\"title\":\"Cached\"}", ttl: 60 }),
      }),
    );
    expect(saved.ok).toBe(true);
    const hit = await cache.fetch(new Request("https://pipeline-cache.internal/get?key=abc"));
    expect(await hit.text()).toContain("Cached");
    const expired = new PipelineCache({
      storage: sqliteStore(new Map([["old", { body: "{}", exp: Date.now() - 1_000 }]])),
    });
    const miss = await expired.fetch(new Request("https://pipeline-cache.internal/get?key=old"));
    expect(miss.status).toBe(404);
  });

  it("deletes expired pasted-article rows during a request and serves them as misses", async () => {
    const now = 1_700_000_000_000;
    const pasted = JSON.stringify({ article: { text: "PASTED-SECRET-ARTICLE about the harbour fee" } });
    const fresh = JSON.stringify({ article: { text: "still current" } });
    const map = new Map<string, unknown>([
      ["old-a", { body: pasted, exp: now - 5_000 }],
      ["old-b", { body: pasted, exp: now - 1 }],
      ["keep", { body: fresh, exp: now + 86_400_000 }],
      ["note", { body: "leave rows that are not cache entries" }],
    ]);
    let lists = 0;
    const storage = listingCache(map, () => {
      lists += 1;
    });
    let clock = now;
    const cache = new PipelineCache({ storage, now: () => clock });
    const miss = await cache.fetch(new Request("https://pipeline-cache.internal/get?key=old-a"));
    expect(miss.status).toBe(404);
    expect(await miss.text()).toBe("");
    expect(map.has("old-a")).toBe(false);
    expect(map.has("old-b")).toBe(false);
    expect(map.has("keep")).toBe(true);
    expect(map.has("note")).toBe(true);
    expect(JSON.stringify([...map.values()])).not.toContain("PASTED-SECRET-ARTICLE");
    expect(lists).toBe(1);
    expect(isExpiredCacheRow({ exp: now - 1 }, now)).toBe(true);
    expect(isExpiredCacheRow({ body: "x" }, now)).toBe(false);

    map.set("old-c", { body: pasted, exp: now - 10 });
    clock = now + 1_000;
    const held = await cache.fetch(new Request("https://pipeline-cache.internal/get?key=keep"));
    expect(held.status).toBe(200);
    expect(await held.text()).toContain("still current");
    expect(lists).toBe(1);
    expect(JSON.stringify([...map.values()])).toContain("PASTED-SECRET-ARTICLE");

    clock = now + CACHE_SWEEP_INTERVAL_MS;
    await cache.fetch(new Request("https://pipeline-cache.internal/get?key=keep"));
    expect(lists).toBe(2);
    expect(map.has("old-c")).toBe(false);
    expect(map.has("keep")).toBe(true);
    expect(JSON.stringify([...map.values()])).not.toContain("PASTED-SECRET-ARTICLE");
  });

  it("defers the expired-row sweep with waitUntil", async () => {
    const now = 1_700_000_000_000;
    const pasted = JSON.stringify({ article: { text: "PASTED-SECRET-ARTICLE waiting" } });
    const map = new Map<string, unknown>([
      ["old-a", { body: pasted, exp: now - 1 }],
      ["keep", { body: "{\"ok\":true}", exp: now + 60_000 }],
    ]);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const storage = listingCache(map, async () => {
      await gate;
    });
    const jobs: Promise<unknown>[] = [];
    const cache = new PipelineCache({
      storage,
      now: () => now,
      waitUntil: (job) => {
        jobs.push(job);
      },
    });
    const hit = await cache.fetch(new Request("https://pipeline-cache.internal/get?key=keep"));
    try {
      expect(hit.status).toBe(200);
      expect(map.has("old-a")).toBe(true);
    } finally {
      release();
    }
    await Promise.all(jobs);
    expect(map.has("old-a")).toBe(false);
    expect(JSON.stringify([...map.values()])).not.toContain("PASTED-SECRET-ARTICLE");
  });
});

describe("analyze guards", () => {
  it("rejects a private URL, a non-http URL, a long paste, and a foreign origin", async () => {
    const gate = new MemoryRateGate();
    const now = () => 1_700_000_000_000;
    const privateUrl = await handleRequest(post({ url: "http://127.0.0.1/secret" }), env, { gate, now });
    expect(privateUrl.status).toBe(400);
    const scheme = await handleRequest(post({ url: "file:///etc/passwd" }), env, { gate, now });
    expect(scheme.status).toBe(400);
    const long = await handleRequest(post({ text: "a".repeat(LIMITS.maxArticleChars + 1) }), env, { gate, now });
    expect(long.status).toBe(413);
    const pages = await handleRequest(
      new Request("https://worker.test/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://hellenicdev.github.io", "CF-Connecting-IP": "203.0.113.8" },
        body: "not-json",
      }),
      env,
      { gate, now },
    );
    expect(pages.status).toBe(400);
    const remaining = await handleRequest(
      new Request("https://worker.test/api/analyze/remaining", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://hellenicdev.github.io" },
        body: "not-json",
      }),
      env,
      { gate, now },
    );
    expect(remaining.status).toBe(400);
    const dropped = await handleRequest(
      post({ text: "a".repeat(80) }, "https://hellenicdev.github.io"),
      { ...env, ALLOWED_ORIGINS: "https://hellenicdev.eu" },
      { gate, now },
    );
    expect(dropped.status).toBe(403);
    const foreign = await handleRequest(post({ text: "a".repeat(80) }, "https://evil.example"), env, { gate, now });
    expect(foreign.status).toBe(403);
    const oddPort = await handleRequest(post({ text: "a".repeat(80) }, "http://localhost:9999"), env, { gate, now });
    expect(oddPort.status).toBe(403);
    const missing = await handleRequest(
      new Request("https://worker.test/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.8" },
        body: JSON.stringify({ text: "a".repeat(80) }),
      }),
      env,
      { gate, now },
    );
    expect(missing.status).toBe(403);
    expect(gate.book.creditsUsed).toBe(0);
  });

  it("does not count a cached URL against the per-IP limit", async () => {
    const gate = new MemoryRateGate();
    const now = 1_700_000_000_000;
    gate.reserve({ ip: "203.0.113.8", now, credits: 0, dailyCreditCap: 30 });
    const cached = {
      article: { title: "Cached", text: "The council voted." },
    } as AnalysisResult;
    const response = await handleRequest(post({ url: "https://www.kathimerini.gr/politics/story" }), env, {
      gate,
      now: () => now + 1_000,
      analysisCache: {
        async get() {
          return cached;
        },
        async put() {
          /* unused */
        },
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-aletheia-cache")).toBe("hit");
    expect(response.headers.get("access-control-expose-headers")).toContain("x-aletheia-cache");
    expect(await response.text()).toContain("Cached");
    expect(gate.book.ips["203.0.113.8"]?.recent).toHaveLength(1);
  });

  it("does not refresh a finished report inside the hour or replay a cut-short one", async () => {
    const now = Date.parse("2026-12-13T08:00:00.000Z");
    const page = "https://www.reuters.com/world/story";
    const finished = {
      article: { title: "Cached", text: "The council voted." },
      degraded: false,
      provisional: false,
      analyzedAt: new Date(now - 5 * 60_000).toISOString(),
      segments: [],
      meta: {
        searchDegraded: false,
        consistencyFailed: false,
        searchStatus: { state: "ok", reason: null, provider: "tavily" },
      },
    } as AnalysisResult;
    let fetches = 0;
    const blocked = {
      async reserve() {
        throw new Error("refresh reserved a slot");
      },
      async release() {
        throw new Error("release");
      },
    };
    const cooled = await handleRequest(post({ url: page, refresh: true }), env, {
      gate: blocked,
      now: () => now,
      fetchImpl: async () => {
        fetches += 1;
        return new Response("no");
      },
      analysisCache: {
        async get() {
          return finished;
        },
        async put() {
          throw new Error("put");
        },
      },
    });
    expect(cooled.status).toBe(429);
    expect(((await cooled.json()) as { code: string }).code).toBe("refresh_cooldown");
    expect(fetches).toBe(0);

    let reserved = 0;
    const refusing = {
      async reserve() {
        reserved += 1;
        return { ok: false as const, code: "ip_daily" as const, retryAfter: 30 };
      },
      async release() {},
    };
    const old = { ...finished, analyzedAt: new Date(now - 2 * 60 * 60 * 1000).toISOString() };
    const again = await handleRequest(post({ url: page, refresh: true }), env, {
      gate: refusing,
      now: () => now,
      fetchImpl: async () => {
        fetches += 1;
        return new Response("no");
      },
      analysisCache: {
        async get() {
          return old;
        },
        async put() {},
      },
    });
    expect(again.status).toBe(429);
    expect(((await again.json()) as { code: string }).code).toBe("ip_daily");
    expect(reserved).toBe(1);
    expect(fetches).toBe(0);

    const cutShort = { ...finished, degraded: true, analyzedAt: undefined };
    const legacy = await handleRequest(post({ url: page }), env, {
      gate: refusing,
      now: () => now,
      analysisCache: {
        async get() {
          return cutShort;
        },
        async put() {},
      },
    });
    expect(legacy.status).toBe(429);
    expect(reserved).toBe(2);

    const recent = { ...finished, degraded: true, analyzedAt: new Date(now - 60_000).toISOString() };
    const replay = await handleRequest(post({ url: page }), env, {
      gate: refusing,
      now: () => now,
      analysisCache: {
        async get() {
          return recent;
        },
        async put() {},
      },
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-aletheia-cache")).toBe("hit");
    expect(reserved).toBe(2);

    const shared = await handleRequest(
      new Request(`https://worker.test/api/cached?url=${encodeURIComponent(page)}`),
      env,
      {
        now: () => now,
        analysisCache: {
          async get() {
            return cutShort;
          },
          async put() {},
        },
      },
    );
    expect(await shared.json()).toEqual({ cached: false });
  });

  it("returns 429 with Retry-After when the Tavily day is spent", async () => {
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 18, 18, 0, 0);
    gate.book.creditsDate = utcDate(now);
    gate.book.creditsMonth = utcMonth(now);
    gate.book.creditsUsed = TAVILY_DAILY_CREDITS;
    gate.book.creditsMonthUsed = TAVILY_DAILY_CREDITS;
    const response = await handleRequest(post({ text: "a".repeat(80), uiLanguage: "el" }), env, {
      gate,
      now: () => now,
    });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    const body = (await response.json()) as { error: string; code: string };
    expect(body.code).toBe("tavily_daily");
    expect(body.error).toContain("αύριο");
    expect(gate.book.creditsUsed).toBe(TAVILY_DAILY_CREDITS);
    expect(gate.book.ips["203.0.113.8"]?.recent ?? []).toHaveLength(0);
  });

  it("returns 429 ip_burst for a fourth request inside 10 minutes", async () => {
    const { IP_LIMITER, TAVILY_CREDITS } = durableNamespaces();
    const limited = {
      ...env,
      IP_LIMITER,
      TAVILY_CREDITS,
      PIPELINE_CACHE: singleNamespace(new PipelineCache({ storage: sqliteStore() })),
    };
    const rate = { buckets: new Map(), inFlight: { count: 0 } };
    const fetchImpl: typeof fetch = async () => {
      throw new Error("stop");
    };
    for (let i = 0; i < 3; i += 1) {
      const response = await handleRequest(post({ text: "a".repeat(80) }), limited, {
        rate,
        now: () => 1_700_000_000_000 + i,
        fetchImpl,
        deadlineMs: 1_000,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-aletheia-cache")).toBe("miss");
      await response.text();
    }
    const blocked = await handleRequest(post({ text: "a".repeat(80) }), limited, {
      rate,
      now: () => 1_700_000_000_000 + 3_000,
      fetchImpl,
    });
    expect(blocked.status).toBe(429);
    const body = (await blocked.json()) as { code: string };
    expect(body.code).toBe("ip_burst");
    expect(blocked.headers.get("retry-after")).toBeTruthy();
    const other = await handleRequest(
      post({ text: "a".repeat(80) }, "http://127.0.0.1:5173", "203.0.113.9"),
      limited,
      { rate, now: () => 1_700_000_000_000 + 4_000, fetchImpl, deadlineMs: 1_000 },
    );
    expect(other.status).toBe(200);
    await other.text();
  });

  it("returns 503 when the durable object bindings are missing", async () => {
    let calls = 0;
    const response = await handleRequest(post({ text: "a".repeat(80) }), { OPENAI_API_KEY: "test-key" }, {
      now: () => 1_700_000_000_000,
      fetchImpl: async () => {
        calls += 1;
        return new Response("nope");
      },
    });
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("could not record");
    expect(calls).toBe(0);
  });

  it("returns 503 and does not start an analysis when the limiter storage throws", async () => {
    let calls = 0;
    const response = await handleRequest(post({ text: "a".repeat(80), uiLanguage: "el" }), {
      ...env,
      IP_LIMITER: throwingNamespace(),
      TAVILY_CREDITS: throwingNamespace(),
      PIPELINE_CACHE: singleNamespace(new PipelineCache({ storage: sqliteStore() })),
    }, {
      now: () => 1_700_000_000_000,
      fetchImpl: async () => {
        calls += 1;
        return new Response("nope");
      },
    });
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("καταγράψει");
    expect(calls).toBe(0);
  });

  it("does not ask the limiter for a cached analysis", async () => {
    let reserves = 0;
    const limiter = {
      idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
      get() {
        return {
          fetch: async () => {
            reserves += 1;
            return Response.json({ ok: true, code: "ok", retryAfter: 0 });
          },
        };
      },
    } as unknown as DurableObjectNamespace;
    const cacheObject = new PipelineCache({ storage: sqliteStore() });
    const page = "https://www.kathimerini.gr/politics/story";
    const key = await cacheStorageKey(new Request(analysisCacheUrl(page)));
    await cacheObject.fetch(
      new Request("https://pipeline-cache.internal/put", {
        method: "POST",
        body: JSON.stringify({
          key,
          body: JSON.stringify({ article: { title: "Cached", text: "The council voted." } }),
          ttl: 3_600,
        }),
      }),
    );
    try {
      const response = await handleRequest(post({ url: page }), {
        ...env,
        IP_LIMITER: limiter,
        TAVILY_CREDITS: limiter,
        PIPELINE_CACHE: singleNamespace(cacheObject),
      }, { now: () => 1_700_000_000_000 });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Cached");
      expect(reserves).toBe(0);
    } finally {
      bindPipelineCache(null);
    }
  });

  it("hits a pre-warmed URL when the request adds tracking parameters", async () => {
    let reserves = 0;
    const limiter = {
      idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
      get() {
        return {
          fetch: async () => {
            reserves += 1;
            return Response.json({ ok: true, code: "ok", retryAfter: 0 });
          },
        };
      },
    } as unknown as DurableObjectNamespace;
    const cacheObject = new PipelineCache({ storage: sqliteStore() });
    const page = "https://www.reuters.com/world/europe/story";
    const tracked = "http://www.reuters.com/world/europe/story/?utm_source=demo&fbclid=abc";
    const key = await cacheStorageKey(new Request(analysisCacheUrl(page)));
    await cacheObject.fetch(
      new Request("https://pipeline-cache.internal/put", {
        method: "POST",
        body: JSON.stringify({
          key,
          body: JSON.stringify({ article: { title: "Cached", text: "The council voted." } }),
          ttl: 3_600,
        }),
      }),
    );
    try {
      const response = await handleRequest(post({ url: tracked }), {
        ...env,
        IP_LIMITER: limiter,
        TAVILY_CREDITS: limiter,
        PIPELINE_CACHE: singleNamespace(cacheObject),
      }, { now: () => 1_700_000_000_000 });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-aletheia-cache")).toBe("hit");
      expect(await response.text()).toContain("Cached");
      expect(reserves).toBe(0);
    } finally {
      bindPipelineCache(null);
    }
  });

  it("reports durable object bindings on the health check", async () => {
    clearProbeCache();
    const plain = await handleRequest(new Request("https://worker.test/api/health"), { OPENAI_API_KEY: "test-key" });
    const missing = (await plain.json()) as {
      limiter: string;
      pipelineVersion: string;
      model: string;
      searchProvider: string;
      search: { active: string; note: string };
      bindings: { ipLimiter: boolean; tavilyCredits: boolean; pipelineCache: boolean };
    };
    expect(missing.limiter).toBe("missing");
    expect(missing.pipelineVersion).toBe(PIPELINE_VERSION);
    expect(missing.searchProvider).toBe("none");
    expect(missing.search.active).toBe("none");
    expect(JSON.stringify(missing)).not.toContain("test-key");
    expect(missing.bindings).toEqual({ ipLimiter: false, tavilyCredits: false, pipelineCache: false });

    const { IP_LIMITER, TAVILY_CREDITS } = durableNamespaces();
    const PIPELINE_CACHE = singleNamespace(new PipelineCache({ storage: sqliteStore() }));
    const probed = await handleRequest(new Request("https://worker.test/api/health?probe=1", {
      headers: { "X-Aletheia-Probe": "probe-test-secret" },
    }), {
      OPENAI_API_KEY: "test-key",
      HEALTH_PROBE_SECRET: "probe-test-secret",
      IP_LIMITER,
      TAVILY_CREDITS,
      PIPELINE_CACHE,
    }, {
      now: () => 90_000,
      fetchImpl: async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: "{\"ok\":true}" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const body = (await probed.json()) as {
      limiter: string;
      bindings: { ipLimiter: boolean };
      probe: { limiter: { ok: boolean; error?: string } };
    };
    expect(body.limiter).toBe("durable-object");
    expect(body.bindings.ipLimiter).toBe(true);
    expect(body.probe.limiter.ok).toBe(true);
  });

  it("does not count a repeated paste against the limit", async () => {
    const cacheObject = new PipelineCache({ storage: sqliteStore() });
    const pageText = "The council voted 7 to 2 on Monday and published the minutes.";
    const key = await cacheStorageKey(new Request(await textAnalysisCacheUrl(pageText, "en")));
    await cacheObject.fetch(
      new Request("https://pipeline-cache.internal/put", {
        method: "POST",
        body: JSON.stringify({
          key,
          body: JSON.stringify({ article: { title: "Cached paste", text: pageText } }),
          ttl: 3_600,
        }),
      }),
    );
    let reserves = 0;
    const limiter = {
      idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
      get() {
        return {
          fetch: async () => {
            reserves += 1;
            return Response.json({ ok: true, code: "ok", retryAfter: 0 });
          },
        };
      },
    } as unknown as DurableObjectNamespace;
    const spaced = pageText.replace(" ", "   ");
    expect(normaliseCachedText(spaced)).toBe(normaliseCachedText(pageText));
    try {
      const response = await handleRequest(post({ text: spaced }), {
        ...env,
        IP_LIMITER: limiter,
        TAVILY_CREDITS: limiter,
        PIPELINE_CACHE: singleNamespace(cacheObject),
      }, { now: () => 1_700_000_000_000 });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-aletheia-cache")).toBe("hit");
      expect(await response.text()).toContain("Cached paste");
      expect(reserves).toBe(0);
    } finally {
      bindPipelineCache(null);
    }
  });

  it("returns 429 from the edge limiter without charging Tavily credits", async () => {
    const gate = new MemoryRateGate();
    const response = await handleRequest(post({ text: "a".repeat(80) }), env, {
      gate,
      now: () => Date.UTC(2026, 9, 18, 12, 0, 0),
      ipLimit: {
        async limit() {
          return { success: false };
        },
      },
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe("ip_burst");
    expect(gate.book.creditsUsed).toBe(0);
  });

  it("shares burst, daily, and in-flight limits across one IPv6 /64", async () => {
    const prefix = clientLimitKey("2a04:4e41:80:edd9::b9a4:edd9");
    expect(prefix).toBe(clientLimitKey("2a04:4e41:80:edd9::1"));
    expect(prefix).toBe(clientLimitKey("2A04:4E41:80:EDD9:0:0:0:1"));
    expect(prefix).toBe("2a04:4e41:0080:edd9/64");
    expect(clientLimitKey("2a04:4e41:80:c73a::7cd7:c73a")).toBe("2a04:4e41:0080:c73a/64");
    expect(clientLimitKey("203.0.113.8")).toBe("203.0.113.8");
    expect(clientLimitKey("203.000.113.008")).toBe("203.0.113.8");
    expect(clientLimitKey("::ffff:203.0.113.8")).toBe("203.0.113.8");
    expect(clientLimitKey("::ffff:cb00:7108")).toBe("203.0.113.8");

    const keyA = clientLimitKey("2a04:4e41:80:edd9::aa");
    const keyB = clientLimitKey("2a04:4e41:80:edd9::bb");
    expect(keyA).toBe(keyB);
    const flightNs = durableNamespaces();
    const left = new DurableRateGate(flightNs.IP_LIMITER, flightNs.TAVILY_CREDITS);
    const right = new DurableRateGate(flightNs.IP_LIMITER, flightNs.TAVILY_CREDITS);
    const now = 1_800_000_000_000;
    expect((await left.reserve({ ip: keyA, now, credits: 0, dailyCreditCap: 30 })).ok).toBe(true);
    expect((await right.reserve({ ip: keyB, now: now + 1_000, credits: 0, dailyCreditCap: 30 })).code).toBe(
      "ip_concurrent",
    );

    const dailyNs = durableNamespaces();
    const daily = new DurableRateGate(dailyNs.IP_LIMITER, dailyNs.TAVILY_CREDITS);
    let at = now;
    for (let i = 0; i < IP_DAILY_LIMIT; i += 1) {
      at += 11 * 60 * 1000;
      const decision = await daily.reserve({ ip: i % 2 === 0 ? keyA : keyB, now: at, credits: 0, dailyCreditCap: 30 });
      expect(decision.ok, String(i)).toBe(true);
      await daily.release(i % 2 === 0 ? keyA : keyB, at);
    }
    expect(
      (await daily.reserve({ ip: keyA, now: at + 11 * 60 * 1000, credits: 0, dailyCreditCap: 30 })).code,
    ).toBe("ip_daily");

    const { IP_LIMITER, TAVILY_CREDITS } = durableNamespaces();
    const limited = {
      ...env,
      IP_LIMITER,
      TAVILY_CREDITS,
      PIPELINE_CACHE: singleNamespace(new PipelineCache({ storage: sqliteStore() })),
    };
    const rate = { buckets: new Map(), inFlight: { count: 0 } };
    const fetchImpl: typeof fetch = async () => {
      throw new Error("stop");
    };
    const same = ["2a04:4e41:80:edd9::1", "2a04:4e41:80:edd9::2", "2a04:4e41:80:edd9::3"];
    for (const ip of same) {
      const response = await handleRequest(post({ text: `reef ${ip}` }, "http://127.0.0.1:5173", ip), limited, {
        rate,
        now: () => 1_700_000_000_000,
        fetchImpl,
        deadlineMs: 1_000,
      });
      expect(response.status).toBe(200);
      await response.text();
    }
    const shared = await handleRequest(
      post({ text: "reef four" }, "http://127.0.0.1:5173", "2a04:4e41:80:edd9::4"),
      limited,
      { rate, now: () => 1_700_000_000_000 + 1_000, fetchImpl },
    );
    expect(shared.status).toBe(429);
    expect(((await shared.json()) as { code: string }).code).toBe("ip_burst");
    const other = await handleRequest(
      post({ text: "other prefix" }, "http://127.0.0.1:5173", "2a04:4e41:80:c73a::1"),
      limited,
      { rate, now: () => 1_700_000_000_000 + 2_000, fetchImpl, deadlineMs: 1_000 },
    );
    expect(other.status).toBe(200);
    await other.text();
  });

  it("caps fresh analyses at 6 per minute and 2 in flight for every client", async () => {
    const namespaces = durableNamespaces();
    const now = 1_700_000_000_000;
    const input = { credits: 0, dailyCreditCap: 30 };
    const first = new DurableRateGate(namespaces.IP_LIMITER, namespaces.TAVILY_CREDITS);
    const second = new DurableRateGate(namespaces.IP_LIMITER, namespaces.TAVILY_CREDITS);
    const thirdGate = new DurableRateGate(namespaces.IP_LIMITER, namespaces.TAVILY_CREDITS);
    expect((await first.reserve({ ip: "203.0.113.1", now, ...input })).ok).toBe(true);
    expect((await second.reserve({ ip: "203.0.113.2", now, ...input })).ok).toBe(true);
    const third = await thirdGate.reserve({ ip: "203.0.113.3", now: now + 500, ...input });
    expect(third.code).toBe("global_busy");
    expect(third.retryAfter).toBe(90);
    await first.release("203.0.113.1", now + 500);
    await second.release("203.0.113.2", now + 500);

    const returned = new DurableRateGate(namespaces.IP_LIMITER, namespaces.TAVILY_CREDITS);
    for (let i = 0; i < IP_BURST_LIMIT; i += 1) {
      const decision = await returned.reserve({ ip: "203.0.113.3", now: now + 1_000 + i, ...input });
      expect(decision.ok).toBe(true);
      await returned.release("203.0.113.3", now + 1_000 + i);
    }
    const burst = await returned.reserve({ ip: "203.0.113.3", now: now + 2_000, ...input });
    expect(burst.code).toBe("ip_burst");

    const minuteNs = durableNamespaces();
    const minute = new DurableRateGate(minuteNs.IP_LIMITER, minuteNs.TAVILY_CREDITS);
    for (let i = 0; i < GLOBAL_PER_MINUTE; i += 1) {
      const decision = await minute.reserve({ ip: `198.51.100.${i + 1}`, now, ...input });
      expect(decision.ok, String(i)).toBe(true);
      await minute.release(`198.51.100.${i + 1}`, now);
    }
    const busy = await minute.reserve({ ip: "198.51.100.20", now: now + 1_000, ...input });
    expect(busy.code).toBe("global_busy");
    expect(busy.retryAfter).toBeGreaterThanOrEqual(59);
    const later = await minute.reserve({
      ip: "198.51.100.20",
      now: now + 60_000,
      ...input,
    });
    expect(later.ok).toBe(true);
    expect(GLOBAL_IN_FLIGHT).toBe(2);

    const freshGate = durableNamespaces();
    const worker = {
      ...env,
      IP_LIMITER: freshGate.IP_LIMITER,
      TAVILY_CREDITS: freshGate.TAVILY_CREDITS,
      PIPELINE_CACHE: singleNamespace(new PipelineCache({ storage: sqliteStore() })),
    };
    const fetchImpl: typeof fetch = async () => {
      throw new Error("stop");
    };
    for (let i = 0; i < GLOBAL_PER_MINUTE; i += 1) {
      const response = await handleRequest(post({ text: `fresh ${i}` }, "http://127.0.0.1:5173", `198.51.100.${i + 1}`), worker, {
        rate: { buckets: new Map(), inFlight: { count: 0 } },
        now: () => now,
        fetchImpl,
        deadlineMs: 1_000,
      });
      expect(response.status).toBe(200);
      await response.text();
    }
    const refused = await handleRequest(
      post({ text: "fresh over", uiLanguage: "el" }, "http://127.0.0.1:5173", "198.51.100.30"),
      worker,
      { rate: { buckets: new Map(), inFlight: { count: 0 } }, now: () => now + 1_000, fetchImpl },
    );
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBeTruthy();
    const body = (await refused.json()) as { code: string; error: string };
    expect(body.code).toBe("global_busy");
    expect(body.error).toContain("απασχολημένη");
  });
});

describe("per-search Tavily credits", () => {
  const vote = "The council voted 7 to 2 on Monday in the AL07 harbour audit.";
  const fee = "The marina fee doubled overnight in the AL07 harbour audit.";
  const article = `${vote} ${fee}`;

  it("charges one credit per fresh Tavily search and none for a cached repeat", async () => {
    clearTavilyCache();
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 18, 15, 0, 0);
    const calls: string[] = [];
    const first = await handleRequest(post({ text: article, uiLanguage: "en" }), env, {
      gate,
      now: () => now,
      fetchImpl: checkingFetch(calls),
    });
    expect(first.status).toBe(200);
    const result = sseResult(await first.text());
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThan(TAVILY_CREDITS_PER_ANALYSIS);
    expect(gate.book.creditsUsed).toBe(calls.length);
    expect(result.segments.some((segment) => segment.label !== "Not checked")).toBe(true);

    const again = await handleRequest(post({ text: article, uiLanguage: "en" }), env, {
      gate,
      now: () => now + 60_000,
      fetchImpl: checkingFetch(calls),
    });
    expect(again.status).toBe(200);
    await again.text();
    expect(gate.book.creditsUsed).toBe(calls.length);
  });

  it("refunds a Tavily call that never gets an HTTP response", async () => {
    clearTavilyCache();
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 18, 16, 0, 0);
    const response = await handleRequest(post({ text: vote, uiLanguage: "en" }), env, {
      gate,
      now: () => now,
      fetchImpl: checkingFetch([], { fail: true }),
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(gate.book.creditsUsed).toBe(0);
  });

  it("stops further searches when one credit is left and names the daily budget", async () => {
    clearTavilyCache();
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 18, 17, 0, 0);
    gate.book.creditsDate = utcDate(now);
    gate.book.creditsMonth = utcMonth(now);
    gate.book.creditsUsed = TAVILY_DAILY_CREDITS - 1;
    gate.book.creditsMonthUsed = TAVILY_DAILY_CREDITS - 1;
    const calls: string[] = [];
    const edged = "The council voted 7 to 2 on Monday in the AL07 credit-edge audit. The marina fee doubled overnight in the AL07 credit-edge audit.";
    const response = await handleRequest(post({ text: edged, uiLanguage: "en" }), env, {
      gate,
      now: () => now,
      fetchImpl: checkingFetch(calls),
    });
    expect(response.status).toBe(200);
    const result = sseResult(await response.text());
    expect(calls).toHaveLength(1);
    expect(gate.book.creditsUsed).toBe(TAVILY_DAILY_CREDITS);
    expect(result.meta.creditLimit).toBe("tavily_daily");
    expect(result.segments.some((segment) => segment.label === "Not checked")).toBe(true);
    expect(result.segments.some((segment) => segment.label !== "Not checked")).toBe(true);
  });

  it("does not spend Tavily credits when Firecrawl can run and the Tavily day is already spent", async () => {
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 18, 18, 0, 0);
    gate.book.creditsDate = utcDate(now);
    gate.book.creditsMonth = utcMonth(now);
    gate.book.creditsUsed = TAVILY_DAILY_CREDITS;
    gate.book.creditsMonthUsed = TAVILY_DAILY_CREDITS;
    const response = await handleRequest(
      post({ text: vote }),
      { ...env, FIRECRAWL_API_KEY: "firecrawl-test-key" },
      { gate, now: () => now, fetchImpl: async () => { throw new Error("stop"); } },
    );
    expect(response.status).toBe(200);
    await response.text();
    expect(gate.book.creditsUsed).toBe(TAVILY_DAILY_CREDITS);
  });
});

describe("check remaining claims", () => {
  const vote = "The council voted 7 to 2 on Monday in the AL07 remaining audit.";
  const fee = "The marina fee doubled overnight in the AL07 remaining audit.";

  it("checks only the unchecked claim and leaves the rest of the report in place", async () => {
    clearTavilyCache();
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 18, 19, 0, 0);
    const calls: string[] = [];
    const prior = savedReport(vote, fee);
    const response = await handleRequest(remainingRequest(prior, "en"), env, {
      gate,
      now: () => now,
      fetchImpl: checkingFetch(calls),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-aletheia-cache")).toBe("miss");
    const result = sseResult(await response.text());
    expect(calls.length).toBe(1);
    expect(gate.book.creditsUsed).toBe(1);
    expect(result.segments.find((segment) => segment.id === "kept")?.label).toBe("True");
    expect(result.segments.find((segment) => segment.id === "kept")?.explanation).toBe("Already checked.");
    expect(result.segments.find((segment) => segment.id === "open")?.label).not.toBe("Not checked");
  });

  it("returns the report without a visitor slot when nothing is left to check", async () => {
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 18, 19, 30, 0);
    const prior = savedReport(vote, fee);
    prior.segments = prior.segments.map((segment) => ({ ...segment, label: "True" as const }));
    let fetches = 0;
    const response = await handleRequest(remainingRequest(prior, "el"), env, {
      gate,
      now: () => now,
      fetchImpl: async () => {
        fetches += 1;
        throw new Error("stop");
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-aletheia-cache")).toBe("hit");
    expect(fetches).toBe(0);
    expect(gate.book.ips["203.0.113.8"]).toBeUndefined();
    expect(sseResult(await response.text()).segments.every((segment) => segment.label === "True")).toBe(true);
  });

  it("says the daily budget is exhausted and does not take a visitor slot", async () => {
    const gate = new MemoryRateGate();
    const now = Date.UTC(2026, 9, 18, 20, 0, 0);
    gate.book.creditsDate = utcDate(now);
    gate.book.creditsMonth = utcMonth(now);
    gate.book.creditsUsed = TAVILY_DAILY_CREDITS;
    gate.book.creditsMonthUsed = TAVILY_DAILY_CREDITS;
    const response = await handleRequest(remainingRequest(savedReport(vote, fee), "el"), env, {
      gate,
      now: () => now,
    });
    expect(response.status).toBe(429);
    const body = (await response.json()) as { code: string; error: string };
    expect(body.code).toBe("tavily_daily");
    expect(body.error).toContain("αύριο");
    expect(gate.book.creditsUsed).toBe(TAVILY_DAILY_CREDITS);
    expect(gate.book.ips["203.0.113.8"]?.recent ?? []).toHaveLength(0);
  });

  it("rejects a report that is not a saved analysis before touching the gate", async () => {
    const gate = new MemoryRateGate();
    const response = await handleRequest(remainingRequest({ segments: [] }, "en"), env, {
      gate,
      now: () => Date.UTC(2026, 9, 18, 21, 0, 0),
    });
    expect(response.status).toBe(400);
    expect(gate.book.creditsUsed).toBe(0);
    expect(gate.book.ips["203.0.113.8"]).toBeUndefined();
  });
});

function remainingRequest(result: unknown, uiLanguage: "en" | "el"): Request {
  return new Request("https://worker.test/api/analyze/remaining", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://127.0.0.1:5173",
      "CF-Connecting-IP": "203.0.113.8",
    },
    body: JSON.stringify({ uiLanguage, result }),
  });
}

function savedReport(checked: string, unchecked: string): AnalysisResult {
  const text = `${checked} ${unchecked}`;
  const segment = (id: string, claim: string, label: "True" | "Not checked", explanation: string) => ({
    id,
    text: claim,
    start: text.indexOf(claim),
    end: text.indexOf(claim) + claim.length,
    label,
    confidence: label === "True" ? 0.9 : 0,
    explanation,
    sources: [] as { url: string; title: string; snippet: string }[],
    evidenceMode: "not-applicable" as const,
    unverifiableReason: null,
  });
  return {
    article: {
      title: "Harbour",
      text,
      sourceDomain: "example.com",
      sourceUrl: null,
      publishedAt: null,
      detectedLanguage: "en",
    },
    segments: [
      segment("kept", checked, "True", "Already checked."),
      segment("open", unchecked, "Not checked", "Not checked in this analysis to save search credits."),
    ],
    score: {
      factualAccuracy: 50,
      factualBasis: "uncertain",
      sourcing: null,
      toneNeutrality: 80,
      logicalConsistency: 100,
      overall: 50,
      assessment: "provisional",
      verdict: "old",
      counts: {
        True: 1,
        False: 0,
        Misleading: 0,
        Unverifiable: 0,
        "Not checked": 1,
        Opinion: 0,
        Personal: 0,
        Rhetorical: 0,
      },
    },
    contradictions: [],
    truncated: false,
    degraded: false,
    claimsVerified: 1,
    claimsCovered: 1,
    claimsTotal: 1,
    provisional: true,
    meta: {
      searchEnabled: true,
      searchDegraded: false,
      searchStatus: { state: "ok", reason: null, provider: "tavily" },
      model: "test",
      uiLanguage: "en",
      requestId: "prior",
      extraction: "pasted",
      warnings: [],
      outlet: "news",
      subrequests: { ingest: 0, segment: 0, evidence: 0, verify: 0, score: 0, total: 0 },
    },
  };
}

function sseResult(body: string): AnalysisResult {
  const event = body
    .split("\n\n")
    .map((block) => block.trim())
    .find((block) => block.startsWith("event: result"));
  if (!event) throw new Error(body.slice(0, 500));
  const data = event.match(/^data: (.+)$/m)?.[1] ?? "{}";
  return JSON.parse(data) as AnalysisResult;
}

function checkingFetch(calls: string[], options?: { fail?: boolean }): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    if (url.includes("api.tavily.com")) {
      if (options?.fail) throw new Error("network down");
      const body = JSON.parse(String(init?.body)) as { query?: string };
      calls.push(body.query ?? "");
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "Harbour audit",
              url: "https://www.reuters.com/harbour-al07",
              content: "The council voted 7 to 2 on Monday in the AL07 harbour audit. The marina fee doubled overnight.",
              raw_content:
                "The council voted 7 to 2 on Monday in the AL07 harbour audit. The marina fee doubled overnight in the AL07 harbour audit.",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    const body = JSON.parse(String(init?.body)) as { messages?: { content: string }[] };
    const system = body.messages?.[0]?.content ?? "";
    const user = body.messages?.[1]?.content ?? "";
    if (system.startsWith("TASK:segment")) {
      const start = user.indexOf("[");
      const sentences = JSON.parse(user.slice(start)) as { id: string }[];
      return chat({
        detectedLanguage: "en",
        genre: "news",
        segments: sentences.map((sentence) => ({
          id: sentence.id,
          claimType: "checkable_factual",
          note: "A recorded claim.",
        })),
      });
    }
    if (system.startsWith("TASK:queries")) {
      const payload = JSON.parse(user) as { claims: { id: string; text: string }[] };
      return chat({
        queries: payload.claims.map((claim) => ({ id: claim.id, query: claim.text.slice(0, 80) })),
      });
    }
    if (system.startsWith("TASK:verify")) {
      const payload = JSON.parse(user) as { claims: { id: string }[] };
      return chat({
        results: payload.claims.map((claim) => ({
          id: claim.id,
          label: "True",
          confidence: 0.9,
          explanation: "Reuters recorded the same AL07 harbour figures.",
          sourceUrls: ["https://www.reuters.com/harbour-al07"],
        })),
      });
    }
    if (system.startsWith("TASK:consistency")) return chat({ contradictions: [] });
    throw new Error(url);
  };
}

function chat(content: unknown): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function listingCache(map: Map<string, unknown>, onList: () => void | Promise<void>) {
  return {
    async get<T>(key: string) {
      return map.get(key) as T | undefined;
    },
    async put<T>(key: string, value: T) {
      map.set(key, value);
    },
    async delete(key: string) {
      return map.delete(key);
    },
    async list<T>(options?: { startAfter?: string; limit?: number }) {
      await onList();
      const keys = [...map.keys()].filter((key) => !options?.startAfter || key > options.startAfter).sort();
      const page = keys.slice(0, options?.limit ?? keys.length);
      const out = new Map<string, T>();
      for (const key of page) out.set(key, map.get(key) as T);
      return out;
    },
    async transaction<T>(run: (txn: unknown) => Promise<T>) {
      return run(this);
    },
  };
}

function sqliteStore(initial?: Map<string, unknown>) {
  const map = initial ?? new Map<string, unknown>();
  const kv = {
    get<T>(key: string) {
      return map.get(key) as T | undefined;
    },
    put<T>(key: string, value: T) {
      map.set(key, value);
    },
    delete(key: string) {
      map.delete(key);
      return true;
    },
  };
  return {
    kv,
    transactionSync<T>(run: () => T) {
      return run();
    },
    async get<T>(key: string) {
      return kv.get<T>(key);
    },
    async put<T>(key: string, value: T) {
      kv.put(key, value);
    },
    async delete(key: string) {
      return kv.delete(key);
    },
    async transaction<T>(run: (txn: unknown) => Promise<T>) {
      return run(this);
    },
  };
}

function balanceRequest(now: number): Request {
  return new Request("https://credits.internal/balance", {
    method: "POST",
    body: JSON.stringify({
      now,
      credits: 0,
      dailyCreditCap: TAVILY_DAILY_CREDITS,
      monthlyCreditCap: TAVILY_MONTHLY_CREDITS,
    }),
  });
}

function creditRequest(body: { now: number; credits: number; dailyCreditCap?: number }): Request {
  return new Request("https://credits.internal/reserve", {
    method: "POST",
    body: JSON.stringify({
      ip: "global",
      now: body.now,
      credits: body.credits,
      dailyCreditCap: body.dailyCreditCap ?? TAVILY_DAILY_CREDITS,
      monthlyCreditCap: TAVILY_MONTHLY_CREDITS,
    }),
  });
}

function ipRequest(path: string, now: number): Request {
  return new Request(`https://limiter.internal${path}`, {
    method: "POST",
    body: JSON.stringify({ now }),
  });
}

function singleNamespace(object: { fetch(request: Request): Promise<Response> }): DurableObjectNamespace {
  return {
    idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
    get() {
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => object.fetch(new Request(input, init)),
      };
    },
  } as unknown as DurableObjectNamespace;
}

function objectNamespace(factory: () => { fetch(request: Request): Promise<Response> }): DurableObjectNamespace {
  const objects = new Map<string, { fetch(request: Request): Promise<Response> }>();
  return {
    idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
    get(id: DurableObjectId) {
      const name = id.toString();
      let object = objects.get(name);
      if (!object) {
        object = factory();
        objects.set(name, object);
      }
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => object!.fetch(new Request(input, init)),
      };
    },
  } as unknown as DurableObjectNamespace;
}

function durableNamespaces(): { IP_LIMITER: DurableObjectNamespace; TAVILY_CREDITS: DurableObjectNamespace } {
  return {
    IP_LIMITER: objectNamespace(() => new IpRateLimiter({ storage: sqliteStore() })),
    TAVILY_CREDITS: objectNamespace(() => new TavilyCredits({ storage: sqliteStore() })),
  };
}

function throwingNamespace(): DurableObjectNamespace {
  return {
    idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
    get() {
      return {
        fetch: async () => {
          throw new Error("storage down");
        },
      };
    },
  } as unknown as DurableObjectNamespace;
}
