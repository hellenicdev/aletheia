import { describe, expect, it } from "vitest";
import { LABELS, type Label } from "../../shared/labels";
import { KOFI_PAGE_URL } from "../../shared/kofiPage";
import type { AnalysisResult, SegmentResult } from "../../shared/types";
import { handleRequest } from "../src/index";
import { TavilyCredits } from "../src/rateLimiter";
import { runXBot, xBotReady, type XBotDeps } from "../src/xBot";
import { articleLink, commandText, indexIncludes, isStart, isStop, type MentionPage, type XPost } from "../src/xMentions";
import { oauth1Header, signatureBaseString } from "../src/xOauth";
import { clipMentionText, failedAnalysisReply, formatMentionReply, MADE_BY_URL, neutraliseClaimText, optOutFooter, reportUrl, stopReply, weightedLength } from "../src/xReply";
import { emptyXBot, X_BOT_FAILURE_BACKOFF_MS, X_BOT_MAX_ANALYSIS_ATTEMPTS } from "../src/xState";
import type { Env } from "../src/config";
import type { AnalysisCache } from "../src/analysisCache";

const ready: Env = {
  X_BOT_ENABLED: "true",
  X_API_KEY: "ck",
  X_API_SECRET: "cs",
  X_ACCESS_TOKEN: "tk",
  X_ACCESS_SECRET: "ts",
  X_BOT_USER_ID: "42",
  X_BOT_HANDLE: "aletheia",
  X_BOT_DAILY_CAP: "0",
  X_BOT_PER_USER_DAILY: "3",
  X_BOT_MAX_REPLIES_DAILY: "30",
  OPENAI_API_KEY: "openai",
  TAVILY_API_KEY: "tavily",
};

function report(overall: number | null = 62, assessment: AnalysisResult["score"]["assessment"] = "final"): AnalysisResult {
  const counts = Object.fromEntries(LABELS.map((label) => [label, 0])) as AnalysisResult["score"]["counts"];
  counts.True = 5;
  counts.False = 1;
  counts.Opinion = 2;
  return {
    score: {
      overall,
      assessment,
      counts,
      verdict: "ok",
      factualAccuracy: assessment === "final" ? 70 : null,
      factualBasis: "measured",
      sourcing: assessment === "final" ? 60 : null,
      toneNeutrality: 80,
      logicalConsistency: assessment === "final" ? 90 : null,
    },
    segments: [],
    degraded: false,
    provisional: assessment !== "final",
    meta: { searchStatus: { state: "ok", reason: null, provider: "tavily" } },
  } as AnalysisResult;
}

function claim(text: string, label: Label, start: number): SegmentResult {
  return {
    id: String(start),
    text,
    start,
    end: start + text.length,
    label,
    confidence: 0.9,
    explanation: "",
    sources: [],
    evidenceMode: "web-search",
  };
}

function withClaims(overall: number, claims: SegmentResult[]): AnalysisResult {
  return { ...report(overall), segments: claims };
}

const CREDIT_LINES = [
  `Made by HellenicDev ${MADE_BY_URL}`,
  `Support me ${KOFI_PAGE_URL}`,
] as const;

function mention(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "100",
    author_id: "7",
    conversation_id: "100",
    lang: "en",
    text: "@aletheia check this",
    ...partial,
  };
}

describe("oauth1", () => {
  it("builds a stable HMAC-SHA1 header and leaves the secrets out of it", async () => {
    const material = {
      method: "POST",
      url: "https://api.x.com/2/tweets",
      consumerKey: "consumer-key",
      consumerSecret: "consumer-secret",
      token: "access-token",
      tokenSecret: "access-secret",
      nonce: "fixed-nonce",
      timestamp: "1700000000",
    };
    const base = signatureBaseString(material, material.nonce, material.timestamp);
    expect(base.startsWith("POST&https%3A%2F%2Fapi.x.com%2F2%2Ftweets&")).toBe(true);
    expect(base).toContain("oauth_signature_method%3DHMAC-SHA1");
    const header = await oauth1Header(material);
    expect(header).toBe(await oauth1Header(material));
    expect(header).toContain('oauth_signature_method="HMAC-SHA1"');
    expect(header).not.toContain("consumer-secret");
    expect(header).not.toContain("access-secret");
    const other = await oauth1Header({ ...material, tokenSecret: "other-secret" });
    expect(other).not.toBe(header);
  });
});

describe("mention links", () => {
  it("reads expanded urls and quoted posts from either include list", () => {
    const page: MentionPage = {
      data: [
        mention({
          id: "5",
          entities: { urls: [{ url: "https://t.co/abc", expanded_url: "https://www.reuters.com/world/story" }] },
        }) as MentionPage["data"] extends (infer T)[] | undefined ? T : never,
      ],
    };
    const post = page.data?.[0];
    expect(post && articleLink(post, new Map())).toBe("https://www.reuters.com/world/story");

    const quoted = {
      id: "9",
      text: "@aletheia",
      referenced_posts: [{ type: "quoted", id: "8" }],
    };
    const included = indexIncludes({
      includes: { posts: [{ id: "8", entities: { urls: [{ unwound_url: "https://apnews.com/article/harbour" }] } }] },
    });
    expect(articleLink(quoted, included)).toBe("https://apnews.com/article/harbour");
    expect(articleLink({ id: "1", text: "@aletheia", entities: { urls: [{ expanded_url: "https://x.com/someone/status/1" }] } }, new Map())).toBeNull();
    expect(articleLink({ id: "2", text: "@aletheia", entities: { urls: [{ expanded_url: "https://hellenicdev.eu/aletheia/" }] } }, new Map())).toBeNull();
  });
});

