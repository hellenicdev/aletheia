import { isRecord } from "../../shared/json";
import { encodeSseEvent } from "../../shared/sse";
import { LABELS, type EvidenceMode, type Label } from "../../shared/labels";
import type { AnalysisResult, ArticlePreview, SegmentResult, StageName } from "../../shared/types";
import {
  COMPLETE_REFRESH_COOLDOWN_MS,
  cacheApiAnalysisCache,
  isCompleteAnalysis,
  storeAnalysis,
  usableCachedAnalysis,
  type AnalysisCache,
} from "./analysisCache";
import { PIPELINE_VERSION } from "./version";
import { errorFields, logEvent } from "./log";
import { searchReport } from "./searchReport";
import { resolveConfig, type Env } from "./config";
import { corsHeaders, jsonResponse, originAllowed } from "./cors";
import { HttpError } from "./errors";
import { LIMITS, type RateState } from "./limits";
import { coalesceProbe, probeMemoFresh, probeUpstreams } from "./probe";
import { HEALTH_PROBE_HEADER, secretMatches } from "./secretMatch";
import { analyze, checkRemainingClaims, type AnalyzeInput } from "./pipeline";
import {
  bindDurableCaches,
  durableBindingsPresent,
  DurableRateGate,
  IpRateLimiter,
  PipelineCache,
  probeDurableObjects,
  TavilyCredits,
} from "./rateLimiter";
import {
  CreditDenied,
  MemoryRateGate,
  TAVILY_CREDITS_PER_CALL,
  TAVILY_DAILY_CREDITS,
  TAVILY_MONTHLY_CREDITS,
  clientLimitKey,
  rateLimitMessage,
  type CreditBalance,
  type CreditCharge,
  type RateDecision,
  type RateGate,
} from "./rateLimit";
import type { TavilySpend } from "./tavily";
import { resolveFetch } from "./runtime";
import { assertPublicHttpUrl } from "./ssrf";
import {
  analysisFailedMessage,
  analysisInterruptedMessage,
  analysisTimeoutMessage,
  refreshCooldownMessage,
} from "../../shared/messages";
import { runXBot } from "./xBot";

export { IpRateLimiter, PipelineCache, TavilyCredits };

export interface HandlerDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  rate?: RateState;
  /** Test hook. Production uses the analysis deadline. */
  deadlineMs?: number;
  /** Test hook. Production caps the segmentation call at the outbound fetch timeout. */
  segmentTimeoutMs?: number;
  /** Keeps the analysis alive after the response headers are sent. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Test hook. Production pings every 10 seconds, on its own timer. */
  pingMs?: number;
  /** Shared book. Tests pass one gate. Production uses the Durable Object gate. */
  gate?: RateGate;
  /** Test hook. Production uses the ANALYZE_IP binding (3 per 60 seconds). */
  ipLimit?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  /**
   * Same URL on this pipeline version. A finished report is kept for 24 hours.
   * An unfinished one is kept for a few minutes. A hit skips the per-IP quota.
   */
  analysisCache?: AnalysisCache;
}

const isolateRate: RateState = {
  buckets: new Map(),
  inFlight: { count: 0 },
};

