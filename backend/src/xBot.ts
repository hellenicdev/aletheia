import type { AnalysisResult } from "../../shared/types";
import {
  cacheApiAnalysisCache,
  normaliseAnalysisUrl,
  storeAnalysis,
  usableCachedAnalysis,
  type AnalysisCache,
} from "./analysisCache";
import type { Env } from "./config";
import { errorFields, logEvent } from "./log";
import { bindDurableCaches, DurableRateGate } from "./rateLimiter";
import {
  TAVILY_CREDITS_PER_ANALYSIS,
  TAVILY_DAILY_CREDITS,
  TAVILY_MONTHLY_CREDITS,
  type RateGate,
} from "./rateLimit";
import { analyze as runAnalyze, type AnalyzeDeps, type AnalyzeInput } from "./pipeline";
import { articleLink, indexIncludes, isRetweet, isStart, isStop, mentionsHandle, replyLanguage, type MentionPage, type XPost } from "./xMentions";
import { oauth1Header } from "./xOauth";
import { failedAnalysisReply, formatMentionReply, stopReply } from "./xReply";
import {
  emptyXBot,
  laterId,
  normaliseXBot,
  rememberId,
  rollXBot,
  X_BOT_FAILURE_BACKOFF_MS,
  X_BOT_MAX_ANALYSIS_ATTEMPTS,
  type MentionFailure,
  type XBotState,
} from "./xState";

const MENTIONS = "https://api.x.com/2/users";
const TWEETS = "https://api.x.com/2/tweets";
const SEARCH = "https://api.x.com/2/tweets/search/recent";
/** Pages of mentions walked per cron run. The rest stay on `mentionToken`. */
export const X_BOT_MAX_MENTION_PAGES = 5;
const LOCK_TTL_MS = 3 * 60 * 1000;

export interface XBotDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  analyze?: (input: AnalyzeInput, deps: AnalyzeDeps) => Promise<AnalysisResult>;
  gate?: RateGate;
  cache?: AnalysisCache;
  /** Test hook. Production reads and writes the TavilyCredits object. */
  state?: XBotState;
  /** Test hook for the `xbot_optout` set. Production uses the Durable Object. */
  optOut?: string[];
  /** Test hook. Production leases `xbot_lock` on the existing TavilyCredits object. */
  lock?: {
    acquire(owner: string, now: number): boolean | Promise<boolean>;
    release(owner: string): void | Promise<void>;
  };
  /** Test hook. Production walks at most `X_BOT_MAX_MENTION_PAGES` pages. */
  maxPages?: number;
}

export function xBotReady(env: Env): boolean {
  // The enable flag is a secret. Missing, blank, or anything other than "true" stays off.
  if (env.X_BOT_ENABLED !== "true") return false;
  return [env.X_API_KEY, env.X_API_SECRET, env.X_ACCESS_TOKEN, env.X_ACCESS_SECRET, env.X_BOT_USER_ID, env.X_BOT_HANDLE].every(
    (value) => Boolean(value?.trim()),
  );
}

export async function runXBot(env: Env, deps: XBotDeps = {}): Promise<XBotState | null> {
  if (!xBotReady(env)) return deps.state ?? null;
  const now = deps.now ?? Date.now;
  const owner = crypto.randomUUID();
  const lock = await acquireLock(env, deps, owner, now());
  if (!lock) {
    logEvent("x_bot_locked", {});
    return deps.state ?? null;
  }
  try {
    return await runXBotLocked(env, deps, now, () => lock.beat(now()));
  } finally {
    await lock.release().catch((error) => logEvent("x_bot_failed", errorFields(error)));
  }
}