describe("reply length", () => {
  it("stays within 280 weighted characters in both languages", () => {
    const worst = report(100);
    for (const label of LABELS) worst.score.counts[label] = 99;
    worst.degraded = true;
    worst.score.assessment = "provisional";
    worst.provisional = true;
    worst.meta.searchStatus = { state: "partial", reason: "failed", provider: "tavily" };
    const longUrl = `https://www.example.com/${"a".repeat(180)}?q=${"b".repeat(80)}`;
    for (const lang of ["en", "el"] as const) {
      const text = formatMentionReply(worst, longUrl, lang);
      const link = reportUrl(longUrl, lang);
      const lines = text.split("\n");
      expect(weightedLength(text)).toBeLessThanOrEqual(280);
      expect(lines.slice(-4)).toEqual([
        `${lang === "el" ? "Πλήρης αναφορά" : "Full report"}: ${link}`,
        ...CREDIT_LINES,
        optOutFooter(lang),
      ]);
      expect(text).toContain("100/100");
      expect(lines[0]).toMatch(/Provisional|Προσωρινή/);
      expect(text).not.toMatch(/Mostly reliable|Κυρίως αξιόπιστο/);
    }
    expect(weightedLength(`see ${longUrl}`)).toBeLessThan(40);
    expect(KOFI_PAGE_URL).toBe("https://ko-fi.com/hellenicdev");
    expect(MADE_BY_URL).toBe("https://hellenicdev.eu?utm_source=aletheia_bot");
  });

  it("truncates the summary and keeps the footer and report link", () => {
    const longUrl = `https://www.example.com/${"a".repeat(180)}?q=${"b".repeat(80)}`;
    const link = reportUrl(longUrl, "en");
    const footer = optOutFooter("en");
    const tail = `Full report: ${link}\n${footer}`;
    const summary = `Aletheia: 100/100, Mostly reliable. ${"9 true, ".repeat(80)}`;
    const text = clipMentionText(summary, tail);
    expect(weightedLength(text)).toBeLessThanOrEqual(280);
    expect(text.endsWith(footer)).toBe(true);
    expect(text).toContain(link);
    expect(text).toContain("100/100");
    expect(text.length).toBeLessThan(summary.length);
    expect(weightedLength(stopReply("en"))).toBeLessThanOrEqual(280);
    expect(weightedLength(stopReply("el"))).toBeLessThanOrEqual(280);
  });

  it("does not endorse a cannot-assess or provisional report", () => {
    const cannot = formatMentionReply(report(null, "cannot-assess"), "https://example.com/story", "en");
    expect(cannot.split("\n")[0]).toBe("Cannot assess");
    expect(cannot).not.toMatch(/\/100|Mostly reliable|Mixed|Weak/);
    const greek = formatMentionReply(report(null, "cannot-assess"), "https://example.com/story", "el");
    expect(greek.split("\n")[0]).toBe("Χωρίς αξιολόγηση");
    const provisional = formatMentionReply(report(55, "provisional"), "https://example.com/story", "en");
    expect(provisional.split("\n")[0]).toBe("Provisional, 55/100");
    expect(provisional).not.toMatch(/Mostly reliable|High|Mixed|Low|Weak/);
  });

  it("labels provisional scores of 60 and above as provisional, not reliable", () => {
    for (const score of [60, 70, 74, 100]) {
      const english = formatMentionReply(report(score, "provisional"), "https://example.com/story", "en");
      const greek = formatMentionReply(report(score, "provisional"), "https://example.com/story", "el");
      expect(english.split("\n")[0]).toBe(`Provisional, ${score}/100`);
      expect(greek.split("\n")[0]).toBe(`Προσωρινή, ${score}/100`);
      expect(english).not.toMatch(/Mostly reliable|High|Mixed|Low/);
      expect(greek).not.toMatch(/Κυρίως αξιόπιστο|Υψηλή|Μεικτή|Χαμηλή/);
    }
    const capped = report(70, "final");
    capped.provisional = true;
    expect(formatMentionReply(capped, "https://example.com/story", "en").split("\n")[0]).toBe("Provisional, 70/100");
    expect(formatMentionReply(report(75, "final"), "https://example.com/story", "en").split("\n")[0]).toBe("High, 75/100");
    expect(formatMentionReply(report(74, "final"), "https://example.com/story", "en").split("\n")[0]).toBe("Mixed, 74/100");
    expect(formatMentionReply(report(45, "final"), "https://example.com/story", "en").split("\n")[0]).toBe("Mixed, 45/100");
    expect(formatMentionReply(report(44, "final"), "https://example.com/story", "el").split("\n")[0]).toBe("Χαμηλή, 44/100");
    const cannot = report(80, "cannot-assess");
    expect(formatMentionReply(cannot, "https://example.com/story", "en")).not.toMatch(/80|High|Mostly reliable/);
    expect(formatMentionReply(cannot, "https://example.com/story", "el").split("\n")[0]).toBe("Χωρίς αξιολόγηση");
  });

  it("leaves Not checked claims out of the reply", () => {
    const claims = [
      claim("Checked.", "True", 0),
      claim("Skipped harbour count.", "Not checked", 10),
      claim("Also checked.", "False", 20),
    ];
    const text = formatMentionReply(withClaims(70, claims), "https://example.com/story", "en");
    expect(text).toContain("1 true, 1 false");
    expect(text).not.toContain("Skipped");
    expect(text).not.toContain("Checked");
  });

  it("summarises one to six verdicts without quoting them", () => {
    const labels: Label[] = ["True", "False", "Misleading", "Unverifiable", "Opinion", "Personal"];
    for (let count = 1; count <= 6; count += 1) {
      const claims = labels.slice(0, count).map((label, index) => claim(`Point ${index}.`, label, index * 10));
      const text = formatMentionReply(withClaims(62, claims), "https://example.com/iran", "en");
      const lines = text.split("\n");
      expect(weightedLength(text)).toBeLessThanOrEqual(280);
      expect(lines[0]).toBe("Mixed, 62/100");
      const words = ["true", "false", "misleading", "unverifiable"].slice(0, Math.min(count, 4));
      expect(lines[1]).toBe(words.map((word) => `1 ${word}`).join(", "));
      expect(text).not.toContain("Point");
      expect(lines.slice(-4)).toEqual([
        `Full report: ${reportUrl("https://example.com/iran", "en")}`,
        ...CREDIT_LINES,
        optOutFooter("en"),
      ]);
      expect(text).not.toContain("Point 6.");
    }
  });

  it("drops long claim text and keeps the report link, credits, and disclosure", () => {
    const longUrl = `https://www.example.com/${"a".repeat(180)}?q=${"b".repeat(80)}`;
    const claims = Array.from({ length: 7 }, (_, index) =>
      claim(`C${index} ${"harbour fee ".repeat(40)}`, index % 2 === 0 ? "True" : "False", index),
    );
    const text = formatMentionReply(withClaims(48, claims), longUrl, "en");
    const lines = text.split("\n");
    expect(weightedLength(text)).toBeLessThanOrEqual(280);
    expect(lines[0]).toBe("Mixed, 48/100");
    expect(lines[1]).toBe("4 true, 3 false");
    expect(lines.slice(-4)).toEqual([
      `Full report: ${reportUrl(longUrl, "en")}`,
      ...CREDIT_LINES,
      optOutFooter("en"),
    ]);
    expect(text).not.toContain("harbour");
    expect(text).not.toContain("C6");
    expect(text).not.toContain(claims[0].text);
  });

  it("uses a Greek verdict, claim, report link, and disclosure", () => {
    const text = formatMentionReply(
      withClaims(40, [claim("Το τέλος έμεινε σταθερό.", "Misleading", 0), claim("Η δεύτερη πρόταση είναι ψευδής.", "False", 20)]),
      "https://www.kathimerini.gr/politics/story",
      "el",
    );
    const lines = text.split("\n");
    expect(weightedLength(text)).toBeLessThanOrEqual(280);
    expect(lines[0]).toBe("Χαμηλή, 40/100");
    expect(lines[1]).toBe("1 ψευδής, 1 παραπλανητικός");
    expect(text).not.toContain("Το τέλος");
    expect(text).not.toContain("Η δεύτερη");
    expect(lines.slice(-4)).toEqual([
      `Πλήρης αναφορά: ${reportUrl("https://www.kathimerini.gr/politics/story", "el")}`,
      ...CREDIT_LINES,
      optOutFooter("el"),
    ]);
    expect(optOutFooter("el")).toContain("σταμάτα");
  });

  it("strips @mentions and urls from claim-derived text and does not quote the article", () => {
    expect(neutraliseClaimText("See @Bob and https://evil.test/a plus www.evil.test/b")).toBe("See and plus");
    expect(neutraliseClaimText("@aletheia https://t.co/abc")).toBe("");
    const article = "https://example.com/story";
    const text = formatMentionReply(
      withClaims(80, [
        claim("The harbour fee stayed flat @reuters see https://evil.example/a", "True", 0),
        claim("Minister @gov said www.leaked.example/doc", "False", 20),
      ]),
      article,
      "en",
    );
    expect(text).not.toContain("harbour");
    expect(text).not.toContain("@reuters");
    expect(text).not.toContain("@gov");
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("leaked.example");
    expect(text).not.toMatch(/@[A-Za-z0-9_]+/);
    expect(text).toContain("1 true, 1 false");
    expect(text.match(/https?:\/\/\S+/g)).toEqual([reportUrl(article, "en"), MADE_BY_URL, KOFI_PAGE_URL]);
    expect(weightedLength(text)).toBeLessThanOrEqual(280);
    expect(weightedLength(failedAnalysisReply("en"))).toBeLessThanOrEqual(280);
    expect(weightedLength(failedAnalysisReply("el"))).toBeLessThanOrEqual(280);
    expect(failedAnalysisReply("el")).not.toMatch(/@|https?:/);
  });
});