export async function handleRequest(
  request: Request,
  env: Env,
  deps: HandlerDeps = {},
): Promise<Response> {
  let config;
  try {
    config = resolveConfig(env);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid worker configuration.";
    return jsonResponse({ error: message }, 500, new Headers());
  }

  const origin = request.headers.get("Origin");
  const cors = corsHeaders(origin, config.allowedOrigins);
  if (origin && !originAllowed(origin, config.allowedOrigins)) {
    return jsonResponse({ error: "Origin not allowed." }, 403, cors);
  }
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "") || "/";

  if (request.method === "GET" && path === "/api/health") {
    const search = searchReport(env);
    const base = {
      searchConfigured: config.searchConfigured,
      tavilyConfigured: search.tavily === "configured",
      firecrawlConfigured: search.firecrawl === "configured",
      model: config.llmModel,
      searchProvider: search.active,
      search,
      limiter: durableBindingsPresent(env) ? "durable-object" : "missing",
      bindings: {
        ipLimiter: Boolean(env.IP_LIMITER),
        tavilyCredits: Boolean(env.TAVILY_CREDITS),
        pipelineCache: Boolean(env.PIPELINE_CACHE),
      },
      pipelineVersion: PIPELINE_VERSION,
    };
    if (url.searchParams.get("probe") !== "1") {
      return jsonResponse({ ok: true, ...base }, 200, cors);
    }
    return handleHealthProbe(request, env, deps, cors, base);
  }

  if (request.method === "GET" && path === "/api/cached") {
    return cachedLookup(url, env, cors, deps);
  }

  if (path === "/api/analyze/remaining") {
    if (request.method !== "POST") return jsonResponse({ error: "Use POST." }, 405, cors);
    return handleRemaining(request, env, cors, deps);
  }

  if (path !== "/api/analyze") {
    return jsonResponse({ error: "Not found." }, 404, cors);
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Use POST." }, 405, cors);
  }

  if (!originAllowed(origin, config.allowedOrigins)) {
    return jsonResponse({ error: "Origin not allowed." }, 403, cors);
  }

  const declared = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > LIMITS.maxBodyBytes) {
    return jsonResponse({ error: "Request body is too large." }, 413, cors);
  }

  const rate = deps.rate ?? isolateRate;
  const now = deps.now ?? Date.now;
  const key = clientKey(request);

  let input: AnalyzeInput & { refresh: boolean };
  try {
    const raw = await readRequestBody(request, LIMITS.maxBodyBytes);
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResponse({ error: "Expected a JSON object." }, 400, cors);
    }
    const record = parsed as Record<string, unknown>;
    input = {
      text: typeof record.text === "string" ? record.text : undefined,
      url: typeof record.url === "string" ? record.url : undefined,
      uiLanguage: typeof record.uiLanguage === "string" ? record.uiLanguage : undefined,
      refresh: record.refresh === true,
    };
  } catch (error) {
    if (error instanceof HttpError && error.status === 413) {
      return jsonResponse({ error: error.message }, 413, cors);
    }
    return jsonResponse({ error: "Expected JSON." }, 400, cors);
  }

  const lang = input.uiLanguage === "el" ? "el" : "en";
  const rejection = rejectInput(input);
  if (rejection) return jsonResponse({ error: rejection.error }, rejection.status, cors);

  if (env.PIPELINE_CACHE) bindDurableCaches(env.PIPELINE_CACHE);
  const analysisCache = deps.analysisCache ?? cacheApiAnalysisCache();
  const cached = input.url
    ? await analysisCache.get(input.url, lang)
    : input.text && analysisCache.getText
      ? await analysisCache.getText(input.text, lang)
      : null;
  const usable = cached && usableCachedAnalysis(cached, now()) ? cached : null;
  if (usable && !input.refresh) {
    return streamResponse(cors, (send) => send("result", usable), "hit");
  }
  if (input.refresh && usable && isCompleteAnalysis(usable)) {
    const checkedAt = Date.parse(usable.analyzedAt ?? "");
    if (Number.isFinite(checkedAt)) {
      const age = now() - checkedAt;
      if (age >= 0 && age < COMPLETE_REFRESH_COOLDOWN_MS) {
        const retryAfter = Math.max(1, Math.ceil((COMPLETE_REFRESH_COOLDOWN_MS - age) / 1000));
        return jsonResponse(
          { error: refreshCooldownMessage(lang, retryAfter), code: "refresh_cooldown", retryAfter },
          429,
          cors,
          { "Retry-After": String(retryAfter) },
        );
      }
    }
  }

  if (!limiterReady(env, deps.gate)) {
    return jsonResponse({ error: limitStoreMessage(lang), code: "limiter_unavailable" }, 503, cors);
  }

  if (!env.OPENAI_API_KEY?.trim()) {
    return jsonResponse({ error: "OPENAI_API_KEY is not configured on the worker." }, 503, cors);
  }

  if (rate.inFlight.count >= LIMITS.maxInFlight) {
    return limitResponse("ip_concurrent", 30, lang, cors);
  }

  const edge = deps.ipLimit ?? env.ANALYZE_IP;
  if (edge) {
    let allowed = true;
    try {
      allowed = (await edge.limit({ key })).success;
    } catch (error) {
      logEvent("edge_limit_failed", errorFields(error));
    }
    if (!allowed) return limitResponse("ip_burst", 60, lang, cors);
  }

  const gate = resolveGate(env, deps.gate);
  const dailyCreditCap = positiveCap(env.TAVILY_DAILY_CREDITS, TAVILY_DAILY_CREDITS);
  const monthlyCreditCap = positiveCap(env.TAVILY_MONTHLY_CREDITS, TAVILY_MONTHLY_CREDITS);
  const held = await holdVisitor(gate, key, now, lang, cors, env, dailyCreditCap, monthlyCreditCap);
  if (held instanceof Response) return held;
  const spendTavily = bindTavilySpend(gate, now, dailyCreditCap, monthlyCreditCap);

  return streamAnalysis(cors, request, deps, rate, gate, key, now, lang, {
    produce: ({ signal, deadlineMs, send, ping }) =>
      analyze(input, {
        env,
        fetchImpl: deps.fetchImpl,
        signal,
        budgetMs: deadlineMs,
        segmentTimeoutMs: deps.segmentTimeoutMs,
        spendTavily,
        onStage: (stage: StageName, status, done, total) => send("stage", { stage, status, done, total }),
        onPreview: (article: ArticlePreview) => send("preview", article),
        onTick: ping,
      }),
    onResult: (result) => rememberAnalysis(deps, analysisCache, input, lang, result),
  });
}
type HealthBase = Record<string, unknown>;