async function runXBotLocked(
  env: Env,
  deps: XBotDeps,
  now: () => number,
  beat: () => Promise<boolean>,
): Promise<XBotState | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let state = normaliseXBot(rollXBot(deps.state ?? (await loadState(env, now())), now()), now());
  if (state.rateLimitUntil > now()) {
    await saveState(env, state, deps.state);
    return state;
  }
  let optOut = await loadOptOut(env, deps.optOut);
  if (env.PIPELINE_CACHE) bindDurableCaches(env.PIPELINE_CACHE);
  const cache = deps.cache ?? cacheApiAnalysisCache();
  const tokenAtStart = state.mentionToken;
  let batch: MentionBatch;
  try {
    batch = await fetchMentionBatch(env, state, fetchImpl, deps.maxPages);
  } catch (error) {
    logEvent("x_bot_failed", errorFields(error));
    return state;
  }
  if (batch.retry && batch.posts.length === 0) {
    state = { ...state, rateLimitUntil: batch.limitedUntil ?? now() + 60_000 };
    await saveState(env, state, deps.state);
    logEvent("x_bot_limited", { until: state.rateLimitUntil });
    return state;
  }
  const caps = botCaps(env);
  // Commands from every fetched page, including a later page, before any analysis.
  const oldestFirst = [...batch.posts].reverse();
  const commands = oldestFirst.filter((post) => isCommandPost(post));
  const rest = oldestFirst.filter((post) => !isCommandPost(post));
  let stopRun = false;
  for (const post of [...commands, ...rest]) {
    if (!(await beat())) break;
    state = rollXBot(state, now());
    if (stopRun) break;
    const outcome = await handleMention(env, deps, cache, state, optOut, post, batch.included, caps, fetchImpl, now());
    state = outcome.state;
    optOut = outcome.optOut;
    if (outcome.stop) stopRun = true;
  }
  state = commitCursor(state, batch.posts, batch.carry, tokenAtStart);
  if (batch.retry || batch.limitedUntil) {
    state = { ...state, rateLimitUntil: batch.limitedUntil ?? now() + 60_000 };
    logEvent("x_bot_limited", { until: state.rateLimitUntil });
  }
  await saveState(env, state, deps.state);
  await saveOptOut(env, optOut, deps.optOut);
  return state;
}

interface Caps {
  fresh: number;
  perUser: number;
  replies: number;
}

function botCaps(env: Env): Caps {
  return {
    // Secret. Absent, blank, or not a non-negative integer is 0.
    fresh: nonNegative(env.X_BOT_DAILY_CAP, 0),
    perUser: nonNegative(env.X_BOT_PER_USER_DAILY, 3),
    replies: nonNegative(env.X_BOT_MAX_REPLIES_DAILY, 30),
  };
}