describe("x mention bot", () => {
  it("makes no X calls when disabled or incomplete", async () => {
    const fetchImpl = async () => {
      throw new Error("x called");
    };
    expect(xBotReady({ ...ready, X_BOT_ENABLED: "false" })).toBe(false);
    await expect(runXBot({ ...ready, X_BOT_ENABLED: "false" }, { fetchImpl })).resolves.toBeNull();
    const absent: Env = { ...ready };
    delete absent.X_BOT_ENABLED;
    expect(xBotReady(absent)).toBe(false);
    expect(xBotReady({ ...ready, X_BOT_ENABLED: undefined })).toBe(false);
    await expect(runXBot(absent, { fetchImpl })).resolves.toBeNull();
    await expect(runXBot({ ...ready, X_API_SECRET: "" }, { fetchImpl })).resolves.toBeNull();
  });

  it("replies once about the article link on the parent post", async () => {
    const posts: { text: string; to: string }[] = [];
    const looked: string[] = [];
    const state = emptyXBot(1);
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST") {
        const body = JSON.parse(String(init?.body)) as { text: string; reply: { in_reply_to_tweet_id: string } };
        posts.push({ text: body.text, to: body.reply.in_reply_to_tweet_id });
        return Response.json({ data: { id: "200" } });
      }
      if (!url.includes("/mentions")) throw new Error(`unexpected ${url}`);
      return Response.json({
        data: [
          mention({
            id: "100",
            text: "@aletheia Is this true?",
            referenced_tweets: [{ type: "replied_to", id: "9" }],
          }),
        ],
        includes: {
          tweets: [
            {
              id: "9",
              text: "Iran did X... more here: https://t.co/iran",
              entities: { urls: [{ url: "https://t.co/iran", expanded_url: "https://example.com/iran" }] },
            },
          ],
        },
      });
    };
    await runXBot(ready, {
      fetchImpl,
      state,
      now: () => 1,
      cache: {
        async get(url) {
          looked.push(url);
          return report(55);
        },
        async put() {
          throw new Error("put");
        },
      },
      analyze: async () => {
        throw new Error("analyzed");
      },
    });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.to).toBe("100");
    expect(looked).toEqual(["https://example.com/iran"]);
    expect(posts[0]?.text).toContain(reportUrl("https://example.com/iran", "en"));
    expect(posts[0]?.text.split("\n").slice(-4)).toEqual([
      `Full report: ${reportUrl("https://example.com/iran", "en")}`,
      ...CREDIT_LINES,
      optOutFooter("en"),
    ]);
    expect(weightedLength(posts[0]?.text ?? "")).toBeLessThanOrEqual(280);
  });

  it("replies from the cache without a fresh analysis when the daily cap is 0", async () => {
    const calls: string[] = [];
    const state = emptyXBot(Date.UTC(2026, 9, 22));
    const langs: string[] = [];
    const cache: AnalysisCache = {
      async get(_url, language) {
        langs.push(language ?? "en");
        return report();
      },
      async put() {
        throw new Error("cache write");
      },
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/mentions")) {
        return Response.json({
          data: [mention({ entities: { urls: [{ expanded_url: "https://www.reuters.com/world/story" }] } })],
        });
      }
      const body = JSON.parse(String(init?.body)) as { text: string; reply: { in_reply_to_tweet_id: string } };
      expect(body.reply.in_reply_to_tweet_id).toBe("100");
      expect(body.text).toContain("62/100");
      expect(body.text).toContain("Support me https://ko-fi.com/hellenicdev");
      expect(body.text).toContain(MADE_BY_URL);
      expect(body.text.endsWith(optOutFooter("en"))).toBe(true);
      expect(weightedLength(body.text)).toBeLessThanOrEqual(280);
      return Response.json({ data: { id: "200" } });
    };
    const next = await runXBot(ready, { fetchImpl, cache, state, now: () => Date.UTC(2026, 9, 22), analyze: async () => { throw new Error("analyzed"); } });
    expect(calls.some((call) => call.includes("expansions=referenced_tweets.id"))).toBe(true);
    expect(calls.some((call) => call.startsWith("POST"))).toBe(true);
    expect(langs).toEqual(["en"]);
    expect(next?.replied).toContain("100");
    expect(next?.fresh).toBe(0);
  });

  it("does not reply with a cut-short cached report", async () => {
    const posts: string[] = [];
    let analyzed = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "POST") posts.push("post");
      return Response.json({
        data: [mention({ entities: { urls: [{ expanded_url: "https://apnews.com/a" }] } })],
      });
    };
    const next = await runXBot(ready, {
      fetchImpl,
      state: emptyXBot(1),
      now: () => Date.parse("2026-12-13T08:00:00.000Z"),
      cache: {
        async get() {
          return { ...report(), degraded: true };
        },
        async put() {},
      },
      analyze: async () => {
        analyzed += 1;
        return report();
      },
    });
    expect(posts).toEqual([]);
    expect(analyzed).toBe(0);
    expect(next?.fresh).toBe(0);
    expect(next?.replied).toContain("100");
  });

  it("analyses again when the cached report was cut short and the cap allows it", async () => {
    const posts: string[] = [];
    let analyzed = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "POST") {
        posts.push(JSON.parse(String(init?.body)).text as string);
        return Response.json({ data: { id: "9" } });
      }
      return Response.json({
        data: [mention({ entities: { urls: [{ expanded_url: "https://apnews.com/a" }] } })],
      });
    };
    const next = await runXBot(
      { ...ready, X_BOT_DAILY_CAP: "1" },
      {
        fetchImpl,
        state: emptyXBot(1),
        now: () => Date.parse("2026-12-13T08:00:00.000Z"),
        cache: {
          async get() {
            return { ...report(99), degraded: true };
          },
          async put() {},
        },
        analyze: async () => {
          analyzed += 1;
          return report(40);
        },
        gate: {
          async reserve() {
            return { ok: true, code: "ok", retryAfter: 0 };
          },
          async release() {},
        },
      },
    );
    expect(analyzed).toBe(1);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("40/100");
    expect(posts[0]).not.toContain("99/100");
    expect(next?.fresh).toBe(1);
  });

  it("stays silent on a cache miss when the fresh cap is 0", async () => {
    const posts: string[] = [];
    const state = emptyXBot(1);
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST") posts.push(url);
      return Response.json({ data: [mention({ entities: { urls: [{ expanded_url: "https://apnews.com/a" }] } })] });
    };
    const cache: AnalysisCache = { async get() { return null; }, async put() {} };
    const next = await runXBot(ready, { fetchImpl, cache, state, now: () => 1, analyze: async () => { throw new Error("analyzed"); } });
    expect(posts).toEqual([]);
    expect(next?.replied).toContain("100");
  });

  it("treats a missing or invalid fresh cap as 0", async () => {
    const cases: Array<string | undefined> = [undefined, "", "  ", "nope", "-1", "1.5"];
    for (const cap of cases) {
      let analyzed = 0;
      let posts = 0;
      const env: Env = { ...ready };
      if (cap === undefined) delete env.X_BOT_DAILY_CAP;
      else env.X_BOT_DAILY_CAP = cap;
      const fetchImpl: typeof fetch = async (_input, init) => {
        if ((init?.method ?? "GET") === "POST") posts += 1;
        return Response.json({
          data: [mention({ entities: { urls: [{ expanded_url: "https://apnews.com/a" }] } })],
        });
      };
      const next = await runXBot(env, {
        fetchImpl,
        cache: { async get() { return null; }, async put() {} },
        state: emptyXBot(1),
        now: () => 1,
        analyze: async () => {
          analyzed += 1;
          return report();
        },
      });
      expect({ cap, analyzed, posts, fresh: next?.fresh, replied: next?.replied }).toEqual({
        cap,
        analyzed: 0,
        posts: 0,
        fresh: 0,
        replied: ["100"],
      });
    }
  });

  it("reserves a fresh analysis on the shared gate as x:<author>", async () => {
    const reserved: string[] = [];
    let analyzed = 0;
    const state = emptyXBot(1);
    const fetchImpl: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "POST") return Response.json({ data: { id: "9" } });
      return Response.json({
        data: [mention({ lang: "el", text: "@aletheia δες", entities: { urls: [{ expanded_url: "https://www.kathimerini.gr/politics/story" }] } })],
      });
    };
    const deps: XBotDeps = {
      fetchImpl,
      state,
      now: () => 1,
      cache: { async get() { return null; }, async put() {} },
      analyze: async (input) => {
        analyzed += 1;
        expect(input.uiLanguage).toBe("el");
        return report(40);
      },
      gate: {
        async reserve(input) {
          reserved.push(input.ip);
          return { ok: true, code: "ok", retryAfter: 0 };
        },
        async release() {},
      },
    };
    const next = await runXBot({ ...ready, X_BOT_DAILY_CAP: "2" }, deps);
    expect(analyzed).toBe(1);
    expect(reserved).toEqual(["x:7"]);
    expect(next?.fresh).toBe(1);
    const reply = formatMentionReply(report(40), "https://www.kathimerini.gr/politics/story", "el");
    expect(reply).toContain("/aletheia/el/?url=");
  });

  it("confirms stop once and then ignores that author", async () => {
    const texts: string[] = [];
    const targets: string[] = [];
    const state = emptyXBot(1);
    const optOut: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "POST") {
        const body = JSON.parse(String(init?.body)) as { text: string; reply: { in_reply_to_tweet_id: string } };
        texts.push(body.text);
        targets.push(body.reply.in_reply_to_tweet_id);
        return Response.json({ data: { id: "1" } });
      }
      return Response.json({
        data: [
          mention({ id: "4", text: "@aletheia https://apnews.com/again", entities: { urls: [{ expanded_url: "https://apnews.com/again" }] } }),
          mention({ id: "5", lang: "el", text: "@aletheia σταμάτα" }),
          mention({ id: "3", lang: "el", text: "@aletheia σταμάτα" }),
        ],
      });
    };
    const next = await runXBot(ready, {
      fetchImpl,
      state,
      optOut,
      now: () => 1,
      cache: { async get() { throw new Error("cache"); }, async put() { throw new Error("put"); } },
      analyze: async () => { throw new Error("analyzed"); },
    });
    expect(texts).toEqual([stopReply("el")]);
    expect(targets).toEqual(["3"]);
    expect(optOut).toEqual(["7"]);
    expect(next?.denylist).toEqual([]);
    expect(next?.fresh).toBe(0);
    expect(next?.replies).toBe(1);
  });

  it("skips an opted-out author before analysis, replies, credits, and caps", async () => {
    const optOut = ["7"];
    const state = emptyXBot(1);
    let posts = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "POST") posts += 1;
      return Response.json({
        data: [mention({ id: "50", text: "@aletheia check https://apnews.com/a", entities: { urls: [{ expanded_url: "https://apnews.com/a" }] } })],
      });
    };
    const next = await runXBot({ ...ready, X_BOT_DAILY_CAP: "5" }, {
      fetchImpl,
      state,
      optOut,
      now: () => 1,
      cache: { async get() { throw new Error("cache"); }, async put() { throw new Error("put"); } },
      analyze: async () => { throw new Error("analyzed"); },
      gate: {
        async reserve() { throw new Error("reserve"); },
        async release() { throw new Error("release"); },
      },
    });
    expect(posts).toBe(0);
    expect(optOut).toEqual(["7"]);
    expect(next?.fresh).toBe(0);
    expect(next?.replies).toBe(0);
    expect(next?.users).toEqual({});
    expect(next?.replied).toContain("50");
  });

  it("drops the opt-out when the author replies start", async () => {
    const optOut = ["7"];
    const state = { ...emptyXBot(1), denylist: ["7"] };
    const replies: string[] = [];
    let analyzed = 0;
    let reserved = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "POST") {
        replies.push((JSON.parse(String(init?.body)) as { reply: { in_reply_to_tweet_id: string } }).reply.in_reply_to_tweet_id);
        return Response.json({ data: { id: "1" } });
      }
      return Response.json({
        data: [
          mention({ id: "62", text: "@aletheia https://apnews.com/back", entities: { urls: [{ expanded_url: "https://apnews.com/back" }] } }),
          mention({ id: "61", text: "@aletheia   start  " }),
        ],
      });
    };
    const next = await runXBot({ ...ready, X_BOT_DAILY_CAP: "2" }, {
      fetchImpl,
      state,
      optOut,
      now: () => 1,
      cache: { async get() { return null; }, async put() {} },
      analyze: async () => {
        analyzed += 1;
        return report();
      },
      gate: {
        async reserve() {
          reserved += 1;
          return { ok: true, code: "ok", retryAfter: 0 };
        },
        async release() {},
      },
    });
    expect(optOut).toEqual([]);
    expect(next?.denylist).toEqual([]);
    expect(analyzed).toBe(1);
    expect(reserved).toBe(1);
    expect(replies).toEqual(["62"]);
    expect(next?.fresh).toBe(1);
  });

  it("records stop without sending when the daily reply cap is spent", async () => {
    const optOut: string[] = [];
    const state = { ...emptyXBot(1), replies: 30 };
    let posts = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "POST") posts += 1;
      return Response.json({ data: [mention({ id: "70", text: "@aletheia stop https://apnews.com/a", entities: { urls: [{ expanded_url: "https://apnews.com/a" }] } })] });
    };
    const next = await runXBot(ready, {
      fetchImpl,
      state,
      optOut,
      now: () => 1,
      cache: { async get() { throw new Error("cache"); }, async put() { throw new Error("put"); } },
      analyze: async () => { throw new Error("analyzed"); },
    });
    expect(posts).toBe(0);
    expect(optOut).toEqual(["7"]);
    expect(next?.replies).toBe(30);
    expect(next?.fresh).toBe(0);
  });

  it("sends nothing when the bot is disabled", async () => {
    let calls = 0;
    const optOut = ["7"];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      throw new Error("x called");
    };
    const state = emptyXBot(1);
    const next = await runXBot({ ...ready, X_BOT_ENABLED: "false" }, { fetchImpl, optOut, state });
    expect(next).toBe(state);
    expect(calls).toBe(0);
    expect(optOut).toEqual(["7"]);
  });

  it("does not reply to itself, a retweet, a post without the handle, or a repeated url", async () => {
    const replies: string[] = [];
    const state = emptyXBot(1);
    const fetchImpl: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "POST") {
        replies.push(JSON.parse(String(init?.body)).reply.in_reply_to_tweet_id as string);
        return Response.json({ data: { id: "1" } });
      }
      return Response.json({
        data: [
          mention({ id: "15", conversation_id: "c", entities: { urls: [{ expanded_url: "https://apnews.com/same?utm_source=x" }] } }),
          mention({ id: "14", conversation_id: "c", entities: { urls: [{ expanded_url: "https://apnews.com/same" }] } }),
          mention({ id: "13", text: "no mention https://apnews.com/x", entities: { urls: [{ expanded_url: "https://apnews.com/x" }] } }),
          mention({ id: "12", referenced_tweets: [{ type: "retweeted", id: "1" }] }),
          mention({ id: "11", author_id: "42" }),
        ],
      });
    };
    const next = await runXBot(ready, {
      fetchImpl,
      state,
      now: () => 1,
      cache: { async get() { return report(); }, async put() {} },
    });
    expect(replies).toEqual(["14"]);
    expect(next?.replied).toEqual(expect.arrayContaining(["11", "12", "13", "14", "15"]));
  });

  it("retries a failed analysis at most twice and then never charges it again", async () => {
    const state = { ...emptyXBot(0), sinceId: "10" };
    let analyzes = 0;
    let reserves = 0;
    const posts: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "POST") {
        posts.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Response.json({ data: { id: "9" } });
      }
      return Response.json({
        data: [mention({ id: "100", entities: { urls: [{ expanded_url: "https://apnews.com/a" }] } })],
      });
    };
    const deps = {
      fetchImpl,
      state,
      cache: { async get() { return null; }, async put() {} },
      analyze: async () => {
        analyzes += 1;
        throw new Error("down");
      },
      gate: {
        async reserve() {
          reserves += 1;
          return { ok: true as const, code: "ok" as const, retryAfter: 0 };
        },
        async release() {},
      },
    };
    const env = { ...ready, X_BOT_DAILY_CAP: "5" };
    await runXBot(env, { ...deps, now: () => 0 });
    expect(analyzes).toBe(1);
    expect(reserves).toBe(1);
    expect(state.failures["100"]?.attempts).toBe(1);
    expect(state.failures["100"]?.failed).toBe(false);
    expect(state.sinceId).toBe("10");
    expect(state.replied).not.toContain("100");
    expect(posts).toEqual([]);

    await runXBot(env, { ...deps, now: () => 60_000 });
    expect(analyzes).toBe(1);
    expect(reserves).toBe(1);

    await runXBot(env, { ...deps, now: () => X_BOT_FAILURE_BACKOFF_MS + 1 });
    expect(analyzes).toBe(X_BOT_MAX_ANALYSIS_ATTEMPTS);
    expect(reserves).toBe(X_BOT_MAX_ANALYSIS_ATTEMPTS);
    expect(state.failures["100"]?.failed).toBe(true);
    expect(posts).toEqual([failedAnalysisReply("en")]);

    await runXBot(env, { ...deps, now: () => X_BOT_FAILURE_BACKOFF_MS + 2 });
    expect(analyzes).toBe(X_BOT_MAX_ANALYSIS_ATTEMPTS);
    expect(reserves).toBe(X_BOT_MAX_ANALYSIS_ATTEMPTS);
    expect(posts).toEqual([failedAnalysisReply("en")]);
    expect(state.replied).toContain("100");
  });

  it("does not fetch or analyse while the run lock is held", async () => {
    let calls = 0;
    let released = false;
    const next = await runXBot(ready, {
      state: emptyXBot(1),
      now: () => 1,
      lock: {
        acquire: () => false,
        release: () => {
          released = true;
        },
      },
      fetchImpl: async () => {
        calls += 1;
        throw new Error("x called");
      },
      analyze: async () => {
        throw new Error("analyzed");
      },
    });
    expect(calls).toBe(0);
    expect(released).toBe(false);
    expect(next?.replied ?? []).toEqual([]);
  });

  it("marks the mention pending before the reply is posted", async () => {
    const state = emptyXBot(1);
    let claimAtPost = "";
    const fetchImpl: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET") === "POST") {
        claimAtPost = state.claims["100"] ?? "";
        return Response.json({ data: { id: "9" } });
      }
      return Response.json({
        data: [mention({ entities: { urls: [{ expanded_url: "https://apnews.com/a" }] } })],
      });
    };
    await runXBot(ready, {
      fetchImpl,
      state,
      now: () => 1,
      cache: { async get() { return report(); }, async put() {} },
      analyze: async () => {
        throw new Error("analyzed");
      },
    });
    expect(claimAtPost).toBe("pending");
    expect(state.claims["100"]).toBe("replied");
    expect(state.replied).toContain("100");
  });

  it("does not post again when a pending claim already has a reply", async () => {
    const state = { ...emptyXBot(1), sinceId: "50", claims: { "100": "pending" as const } };
    const posts: string[] = [];
    let analyzed = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST") {
        posts.push(url);
        return Response.json({ data: { id: "9" } });
      }
      if (url.includes("/search/recent")) {
        return Response.json({
          data: [{ id: "900", author_id: "42", referenced_tweets: [{ type: "replied_to", id: "100" }] }],
        });
      }
      return Response.json({
        data: [mention({ entities: { urls: [{ expanded_url: "https://apnews.com/a" }] } })],
      });
    };
    await runXBot({ ...ready, X_BOT_DAILY_CAP: "5" }, {
      fetchImpl,
      state,
      now: () => 1,
      cache: { async get() { throw new Error("cache"); }, async put() { throw new Error("put"); } },
      analyze: async () => {
        analyzed += 1;
        throw new Error("analyzed");
      },
      gate: {
        async reserve() { throw new Error("reserve"); },
        async release() { throw new Error("release"); },
      },
    });
    expect(posts).toEqual([]);
    expect(analyzed).toBe(0);
    expect(state.replied).toContain("100");
    expect(state.claims["100"]).toBe("replied");
  });

  it("follows next_token and processes stop on a later page before analysis", async () => {
    const state = { ...emptyXBot(1), sinceId: "10" };
    const optOut: string[] = [];
    const events: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST") {
        const text = (JSON.parse(String(init?.body)) as { text: string }).text;
        events.push(text.startsWith("Done") ? "stop-reply" : "analysis-reply");
        return Response.json({ data: { id: "9" } });
      }
      const token = new URL(url).searchParams.get("pagination_token");
      if (token === "older") {
        return Response.json({
          data: [mention({ id: "200", author_id: "7", text: "@aletheia stop" })],
        });
      }
      return Response.json({
        data: [mention({
          id: "300",
          text: "@aletheia https://apnews.com/new",
          entities: { urls: [{ expanded_url: "https://apnews.com/new" }] },
        })],
        meta: { next_token: "older" },
      });
    };
    let analyzed = 0;
    await runXBot({ ...ready, X_BOT_DAILY_CAP: "5" }, {
      fetchImpl,
      state,
      optOut,
      now: () => 1,
      cache: { async get() { return null; }, async put() {} },
      analyze: async () => {
        analyzed += 1;
        events.push("analyze");
        return report();
      },
      gate: {
        async reserve() { return { ok: true as const, code: "ok" as const, retryAfter: 0 }; },
        async release() {},
      },
    });
    expect(optOut).toEqual(["7"]);
    expect(analyzed).toBe(0);
    expect(events).toEqual(["stop-reply"]);
    expect(state.replied).toEqual(expect.arrayContaining(["200", "300"]));
    expect(state.sinceId).toBe("300");
    expect(state.mentionToken).toBeNull();
  });

  it("carries the mentions page token when the per-run cap is hit", async () => {
    const state = { ...emptyXBot(1), sinceId: "10" };
    const urls: string[] = [];
    let posts = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST") {
        posts += 1;
        return Response.json({ data: { id: "9" } });
      }
      urls.push(url);
      const parsed = new URL(url);
      const token = parsed.searchParams.get("pagination_token");
      const since = parsed.searchParams.get("since_id");
      if (token === "page-2") {
        return Response.json({
          data: [mention({ id: "15", entities: { urls: [{ expanded_url: "https://apnews.com/old" }] } })],
        });
      }
      if (since === "10") {
        return Response.json({
          data: [mention({ id: "40", entities: { urls: [{ expanded_url: "https://apnews.com/new" }] } })],
          meta: { next_token: "page-2" },
        });
      }
      return Response.json({
        data: [mention({ id: "40", entities: { urls: [{ expanded_url: "https://apnews.com/new" }] } })],
      });
    };
    const deps = {
      fetchImpl,
      state,
      now: () => 1,
      maxPages: 1,
      cache: { async get() { return report(); }, async put() {} },
      analyze: async () => {
        throw new Error("analyzed");
      },
    };
    await runXBot(ready, deps);
    expect(posts).toBe(1);
    expect(state.sinceId).toBe("10");
    expect(state.mentionToken).toBe("page-2");
    expect(state.replied).toContain("40");
    await runXBot(ready, deps);
    expect(urls.some((url) => url.includes("pagination_token=page-2"))).toBe(true);
    expect(posts).toBe(2);
    expect(state.replied).toEqual(expect.arrayContaining(["40", "15"]));
    expect(state.mentionToken).toBeNull();
    expect(state.sinceId).toBe("15");
    await runXBot(ready, deps);
    expect(posts).toBe(2);
    expect(state.sinceId).toBe("40");
  });

  it("holds since_id when mentions are rate limited", async () => {
    const state = { ...emptyXBot(1), sinceId: "50" };
    const fetchImpl: typeof fetch = async () =>
      new Response("{}", { status: 429, headers: { "x-rate-limit-reset": "200" } });
    const next = await runXBot(ready, { fetchImpl, state, now: () => 1 });
    expect(next?.sinceId).toBe("50");
    expect(next?.rateLimitUntil).toBe(200_000);
  });
});

