import { describe, expect, it } from "vitest";
import { handleRequest, IpRateLimiter, PipelineCache, TavilyCredits } from "../src/index";
import { clearProbeCache } from "../src/probe";
import { MemoryRateGate } from "../src/rateLimit";
import { secretMatches } from "../src/secretMatch";

const SECRET = "probe-test-secret";

function probeRequest(ip = "203.0.113.8", header: string | null = SECRET): Request {
  const headers = new Headers({ "CF-Connecting-IP": ip });
  if (header !== null) headers.set("X-Aletheia-Probe", header);
  return new Request("https://worker.test/api/health?probe=1", { headers });
}

function env(extra: Record<string, string> = {}) {
  return {
    OPENAI_API_KEY: "test-key",
    HEALTH_PROBE_SECRET: SECRET,
    ALLOW_MEMORY_LIMITER: "1",
    ...extra,
  };
}

function llmOk(): Response {
  return new Response(
    JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("health probe authentication", () => {
  it("matches a secret without depending on the first differing character", async () => {
    expect(await secretMatches(SECRET, SECRET)).toBe(true);
    expect(await secretMatches("probe-test-secreT", SECRET)).toBe(false);
    expect(await secretMatches("", SECRET)).toBe(false);
    expect(await secretMatches("x".repeat(300), SECRET)).toBe(false);
  });

  it("reports configuration only, and does not call a provider without the secret", async () => {
    let fetches = 0;
    const fetchImpl: typeof fetch = async () => {
      fetches += 1;
      return llmOk();
    };
    const plain = await handleRequest(new Request("https://worker.test/api/health"), env(), { fetchImpl });
    expect(plain.status).toBe(200);
    const body = (await plain.json()) as { ok: boolean; probe?: unknown };
    expect(body.ok).toBe(true);
    expect(body.probe).toBeUndefined();

    const disabled = await handleRequest(probeRequest(), { OPENAI_API_KEY: "test-key" }, { fetchImpl });
    expect(disabled.status).toBe(404);
    const wrong = await handleRequest(probeRequest("203.0.113.8", "nope"), env(), { fetchImpl });
    expect(wrong.status).toBe(401);
    const missing = await handleRequest(probeRequest("203.0.113.8", null), env(), { fetchImpl });
    expect(missing.status).toBe(401);
    expect(fetches).toBe(0);
    expect(JSON.stringify(await wrong.json())).not.toContain(SECRET);
  });

  it("deduplicates an in-flight probe and memoises the next one", async () => {
    clearProbeCache();
    let fetches = 0;
    const fetchImpl: typeof fetch = async () => {
      fetches += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return llmOk();
    };
    const gate = new MemoryRateGate();
    const now = () => 8_000;
    const [left, right] = await Promise.all([
      handleRequest(probeRequest("203.0.113.1"), env(), { fetchImpl, gate, now }),
      handleRequest(probeRequest("203.0.113.2"), env(), { fetchImpl, gate, now }),
    ]);
    expect(left.status).toBe(200);
    expect(right.status).toBe(200);
    expect(fetches).toBe(1);
    const again = await handleRequest(probeRequest("203.0.113.3"), env(), { fetchImpl, gate, now });
    expect(again.status).toBe(200);
    expect(fetches).toBe(1);
  });

  it("charges one Tavily credit and stops when the ledger is empty", async () => {
    clearProbeCache();
    let fetches = 0;
    const fetchImpl: typeof fetch = async (input) => {
      fetches += 1;
      const url = String(input);
      if (url.includes("api.tavily.com")) {
        return new Response(JSON.stringify({ results: [{ title: "Tower", url: "https://example.com/t", content: "Paris." }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("api.firecrawl.dev")) {
        return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
      }
      return llmOk();
    };
    const gate = new MemoryRateGate();
    const paid = env({
      FIRECRAWL_API_KEY: "firecrawl-test-key",
      TAVILY_API_KEY: "tavily-test-key",
    });
    const now = () => 20_000;
    const first = await handleRequest(probeRequest(), paid, { fetchImpl, gate, now });
    expect(first.status).toBe(200);
    expect(gate.book.creditsUsed).toBe(1);
    const billed = fetches;
    const second = await handleRequest(probeRequest("203.0.113.9"), paid, { fetchImpl, gate, now });
    expect(second.status).toBe(200);
    expect(gate.book.creditsUsed).toBe(1);
    expect(fetches).toBe(billed);

    clearProbeCache();
    gate.book.creditsUsed = 1;
    let after = 0;
    const blocked = await handleRequest(probeRequest(), { ...paid, TAVILY_DAILY_CREDITS: "1" }, {
      fetchImpl: async () => {
        after += 1;
        return llmOk();
      },
      gate,
      now: () => 90_000,
    });
    expect(blocked.status).toBe(429);
    expect(((await blocked.json()) as { code: string }).code).toBe("tavily_daily");
    expect(after).toBe(0);
    expect(gate.book.creditsUsed).toBe(1);
  });

  it("stops at the site-wide cap and shares one IPv6 /64", async () => {
    clearProbeCache();
    let fetches = 0;
    const fetchImpl: typeof fetch = async () => {
      fetches += 1;
      return llmOk();
    };
    const now = () => 30_000;
    const bound = boundEnv();
    for (let i = 0; i < 6; i += 1) {
      clearProbeCache();
      const response = await handleRequest(probeRequest(`198.51.100.${i + 1}`), bound, { fetchImpl, now });
      expect(response.status, String(i)).toBe(200);
    }
    clearProbeCache();
    const seventh = await handleRequest(probeRequest("198.51.100.20"), bound, { fetchImpl, now });
    expect(seventh.status).toBe(429);
    expect(((await seventh.json()) as { code: string }).code).toBe("global_busy");
    expect(fetches).toBe(6);

    clearProbeCache();
    const ipv6 = new MemoryRateGate();
    let v6 = 0;
    const v6Fetch: typeof fetch = async () => {
      v6 += 1;
      return llmOk();
    };
    const same = ["2001:db8:1:2::1", "2001:db8:1:2::2", "2001:db8:1:2::a", "2001:db8:1:2::ff"];
    const statuses: number[] = [];
    let burstCode = "";
    for (const ip of same) {
      clearProbeCache();
      const response = await handleRequest(probeRequest(ip), env(), { fetchImpl: v6Fetch, gate: ipv6, now });
      statuses.push(response.status);
      if (response.status === 429) burstCode = ((await response.json()) as { code: string }).code;
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    expect(burstCode).toBe("ip_burst");
    expect(v6).toBe(3);
    clearProbeCache();
    const other = await handleRequest(probeRequest("2001:db8:1:3::1"), env(), { fetchImpl: v6Fetch, gate: ipv6, now });
    expect(other.status).toBe(200);
    expect(v6).toBe(4);
  });
});

function boundEnv() {
  const namespaces = {
    IP_LIMITER: objectNamespace(() => new IpRateLimiter({ storage: sqliteStore() })),
    TAVILY_CREDITS: objectNamespace(() => new TavilyCredits({ storage: sqliteStore() })),
    PIPELINE_CACHE: objectNamespace(() => new PipelineCache({ storage: sqliteStore() })),
  };
  return { ...env(), ...namespaces };
}

function sqliteStore() {
  const map = new Map<string, unknown>();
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
      return map.get(key) as T | undefined;
    },
    async put<T>(key: string, value: T) {
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
      return true;
    },
    async transaction<T>(run: (txn: unknown) => Promise<T>) {
      return run(this);
    },
  };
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