async function handleMention(
  env: Env,
  deps: XBotDeps,
  cache: AnalysisCache,
  state: XBotState,
  optOut: string[],
  post: XPost,
  included: Map<string, XPost>,
  caps: Caps,
  fetchImpl: typeof fetch,
  now: number,
): Promise<{ state: XBotState; stop: boolean; optOut: string[] }> {
  const handle = env.X_BOT_HANDLE?.trim() ?? "";
  const botId = env.X_BOT_USER_ID?.trim() ?? "";
  const keep = (next: XBotState, stop = false, ids = optOut) => ({ state: next, stop, optOut: ids });
  const finish = (next: XBotState, stop = false, ids = optOut) => keep(done(next, post.id), stop, ids);
  if (!post.id || state.replied.includes(post.id)) return keep(state);
  if (post.author_id && post.author_id === botId) return finish(state);
  if (isRetweet(post) || !mentionsHandle(post, handle)) return finish(state);
  const authorId = post.author_id?.trim() ?? "";
  const author = authorId || "anonymous";
  const lang = replyLanguage(post);
  const conversation = post.conversation_id ?? post.id;
  if (state.claims[post.id] === "pending") {
    const found = await findExistingReply(env, post.id, conversation, fetchImpl);
    if (found === true) return finish(state);
    if (found === "unknown") return keep(state);
  }
  if (isStop(post)) return recordOptOut(env, deps, state, optOut, post, authorId, lang, caps, fetchImpl, now);
  if (isStart(post)) {
    if (!authorId) return finish(state);
    return finish(
      { ...state, denylist: state.denylist.filter((id) => id !== authorId) },
      false,
      optOut.filter((id) => id !== authorId),
    );
  }
  if ((authorId && optOut.includes(authorId)) || state.denylist.includes(author)) return finish(state);
  const failure = state.failures[post.id];
  if (failure?.failed) return notifyFailed(env, deps, state, post.id, conversation, author, lang, caps, fetchImpl, now, optOut);
  if (failure && failure.retryAt > now) return keep(state);
  const link = articleLink(post, included);
  if (!link) return finish(state);
  const normalised = normaliseAnalysisUrl(link);
  if ((state.answered[conversation] ?? []).includes(normalised)) return finish(state);
  const openFailure = Boolean(failure && !failure.failed);
  if (state.replies >= caps.replies || userCount(state, author, now) >= caps.perUser) {
    return openFailure ? keep(state) : finish(state);
  }
  const cached = await cache.get(link, lang);
  let result = cached && usableCachedAnalysis(cached, now) ? cached : null;
  if (!result) {
    if (state.fresh >= caps.fresh) return openFailure ? keep(state) : finish(state);
    const reserved = await reserveFresh(env, deps, author, now);
    if (reserved === "retry") return keep(state, true);
    if (reserved === "skip") return openFailure ? keep(state) : finish(state);
    try {
      result = await (deps.analyze ?? runAnalyze)(
        { url: link, uiLanguage: lang },
        { env, fetchImpl, requestId: `x:${post.id}` },
      );
    } catch (error) {
      logEvent("x_bot_failed", errorFields(error));
      return recordAnalysisFailure(env, deps, state, post, authorId, author, conversation, lang, link, now, optOut, fetchImpl);
    } finally {
      await reserved.release().catch((error) => logEvent("x_bot_failed", errorFields(error)));
    }
    state = { ...state, fresh: state.fresh + 1 };
    const write = storeAnalysis(cache, { url: link }, lang, result);
    if (write) await write.catch((error) => logEvent("x_bot_failed", errorFields(error)));
  }
  if (!result) return finish(state);
  const sent = await sendReply(env, deps, state, post.id, formatMentionReply(result, link, lang), fetchImpl);
  if (sent.limitedUntil) return keep({ ...sent.state, rateLimitUntil: sent.limitedUntil }, true);
  if (sent.hold) return keep(sent.state);
  if (!sent.posted) return finish(sent.state);
  const prior = sent.state.answered[conversation] ?? [];
  const replied = {
    ...sent.state,
    replies: sent.state.replies + 1,
    users: bumpUser(sent.state, author, now),
    answered: { ...sent.state.answered, [conversation]: [...prior, normalised].slice(-20) },
    failures: withoutFailure(sent.state.failures, post.id),
  };
  await saveState(env, replied, deps.state);
  return keep(replied);
}

async function recordOptOut(
  env: Env,
  deps: XBotDeps,
  state: XBotState,
  optOut: string[],
  post: XPost,
  authorId: string,
  lang: "en" | "el",
  caps: Caps,
  fetchImpl: typeof fetch,
  now: number,
): Promise<{ state: XBotState; stop: boolean; optOut: string[] }> {
  const keep = (next: XBotState, stop = false, ids = optOut) => ({ state: next, stop, optOut: ids });
  if (!authorId) return keep(done(state, post.id));
  const already = optOut.includes(authorId) || state.denylist.includes(authorId);
  // A later stop gets no second acknowledgement. A pending claim is the first one, unfinished.
  if (already && state.claims[post.id] !== "pending") return keep(done(state, post.id));
  const recorded = already ? optOut : [...optOut, authorId];
  await saveOptOut(env, recorded, deps.optOut);
  // One acknowledgement, and only while the bot is on and under the daily reply cap.
  // The id is stored either way, so later mentions skip analysis.
  if (env.X_BOT_ENABLED !== "true" || state.replies >= caps.replies) {
    return keep(done(state, post.id), false, recorded);
  }
  const sent = await sendReply(env, deps, state, post.id, stopReply(lang), fetchImpl);
  if (sent.limitedUntil) return keep({ ...sent.state, rateLimitUntil: sent.limitedUntil }, true, recorded);
  if (sent.hold) return keep(sent.state, false, recorded);
  if (!sent.posted) return keep(done(sent.state, post.id), false, recorded);
  const acknowledged = { ...sent.state, replies: sent.state.replies + 1, users: bumpUser(sent.state, authorId, now) };
  await saveState(env, acknowledged, deps.state);
  return keep(acknowledged, false, recorded);
}