async function handleHealthProbe(
  request: Request,
  env: Env,
  deps: HandlerDeps,
  cors: Headers,
  base: HealthBase,
): Promise<Response> {
  const secret = env.HEALTH_PROBE_SECRET?.trim() ?? "";
  if (!secret) {
    return jsonResponse({ error: "Paid health probes are disabled." }, 404, cors);
  }
  const provided = request.headers.get(HEALTH_PROBE_HEADER) ?? "";
  if (!(await secretMatches(provided, secret))) {
    return jsonResponse({ error: "Probe authentication failed." }, 401, cors);
  }
  const now = deps.now ?? Date.now;
  if (probeMemoFresh(now())) {
    return jsonResponse(await probeReport(env, deps, base, now()), 200, cors);
  }
  const report = await coalesceProbe(() => runGatedProbe(request, env, deps, base));
  return jsonResponse(report.body, report.status, cors, report.headers);
}

async function probeReport(
  env: Env,
  deps: HandlerDeps,
  base: HealthBase,
  nowMs: number,
): Promise<HealthBase> {
  const probe = await probeUpstreams(env, resolveFetch(deps.fetchImpl), nowMs);
  const limiter = await probeDurableObjects(env);
  const searchUp = probe.firecrawl.ok || probe.tavily.ok;
  return { ok: probe.llm.ok && searchUp, ...base, probe: { ...probe, limiter } };
}

async function runGatedProbe(
  request: Request,
  env: Env,
  deps: HandlerDeps,
  base: HealthBase,
): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
  if (!limiterReady(env, deps.gate)) {
    return { status: 503, body: { error: limitStoreMessage("en"), code: "limiter_unavailable" } };
  }
  const now = deps.now ?? Date.now;
  const key = clientKey(request);
  const gate = resolveGate(env, deps.gate);
  const dailyCreditCap = positiveCap(env.TAVILY_DAILY_CREDITS, TAVILY_DAILY_CREDITS);
  const monthlyCreditCap = positiveCap(env.TAVILY_MONTHLY_CREDITS, TAVILY_MONTHLY_CREDITS);
  const held = await holdVisitor(gate, key, now, "en", new Headers(), env, dailyCreditCap, monthlyCreditCap);
  if (held instanceof Response) return responseParts(held);
  let releaseSlot = true;
  try {
    if (env.TAVILY_API_KEY?.trim() && gate.charge) {
      const decision = await gate.charge({
        now: held.reservedAt,
        credits: TAVILY_CREDITS_PER_CALL,
        dailyCreditCap,
        monthlyCreditCap,
      });
      if (!decision.ok) {
        releaseSlot = false;
        await revertReservation(gate, key, held.reservedAt);
        const seconds = Math.max(1, Math.ceil(decision.retryAfter));
        return {
          status: 429,
          body: { error: rateLimitMessage(decision.code, seconds, "en"), code: decision.code, retryAfter: seconds },
          headers: { "Retry-After": String(seconds) },
        };
      }
    }
    return { status: 200, body: await probeReport(env, deps, base, now()) };
  } finally {
    if (releaseSlot) {
      await Promise.resolve(gate.release(key, now())).catch((error) => {
        logEvent("limiter_release_failed", errorFields(error));
      });
    }
  }
}

async function responseParts(
  response: Response,
): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
  const retry = response.headers.get("Retry-After");
  return {
    status: response.status,
    body: await response.json(),
    headers: retry ? { "Retry-After": retry } : undefined,
  };
}

interface StreamTools {
  send: (event: string, data: unknown) => void;
  signal: AbortSignal;
  deadlineMs: number;
  ping: () => void;
}