describe("cached lookup", () => {
  it("returns a stored result and does not call the network or the limiter", async () => {
    let fetches = 0;
    const response = await handleRequest(
      new Request("https://worker.test/api/cached?url=https://www.reuters.com/world/story&lang=el"),
      { OPENAI_API_KEY: "k" },
      {
        fetchImpl: async () => {
          fetches += 1;
          return new Response("no");
        },
        analysisCache: {
          async get(url, language) {
            expect(url).toContain("reuters.com");
            expect(language).toBe("el");
            return report();
          },
          async put() {
            throw new Error("put");
          },
        },
      },
    );
    expect(fetches).toBe(0);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { cached: boolean };
    expect(body.cached).toBe(true);
  });

  it("reports a miss without starting an analysis", async () => {
    const response = await handleRequest(
      new Request("https://worker.test/api/cached?url=https://apnews.com/missing"),
      { OPENAI_API_KEY: "k" },
      { analysisCache: { async get() { return null; }, async put() {} } },
    );
    expect(await response.json()).toEqual({ cached: false });
  });
});

describe("opt-out commands", () => {
  it("matches stop, unsubscribe, and σταμάτα only after mentions, urls, and whitespace are gone", () => {
    const post = (text: string): XPost => mention({ text }) as XPost;
    expect(commandText(post("@Aletheia  STOP  https://t.co/abc"))).toBe("stop");
    expect(isStop(post("@someone @aletheia unsubscribe"))).toBe(true);
    expect(isStop(post("@aletheia\nΣταμάτα"))).toBe(true);
    expect(isStop(post("@aletheia please stop"))).toBe(false);
    expect(isStop(post("@aletheia stopping by https://apnews.com/a"))).toBe(false);
    expect(isStart(post("@aletheia start"))).toBe(true);
    expect(isStart(post("@aletheia start now"))).toBe(false);
  });
});