async function reserveFresh(
  env: Env,
  deps: XBotDeps,
  author: string,
  now: number,
): Promise<{ release: () => Promise<void> } | "retry" | "skip"> {
  const gate = deps.gate ?? (env.IP_LIMITER && env.TAVILY_CREDITS ? new DurableRateGate(env.IP_LIMITER, env.TAVILY_CREDITS) : null);
  if (!gate) {
    logEvent("x_bot_unready", { reason: "limiter" });
    return "retry";
  }
  const credits = env.TAVILY_API_KEY?.trim() ? TAVILY_CREDITS_PER_ANALYSIS : 0;
  const decision = await gate.reserve({
    ip: `x:${author}`,
    now,
    credits,
    dailyCreditCap: positive(env.TAVILY_DAILY_CREDITS, TAVILY_DAILY_CREDITS),
    monthlyCreditCap: positive(env.TAVILY_MONTHLY_CREDITS, TAVILY_MONTHLY_CREDITS),
  });
  if (!decision.ok) {
    if (decision.code === "global_busy" || decision.code === "ip_burst" || decision.code === "ip_concurrent") return "retry";
    return "skip";
  }
  return {
    release: async () => {
      await gate.release(`x:${author}`, now);
    },
  };
}

interface MentionBatch {
  posts: XPost[];
  included: Map<string, XPost>;
  /** Token for the next unread page. Null when this walk reached since_id. */
  carry: string | null;
  retry?: boolean;
  limitedUntil?: number;
}

async function fetchMentionBatch(
  env: Env,
  state: XBotState,
  fetchImpl: typeof fetch,
  maxPages: number | undefined,
): Promise<MentionBatch> {
  const follow = Boolean(state.sinceId || state.mentionToken);
  const cap = follow ? Math.max(1, maxPages ?? X_BOT_MAX_MENTION_PAGES) : 1;
  const posts: XPost[] = [];
  const included = new Map<string, XPost>();
  let token = state.mentionToken;
  let carry: string | null = null;
  let pages = 0;
  while (pages < cap) {
    let loaded = await getMentions(env, state.sinceId, token, fetchImpl);
    if (loaded.invalidToken && token) {
      token = null;
      loaded = await getMentions(env, state.sinceId, null, fetchImpl);
    }
    if (loaded.retry) {
      return { posts: dedupePosts(posts), included, carry: token, retry: true, limitedUntil: loaded.limitedUntil };
    }
    pages += 1;
    for (const post of loaded.page.data ?? []) if (post?.id) posts.push(post);
    for (const [id, post] of indexIncludes(loaded.page)) included.set(id, post);
    const next = loaded.page.meta?.next_token?.trim() || null;
    if (loaded.limitedUntil) {
      return {
        posts: dedupePosts(posts),
        included,
        carry: follow ? next : null,
        limitedUntil: loaded.limitedUntil,
      };
    }
    if (!next || !follow) return { posts: dedupePosts(posts), included, carry: null, limitedUntil: loaded.limitedUntil };
    if (pages >= cap) {
      carry = next;
      break;
    }
    token = next;
  }
  return { posts: dedupePosts(posts), included, carry };
}

/**
 * `sinceId` moves only across a drained, fully handled batch. A leftover
 * `pagination_token` is saved instead, and only when every fetched mention
 * is already in `replied`, so an unread page is not skipped.
 */
function commitCursor(state: XBotState, posts: XPost[], carry: string | null, tokenAtStart: string | null): XBotState {
  const ids = dedupePosts(posts).map((post) => post.id);
  if (!ids.every((id) => state.replied.includes(id))) return { ...state, mentionToken: tokenAtStart };
  if (carry) return { ...state, mentionToken: carry };
  let sinceId = state.sinceId;
  for (const id of ids) sinceId = laterId(sinceId, id);
  return { ...state, sinceId, mentionToken: null };
}