function streamAnalysis(
  cors: Headers,
  request: Request,
  deps: HandlerDeps,
  rate: RateState,
  gate: RateGate,
  key: string,
  now: () => number,
  lang: "en" | "el",
  job: {
    produce: (tools: StreamTools) => Promise<AnalysisResult>;
    onResult: (result: AnalysisResult) => void;
  },
): Response {
  rate.inFlight.count += 1;
  const encoder = new TextEncoder();
  const deadlineMs = deps.deadlineMs ?? LIMITS.analysisDeadlineMs;
  const abort = new AbortController();
  const interruptedMessage = analysisInterruptedMessage(lang);
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let hardStop: ReturnType<typeof setTimeout> | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let terminal = false;
  const onRequestAbort = () => abort.abort();
  if (request.signal.aborted) onRequestAbort();
  else request.signal.addEventListener("abort", onRequestAbort, { once: true });
  const stream = new ReadableStream({
    start(controller) {
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(encodeSseEvent(event, data)));
        } catch {
          /* The client is already gone. finish still clears the timers. */
        }
      };
      const sendTerminal = (event: "result" | "error", data: unknown) => {
        if (terminal || closed) return;
        terminal = true;
        send(event, data);
      };
      let deadlineSignal: AbortSignal | undefined;
      let onDeadline: () => void = () => {};
      let finishing: Promise<void> | undefined;
      const finish = (): Promise<void> => {
        if (finishing) return finishing;
        finishing = (async () => {
          closed = true;
          if (heartbeat) clearTimeout(heartbeat);
          if (hardStop) clearTimeout(hardStop);
          if (grace) clearTimeout(grace);
          deadlineSignal?.removeEventListener("abort", onDeadline);
          request.signal.removeEventListener("abort", onRequestAbort);
          abort.abort();
          if (!terminal) {
            terminal = true;
            try {
              controller.enqueue(
                encoder.encode(encodeSseEvent("error", { message: interruptedMessage, code: "interrupted" })),
              );
            } catch {
              /* The client is already gone. */
            }
          }
          rate.inFlight.count = Math.max(0, rate.inFlight.count - 1);
          const release = Promise.resolve(gate.release(key, now())).catch((error) => {
            logEvent("limiter_release_failed", errorFields(error));
          });
          try {
            deps.waitUntil?.(release);
          } catch {
            /* The stream task also awaits finish, so the release still runs. */
          }
          await release;
          try {
            controller.close();
          } catch {
            /* The stream is already closed. */
          }
        })();
        return finishing;
      };
      const ping = () => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`: ping\n\n`));
        } catch {
          if (heartbeat) clearTimeout(heartbeat);
          abort.abort();
          sendTerminal("error", { message: interruptedMessage, code: "interrupted" });
          finish();
        }
      };
      const deadline = new Promise<"timeout">((resolve) => {
        onDeadline = () => resolve("timeout");
      });
      deadlineSignal = AbortSignal.timeout(deadlineMs);
      if (deadlineSignal.aborted) onDeadline();
      else deadlineSignal.addEventListener("abort", onDeadline, { once: true });
      hardStop = setTimeout(onDeadline, deadlineMs);
      // The ping timer is armed before any await and rearms itself, so a hung
      // fetch cannot starve the keepalive or the deadline.
      const pingEvery = deps.pingMs ?? 10_000;
      const armPing = () => {
        heartbeat = setTimeout(() => {
          ping();
          if (!closed) armPing();
        }, pingEvery);
      };
      ping();
      armPing();
      let resolveAbort: (value: "aborted") => void = () => {};
      const aborted = new Promise<"aborted">((resolve) => {
        resolveAbort = resolve;
      });
      if (request.signal.aborted) resolveAbort("aborted");
      else request.signal.addEventListener("abort", () => resolveAbort("aborted"), { once: true });
      const work = job.produce({ send, signal: abort.signal, deadlineMs, ping });

      const task = (async () => {
        const timeoutMessage = analysisTimeoutMessage(lang);
        try {
          const winner = await Promise.race([work, deadline, aborted]);
          if (winner === "aborted") {
            abort.abort();
            void work.catch(() => undefined);
            sendTerminal("error", { message: interruptedMessage, code: "interrupted" });
          } else if (winner === "timeout") {
            abort.abort();
            const late = await Promise.race([
              work.catch(() => null),
              new Promise<AnalysisResult | null>((resolve) => {
                grace = setTimeout(() => resolve(null), 1_500);
              }),
            ]);
            if (late) {
              sendTerminal("result", late);
              job.onResult(late);
            } else sendTerminal("error", { message: timeoutMessage, code: "timeout" });
          } else {
            sendTerminal("result", winner);
            job.onResult(winner);
          }
        } catch (error) {
          if (error instanceof CreditDenied) {
            const retryAfter = creditRetrySeconds(error.code, now());
            sendTerminal("error", {
              message: rateLimitMessage(error.code, retryAfter, lang),
              code: error.code,
              retryAfter,
            });
            await finish();
            return;
          }
          const timedOut =
            abort.signal.aborted || (error instanceof Error && /deadline|timed out/i.test(error.message));
          const message = request.signal.aborted
            ? interruptedMessage
            : timedOut
              ? timeoutMessage
              : error instanceof HttpError
                ? error.message
                : analysisFailedMessage(lang);
          const code = request.signal.aborted
            ? "interrupted"
            : timedOut
              ? "timeout"
              : error instanceof HttpError && error.reason === "not_article"
                ? "not_article"
                : error instanceof HttpError
                  ? undefined
                  : "analysis_failed";
          if (!(error instanceof HttpError) && !timedOut && !request.signal.aborted) {
            logEvent("analysis_failed", errorFields(error));
          }
          const late = request.signal.aborted ? null : await work.catch(() => null);
          if (late) {
            sendTerminal("result", late);
            job.onResult(late);
          } else sendTerminal("error", { ...errorEvent(error, message), ...(code ? { code } : {}) });
        } finally {
          await finish();
        }
      })();
      // Tie the producer to the request context. Without this, a killed isolate
      // can leave the stream open and the client waiting.
      try {
        deps.waitUntil?.(task);
      } catch {
        /* The stream's own deadline still closes the response. */
      }
    },
    cancel() {
      abort.abort();
    },
  });

  const headers = new Headers(cors);
  headers.set("Content-Type", "text/event-stream; charset=utf-8");
  headers.set("Cache-Control", "no-cache, no-store");
  headers.set("x-aletheia-cache", "miss");
  return new Response(stream, { status: 200, headers });
}