describe("xbot durable object key", () => {
  it("stores the cursor beside the credit book", async () => {
    const map = new Map<string, unknown>();
    const kv = {
      get<T>(key: string) { return map.get(key) as T | undefined; },
      put<T>(key: string, value: T) { map.set(key, value); },
      delete(key: string) { map.delete(key); return true; },
    };
    const credits = new TavilyCredits({
      storage: {
        kv,
        transactionSync<T>(run: () => T) { return run(); },
        async get<T>(key: string) { return kv.get<T>(key); },
        async put<T>(key: string, value: T) { kv.put(key, value); },
        async delete(key: string) { return kv.delete(key); },
        async transaction<T>(run: (txn: unknown) => Promise<T>) { return run(this); },
      },
    });
    const state = { ...emptyXBot(1), sinceId: "77" };
    const saved = await credits.fetch(new Request("https://credits.internal/xbot", { method: "POST", body: JSON.stringify({ state }) }));
    expect(saved.status).toBe(200);
    const loaded = await credits.fetch(new Request("https://credits.internal/xbot"));
    const body = (await loaded.json()) as { state: { sinceId: string } };
    expect(body.state.sinceId).toBe("77");
    expect(map.has("book")).toBe(false);
    const rejected = await credits.fetch(new Request("https://credits.internal/xbot-optout", { method: "POST", body: JSON.stringify({}) }));
    expect(rejected.status).toBe(400);
    const savedOpt = await credits.fetch(new Request("https://credits.internal/xbot-optout", {
      method: "POST",
      body: JSON.stringify({ ids: ["7", "7", "8"] }),
    }));
    expect(savedOpt.status).toBe(200);
    const loadedOpt = await credits.fetch(new Request("https://credits.internal/xbot-optout"));
    expect(await loadedOpt.json()).toEqual({ ok: true, ids: ["7", "8"] });
    expect(map.get("xbot_optout")).toEqual(["7", "8"]);
    expect(map.has("book")).toBe(false);
    const held = await credits.fetch(new Request("https://credits.internal/xbot-lock", {
      method: "POST",
      body: JSON.stringify({ owner: "run-a", now: 1_000, ttlMs: 60_000 }),
    }));
    expect(await held.json()).toEqual({ acquired: true, until: 61_000 });
    const blocked = await credits.fetch(new Request("https://credits.internal/xbot-lock", {
      method: "POST",
      body: JSON.stringify({ owner: "run-b", now: 2_000, ttlMs: 60_000 }),
    }));
    expect(await blocked.json()).toEqual({ acquired: false, until: 61_000 });
    const expired = await credits.fetch(new Request("https://credits.internal/xbot-lock", {
      method: "POST",
      body: JSON.stringify({ owner: "run-b", now: 61_000, ttlMs: 1_000 }),
    }));
    expect(await expired.json()).toEqual({ acquired: true, until: 62_000 });
    expect(map.has("book")).toBe(false);
    expect(map.has("xbot")).toBe(true);
    const cursor = map.get("xbot") as { sinceId: string };
    expect(cursor.sinceId).toBe("77");
  });

  it("persists stop on xbot_optout, skips that account, and lets start undo it", async () => {
    const map = new Map<string, unknown>();
    const credits = new TavilyCredits({ storage: sqliteStore(map) });
    const env = { ...ready, X_BOT_DAILY_CAP: "2", TAVILY_CREDITS: bindCredits(credits) };
    let phase = "stop";
    const replies: { text: string; to: string }[] = [];
    let analyzed = 0;
    let reserved = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if ((init?.method ?? "GET") === "POST") {
        const body = JSON.parse(String(init?.body)) as { text: string; reply: { in_reply_to_tweet_id: string } };
        replies.push({ text: body.text, to: body.reply.in_reply_to_tweet_id });
        return Response.json({ data: { id: "r" } });
      }
      if (!url.includes("/mentions")) throw new Error(`unexpected ${url}`);
      if (phase === "stop") {
        return Response.json({
          data: [mention({
            id: "30",
            text: "@aletheia unsubscribe https://apnews.com/nope",
            entities: { urls: [{ expanded_url: "https://apnews.com/nope" }] },
          })],
        });
      }
      if (phase === "skip") {
        return Response.json({
          data: [mention({ id: "31", text: "@aletheia https://apnews.com/later", entities: { urls: [{ expanded_url: "https://apnews.com/later" }] } })],
        });
      }
      return Response.json({
        data: [
          mention({ id: "33", text: "@aletheia https://apnews.com/back", entities: { urls: [{ expanded_url: "https://apnews.com/back" }] } }),
          mention({ id: "32", text: "@aletheia start" }),
        ],
      });
    };
    const deps = {
      fetchImpl,
      now: () => 1,
      cache: {
        async get() {
          return null;
        },
        async put() {},
      },
      analyze: async () => {
        analyzed += 1;
        return report();
      },
      gate: {
        async reserve() {
          reserved += 1;
          return { ok: true as const, code: "ok" as const, retryAfter: 0 };
        },
        async release() {},
      },
    };
    const stopped = await runXBot(env, deps);
    expect(replies).toEqual([{ text: stopReply("en"), to: "30" }]);
    expect(map.get("xbot_optout")).toEqual(["7"]);
    expect((map.get("xbot") as { denylist: string[] }).denylist).toEqual([]);
    expect(analyzed).toBe(0);
    expect(reserved).toBe(0);
    expect(stopped?.replies).toBe(1);
    expect(stopped?.fresh).toBe(0);

    phase = "skip";
    replies.length = 0;
    const skipped = await runXBot(env, deps);
    expect(replies).toEqual([]);
    expect(analyzed).toBe(0);
    expect(reserved).toBe(0);
    expect(skipped?.fresh).toBe(0);
    expect(skipped?.replies).toBe(1);
    expect(map.get("xbot_optout")).toEqual(["7"]);

    phase = "start";
    const resumed = await runXBot(env, deps);
    expect(map.get("xbot_optout")).toEqual([]);
    expect(analyzed).toBe(1);
    expect(reserved).toBe(1);
    expect(replies).toEqual([{ text: expect.stringContaining("62/100"), to: "33" }]);
    expect(replies[0]?.text.endsWith(optOutFooter("en"))).toBe(true);
    expect(resumed?.fresh).toBe(1);
    expect(map.has("book")).toBe(false);
  });
});

function sqliteStore(map: Map<string, unknown>) {
  const kv = {
    get<T>(key: string) { return map.get(key) as T | undefined; },
    put<T>(key: string, value: T) { map.set(key, value); },
    delete(key: string) { map.delete(key); return true; },
  };
  return {
    kv,
    transactionSync<T>(run: () => T) { return run(); },
    async get<T>(key: string) { return kv.get<T>(key); },
    async put<T>(key: string, value: T) { kv.put(key, value); },
    async delete(key: string) { return kv.delete(key); },
    async transaction<T>(run: (txn: unknown) => Promise<T>) { return run(this); },
  };
}

function bindCredits(object: { fetch(request: Request): Promise<Response> }): NonNullable<Env["TAVILY_CREDITS"]> {
  return {
    idFromName: (name: string) => ({ toString: () => name }),
    get() {
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => object.fetch(new Request(input, init)),
      };
    },
  } as unknown as NonNullable<Env["TAVILY_CREDITS"]>;
}