async function getMentions(
  env: Env,
  sinceId: string | null,
  paginationToken: string | null,
  fetchImpl: typeof fetch,
): Promise<{ page: MentionPage; limitedUntil?: number; retry?: boolean; invalidToken?: boolean }> {
  const params = new URLSearchParams({
    "tweet.fields": "entities,note_tweet,referenced_tweets,lang,author_id,conversation_id",
    expansions: "referenced_tweets.id",
    max_results: "10",
  });
  if (sinceId) params.set("since_id", sinceId);
  if (paginationToken) params.set("pagination_token", paginationToken);
  const url = `${MENTIONS}/${encodeURIComponent(env.X_BOT_USER_ID?.trim() ?? "")}/mentions?${params.toString()}`;
  const response = await fetchImpl(url, { headers: { Authorization: await authorization(env, "GET", url) } });
  const limitedUntil = limitUntil(response);
  if (response.status === 429) return { page: {}, retry: true, limitedUntil: limitedUntil ?? Date.now() + 60_000 };
  if (response.status === 400 && paginationToken) return { page: {}, invalidToken: true };
  if (!response.ok) throw new Error(`x mentions HTTP ${response.status}`);
  return { page: (await response.json()) as MentionPage, limitedUntil: remainingBlocked(response) };
}

function isCommandPost(post: XPost): boolean {
  return isStop(post) || isStart(post);
}

function dedupePosts(posts: XPost[]): XPost[] {
  const seen = new Set<string>();
  const unique: XPost[] = [];
  for (const post of posts) {
    if (!post?.id || seen.has(post.id)) continue;
    seen.add(post.id);
    unique.push(post);
  }
  return unique;
}

/** Marks a mention handled. The cursor moves later, only when the whole batch is handled. */
function done(state: XBotState, id: string): XBotState {
  return {
    ...state,
    replied: rememberId(state.replied, id),
    claims: pruneClaims({ ...state.claims, [id]: "replied" }),
  };
}

function pruneClaims(claims: XBotState["claims"]): XBotState["claims"] {
  const entries = Object.entries(claims);
  if (entries.length <= 400) return claims;
  const pending = entries.filter(([, status]) => status === "pending");
  const room = Math.max(0, 400 - pending.length);
  const replied = entries.filter(([, status]) => status === "replied").slice(-room);
  return Object.fromEntries([...replied, ...pending]);
}

function withoutFailure(failures: XBotState["failures"], id: string): XBotState["failures"] {
  if (!failures[id]) return failures;
  const next = { ...failures };
  delete next[id];
  return next;
}

async function recordAnalysisFailure(
  env: Env,
  deps: XBotDeps,
  state: XBotState,
  post: XPost,
  authorId: string,
  author: string,
  conversation: string,
  lang: "en" | "el",
  link: string,
  now: number,
  optOut: string[],
  fetchImpl: typeof fetch,
): Promise<{ state: XBotState; stop: boolean; optOut: string[] }> {
  const keep = (next: XBotState, stop = false) => ({ state: next, stop, optOut });
  const prior = state.failures[post.id];
  const attempts = (prior?.attempts ?? 0) + 1;
  const failed = attempts >= X_BOT_MAX_ANALYSIS_ATTEMPTS;
  const failure: MentionFailure = {
    attempts,
    retryAt: now + X_BOT_FAILURE_BACKOFF_MS,
    failed,
    notified: false,
    authorId,
    conversationId: conversation,
    lang,
    url: link,
  };
  let next: XBotState = { ...state, fresh: state.fresh + 1, failures: { ...state.failures, [post.id]: failure } };
  await saveState(env, next, deps.state);
  if (!failed) return keep(next);
  return notifyFailed(env, deps, next, post.id, conversation, author, lang, botCaps(env), fetchImpl, now, optOut);
}

async function notifyFailed(
  env: Env,
  deps: XBotDeps,
  state: XBotState,
  mentionId: string,
  conversation: string,
  author: string,
  lang: "en" | "el",
  caps: Caps,
  fetchImpl: typeof fetch,
  now: number,
  optOut: string[],
): Promise<{ state: XBotState; stop: boolean; optOut: string[] }> {
  const keep = (next: XBotState, stop = false) => ({ state: next, stop, optOut });
  const failure = state.failures[mentionId];
  if (!failure || failure.notified) return keep(done(state, mentionId));
  if (env.X_BOT_ENABLED !== "true" || state.replies >= caps.replies) {
    const skipped = markNotified(done(state, mentionId), mentionId);
    await saveState(env, skipped, deps.state);
    return keep(skipped);
  }
  const sent = await sendReply(env, deps, state, mentionId, failedAnalysisReply(lang), fetchImpl);
  if (sent.limitedUntil) return keep({ ...sent.state, rateLimitUntil: sent.limitedUntil }, true);
  if (sent.hold) return keep(sent.state);
  let next = sent.posted
    ? { ...sent.state, replies: sent.state.replies + 1, users: bumpUser(sent.state, author, now) }
    : done(sent.state, mentionId);
  next = markNotified(next, mentionId);
  await saveState(env, next, deps.state);
  return keep(next);
}