const REMAINING_BODY_BYTES = 200_000;

async function handleRemaining(
  request: Request,
  env: Env,
  cors: Headers,
  deps: HandlerDeps,
): Promise<Response> {
  const origin = request.headers.get("Origin");
  if (!originAllowed(origin, resolveConfig(env).allowedOrigins)) {
    return jsonResponse({ error: "Origin not allowed." }, 403, cors);
  }
  const declared = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > REMAINING_BODY_BYTES) {
    return jsonResponse({ error: "Request body is too large." }, 413, cors);
  }
  const rate = deps.rate ?? isolateRate;
  const now = deps.now ?? Date.now;
  const key = clientKey(request);

  let prior: AnalysisResult;
  let lang: "en" | "el";
  try {
    const raw = await readRequestBody(request, REMAINING_BODY_BYTES);
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return jsonResponse({ error: "Expected a JSON object." }, 400, cors);
    lang = parsed.uiLanguage === "el" ? "el" : "en";
    const report = parsePriorReport(parsed.result);
    if (!report) return jsonResponse({ error: "Expected a saved report." }, 400, cors);
    prior = report;
  } catch (error) {
    if (error instanceof HttpError && error.status === 413) {
      return jsonResponse({ error: error.message }, 413, cors);
    }
    return jsonResponse({ error: "Expected JSON." }, 400, cors);
  }

  const unchecked = prior.segments.filter((segment) => segment.label === "Not checked");
  if (unchecked.length === 0) {
    return streamResponse(cors, (send) => send("result", prior), "hit");
  }

  if (env.PIPELINE_CACHE) bindDurableCaches(env.PIPELINE_CACHE);
  if (!limiterReady(env, deps.gate)) {
    return jsonResponse({ error: limitStoreMessage(lang), code: "limiter_unavailable" }, 503, cors);
  }
  if (!env.OPENAI_API_KEY?.trim()) {
    return jsonResponse({ error: "OPENAI_API_KEY is not configured on the worker." }, 503, cors);
  }
  if (rate.inFlight.count >= LIMITS.maxInFlight) {
    return limitResponse("ip_concurrent", 30, lang, cors);
  }
  const edge = deps.ipLimit ?? env.ANALYZE_IP;
  if (edge) {
    let allowed = true;
    try {
      allowed = (await edge.limit({ key })).success;
    } catch (error) {
      logEvent("edge_limit_failed", errorFields(error));
    }
    if (!allowed) return limitResponse("ip_burst", 60, lang, cors);
  }

  const gate = resolveGate(env, deps.gate);
  const dailyCreditCap = positiveCap(env.TAVILY_DAILY_CREDITS, TAVILY_DAILY_CREDITS);
  const monthlyCreditCap = positiveCap(env.TAVILY_MONTHLY_CREDITS, TAVILY_MONTHLY_CREDITS);
  const held = await holdVisitor(gate, key, now, lang, cors, env, dailyCreditCap, monthlyCreditCap);
  if (held instanceof Response) return held;
  const spendTavily = bindTavilySpend(gate, now, dailyCreditCap, monthlyCreditCap);

  return streamAnalysis(cors, request, deps, rate, gate, key, now, lang, {
    produce: ({ signal, deadlineMs, send, ping }) =>
      checkRemainingClaims(
        prior,
        {
          env,
          fetchImpl: deps.fetchImpl,
          signal,
          budgetMs: deadlineMs,
          spendTavily,
          onStage: (stage, status, done, total) => send("stage", { stage, status, done, total }),
          onTick: ping,
        },
        lang,
      ),
    onResult: () => {
      /* The report was supplied by the client, so it is not written back to the shared cache. */
    },
  });
}

