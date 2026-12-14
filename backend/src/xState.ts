import { utcDate } from "./rateLimit";

export interface XUserCount {
  day: string;
  count: number;
}

/** A reply was claimed before the post, or the post was recorded. */
export type ReplyClaim = "pending" | "replied";

/**
 * One mention whose analysis failed. `failed` is terminal: do not analyse or
 * charge it again. Attempts are capped, with `retryAt` as the backoff.
 */
export interface MentionFailure {
  attempts: number;
  retryAt: number;
  failed: boolean;
  notified: boolean;
  authorId: string;
  conversationId: string;
  lang: "en" | "el";
  url: string;
}

/** Paid analyses of one mention before it is marked failed for good. */
export const X_BOT_MAX_ANALYSIS_ATTEMPTS = 2;
/** Wait after a failed analysis so the next cron run does not charge it again. */
export const X_BOT_FAILURE_BACKOFF_MS = 10 * 60 * 1000;

/** Stored on the existing global TavilyCredits object, under the key `xbot`. */
export interface XBotState {
  sinceId: string | null;
  replied: string[];
  answered: Record<string, string[]>;
  users: Record<string, XUserCount>;
  /** Legacy opt-outs saved before the `xbot_optout` key. Still skipped. `start` clears an id. */
  denylist: string[];
  day: string;
  fresh: number;
  replies: number;
  rateLimitUntil: number;
  /** Mention id → claim. `pending` is written before the post so a crash cannot double-post. */
  claims: Record<string, ReplyClaim>;
  /** Mention id → analysis attempts. A failed entry is never analysed again. */
  failures: Record<string, MentionFailure>;
  /**
   * `pagination_token` for mentions older than the ones already walked.
   * `sinceId` stays put until this is drained, so those mentions are not skipped.
   */
  mentionToken: string | null;
}

export function emptyXBot(now: number): XBotState {
  return {
    sinceId: null,
    replied: [],
    answered: {},
    users: {},
    denylist: [],
    day: utcDate(now),
    fresh: 0,
    replies: 0,
    rateLimitUntil: 0,
    claims: {},
    failures: {},
    mentionToken: null,
  };
}

/** Fills fields added after the first cursor so an older stored object still loads. */
export function normaliseXBot(state: Partial<XBotState> | null | undefined, now: number): XBotState {
  const base = emptyXBot(now);
  if (!state) return base;
  return {
    ...base,
    ...state,
    sinceId: typeof state.sinceId === "string" && state.sinceId ? state.sinceId : null,
    replied: Array.isArray(state.replied) ? state.replied.filter((id) => typeof id === "string" && id.length > 0) : [],
    answered: state.answered && typeof state.answered === "object" ? state.answered : {},
    users: state.users && typeof state.users === "object" ? state.users : {},
    denylist: Array.isArray(state.denylist) ? state.denylist.filter((id) => typeof id === "string" && id.length > 0) : [],
    claims: state.claims && typeof state.claims === "object" ? state.claims : {},
    failures: state.failures && typeof state.failures === "object" ? state.failures : {},
    mentionToken: typeof state.mentionToken === "string" && state.mentionToken ? state.mentionToken : null,
    day: typeof state.day === "string" && state.day ? state.day : base.day,
    fresh: typeof state.fresh === "number" ? state.fresh : 0,
    replies: typeof state.replies === "number" ? state.replies : 0,
    rateLimitUntil: typeof state.rateLimitUntil === "number" ? state.rateLimitUntil : 0,
  };
}

export function rollXBot(state: XBotState, now: number): XBotState {
  const day = utcDate(now);
  if (state.day === day) return state;
  return { ...state, day, fresh: 0, replies: 0 };
}

export function rememberId(ids: string[], id: string): string[] {
  if (ids.includes(id)) return ids;
  return [...ids, id].slice(-400);
}

export function laterId(current: string | null, next: string): string {
  if (!current) return next;
  try {
    return BigInt(next) > BigInt(current) ? next : current;
  } catch {
    return next > current ? next : current;
  }
}