function markNotified(state: XBotState, id: string): XBotState {
  const failure = state.failures[id];
  if (!failure) return state;
  return { ...state, failures: { ...state.failures, [id]: { ...failure, notified: true } } };
}

/**
 * Writes `pending` before the post. A later run that still sees `pending`
 * checks X for an existing reply and does not post a second time.
 */
async function sendReply(
  env: Env,
  deps: XBotDeps,
  state: XBotState,
  mentionId: string,
  text: string,
  fetchImpl: typeof fetch,
): Promise<{ state: XBotState; posted: boolean; limitedUntil?: number; hold: boolean }> {
  let next = state;
  if (next.claims[mentionId] !== "pending") {
    next = { ...next, claims: pruneClaims({ ...next.claims, [mentionId]: "pending" }) };
    await saveState(env, next, deps.state);
  }
  const posted = await postReply(env, mentionId, text, fetchImpl);
  if (posted.limitedUntil) return { state: next, posted: false, limitedUntil: posted.limitedUntil, hold: true };
  if (!posted.ok) return { state: next, posted: false, hold: false };
  next = done(next, mentionId);
  await saveState(env, next, deps.state);
  return { state: next, posted: true, hold: false };
}

async function findExistingReply(
  env: Env,
  mentionId: string,
  conversationId: string,
  fetchImpl: typeof fetch,
): Promise<true | false | "unknown"> {
  const handle = env.X_BOT_HANDLE?.trim().replace(/^@/, "") ?? "";
  const conversation = conversationId || mentionId;
  if (!handle || !conversation) return "unknown";
  const params = new URLSearchParams({
    query: `conversation_id:${conversation} from:${handle}`,
    "tweet.fields": "referenced_tweets,author_id,conversation_id",
    max_results: "10",
  });
  const url = `${SEARCH}?${params.toString()}`;
  try {
    const response = await fetchImpl(url, { headers: { Authorization: await authorization(env, "GET", url) } });
    if (!response.ok) return "unknown";
    const body = (await response.json()) as { data?: XPost[] };
    const posts = body.data ?? [];
    if (posts.length === 0) return false;
    let opaque = false;
    for (const post of posts) {
      const refs = post.referenced_tweets ?? post.referenced_posts;
      if (!refs) {
        opaque = true;
        continue;
      }
      if (refs.some((ref) => ref.type === "replied_to" && ref.id === mentionId)) return true;
    }
    return opaque ? "unknown" : false;
  } catch {
    return "unknown";
  }
}