function parsePriorReport(value: unknown): AnalysisResult | null {
  if (!isRecord(value) || !isRecord(value.article) || !Array.isArray(value.segments)) return null;
  const text = typeof value.article.text === "string" ? value.article.text : "";
  if (text.trim().length < LIMITS.minArticleChars || text.length > LIMITS.maxArticleChars) return null;
  if (value.segments.length === 0 || value.segments.length > LIMITS.maxSegments) return null;
  const segments: SegmentResult[] = [];
  for (const item of value.segments) {
    const segment = parsePriorSegment(item);
    if (!segment) return null;
    segments.push(segment);
  }
  const meta = isRecord(value.meta) ? value.meta : {};
  const searchStatus = isRecord(meta.searchStatus) ? meta.searchStatus : {};
  const state = searchStatus.state === "partial" || searchStatus.state === "unavailable" ? searchStatus.state : "ok";
  const provider = searchStatus.provider === "tavily" || searchStatus.provider === "firecrawl" ? searchStatus.provider : null;
  const detected = value.article.detectedLanguage;
  return {
    article: {
      title: typeof value.article.title === "string" ? value.article.title : null,
      text,
      sourceDomain: typeof value.article.sourceDomain === "string" ? value.article.sourceDomain : null,
      sourceUrl: typeof value.article.sourceUrl === "string" ? value.article.sourceUrl : null,
      publishedAt: typeof value.article.publishedAt === "string" ? value.article.publishedAt : null,
      detectedLanguage: detected === "el" || detected === "other" ? detected : "en",
    },
    segments,
    score: isRecord(value.score) ? (value.score as unknown as AnalysisResult["score"]) : emptyScore(segments),
    contradictions: Array.isArray(value.contradictions) ? (value.contradictions as AnalysisResult["contradictions"]) : [],
    truncated: value.truncated === true,
    degraded: value.degraded === true,
    claimsVerified: numberOr(value.claimsVerified, 0),
    claimsCovered: numberOr(value.claimsCovered, 0),
    claimsTotal: numberOr(value.claimsTotal, segments.length),
    provisional: value.provisional === true,
    meta: {
      searchEnabled: meta.searchEnabled !== false,
      searchDegraded: meta.searchDegraded === true,
      searchStatus: {
        state,
        reason: typeof searchStatus.reason === "string" ? (searchStatus.reason as AnalysisResult["meta"]["searchStatus"]["reason"]) : null,
        provider,
      },
      model: typeof meta.model === "string" ? meta.model : "unknown",
      uiLanguage: meta.uiLanguage === "el" ? "el" : "en",
      requestId: typeof meta.requestId === "string" ? meta.requestId : "prior",
      extraction: extractionOf(meta.extraction),
      warnings: Array.isArray(meta.warnings) ? meta.warnings.filter((item) => typeof item === "string") : [],
      outlet: outletOf(meta.outlet),
      subrequests: {
        ingest: 0,
        segment: 0,
        evidence: 0,
        verify: 0,
        score: 0,
        total: 0,
      },
      ignoredLines: numberOr(meta.ignoredLines, 0),
      ...(meta.articleTruncated === true ? { articleTruncated: true } : {}),
      ...(typeof meta.originalLength === "number" && Number.isFinite(meta.originalLength)
        ? { originalLength: meta.originalLength }
        : {}),
      creditLimit: meta.creditLimit === "tavily_daily" || meta.creditLimit === "tavily_monthly" ? meta.creditLimit : null,
    },
  };
}

function parsePriorSegment(value: unknown): SegmentResult | null {
  if (!isRecord(value)) return null;
  const label = value.label;
  if (typeof label !== "string" || !LABELS.includes(label as Label)) return null;
  if (typeof value.id !== "string" || typeof value.text !== "string") return null;
  if (!Number.isFinite(value.start) || !Number.isFinite(value.end)) return null;
  const sources = Array.isArray(value.sources)
    ? value.sources.flatMap((source) => {
        if (!isRecord(source) || typeof source.url !== "string") return [];
        return [{
          url: source.url,
          title: typeof source.title === "string" ? source.title : source.url,
          snippet: typeof source.snippet === "string" ? source.snippet : "",
        }];
      })
    : [];
  return {
    id: value.id,
    text: value.text,
    start: Number(value.start),
    end: Number(value.end),
    label: label as Label,
    confidence: typeof value.confidence === "number" && Number.isFinite(value.confidence) ? value.confidence : 0,
    explanation: typeof value.explanation === "string" ? value.explanation.slice(0, 2_000) : "",
    sources,
    evidenceMode: evidenceModeOf(value.evidenceMode),
    unverifiableReason: null,
  };
}

function evidenceModeOf(value: unknown): EvidenceMode {
  if (value === "web-search" || value === "model-knowledge-only" || value === "not-applicable") return value;
  return "not-applicable";
}

function extractionOf(value: unknown): AnalysisResult["meta"]["extraction"] {
  if (value === "pasted" || value === "firecrawl" || value === "local" || value === "direct" || value === "tavily") {
    return value;
  }
  return "pasted";
}

function outletOf(value: unknown): AnalysisResult["meta"]["outlet"] {
  if (value === "satire" || value === "low-credibility" || value === "opinion" || value === "unknown" || value === "news") {
    return value;
  }
  return "news";
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function emptyScore(segments: SegmentResult[]): AnalysisResult["score"] {
  const counts = {
    True: 0,
    False: 0,
    Misleading: 0,
    Unverifiable: 0,
    "Not checked": 0,
    Opinion: 0,
    Personal: 0,
    Rhetorical: 0,
  };
  for (const segment of segments) counts[segment.label] += 1;
  return {
    factualAccuracy: null,
    factualBasis: "uncertain",
    sourcing: null,
    toneNeutrality: null,
    logicalConsistency: null,
    overall: null,
    assessment: "cannot-assess",
    verdict: "",
    counts,
  };
}

/** Per-visitor slot, then a credit check only when Tavily is the only search provider. */
async function holdVisitor(
  gate: RateGate,
  key: string,
  now: () => number,
  lang: "en" | "el",
  cors: Headers,
  env: Env,
  dailyCreditCap: number,
  monthlyCreditCap: number,
): Promise<Response | { reservedAt: number }> {
  const reservedAt = now();
  let decision: RateDecision;
  try {
    decision = await gate.reserve({ ip: key, now: reservedAt, credits: 0, dailyCreditCap, monthlyCreditCap });
  } catch (error) {
    logEvent("limiter_reserve_failed", errorFields(error));
    return jsonResponse({ error: limitStoreMessage(lang), code: "limiter_unavailable" }, 503, cors);
  }
  if (!decision.ok) return limitResponse(decision.code, decision.retryAfter, lang, cors);
  if (!tavilyOnly(env)) return { reservedAt };
  let room: CreditBalance;
  try {
    room = await creditRoom(gate, reservedAt, dailyCreditCap, monthlyCreditCap);
  } catch (error) {
    logEvent("limiter_reserve_failed", errorFields(error));
    await revertReservation(gate, key, reservedAt);
    return jsonResponse({ error: limitStoreMessage(lang), code: "limiter_unavailable" }, 503, cors);
  }
  if (room.remaining < TAVILY_CREDITS_PER_CALL) {
    await revertReservation(gate, key, reservedAt);
    const code = room.code === "ok" ? "tavily_daily" : room.code;
    return limitResponse(code, room.retryAfter, lang, cors);
  }
  return { reservedAt };
}

function tavilyOnly(env: Env): boolean {
  return Boolean(env.TAVILY_API_KEY?.trim()) && !env.FIRECRAWL_API_KEY?.trim();
}

async function creditRoom(
  gate: RateGate,
  now: number,
  dailyCreditCap: number,
  monthlyCreditCap: number,
): Promise<CreditBalance> {
  const input: CreditCharge = { now, credits: 0, dailyCreditCap, monthlyCreditCap };
  if (gate.balance) return gate.balance(input);
  return { remaining: dailyCreditCap, code: "ok", retryAfter: 0 };
}

function bindTavilySpend(
  gate: RateGate,
  now: () => number,
  dailyCreditCap: number,
  monthlyCreditCap: number,
): TavilySpend {
  return async () => {
    if (!gate.charge) return { async release() {} };
    const stamp = now();
    const decision = await gate.charge({
      now: stamp,
      credits: TAVILY_CREDITS_PER_CALL,
      dailyCreditCap,
      monthlyCreditCap,
    });
    if (!decision.ok) {
      throw new CreditDenied(decision.code === "tavily_monthly" ? "tavily_monthly" : "tavily_daily");
    }
    let released = false;
    return {
      async release() {
        if (released) return;
        released = true;
        await gate.refund?.({ now: stamp, credits: TAVILY_CREDITS_PER_CALL });
      },
    };
  };
}

async function revertReservation(gate: RateGate, key: string, reservedAt: number): Promise<void> {
  try {
    if (gate.revert) await gate.revert(key, reservedAt);
    else await gate.release(key, reservedAt);
  } catch (error) {
    logEvent("limiter_release_failed", errorFields(error));
  }
}

function creditRetrySeconds(code: "tavily_daily" | "tavily_monthly", now: number): number {
  const date = new Date(now);
  const next =
    code === "tavily_monthly"
      ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
      : Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
}

/** Enforce the byte cap while streaming, before decoding or parsing untrusted JSON. */
async function readRequestBody(request: Request, maxBytes: number): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      received += value.byteLength;
      if (received > maxBytes) {
        // Do not wait for an untrusted producer's cancellation hook.
        void reader.cancel().catch(() => undefined);
        throw new HttpError(413, "Request body is too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function errorEvent(
  error: unknown,
  message: string,
): { message: string; extraction?: string; reason?: string } {
  if (!(error instanceof HttpError)) return { message };
  const event: { message: string; extraction?: string; reason?: string } = { message };
  if (error.extraction) event.extraction = error.extraction;
  if (error.reason) event.reason = error.reason;
  return event;
}

function rejectInput(input: AnalyzeInput): { status: number; error: string } | null {
  const text = input.text?.trim() ?? "";
  const url = input.url?.trim() ?? "";
  if (text && url) return { status: 400, error: "Provide either article text or a URL, not both." };
  if (!text && !url) return { status: 400, error: "Provide article text or a URL." };
  if (text.length > LIMITS.maxArticleChars) return { status: 413, error: "Request body is too large." };
  if (!url) return null;
  if (url.length > LIMITS.maxUrlChars) return { status: 400, error: "That URL is too long." };
  try {
    assertPublicHttpUrl(url);
  } catch (error) {
    return { status: 400, error: error instanceof Error ? error.message : "That address cannot be fetched." };
  }
  return null;
}

function limitResponse(
  code: RateDecision["code"],
  retryAfter: number,
  lang: "en" | "el",
  cors: Headers,
): Response {
  const seconds = Math.max(1, Math.ceil(retryAfter));
  return jsonResponse(
    { error: rateLimitMessage(code, seconds, lang), code, retryAfter: seconds },
    429,
    cors,
    { "Retry-After": String(seconds) },
  );
}

function streamResponse(
  cors: Headers,
  write: (send: (event: string, data: unknown) => void) => void,
  cache: "hit" | "miss",
): Response {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  write((event, data) => {
    chunks.push(encodeSseEvent(event, data));
  });
  const headers = new Headers(cors);
  headers.set("Content-Type", "text/event-stream; charset=utf-8");
  headers.set("Cache-Control", "no-cache, no-store");
  headers.set("x-aletheia-cache", cache);
  return new Response(encoder.encode(chunks.join("")), { status: 200, headers });
}

function limiterReady(env: Env, gate?: RateGate): boolean {
  if (gate) return true;
  if (durableBindingsPresent(env)) return true;
  return env.ALLOW_MEMORY_LIMITER === "1";
}

function resolveGate(env: Env, gate?: RateGate): RateGate {
  if (gate) return gate;
  if (env.IP_LIMITER && env.TAVILY_CREDITS && env.PIPELINE_CACHE) {
    return new DurableRateGate(env.IP_LIMITER, env.TAVILY_CREDITS);
  }
  if (env.ALLOW_MEMORY_LIMITER === "1") return new MemoryRateGate();
  return {
    async reserve() {
      throw new Error("The limiter bindings are missing.");
    },
    async release() {
      /* Nothing was reserved. */
    },
  };
}

function rememberAnalysis(
  deps: HandlerDeps,
  analysisCache: AnalysisCache,
  input: AnalyzeInput,
  language: "en" | "el",
  result: AnalysisResult,
): void {
  const pending = storeAnalysis(analysisCache, input, language, result);
  if (pending) track(deps, pending);
}

function track(deps: HandlerDeps, promise: Promise<unknown>): void {
  const settled = promise.catch((error) => {
    logEvent("cache_write_failed", errorFields(error));
  });
  try {
    deps.waitUntil?.(settled);
  } catch {
    /* Tests omit waitUntil. The write still runs. */
  }
}

function limitStoreMessage(lang: "en" | "el"): string {
  return lang === "el"
    ? "Ο αναλυτής δεν μπόρεσε να καταγράψει το αίτημα. Δοκιμάστε ξανά σε λίγο."
    : "The analyser could not record this request. Try again shortly.";
}

function positiveCap(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function clientKey(request: Request): string {
  return clientLimitKey(
    request.headers.get("CF-Connecting-IP") ||
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "",
  );
}

async function cachedLookup(url: URL, env: Env, cors: Headers, deps: HandlerDeps): Promise<Response> {
  const page = url.searchParams.get("url")?.trim() ?? "";
  const lang = url.searchParams.get("lang") === "el" ? "el" : "en";
  try {
    assertPublicHttpUrl(page);
  } catch (error) {
    const message = error instanceof Error ? error.message : "That address cannot be fetched.";
    return jsonResponse({ error: message }, 400, cors);
  }
  if (env.PIPELINE_CACHE) bindDurableCaches(env.PIPELINE_CACHE);
  const cache = deps.analysisCache ?? cacheApiAnalysisCache();
  const hit = await cache.get(page, lang);
  const nowMs = deps.now?.() ?? Date.now();
  if (!hit || !usableCachedAnalysis(hit, nowMs)) return jsonResponse({ cached: false }, 200, cors);
  return jsonResponse({ cached: true, result: hit }, 200, cors);
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, {
      waitUntil: (promise) => ctx.waitUntil(promise),
    });
  },
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(
      runXBot(env).catch((error) => {
        logEvent("x_bot_failed", errorFields(error));
      }),
    );
  },
};