async function acquireLock(
  env: Env,
  deps: XBotDeps,
  owner: string,
  now: number,
): Promise<{ release: () => Promise<void>; beat: (now: number) => Promise<boolean> } | null> {
  if (deps.lock) {
    const acquired = await deps.lock.acquire(owner, now);
    if (!acquired) return null;
    return {
      release: async () => deps.lock?.release(owner),
      beat: async () => true,
    };
  }
  if (!env.TAVILY_CREDITS) return { release: async () => {}, beat: async () => true };
  const stub = env.TAVILY_CREDITS.get(env.TAVILY_CREDITS.idFromName("global"));
  const take = async (at: number) => {
    const response = await stub.fetch("https://credits.internal/xbot-lock", {
      method: "POST",
      body: JSON.stringify({ owner, now: at, ttlMs: LOCK_TTL_MS }),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { acquired?: boolean };
    return body.acquired === true;
  };
  if (!(await take(now))) return null;
  return {
    beat: (at) => take(at),
    release: async () => {
      await stub.fetch("https://credits.internal/xbot-unlock", {
        method: "POST",
        body: JSON.stringify({ owner }),
      });
    },
  };
}

async function postReply(
  env: Env,
  mentionId: string,
  text: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; limitedUntil?: number }> {
  const response = await fetchImpl(TWEETS, {
    method: "POST",
    headers: {
      Authorization: await authorization(env, "POST", TWEETS),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text, reply: { in_reply_to_tweet_id: mentionId } }),
  });
  if (response.status === 429) return { ok: false, limitedUntil: limitUntil(response) ?? Date.now() + 60_000 };
  if (!response.ok) {
    logEvent("x_bot_reply_failed", { status: response.status });
    return { ok: false };
  }
  logEvent("x_bot_replied", { mention: mentionId });
  return { ok: true };
}

async function authorization(env: Env, method: string, url: string): Promise<string> {
  return oauth1Header({
    method,
    url,
    consumerKey: env.X_API_KEY?.trim() ?? "",
    consumerSecret: env.X_API_SECRET?.trim() ?? "",
    token: env.X_ACCESS_TOKEN?.trim() ?? "",
    tokenSecret: env.X_ACCESS_SECRET?.trim() ?? "",
  });
}

function limitUntil(response: Response): number | undefined {
  const reset = Number(response.headers.get("x-rate-limit-reset"));
  if (!Number.isFinite(reset) || reset <= 0) return undefined;
  return reset * 1000;
}

function remainingBlocked(response: Response): number | undefined {
  const remaining = Number(response.headers.get("x-rate-limit-remaining"));
  if (remaining !== 0) return undefined;
  return limitUntil(response);
}

function userCount(state: XBotState, author: string, now: number): number {
  const row = state.users[author];
  if (!row || row.day !== rollXBot(state, now).day) return 0;
  return row.count;
}

function bumpUser(state: XBotState, author: string, now: number): XBotState["users"] {
  const day = rollXBot(state, now).day;
  const count = userCount(state, author, now) + 1;
  return { ...state.users, [author]: { day, count } };
}

async function loadOptOut(env: Env, injected: string[] | undefined): Promise<string[]> {
  if (injected) return injected;
  if (!env.TAVILY_CREDITS) return [];
  const stub = env.TAVILY_CREDITS.get(env.TAVILY_CREDITS.idFromName("global"));
  const response = await stub.fetch("https://credits.internal/xbot-optout");
  if (!response.ok) return [];
  const body = (await response.json()) as { ids?: unknown };
  if (!Array.isArray(body.ids)) return [];
  return body.ids.filter((id): id is string => typeof id === "string" && id.length > 0);
}

async function saveOptOut(env: Env, ids: string[], injected: string[] | undefined): Promise<void> {
  const unique = [...new Set(ids.filter((id) => id.length > 0))];
  if (injected) {
    injected.splice(0, injected.length, ...unique);
    return;
  }
  if (!env.TAVILY_CREDITS) return;
  const stub = env.TAVILY_CREDITS.get(env.TAVILY_CREDITS.idFromName("global"));
  await stub.fetch("https://credits.internal/xbot-optout", {
    method: "POST",
    body: JSON.stringify({ ids: unique }),
  });
}

async function loadState(env: Env, now: number): Promise<XBotState> {
  if (!env.TAVILY_CREDITS) return emptyXBot(now);
  const stub = env.TAVILY_CREDITS.get(env.TAVILY_CREDITS.idFromName("global"));
  const response = await stub.fetch("https://credits.internal/xbot");
  if (!response.ok) return emptyXBot(now);
  const body = (await response.json()) as { state?: Partial<XBotState> | null };
  return normaliseXBot(body.state, now);
}

async function saveState(env: Env, state: XBotState, injected: XBotState | undefined): Promise<void> {
  if (injected) {
    Object.assign(injected, state);
    return;
  }
  if (!env.TAVILY_CREDITS) return;
  const stub = env.TAVILY_CREDITS.get(env.TAVILY_CREDITS.idFromName("global"));
  await stub.fetch("https://credits.internal/xbot", {
    method: "POST",
    body: JSON.stringify({ state }),
  });
}

function nonNegative(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

function positive(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}
